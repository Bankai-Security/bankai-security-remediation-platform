// One lockfile job: the repository at the fix's base commit is already extracted under `root`.
// Bankai's proposed changes are applied on top, every lockfile they affect is rebuilt by the real
// package manager from the base commit's lockfile (a model's own lockfile edits are never trusted),
// and packages the fix raised in a lockfile are checked to still be raised afterwards.
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandError, jobEnv, run } from "./exec.js";
import { MANAGERS, type Ctx, type Manager } from "./managers.js";
import { detectProjects, unsupportedLabel, type Project } from "./projects.js";
import { compareVersions, lowestVersions, raisedPackages, type LockedVersions, type RaisedPackage } from "./versions.js";

export interface Change {
  path: string;
  content?: string;
  delete?: boolean;
}

export interface OutputFile {
  path: string;
  content?: string;
  delete?: true;
}

export interface ProjectReport {
  manager: string;
  lockfile: string;
  status: "regenerated" | "unchanged" | "checked" | "unsupported" | "failed";
  detail?: string;
  /** Packages the fix raised, kept at or above the fix's version. */
  kept?: string[];
}

export type JobResult =
  | { ok: true; files: OutputFile[]; projects: ProjectReport[]; notes: string[] }
  | { ok: false; reason: string; projects: ProjectReport[]; notes: string[] };

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 40 * 1024 * 1024;

export function isSafeRelativePath(path: string): boolean {
  return Boolean(path) && path.length < 1024 && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0")
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Filesystem access confined to the repository copy: never through a symlink the repository contains. */
class Repo {
  constructor(readonly root: string) {}

  private check(path: string): string {
    if (!isSafeRelativePath(path)) throw new Error(`Refusing unsafe path ${JSON.stringify(path.slice(0, 120))}.`);
    let current = this.root;
    for (const part of path.split("/")) {
      current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink()) throw new Error(`${path} goes through a symbolic link; Bankai does not follow links in repositories.`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
    }
    return join(this.root, path);
  }

  read(path: string): string | null {
    try {
      const full = this.check(path);
      return lstatSync(full).isFile() ? readFileSync(full, "utf8") : null;
    } catch {
      return null;
    }
  }

  exists(path: string): boolean {
    return this.read(path) !== null;
  }

  write(path: string, content: string): void {
    const full = this.check(path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  remove(path: string): void {
    rmSync(this.check(path), { force: true });
  }

  listDir(dir: string): string[] {
    try {
      return readdirSync(dir ? this.check(dir) : this.root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  /** Every regular file under dir, recursively, as repository paths. */
  listTree(dir: string): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
      let entries;
      try { entries = readdirSync(this.check(rel), { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile()) out.push(child);
      }
    };
    walk(dir);
    return out;
  }
}

/** The last meaningful lines of a tool's output, for a ticket message. */
export function summarize(error: unknown): string {
  const output = error instanceof CommandError ? error.output : error instanceof Error ? error.message : String(error);
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/).map((line) => line.trimEnd())
    .filter((line) => line.trim() && !/^\s*(at |npm (verb|timing|http)|│|\||[-=]{6,})/.test(line));
  const tail = lines.slice(-12).join("\n");
  const head = error instanceof CommandError ? `${error.message}: ` : "";
  return `${head}${tail.length > 1200 ? `…${tail.slice(-1200)}` : tail}`;
}

export async function runJob(root: string, jobDir: string, changes: Change[], deadline: number): Promise<JobResult> {
  const repo = new Repo(root);
  const env = jobEnv(jobDir);
  for (const dir of ["home", "tmp", "cache"]) mkdirSync(join(jobDir, dir), { recursive: true });
  writeFileSync(join(jobDir, "home", ".npmrc"), "");
  const notes: string[] = [];
  const projects: ProjectReport[] = [];

  // The base commit's content of every changed path, captured before the changes are applied.
  const baseOf = new Map<string, string | null>();
  for (const change of changes) {
    if (!isSafeRelativePath(change.path)) return { ok: false, reason: `The fix changes an unsafe path (${JSON.stringify(change.path.slice(0, 120))}).`, projects, notes };
    baseOf.set(change.path, repo.read(change.path));
  }
  try {
    for (const change of changes) {
      if (change.delete) repo.remove(change.path);
      else repo.write(change.path, change.content ?? "");
    }
  } catch (error) {
    return { ok: false, reason: summarize(error), projects, notes };
  }

  const deleted = new Set(changes.filter((change) => change.delete).map((change) => change.path));
  const found = detectProjects(repo, changes.map((change) => change.path), deleted, (dir) => repo.listDir(dir));
  let tmpCounter = 0;
  const ctx: Ctx = {
    run: (command, args, cwd, options) => run(command, args, { cwd: cwd ? join(root, cwd) : root, env, timeoutMs: options?.timeoutMs ?? COMMAND_TIMEOUT_MS, deadline }),
    read: (path) => repo.read(path),
    write: (path, content) => repo.write(path, content),
    remove: (path) => repo.remove(path),
    base: (path) => (baseOf.has(path) ? baseOf.get(path)! : repo.read(path)),
    list: (dir) => repo.listTree(dir),
    note: (text) => notes.push(text),
    tmp: (name) => join(jobDir, "tmp", `${++tmpCounter}-${name}`),
  };

  const files = new Map<string, OutputFile>();
  for (const project of found) {
    if (project.manager === "unsupported") {
      projects.push({ manager: unsupportedLabel(project.lockfile), lockfile: project.lockfile, status: "unsupported", detail: `Bankai cannot rebuild ${unsupportedLabel(project.lockfile)} lockfiles; it was committed as the fix wrote it.` });
      continue;
    }
    const manager = MANAGERS[project.manager];
    try {
      const report = await regenerateProject(project, manager, ctx, jobDir, deadline, env, files);
      projects.push(report);
    } catch (error) {
      const detail = summarize(error);
      projects.push({ manager: manager.label, lockfile: project.lockfile, status: "failed", detail });
      return { ok: false, reason: `${manager.label} could not rebuild ${project.lockfile} for this change: ${detail}`, projects, notes };
    }
  }

  const output = [...files.values()];
  const bytes = output.reduce((sum, file) => sum + (file.content?.length ?? 0), 0);
  if (bytes > MAX_OUTPUT_BYTES) return { ok: false, reason: `The rebuilt lockfiles total ${Math.round(bytes / 1e6)} MB, more than Bankai commits in one fix.`, projects, notes };
  return { ok: true, files: output, projects, notes };
}

async function regenerateProject(project: Project, manager: Manager, ctx: Ctx, jobDir: string, deadline: number, env: NodeJS.ProcessEnv, files: Map<string, OutputFile>): Promise<ProjectReport> {
  const proposed = new Map<string, string | null>();
  for (const path of manager.outputs(project, ctx)) proposed.set(path, ctx.read(path));

  // What the fix meant to raise, read from its own lockfile before that lockfile is discarded.
  let raised: RaisedPackage[] = [];
  const lockBase = ctx.base(project.lockfile);
  const lockProposed = ctx.read(project.lockfile);
  if (manager.ecosystem && manager.parseAs && lockBase && lockProposed && lockBase !== lockProposed) {
    try {
      const parseAs = manager.parseAs(project);
      raised = raisedPackages(
        await lockedVersions(manager.ecosystem, parseAs, lockBase, jobDir, deadline, env),
        await lockedVersions(manager.ecosystem, parseAs, lockProposed, jobDir, deadline, env),
      );
    } catch (error) {
      ctx.note(`Bankai could not read the versions the fix wrote into ${project.lockfile} (${summarize(error).split("\n").pop()}); it rebuilt the lockfile from the manifests alone.`);
    }
  }

  for (const path of manager.restore(project)) {
    const base = ctx.base(path);
    if (base === null) ctx.remove(path);
    else ctx.write(path, base);
  }
  await manager.regenerate(project, ctx);

  if (raised.length && manager.ecosystem && manager.parseAs) {
    const ecosystem = manager.ecosystem;
    const parseAs = manager.parseAs(project);
    const unmet = async () => {
      const content = ctx.read(project.lockfile);
      if (!content) return raised;
      const now = await lockedVersions(ecosystem, parseAs, content, jobDir, deadline, env);
      return raised.filter((pkg) => {
        const current = now.get(pkg.key);
        return current !== undefined && compareVersions(current.version, pkg.to) < 0;
      });
    };
    let missing = await unmet();
    let lastError: unknown = null;
    for (const upgrade of manager.upgrades ?? []) {
      if (!missing.length) break;
      try { await upgrade(project, ctx, missing); } catch (error) { lastError = error; }
      missing = await unmet();
    }
    if (missing.length) {
      const content = ctx.read(project.lockfile) ?? "";
      const now = await lockedVersions(ecosystem, parseAs, content, jobDir, deadline, env).catch(() => new Map() as LockedVersions);
      const list = missing.map((pkg) => `${pkg.name} ${now.get(pkg.key)?.version ?? "?"} (the fix needs ${pkg.to} or later)`).join(", ");
      throw new Error(`after rebuilding, ${list}. The packages that depend on it do not allow that version; add an override or resolution for it in the manifest.${lastError ? ` Last attempt: ${summarize(lastError)}` : ""}`);
    }
  }

  const after = manager.outputs(project, ctx);
  for (const path of new Set([...proposed.keys(), ...after])) {
    const now = ctx.read(path);
    const before = proposed.has(path) ? proposed.get(path)! : null;
    if (now === before) continue;
    if (now !== null && now.includes("\0")) throw new Error(`${path} is a binary file after rebuilding; Bankai only commits text lockfiles.`);
    files.set(path, now === null ? { path, delete: true } : { path, content: now });
  }
  const kept = raised.map((pkg) => `${pkg.name}@${pkg.to}`);
  const status: ProjectReport["status"] = after.length === 0 ? "checked" : ctx.read(project.lockfile) !== lockBase ? "regenerated" : "unchanged";
  return { manager: manager.label, lockfile: project.lockfile, status, ...(kept.length ? { kept } : {}) };
}

/** Lowest locked version of each package in a lockfile, read by osv-scanner's lockfile parsers. */
async function lockedVersions(ecosystem: string, parseAs: string, content: string, jobDir: string, deadline: number, env: NodeJS.ProcessEnv): Promise<LockedVersions> {
  const dir = join(jobDir, "tmp", `osv-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, parseAs);
  writeFileSync(file, content);
  try {
    // Offline, osv-scanner only parses the lockfile: it lists every package, then exits 127 because it
    // has no vulnerability database to match them against. The listing is all Bankai needs.
    const result = await run("osv-scanner", ["scan", "source", "--lockfile", `${parseAs}:${file}`, "--all-packages", "--offline", "--format", "json"], { cwd: dir, env, timeoutMs: 120_000, deadline, okCodes: [0, 1, 127, 128] });
    let report: { results?: Array<{ packages?: Array<{ package?: { name?: string; version?: string } }> }> };
    try { report = JSON.parse(result.stdout || "{}"); } catch { throw new Error(`osv-scanner printed no package list for ${parseAs}`); }
    const packages = (report.results ?? []).flatMap((entry) => entry.packages ?? []).map((pkg) => ({ name: pkg.package?.name ?? "", version: pkg.package?.version ?? "" }));
    if (!packages.length && content.trim().length > 200) throw new Error(`osv-scanner found no packages in ${parseAs}`);
    return lowestVersions(ecosystem, packages);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
