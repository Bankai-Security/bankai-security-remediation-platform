import type { NormalizedFinding } from "../../findings/csv-ingest.js";
import { normalizeNpmAudit } from "../dependency/npm-audit.js";
import { normalizeOsv } from "../dependency/osv.js";
import { normalizePipAudit } from "../dependency/pip-audit.js";
import { normalizeTrivy } from "../dependency/trivy.js";
import { normalizeBandit } from "../static/bandit.js";
import { normalizeCodeql } from "../static/codeql.js";
import { normalizeGitleaks } from "../static/gitleaks.js";
import { normalizeSemgrep } from "../static/semgrep.js";
import { finding, type AddFinding } from "./finding.js";

const NORMALIZERS: Record<string, (data: unknown, add: AddFinding, lockfile?: string) => void> = {
  trivy: normalizeTrivy,
  semgrep: normalizeSemgrep,
  bandit: normalizeBandit,
  gitleaks: normalizeGitleaks,
  "npm-audit": normalizeNpmAudit,
  "pip-audit": normalizePipAudit,
  osv: normalizeOsv,
  codeql: normalizeCodeql,
};

export function normalizeScannerFindings(scanner: string, data: unknown, repo: string, sha: string, repoRoot: string, lockfile?: string): NormalizedFinding[] {
  const out: NormalizedFinding[] = [];
  NORMALIZERS[scanner]?.(data, (value) => out.push(finding({ ...value, scanner, commitSha: sha, __repo: repo, repoRoot })), lockfile);
  return out;
}
