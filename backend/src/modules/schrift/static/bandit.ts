import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const banditArgs = (root: string): string[] => ["-q", "-f", "json", "-r", root];

export function normalizeBandit(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const r of arr(root.results).map(object)) add({ id: str(r.test_id), title: str(r.issue_text), severity: r.issue_severity, path: str(r.filename), line: typeof r.line_number === "number" ? r.line_number : null, description: str(r.issue_text), guidance: str(r.more_info) });
}
