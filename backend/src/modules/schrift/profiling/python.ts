import { posix } from "node:path";
import { parse } from "smol-toml";
import { unsupported, type Folder } from "./profile.js";
import { dockerfile, inferred, missing, services, settings, version } from "./shared.js";
import type { ProfiledApp } from "./types.js";
import { pickVersion, pythonLimits } from "./versions.js";

type Table = Record<string, unknown>;
const table = (value: unknown): Table => (value && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {});
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
/** The package a requirement line names, or undefined for options, paths and URLs. */
const packageName = (line: string) => /^\s*([A-Za-z0-9][\w.-]{0,99})\s*(?:$|[[=<>!~;,@ ])/.exec(line.slice(0, 500))?.[1]?.toLowerCase().replace(/[-_.]+/g, "-");
const DOTTED = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

export async function pythonApp(folder: Folder): Promise<ProfiledApp> {
  const { root, files, source } = folder;
  const dependencies = new Map<string, string>();
  const add = (names: Array<string | undefined>, from: string) => { for (const name of names) if (name && !dependencies.has(name)) dependencies.set(name, from); };
  for (const file of [...files].filter((name) => /^requirements[^/]*\.txt$/.test(name)).sort()) add(((await folder.read(file)) ?? "").split(/\r?\n/).map(packageName), file);

  let project: Table = {};
  for (const file of ["pyproject.toml", "Pipfile"]) {
    if (!files.has(file)) continue;
    let data: Table;
    try { data = parse((await folder.read(file)) ?? "") as Table; }
    catch { return unsupported(root, "python", `${file} could not be read.`); }
    if (file === "Pipfile") { add(Object.keys(table(data.packages)).map(packageName), file); add(Object.keys(table(data["dev-packages"])).map(packageName), file); continue; }
    project = data;
    const poetry = table(table(data.tool).poetry);
    add(strings(table(data.project).dependencies).map(packageName), file);
    add(Object.keys(table(poetry.dependencies)).map(packageName), file);
    for (const group of Object.values({ ...table(table(data.project)["optional-dependencies"]), ...table(data["dependency-groups"]) })) add(strings(group).map(packageName), file);
    for (const group of Object.values(table(poetry.group))) add(Object.keys(table(table(group).dependencies)).map(packageName), file);
  }

  const declared = table(project.project).name ?? table(table(project.tool).poetry).name;
  const name = typeof declared === "string" && declared ? declared : root === "." ? "Repository" : posix.basename(root);
  // The code decides, because a project can list a framework it does not start.
  const started = (["FastAPI", "Flask"] as const).find((item) => dependencies.has(item.toLowerCase()) && source.pythonApps.some((app) => app.framework === item));
  const framework = started ?? (["Django", "FastAPI", "Flask"] as const).find((item) => dependencies.has(item.toLowerCase()));
  if (!framework) return unsupported(root, "python", "No supported web framework was found. Bankai knows FastAPI, Flask and Django.", name);

  const image = await dockerfile(folder);
  const defaultPort = framework === "Flask" ? 5000 : 8000;
  const port = image.port ?? source.port ?? inferred(defaultPort, `${framework}'s default`);
  const manager = files.has("uv.lock") ? "uv" : files.has("poetry.lock") ? "poetry" : files.has("Pipfile.lock") ? "pipenv" : null;
  const run = manager ? `${manager} run ` : "";
  const install = manager === "uv" ? inferred("uv sync --frozen", "uv.lock")
    : manager === "poetry" ? inferred("poetry install", "poetry.lock")
    : manager === "pipenv" ? inferred("pipenv sync", "Pipfile.lock")
    : files.has("requirements.txt") ? inferred("pip install -r requirements.txt", "requirements.txt")
    : inferred(files.has("Pipfile") ? "pipenv install" : "pip install .", files.has("Pipfile") ? "Pipfile" : "pyproject.toml");
  // Without a lockfile, only exact versions in requirements.txt give the same packages every time.
  const pinned = files.has("requirements.txt") && ((await folder.read("requirements.txt")) ?? "").split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trim()).filter(Boolean).every((line) => /^[\w.[\],-]+\s*===?\s*[\w.!+]+/.test(line));

  const pins = new Map(((await folder.read("requirements.txt")) ?? "").split(/\r?\n/).flatMap((line): Array<[string, string]> => {
    const exact = /===?\s{0,5}(\d{1,4}(?:\.\d{1,6}){0,3})\s*(?:[;#].*)?$/.exec(line.slice(0, 500))?.[1];
    const dependency = packageName(line);
    return exact && dependency ? [[dependency, exact]] : [];
  }));
  const first = async (file: string) => version((await folder.read(file))?.split(/\r?\n/)[0]?.replace(/^python-/, ""), file);
  const stated = [await first(".python-version"), await first("runtime.txt"),
    version(table(project.project)["requires-python"] ?? table(table(table(project.tool).poetry).dependencies).python, "pyproject.toml"), image.image("python")];
  const picked = pickVersion("python", stated, pythonLimits(pins));
  const app = {
    root, ecosystem: "python" as const, name: name.slice(0, 300), supported: true, reason: null,
    framework: inferred(framework, `${dependencies.get(framework.toLowerCase())}: ${framework.toLowerCase()}`),
    runtime: stated.find((item) => item !== null) ?? null,
    version: picked.version, versionProblem: picked.problem,
    install, build: null,
    start: start(folder, framework, port.value, run),
    test: test(folder, framework, dependencies, run),
    port,
    services: await services(folder, dependencies.keys(), "dependencies"),
    settings: await settings(folder),
    routes: source.routes,
  };
  return { ...app, missing: missing(app, manager !== null || pinned) };
}

function start(folder: Folder, framework: string, port: number, run: string): ProfiledApp["start"] {
  if (framework === "Django") return folder.files.has("manage.py") ? inferred(`${run || ""}python manage.py runserver 0.0.0.0:${port}`, "manage.py") : null;
  // The file closest to the top is the one meant to be started.
  const app = folder.source.pythonApps.filter((item) => item.framework === framework).sort((a, b) => a.file.split("/").length - b.file.split("/").length || a.file.localeCompare(b.file))[0];
  if (!app) return null;
  const source = app.file.replace(/^src\//, "");
  const module = source.replace(/(\/__init__)?\.py$/, "").replaceAll("/", ".");
  if (!DOTTED.test(module) || !DOTTED.test(app.variable)) return null;
  const folderOption = source === app.file ? "" : " --app-dir src";
  if (framework === "FastAPI") return inferred(`${run}uvicorn ${module}:${app.variable}${folderOption} --host 0.0.0.0 --port ${port}`, app.file);
  // Flask has no option for the folder.
  return folderOption ? null : inferred(`${run}flask --app ${module}:${app.variable} run --host 0.0.0.0 --port ${port}`, app.file);
}

function test(folder: Folder, framework: string, dependencies: Map<string, string>, run: string): ProfiledApp["test"] {
  if (dependencies.has("pytest")) return inferred(`${run}python -m pytest`, `${dependencies.get("pytest")}: pytest`);
  if (framework === "Django" && folder.files.has("manage.py")) return inferred(`${run}python manage.py test`, "manage.py");
  const file = folder.all.find((path) => /(^|\/)test_[^/]*\.py$/.test(path));
  return file ? inferred(`${run}python -m unittest discover`, posix.relative(folder.root, file)) : null;
}
