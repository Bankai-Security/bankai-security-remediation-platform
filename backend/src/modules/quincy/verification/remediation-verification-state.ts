import { pipelineReadiness } from "./pipeline-readiness.js";

/** Per-ticket, per-head-SHA verification states from docs/remediation-verification-states.md. */
export type VerificationState = "queued" | "ci_running" | "ci_failed" | "ci_passed" | "deploying" | "deploy_failed" | "deployed"
  | "verifying" | "verify_failed" | "limited" | "verified" | "evidence_publishing" | "ready" | "infra_error" | "timed_out"
  | "superseded" | "not_configured" | "skipped";

const LABELS: Record<VerificationState, string> = {
  queued:"Waiting for Jenkins", ci_running:"CI running", ci_failed:"CI failed", ci_passed:"CI passed", deploying:"Deploying",
  deploy_failed:"Deployment failed", deployed:"Deployed", verifying:"Checking the running app", verify_failed:"Verification failed",
  limited:"Limited verification", verified:"Verified", evidence_publishing:"Evidence pending", ready:"Ready for manual merge",
  infra_error:"Infrastructure error", timed_out:"Timed out", superseded:"Superseded by a newer revision",
  not_configured:"Verification setup incomplete", skipped:"Verification skipped",
};

/** How long a non-terminal state may last, measured from the persisted timestamp that started it. */
export const STATE_DEADLINE_MINUTES = {queued:30, ci_running:60, ci_passed:15, deploying:30, deployed:15, verifying:30, evidence_publishing:60} as const;
type TimedState = keyof typeof STATE_DEADLINE_MINUTES;

export interface StateRun {
  commit_sha: string; status: string | null; conclusion: string | null;
  created_at: string | null; claimed_at: string | null; completed_at: string | null;
  deployment_status: string | null; deployment_started_at: string | null; deployment_completed_at: string | null;
  verification_status: string | null; verification_started_at: string | null; verification_completed_at: string | null;
  verification_report: Record<string, unknown> | null;
  artifact_digest: string | null; artifact_manifest_digest: string | null;
  verification_commit_sha: string | null; verification_artifact_digest: string | null;
  artifact_uri: string | null; automation_version: number | null;
  /** Why the run was sent for review: Kido's reason, or the Jenkins problem Bankai recorded. */
  failure_summary?: string | null;
}

export interface StateInput {
  now: Date;
  /** Live PR read at decision time. null means GitHub could not be read. */
  pr: { open: boolean; headSha: string | null; fromFork: boolean } | null;
  /** The run recorded for this ticket and the live head SHA, if any. */
  run: StateRun | null;
  deploymentConfigured: boolean;
  verificationConfigured: boolean;
  githubEvidence: string | null;
  jiraRequired: boolean;
  jiraEvidence: string | null;
}

export interface StateResult {
  state: VerificationState; label: string; reason: string; terminal: boolean;
  deadlineAt: string | null; nextAction?: string;
}

function result(state: VerificationState, reason: string, extra: Partial<StateResult> = {}): StateResult {
  return {state, label:LABELS[state], reason, terminal:true, deadlineAt:null, ...extra};
}

type ImageFields = Pick<StateRun, "automation_version" | "artifact_digest" | "artifact_manifest_digest" | "artifact_uri">;

/** Bankai Desktop only deploys runs that recorded artifact provenance (see claim_jenkins_followup). */
export function lacksDeployableImage(run: ImageFields): boolean {
  return run.automation_version !== 1 || !run.artifact_digest || !run.artifact_manifest_digest || !run.artifact_uri;
}

/** A passing run with no image can never be deployed, so its CI may be rebuilt even though deployment is enabled. */
export function canRebuildWithoutImage(deploymentEnabled: boolean, ciStatus: string | null,
  run: (ImageFields & Pick<StateRun, "status" | "conclusion" | "deployment_status">) | null): boolean {
  return deploymentEnabled && ciStatus === "passed" && !!run && run.status === "completed" && run.conclusion === "passed"
    && run.deployment_status == null && lacksDeployableImage(run);
}

export function deriveVerificationState(input: StateInput): StateResult {
  const {pr, run, now} = input;
  if (!pr) return result("infra_error", "Could not confirm the current PR revision", {nextAction:"Check the GitHub connection for this project."});
  if (pr.fromFork) return result("skipped", "Untrusted fork pull request: Bankai never deploys it with verification credentials");
  if (!pr.open) return result("skipped", "Pull request is closed");
  if (!run) return input.deploymentConfigured
    ? result("queued", "Waiting for Jenkins to record this revision", {terminal:false})
    : result("not_configured", "Deployment verification is not configured", {nextAction:"Finish Jenkins deployment setup for this project."});
  if (!pr.headSha || pr.headSha.toLowerCase() !== run.commit_sha.toLowerCase()) return result("superseded", "A newer commit was pushed to the pull request");

  const timed = (state: TimedState, startedAt: string | null, reason: string): StateResult => {
    const start = Date.parse(startedAt ?? run.created_at ?? "");
    if (!Number.isFinite(start)) return result(state, reason, {terminal:false});
    const deadline = new Date(start + STATE_DEADLINE_MINUTES[state] * 60_000);
    if (now > deadline) return result("timed_out", `The ${state} deadline expired at ${deadline.toISOString()}`, {deadlineAt:deadline.toISOString(),
      nextAction:"Check that Jenkins and Bankai Desktop are online. Bankai reconciles the build before retrying."});
    return result(state, reason, {terminal:false, deadlineAt:deadline.toISOString()});
  };
  const report = run.verification_report ?? {};
  const infra = report.failureClass === "infrastructure" ? result("infra_error", String(report.failureSummary ?? "The verification agent failed"),
    typeof report.nextAction === "string" ? {nextAction:report.nextAction} : {}) : null;

  if (run.status === "queued") return timed("queued", run.created_at, "Waiting for Jenkins");
  if (run.status === "running" || run.status === "in_progress") return timed("ci_running", run.claimed_at, "CI running");
  if (run.status === "needs_review" || run.conclusion === "needs_review") return result("infra_error",
    run.failure_summary?.trim() || "Jenkins could not finish this build", {nextAction:"Review the reason and the build output, then retry."});
  if (run.status === "cancelled") return run.conclusion === "superseded"
    ? result("superseded", "A newer commit was pushed to the pull request") : result("skipped", "The run was cancelled");
  if (run.conclusion !== "passed") return result("ci_failed", "CI failed");

  // Configuration gates only work that has not started. Recorded evidence is judged on its own, even if settings change later.
  switch (run.deployment_status) {
    case null:
      if (!input.deploymentConfigured) return result("not_configured", "Deployment verification is not configured", {nextAction:"Finish Jenkins deployment setup for this project."});
      // Bankai Desktop only claims runs whose CI recorded artifact provenance (claim_jenkins_followup); say so instead of waiting forever.
      if (lacksDeployableImage(run))
        return result("not_configured", "This CI run recorded no built image, so Bankai cannot deploy it",
          {nextAction:"Retry CI to build an image. The repository needs a Dockerfile, and its Jenkinsfile needs Bankai's image publish stage."});
      return timed("ci_passed", run.completed_at, "CI passed. Waiting for deployment");
    case "running": return timed("deploying", run.deployment_started_at, "Deploying");
    case "passed": break;
    case "needs_review": return infra ?? result("infra_error", "Deployment could not complete", {nextAction:"Check the verification agent, then retry deployment."});
    default: return infra ?? result("deploy_failed", "Deployment failed");
  }

  if (report.verificationState === "limited") return result("limited", "Limited verification. Missing coverage: "
    + (Array.isArray(report.missingCoverage) ? report.missingCoverage.join(", ") : "unknown"));
  switch (run.verification_status) {
    case null: return input.verificationConfigured ? timed("deployed", run.deployment_completed_at, "Deployed. Waiting for verification")
      : result("not_configured", "Post-deployment verification is disabled", {nextAction:"Enable verification in Jenkins deployment setup."});
    case "running": return timed("verifying", run.verification_started_at, "Checking the running app");
    case "passed": break;
    default: return infra ?? result("verify_failed", String(report.failureSummary ?? "Verification failed"));
  }

  const readiness = pipelineReadiness({currentSha:pr.headSha, runSha:run.commit_sha, prOpen:pr.open, ci:run.conclusion,
    deployment:run.deployment_status, verification:run.verification_status, artifactDigest:run.artifact_digest,
    observedDigest:run.verification_artifact_digest, observedSha:run.verification_commit_sha, githubEvidence:input.githubEvidence,
    jiraRequired:input.jiraRequired, jiraEvidence:input.jiraEvidence, artifactProvenance:run.artifact_manifest_digest});
  if (readiness.ready) return result("ready", readiness.reason);
  if (readiness.reason.includes("evidence pending")) return timed("evidence_publishing", run.verification_completed_at, readiness.reason);
  return result("verify_failed", readiness.reason);
}

export interface RecheckEvidence { status: string; commitSha?: string | null; findingId?: string | null }

/** "passed" only for a check linked to the original finding that ran on this exact revision. */
export function vulnerabilityRecheck(sha: string, evidence: RecheckEvidence | null): "passed" | "failed" | "pending" | "untested" {
  if (!evidence?.findingId || evidence.commitSha?.toLowerCase() !== sha.toLowerCase()) return "untested";
  return evidence.status === "passed" || evidence.status === "failed" || evidence.status === "pending" ? evidence.status : "untested";
}

/**
 * The device holding the run's claim owns its verification report. claim_jenkins_followup moves the claim to another
 * Desktop only after the previous holder's lease lapses, so a restarted Desktop can finish the run. The deployment must
 * have been started with verification (verification_device_id set).
 */
export function ownsDeploymentVerification(run: {claimed_by: string | null; verification_device_id: string | null}, deviceId: string): boolean {
  return run.verification_device_id != null && run.claimed_by === deviceId;
}
