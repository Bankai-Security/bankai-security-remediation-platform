// How each package manager rebuilds its lockfile without installing anything or running project
// scripts, and how it raises one package when the regenerated lockfile left it below the version
// the fix asked for. Every command runs in the project's directory inside the job's repository copy.
import { posix } from "node:path";
import type { Project } from "./projects.js";
import { PIP_COMPILE_HEADER } from "./projects.js";
import type { RunResult } from "./exec.js";
import type { RaisedPackage } from "./versions.js";

export interface Ctx {
  run(command: string, args: string[], cwd: string, options?: { timeoutMs?: number }): Promise<RunResult>;
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
  /** Content at the commit the fix is based on (null when the file did not exist there). */
  base(path: string): string | null;
  list(dir: string): string[];
  note(text: string): void;
  tmp(name: string): string;
}

export interface Manager {
  label: string;
  /** osv-scanner ecosystem whose lockfile parser reads this project's lockfile; null skips the check. */
  ecosystem: string | null;
  /** How osv-scanner should parse the lockfile ("parseAs" for -L). */
  parseAs?: (project: Project) => string;
  /** Files the tool may write; anything else it touches is discarded. */
  outputs(project: Project, ctx: Ctx): string[];
  /** Files reset to the base commit before regenerating (the model's edits to them are not trusted). */
  restore(project: Project): string[];
  regenerate(project: Project, ctx: Ctx): Promise<void>;
  /** Ways to raise packages the regenerated lockfile left too low, tried in order. */
  upgrades?: Array<(project: Project, ctx: Ctx, packages: RaisedPackage[]) => Promise<void>>;
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const names = (packages: RaisedPackage[]) => [...new Set(packages.map((pkg) => pkg.name))];

function json(content: string | null): Record<string, unknown> | null {
  if (!content) return null;
  try {
    const value = JSON.parse(content) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** packageManager from the nearest package.json, e.g. ["pnpm", "8.15.9"]. Only exact versions are honoured. */
function declaredManager(ctx: Ctx, dir: string): [string, string] | null {
  const field = json(ctx.read(join(dir, "package.json")))?.packageManager;
  if (typeof field !== "string") return null;
  const match = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\+.*)?$/.exec(field);
  return match ? [match[1]!, match[2]!] : null;
}

// ---- npm ---------------------------------------------------------------------------------------

function npmCommand(project: Project, ctx: Ctx): { command: string; prefix: string[]; flags: string[] } {
  const declared = declaredManager(ctx, project.dir);
  const lockVersion = json(ctx.base(project.lockfile) ?? ctx.read(project.lockfile))?.lockfileVersion;
  if (declared?.[0] === "npm") return { command: "npx", prefix: ["--yes", `npm@${declared[1]}`], flags: [] };
  if (lockVersion === 1) return { command: "npx", prefix: ["--yes", "npm@6.14.18"], flags: [] };
  return { command: "npm", prefix: [], flags: lockVersion === 2 ? ["--lockfile-version", "2"] : [] };
}

async function npmInstall(project: Project, ctx: Ctx, extra: string[] = []): Promise<void> {
  const npm = npmCommand(project, ctx);
  const args = [...npm.prefix, "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", ...npm.flags, ...extra];
  try {
    await ctx.run(npm.command, args, project.dir);
  } catch (error) {
    // A tree locked with --legacy-peer-deps cannot be resolved strictly; npm users retry the same way.
    if (!/ERESOLVE/.test(String((error as { output?: string }).output ?? ""))) throw error;
    ctx.note(`npm reported a peer-dependency conflict in ${project.lockfile}; resolved it with --legacy-peer-deps, as the existing lockfile was.`);
    await ctx.run(npm.command, [...args, "--legacy-peer-deps"], project.dir);
  }
}

/** Drops every copy of the named packages from an npm lockfile so npm resolves them afresh. */
export function dropNpmPackages(content: string, packageNames: string[]): string {
  const lock = JSON.parse(content) as { packages?: Record<string, unknown>; dependencies?: Record<string, unknown> };
  const wanted = new Set(packageNames);
  if (lock.packages) {
    for (const key of Object.keys(lock.packages)) {
      const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
      if (key.includes("node_modules/") && wanted.has(name)) delete lock.packages[key];
    }
  }
  const prune = (tree: Record<string, unknown> | undefined) => {
    if (!tree) return;
    for (const [name, node] of Object.entries(tree)) {
      if (wanted.has(name)) delete tree[name];
      else prune((node as { dependencies?: Record<string, unknown> }).dependencies);
    }
  };
  prune(lock.dependencies);
  const indent = /^\{\r?\n([ \t]+)"/.exec(content)?.[1] ?? "  ";
  return `${JSON.stringify(lock, null, indent)}\n`;
}

const npm: Manager = {
  label: "npm",
  ecosystem: "npm",
  parseAs: () => "package-lock.json",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: (project, ctx) => npmInstall(project, ctx),
  upgrades: [
    async (project, ctx, packages) => {
      const npmCmd = npmCommand(project, ctx);
      await ctx.run(npmCmd.command, [...npmCmd.prefix, "update", ...names(packages), "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", ...npmCmd.flags], project.dir);
    },
    async (project, ctx, packages) => {
      const current = ctx.read(project.lockfile);
      if (!current) return;
      ctx.write(project.lockfile, dropNpmPackages(current, names(packages)));
      await npmInstall(project, ctx);
    },
  ],
};

// ---- pnpm --------------------------------------------------------------------------------------

function pnpmVersion(project: Project, ctx: Ctx): string {
  const declared = declaredManager(ctx, project.dir);
  if (declared?.[0] === "pnpm") return declared[1];
  const lock = ctx.base(project.lockfile) ?? ctx.read(project.lockfile) ?? "";
  const version = /^lockfileVersion:\s*['"]?([\d.]+)/m.exec(lock)?.[1] ?? "9.0";
  if (version.startsWith("5")) return "7.33.7";
  if (version.startsWith("6")) return "8.15.9";
  return "9.15.9";
}

const pnpm: Manager = {
  label: "pnpm",
  ecosystem: "npm",
  parseAs: () => "pnpm-lock.yaml",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => {
    await ctx.run("corepack", [`pnpm@${pnpmVersion(project, ctx)}`, "install", "--lockfile-only", "--ignore-scripts", "--ignore-pnpmfile", "--no-frozen-lockfile", `--store-dir=${ctx.tmp("pnpm-store")}`], project.dir);
  },
  upgrades: [
    async (project, ctx, packages) => {
      await ctx.run("corepack", [`pnpm@${pnpmVersion(project, ctx)}`, "update", ...names(packages), "--recursive", "--depth=Infinity", "--lockfile-only", "--ignore-scripts", "--ignore-pnpmfile", `--store-dir=${ctx.tmp("pnpm-store")}`], project.dir);
    },
  ],
};

// ---- Yarn (classic and Berry) ------------------------------------------------------------------

const isBerry = (lock: string | null) => /^__metadata:/m.test(lock ?? "");

function yarnVersion(project: Project, ctx: Ctx): string {
  const declared = declaredManager(ctx, project.dir);
  if (declared?.[0] === "yarn") return declared[1];
  const lock = ctx.base(project.lockfile) ?? ctx.read(project.lockfile);
  if (!isBerry(lock)) return "1.22.22";
  const metadata = Number(/^\s+version:\s*(\d+)/m.exec(lock!.slice(lock!.indexOf("__metadata:")))?.[1] ?? 8);
  return metadata >= 8 ? "4.19.0" : "3.8.7";
}

/** Removes yarnPath and plugins from .yarnrc.yml: both load JavaScript from the repository. */
export function sanitizeYarnrc(content: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of content.split(/\r?\n/)) {
    // A skipped key's block continues on indented lines and "- item" lines.
    if (skipping && (/^[\s-]/.test(line) || line === "")) continue;
    skipping = /^(yarnPath|plugins)\s*:/.test(line);
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

/** Removes the entries for the named packages from a Yarn classic lockfile so Yarn resolves them afresh. */
export function dropYarnClassicPackages(content: string, packageNames: string[]): string {
  const wanted = new Set(packageNames);
  const blocks = content.split(/\n(?=\S)/);
  return blocks.filter((block) => {
    const header = block.split("\n", 1)[0]!;
    if (header.startsWith("#") || !header.trimEnd().endsWith(":")) return true;
    const specs = header.replace(/:\s*$/, "").split(/,\s*/).map((spec) => spec.replace(/^"|"$/g, ""));
    return !specs.some((spec) => wanted.has(spec.slice(0, spec.lastIndexOf("@") > 0 ? spec.lastIndexOf("@") : spec.length)));
  }).join("\n");
}

function yarnBerryPrepare(project: Project, ctx: Ctx): void {
  const rc = join(project.dir, ".yarnrc.yml");
  const content = ctx.read(rc);
  if (content) ctx.write(rc, sanitizeYarnrc(content));
}

const yarn: Manager = {
  label: "Yarn",
  ecosystem: "npm",
  parseAs: () => "yarn.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => {
    const version = yarnVersion(project, ctx);
    if (version.startsWith("1.")) {
      await ctx.run("corepack", [`yarn@${version}`, "install", "--ignore-scripts", "--ignore-engines", "--non-interactive", "--no-progress", "--modules-folder", ctx.tmp("yarn-modules"), "--network-timeout", "300000"], project.dir);
    } else {
      yarnBerryPrepare(project, ctx);
      await ctx.run("corepack", [`yarn@${version}`, "install", "--mode=update-lockfile"], project.dir);
    }
  },
  upgrades: [
    async (project, ctx, packages) => {
      const version = yarnVersion(project, ctx);
      if (version.startsWith("1.")) {
        const current = ctx.read(project.lockfile);
        if (!current) return;
        ctx.write(project.lockfile, dropYarnClassicPackages(current, names(packages)));
        await ctx.run("corepack", [`yarn@${version}`, "install", "--ignore-scripts", "--ignore-engines", "--non-interactive", "--no-progress", "--modules-folder", ctx.tmp("yarn-modules"), "--network-timeout", "300000"], project.dir);
      } else {
        await ctx.run("corepack", [`yarn@${version}`, "up", "--recursive", ...names(packages), "--mode=update-lockfile"], project.dir);
      }
    },
  ],
};

// ---- Bun ---------------------------------------------------------------------------------------

const bun: Manager = {
  label: "Bun",
  ecosystem: "npm",
  parseAs: () => "bun.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => {
    if (project.lockfile.endsWith(".lockb")) throw new Error("bun.lockb is a binary lockfile; Bankai can only rebuild the text bun.lock format. Migrate with `bun install --save-text-lockfile`.");
    await ctx.run("bun", ["install", "--lockfile-only", "--ignore-scripts", "--no-progress"], project.dir);
  },
  upgrades: [
    async (project, ctx, packages) => {
      await ctx.run("bun", ["update", ...names(packages), "--lockfile-only", "--ignore-scripts", "--no-progress"], project.dir);
    },
  ],
};

// ---- Python ------------------------------------------------------------------------------------

const uv: Manager = {
  label: "uv",
  ecosystem: "PyPI",
  parseAs: () => "uv.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => { await ctx.run("uv", ["lock"], project.dir); },
  upgrades: [async (project, ctx, packages) => { await ctx.run("uv", ["lock", ...names(packages).flatMap((name) => ["--upgrade-package", name])], project.dir); }],
};

const poetry: Manager = {
  label: "Poetry",
  ecosystem: "PyPI",
  parseAs: () => "poetry.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => { await ctx.run("poetry", ["lock", "--no-interaction"], project.dir); },
  upgrades: [async (project, ctx, packages) => { await ctx.run("poetry", ["update", ...names(packages), "--lock", "--no-interaction"], project.dir); }],
};

const pdm: Manager = {
  label: "PDM",
  ecosystem: "PyPI",
  parseAs: () => "pdm.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => { await ctx.run("pdm", ["lock", "--update-reuse"], project.dir); },
  upgrades: [async (project, ctx, packages) => { await ctx.run("pdm", ["update", "--no-sync", ...names(packages)], project.dir); }],
};

/** Package sections of a Pipfile, keyed "section:normalised-name", enough to tell which entries changed. */
export function pipfilePackages(content: string | null): Map<string, { name: string; spec: string }> {
  const out = new Map<string, { name: string; spec: string }>();
  let section = "";
  for (const raw of (content ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { section = header[1]!; continue; }
    if (section !== "packages" && section !== "dev-packages") continue;
    const entry = /^"?([A-Za-z0-9_.\-]+)"?\s*=\s*(.+)$/.exec(line);
    if (entry) out.set(`${section}:${entry[1]!.toLowerCase().replace(/[-_.]+/g, "-")}`, { name: entry[1]!, spec: entry[2]!.trim() });
  }
  return out;
}

/** The requirement `pipenv upgrade` needs to honour a Pipfile entry: `upgrade name` alone takes the newest release. */
export function pipfileRequirement(entry: { name: string; spec: string }): string {
  const quoted = /^"([^"]*)"$|^'([^']*)'$/.exec(entry.spec);
  const version = quoted ? (quoted[1] ?? quoted[2] ?? "") : /\bversion\s*=\s*"([^"]*)"/.exec(entry.spec)?.[1] ?? "*";
  return version === "*" || version === "" ? entry.name : `${entry.name}${version}`;
}

async function pythonFor(ctx: Ctx, dir: string, version: string | null): Promise<string[]> {
  if (!version) return [];
  await ctx.run("uv", ["python", "install", version], dir);
  const found = await ctx.run("uv", ["python", "find", version], dir);
  return ["--python", found.stdout.trim()];
}

const pipenv: Manager = {
  label: "Pipenv",
  ecosystem: "PyPI",
  parseAs: () => "Pipfile.lock",
  outputs: (project) => [join(project.dir, "Pipfile"), project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => {
    const pipfile = join(project.dir, "Pipfile");
    const before = pipfilePackages(ctx.base(pipfile));
    const after = pipfilePackages(ctx.read(pipfile));
    const requires = /python_version\s*=\s*"([\d.]+)"/.exec(ctx.read(pipfile) ?? "")?.[1] ?? null;
    const python = await pythonFor(ctx, project.dir, requires);
    const changed = [...after.entries()].filter(([key, entry]) => before.get(key)?.spec !== entry.spec).map(([, entry]) => pipfileRequirement(entry));
    const removed = [...before.keys()].some((key) => !after.has(key));
    const otherChanges = (ctx.base(pipfile) ?? "") !== (ctx.read(pipfile) ?? "") && !changed.length;
    // `pipenv lock` re-resolves everything; `upgrade` moves only the entries the fix changed.
    if (removed || otherChanges || !ctx.base(project.lockfile)) await ctx.run("pipenv", [...python, "lock"], project.dir);
    else if (changed.length) await ctx.run("pipenv", [...python, "upgrade", ...changed], project.dir);
  },
  upgrades: [async (project, ctx, packages) => { await ctx.run("pipenv", ["upgrade", ...names(packages)], project.dir); }],
};

/** The compile command a pip-compile or `uv pip compile` header records, as argv. */
export function compileCommand(content: string): { tool: "pip-compile" | "uv"; args: string[]; python: string | null } | null {
  if (!PIP_COMPILE_HEADER.test(content)) return null;
  const lines = content.split(/\r?\n/).slice(0, 20);
  const python = /autogenerated by pip-compile with (?:Python|python) ([\d.]+)/.exec(lines.join("\n"))?.[1] ?? null;
  for (const line of lines) {
    const match = /^#\s+(pip-compile|uv pip compile)(\s.*)?$/.exec(line);
    if (!match) continue;
    const argv = (match[2] ?? "").match(/"[^"]*"|'[^']*'|\S+/g)?.map((arg) => arg.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
    // Upgrading everything is never what a security fix wants.
    const args: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-U" || arg === "--upgrade") continue;
      if (arg === "-P" || arg === "--upgrade-package") { i++; continue; }
      if (arg.startsWith("--upgrade-package=")) continue;
      args.push(arg);
    }
    return { tool: match[1] === "uv pip compile" ? "uv" : "pip-compile", args, python };
  }
  return { tool: "pip-compile", args: [], python };
}

async function pipCompile(project: Project, ctx: Ctx, upgrade: string[]): Promise<void> {
  const proposed = ctx.base(project.lockfile) ?? ctx.read(project.lockfile) ?? "";
  const command = compileCommand(proposed) ?? { tool: "pip-compile" as const, args: [], python: null };
  const output = posix.basename(project.lockfile);
  const args = [...command.args];
  if (!args.some((arg) => arg === "-o" || arg.startsWith("--output-file"))) args.push(`--output-file=${output}`);
  if (!args.some((arg) => !arg.startsWith("-") && /\.(in|txt|toml|cfg|py)$/.test(arg))) {
    const source = output.replace(/\.txt$/, ".in");
    if (ctx.read(join(project.dir, source)) !== null) args.push(source);
  }
  const upgrades = upgrade.flatMap((name) => ["--upgrade-package", name]);
  if (command.tool === "uv") await ctx.run("uv", ["pip", "compile", ...args, ...upgrades], project.dir);
  else await ctx.run("uvx", [...(command.python ? ["--python", command.python] : []), "--from", "pip-tools==7.7.0", "pip-compile", "--quiet", ...args, ...upgrades], project.dir);
}

const pipCompileManager: Manager = {
  label: "pip-compile",
  ecosystem: "PyPI",
  parseAs: () => "requirements.txt",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: (project, ctx) => pipCompile(project, ctx, []),
  upgrades: [(project, ctx, packages) => pipCompile(project, ctx, names(packages))],
};

/** A hand-maintained requirements file is the manifest itself: check that pip can resolve it. */
const requirements: Manager = {
  label: "pip",
  ecosystem: null,
  outputs: () => [],
  restore: () => [],
  regenerate: async (project, ctx) => {
    const pinned = (ctx.read(join(project.dir, ".python-version")) ?? ctx.read(join(project.dir, "runtime.txt")) ?? "").match(/(\d+\.\d+)/)?.[1];
    try {
      await ctx.run("uv", ["pip", "compile", posix.basename(project.lockfile), "--quiet", "--no-header", "--output-file", ctx.tmp("requirements-check.txt"), ...(pinned ? ["--python-version", pinned] : [])], project.dir);
    } catch (error) {
      const output = String((error as { output?: string }).output ?? "");
      if (/No solution found|unsatisfiable|conflict/i.test(output)) throw error;
      ctx.note(`Bankai could not confirm that ${project.lockfile} resolves (${output.trim().split("\n").pop()?.slice(0, 200) ?? "unknown error"}); CI will check it.`);
    }
  },
};

// ---- Rust, Go, Ruby, PHP -----------------------------------------------------------------------

/** Every locked version of a crate in Cargo.lock. */
export function cargoVersions(content: string, name: string): string[] {
  const out: string[] = [];
  for (const block of content.split(/\n\[\[package\]\]\n/)) {
    if (new RegExp(`^name = "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"$`, "m").test(block)) {
      const version = /^version = "([^"]+)"$/m.exec(block)?.[1];
      if (version) out.push(version);
    }
  }
  return out;
}

const cargo: Manager = {
  label: "Cargo",
  ecosystem: "crates.io",
  parseAs: () => "Cargo.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => { await ctx.run("cargo", ["update", "--workspace"], project.dir); },
  upgrades: [
    async (project, ctx, packages) => {
      // With several copies of a crate locked, cargo needs name@version for each copy to move.
      const lock = ctx.read(project.lockfile) ?? "";
      for (const pkg of packages) {
        const stale = cargoVersions(lock, pkg.name).filter((version) => version !== pkg.to);
        const specs = stale.length > 1 ? stale.map((version) => `${pkg.name}@${version}`) : [pkg.name];
        for (const spec of specs) await ctx.run("cargo", ["update", "--package", spec], project.dir);
      }
    },
  ],
};

const go: Manager = {
  label: "Go modules",
  ecosystem: null, // go.mod is the manifest: the versions it requires are the fix itself
  outputs: (project, ctx) => {
    const vendor = join(project.dir, "vendor");
    return [join(project.dir, "go.mod"), join(project.dir, "go.sum"), ...(ctx.read(join(vendor, "modules.txt")) !== null ? ctx.list(vendor) : [])];
  },
  restore: (project) => [join(project.dir, "go.sum")],
  regenerate: async (project, ctx) => {
    await ctx.run("go", ["mod", "tidy"], project.dir);
    if (ctx.read(join(project.dir, "vendor/modules.txt")) !== null) await ctx.run("go", ["mod", "vendor"], project.dir);
  },
};

const bundler: Manager = {
  label: "Bundler",
  ecosystem: "RubyGems",
  parseAs: () => "Gemfile.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => { await ctx.run("bundle", ["lock"], project.dir); },
  upgrades: [async (project, ctx, packages) => { await ctx.run("bundle", ["lock", "--update", ...names(packages)], project.dir); }],
};

const COMPOSER_FLAGS = ["--no-install", "--no-scripts", "--no-plugins", "--no-autoloader", "--ignore-platform-reqs", "--no-progress", "--no-interaction"];

/** Packages whose constraint composer.json added, changed or removed. */
export function composerChanges(base: string | null, next: string | null): string[] {
  const read = (content: string | null) => {
    const manifest = json(content) ?? {};
    return { ...(manifest.require as Record<string, string> | undefined), ...(manifest["require-dev"] as Record<string, string> | undefined) };
  };
  const before = read(base);
  const after = read(next);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => before[name] !== after[name] && name.includes("/"))
    .sort();
}

const composer: Manager = {
  label: "Composer",
  ecosystem: "Packagist",
  parseAs: () => "composer.lock",
  outputs: (project) => [project.lockfile],
  restore: (project) => [project.lockfile],
  regenerate: async (project, ctx) => {
    const manifest = join(project.dir, "composer.json");
    const changed = composerChanges(ctx.base(manifest), ctx.read(manifest));
    if (changed.length) await ctx.run("composer", ["update", ...changed, "--with-all-dependencies", "--minimal-changes", ...COMPOSER_FLAGS], project.dir);
    else await ctx.run("composer", ["update", "--lock", ...COMPOSER_FLAGS], project.dir);
  },
  upgrades: [async (project, ctx, packages) => { await ctx.run("composer", ["update", ...names(packages), "--with-dependencies", ...COMPOSER_FLAGS], project.dir); }],
};

export const MANAGERS: Record<Exclude<Project["manager"], "unsupported">, Manager> = {
  npm, pnpm, yarn, bun, uv, poetry, pdm, pipenv, "pip-compile": pipCompileManager, requirements, cargo, go, bundler, composer,
};
