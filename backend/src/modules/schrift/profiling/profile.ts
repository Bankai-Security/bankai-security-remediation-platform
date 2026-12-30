// Works out how a repository is built and run, by reading its files. It starts nothing: no install, no build, no import.
// The files are untrusted, so commands are put together here from fixed words and checked names, never copied.
import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { nodeApp } from "./node.js";
import { pythonApp } from "./python.js";
import { readSource, type SourceFacts } from "./source.js";
import { MAX_APPS, PROFILER_VERSION, type ProfiledApp, type RepoProfile } from "./types.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SOURCE_FILES = 5_000;
const FILES_AT_ONCE = 16;
const IGNORED = /(^|\/)(node_modules|bower_components|vendor|third_party|\.git|\.venv|venv|site-packages|dist|build|out|\.next|coverage|__pycache__|fixtures|testdata)\//;
const SOURCE = /\.(m|c)?[jt]sx?$|\.py$/;
const TEST = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[^/]+$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/;
const PYTHON_MANIFEST = /^(requirements\.txt|pyproject\.toml|Pipfile|manage\.py)$/;
const OTHER: Array<[RegExp, string]> = [
  [/^go\.mod$/, "Go"], [/^(pom\.xml|build\.gradle(\.kts)?)$/, "Java"], [/^Cargo\.toml$/, "Rust"],
  [/^Gemfile$/, "Ruby"], [/^composer\.json$/, "PHP"], [/\.(cs|fs|vb)proj$/, ".NET"],
];

/** One folder of the repository, as the detectors see it. */
export interface Folder {
  root: string;
  /** Names of the files directly in it. */
  files: Set<string>;
  /** Paths of every file that belongs to it, relative to the repository. */
  all: string[];
  source: SourceFacts;
  read(name: string): Promise<string | null>;
  /** The closest folder at or above this one that holds one of these files. */
  above(names: string[]): { root: string; name: string } | null;
}

export async function profileRepository(root: string, paths: string[]): Promise<RepoProfile> {
  const files = paths.filter((path) => !IGNORED.test(path)).sort();
  const known = new Set(files);
  const read = async (path: string): Promise<string | null> => {
    if (!known.has(path)) return null;
    const info = await lstat(join(root, path)).catch(() => null);
    if (!info?.isFile() || info.size > MAX_FILE_BYTES) return null;
    return (await readFile(join(root, path), "utf8")).replace(/^\uFEFF/, "");
  };

  const kinds = new Map<string, Set<string>>();
  for (const path of files) {
    const name = posix.basename(path);
    const kind = name === "package.json" ? "node" : PYTHON_MANIFEST.test(name) ? "python" : OTHER.find(([pattern]) => pattern.test(name))?.[1];
    if (kind) kinds.set(posix.dirname(path), (kinds.get(posix.dirname(path)) ?? new Set()).add(kind));
  }
  const roots = [...kinds.keys()].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  // A file belongs to the deepest folder that has a manifest.
  const byRoot = new Map<string, string[]>(roots.map((folder) => [folder, []]));
  for (const path of files) {
    for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
      const list = byRoot.get(folder);
      if (list) { list.push(path); break; }
      if (folder === ".") break;
    }
  }

  let left = MAX_SOURCE_FILES;
  let skipped = 0;
  const apps: ProfiledApp[] = [];
  let workspaces = false;
  for (const folder of roots) {
    if (apps.length >= MAX_APPS) break;
    const all = byRoot.get(folder)!;
    const sources = all.filter((path) => SOURCE.test(path) && !TEST.test(path));
    skipped += Math.max(0, sources.length - left);
    const source = await readSource(sources.slice(0, left), read, folder, FILES_AT_ONCE);
    left = Math.max(0, left - sources.length);
    const view: Folder = {
      root: folder, all, source,
      files: new Set(files.filter((path) => posix.dirname(path) === folder).map((path) => posix.basename(path))),
      read: (name) => read(posix.join(folder, name)),
      above: (names) => {
        for (let at = folder; ; at = posix.dirname(at)) {
          const name = names.find((item) => known.has(posix.join(at, item)));
          if (name) return { root: at, name };
          if (at === ".") return null;
        }
      },
    };
    for (const kind of kinds.get(folder)!) {
      if (kind === "node") {
        const found = await nodeApp(view);
        workspaces ||= found.workspaces;
        if (found.app) apps.push(found.app);
      } else if (kind === "python") apps.push(await pythonApp(view));
      else apps.push(unsupported(folder, "other", `${kind} projects are not supported yet.`));
    }
  }
  const incomplete = roots.length > apps.length && apps.length >= MAX_APPS ? `Only the first ${MAX_APPS} projects were read.`
    : skipped ? `${skipped} source files were not read, because the repository is very large.` : null;
  return { version: PROFILER_VERSION, monorepo: workspaces || apps.length > 1, apps: apps.slice(0, MAX_APPS), incomplete };
}

const depth = (path: string) => (path === "." ? 0 : path.split("/").length);

export function unsupported(root: string, ecosystem: ProfiledApp["ecosystem"], reason: string, name = root === "." ? "Repository" : posix.basename(root)): ProfiledApp {
  return {
    root: root.slice(0, 300), ecosystem, name: name.slice(0, 300), supported: false, reason, framework: null, runtime: null, version: null, versionProblem: null,
    install: null, build: null, start: null, test: null, port: null, services: [], settings: [], routes: [], missing: [],
  };
}
