import { advisoryAliases, type AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

export const trivyArgs = (root: string, ignoreFile: string | null): string[] => ["fs", "--scanners", "vuln,misconfig,secret", "--format", "json", "--quiet", ...(ignoreFile ? ["--ignorefile", ignoreFile] : []), root];

export function normalizeTrivy(data: unknown, add: AddFinding): void {
  const root = object(data);
  for (const result of arr(root.Results).map(object)) {
    const target = str(result.Target);
    for (const v of arr(result.Vulnerabilities).map(object)) {
      const vulnerabilityId = str(v.VulnerabilityID);
      const cves = advisoryAliases(vulnerabilityId, arr(v.CVEIDs).map(String));
      add({ id: vulnerabilityId, title: str(v.Title), severity: v.Severity, path: target, component: str(v.PkgName), description: str(v.Description), url: str(v.PrimaryURL), cves, fixed: str(v.FixedVersion), guidance: str(arr(v.References).map(String).join("; ")) });
    }
    for (const m of arr(result.Misconfigurations).map(object)) { const cause = object(m.CauseMetadata); add({ id: str(m.ID), title: str(m.Title), severity: m.Severity, path: target, line: typeof cause.StartLine === "number" ? cause.StartLine : null, description: str(m.Message), url: str(m.PrimaryURL), guidance: str(m.Resolution) }); }
    for (const s of arr(result.Secrets).map(object)) add({ id: str(s.RuleID), title: str(s.Title) || str(s.RuleID), severity: s.Severity, path: target, line: typeof s.StartLine === "number" ? s.StartLine : null, description: "Potential secret detected; value redacted.", guidance: "Rotate the exposed credential and remove it from repository history." });
  }
}
