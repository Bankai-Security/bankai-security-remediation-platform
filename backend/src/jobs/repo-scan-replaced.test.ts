import { beforeEach, expect, it, vi } from "vitest";
import { FakeRepo, repos, resetWorld, table, tools, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("../regression/harness.js")).childProcessFake);

const { processRepoScanJob } = await import("./repo-scan.job.js");
const { encrypt } = await import("../lib/crypto.js");
const { computeProjectStats } = await import("../modules/tickets/project-stats.js");
const { countOpenFindingsForService } = await import("../modules/tickets/ticket-format.js");
const { supabaseAdmin } = await import("../lib/supabase.js");

const OLD_RULE = "python.lang.security.audit.eval-detected.eval-detected";
const NEW_RULE = "gitlab.python_eval_rule-eval";
const report = (rule: string, path: string) => ({ check_id: rule, path, start: { line: 4 }, extra: { message: rule, severity: "WARNING" } });
const files = { "a.py": "eval(x)\n", "b.py": "eval(x)\n" };
const policy = { critical: 7, high: 14, medium: 30, low: 90 } as never;

beforeEach(() => {
  resetWorld();
  tools.files = files;
  repos["acme/shop"] = new FakeRepo("acme/shop", files);
  tools.output = { trivy: {}, semgrep: { results: [report(OLD_RULE, "a.py"), report(OLD_RULE, "b.py")], paths: { scanned: ["a.py", "b.py"] } }, gitleaks: [], bandit: { results: [] } };
  table("projects").push({ id: "p1", name: "Shop", status: "active", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01" });
});

async function scan(id: string): Promise<Row> {
  table("scans").push({ id, project_id: "p1", status: "Queued" });
  await processRepoScanJob({ id: `job-${id}`, data: { scanId: id, projectId: "p1", triggerType: "manual" } } as never);
  return table("scans").find((row) => row.id === id)!;
}
const stored = (rule: string, path: string) => table("findings").find((row) => row.external_id === rule && row.file_path === path)!;

it("takes a replaced finding off the open list, never as fixed, and leaves one with a ticket alone", async () => {
  await scan("s1");
  table("tickets").push({ id: "t1", project_id: "p1", finding_id: stored(OLD_RULE, "b.py").id, status: "In Progress", github_pr_state: null });
  tools.output.semgrep = { results: [report(NEW_RULE, "a.py"), report(NEW_RULE, "b.py")], paths: { scanned: ["a.py", "b.py"] } };
  await scan("s2");

  expect(stored(OLD_RULE, "a.py")).toMatchObject({ bucket: "New Delta", source_status: "replaced-by-newer-rule", rationale: expect.stringMatching(/^Replaced, not fixed\..*gitlab\.python_eval_rule-eval/) });
  expect(stored(OLD_RULE, "b.py").source_status ?? null).toBeNull();
  expect(stored(OLD_RULE, "b.py").rationale).toContain("couldn't verify that it is fixed. A newer rule now checks for the same problem");
  expect(table("tickets")[0]).toMatchObject({ status: "In Progress" });

  // Four are stored; the replaced one counts nowhere.
  expect(table("findings")).toHaveLength(4);
  expect((await computeProjectStats(supabaseAdmin, "p1", policy)).totalCvits).toBe(3);
  expect(await countOpenFindingsForService(supabaseAdmin, "p1", null)).toBe(3);

  // A later scan does not judge it again and no longer counts it as missing.
  const rationale = stored(OLD_RULE, "a.py").rationale;
  expect(await scan("s3")).toMatchObject({ resolved_count: 1 });
  expect(stored(OLD_RULE, "a.py").rationale).toBe(rationale);

  // Reported again: it is an ordinary open finding.
  tools.output.semgrep = { results: [report(OLD_RULE, "a.py")], paths: { scanned: ["a.py", "b.py"] } };
  await scan("s4");
  expect(stored(OLD_RULE, "a.py")).toMatchObject({ bucket: "In Progress", source_status: null });
});
