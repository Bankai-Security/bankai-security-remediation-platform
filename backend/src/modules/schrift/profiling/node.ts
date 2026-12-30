import { posix } from "node:path";
import { unsupported, type Folder } from "./profile.js";
import { dockerfile, inferred, missing, services, settings, version } from "./shared.js";
import { MAX_ROUTES, type ProfiledApp } from "./types.js";
import { pickVersion, type Limit } from "./versions.js";

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
/** In this order, because a Nest or Next app also depends on Express or React. */
const FRAMEWORKS: Array<[string, string, number | null]> = [["next", "Next.js", 3000], ["@nestjs/core", "NestJS", 3000], ["fastify", "Fastify", null], ["express", "Express", null]];
const LOCKFILES: Record<string, Manager> = { "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "package-lock.json": "npm", "npm-shrinkwrap.json": "npm" };
type Manager = "npm" | "yarn" | "pnpm";

/** `workspaces` says that this folder joins several packages. Such a folder without a web framework is not an app itself. */
export async function nodeApp(folder: Folder): Promise<{ app: ProfiledApp | null; workspaces: boolean }> {
  let manifest: Json;
  try { manifest = object(JSON.parse((await folder.read("package.json")) ?? "")); }
  catch { return { app: unsupported(folder.root, "node", "package.json could not be read."), workspaces: false }; }
  const workspaces = Boolean(manifest.workspaces) || folder.files.has("pnpm-workspace.yaml");
  const dependencies = { ...object(manifest.devDependencies), ...object(manifest.dependencies) };
  const name = typeof manifest.name === "string" && manifest.name ? manifest.name : undefined;
  const framework = FRAMEWORKS.find(([dependency]) => dependency in dependencies);
  if (!framework) {
    return { app: workspaces ? null : unsupported(folder.root, "node", "No supported web framework was found. Bankai knows Express, Fastify, NestJS and Next.js.", name), workspaces };
  }

  const scripts = object(manifest.scripts);
  const has = (script: string) => typeof scripts[script] === "string" && scripts[script] !== "" && !/no test specified/i.test(scripts[script] as string);
  const lock = folder.above(Object.keys(LOCKFILES));
  const declared = /^(npm|yarn|pnpm)@(\d+)/.exec(typeof manifest.packageManager === "string" ? manifest.packageManager : "");
  const manager = (declared?.[1] as Manager | undefined) ?? (lock ? LOCKFILES[lock.name]! : "npm");
  const locked = lock !== null && LOCKFILES[lock.name] === manager;
  const install = !locked ? `${manager} install`
    : manager === "npm" ? "npm ci"
    : manager === "pnpm" ? "pnpm install --frozen-lockfile"
    : Number(declared?.[2] ?? 1) > 1 ? "yarn install --immutable" : "yarn install --frozen-lockfile";
  const script = (key: string, command: string) => (has(key) ? inferred(command, `package.json: scripts.${key}`) : null);

  const image = await dockerfile(folder);
  const first = async (file: string) => version((await folder.read(file))?.split(/\r?\n/)[0], file);
  const nvmrc = await first(".nvmrc");
  const nodeVersion = await first(".node-version");
  const engines = version(object(manifest.engines).node, "package.json: engines");
  const picked = pickVersion("node", [nvmrc, nodeVersion, engines, image.image("node")], await lockfileLimit(folder, lock));
  const app = {
    root: folder.root, ecosystem: "node" as const, name: (name ?? (folder.root === "." ? "Repository" : posix.basename(folder.root))).slice(0, 300), supported: true, reason: null,
    framework: inferred(framework[1], `package.json: ${framework[0]}`),
    runtime: nvmrc ?? nodeVersion ?? engines ?? image.image("node"),
    version: picked.version, versionProblem: picked.problem,
    install: inferred(install, lock && locked ? posix.relative(folder.root, posix.join(lock.root, lock.name)) : "package.json"),
    build: script("build", `${manager} run build`),
    start: script("start", `${manager} start`),
    test: script("test", `${manager} test`),
    port: image.port ?? folder.source.port ?? (framework[2] ? inferred(framework[2], `${framework[1]}'s default`) : null),
    services: await services(folder, Object.keys(object(manifest.dependencies)), "package.json"),
    settings: await settings(folder),
    routes: framework[0] === "next" ? nextRoutes(folder) : folder.source.routes,
  };
  return { app: { ...app, missing: missing(app, locked) }, workspaces };
}

/** npm 6, which comes with Node 14, cannot read the newest form of its lockfile. */
async function lockfileLimit(folder: Folder, lock: { root: string; name: string } | null): Promise<Limit[]> {
  if (!lock || LOCKFILES[lock.name] !== "npm") return [];
  const path = posix.relative(folder.root, posix.join(lock.root, lock.name));
  const written = /"lockfileVersion"\s{0,5}:\s{0,5}(\d)/.exec(((await folder.read(path)) ?? "").slice(0, 2_000))?.[1];
  return Number(written) >= 3 ? [{ package: path, min: "16" }] : [];
}

/** Next.js makes a route of every file with a certain name. */
function nextRoutes(folder: Folder): ProfiledApp["routes"] {
  return folder.all.flatMap((path) => {
    const file = posix.relative(folder.root, path);
    const found = /^(?:src\/)?app\/((?:.*\/)?)(?:route|page)\.[jt]sx?$/.exec(file) ?? /^(?:src\/)?pages\/(.*?)(?:\/?index)?\.[jt]sx?$/.exec(file);
    if (!found || posix.basename(file).startsWith("_")) return [];
    const route = found[1]!.split("/").filter((part) => part && !/^\(.*\)$/.test(part)).join("/");
    return [{ method: "ALL", path: `/${route}`.slice(0, 300), file: file.slice(0, 300), line: 1, mounted: true, inputs: [] }];
  }).slice(0, MAX_ROUTES);
}
