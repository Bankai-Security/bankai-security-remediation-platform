import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";
import type { RepositoryScan } from "../core/types.js";
import { RETIRED_RULE_CWE } from "./retired-semgrep-rules.js";

/**
 * Bankai's own copy of the rules. Semgrep must be started in this folder: it puts the folder it was given for the rules
 * in front of each rule's name, and the name is part of the fingerprint. scripts/bundle-semgrep-rules.py makes rules.json.
 */
export const SEMGREP_RULES = fileURLToPath(new URL("../../../../semgrep-rules", import.meta.url));

export const semgrepArgs = (root: string): string[] => ["scan", "--json", "--quiet", "--metrics=off", "--disable-version-check", "--config", "rules.json", root];

let rules: { cwes: Map<string, number>; digest: string } | undefined;
function readRules() {
  if (rules) return rules;
  const files = readdirSync(SEMGREP_RULES, { recursive: true }).map((file) => String(file).replaceAll("\\", "/")).filter((file) => file.endsWith(".yml")).sort();
  const hash = createHash("sha256");
  const cwes = new Map<string, number>();
  for (const file of files) {
    const text = readFileSync(join(SEMGREP_RULES, file), "utf8");
    hash.update(`${file}\0`).update(text).update("\0");
    cwes.set(file.slice(0, -".yml".length).replaceAll("/", ".").toLowerCase(), Number(/^\s*cwe:\s*["']?CWE-(\d+)/m.exec(text)?.[1]));
  }
  return rules = { cwes, digest: hash.digest("hex") };
}

/** Names the exact rules, so that two scans can be compared. */
export const semgrepRules = (): string => `Bankai's copy, sha256:${readRules().digest}`;

/** False for a Semgrep finding whose rule Bankai no longer runs: a scan without it then says nothing about the code. */
export function semgrepRuleExists(finding: { findingType?: string | null; externalId?: string | null }): boolean {
  return finding.findingType?.trim().toLowerCase() !== "semgrep" || readRules().cwes.has(finding.externalId?.trim().toLowerCase() ?? "");
}

/**
 * The rules of today that report this old rule's problem in `scan`: the same weakness on the same line. Empty unless that is
 * so for every line Bankai knows of. `scan` must be of the commit the finding was last seen in, because lines move.
 */
export function newerSemgrepRules(scan: RepositoryScan, finding: { externalId: string | null; filePath: string | null; lines: number[] }): string[] {
  const cwe = RETIRED_RULE_CWE.get(finding.externalId?.trim().toLowerCase() ?? "");
  if (!cwe || !finding.filePath || !finding.lines.length) return [];
  const path = finding.filePath.toLowerCase();
  const found = scan.findings.filter((item) => item.findingType === "semgrep" && item.externalId && item.filePath?.toLowerCase() === path && readRules().cwes.get(item.externalId.toLowerCase()) === cwe);
  const names = new Set<string>();
  for (const line of finding.lines) {
    const here = found.filter((item) => item.lineStart === line);
    if (!here.length) return [];
    for (const item of here) names.add(item.externalId!);
  }
  return [...names].sort();
}

export function normalizeSemgrep(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const r of arr(root.results).map(object)) {
    const extra = object(r.extra); const metadata = object(extra.metadata); const start = object(r.start); const message = str(extra.message);
    add({
      id: str(r.check_id), title: str(metadata.shortDescription) ?? message, severity: str(metadata["security-severity"]) ?? extra.severity,
      path: str(r.path), line: typeof start.line === "number" ? start.line : null, description: message, url: str(metadata.source),
    });
  }
}
