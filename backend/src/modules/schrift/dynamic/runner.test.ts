import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS, runApps } from "./runner.js";
import { connectionSettings } from "./services.js";
import type { AppToRun } from "./types.js";
import { SCHEMATHESIS_IMAGE } from "./schemathesis.js";
import { ZAP_IMAGE } from "./zap.js";

const app = (extra: Partial<AppToRun> = {}): AppToRun => ({ root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "npm start", port: 3000, services: [], notAllowed: [], settings: [], reads: [], routes: [], login: null, trace: false, ...extra });
const CLOSED = JSON.stringify({ networks: 1, reached: [] });

let commands: string[];
let files: Record<string, string>;
let report: string;
let summary: string;
let unexpected: string;
let browser: string;
let traced: string;
let answers: Array<[RegExp, { code?: number; output?: string }]>;
const machine = {
  run: vi.fn(async (command: string) => {
    commands.push(command);
    const answer = answers.find(([pattern]) => pattern.test(command))?.[1];
    if (answer) return { code: 0, output: "", ...answer };
    if (command.includes("escape.js")) return { code: 0, output: CLOSED };
    if (command.includes("probe.js")) return { code: 0, output: JSON.stringify({ answered: true, status: 404 }) };
    if (command.includes("docker inspect -f")) return { code: 0, output: "true 0 false\n" };
    return { code: 0, output: "" };
  }),
  write: async (path: string, text: string) => { files[path] = text; },
  read: async (path: string) => (path.endsWith("summary.json") ? summary : path.endsWith("failures.json") ? unexpected : path.endsWith("traced/result.json") ? traced : path.endsWith("result.json") ? browser : report),
  upload: async (path: string, file: string) => { files[path] = file; },
};
const SEEN = { finished: true, cut: false, silent: 0, pages: 2, scripts: [] as string[], requests: [] as object[], found: [] as object[] };
beforeEach(() => { report = "{}"; browser = JSON.stringify(SEEN); unexpected = '{"cut":false,"errors":[],"failures":[]}'; summary = JSON.stringify({ stop_reason: "completed", operations: { selected: 1, tested: 1 }, errors: [] }); commands = []; files = {}; answers = []; });
const run = (...apps: AppToRun[]) => runApps(machine, { archive: "code.tar.gz", commitSha: "a".repeat(40), apps, test: false });
const test = async (extra: Partial<AppToRun> = {}, limits = LIMITS) => (await runApps(machine, { archive: "code.tar.gz", commitSha: "a".repeat(40), apps: [app(extra)], test: true }, limits)).apps[0]!;
const ran = (text: string) => commands.findIndex((command) => command.includes(text));

describe("running an approved app", () => {
  it("installs, starts, checks and stops it, and claims nothing more", async () => {
    const result = await run(app());
    expect(result.apps).toEqual([expect.objectContaining({ outcome: "ran", step: null, reason: null, httpStatus: 404 })]);
    const order = [ran("npm ci"), ran("docker rm -f bankai-proxy"), ran("npm start"), ran("probe.js http app 3000"), ran("docker rm -fv")];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(0);
  });

  it("tries both networks before any code of the app runs on them", async () => {
    await run(app());
    const checks = commands.flatMap((command, index) => (command.includes("escape.js") ? [index] : []));
    expect(checks).toHaveLength(2);
    expect(checks[0]).toBeLessThan(ran("npm ci"));
    expect(checks[1]).toBeLessThan(ran("npm start"));
  });

  it.each([
    ["the network is open", JSON.stringify({ networks: 1, reached: ["1.1.1.1:443"] }), "not closed: 1.1.1.1:443"],
    ["the check had no network", JSON.stringify({ networks: 0, reached: [] }), "could not be checked"],
    ["the check said nothing", "", "could not be checked"],
  ])("runs nothing when %s, and still cleans up", async (_name, output, message) => {
    answers = [[/escape\.js/, { output }]];
    await expect(run(app())).rejects.toThrow(message);
    expect(ran("npm ci")).toBe(-1);
    expect(ran("docker rm -fv")).toBeGreaterThan(0);
  });

  it("fails as a whole when the firewall cannot be set or an app cannot be removed", async () => {
    answers = [[/nft -f/, { code: 127 }]];
    await expect(run(app())).rejects.toThrow("firewall");
    expect(ran("npm ci")).toBe(-1);
    answers = [[/docker rm -fv/, { code: 1 }]];
    await expect(run(app(), app())).rejects.toThrow("could not be stopped");
  });

  it.each([
    ["install", /bankai-install --label/, { code: 1, output: "boom" }, "The install failed (exit 1)."],
    ["install", /bankai-install --label/, { code: 137 }, "too much memory"],
    ["start", /docker inspect -f/, { output: "false 1 false" }, "stopped by itself (exit 1)"],
    ["start", /docker inspect -f/, { output: "false 137 true" }, "too much memory"],
  ] as const)("reports a failed %s as could not be tested", async (step, pattern, answer, reason) => {
    answers = [[pattern, answer]];
    const [result] = (await run(app())).apps;
    expect(result).toMatchObject({ outcome: "could_not_test", step, httpStatus: null });
    expect(result!.reason).toContain(reason);
  });

  it("names the hosts an install was refused", async () => {
    answers = [[/bankai-install --label/, { code: 1 }], [/grep '\^DENY/, { output: "DENY github.com\nDENY $(id)\n" }]];
    expect((await run(app())).apps[0]!.reason).toBe("The install failed (exit 1). It asked for github.com, and only package registries can be reached.");
  });

  it("goes on with the next app", async () => {
    answers = [[/python:3\.6' >/, { code: 1 }]];
    const { apps } = await run(app({ ecosystem: "python", version: "3.6" }), app({ version: null }), app({ root: "../up" }), app({ services: ["Kafka"] }), app({ root: "web" }));
    expect(apps.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["could_not_test", "Bankai could not download the image python:3.6."], ["could_not_test", "No language version was approved."], ["could_not_test", "Its folder is outside the repository."],
      ["could_not_test", "Bankai cannot start Kafka yet."], ["ran", null],
    ]);
  });

  it("keeps commands, folders and values from becoming commands of the machine", async () => {
    await run(app({ root: "it's; id", start: "echo 'x'; id", settings: [{ name: "KEY", value: "$(id) 'x'" }] }));
    const start = commands.find((command) => command.includes("--name bankai-start"))!;
    expect(start).toContain(`-w '/repo/it'\\''s; id'`);
    expect(start).toContain(`sh -c 'echo '\\''x'\\''; id'`);
    expect(commands.join("\n")).not.toContain("$(id) 'x'");
    expect(files["/job/app/start.env"]).toContain("KEY=$(id) 'x'\n");
    answers = [];
    expect((await run(app({ settings: [{ name: "A\nB", value: "x" }] }))).apps[0]).toMatchObject({ outcome: "could_not_test", step: "prepare" });
  });

  it("gives the app only made-up values and none of Bankai's own", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "bankai-own-secret");
    await run(app({ services: ["PostgreSQL"], reads: ["DATABASE_URL", "PORT", "API_KEY", "HOST"], settings: [{ name: "HOST", value: "::" }] })).then(({ apps }) => {
      expect(apps[0]!.filledIn).toEqual(["DATABASE_URL", "PORT"]);
    });
    vi.unstubAllEnvs();
    expect(files["/job/app/start.env"]).toMatch(/^DATABASE_URL=postgresql:\/\/bankai:bankai-test-only@postgres:5432\/app$/m);
    expect(files["/job/app/start.env"]).toMatch(/^HOST=::$/m);
    expect(files["/job/app/start.env"]).not.toMatch(/API_KEY|PROXY/);
    expect(JSON.stringify([commands, files])).not.toContain("bankai-own-secret");
  });

  it("removes control characters from the app's output", async () => {
    answers = [[/docker logs bankai-start/, { output: "\u001b[31mred\u001b[0m\u0000 ok\u0007\nnext" }]];
    expect((await run(app())).apps[0]!.log).toBe("red ok\nnext");
  });
});

describe("testing an app with ZAP", () => {
  const route = (path: string) => ({ method: "GET", path, file: "a.js", line: 1, inputs: [] });
  const finished: [RegExp, { output: string }] = [/grep -a '\^Job/, { output: "Job activeScan finished, time taken: 00:01:10" }];
  const alive: [RegExp, { output: string }] = [/State\.Running}}' bankai-start/, { output: "true" }];

  it("attacks only the running app, on its closed network, and says how much it reached", async () => {
    answers = [finished, alive, [/visit\.js/, { output: "[200,404,401,500]" }]];
    const result = await test({ routes: [route("/gone"), route("/admin"), route("/x")] });
    expect(result).toMatchObject({ outcome: "ran", test: { status: "complete", reason: null, version: "2.17.1", routes: { known: 3, answered: 1, behindLogin: 1, failing: 1 }, problems: [] } });
    const zap = commands.find((command) => command.includes("--name bankai-zap"))!;
    expect(zap).toContain("--network bankai-app");
    expect(zap).toContain("@sha256:");
    expect(ran("--name bankai-zap")).toBeGreaterThan(ran("npm start"));
    expect(ran("--name bankai-zap")).toBeLessThan(ran("docker rm -fv"));
    expect(files["/job/app/zap/plan.yaml"]).toContain('"urls":["http://app:3000"]');
  });

  it.each([
    ["ZAP is cut off", () => { answers = [alive]; }, "partial", "ran out of time"],
    ["the app falls over", () => { answers = [finished, [/State\.Running}}' bankai-start/, { output: "false" }]]; }, "partial", "stopped during the test"],
    ["ZAP leaves no report", () => { answers = [[/report\.json/, { code: 1 }]]; }, "failed", "without a report"],
    ["the report is broken", () => { report = "{"; }, "failed", "could not be read"],
    ["ZAP cannot be downloaded", () => { answers = [[new RegExp(`inspect '${ZAP_IMAGE}`), { code: 1 }]]; }, "failed", "could not download ZAP"],
  ])("never calls a test complete when %s", async (_name, arrange, status, reason) => {
    arrange();
    const { outcome, test: result } = await test();
    expect(outcome).toBe("ran");
    expect(result).toMatchObject({ status, reason: expect.stringContaining(reason) });
  });

  it("does not call a test complete when a database was missing or no route worked", async () => {
    const visit = (output: string): [RegExp, { output: string }] => [/visit\.js/, { output }];
    answers = [finished, alive, visit("[200,200]")];
    expect((await test({ routes: [route("/a")], notAllowed: ["MySQL"] })).test).toMatchObject({ status: "partial", reason: expect.stringContaining("uses MySQL"), routes: { answered: 1 } });
    answers = [finished, alive, visit("[200,500]")];
    expect((await test({ routes: [route("/a")] })).test).toMatchObject({ status: "partial", reason: expect.stringContaining("None of the known routes"), routes: { answered: 0, failing: 1 } });
  });

  describe("with a login", () => {
    const setup = { path: "/login", format: "json" as const, fields: [{ name: "user", value: "u" }, { name: "password", value: "p" }], passwordField: "password", signup: { path: "/signup", fields: [] } };
    const routes = [route("/open"), route("/mine"), route("/logout")];
    /** The visits answer in this order; the last one repeats. */
    const visits = (...outputs: string[]) => { let next = 0; answers.push([/visit\.js/, { get output() { return outputs[Math.min(next++, outputs.length - 1)]!; } }]); };
    const signedIn: [RegExp, { output: string }] = [/login\.js/, { output: JSON.stringify({ ok: true, signup: 201, login: 200, headers: { Cookie: "a=1; s=secret-session", "X-Other": "no" } }) }];

    it("signs in, tells ZAP, and says what it opened", async () => {
      answers = [finished, alive, signedIn];
      report = JSON.stringify({ site: [{ alerts: [{ pluginid: "40012", alert: "XSS", riskcode: "3", confidence: "2", instances: [{ uri: "http://app:3000/mine", method: "GET", param: "q", attack: "x", evidence: "id secret-session" }] }] }] });
      visits("[200,200,401,302]", "[200,200,200]", "[200]");
      const { test: result } = await test({ routes, login: setup });
      expect(result).toMatchObject({ status: "complete", login: { ok: true, opened: 1 }, routes: { known: 3, answered: 2, behindLogin: 0 } });
      const plan = files["/job/app/zap/plan.yaml"]!;
      expect(plan).toContain('"matchString":"Cookie"');
      expect(plan).not.toContain("X-Other");
      expect(plan).not.toContain("http://app:3000/logout");
      expect(result!.problems).toMatchObject([{ evidence: "id [session]" }]);
    });

    it("counts a route that fell over without a login, but not one that works by chance", async () => {
      const failing = [route("/open"), route("/me"), route("/shaky")];
      answers = [finished, alive, signedIn];
      // Without a login, with one, once more without one, and at the end with one.
      visits("[200,200,500,500]", "[200,200,200,200]", "[500,200]", "[200]");
      expect((await test({ routes: failing, login: setup })).test).toMatchObject({ status: "complete", login: { ok: true, opened: 1 }, routes: { answered: 3, failing: 0 } });
      answers = [finished, alive, signedIn];
      visits("[200,200,500,500]", "[200,200,200,200]", "[500,200]", "[500]");
      expect((await test({ routes: failing, login: setup })).test).toMatchObject({ status: "partial", reason: expect.stringContaining("login ended") });
    });

    it("is not complete when the login failed or ended", async () => {
      answers = [finished, alive, [/login\.js/, { output: JSON.stringify({ ok: false, why: "refused", signup: 400, login: 401 }) }]];
      visits("[200,200,401,302]");
      expect((await test({ routes, login: setup })).test).toMatchObject({ status: "partial", login: { ok: false, opened: 0 }, reason: expect.stringMatching(/could not log in.*answered 401.*sign-up answered 400/) });
      answers = [finished, alive, signedIn];
      visits("[200,200,401,302]", "[200,200,200]", "[401]");
      expect((await test({ routes, login: setup })).test).toMatchObject({ status: "partial", reason: expect.stringContaining("login ended") });
    });
  });

  describe("with unexpected values", () => {
    const visit: [RegExp, { output: string }] = [/visit\.js/, { output: "[200,200,500,401,200]" }];
    const routes = [route("/works"), route("/broken"), route("/admin"), route("/logout")];

    it("sends them only to routes that work, after ZAP and on the closed network", async () => {
      answers = [finished, alive, visit];
      unexpected = JSON.stringify({ cut: false, errors: [], failures: [{ method: "GET", path: "/works", url: "http://app:3000/works", contentType: null, body: "", status: 500, answer: "x" }] });
      expect((await test({ routes })).api).toMatchObject({ status: "complete", reason: null, routes: { known: 4, tested: 1 }, problems: [{ path: "/works" }] });
      expect(Object.keys(JSON.parse(files["/job/app/api/openapi.json"]!).paths)).toEqual(["/works"]);
      const command = commands.find((item) => item.includes("--name bankai-api"))!;
      expect(command).toContain("--network bankai-app");
      expect(command).toContain("@sha256:");
      expect(command).toContain("docker kill -s INT bankai-api");
      expect(ran("--name bankai-api")).toBeGreaterThan(ran("--name bankai-zap"));
      expect(ran("--name bankai-api")).toBeLessThan(ran("docker rm -fv"));
    });

    it.each([
      ["any address", "the same body fails where no route is", "[404,500]"],
      ["/works", "only the route fails", "[404,404]"],
      ["/works", "every body fails where no route is, which proves nothing", "[500,500]"],
      ["/works", "the second look got no answer", ""],
    ])("blames %s when %s", async (path, _why, second) => {
      let visits = 0;
      answers = [finished, alive, [/visit\.js/, { get output() { return visits++ ? second : "[200,200]"; } }]];
      unexpected = JSON.stringify({ cut: false, errors: [], failures: [{ method: "POST", path: "/works", url: "http://app:3000/works", contentType: "application/json", body: "#", status: 500, answer: "x" }] });
      expect((await test({ routes: [{ ...route("/works"), method: "POST" }] })).api).toMatchObject({ status: "complete", problems: [{ path }] });
      expect(JSON.parse(files["/job/app/zap/requests.json"]!)).toMatchObject([{ method: "POST", body: "{}" }, { method: "POST", body: "#" }]);
    });

    it.each<[string, () => void, Partial<AppToRun>, string, string]>([
      ["no route is known", () => {}, { routes: [] }, "failed", "No routes were known"],
      ["no route works", () => { answers.unshift([/visit\.js/, { output: "[200,500]" }]); }, { routes: [route("/broken")] }, "failed", "No known route worked"],
      ["it cannot be downloaded", () => { answers.unshift([new RegExp(`inspect '${SCHEMATHESIS_IMAGE}`), { code: 1 }]); }, {}, "failed", "could not download"],
      ["it leaves no report", () => { answers.unshift([/record\.ndjson &&/, { code: 1 }]); }, {}, "failed", "without a report"],
      ["its record cannot be read", () => { answers.unshift([/failures\.js /, { code: 137 }]); }, {}, "failed", "could not be read"],
      ["the app had stopped", () => { answers.unshift([alive[0], { output: "false" }]); }, {}, "failed", "already stopped"],
      ["it was cut off", () => { summary = summary.replace("completed", "interrupted"); }, {}, "partial", "ran out of time"],
    ])("never calls it complete when %s", async (_name, arrange, extra, status, reason) => {
      answers = [finished, alive, visit];
      arrange();
      expect((await test({ routes, ...extra })).api).toMatchObject({ status, reason: expect.stringContaining(reason) });
    });
  });

  describe("with a recorder", () => {
    beforeEach(() => { traced = JSON.stringify({ recorders: 1, finished: true, routes: [{ route: 0, code: [{ file: "db.js", lines: [[3, 5]] }] }, { route: 9, code: [{ file: "x.js", lines: [[1, 1]] }] }] }); });

    it("runs only when it was approved, after every test, and in a new start of the app", async () => {
      answers = [finished, alive];
      expect(await test({ routes: [route("/a")] })).toMatchObject({ trace: null });
      expect(JSON.stringify(files)).not.toContain("--require /record");
      expect((await test({ routes: [route("/a")], trace: true, settings: [{ name: "NODE_OPTIONS", value: "--max-old-space-size=99" }] })).trace)
        .toEqual({ status: "complete", reason: null, routes: [{ method: "GET", path: "/a", code: [{ file: "db.js", lines: [[3, 5]] }] }] });
      expect(files["/job/app/trace.env"]).toContain("NODE_OPTIONS=--require /record/record.js --max-old-space-size=99\n");
      expect(files["/job/app/start.env"]).not.toContain("/record/");
      const again = commands.findIndex((command) => command.includes("trace.env"));
      expect(again).toBeGreaterThan(ran("--name bankai-api"));
      expect(commands[again]).toMatch(/--cap-drop ALL.*-v \/job\/record:\/record:ro.*--network bankai-app/);
    });

    it.each<[string, () => void, string]>([
      ["the app does not start again", () => { answers.unshift([/logs bankai-start/, { output: "" }]); let starts = 0; answers.unshift([/inspect -f '\{\{\.State\.Running}} \{\{/, { get output() { return ++starts > 2 ? "false 1 false" : "true 0 false"; } }]); }, "did not start again"],
      ["it was not loaded", () => { traced = '{"recorders":0,"finished":true,"routes":[]}'; }, "did not start inside"],
      ["its report is broken", () => { traced = "{"; }, "could not be read"],
      ["the machine refuses it", () => { answers.unshift([/mkdir -p \/job\/app\/trace/, { code: 1 }]); }, "folders could not be made"],
    ])("costs no other result when %s", async (_name, arrange, reason) => {
      answers = [finished, alive, [/visit\.js/, { output: "[200,200]" }]];
      arrange();
      expect(await test({ routes: [route("/a")], trace: true })).toMatchObject({ outcome: "ran", test: { status: "complete" }, trace: { status: "failed", reason: expect.stringContaining(reason) } });
    });
  });

  describe("in a browser", () => {
    it("opens only the running app, before the attacks, and hands them the requests of its pages", async () => {
      answers = [finished, alive, [/visit\.js/, { output: "[404,200]" }]];
      browser = JSON.stringify({ ...SEEN, requests: [{ method: "GET", path: "/hidden", query: ["q"], body: [] }, { method: "GET", path: "/known", query: ["more"], body: [] }], found: [{ path: "/known", input: null, sent: "/known#x", fromServer: false }] });
      const result = await test({ routes: [route("/known")] });
      expect(result.browser).toMatchObject({ status: "complete", reason: null, pages: 2, added: 1, problems: [{ path: "/known", severity: "High" }] });
      expect(result.test!.routes.known).toBe(2);
      expect(files["/job/app/zap/plan.yaml"]).toContain("http://app:3000/hidden?q=1");
      expect(files["/job/app/zap/plan.yaml"]).toContain("http://app:3000/known?more=1");
      expect(JSON.parse(files["/job/app/browser/setup.json"]!)).toEqual({ origin: "http://bankai-start:3000", paths: ["/", "/known"], session: {}, seconds: 90 });
      const command = commands.find((item) => item.includes("--name bankai-browser"))!;
      expect(command).toMatch(/--cap-drop ALL.*--network bankai-app.*@sha256:/);
      expect(ran("--name bankai-browser")).toBeLessThan(ran("--name bankai-zap"));
    });

    it.each<[string, () => void, string, string]>([
      ["it was cut off", () => { browser = JSON.stringify({ ...SEEN, finished: false }); }, "partial", "ran out of time"],
      ["an address did not open", () => { browser = JSON.stringify({ ...SEEN, silent: 1 }); }, "partial", "1 address did not open"],
      ["pages need another site's code", () => { browser = JSON.stringify({ ...SEEN, scripts: ["cdn.example.com"] }); }, "partial", "cdn.example.com"],
      ["it left no report", () => { answers.unshift([/browser\/result\.json/, { code: 1 }]); }, "failed", "without a report"],
      ["its report is broken", () => { browser = "{"; }, "failed", "could not be read"],
      ["it cannot be downloaded", () => { answers.unshift([/inspect 'mcr/, { code: 1 }]); }, "failed", "could not download"],
    ])("is never complete when %s, and the other tests go on", async (_name, arrange, status, reason) => {
      answers = [finished, alive];
      arrange();
      expect(await test()).toMatchObject({ browser: { status, reason: expect.stringContaining(reason) }, test: { status: "complete" } });
    });
  });

  describe("with its own description of its routes", () => {
    const visits = (...outputs: string[]) => { let next = 0; answers.push([/visit\.js/, { get output() { return outputs[Math.min(next++, outputs.length - 1)]!; } }]); };
    const document = (...paths: string[]): [RegExp, { output: string }] => [/spec\.py/, { output: JSON.stringify({ documents: [{ from: "openapi.yaml", base: "", routes: paths.map((path) => ({ method: "GET", path, query: [], body: [] })) }], unreadable: [], cut: false }) }];

    it("tests a described route only when it answers unlike an address that does not exist", async () => {
      answers = [finished, alive, document("/real", "/old", "/known")];
      // Beside both (one address), then the two; then the start page and the two known routes.
      visits("[404,200,404]", "[200,200,200]");
      const result = await test({ routes: [route("/known")] });
      expect(result.described).toEqual({ from: ["openapi.yaml"], unreadable: [], added: 1, unconfirmed: 1, cut: false });
      expect(result.test!.routes).toMatchObject({ known: 2, answered: 2 });
      expect(files["/job/app/zap/plan.yaml"]).toContain("http://app:3000/real");
      expect(files["/job/app/zap/plan.yaml"]).not.toContain("http://app:3000/old");
      expect(Object.keys(JSON.parse(files["/job/app/api/openapi.json"]!).paths)).toEqual(["/known", "/real"]);
    });

    it("believes no route when every address answers the same, or none does", async () => {
      for (const output of ["[200,200]", "[null,200]", ""]) {
        answers = [finished, alive, document("/real")];
        visits(output);
        expect((await test()).described).toMatchObject({ added: 0, unconfirmed: 1 });
      }
    });

    it("reads the description without a way out, and goes on without one", async () => {
      answers = [finished, alive, [/spec\.py/, { code: 137, output: "" }]];
      expect(await test()).toMatchObject({ described: null, test: { status: "complete" } });
      expect(commands.find((command) => command.includes("spec.py /repo") || command.includes("/bankai/spec.py"))).toMatch(/--cap-drop ALL.*--network bankai-app -v \/job\/app\/repo:\/repo:ro/);
    });
  });

  it("does not start a test it has no time for, and tests nothing that did not run", async () => {
    expect((await test({}, { ...LIMITS, test: 60 })).test).toMatchObject({ status: "failed" });
    expect(ran("--name bankai-zap")).toBe(-1);
    expect((await test({ version: null })).test).toBeNull();
  });
});

describe("pointing an app at its databases", () => {
  it("fills in only addresses it knows", () => {
    expect(connectionSettings(["DB_HOST", "DB_PORT", "DB_PASS", "DB_NAME", "DB_POOL", "REDIS_URL", "MY_DB_HOST"], ["MySQL", "Redis"]))
      .toEqual({ DB_HOST: "mysql", DB_PORT: "3306", DB_PASS: "bankai-test-only", DB_NAME: "app", REDIS_URL: "redis://redis:6379" });
    expect(connectionSettings(["PGUSER", "REDIS_PASSWORD", "MONGO_URI"], ["PostgreSQL", "Redis", "MongoDB"])).toEqual({ PGUSER: "bankai", MONGO_URI: "mongodb://mongo:27017/app" });
    expect(connectionSettings(["DATABASE_URL"], [])).toEqual({});
  });
});
