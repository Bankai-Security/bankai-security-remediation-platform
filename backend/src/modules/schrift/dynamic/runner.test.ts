import { beforeEach, describe, expect, it, vi } from "vitest";
import { runApps } from "./runner.js";
import { connectionSettings } from "./services.js";
import type { AppToRun } from "./types.js";

const app = (extra: Partial<AppToRun> = {}): AppToRun => ({ root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "npm start", port: 3000, services: [], settings: [], reads: [], ...extra });
const CLOSED = JSON.stringify({ networks: 1, reached: [] });

let commands: string[];
let files: Record<string, string>;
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
  upload: async (path: string, file: string) => { files[path] = file; },
};
beforeEach(() => { commands = []; files = {}; answers = []; });
const run = (...apps: AppToRun[]) => runApps(machine, { archive: "code.tar.gz", commitSha: "a".repeat(40), apps });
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

describe("pointing an app at its databases", () => {
  it("fills in only addresses it knows", () => {
    expect(connectionSettings(["DB_HOST", "DB_PORT", "DB_PASS", "DB_NAME", "DB_POOL", "REDIS_URL", "MY_DB_HOST"], ["MySQL", "Redis"]))
      .toEqual({ DB_HOST: "mysql", DB_PORT: "3306", DB_PASS: "bankai-test-only", DB_NAME: "app", REDIS_URL: "redis://redis:6379" });
    expect(connectionSettings(["PGUSER", "REDIS_PASSWORD", "MONGO_URI"], ["PostgreSQL", "Redis", "MongoDB"])).toEqual({ PGUSER: "bankai", MONGO_URI: "mongodb://mongo:27017/app" });
    expect(connectionSettings(["DATABASE_URL"], [])).toEqual({});
  });
});
