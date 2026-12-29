// Every fix that touches a dependency manifest or lockfile goes through here before it is committed.
// A model cannot know registry integrity hashes or the dependencies a new version brings, so Bankai
// never commits a lockfile a model wrote: the lockfile runner (lockfile-runner/) rebuilds each
// affected lockfile with the project's own package manager, starting from the base commit's
// lockfile, and keeps any version the fix raised. Its files replace the fix's lockfile edits.
import { env } from "../../env.js";
import type { GithubCredentials, TreeContentEntry } from "../integrations/github/github.js";
import { logger } from "../../lib/logger.js";
import { repairNpmLockfiles } from "./npm-lockfile.js";

const DEPENDENCY_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|bun\.lockb?|pyproject\.toml|uv\.lock|poetry\.lock|pdm\.lock|Pipfile|Pipfile\.lock|[^/]*requirements[^/]*\.(txt|in)|requirements\/[^/]+\.(txt|in)|(constraints|requires)[^/]*\.(txt|in)|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile|Gemfile\.lock|gems\.rb|gems\.locked|[^/]+\.gemspec|composer\.json|composer\.lock|packages\.lock\.json|gradle\.lockfile|Package\.resolved|pubspec\.lock|mix\.lock|Podfile\.lock)$/i;
const GENERATED_DIR = /(^|\/)(node_modules|\.venv|venv|target|vendor\/bundle)\//;
const BUSY_RETRIES = 10;
const BUSY_DELAY_MS = 30_000;

export interface RunnerProject {
  manager: string;
  lockfile: string;
  status: "regenerated" | "unchanged" | "checked" | "unsupported" | "failed";
  detail?: string;
  kept?: string[];
}

interface RunnerResult {
  ok: boolean;
  reason?: string;
  files?: Array<{ path: string; content?: string; delete?: true }>;
  projects: RunnerProject[];
  notes: string[];
}

export type LockfileSyncResult =
  /** lockfilesRebuilt: every lockfile the fix affects was rebuilt or verified by its package manager. */
  | { ok: true; files: TreeContentEntry[]; note: string | null; lockfilesRebuilt: boolean }
  | { ok: false; reason: string };

export function touchesDependencies(files: TreeContentEntry[]): boolean {
  return files.some((file) => DEPENDENCY_FILE.test(file.path) && !GENERATED_DIR.test(file.path));
}

/** The runner's files replace the fix's own entries for the same paths. */
export function mergeRunnerFiles(files: TreeContentEntry[], runnerFiles: NonNullable<RunnerResult["files"]>): TreeContentEntry[] {
  const merged = new Map(files.map((file) => [file.path, file]));
  for (const file of runnerFiles) {
    merged.set(file.path, file.delete ? { path: file.path, content: "", delete: true } : { path: file.path, content: file.content ?? "" });
  }
  return [...merged.values()];
}

export function runnerNote(result: Pick<RunnerResult, "projects" | "notes">): string | null {
  const lines: string[] = [];
  for (const project of result.projects) {
    const kept = project.kept?.length ? `; kept ${project.kept.map((item) => `\`${item}\``).join(", ")}` : "";
    if (project.status === "regenerated") lines.push(`- \`${project.lockfile}\`: rebuilt with ${project.manager}${kept}.`);
    else if (project.status === "unchanged") lines.push(`- \`${project.lockfile}\`: checked with ${project.manager}; no change was needed${kept}.`);
    else if (project.status === "checked") lines.push(`- \`${project.lockfile}\`: ${project.manager} confirmed the requirements resolve.`);
    else if (project.status === "unsupported") lines.push(`- \`${project.lockfile}\`: ${project.detail ?? "not rebuilt"} CI will verify it.`);
  }
  if (!lines.length && !result.notes.length) return null;
  return [
    "### Lockfiles",
    "Bankai does not commit lockfile edits written by a model. It rebuilt the affected lockfiles with each project's own package manager, starting from the base commit:",
    ...lines,
    ...result.notes.map((note) => `- ${note}`),
  ].join("\n");
}

function frame(job: unknown, archive: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const json = Buffer.from(JSON.stringify(job));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const reader = archive.getReader();
  let headerSent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(new Uint8Array(Buffer.concat([length, json])));
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function callRunner(creds: GithubCredentials, baseSha: string, files: TreeContentEntry[]): Promise<RunnerResult> {
  const changes = files.map((file) => (file.delete ? { path: file.path, delete: true } : { path: file.path, content: file.content }));
  for (let attempt = 0; ; attempt++) {
    const archive = await fetch(`https://api.github.com/repos/${creds.repo}/tarball/${baseSha}`, {
      headers: { Authorization: `Bearer ${creds.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!archive.ok || !archive.body) throw new Error(`GitHub did not return the repository archive (${archive.status}).`);
    let response: Response;
    try {
      response = await fetch(new URL("/v1/lockfiles", env.LOCKFILE_RUNNER_URL), {
        method: "POST",
        headers: { authorization: `Bearer ${env.LOCKFILE_RUNNER_TOKEN}`, "content-type": "application/octet-stream" },
        body: frame({ changes }, archive.body),
        duplex: "half",
        signal: AbortSignal.timeout(env.LOCKFILE_RUNNER_TIMEOUT_MS),
      } as RequestInit & { duplex: "half" });
    } catch (error) {
      // A connection dropped before the runner answered (a redeploy, a closed idle socket): the job is
      // idempotent, so try once more with a fresh archive stream.
      if (attempt === 0 && !(error instanceof DOMException && error.name === "TimeoutError")) continue;
      throw error;
    }
    if (response.status === 503 && attempt < BUSY_RETRIES) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, BUSY_DELAY_MS));
      continue;
    }
    const body = (await response.json().catch(() => null)) as (RunnerResult & { error?: string }) | null;
    if (!response.ok || !body) throw new Error(`the lockfile runner answered ${response.status}${body?.error ? `: ${body.error}` : ""}`);
    return body;
  }
}

/**
 * Rebuilds the lockfiles a fix affects. `readBase` returns a file at the fix's base commit and is
 * only used when no lockfile runner is configured (npm-only registry repair).
 */
export async function syncLockfiles(input: {
  creds: GithubCredentials;
  baseSha: string;
  files: TreeContentEntry[];
  readBase: (path: string) => Promise<string | null>;
}): Promise<LockfileSyncResult> {
  if (!touchesDependencies(input.files)) return { ok: true, files: input.files, note: null, lockfilesRebuilt: false };

  if (!env.LOCKFILE_RUNNER_URL) {
    const repaired = await repairNpmLockfiles(input.files, input.readBase);
    if (!repaired.ok) return repaired;
    const others = input.files.filter((file) => DEPENDENCY_FILE.test(file.path) && !/(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json)$/.test(file.path)).map((file) => `\`${file.path}\``);
    const lines = [
      repaired.repaired.length ? `- Bankai replaced npm lockfile metadata that did not match the registry for: ${repaired.repaired.slice(0, 10).map((item) => `\`${item}\``).join(", ")}${repaired.repaired.length > 10 ? ` and ${repaired.repaired.length - 10} more` : ""}.` : null,
      others.length ? `- ${others.join(", ")} ${others.length === 1 ? "was" : "were"} committed as the fix wrote ${others.length === 1 ? "it" : "them"}: no lockfile runner is configured to rebuild ${others.length === 1 ? "it" : "them"}. CI will verify.` : null,
    ].filter(Boolean);
    // Only npm lockfiles are checked without the runner, and only when nothing else needed rebuilding.
    const npmLock = input.files.some((file) => /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(file.path) && !file.delete);
    return { ok: true, files: repaired.files, note: lines.length ? ["### Lockfiles", ...lines].join("\n") : null, lockfilesRebuilt: npmLock && !others.length };
  }

  let result: RunnerResult;
  try {
    result = await callRunner(input.creds, input.baseSha, input.files);
  } catch (error) {
    logger.error({ err: error, repo: input.creds.repo, baseSha: input.baseSha }, "Lockfile runner request failed");
    return { ok: false, reason: `Bankai could not rebuild the lockfiles for this fix (${error instanceof Error ? error.message : "unknown error"}). Retry the fix; if this persists, check the lockfile runner service.` };
  }
  if (!result.ok) return { ok: false, reason: `${result.reason ?? "The lockfile runner could not rebuild the lockfiles."}`.trim() };
  logger.info({ repo: input.creds.repo, projects: result.projects.map((project) => `${project.manager}:${project.lockfile}:${project.status}`) }, "Rebuilt lockfiles for fix");
  const lockfilesRebuilt = result.projects.length > 0
    && result.projects.every((project) => project.status === "regenerated" || project.status === "unchanged" || project.status === "checked");
  return { ok: true, files: mergeRunnerFiles(input.files, result.files ?? []), note: runnerNote(result), lockfilesRebuilt };
}
