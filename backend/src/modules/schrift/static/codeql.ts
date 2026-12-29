import type { AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

// Bankai does not run CodeQL itself.
export function normalizeCodeql(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const run of arr(root.runs).map(object)) for (const r of arr(run.results).map(object)) { const loc = object(arr(r.locations)[0]); const physical = object(object(loc.physicalLocation).artifactLocation); const region = object(object(loc.physicalLocation).region); add({ id: str(r.ruleId), title: str(r.message && object(r.message).text), severity: str(r.level), path: str(physical.uri), line: typeof region.startLine === "number" ? region.startLine : null, description: str(r.message && object(r.message).text) }); }
}
