// C1: the contract between Bankai and Kido's service API (`kido serve`), version 1.
// The only place that describes what crosses that boundary. It depends on zod alone (contracts.test.ts
// checks this), so it can move to its own package unchanged. `kido-v1.schema.json` is generated from it.
import { z } from "zod";

/** Bankai refuses a Kido that reports another major version. New optional fields only raise the minor one. */
export const KIDO_CONTRACT_MAJOR = "1";
/** Kido drops lessons past this number without an error. */
export const KIDO_MAX_LESSONS = 6;
export const KIDO_RUN_ID = /^[0-9a-f]{32}$/;

/** `security_fix` is for a vulnerability in the project's own code: Kido reproduces it, localizes it from the
 * advisory and writes a bypass check. `remediation` covers dependency, CI and deployment work. */
export const kidoTaskTypeSchema = z.enum(["remediation", "security_fix", "bug_fix", "feature"]);
export type KidoTaskType = z.infer<typeof kidoTaskTypeSchema>;

/** What a run established about the repository (commands that worked, missing tools, where the fix went).
 * Opaque to Bankai: kept per project and repository and sent back to later runs as `lessons`. */
export const kidoLessonSchema = z.record(z.string(), z.unknown());
export type KidoLesson = z.infer<typeof kidoLessonSchema>;

/** Body of `POST /v1/runs`. `repo.token` is a short-lived credential: never log a request. */
export const kidoRunRequestSchema = z.object({
  mode: z.literal("remediation"),
  repo: z.object({ clone_url: z.url({ protocol: /^https$/ }), sha: z.string().min(1), token: z.string().min(1) }),
  goal: z.string().min(1),
  evidence: z.string().optional(),
  budget: z.object({ max_steps: z.number().int().optional(), max_total_tokens: z.number().int().optional() }).optional(),
  model: z.string().optional(),
  self_review: z.boolean(),
  task_type: kidoTaskTypeSchema.optional(),
  lessons: z.array(kidoLessonSchema).max(KIDO_MAX_LESSONS).optional(),
  attempts: z.number().int().min(1).optional(),
  stop_when_proven: z.boolean().optional(),
});
export type KidoRunRequestBody = z.infer<typeof kidoRunRequestSchema>;

/** `GET /v1/capabilities`. */
export const kidoCapabilitiesSchema = z.object({
  schema_version: z.string().regex(/^\d+\.\d+$/),
  run_options: z.object({
    task_types: z.array(z.string()),
    max_attempts: z.number().int(),
    max_lessons: z.number().int(),
    stop_when_proven: z.boolean(),
  }),
  sandbox: z.object({ ready: z.boolean(), reason: z.string().nullish() }),
});
export type KidoCapabilities = z.infer<typeof kidoCapabilitiesSchema>;

export const kidoRunStatusSchema = z.enum([
  "completed", "no_change", "escalated", "guard_rejected", "gave_up", "budget_exhausted", "cancelled", "error",
]);
export type KidoRunStatus = z.infer<typeof kidoRunStatusSchema>;

export const kidoChangedFileSchema = z.object({
  path: z.string(),
  op: z.enum(["create", "modify", "delete"]),
  diff: z.string(),
  content: z.string().nullable(),
  /** Git blob SHA of the file Kido started from; null for created files. */
  before_sha: z.string().nullable(),
});
export type KidoChangedFile = z.infer<typeof kidoChangedFileSchema>;

export const kidoEscalationSchema = z.object({
  kind: z.literal("pipeline_file"),
  path: z.string(),
  proposed_content: z.string(),
  current_content: z.string().nullable(),
  reason: z.string(),
});
export type KidoEscalation = z.infer<typeof kidoEscalationSchema>;

export const kidoRegressionTestSchema = z.object({
  verified: z.boolean().optional(),
  command: z.string().optional(),
  tests: z.array(z.string()).optional(),
  exit_with_fix: z.number().nullish(),
  exit_without_fix: z.number().nullish(),
});
export type KidoRegressionTest = z.infer<typeof kidoRegressionTestSchema>;

/** `result` in `GET /v1/runs/{id}/result`. A claim by Kido, not proof: Bankai validates the files before using them. */
export const kidoResultSchema = z.object({
  status: kidoRunStatusSchema,
  summary: z.string(),
  changed_files: z.array(kidoChangedFileSchema),
  steps: z.number(),
  escalation: kidoEscalationSchema.nullable(),
  violations: z.array(z.string()),
  /** A value Kido could not work out, such as the cost of a model without known prices, is null. */
  usage: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()]).nullable()),
  checks: z.array(z.object({
    path: z.string(), ok: z.boolean(), kind: z.string(), hard: z.boolean(),
    errors: z.array(z.object({ line: z.number().nullish(), message: z.string() })),
  })),
  /** `error` says why the review could not run when the verdict is "unavailable". */
  review: z.object({
    verdict: z.enum(["approve", "revise", "unavailable"]),
    issues: z.array(z.string()).optional(), revisions: z.number().optional(), error: z.string().optional(),
  }).nullable(),
  pr_description: z.string().nullable(),
  // Fields below come from newer Kido versions; older services omit them.
  regression_test: kidoRegressionTestSchema.nullish(),
  test_comparison: z.object({
    new_failures: z.array(z.string()).optional(), already_failing: z.array(z.string()).optional(), command: z.string().optional(),
  }).nullish(),
  reproduction_checks: z.array(z.object({
    kind: z.string().optional(), command: z.string().optional(), verified: z.boolean().optional(),
  })).nullish(),
  build_check: z.object({ status: z.enum(["ok", "broken", "unavailable"]).optional(), checks: z.array(z.unknown()).optional() }).nullish(),
  variants: z.array(z.unknown()).nullish(),
  attempts: z.array(z.unknown()).nullish(),
  chosen_attempt: z.number().nullish(),
  shrunk: z.looseObject({ removed: z.array(z.unknown()).optional() }).nullish(),
  lesson: kidoLessonSchema.nullish(),
});
export type KidoResult = z.infer<typeof kidoResultSchema>;

/** Answer to `POST /v1/runs` and to `/resume`, with status 202. */
export const kidoRunStartedSchema = z.object({ id: z.string().regex(KIDO_RUN_ID), status: z.string() });

/** `GET /v1/runs/{id}/result` with status 202: not finished. An `interrupted` run waits for `/resume`. */
export const kidoRunPendingSchema = z.object({ status: z.enum(["starting", "running", "interrupted"]) });

/** `GET /v1/runs/{id}/result` with status 200. A `failed` run still has a result, whose summary gives the reason. */
export const kidoRunFinishedSchema = z.object({
  status: z.enum(["completed", "failed", "cancelled"]),
  /** The commit Kido cloned; null when it could not clone one. */
  head_sha: z.string().nullable(),
  result: kidoResultSchema.nullable(),
});

/** Body of `POST /v1/runs/{id}/resume`. Kido never stores the token, so a private repository needs it again. */
export const kidoResumeRequestSchema = z.object({ repo: z.object({ token: z.string().min(1) }) });

/** Every refusal (400, 401, 404, 409, 413, 429). */
export const kidoErrorSchema = z.object({ error: z.string() });

/** Where a result departs from the contract, as `path: problem code`. Names fields only, never their content. */
export function kidoResultProblems(result: unknown): string[] {
  const parsed = kidoResultSchema.safeParse(result);
  return parsed.success ? [] : parsed.error.issues.slice(0, 20).map((issue) => `${issue.path.map(String).join(".") || "result"}: ${issue.code}`);
}

/** The contract as JSON Schema, for Kido's tests and other languages. */
export function kidoContractJsonSchema(): Record<string, unknown> {
  // "input" leaves objects open: a new optional field is not a breaking change.
  const schema = (value: z.ZodType) => z.toJSONSchema(value, { io: "input" });
  return { version: `${KIDO_CONTRACT_MAJOR}.0`, run_request: schema(kidoRunRequestSchema), capabilities: schema(kidoCapabilitiesSchema), result: schema(kidoResultSchema),
    run_started: schema(kidoRunStartedSchema), run_pending: schema(kidoRunPendingSchema), run_finished: schema(kidoRunFinishedSchema.omit({ result: true })),
    resume_request: schema(kidoResumeRequestSchema), error: schema(kidoErrorSchema) };
}
