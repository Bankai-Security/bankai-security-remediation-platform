import { join, posix } from "node:path";
import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";
import type { run as runCommand } from "../core/process.js";

export const npmAuditArgs = (): string[] => ["audit", "--package-lock-only", "--json", "--userconfig", "/dev/null", "--registry", "https://registry.npmjs.org"];

// Findings in the root have always carried this name, also for an npm-shrinkwrap.json. It is part of their fingerprint.
const ROOT_LOCKFILE = "package-lock.json";

/** One lockfile per folder, the one npm reads. Lockfiles inside installed packages are not the repository's own. */
export function npmLockfiles(files: string[]): string[] {
  const byFolder = new Map<string, string>();
  for (const file of files.map((name) => name.replaceAll("\\", "/"))) {
    const name = posix.basename(file);
    if ((name !== "package-lock.json" && name !== "npm-shrinkwrap.json") || file.split("/").includes("node_modules")) continue;
    const folder = posix.dirname(file);
    if (folder === ".") byFolder.set(folder, ROOT_LOCKFILE);
    else if (name === "npm-shrinkwrap.json" || !byFolder.has(folder)) byFolder.set(folder, file);
  }
  return [...byFolder.values()];
}

/**
 * Audits each lockfile in its own folder. npm exits 1 both for vulnerabilities and for an error, so only the output
 * tells them apart. Throws when the registry or the root lockfile cannot be read. An unreadable lockfile in a subfolder,
 * such as a test fixture, would block every scan of the repository, so it is returned in `unread` instead.
 */
export async function auditNpmLockfiles(root: string, lockfiles: string[], run: typeof runCommand): Promise<{ reports: Array<{ lockfile: string; report: unknown }>; unread: string[] }> {
  const reports: Array<{ lockfile: string; report: unknown }> = []; const unread: string[] = [];
  for (const lockfile of lockfiles) {
    const folder = posix.dirname(lockfile);
    // Without --prefix, npm audits a parent folder when this one has no package.json.
    const args = folder === "." ? npmAuditArgs() : [...npmAuditArgs(), "--prefix", "."];
    const report = object(JSON.parse((await run("npm", args, join(root, folder), true)).stdout));
    if (!report.error && report.vulnerabilities) { reports.push({ lockfile, report }); continue; }
    // Only a failed request has a message beside the error.
    const requestFailure = str(report.message);
    if (folder !== "." && !requestFailure) { unread.push(lockfile); continue; }
    const error = object(report.error);
    const reason = requestFailure ?? ([str(error.code), str(error.summary)].filter(Boolean).join(": ") || "npm printed no report.");
    throw new Error(`npm audit could not check ${lockfile}: ${reason.slice(0, 300)}`);
  }
  return { reports, unread };
}

/** Whether npm audit could look where this finding was, so that its absence shows it is gone. */
export function npmLockfileWasRead(unread: string[] | undefined, finding: { findingType?: string | null; filePath?: string | null }): boolean {
  if (!unread?.length || finding.findingType?.trim().toLowerCase().replace(/[\s_]+/g, "-") !== "npm-audit") return true;
  if (!finding.filePath) return false;
  const folder = posix.dirname(finding.filePath);
  return !unread.some((lockfile) => posix.dirname(lockfile) === folder);
}

export function normalizeNpmAudit(data: unknown, add: AddFinding, lockfile = ROOT_LOCKFILE): void {
  const root = object(data);
  for (const [name, raw] of Object.entries(object(root.vulnerabilities))) { const v = object(raw); for (const via of arr(v.via)) { if (typeof via === "string") continue; const item = object(via); add({ id: str(item.url) || `npm:${name}`, title: str(item.title) || `${name} vulnerability`, severity: v.severity, path: lockfile, component: name, description: str(item.title), url: str(item.url), fixed: typeof v.fixAvailable === "object" ? String(object(v.fixAvailable).version ?? "") || null : null }); } }
}
