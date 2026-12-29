import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRepo, repos, reply, resetWorld, services, table, tools, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("../regression/harness.js")).childProcessFake);

const { processRepoScanJob } = await import("./repo-scan.job.js");
const { encrypt } = await import("../lib/crypto.js");
const { supabaseAdmin } = await import("../lib/supabase.js");
const { markTicketPrMerged, reopenTicket } = await import("../modules/tickets/lifecycle.js");
const { toPublicTicket } = await import("../modules/tickets/ticket.js");

const files = { "app.py": "import os\n" };
const found = { results: [{ check_id: "python.exec", path: "app.py", start: { line: 4 }, extra: { message: "exec on input", severity: "ERROR" } }] };
const clean = { results: [], paths: { scanned: ["app.py"] } };
let repo: FakeRepo;
let jira: string[];
let mergeSha: string;
let containsMerge: boolean;
let reviewLeadsTo: string;

beforeEach(async () => {
  resetWorld();
  containsMerge = true;
  reviewLeadsTo = "In Review";
  repo = repos["acme/shop"] = new FakeRepo("acme/shop", files);
  const handle = repo.handle.bind(repo);
  repo.handle = (path, method, body) => {
    if (path === "/pulls/7") return reply({ number: 7, html_url: "https://github.com/acme/shop/pull/7", state: "closed", merged: true, merge_commit_sha: mergeSha });
    if (path.startsWith(`/compare/${mergeSha}...`)) return reply({ status: containsMerge ? "ahead" : "behind", files: [] });
    return handle(path, method, body);
  };
  tools.files = files;
  tools.output = {
    trivy: { Results: [] }, semgrep: found, gitleaks: [], bandit: { results: [] }, npm: { vulnerabilities: {} },
    pip: { install: [] }, "pip-audit": { dependencies: [] }, "osv-scanner": { results: [] },
  };
  jira = [];
  services["https://acme.atlassian.net"] = (path, method, body) => {
    if (path.endsWith("/transitions") && method === "GET") return reply({ transitions: [{ id: "In Review", name: "In Review", to: { name: reviewLeadsTo } }, { id: "Done", name: "Done" }] });
    if (path.endsWith("/transitions")) jira.push(body.transition.id);
    return reply({});
  };
  table("projects").push({
    id: "p1", name: "Shop", status: "active", sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90,
    github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01",
    jira_site: "acme.atlassian.net", jira_email: "a@acme.test", jira_api_token_enc: encrypt("jira-token"), jira_key: "SHOP", jira_connected_at: "2026-01-01",
  });
  await scan("s1");
  table("tickets").push({
    id: "t1", key: "VP-1", title: "Exec on input", project_id: "p1", finding_id: finding().id, status: "In Review", severity: "Critical",
    jira_issue_key: "SHOP-1", github_pr_number: 7, github_pr_state: "open", github_pr_error: null, ci_status: "passed",
  });
});

const finding = (): Row => table("findings").find((row) => row.external_id === "python.exec")!;
const ticket = (): Row => table("tickets")[0]!;
const shown = () => toPublicTicket({ ...ticket(), findings: finding() } as never).mergedFix;
const merge = () => markTicketPrMerged(supabaseAdmin, { projectId: "p1", prNumber: 7 });

async function scan(id: string) {
  table("scans").push({ id, project_id: "p1", status: "Queued" });
  await processRepoScanJob({ id: `job-${id}`, data: { scanId: id, projectId: "p1", triggerType: "manual" } } as never);
}
/** The default branch after the merge. `answers` is what Semgrep prints, one per scan it runs. */
function pushMerge(...answers: unknown[]) {
  mergeSha = repo.commit("main", { "app.py": "import sys\n" });
  tools.output.semgrep = { toJSON: () => answers.length > 1 ? answers.shift() : answers[0] };
}

describe("after a fix is merged", () => {
  it("keeps the ticket and Jira In Review until a scan proves the fix", async () => {
    pushMerge(clean, found);
    expect(await merge()).toBe(true);
    expect(ticket()).toMatchObject({ status: "In Review", github_pr_state: "merged" });
    expect(jira).toEqual(["In Review"]);
    expect(shown()).toBe("waiting");
    await scan("s2");
    expect(finding().bucket).toBe("Resolved");
    expect(ticket()).toMatchObject({ status: "Done", github_pr_state: "merged" });
    expect(jira).toEqual(["In Review", "Done"]);
    expect(shown()).toBe("confirmed");
  });

  it("warns on the ticket when Jira has no step to In Review, until Jira follows again", async () => {
    reviewLeadsTo = "In Progress";
    pushMerge(clean, found);
    await merge();
    expect(jira).toEqual([]);
    expect(ticket()).toMatchObject({ status: "In Review", jira_sync_error: expect.stringContaining("Jira does not show this ticket's status") });
    await scan("s2");
    expect(jira).toEqual(["Done"]);
    expect(ticket()).toMatchObject({ status: "Done", jira_sync_error: null });
  });

  it("closes the ticket when the scan finished before the merge was reported", async () => {
    pushMerge(clean, found);
    await scan("s2");
    expect(ticket()).toMatchObject({ status: "In Review", github_pr_state: "open" });
    await merge();
    expect(ticket().status).toBe("Done");
    expect(jira.at(-1)).toBe("Done");
  });

  it("says so when the scan still finds the problem, and closes once it is really gone", async () => {
    pushMerge(found);
    await merge();
    await scan("s2");
    expect(ticket()).toMatchObject({ status: "In Review", github_pr_error: "The fix was merged, but a scan of main still finds this problem." });
    expect(shown()).toBe("unconfirmed");
    expect(jira).toEqual(["In Review"]);
    const answers = [clean, found];
    repo.commit("main", { "app.py": "import json\n" });
    tools.output.semgrep = { toJSON: () => answers.length > 1 ? answers.shift() : answers[0] };
    await scan("s3");
    expect(ticket()).toMatchObject({ status: "Done", github_pr_error: null });
  });

  it("does not blame the fix for a scan of an older commit", async () => {
    pushMerge(found);
    mergeSha = "f".repeat(40);
    containsMerge = false;
    await merge();
    await scan("s2");
    expect(ticket()).toMatchObject({ status: "In Review", github_pr_error: null });
    expect(shown()).toBe("waiting");
  });

  it("keeps waiting when a scanner fails", async () => {
    pushMerge(clean);
    await merge();
    delete tools.output.bandit;
    await expect(scan("s2")).rejects.toThrow("Scanner coverage was incomplete");
    expect(ticket()).toMatchObject({ status: "In Review", github_pr_error: null });
  });

  it("asks a person when scans cannot check the finding", async () => {
    Object.assign(finding(), { source: "csv", finding_type: "Pentest", fingerprint: "id:manual-1" });
    pushMerge(clean);
    await merge();
    await scan("s2");
    expect(ticket().status).toBe("In Review");
    expect(ticket().github_pr_error).toContain("cannot check this finding");
    expect(finding().bucket).not.toBe("Resolved");
  });

  it("changes nothing when the same merge is reported again", async () => {
    pushMerge(found);
    await merge();
    await scan("s2");
    const before = { ...ticket() };
    expect(await merge()).toBe(true);
    expect(ticket()).toEqual(before);
    expect(jira).toEqual(["In Review"]);
  });

  it("offers another fix when a person reopens the ticket", async () => {
    Object.assign(ticket(), { status: "Done", github_pr_state: "merged", findings: { bucket: "To Fix", source: "github_ai" } });
    await reopenTicket(supabaseAdmin, { projectId: "p1", ticketId: "t1", actor: { id: "u1", label: "Ann" } });
    expect(ticket().status).toBe("In Progress");
    expect(shown()).toBe("unconfirmed");
  });

  it("leaves a ticket that was already Done as it is", async () => {
    Object.assign(ticket(), { status: "Done", github_pr_state: "merged" });
    pushMerge(found);
    await merge();
    await scan("s2");
    expect(ticket()).toMatchObject({ status: "Done", github_pr_error: null });
    expect(jira).toEqual([]);
    expect(shown()).toBe("closed");
  });
});
