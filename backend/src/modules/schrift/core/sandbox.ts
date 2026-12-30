// Runs each scan in a machine of its own (a Railway sandbox) that is destroyed afterwards. The machine gets the code and
// nothing else: no token, no settings, no private network, and only the scanners' own sources on the internet. What comes back is read as untrusted data.
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { Sandbox, SandboxFailedError } from "railway";
import { z } from "zod";
import { logger } from "../../../lib/logger.js";
import { repoProfileSchema } from "../profiling/types.js";
import type { RepositoryScan } from "./types.js";

const SCAN_MINUTES = 30;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
/** A sandbox older than this was left behind by a backend that stopped during a scan. */
const LEFTOVER_MINUTES = 60;
/** The image of a new version can appear a few minutes after its backend. */
const IMAGE_ATTEMPTS = 10;
const IMAGE_RETRY_MS = 60_000;

interface SandboxSettings { token: string; environmentId: string; image: string }

/** The settings, or null when scans run in the backend. Half a configuration is an error, never a scan without a sandbox. */
export function sandboxSettings(env: NodeJS.ProcessEnv = process.env): SandboxSettings | null {
  const { SCAN_SANDBOX_TOKEN: token, SCAN_SANDBOX_ENVIRONMENT_ID: environmentId, SCAN_SANDBOX_IMAGE: image } = env;
  if (!token && !environmentId && !image) return null;
  if (!token || !environmentId || !image) throw new Error("Scans need SCAN_SANDBOX_TOKEN, SCAN_SANDBOX_ENVIRONMENT_ID and SCAN_SANDBOX_IMAGE together.");
  // The backend's own environment holds its database and secrets.
  if (environmentId === env.RAILWAY_ENVIRONMENT_ID) throw new Error("SCAN_SANDBOX_ENVIRONMENT_ID must not be the backend's own environment.");
  if (/[:@][^/]+$/.test(image)) return { token, environmentId, image };
  if (!env.RAILWAY_GIT_COMMIT_SHA) throw new Error("SCAN_SANDBOX_IMAGE needs a tag when the backend's own commit is not known.");
  return { token, environmentId, image: `${image}:${env.RAILWAY_GIT_COMMIT_SHA}` };
}

export async function scanInSandbox(settings: SandboxSettings, input: { archive: string; repo: string; commitSha: string }): Promise<RepositoryScan> {
  const { archive, repo, commitSha } = input;
  // Both go into a command.
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !/^[0-9a-f]{40,64}$/i.test(commitSha)) throw new Error("The repository or commit has an unexpected name.");
  const client = { token: settings.token, authType: "project-token" as const, environmentId: settings.environmentId };
  await destroyLeftovers(client);
  const sandbox = await create({
    ...client, image: settings.image, networkIsolation: "ISOLATED", destroyAfterIdleMinutes: 5, resources: { cpu: 4, memoryGB: 8 },
  });
  try {
    if (sandbox.networkIsolation !== "ISOLATED") throw new Error("The scan's sandbox is not isolated.");
    await sandbox.files.write("/job/repo.tar.gz", () => Readable.toWeb(createReadStream(archive)) as ReadableStream<Uint8Array>);
    // The guard limits the network first. It also ends the scan when this backend stops and nobody waits for it any more.
    const run = await sandbox.exec(`exec node /app/dist/modules/schrift/core/scan-guard.js ${SCAN_MINUTES * 60} ${repo} ${commitSha} /job/repo.tar.gz /tmp/result.json`, {
      cwd: "/app", timeoutSec: SCAN_MINUTES * 60 + 30, maxOutputBytes: 64 * 1024,
    });
    if (run.exitCode !== 0) throw new Error(run.timedOut || run.exitCode === 137 ? `The scan was stopped. It used too much memory or more than ${SCAN_MINUTES} minutes.` : `The scan failed in its sandbox (exit ${run.exitCode}). ${run.stderr.trim().slice(-800)}`);
    const { size } = await sandbox.files.stat("/tmp/result.json");
    if (size > MAX_RESULT_BYTES) throw new Error("The scan's result is too large.");
    return withRefused(readResult(await sandbox.files.read("/tmp/result.json", { length: MAX_RESULT_BYTES }), commitSha), run.stdout);
  } finally {
    // It also destroys itself after five idle minutes.
    await sandbox.destroy().catch((err: unknown) => logger.error({ err, sandboxId: sandbox.id }, "Could not destroy a scan's sandbox"));
  }
}

async function create(options: Parameters<typeof Sandbox.create>[0] & object): Promise<Sandbox> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await Sandbox.create(options);
    } catch (err) {
      const missing = err instanceof SandboxFailedError && (err.reason === "IMAGE_NOT_FOUND" || err.reason === "IMAGE_UNAUTHORIZED");
      if (!missing || attempt === IMAGE_ATTEMPTS) throw err;
      logger.warn({ image: options.image, attempt }, "The scan image is not published yet; waiting");
      await new Promise((resolve) => setTimeout(resolve, IMAGE_RETRY_MS));
    }
  }
}

/** Also for live tests: both kinds of machine live in the same project and end well within an hour. */
export async function destroyLeftovers(client: { token: string; authType: "project-token"; environmentId: string }): Promise<void> {
  try {
    for (const { id, status, createdAt } of await Sandbox.list(client)) {
      if (status === "DESTROYED" || status === "DESTROYING" || Date.now() - Date.parse(createdAt) < LEFTOVER_MINUTES * 60_000) continue;
      await (await Sandbox.connect(id, client)).destroy();
      logger.warn({ sandboxId: id }, "Destroyed a sandbox that an earlier job left behind");
    }
  } catch (err) {
    logger.warn({ err }, "Could not look for sandboxes left behind");
  }
}

const text = z.string().nullable();
const strings = z.array(z.string());
const hostName = z.string().regex(/^[a-z0-9. -]+$/).max(253);
const link = z.string().regex(/^https?:\/\//i).nullable().catch(null);

function resultSchema(commitSha: string) {
  return z.object({
    findings: z.array(z.object({
      fingerprint: z.string().min(1), externalId: text, title: z.string(), severity: z.enum(["Critical", "High", "Medium", "Low"]), cvssScore: z.number().nullable(), cwe: text,
      component: text, filePath: text, findingType: text, sourceStatus: text, dateFound: text, description: text, fixAvailable: text, sourceUrl: link, service: text, environment: text,
      cves: text, affectedPackages: text, currentVersions: text, fixedVersions: text, recommendations: text, remediationGuidance: text.optional(),
      lineStart: z.number().nullable().optional(), lineEnd: z.number().nullable().optional(), commitSha: z.literal(commitSha), source: z.literal("github_ai"),
      scannerProvenance: z.array(z.unknown()).nullable().optional(), legacyFingerprint: text.optional(), occurrenceId: text.optional(), confidenceAsReported: text.optional(),
    })),
    scanners: z.array(z.object({
      scanner: z.string(), version: z.string(), findings: z.number(), status: z.enum(["complete", "skipped", "failed"]), reason: z.string().optional(), rules: z.string().optional(),
      advisories: z.string().optional(), repeatable: z.boolean().optional(), settings: z.string().optional(), startedAt: z.string().optional(), durationMs: z.number().optional(),
      unreached: z.array(hostName).max(20).optional(),
    })).min(1),
    filesScanned: z.number(),
    files: strings,
    silencers: z.object({ comments: z.record(z.string(), z.record(z.string(), z.number())), settings: z.record(z.string(), z.string()) }),
    filesRead: z.record(z.string(), strings),
    partialPythonAudits: z.record(z.string(), strings).optional(),
    unreadNpmLockfiles: strings.optional(),
    // A profile in an unexpected form is left out. It never fails the scan.
    profile: repoProfileSchema.optional().catch(undefined),
  });
}

const refusedSchema = z.object({ refused: z.record(z.string(), z.array(hostName).max(20)) });

/** Notes on each scanner which hosts it was refused. It comes from the guard, which the scan cannot change. */
export function withRefused(scan: RepositoryScan, guardOutput: string): RepositoryScan {
  let refused: Record<string, string[]>;
  try { refused = refusedSchema.parse(JSON.parse(guardOutput)).refused; } catch { throw new Error("The scan's guard gave no report about the network."); }
  if (Object.keys(refused).length) logger.warn({ refused }, "A scan was refused hosts that it asked for");
  return {
    ...scan,
    scanners: scan.scanners.map((run) => {
      const hosts = Object.hasOwn(refused, run.scanner) ? refused[run.scanner]! : [];
      if (!hosts.length) return run;
      const reason = `Bankai's scans may not reach ${hosts.slice(0, 5).join(", ")}${hosts.length > 5 ? ` and ${hosts.length - 5} more` : ""}, so what is only there was not checked.`;
      return { ...run, unreached: [...new Set([...run.unreached ?? [], ...hosts])], reason: [run.reason, reason].filter(Boolean).join(" ") };
    }),
  };
}

/** Only the known fields, for this commit. Whether the scan is complete is decided here, not in the sandbox. */
export function readResult(json: string, commitSha: string): RepositoryScan {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new Error("The scan's result could not be read."); }
  const parsed = resultSchema(commitSha).safeParse(data);
  if (!parsed.success) throw new Error(`The scan's result has an unexpected form (${parsed.error.issues[0]?.path.join(".")}).`);
  return { ...parsed.data, complete: parsed.data.scanners.every((run) => run.status !== "failed") } as RepositoryScan;
}
