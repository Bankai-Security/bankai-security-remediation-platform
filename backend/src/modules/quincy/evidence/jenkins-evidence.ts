import { createHash } from "node:crypto";
import { logger } from "../../../lib/logger.js";
import { supabaseAdmin } from "../../../lib/supabase.js";
import { lacksDeployableImage } from "../verification/remediation-verification-state.js";

const safeText = (value: unknown): string => String(value ?? "—")
  .replace(/[\\`*_{}\[\]()#+.!|<>]/g, "\\$&")
  .replace(/[\r\n]+/g, " ")
  .slice(0, 300);

function safeLink(label: string, value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (!(url.protocol === "https:" || url.protocol === "http:") || url.username || url.password) return null;
    url.search = "";
    url.hash = "";
    return `[${safeText(label)}](${url.toString().replace(/[()\\]/g, "\\$&")})`;
  } catch { return null; }
}

function formatDate(value: unknown): string {
  if (typeof value !== "string") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function stateLabel(value: unknown): string {
  if (value === "passed") return "Passed";
  if (value === "failed") return "Failed";
  if (value === "cancelled") return "Cancelled";
  if (value === "needs_review") return "Needs review";
  if (value === "running") return "Running";
  if (value === "queued") return "Queued";
  return "Not configured";
}

type EvidenceTicket = { key?: unknown; severity?: unknown; title?: unknown; ci_status?: string | null };
// Loosely typed: the pipeline_runs row as selected by publishJenkinsEvidence.
type EvidenceRun = Record<string, any>;

function duration(start: unknown, end: unknown): string | null {
  if (typeof start !== "string" || typeof end !== "string") return null;
  const seconds = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function stateIcon(value: unknown): string {
  if (value === "passed") return "✅";
  if (value === "failed" || value === "cancelled") return "❌";
  if (value === "needs_review") return "⚠️";
  if (value === "running" || value === "queued") return "⏳";
  return "⚪";
}

const shortSha = (value: unknown) => typeof value === "string" && value ? `\`${safeText(value.slice(0, 7))}\`` : "—";
const cell = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(" · ") || "—";

/**
 * Terminal outcomes short of full verification. "limited": the matching image is deployed and answering, but the app
 * lacks some of /version, /ready, /smoke. "ciOnly": CI passed but built no image (no root Dockerfile yet, or the Bankai
 * setup PR is unmerged), so nothing will deploy; the run is complete rather than waiting.
 */
export function evidenceOutcome(ticket: EvidenceTicket, latest: EvidenceRun): { limited: boolean; ciOnly: boolean; missingCoverage: string[] } {
  const digestsMatch = !!latest.artifact_digest && latest.verification_artifact_digest === latest.artifact_digest;
  const limited = ticket.ci_status === "passed" && latest.deployment_status === "passed" && latest.verification_status === "passed"
    && latest.verification_report?.verificationState === "limited" && digestsMatch;
  const missingCoverage = limited && Array.isArray(latest.verification_report?.missingCoverage)
    ? (latest.verification_report.missingCoverage as unknown[]).filter((item): item is string => typeof item === "string").slice(0, 3) : [];
  const ciOnly = ticket.ci_status === "passed" && latest.conclusion === "passed" && latest.deployment_status == null
    && lacksDeployableImage({ automation_version: latest.automation_version, artifact_digest: latest.artifact_digest,
      artifact_manifest_digest: latest.artifact_manifest_digest, artifact_uri: latest.artifact_uri });
  return { limited, ciOnly, missingCoverage };
}

/** The evidence summary shared by the GitHub check, the PR comment and the Jira comment. */
export function buildEvidenceMarkdown(ticket: EvidenceTicket, latest: EvidenceRun, retryCount: number): string {
  const ciLink = safeLink(latest.jenkins_build_number ? `Jenkins build #${latest.jenkins_build_number}` : "Jenkins build", latest.jenkins_build_url ?? latest.html_url);
  const deploymentLink = safeLink(latest.deployment_build_number ? `Deployment #${latest.deployment_build_number}` : "Deployment job", latest.deployment_build_url ?? latest.deployment_job_url);
  const targetLink = safeLink("Open target", latest.deployment_target_url);
  const verificationChecks = Array.isArray(latest.verification_report?.checks) ? latest.verification_report.checks as Array<{ name?: string; passed?: boolean }> : [];
  const outcome = evidenceOutcome(ticket, latest);
  const exemptChecks = new Set(outcome.missingCoverage.map((path) => ({ "/version": "version-matches", "/ready": "health-endpoint", "/smoke": "smoke" })[path]));
  const failedCheckNames = verificationChecks.filter((check) => check.passed === false && !exemptChecks.has(check.name)).map((check) => safeText(check.name)).slice(0, 5);
  const verificationDeploymentOutcome = latest.verification_report?.deploymentOutcome;
  const healthCheckFailed = latest.verification_status === "failed" && verificationDeploymentOutcome !== "failed";
  const manualAction = outcome.ciOnly
    ? "Merge the Bankai setup pull request (or add a root Dockerfile) to enable deployment verification. Until then, review the diff and CI result and merge manually if satisfied."
    : outcome.limited
      ? "Review the pull request diff and checks, then merge manually if satisfied. Add the missing endpoints to get full verification."
    : ticket.ci_status !== "passed"
    ? "Review the Jenkins result and pull request changes before deciding what to do next."
    : latest.deployment_status === "running" || latest.deployment_status === "queued"
      ? "Wait for deployment to finish, then review the pull request."
      : latest.deployment_status === "failed" || latest.deployment_status === "needs_review" || latest.verification_status === "failed" || latest.verification_status === "needs_review"
        ? "Review the deployment result and pull request changes; resolve any issue before merging."
        : latest.deployment_status !== "passed" || latest.verification_status !== "passed"
          ? "Complete deployment and verification for this commit before merging."
          : latest.verification_commit_sha !== latest.commit_sha
            ? "The deployed revision does not match this commit. Resolve verification before merging."
            : !latest.artifact_digest || latest.verification_artifact_digest !== latest.artifact_digest
              ? "Confirm the deployed artifact digest before merging."
              : "Review the pull request diff and checks, then merge manually if satisfied.";

  const states = [ticket.ci_status, latest.deployment_status, latest.verification_status];
  const digestsMatch = !!latest.artifact_digest && latest.verification_artifact_digest === latest.artifact_digest;
  const verified = states.every((state) => state === "passed") && digestsMatch && latest.verification_commit_sha === latest.commit_sha;
  const headline = outcome.limited ? "✅ Verified (limited): ready for your review"
    : outcome.ciOnly ? "✅ CI passed: deployment not verified"
    : verified ? "✅ Verified: ready for your review"
    : states.some((state) => state === "failed" || state === "cancelled") ? "❌ Needs attention"
      : states.includes("needs_review") ? "⚠️ Needs review"
        : "⏳ Verification in progress";
  const summary = outcome.limited
    ? `Commit ${shortSha(latest.commit_sha)} passed CI and was deployed to **${safeText(latest.verification_environment ?? "the verification environment")}**. The app is deployed and responding, and the running artifact matches the build, but it has no ${outcome.missingCoverage.map(safeText).join(", ")} endpoint${outcome.missingCoverage.length === 1 ? "" : "s"}, so those checks were skipped.`
    : outcome.ciOnly
      ? `Commit ${shortSha(latest.commit_sha)} passed CI. CI built no container image because the repository has no root Dockerfile on this branch, so Bankai did not deploy or verify it.`
    : verified
    ? `Commit ${shortSha(latest.commit_sha)} passed CI, was deployed to **${safeText(latest.verification_environment ?? "the verification environment")}**, and the running artifact matches the build.`
    : `Bankai is tracking commit ${shortSha(latest.commit_sha)} through CI, deployment and verification.`;

  const ciDuration = duration(latest.started_at, latest.completed_at);
  const deploymentDuration = duration(latest.deployment_started_at, latest.deployment_completed_at);
  const verificationReport = latest.verification_build_url ? safeLink("Report", latest.verification_build_url) : null;
  const digestNote = !latest.verification_artifact_digest ? "not observed" : digestsMatch ? "matches the build" : "**does not match the build**";

  return [
    `## ${headline}`,
    "",
    `**${safeText(ticket.key)}** · ${safeText(ticket.severity)} · ${safeText(ticket.title)}`,
    "",
    summary,
    "",
    "| Stage | Result | Details |",
    "| --- | --- | --- |",
    `| CI | ${stateIcon(ticket.ci_status)} ${stateLabel(ticket.ci_status)} | ${cell(ciLink, ciDuration)} |`,
    `| Deployment | ${stateIcon(healthCheckFailed ? "passed" : latest.deployment_status)} ${healthCheckFailed ? "Deployed · Health check failed" : stateLabel(latest.deployment_status)} | ${cell(deploymentLink, deploymentDuration, targetLink)} |`,
    `| Verification | ${stateIcon(latest.verification_status)} ${outcome.limited ? "Passed (limited)" : stateLabel(latest.verification_status)} | ${cell(latest.verification_environment && safeText(latest.verification_environment), latest.verification_commit_sha && `commit ${shortSha(latest.verification_commit_sha)}`, verificationReport)} |`,
    "",
    ...(failedCheckNames.length ? [`**Failed checks:** ${failedCheckNames.join(", ")}`, ""] : []),
    `**Next step:** ${manualAction}`,
    "",
    "<details><summary>Run details</summary>",
    "",
    `- **Commit:** \`${safeText(latest.commit_sha)}\``,
    `- **Artifact digest:** \`${safeText(latest.artifact_digest)}\``,
    `- **Observed deployed digest:** \`${safeText(latest.verification_artifact_digest)}\` (${digestNote})`,
    `- **Build:** ${formatDate(latest.started_at)} → ${formatDate(latest.completed_at)}`,
    `- **Deployment:** ${formatDate(latest.deployment_started_at)} → ${formatDate(latest.deployment_completed_at)}`,
    `- **AI remediation retries:** ${retryCount}`,
    "",
    "</details>",
    "",
    "_Bankai never merges pull requests. Review and merge stay under your control._",
  ].join("\n");
}

/** Publish one short, secret-free evidence comment and keep it current across retries and CD updates. */
export async function publishJenkinsEvidence(projectId: string, ticketId: string): Promise<void> {
  try {
    const {data:ticket,error:ticketError} = await supabaseAdmin.from("tickets")
      .select("key,title,severity,github_pr_number,github_pr_state,github_fix_commit_sha,ci_status,jira_issue_key")
      .eq("id",ticketId).eq("project_id",projectId).maybeSingle();
    if (ticketError) throw ticketError;
    if (!ticket || !ticket.github_pr_number || ticket.github_pr_state !== "open") return;

    const { data: runs, error: runsError } = await supabaseAdmin.from("pipeline_runs")
      .select("id,artifact_digest,artifact_uri,verification_artifact_digest,created_at,started_at,completed_at,commit_sha,conclusion,jenkins_build_url,html_url,jenkins_build_number,retry_count,deployment_status,deployment_job_url,deployment_build_url,deployment_build_number,deployment_target_url,deployment_started_at,deployment_completed_at,verification_status,verification_environment,verification_commit_sha,verification_build_url,verification_report,automation_version,artifact_manifest_digest")
      .eq("ticket_id", ticketId).eq("project_id", projectId).order("created_at", { ascending: false }).limit(10);
    if (runsError) throw runsError;
    // Evidence for an earlier revision cannot make the current ticket ready.
    const latest = runs?.find((run) => run.commit_sha === ticket.github_fix_commit_sha);
    if (!latest || !["passed", "failed", "cancelled", "needs_review"].includes(ticket.ci_status ?? "")) return;

    const retryCount = Math.max(0, ...((runs ?? []).map((run) => Number.isInteger(run.retry_count) ? run.retry_count : 0)));
    const markdown = buildEvidenceMarkdown(ticket, latest, retryCount);
    const states = [latest.conclusion,latest.deployment_status,latest.verification_status];
    const verified = states.every(state => state === "passed") && !!latest.artifact_digest
      && latest.verification_artifact_digest === latest.artifact_digest && latest.verification_commit_sha === latest.commit_sha;
    const outcome = evidenceOutcome(ticket, latest);
    const conclusion = states.includes("failed") ? "failure" : states.includes("needs_review") ? "action_required"
      : verified || outcome.limited || outcome.ciOnly ? "success" : "pending";
    const payload = {ticketId,pr:ticket.github_pr_number,sha:latest.commit_sha,markdown,conclusion,issueKey:ticket.jira_issue_key};
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    for (const destination of ticket.jira_issue_key ? ["github","jira"] : ["github"]) {
      const {error} = await supabaseAdmin.rpc("enqueue_pipeline_evidence", {p_run:latest.id,p_project:projectId,p_destination:destination,p_payload:payload,p_hash:hash});
      if (error) throw error;
    }
  } catch (error) {
    logger.warn({ err: error, projectId, ticketId }, "Could not publish Jenkins evidence to the pull request");
  }
}
