import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KidoResult, KidoRunOutcome } from "../integrations/kido/kido.js";

const github = vi.hoisted(() => ({
  commitFileToBranch: vi.fn(),
  createBranch: vi.fn(),
  createPullRequest: vi.fn(),
  deleteBranch: vi.fn(),
  findOpenPullRequestByBranchPrefix: vi.fn(),
  getBlob: vi.fn(),
  getBranchHeadSha: vi.fn(),
  getTree: vi.fn(),
}));
vi.mock("../integrations/github/github.js", () => github);

const { buildKidoFixGoal, buildKidoRetryGoal, checkKidoChanges, decideKidoOutcome, isLockfileComplaint, kidoLowConfidence, kidoProofLines, kidoPullRequestSection, kidoReviewNote, kidoTaskTypeFor, openKidoSetupPullRequest } =
  await import("./kido-remediation.js");

const BASE = "c".repeat(40);
const tree = [
  { path: "pom.xml", type: "blob", sha: "pom-sha", mode: "100644" },
  { path: "src/App.java", type: "blob", sha: "app-sha", mode: "100644" },
  { path: "src/Old.java", type: "blob", sha: "old-sha", mode: "100644" },
] as never[];

function outcome(result: Partial<KidoResult>, headSha = BASE): KidoRunOutcome {
  return {
    runId: "f".repeat(32),
    headSha,
    sandboxReady: true,
    result: { status: "completed", summary: "Upgraded log4j", changed_files: [], steps: 6, escalation: null, violations: [], usage: { total_tokens: 12345 },
      checks: [], review: { verdict: "approve" }, pr_description: "### Root cause\nOld log4j.", ...result },
  };
}

const modifyPom = { path: "pom.xml", op: "modify", diff: "", content: "<project/>", before_sha: "pom-sha" } as const;

describe("checkKidoChanges", () => {
  it("accepts modifications, creations and deletions against the pinned commit", () => {
    const checked = checkKidoChanges(outcome({ changed_files: [
      modifyPom,
      { path: "src/NewTest.java", op: "create", diff: "", content: "class T {}", before_sha: null },
      { path: "src/Old.java", op: "delete", diff: "", content: null, before_sha: "old-sha" },
    ] }), BASE, tree);
    expect(checked).toEqual({ ok: true, files: [
      { path: "pom.xml", content: "<project/>" },
      { path: "src/NewTest.java", content: "class T {}" },
      { path: "src/Old.java", content: "", delete: true },
    ] });
  });

  it("rejects work on another commit, drifted files and clashing creations", () => {
    expect(checkKidoChanges(outcome({ changed_files: [modifyPom] }, "d".repeat(40)), BASE, tree)).toMatchObject({ ok: false, reason: expect.stringMatching(/not cccccccc/) });
    expect(checkKidoChanges(outcome({ changed_files: [{ ...modifyPom, before_sha: "stale" }] }), BASE, tree)).toMatchObject({ ok: false, reason: expect.stringMatching(/differs/) });
    expect(checkKidoChanges(outcome({ changed_files: [{ ...modifyPom, op: "create", before_sha: null }] }), BASE, tree)).toMatchObject({ ok: false, reason: expect.stringMatching(/already exists/) });
  });

  it("rejects unsafe paths and pipeline files", () => {
    for (const path of ["../etc/passwd", ".git/config", "/abs", "a\\b"]) {
      expect(checkKidoChanges(outcome({ changed_files: [{ ...modifyPom, path, op: "create", before_sha: null }] }), BASE, tree).ok).toBe(false);
    }
    for (const path of ["Jenkinsfile", "ci/Jenkinsfile.release", ".github/workflows/ci.yml", ".gitlab-ci.yml"]) {
      expect(checkKidoChanges(outcome({ changed_files: [{ ...modifyPom, path, op: "create", before_sha: null }] }), BASE, tree)).toMatchObject({ ok: false, reason: expect.stringMatching(/pipeline/) });
    }
  });
});

describe("decideKidoOutcome", () => {
  it("commits completed runs, flagging an unapproved self-review", () => {
    expect(decideKidoOutcome(outcome({ changed_files: [modifyPom] }))).toEqual({ action: "commit", lowConfidence: false });
    expect(decideKidoOutcome(outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: ["x"] } }))).toEqual({ action: "commit", lowConfidence: true });
    expect(decideKidoOutcome(outcome({ changed_files: [modifyPom], review: null }))).toEqual({ action: "commit", lowConfidence: true });
  });

  it("escalates or stops for everything else", () => {
    const escalation = { kind: "pipeline_file", path: "Jenkinsfile", proposed_content: "x", current_content: null, reason: "r" } as const;
    expect(decideKidoOutcome(outcome({ status: "escalated", escalation }))).toEqual({ action: "escalate_only" });
    for (const status of ["no_change", "guard_rejected", "gave_up", "budget_exhausted", "cancelled", "error"] as const) {
      const decision = decideKidoOutcome(outcome({ status, changed_files: [modifyPom], violations: ["tests/A.java: @Disabled added"] }));
      expect(decision.action, status).toBe("stop");
    }
    expect(decideKidoOutcome(outcome({ status: "guard_rejected", violations: ["tests/A.java: @Disabled added"] }))).toMatchObject({ message: expect.stringMatching(/@Disabled/) });
  });
});

describe("goals and PR text", () => {
  const finding = { title: "Log4Shell", severity: "Critical", cwe: "CWE-502", filePath: "pom.xml", cves: "CVE-2021-44228", fixedVersions: "2.17.1" };

  it("describes the finding and the rules", () => {
    const goal = buildKidoFixGoal(finding);
    expect(goal).toContain("CVE-2021-44228");
    expect(goal).toContain("propose_pipeline_change");
    expect(buildKidoRetryGoal(finding, 42, 2)).toMatch(/#42[\s\S]*CI build failed \(automatic fix attempt 2\)[\s\S]*Do not revert the fix/);
    expect(buildKidoRetryGoal(finding, 42, 3, "deploy")).toMatch(/CI build passed, but deploying it failed[\s\S]*Dockerfile[\s\S]*propose_pipeline_change/);
    expect(buildKidoRetryGoal(finding, 42, 4, "verify")).toMatch(/failed its verification checks[\s\S]*health, readiness, version or smoke/);
    expect(buildKidoRetryGoal(finding, 42, 2)).toContain("make no change and explain the cause");
    expect(buildKidoRetryGoal(finding, 42, 2)).toContain("Dockerfiles, build scripts and application configuration are ordinary repository files: edit them directly");
  });

  it("says why the self-review could not run", () => {
    expect(kidoReviewNote(outcome({ review: { verdict: "unavailable", error: "ProtocolError: Invalid JSON response" } }).result))
      .toBe("Kido's self-review could not run (`ProtocolError: Invalid JSON response`).");
    expect(kidoReviewNote(outcome({ review: { verdict: "unavailable", error: "HTTPStatusError: `402`\nPayment Required" } }).result))
      .toBe("Kido's self-review could not run (`HTTPStatusError: '402' Payment Required`).");
    expect(kidoReviewNote(outcome({ review: { verdict: "unavailable" } }).result)).toBe("Kido's self-review could not run.");
    expect(kidoReviewNote(outcome({ review: { verdict: "revise", issues: ["a", "b", "c", "d"] } }).result)).toBe("a b c");
    expect(kidoReviewNote(outcome({ review: { verdict: "approve" } }).result)).toBeNull();
  });

  it("includes Kido's description, open review notes and the setup PR", () => {
    const section = kidoPullRequestSection(outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: ["Check the shaded jar"] } }), "https://github.com/a/b/pull/9");
    expect(section).toContain("Old log4j.");
    expect(section).toContain("Check the shaded jar");
    expect(section).toContain("pull/9");
    expect(section).toContain("12,345 tokens");
  });
});

describe("Kido review after Bankai rebuilds the lockfiles", () => {
  // The two issues Kido raised on the axios fix (CVE-2025-27152) before Bankai rebuilt package-lock.json.
  const lockIssue = "package-lock.json is incomplete: axios 1.8.2 introduces new transitive dependencies (form-data, proxy-from-env) that are not listed in the lockfile, and the integrity hashes are for 1.8.2 but the package's dependencies are not present. This will cause `npm ci` to fail. Run `npm install` to regenerate the lockfile.";
  const versionIssue = "Version bump to 1.8.2 is a major version jump from 0.21.2. Prefer the lowest fixed version on the current major line (0.30.0).";

  it("recognizes complaints about a stale or incomplete lockfile, and nothing else", () => {
    expect(isLockfileComplaint(lockIssue)).toBe(true);
    expect(isLockfileComplaint("go.sum is out of date after the go.mod bump")).toBe(true);
    expect(isLockfileComplaint("The yarn.lock was not updated")).toBe(true);
    expect(isLockfileComplaint(versionIssue)).toBe(false);
    expect(isLockfileComplaint("The lockfile still pins a vulnerable transitive version of ms")).toBe(false);
    expect(isLockfileComplaint("Tests for the input parser are missing")).toBe(false);
  });

  it("drops lockfile complaints from the warning but keeps the real concerns", () => {
    const result = outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: [lockIssue, versionIssue] } }).result;
    expect(kidoReviewNote(result, true)).toBe(versionIssue);
    expect(kidoLowConfidence(result, true)).toBe(true);
    // Without a rebuild the complaint is still true and stays.
    expect(kidoReviewNote(result, false)).toContain("npm ci");
  });

  it("is no longer low confidence when the lockfile was the only concern", () => {
    const result = outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: [lockIssue] } }).result;
    expect(kidoLowConfidence(result, true)).toBe(false);
    expect(kidoLowConfidence(result, false)).toBe(true);
    expect(kidoLowConfidence(outcome({ review: { verdict: "unavailable" } }).result, true)).toBe(true);
    expect(kidoLowConfidence(outcome({ review: { verdict: "revise", issues: [] } }).result, true)).toBe(true);
    expect(kidoLowConfidence(outcome({ review: { verdict: "approve" } }).result, false)).toBe(false);
  });

  it("flags Kido's description as written before the rebuild and drops the moot review note", () => {
    const section = kidoPullRequestSection(outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: [lockIssue, versionIssue] } }), null, true);
    expect(section).toContain("Kido wrote the notes below before Bankai rebuilt the lockfiles");
    expect(section.indexOf("Kido wrote the notes below")).toBeLessThan(section.indexOf("Old log4j."));
    expect(section).toContain(versionIssue);
    expect(section).not.toContain("Run `npm install`");
    expect(kidoPullRequestSection(outcome({ changed_files: [modifyPom], review: { verdict: "revise", issues: [versionIssue] } }), null, true))
      .not.toContain("Kido wrote the notes below");
  });
});

describe("openKidoSetupPullRequest", () => {
  const creds = { repo: "acme/app", token: "t" };
  const jenkinsfile = "pipeline {\n  agent any\n  stages {\n    stage('Build') { steps { sh 'mvn -B verify' } }\n  }\n}\n";
  const escalation = { kind: "pipeline_file" as const, path: "Jenkinsfile", proposed_content: jenkinsfile, current_content: "old", reason: "Needs JDK 17" };

  beforeEach(() => {
    Object.values(github).forEach((mock) => mock.mockReset());
    github.findOpenPullRequestByBranchPrefix.mockResolvedValue(null);
    github.getBranchHeadSha.mockResolvedValue(BASE);
    github.getTree.mockResolvedValue([{ path: "Jenkinsfile", type: "blob", sha: "jf" }]);
    github.getBlob.mockResolvedValue("old");
    github.createPullRequest.mockResolvedValue({ number: 7, url: "https://github.com/acme/app/pull/7" });
  });

  it("opens a setup PR with the proposed pipeline", async () => {
    const result = await openKidoSetupPullRequest(creds, "main", escalation, { ticketKey: "BNK-1", findingTitle: "Log4Shell" });
    expect(result).toEqual({ status: "opened", url: "https://github.com/acme/app/pull/7", number: 7 });
    const branchName = github.createBranch.mock.calls[0]![1].branchName as string;
    expect(branchName).toMatch(/^bankai\/setup-[0-9a-f]{12}$/);
    expect(github.commitFileToBranch.mock.calls[0]![1]).toMatchObject({ branch: branchName, baseSha: BASE, files: [{ path: "Jenkinsfile", content: jenkinsfile }] });
  });

  it("reuses an open setup PR instead of pushing to it", async () => {
    github.findOpenPullRequestByBranchPrefix.mockResolvedValue({ number: 3, url: "https://github.com/acme/app/pull/3" });
    expect(await openKidoSetupPullRequest(creds, "main", escalation, { ticketKey: "BNK-1", findingTitle: "x" })).toMatchObject({ status: "existing", number: 3 });
    expect(github.createBranch).not.toHaveBeenCalled();
  });

  it("refuses invalid, drifted or unsupported proposals", async () => {
    expect(await openKidoSetupPullRequest(creds, "main", { ...escalation, proposed_content: "node { }" }, { ticketKey: "k", findingTitle: "x" })).toMatchObject({ status: "refused" });
    github.getBlob.mockResolvedValue("someone changed it");
    expect(await openKidoSetupPullRequest(creds, "main", escalation, { ticketKey: "k", findingTitle: "x" })).toMatchObject({ status: "refused", reason: expect.stringMatching(/changed since/) });
    expect(await openKidoSetupPullRequest(creds, "main", { ...escalation, path: ".gitlab-ci.yml" }, { ticketKey: "k", findingTitle: "x" })).toMatchObject({ status: "refused" });
    expect(github.createBranch).not.toHaveBeenCalled();
  });

  it("deletes the branch if the PR cannot be opened", async () => {
    github.createPullRequest.mockRejectedValue(new Error("boom"));
    github.deleteBranch.mockResolvedValue(true);
    await expect(openKidoSetupPullRequest(creds, "main", escalation, { ticketKey: "k", findingTitle: "x" })).rejects.toThrow("boom");
    expect(github.deleteBranch).toHaveBeenCalled();
  });
});

describe("Kido's newer capabilities", () => {
  const base = { status: "completed" as const, summary: "Fixed", changed_files: [{ path: "src/a.py", op: "modify" as const, diff: "", content: "x", before_sha: "1" }],
    steps: 5, escalation: null, violations: [], usage: { total_tokens: 1000, cost_usd: 0.1234 }, checks: [],
    review: { verdict: "approve" as const }, pr_description: null };
  const outcomeOf = (result: Record<string, unknown>) => ({ runId: "r".repeat(32), headSha: "a".repeat(40), sandboxReady: true, result: { ...base, ...result } });

  it("sends code findings as security fixes and dependency work as remediation", () => {
    expect(kidoTaskTypeFor({ findingType: "semgrep", filePath: "app/views.py", cwe: "CWE-89" })).toBe("security_fix");
    expect(kidoTaskTypeFor({ findingType: "Bandit", filePath: "app/views.py" })).toBe("security_fix");
    expect(kidoTaskTypeFor({ findingType: "npm-audit", filePath: "package-lock.json", cwe: "CWE-1321" })).toBe("remediation");
    expect(kidoTaskTypeFor({ findingType: "gitleaks", filePath: "config.py", cwe: "CWE-798" })).toBe("remediation");
    // Imported findings decide by what they carry.
    expect(kidoTaskTypeFor({ findingType: "csv", filePath: "src/Login.java", cwe: "CWE-79" })).toBe("security_fix");
    expect(kidoTaskTypeFor({ findingType: "csv", filePath: "pom.xml", cwe: "CWE-502" })).toBe("remediation");
    expect(kidoTaskTypeFor({ findingType: null, filePath: "src/a.js", cwe: "CWE-79", affectedPackages: "lodash" })).toBe("remediation");
    expect(kidoTaskTypeFor({ findingType: null, filePath: "src/a.js" })).toBe("remediation");
  });

  it("puts what Kido proved into the pull request", () => {
    const section = kidoPullRequestSection(outcomeOf({
      regression_test: { verified: true, command: "pytest tests/test_sqli.py" },
      reproduction_checks: [{ kind: "reproduction", verified: true }, { kind: "bypass", verified: true }, { kind: "bypass", verified: false }],
      build_check: { status: "ok" },
      test_comparison: { new_failures: [], already_failing: ["t1"] },
      variants: [{}, {}],
      shrunk: { removed: [{}] },
      attempts: [{}, {}], chosen_attempt: 2,
    }));
    expect(section).toContain("### Proof");
    expect(section).toContain("fails without the fix and passes with it (`pytest tests/test_sqli.py`)");
    expect(section).toContain("1 check reproduce");
    expect(section).toContain("1 check confirm the fix also stops variations");
    expect(section).toContain("compiles with the change");
    expect(section).toContain("(1 already failed before the fix)");
    expect(section).toContain("2 other places");
    expect(section).toContain("kept attempt 2 of 2");
    expect(section).toContain("$0.12");
  });

  it("leaves the proof out for runs that report none", () => {
    expect(kidoProofLines(outcomeOf({}))).toEqual([]);
    expect(kidoPullRequestSection(outcomeOf({}))).not.toContain("### Proof");
  });

  it("never presents test or build results as proof without a sandbox", () => {
    const claims = { regression_test: { verified: true, command: "pytest" }, reproduction_checks: [{ kind: "bypass", verified: true }],
      build_check: { status: "ok" }, test_comparison: { new_failures: [] }, shrunk: { removed: [{}] } };
    const lines = kidoProofLines({ ...outcomeOf(claims), sandboxReady: false });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Not tested");
    const problems = kidoProofLines({ ...outcomeOf({ build_check: { status: "broken" }, test_comparison: { new_failures: ["test_login"] } }), sandboxReady: false }).join("\n");
    expect(problems).toContain("broken with the change");
    expect(problems).toContain("test_login");
  });

  it("flags an approved fix as low confidence when Kido's checks found a problem", () => {
    const broken = outcomeOf({ build_check: { status: "broken" } });
    expect(decideKidoOutcome(broken)).toEqual({ action: "commit", lowConfidence: true });
    expect(kidoReviewNote(broken.result)).toMatch(/build broken/);
    const failing = outcomeOf({ test_comparison: { new_failures: ["test_login"] } });
    expect(kidoLowConfidence(failing.result)).toBe(true);
    expect(kidoReviewNote(failing.result)).toContain("test_login");
    expect(kidoLowConfidence(outcomeOf({ build_check: { status: "ok" } }).result)).toBe(false);
  });
});
