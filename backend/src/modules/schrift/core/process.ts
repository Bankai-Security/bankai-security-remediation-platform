import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxySettings } from "./scan-network.js";

const SCANNER_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** Starts a scanner with only the environment variables listed here, never Bankai's own. */
export async function run(command: string, args: string[], cwd: string, allowFindings = false): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolvePromise, reject) => {
    const home = process.env.HOME ?? tmpdir();
    const child = spawn(command, args, { cwd, env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? join(home, ".cache"), TMPDIR: process.env.TMPDIR ?? tmpdir(), LANG: "C.UTF-8", ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}), TRIVY_CACHE_DIR: process.env.TRIVY_CACHE_DIR ?? join(tmpdir(), "bankai-trivy-cache"), PIP_DISABLE_PIP_VERSION_CHECK: "1", PYTHONSAFEPATH: "1", GIT_TERMINAL_PROMPT: "0", NPM_CONFIG_USERCONFIG: "/dev/null", TRIVY_SKIP_VERSION_CHECK: "true", TRIVY_DISABLE_TELEMETRY: "true", SEMGREP_ENABLE_VERSION_CHECK: "0", ...proxySettings(command) }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), SCANNER_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > MAX_OUTPUT_BYTES) child.kill("SIGKILL"); else stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); if (stderr.length > 1_000_000) stderr = stderr.slice(-1_000_000); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !(allowFindings && code === 1)) {
        const diagnostic = stderr.trim();
        const context = diagnostic.length > 1600 ? `${diagnostic.slice(0, 1100)}\n…\n${diagnostic.slice(-450)}` : diagnostic;
        reject(new Error(`${command} exited ${code}${context ? `: ${context}` : ""}`));
      } else {
        resolvePromise({ stdout, stderr, code: code ?? -1 });
      }
    });
  });
}

export async function version(command: string, args: string[]): Promise<string> {
  const result = await run(command, args, process.cwd()); return result.stdout.trim().split(/\r?\n/)[0] || result.stderr.trim().split(/\r?\n/)[0] || "unknown";
}
