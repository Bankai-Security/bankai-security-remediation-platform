import type { Request, Response } from "express";
import { z } from "zod";
import { recordActivity } from "../lib/activity.js";
import { HttpError } from "../lib/http-error.js";
import { requireRole } from "../lib/roles.js";
import { createUserScopedSupabaseClient } from "../lib/supabase.js";
import { displayNameFromUser } from "../lib/user-display.js";
import { MONTHLY_TESTS, testsThisMonth } from "../modules/orchestration/live-run.js";
import { currentProfile } from "../modules/orchestration/repository-profile.js";

export const liveTestSchema = z.object({ profileId: z.uuid() });

const COLUMNS = "id, commit_sha, status, created_at, started_at, finished_at, result, error";
interface Row { id: string; commit_sha: string; status: string; created_at: string; started_at: string | null; finished_at: string | null; result: unknown; error: string | null }
const shown = (row: Row) => ({ id: row.id, commitSha: row.commit_sha, status: row.status, createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at, result: row.result ?? null, error: row.error ?? null });

const unavailable = (): never => { throw new HttpError(503, "Could not load the live tests."); };

/** The last test, the last one with a result, and what could be tested now. */
export async function getLiveTests(req: Request, res: Response): Promise<void> {
  const supabase = createUserScopedSupabaseClient(req.accessToken as string);
  const projectId = req.project!.id;
  const tests = () => supabase.from("live_tests").select(COLUMNS).eq("project_id", projectId);
  const [{ repository, scannedCommit, current }, used, last, done] = await Promise.all([
    currentProfile(supabase, projectId).catch(unavailable),
    testsThisMonth(supabase, MONTHLY_TESTS.project, projectId).catch(unavailable),
    tests().order("created_at", { ascending: false }).limit(1),
    tests().eq("status", "done").order("created_at", { ascending: false }).limit(1),
  ]);
  if (last.error || done.error) unavailable();
  const [latest, finished] = [last.data?.[0] as Row | undefined, done.data?.[0] as Row | undefined];
  res.status(200).json({
    repository, scannedCommit,
    approved: current?.approval ? { profileId: current.id, commitSha: current.commitSha } : null,
    latest: latest ? shown(latest) : null,
    lastResult: finished ? shown(finished) : null,
    left: MONTHLY_TESTS.project - used,
    monthly: MONTHLY_TESTS.project,
  });
}

/** Asks for a test of the approved commit. The worker carries it out. */
export async function startLiveTest(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin"]);
  const { profileId } = req.body as z.infer<typeof liveTestSchema>;
  const supabase = createUserScopedSupabaseClient(req.accessToken as string);
  const projectId = req.project!.id;
  const { repository, current } = await currentProfile(supabase, projectId).catch(unavailable);
  if (!current || current.id !== profileId) throw new HttpError(409, "A newer commit was scanned. Review and approve its setup first.");
  if (!current.approval) throw new HttpError(409, "This commit's setup is not approved. Approve it in Settings first.");
  if (await testsThisMonth(supabase, MONTHLY_TESTS.project, projectId).catch(unavailable) >= MONTHLY_TESTS.project) throw new HttpError(429, `This project has used its ${MONTHLY_TESTS.project} live tests for this month.`);

  const { data, error } = await supabase.from("live_tests")
    .insert({ project_id: projectId, profile_id: profileId, repository, commit_sha: current.commitSha, requested_by: req.user!.id }).select(COLUMNS);
  // The database allows one waiting or running test per project.
  if (error?.code === "23505") throw new HttpError(409, "A live test is already running for this project.");
  if (error || !data?.[0]) throw new HttpError(500, "Could not start the live test.");

  await recordActivity(supabase, {
    projectId, actorId: req.user!.id, actorLabel: displayNameFromUser(req.user!), eventType: "pipeline",
    summary: "started a live test of", linkLabel: repository, linkTo: "triage", meta: `commit ${current.commitSha.slice(0, 7)}`,
  });
  res.status(201).json({ liveTest: shown(data[0] as Row) });
}
