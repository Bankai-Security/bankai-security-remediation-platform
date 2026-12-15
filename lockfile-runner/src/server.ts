// Bankai lockfile runner. Bankai's backend posts the repository archive at a fix's base commit
// together with the fix's file changes; the runner rebuilds every affected lockfile with the real
// package manager and answers with the files to commit.
//
// Some resolvers execute third-party code (a Gemfile is Ruby, Python sdists build to report their
// dependencies), so this service holds no Bankai secret besides its own request token, runs one job
// at a time in a fresh directory with a fresh HOME and caches, and kills every process the job
// started before taking the next one.
//
// Request:  POST /v1/lockfiles, Authorization: Bearer <LOCKFILE_RUNNER_TOKEN>
//           body = 4-byte big-endian JSON length, the JSON job ({ changes: Change[] }), then the
//           repository's .tar.gz exactly as GitHub's tarball endpoint serves it.
// Response: 200 with a JobResult; 400/401/413/503 for requests that were not run.
import { spawn, spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runJob, type Change } from "./job.js";

const TOKEN = process.env.LOCKFILE_RUNNER_TOKEN ?? "";
delete process.env.LOCKFILE_RUNNER_TOKEN;
if (TOKEN.length < 32) {
  console.error("LOCKFILE_RUNNER_TOKEN must be set to at least 32 characters.");
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 8080);
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = Number(process.env.LOCKFILE_RUNNER_MAX_ARCHIVE_BYTES ?? 512 * 1024 * 1024);
const MAX_EXTRACTED_BYTES = Number(process.env.LOCKFILE_RUNNER_MAX_EXTRACTED_BYTES ?? 4 * 1024 * 1024 * 1024);
const JOB_TIMEOUT_MS = Number(process.env.LOCKFILE_RUNNER_JOB_TIMEOUT_MS ?? 20 * 60_000);
const MAX_WAITING = 4;

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function authorized(request: IncomingMessage): boolean {
  const header = request.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function parseChanges(value: unknown): Change[] {
  const changes = (value as { changes?: unknown })?.changes;
  if (!Array.isArray(changes) || changes.length > 5_000) throw new HttpError(400, "changes must be an array of at most 5000 entries.");
  return changes.map((change) => {
    const entry = change as Record<string, unknown>;
    if (typeof entry.path !== "string") throw new HttpError(400, "Every change needs a path.");
    if (entry.delete === true) return { path: entry.path, delete: true };
    if (typeof entry.content !== "string") throw new HttpError(400, `Change ${entry.path.slice(0, 120)} needs content or delete.`);
    return { path: entry.path, content: entry.content };
  });
}

/** Reads the framed JSON, then streams the archive into tar. */
async function receive(request: IncomingMessage, root: string): Promise<Change[]> {
  const tar = spawn("tar", ["-xzf", "-", "--strip-components=1", "--no-same-owner", "--no-same-permissions", "--delay-directory-restore", "-C", root], { stdio: ["pipe", "ignore", "pipe"] });
  let tarError = "";
  tar.stderr.on("data", (chunk: Buffer) => { tarError = (tarError + chunk.toString()).slice(-2_000); });
  const exited = new Promise<number | null>((resolve) => tar.on("close", resolve));
  tar.stdin.on("error", () => { /* reported through the exit code */ });

  let header = Buffer.alloc(0);
  let jsonLength = -1;
  let json: Buffer | null = null;
  let archiveBytes = 0;
  const write = async (chunk: Buffer) => {
    archiveBytes += chunk.length;
    if (archiveBytes > MAX_ARCHIVE_BYTES) throw new HttpError(413, `The repository archive is larger than ${MAX_ARCHIVE_BYTES} bytes.`);
    if (!tar.stdin.write(chunk)) await new Promise((resolve) => tar.stdin.once("drain", resolve));
  };
  try {
    for await (const chunk of request as AsyncIterable<Buffer>) {
      let data: Buffer = chunk;
      if (json === null) {
        header = Buffer.concat([header, data]);
        if (jsonLength < 0) {
          if (header.length < 4) continue;
          jsonLength = header.readUInt32BE(0);
          if (jsonLength > MAX_JSON_BYTES) throw new HttpError(413, "The job description is too large.");
        }
        if (header.length < 4 + jsonLength) continue;
        json = header.subarray(4, 4 + jsonLength);
        data = header.subarray(4 + jsonLength);
      }
      if (data.length) await write(data);
    }
  } catch (error) {
    tar.kill("SIGKILL");
    throw error;
  }
  tar.stdin.end();
  if (json === null) throw new HttpError(400, "The request ended before the job description.");
  const code = await exited;
  if (code !== 0) throw new HttpError(400, `The repository archive could not be extracted: ${tarError.trim().slice(-500)}`);
  if (directorySize(root, MAX_EXTRACTED_BYTES) > MAX_EXTRACTED_BYTES) throw new HttpError(413, "The extracted repository is too large.");
  let parsed: unknown;
  try { parsed = JSON.parse(json.toString("utf8")); } catch { throw new HttpError(400, "The job description is not valid JSON."); }
  return parseChanges(parsed);
}

function directorySize(dir: string, stopAt: number): number {
  let total = 0;
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (total > stopAt) return;
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) total += statSync(child).size;
    }
  };
  walk(dir);
  return total;
}

/** Kills every process this user owns except the runner itself and the init process. */
function killStrays(): void {
  let pids: string[];
  try { pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch { return; }
  const uid = process.getuid?.();
  for (const pid of pids.map(Number)) {
    if (pid === 1 || pid === process.pid) continue;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue;
      process.kill(pid, "SIGKILL");
    } catch { /* gone */ }
  }
}

/** Deletes a tree even when tools left read-only directories in it (Go's module cache, virtualenv). */
function forceRemove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    spawnSync("chmod", ["-R", "u+rwX", path], { stdio: "ignore" });
    rmSync(path, { recursive: true, force: true });
  }
}

/** Removes everything this user left in the shared temp directory. */
function cleanTmp(): void {
  const dir = tmpdir();
  const uid = process.getuid?.();
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try { if (statSync(path).uid === uid) forceRemove(path); } catch { /* raced, or not ours to remove */ }
    }
  } catch { /* nothing to clean */ }
}

let queue: Promise<void> = Promise.resolve();
let waiting = 0;

async function handleJob(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (waiting >= MAX_WAITING) throw new HttpError(503, "The lockfile runner is busy; retry shortly.");
  waiting++;
  let release!: () => void;
  const previous = queue;
  queue = new Promise((resolve) => { release = resolve; });
  try {
    await previous;
  } finally {
    waiting--;
  }
  const jobDir = mkdtempSync(join(tmpdir(), "lockfile-job-"));
  const root = join(jobDir, "repo");
  mkdirSync(root);
  const started = Date.now();
  try {
    const changes = await receive(request, root);
    const result = await runJob(root, jobDir, changes, started + JOB_TIMEOUT_MS);
    console.log(JSON.stringify({ msg: "lockfile job", ok: result.ok, ms: Date.now() - started, projects: result.projects.map((p) => `${p.manager}:${p.status}`) }));
    send(response, 200, result);
  } finally {
    try {
      killStrays();
      forceRemove(jobDir);
      cleanTmp();
    } catch (error) {
      console.error(JSON.stringify({ msg: "lockfile job cleanup failed", error: String(error) }));
    } finally {
      release();
    }
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  // One request per connection: jobs are long and rare, and a reused idle socket can race its close.
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
  response.end(text);
}

const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/health") return send(response, 200, { ok: true });
  if (request.method !== "POST" || request.url !== "/v1/lockfiles") return send(response, 404, { error: "Not found." });
  if (!authorized(request)) return send(response, 401, { error: "Unauthorized." });
  handleJob(request, response).catch((error: unknown) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    if (!response.headersSent) send(response, status, { error: error instanceof Error ? error.message : "Internal error." });
    else response.destroy();
  });
});
server.requestTimeout = JOB_TIMEOUT_MS + 10 * 60_000;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;
server.listen(PORT, () => console.log(JSON.stringify({ msg: "lockfile runner listening", port: PORT })));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.close(() => process.exit(0)));
