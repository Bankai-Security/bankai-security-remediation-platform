// Starts the next step of the remediation loop for a failed CI build, deployment or verification:
// a Kido fix attempt, a one-time CI rebuild, or a stop with a message a human can act on.
import { recordActivity } from "../../lib/activity.js";
import { kidoEnabled } from "../integrations/kido/kido.js";
import { logger } from "../../lib/logger.js";
import { enqueueJenkinsRetry } from "../../lib/queue.js";
import { MAX_REMEDIATION_ATTEMPTS, routeFailure, stageLabel, type PipelineStage } from "./remediation-loop.js";
import { supabaseAdmin } from "../../lib/supabase.js";

export interface FailedRun {
  id: string;
  ticket_id: string;
  commit_sha: string | null;
  retry_count: number | null;
  pull_request_number: number | null;
  auto_rebuilt?: boolean | null;
}

export type AutoFixResult =
  | { status: "fixing" }
  | { status: "rebuilding" }
  | { status: "superseded" }
  | { status: "stopped"; message: string };

/** Ticket columns that put the loop back at rest (new fix, redo, PR merged or closed). */
export const AUTO_FIX_RESET = { auto_fix_status: "idle", auto_fix_stage: null, auto_fix_setup_pr_url: null, auto_fix_message: null } as const;

/** Whether a retry job still owns the ticket (the loop's lock, or the CI-only lock older jobs used). */
export function ownsAutoFix(ticket: { auto_fix_status?: string | null; ci_status?: string | null } | null | undefined): boolean {
  return ticket?.auto_fix_status === "fixing" || (ticket?.auto_fix_status !== "stopped" && ticket?.ci_status === "retrying");
}

export async function startAutoFix(input: {
  projectId: string;
  run: FailedRun;
  stage: PipelineStage;
  log: string;
  actorId: string | null;
}): Promise<AutoFixResult> {
  const { projectId, run, stage } = input;
  if (!run.commit_sha) return stopAutoFix(projectId, run.ticket_id, stage, "Bankai could not identify the failing commit, so it did not start an automatic fix.");
  const attempts = run.retry_count ?? 0;
  let route = routeFailure({ stage, log: input.log, attempts, rebuiltOnce: run.auto_rebuilt === true });
  if (route.action === "kido" && stage !== "ci" && !kidoEnabled()) {
    route = { action: "human", message: `Automatic fixes for a failed ${stageLabel(stage)} need Kido, which is not configured. Review the build output and fix it manually.` };
  }

  if (route.action === "human" || route.action === "exhausted") return stopAutoFix(projectId, run.ticket_id, stage, route.message, run.commit_sha);

  if (route.action === "rebuild") {
    const now = new Date().toISOString();
    const { data: requeued, error } = await supabaseAdmin.from("pipeline_runs").update({
      status: "queued", conclusion: null, claimed_by: null, claimed_at: null, started_at: null, completed_at: null,
      jenkins_job_url: null, html_url: null, jenkins_build_url: null, jenkins_build_number: null, failure_summary: null,
      artifact_digest: null, artifact_manifest_digest: null, artifact_uri: null, auto_rebuilt: true, updated_at: now,
    }).eq("id", run.id).eq("status", "completed").select("id").maybeSingle();
    if (error || !requeued) return stopAutoFix(projectId, run.ticket_id, stage, "Bankai could not re-queue the build after a temporary Jenkins problem. Retry CI.", run.commit_sha);
    await supabaseAdmin.from("tickets").update({ ci_status: "queued", ci_error: null, ci_run_url: null,
      auto_fix_status: "rebuilding", auto_fix_stage: "ci", auto_fix_message: `${route.reason}; re-running CI once.`, auto_fix_setup_pr_url: null })
      .eq("id", run.ticket_id).eq("project_id", projectId).eq("github_fix_commit_sha", run.commit_sha);
    await recordActivity(supabaseAdmin, { projectId, actorId: input.actorId, actorLabel: "Bankai AI", eventType: "pipeline",
      summary: "re-queued CI after a temporary Jenkins problem for", linkLabel: run.pull_request_number ? `PR #${run.pull_request_number}` : null, linkTo: "tickets" });
    return { status: "rebuilding" };
  }

  // Kido. The guarded update is the lock: only one fix attempt per ticket at a time, and only for the current commit.
  const { data: locked } = await supabaseAdmin.from("tickets").update({
    auto_fix_status: "fixing", auto_fix_stage: stage, auto_fix_message: `Attempt ${attempts + 1} of ${MAX_REMEDIATION_ATTEMPTS}.`, auto_fix_setup_pr_url: null,
    ...(stage === "ci" ? { ci_status: "retrying" } : {}),
  }).eq("id", run.ticket_id).eq("project_id", projectId).eq("github_fix_commit_sha", run.commit_sha)
    .neq("auto_fix_status", "fixing").select("id").maybeSingle();
  if (!locked) return { status: "superseded" };
  try {
    await enqueueJenkinsRetry({ ticketId: run.ticket_id, projectId, runId: run.id, retryCount: attempts + 1, failureLog: input.log, stage });
  } catch (err) {
    logger.error({ err, ticketId: run.ticket_id, stage }, "Could not queue the automatic fix");
    return stopAutoFix(projectId, run.ticket_id, stage, "Bankai could not queue an automatic fix. Retry from the ticket.", run.commit_sha);
  }
  await recordActivity(supabaseAdmin, { projectId, actorId: input.actorId, actorLabel: "Bankai AI", eventType: "pipeline",
    summary: `queued fix attempt ${attempts + 1} of ${MAX_REMEDIATION_ATTEMPTS} for the failed ${stageLabel(stage)} of`,
    linkLabel: run.pull_request_number ? `PR #${run.pull_request_number}` : null, linkTo: "tickets", meta: `attempt ${attempts + 1}` });
  return { status: "fixing" };
}

export async function stopAutoFix(projectId: string, ticketId: string, stage: PipelineStage, message: string, commitSha?: string | null): Promise<AutoFixResult> {
  let query = supabaseAdmin.from("tickets").update({ auto_fix_status: "stopped", auto_fix_stage: stage, auto_fix_message: message.slice(0, 1500), auto_fix_setup_pr_url: null })
    .eq("id", ticketId).eq("project_id", projectId);
  if (commitSha) query = query.eq("github_fix_commit_sha", commitSha);
  await query;
  return { status: "stopped", message };
}

// Everything a run records after CI, cleared when the same commit goes through the pipeline again.
const CLEARED_DEPLOYMENT = {
  deployment_status: null, deployment_job_url: null, deployment_build_url: null, deployment_build_number: null, deployment_target_url: null,
  deployment_error: null, deployment_started_at: null, deployment_completed_at: null,
  verification_status: null, verification_environment: null, verification_commit_sha: null, verification_artifact_digest: null,
  verification_device_id: null, verification_report: null, verification_build_url: null, verification_started_at: null,
  verification_completed_at: null, verification_expected_environment: null,
} as const;

/**
 * A setup PR that a fix attempt is waiting on was closed. Merged: every ticket waiting on it runs its current
 * commit through the pipeline again, which picks up the merged pipeline (Jenkins builds the PR merged with its
 * base). Closed without merging: those tickets stop, since the pipeline change they needed was not applied.
 */
export async function resumeAfterSetupPullRequest(projectId: string, prNumber: number, merged: boolean): Promise<number> {
  const { data: waiting, error } = await supabaseAdmin.from("tickets")
    .select("id,github_fix_commit_sha,github_pr_number,github_pr_state,auto_fix_stage")
    .eq("project_id", projectId).eq("auto_fix_status", "waiting_setup").like("auto_fix_setup_pr_url", `%/pull/${prNumber}`);
  if (error) { logger.error({ err: error, projectId, prNumber }, "Could not load tickets waiting on a setup pull request"); return 0; }
  let resumed = 0;
  for (const ticket of waiting ?? []) {
    const stage = (ticket.auto_fix_stage ?? "ci") as PipelineStage;
    if (!merged) {
      await stopAutoFix(projectId, ticket.id, stage, "The setup pull request was closed without merging, so the pipeline change Kido proposed was not applied. Review the build output and retry.");
      continue;
    }
    if (ticket.github_pr_state !== "open" || !ticket.github_fix_commit_sha) continue;
    const now = new Date().toISOString();
    const { data: requeued } = await supabaseAdmin.from("pipeline_runs").update({
      status: "queued", conclusion: null, claimed_by: null, claimed_at: null, started_at: null, completed_at: null,
      jenkins_job_url: null, html_url: null, jenkins_build_url: null, jenkins_build_number: null, failure_summary: null,
      artifact_digest: null, artifact_manifest_digest: null, artifact_uri: null, ...CLEARED_DEPLOYMENT, updated_at: now,
    }).eq("ticket_id", ticket.id).eq("project_id", projectId).eq("commit_sha", ticket.github_fix_commit_sha)
      .in("status", ["completed", "needs_review"]).select("id").maybeSingle();
    if (!requeued) {
      await stopAutoFix(projectId, ticket.id, stage, "The setup pull request merged, but Bankai could not re-queue this pull request's pipeline. Retry CI.");
      continue;
    }
    await supabaseAdmin.from("tickets").update({ ci_status: "queued", ci_error: null, ci_run_url: null,
      cd_status: "not_configured", cd_error: null, cd_run_url: null, cd_target_url: null,
      cd_verification_status: "not_configured", cd_verification_error: null, cd_verification_environment: null,
      auto_fix_status: "rebuilding", auto_fix_stage: "ci", auto_fix_setup_pr_url: null,
      auto_fix_message: `Setup pull request #${prNumber} merged; re-running the pipeline with the new configuration.` })
      .eq("id", ticket.id).eq("project_id", projectId).eq("auto_fix_status", "waiting_setup");
    await recordActivity(supabaseAdmin, { projectId, actorId: null, actorLabel: "Bankai AI", eventType: "pipeline",
      summary: "re-ran the pipeline after setup pull request merged for", linkLabel: ticket.github_pr_number ? `PR #${ticket.github_pr_number}` : null, linkTo: "tickets",
      meta: `setup PR #${prNumber}` });
    resumed++;
  }
  return resumed;
}
