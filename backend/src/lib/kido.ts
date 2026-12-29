// Client for Kido's service API (`kido serve`). Kido clones the repository at an exact commit,
// edits it until the goal is met, and returns the net change set. It never commits or pushes:
// Bankai validates the changes and commits them itself (see kido-remediation.ts).
import { z } from "zod";
import { env } from "../env.js";
import { logger } from "./logger.js";

export type KidoRunStatus =
  | "completed" | "no_change" | "escalated" | "guard_rejected" | "gave_up" | "budget_exhausted" | "cancelled" | "error";

export interface KidoChangedFile {
  path: string;
  op: "create" | "modify" | "delete";
  diff: string;
  content: string | null;
  /** Git blob SHA of the file Kido started from; null for created files. */
  before_sha: string | null;
}

export interface KidoEscalation {
  kind: "pipeline_file";
  path: string;
  proposed_content: string;
  current_content: string | null;
  reason: string;
}

/** What a run established about the repository (commands that worked, missing tools, where the fix went).
 * Opaque to Bankai: kept per project and repository and sent back to later runs as `lessons`. */
export type KidoLesson = Record<string, unknown>;

/** Kido's task types. `security_fix` is for a vulnerability in the project's own code: Kido reproduces it,
 * localizes it from the advisory and writes a bypass check. `remediation` covers dependency, CI and deployment work. */
export type KidoTaskType = "remediation" | "security_fix" | "bug_fix" | "feature";

export interface KidoRegressionTest {
  verified?: boolean;
  command?: string;
  tests?: string[];
  exit_with_fix?: number | null;
  exit_without_fix?: number | null;
}

export interface KidoResult {
  status: KidoRunStatus;
  summary: string;
  changed_files: KidoChangedFile[];
  steps: number;
  escalation: KidoEscalation | null;
  violations: string[];
  usage: Record<string, number | boolean>;
  checks: Array<{ path: string; ok: boolean; kind: string; hard: boolean; errors: Array<{ line?: number; message: string }> }>;
  /** `error` says why the review could not run when the verdict is "unavailable". */
  review: { verdict: "approve" | "revise" | "unavailable"; issues?: string[]; revisions?: number; error?: string } | null;
  pr_description: string | null;
  /** Fields below come from newer Kido versions; older services omit them. */
  regression_test?: KidoRegressionTest | null;
  test_comparison?: { new_failures?: string[]; already_failing?: string[]; command?: string } | null;
  reproduction_checks?: Array<{ kind?: string; command?: string; verified?: boolean }> | null;
  build_check?: { status?: "ok" | "broken" | "unavailable"; checks?: unknown[] } | null;
  variants?: unknown[] | null;
  attempts?: unknown[] | null;
  chosen_attempt?: number | null;
  shrunk?: { removed?: unknown[] } & Record<string, unknown> | null;
  lesson?: KidoLesson | null;
}

export interface KidoRunOutcome {
  runId: string;
  /** The commit Kido actually cloned. */
  headSha: string | null;
  /** Whether Kido could execute commands when the run started. Without it, no test or build claim counts as proof. */
  sandboxReady: boolean;
  result: KidoResult;
}

const capabilitiesSchema = z.object({
  schema_version: z.string().regex(/^\d+\.\d+$/),
  run_options: z.object({
    task_types: z.array(z.string()),
    max_attempts: z.number().int(),
    max_lessons: z.number().int(),
    stop_when_proven: z.boolean(),
  }),
  sandbox: z.object({ ready: z.boolean(), reason: z.string().nullish() }),
});
export type KidoCapabilities = z.infer<typeof capabilitiesSchema>;
const CAPABILITIES_MAJOR = "1";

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
const MAX_LESSONS = 6;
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
  if (typeof version === "string" && version.split(".")[0] !== CAPABILITIES_MAJOR) {
    throw new KidoError(`Kido's API version ${version.slice(0, 20)} is not supported by this version of Bankai. Update Bankai.`);
  }
  const parsed = capabilitiesSchema.safeParse(body);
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
  const response = await kidoFetch("/v1/runs", {
    method: "POST",
    body: JSON.stringify({
      mode: "remediation",
      repo: { clone_url: input.cloneUrl, sha: input.sha, token: input.token },
      goal: input.goal,
      evidence,
      budget: input.budget,
      model: env.KIDO_MODEL,
      self_review: true,
      task_type: input.taskType,
      lessons: input.lessons?.length ? input.lessons.slice(0, MAX_LESSONS) : undefined,
      // Several attempts multiply the cost; a run with more than one is not resumed after a Kido restart.
      attempts: env.KIDO_ATTEMPTS > 1 ? env.KIDO_ATTEMPTS : undefined,
      stop_when_proven: env.KIDO_ATTEMPTS > 1 ? true : undefined,
    }),
  });
  if (response.status === 429) throw new KidoError("Kido is at its limit of concurrent runs. Retry shortly.", 429);
  if (response.status === 401) throw new KidoError(TOKEN_REJECTED, 401);
  if (response.status !== 202) throw new KidoError(`Kido refused the run: ${await errorMessage(response)}`, response.status);
  const body = (await response.json()) as { id?: string };
  if (!body.id || !/^[0-9a-f]{32}$/.test(body.id)) throw new KidoError("Kido returned an invalid run id.");
  return body.id;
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
