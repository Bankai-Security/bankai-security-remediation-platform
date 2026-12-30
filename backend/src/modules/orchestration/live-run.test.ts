import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovedApp, StoredProfile } from "./repository-profile.js";

const { runCommit, loadGithubCreds, profileById } = vi.hoisted(() => ({ runCommit: vi.fn(), loadGithubCreds: vi.fn(), profileById: vi.fn() }));
vi.mock("../schrift/index.js", () => ({ runCommit }));
vi.mock("../integrations/github/credentials.js", () => ({ loadGithubCreds }));
vi.mock("./repository-profile.js", () => ({ profileById }));
const { approvedApps, carryOutLiveTest } = await import("./live-run.js");

const SHA = "a".repeat(40);
const routes = [{ method: "GET", path: "/a", file: "a.js", line: 1, mounted: true, inputs: [] }];
const approved: ApprovedApp = { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", test: null, port: 4000, services: [], settings: [{ name: "KEY", value: "made-up" }] };
const stored = (approval: StoredProfile["approval"] = { apps: [approved], approvedAt: "2026-12-30" }, commitSha = SHA) => ({
  id: "p", commitSha, createdAt: "", approval,
  profile: { version: 2, monorepo: false, incomplete: null, apps: [{ root: ".", ecosystem: "node", start: { value: "npm start", from: "package.json" }, settings: [{ name: "KEY" }, { name: "PORT" }], routes }, { root: "admin", ecosystem: "node", settings: [], routes: [] }] },
}) as unknown as StoredProfile;

describe("choosing what to run", () => {
  it("runs what was approved, not what was guessed", () => {
    expect(approvedApps(stored())).toEqual([
      { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", port: 4000, services: [], settings: [{ name: "KEY", value: "made-up" }], reads: ["KEY", "PORT"], routes },
    ]);
  });

  it("runs nothing without an approval", () => {
    for (const nothing of [null, stored(null), stored({ apps: [], approvedAt: "2026-12-30" })]) expect(() => approvedApps(nothing)).toThrow("approved");
  });
});

describe("carrying out a live test", () => {
  let row: Record<string, unknown>;
  const supabase = { from: () => ({ update: (values: Record<string, unknown>) => {
    const wanted: Array<[string, unknown]> = [];
    const apply = () => { const hit = wanted.every(([name, value]) => row[name] === value); if (hit) Object.assign(row, values); return { data: hit ? [row] : [], error: null }; };
    const query = { eq: (name: string, value: unknown) => { wanted.push([name, value]); return query; }, select: async () => apply(), then: (done: (result: unknown) => void) => done(apply()) };
    return query;
  } }) } as unknown as SupabaseClient;
  beforeEach(() => {
    row = { id: "t", status: "queued", project_id: "x", profile_id: "p", repository: "o/r", commit_sha: SHA };
    runCommit.mockReset().mockResolvedValue({ commitSha: SHA, seconds: 1, apps: [{ log: "a\0b\ud83d" }] });
    loadGithubCreds.mockReset().mockResolvedValue({ creds: { repo: "o/r", token: "t" } });
    profileById.mockReset().mockResolvedValue(stored());
  });

  it("saves the result in a form the database takes", async () => {
    await carryOutLiveTest(supabase, "t");
    expect(runCommit).toHaveBeenCalledWith({ repo: "o/r", token: "t" }, SHA, [expect.objectContaining({ start: "node other.js" })]);
    expect(row).toMatchObject({ status: "done", result: { apps: [{ log: "ab\ufffd" }] } });
    expect(row.finished_at).toBeTruthy();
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
});
