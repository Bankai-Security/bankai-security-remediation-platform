import { describe, expect, it } from "vitest";
import type { Problem } from "../dynamic/types.js";
import type { ProfiledApp } from "../profiling/types.js";
import { compare, type Observed } from "./compare.js";
import { matchProblems, type CodeFinding } from "./match.js";

const SHA = "a".repeat(40);
const route = (path: string, file: string, line: number): ProfiledApp["routes"][number] => ({ method: "GET", path, file, line, mounted: true, inputs: [] });
const apps = [
  { root: ".", ecosystem: "node" as const, routes: [route("/ping", "routes.js", 10), route("/hello", "routes.js", 20), route("/last", "routes.js", 30), route("/far", "far.js", 1)] },
  { root: "reports", ecosystem: "python" as const, routes: [route("/search", "app.py", 5)] },
];
const problem = (extra: Partial<Problem> = {}): Problem => ({
  fingerprint: "zap:1", rule: "90020", title: "Remote OS Command Injection", severity: "High", confidence: "Medium", cwe: "CWE-78", method: "GET", path: "/ping", input: "host", attack: "a;id", evidence: null, description: "", solution: "", file: "routes.js", line: 10, places: 1, ...extra,
});
const finding = (id: string, rule: string, file: string, line: number | null, extra: Partial<CodeFinding> = {}): CodeFinding => ({ id, fingerprint: `f-${id}`, title: "", cwe: null, component: null, commitSha: SHA, rules: [rule], places: [{ file, line }], ...extra });
const match = (one: Problem, findings: CodeFinding[], app = apps[0]!) => matchProblems({ commitSha: SHA, app, apps, problems: [one], findings })[0]!;
const ids = (one: Problem, findings: CodeFinding[], app = apps[0]!) => match(one, findings, app).links.map((link) => [link.findingId, link.confidence]);

describe("matching a problem of the running app with findings in the code", () => {
  it("finds the code of the route, and not that of the routes beside it", () => {
    const findings = [finding("before", "javascript-command-injection", "routes.js", 9), finding("right", "javascript-command-injection", "routes.js", 12), finding("next", "javascript-command-injection", "routes.js", 20), finding("other-file", "javascript-command-injection", "reports/routes.js", 12)];
    expect(ids(problem(), findings)).toEqual([["right", "High"]]);
    expect(match(problem(), findings)).toMatchObject({ reason: null, links: [{ fingerprint: "f-right", file: "routes.js", line: 12, why: expect.stringContaining("command injection") }] });
  });

  it("looks in the folder of the app that was tested", () => {
    const sql = problem({ cwe: "CWE-89", file: "app.py", line: 5 });
    expect(ids(sql, [finding("root", "B608", "app.py", 6), finding("reports", "B608", "reports/app.py", 6)], apps[1])).toEqual([["reports", "High"]]);
  });

  it("is less sure of another kind of weakness, and of a crash", () => {
    const both = [finding("eval", "eval-nodejs", "routes.js", 11), finding("command", "", "routes.js", 12, { cwe: "CWE-78" })];
    expect(ids(problem(), both)).toEqual([["command", "High"], ["eval", "Medium"]]);
    expect(ids(problem({ fingerprint: "schemathesis:1", cwe: "CWE-755" }), both)).toEqual([["eval", "Low"], ["command", "Low"]]);
  });

  it("looks through the app for a weakness of the page's own code, and claims little", () => {
    const seen = problem({ fingerprint: "playwright:1", rule: "dom_marker_ran", title: "Cross-site scripting", cwe: "CWE-79", file: null, line: null });
    expect(ids(seen, [finding("page", "react-dangerouslysetinnerhtml", "web/page.js", 3), finding("other", "B602", "web/page.js", 4)])).toEqual([["page", "Low"]]);
    expect(match(seen, []).links).toEqual([]);
    expect(match(problem({ file: null, line: null }), [finding("a", "B602", "routes.js", 11)]).reason).toContain("does not know which code");
  });

  it("uses the lines that ran for a route, also in another file", () => {
    const ran = [{ method: "ALL", path: "/ping", code: [{ file: "lib/run.js", lines: [[3, 5]] as Array<[number, number]> }] }, { method: "GET", path: "/hello", code: [{ file: "lib/hello.js", lines: [[1, 9]] as Array<[number, number]> }] }];
    const traced = (one: Problem, findings: CodeFinding[]) => matchProblems({ commitSha: SHA, app: apps[0]!, apps, problems: [one], findings, ran })[0]!;
    const findings = [finding("ran", "B602", "lib/run.js", 4), finding("not", "B602", "lib/run.js", 6), finding("other", "B602", "lib/hello.js", 4)];
    expect(traced(problem(), findings).links).toMatchObject([{ findingId: "ran", confidence: "High", why: expect.stringContaining("ran when Bankai called this route") }]);
    // Without a place in the code, too.
    expect(traced(problem({ file: null, line: null }), findings).links.map((link) => link.findingId)).toEqual(["ran"]);
    expect(traced(problem({ fingerprint: "schemathesis:1", cwe: "CWE-755" }), findings).links).toMatchObject([{ findingId: "ran", confidence: "Low" }]);
  });

  it("keeps several candidates apart instead of choosing one", () => {
    expect(ids(problem(), [finding("a", "B602", "routes.js", 11), finding("b", "B605", "routes.js", 13)])).toEqual([["a", "High"], ["b", "High"]]);
  });

  it("offers shared code only when there are few candidates, and never the code of another route", () => {
    const shared = (id: string) => finding(id, "command-injection", `lib/${id}.js`, 3);
    expect(ids(problem(), [shared("a"), finding("route", "command-injection", "routes.js", 22)])).toEqual([["a", "Low"]]);
    expect(match(problem(), ["a", "b", "c", "d"].map(shared))).toEqual({ links: [], reason: expect.stringContaining("4 of this kind") });
    expect(match(problem(), [finding("reports", "command-injection", "reports/lib.py", 3)]).links).toEqual([]);
  });

  it("does not count the same finding twice", () => {
    const one = finding("a", "command-injection", "routes.js", 11);
    expect(ids(problem(), [one, one, { ...one, places: [...one.places, { file: "routes.js", line: 12 }] }])).toEqual([["a", "High"]]);
  });

  it.each<[string, Partial<Problem>, Partial<CodeFinding>, string]>([
    ["the finding is from another commit", {}, { commitSha: "b".repeat(40) }, "tested commit"],
    ["the problem is about every page", { attack: null }, {}, "whole app"],
    ["nobody knows which code answers", { file: null, line: null }, {}, "does not know which code"],
    ["nothing of its kind was found", { file: "far.js", line: 1 }, { rules: ["weak-random"] }, "No finding is in the code of this route"],
  ])("says why there is no match when %s", (_name, about, found, reason) => {
    expect(match(problem(about), [finding("a", "command-injection", "routes.js", 11, found)])).toEqual({ links: [], reason: expect.stringContaining(reason) });
  });

  it("does not look for one place when a server error happens at any address", () => {
    const anywhere = problem({ fingerprint: "schemathesis:1", path: "any address", file: null, line: null });
    expect(match(anywhere, [finding("a", "command-injection", "routes.js", 11)])).toEqual({ links: [], reason: expect.stringContaining("whole app") });
  });

  it("matches a library in a page with the finding for that package", () => {
    const library = problem({ rule: "10003", title: "Vulnerable JS Library", attack: null, description: "The identified library jquery, version 1.12.4 is vulnerable." });
    expect(ids(library, [finding("lodash", "GHSA-1", "package-lock.json", null, { component: "lodash" }), finding("jquery", "GHSA-2", "package-lock.json", null, { component: "jquery" })])).toEqual([["jquery", "Medium"]]);
  });
});

describe("comparing two tests", () => {
  const seen = (fingerprints: string[], extra: Partial<Observed> = {}): Observed => ({ scope: { tool: "1", login: "no" }, complete: true, fingerprints, ...extra });

  it("says what is new, gone and the same", () => {
    expect(compare(seen(["a", "b"]), seen(["b", "c", "c"]))).toEqual({ comparable: true, added: ["c"], missing: ["a"], same: ["b"] });
  });

  it("does not draw conclusions from a test that was not complete", () => {
    expect(compare(seen(["a"], { complete: false }), seen(["b"]))).toMatchObject({ added: null, missing: ["a"] });
    expect(compare(seen(["a"]), seen(["b"], { complete: false }))).toMatchObject({ added: ["b"], missing: null });
  });

  it("refuses to compare tests of different things", () => {
    expect(compare(seen([]), seen([], { scope: { tool: "2", login: "no", extra: "x" } }))).toEqual({ comparable: false, reason: "The two tests differ in tool. At least one of the two tests did not record extra." });
    expect(compare(seen([], { scope: { tool: "1", login: null } }), seen([]))).toEqual({ comparable: false, reason: "At least one of the two tests did not record login." });
  });
});
