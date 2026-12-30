import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorld, rpcs, table, users, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);

const PROJECT = "11111111-1111-4111-8111-111111111111";
const PROFILE = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(40);
const found = (root: string, extra: Row = {}): Row => ({
  root, ecosystem: "node", name: root, supported: true, reason: null, framework: { value: "Express", from: "package.json: express" }, runtime: null,
  install: { value: "npm ci", from: "package-lock.json" }, build: null, start: { value: "npm start", from: "package.json: scripts.start" }, test: null,
  port: { value: 3000, from: "app.js" }, services: [{ name: "Redis", from: "package.json: redis" }], settings: [{ name: "DB_HOST", from: "a.js", optional: false, secret: false }], routes: [{ method: "GET", path: "/a", file: "a.js", line: 1 }], missing: [], ...extra,
});
const approved = { root: ".", ecosystem: "node", install: "npm ci", build: "", start: "npm start", test: null, port: 3000, version: "22", services: ["Redis"], settings: [{ name: "DB_HOST", value: "db" }] };
let server: Server;
let url: string;
let role: string;

beforeAll(async () => {
  resetWorld();
  const { createApp } = await import("../app.js");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects/${PROJECT}/profile`;
}, 30_000);
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  resetWorld();
  role = "owner";
  users["access-1"] = { id: "user-1", email: "dev@example.com", aud: "authenticated", identities: [{}], user_metadata: {} };
  rpcs.project_role = () => role;
  table("projects").push({ id: PROJECT, name: "Shop", key_prefix: "SHO", owner_id: "user-1", github_repo: "acme/shop" });
  table("scans").push({ id: "s1", project_id: PROJECT, source: "github_ai", status: "Done", scan_type: "push", commit_sha: SHA });
  table("repository_profiles").push({
    id: PROFILE, project_id: PROJECT, repository: "acme/shop", commit_sha: SHA, profiler_version: 1, created_at: "2026-12-30T00:00:00Z", approval: null, approved_by: null, approved_at: null,
    profile: { version: 1, monorepo: true, incomplete: null, apps: [found("."), found("web", { supported: false, reason: "No." })] },
  });
});

const cookie = "bankai_at=access-1";
const get = async () => (await fetch(url, { headers: { cookie } })).json() as Promise<Row>;
const approve = async (apps: Row[], profileId = PROFILE) => {
  const response = await fetch(`${url}/approval`, { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ profileId, apps }) });
  return [response.status, await response.json() as Row] as const;
};
const row = () => table("repository_profiles")[0]!;

describe("the repository profile", () => {
  it("is the one of the last scanned commit, and starts out not approved", async () => {
    expect(await get()).toMatchObject({ repository: "acme/shop", scannedCommit: SHA, current: { id: PROFILE, commitSha: SHA, approval: null }, suggested: [] });
  });

  it("is gone once another commit was scanned, and its approval is only a suggestion for the next one", async () => {
    expect((await approve([approved]))[0]).toBe(200);
    table("scans")[0]!.commit_sha = "b".repeat(40);
    expect(await get()).toMatchObject({ scannedCommit: "b".repeat(40), current: null, suggested: [] });
    expect((await approve([approved]))[0]).toBe(409);
    table("repository_profiles").push({ ...row(), id: "33333333-3333-4333-8333-333333333333", commit_sha: "b".repeat(40), approval: null, approved_by: null, approved_at: null });
    expect(await get()).toMatchObject({ current: { commitSha: "b".repeat(40), approval: null }, suggested: [{ root: ".", start: "npm start" }] });
  });

  it("reads a profile and an approval from before versions and settings existed", async () => {
    row().approval = { apps: [{ root: ".", ecosystem: "node", install: null, build: null, start: "npm start", test: null, port: 3000, services: [], network: true }] };
    row().approved_at = "2026-12-30T00:00:00Z";
    const { current } = await get();
    expect(current.profile.apps[0]).toMatchObject({ version: null, versionProblem: null, routes: [{ path: "/a", mounted: false, inputs: [] }] });
    expect(current.approval.apps[0]).toEqual({ root: ".", ecosystem: "node", version: null, install: null, build: null, start: "npm start", test: null, port: 3000, services: [], settings: [], login: null, trace: false });
    // The same commit, read again by a newer profiler: what was approved is only a suggestion.
    table("repository_profiles").unshift({ ...row(), id: "33333333-3333-4333-8333-333333333333", profiler_version: 2, approval: null, approved_by: null, approved_at: null });
    expect(await get()).toMatchObject({ current: { approval: null }, suggested: [{ start: "npm start" }] });
  });

  it("ignores pull request scans, and says when there is no repository", async () => {
    table("scans")[0]!.scan_type = "pull_request";
    expect(await get()).toMatchObject({ scannedCommit: null, current: null });
    table("projects")[0]!.github_repo = null;
    expect(await get()).toMatchObject({ repository: null, current: null });
  });

  it("records who approved what, and withdraws it again", async () => {
    const [status, body] = await approve([approved]);
    expect([status, body.approval.apps[0].build]).toEqual([200, null]);
    expect(row()).toMatchObject({ approved_by: "user-1", approval: { apps: [{ root: ".", version: "22", services: ["Redis"], settings: [{ name: "DB_HOST", value: "db" }] }] }, profile: { version: 1 } });
    expect(await get()).toMatchObject({ current: { approval: { apps: [{ start: "npm start" }] } } });
    expect((await approve([]))[0]).toBe(200);
    expect(row()).toMatchObject({ approval: null, approved_by: null, approved_at: null });
    expect(table("activity_events").map((item) => item.summary)).toEqual(["approved how to run", "withdrew the approval to run"]);
  });

  it.each<[string, Row[]]>([
    ["an app that is not there", [{ ...approved, root: "other" }]], ["an app that is not supported", [{ ...approved, root: "web" }]],
    ["the same app twice", [approved, approved]], ["a service nobody found", [{ ...approved, services: ["MongoDB"] }]],
    ["no start command", [{ ...approved, start: " " }]], ["a command of two lines", [{ ...approved, test: "npm test\ncurl x" }]], ["a wrong port", [{ ...approved, port: 70_000 }]],
    ["no version", [{ ...approved, version: undefined }]], ["a version Bankai does not offer", [{ ...approved, version: "22; id" }]], ["a Python version for Node.js", [{ ...approved, version: "3.12" }]],
    ["a setting the code does not read", [{ ...approved, settings: [{ name: "PATH", value: "/x" }] }]], ["a setting twice", [{ ...approved, settings: [approved.settings[0]!, approved.settings[0]!] }]],
    ["a value of two lines", [{ ...approved, settings: [{ name: "DB_HOST", value: "a\nb" }] }]], ["what looks like a real key", [{ ...approved, settings: [{ name: "DB_HOST", value: `sk_${"live"}_0123456789abcdef` }] }]],
  ])("does not approve %s", async (_name, apps) => {
    expect((await approve(apps))[0]).toBe(422);
    expect(row().approval).toBeNull();
  });

  const login = { path: "/login", format: "json", fields: [{ name: "email", value: "a@example.com" }, { name: "password", value: "made-up" }], passwordField: "password", signup: { path: "/signup", fields: [] } };
  it("keeps a made-up test account, and refuses a wrong or real one", async () => {
    expect((await approve([{ ...approved, login }]))[1].approval.apps[0].login).toEqual(login);
    await approve([]);
    for (const wrong of [{ path: "http://other.example/login" }, { path: "/a b" }, { passwordField: "pin" }, { fields: [] }, { fields: [{ name: "password", value: `sk_${"live"}_0123456789abcdef` }] }, { signup: { path: "signup", fields: [] } }]) {
      expect((await approve([{ ...approved, login: { ...login, ...wrong } }]))[0], JSON.stringify(wrong)).toBe(422);
    }
    expect(row().approval).toBeNull();
  });

  it.each(["editor", "viewer"])("lets %ss read but not approve", async (name) => {
    role = name;
    expect((await get()).current.id).toBe(PROFILE);
    expect((await approve([approved]))[0]).toBe(403);
    expect(row().approval).toBeNull();
  });
});
