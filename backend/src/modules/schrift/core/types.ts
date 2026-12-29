import type { NormalizedFinding } from "../../findings/csv-ingest.js";
import type { PartialPythonAudits } from "../dependency/python-requirements.js";

export interface ScannerRun {
  scanner: string;
  version: string;
  findings: number;
  status: "complete" | "skipped" | "failed";
  reason?: string;
}

export interface RepositoryScan {
  findings: NormalizedFinding[];
  scanners: ScannerRun[];
  complete: boolean;
  filesScanned: number;
  /** Set when some Python packages could not be checked; see absenceIsEvidence. */
  partialPythonAudits?: PartialPythonAudits;
  /** npm lockfiles in subfolders that npm could not read; see npmLockfileWasRead. */
  unreadNpmLockfiles?: string[];
}
