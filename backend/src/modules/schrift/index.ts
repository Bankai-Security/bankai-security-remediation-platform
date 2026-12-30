// Schrift finds vulnerabilities: it scans one exact commit and returns findings. It reads no database and decides nothing
// about tickets. The rest of Bankai uses only this file and reporting/.
export { scanRepository } from "./core/scan.js";
export type { RepositoryScan, ScannerRun } from "./core/types.js";
export { couldNotReach, fileEvidence, isScannerFinding, sameTools, scannerName, toolsUsed, whyNotChecked, whyNotFixed, type FileEvidence } from "./core/evidence.js";
export { PROFILER_VERSION, repoProfileSchema, type ProfiledApp, type RepoProfile } from "./profiling/types.js";
export { OFFERED as OFFERED_VERSIONS } from "./profiling/versions.js";
export { runCommit } from "./dynamic/index.js";
export { matchProblems, type CodeFinding, type Link, type Match } from "./correlation/match.js";
export { compare, type Comparison } from "./correlation/compare.js";
export type { ApiRun, AppRun, AppToRun, LiveRun, Problem, TestRun } from "./dynamic/types.js";
export { newerSemgrepRules, semgrepRuleExists } from "./static/semgrep.js";
export { npmLockfileWasRead } from "./dependency/npm-audit.js";
export { absenceIsEvidence, type PartialPythonAudits } from "./dependency/python-requirements.js";
