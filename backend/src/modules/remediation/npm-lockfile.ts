// Model-written npm lockfiles are never committed as-is. A remediation engine (Kido or the AI fixer)
// can bump a version in package-lock.json, but it cannot know a tarball's integrity hash or the exact
// dependency ranges that version declares; when it guesses, `npm ci` fails with EINTEGRITY or an
// out-of-sync tree. Before committing, Bankai takes every lockfile entry the fix added or changed,
// fetches that exact version from the npm registry, and rewrites the entry's resolved URL, integrity
// and dependency metadata from the registry. It then checks that the repaired tree is consistent and
// refuses the fix when it is not (or when an entry cannot be verified), so nothing is committed.
import semver from "semver";
import type { TreeContentEntry } from "../integrations/github/github.js";

export const NPM_REGISTRY = "https://registry.npmjs.org/";
const MAX_CHANGED_ENTRIES = 2_000;
const FETCH_CONCURRENCY = 16;
const LOCKFILE = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;

/** The parts of a registry version document Bankai copies into a lockfile entry. */
export interface NpmVersionManifest {
  name: string;
  version: string;
  dist: { tarball: string; integrity?: string; shasum?: string };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bin?: string | Record<string, string>;
  engines?: Record<string, string> | string[];
  os?: string[];
  cpu?: string[];
  license?: string | { type?: string };
  scripts?: Record<string, string>;
  gypfile?: boolean;
  funding?: unknown;
}

/** Resolves name@version on the registry; null means that version does not exist. Throws when the registry cannot be reached. */
export type NpmManifestFetcher = (name: string, version: string) => Promise<NpmVersionManifest | null>;

export const fetchNpmManifest: NpmManifestFetcher = async (name, version) => {
  const response = await fetch(`${NPM_REGISTRY}${name.replace("/", "%2f")}/${encodeURIComponent(version)}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${name}@${version}`);
  return (await response.json()) as NpmVersionManifest;
};

/** Picks the version npm would install for name@range; null means no published version satisfies it. Throws when the registry cannot be reached. */
export type NpmVersionResolver = (name: string, range: string) => Promise<string | null>;

interface AbbreviatedPackument {
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, { deprecated?: unknown }>;
}

export const resolveNpmVersion: NpmVersionResolver = async (name, range) => {
  const response = await fetch(`${NPM_REGISTRY}${name.replace("/", "%2f")}`, {
    headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${name}`);
  return pickVersion((await response.json()) as AbbreviatedPackument, range);
};

/** npm's choice: the latest tag when it satisfies the range, else the highest non-deprecated match. */
export function pickVersion(packument: AbbreviatedPackument, range: string): string | null {
  const versions = packument.versions ?? {};
  const latest = packument["dist-tags"]?.latest;
  if (latest && versions[latest] && semver.satisfies(latest, range)) return latest;
  const all = Object.keys(versions).filter((version) => semver.valid(version));
  const live = all.filter((version) => !versions[version]!.deprecated);
  return semver.maxSatisfying(live, range) ?? semver.maxSatisfying(all, range);
}

export type LockfileRepairResult =
  | { ok: true; files: TreeContentEntry[]; repaired: string[] }
  | { ok: false; reason: string };

type Entry = Record<string, unknown> & {
  version?: string;
  resolved?: string;
  integrity?: string;
  name?: string;
  link?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
};

/** v1 lockfile node: nested `dependencies`, ranges under `requires`. */
type LegacyNode = Record<string, unknown> & {
  version?: string;
  resolved?: string;
  integrity?: string;
  requires?: Record<string, string>;
  dependencies?: Record<string, LegacyNode>;
  bundled?: boolean;
};

class Refusal extends Error {}

function isLockfilePath(path: string): boolean {
  return LOCKFILE.test(path);
}

/**
 * Verifies and repairs every npm lockfile in a change set against the registry. Files that are not
 * lockfiles pass through untouched; a lockfile whose entries already match the registry is
 * committed byte-for-byte. `readBase` returns a file's content at the commit the fix is based on.
 */
export async function repairNpmLockfiles(
  files: TreeContentEntry[],
  readBase: (path: string) => Promise<string | null>,
  fetchManifest: NpmManifestFetcher = fetchNpmManifest,
  resolveVersion: NpmVersionResolver = resolveNpmVersion,
): Promise<LockfileRepairResult> {
  const repaired: string[] = [];
  const out: TreeContentEntry[] = [];
  const manifests = new Map<string, Promise<NpmVersionManifest | null>>();
  const cachedFetch: NpmManifestFetcher = (name, version) => {
    const key = `${name}@${version}`;
    let pending = manifests.get(key);
    if (!pending) {
      pending = fetchManifest(name, version);
      manifests.set(key, pending);
    }
    return pending;
  };
  for (const file of files) {
    if (file.delete || !isLockfilePath(file.path)) {
      out.push(file);
      continue;
    }
    try {
      const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "";
      const manifestPath = `${dir}package.json`;
      const changedManifest = files.find((candidate) => candidate.path === manifestPath && !candidate.delete);
      const [base, packageJson] = await Promise.all([
        readBase(file.path),
        changedManifest ? Promise.resolve(changedManifest.content) : readBase(manifestPath),
      ]);
      const result = await repairLockfile(file.path, file.content, base, packageJson, cachedFetch, resolveVersion);
      repaired.push(...result.repaired);
      out.push({ path: file.path, content: result.content });
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, reason: error.message };
      return { ok: false, reason: `Bankai could not verify ${file.path} against the npm registry (${error instanceof Error ? error.message : "unknown error"}).` };
    }
  }
  return { ok: true, files: out, repaired };
}

function parseJson(path: string, content: string, label: string): Record<string, unknown> {
  try {
    const value = JSON.parse(content) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw new Refusal(`${label} ${path} is not valid JSON.`);
  }
}

async function repairLockfile(
  path: string,
  content: string,
  baseContent: string | null,
  packageJsonContent: string | null,
  fetchManifest: NpmManifestFetcher,
  resolveVersion: NpmVersionResolver,
): Promise<{ content: string; repaired: string[] }> {
  const lock = parseJson(path, content, "The changed lockfile");
  const base = baseContent ? parseJson(path, baseContent, "The original lockfile") : null;
  const before = JSON.stringify(lock);
  const repaired: string[] = [];

  const packages = isRecord(lock.packages) ? (lock.packages as Record<string, Entry>) : null;
  const legacy = isRecord(lock.dependencies) ? (lock.dependencies as Record<string, LegacyNode>) : null;
  if (packages) {
    const basePackages = base && isRecord(base.packages) ? (base.packages as Record<string, Entry>) : {};
    if (packageJsonContent) syncRootEntry(packages, parseJson(path.replace(LOCKFILE, "$1package.json"), packageJsonContent, "The package manifest"));
    const changed = Object.keys(packages).filter((key) => key !== "" && isRegistryCandidate(key, packages[key]!) && !sameJson(packages[key], basePackages[key]));
    if (changed.length > MAX_CHANGED_ENTRIES) throw new Refusal(`The fix changed ${changed.length} entries in ${path}; Bankai verifies at most ${MAX_CHANGED_ENTRIES}.`);
    await mapLimit(changed, FETCH_CONCURRENCY, async (key) => {
      const entry = packages[key]!;
      const name = packageName(key, entry);
      const note = await repairEntry(path, key, name, entry, fetchManifest, "modern");
      if (note) repaired.push(note);
      // v2 lockfiles mirror the tree under "dependencies"; keep the mirror in step.
      const mirror = legacy ? legacyNodeAt(legacy, key) : null;
      if (mirror) copyIntoLegacy(mirror, entry);
    });
    const baseFailures = new Set(treeProblems(basePackages).map((problem) => problem.message));
    const added = await addMissingDependencies(path, packages, legacy, baseFailures, fetchManifest, resolveVersion);
    repaired.push(...added);
    const failures = treeProblems(packages).map((problem) => problem.message);
    const introduced = failures.filter((problem) => !baseFailures.has(problem));
    if (introduced.length) {
      throw new Refusal(`The dependency tree in ${path} is inconsistent after checking it against the npm registry: ${introduced.slice(0, 3).join("; ")}${introduced.length > 3 ? `; and ${introduced.length - 3} more` : ""}. \`npm ci\` would reject it.`);
    }
  } else if (legacy) {
    const flat = flattenLegacy(legacy);
    const baseFlat = base && isRecord(base.dependencies) ? flattenLegacy(base.dependencies as Record<string, LegacyNode>) : new Map<string, { name: string; node: LegacyNode }>();
    const changed = [...flat.entries()].filter(([key, { node }]) => {
      if (node.bundled || !isRegistryVersion(node.version)) return isNonRegistryChange(path, key, node, baseFlat.get(key)?.node);
      return !sameJson(stripChildren(node), stripChildren(baseFlat.get(key)?.node));
    });
    if (changed.length > MAX_CHANGED_ENTRIES) throw new Refusal(`The fix changed ${changed.length} entries in ${path}; Bankai verifies at most ${MAX_CHANGED_ENTRIES}.`);
    await mapLimit(changed, FETCH_CONCURRENCY, async ([key, { name, node }]) => {
      const entry = { version: node.version, resolved: node.resolved, integrity: node.integrity, dependencies: node.requires } as Entry;
      const note = await repairEntry(path, key, name, entry, fetchManifest, "legacy");
      if (note) repaired.push(note);
      copyIntoLegacy(node, entry);
    });
    const asPackages = (map: Map<string, { name: string; node: LegacyNode }>): Record<string, Entry> =>
      Object.fromEntries([...map.entries()].map(([key, { name, node }]) => [key, { name, version: node.version, dependencies: node.requires } as Entry]));
    const baseProblems = new Set(treeProblems(asPackages(baseFlat), true).map((problem) => problem.message));
    const introduced = treeProblems(asPackages(flat), true).map((problem) => problem.message).filter((problem) => !baseProblems.has(problem));
    if (introduced.length) {
      throw new Refusal(`The dependency tree in ${path} is inconsistent after checking it against the npm registry: ${introduced.slice(0, 3).join("; ")}. \`npm ci\` would reject it.`);
    }
  }

  if (JSON.stringify(lock) === before) return { content, repaired };
  return { content: serializeLike(content, lock), repaired: repaired.sort() };
}

/** Rewrites one entry from the registry. Returns a human-readable note when the model's values were wrong. */
async function repairEntry(
  path: string,
  key: string,
  name: string,
  entry: Entry,
  fetchManifest: NpmManifestFetcher,
  format: "modern" | "legacy",
): Promise<string | null> {
  const version = entry.version;
  if (!version || !semver.valid(version)) throw new Refusal(`${path} lists ${name} at "${String(version)}" (${key}), which is not an exact registry version.`);
  if (entry.resolved && !entry.resolved.startsWith(NPM_REGISTRY)) {
    throw new Refusal(`${path} resolves ${name}@${version} from ${safeUrl(entry.resolved)}; Bankai only verifies changed entries against ${NPM_REGISTRY}.`);
  }
  const manifest = await fetchManifest(name, version);
  if (!manifest) throw new Refusal(`${name}@${version} in ${path} does not exist on the npm registry.`);
  if (manifest.name !== name || manifest.version !== version || typeof manifest.dist?.tarball !== "string") {
    throw new Refusal(`The npm registry returned unexpected data for ${name}@${version}.`);
  }
  const integrity = manifest.dist.integrity ?? (manifest.dist.shasum ? `sha1-${Buffer.from(manifest.dist.shasum, "hex").toString("base64")}` : null);
  if (!integrity) throw new Refusal(`The npm registry has no integrity hash for ${name}@${version}.`);

  const wrong: string[] = [];
  const set = (field: string, value: unknown) => {
    const empty = value === undefined || (isRecord(value) && Object.keys(value).length === 0) || (Array.isArray(value) && value.length === 0);
    if (empty) {
      if (entry[field] !== undefined) wrong.push(field);
      delete entry[field];
    } else if (!sameJson(entry[field], value)) {
      if (entry[field] !== undefined || field === "resolved" || field === "integrity" || field.endsWith("ependencies")) wrong.push(field);
      entry[field] = value;
    }
  };
  set("resolved", manifest.dist.tarball);
  set("integrity", integrity);
  if (format === "legacy") {
    set("dependencies", { ...manifest.dependencies, ...manifest.optionalDependencies });
  } else {
    // npm records optional dependencies only under optionalDependencies.
    const optional = manifest.optionalDependencies ?? {};
    const required = Object.fromEntries(Object.entries(manifest.dependencies ?? {}).filter(([dep]) => !(dep in optional)));
    set("dependencies", sortKeys(required));
    set("optionalDependencies", sortKeys(optional));
    set("peerDependencies", sortKeys(manifest.peerDependencies));
    set("peerDependenciesMeta", sortKeys(manifest.peerDependenciesMeta));
    set("bin", normalizeBin(name, manifest.bin));
    set("engines", isRecord(manifest.engines) ? manifest.engines : undefined);
    set("os", manifest.os);
    set("cpu", manifest.cpu);
    set("license", typeof manifest.license === "string" ? manifest.license : manifest.license?.type);
    set("hasInstallScript", hasInstallScript(manifest) ? true : undefined);
  }
  return wrong.length ? `${name}@${version} (${wrong.join(", ")})` : null;
}

/** The root entry mirrors package.json; npm ci refuses a lockfile whose root disagrees with it. */
function syncRootEntry(packages: Record<string, Entry>, manifest: Record<string, unknown>): void {
  const root = packages[""];
  if (!root) return;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
    const value = manifest[field];
    if (isRecord(value) && Object.keys(value).length) root[field] = value as Record<string, string>;
    else delete root[field];
  }
}

/**
 * Every dependency edge in the tree as node resolution would see it: the nearest node_modules copy
 * must exist (unless optional) and satisfy the declared range. Returns one string per broken edge.
 */
interface TreeProblem {
  message: string;
  /** Set for a required edge with no package anywhere on its resolution path. */
  missing?: { location: string; dep: string; range: string; kind: "prod" | "dev" | "peer" };
}

function treeProblems(packages: Record<string, Entry>, legacy = false): TreeProblem[] {
  const problems: TreeProblem[] = [];
  for (const [location, entry] of Object.entries(packages)) {
    if (!entry || entry.link) continue;
    const from = location === "" ? "the project" : `${packageName(location, entry)}@${entry.version ?? "?"}`;
    type Edge = [string, string, boolean, "prod" | "dev" | "peer"];
    const edges: Edge[] = [
      ...Object.entries(entry.dependencies ?? {}).map(([dep, range]): Edge => [dep, range, false, "prod"]),
      ...Object.entries(entry.optionalDependencies ?? {}).map(([dep, range]): Edge => [dep, range, true, "prod"]),
      ...Object.entries(entry.peerDependencies ?? {}).map(([dep, range]): Edge => [dep, range, entry.peerDependenciesMeta?.[dep]?.optional === true, "peer"]),
      ...(location === "" ? Object.entries(entry.devDependencies ?? {}).map(([dep, range]): Edge => [dep, range, false, "dev"]) : []),
    ];
    for (const [dep, rawRange, optional, kind] of edges) {
      const target = resolveFrom(packages, location, dep);
      if (!target) {
        // v1 lockfiles omit packages npm will not install on this platform; only flag required edges.
        if (!optional && !legacy) {
          problems.push({ message: `${from} needs ${dep}@${rawRange} but the lockfile has no ${dep}`, missing: { location, dep, range: rawRange, kind } });
        }
        continue;
      }
      let wantName = dep;
      let range = rawRange;
      const alias = /^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/.exec(rawRange);
      if (alias) {
        wantName = alias[1]!;
        range = alias[2] ?? "*";
      }
      if (!semver.validRange(range)) continue; // git, file, URL and tag specs are not registry ranges
      const version = target.entry.version;
      const targetName = target.entry.name ?? dep;
      if ((alias && targetName !== wantName) || !version || !semver.valid(version)) continue;
      if (!semver.satisfies(version, range, { includePrerelease: true })) {
        problems.push({ message: `${from} needs ${dep}@${rawRange} but the lockfile has ${dep}@${version}` });
      }
    }
  }
  return problems;
}

const MAX_ADDED_ENTRIES = 500;
const ENTRY_FLAGS = ["dev", "optional", "devOptional", "peer"] as const;

/**
 * A model that bumps a package rarely adds the packages the new version starts depending on
 * (axios 0.30 needs form-data and proxy-from-env). For every required edge the fix left with
 * nothing to resolve to, Bankai picks the version npm would install, adds it at the top of the
 * tree (the slot is free, or the edge would have resolved), fills it from the registry and
 * repeats for that package's own dependencies. Mismatched versions are left for the final check.
 */
async function addMissingDependencies(
  path: string,
  packages: Record<string, Entry>,
  legacy: Record<string, LegacyNode> | null,
  baseFailures: Set<string>,
  fetchManifest: NpmManifestFetcher,
  resolveVersion: NpmVersionResolver,
): Promise<string[]> {
  const notes: string[] = [];
  let added = 0;
  for (;;) {
    const missing = treeProblems(packages)
      .filter((problem) => problem.missing && !baseFailures.has(problem.message))
      .map((problem) => problem.missing!);
    // Several dependents can need the same package; add each name once per round.
    const byDep = new Map(missing.map((edge) => [edge.dep, edge]));
    const todo = [...byDep.values()].filter((edge) => !packages[`node_modules/${edge.dep}`] && semver.validRange(edge.range));
    if (!todo.length) break;
    added += todo.length;
    if (added > MAX_ADDED_ENTRIES) throw new Refusal(`The fix needs more than ${MAX_ADDED_ENTRIES} new packages in ${path}; Bankai adds at most ${MAX_ADDED_ENTRIES}.`);
    await mapLimit(todo, FETCH_CONCURRENCY, async (edge) => {
      const version = await resolveVersion(edge.dep, edge.range);
      if (!version) throw new Refusal(`No version of ${edge.dep} on the npm registry satisfies ${edge.range}, which ${path} needs.`);
      const key = `node_modules/${edge.dep}`;
      const entry: Entry = { version };
      await repairEntry(path, key, edge.dep, entry, fetchManifest, "modern");
      const parent = packages[edge.location];
      const flags: Partial<Record<(typeof ENTRY_FLAGS)[number], true>> = {};
      if (edge.location === "") {
        if (edge.kind === "dev") flags.dev = true;
      } else if (parent) {
        for (const flag of ENTRY_FLAGS) if (parent[flag] === true) flags[flag] = true;
      }
      if (edge.kind === "peer") flags.peer = true;
      // npm's field order: version, resolved, integrity, flags, license, then the rest.
      const { version: _v, resolved: _r, integrity: _i, license, ...rest } = entry;
      packages[key] = { version, resolved: entry.resolved!, integrity: entry.integrity!, ...flags, ...(license === undefined ? {} : { license }), ...rest };
      if (legacy) legacy[edge.dep] = legacyMirror(packages[key]!);
      notes.push(`${edge.dep}@${version} (added)`);
    });
  }
  if (added) {
    sortObjectInPlace(packages, (a, b) => (a === "" ? -1 : b === "" ? 1 : a < b ? -1 : a > b ? 1 : 0));
    if (legacy) sortObjectInPlace(legacy, (a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return notes;
}

function legacyMirror(entry: Entry): LegacyNode {
  const node: LegacyNode = { version: entry.version!, resolved: entry.resolved!, integrity: entry.integrity! };
  for (const flag of ["dev", "optional", "peer"] as const) if (entry[flag] === true) node[flag] = true;
  const requires = { ...entry.dependencies, ...entry.optionalDependencies };
  if (Object.keys(requires).length) node.requires = requires;
  return node;
}

function sortObjectInPlace(target: Record<string, unknown>, compare: (a: string, b: string) => number): void {
  const entries = Object.keys(target).sort(compare).map((key) => [key, target[key]] as const);
  for (const [key] of entries) delete target[key];
  for (const [key, value] of entries) target[key] = value;
}

function resolveFrom(packages: Record<string, Entry>, location: string, dep: string): { key: string; entry: Entry } | null {
  const parts = location ? location.split("/") : [];
  for (let i = parts.length; i >= 0; i--) {
    const prefix = parts.slice(0, i).join("/");
    if (prefix.endsWith("node_modules")) continue;
    const key = `${prefix ? `${prefix}/` : ""}node_modules/${dep}`;
    let entry = packages[key];
    if (!entry) continue;
    if (entry.link && typeof entry.resolved === "string") entry = packages[entry.resolved] ?? entry;
    return { key, entry };
  }
  return null;
}

function isRegistryCandidate(key: string, entry: Entry): boolean {
  if (!isRecord(entry) || entry.link || entry.inBundle) return false;
  // Workspace folders ("packages/foo") are the project's own code, not registry packages.
  return key.startsWith("node_modules/") || key.includes("/node_modules/");
}

function isRegistryVersion(version: unknown): boolean {
  return typeof version === "string" && semver.valid(version) !== null;
}

/** A v1 entry pointing at git, a tarball URL or a folder cannot be checked against the registry. */
function isNonRegistryChange(path: string, key: string, node: LegacyNode, baseNode: LegacyNode | undefined): boolean {
  if (node.bundled || sameJson(stripChildren(node), stripChildren(baseNode))) return false;
  throw new Refusal(`${path} changes ${key} to "${String(node.version).slice(0, 120)}", which Bankai cannot verify against the npm registry.`);
}

function packageName(key: string, entry: Entry): string {
  if (typeof entry.name === "string" && entry.name) return entry.name;
  const index = key.lastIndexOf("node_modules/");
  return index >= 0 ? key.slice(index + "node_modules/".length) : key;
}

function flattenLegacy(tree: Record<string, LegacyNode>, prefix = "", out = new Map<string, { name: string; node: LegacyNode }>()) {
  for (const [name, node] of Object.entries(tree)) {
    if (!isRecord(node)) continue;
    const key = `${prefix}node_modules/${name}`;
    out.set(key, { name, node });
    if (isRecord(node.dependencies)) flattenLegacy(node.dependencies, `${key}/`, out);
  }
  return out;
}

function legacyNodeAt(tree: Record<string, LegacyNode>, key: string): LegacyNode | null {
  const names = key.split(/(?:^|\/)node_modules\//).filter(Boolean);
  let level: Record<string, LegacyNode> | undefined = tree;
  let node: LegacyNode | null = null;
  for (const name of names) {
    node = level?.[name] ?? null;
    if (!node) return null;
    level = node.dependencies;
  }
  return node;
}

function copyIntoLegacy(node: LegacyNode, entry: Entry): void {
  if (entry.resolved) node.resolved = entry.resolved;
  if (entry.integrity) node.integrity = entry.integrity;
  const requires = { ...entry.dependencies, ...entry.optionalDependencies };
  if (Object.keys(requires).length) node.requires = requires;
  else delete node.requires;
}

function stripChildren(node: LegacyNode | undefined): unknown {
  if (!node) return undefined;
  const { dependencies: _children, ...rest } = node;
  return rest;
}

function normalizeBin(name: string, bin: NpmVersionManifest["bin"]): Record<string, string> | undefined {
  if (!bin) return undefined;
  const raw = typeof bin === "string" ? { [name.split("/").pop()!]: bin } : bin;
  return Object.fromEntries(Object.entries(raw).map(([cmd, file]) => [cmd, String(file).replace(/^(\.\/)+/, "")]));
}

function hasInstallScript(manifest: NpmVersionManifest): boolean {
  const scripts = manifest.scripts ?? {};
  return Boolean(scripts.preinstall || scripts.install || scripts.postinstall || manifest.gypfile);
}

function sortKeys<T>(value: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!value) return undefined;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]!]));
}

function isRecord(value: unknown): value is Record<string, never> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return JSON.stringify(url.slice(0, 60));
  }
}

/** Keeps the file's indentation, line endings and trailing newline. */
function serializeLike(original: string, value: unknown): string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(original)?.[1] ?? "  ";
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const body = JSON.stringify(value, null, indent).replace(/\n/g, newline);
  return /\r?\n$/.test(original) ? `${body}${newline}` : body;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(workers);
}
