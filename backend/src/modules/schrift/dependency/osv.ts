import { advisoryAliases, type AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const osvArgs = (root: string): string[] => ["scan", "source", "-r", root, "--format", "json"];

export function normalizeOsv(data: unknown, add: AddFinding): void {
  const root = object(data);
  const results = arr(root.results);
  for (const result of results.map(object)) for (const pkg of arr(result.packages).map(object)) for (const v of arr(pkg.vulnerabilities).map(object)) {
    const aliases = arr(v.aliases).map(String);
    const vulnerabilityId = str(v.id);
    if (vulnerabilityId?.startsWith("CVE-") && !aliases.includes(vulnerabilityId)) aliases.push(vulnerabilityId);
    add({ id: vulnerabilityId, title: str(v.summary) || str(v.id), severity: object(v.database_specific).severity, path: str(object(pkg.package).name) ? str(result.source && object(result.source).path) : null, component: str(object(pkg.package).name), description: str(v.details), url: str(v.references && arr(v.references).map(object).find(x => x.type === "ADVISORY")?.url), cves: advisoryAliases(vulnerabilityId, aliases) });
  }
}
