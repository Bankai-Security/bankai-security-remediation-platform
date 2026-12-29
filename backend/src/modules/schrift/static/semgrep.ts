import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const semgrepArgs = (root: string): string[] => ["scan", "--json", "--quiet", "--metrics=off", "--config", "p/security-audit", root];

export function normalizeSemgrep(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const r of arr(root.results).map(object)) { const e = object(r.extra); const m = object(r.start); add({ id: str(r.check_id), title: str(e.message), severity: e.severity, path: str(r.path), line: typeof m.line === "number" ? m.line : null, description: str(e.message), url: str(e.metadata && object(e.metadata).source) }); }
}
