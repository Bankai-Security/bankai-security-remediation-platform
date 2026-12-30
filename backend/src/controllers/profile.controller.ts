import type { Request, Response } from "express";
import type { z } from "zod";
import { recordActivity } from "../lib/activity.js";
import { HttpError } from "../lib/http-error.js";
import { requireRole } from "../lib/roles.js";
import { createUserScopedSupabaseClient } from "../lib/supabase.js";
import { displayNameFromUser } from "../lib/user-display.js";
import { OFFERED_VERSIONS } from "../modules/schrift/index.js";
import { approvalProblem, currentProfile, earlierApproval, type approvalSchema } from "../modules/orchestration/repository-profile.js";

export async function getRepositoryProfile(req: Request, res: Response): Promise<void> {
  const supabase = createUserScopedSupabaseClient(req.accessToken as string);
  const { repository, scannedCommit, current } = await currentProfile(supabase, req.project!.id).catch((): never => {
    throw new HttpError(503, "Could not load the repository profile.");
  });
  const suggested = current && !current.approval ? await earlierApproval(supabase, req.project!.id, repository!, current.id) : [];
  res.status(200).json({ repository, scannedCommit, current, suggested, versions: OFFERED_VERSIONS });
}

/** Approves the setup for one commit. An empty list withdraws the approval. */
export async function approveRepositoryProfile(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin"]);
  const { profileId, apps } = req.body as z.infer<typeof approvalSchema>;
  const supabase = createUserScopedSupabaseClient(req.accessToken as string);
  const { repository, current } = await currentProfile(supabase, req.project!.id).catch((): never => {
    throw new HttpError(503, "Could not load the repository profile.");
  });
  if (!current || current.id !== profileId) throw new HttpError(409, "A newer commit was scanned. Review its profile first.");
  const problem = approvalProblem(current.profile, apps);
  if (problem) throw new HttpError(422, problem);

  const approvedAt = apps.length ? new Date().toISOString() : null;
  const { data, error } = await supabase.from("repository_profiles")
    .update({ approval: apps.length ? { apps } : null, approved_by: apps.length ? req.user!.id : null, approved_at: approvedAt })
    .eq("id", profileId).eq("project_id", req.project!.id).select("id");
  if (error || data?.length !== 1) throw new HttpError(500, "Could not save the approval.");

  await recordActivity(supabase, {
    projectId: req.project!.id, actorId: req.user!.id, actorLabel: displayNameFromUser(req.user!), eventType: "pipeline",
    summary: apps.length ? "approved how to run" : "withdrew the approval to run", linkLabel: repository, linkTo: "settings", meta: `commit ${current.commitSha.slice(0, 7)}`,
  });
  res.status(200).json({ approval: approvedAt ? { apps, approvedAt } : null });
}
