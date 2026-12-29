// Client for Kido's service API (`kido serve`). Kido clones the repository at an exact commit,
// edits it until the goal is met, and returns the net change set. It never commits or pushes:
// Bankai validates the changes and commits them itself (see kido-remediation.ts).
import {
  KIDO_CONTRACT_MAJOR, KIDO_MAX_LESSONS, KIDO_RUN_ID, kidoCapabilitiesSchema, kidoResultProblems,
  type KidoCapabilities, type KidoLesson, type KidoResult, type KidoRunRequestBody, type KidoTaskType,
} from "../../../contracts/kido.js";
import { env } from "../../../env.js";
import { logger } from "../../../lib/logger.js";

export type * from "../../../contracts/kido.js";

export interface KidoRunOutcome {
  runId: string;
  /** The commit Kido actually cloned. */
  headSha: string | null;
  /** Whether Kido could execute commands when the run started. Without it, no test or build claim counts as proof. */
  sandboxReady: boolean;
  result: KidoResult;
}

export interface KidoRunRequest {
  cloneUrl: string;
  sha: string;
  token: string;
  goal: string;
  evidence?: string;
  budget?: { max_steps?: number; max_total_tokens?: number };
  taskType?: KidoTaskType;
  /** Earlier runs' `result.lesson` for this same repository, most recent first. */
  lessons?: KidoLesson[];
}

export class KidoError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "KidoError";
  }
}

export function kidoEnabled(): boolean {
  return Boolean(env.KIDO_URL && env.KIDO_SERVICE_TOKEN);
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_EVIDENCE_CHARS = 60_000;
const TOKEN_REJECTED = "Kido rejected Bankai's service token. Check KIDO_SERVICE_TOKEN on both services.";
// How often to ask Kido to resume a run its restart left `interrupted` (a private repository needs the token again).
const RESUME_INTERVAL_MS = 30_000;

function endpoint(path: string): string {
  return `${env.KIDO_URL!.replace(/\/+$/, "")}${path}`;
}

async function kidoFetch(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(endpoint(path), {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${env.KIDO_SERVICE_TOKEN}`, ...init.headers },
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new KidoError(`Kido could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return body.error ?? `HTTP ${response.status}`;
}

/** What the Kido service supports, or null for a version from before `/v1/capabilities`, which ignores the run options. */
export async function getKidoCapabilities(): Promise<KidoCapabilities | null> {
  const response = await kidoFetch("/v1/capabilities");
  if (response.status === 404) return null;
  if (response.status === 401) throw new KidoError(TOKEN_REJECTED, 401);
  if (!response.ok) throw new KidoError(`Kido could not report its capabilities: ${await errorMessage(response)}`, response.status);
  const body: unknown = await response.json().catch(() => null);
  const version = (body as { schema_version?: unknown } | null)?.schema_version;
  if (typeof version === "string" && version.split(".")[0] !== KIDO_CONTRACT_MAJOR) {
    throw new KidoError(`Kido's API version ${version.slice(0, 20)} is not supported by this version of Bankai. Update Bankai.`);
  }
  const parsed = kidoCapabilitiesSchema.safeParse(body);
  if (!parsed.success) throw new KidoError("Kido returned an invalid capabilities response.");
  return parsed.data;
}

/** Refuses a run Kido could not carry out as asked. Older services ignore unknown options without an error. */
export function assertKidoSupports(taskType: KidoTaskType | undefined, attempts: number, capabilities: KidoCapabilities | null): void {
  const options = capabilities?.run_options;
  // `remediation` is what a run without a task type does, so older services handle it too.
  if (taskType && taskType !== "remediation" && !options?.task_types.includes(taskType)) {
    throw new KidoError(`The deployed Kido version does not support ${taskType} runs. Update the Kido service, then retry.`);
  }
  if (attempts > 1 && (!options?.stop_when_proven || attempts > options.max_attempts)) {
    throw new KidoError(`The deployed Kido version does not support ${attempts} attempts per run. Update the Kido service or lower KIDO_ATTEMPTS.`);
  }
}

export async function startKidoRun(input: KidoRunRequest): Promise<string> {
  const evidence = input.evidence && input.evidence.length > MAX_EVIDENCE_CHARS
    ? `${input.evidence.slice(0, 4_000)}\n... truncated ...\n${input.evidence.slice(-(MAX_EVIDENCE_CHARS - 4_100))}`
    : input.evidence;
  const body: KidoRunRequestBody = {
    mode: "remediation",
    repo: { clone_url: input.cloneUrl, sha: input.sha, token: input.token },
    goal: input.goal,
    evidence,
    budget: input.budget,
    model: env.KIDO_MODEL,
    self_review: true,
    task_type: input.taskType,
    lessons: input.lessons?.length ? input.lessons.slice(0, KIDO_MAX_LESSONS) : undefined,
    // Several attempts multiply the cost; a run with more than one is not resumed after a Kido restart.
    attempts: env.KIDO_ATTEMPTS > 1 ? env.KIDO_ATTEMPTS : undefined,
    stop_when_proven: env.KIDO_ATTEMPTS > 1 ? true : undefined,
  };
  const response = await kidoFetch("/v1/runs", { method: "POST", body: JSON.stringify(body) });
  if (response.status === 429) throw new KidoError("Kido is at its limit of concurrent runs. Retry shortly.", 429);
  if (response.status === 401) throw new KidoError(TOKEN_REJECTED, 401);
  if (response.status !== 202) throw new KidoError(`Kido refused the run: ${await errorMessage(response)}`, response.status);
  const started = (await response.json()) as { id?: string };
  if (!started.id || !KIDO_RUN_ID.test(started.id)) throw new KidoError("Kido returned an invalid run id.");
  return started.id;
}

/** Continues a run Kido's restart left `interrupted`, from its last checkpoint. False if Kido refused. */
export async function resumeKidoRun(runId: string, token: string): Promise<boolean> {
  const response = await kidoFetch(`/v1/runs/${runId}/resume`, { method: "POST", body: JSON.stringify({ repo: { token } }) })
    .catch(() => null);
  return response?.status === 202;
}

export async function cancelKidoRun(runId: string): Promise<void> {
  await kidoFetch(`/v1/runs/${runId}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the run finishes. Resumes it (with `token`) if a Kido restart interrupted it. Cancels it on timeout. */
export async function waitForKidoResult(
  runId: string,
  options: { timeoutMs?: number; pollMs?: number; token?: string } = {},
): Promise<Omit<KidoRunOutcome, "sandboxReady">> {
  const timeoutMs = options.timeoutMs ?? env.KIDO_RUN_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 3_000;
  const deadline = Date.now() + timeoutMs;
  let transientFailures = 0;
  let lastResume = 0;
  for (;;) {
    let response: Response | null = null;
    try {
      response = await kidoFetch(`/v1/runs/${runId}/result`);
    } catch (error) {
      // A redeploy or a network blip: finished results survive restarts for 24 hours.
      if (++transientFailures > 10) throw error;
    }
    if (response?.status === 200) {
      const body = (await response.json()) as { status: string; head_sha: string | null; result: KidoResult | null };
      if (!body.result) throw new KidoError(`Kido finished the run (${body.status}) without a result.`);
      // Reported, not refused: a run that worked before the contract was written down keeps working.
      const problems = kidoResultProblems(body.result);
      if (problems.length) logger.warn({ runId, problems }, "Kido's result does not match the contract");
      return { runId, headSha: body.head_sha, result: { ...body.result, changed_files: body.result.changed_files ?? [] } };
    }
    if (response?.status === 404) {
      throw new KidoError("Kido no longer knows this run; it was probably lost in a restart. Retry remediation.", 404);
    }
    if (response && response.status !== 202) {
      if (response.status < 500 || ++transientFailures > 10) {
        throw new KidoError(`Kido result request failed: ${await errorMessage(response)}`, response.status);
      }
    } else if (response) {
      transientFailures = 0;
      const pending = (await response.json().catch(() => ({}))) as { status?: string };
      // Kido restarted mid-run. A private repository cannot be re-cloned without its token, which Kido never
      // stores, so the run waits for us to resume it from its checkpoint.
      if (pending.status === "interrupted" && options.token && Date.now() - lastResume >= RESUME_INTERVAL_MS) {
        lastResume = Date.now();
        await resumeKidoRun(runId, options.token);
      }
    }
    if (Date.now() + pollMs > deadline) {
      await cancelKidoRun(runId);
      throw new KidoError(`Kido did not finish within ${Math.round(timeoutMs / 60_000)} minutes; the run was cancelled.`);
    }
    await sleep(pollMs);
  }
}

export async function runKido(input: KidoRunRequest, options?: { timeoutMs?: number; pollMs?: number }): Promise<KidoRunOutcome> {
  const capabilities = await getKidoCapabilities();
  assertKidoSupports(input.taskType, env.KIDO_ATTEMPTS, capabilities);
  const sandboxReady = capabilities?.sandbox.ready ?? false;
  if (!sandboxReady) {
    logger.warn({ reason: capabilities?.sandbox.reason ?? "Kido does not report its capabilities" }, "Kido has no command sandbox; this run cannot prove its fix");
  }
  const runId = await startKidoRun(input);
  return { ...await waitForKidoResult(runId, { ...options, token: input.token }), sandboxReady };
}
