import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { RepoProfile } from "../schrift/index.js";
import { saveRepositoryProfile } from "./repository-profile.js";

const profile = { version: 1, monorepo: false, incomplete: null, apps: [{ name: "a\0b" }] } as unknown as RepoProfile;
const input = { projectId: "p", repository: "o/r", commitSha: "a".repeat(40) };

describe("saving a repository profile", () => {
  it("keeps the first profile of a commit, without characters the database refuses", async () => {
    const upsert = vi.fn(async (_row: unknown, _options: unknown) => ({ error: null }));
    await saveRepositoryProfile({ from: () => ({ upsert }) } as unknown as SupabaseClient, { ...input, profile });
    expect(upsert.mock.calls[0]).toEqual([
      { project_id: "p", repository: "o/r", commit_sha: input.commitSha, profiler_version: 1, profile: { ...profile, apps: [{ name: "ab" }] } },
      { onConflict: "project_id,repository,commit_sha,profiler_version", ignoreDuplicates: true },
    ]);
  });

  it("never fails the scan, also before its table exists", async () => {
    const upsert = vi.fn(async () => ({ error: { message: "relation does not exist" } }));
    const supabase = { from: () => ({ upsert }) } as unknown as SupabaseClient;
    await expect(saveRepositoryProfile(supabase, { ...input, profile })).resolves.toBeUndefined();
    await saveRepositoryProfile(supabase, { ...input, profile: undefined });
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});
