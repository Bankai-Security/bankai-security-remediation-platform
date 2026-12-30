import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetWorld, rpcs, table, users, type Row } from "../regression/harness.js";

vi.mock("bullmq", async () => (await import("../regression/harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("../regression/harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("../regression/harness.js")).arcjetFake);

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SHA = "a".repeat(40);
let server: Server;
let url: string;

beforeAll(async () => {
  resetWorld();
  const { createApp } = await import("../app.js");
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects/${PROJECT}/findings?format=sarif`;
}, 30_000);
afterAll(() => new Promise((resolve) => server.close(resolve)));

const finding = (id: string, extra: Row = {}) => ({ id, project_id: PROJECT, fingerprint: `semgrep:${id}`, external_id: "rule", title: "A problem", severity: "High", finding_type: "semgrep", bucket: "New Delta", source: "github_ai", source_status: null, file_path: "a.ts", line_start: 1, ...extra });

beforeEach(() => {
  resetWorld();
  users["access-1"] = { id: "user-1", email: "dev@example.com", aud: "authenticated", identities: [{}], user_metadata: {} };
  rpcs.project_role = () => "viewer";
  table("projects").push({ id: PROJECT, name: "Shop", key_prefix: "SHO", owner_id: "user-1", github_repo: "acme/shop" });
});
const get = async () => {
  const response = await fetch(url, { headers: { cookie: "bankai_at=access-1" } });
  return [response.status, await response.json() as Row] as const;
};
const scanned = () => table("scans").push({ id: "s1", project_id: PROJECT, source: "github_ai", status: "Done", scan_type: "push", commit_sha: SHA, scanner_runs: [{ scanner: "semgrep", version: "1", findings: 1, status: "complete" }], scan_complete: true });

it("exports only this project's open findings from Bankai's own scans", async () => {
  scanned();
  table("findings").push(finding("open"), finding("fixed", { bucket: "Resolved" }), finding("old", { source_status: "replaced-by-newer-rule" }), finding("uploaded", { source: "csv" }), finding("other", { project_id: "another" }));
  const [status, report] = await get();
  expect(status).toBe(200);
  const runs = report.runs as Array<{ results: Array<{ partialFingerprints: Row }> }>;
  expect(runs.flatMap((run) => run.results.map((result) => result.partialFingerprints["bankaiFingerprint/v1"]))).toEqual(["semgrep:open"]);
});

it("exports more findings than the database returns at once", async () => {
  scanned();
  for (let index = 0; index < 1_001; index++) table("findings").push(finding(String(index).padStart(5, "0")));
  const runs = (await get())[1].runs as Array<{ results: unknown[] }>;
  expect(runs[0]!.results).toHaveLength(1_001);
});

it("refuses an empty report when nothing was scanned", async () => {
  expect((await get())[0]).toBe(409);
});
