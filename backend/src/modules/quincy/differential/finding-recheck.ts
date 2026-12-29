import { findingStillPresent, normalizePath, normalizeScanner, type FindingRevalidationIdentity } from "../baseline/finding-revalidation.js";

export interface ChangedFile {
  path: string;
  previousPath: string | null;
  status: string;
  /** The change as GitHub shows it, or null when GitHub leaves it out (large or binary files). */
  patch: string | null;
}

export interface FixScan {
  findings: FindingRevalidationIdentity[];
  scanners: Array<{ scanner: string; status: string }>;
  /** Files each scanner reported reading. A scanner that does not say is absent. */
  filesRead?: Record<string, string[]>;
}

export interface FindingRecheck {
  status: "passed" | "failed" | "untested";
  reason: string;
}

// What makes a scanner stop reporting something without the code being fixed.
const SILENCERS: Record<string, { inline?: RegExp; files?: RegExp }> = {
  semgrep: { inline: /nosem/i, files: /(^|\/)\.(semgrepignore|gitignore)$/ },
  bandit: { inline: /nosec/i, files: /(^|\/)\.bandit$/ },
  gitleaks: { inline: /gitleaks:allow/i, files: /(^|\/)(\.gitleaksignore|\.?gitleaks\.toml)$/ },
  trivy: { inline: /(trivy|tfsec):ignore/i, files: /(^|\/)(\.trivyignore(\.ya?ml)?|trivy(-secret)?\.ya?ml)$/ },
  osv: { files: /(^|\/)osv-scanner\.toml$/ },
  "npm-audit": { files: /(^|\/)\.npmrc$/ },
  "pip-audit": {},
};
const DEPENDENCY_SCANNERS = new Set(["npm-audit", "pip-audit", "osv"]);
const DEPENDENCY_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|pipfile(\.lock)?|cargo\.(toml|lock)|go\.(mod|sum)|gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|gradle\.lockfile|packages\.lock\.json)$/i;

const addedLines = (patch: string) => patch.split("\n").filter((line) => line.startsWith("+")).join("\n");

/**
 * Whether a scan of the fixed commit shows the original finding is gone. "passed" needs proof that the scanner could
 * still have found it; anything less is "untested". `changes` is everything the pull request changes, or null when unknown.
 * `absenceIsEvidence` is the scanner's own answer to whether it looked at this finding's package.
 */
export function recheckFinding(input: {
  finding: FindingRevalidationIdentity;
  scan: FixScan;
  changes: ChangedFile[] | null;
  absenceIsEvidence: boolean;
}): FindingRecheck {
  const { finding, scan, changes } = input;
  const untested = (reason: string): FindingRecheck => ({ status: "untested", reason });
  const scanner = normalizeScanner(finding.findingType);

  if (findingStillPresent(finding, scan.findings)) return { status: "failed", reason: "The scan of this commit still reports it." };

  const silencer = SILENCERS[scanner];
  if (!silencer) return untested("The finding did not come from a scanner Bankai runs.");
  const runs = scan.scanners.filter((run) => normalizeScanner(run.scanner) === scanner);
  if (runs.some((run) => run.status === "failed") || !runs.some((run) => run.status === "complete")) return untested(`${scanner} did not run on this commit.`);
  if (!input.absenceIsEvidence) return untested(`${scanner} could not check this package.`);
  if (!changes) return untested("Bankai could not read what the pull request changes.");

  const changed = changes.map((file) => ({ ...file, path: normalizePath(file.path), previousPath: file.previousPath && normalizePath(file.previousPath) }));
  if (changed.some((file) => silencer.files?.test(file.path) || (file.previousPath && silencer.files?.test(file.previousPath)))) {
    return untested(`The pull request changes what ${scanner} ignores.`);
  }

  const path = normalizePath(finding.filePath);
  if (DEPENDENCY_SCANNERS.has(scanner) || (scanner === "trivy" && finding.component)) {
    const dependencyFiles = changed.filter((file) => file.path === path || file.previousPath === path || DEPENDENCY_FILE.test(file.path) || DEPENDENCY_FILE.test(file.previousPath ?? ""));
    if (!dependencyFiles.length) return untested("The pull request does not change a dependency file.");
    if (dependencyFiles.some((file) => file.status === "removed" || file.status === "renamed")) return untested("The pull request removes or moves a dependency file.");
  } else {
    if (!path) return untested("The finding has no file.");
    const file = changed.find((item) => item.path === path);
    if (!file) return untested(changed.some((item) => item.previousPath === path) ? "The pull request moves the file." : "The pull request does not change the file.");
    if (file.status === "removed") return untested("The pull request deletes the file.");
    if (file.patch === null) return untested("GitHub did not show what changed in the file.");
    if (silencer.inline?.test(addedLines(file.patch))) return untested(`The pull request tells ${scanner} to ignore code in the file.`);
    const rule = finding.externalId?.trim().toLowerCase();
    const others = new Set(changed.filter((item) => item.path !== path).map((item) => item.path));
    if (rule && scan.findings.some((item) => normalizeScanner(item.findingType) === scanner && item.externalId?.trim().toLowerCase() === rule && others.has(normalizePath(item.filePath)))) {
      return untested("The same problem is reported in another file the pull request changes, so it may have moved there.");
    }
  }

  const read = scan.filesRead?.[scanner];
  if (read && !read.some((item) => normalizePath(item) === path)) return untested(`${scanner} could not read the file.`);
  return { status: "passed", reason: `${scanner} checked this commit and no longer reports it.` };
}
