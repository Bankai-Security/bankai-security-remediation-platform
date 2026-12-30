import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorld, rpcs, table, users, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);

const PROJECT = "11111111-1111-4111-8111-111111111111";
const PROFILE = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(40);
const headers = { cookie: "bankai_at=access-1", "content-type": "application/json" };
let server: Server;
let url: string;
let role: string;

beforeAll(async () => {
  resetWorld();
  const { createApp } = await import("../app.js");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects/${PROJECT}/live-tests`;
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
    id: PROFILE, project_id: PROJECT, repository: "acme/shop", commit_sha: SHA, profiler_version: 2, created_at: "2026-12-30T00:00:00Z", approved_by: "user-1", approved_at: "2026-12-30T00:00:00Z",
    approval: { apps: [{ root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "npm start", test: null, port: 3000, services: [], settings: [] }] },
    profile: { version: 2, monorepo: false, incomplete: null, apps: [] },
  });
});

const get = async () => (await fetch(url, { headers })).json() as Promise<Row>;
const start = async (profileId = PROFILE) => {
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ profileId }) });
  return [response.status, await response.json() as Row] as const;
};

describe("starting a live test", () => {
  it("saves a request for exactly the approved commit, and says who asked", async () => {
    expect((await start())[0]).toBe(201);
    expect(table("live_tests")).toEqual([expect.objectContaining({ project_id: PROJECT, profile_id: PROFILE, repository: "acme/shop", commit_sha: SHA, requested_by: "user-1" })]);
    expect(table("activity_events")).toEqual([expect.objectContaining({ summary: "started a live test of", link_label: "acme/shop" })]);
  });

  it.each([
    ["an editor asks", () => { role = "editor"; }, 403],
    ["the approval was withdrawn", () => { Object.assign(table("repository_profiles")[0]!, { approval: null, approved_at: null }); }, 409],
    ["a newer commit was scanned", () => { table("scans")[0]!.commit_sha = "b".repeat(40); }, 409],
    ["the month's tests are used", () => { for (let index = 0; index < 20; index++) table("live_tests").push({ id: `t${index}`, project_id: PROJECT, status: "done", created_at: new Date().toISOString() }); }, 429],
  ])("starts nothing when %s", async (_name, arrange, status) => {
    arrange();
    const before = table("live_tests").length;
    expect((await start())[0]).toBe(status);
    expect(table("live_tests")).toHaveLength(before);
  });
});

describe("reading live tests", () => {
  it("offers what is approved, and nothing without an approval", async () => {
    expect(await get()).toEqual({ repository: "acme/shop", scannedCommit: SHA, approved: { profileId: PROFILE, commitSha: SHA }, latest: null, lastResult: null, left: 20, monthly: 20 });
    Object.assign(table("repository_profiles")[0]!, { approval: null, approved_at: null });
    expect(await get()).toMatchObject({ approved: null });
  });

  it("shows this project's tests only, and counts only this month", async () => {
    const row = (extra: Row) => ({ project_id: PROJECT, commit_sha: SHA, status: "done", created_at: new Date().toISOString(), started_at: null, finished_at: null, result: { apps: [] }, error: null, ...extra });
    table("live_tests").push(row({ id: "other", project_id: "x" }), row({ id: "mine", requested_by: "user-1" }), row({ id: "old", created_at: "2020-01-01T00:00:00Z" }));
    const answer = await get();
    expect(answer).toMatchObject({ latest: { id: "mine", result: { apps: [] } }, lastResult: { id: "mine" }, left: 19 });
    expect(JSON.stringify(answer)).not.toContain("user-1");
  });
});
