import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { kidoRunRequestSchema } from "../../../contracts/kido.js";

vi.mock("../../../env.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../env.js")>();
  return { env: { ...original.env, KIDO_URL: "https://kido.test/", KIDO_SERVICE_TOKEN: "service-token-0123456789", KIDO_MODEL: undefined, KIDO_RUN_TIMEOUT_MS: 60_000 } };
});

const { assertKidoSupports, getKidoCapabilities, KidoError, kidoEnabled, runKido, startKidoRun, waitForKidoResult } = await import("./kido.js");

const RUN_ID = "0123456789abcdef0123456789abcdef";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const capabilities = {
  schema_version: "1.0", sandbox: { ready: true, reason: null },
  run_options: { task_types: ["bug_fix", "feature", "remediation", "security_fix"], max_attempts: 3, max_lessons: 6, stop_when_proven: true },
};
const result = { status: "completed", summary: "Bumped lodash", changed_files: [], steps: 4, escalation: null, violations: [], usage: {}, checks: [], review: null, pr_description: null };

describe("kido client", () => {
  const fetchMock = vi.fn();
  beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
  afterEach(() => vi.unstubAllGlobals());

  it("is enabled by KIDO_URL and token", () => {
    expect(kidoEnabled()).toBe(true);
  });

  it("starts a remediation run with the pinned commit and bearer token", async () => {
    fetchMock.mockResolvedValueOnce(json(202, { id: RUN_ID }));
    const id = await startKidoRun({ cloneUrl: "https://github.com/acme/app.git", sha: "a".repeat(40), token: "ghs_x", goal: "Fix it", evidence: "log" });
    expect(id).toBe(RUN_ID);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://kido.test/v1/runs");
    expect(init.headers.authorization).toBe("Bearer service-token-0123456789");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ mode: "remediation", goal: "Fix it", evidence: "log", self_review: true,
      repo: { clone_url: "https://github.com/acme/app.git", sha: "a".repeat(40), token: "ghs_x" } });
    expect(kidoRunRequestSchema.safeParse(body).success).toBe(true);
  });

  it("trims very large evidence, keeping the start and the end", async () => {
    fetchMock.mockResolvedValueOnce(json(202, { id: RUN_ID }));
    await startKidoRun({ cloneUrl: "https://github.com/a/b.git", sha: "a".repeat(40), token: "t", goal: "g", evidence: `HEAD${"x".repeat(100_000)}TAIL` });
    const evidence = JSON.parse(fetchMock.mock.calls[0]![1].body).evidence as string;
    expect(evidence.length).toBeLessThan(61_000);
    expect(evidence.startsWith("HEAD")).toBe(true);
    expect(evidence.endsWith("TAIL")).toBe(true);
  });

  it("explains refusals", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: "Too many active runs" }));
    await expect(startKidoRun({ cloneUrl: "u", sha: "s", token: "t", goal: "g" })).rejects.toThrow(/concurrent runs/);
    fetchMock.mockResolvedValueOnce(json(401, { error: "Unauthorized" }));
    await expect(startKidoRun({ cloneUrl: "u", sha: "s", token: "t", goal: "g" })).rejects.toThrow(/service token/);
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(startKidoRun({ cloneUrl: "u", sha: "s", token: "t", goal: "g" })).rejects.toBeInstanceOf(KidoError);
  });

  it("polls until the result is ready, riding out a restart", async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, capabilities))
      .mockResolvedValueOnce(json(202, { id: RUN_ID }))
      .mockResolvedValueOnce(json(202, { status: "running" }))
      .mockResolvedValueOnce(json(503, { error: "restarting" }))
      .mockResolvedValueOnce(json(200, { status: "completed", head_sha: "b".repeat(40), result }));
    const outcome = await runKido({ cloneUrl: "u", sha: "b".repeat(40), token: "t", goal: "g" }, { pollMs: 1 });
    expect(outcome).toMatchObject({ runId: RUN_ID, headSha: "b".repeat(40), sandboxReady: true, result: { status: "completed", summary: "Bumped lodash" } });
    expect(fetchMock.mock.calls[2]![0]).toBe(`https://kido.test/v1/runs/${RUN_ID}/result`);
  });

  it("sends the task type and the repository's lessons", async () => {
    fetchMock.mockResolvedValueOnce(json(202, { id: RUN_ID }));
    const lessons = Array.from({ length: 8 }, (_, index) => ({ version: 1, n: index }));
    await startKidoRun({ cloneUrl: "u", sha: "s", token: "t", goal: "g", taskType: "security_fix", lessons });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.task_type).toBe("security_fix");
    expect(body.lessons).toHaveLength(6);
    expect(body.lessons[0]).toEqual({ version: 1, n: 0 });
    expect(body.attempts).toBeUndefined();
  });

  it("resumes a run that a Kido restart interrupted, with the repository token", async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, capabilities))
      .mockResolvedValueOnce(json(202, { id: RUN_ID }))
      .mockResolvedValueOnce(json(202, { status: "interrupted" }))
      .mockResolvedValueOnce(json(202, { id: RUN_ID, status: "starting" }))
      .mockResolvedValueOnce(json(202, { status: "running" }))
      .mockResolvedValueOnce(json(200, { status: "completed", head_sha: "b".repeat(40), result }));
    const outcome = await runKido({ cloneUrl: "u", sha: "b".repeat(40), token: "ghs_secret", goal: "g" }, { pollMs: 1 });
    expect(outcome.result.status).toBe("completed");
    const [url, init] = fetchMock.mock.calls[3]!;
    expect(url).toBe(`https://kido.test/v1/runs/${RUN_ID}/resume`);
    expect(JSON.parse(init.body)).toEqual({ repo: { token: "ghs_secret" } });
  });

  it("refuses a security fix on a Kido version that would ignore the task type", async () => {
    fetchMock.mockResolvedValueOnce(json(404, { detail: "Not Found" }));
    await expect(runKido({ cloneUrl: "u", sha: "s", token: "t", goal: "g", taskType: "security_fix" })).rejects.toThrow(/does not support security_fix/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still runs dependency work on an older Kido version, without counting it as tested", async () => {
    fetchMock
      .mockResolvedValueOnce(json(404, {}))
      .mockResolvedValueOnce(json(202, { id: RUN_ID }))
      .mockResolvedValueOnce(json(200, { status: "completed", head_sha: null, result }));
    const outcome = await runKido({ cloneUrl: "u", sha: "s", token: "t", goal: "g", taskType: "remediation" }, { pollMs: 1 });
    expect(outcome.sandboxReady).toBe(false);
  });

  it("refuses more attempts than Kido supports", () => {
    expect(() => assertKidoSupports("remediation", 3, capabilities)).not.toThrow();
    expect(() => assertKidoSupports("remediation", 4, capabilities)).toThrow(/4 attempts/);
    expect(() => assertKidoSupports("remediation", 2, null)).toThrow(/2 attempts/);
  });

  it("refuses unknown API versions and malformed capabilities", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ...capabilities, schema_version: "2.0" }));
    await expect(getKidoCapabilities()).rejects.toThrow(/version 2\.0 is not supported/);
    fetchMock.mockResolvedValueOnce(json(200, { ...capabilities, sandbox: {} }));
    await expect(getKidoCapabilities()).rejects.toThrow(/invalid capabilities/);
    fetchMock.mockResolvedValueOnce(json(200, { ...capabilities, schema_version: "1.4", added_later: true }));
    await expect(getKidoCapabilities()).resolves.toMatchObject({ schema_version: "1.4" });
    fetchMock.mockResolvedValueOnce(json(401, { error: "Unauthorized" }));
    await expect(getKidoCapabilities()).rejects.toThrow(/service token/);
  });

  it("reports a lost run", async () => {
    fetchMock.mockResolvedValueOnce(json(404, { error: "Unknown run" }));
    await expect(waitForKidoResult(RUN_ID, { pollMs: 1 })).rejects.toThrow(/restart/);
  });

  it("cancels the run when it takes too long", async () => {
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/cancel") ? json(200, {}) : json(202, { status: "running" })));
    await expect(waitForKidoResult(RUN_ID, { timeoutMs: 5, pollMs: 2 })).rejects.toThrow(/did not finish/);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith(`/v1/runs/${RUN_ID}/cancel`))).toBe(true);
  });
});
