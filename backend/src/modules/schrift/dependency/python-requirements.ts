// Resolves a scanned repository's requirements files without running any of its code. pip never sees the
// repository: it gets a file Bankai writes, holding only plain package names and versions, and may use prebuilt
// packages (wheels) only. Options, paths and URLs from the repository are never passed on.
import { readFile, realpath, rm, stat, writeFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

const MAX_FILES = 50;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE = 2_000;
const MAX_ATTEMPTS = 20;

const REQUIREMENT = /^([A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?) ?(\[[\w ,.-]*\])? ?((?:(?:===|[=<>!~]=|[<>]) ?[\w.*+!]+(?:-[\w.]+)* ?,? ?)*)(?:; ?([\w .'"()<>=!~,+-]+))?$/;
const PINNED = /^===? ?[^*, ]+$/;

export interface Requirement { name: string; extras: string; specifier: string; marker: string }
export interface Requirements { requirements: Requirement[]; constraints: Requirement[]; skipped: number }
export interface ResolvedRequirements {
  /** `name==version` lines that pip-audit can check without pip. */
  lines: string[];
  /** Normalized names in `lines`. */
  checked: string[];
  /** Why the check is incomplete, or null when it covers everything. */
  partial: string | null;
}
type Run = (command: string, args: string[], cwd: string) => Promise<{ stdout: string }>;

export const normalizeName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
const format = (item: Requirement) => `${item.name}${item.extras}${item.specifier}${item.marker ? ` ; ${item.marker}` : ""}`;
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

export function parseRequirement(line: string): Requirement | null {
  const match = REQUIREMENT.exec(line);
  return match && { name: match[1]!, extras: match[2] ?? "", specifier: match[3]!.trim().replace(/,$/, ""), marker: match[4]?.trim() ?? "" };
}

/** Removes links that lead out of the repository, so no scanner reads (and reports) a file of this computer. */
export async function removeEscapingLinks(root: string): Promise<void> {
  const realRoot = await realpath(root);
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const path = join(entry.parentPath, entry.name);
    const target = await realpath(path).catch(() => null);
    if (!target || !inside(realRoot, target)) await rm(path, { force: true });
  }
}

/** Reads a requirements file and the files it includes, as long as they are in the repository. */
export async function readRequirements(root: string, file: string): Promise<Requirements> {
  const realRoot = await realpath(root);
  const out: Requirements = { requirements: [], constraints: [], skipped: 0 };
  const seen = new Set<string>();
  const added = new Set<string>();

  const read = async (path: string, constraint: boolean): Promise<void> => {
    const real = await realpath(path).catch(() => null);
    const key = `${constraint}:${real}`;
    if (seen.has(key)) return;
    const info = real && inside(realRoot, real) ? await stat(real) : null;
    if (!real || !info?.isFile() || info.size > MAX_FILE_BYTES || seen.size >= MAX_FILES) { out.skipped++; return; }
    seen.add(key);
    const bytes = await readFile(real);
    const text = (bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString("utf16le") : bytes.toString("utf8")).replace(/^\uFEFF/, "");
    for (const raw of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
      const whole = raw.replace(/(^|\s)#.*$/, "").replace(/\s+/g, " ").trim();
      if (!whole) continue;
      const include = /^(?:-(r|c) ?|--(requirement|constraint)[ =])(.+)$/.exec(whole);
      if (include) {
        await read(resolve(dirname(real), include[3]!), constraint || include[1] === "c" || include[2] === "constraint");
        continue;
      }
      if (/^(-e\b|--editable\b)/.test(whole)) { out.skipped++; continue; }
      if (whole.startsWith("-")) continue;
      // Per-package options such as --hash only matter when installing.
      const item = whole.length > MAX_LINE && !whole.includes(" --hash") ? null : parseRequirement(whole.replace(/ --[a-z].*$/, ""));
      if (!item) { out.skipped++; continue; }
      const text = `${constraint}:${format(item)}`;
      if (added.has(text)) continue;
      added.add(text);
      if (constraint) out.constraints.push({ ...item, extras: "" });
      else out.requirements.push(item);
    }
  };
  await read(resolve(root, file), false);
  return out;
}

/**
 * The exact versions pip would install. A package without a prebuilt version cannot be resolved without running
 * its code, so it is checked at its pinned version and its own dependencies are not.
 * `workspace` must be an empty folder outside the repository.
 */
export async function resolveRequirements(input: Requirements, workspace: string, run: Run): Promise<ResolvedRequirements> {
  let remaining = [...input.requirements];
  const direct: Requirement[] = [];
  let resolved: Array<{ name: string; version: string }> = [];
  const file = join(workspace, "requirements.txt");
  const args = ["install", "--isolated", "--dry-run", "--ignore-installed", "--only-binary", ":all:", "--no-input", "--disable-pip-version-check", "--quiet", "--report", "-", "-r", file];
  if (input.constraints.length) {
    await writeFile(join(workspace, "constraints.txt"), `${input.constraints.map(format).join("\n")}\n`);
    args.push("-c", join(workspace, "constraints.txt"));
  }
  for (let attempt = 0; remaining.length; attempt++) {
    await writeFile(file, `${remaining.map(format).join("\n")}\n`);
    try {
      const report = JSON.parse((await run("pip", args, workspace)).stdout) as { install: Array<{ metadata: { name: string; version: string } }> };
      resolved = report.install.map(({ metadata }) => ({ name: metadata.name, version: metadata.version }));
      break;
    } catch (error) {
      // "No matching distribution found for docopt>=0.6.2 (from num2words)"
      const missing = /No matching distribution found for ([A-Za-z0-9][\w.-]*)[^\n]*/.exec(error instanceof Error ? error.message : "");
      if (!missing) throw error;
      const parents = /\(from ([^()]+)\)/.exec(missing[0])?.[1]?.split(/->|,/).map((name) => name.trim().split(/[^\w.-]/)[0]!) ?? [];
      const blocked = [missing[1]!, ...parents].map(normalizeName).find((name) => remaining.some((item) => normalizeName(item.name) === name));
      const move = blocked && attempt < MAX_ATTEMPTS ? remaining.filter((item) => normalizeName(item.name) === blocked) : remaining;
      direct.push(...move);
      remaining = remaining.filter((item) => !move.includes(item));
    }
  }
  const pinned = direct.filter((item) => PINNED.test(item.specifier));
  const directNames = new Set(direct.map((item) => normalizeName(item.name)));
  const versions = resolved.filter((item) => !directNames.has(normalizeName(item.name)));
  const names = [...directNames];
  const partial = [
    names.length ? `the dependencies of ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""} (no prebuilt package)` : null,
    pinned.length < direct.length ? `${direct.length - pinned.length} unpinned package(s) without a prebuilt version` : null,
    input.skipped ? `local, linked or unreadable entries (${input.skipped})` : null,
  ].filter(Boolean).join("; ");
  return {
    lines: [...versions.map((item) => `${item.name}==${item.version}`), ...pinned.map((item) => format({ ...item, extras: "" }))],
    checked: [...new Set([...versions, ...pinned].map((item) => normalizeName(item.name)))],
    partial: partial ? `Not checked: ${partial}.` : null,
  };
}

/** Per requirements file that was only partly checked, the names that were. */
export type PartialPythonAudits = Record<string, string[]>;

/** Whether a finding missing from a scan shows it is gone, rather than that the scan could not look. */
export function absenceIsEvidence(partial: PartialPythonAudits | undefined, finding: { findingType?: string | null; component?: string | null; filePath?: string | null }): boolean {
  if (!partial || !Object.keys(partial).length) return true;
  if (finding.findingType?.trim().toLowerCase().replace(/[\s_]+/g, "-") !== "pip-audit") return true;
  const checked = finding.filePath ? partial[finding.filePath] : undefined;
  // Older findings carry a package name instead of the file.
  if (!checked) return /\.txt$/i.test(finding.filePath ?? "");
  return checked.includes(normalizeName(finding.component ?? ""));
}

export const manifestPath = (root: string, file: string) => relative(root, resolve(root, file)).replaceAll("\\", "/");
