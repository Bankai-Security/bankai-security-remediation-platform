// Decides what happens when a remediation PR fails CI, deployment or verification. Every failure goes to
// Kido unless it is transient (rebuild once), needs a human (credentials, disk), or the attempt budget is spent.
// Kido itself decides whether the repository can fix it; a wrong guess costs one attempt, not the loop.

export type PipelineStage = "ci" | "deploy" | "verify";

/** Kido attempts per remediation PR, across all three stages (pipeline_runs.retry_count). */
export const MAX_REMEDIATION_ATTEMPTS = 5;

export type FailureRoute =
  | { action: "kido" }
  | { action: "rebuild"; reason: string }
  | { action: "human"; message: string }
  | { action: "exhausted"; message: string };

const STAGE_LABEL: Record<PipelineStage, string> = { ci: "CI build", deploy: "deployment", verify: "deployment verification" };

// Jenkins or network trouble that a plain re-run usually clears. Matched on the log tail, where the cause is.
const TRANSIENT = /(agent (?:is )?offline|is offline|connection (?:refused|reset)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|503 Service Unavailable|jenkins (?:is )?(?:unavailable|restarting|shutting down)|Cannot contact .*: java\.|ChannelClosedException|RemovedNodeListener|Agent went offline|waiting for next available executor)/i;
// Causes no repository change can fix: secrets, permissions on the CI or registry side, and full disks.
const NEEDS_HUMAN: Array<[RegExp, string]> = [
  [/(HTTP\/\S+ 40[13]|\b40[13] (?:Unauthorized|Forbidden)|authentication (?:failed|required)|invalid (?:credentials|username or password)|could not find credentials|CredentialNotFoundException|credentials? .* not found|denied: requested access to the resource is denied)/i,
    "a credential or permission problem in Jenkins or the registry"],
  [/(No space left on device|ENOSPC|disk quota exceeded)/i, "the Jenkins agent running out of disk space"],
];

export function routeFailure(input: { stage: PipelineStage; log: string; attempts: number; rebuiltOnce: boolean }): FailureRoute {
  const tail = input.log.slice(-6_000);
  const label = STAGE_LABEL[input.stage];
  for (const [pattern, cause] of NEEDS_HUMAN) {
    if (pattern.test(tail)) {
      return { action: "human", message: `The ${label} failed because of ${cause}. Kido cannot fix that from the repository; fix it in Jenkins, then retry.` };
    }
  }
  if (TRANSIENT.test(tail)) {
    // Only CI can be re-queued here; a deployment re-run needs the desktop agent and its saved job.
    if (input.stage === "ci" && !input.rebuiltOnce) return { action: "rebuild", reason: `The ${label} hit a temporary Jenkins or network problem` };
    if (input.stage !== "ci") return { action: "human", message: `The ${label} hit a temporary Jenkins or network problem. Retry the deployment once Jenkins is healthy.` };
  }
  if (input.attempts >= MAX_REMEDIATION_ATTEMPTS) {
    return { action: "exhausted", message: `Kido made ${MAX_REMEDIATION_ATTEMPTS} fix attempts and the ${label} still fails. Review the latest build output and the pull request.` };
  }
  return { action: "kido" };
}

/** Evidence for a failed verification: the checks that failed, with their details. */
export function verificationEvidence(report: { checks: Array<{ name: string; passed: boolean; detail?: string }>; deploymentOutcome?: string; observedCommitSha?: string | null }): string {
  const failed = report.checks.filter((check) => !check.passed);
  return [
    "The deployment of this pull request completed, but these verification checks failed:",
    ...failed.map((check) => `- ${check.name}${check.detail ? `: ${check.detail}` : ""}`),
    report.observedCommitSha ? `Observed running commit: ${report.observedCommitSha}` : null,
  ].filter(Boolean).join("\n").slice(0, 12_000);
}

export function stageLabel(stage: PipelineStage): string {
  return STAGE_LABEL[stage];
}
