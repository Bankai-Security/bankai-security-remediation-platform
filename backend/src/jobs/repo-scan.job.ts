import type { Job } from "bullmq";
import { recordActivity } from "../lib/activity.js";
import { loadGithubCreds } from "../modules/integrations/github/credentials.js";
import { GithubApiError } from "../modules/integrations/github/github.js";
import { logger } from "../lib/logger.js";
import { publishPullRequestScanEvidence } from "../modules/schrift/reporting/pr-scan-evidence.js";
import { absenceIsEvidence, couldNotReach, npmLockfileWasRead, semgrepRuleExists } from "../modules/schrift/index.js";
import { recordFindingRecheck } from "../modules/quincy/index.js";
import type { RepoScanJobData } from "../lib/queue.js";
import { runFullRepoScan, runPullRequestRepoScan, type RepoScanResult } from "../modules/orchestration/repo-scan.js";
import type { SlaPolicyDays } from "../modules/findings/sla.js";
import { supabaseAdmin } from "../lib/supabase.js";

interface ScanProjectRow {
  sla_critical_days: number;
  sla_high_days: number;
  sla_medium_days: number;
  sla_low_days: number;
  github_repo: string | null;
  github_token_enc: string | null;
  github_default_branch: string | null;
  github_connected_at: string | null;
}

// The BullMQ processor for the "repo-scan" queue. Runs with no user
// session — supabaseAdmin (service-role) is the only option here, which is
// why every query below is manually scoped to project_id: there's no RLS
// safety net doing that for us the way there is in every HTTP controller.
export async function processRepoScanJob(job: Job<RepoScanJobData>): Promise<void> {
  const { scanId, projectId, headSha } = job.data;
  const supabase = supabaseAdmin;

  // Guards against BullMQ's stalled-job redelivery (e.g. the worker process
  // restarting mid-scan, which happens routinely in dev under `tsx watch`):
  // a scan only ever starts out "Queued", so a second delivery of the same
  // job lands here with status already "Processing" (the first run is still
  // in flight, or died without updating it) or "Done"/"Failed" (the first
  // run already finished). Re-running runFullRepoScan in any of those cases
  // would call the AI scanner a second time over unchanged code — since its
  // output isn't deterministic, a finding the first pass flagged can simply
  // go undetected on the second, and getting treated as "resolved" would
  // auto-close its ticket (and push Done to Jira) even though nothing about
  // the underlying code, or its remediation PR, actually changed.
  const { data: existingScan } = await supabase.from("scans").select("status").eq("id", scanId).maybeSingle();
  if (existingScan && existingScan.status !== "Queued") {
    logger.warn({ scanId, projectId, status: existingScan.status }, "Skipping redelivered repo-scan job — already processed");
    return;
  }

  await supabase.from("scans").update({ status: "Processing", bullmq_job_id: job.id ?? null }).eq("id", scanId);

  try {
    const { data: projectRow, error: projectError } = await supabase
      .from("projects")
      .select("sla_critical_days, sla_high_days, sla_medium_days, sla_low_days, github_repo, github_token_enc, github_default_branch, github_connected_at")
      .eq("id", projectId)
      .single();

    if (projectError || !projectRow) {
      throw new Error("Project not found.");
    }
    const project = projectRow as ScanProjectRow;

    const github = await loadGithubCreds(supabase, projectId);
    if (!github) {
      // Covers the case where GitHub was disconnected after this scan was
      // queued but before the worker picked it up — a real, expected race,
      // not a bug, so it fails this scan cleanly rather than throwing raw.
      throw new Error("GitHub was disconnected before this scan could run.");
    }

    const slaPolicyDays: SlaPolicyDays = {
      Critical: project.sla_critical_days,
      High: project.sla_high_days,
      Medium: project.sla_medium_days,
      Low: project.sla_low_days,
    };

    const { data: projectServices } = await supabase.from("project_services").select("name").eq("project_id", projectId);
    const defaultService = projectServices?.length === 1 ? (projectServices[0]?.name ?? null) : null;

    const scanType = job.data.scanType ?? "baseline";
    if (scanType === "pull_request" && !headSha) throw new Error("Pull request scan is missing its pinned head commit SHA.");
    const result = scanType === "pull_request"
      ? await runPullRequestRepoScan({ supabase, projectId, scanId, github: { creds: { ...github.creds, ...(job.data.headRepo ? { repo: job.data.headRepo } : {}) } }, headSha: headSha! })
      : await runFullRepoScan({
      supabase,
      projectId,
      scanId,
      github,
      slaPolicyDays,
      defaultService,
      ...(headSha ? { headSha } : {}),
    });

    const baselineCounts = "counts" in result ? (result as RepoScanResult).counts : null;
    const resultCounts = baselineCounts ? {
      new_delta_count: baselineCounts.newDelta,
      changed_count: baselineCounts.changed,
      in_progress_count: baselineCounts.inProgress,
      // Kept in the legacy database column until the next schema cleanup.
      resolved_count: baselineCounts.notDetected,
    } : { new_delta_count: 0, changed_count: 0, in_progress_count: 0, resolved_count: 0 };
    const { error: updateError } = await supabase
      .from("scans")
      .update({
        status: "Done",
        commit_sha: result.commitSha,
        row_count: result.filesScanned,
        finding_count: result.findingCount,
        ...resultCounts,
        scanner_runs: result.scanners,
        scan_complete: true,
      })
      .eq("id", scanId);
    if (updateError) {
      throw new Error("Scan finished but the result could not be saved.");
    }

    if (scanType === "pull_request") {
      const scan = "scan" in result ? result.scan : null;
      const recheck = scan && job.data.pullRequestNumber
        ? await recordFindingRecheck({
            projectId, pullRequestNumber: job.data.pullRequestNumber, baseSha: job.data.baseSha ?? null, headSha: headSha!, creds: github.creds, scan,
            absenceIsEvidence: (finding) => absenceIsEvidence(scan.partialPythonAudits, finding) && npmLockfileWasRead(scan.unreadNpmLockfiles, finding) && semgrepRuleExists(finding) && !couldNotReach(scan, finding),
          })
        : null;
      await publishPullRequestScanEvidence(projectId, scanId, recheck);
    }

    await supabase.from("projects").update({ status: "active" }).eq("id", projectId).eq("status", "not_connected");

    await recordActivity(supabase, {
      projectId,
      actorId: null,
      actorLabel: "AI Scan",
      eventType: "triage",
      summary: scanType === "pull_request" ? "completed a pull request scan of" : "completed an AI scan of",
      linkLabel: github.creds.repo,
      linkTo: "intake",
      meta: baselineCounts ? `${result.findingCount} findings · ${baselineCounts.newDelta} new · ${baselineCounts.changed} changed · ${baselineCounts.notDetected} not detected` : `PR #${job.data.pullRequestNumber ?? "?"} · commit ${result.commitSha} · ${result.findingCount} findings (not added to triage)`,
    });
  } catch (err) {
    const message = err instanceof GithubApiError ? err.message : err instanceof Error ? err.message : "AI repo scan failed.";
    logger.error({ err, projectId, scanId }, "AI repo scan job failed");
    await supabase.from("scans").update({ status: "Failed", error_message: message }).eq("id", scanId);
    if (job.data.scanType === "pull_request") await publishPullRequestScanEvidence(projectId, scanId);
    // Rethrow so BullMQ records/retries the failure — the scans row above
    // is the user-facing state, this is for operational visibility.
    throw err;
  }
}
