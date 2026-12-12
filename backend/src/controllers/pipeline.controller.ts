import { isDeepStrictEqual } from "node:util";
import type { Request, Response } from "express";
import { verifyCiArtifact } from "../lib/pipeline-artifact.js";
import { HttpError } from "../lib/http-error.js";
import { recordActivity } from "../lib/activity.js";
import { requireRole } from "../lib/roles.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { AUTO_FIX_RESET, startAutoFix, type AutoFixResult } from "../lib/auto-fix.js";
import { verificationEvidence } from "../lib/remediation-loop.js";
import { publishJenkinsEvidence } from "../lib/jenkins-evidence.js";
import { getBranchHeadSha, getPullRequest, GithubApiError } from "../lib/github.js";
import { loadGithubCreds } from "../lib/ticketing.js";
import { canRebuildWithoutImage, ownsDeploymentVerification } from "../lib/remediation-verification-state.js";

const JENKINS_RUN_STALE_MS = 2 * 60_000;

export async function heartbeatJenkinsRun(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const deviceId = req.body?.deviceId;
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)) throw new HttpError(400, "A worker identity is required.");
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin.from("pipeline_runs")
    .update({ claimed_at: now, followup_claimed_at: now, updated_at: now })
    .eq("id", req.params.runId).eq("project_id", req.project!.id).eq("claimed_by", deviceId)
    .in("status", ["in_progress", "completed"]).select("id").maybeSingle();
  if (error) throw new HttpError(500, "Could not renew the workflow lease.");
  if (!data) throw new HttpError(409, "This worker no longer owns the execution.");
  res.json({ accepted: true });
}
const JENKINS_AUDIT_ACTIONS = {
  connected: "connected Jenkins credentials on Bankai Desktop",
  disconnected: "disconnected Jenkins from Bankai Desktop",
  ci_job_selected: "selected a Jenkins build job",
  cd_enabled: "enabled Jenkins deployment for a repository",
  cd_disabled: "disabled Jenkins deployment for a repository",
  cd_job_selected: "selected a Jenkins deployment job",
  manual_build_started: "started a manual Jenkins build",
} as const;

export async function recordJenkinsAuditAction(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const action = req.body?.action as keyof typeof JENKINS_AUDIT_ACTIONS;
  if (typeof action !== "string" || !Object.hasOwn(JENKINS_AUDIT_ACTIONS, action)) throw new HttpError(400, "The Jenkins audit event is invalid.");
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: req.user!.email ?? "Bankai user",
    eventType: "pipeline", summary: JENKINS_AUDIT_ACTIONS[action], linkTo: "tickets" });
  res.status(200).json({ recorded: true });
}

// A Jenkins setup failure can happen before the desktop claims a queued PR
// run (for example, while the repository's direct PR job is being created).
// Move those runs out of the queue so Tickets never implies Jenkins has a build.
export async function reportJenkinsSetupFailure(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const supplied = req.body?.error;
  if (typeof supplied !== "string" || !supplied.trim()) throw new HttpError(400, "A Jenkins setup error is required.");
  const safeMessage = redact(supplied.trim()).slice(0, 1500);
  const { data: settings, error: settingsError } = await supabaseAdmin.from("projects").select("verification_provider")
    .eq("id", req.project!.id).maybeSingle();
  if (settingsError) throw new HttpError(500, "Could not load the selected CI provider.");
  if (settings?.verification_provider !== "jenkins") throw new HttpError(409, "Jenkins is not the selected CI provider for this project.");

  const now = new Date().toISOString();
  const { data: runs, error: runError } = await supabaseAdmin.from("pipeline_runs").update({ status: "needs_review", conclusion: "needs_review",
    failure_summary: safeMessage, completed_at: now, updated_at: now, setup_blocked: true })
    .eq("project_id", req.project!.id).eq("status", "queued").select("id,ticket_id,pull_request_number");
  if (runError) throw new HttpError(500, "Could not mark queued Jenkins runs for review.");

  for (const ticketId of new Set((runs ?? []).map((run) => run.ticket_id))) {
    const { data: changed, error: ticketError } = await supabaseAdmin.from("tickets").update({ ci_status: "needs_review", ci_error: safeMessage, ci_run_url: null })
      .eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "queued").select("id").maybeSingle();
    if (ticketError) throw new HttpError(500, "Could not update the ticket's Jenkins status.");
    if (!changed) continue;
    const run = (runs ?? []).find((item) => item.ticket_id === ticketId);
    await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: null, actorLabel: "Bankai Desktop", eventType: "pipeline",
      summary: "could not start Jenkins verification for", linkLabel: run?.pull_request_number ? `PR #${run.pull_request_number}` : null,
      linkTo: "tickets", meta: safeMessage });
    await publishJenkinsEvidence(req.project!.id, ticketId);
  }
  res.status(200).json({ updatedRuns: runs?.length ?? 0 });
}

const redact = (value: string) => value
  .replace(/(password|token|secret|authorization|api[_-]?key)(\s*[=:]\s*)([^\s,;]+)/gi, "$1$2[REDACTED]")
  .replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
  .slice(0, 12_000);

function validateJenkinsJobUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new HttpError(400, "A Jenkins job from the connected server is required.");
  try {
    const url = new URL(value);
    if (!(url.protocol === "https:" || url.protocol === "http:") || url.username || url.password || !url.pathname.includes("/job/")) throw new Error("invalid Jenkins job URL");
    url.search = ""; url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch { throw new HttpError(400, "The Jenkins job address is invalid."); }
}

function jobBelongsToSelection(selectedJobUrl: string, actualJobUrl: string): boolean {
  try {
    const selected = new URL(selectedJobUrl);
    const actual = new URL(actualJobUrl);
    if (selected.origin !== actual.origin || selected.protocol !== actual.protocol) return false;
    const selectedPath = selected.pathname.replace(/\/+$/, "");
    const actualPath = actual.pathname.replace(/\/+$/, "");
    if (actualPath === selectedPath || actualPath.startsWith(`${selectedPath}/job/`)) return true;
    const selectedParent = selectedPath.match(/^(.*\/job\/)[^/]+$/)?.[1];
    const actualParent = actualPath.match(/^(.*\/job\/)[^/]+$/)?.[1];
    return Boolean(selectedParent && actualParent && selectedParent === actualParent);
  } catch { return false; }
}



function buildBelongsToJob(jobUrl: string, buildUrl: string): boolean {
  try {
    const job = new URL(jobUrl);
    const build = new URL(buildUrl);
    const jobPath = job.pathname.replace(/\/+$/, "");
    return build.origin === job.origin && build.protocol === job.protocol && build.pathname.startsWith(`${jobPath}/`);
  } catch { return false; }
}

async function markJenkinsNeedsReview(projectId: string, run: { id: string; ticket_id: string; pull_request_number: number; commit_sha?: string | null }, message: string, buildUrl?: string | null, jobUrl?: string): Promise<void> {
  const now = new Date().toISOString();
  const safeMessage = redact(message).slice(0, 1500);
  const { data: changed, error } = await supabaseAdmin.from("pipeline_runs").update({ status: "needs_review", conclusion: "needs_review", failure_summary: safeMessage,
    jenkins_job_url: jobUrl,
    html_url: buildUrl ?? undefined, completed_at: now, updated_at: now }).eq("id", run.id).eq("status", "in_progress").select("id").maybeSingle();
  if (error) throw new HttpError(500, "Could not save the Jenkins recovery state.");
  if (!changed) {
    const { data: current } = await supabaseAdmin.from("pipeline_runs").select("status").eq("id", run.id).maybeSingle();
    if (current?.status !== "needs_review") throw new HttpError(409, "This Jenkins run has already finished and needs no recovery update.");
  }
  let ticketUpdate = supabaseAdmin.from("tickets").update({ ci_status: "needs_review", ci_run_url: buildUrl ?? undefined, ci_error: safeMessage })
    .eq("id", run.ticket_id).eq("project_id", projectId);
  if (run.commit_sha) ticketUpdate = ticketUpdate.eq("github_fix_commit_sha", run.commit_sha);
  const { error: ticketError } = await ticketUpdate;
  if (ticketError) throw new HttpError(500, "Could not update the ticket's Jenkins recovery state.");
  await recordActivity(supabaseAdmin, { projectId, actorId: null, actorLabel: "Bankai Desktop", eventType: "pipeline",
    summary: "marked Jenkins verification for as needing review", linkLabel: `PR #${run.pull_request_number}`, linkTo: "tickets", meta: safeMessage });
  await publishJenkinsEvidence(projectId, run.ticket_id);
}

export async function claimJenkinsRun(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const deviceId = req.body?.deviceId;
  const jobUrl = req.body?.jobUrl;
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)) {
    throw new HttpError(400, "A desktop ID and selected Jenkins job are required.");
  }
  const selectedJobUrl = validateJenkinsJobUrl(jobUrl);
  const { data: verificationSettings, error: settingsError } = await supabaseAdmin.from("projects")
    .select("verification_provider,jenkins_deployment_config").eq("id", req.project!.id).maybeSingle();
  if (settingsError) throw new HttpError(500, "Could not load the selected CI provider.");
  if (verificationSettings?.verification_provider !== "jenkins") { res.status(204).end(); return; }
  const deploymentConfig = verificationSettings.jenkins_deployment_config;
  const { data: followups, error: followupError } = await supabaseAdmin.rpc("claim_jenkins_followup", {
    p_project: req.project!.id, p_device: deviceId,
  });
  if (followupError) throw new HttpError(500, "Could not recover deployment or verification work.");
  const followup = followups?.[0];
  if (followup) {
    res.json({ runId: followup.id, ticketId: followup.ticket_id, commitSha: followup.commit_sha,
      branch: followup.head_branch, pullRequestNumber: followup.pull_request_number,
      retryCount: followup.retry_count, jobUrl: followup.jenkins_job_url, resume: true, ciPassed: true,
      buildUrl: followup.jenkins_build_url ?? followup.html_url, buildNumber: followup.jenkins_build_number,
      deploymentStatus: followup.deployment_status, deploymentBuildUrl: followup.deployment_build_url,
      deploymentSearchSince: followup.deployment_started_at,
      deploymentJobUrl: followup.deployment_job_url, verificationStatus: followup.verification_status,
      deploymentConfiguration: followup.workflow_configuration, artifactDigest: followup.artifact_digest, artifactUri: followup.artifact_uri });
    return;
  }
  const {data: activeBuild, error: activeBuildError} = await supabaseAdmin.from("pipeline_runs").select("*")
    .eq("project_id", req.project!.id).eq("status", "in_progress").is("deployment_status", null)
    .order("created_at", {ascending: true}).limit(1).maybeSingle();
  if (activeBuildError) throw new HttpError(500, "Could not recover the active Jenkins build.");
  if (activeBuild) {
    const {data: current} = await supabaseAdmin.from("tickets").select("github_pr_state,github_pr_number,github_fix_commit_sha")
      .eq("id", activeBuild.ticket_id).eq("project_id", req.project!.id).maybeSingle();
    if (current?.github_pr_state === "open" && current.github_pr_number === activeBuild.pull_request_number
      && current.github_fix_commit_sha?.toLowerCase() === activeBuild.commit_sha?.toLowerCase()) {
      res.json({runId: activeBuild.id, ticketId: activeBuild.ticket_id, commitSha: activeBuild.commit_sha,
        branch: activeBuild.head_branch, pullRequestNumber: activeBuild.pull_request_number, retryCount: activeBuild.retry_count,
        jobUrl: activeBuild.jenkins_job_url ?? selectedJobUrl, resume: true, ciPassed: activeBuild.conclusion === "passed",
        buildUrl: activeBuild.jenkins_build_url ?? activeBuild.html_url, buildNumber: activeBuild.jenkins_build_number,
        buildSearchSince: activeBuild.started_at ?? activeBuild.created_at, deploymentConfiguration: activeBuild.workflow_configuration,
        artifactDigest: activeBuild.artifact_digest, artifactUri: activeBuild.artifact_uri});
      return;
    }
    await supabaseAdmin.from("pipeline_runs").update({status:"cancelled",conclusion:"superseded",completed_at:new Date().toISOString()})
      .eq("id",activeBuild.id).eq("status","in_progress");
  }
  // The caller checks repository readiness before claiming. Resume only runs
  // blocked before submission; never resubmit an ambiguous Jenkins execution.
  const { data: setupRuns, error: setupRecoveryError } = await supabaseAdmin.from("pipeline_runs")
    .select("id,ticket_id,commit_sha").eq("project_id", req.project!.id)
    .eq("setup_blocked", true).eq("status", "needs_review");
  if (setupRecoveryError) throw new HttpError(500, "Could not recover Jenkins setup waits.");
  for (const blocked of setupRuns ?? []) {
    const { data: ticket, error: ticketError } = await supabaseAdmin.from("tickets")
      .select("github_fix_commit_sha,github_pr_state").eq("id", blocked.ticket_id)
      .eq("project_id", req.project!.id).maybeSingle();
    if (ticketError) throw new HttpError(500, "Could not verify the waiting ticket.");
    if (!ticket || ticket.github_pr_state !== "open" || ticket.github_fix_commit_sha !== blocked.commit_sha) continue;
    const { data: recovered, error } = await supabaseAdmin.from("pipeline_runs")
      .update({ status: "queued", conclusion: null, setup_blocked: false, failure_summary: null,
        completed_at: null, updated_at: new Date().toISOString() })
      .eq("id", blocked.id).eq("setup_blocked", true).eq("status", "needs_review").select("id").maybeSingle();
    if (error) throw new HttpError(500, "Could not resume the waiting Jenkins run.");
    if (recovered) {
      const { error: updateError } = await supabaseAdmin.from("tickets").update({ ci_status: "queued", ci_error: null })
        .eq("id", blocked.ticket_id).eq("project_id", req.project!.id)
        .eq("github_fix_commit_sha", blocked.commit_sha).eq("github_pr_state", "open");
      if (updateError) throw new HttpError(500, "Could not update the resumed ticket.");
    }
  }
  const staleBefore = new Date(Date.now() - JENKINS_RUN_STALE_MS).toISOString();
  // Reclaim the observation lease; preserve queue/build identity and never
  // convert a disconnected observer into permission to submit another build.
  const { data: abandoned, error: abandonedError } = await supabaseAdmin.from("pipeline_runs")
    .select("id").eq("project_id", req.project!.id).eq("status", "in_progress").is("deployment_status", null)
    .lt("claimed_at", staleBefore).order("created_at").limit(1).maybeSingle();
  if (abandonedError) throw new HttpError(500, "Could not inspect disconnected workflow workers.");
  if (abandoned) {
    const { error } = await supabaseAdmin.from("pipeline_runs")
      .update({ claimed_by: deviceId, claimed_at: new Date().toISOString() })
      .eq("id", abandoned.id).eq("status", "in_progress").lt("claimed_at", staleBefore);
    if (error) throw new HttpError(500, "Could not recover the workflow observer.");
  }
  const { data: activeRun, error: activeError } = await supabaseAdmin.from("pipeline_runs").select("*")
    .eq("project_id", req.project!.id).eq("status", "in_progress").is("deployment_status", null)
    .order("created_at", { ascending: true }).limit(1).maybeSingle();
  if (activeError) throw new HttpError(500, "Could not check for a Jenkins run to resume.");
  if (activeRun && activeRun.claimed_by !== deviceId) { res.status(204).end(); return; }
  if (activeRun) {
    const { data: activeTicket } = await supabaseAdmin.from("tickets").select("github_pr_state,github_pr_number,github_fix_commit_sha")
      .eq("id", activeRun.ticket_id).eq("project_id", req.project!.id).maybeSingle();
    const activeIsCurrent = activeTicket?.github_pr_state === "open" && activeTicket.github_pr_number === activeRun.pull_request_number
      && !!activeRun.commit_sha && activeTicket.github_fix_commit_sha?.toLowerCase() === activeRun.commit_sha.toLowerCase();
    if (activeIsCurrent) {
      res.status(200).json({ runId: activeRun.id, ticketId: activeRun.ticket_id, commitSha: activeRun.commit_sha, branch: activeRun.head_branch,
        pullRequestNumber: activeRun.pull_request_number, retryCount: activeRun.retry_count, jobUrl: activeRun.jenkins_job_url || selectedJobUrl,
        resume: true, buildUrl: activeRun.jenkins_build_url ?? null, buildNumber: activeRun.jenkins_build_number ?? null,
        manualRetry: false, buildSearchSince: activeRun.started_at ?? activeRun.created_at,
        deploymentStatus: activeRun.deployment_status ?? null, deploymentBuildUrl: activeRun.deployment_build_url ?? null,
        deploymentJobUrl: activeRun.deployment_job_url ?? null, verificationStatus: activeRun.verification_status ?? null,
        ciPassed: activeRun.conclusion === "passed", deploymentConfiguration: activeRun.workflow_configuration,
        artifactDigest: activeRun.artifact_digest, artifactUri: activeRun.artifact_uri });
      return;
    }
    await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "superseded", completed_at: new Date().toISOString() })
      .eq("id", activeRun.id).eq("status", "in_progress");
  }
  const { data: queued, error } = await supabaseAdmin.from("pipeline_runs").select("*")
    .eq("project_id", req.project!.id).eq("status", "queued").order("created_at").limit(1).maybeSingle();
  if (error) throw new HttpError(500, "Could not check for Jenkins work.");
  if (!queued) { res.status(204).end(); return; }
  const { data: ticket } = await supabaseAdmin.from("tickets").select("github_pr_state, github_pr_number")
    .eq("id", queued.ticket_id).eq("project_id", req.project!.id).maybeSingle();
  if (!ticket || ticket.github_pr_state !== "open" || ticket.github_pr_number !== queued.pull_request_number) {
    await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "pull_request_closed", completed_at: new Date().toISOString() }).eq("id", queued.id).eq("status", "queued");
    res.status(204).end(); return;
  }
  const { data: claimed, error: claimError } = await supabaseAdmin.from("pipeline_runs").update({
    status: "in_progress", claimed_by: deviceId, claimed_at: new Date().toISOString(), started_at: new Date().toISOString(),
    jenkins_job_url: selectedJobUrl, updated_at: new Date().toISOString(), manual_retry_requested: false,
    automation_version: deploymentConfig?.enabled ? 1 : 0, workflow_configuration: deploymentConfig,
  }).eq("id", queued.id).eq("status", "queued").select("*").maybeSingle();
  if (claimError) throw new HttpError(500, "Could not claim Jenkins work.");
  if (!claimed) { res.status(204).end(); return; }
  const { data: currentTicket } = await supabaseAdmin.from("tickets").update({ ci_status: "running", ci_error: null })
    .eq("id", claimed.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", claimed.commit_sha)
    .eq("github_pr_state", "open").eq("github_pr_number", claimed.pull_request_number).select("id").maybeSingle();
  if (!currentTicket) {
    await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "superseded", completed_at: new Date().toISOString() })
      .eq("id", claimed.id).eq("status", "in_progress");
    res.status(204).end();
    return;
  }
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: "Bankai Desktop", eventType: "pipeline",
    summary: "started Jenkins verification for", linkLabel: `PR #${claimed.pull_request_number}`, linkTo: "tickets", meta: `commit ${claimed.commit_sha}` });
  res.status(200).json({ runId: claimed.id, ticketId: claimed.ticket_id, commitSha: claimed.commit_sha, branch: claimed.head_branch,
    pullRequestNumber: claimed.pull_request_number, retryCount: claimed.retry_count, jobUrl: selectedJobUrl,
    manualRetry: queued.manual_retry_requested === true, buildUrl: claimed.jenkins_build_url ?? null, buildNumber: claimed.jenkins_build_number ?? null,
    buildSearchSince: queued.manual_retry_requested === true ? undefined : claimed.started_at ?? claimed.created_at,
    deploymentConfiguration: claimed.workflow_configuration });
}

export async function finishJenkinsRun(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { runId } = req.params;
  const { deviceId, state, buildUrl, buildNumber, commitSha, failureLog, jobUrl } = req.body ?? {};
  const states = ["passed", "failed", "cancelled", "needs_review"];
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId) || typeof state !== "string" || !states.includes(state)
    || (state !== "needs_review" && (typeof buildUrl !== "string" || buildUrl.length > 2048))
    || (buildUrl != null && (typeof buildUrl !== "string" || buildUrl.length > 2048))) {
    throw new HttpError(400, "The Jenkins result is incomplete or invalid.");
  }
  const { data: run, error: loadError } = await supabaseAdmin.from("pipeline_runs").select("*").eq("id", runId)
    .eq("project_id", req.project!.id).eq("claimed_by", deviceId).maybeSingle();
  if (loadError || !run) throw new HttpError(409, "This Jenkins run is no longer claimed by this desktop.");
  let artifact: ReturnType<typeof verifyCiArtifact> | null = null;
  if (req.body?.artifact != null) {
    const {data: project} = await supabaseAdmin.from("projects").select("github_repo").eq("id", req.project!.id).single();
    try {
      if (!project?.github_repo || !buildUrl || (run.jenkins_build_url && validateJenkinsJobUrl(run.jenkins_build_url) !== validateJenkinsJobUrl(buildUrl))) throw new Error("Build identity mismatch");
      artifact = verifyCiArtifact(req.body.artifact, req.body.registryManifest, {
        runId: run.id, repository: project.github_repo, pullRequest: run.pull_request_number, commitSha: run.commit_sha, buildUrl,
      });
    }
    catch { throw new HttpError(400, "CI artifact must identify the exact PR revision and an immutable image digest."); }
  }
  if (run.status !== "in_progress") {
    if ((run.status === "completed" && run.conclusion === state && (!buildUrl || run.html_url === validateJenkinsJobUrl(buildUrl))
      && (!artifact || (run.artifact_digest === artifact.digest && run.artifact_uri === artifact.uri)))
      || (run.status === "needs_review" && state === "needs_review")) {
      const { data: ticket } = await supabaseAdmin.from("tickets").select("ci_status").eq("id", run.ticket_id).maybeSingle();
      res.status(200).json({ ciStatus: ticket?.ci_status ?? state, retrying: ticket?.ci_status === "retrying" }); return;
    }
    throw new HttpError(409, "This Jenkins run has already finished or been reviewed.");
  }
  const { data: currentTicket, error: ticketLoadError } = await supabaseAdmin.from("tickets")
    .select("github_fix_commit_sha").eq("id", run.ticket_id).eq("project_id", req.project!.id).maybeSingle();
  if (ticketLoadError) throw new HttpError(500, "Could not verify the current remediation commit.");
  if (!currentTicket || !run.commit_sha || currentTicket.github_fix_commit_sha?.toLowerCase() !== run.commit_sha.toLowerCase()) {
    const now = new Date().toISOString();
    await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "superseded", completed_at: now, updated_at: now })
      .eq("id", run.id).eq("status", "in_progress");
    res.status(200).json({ ciStatus: "queued", retrying: false, superseded: true });
    return;
  }
  const safeJobUrl = jobUrl == null ? run.jenkins_job_url : validateJenkinsJobUrl(jobUrl);
  if (!jobBelongsToSelection(run.jenkins_job_url, safeJobUrl)) throw new HttpError(400, "The Jenkins job is outside the selected Jenkins job.");
  if (state === "needs_review") {
    const message = typeof failureLog === "string" ? failureLog : "Bankai could not confirm the Jenkins result. Check Jenkins before retrying to avoid starting duplicate work.";
    const safeBuildUrl = typeof buildUrl === "string" ? validateJenkinsJobUrl(buildUrl) : null;
    if (safeBuildUrl && (!buildBelongsToJob(safeJobUrl, safeBuildUrl) || !/^\/[1-9]\d*\/?$/.test(new URL(safeBuildUrl).pathname.slice(new URL(safeJobUrl).pathname.replace(/\/$/, "").length)))) throw new HttpError(400, "The Jenkins link is outside the selected job.");
    await markJenkinsNeedsReview(req.project!.id, run, message, safeBuildUrl, safeJobUrl);
    res.status(200).json({ ciStatus: "needs_review", retrying: false }); return;
  }
  const validBuildUrl = validateJenkinsJobUrl(buildUrl);
  try {
    const root = new URL(safeJobUrl);
    const build = new URL(validBuildUrl);
    const rootPath = root.pathname.replace(/\/$/, "");
    if (!(["https:", "http:"].includes(build.protocol)) || build.origin !== root.origin || (!build.pathname.startsWith(`${rootPath}/`) || !/^\/[1-9]\d*$/.test(build.pathname.slice(rootPath.length)))) throw new Error("outside selected Jenkins job");
  } catch {
    throw new HttpError(400, "The build link is outside the selected Jenkins job.");
  }
  if (commitSha && run.commit_sha && commitSha.toLowerCase() !== run.commit_sha.toLowerCase()) {
    await markJenkinsNeedsReview(req.project!.id, run, "Jenkins built a different commit than the remediation PR.", validBuildUrl, safeJobUrl);
    res.status(200).json({ ciStatus: "needs_review", retrying: false }); return;
  }
  if (!commitSha && state !== "cancelled") {
    await markJenkinsNeedsReview(req.project!.id, run, "Jenkins did not report a commit SHA, so Bankai cannot verify this build matches the PR.", validBuildUrl, safeJobUrl);
    res.status(200).json({ ciStatus: "needs_review", retrying: false }); return;
  }
  if (commitSha && !/^[0-9a-f]{40}$/i.test(commitSha)) {
    await markJenkinsNeedsReview(req.project!.id, run, "Jenkins did not report a full commit SHA, so Bankai cannot verify this build matches the PR.", validBuildUrl, safeJobUrl);
    res.status(200).json({ ciStatus: "needs_review", retrying: false }); return;
  }
  if (state === "passed" && run.workflow_configuration?.enabled && !artifact) {
    await markJenkinsNeedsReview(req.project!.id, run, "CI must archive artifact provenance and the OCI manifest for this build.", validBuildUrl, safeJobUrl);
    res.status(200).json({ciStatus: "needs_review", retrying: false}); return;
  }
  const log = typeof failureLog === "string" ? redact(failureLog) : "";
  const summary = state === "failed" ? (log.split(/\r?\n/).filter(Boolean).slice(-8).join("\n").slice(0, 1500) || "Jenkins reported a failed build.") : null;
  const now = new Date().toISOString();
  const { data: savedRun, error } = await supabaseAdmin.from("pipeline_runs").update({ status: "completed", conclusion: state, html_url: validBuildUrl, jenkins_job_url: safeJobUrl,
    jenkins_build_number: Number.isInteger(buildNumber) ? buildNumber : null, completed_at: now, updated_at: now, failure_summary: summary,
    artifact_manifest_digest: artifact?.manifestDigest, artifact_digest: artifact?.digest, artifact_uri: artifact?.uri })
    .eq("id", run.id).eq("status", "in_progress").select("id").maybeSingle();
  if (error) throw new HttpError(500, "Could not save the Jenkins result.");
  if (!savedRun) throw new HttpError(409, "A duplicate Jenkins result was already processed for this run.");

  let ciStatus = state === "passed" ? "passed" : state === "cancelled" ? "cancelled" : "failed";
  let ciError: string | null = summary;
  let autoFix: AutoFixResult | null = null;
  if (state === "failed") {
    // Every failed build goes to the remediation loop: Kido, a one-time rebuild, or a stop with the reason.
    autoFix = await startAutoFix({ projectId: req.project!.id, run, stage: "ci", log, actorId: req.user!.id });
    if (autoFix.status === "superseded") {
      res.status(200).json({ ciStatus: "queued", retrying: false, superseded: true });
      return;
    }
    if (autoFix.status === "fixing") ciStatus = "retrying";
    else if (autoFix.status === "rebuilding") ciStatus = "queued";
    else { ciStatus = "needs_review"; ciError = autoFix.message; }
  }
  if (ciStatus !== "retrying" && ciStatus !== "queued") {
    const { error: ticketUpdateError } = await supabaseAdmin.from("tickets").update({ ci_status: ciStatus, ci_run_url: validBuildUrl, ci_error: ciError,
      // A passing build ends a one-time rebuild; a stopped loop keeps its message.
      ...(state === "passed" ? AUTO_FIX_RESET : {}) })
      .eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha);
    if (ticketUpdateError) throw new HttpError(500, "The Jenkins result was saved, but the ticket status could not be updated.");
  }
  if (ciStatus !== "retrying" && ciStatus !== "queued") await publishJenkinsEvidence(req.project!.id, run.ticket_id);
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: "Bankai Desktop", eventType: "pipeline",
    summary: state === "passed" ? "passed Jenkins verification for" : state === "failed" ? `reported Jenkins ${ciStatus} for` : "cancelled Jenkins verification for",
    linkLabel: `PR #${run.pull_request_number}`, linkTo: "tickets", meta: `commit ${run.commit_sha ?? "unknown"} · build ${buildNumber ?? "unknown"}` });
  res.status(200).json({ ciStatus, retrying: ciStatus === "retrying" });
}

export async function retryJenkinsDeployment(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const ticketId = Array.isArray(req.params.ticketId) ? req.params.ticketId[0] : req.params.ticketId;
  const { deviceId, jobUrl: requestedJobUrl, targetJobUrl: requestedTargetJobUrl, verificationEnvironment } = req.body ?? {};
  if (!ticketId || typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)
    || typeof requestedJobUrl !== "string"
    || typeof requestedTargetJobUrl !== "string"
    || (verificationEnvironment != null && (typeof verificationEnvironment !== "string" || !verificationEnvironment.trim() || verificationEnvironment.length > 100))) {
    throw new HttpError(400, "The Jenkins deployment retry request is invalid.");
  }
  const requestedJob = validateJenkinsJobUrl(requestedJobUrl);
  const targetJob = validateJenkinsJobUrl(requestedTargetJobUrl);
  const { data: verificationSettings, error: settingsError } = await supabaseAdmin.from("projects")
    .select("verification_provider,jenkins_deployment_config").eq("id", req.project!.id).maybeSingle();
  if (settingsError) throw new HttpError(500, "Could not load the selected CI provider.");
  if (verificationSettings?.verification_provider !== "jenkins") throw new HttpError(409, "CD retries require Jenkins to be the selected verification provider.");
  const deploymentConfig = verificationSettings.jenkins_deployment_config;
  if (!deploymentConfig?.enabled || !deploymentConfig.jobUrl
    || validateJenkinsJobUrl(deploymentConfig.jobUrl) !== requestedJob
    || (deploymentConfig.verificationEnabled && (typeof verificationEnvironment !== "string"
      || verificationEnvironment.trim().toLowerCase() !== String(deploymentConfig.environment ?? "").trim().toLowerCase()))
    || (!deploymentConfig.verificationEnabled && verificationEnvironment != null)) {
    throw new HttpError(409, "Retry settings must match the saved deployment and verification configuration.");
  }

  const { data: ticket, error: ticketError } = await supabaseAdmin.from("tickets")
    .select("id,ci_status,cd_status,cd_verification_status,github_pr_number,github_pr_state,github_branch_name,github_fix_commit_sha")
    .eq("id", ticketId).eq("project_id", req.project!.id).maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not load the remediation pull request for deployment retry.");
  if (!ticket) throw new HttpError(404, "Ticket not found.");
  if (ticket.ci_status !== "passed" || !ticket.github_fix_commit_sha) throw new HttpError(409, "A passing Jenkins verification for the current pull request commit is required before retrying deployment.");
  if (!ticket.github_pr_number || ticket.github_pr_state !== "open" || !ticket.github_branch_name) throw new HttpError(409, "The remediation pull request must still be open to retry deployment.");
  const retryingUnconfirmedVerification = ticket.cd_status === "passed" && ticket.cd_verification_status === "needs_review";
  if (!["failed", "cancelled"].includes(ticket.cd_status ?? "") && !retryingUnconfirmedVerification) {
    throw new HttpError(409, "Retry requires a failed or cancelled deployment, or a completed deployment whose verification needs review.");
  }

  const github = await loadGithubCreds(supabaseAdmin, req.project!.id);
  if (!github) throw new HttpError(409, "Reconnect GitHub before retrying deployment for this pull request.");
  let pr: Awaited<ReturnType<typeof getPullRequest>>;
  let headSha: string;
  try {
    [pr, headSha] = await Promise.all([
      getPullRequest(github.creds, ticket.github_pr_number),
      getBranchHeadSha(github.creds, ticket.github_branch_name),
    ]);
  } catch (error) {
    if (error instanceof GithubApiError) {
      if (error.status === 401) throw new HttpError(409, "GitHub rejected the saved connection. Reconnect GitHub, then retry deployment.");
      if (error.status === 403 || error.status === 429) throw new HttpError(503, "GitHub is temporarily blocking API requests. Wait for its rate limit to reset, then retry deployment.");
      throw new HttpError(502, `Could not verify the pull request with GitHub. ${error.message}`);
    }
    throw new HttpError(503, "Could not reach GitHub to verify the pull request. Check the connection and retry deployment.");
  }
  const expectedSha = ticket.github_fix_commit_sha.toLowerCase();
  if (!pr || pr.state !== "open" || pr.headRef !== ticket.github_branch_name || !pr.headSha
    || pr.headSha.toLowerCase() !== headSha.toLowerCase() || headSha.toLowerCase() !== expectedSha) {
    throw new HttpError(409, "The pull request changed after CI passed. Run CI for its latest commit before retrying deployment.");
  }

  let runQuery = supabaseAdmin.from("pipeline_runs")
    .select("id,commit_sha,artifact_digest,artifact_uri,artifact_manifest_digest,conclusion,jenkins_build_url,html_url,jenkins_job_url,deployment_job_url,deployment_status,pull_request_number,verification_expected_environment,verification_status,workflow_configuration")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("commit_sha", expectedSha)
    .eq("conclusion", "passed").eq("pull_request_number", ticket.github_pr_number);
  runQuery = retryingUnconfirmedVerification
    ? runQuery.eq("deployment_status", "passed").eq("verification_status", "needs_review")
    : runQuery.in("deployment_status", ["failed", "cancelled"]);
  const { data: run, error: runError } = await runQuery.order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (runError) throw new HttpError(500, "Could not load the failed Jenkins deployment.");
  if (!run || !run.deployment_job_url) throw new HttpError(409, "The previous Jenkins deployment job is unavailable. Reconfigure CD before retrying.");
  if (!run.artifact_manifest_digest || !run.artifact_digest || !run.artifact_uri || !run.workflow_configuration?.enabled) throw new HttpError(409, "The passing CI run is missing the verified artifact and deployment policy required for retry.");
  const previousJobUrl = validateJenkinsJobUrl(run.deployment_job_url);
  if (previousJobUrl !== requestedJob || targetJob !== requestedJob) {
    throw new HttpError(409, "Retry requires the configured standalone deployment job.");
  }
  try {
    const ciJob = new URL(validateJenkinsJobUrl(run.jenkins_build_url ?? run.html_url ?? run.jenkins_job_url));
    const deployJob = new URL(targetJob);
    if (ciJob.origin !== deployJob.origin || ciJob.protocol !== deployJob.protocol
      || ciJob.pathname.replace(/\/+$/, "") === deployJob.pathname.replace(/\/+$/, "")) throw new Error("deployment job must be separate from PR verification");
  } catch { throw new HttpError(409, "The configured Jenkins deployment job is invalid or matches the PR verification job."); }

  const expectedEnvironment = typeof verificationEnvironment === "string" ? verificationEnvironment.trim().slice(0, 100) : null;
  const now = new Date().toISOString();
  let claimQuery = supabaseAdmin.from("pipeline_runs").update({
    deployment_status: "running", claimed_by: deviceId, deployment_started_at: now, deployment_completed_at: null,
    deployment_job_url: targetJob,
    deployment_build_url: null, deployment_build_number: null, deployment_target_url: null, deployment_error: null,
    verification_expected_environment: expectedEnvironment, verification_device_id: expectedEnvironment ? deviceId : null,
    verification_status: null, verification_environment: null,
    verification_build_url: null, verification_commit_sha: null, verification_report: null,
    verification_started_at: null, verification_completed_at: null,
  }).eq("id", run.id).eq("commit_sha", expectedSha).eq("conclusion", "passed");
  claimQuery = retryingUnconfirmedVerification
    ? claimQuery.eq("deployment_status", "passed").eq("verification_status", "needs_review")
    : claimQuery.in("deployment_status", ["failed", "cancelled"]);
  const { data: claimed, error: claimError } = await claimQuery.select("id").maybeSingle();
  if (claimError) throw new HttpError(500, "Could not claim the Jenkins deployment retry.");
  if (!claimed) throw new HttpError(409, "Another deployment retry already started. Refresh the ticket before trying again.");

  const verificationStatus = expectedEnvironment ? "queued" : "not_configured";
  let ticketUpdateQuery = supabaseAdmin.from("tickets").update({
    cd_status: "running", cd_run_url: targetJob, cd_error: null, cd_target_url: null,
    cd_verification_status: verificationStatus, cd_verification_environment: expectedEnvironment, cd_verification_error: null,
  }).eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "passed")
    .eq("github_pr_state", "open").eq("github_fix_commit_sha", expectedSha);
  ticketUpdateQuery = retryingUnconfirmedVerification
    ? ticketUpdateQuery.eq("cd_status", "passed").eq("cd_verification_status", "needs_review")
    : ticketUpdateQuery.in("cd_status", ["failed", "cancelled"]);
  const { data: updatedTicket, error: updateError } = await ticketUpdateQuery.select("id").maybeSingle();
  if (updateError || !updatedTicket) {
    await supabaseAdmin.from("pipeline_runs").update({ deployment_status: "needs_review", deployment_error: "The ticket changed while Bankai was starting the deployment retry.", deployment_completed_at: new Date().toISOString() }).eq("id", run.id).eq("claimed_by", deviceId);
    throw new HttpError(updateError ? 500 : 409, "The ticket changed while Bankai was starting the deployment retry. Refresh before retrying.");
  }

  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: req.user!.email ?? "Bankai user",
    eventType: "pipeline", summary: "started a Jenkins deployment retry for", linkLabel: `PR #${ticket.github_pr_number}`, linkTo: "tickets" });
  await publishJenkinsEvidence(req.project!.id, ticketId);
  res.status(202).json({ runId: run.id, commitSha: expectedSha, ciBuildUrl: run.jenkins_build_url ?? run.html_url, artifactDigest: run.artifact_digest, artifactUri: run.artifact_uri,
    jobUrl: targetJob, verificationEnvironment: expectedEnvironment });
}

export async function retryJenkinsDeploymentVerification(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const ticketId = Array.isArray(req.params.ticketId) ? req.params.ticketId[0] : req.params.ticketId;
  const { deviceId } = req.body ?? {};
  if (!ticketId || typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)) {
    throw new HttpError(400, "The Jenkins verification retry request is invalid.");
  }
  const { data: ticket, error: ticketError } = await supabaseAdmin.from("tickets")
    .select("id,ci_status,cd_status,cd_verification_status,github_pr_number,github_pr_state,github_fix_commit_sha")
    .eq("id", ticketId).eq("project_id", req.project!.id).maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not load the ticket for Jenkins verification retry.");
  if (!ticket) throw new HttpError(404, "Ticket not found.");
  if (ticket.ci_status !== "passed" || ticket.cd_status !== "passed" || ticket.cd_verification_status !== "needs_review"
    || ticket.github_pr_state !== "open" || !ticket.github_pr_number || !ticket.github_fix_commit_sha) {
    throw new HttpError(409, "Only a CI-passed, deployed pull request with unconfirmed verification can retry its report.");
  }
  const {data: deploymentConfig} = await supabaseAdmin.from("projects").select("jenkins_deployment_config").eq("id", req.project!.id).single();
  if (deploymentConfig?.jenkins_deployment_config?.enabled) {
    throw new HttpError(409, "Retry verification through the configured deployment executor.");
  }
  const { data: run, error: runError } = await supabaseAdmin.from("pipeline_runs")
    .select("id,commit_sha,claimed_by,pull_request_number,deployment_build_url,deployment_status,verification_status,verification_expected_environment,verification_device_id,workflow_configuration")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("commit_sha", ticket.github_fix_commit_sha.toLowerCase())
    .eq("pull_request_number", ticket.github_pr_number).eq("conclusion", "passed").eq("deployment_status", "passed")
    .eq("verification_status", "needs_review").order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (runError) throw new HttpError(500, "Could not load the completed Jenkins deployment report.");
  if (!run || !run.workflow_configuration?.enabled || !run.deployment_build_url || !run.verification_expected_environment || run.commit_sha?.toLowerCase() !== ticket.github_fix_commit_sha.toLowerCase()) {
    throw new HttpError(409, "The completed Jenkins deployment or its verification environment is unavailable.");
  }
  const buildUrl = validateJenkinsJobUrl(run.deployment_build_url);
  const now = new Date().toISOString();
  const { data: claimed, error: claimError } = await supabaseAdmin.from("pipeline_runs").update({
    verification_status: "running", verification_device_id: deviceId, claimed_by: deviceId, verification_build_url: buildUrl,
    verification_commit_sha: null, verification_report: null, verification_started_at: now, verification_completed_at: null,
  }).eq("id", run.id).eq("deployment_status", "passed").eq("verification_status", "needs_review").select("id").maybeSingle();
  if (claimError) throw new HttpError(500, "Could not claim the Jenkins verification retry.");
  if (!claimed) throw new HttpError(409, "Another verification retry already started. Refresh the ticket before trying again.");
  const { data: updatedTicket, error: updateError } = await supabaseAdmin.from("tickets").update({
    cd_verification_status: "running", cd_verification_error: null,
  }).eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "passed").eq("cd_status", "passed")
    .eq("cd_verification_status", "needs_review").eq("github_fix_commit_sha", run.commit_sha).select("id").maybeSingle();
  if (updateError || !updatedTicket) {
    await supabaseAdmin.from("pipeline_runs").update({ verification_status: "needs_review", verification_device_id: null, claimed_by: run.claimed_by,
      verification_build_url: null, verification_started_at: null, verification_completed_at: null })
      .eq("id", run.id).eq("verification_status", "running").eq("verification_device_id", deviceId);
    throw new HttpError(updateError ? 500 : 409, "The ticket changed while Bankai was starting the verification retry.");
  }
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: req.user!.email ?? "Bankai user",
    eventType: "pipeline", summary: "retried Jenkins deployment verification for", linkLabel: `PR #${ticket.github_pr_number}`, linkTo: "tickets" });
  await publishJenkinsEvidence(req.project!.id, ticketId);
  res.status(202).json({ runId: run.id, buildUrl, commitSha: run.commit_sha, environment: run.verification_expected_environment });
}

export async function reconcileJenkinsDeployment(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const ticketId = Array.isArray(req.params.ticketId) ? req.params.ticketId[0] : req.params.ticketId;
  const { deviceId, buildUrl, commitSha, state, buildNumber } = req.body ?? {};
  if (!ticketId || typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)
    || typeof buildUrl !== "string" || typeof commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(commitSha)
    || !["passed", "failed", "cancelled"].includes(state)
    || (buildNumber != null && (!Number.isInteger(buildNumber) || buildNumber < 1))) {
    throw new HttpError(400, "The Jenkins deployment recovery report is invalid.");
  }
  const requestedBuildUrl = validateJenkinsJobUrl(buildUrl);
  const expectedSha = commitSha.toLowerCase();
  const { data: ticket, error: ticketError } = await supabaseAdmin.from("tickets")
    .select("id,ci_status,cd_status,cd_run_url,github_pr_number,github_pr_state,github_branch_name,github_fix_commit_sha")
    .eq("id", ticketId).eq("project_id", req.project!.id).maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not load the ticket for Jenkins recovery.");
  if (!ticket) throw new HttpError(404, "Ticket not found.");
  if (ticket.ci_status !== "passed" || ticket.cd_status !== "needs_review" || ticket.github_pr_state !== "open"
    || !ticket.github_pr_number || !ticket.github_branch_name || ticket.github_fix_commit_sha?.toLowerCase() !== expectedSha) {
    throw new HttpError(409, "Only the current CI-passed pull request deployment can be reconciled from Jenkins.");
  }
  if (validateJenkinsJobUrl(ticket.cd_run_url ?? "") !== requestedBuildUrl) {
    throw new HttpError(409, "The Jenkins build does not match the build recorded on this ticket.");
  }
  const github = await loadGithubCreds(supabaseAdmin, req.project!.id);
  if (!github) throw new HttpError(409, "Reconnect GitHub before reconciling this pull request deployment.");
  try {
    const [pr, headSha] = await Promise.all([
      getPullRequest(github.creds, ticket.github_pr_number),
      getBranchHeadSha(github.creds, ticket.github_branch_name),
    ]);
    if (!pr || pr.state !== "open" || pr.headRef !== ticket.github_branch_name || pr.headSha?.toLowerCase() !== expectedSha
      || headSha.toLowerCase() !== expectedSha) throw new HttpError(409, "The pull request changed after CI passed. Run CI for its latest commit before reconciling deployment.");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof GithubApiError && (error.status === 401 || error.status === 403 || error.status === 429)) {
      throw new HttpError(error.status === 401 ? 409 : 503, "GitHub could not verify the current pull request. Reconnect or wait for its API limit to reset.");
    }
    throw new HttpError(503, "Could not verify the current pull request with GitHub.");
  }
  const { data: run, error: runError } = await supabaseAdmin.from("pipeline_runs")
    .select("id,commit_sha,conclusion,deployment_status,deployment_job_url,deployment_build_url,deployment_build_number,pull_request_number,claimed_by,verification_expected_environment,verification_status")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("commit_sha", expectedSha).eq("conclusion", "passed")
    .eq("pull_request_number", ticket.github_pr_number).eq("deployment_status", "needs_review")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (runError) throw new HttpError(500, "Could not load the Jenkins deployment record.");
  if (!run || !run.deployment_job_url || !run.deployment_build_url
    || validateJenkinsJobUrl(run.deployment_build_url) !== requestedBuildUrl) {
    throw new HttpError(409, "The recorded Jenkins build is unavailable or does not match this deployment.");
  }
  const deployJobUrl = validateJenkinsJobUrl(run.deployment_job_url);
  try {
    const job = new URL(deployJobUrl);
    const build = new URL(requestedBuildUrl);
    if (job.origin !== build.origin || !build.pathname.startsWith(`${job.pathname.replace(/\/$/, "")}/`)) throw new Error("build outside deployment job");
  } catch { throw new HttpError(409, "The Jenkins build is outside the recorded deployment job."); }

  const now = new Date().toISOString();
  const errorMessage = state === "failed" ? "Jenkins confirmed this deployment build failed before completion. Retry the deployment after reviewing the build log." : null;
  const { data: reconciled, error: reconcileError } = await supabaseAdmin.from("pipeline_runs").update({
    deployment_status: state, claimed_by: deviceId, deployment_build_url: requestedBuildUrl,
    deployment_build_number: Number.isInteger(buildNumber) ? buildNumber : run.deployment_build_number,
    deployment_error: errorMessage, deployment_completed_at: now,
  }).eq("id", run.id).eq("deployment_status", "needs_review").eq("commit_sha", expectedSha).select("id").maybeSingle();
  if (reconcileError) throw new HttpError(500, "Could not save the Jenkins deployment result.");
  if (!reconciled) throw new HttpError(409, "The deployment changed while Bankai was reconciling Jenkins.");
  const { data: updatedTicket, error: updateError } = await supabaseAdmin.from("tickets").update({
    cd_status: state, cd_run_url: requestedBuildUrl, cd_error: errorMessage,
  }).eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "passed").eq("cd_status", "needs_review")
    .eq("github_pr_state", "open").eq("github_fix_commit_sha", expectedSha).select("id").maybeSingle();
  if (updateError || !updatedTicket) {
    await supabaseAdmin.from("pipeline_runs").update({ deployment_status: "needs_review", deployment_error: "The ticket changed while Bankai was reconciling Jenkins.", deployment_completed_at: null })
      .eq("id", run.id).eq("deployment_status", state).eq("claimed_by", deviceId);
    throw new HttpError(updateError ? 500 : 409, "The ticket changed while Bankai was reconciling Jenkins.");
  }
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: req.user!.email ?? "Bankai user",
    eventType: "pipeline", summary: `reconciled Jenkins deployment as ${state} for`, linkLabel: `PR #${ticket.github_pr_number}`, linkTo: "tickets" });
  await publishJenkinsEvidence(req.project!.id, ticketId);
  res.status(200).json({ cdStatus: state, retryable: state === "failed" || state === "cancelled" });
}

export async function reportJenkinsProgress(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { deviceId, buildUrl, buildNumber, jobUrl } = req.body ?? {};
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId) || typeof buildUrl !== "string" || buildUrl.length > 2048) {
    throw new HttpError(400, "The Jenkins progress update is invalid.");
  }
  const { data: run, error } = await supabaseAdmin.from("pipeline_runs").select("id,ticket_id,commit_sha,jenkins_job_url")
    .eq("id", req.params.runId).eq("project_id", req.project!.id).eq("claimed_by", deviceId).eq("status", "in_progress").maybeSingle();
  if (error || !run) throw new HttpError(409, "This Jenkins run is no longer claimed by this desktop.");
  const safeJobUrl = jobUrl == null ? run.jenkins_job_url : validateJenkinsJobUrl(jobUrl);
  if (!jobBelongsToSelection(run.jenkins_job_url, safeJobUrl)) throw new HttpError(400, "The Jenkins job is outside the selected Jenkins job.");
  const safeBuildUrl = validateJenkinsJobUrl(buildUrl);
  try {
    const root = new URL(safeJobUrl);
    const build = new URL(safeBuildUrl);
    if (build.protocol !== root.protocol || build.origin !== root.origin || !build.pathname.startsWith(`${root.pathname.replace(/\/$/, "")}/`)) throw new Error("outside Jenkins job");
  } catch { throw new HttpError(400, "The build link is outside the selected Jenkins job."); }
  const { error: updateError } = await supabaseAdmin.from("pipeline_runs").update({ jenkins_job_url: safeJobUrl, jenkins_build_url: safeBuildUrl,
    jenkins_build_number: Number.isInteger(buildNumber) ? buildNumber : null, updated_at: new Date().toISOString() }).eq("id", run.id);
  if (updateError) throw new HttpError(500, "Could not save the Jenkins progress update.");
  const { data: currentTicket, error: ticketError } = await supabaseAdmin.from("tickets").select("github_fix_commit_sha")
    .eq("id", run.ticket_id).eq("project_id", req.project!.id).maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not verify the current remediation commit.");
  const isCurrentRun = !!run.commit_sha && currentTicket?.github_fix_commit_sha?.toLowerCase() === run.commit_sha.toLowerCase();
  if (isCurrentRun) await supabaseAdmin.from("tickets").update({ ci_run_url: safeBuildUrl })
    .eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha);
  res.status(200).json({ accepted: isCurrentRun, superseded: !isCurrentRun });
}

export async function reportJenkinsDeployment(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { deviceId, state, jobUrl, buildUrl, buildNumber, targetUrl, error: suppliedError, verificationEnvironment, checkedOutCommitSha, observedArtifactDigest } = req.body ?? {};
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)
    || !["running", "passed", "failed", "needs_review", "cancelled"].includes(state)
    || (checkedOutCommitSha != null && (typeof checkedOutCommitSha !== "string" || !/^[a-f0-9]{40}$/i.test(checkedOutCommitSha)))
    || (verificationEnvironment != null && (typeof verificationEnvironment !== "string" || !verificationEnvironment.trim() || verificationEnvironment.length > 100))) {
    throw new HttpError(400, "The Jenkins deployment update is invalid.");
  }
  const { data: run, error: loadError } = await supabaseAdmin.from("pipeline_runs").select("id,ticket_id,commit_sha,artifact_digest,artifact_manifest_digest,artifact_uri,automation_version,workflow_configuration,conclusion,claimed_by,jenkins_build_url,html_url,jenkins_job_url,deployment_job_url,deployment_build_url,deployment_status,pull_request_number,verification_expected_environment,retry_count,auto_rebuilt")
    .eq("id", req.params.runId).eq("project_id", req.project!.id).eq("claimed_by", deviceId).maybeSingle();
  if (loadError || !run || run.conclusion !== "passed" || !run.commit_sha) throw new HttpError(409, "Deployment is only available after the matching Jenkins build passes.");
  const { data: ticket, error: ticketLoadError } = await supabaseAdmin.from("tickets").select("github_pr_state,github_pr_number,github_branch_name,github_fix_commit_sha").eq("id", run.ticket_id).eq("project_id", req.project!.id).maybeSingle();
  if (ticketLoadError || ticket?.github_pr_state !== "open" || ticket.github_pr_number !== run.pull_request_number
    || !ticket.github_fix_commit_sha || ticket.github_fix_commit_sha.toLowerCase() !== run.commit_sha.toLowerCase()) {
    throw new HttpError(409, "Deployment is only available for the currently verified remediation pull request commit.");
  }
  if (state === "passed" && (run.workflow_configuration?.enabled
    ? checkedOutCommitSha?.toLowerCase() !== run.commit_sha.toLowerCase()
    : checkedOutCommitSha != null && checkedOutCommitSha.toLowerCase() !== run.commit_sha.toLowerCase())) {
    throw new HttpError(409, "The rollout report did not confirm the expected remediation commit.");
  }
  if (state === "passed" && run.workflow_configuration?.enabled && (!run.artifact_manifest_digest || !run.artifact_digest || observedArtifactDigest !== run.artifact_digest)) {
    throw new HttpError(409, "The trusted deployment did not confirm the exact CI artifact digest.");
  }
  const configuration = run.workflow_configuration;
  const verifiedRolloutCorrection = run.deployment_status === "failed" && state === "passed" && !!run.verification_expected_environment
    && typeof buildUrl === "string" && run.deployment_build_url === buildUrl;
  let safeDeploymentJobUrl: string | null = null;
  if (run.deployment_status === state && state !== "running" && (!buildUrl || run.deployment_build_url === buildUrl)) {
    res.status(200).json({ cdStatus: state, duplicate: true }); return;
  }
  if (state === "passed" && run.deployment_status === "running" && !buildUrl) {
    throw new HttpError(400, "A completed Jenkins deployment must include its build URL.");
  }
  if (state === "running" && jobUrl) {
    if (run.workflow_configuration?.enabled) {
      if (!run.artifact_manifest_digest || !run.artifact_digest || !run.artifact_uri || !configuration?.verificationEnabled) throw new HttpError(409, "CI must publish verified artifact provenance and the verification executor must be enabled.");
      if (!configuration?.enabled || !configuration.jobUrl
        || validateJenkinsJobUrl(configuration.jobUrl) !== validateJenkinsJobUrl(jobUrl)
        || (configuration.verificationEnabled && configuration.environment !== verificationEnvironment)) {
        throw new HttpError(409, "Deployment must use the saved trusted job and verification environment for this execution.");
      }

    }
    const github = await loadGithubCreds(supabaseAdmin, req.project!.id);
    if (!github) throw new HttpError(409, "Reconnect GitHub before deployment.");
    const livePr = await getPullRequest(github.creds, run.pull_request_number);
    if (!livePr || livePr.state !== "open" || livePr.headSha?.toLowerCase() !== run.commit_sha.toLowerCase()) {
      throw new HttpError(409, "The pull request closed or changed before deployment. Wait for verification of its current commit.");
    }
    const selectedJob = validateJenkinsJobUrl(jobUrl);
    try {
      const ciJob = new URL(validateJenkinsJobUrl(run.jenkins_build_url ?? run.html_url ?? run.jenkins_job_url));
      const deployJob = new URL(selectedJob);
      if (deployJob.pathname.replace(/\/+$/, "") === ciJob.pathname.replace(/\/+$/, "") || deployJob.origin !== ciJob.origin || deployJob.protocol !== ciJob.protocol || !deployJob.pathname.includes("/job/")) throw new Error("deployment job is outside the Jenkins server");
    } catch { throw new HttpError(400, "Select a deployment job from the connected Jenkins server."); }
    safeDeploymentJobUrl = selectedJob;
    if (run.deployment_status == null) {
      const { data: started, error } = await supabaseAdmin.from("pipeline_runs").update({ deployment_status: "running", deployment_job_url: selectedJob,
        deployment_started_at: new Date().toISOString(), deployment_error: null,
        verification_expected_environment: configuration?.verificationEnabled && typeof verificationEnvironment === "string" && verificationEnvironment.trim() ? verificationEnvironment.trim().slice(0, 100) : null,
        verification_device_id: configuration?.verificationEnabled ? deviceId : null }).eq("id", run.id).eq("conclusion", "passed").is("deployment_status", null).select("id").maybeSingle();
      if (error) throw new HttpError(500, "Could not start deployment tracking.");
      if (!started) throw new HttpError(409, "A deployment was already started for this pull request commit.");
      await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: "Bankai Desktop", eventType: "pipeline",
        summary: "started a Jenkins deployment for", linkLabel: `PR #${run.pull_request_number}`, linkTo: "tickets" });
    } else if (run.deployment_status !== "running" || run.deployment_job_url !== selectedJob
      || (verificationEnvironment != null && run.verification_expected_environment?.toLowerCase() !== verificationEnvironment.trim().toLowerCase())) {
      throw new HttpError(409, "A different deployment is already recorded for this pull request commit.");
    }
  } else if (state === "needs_review" && run.deployment_status == null) {
    const { data: updated, error } = await supabaseAdmin.from("pipeline_runs").update({ deployment_status: "needs_review", deployment_job_url: jobUrl ?? null,
      deployment_started_at: new Date().toISOString() }).eq("id", run.id).is("deployment_status", null).select("id").maybeSingle();
    if (error) throw new HttpError(500, "Could not save the deployment recovery state.");
    if (!updated) throw new HttpError(409, "A deployment update was already recorded.");
  } else if (run.deployment_status !== "running" && !verifiedRolloutCorrection) throw new HttpError(409, "This deployment is not running.");

  let safeTargetUrl: string | null = null;
  if (targetUrl != null) {
    try {
      const target = new URL(targetUrl);
      if (target.protocol !== "https:" || target.username || target.password) throw new Error("unsafe target URL");
      target.search = ""; target.hash = "";
      safeTargetUrl = target.toString();
    } catch { throw new HttpError(400, "Jenkins returned an invalid deployment target link."); }
  }
  let safeBuildUrl: string | null = null;
  if (buildUrl != null) {
    safeBuildUrl = validateJenkinsJobUrl(buildUrl);
    try {
      const root = new URL(run.deployment_job_url);
      const build = new URL(safeBuildUrl);
      const rootPath = root.pathname.replace(/\/$/, "");
      if (build.origin !== root.origin || build.protocol !== root.protocol || (!build.pathname.startsWith(`${rootPath}/`) || !/^\/[1-9]\d*$/.test(build.pathname.slice(rootPath.length)))) throw new Error("build URL outside deployment job");
    } catch { throw new HttpError(400, "The deployment build link is outside the selected Jenkins job."); }
  }
  const finalState = state === "running" ? "running" : state;
  const finalError = typeof suppliedError === "string" ? redact(suppliedError).slice(0, 1500) : null;
  const finished = finalState !== "running";
  const { error: updateError } = await supabaseAdmin.from("pipeline_runs").update({ deployment_status: finalState,
    deployment_build_url: safeBuildUrl ?? undefined, deployment_build_number: Number.isInteger(buildNumber) ? buildNumber : undefined,
    deployment_target_url: safeTargetUrl, deployment_error: finalError, deployment_completed_at: finished ? new Date().toISOString() : undefined })
    .eq("id", run.id);
  if (updateError) throw new HttpError(500, "Could not save the deployment result.");
  const { error: ticketError } = await supabaseAdmin.from("tickets").update({ cd_status: finalState,
    cd_run_url: safeBuildUrl ?? (state === "running" ? safeDeploymentJobUrl ?? run.deployment_job_url : undefined), cd_error: finalError, cd_target_url: safeTargetUrl }).eq("id", run.ticket_id).eq("project_id", req.project!.id)
    .eq("github_fix_commit_sha", run.commit_sha).eq("github_pr_state", "open");
  if (ticketError) throw new HttpError(500, "Could not update the ticket deployment status.");
  if (finalState === "failed") {
    // The deployment's console output is the evidence; older desktops only send a short error.
    const deployLog = typeof req.body?.failureLog === "string" && req.body.failureLog.trim() ? redact(req.body.failureLog) : finalError ?? "Jenkins reported a failed deployment.";
    const autoFix = await startAutoFix({ projectId: req.project!.id, run, stage: "deploy", log: deployLog, actorId: req.user!.id });
    if (autoFix.status === "stopped") {
      await supabaseAdmin.from("tickets").update({ cd_error: autoFix.message.slice(0, 1500) })
        .eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha);
    }
  }
  if (finished) await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: "Bankai Desktop", eventType: "pipeline",
    summary: `${finalState === "passed" ? "completed" : finalState === "failed" ? "failed" : finalState === "cancelled" ? "cancelled" : "could not confirm"} Jenkins deployment for`,
    linkLabel: `PR #${run.pull_request_number}`, linkTo: "tickets", meta: Number.isInteger(buildNumber) ? `build ${buildNumber}` : null });
  await publishJenkinsEvidence(req.project!.id, run.ticket_id);
  res.status(200).json({ cdStatus: finalState });
}

const requiredDeploymentChecks = ["rollout-ready", "version-matches", "artifact-matches", "health-endpoint", "smoke"];
/** Contract checks an app may lack. Each is replaced by a passing `http-root-for-<check>` when the app answers on `/`. */
const optionalContractChecks: Array<[string, string]> = [["version-matches", "/version"], ["health-endpoint", "/ready"], ["smoke", "/smoke"]];

type CoverageCheck = { name: string; passed: boolean };
/**
 * Limited verification: the deployment passed, the observed artifact digest matches CI, and every check passed except
 * contract endpoints the app does not have (404, while `/` answered). A missing /version means the revision comes from
 * the digest alone, so observedCommitSha may be null; a reported revision must still match.
 */
export function limitedVerificationCoverage(
  run: { deployment_status?: string | null; commit_sha: string; artifact_digest?: string | null },
  report: { deploymentOutcome: string; observedCommitSha: string | null; observedArtifactDigest: string | null; checks: CoverageCheck[] },
): { limited: boolean; missingCoverage: string[] } {
  const missingCoverage = optionalContractChecks.flatMap(([name, path]) =>
    report.checks.some((check) => check.name === name && !check.passed) &&
    report.checks.some((check) => check.name === "http-root-for-" + name && check.passed) ? [path] : []);
  const versionMissing = missingCoverage.includes("/version");
  const exempt = new Set(optionalContractChecks.filter(([, path]) => missingCoverage.includes(path)).map(([name]) => name));
  const limited = missingCoverage.length > 0 && run.deployment_status === "passed" && report.deploymentOutcome === "passed"
    && (versionMissing ? report.observedCommitSha == null || report.observedCommitSha === run.commit_sha : report.observedCommitSha === run.commit_sha)
    && !!run.artifact_digest && report.observedArtifactDigest === run.artifact_digest
    && requiredDeploymentChecks.every((name) => report.checks.some((check) => check.name === name))
    && report.checks.every((check) => check.passed || exempt.has(check.name));
  return { limited, missingCoverage: limited ? missingCoverage : [] };
}

/** The evidence sentence for a passed-with-limits verification. */
export function limitedVerificationMessage(missingCoverage: string[]): string {
  return `Deployed and responding; the running image matches the CI build, but the app has no ${missingCoverage.join(", ")} endpoint${missingCoverage.length === 1 ? "" : "s"}, so Bankai could not check ${missingCoverage.length === 1 ? "it" : "them"}.`;
}

export async function reportJenkinsDeploymentVerification(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  if (req.body?.partial === true) throw new HttpError(409, "The archived verification report is incomplete.");
  const { deviceId, state, environment, observedCommitSha, observedArtifactDigest, deploymentOutcome, deploymentCompletedAt, checks, verificationError } = req.body ?? {};
  if (typeof deviceId !== "string" || !/^[\w.-]{8,100}$/.test(deviceId)
    || !["running", "passed", "failed", "needs_review"].includes(state)
    || typeof environment !== "string" || !environment.trim() || environment.length > 100
    || (observedCommitSha != null && (typeof observedCommitSha !== "string" || !/^[a-f0-9]{40}$/i.test(observedCommitSha)))
    || (observedArtifactDigest != null && (typeof observedArtifactDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(observedArtifactDigest)))
    || (state === "passed" && deploymentOutcome !== "passed")
    || (deploymentOutcome != null && !["passed", "failed"].includes(deploymentOutcome))
    || (deploymentCompletedAt != null && (typeof deploymentCompletedAt !== "string" || Number.isNaN(Date.parse(deploymentCompletedAt))))
    || (verificationError != null && (typeof verificationError !== "string" || verificationError.length > 500))
    || !Array.isArray(checks) || checks.length > 30
    || checks.some((check: any) => !check || typeof check.name !== "string" || !check.name.trim() || check.name.length > 120 || typeof check.passed !== "boolean"
      || (check.detail != null && (typeof check.detail !== "string" || check.detail.length > 1000)))) {
    throw new HttpError(400, "The Jenkins deployment verification report is invalid.");
  }
  const { data: run, error } = await supabaseAdmin.from("pipeline_runs")
    .select("id,ticket_id,commit_sha,artifact_digest,automation_version,claimed_by,deployment_status,deployment_build_url,verification_status,verification_report,verification_expected_environment,verification_build_url,verification_device_id,workflow_configuration,retry_count,auto_rebuilt,pull_request_number")
    .eq("id", req.params.runId).eq("project_id", req.project!.id).maybeSingle();
  if (error || !run || !run.workflow_configuration?.enabled || !run.commit_sha || !["passed", "failed"].includes(run.deployment_status ?? "")) throw new HttpError(409, "Verification requires a completed configured deployment for this pipeline run.");
  if (!ownsDeploymentVerification(run, deviceId)) {
    throw new HttpError(409, "This desktop does not own the deployment verification.");
  }
  const report = { observedArtifactDigest: observedArtifactDigest ?? null, environment: environment.trim(), observedCommitSha: observedCommitSha?.toLowerCase() ?? null,
    deploymentOutcome: deploymentOutcome === "failed" ? "failed" : "passed",
    deploymentCompletedAt: typeof deploymentCompletedAt === "string" ? new Date(deploymentCompletedAt).toISOString() : null,
    checks: checks.map((check: any) => ({ name: check.name.trim(), passed: check.passed, ...(typeof check.detail === "string" ? { detail: redact(check.detail).slice(0, 500) } : {}) })) };
  const { limited, missingCoverage } = limitedVerificationCoverage(run, report);
  if (limited) Object.assign(report, {verificationState:"limited", missingCoverage});
  const safeVerificationError = limited ? limitedVerificationMessage(missingCoverage) : typeof verificationError === "string" ? redact(verificationError.trim()).slice(0, 500) : null;
  let requestedBuildUrl: string;
  try {
    requestedBuildUrl = validateJenkinsJobUrl(req.body?.buildUrl);
    const deploymentBuild = new URL(run.deployment_build_url ?? "");
    const verificationBuild = new URL(requestedBuildUrl);
    if (deploymentBuild.origin !== verificationBuild.origin || deploymentBuild.pathname.replace(/\/$/, "") !== verificationBuild.pathname.replace(/\/$/, "")) throw new Error("Build mismatch");
  } catch {
    throw new HttpError(400, "The verification report must reference the recorded Jenkins deployment build.");
  }
  if (!run.workflow_configuration?.enabled || run.verification_expected_environment?.toLowerCase() !== report.environment.toLowerCase()) {
    throw new HttpError(409, "The verification report does not match this deployment attempt, build, or configured environment.");
  }
  if (typeof req.body?.buildUrl !== "string" || !req.body.buildUrl.trim()) throw new HttpError(400, "A Jenkins deployment build URL is required.");
  // Limited is passed-with-limits: the right image is deployed and answering, but the app lacks some contract endpoints.
  // The report keeps verificationState "limited", so the ticket shows "Verified (limited)" and never "Verified".
  const result = run.deployment_status === "failed" || report.deploymentOutcome === "failed" ? "failed"
    : limited ? "passed"
    : state === "failed" || report.checks.some((check: any) => !check.passed) ? "failed"
    : state === "passed" && report.observedCommitSha?.toLowerCase() === run.commit_sha.toLowerCase()
    && (!run.workflow_configuration?.enabled || (!!run.artifact_digest && report.observedArtifactDigest === run.artifact_digest))
    && (!run.workflow_configuration?.enabled || requiredDeploymentChecks.every(name => report.checks.some((check: {name: string}) => check.name === name)))
    && report.checks.length > 0 && report.checks.every((check: any) => check.passed) ? "passed"
    : state === "running" ? "running" : "needs_review";
  const ticketResult = result;
  if (run.verification_status && run.verification_status !== "running") {
    if (run.verification_status === result && isDeepStrictEqual(run.verification_report, report)) {
      const { data: repaired, error: repairError } = await supabaseAdmin.from("tickets").update({
        cd_verification_status: result, cd_verification_environment: report.environment,
        cd_verification_error: limited ? safeVerificationError : result === "passed" ? null : result === "failed" ? report.deploymentOutcome === "failed" ? "Deployment did not complete successfully." : "Deployment completed, but one or more health checks failed."
          : safeVerificationError ?? "The deployed commit or verification report could not be confirmed.",
      }).eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha)
        .eq("cd_run_url", run.deployment_build_url).select("id").maybeSingle();
      if (repairError) throw new HttpError(500, "The verification result was saved, but the ticket status could not be updated.");
      if (repaired) await publishJenkinsEvidence(req.project!.id, run.ticket_id);
      res.status(200).json({ verificationStatus: result, duplicate: true, superseded: !repaired }); return;
    }
    throw new HttpError(409, "A different verification result is already recorded for this deployment.");
  }
  const now = new Date().toISOString();
  let saveQuery = supabaseAdmin.from("pipeline_runs").update({
    verification_status: result, verification_environment: report.environment, verification_commit_sha: report.observedCommitSha,
    verification_artifact_digest: report.observedArtifactDigest,
    verification_device_id: deviceId, verification_report: report, verification_build_url: requestedBuildUrl, verification_started_at: run.verification_status ? undefined : now,
    verification_completed_at: result === "running" ? null : now,
  }).eq("id", run.id).eq("claimed_by", deviceId);
  saveQuery = run.verification_status == null ? saveQuery.is("verification_status", null) : saveQuery.eq("verification_status", run.verification_status);
  const { data: saved, error: saveError } = await saveQuery.select("id").maybeSingle();
  if (saveError) throw new HttpError(500, "Could not save the deployment verification report.");
  if (!saved) throw new HttpError(409, "The deployment verification changed while Bankai was saving the report. Refresh the ticket and retry.");
  const { data: updatedTicket, error: ticketError } = await supabaseAdmin.from("tickets").update({
    cd_verification_status: ticketResult, cd_verification_environment: report.environment,
    cd_verification_error: limited ? safeVerificationError : result === "passed" ? null : result === "failed" ? report.deploymentOutcome === "failed" ? "Deployment did not complete successfully." : "Deployment completed, but one or more health checks failed."
      : result === "needs_review" ? safeVerificationError ?? "The deployed commit or verification report could not be confirmed." : null,
  }).eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha)
    .eq("cd_run_url", run.deployment_build_url).select("id").maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not update the ticket verification status.");
  if (!updatedTicket) {
    res.status(200).json({ verificationStatus: result, superseded: true }); return;
  }
  // A deployment that itself failed was already sent to the loop by its own report; here only the app's checks failed.
  if (result === "failed" && run.deployment_status === "passed" && report.deploymentOutcome !== "failed") {
    const autoFix = await startAutoFix({ projectId: req.project!.id, run, stage: "verify", log: verificationEvidence(report), actorId: req.user!.id });
    if (autoFix.status === "stopped") {
      await supabaseAdmin.from("tickets").update({ cd_verification_error: autoFix.message.slice(0, 500) })
        .eq("id", run.ticket_id).eq("project_id", req.project!.id).eq("github_fix_commit_sha", run.commit_sha);
    }
  }
  await publishJenkinsEvidence(req.project!.id, run.ticket_id);
  res.status(200).json({ verificationStatus: result });
}

export async function cancelQueuedJenkinsRun(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const ticketId = Array.isArray(req.params.ticketId) ? req.params.ticketId[0] : req.params.ticketId;
  if (!ticketId) throw new HttpError(400, "A ticket ID is required.");
  const { data: ticket } = await supabaseAdmin.from("tickets").select("ci_status,auto_fix_status").eq("id", ticketId).eq("project_id", req.project!.id).maybeSingle();
  if (ticket?.ci_status === "retrying" || ticket?.auto_fix_status === "fixing") {
    const message = "The AI retry was cancelled. Review the PR branch for any changes that were already in progress.";
    // Moving the loop off "fixing" is what stops the running job from committing.
    await supabaseAdmin.from("tickets").update({ auto_fix_status: "stopped", auto_fix_message: message })
      .eq("id", ticketId).eq("project_id", req.project!.id).eq("auto_fix_status", "fixing");
    await supabaseAdmin.from("tickets").update({ ci_status: "cancelled", ci_error: message })
      .eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "retrying");
    await publishJenkinsEvidence(req.project!.id, ticketId);
    res.status(200).json({ cancelled: true }); return;
  }
  const { data: queued, error } = await supabaseAdmin.from("pipeline_runs").select("id")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("status", "queued")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new HttpError(500, "Could not inspect the queued Jenkins run.");
  if (!queued) throw new HttpError(409, "This Jenkins run has already started or finished.");
  const { data: cancelled, error: cancelError } = await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "cancelled", completed_at: new Date().toISOString() })
    .eq("id", queued.id).eq("status", "queued").select("id").maybeSingle();
  if (cancelError) throw new HttpError(500, "Could not cancel the queued Jenkins run.");
  if (!cancelled) throw new HttpError(409, "This Jenkins run has already started.");
  const { error: ticketError } = await supabaseAdmin.from("tickets").update({ ci_status: "cancelled", ci_error: null })
    .eq("id", ticketId).eq("project_id", req.project!.id).eq("ci_status", "queued");
  if (ticketError) throw new HttpError(500, "The Jenkins run was cancelled, but the ticket status could not be updated.");
  await publishJenkinsEvidence(req.project!.id, ticketId);
  res.status(200).json({ cancelled: true });
}

export async function retryJenkinsVerification(req: Request, res: Response): Promise<void> {
  requireRole(req.project!.myRole, ["owner", "admin", "editor"]);
  const { data: verification, error: verificationError } = await supabaseAdmin.from("projects").select("verification_provider,jenkins_deployment_config")
    .eq("id", req.project!.id).maybeSingle();
  if (verificationError) throw new HttpError(500, "Could not load the selected CI provider.");
  if (verification?.verification_provider !== "jenkins") {
    throw new HttpError(409, "Manual verification retries are available only when Jenkins is the selected provider.");
  }
  const deploymentConfig = verification.jenkins_deployment_config;
  const ticketId = Array.isArray(req.params.ticketId) ? req.params.ticketId[0] : req.params.ticketId;
  if (!ticketId) throw new HttpError(400, "A ticket ID is required.");

  const { data: ticket, error: ticketError } = await supabaseAdmin.from("tickets")
    .select("id,ci_status,github_pr_number,github_pr_state,github_branch_name,github_fix_commit_sha")
    .eq("id", ticketId).eq("project_id", req.project!.id).maybeSingle();
  if (ticketError) throw new HttpError(500, "Could not load the remediation pull request.");
  if (!ticket) throw new HttpError(404, "Ticket not found.");
  const { data: currentRun, error: currentRunError } = ticket.github_fix_commit_sha ? await supabaseAdmin.from("pipeline_runs")
    .select("status,conclusion,deployment_status,automation_version,artifact_digest,artifact_manifest_digest,artifact_uri")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("commit_sha", ticket.github_fix_commit_sha).maybeSingle() : {data:null,error:null};
  if (currentRunError) throw new HttpError(500, "Could not load the Jenkins run for retry.");
  // A passing run that recorded no image can never be deployed, so its CI is rebuilt to produce one.
  const rebuild = canRebuildWithoutImage(deploymentConfig?.enabled === true, ticket.ci_status, currentRun);
  if (deploymentConfig?.enabled && !rebuild && ticket.ci_status === "passed") {
    throw new HttpError(409, "Retry this configured artifact pipeline from the Deployment stage.");
  }
  if (!rebuild && ticket.ci_status !== "needs_review" && ticket.ci_status !== "failed") throw new HttpError(409, "Only a failed Jenkins verification can be retried.");
  // Every requeued run follows the current deployment settings, as webhook-created runs do.
  const runConfiguration = {automation_version: deploymentConfig?.enabled ? 1 : 0, workflow_configuration: deploymentConfig ?? null};
  const clearedImage = {artifact_digest: null, artifact_manifest_digest: null, artifact_uri: null};
  if (ticket.github_pr_state !== "open" || !ticket.github_pr_number) throw new HttpError(409, "The remediation pull request must still be open to retry verification.");

  const { data: active, error: activeError } = await supabaseAdmin.from("pipeline_runs").select("id")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).in("status", ["queued", "in_progress"]).limit(1).maybeSingle();
  if (activeError) throw new HttpError(500, "Could not check for an active Jenkins run.");
  if (active) throw new HttpError(409, "A Jenkins verification is already queued or running for this ticket.");

  const { data: run, error: runError } = await supabaseAdmin.from("pipeline_runs")
    .select("id,commit_sha,pull_request_number,jenkins_build_url,jenkins_build_number,failure_summary,status")
    .eq("ticket_id", ticketId).eq("project_id", req.project!.id).in("status", ["needs_review", "completed"])
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (runError) throw new HttpError(500, "Could not load the Jenkins run for retry.");
  if (!ticket.github_branch_name) throw new HttpError(409, "Bankai cannot verify the remediation branch for this pull request.");
  if (run?.pull_request_number != null && run.pull_request_number !== ticket.github_pr_number) {
    throw new HttpError(409, "Bankai cannot safely retry a run associated with a different pull request.");
  }

  // The ticket and its last pipeline run can agree on a SHA that is no longer
  // the live PR head (for example, when the PR advanced without a webhook).
  // Always compare with GitHub before deciding whether a retry can reuse the
  // stored run; otherwise Bankai repeats the same false commit-mismatch result.
  const github = await loadGithubCreds(supabaseAdmin, req.project!.id);
  if (!github) throw new HttpError(409, "Reconnect GitHub before retrying verification for the updated pull request.");
  let pr: Awaited<ReturnType<typeof getPullRequest>>;
  let headSha: string;
  try {
    pr = await getPullRequest(github.creds, ticket.github_pr_number!);
    headSha = await getBranchHeadSha(github.creds, ticket.github_branch_name);
  } catch (error) {
    if (error instanceof GithubApiError) {
      if (error.status === 401) throw new HttpError(409, "GitHub rejected the saved connection. Reconnect GitHub, then retry Jenkins verification.");
      if (error.status === 403 || error.status === 429) throw new HttpError(503, "GitHub is temporarily blocking API requests for this repository. Wait for its rate limit to reset, then retry Jenkins verification.");
      throw new HttpError(502, `Could not verify the pull request with GitHub. ${error.message}`);
    }
    throw new HttpError(503, "Could not reach GitHub to verify the pull request. Check the connection and retry Jenkins verification.");
  }
  if (!pr || pr.state !== "open" || pr.headRef !== ticket.github_branch_name || !pr.headSha || pr.headSha.toLowerCase() !== headSha.toLowerCase()) {
    throw new HttpError(409, "The remediation pull request changed while Bankai was verifying it. Refresh the pull request and retry.");
  }

  const now = new Date().toISOString();
  const matchesRecordedRun = !!run?.id && !!run.commit_sha && !!ticket.github_fix_commit_sha
    && run.commit_sha.toLowerCase() === ticket.github_fix_commit_sha.toLowerCase()
    && run.commit_sha.toLowerCase() === headSha.toLowerCase();
  if (matchesRecordedRun) {
    // If Bankai timed out while Jenkins was still alive, reuse the persisted
    // build URL on retry. Starting a second build would duplicate work and
    // leave the already-finished result disconnected from the ticket.
    const resumeRecordedBuild = run!.status === "needs_review" && !!run!.jenkins_build_url
      && /could not confirm whether the Jenkins build finished|Jenkins build is still running|existing Jenkins build is still running|Jenkins built a different commit than the remediation PR/i.test(run!.failure_summary ?? "");
    const { data: queued, error: queueError } = await supabaseAdmin.from("pipeline_runs").update({
      status: "queued", conclusion: null, claimed_by: null, claimed_at: null, started_at: null, completed_at: null,
      jenkins_job_url: null, html_url: resumeRecordedBuild ? run!.jenkins_build_url : null,
      jenkins_build_url: resumeRecordedBuild ? run!.jenkins_build_url : null,
      jenkins_build_number: resumeRecordedBuild ? run!.jenkins_build_number : null,
      failure_summary: null, updated_at: now, manual_retry_requested: !resumeRecordedBuild, ...runConfiguration, ...clearedImage,
      // A manual retry gives Kido a fresh set of fix attempts.
      retry_count: 0, auto_rebuilt: false,
    }).eq("id", run!.id).in("status", ["needs_review", "completed"]).select("id").maybeSingle();
    if (queueError) throw new HttpError(500, "Could not queue the Jenkins verification retry.");
    if (!queued) throw new HttpError(409, "This Jenkins run changed before the retry could be queued.");
    // A manual retry restarts Kido's loop for this commit.
    const { error: updateTicketError } = await supabaseAdmin.from("tickets").update({ ci_status: "queued", ci_error: null,
      ci_run_url: resumeRecordedBuild ? run!.jenkins_build_url : null, ...AUTO_FIX_RESET })
      .eq("id", ticketId).eq("project_id", req.project!.id).eq("github_fix_commit_sha", ticket.github_fix_commit_sha).in("ci_status", rebuild ? ["passed"] : ["needs_review", "failed"]);
    if (updateTicketError) throw new HttpError(500, "The Jenkins retry was queued, but the ticket status could not be updated.");
  } else {
    // The PR advanced after Bankai recorded the original fix. Validate the
    // live PR and branch head with GitHub, then queue that exact commit so a
    // user can recover without pushing an artificial commit to trigger the
    // webhook again.
    const { error: queueError } = await supabaseAdmin.from("pipeline_runs").upsert({
      ticket_id: ticketId, project_id: req.project!.id, workflow_file: "Jenkinsfile", head_branch: ticket.github_branch_name,
      commit_sha: headSha, pull_request_number: ticket.github_pr_number, retry_count: 0, status: "queued", updated_at: now,
      manual_retry_requested: true, ...runConfiguration,
    }, { onConflict: "ticket_id,commit_sha", ignoreDuplicates: true });
    if (queueError) throw new HttpError(500, "Could not queue Jenkins verification for the latest pull request commit.");
    const { data: latestRun, error: latestRunError } = await supabaseAdmin.from("pipeline_runs").select("id,status")
      .eq("ticket_id", ticketId).eq("project_id", req.project!.id).eq("commit_sha", headSha).maybeSingle();
    if (latestRunError || !latestRun) throw new HttpError(500, "Could not confirm Jenkins verification for the latest pull request commit.");
    if (latestRun.status !== "queued") {
      if (latestRun.status === "in_progress") throw new HttpError(409, "Jenkins is already verifying the latest pull request commit.");
      const { data: requeued, error: requeueError } = await supabaseAdmin.from("pipeline_runs").update({
        status: "queued", conclusion: null, claimed_by: null, claimed_at: null, started_at: null, completed_at: null,
        jenkins_job_url: null, html_url: null, jenkins_build_url: null, jenkins_build_number: null, failure_summary: null,
        manual_retry_requested: true, updated_at: now, ...runConfiguration, ...clearedImage, retry_count: 0, auto_rebuilt: false,
      }).eq("id", latestRun.id).in("status", ["needs_review", "completed", "cancelled"]).select("id").maybeSingle();
      if (requeueError) throw new HttpError(500, "Could not requeue Jenkins verification for the latest pull request commit.");
      if (!requeued) throw new HttpError(409, "The Jenkins run changed before it could be retried.");
    }
    let updateTicketQuery = supabaseAdmin.from("tickets").update({
      github_fix_commit_sha: headSha, ci_status: "queued", ci_error: null, ci_run_url: null, ...AUTO_FIX_RESET,
    }).eq("id", ticketId).eq("project_id", req.project!.id);
    updateTicketQuery = ticket.github_fix_commit_sha
      ? updateTicketQuery.eq("github_fix_commit_sha", ticket.github_fix_commit_sha)
      : updateTicketQuery.is("github_fix_commit_sha", null);
    const { data: updatedTicket, error: updateError } = await updateTicketQuery
      .in("ci_status", rebuild ? ["passed"] : ["needs_review", "failed"]).select("id").maybeSingle();
    if (updateError) throw new HttpError(500, "The Jenkins run was queued, but the ticket status could not be updated.");
    if (!updatedTicket) throw new HttpError(409, "The ticket changed before the latest pull request commit could be queued. Refresh and retry.");
    if (ticket.github_fix_commit_sha) {
      await supabaseAdmin.from("pipeline_runs").update({ status: "cancelled", conclusion: "superseded", completed_at: now, updated_at: now })
        .eq("ticket_id", ticketId).eq("project_id", req.project!.id).neq("commit_sha", headSha).in("status", ["queued", "in_progress"]);
    }
  }
  await recordActivity(supabaseAdmin, { projectId: req.project!.id, actorId: req.user!.id, actorLabel: req.user!.email ?? "Bankai user",
    eventType: "pipeline", summary: "queued a manual Jenkins verification retry for", linkLabel: `PR #${ticket.github_pr_number}`, linkTo: "tickets" });
  res.status(202).json({ queued: true });
}
