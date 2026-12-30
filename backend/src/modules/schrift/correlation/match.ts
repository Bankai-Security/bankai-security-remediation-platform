// Says which findings from the code may be the cause of a problem seen in the running app. It follows fixed rules, changes
// neither side, and joins nothing: a link points at a finding and says how sure it is. A problem without a link says why.
import { posix } from "node:path";
import { ANY_ADDRESS } from "../dynamic/schemathesis.js";
import type { Problem, TraceRun } from "../dynamic/types.js";
import type { ProfiledApp } from "../profiling/types.js";

/** What a scan found in the code, as far as matching needs it. */
export interface CodeFinding {
  id: string;
  /** Stays the same when the code moves, so a link outlives the lines it was made from. */
  fingerprint: string;
  title: string;
  cwe: string | null;
  component: string | null;
  commitSha: string | null;
  /** The scanners' own names for the rules that found it. */
  rules: string[];
  places: Array<{ file: string; line: number | null }>;
}

export interface Link {
  findingId: string;
  fingerprint: string;
  title: string;
  /** Where it was in the tested commit. */
  file: string;
  line: number | null;
  confidence: "High" | "Medium" | "Low";
  why: string;
}

/** `reason` is set exactly when there is no link. No link does not mean that the problem is not real. */
export interface Match { links: Link[]; reason: string | null }

type App = Pick<ProfiledApp, "root" | "ecosystem" | "routes">;
interface Range { file: string; from: number; to: number }

/** Kinds of weakness that both a scan of the code and a test of the running app can see. The first set is CWE numbers. */
const KINDS: Array<[string, number[], RegExp]> = [
  ["SQL injection", [89, 564, 943], /sql|\bB608\b/i],
  ["cross-site scripting", [79, 80, 83, 87], /xss|cross.?site.?script|dangerouslysetinnerhtml|mustache.?escape|autoescape|web page generation|\bB70[1-3]\b/i],
  ["command injection", [77, 78, 88], /command.?injection|os command|subproc|popen|child.?process|\bB60[2-7]\b/i],
  ["code injection", [94, 95, 96, 1336], /\beval\b|[_-]eval|code.?injection|script.?injection|template.?injection|dynamically evaluated|\bB(?:102|307)\b/i],
  ["path traversal", [22, 23, 24, 35, 36, 73, 98], /travers|file.?inclusion|express.?lfr|fs-filename/i],
  ["open redirect", [601], /redirect/i],
  ["server-side request forgery", [918], /ssrf|server.?side.?request/i],
];
/** ZAP's rule for known holes in a page's JavaScript libraries. */
const LIBRARY_RULE = "10003";
/** The profile reads a route's code this far, and helpers often follow the last route. */
const MAX_ROUTE_LINES = 60;
/** More candidates than this say nothing. */
const MAX_ELSEWHERE = 3;

const kindsOf = (cwe: string | null, text: string): string[] => {
  const number = Number(/\d+/.exec(cwe ?? "")?.[0]);
  const named = KINDS.filter(([, numbers]) => numbers.includes(number));
  return (named.length ? named : KINDS.filter(([, , words]) => words.test(text))).map(([kind]) => kind);
};

/** The lines of a route: from where it is registered up to the next one in the same file. */
function rangeOf(app: App, file: string, line: number): Range {
  const next = Math.min(...app.routes.filter((route) => route.file === file && route.line > line).map((route) => route.line));
  // Next.js has one file for each route.
  const alone = line === 1 && app.routes.every((route) => route.file !== file || route.line === 1);
  return { file: posix.join(app.root, file), from: line, to: alone ? Infinity : Math.min(next - 1, line + MAX_ROUTE_LINES) };
}

const within = (range: Range, place: { file: string; line: number | null }) => place.file === range.file && place.line !== null && place.line >= range.from && place.line <= range.to;

/** The app a file belongs to is the one in the closest folder above it. */
function ownerOf(apps: App[], file: string): App | undefined {
  return apps.filter((app) => app.root === "." || file.startsWith(`${app.root}/`)).sort((a, b) => b.root.length - a.root.length)[0];
}

/** One answer for each problem, in the same order. The lines of both sides must come from the tested commit. */
export function matchProblems(input: { commitSha: string; app: { root: string; ecosystem: string }; apps: App[]; problems: Problem[]; findings: CodeFinding[]; /** What a recorder saw, when there was one. */ ran?: TraceRun["routes"] }): Match[] {
  const app = input.apps.find((item) => item.root === input.app.root && item.ecosystem === input.app.ecosystem);
  const none = (reason: string): Match => ({ links: [], reason });
  if (!app) return input.problems.map(() => none("The app is not in the commit's profile."));
  const unique = new Map(input.findings.filter((finding) => finding.commitSha === input.commitSha).map((finding) => [finding.fingerprint, finding]));
  if (!unique.size) return input.problems.map(() => none("No finding belongs to the tested commit, so lines cannot be compared."));
  const findings = [...unique.values()].map((finding) => ({ finding, kinds: kindsOf(finding.cwe, [...finding.rules, finding.title].join(" ")) }));
  const routes = app.routes.map((route) => rangeOf(app, route.file, route.line));

  const link = (finding: CodeFinding, place: CodeFinding["places"][number], confidence: Link["confidence"], why: string): Link =>
    ({ findingId: finding.id, fingerprint: finding.fingerprint, title: finding.title, file: place.file, line: place.line, confidence, why });

  return input.problems.map((problem) => {
    if (problem.rule === LIBRARY_RULE) {
      const library = /\blibrary ([\w.@/-]{1,100})/i.exec(problem.description)?.[1]?.replace(/[.,]$/, "").toLowerCase();
      const links = findings.filter(({ finding }) => library && finding.component?.toLowerCase() === library && finding.places[0])
        .map(({ finding }) => link(finding, finding.places[0]!, "Medium", "The same package, which may be another version."));
      return links.length ? { links, reason: null } : none("No finding is about this library.");
    }
    if (!problem.attack || problem.path === ANY_ADDRESS) return none("This is about how the whole app answers, not about one place in the code.");
    // The browser saw the page's own code at fault, which no route shows. It is still somewhere in this app.
    const inPage = problem.fingerprint.startsWith("playwright:") && !problem.file;
    // Lines that ran for this route, also in other files. They only add to what the code itself shows.
    const ran = inPage ? undefined : input.ran?.find((route) => route.path === problem.path && (route.method === problem.method || /^(ALL|ANY|USE)$/.test(route.method)))?.code;
    if (!inPage && !ran && (!problem.file || !problem.line)) return none("Bankai does not know which code answers this address.");

    const range = problem.file && problem.line ? rangeOf(app, problem.file, problem.line) : null;
    const crash = problem.fingerprint.startsWith("schemathesis:");
    const wanted = crash ? [] : kindsOf(problem.cwe, problem.title);
    const seen = (place: CodeFinding["places"][number]) => ran?.some((item) => item.file === place.file && item.lines.some(([from, to]) => place.line !== null && place.line >= from && place.line <= to)) ?? false;
    const here = findings.flatMap(({ finding, kinds }) => {
      const inRoute = range && finding.places.find((item) => within(range, item));
      const place = inRoute || finding.places.find(seen);
      if (!place || !kinds.length) return [];
      const where = inRoute ? "In the code of the same route" : "In code that ran when Bankai called this route";
      if (crash) return [link(finding, place, "Low", `${where}. A server error does not show its cause.`)];
      const same = kinds.find((kind) => wanted.includes(kind));
      return [same ? link(finding, place, "High", `${where}, and the same kind of weakness (${same}).`)
        : link(finding, place, "Medium", `${where}, but another kind of weakness.`)];
    });
    if (here.length) {
      const order = { High: 0, Medium: 1, Low: 2 };
      return { links: here.sort((a, b) => order[a.confidence] - order[b.confidence] || (a.line ?? 0) - (b.line ?? 0) || (a.fingerprint < b.fingerprint ? -1 : 1)), reason: null };
    }
    if (crash || !wanted.length) return none("No finding is in the code of this route.");

    // A route often calls code in another file. What lies in another route's code is not that.
    const elsewhere = findings.flatMap(({ finding, kinds }) => {
      const kind = kinds.find((item) => wanted.includes(item));
      const place = kind && finding.places.find((item) => ownerOf(input.apps, item.file) === app && !routes.some((other) => within(other, item)));
      return place ? [link(finding, place, "Low", `The same kind of weakness (${kind}) elsewhere in this app. Whether the ${inPage ? "page" : "route"} uses this code is not known.`)] : [];
    });
    if (!elsewhere.length) return none("No finding is in the code of this route, and none of this kind is in code that several routes could share.");
    if (elsewhere.length > MAX_ELSEWHERE) return none(`No finding is in the code of this route, and ${elsewhere.length} of this kind are elsewhere in the app. Which of them it is cannot be told.`);
    return { links: elsewhere.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1)), reason: null };
  });
}
