// Runs one package-manager command in its own process group with a scrubbed environment, a
// deadline and bounded output. Nothing from the runner's own environment reaches the child except
// PATH: every tool gets a per-job HOME, cache and config directory (see jobEnv).
import { spawn } from "node:child_process";
import { join } from "node:path";

const OUTPUT_LIMIT = 64 * 1024; // the diagnostic tail kept from stdout and stderr together
const STDOUT_LIMIT = 64 * 1024 * 1024; // stdout a caller parses (osv-scanner's package list)

export class CommandError extends Error {
  constructor(readonly command: string, readonly code: number | null, readonly output: string, timedOut: boolean) {
    super(timedOut ? `${command} did not finish in time` : `${command} exited ${code ?? "by signal"}`);
  }
}

export interface RunResult {
  stdout: string;
  output: string;
}

export function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; deadline: number; okCodes?: number[] }): Promise<RunResult> {
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs, options.deadline - Date.now()));
  const label = [command, ...args.slice(0, 3)].join(" ");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let output = "";
    let timedOut = false;
    let stdoutBytes = 0;
    const keep = (text: string, chunk: string) => (text.length + chunk.length > OUTPUT_LIMIT ? (text + chunk).slice(-OUTPUT_LIMIT) : text + chunk);
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdoutBytes += chunk.length;
      if (stdoutBytes > STDOUT_LIMIT) kill();
      else stdout += text;
      output = keep(output, text);
    });
    child.stderr.on("data", (chunk: Buffer) => { output = keep(output, chunk.toString()); });
    const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(new CommandError(label, null, error.message, false)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      kill(); // anything the tool left running in its group
      if (!timedOut && code !== null && (options.okCodes ?? [0]).includes(code)) resolve({ stdout, output });
      else reject(new CommandError(label, code, output, timedOut));
    });
  });
}

/** Every variable a tool may read, pointed at this job's own directories. */
export function jobEnv(jobDir: string): NodeJS.ProcessEnv {
  const home = join(jobDir, "home");
  const cache = join(jobDir, "cache");
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    TMPDIR: join(jobDir, "tmp"),
    XDG_CACHE_HOME: join(cache, "xdg"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    LANG: "C.UTF-8",
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
    // npm, and pnpm/yarn reading npm config. Lifecycle scripts never run: the env setting also
    // reaches the nested npm that prepares git dependencies.
    npm_config_cache: join(cache, "npm"),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_progress: "false",
    npm_config_yes: "true",
    COREPACK_HOME: join(cache, "corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    COREPACK_ENABLE_AUTO_PIN: "0",
    COREPACK_ENABLE_STRICT: "0",
    COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: "0",
    // Yarn classic and Berry: no scripts, no repository-supplied yarn binary, cache outside the repo.
    YARN_ENABLE_SCRIPTS: "0",
    YARN_IGNORE_PATH: "1",
    YARN_ENABLE_IMMUTABLE_INSTALLS: "0",
    YARN_ENABLE_TELEMETRY: "0",
    YARN_ENABLE_GLOBAL_CACHE: "0",
    YARN_ENABLE_PROGRESS_BARS: "0",
    YARN_CACHE_FOLDER: join(cache, "yarn"),
    YARN_GLOBAL_FOLDER: join(cache, "yarn-global"),
    BUN_INSTALL_CACHE_DIR: join(cache, "bun"),
    // Python
    UV_CACHE_DIR: join(cache, "uv"),
    UV_PYTHON_INSTALL_DIR: join(cache, "uv-python"),
    UV_NO_PROGRESS: "1",
    UV_PYTHON_PREFERENCE: "managed",
    PIP_CACHE_DIR: join(cache, "pip"),
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_NO_INPUT: "1",
    POETRY_CACHE_DIR: join(cache, "poetry"),
    POETRY_CONFIG_DIR: join(home, ".config", "pypoetry"),
    POETRY_DATA_DIR: join(home, ".local", "share", "pypoetry"),
    POETRY_NO_INTERACTION: "1",
    POETRY_VIRTUALENVS_PATH: join(cache, "venvs"),
    PDM_CACHE_DIR: join(cache, "pdm"),
    PDM_CHECK_UPDATE: "false",
    PDM_HOME: join(home, ".pdm"),
    PIPENV_YES: "1",
    PIPENV_NOSPIN: "1",
    PIPENV_VENV_IN_PROJECT: "0",
    PIPENV_IGNORE_VIRTUALENVS: "1",
    PIPENV_CACHE_DIR: join(cache, "pipenv"),
    WORKON_HOME: join(cache, "venvs"),
    // Rust: the rustup toolchain is read-only in the image; registries are fetched per job.
    CARGO_HOME: join(cache, "cargo"),
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? "/opt/rustup",
    RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN ?? "stable",
    CARGO_TERM_COLOR: "never",
    CARGO_TERM_PROGRESS_WHEN: "never",
    // Go
    GOPATH: join(cache, "go"),
    GOMODCACHE: join(cache, "go", "pkg", "mod"),
    GOCACHE: join(cache, "go-build"),
    GOFLAGS: "-mod=mod",
    GOTOOLCHAIN: "auto",
    GOTELEMETRY: "off",
    // Ruby
    GEM_HOME: join(cache, "gems"),
    GEM_SPEC_CACHE: join(cache, "gem-specs"),
    BUNDLE_USER_HOME: join(home, ".bundle"),
    BUNDLE_APP_CONFIG: join(home, ".bundle-app"),
    BUNDLE_PATH: join(cache, "bundle"),
    BUNDLE_FROZEN: "false",
    BUNDLE_DEPLOYMENT: "false",
    BUNDLE_SILENCE_ROOT_WARNING: "1",
    // PHP
    COMPOSER_HOME: join(cache, "composer-home"),
    COMPOSER_CACHE_DIR: join(cache, "composer"),
    COMPOSER_NO_INTERACTION: "1",
    COMPOSER_DISABLE_XDEBUG_WARN: "1",
    COMPOSER_NO_AUDIT: "1",
  };
}
