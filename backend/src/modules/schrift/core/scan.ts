import { execFile as execFileCallback } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { NormalizedFinding } from "../../findings/csv-ingest.js";
import type { GithubCredentials } from "../../integrations/github/github.js";
import { logger } from "../../../lib/logger.js";
import { auditNpmLockfiles, npmLockfiles } from "../dependency/npm-audit.js";
import { osvArgs } from "../dependency/osv.js";
import { isPipAuditAdvisoryServiceFailure, parsePipAuditOutput, pipAuditArgs } from "../dependency/pip-audit.js";
import { manifestPath, readRequirements, removeEscapingLinks, resolveRequirements, type PartialPythonAudits } from "../dependency/python-requirements.js";
import { refusingMavenServer, TRIVY_CONFIG, trivyArgs } from "../dependency/trivy.js";
import { profileRepository } from "../profiling/profile.js";
import { banditArgs } from "../static/bandit.js";
import { gitleaksArgs } from "../static/gitleaks.js";
import { SEMGREP_RULES, semgrepArgs } from "../static/semgrep.js";
import { filesRead } from "./files-read.js";
import { addLocations } from "./locations.js";
import { normalizeScannerFindings } from "./normalize.js";
import { run } from "./process.js";
import { sandboxSettings, scanInSandbox } from "./sandbox.js";
import { readSilencers } from "./silencers.js";
import { toolDetails } from "./tools.js";
import type { RepositoryScan, ScannerRun } from "./types.js";

const execFile = promisify(execFileCallback);

async function scanner<T>(name: string, command: string, args: string[], root: string, parse: (stdout: string, stderr?: string, exitCode?: number) => T, allowFindings = false): Promise<{ value: T; run: ScannerRun }> {
  const result = await run(command, args, root, allowFindings);
  let data: T;
  try { data = parse(result.stdout, result.stderr, result.code); }
  catch (error) {
    const detail = error instanceof Error ? error.message : "Could not parse scanner output.";
    throw new Error(`${name} output could not be parsed: ${detail}`);
  }
  return { value: data, run: { scanner: name, ...await toolDetails(name, command), findings: 0, status: "complete" } };
}

/** Starts a clock; the returned function says when it started and how long it ran. */
function timer(): () => { startedAt: string; durationMs: number } {
  const start = Date.now();
  return () => ({ startedAt: new Date(start).toISOString(), durationMs: Date.now() - start });
}

/** `workspace` is an empty folder outside the repository. Tools that load code or settings from the folder they run in run there. */
async function scanDirectory(root: string, workspace: string, repo: string, sha: string): Promise<RepositoryScan> {
  const runs: ScannerRun[] = []; const findings: NormalizedFinding[] = []; const read: Record<string, string[]> = {};
  const noteFilesRead = (name: string, data: unknown) => { const files = filesRead(name, data, root); if (files) read[name] = files; };
  const invoke = async (name: string, command: string, args: string[], allowFindings = false, findingFilePath?: string, parse: (stdout: string, stderr?: string, exitCode?: number) => unknown = (stdout) => JSON.parse(stdout), cwd = root) => {
    const time = timer();
    try {
      let result: Awaited<ReturnType<typeof scanner>>;
      try {
        result = await scanner(name, command, args, cwd, parse, allowFindings);
      } catch (primaryError) {
        const maven = name === "trivy" ? refusingMavenServer(primaryError) : null;
        if (maven) {
          logger.warn({ scanner: name, server: maven }, "A Maven server refused Trivy; retrying without Maven lookups");
          result = await scanner(name, command, [...args, "--offline-scan"], cwd, parse, allowFindings);
          Object.assign(result.run, { unreached: [maven], repeatable: false, reason: `${maven} refused to answer because it was asked too much, so packages that only it lists were not checked.` });
        } else if (name !== "pip-audit") throw primaryError;
        else {
          // pip-audit defaults to the PyPI advisory service. Retry against OSV
          // when that service or request fails so a transient PyPI outage does
          // not block remediation verification when the alternate feed works.
          const primaryReason = primaryError instanceof Error ? primaryError.message : "Scanner failed.";
          if (!isPipAuditAdvisoryServiceFailure(primaryError)) throw primaryError;
          logger.warn({ scanner: name, service: "pypi", reason: primaryReason }, "pip-audit primary advisory service failed; retrying with OSV");
          try {
            result = await scanner(name, command, ["--vulnerability-service", "osv", ...args], cwd, parse, allowFindings);
            result.run.version = `${result.run.version} (OSV fallback)`;
            result.run.advisories = "osv.dev, live";
          } catch (fallbackError) {
            const fallbackReason = fallbackError instanceof Error ? fallbackError.message : "Scanner failed.";
            throw new Error(`PyPI audit failed: ${primaryReason}; OSV fallback failed: ${fallbackReason}`);
          }
        }
      }
      const rows = normalizeScannerFindings(name, result.value, repo, sha, root);
      noteFilesRead(name, result.value);
      // pip-audit reports the vulnerable distribution name, not the
      // requirements file that caused it to be installed. Preserve the
      // manifest context so remediation targets a real repository file.
      if (name === "pip-audit" && findingFilePath) {
        const manifestPath = findingFilePath.replaceAll("\\", "/");
        for (const row of rows) {
          row.filePath = manifestPath;
          if (row.sourceUrl?.includes(`/blob/${sha}/`)) {
            row.sourceUrl = `https://github.com/${repo}/blob/${sha}/${manifestPath}`;
          }
        }
      }
      result.run.findings = rows.length; runs.push({ ...result.run, ...time() }); findings.push(...rows);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Scanner failed.";
      logger.warn({ scanner: name, reason }, "Repository scanner failed");
      runs.push({ scanner: name, version: "unknown", findings: 0, status: "failed", reason, ...time() });
    }
  };
  const files = await readdir(root, { recursive: true });
  const names = files.map(String);
  const ignoreFile = await access(join(root, ".trivyignore")).then(() => join(root, ".trivyignore"), () => null);
  const trivyConfig = join(workspace, "trivy-config.yaml");
  await writeFile(trivyConfig, TRIVY_CONFIG);
  await invoke("trivy", "trivy", trivyArgs(root, ignoreFile, trivyConfig), false, undefined, undefined, workspace);
  await invoke("semgrep", "semgrep", semgrepArgs(root), true, undefined, undefined, SEMGREP_RULES);
  await invoke("gitleaks", "gitleaks", gitleaksArgs(root));
  const addSkipped = (name: string, reason: string) => runs.push({ scanner: name, version: "not-run", findings: 0, status: "skipped", reason });
  if (names.some(n => n.endsWith(".py"))) await invoke("bandit", "bandit", banditArgs(root), true);
  else addSkipped("bandit", "No Python source files were found.");
  const lockfiles = npmLockfiles(names);
  let unreadNpmLockfiles: string[] = [];
  if (lockfiles.length) {
    const time = timer();
    try {
      const audit = await auditNpmLockfiles(root, lockfiles, run);
      const rows = audit.reports.flatMap(({ lockfile, report }) => normalizeScannerFindings("npm-audit", report, repo, sha, root, lockfile));
      if (audit.reports.length) runs.push({ scanner: "npm-audit", ...await toolDetails("npm-audit", "npm"), findings: rows.length, status: "complete", ...time() });
      findings.push(...rows);
      read["npm-audit"] = audit.reports.map(({ lockfile }) => lockfile);
      unreadNpmLockfiles = audit.unread;
      if (audit.unread.length) addSkipped("npm-audit", `npm could not read ${audit.unread.slice(0, 5).join(", ")}${audit.unread.length > 5 ? ` and ${audit.unread.length - 5} more` : ""}.`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Scanner failed.";
      logger.warn({ scanner: "npm-audit", reason }, "Repository scanner failed");
      runs.push({ scanner: "npm-audit", ...await toolDetails("npm-audit", "npm"), findings: 0, status: "failed", reason, ...time() });
    }
  } else addSkipped("npm-audit", "No npm lockfile was found.");
  const reqFiles = names.filter(n => /(^|[\\/])requirements[^/\\]*\.txt$/i.test(n));
  const partialPythonAudits: PartialPythonAudits = {};
  for (const [index, req] of reqFiles.entries()) {
    const manifest = manifestPath(root, req);
    const folder = join(workspace, `python-${index}`);
    let resolved: Awaited<ReturnType<typeof resolveRequirements>>;
    try {
      await mkdir(folder);
      resolved = await resolveRequirements(await readRequirements(root, req), folder, run);
      await writeFile(join(folder, "resolved.txt"), `${resolved.lines.join("\n")}\n`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Could not resolve the requirements.";
      logger.warn({ scanner: "pip-audit", reason }, "Repository scanner failed");
      runs.push({ scanner: "pip-audit", version: "unknown", findings: 0, status: "failed", reason });
      continue;
    }
    if (resolved.partial) partialPythonAudits[manifest] = resolved.checked;
    if (!resolved.lines.length) {
      addSkipped("pip-audit", resolved.partial ?? `${manifest} lists no packages.`);
      continue;
    }
    await invoke("pip-audit", "pip-audit", pipAuditArgs(join(folder, "resolved.txt")), true, manifest, parsePipAuditOutput, folder);
    const last = runs.at(-1)!;
    if (resolved.partial && last.status === "complete") last.reason = resolved.partial;
  }
  if (!reqFiles.length) addSkipped("pip-audit", "No supported requirements file was found.");
  const hasManifest = names.some(n => /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|requirements[^/\\]*\.txt|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/.test(n));
  if (hasManifest) await invoke("osv", "osv-scanner", osvArgs(root), true);
  else addSkipped("osv", "No supported dependency manifest or lockfile was found.");
  addLocations(findings);
  const paths = names.map((name) => name.replaceAll("\\", "/"));
  const silencers = await readSilencers(root, paths);
  for (const item of runs) {
    const settings = silencers.settings[item.scanner];
    if (settings) item.settings = settings;
  }
  // A profile is extra: without one, the scan is still whole.
  const profile = await profileRepository(root, paths).catch((error: unknown) => {
    logger.warn({ reason: error instanceof Error ? error.message : "unknown" }, "Could not profile the repository");
    return undefined;
  });
  return { findings, files: paths, silencers, scanners: runs, complete: runs.every(run => run.status !== "failed"), filesScanned: names.length, filesRead: read,
    ...(profile ? { profile } : {}),
    ...(Object.keys(partialPythonAudits).length ? { partialPythonAudits } : {}),
    ...(unreadNpmLockfiles.length ? { unreadNpmLockfiles } : {}) };
}

/** Unpacks one commit and scans it on this machine. */
export async function scanArchive(archive: string, repo: string, commitSha: string): Promise<RepositoryScan> {
  const base = await mkdtemp(join(tmpdir(), "bankai-scan-")); const root = join(base, "repo"); const workspace = join(base, "workspace");
  await mkdir(root); await mkdir(workspace);
  try {
    await execFile("tar", ["-xzf", archive, "--strip-components=1", "-C", root], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    await removeEscapingLinks(root);
    return await scanDirectory(root, workspace, repo, commitSha);
  } finally { await rm(base, { recursive: true, force: true }); }
}

/** Downloads the code of exactly one commit. */
export async function fetchArchive(creds: GithubCredentials, commitSha: string, archive: string): Promise<void> {
  const response = await fetch(`https://api.github.com/repos/${creds.repo}/tarball/${commitSha}`, { headers: { Authorization: `Bearer ${creds.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  if (!response.ok || !response.body) throw new Error(`Could not fetch pinned repository archive (${response.status}).`);
  await pipeline(response.body, createWriteStream(archive));
}

/** Scans one commit, in a sandbox when one is configured. A sandbox that fails fails the scan: it never runs here instead. */
export async function scanRepository(creds: GithubCredentials, commitSha: string): Promise<RepositoryScan> {
  const sandbox = sandboxSettings();
  const base = await mkdtemp(join(tmpdir(), "bankai-archive-")); const archive = join(base, "repo.tar.gz");
  try {
    await fetchArchive(creds, commitSha, archive);
    logger.info({ repo: creds.repo, commitSha, sandbox: Boolean(sandbox) }, "Running Bankai repository scanner set");
    return sandbox ? await scanInSandbox(sandbox, { archive, repo: creds.repo, commitSha }) : await scanArchive(archive, creds.repo, commitSha);
  } finally { await rm(base, { recursive: true, force: true }); }
}
