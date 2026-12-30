import { describe, expect, it } from "vitest";
import type { ScannerRun } from "../core/types.js";
import { toSarif, type SarifFinding } from "./sarif.js";

const SHA = "a".repeat(40);
const finding = (extra: Partial<SarifFinding> = {}): SarifFinding => ({
  fingerprint: "semgrep:1", external_id: "sql-injection", title: "SQL injection", severity: "High", cvss_score: null, cwe: "CWE-89", component: null, file_path: "src/a b.ts", finding_type: "semgrep",
  description: "Input reaches a query.", remediation_guidance: null, fix_available: null, source_url: `https://github.com/acme/shop/blob/${SHA}/src/a.ts#L3`, line_start: 3, line_end: 3, commit_sha: SHA, scanner_provenance: null, ...extra,
});
const run = (scanner: string, extra: Partial<ScannerRun> = {}): ScannerRun => ({ scanner, version: "1.0", findings: 0, status: "complete", ...extra });
const scan = (scanners: ScannerRun[], complete = true) => ({ repository: "acme/shop", commitSha: SHA, scanners, complete });

describe("SARIF", () => {
  it("writes a finding with its rule, place and fingerprint", () => {
    const report = toSarif([finding()], scan([run("Semgrep")]));
    expect(report).toMatchObject({ version: "2.1.0", runs: [{
      tool: { driver: { name: "semgrep", version: "1.0", rules: [{ id: "sql-injection", properties: { "security-severity": "8.0", tags: ["security", "external/cwe/cwe-89"] } }] } },
      invocations: [{ executionSuccessful: true }],
      versionControlProvenance: [{ repositoryUri: "https://github.com/acme/shop", revisionId: SHA }],
      results: [{ ruleId: "sql-injection", ruleIndex: 0, level: "error", partialFingerprints: { "bankaiFingerprint/v1": "semgrep:1" }, properties: { lastSeenCommit: SHA },
        locations: [{ physicalLocation: { artifactLocation: { uri: "src/a%20b.ts", uriBaseId: "%SRCROOT%" }, region: { startLine: 3, endLine: 3 } } }] }],
    }] });
    // A link to the code is not the rule's documentation.
    expect(report.runs[0]!.tool.driver.rules[0]).not.toHaveProperty("helpUri");
  });

  it("does not let a scanner that failed, was skipped or did not run look clean", () => {
    const { runs } = toSarif([finding({ finding_type: "bandit", fingerprint: "bandit:1" })], scan([run("trivy", { status: "failed", reason: "no database" }), run("npm-audit", { status: "skipped" })], false));
    expect(runs.map((item) => [item.tool.driver.name, item.invocations.map((one) => one.executionSuccessful), item.results.length])).toEqual([["bandit", [false], 1], ["npm-audit", [false], 0], ["trivy", [false], 0]]);
    expect(JSON.stringify(runs[2])).toContain("trivy failed: no database");
    expect(runs[0]!.properties.lastScanComplete).toBe(false);
  });

  it("keeps findings without a file or line, and names every other place", () => {
    const { runs } = toSarif([
      finding({ fingerprint: "semgrep:0", file_path: null, line_start: null, line_end: null }),
      finding({ line_start: 0, scanner_provenance: [null, { kind: "last-seen-check" }, { scanner: "semgrep", locations: [{ path: "src/a b.ts", line: 9 }, null] }, { scanner: "bandit", locations: [{ path: "x.py", line: 1 }] }] }),
    ], scan([run("semgrep")]));
    expect(runs[0]!.results[0]).not.toHaveProperty("locations");
    expect(runs[0]!.results[1]!.locations![0]!.physicalLocation).not.toHaveProperty("region");
    expect(runs[0]!.results[1]!.relatedLocations).toMatchObject([{ id: 1, physicalLocation: { region: { startLine: 9 } } }]);
  });

  it("gives the same report for the same findings in another order", () => {
    const two = [finding(), finding({ fingerprint: "semgrep:2", external_id: "xss", title: "XSS" })];
    expect(JSON.stringify(toSarif(two, null))).toBe(JSON.stringify(toSarif([...two].reverse(), null)));
  });
});
