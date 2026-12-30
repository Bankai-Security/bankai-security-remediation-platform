// Writes open findings as SARIF 2.1.0, which other security tools read. It uses no database: the caller supplies the findings.
import type { Severity } from "../../findings/finding-types.js";
import { scannerName } from "../core/evidence.js";
import type { ScannerRun } from "../core/types.js";

export interface SarifFinding {
  fingerprint: string;
  external_id: string | null;
  title: string;
  severity: Severity;
  cvss_score: number | null;
  cwe: string | null;
  component: string | null;
  file_path: string | null;
  finding_type: string | null;
  description: string | null;
  remediation_guidance: string | null;
  fix_available: string | null;
  source_url: string | null;
  line_start: number | null;
  line_end: number | null;
  /** The commit where the finding was last seen. Its lines belong to that commit. */
  commit_sha: string | null;
  scanner_provenance: unknown[] | null;
}

export interface SarifScan { repository: string | null; commitSha: string; scanners: ScannerRun[]; complete: boolean }

const LEVEL: Record<Severity, "error" | "warning" | "note"> = { Critical: "error", High: "error", Medium: "warning", Low: "note" };
/** GitHub sorts findings by this number, in the bands of CVSS. */
const SCORE: Record<Severity, number> = { Critical: 9.5, High: 8, Medium: 5.5, Low: 2 };

const line = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
const uri = (path: string) => path.replaceAll("\\", "/").replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
const place = (path: string, start: number | null, end: number | null = null) => ({
  physicalLocation: {
    artifactLocation: { uri: uri(path), uriBaseId: "%SRCROOT%" },
    ...(start ? { region: { startLine: start, ...(end && end >= start ? { endLine: end } : {}) } } : {}),
  },
});

/** Other places where the same scanner saw the same finding. */
function otherPlaces(finding: SarifFinding, scanner: string) {
  return (finding.scanner_provenance ?? []).flatMap((item) => {
    const seen = item as { scanner?: unknown; locations?: unknown } | null;
    if (typeof seen?.scanner !== "string" || scannerName({ findingType: seen.scanner }) !== scanner || !Array.isArray(seen.locations)) return [];
    return (seen.locations as Array<{ path?: unknown; line?: unknown } | null>).flatMap((at) => {
      const start = line(at?.line);
      return typeof at?.path !== "string" || !at.path || (at.path === finding.file_path && start === line(finding.line_start)) ? [] : [place(at.path, start)];
    });
  }).map((location, index) => ({ id: index + 1, ...location }));
}

const ruleId = (finding: SarifFinding) => finding.external_id?.trim() || finding.title;
const score = (finding: SarifFinding) => finding.cvss_score && finding.cvss_score > 0 && finding.cvss_score <= 10 ? finding.cvss_score : SCORE[finding.severity];

/** One run for each scanner. A scanner that failed or was skipped is there too, and says so: no results must not look like a clean one. */
export function toSarif(findings: SarifFinding[], scan: SarifScan | null) {
  const names = new Set([...(scan?.scanners ?? []).map((run) => scannerName({ findingType: run.scanner })), ...findings.map((finding) => scannerName({ findingType: finding.finding_type }) || "bankai")]);
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [...names].sort().map((name) => {
      const own = findings.filter((finding) => (scannerName({ findingType: finding.finding_type }) || "bankai") === name)
        .sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
      const runs = (scan?.scanners ?? []).filter((run) => scannerName({ findingType: run.scanner }) === name);
      const rules = [...new Set(own.map(ruleId))].sort();
      const versions = [...new Set(runs.map((run) => run.version).filter(Boolean))].join(", ");
      return {
        tool: {
          driver: {
            name, ...(versions ? { version: versions } : {}),
            rules: rules.map((id) => {
              const same = own.filter((finding) => ruleId(finding) === id);
              const [first] = same as [SarifFinding, ...SarifFinding[]];
              const link = same.map((finding) => finding.source_url).find((url) => url && /^https?:\/\//.test(url) && !/^https:\/\/github\.com\/[^/]*\/[^/]*\/blob\//.test(url));
              const weaknesses = [...new Set(same.flatMap((finding) => finding.cwe?.toUpperCase().match(/CWE-\d+/g) ?? []))].sort();
              return {
                id, shortDescription: { text: first.title }, ...(link ? { helpUri: encodeURI(decodeSafely(link)) } : {}),
                properties: { "security-severity": Math.max(...same.map(score)).toFixed(1), tags: ["security", ...weaknesses.map((cwe) => `external/cwe/${cwe.toLowerCase()}`)] },
              };
            }),
          },
        },
        // Without a run of this scanner, the findings come from an earlier scan, and nothing is known about the last one.
        invocations: runs.length ? runs.map((run) => ({
          executionSuccessful: run.status === "complete",
          ...(run.startedAt ? { startTimeUtc: run.startedAt } : {}),
          ...(run.status === "complete" ? {} : { toolExecutionNotifications: [{ level: run.status === "failed" ? "error" : "note", message: { text: `${run.scanner} ${run.status === "failed" ? "failed" : "was skipped"}${run.reason ? `: ${run.reason}` : "."}` } }] }),
        })) : [{ executionSuccessful: false, toolExecutionNotifications: [{ level: "note", message: { text: `${name} did not run in the last scan.` } }] }],
        ...(scan?.repository ? { versionControlProvenance: [{ repositoryUri: `https://github.com/${scan.repository}`, revisionId: scan.commitSha }] } : {}),
        columnKind: "utf16CodeUnits",
        results: own.map((finding) => {
          const others = otherPlaces(finding, name);
          const text = [finding.description?.trim() || finding.title, finding.fix_available && `Fixed in: ${finding.fix_available}`].filter(Boolean).join("\n\n");
          return {
            ruleId: ruleId(finding), ruleIndex: rules.indexOf(ruleId(finding)), level: LEVEL[finding.severity], message: { text },
            ...(finding.file_path ? { locations: [place(finding.file_path, line(finding.line_start), line(finding.line_end))] } : {}),
            ...(others.length ? { relatedLocations: others } : {}),
            partialFingerprints: { "bankaiFingerprint/v1": finding.fingerprint },
            properties: {
              severity: finding.severity,
              ...(finding.component ? { component: finding.component } : {}),
              ...(finding.commit_sha ? { lastSeenCommit: finding.commit_sha } : {}),
              ...(finding.remediation_guidance ? { guidance: finding.remediation_guidance } : {}),
            },
          };
        }),
        properties: { lastScanComplete: scan?.complete ?? false },
      };
    }),
  };
}

function decodeSafely(url: string): string {
  try { return decodeURI(url); } catch { return url; }
}
