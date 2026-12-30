import type { NormalizedFinding } from "../../findings/csv-ingest.js";
import type { PartialPythonAudits } from "../dependency/python-requirements.js";
import type { RepoProfile } from "../profiling/types.js";
import type { Silencers } from "./silencers.js";

export interface ScannerRun {
  scanner: string;
  version: string;
  findings: number;
  status: "complete" | "skipped" | "failed";
  reason?: string;
  /** The rules it used, as far as they are known. */
  rules?: string;
  /** The vulnerability data it used. */
  advisories?: string;
  /** Whether version, rules and advisories name exactly what ran, so that another scan can be compared with this one. */
  repeatable?: boolean;
  /** A hash of the repository's files that tell this scanner what to ignore. */
  settings?: string;
  startedAt?: string;
  durationMs?: number;
  /** Hosts it asked for that a scan may not reach, or that refused to answer; see couldNotReach. */
  unreached?: string[];
}

export interface RepositoryScan {
  findings: NormalizedFinding[];
  scanners: ScannerRun[];
  complete: boolean;
  filesScanned: number;
  /** Every path in the commit. */
  files?: string[];
  silencers?: Silencers;
  /** Files each scanner fully read, for the scanners that say. Missing from this list means "no findings" proves nothing. */
  filesRead?: Record<string, string[]>;
  /** Set when some Python packages could not be checked; see absenceIsEvidence. */
  partialPythonAudits?: PartialPythonAudits;
  /** How the repository seems to be built and run. Missing when that could not be worked out. */
  profile?: RepoProfile;
  /** npm lockfiles in subfolders that npm could not read; see npmLockfileWasRead. */
  unreadNpmLockfiles?: string[];
}
