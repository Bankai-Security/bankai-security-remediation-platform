// Picks one language version to run an app with. What a repository says is often a range, or a version that its own
// packages cannot use.
import type { Inferred } from "./types.js";

/** Versions Bankai offers, best first. A person can choose another one of them. */
export const OFFERED = {
  node: ["22", "24", "20", "26", "18", "16", "14"],
  python: ["3.12", "3.11", "3.13", "3.10", "3.9", "3.14", "3.8", "3.7", "3.6"],
} as const;
type Ecosystem = keyof typeof OFFERED;

/** A package that only works from or up to some version. */
export interface Limit { package: string; min?: string; max?: string }

type Span = [from: number, to: number];
const number = (parts: number[]) => (parts[0] ?? 0) * 1e6 + Math.min(parts[1] ?? 0, 999) * 1e3 + Math.min(parts[2] ?? 0, 999);
/** The first version after everything that starts with these parts. */
const after = (parts: number[]) => number([...parts.slice(0, -1), parts.at(-1)! + 1]);
const span = (version: string): Span => { const parts = version.split(".").map(Number); return [number(parts), after(parts)]; };

function part(operator: string, parts: number[]): Span {
  const from = number(parts);
  switch (operator) {
    case ">=": return [from, Infinity];
    case ">": return [after(parts), Infinity];
    case "<": return [0, from];
    case "<=": return [0, after(parts)];
    case "^": return [from, after(parts.slice(0, 1))];
    case "~": return [from, after(parts.slice(0, 2))];
    case "~=": return [from, after(parts.slice(0, Math.max(1, parts.length - 1)))];
    default: return [from, after(parts)];
  }
}

/** The versions a statement such as ">=14 <21", "^3.12" or "18 || 20" allows, or null when it cannot be read. */
function spans(text: string): Span[] | null {
  const all: Span[] = [];
  for (const choice of text.split("||")) {
    const range = choice.replace(/(\d)\s+-\s+(?=v?\d)/, "$1 <=").trim();
    const terms = [...range.matchAll(/(>=|<=|!=|~=|===?|[<>^~=])?\s*v?(\d{1,4}(?:\.(?:\d{1,6}|[xX*]))*|\*)[\w.+-]*/g)];
    if (!terms.length) return null;
    let from = 0;
    let to = Infinity;
    const hyphen = /^v?\d.*\s<=/.test(range);
    terms.forEach((term, index) => {
      if (term[1] === "!=" || term[2] === "*") return;
      const parts = term[2]!.split(".").map(Number).filter((value) => !Number.isNaN(value));
      const next = part(hyphen && index === 0 ? ">=" : term[1] ?? "=", parts);
      from = Math.max(from, next[0]);
      to = Math.min(to, next[1]);
    });
    if (from < to) all.push([from, to]);
  }
  return all;
}

const allows = (allowed: Span[], version: string) => { const [from, to] = span(version); return allowed.some(([a, b]) => a < to && from < b); };

/** `statements` in order of weight. One that would leave nothing is passed over. */
export function pickVersion(ecosystem: Ecosystem, statements: Array<Inferred<string> | null>, limits: Limit[]): { version: Inferred<string> | null; problem: string | null } {
  let left: string[] = OFFERED[ecosystem].filter((version) => limits.every((limit) => allows([[limit.min ? span(limit.min)[0] : 0, limit.max ? span(limit.max)[1] : Infinity]], version)));
  if (!left.length) {
    const lowest = limits.filter((limit) => limit.min).sort((a, b) => span(b.min!)[0] - span(a.min!)[0])[0];
    const highest = limits.filter((limit) => limit.max).sort((a, b) => span(a.max!)[0] - span(b.max!)[0])[0];
    const language = ecosystem === "node" ? "Node.js" : "Python";
    return { version: null, problem: lowest && highest
      ? `No ${language} version fits its packages: ${lowest.package} needs ${lowest.min} or later, and ${highest.package} needs ${highest.max} or earlier.`
      : `No ${language} version that Bankai offers fits its packages.` };
  }
  const from = limits.map((limit) => limit.package);
  for (const statement of statements) {
    const allowed = statement && spans(statement.value);
    if (!allowed) continue;
    const fitting = left.filter((version) => allows(allowed, version));
    if (!fitting.length) continue;
    left = fitting;
    from.push(statement!.from);
  }
  return { version: { value: left[0]!, from: (from.length ? [...new Set(from)].join(", ") : "Bankai's default").slice(0, 300) }, problem: null };
}

/** Limits of packages Bankai knows, for exact versions. Django states its own; older Werkzeug uses names Python 3.10 removed. */
export function pythonLimits(pins: Map<string, string>): Limit[] {
  const limits: Limit[] = [];
  const django = pins.get("django");
  if (django) {
    const at = number(django.split(".").map(Number));
    const min = ([[6, "3.12"], [5, "3.10"], [4, "3.8"]] as const).find(([major]) => at >= major * 1e6)?.[1];
    if (min) limits.push({ package: `Django ${django}`, min });
  }
  const werkzeug = pins.get("werkzeug");
  if (werkzeug && number(werkzeug.split(".").map(Number)) < number([0, 15])) limits.push({ package: `Werkzeug ${werkzeug}`, max: "3.9" });
  return limits;
}
