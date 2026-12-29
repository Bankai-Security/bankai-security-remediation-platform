import { beforeEach, describe, expect, it, vi } from "vitest";
import { blobSha, FakeRepo, reply, repos, resetWorld, services, table, tools, type Row } from "./harness.js";

vi.mock("bullmq", async () => (await import("./harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("./harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("./harness.js")).arcjetFake);
vi.mock("node:child_process", async () => (await import("./harness.js")).childProcessFake);

process.env.KIDO_URL = "http://kido.test";
process.env.KIDO_SERVICE_TOKEN = "kido-service-token";
const { processFixPrJob } = await import("../jobs/fix-pr.job.js");
const { encrypt } = await import("../lib/crypto.js");

const files = { "requirements.txt": "flask==1.0\nrequests==2.0\n", "app.py": "run(user_input)\n" };
let repo: FakeRepo;
let ticket: Row;
let finding: Row;
const project = () => table("projects")[0]!;
const run = () => processFixPrJob({ id: "job-1", data: { ticketId: "t1", projectId: "p1" } } as never);
/** What a refused fix must leave alone. */
const untouched = () => expect([Object.keys(repo.branches), repo.pulls, repo.messages]).toEqual([["main"], [], []]);

beforeEach(() => {
  resetWorld();
  repo = repos["acme/shop"] = new FakeRepo("acme/shop", files);
  table("projects").push({ id: "p1", github_repo: "acme/shop", github_token_enc: encrypt("gh-token"), github_default_branch: "main", github_connected_at: "2026-01-01", verification_provider: "jenkins", jenkins_deployment_config: { enabled: true } });
  finding = { id: "f1", project_id: "p1", fingerprint: "csv:1", external_id: "CVE-2023-30861", title: "Flask session leak", severity: "High", source: "csv", component: "flask", cwe: "CWE-539", file_path: "requirements.txt", line_start: 1, line_end: 1, description: "Old Flask", finding_type: null, affected_packages: "flask", fixed_versions: "2.2.5", bucket: "In Progress" };
  ticket = { id: "t1", project_id: "p1", key: "SHO-101", status: "Open", github_branch_name: null, github_pr_number: null, github_pr_low_confidence: false, github_fix_commit_sha: null, jira_issue_key: null, finding_id: "f1", findings: finding };
  table("tickets").push(ticket);
  table("findings").push(finding);
});

describe("fixing a dependency", () => {
  it("pins the version, opens a pull request and queues Jenkins", async () => {
    await run();
    expect(repo.pulls).toHaveLength(1);
    const pull = repo.pulls[0]!;
    expect(pull.head).toMatch(/^remediation\//);
    expect(pull).toMatchObject({ base: "main", title: "Fix: Flask session leak" });
    expect(pull.body).toContain("A human must review and merge this pull request");
    expect(pull.body).toContain("- Ticket: SHO-101");
    expect(repo.files(pull.head)).toEqual({ ...files, "requirements.txt": "flask==2.2.5\nrequests==2.0\n" });
    expect(repo.files("main")).toEqual(files);
    expect(ticket).toMatchObject({ status: "In Review", github_pr_number: 1, github_pr_state: "open", github_pr_error: null, github_fix_commit_sha: repo.branches[pull.head], ci_status: "queued" });
    expect(table("pipeline_runs")).toMatchObject([{ ticket_id: "t1", project_id: "p1", workflow_file: "Jenkinsfile", head_branch: pull.head, commit_sha: ticket.github_fix_commit_sha, pull_request_number: 1, status: "queued", retry_count: 0, automation_version: 1 }]);
  });

  it("does nothing more when the job runs again", async () => {
    await run();
    await run();
    expect([repo.pulls.length, repo.messages.length, table("pipeline_runs").length]).toEqual([1, 1, 1]);
  });

  it("opens the pull request for a fix that was already committed", async () => {
    const branch = "remediation/earlier";
    repo.commit(branch, { ...files, "requirements.txt": "flask==2.2.5\n" });
    Object.assign(ticket, { github_branch_name: branch, github_fix_commit_sha: repo.branches[branch] });
    await run();
    expect(repo.messages).toEqual([]);
    expect(repo.pulls).toMatchObject([{ head: branch }]);
  });

  it("asks for setup when the project has no CI", async () => {
    project().verification_provider = "none";
    await run();
    expect(ticket).toMatchObject({ ci_status: "pending_setup", ci_error: "No CI provider is configured for this project. Choose Jenkins or hosted CI in Settings." });
    expect(table("pipeline_runs")).toEqual([]);
  });
});

describe("refusing to fix", () => {
  it.each([
    ["GitHub is not connected", () => { project().github_connected_at = null; }, "GitHub is not connected for this project, so remediation cannot start."],
    ["the path leaves the repository", () => { finding.file_path = "../../etc/passwd"; }, "The finding target is not a safe repository-relative path; no remediation was attempted."],
    ["there is no path", () => { finding.file_path = null; }, "This finding has no file path, so remediation cannot start."],
    ["the file is gone", () => { finding.file_path = "gone.txt"; }, "The finding target \"gone.txt\" is not present on the current default branch."],
  ])("explains itself when %s", async (_name, arrange, message) => {
    arrange();
    await run();
    expect(ticket.github_pr_error).toContain(message);
    untouched();
  });

  it("never overwrites commits a person pushed", async () => {
    const branch = "remediation/mine";
    repo.commit(branch, { ...files, "app.py": "my own work\n" });
    ticket.github_branch_name = branch;
    await run();
    expect(ticket.github_pr_error).toContain("This branch already has commits");
    expect(repo.files(branch)["app.py"]).toBe("my own work\n");
    expect(repo.pulls).toEqual([]);
  });

  it("leaves finished tickets alone", async () => {
    ticket.status = "Done";
    await run();
    expect(ticket).toMatchObject({ status: "Done", github_pr_number: null });
    untouched();
  });
});

describe("a finding that came from a scanner", () => {
  beforeEach(() => {
    Object.assign(finding, { finding_type: "semgrep", external_id: "python.exec", title: "exec on input", component: null, affected_packages: null, file_path: "app.py", fixed_versions: null });
    tools.files = files;
    tools.output = { trivy: {}, semgrep: { results: [] }, gitleaks: [], bandit: { results: [] }, pip: { install: [] }, "pip-audit": { dependencies: [] }, "osv-scanner": {} };
  });

  it("is resolved when a complete scan no longer finds it", async () => {
    // Bankai scans the current commit, then the one where the finding was last seen. Semgrep names the files it read.
    finding.commit_sha = repo.branches.main;
    repo.commit("main", { ...files, "app.py": "run([user_input])\n" });
    const answers = [{ results: [], paths: { scanned: ["app.py"] } }, { results: [{ check_id: "python.exec", path: "app.py", start: { line: 1 }, extra: { message: "exec on input", severity: "ERROR" } }] }];
    tools.output.semgrep = { toJSON: () => answers.shift() };
    await run();
    expect(ticket).toMatchObject({ status: "Done", github_pr_state: "resolved_externally", github_pr_error: null });
    expect(finding.bucket).toBe("Resolved");
    untouched();
  });

  it("stays open when its scanner fails", async () => {
    delete tools.output.semgrep;
    await run();
    expect(ticket.status).toBe("In Progress");
    expect(ticket.github_pr_error).toContain("Could not verify this finding because semgrep failed");
    expect(finding.bucket).toBe("In Progress");
    untouched();
  });
});

describe("a fix written by Kido", () => {
  const RUN = "0".repeat(32);
  let requests: Array<{ path: string; body: Row }>;
  let result: Row;
  beforeEach(() => {
    Object.assign(finding, { file_path: "app.py", title: "exec on input", affected_packages: null, component: null, fixed_versions: null, cwe: "CWE-95" });
    requests = [];
    result = {
      status: "completed", summary: "Stopped running user input.", steps: 4, escalation: null, violations: [], usage: {}, checks: [], review: { verdict: "approve" }, pr_description: null,
      changed_files: [{ path: "app.py", op: "modify", diff: "", content: "show(user_input)\n", before_sha: blobSha(files["app.py"]) }], lesson: { commands: ["pytest"] },
    };
    services["http://kido.test"] = (path, method, body) => {
      if (method === "POST") requests.push({ path, body });
      if (path === "/v1/capabilities") return reply({ schema_version: "1.0", run_options: { task_types: ["remediation", "security_fix"], max_attempts: 3, max_lessons: 6, stop_when_proven: true }, sandbox: { ready: false } });
      if (path === "/v1/runs") return reply({ id: RUN }, 202);
      if (path === `/v1/runs/${RUN}/result`) return reply({ status: result.status, head_sha: repo.branches.main, result });
      return reply({ error: "not found" }, 404);
    };
  });

  it("asks for the pinned commit and commits what Kido returned", async () => {
    await run();
    expect(requests).toMatchObject([{ path: "/v1/runs", body: { mode: "remediation", repo: { clone_url: "https://github.com/acme/shop.git", sha: repo.branches.main, token: "gh-token" }, self_review: true, task_type: "security_fix" } }]);
    expect(repo.files(repo.pulls[0]!.head)["app.py"]).toBe("show(user_input)\n");
    expect(repo.pulls[0]!.body).toContain("- Engine: Kido");
    // Kido could not run anything, so the pull request must not claim a test.
    expect(repo.pulls[0]!.body).toMatch(/not tested/i);
    expect(table("kido_lessons")).toMatchObject([{ project_id: "p1", repository: "acme/shop", lesson: { commands: ["pytest"] } }]);
  });

  it("keeps a changed script executable", async () => {
    repo.executable.add("app.py");
    await run();
    expect(repo.files(repo.pulls[0]!.head)["app.py"]).toBe("show(user_input)\n");
    expect([...repo.executable]).toEqual(["app.py"]);
  });

  it("commits nothing when Kido edits the pipeline or an unexpected version of a file", async () => {
    result.changed_files = [{ path: "Jenkinsfile", op: "create", diff: "", content: "x", before_sha: null }];
    await run();
    expect(ticket.github_pr_error).toContain("Kido's changes were not committed.");
    result.changed_files = [{ path: "app.py", op: "modify", diff: "", content: "x", before_sha: "f".repeat(40) }];
    await run();
    expect(ticket.github_pr_error).toContain("Kido's changes were not committed.");
    expect([repo.pulls, repo.messages]).toEqual([[], []]);
  });

  it("says so when Kido is down", async () => {
    services["http://kido.test"] = () => reply({ error: "starting" }, 503);
    await run();
    expect(ticket.github_pr_error).toBe("Kido could not report its capabilities: starting No repository changes were made.");
    expect(repo.pulls).toEqual([]);
  });
});
