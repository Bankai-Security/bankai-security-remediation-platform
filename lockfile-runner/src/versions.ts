// Version ordering good enough to answer "is this locked version at least that one" across npm,
// PyPI, crates, Go, RubyGems and Packagist versions, plus package-name normalisation per ecosystem.

const PRE = new Map<string, number>([["dev", -5], ["alpha", -4], ["a", -4], ["beta", -3], ["b", -3], ["pre", -2], ["preview", -2], ["c", -1], ["rc", -1]]);
const POST = new Set(["post", "p", "patch", "pl", "r", "rev"]);

type Token = { kind: 0 | 1; num: number; text: string }; // kind 0 = number, 1 = text

function tokens(version: string): { release: number[]; rest: Token[] } {
  const clean = version.trim().replace(/^[vV=]+/, "").replace(/\+.*$/, ""); // build metadata never orders
  // The release is the leading dot-separated numbers ("1.2.3-rc.1" -> [1,2,3]); the rest qualifies it.
  const lead = /^(\d+(?:\.\d+)*)/.exec(clean)?.[1] ?? "";
  const release = lead ? lead.split(".").map(Number) : [];
  const rest = (clean.slice(lead.length).toLowerCase().match(/\d+|[a-z]+/g) ?? [])
    .map((t): Token => (/^\d+$/.test(t) ? { kind: 0, num: Number(t), text: t } : { kind: 1, num: 0, text: t }));
  return { release, rest };
}

function rank(rest: Token[]): number {
  // Classifies what follows the release: pre-release < final < post-release.
  const first = rest[0];
  if (!first) return 0;
  if (first.kind === 1) {
    if (POST.has(first.text)) return 1;
    return -1;
  }
  return 1; // "1.0-1" (Debian/RubyGems style revision) sorts after "1.0"
}

/** Negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  const length = Math.max(x.release.length, y.release.length);
  for (let i = 0; i < length; i++) {
    const diff = (x.release[i] ?? 0) - (y.release[i] ?? 0);
    if (diff) return diff;
  }
  const rx = rank(x.rest);
  const ry = rank(y.rest);
  if (rx !== ry) return rx - ry;
  for (let i = 0; i < Math.max(x.rest.length, y.rest.length); i++) {
    const p = x.rest[i];
    const q = y.rest[i];
    if (!p || !q) return p ? 1 : -1; // "1.0rc1.post1" > "1.0rc1"
    if (p.kind !== q.kind) return p.kind - q.kind;
    if (p.kind === 0) {
      if (p.num !== q.num) return p.num - q.num;
    } else if (p.text !== q.text) {
      const pa = PRE.get(p.text);
      const qa = PRE.get(q.text);
      if (pa !== undefined && qa !== undefined && pa !== qa) return pa - qa;
      return p.text < q.text ? -1 : 1;
    }
  }
  return 0;
}

export function normalizeName(ecosystem: string, name: string): string {
  if (ecosystem === "PyPI") return name.toLowerCase().replace(/[-_.]+/g, "-");
  if (ecosystem === "Packagist") return name.toLowerCase();
  return name;
}

/** Lowest locked version of every package, keyed by normalised name. */
export type LockedVersions = Map<string, { name: string; version: string }>;

export function lowestVersions(ecosystem: string, packages: Array<{ name: string; version: string }>): LockedVersions {
  const out: LockedVersions = new Map();
  for (const pkg of packages) {
    if (!pkg.name || !pkg.version) continue;
    const key = normalizeName(ecosystem, pkg.name);
    const current = out.get(key);
    if (!current || compareVersions(pkg.version, current.version) < 0) out.set(key, pkg);
  }
  return out;
}

export interface RaisedPackage {
  key: string;
  name: string;
  from: string;
  to: string;
}

/** Packages whose lowest locked version the fix raised: the versions a regenerated lockfile must keep. */
export function raisedPackages(base: LockedVersions, proposed: LockedVersions): RaisedPackage[] {
  const raised: RaisedPackage[] = [];
  for (const [key, next] of proposed) {
    const before = base.get(key);
    if (before && compareVersions(next.version, before.version) > 0) raised.push({ key, name: next.name, from: before.version, to: next.version });
  }
  return raised.sort((p, q) => p.key.localeCompare(q.key));
}
