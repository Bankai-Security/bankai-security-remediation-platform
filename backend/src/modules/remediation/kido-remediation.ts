// Turns a Kido run into something Bankai can commit: validates the change set against the exact
// commit Kido cloned, maps outcomes to ticket messages, builds PR text, and opens the separate
// "Bankai setup" pull request when Kido proposes a CI pipeline change it may not make itself.
import { randomUUID } from "node:crypto";
import { isSafePatchPath } from "./gemini-fix.js";
import {
  commitFileToBranch,
  createBranch,
  createPullRequest,
  deleteBranch,
  findOpenPullRequestByBranchPrefix,
  getBlob,
  getBranchHeadSha,
  getTree,
  type GitTreeEntry,
  type GithubCredentials,
  type TreeContentEntry,
} from "../integrations/github/github.js";
import { validateJenkinsfile } from "../integrations/jenkins/jenkinsfile-generator.js";
import type { KidoEscalation, KidoRunOutcome, KidoTaskType } from "../integrations/kido/kido.js";

export const KIDO_SETUP_BRANCH_PREFIXES = ["bankai/setup-", "bankai/jenkinsfile-"];
const MAX_CHANGED_FILES = 40;
const MAX_FILE_BYTES = 1_000_000;

// Kido's remediation policy already refuses to edit these; Bankai checks again before committing.
const PIPELINE_PATH = /(^|\/)Jenkinsfile[^/]*$|^\.github\/workflows\/|^\.gitlab-ci\.yml$|^azure-pipelines\.yml$|^\.circleci\/|^bitbucket-pipelines\.yml$/i;

export interface KidoGoalFinding {
  title: string;
  severity?: string | null;
  cwe?: string | null;
  externalId?: string | null;
  filePath: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  cves?: string | null;
  affectedPackages?: string | null;
  currentVersions?: string | null;
  fixedVersions?: string | null;
  remediationGuidance?: string | null;
}

function findingLines(finding: KidoGoalFinding): string[] {
  const location = finding.lineStart != null
    ? ` (line ${finding.lineStart}${finding.lineEnd && finding.lineEnd !== finding.lineStart ? `-${finding.lineEnd}` : ""})`
    : "";
  return [
    `Finding: ${finding.title}`,
    finding.severity ? `Severity: ${finding.severity}` : null,
    finding.cwe ? `CWE: ${finding.cwe}` : null,
    finding.externalId ? `Rule: ${finding.externalId}` : null,
    `Location: ${finding.filePath}${location}`,
    finding.cves ? `CVEs: ${finding.cves}` : null,
    finding.affectedPackages ? `Affected packages: ${finding.affectedPackages}` : null,
    finding.currentVersions ? `Current versions: ${finding.currentVersions}` : null,
    finding.fixedVersions ? `Scanner-reported fixed versions: ${finding.fixedVersions}` : null,
    finding.remediationGuidance ? `Guidance: ${finding.remediationGuidance.slice(0, 2_000)}` : null,
  ].filter((line): line is string => Boolean(line));
}

// Scanners that report a flaw in the project's own code, not in a dependency or a leaked secret.
const CODE_SCANNERS = new Set(["semgrep", "bandit", "codeql", "gosec", "brakeman", "sonarqube", "snyk-code", "checkmarx", "fortify", "veracode", "eslint-security", "spotbugs", "find-sec-bugs"]);
const DEPENDENCY_SCANNERS = new Set(["npm-audit", "pip-audit", "osv", "trivy", "dependabot", "snyk", "grype", "owasp-dependency-check", "gitleaks", "trufflehog"]);
const MANIFEST_OR_LOCKFILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|Pipfile(\.lock)?|pyproject\.toml|poetry\.lock|uv\.lock|pom\.xml|build\.gradle(\.kts)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|[^/]*\.csproj|Dockerfile)$/i;

/**
 * Kido's `security_fix` workflow (reproduce, localize from the advisory, bypass checks) is for a vulnerability
 * in the project's own code. Dependency upgrades, leaked secrets and CI/deploy repairs stay `remediation`.
 */
export function kidoTaskTypeFor(finding: { findingType?: string | null; filePath?: string | null; cwe?: string | null; affectedPackages?: string | null }): KidoTaskType {
  const scanner = finding.findingType?.trim().toLowerCase().replace(/[\s_]+/g, "-") ?? "";
  if (DEPENDENCY_SCANNERS.has(scanner)) return "remediation";
  if (CODE_SCANNERS.has(scanner)) return "security_fix";
  // Imported findings: a CWE in a source file with no package attached is a code flaw.
  if (finding.affectedPackages?.trim() || (finding.filePath && MANIFEST_OR_LOCKFILE.test(finding.filePath))) return "remediation";
  return finding.cwe?.trim() && finding.filePath?.trim() ? "security_fix" : "remediation";
}

export function buildKidoFixGoal(finding: KidoGoalFinding): string {
  return [
    "Remediate this security finding with the smallest safe change that keeps the build and tests passing.",
    ...findingLines(finding),
    "Fix the root cause rather than suppressing the scanner. For dependency findings, verify the target version with the lookup tools and prefer the lowest fixed version on the current major line; handle transitive dependencies with the ecosystem's override mechanism. Update related tests when behaviour intentionally changes, but never skip, delete or weaken tests. If the CI pipeline itself must change, propose it with propose_pipeline_change instead of editing it.",
  ].join("\n");
}

export function buildKidoRetryGoal(finding: KidoGoalFinding, pullRequestNumber: number, retryCount: number, stage: "ci" | "deploy" | "verify" = "ci"): string {
  const situation = {
    ci: `Pull request #${pullRequestNumber} remediates the security finding below, but its CI build failed (automatic fix attempt ${retryCount}). The failing build output is in the evidence.`,
    deploy: `Pull request #${pullRequestNumber} remediates the security finding below. Its CI build passed, but deploying it failed (automatic fix attempt ${retryCount}). The deployment output is in the evidence.`,
    verify: `Pull request #${pullRequestNumber} remediates the security finding below. It built and deployed, but the deployed application failed its verification checks (automatic fix attempt ${retryCount}). The failed checks are in the evidence.`,
  }[stage];
  const task = {
    ci: "Make the build pass.",
    deploy: "Make the deployment succeed by fixing the cause in the repository: the application, its Dockerfile, its start command or its runtime configuration.",
    verify: "Make the deployed application pass its checks, for example a health, readiness, version or smoke endpoint that errors or is missing.",
  }[stage];
  return [
    situation,
    ...findingLines(finding),
    `${task} Keep the security fix in place. Do not revert the fix, and do not skip, delete or weaken tests. Dockerfiles, build scripts and application configuration are ordinary repository files: edit them directly. Only a CI pipeline definition (a Jenkinsfile or CI workflow file) must be proposed with propose_pipeline_change instead of edited. If nothing in the repository can fix the failure (for example a Jenkins agent, credential or infrastructure problem), make no change and explain the cause in your summary.`,
  ].join("\n");
}

export type KidoChangeCheck = { ok: true; files: TreeContentEntry[] } | { ok: false; reason: string };

/**
 * Accepts Kido's change set only if it applies to exactly the commit Bankai pinned: Kido must have
 * cloned `baseSha`, every modified or deleted file must still be the blob Kido started from, created
 * files must be new, and no path may be unsafe or a CI pipeline file.
 */
export function checkKidoChanges(outcome: KidoRunOutcome, baseSha: string, tree: GitTreeEntry[]): KidoChangeCheck {
  if (outcome.headSha !== baseSha) {
    return { ok: false, reason: `Kido worked on commit ${outcome.headSha?.slice(0, 8) ?? "unknown"}, not ${baseSha.slice(0, 8)}.` };
  }
  const changes = outcome.result.changed_files;
  if (changes.length === 0) return { ok: false, reason: "Kido made no file changes." };
  if (changes.length > MAX_CHANGED_FILES) return { ok: false, reason: `Kido changed ${changes.length} files; the limit is ${MAX_CHANGED_FILES}.` };
  const blobs = new Map(tree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.sha]));
  const seen = new Set<string>();
  const files: TreeContentEntry[] = [];
  for (const change of changes) {
    const path = change.path;
    if (!isSafePatchPath(path)) return { ok: false, reason: `Kido returned an unsafe path: ${JSON.stringify(path).slice(0, 120)}.` };
    if (PIPELINE_PATH.test(path)) return { ok: false, reason: `Kido edited the CI pipeline file ${path}, which must go through a setup pull request.` };
    if (seen.has(path)) return { ok: false, reason: `Kido returned ${path} more than once.` };
    seen.add(path);
    const current = blobs.get(path);
    if (change.op === "create") {
      if (current) return { ok: false, reason: `${path} already exists at ${baseSha.slice(0, 8)}, so Kido cannot create it.` };
    } else if (!current || current !== change.before_sha) {
      return { ok: false, reason: `${path} differs from the version Kido read; no changes were committed.` };
    }
    if (change.op === "delete") {
      files.push({ path, content: "", delete: true });
      continue;
    }
    if (typeof change.content !== "string") return { ok: false, reason: `Kido returned no content for ${path}.` };
    if (Buffer.byteLength(change.content, "utf8") > MAX_FILE_BYTES) return { ok: false, reason: `${path} is larger than ${MAX_FILE_BYTES} bytes.` };
    files.push({ path, content: change.content });
  }
  return { ok: true, files };
}

/** What Bankai should do with a finished run. */
export type KidoDecision =
  | { action: "commit"; lowConfidence: boolean }
  | { action: "escalate_only" }
  | { action: "stop"; message: string };

export function decideKidoOutcome(outcome: KidoRunOutcome): KidoDecision {
  const { result } = outcome;
  const summary = result.summary?.trim() ? ` Kido's summary: ${result.summary.trim().slice(0, 1200)}` : "";
  switch (result.status) {
    case "completed":
      if (result.changed_files.length === 0) return result.escalation ? { action: "escalate_only" } : { action: "stop", message: `Kido finished without changing any files.${summary}` };
      // Self-review that still asked for revisions (or could not run), or a check that found a problem, is surfaced to the reviewer.
      return { action: "commit", lowConfidence: kidoLowConfidence(result) };
    case "escalated":
      return { action: "escalate_only" };
    case "no_change":
      return { action: "stop", message: `Kido found no safe change to make.${summary}` };
    case "guard_rejected":
      return { action: "stop", message: `Kido's change was rejected by its safety checks (${result.violations.slice(0, 3).join("; ").slice(0, 600) || "test integrity"}). Nothing was committed.` };
    case "gave_up":
      return { action: "stop", message: `Kido could not complete the fix.${summary}` };
    case "budget_exhausted":
      return { action: "stop", message: `Kido ran out of its step or token budget before finishing. Nothing was committed.${summary}` };
    case "cancelled":
      return { action: "stop", message: "The Kido run was cancelled. Nothing was committed." };
    default:
      return { action: "stop", message: `Kido failed: ${result.summary?.slice(0, 600) || "unknown error"}. Nothing was committed.` };
  }
}

/** The reviewer-facing note for a run Bankai flags as low confidence, or null when there is nothing to say. */
const LOCKFILE_NAME = /\b(lock ?files?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|uv\.lock|poetry\.lock|pdm\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)/i;
const LOCKFILE_PROBLEM = /\b(incomplete|missing|not (listed|present|included|updated|in sync)|out of (sync|date)|stale|inconsistent|mismatch|regenerat|refresh|integrity|npm (ci|install))/i;

/**
 * True for a review issue about the fix's lockfile being stale or incomplete. Once Bankai has rebuilt
 * every affected lockfile with the real package manager, those issues describe a file that no longer exists.
 */
export function isLockfileComplaint(issue: string): boolean {
  return LOCKFILE_NAME.test(issue) && LOCKFILE_PROBLEM.test(issue);
}

/** Kido's self-review issues still open after Bankai's own lockfile rebuild. */
export function openReviewIssues(result: KidoRunOutcome["result"], lockfilesRebuilt = false): string[] {
  const issues = result.review?.issues ?? [];
  return lockfilesRebuilt ? issues.filter((issue) => !isLockfileComplaint(issue)) : issues;
}

/** Problems Kido's own checks found in the finished fix: a broken build or tests that newly fail. */
export function kidoCheckProblems(result: KidoRunOutcome["result"]): string[] {
  const problems: string[] = [];
  if (result.build_check?.status === "broken") problems.push("Kido's build check found the build broken with this change.");
  const failures = (result.test_comparison?.new_failures ?? []).filter((name): name is string => typeof name === "string");
  if (failures.length) {
    problems.push(`Tests that passed before now fail: ${failures.slice(0, 5).join(", ")}${failures.length > 5 ? ` and ${failures.length - 5} more` : ""}.`);
  }
  return problems;
}

/** Whether the committed fix is low confidence: a review that only flagged the (now rebuilt) lockfile no longer counts. */
export function kidoLowConfidence(result: KidoRunOutcome["result"], lockfilesRebuilt = false): boolean {
  if (kidoCheckProblems(result).length) return true;
  const review = result.review;
  if (review?.verdict === "approve") return false;
  if (review?.verdict !== "revise" || !lockfilesRebuilt) return true;
  const issues = review.issues ?? [];
  return issues.length === 0 || openReviewIssues(result, true).length > 0;
}

export function kidoReviewNote(result: KidoRunOutcome["result"], lockfilesRebuilt = false): string | null {
  const review = result.review;
  const issues = [...kidoCheckProblems(result), ...openReviewIssues(result, lockfilesRebuilt)];
  if (issues.length) return issues.slice(0, 3).join(" ");
  if (review?.verdict !== "unavailable") return null;
  const reason = typeof review.error === "string" ? review.error.replace(/\s+/g, " ").replaceAll("`", "'").trim().slice(0, 200) : "";
  return `Kido's self-review could not run${reason ? ` (\`${reason}\`)` : ""}.`;
}

export function kidoCommitMessage(subject: string, outcome: KidoRunOutcome): string {
  const summary = outcome.result.summary?.trim().slice(0, 2_000);
  return `${subject}\n\n${summary ? `${summary}\n\n` : ""}Changes prepared by Kido (run ${outcome.runId}) for Bankai.`;
}

const count = (value: unknown[] | null | undefined) => (Array.isArray(value) ? value.length : 0);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const code = (text: string) => `\`${text.replaceAll("`", "'").slice(0, 200)}\``;

/** What Kido proved about the fix, as Markdown list items; empty when the run reported nothing to prove.
 * Without a command sandbox nothing was executed, so passing results are not shown; problems still are. */
export function kidoProofLines({ result, sandboxReady }: Pick<KidoRunOutcome, "result" | "sandboxReady">): string[] {
  const lines: string[] = [];
  if (!sandboxReady) {
    lines.push("- **Not tested:** Kido had no command sandbox for this run, so it could not run tests or a build. Rely on CI and your review.");
  }
  const regression = sandboxReady ? result.regression_test : null;
  if (regression?.verified) {
    lines.push(`- **Regression test:** fails without the fix and passes with it${regression.command ? ` (${code(regression.command)})` : ""}.`);
  } else if (regression) {
    lines.push("- **Regression test:** written, but Kido could not show that it fails without the fix.");
  }
  const verified = (sandboxReady ? result.reproduction_checks ?? [] : []).filter((check) => check?.verified);
  const bypasses = verified.filter((check) => check.kind === "bypass").length;
  const reproductions = verified.length - bypasses;
  if (reproductions) lines.push(`- **Reproduction:** ${plural(reproductions, "check")} reproduce the problem on the original code and pass with the fix.`);
  if (bypasses) lines.push(`- **Bypass checks:** ${plural(bypasses, "check")} confirm the fix also stops variations of the attack.`);
  const build = result.build_check?.status;
  if (build === "ok" && sandboxReady) lines.push("- **Build:** compiles with the change.");
  else if (build === "broken") lines.push("- **Build:** broken with the change. Review before merging.");
  const comparison = result.test_comparison;
  if (comparison) {
    const fresh = (comparison.new_failures ?? []).filter((name): name is string => typeof name === "string");
    const old = comparison.already_failing ?? [];
    if (fresh.length) lines.push(`- **Tests:** ${plural(fresh.length, "test")} newly fail: ${fresh.slice(0, 5).map(code).join(", ")}.`);
    else if (sandboxReady) lines.push(`- **Tests:** no test that passed before fails now${old.length ? ` (${old.length} already failed before the fix)` : ""}.`);
  }
  const variants = count(result.variants);
  if (variants) lines.push(`- **Other instances:** Kido checked ${plural(variants, "other place")} with the same code.`);
  const removed = count(result.shrunk?.removed);
  if (removed && sandboxReady) lines.push(`- **Minimized:** ${plural(removed, "change")} undone because the checks pass without ${removed === 1 ? "it" : "them"}.`);
  const attempts = count(result.attempts);
  if (attempts > 1 && result.chosen_attempt) lines.push(`- **Attempts:** kept attempt ${result.chosen_attempt} of ${attempts}, ranked by Kido's checks.`);
  return lines;
}

/** Markdown for the PR body: Kido's own description plus the run's facts. */
export function kidoPullRequestSection(outcome: KidoRunOutcome, setupPullRequestUrl?: string | null, lockfilesRebuilt = false): string {
  const { result } = outcome;
  const tokens = typeof result.usage?.total_tokens === "number" ? result.usage.total_tokens.toLocaleString("en-US") : null;
  const cost = typeof result.usage?.cost_usd === "number" ? `$${result.usage.cost_usd.toFixed(2)}` : null;
  const proof = kidoProofLines(outcome);
  const issues = result.review?.verdict === "revise" ? openReviewIssues(result, lockfilesRebuilt) : [];
  // Kido wrote its description before Bankai rebuilt the lockfiles, so it may still describe the old ones.
  const staleLockfileText = lockfilesRebuilt && [result.pr_description ?? "", result.summary ?? "", ...(result.review?.issues ?? [])].some(isLockfileComplaint);
  return [
    "## Kido",
    "",
    staleLockfileText ? "> **Lockfiles:** Kido wrote the notes below before Bankai rebuilt the lockfiles with the real package manager. What they say about a stale or incomplete lockfile no longer applies; see the Lockfiles section." : null,
    result.pr_description?.trim() || (result.summary?.trim() ? `### Summary\n${result.summary.trim()}` : null),
    proof.length ? `### Proof\n${proof.join("\n")}` : null,
    issues.length ? `### Open review notes\n${issues.slice(0, 8).map((issue) => `- ${issue}`).join("\n")}` : null,
    setupPullRequestUrl ? `### CI pipeline change\nKido also proposed a CI pipeline change. It is in a separate setup pull request for review: ${setupPullRequestUrl}` : null,
    `<sub>Kido run \`${outcome.runId}\` · ${result.steps} steps${tokens ? ` · ${tokens} tokens` : ""}${cost ? ` · ${cost}` : ""} · self-review: ${result.review?.verdict ?? "not run"} · files: ${result.changed_files.map((file) => `\`${file.path}\``).join(", ") || "none"}</sub>`,
  ].filter((part): part is string => Boolean(part)).join("\n\n");
}

export type KidoSetupResult =
  | { status: "opened" | "existing"; url: string; number: number }
  | { status: "refused"; reason: string };

/**
 * Opens a "Bankai setup" PR against the default branch with Kido's proposed pipeline file. A human
 * reviews and merges it; Bankai never pushes to an existing setup PR, which may hold someone's edits.
 */
export async function openKidoSetupPullRequest(
  creds: GithubCredentials,
  defaultBranch: string,
  escalation: KidoEscalation,
  context: { ticketKey: string; findingTitle: string },
): Promise<KidoSetupResult> {
  const path = escalation.path;
  const isJenkinsfile = path === "Jenkinsfile";
  if (!isJenkinsfile && !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) {
    return { status: "refused", reason: `Bankai only opens setup pull requests for the root Jenkinsfile or a GitHub Actions workflow, not ${path}.` };
  }
  if (isJenkinsfile) {
    const invalid = validateJenkinsfile(escalation.proposed_content);
    if (invalid) return { status: "refused", reason: `Kido's proposed Jenkinsfile was not accepted: ${invalid}` };
  }
  const open = await findOpenPullRequestByBranchPrefix(creds, KIDO_SETUP_BRANCH_PREFIXES, defaultBranch).catch(() => null);
  if (open) return { status: "existing", url: open.url, number: open.number };

  const baseSha = await getBranchHeadSha(creds, defaultBranch);
  const entry = (await getTree(creds, baseSha)).find((item) => item.type === "blob" && item.path === path);
  const current = entry ? await getBlob(creds, entry.sha) : null;
  if ((current ?? null) !== (escalation.current_content ?? null)) {
    return { status: "refused", reason: `${path} on ${defaultBranch} changed since Kido read it, so its proposal was not applied. Review the pipeline manually.` };
  }
  const branchName = `bankai/setup-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await createBranch(creds, { baseBranch: defaultBranch, branchName });
  try {
    await commitFileToBranch(creds, {
      branch: branchName,
      baseSha,
      message: `ci: Kido's proposed ${path} change for ${context.ticketKey}\n\n${escalation.reason.slice(0, 1_500)}`,
      files: [{ path, content: escalation.proposed_content }],
    });
    const pr = await createPullRequest(creds, {
      head: branchName,
      base: defaultBranch,
      title: `Bankai setup: update ${path} for ${context.ticketKey}`.slice(0, 240),
      body: [
        `Kido proposed this CI pipeline change while remediating **${context.findingTitle}** (${context.ticketKey}).`,
        "Kido may not edit pipeline files in remediation pull requests, so the change is here for review.",
        escalation.reason ? `### Reason\n${escalation.reason.slice(0, 3_000)}` : null,
        "A human must review and merge this pull request. Bankai never merges automatically.",
      ].filter(Boolean).join("\n\n"),
    });
    return { status: "opened", url: pr.url, number: pr.number };
  } catch (error) {
    await deleteBranch(creds, branchName).catch(() => false);
    throw error;
  }
}

export function cloneUrlFor(creds: GithubCredentials): string {
  return `https://github.com/${creds.repo}.git`;
}
