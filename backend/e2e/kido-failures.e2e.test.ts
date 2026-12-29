// What Bankai does when Kido refuses, fails, takes too long or restarts, against the real Kido service.
// Every answer is also compared with the written contract. Setup is the same as for playground.e2e.test.ts.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { z } from "zod";
import { kidoErrorSchema, kidoResumeRequestSchema, kidoRunFinishedSchema, kidoRunPendingSchema, kidoRunStartedSchema } from "../src/contracts/kido.js";

const TOKEN = "e2e-service-token-0123456789";
const HOLD = "HOLD-THIS-RUN";
const temp = mkdtempSync(join(tmpdir(), "bankai-e2e-"));
const repo = join(temp, "repo");
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8" }).trim();

let port = 0;
let sha = "";
let kido: ChildProcess;
let log = "";
let lib: typeof import("../src/modules/integrations/kido/kido.js") & typeof import("../src/modules/remediation/kido-remediation.js");

async function start(hold: boolean) {
  const edits = [{ path: "package.json", old_text: "4.17.15", new_text: "4.17.21" }];
  kido = spawn(process.env.KIDO_PYTHON || "python", [fileURLToPath(new URL("./kido_server.py", import.meta.url)), String(port), join(temp, "results"), JSON.stringify(edits)],
    { env: { ...process.env, KIDO_SERVICE_TOKEN: TOKEN, KIDO_SANDBOX_IMAGE: "", E2E_HOLD: hold ? "1" : "", GIT_CONFIG_GLOBAL: join(temp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  kido.stdout!.on("data", (chunk) => { log += chunk; });
  kido.stderr!.on("data", (chunk) => { log += chunk; });
  kido.on("error", (error) => { log += error.message; });
  for (let i = 0; i < 100 && kido.exitCode === null; i++) {
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((response) => response.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Kido did not start. Install its server in KIDO_PYTHON.\n${log.slice(-2000)}`);
}

async function stop() {
  if (!kido || kido.exitCode !== null || kido.signalCode !== null) return;
  const closed = new Promise((resolve) => kido.once("close", resolve));
  kido.kill("SIGKILL"); // as when a container is replaced: nothing is cleaned up
  await closed;
}

/** Kido's raw answer, which must follow the contract. */
async function ask(path: string, status: number, schema: z.ZodType, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${TOKEN}` }, ...init });
  const body: any = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(schema.safeParse(body).error?.issues ?? []).toEqual([]);
  return body;
}

const request = (goal: string, commit = sha) => ({ cloneUrl: repo, sha: commit, token: "repository-token", goal });

beforeAll(async () => {
  mkdirSync(repo);
  mkdirSync(join(temp, "results"));
  // Kido's service runs on Linux. Without this, Git for Windows rewrites line endings in its clone.
  writeFileSync(join(temp, "gitconfig"), "[core]\n\tautocrlf = false\n");
  writeFileSync(join(repo, "package.json"), '{ "dependencies": { "lodash": "4.17.15" } }\n');
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "vulnerable");
  sha = git("rev-parse", "HEAD");
  port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      server.close(() => resolve(address.port));
    });
  });
  vi.stubEnv("KIDO_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("KIDO_SERVICE_TOKEN", TOKEN);
  await start(true);
  lib = { ...await import("../src/modules/integrations/kido/kido.js"), ...await import("../src/modules/remediation/kido-remediation.js") };
});

afterAll(async () => {
  await stop();
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  vi.unstubAllEnvs();
});

it("explains a service token Kido does not accept", async () => {
  await ask("/v1/capabilities", 401, kidoErrorSchema, { headers: {} });
  vi.stubEnv("KIDO_SERVICE_TOKEN", "another-service-token-0123456789");
  vi.resetModules();
  const wrong = await import("../src/modules/integrations/kido/kido.js");
  await expect(wrong.runKido(request("Upgrade lodash"))).rejects.toThrow(/rejected Bankai's service token/);
  vi.stubEnv("KIDO_SERVICE_TOKEN", TOKEN);
});

it("passes on why Kido refused a request", async () => {
  await expect(lib.startKidoRun(request(" "))).rejects.toThrow("Kido refused the run: goal is required");
});

it("commits nothing when Kido cannot fetch the commit, and says why without the token", async () => {
  const outcome = await lib.runKido(request("Upgrade lodash", "f".repeat(40)), { pollMs: 100 });
  const finished = await ask(`/v1/runs/${outcome.runId}/result`, 200, kidoRunFinishedSchema);
  expect(finished).toMatchObject({ status: "failed", head_sha: null });
  const decision = lib.decideKidoOutcome(outcome);
  expect(decision).toMatchObject({ action: "stop", message: expect.stringMatching(/^Kido failed: git fetch failed.*Nothing was committed\.$/s) });
  expect(JSON.stringify([decision, finished])).not.toContain("repository-token");
});

it("reports a run Kido does not know", async () => {
  const unknown = "0".repeat(32);
  await ask(`/v1/runs/${unknown}/result`, 404, kidoErrorSchema);
  await expect(lib.waitForKidoResult(unknown, { pollMs: 50 })).rejects.toThrow(/no longer knows this run/);
});

it("cancels a run that takes too long, so it stops costing money", async () => {
  const id = await lib.startKidoRun(request(HOLD));
  await expect(lib.waitForKidoResult(id, { timeoutMs: 1_500, pollMs: 100 })).rejects.toThrow(/the run was cancelled/);
  await vi.waitFor(async () => {
    expect(await ask(`/v1/runs/${id}/result`, 200, kidoRunFinishedSchema)).toMatchObject({ status: "cancelled", result: { status: "cancelled" } });
  }, { timeout: 10_000, interval: 200 });
});

it("resumes a run after Kido restarts, on the same commit", async () => {
  const id = await lib.startKidoRun(request(HOLD));
  await vi.waitFor(async () => {
    expect(await ask(`/v1/runs/${id}`, 200, kidoRunStartedSchema)).toMatchObject({ status: "running", head_sha: sha });
  }, { timeout: 10_000, interval: 100 });
  expect(await ask(`/v1/runs/${id}/result`, 202, kidoRunPendingSchema)).toEqual({ status: "running" });
  await stop();
  await start(false);
  expect(await ask(`/v1/runs/${id}/result`, 202, kidoRunPendingSchema)).toEqual({ status: "interrupted" });

  const sent: string[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.endsWith("/resume")) sent.push(String(init?.body));
    return real(url, init);
  });
  const outcome = await lib.waitForKidoResult(id, { timeoutMs: 20_000, pollMs: 100, token: "repository-token" }).finally(() => vi.unstubAllGlobals());
  expect(sent).toHaveLength(1);
  expect(kidoResumeRequestSchema.parse(JSON.parse(sent[0]!))).toEqual({ repo: { token: "repository-token" } });
  expect(outcome).toMatchObject({ headSha: sha, result: { status: "completed", changed_files: [{ path: "package.json", content: '{ "dependencies": { "lodash": "4.17.21" } }\n' }] } });
  await ask(`/v1/runs/${id}/resume`, 409, kidoErrorSchema, { method: "POST", body: "{}" });
});
