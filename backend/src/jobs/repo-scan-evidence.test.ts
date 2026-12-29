import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRepo, repos, resetWorld, table, tools, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("../regression/harness.js")).childProcessFake);
const { processRepoScanJob } = await import("./repo-scan.job.js");
const { encrypt } = await import("../lib/crypto.js");

const issue = (line: number) => ({ test_id: "B602", issue_text: "shell=True", issue_severity: "HIGH", filename: "./app.py", line_number: line });
const bandit = (...lines: number[]) => ({ results: lines.map(issue), errors: [], metrics: { "./app.py": {}, _totals: {} } });
let repo: FakeRepo;

beforeEach(() => {
  resetWorld();
  tools.files = { "app.py": "run(x)\n" };
  repo = repos["acme/shop"] = new FakeRepo("acme/shop", tools.files);
  tools.output = { trivy: {}, semgrep: { results: [] }, gitleaks: [], bandit: bandit(4, 9) };
  table("projects").push({ id: "p1", name: "Shop", status: "active", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01" });
});

async function scan(id: string): Promise<Row> {
  table("scans").push({ id, project_id: "p1", status: "Queued" });
  await processRepoScanJob({ id: `job-${id}`, data: { scanId: id, projectId: "p1", triggerType: "manual" } } as never);
  return table("scans").find((row) => row.id === id)!;
}
const push = () => repo.commit("main", { "app.py": "run([x])\n" });

describe("the evidence of a repository scan", () => {
  it("records what each scanner used and how long it took, and every place a finding was seen", async () => {
    const runs = (await scan("s1")).scanner_runs as Row[];
    expect(runs.find((run) => run.scanner === "bandit")).toMatchObject({ version: "1.0.0", rules: "built in", repeatable: true, startedAt: expect.any(String), durationMs: expect.any(Number) });
    expect(runs.find((run) => run.scanner === "semgrep")).toMatchObject({ rules: expect.stringContaining("p/security-audit"), repeatable: false });
    expect(table("findings")).toHaveLength(1);
    expect(table("findings")[0]!.scanner_provenance).toMatchObject([{ scanner: "bandit", locations: [{ path: "app.py", line: 4 }, { path: "app.py", line: 9 }], locationCount: 2 }]);
  });

  it("saves the commit and the scanner's error when a scan fails", async () => {
    delete tools.output.bandit;
    await expect(scan("s1")).rejects.toThrow("bandit");
    expect(table("scans")[0]).toMatchObject({ status: "Failed", commit_sha: repo.branches.main, scan_complete: false });
    expect(table("scans")[0]!.scanner_runs).toContainEqual(expect.objectContaining({ scanner: "bandit", status: "failed", reason: expect.stringContaining("not available"), durationMs: expect.any(Number) }));
  });

  it("resolves its own finding, and never one that was imported", async () => {
    await scan("s1");
    const imported = (id: string, source: string) => ({ id, project_id: "p1", fingerprint: `id:${id}`, external_id: id, title: "From a report", severity: "High", bucket: "In Progress", finding_type: source === "csv" ? "bandit" : null, file_path: "app.py", source, rationale: "as imported" });
    table("findings").push(imported("csv-1", "csv"), imported("jira-1", "jira_import"));
    table("tickets").push(...["csv-1", "jira-1"].map((id) => ({ id: `t-${id}`, project_id: "p1", finding_id: id, status: "In Progress", github_pr_state: null })));
    push();
    tools.output.bandit = bandit();
    await scan("s2");
    expect(table("findings").map((row) => [row.source, row.bucket])).toEqual([["github_ai", "Resolved"], ["csv", "In Progress"], ["jira_import", "In Progress"]]);
    expect(table("findings").slice(1).map((row) => row.rationale)).toEqual(["as imported", "as imported"]);
    expect(table("tickets").map((row) => row.status)).toEqual(["In Progress", "In Progress"]);
  });

  it("says why a finding stays open, and closes no ticket", async () => {
    await scan("s1");
    const finding = table("findings")[0]!;
    table("tickets").push({ id: "t1", project_id: "p1", finding_id: finding.id, status: "In Progress", github_pr_state: null });
    push();
    tools.output.bandit = { results: [], errors: [{ filename: "./app.py", reason: "syntax error" }], metrics: { "./app.py": {} } };
    await scan("s2");
    expect(finding).toMatchObject({ bucket: "New Delta", rationale: "Not reported by the latest scan, but Bankai couldn't verify that it is fixed. bandit did not read the file." });
    expect(table("tickets")[0]!.status).toBe("In Progress");
  });
});
