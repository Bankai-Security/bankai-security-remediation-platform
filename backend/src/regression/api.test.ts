import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobs, passwords, reply, resetWorld, rpcs, services, table, users, type Row } from "./harness.js";

vi.mock("bullmq", async () => (await import("./harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("./harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("./harness.js")).arcjetFake);

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SHA = "a".repeat(40);
let server: Server;
let origin: string;
let encrypt: (text: string) => string;
let role: string;

beforeAll(async () => {
  resetWorld();
  const { createApp } = await import("../app.js");
  ({ encrypt } = await import("../lib/crypto.js"));
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  resetWorld();
  role = "owner";
  users["access-1"] = { id: "user-1", email: "dev@example.com", aud: "authenticated", identities: [{}], user_metadata: { full_name: "Dev One" } };
  passwords["dev@example.com"] = { password: "Correct-horse-1", token: "access-1" };
  rpcs.project_role = () => role;
  table("projects").push({
    id: PROJECT, name: "Shop", description: null, team_name: null, key_prefix: "SHO", owner_id: "user-1", status: "not_connected", created_at: "2026-01-01T00:00:00Z",
    sla_critical_days: 7, sla_high_days: 14, sla_medium_days: 30, sla_low_days: 90, project_services: [], project_teams: [],
    jira_site: null, jira_key: null, jira_connected_at: null, github_repo: null, github_connected_at: null,
  });
});

function call(path: string, init: { method?: string; body?: unknown; form?: FormData; headers?: Record<string, string>; session?: boolean } = {}) {
  return fetch(`${origin}${path}`, {
    method: init.method ?? (init.body || init.form ? "POST" : "GET"),
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(init.session === false ? {} : { cookie: "bankai_at=access-1" }), ...init.headers },
    ...(init.form ? { body: init.form } : init.body ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
  });
}

describe("sign-in", () => {
  it("sets the session cookies and returns the user", async () => {
    const response = await call("/api/auth/login", { body: { email: "dev@example.com", password: "Correct-horse-1" }, session: false });
    expect(response.status).toBe(200);
    const cookies = response.headers.getSetCookie();
    expect(cookies.map((cookie) => cookie.split(";")[0])).toEqual(["bankai_at=access-1", "bankai_rt=refresh-1"]);
    for (const cookie of cookies) expect(cookie).toMatch(/HttpOnly.*SameSite=Lax/);
    expect(await response.json()).toMatchObject({ status: "signed_in", user: { id: "user-1", email: "dev@example.com" } });
  });

  it("rejects a wrong password, a missing session and another site's request", async () => {
    const wrong = await call("/api/auth/login", { body: { email: "dev@example.com", password: "nope" }, session: false });
    expect([wrong.status, await wrong.json()]).toEqual([401, { error: "Invalid email or password." }]);
    expect((await call("/api/auth/session", { session: false })).status).toBe(401);
    expect((await call("/api/projects", { session: false })).status).toBe(401);
    expect((await call("/api/projects", { body: { name: "X" }, headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
  });
});

describe("projects", () => {
  it("creates a project owned by the user", async () => {
    const response = await call("/api/projects", { body: { name: "Acquisitions Audit", services: ["api"] } });
    expect(response.status).toBe(201);
    expect(table("projects").at(-1)).toMatchObject({ name: "Acquisitions Audit", owner_id: "user-1", key_prefix: "AA" });
    expect(table("project_services")).toMatchObject([{ name: "api" }]);
  });

  it("hides projects the user cannot see", async () => {
    expect((await call("/api/projects/22222222-2222-4222-8222-222222222222/scans")).status).toBe(404);
  });
});

describe("findings from a CSV", () => {
  const csv = "id,title,severity,component,file_path\nCVE-2024-1,Old lodash,critical,lodash,package.json\nCVE-2024-2,Old axios,low,axios,package.json\n";
  const upload = (text = csv, name = "scan.csv") => {
    const form = new FormData();
    form.set("file", new Blob([text]), name);
    return call(`/api/projects/${PROJECT}/scans`, { form });
  };

  it("adds findings once, however often the same file is uploaded", async () => {
    const first = await upload();
    expect(first.status).toBe(201);
    expect((await first.json() as Row).scan).toMatchObject({ status: "Done", rowCount: 2, newDeltaCount: 2, changedCount: 0 });
    expect(table("findings").map((row) => [row.title, row.severity, row.bucket])).toEqual([["Old lodash", "Critical", "New Delta"], ["Old axios", "Low", "New Delta"]]);
    expect((await (await upload()).json() as Row).scan).toMatchObject({ newDeltaCount: 0 });
    expect(table("findings")).toHaveLength(2);
    expect(table("projects")[0]!.status).toBe("active");
  });

  it("refuses other files and people who may only read", async () => {
    expect((await upload(csv, "scan.txt")).status).toBe(400);
    role = "viewer";
    expect((await upload()).status).toBe(403);
    expect(table("findings")).toHaveLength(0);
  });
});

describe("tickets", () => {
  const FINDING = "33333333-3333-4333-8333-333333333333";
  beforeEach(() => {
    table("findings").push({ id: FINDING, project_id: PROJECT, fingerprint: "trivy:1", title: "Old lodash", service: null, severity: "High", sla_due_date: "2026-02-01", external_id: "CVE-2024-1", source: "github_ai", bucket: "New Delta", tickets: [] });
    rpcs.create_project_ticket = (args) => {
      const ticket = { id: "44444444-4444-4444-8444-444444444444", key: "SHO-101", project_id: args.p_project_id, finding_id: args.p_finding_id, title: args.p_title, severity: args.p_severity, status: "Open", due_date: args.p_due_date };
      table("tickets").push(ticket);
      return ticket;
    };
  });
  const create = () => call(`/api/projects/${PROJECT}/tickets`, { body: { findingIds: [FINDING] } });

  it("creates a ticket and queues its fix", async () => {
    const response = await create();
    expect(response.status).toBe(201);
    expect(table("tickets")).toMatchObject([{ key: "SHO-101", status: "In Progress" }]);
    expect(jobs).toMatchObject([{ queue: "fix-pr", name: "fix-pr", data: { ticketId: "44444444-4444-4444-8444-444444444444", projectId: PROJECT } }]);
  });

  it("creates the Jira issue, and keeps the ticket when Jira is down", async () => {
    Object.assign(table("projects")[0]!, { jira_site: "shop.atlassian.net", jira_key: "SEC", jira_email: "dev@example.com", jira_api_token_enc: encrypt("jira-token"), jira_connected_at: "2026-01-01" });
    let up = true;
    const issues: any[] = [];
    services["https://shop.atlassian.net"] = (path, method, body) => {
      if (path.startsWith("/rest/agile")) return reply({ values: [] });
      if (path === "/rest/api/3/issue" && method === "POST") {
        if (!up) return reply({ errorMessages: ["Jira is down"] }, 503);
        issues.push(body.fields);
        return reply({ key: "SEC-7" }, 201);
      }
      return reply({ transitions: [] });
    };
    await create();
    expect(issues).toMatchObject([{ project: { key: "SEC" }, summary: "[Unassigned] Old lodash", issuetype: { name: "Bug" }, duedate: "2026-02-01" }]);
    expect(table("tickets")).toMatchObject([{ jira_issue_key: "SEC-7", jira_issue_url: "https://shop.atlassian.net/browse/SEC-7", jira_sync_error: null }]);

    up = false;
    table("tickets").length = 0;
    expect((await create()).status).toBe(201);
    expect(table("tickets")).toMatchObject([{ key: "SHO-101", jira_sync_error: "Jira is down" }]);
  });
});

describe("GitHub webhooks", () => {
  beforeEach(() => {
    Object.assign(table("projects")[0]!, { github_repo: "acme/shop", github_default_branch: "main", github_connected_at: "2026-01-01", github_webhook_secret_enc: encrypt("hook-secret") });
  });
  const deliver = (event: string, payload: unknown, secret = "hook-secret") => {
    const body = JSON.stringify(payload);
    return call(`/api/webhooks/github/${PROJECT}`, { body, session: false, headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } });
  };

  it("queues one scan per pushed commit of the default branch", async () => {
    const push = { ref: "refs/heads/main", after: SHA };
    expect((await deliver("push", push)).status).toBe(202);
    expect((await deliver("push", push)).status).toBe(202);
    expect(table("scans")).toMatchObject([{ status: "Queued", trigger_type: "webhook", scan_type: "push", commit_sha: SHA }]);
    expect(jobs.map((job) => [job.queue, job.name, job.options.jobId])).toEqual(Array(2).fill(["repo-scan", "scan", `webhook-${PROJECT}-${SHA}`]));
    expect(jobs[0]!.data).toEqual({ scanId: table("scans")[0]!.id, projectId: PROJECT, triggerType: "webhook", headSha: SHA });
  });

  it("ignores Bankai's own branches and refuses a wrong signature", async () => {
    expect(await (await deliver("push", { ref: "refs/heads/remediation/x", after: SHA })).json()).toEqual({ ignored: true });
    expect((await deliver("push", { ref: "refs/heads/main", after: SHA }, "guess")).status).toBe(401);
    expect(jobs).toEqual([]);
  });
});
