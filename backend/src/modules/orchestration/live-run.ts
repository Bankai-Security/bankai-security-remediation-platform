// Carries out one live test that a person asked for, and saves what came of it. It runs what was approved for exactly that
// commit. Waiting tests are rows of `live_tests`, which the worker looks through; there is no queue in Redis.
import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../../lib/logger.js";
import { loadGithubCreds } from "../integrations/github/credentials.js";
import { runCommit, type AppToRun } from "../schrift/index.js";
import { linkResult } from "./live-result.js";
import { profileById, type StoredProfile } from "./repository-profile.js";

/** The approved apps, or an error when there is nothing approved to run. */
export function approvedApps(stored: StoredProfile | null): AppToRun[] {
  const apps = stored?.approval?.apps ?? [];
  if (!stored || !apps.length) throw new Error("No app of this commit is approved to run.");
  return apps.map(({ root, ecosystem, version, install, build, start, port, services, settings, login, trace }) => {
    const found = stored.profile.apps.find((app) => app.root === root && app.ecosystem === ecosystem);
    return { root, ecosystem, version, install, build, start, port, services, notAllowed: found?.services.map((service) => service.name).filter((name) => !services.includes(name)) ?? [], settings, reads: found?.settings.map((setting) => setting.name) ?? [], routes: found?.routes ?? [], login, trace };
  });
}

/** Each test costs money, so there is a limit per calendar month (UTC), for one project and for all of them. */
export const MONTHLY_TESTS = { project: 20, total: 60 };
/** Longer than a test can take. */
const INTERRUPTED_AFTER_MINUTES = 45;

const monthStart = () => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth()); };
/** How many tests were asked for this month, counted up to `limit`. Without a project it counts all, which needs the service role. */
export async function testsThisMonth(supabase: SupabaseClient, limit: number, projectId?: string): Promise<number> {
  let query = supabase.from("live_tests").select("created_at");
  if (projectId) query = query.eq("project_id", projectId);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error("Could not count this month's live tests.");
  return (data ?? []).filter((row) => Date.parse(row.created_at as string) >= monthStart()).length;
}

/** Carries out the test that has waited longest. */
export async function carryOutNextLiveTest(supabase: SupabaseClient): Promise<void> {
  const { data, error } = await supabase.from("live_tests").select("id").eq("status", "queued").order("created_at", { ascending: true }).limit(1);
  if (error) throw new Error(`Could not look for waiting live tests: ${error.message}`);
  if (data?.[0]) await carryOutLiveTest(supabase, data[0].id as string);
}

/** A test whose worker was restarted never ends by itself, and would block its project. */
export async function endInterruptedLiveTests(supabase: SupabaseClient): Promise<void> {
  const { data, error } = await supabase.from("live_tests").select("id, started_at").eq("status", "running");
  if (error) throw new Error(`Could not look for interrupted live tests: ${error.message}`);
  for (const row of data ?? []) {
    if (Date.now() - Date.parse(row.started_at as string) < INTERRUPTED_AFTER_MINUTES * 60_000) continue;
    await supabase.from("live_tests").update({ status: "failed", error: "The test was interrupted, probably by an update of Bankai. Start it again.", finished_at: new Date().toISOString() }).eq("id", row.id as string).eq("status", "running");
  }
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
    // The API checks the project's limit too, but a signed-in user can also add a row directly.
    if (await testsThisMonth(supabase, MONTHLY_TESTS.project + 1, row.project_id) > MONTHLY_TESTS.project) throw new Error("This project has used its live tests for this month.");
    if (await testsThisMonth(supabase, MONTHLY_TESTS.total + 1) > MONTHLY_TESTS.total) throw new Error("Bankai has reached its limit of live tests for this month.");
    // Read again now, because an approval can be withdrawn while the test waits.
    const stored = await profileById(supabase, row.project_id, row.profile_id);
    if (stored && stored.commitSha !== row.commit_sha) throw new Error("The approval belongs to another commit.");
    const apps = approvedApps(stored);
    const github = await loadGithubCreds(supabase, row.project_id);
    if (!github) throw new Error("GitHub is not connected.");
    if (github.creds.repo !== row.repository) throw new Error("The project's repository has changed since it was approved.");
    const run = await runCommit(github.creds, row.commit_sha, apps);
    const test = { id: row.id, projectId: row.project_id, repository: row.repository, commitSha: row.commit_sha };
    const result = await linkResult(supabase, test, run, apps, stored!.profile).catch((cause: unknown) => { logger.error({ err: cause, liveTestId }, "Could not link a live test's result"); return run; });
    await save({ status: "done", result: storable(result) });
  } catch (cause) {
    logger.error({ err: cause, liveTestId }, "Live test failed");
    await save({ status: "failed", error: storable(cause instanceof Error ? cause.message : "The live test failed.").slice(0, 1_000) || "The live test failed." });
  }
}

/** Postgres refuses NUL and half characters in jsonb, and an app's output may contain anything. */
function storable<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? item.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd") : item))) as T;
}
