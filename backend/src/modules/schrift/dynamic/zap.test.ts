import { describe, expect, it } from "vitest";
import { concretePath, requestsFor, type Route } from "./requests.js";
import { readReport, scanEnded, zapPlan } from "./zap.js";

const route = (method: string, path: string, inputs: Route["inputs"] = []): Route => ({ method, path, file: "routes.js", line: 4, inputs });
const alert = (extra = {}) => ({ pluginid: "40018", alert: "SQL Injection", riskcode: "3", confidence: "2", desc: "<p>One &lt;b&gt;</p><p>Two</p>", solution: "", cweid: "89", instances: [{ uri: "http://app:3000/users/1?q=%27", method: "GET", param: "q", attack: "'", evidence: "" }], ...extra });
const report = (...alerts: object[]) => JSON.stringify({ site: [{ alerts }] });

describe("the requests for a route", () => {
  it.each([["/users/:id", "/users/1"], ["/a/:id(\\d+)?/b", "/a/1/b"], ["/c/<int:id>/", "/c/1/"], ["/d/{id}", "/d/1"], ["/e/[...slug]", "/e/1"], ["/f/*", "/f/1"], ["g h?#", "/g%20h%3F%23"]])("turns %s into %s", (path, expected) => {
    expect(concretePath(path)).toBe(expected);
  });

  it("names every input, tries both kinds of form, and deletes last", () => {
    const requests = requestsFor([route("DELETE", "/x"), route("POST", "/login", [{ name: "next", in: "query" }, { name: "user", in: "body" }]), route("ALL", "/all"), route("OPTIONS", "/o")]);
    expect(requests.map(({ method, path, body }) => `${method} ${path} ${body}`)).toEqual([
      "GET / ", 'POST /login?next=%2F {"user":"1"}', "POST /login?next=%2F user=1", "GET /all ", "POST /all {}", "DELETE /x ",
    ]);
  });
});

describe("ZAP's plan", () => {
  it("stays on the app, and follows links only when no route is known", () => {
    const plan = (routes: Route[], services: string[] = []) => JSON.parse(zapPlan("http://app:3000", requestsFor(routes), services, 4));
    const { env, jobs } = plan([route("GET", "/a")], ["MySQL", "Redis"]);
    expect(env.contexts).toEqual([{ name: "app", urls: ["http://app:3000"], includePaths: ["http://app:3000.*"], excludePaths: [] }]);
    const signedIn = zapPlan("http://app:3000", requestsFor([]), [], 4, { Authorization: "Bearer x" });
    expect(JSON.parse(signedIn).jobs[0]).toMatchObject({ type: "replacer", rules: [{ matchType: "req_header", matchString: "Authorization", replacementString: "Bearer x" }] });
    expect(signedIn).toContain("(out|off)");
    expect(jobs.map((job: { type: string }) => job.type)).not.toContain("spider");
    expect(JSON.stringify(jobs)).toContain('"id":40019');
    expect(plan([]).jobs.map((job: { type: string }) => job.type)).toContain("spider");
  });

  it("knows a scan that was cut off", () => {
    const log = (time: string) => `Job activeScan finished, time taken: ${time}`;
    expect([scanEnded(log("00:03:59"), 4), scanEnded(log("00:04:00"), 4), scanEnded("Job activeScan started", 4)]).toEqual([true, false, false]);
  });
});

describe("ZAP's report", () => {
  it("ties a problem to the route and its place in the code", () => {
    const { problems } = readReport(report(alert()), ".", [route("GET", "/users/:id")]);
    expect(problems).toEqual([expect.objectContaining({ title: "SQL Injection", severity: "High", confidence: "Medium", cwe: "CWE-89", method: "GET", path: "/users/:id", input: "q", file: "routes.js", line: 4, description: "One <b>\nTwo", places: 1 })]);
    expect(readReport(report(alert()), ".", []).problems[0]).toMatchObject({ path: "/users/1", file: null });
  });

  it("makes one problem of what was seen on many pages, and drops information and false positives", () => {
    const header = (uri: string) => ({ uri, method: "GET", param: "", attack: "", evidence: "" });
    const { problems } = readReport(report(alert({ pluginid: "10038", alert: "No policy", riskcode: "2", instances: [header("http://app/a"), header("http://app/b")] }), alert({ riskcode: "0" }), alert({ confidence: "0" })), ".", []);
    expect(problems).toEqual([expect.objectContaining({ title: "No policy", places: 2 })]);
  });

  it("gives the same problem the same fingerprint, whatever the attack was", () => {
    const print = (extra: object, root = ".") => readReport(report(alert({ instances: [{ uri: "http://app/a", method: "GET", param: "q", attack: "'", evidence: "", ...extra }] })), root, []).problems[0]!.fingerprint;
    expect(print({})).toBe(print({ attack: "other", evidence: "x" }));
    expect(new Set([print({}), print({ param: "r" }), print({ method: "POST" }), print({}, "api")]).size).toBe(4);
  });

  it("refuses another form, removes control characters, and says when it kept too few", () => {
    expect(() => readReport("[]", ".", [])).toThrow("unexpected form");
    expect(() => readReport(report(alert({ riskcode: "9" })), ".", [])).toThrow("unexpected form");
    expect(readReport(report(alert({ alert: "A\u0000\u001b" })), ".", []).problems[0]!.title).toBe("A");
    const many = Array.from({ length: 201 }, (_, index) => ({ uri: `http://app/${index}`, method: "GET", param: "q", attack: "'", evidence: "" }));
    expect(readReport(report(alert({ instances: many })), ".", [])).toMatchObject({ cut: true, problems: { length: 200 } });
  });
});
