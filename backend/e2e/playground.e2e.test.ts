// Bankai and Kido end to end: Bankai's real client starts a run on the real Kido service, which clones an exact
// commit and edits it; Bankai then checks the change set, decides what to do and writes the pull request text.
//
// The repository is the vulnerable playground when PLAYGROUND_DIR is a checkout of it, else a small synthetic one
// with the same vulnerable dependency. KIDO_PYTHON is a Python with Kido's server installed (default: python).
// Not covered: scanners, GitHub, Jira, Jenkins, and whether a real model finds the fix.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { KidoRunOutcome } from "../src/modules/integrations/kido/kido.js";
import { kidoResultProblems } from "../src/contracts/kido.js";

const TOKEN = "e2e-service-token-0123456789";
const VULNERABLE = '"lodash": "4.17.15"';
const FIXED = '"lodash": "4.17.21"';

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

const temp = mkdtempSync(join(tmpdir(), "bankai-e2e-"));
let kido: ChildProcess | undefined;
let log = "";
let repo = "";
let sha = "";
let tree: Array<{ path: string; type: "blob"; sha: string; mode: string }> = [];
let outcome: KidoRunOutcome;
let lib: typeof import("../src/modules/integrations/kido/kido.js") & typeof import("../src/modules/remediation/kido-remediation.js");

function syntheticRepository(): string {
  const dir = join(temp, "synthetic");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), `{\n  "name": "synthetic",\n  "dependencies": {\n    ${VULNERABLE}\n  }\n}\n`);
  writeFileSync(join(dir, "src", "index.js"), "module.exports = require('lodash').merge;\n");
  writeFileSync(join(dir, "Jenkinsfile"), "pipeline { agent any }\n");
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "vulnerable");
  return dir;
}

beforeAll(async () => {
  repo = process.env.PLAYGROUND_DIR || syntheticRepository();
  sha = git(repo, "rev-parse", "HEAD").trim();
  // A guard for the playground itself: once this is fixed there, pick another vulnerable line.
  expect(git(repo, "show", `${sha}:package.json`)).toContain(VULNERABLE);
  tree = git(repo, "ls-tree", "-r", sha).trim().split("\n").map((line) => {
    const [mode = "", , blob = "", path = ""] = line.split(/[ \t]/);
    return { path, type: "blob" as const, sha: blob, mode };
  });

  const port = await freePort();
  vi.stubEnv("KIDO_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("KIDO_SERVICE_TOKEN", TOKEN);
  const edits = [{ path: "package.json", old_text: VULNERABLE, new_text: FIXED }];
  mkdirSync(join(temp, "results"));
  // Kido's service runs on Linux. Without this, Git for Windows rewrites line endings in its clone.
  const gitConfig = join(temp, "gitconfig");
  writeFileSync(gitConfig, "[core]\n\tautocrlf = false\n");
  kido = spawn(process.env.KIDO_PYTHON || "python", [fileURLToPath(new URL("./kido_server.py", import.meta.url)), String(port), join(temp, "results"), JSON.stringify(edits)],
    { env: { ...process.env, KIDO_SERVICE_TOKEN: TOKEN, KIDO_SANDBOX_IMAGE: "", GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  kido.stdout!.on("data", (chunk) => { log += chunk; });
  kido.stderr!.on("data", (chunk) => { log += chunk; });
  kido.on("error", (error) => { log += error.message; });

  let up = false;
  for (let i = 0; i < 100 && !up && kido.exitCode === null; i++) {
    up = await fetch(`http://127.0.0.1:${port}/v1/health`).then((response) => response.ok, () => false);
    if (!up) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!up) throw new Error(`Kido did not start. Install its server in KIDO_PYTHON.\n${log.slice(-2000)}`);

  lib = { ...await import("../src/modules/integrations/kido/kido.js"), ...await import("../src/modules/remediation/kido-remediation.js") };
  outcome = await lib.runKido({ cloneUrl: repo, sha, token: "unused", goal: "Upgrade lodash", taskType: "remediation", lessons: [{ note: "earlier run" }] }, { pollMs: 200 });
});

afterAll(async () => {
  if (kido && kido.exitCode === null) {
    const closed = new Promise((resolve) => kido!.once("close", resolve));
    kido.kill();
    await closed;
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  vi.unstubAllEnvs();
});

describe("remediating the playground", () => {
  it("the deployed contract matches what Kido really returns", async () => {
    expect((await lib.getKidoCapabilities())?.run_options.task_types).toContain("security_fix");
    expect(kidoResultProblems(outcome.result)).toEqual([]);
  });

  it("fixes the vulnerable dependency on the exact commit and touches nothing else", () => {
    expect(outcome.result.status, outcome.result.summary).toBe("completed");
    expect(outcome.headSha).toBe(sha);
    const check = lib.checkKidoChanges(outcome, sha, tree);
    if (!check.ok) throw new Error(check.reason);
    expect(check.files.map((file) => file.path)).toEqual(["package.json"]);
    expect(check.files[0]!.content).toBe(git(repo, "show", `${sha}:package.json`).replace(VULNERABLE, FIXED));
    expect(lib.decideKidoOutcome(outcome).action).toBe("commit");
  });

  it("never claims the fix was tested when Kido could not run anything", () => {
    expect(outcome.sandboxReady).toBe(false);
    const text = lib.kidoPullRequestSection(outcome);
    expect(text).toContain("**Not tested:**");
    expect(text).not.toMatch(/Regression test:\*\* fails without|Build:\*\* compiles|no test that passed before fails/);
  });

  it("refuses the same change for another commit or a file that moved on", () => {
    expect(lib.checkKidoChanges(outcome, "f".repeat(40), tree)).toMatchObject({ ok: false });
    const moved = tree.map((entry) => entry.path === "package.json" ? { ...entry, sha: "0".repeat(40) } : entry);
    expect(lib.checkKidoChanges(outcome, sha, moved)).toMatchObject({ ok: false });
  });

  it("leaves the source repository untouched", () => {
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(sha);
    expect(readFileSync(join(repo, "package.json"), "utf8")).toContain(VULNERABLE);
  });
});
