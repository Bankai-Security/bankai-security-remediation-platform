import { beforeEach, describe, expect, it, vi } from "vitest";

type Call = { table: string; op: "select" | "update" | "insert"; values?: Record<string, unknown>; filters: string[] };
const db = vi.hoisted(() => ({
  calls: [] as Call[],
  /** Returns the data a terminal call resolves with. */
  respond: (() => ({ data: null })) as (call: Call) => { data: unknown; error?: unknown },
}));

vi.mock("../../lib/supabase.js", () => {
  const builder = (table: string) => {
    const call: Call = { table, op: "select", filters: [] };
    const chain: Record<string, unknown> = {};
    const finish = () => { db.calls.push(call); return Promise.resolve({ error: null, ...db.respond(call) }); };
    for (const method of ["eq", "neq", "in", "like", "or", "is"]) {
      chain[method] = (column: string, value: unknown) => { call.filters.push(`${method}:${column}=${JSON.stringify(value)}`); return chain; };
    }
    chain.select = () => chain;
    chain.update = (values: Record<string, unknown>) => { call.op = "update"; call.values = values; return chain; };
    chain.insert = (values: Record<string, unknown>) => { call.op = "insert"; call.values = values; return chain; };
    chain.maybeSingle = finish;
    chain.single = finish;
    chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => finish().then(resolve, reject);
    return chain;
  };
  return { supabaseAdmin: { from: builder } };
});
const queue = vi.hoisted(() => ({ enqueueJenkinsRetry: vi.fn() }));
vi.mock("../../lib/queue.js", () => queue);
const kido = vi.hoisted(() => ({ kidoEnabled: vi.fn(() => true) }));
vi.mock("../integrations/kido/kido.js", () => kido);

const { resumeAfterSetupPullRequest, startAutoFix } = await import("./auto-fix.js");

const sha = "c".repeat(40);
const run = { id: "run-1", ticket_id: "t-1", commit_sha: sha, retry_count: 1, pull_request_number: 4, auto_rebuilt: false };
const ticketUpdates = () => db.calls.filter((call) => call.table === "tickets" && call.op === "update").map((call) => call.values);

beforeEach(() => {
  db.calls = [];
  db.respond = (call) => ({ data: call.op === "update" ? { id: "row" } : null });
  queue.enqueueJenkinsRetry.mockReset();
  kido.kidoEnabled.mockReturnValue(true);
});

describe("startAutoFix", () => {
  it("locks the ticket and queues Kido with the stage and its evidence", async () => {
    const result = await startAutoFix({ projectId: "p", run, stage: "deploy", log: "Container exited: Cannot find module", actorId: "u" });
    expect(result).toEqual({ status: "fixing" });
    expect(ticketUpdates()[0]).toEqual({ auto_fix_status: "fixing", auto_fix_stage: "deploy", auto_fix_message: "Attempt 2 of 5.", auto_fix_setup_pr_url: null });
    const lock = db.calls.find((call) => call.table === "tickets" && call.op === "update")!;
    expect(lock.filters).toContain(`eq:github_fix_commit_sha=${JSON.stringify(sha)}`);
    expect(lock.filters).toContain('neq:auto_fix_status="fixing"');
    expect(queue.enqueueJenkinsRetry).toHaveBeenCalledWith({ ticketId: "t-1", projectId: "p", runId: "run-1", retryCount: 2, failureLog: "Container exited: Cannot find module", stage: "deploy" });
  });

  it("keeps the CI-only retrying status for CI failures", async () => {
    await startAutoFix({ projectId: "p", run, stage: "ci", log: "AssertionError", actorId: "u" });
    expect(ticketUpdates()[0]).toMatchObject({ auto_fix_status: "fixing", ci_status: "retrying" });
  });

  it("does nothing when another attempt already holds the ticket or the commit moved on", async () => {
    db.respond = () => ({ data: null });
    expect(await startAutoFix({ projectId: "p", run, stage: "verify", log: "- smoke: 502", actorId: "u" })).toEqual({ status: "superseded" });
    expect(queue.enqueueJenkinsRetry).not.toHaveBeenCalled();
  });

  it("stops after five attempts with a message for the reviewer", async () => {
    const result = await startAutoFix({ projectId: "p", run: { ...run, retry_count: 5 }, stage: "verify", log: "- smoke: 502", actorId: "u" });
    expect(result).toEqual({ status: "stopped", message: expect.stringContaining("Kido made 5 fix attempts") });
    expect(ticketUpdates()).toEqual([{ auto_fix_status: "stopped", auto_fix_stage: "verify", auto_fix_message: expect.stringContaining("5 fix attempts"), auto_fix_setup_pr_url: null }]);
    expect(queue.enqueueJenkinsRetry).not.toHaveBeenCalled();
  });

  it("re-queues CI once for a temporary Jenkins problem", async () => {
    const result = await startAutoFix({ projectId: "p", run, stage: "ci", log: "Agent went offline during the build", actorId: "u" });
    expect(result).toEqual({ status: "rebuilding" });
    const requeue = db.calls.find((call) => call.table === "pipeline_runs" && call.op === "update")!;
    expect(requeue.values).toMatchObject({ status: "queued", conclusion: null, auto_rebuilt: true });
    expect(ticketUpdates()[0]).toMatchObject({ ci_status: "queued", auto_fix_status: "rebuilding", auto_fix_stage: "ci" });
    expect(queue.enqueueJenkinsRetry).not.toHaveBeenCalled();
  });

  it("stops deploy and verify failures when Kido is not configured", async () => {
    kido.kidoEnabled.mockReturnValue(false);
    const result = await startAutoFix({ projectId: "p", run, stage: "deploy", log: "exit 1", actorId: "u" });
    expect(result).toEqual({ status: "stopped", message: expect.stringContaining("need Kido, which is not configured") });
  });
});

describe("resumeAfterSetupPullRequest", () => {
  const waiting = { id: "t-1", github_fix_commit_sha: sha, github_pr_number: 4, github_pr_state: "open", auto_fix_stage: "deploy" };

  it("re-runs the waiting ticket's commit through the whole pipeline when the setup PR merges", async () => {
    db.respond = (call) => ({ data: call.op === "select" && call.table === "tickets" ? [waiting] : call.op === "update" ? { id: "row" } : null });
    expect(await resumeAfterSetupPullRequest("p", 7, true)).toBe(1);
    const lookup = db.calls[0]!;
    expect(lookup.filters).toEqual(['eq:project_id="p"', 'eq:auto_fix_status="waiting_setup"', 'like:auto_fix_setup_pr_url="%/pull/7"']);
    const requeue = db.calls.find((call) => call.table === "pipeline_runs" && call.op === "update")!;
    expect(requeue.values).toMatchObject({ status: "queued", deployment_status: null, verification_status: null });
    expect(requeue.filters).toContain(`eq:commit_sha=${JSON.stringify(sha)}`);
    expect(ticketUpdates()[0]).toMatchObject({ ci_status: "queued", cd_status: "not_configured", auto_fix_status: "rebuilding",
      auto_fix_message: "Setup pull request #7 merged; re-running the pipeline with the new configuration." });
  });

  it("stops the waiting ticket when the setup PR is closed without merging", async () => {
    db.respond = (call) => ({ data: call.op === "select" && call.table === "tickets" ? [waiting] : null });
    expect(await resumeAfterSetupPullRequest("p", 7, false)).toBe(0);
    expect(ticketUpdates()).toEqual([{ auto_fix_status: "stopped", auto_fix_stage: "deploy", auto_fix_setup_pr_url: null,
      auto_fix_message: expect.stringContaining("closed without merging") }]);
    expect(db.calls.some((call) => call.table === "pipeline_runs")).toBe(false);
  });
});
