import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

/**
 * Bankai's own copy of the rules. Semgrep must be started in this folder: it puts the folder it was given for the rules
 * in front of each rule's name, and the name is part of the fingerprint. scripts/bundle-semgrep-rules.py makes rules.json.
 */
export const SEMGREP_RULES = fileURLToPath(new URL("../../../../semgrep-rules", import.meta.url));

export const semgrepArgs = (root: string): string[] => ["scan", "--json", "--quiet", "--metrics=off", "--disable-version-check", "--config", "rules.json", root];

let rules: { names: Set<string>; digest: string } | undefined;
function readRules() {
  if (rules) return rules;
  const files = readdirSync(SEMGREP_RULES, { recursive: true }).map((file) => String(file).replaceAll("\\", "/")).filter((file) => file.endsWith(".yml")).sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(SEMGREP_RULES, file))).update("\0");
  return rules = { names: new Set(files.map((file) => file.slice(0, -".yml".length).replaceAll("/", ".").toLowerCase())), digest: hash.digest("hex") };
}

/** Names the exact rules, so that two scans can be compared. */
export const semgrepRules = (): string => `Bankai's copy, sha256:${readRules().digest}`;

/** False for a Semgrep finding whose rule Bankai no longer runs: a scan without it then says nothing about the code. */
export function semgrepRuleExists(finding: { findingType?: string | null; externalId?: string | null }): boolean {
  return finding.findingType?.trim().toLowerCase() !== "semgrep" || readRules().names.has(finding.externalId?.trim().toLowerCase() ?? "");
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
