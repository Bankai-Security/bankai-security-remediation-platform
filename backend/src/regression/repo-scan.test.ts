import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRepo, repos, resetWorld, table, tools } from "./harness.js";

vi.mock("bullmq", async () => (await import("./harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("./harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("./harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("./harness.js")).childProcessFake);

const { processRepoScanJob } = await import("../jobs/repo-scan.job.js");
const { encrypt } = await import("../lib/crypto.js");

const files = { "app.py": "import os\n", "package-lock.json": "{}", "requirements.txt": "flask==1.0\n" };
let repo: FakeRepo;

beforeEach(() => {
  resetWorld();
  repo = repos["acme/shop"] = new FakeRepo("acme/shop", files);
  tools.files = files;
  tools.output = {
    trivy: { Results: [{ Target: "package-lock.json", Vulnerabilities: [{ VulnerabilityID: "CVE-2024-1", PkgName: "lodash", Title: "Prototype pollution", Severity: "HIGH", FixedVersion: "4.17.21" }] }, { Target: "Dockerfile", Misconfigurations: [{ ID: "DS002", Title: "Runs as root", Severity: "MEDIUM", CauseMetadata: { StartLine: 3 } }], Secrets: [{ RuleID: "aws-key", Title: "AWS key", Severity: "CRITICAL", StartLine: 9 }] }] },
    semgrep: { results: [{ check_id: "python.exec", path: "app.py", start: { line: 4 }, extra: { message: "exec on input", severity: "ERROR" } }] },
    gitleaks: [{ RuleID: "generic-api-key", Description: "API key", File: "app.py", StartLine: 2, Secret: "do-not-store-me" }],
    bandit: { results: [{ test_id: "B102", issue_text: "Use of exec", issue_severity: "MEDIUM", filename: "./app.py", line_number: 4 }] },
    npm: { vulnerabilities: { axios: { severity: "moderate", via: [{ url: "https://github.com/advisories/GHSA-1", title: "SSRF" }], fixAvailable: { version: "1.6.0" } } } },
    pip: { install: [{ metadata: { name: "flask", version: "1.0" } }] },
    "pip-audit": { dependencies: [{ name: "flask", version: "1.0", vulns: [{ id: "PYSEC-2023-62", aliases: ["CVE-2023-30861"], description: "Session cookie leak", fix_versions: ["2.2.5"] }] }] },
    "osv-scanner": { results: [{ source: { path: "package-lock.json" }, packages: [{ package: { name: "lodash" }, vulnerabilities: [{ id: "GHSA-9", aliases: ["CVE-2024-1"], summary: "Prototype pollution", database_specific: { severity: "HIGH" } }] }, { package: { name: "minimist" }, vulnerabilities: [{ id: "GHSA-8", aliases: [], summary: "Argument injection", database_specific: { severity: "LOW" } }] }] }] },
  };
  table("projects").push({ id: "p1", name: "Shop", status: "not_connected", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01" });
});

async function scan(id: string, extra = {}) {
  table("scans").push({ id, project_id: "p1", status: "Queued" });
  await processRepoScanJob({ id: `job-${id}`, data: { scanId: id, projectId: "p1", triggerType: "manual", ...extra } } as never);
  return table("scans").find((row) => row.id === id)!;
}

describe("a repository scan", () => {
  // Fingerprints are stored in customers' databases: a changed one turns every known finding into a new one.
  // Trivy and OSV report the same lodash advisory here; it is stored once.
  it("stores the same findings and fingerprints from all seven scanners", async () => {
    const result = await scan("s1");
    expect(result).toMatchObject({ status: "Done", commit_sha: repo.branches.main, scan_complete: true });
    expect(result.scanner_runs.map((run: { scanner: string; status: string; findings: number }) => `${run.scanner} ${run.status} ${run.findings}`)).toMatchInlineSnapshot(`
      [
        "trivy complete 3",
        "semgrep complete 1",
        "gitleaks complete 1",
        "bandit complete 1",
        "npm-audit complete 1",
        "pip-audit complete 1",
        "osv complete 2",
      ]
    `);
    expect(table("findings").map((row) => [row.finding_type, row.fingerprint, row.external_id, row.severity, row.component, row.file_path, row.line_start, row.fixed_versions].join(" | "))).toMatchInlineSnapshot(`
      [
        "trivy | advisory:4437ed58fc97f39149fb1e87ed0a66a21c35d03024ca18aaf8febe584d424013 | CVE-2024-1 | High | lodash | package-lock.json |  | 4.17.21",
        "trivy | trivy:cd2c56c4f74845c02833ff10909cae0c60bd9d2a772f3cbfe9ef2ffaaa549d87 | DS002 | Medium |  | Dockerfile | 3 | ",
        "trivy | trivy:34b481a462ed2b01afcb5d20f5f413349b7562632b943c9fac28057d09263602 | aws-key | Critical |  | Dockerfile | 9 | ",
        "semgrep | semgrep:078e7dd46daddc47b3eafc605b1a4743d91bdde6cef764d82f4c6dae06b99384 | python.exec | Critical |  | app.py | 4 | ",
        "gitleaks | gitleaks:8d6e6d8bb18a148e888556227f338e96dc3fe28ba6a310598dffbedd2321eb03 | generic-api-key | High |  | app.py | 2 | ",
        "bandit | bandit:4d9fd90eecbff92bc928f8fa4258714b678255424f99bbbfe0a5c034205fa0df | B102 | Medium |  | app.py | 4 | ",
        "npm-audit | npm-audit:f6818723441f2ee72e2d72d6658b3800f1f3fea6deb4da8b1376e181d69b76aa | https://github.com/advisories/GHSA-1 | Medium | axios | package-lock.json |  | 1.6.0",
        "pip-audit | advisory:47999ababd4c7a5294d5ae5a45babda849fbca646773783c17b695ff0b66559c | PYSEC-2023-62 | High | flask | requirements.txt |  | 2.2.5",
        "osv | advisory:c413fef69629d14436d1b6973c9f79b876857effc64e6b62572ee11eef97a8fd | GHSA-8 | Low | minimist | package-lock.json |  | ",
      ]
    `);
    expect(JSON.stringify(table("findings"))).not.toContain("do-not-store-me");
    expect(table("projects")[0]!.status).toBe("active");
  });

  it("starts the scanners with the same options", async () => {
    await scan("s1");
    const tidy = (text: string) => text.replaceAll("\\", "/").replace(/\S*bankai-scan-[^/]+/g, "<scan>");
    expect(tools.calls.map(({ command, args }) => tidy([command, ...args].join(" ")))).toMatchInlineSnapshot(`
      [
        "trivy fs --scanners vuln,misconfig,secret --format json --quiet <scan>/repo",
        "semgrep scan --json --quiet --metrics=off --disable-version-check --config rules.json <scan>/repo",
        "gitleaks dir --report-format json --report-path - --exit-code 0 <scan>/repo",
        "bandit -q -f json -r <scan>/repo",
        "npm audit --package-lock-only --json --userconfig /dev/null --registry https://registry.npmjs.org",
        "pip install --isolated --dry-run --ignore-installed --only-binary :all: --no-input --disable-pip-version-check --quiet --report - -r <scan>/workspace/python-0/requirements.txt",
        "pip-audit --format json --no-deps --disable-pip -r <scan>/workspace/python-0/resolved.txt",
        "osv-scanner scan source -r <scan>/repo --format json",
      ]
    `);
  });

  it("adds nothing new on a second scan and resolves what is gone", async () => {
    await scan("s1");
    const before = table("findings").length;
    expect(await scan("s2")).toMatchObject({ new_delta_count: 0 });
    expect(table("findings")).toHaveLength(before);
    // Bankai scans the fixed commit, then the one where the finding was last seen. Semgrep names the files it read.
    const answers = [{ results: [], paths: { scanned: ["app.py"] } }, tools.output.semgrep];
    tools.output.semgrep = { toJSON: () => answers.shift() };
    repo.commit("main", { ...files, "app.py": "import sys\n" });
    await scan("s3");
    expect(table("findings").filter((row) => row.bucket === "Resolved").map((row) => row.external_id)).toEqual(["python.exec"]);
  });

  it("changes no finding when a scanner fails", async () => {
    await scan("s1");
    tools.output.semgrep = { results: [] };
    delete tools.output.bandit;
    await expect(scan("s2")).rejects.toThrow("Scanner coverage was incomplete (bandit)");
    expect(table("scans")[1]).toMatchObject({ status: "Failed", scan_complete: false });
    expect(table("findings").some((row) => row.bucket === "Resolved")).toBe(false);
  });

  it("skips a job that was already taken", async () => {
    table("scans").push({ id: "s9", project_id: "p1", status: "Processing" });
    await processRepoScanJob({ id: "again", data: { scanId: "s9", projectId: "p1", triggerType: "manual" } } as never);
    expect(tools.calls).toEqual([]);
  });
});
