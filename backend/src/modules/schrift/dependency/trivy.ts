import { advisoryAliases, type AddFinding } from "../core/finding.js";
import { arr, object, str } from "../core/json.js";

const MAVEN_CENTRAL = "https://repo.maven.apache.org/maven2/";
/** Goes into a `trivy.yaml` in the folder that Trivy runs in: where it looks up the packages of a pom.xml. Maven Central refuses a computer that asks a lot; then its copy at Google answers. */
export const TRIVY_CONFIG = `scan:
  maven:
    mirrors:
      - source: ${MAVEN_CENTRAL}
        targets:
          - ${MAVEN_CENTRAL}
          - https://maven-central.storage-download.googleapis.com/maven2/
`;

/** The Maven server that refused Trivy because it was asked too much. Trivy then stops, whatever else it could have checked. */
export const refusingMavenServer = (error: unknown): string | null =>
  (error instanceof Error && /remote Maven repository returned 429 .{0,40}? for https?:\/\/([a-z0-9.-]+)/i.exec(error.message)?.[1]?.toLowerCase()) || null;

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
