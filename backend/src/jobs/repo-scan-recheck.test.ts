import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRepo, repos, resetWorld, table, tools } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("../regression/harness.js")).childProcessFake);
const { compareCommits, comment } = vi.hoisted(() => ({ compareCommits: vi.fn(), comment: vi.fn() }));
vi.mock("../modules/integrations/github/github.js", async (original) => ({ ...await original<object>(), compareCommits, upsertPullRequestScanEvidenceComment: comment }));
vi.mock("../modules/integrations/github/github-app-token.js", async (original) => ({
  ...await original<object>(), issueRepositoryAppCredentials: async () => ({ creds: { repo: "acme/shop", token: "t" }, authorLogin: "bankai[bot]" }),
}));

const { processRepoScanJob } = await import("./repo-scan.job.js");
const { encrypt } = await import("../lib/crypto.js");

const files = { "app.py": "run([x])\n" };
const headSha = "a".repeat(40);
const issue = { test_id: "B602", issue_text: "shell=True", issue_severity: "HIGH", filename: "./app.py", line_number: 1 };

beforeEach(() => {
  resetWorld();
  vi.clearAllMocks();
  const repo = repos["acme/shop"] = new FakeRepo("acme/shop", files);
  repo.branches.main ??= "main";
  tools.files = files;
  tools.output = { trivy: {}, semgrep: { results: [] }, gitleaks: [], bandit: { results: [], errors: [], metrics: { "./app.py": {}, _totals: {} } } };
  compareCommits.mockResolvedValue([{ path: "app.py", previousPath: null, sha: "1", status: "modified", patch: "-run(x)\n+run([x])" }]);
  table("projects").push({ id: "p1", name: "Shop", status: "active", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01" });
  table("tickets").push({ id: "t1", project_id: "p1", github_pr_number: 7, findings: { id: "f1", fingerprint: "bandit:stored", external_id: "B602", title: "shell=True", component: null, affected_packages: null, file_path: "app.py", finding_type: "bandit", description: null, cves: null } });
  for (const [id, commit_sha] of [["r1", headSha], ["r0", "b".repeat(40)]]) table("pipeline_runs").push({ id, project_id: "p1", ticket_id: "t1", commit_sha });
});

async function scan(pullRequestNumber = 7) {
  table("scans").push({ id: "s1", project_id: "p1", status: "Queued", scan_type: "pull_request", pull_request_number: pullRequestNumber, commit_sha: headSha });
  await processRepoScanJob({ id: "j1", data: { scanId: "s1", projectId: "p1", triggerType: "webhook", scanType: "pull_request", pullRequestNumber, headSha, baseSha: "c".repeat(40) } } as never);
}
const run = (id: string) => table("pipeline_runs").find((row) => row.id === id)!;

describe("a pull request scan of a fix", () => {
  it("stores a passed re-check on that commit's run only, and says so on the pull request", async () => {
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "passed", commitSha: headSha, findingId: "f1" });
    expect(run("r0").vulnerability_recheck).toBeUndefined();
    expect(comment.mock.calls[0]![2]).toContain("**Original vulnerability re-check:** Passed.");
  });

  it("does not pass a finding whose Semgrep rule Bankai no longer runs", async () => {
    tools.output.semgrep = { results: [], paths: { scanned: ["app.py"] } };
    Object.assign(table("tickets")[0]!.findings, { finding_type: "semgrep", fingerprint: "semgrep:stored", external_id: "gitlab.python_eval_rule-eval" });
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "passed" });
    table("scans").length = 0;
    table("tickets")[0]!.findings.external_id = "python.lang.security.audit.eval-detected.eval-detected";
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "untested", reason: "semgrep could not check for this finding." });
  });

  it("stores a failed re-check when the scanner still reports the finding", async () => {
    tools.output.bandit = { results: [issue], errors: [], metrics: { "./app.py": {} } };
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "failed" });
  });

  it("does not pass a fix that the scanner could not parse", async () => {
    tools.output.bandit = { results: [], errors: [{ filename: "./app.py", reason: "syntax error while parsing AST from file" }], metrics: { "./app.py": {} } };
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "untested" });
    expect(comment.mock.calls[0]![2]).toContain("re-check:** Untested.");
  });

  it.each([
    ["passed", { auditReportVersion: 2, vulnerabilities: {} }],
    ["untested", { error: { code: "ENOLOCK", summary: "This command requires an existing lockfile." } }],
  ])("is %s for a subfolder's lockfile, by whether npm could read it", async (status, output) => {
    tools.files = { "web/package-lock.json": "{}" };
    Object.assign(tools.output, { npm: output, "osv-scanner": { results: [] } });
    Object.assign(table("tickets")[0]!.findings, { fingerprint: "npm-audit:stored", external_id: "GHSA-1", component: "axios", file_path: "web/package-lock.json", finding_type: "npm-audit" });
    compareCommits.mockResolvedValue([{ path: "web/package-lock.json", previousPath: null, sha: "1", status: "modified", patch: "+x" }]);
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status });
  });

  it("stays untested, and the scan still finishes, when GitHub cannot compare the commits", async () => {
    compareCommits.mockRejectedValue(new Error("GitHub is down"));
    await scan();
    expect(run("r1").vulnerability_recheck).toMatchObject({ status: "untested" });
    expect(table("scans")[0]).toMatchObject({ status: "Done" });
  });

  it("says nothing about a re-check on a pull request that is not a fix", async () => {
    await scan(8);
    expect(run("r1").vulnerability_recheck).toBeUndefined();
    expect(comment.mock.calls[0]![2]).not.toContain("re-check");
  });
});
