// Whether a finding missing from a scan is really gone. A scanner that did not look, or that looks for other things
// than before, also reports nothing.
import { npmLockfileWasRead } from "../dependency/npm-audit.js";
import { absenceIsEvidence } from "../dependency/python-requirements.js";
import type { RepositoryScan, ScannerRun } from "./types.js";

export interface AbsentFinding { findingType?: string | null; component?: string | null; filePath?: string | null }

const SCANNERS = new Set(["trivy", "semgrep", "gitleaks", "bandit", "npm-audit", "pip-audit", "osv"]);
export const scannerName = (finding: { findingType?: string | null }) => finding.findingType?.trim().toLowerCase().replace(/[\s_]+/g, "-") ?? "";
export const isScannerFinding = (finding: AbsentFinding) => SCANNERS.has(scannerName(finding));

const samePath = (path: string) => path.replaceAll("\\", "/").toLowerCase();
const runsOf = (runs: ScannerRun[], scanner: string) => runs.filter((run) => scannerName({ findingType: run.scanner }) === scanner);
const includes = (paths: string[] | undefined, path: string) => paths?.some((item) => samePath(item) === samePath(path)) ?? false;

/** Files for which Trivy also reads other servers. What it says about any other file does not depend on them. */
const TRIVY_FETCHES = /(?:^|[\\/])(?:pom\.xml|[^\\/]+\.(?:jar|war|ear|par|tf|tf\.json))$/i;

/** Why a host that the scan got no answer from could hide this finding, or null. */
export function couldNotReach(scan: Pick<RepositoryScan, "scanners">, finding: AbsentFinding): string | null {
  const scanner = scannerName(finding);
  const hosts = [...new Set(runsOf(scan.scanners, scanner).flatMap((run) => run.unreached ?? []))];
  if (!hosts.length || (scanner === "trivy" && finding.filePath && !TRIVY_FETCHES.test(finding.filePath))) return null;
  return `${scanner} could not reach ${hosts.slice(0, 5).join(", ")}.`;
}

/** Why this scan cannot show that the finding is gone, or null when its scanner looked. A file that no longer exists needs no reading. */
export function whyNotChecked(scan: RepositoryScan, finding: AbsentFinding): string | null {
  const scanner = scannerName(finding);
  if (!SCANNERS.has(scanner)) return "Bankai does not run the scanner that reported it.";
  const runs = runsOf(scan.scanners, scanner);
  if (!runs.length || runs.some((run) => run.status === "failed")) return `${scanner} did not finish.`;
  if (!absenceIsEvidence(scan.partialPythonAudits, finding)) return "pip-audit could not check this package.";
  if (!npmLockfileWasRead(scan.unreadNpmLockfiles, finding)) return "npm could not read the lockfile.";
  const unreached = couldNotReach(scan, finding);
  if (unreached && !(finding.filePath && scan.files && !includes(scan.files, finding.filePath))) return unreached;
  const read = scan.filesRead?.[scanner];
  if (finding.filePath && includes(read, finding.filePath)) return null;
  if (finding.filePath && scan.files && !includes(scan.files, finding.filePath)) return null;
  if (!runs.some((run) => run.status === "complete")) return `${scanner} did not run.`;
  return read ? `${scanner} did not read the file.` : null;
}

/** What a scanner's silence about one file depended on. Stored with a finding, so that an older commit is scanned again only once. */
export interface FileEvidence { tools: string; reported: boolean; comments: number; settings: string | null }

/** The scanner and rules used now. */
export const toolsUsed = (scan: RepositoryScan, scanner: string) => [...new Set(runsOf(scan.scanners, scanner).filter((run) => run.status === "complete").map((run) => `${run.version} | ${run.rules ?? ""}`))].sort().join(", ");

export function fileEvidence(scan: RepositoryScan, finding: AbsentFinding, reported: boolean): FileEvidence {
  const scanner = scannerName(finding);
  return {
    tools: toolsUsed(scan, scanner), reported,
    comments: scan.silencers?.comments[scanner]?.[samePath(finding.filePath ?? "")] ?? 0,
    settings: scan.silencers?.settings[scanner] ?? null,
  };
}

/** Whether two scans used exactly the same scanner, rules, advisories and ignore settings. */
export function sameTools(before: ScannerRun[], now: ScannerRun[], scanner: string): boolean {
  const describe = (runs: ScannerRun[]) => {
    const complete = runsOf(runs, scanner).filter((run) => run.status === "complete");
    if (!complete.length || !complete.every((run) => run.repeatable)) return null;
    return JSON.stringify([...new Set(complete.map((run) => JSON.stringify([run.version, run.rules ?? null, run.advisories ?? null, run.settings ?? null])))].sort());
  };
  const earlier = describe(before);
  return earlier !== null && earlier === describe(now);
}

/** Why the finding's absence is not a fix, given what today's scanner says about the commit it was last seen in. */
export function whyNotFixed(before: FileEvidence, now: FileEvidence, scanner: string): string | null {
  if (!before.reported) return `${scanner} no longer reports it in the older commit either, so the scanner changed and not the code.`;
  // Without a run now there was nothing left to read, so nothing could be ignored.
  if (now.tools && before.settings !== now.settings) return `The repository changed what ${scanner} ignores.`;
  if (now.comments > before.comments) return `The file now tells ${scanner} to ignore code.`;
  return null;
}
