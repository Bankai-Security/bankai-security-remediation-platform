import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovedApp, StoredProfile } from "./repository-profile.js";

const { runCommit, linkResult, loadGithubCreds, profileById } = vi.hoisted(() => ({ runCommit: vi.fn(), linkResult: vi.fn(), loadGithubCreds: vi.fn(), profileById: vi.fn() }));
vi.mock("../schrift/index.js", () => ({ runCommit }));
vi.mock("../integrations/github/credentials.js", () => ({ loadGithubCreds }));
vi.mock("./live-result.js", () => ({ linkResult }));
vi.mock("./repository-profile.js", () => ({ profileById }));
const { approvedApps, carryOutLiveTest, carryOutNextLiveTest, endInterruptedLiveTests, MONTHLY_TESTS } = await import("./live-run.js");

const SHA = "a".repeat(40);
const routes = [{ method: "GET", path: "/a", file: "a.js", line: 1, mounted: true, inputs: [] }];
const approved: ApprovedApp = { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", test: null, port: 4000, services: ["Redis"], settings: [{ name: "KEY", value: "made-up" }], login: null, trace: false };
const stored = (approval: StoredProfile["approval"] = { apps: [approved], approvedAt: "2026-12-30" }, commitSha = SHA) => ({
  id: "p", commitSha, createdAt: "", approval,
  profile: { version: 2, monorepo: false, incomplete: null, apps: [{ root: ".", ecosystem: "node", start: { value: "npm start", from: "package.json" }, services: [{ name: "MySQL" }, { name: "Redis" }], settings: [{ name: "KEY" }, { name: "PORT" }], routes }, { root: "admin", ecosystem: "node", services: [], settings: [], routes: [] }] },
}) as unknown as StoredProfile;

describe("choosing what to run", () => {
  it("runs what was approved, not what was guessed", () => {
    expect(approvedApps(stored())).toEqual([
      { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", port: 4000, services: ["Redis"], notAllowed: ["MySQL"], settings: [{ name: "KEY", value: "made-up" }], reads: ["KEY", "PORT"], routes, login: null, trace: false },
    ]);
  });

  it("runs nothing without an approval", () => {
    for (const nothing of [null, stored(null), stored({ apps: [], approvedAt: "2026-12-30" })]) expect(() => approvedApps(nothing)).toThrow("approved");
  });
});

describe("carrying out a live test", () => {
  type Row = Record<string, unknown>;
  let row: Row;
  let rows: Row[];
  /** Just enough of a table: filters, order, limit and update. */
  const supabase = { from: () => {
    const wanted: Array<[string, unknown]> = [];
    let values: Row | null = null, most = Infinity, order: { column: string; up: boolean } | null = null;
    const apply = () => {
      let hit = rows.filter((item) => wanted.every(([name, value]) => item[name] === value));
      if (values) for (const item of hit) Object.assign(item, values);
      if (order) hit = [...hit].sort((a, b) => (String(a[order!.column]) < String(b[order!.column]) ? -1 : 1) * (order!.up ? 1 : -1));
      return { data: hit.slice(0, most), error: null };
    };
    const query = {
      select: () => query, update: (next: Row) => { values = next; return query; }, eq: (name: string, value: unknown) => { wanted.push([name, value]); return query; },
      order: (column: string, { ascending }: { ascending: boolean }) => { order = { column, up: ascending }; return query; }, limit: (count: number) => { most = count; return query; },
      then: (done: (result: unknown) => void) => done(apply()),
    };
    return query;
  } } as unknown as SupabaseClient;
  beforeEach(() => {
    row = { id: "t", status: "queued", project_id: "x", profile_id: "p", repository: "o/r", commit_sha: SHA, created_at: new Date().toISOString() };
    rows = [row];
    runCommit.mockReset().mockResolvedValue({ commitSha: SHA, seconds: 1, apps: [{ log: "a\0b\ud83d" }] });
    linkResult.mockReset().mockImplementation(async (_supabase: unknown, _test: unknown, run: object) => ({ ...run, linked: true }));
    loadGithubCreds.mockReset().mockResolvedValue({ creds: { repo: "o/r", token: "t" } });
    profileById.mockReset().mockResolvedValue(stored());
  });

  it("saves the result in a form the database takes", async () => {
    await carryOutLiveTest(supabase, "t");
    expect(runCommit).toHaveBeenCalledWith({ repo: "o/r", token: "t" }, SHA, [expect.objectContaining({ start: "node other.js" })]);
    expect(row).toMatchObject({ status: "done", result: { linked: true, apps: [{ log: "ab\ufffd" }] } });
    expect(row.finished_at).toBeTruthy();
    expect(linkResult.mock.calls[0]![1]).toEqual({ id: "t", projectId: "x", repository: "o/r", commitSha: SHA });
  });

  it("does not lose a result that could not be linked", async () => {
    linkResult.mockRejectedValue(new Error("odd"));
    await carryOutLiveTest(supabase, "t");
    expect(row).toMatchObject({ status: "done", result: { apps: [{ log: "ab\ufffd" }] } });
  });

  it.each([
    ["the approval was withdrawn", () => profileById.mockResolvedValue(stored(null)), "approved"],
    ["the approval is for another commit", () => profileById.mockResolvedValue(stored(undefined, "b".repeat(40))), "another commit"],
    ["the repository was changed", () => loadGithubCreds.mockResolvedValue({ creds: { repo: "o/other", token: "t" } }), "has changed"],
    ["GitHub was disconnected", () => loadGithubCreds.mockResolvedValue(null), "not connected"],
  ])("runs nothing when %s", async (_name, arrange, message) => {
    arrange();
    await carryOutLiveTest(supabase, "t");
    expect(runCommit).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: "failed", error: expect.stringContaining(message) });
  });

  it("saves a broken machine as failed, without a result, and never starts a test twice", async () => {
    runCommit.mockRejectedValue(new Error("no machine"));
    await carryOutLiveTest(supabase, "t");
    expect(row).toMatchObject({ status: "failed", error: "no machine" });
    expect(row).not.toHaveProperty("result");
    await carryOutLiveTest(supabase, "t");
    expect(runCommit).toHaveBeenCalledOnce();
  });

  const others = (count: number, project: string, created_at = new Date().toISOString()) => { for (let index = 0; index < count; index++) rows.push({ id: `o${index}`, status: "done", project_id: project, created_at }); };

  it.each([["a project", MONTHLY_TESTS.project, "x"], ["everyone", MONTHLY_TESTS.total, "y"]])("spends no more than the month's limit for %s", async (_name, limit, project) => {
    others(limit, project, "2020-01-01T00:00:00Z");
    others(limit - 1, project);
    await carryOutLiveTest(supabase, "t");
    expect(row).toMatchObject({ status: "done" });
    others(1, project);
    Object.assign(row, { status: "queued" });
    await carryOutLiveTest(supabase, "t");
    expect(row).toMatchObject({ status: "failed", error: expect.stringContaining("this month") });
    expect(runCommit).toHaveBeenCalledOnce();
  });

  it("takes the test that waited longest", async () => {
    rows.push({ ...row, id: "older", created_at: new Date(Date.now() - 1_000).toISOString() });
    await carryOutNextLiveTest(supabase);
    expect(rows.map((item) => item.status)).toEqual(["queued", "done"]);
  });

  it("ends a test that was interrupted, and leaves one alone that may still be running", async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    rows = [{ id: "a", status: "running", started_at: minutesAgo(46) }, { id: "b", status: "running", started_at: minutesAgo(25) }];
    await endInterruptedLiveTests(supabase);
    expect(rows).toEqual([expect.objectContaining({ status: "failed", error: expect.stringContaining("interrupted") }), expect.objectContaining({ status: "running" })]);
  });
});
