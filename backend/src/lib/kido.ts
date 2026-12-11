// Client for Kido's service API (`kido serve`). Kido clones the repository at an exact commit,
// edits it until the goal is met, and returns the net change set. It never commits or pushes:
// Bankai validates the changes and commits them itself (see kido-remediation.ts).
import { env } from "../env.js";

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
}

export interface KidoRunOutcome {
  runId: string;
  /** The commit Kido actually cloned. */
  headSha: string | null;
  result: KidoResult;
}

export interface KidoRunRequest {
  cloneUrl: string;
  sha: string;
  token: string;
  goal: string;
  evidence?: string;
  budget?: { max_steps?: number; max_total_tokens?: number };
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
    }),
  });
  if (response.status === 429) throw new KidoError("Kido is at its limit of concurrent runs. Retry shortly.", 429);
  if (response.status === 401) throw new KidoError("Kido rejected Bankai's service token. Check KIDO_SERVICE_TOKEN on both services.", 401);
  if (response.status !== 202) throw new KidoError(`Kido refused the run: ${await errorMessage(response)}`, response.status);
  const body = (await response.json()) as { id?: string };
  if (!body.id || !/^[0-9a-f]{32}$/.test(body.id)) throw new KidoError("Kido returned an invalid run id.");
  return body.id;
}

export async function cancelKidoRun(runId: string): Promise<void> {
  await kidoFetch(`/v1/runs/${runId}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the run finishes. Cancels it on timeout. */
export async function waitForKidoResult(
  runId: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<KidoRunOutcome> {
  const timeoutMs = options.timeoutMs ?? env.KIDO_RUN_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 3_000;
  const deadline = Date.now() + timeoutMs;
  let transientFailures = 0;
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
    }
    if (Date.now() + pollMs > deadline) {
      await cancelKidoRun(runId);
      throw new KidoError(`Kido did not finish within ${Math.round(timeoutMs / 60_000)} minutes; the run was cancelled.`);
    }
    await sleep(pollMs);
  }
}

export async function runKido(input: KidoRunRequest, options?: { timeoutMs?: number; pollMs?: number }): Promise<KidoRunOutcome> {
  const runId = await startKidoRun(input);
  return waitForKidoResult(runId, options);
}
