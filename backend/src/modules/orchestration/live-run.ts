// Carries out one live test that a person asked for, and saves what came of it. It runs what was approved for exactly that
// commit. Nothing calls it yet: the button and the queue come next.
import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { loadGithubCreds } from "../integrations/github/credentials.js";
import { runCommit, type AppToRun } from "../schrift/index.js";
import { profileById, type StoredProfile } from "./repository-profile.js";

/** The approved apps, or an error when there is nothing approved to run. */
export function approvedApps(stored: StoredProfile | null): AppToRun[] {
  const apps = stored?.approval?.apps ?? [];
  if (!stored || !apps.length) throw new Error("No app of this commit is approved to run.");
  return apps.map(({ root, ecosystem, version, install, build, start, port, services, settings }) => {
    const found = stored.profile.apps.find((app) => app.root === root && app.ecosystem === ecosystem);
    return { root, ecosystem, version, install, build, start, port, services, settings, reads: found?.settings.map((setting) => setting.name) ?? [], routes: found?.routes ?? [] };
  });
}

interface Row { id: string; project_id: string; profile_id: string; repository: string; commit_sha: string }

/** Needs the service role. Every way it can end is saved, and a test that was already started is left alone. */
export async function carryOutLiveTest(supabase: SupabaseClient, liveTestId: string): Promise<void> {
  const { data, error } = await supabase.from("live_tests").update({ status: "running", started_at: new Date().toISOString() }).eq("id", liveTestId).eq("status", "queued")
    .select("id, project_id, profile_id, repository, commit_sha");
  if (error) throw new Error("Could not start the live test.");
  const row = data?.[0] as Row | undefined;
  if (!row) {
    logger.warn({ liveTestId }, "Skipping a live test that is not waiting");
    return;
  }
  const save = async (values: Record<string, unknown>) => {
    const { error: problem } = await supabase.from("live_tests").update({ ...values, finished_at: new Date().toISOString() }).eq("id", row.id).eq("status", "running");
    if (problem) throw new Error("The live test's result could not be saved.");
  };
  try {
    // Read again now, because an approval can be withdrawn while the test waits.
    const stored = await profileById(supabase, row.project_id, row.profile_id);
    if (stored && stored.commitSha !== row.commit_sha) throw new Error("The approval belongs to another commit.");
    const apps = approvedApps(stored);
    const github = await loadGithubCreds(supabase, row.project_id);
    if (!github) throw new Error("GitHub is not connected.");
    if (github.creds.repo !== row.repository) throw new Error("The project's repository has changed since it was approved.");
    await save({ status: "done", result: storable(await runCommit(github.creds, row.commit_sha, apps)) });
  } catch (cause) {
    logger.error({ err: cause, liveTestId }, "Live test failed");
    await save({ status: "failed", error: storable(cause instanceof Error ? cause.message : "The live test failed.").slice(0, 1_000) || "The live test failed." });
  }
}

/** Postgres refuses NUL and half characters in jsonb, and an app's output may contain anything. */
function storable<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? item.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd") : item))) as T;
}
