import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const gitleaksArgs = (root: string): string[] => ["dir", "--report-format", "json", "--report-path", "-", "--exit-code", "0", root];

export function normalizeGitleaks(data: unknown, add: AddFinding): void {
  for (const r of arr(data).map(object)) add({ id: str(r.RuleID), title: str(r.Description) || str(r.RuleID), severity: "high", path: str(r.File), line: typeof r.StartLine === "number" ? r.StartLine : null, description: str(r.Secret) ? `Potential secret detected by ${String(r.RuleID)}.` : str(r.Description), guidance: "Revoke and rotate the exposed secret; remove it from repository history." });
}
