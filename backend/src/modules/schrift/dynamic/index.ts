// Runs the approved apps of one commit on a machine of their own. It only finds out whether they start.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../../../lib/logger.js";
import type { GithubCredentials } from "../../integrations/github/github.js";
import { fetchArchive } from "../core/scan.js";
import { withMachine } from "./machine.js";
import { runApps } from "./runner.js";
import type { AppToRun, LiveRun } from "./types.js";

export async function runCommit(creds: GithubCredentials, commitSha: string, apps: AppToRun[]): Promise<LiveRun> {
  const base = await mkdtemp(join(tmpdir(), "bankai-live-"));
  const archive = join(base, "repo.tar.gz");
  try {
    // The token stays here. The machine gets the archive.
    await fetchArchive(creds, commitSha, archive);
    const run = await withMachine((machine) => runApps(machine, { archive, commitSha, apps }));
    logger.info({ repo: creds.repo, commitSha, seconds: run.seconds, apps: run.apps.map(({ root, outcome, step }) => ({ root, outcome, step })) }, "Live run finished");
    return run;
  } finally { await rm(base, { recursive: true, force: true }); }
}
