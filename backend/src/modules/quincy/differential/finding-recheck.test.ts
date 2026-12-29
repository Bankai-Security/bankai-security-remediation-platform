import { describe, expect, it } from "vitest";
import type { FindingRevalidationIdentity } from "../baseline/finding-revalidation.js";
import { recheckFinding, type ChangedFile } from "./finding-recheck.js";

const code: FindingRevalidationIdentity = {
  fingerprint: "bandit:1", externalId: "B602", title: "subprocess call with shell=True", component: null,
  filePath: "src/Commands.py", findingType: "bandit", description: null,
};
const dependency: FindingRevalidationIdentity = {
  fingerprint: "advisory:1", externalId: "CVE-2021-23337", title: "Command injection", component: "lodash",
  filePath: "package-lock.json", findingType: "trivy", description: null, cves: "CVE-2021-23337",
};
const change = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({ path, previousPath: null, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new", ...extra });

function recheck(finding: FindingRevalidationIdentity, extra: Partial<Parameters<typeof recheckFinding>[0]> & { status?: string } = {}) {
  const { status = "complete", ...rest } = extra;
  return recheckFinding({
    finding,
    scan: { findings: [], scanners: [{ scanner: finding.findingType!, status }], filesRead: { bandit: ["src/Commands.py"], trivy: ["package-lock.json"] } },
    changes: [change(finding.filePath!)],
    absenceIsEvidence: true,
    ...rest,
  });
}

describe("re-checking the original finding on the fixed commit", () => {
  it("passes when the scanner read the changed file and no longer reports the finding", () => {
    expect(recheck(code)).toEqual({ status: "passed", reason: "bandit checked this commit and no longer reports it." });
    expect(recheck(dependency).status).toBe("passed");
  });

  it("fails when the finding is still reported, whatever else is unknown", () => {
    const scan = { findings: [{ ...code, fingerprint: "bandit:other" }], scanners: [] };
    expect(recheck(code, { scan, changes: null }).status).toBe("failed");
  });

  it("fails when another scanner still reports the same advisory", () => {
    const scan = { findings: [{ ...dependency, findingType: "osv" }], scanners: [{ scanner: "trivy", status: "complete" }] };
    expect(recheck(dependency, { scan }).status).toBe("failed");
  });

  it.each([
    ["the scanner failed", { status: "failed" }],
    ["the scanner was skipped", { status: "skipped" }],
    ["the scanner could not check the package", { absenceIsEvidence: false }],
    ["the change is unknown", { changes: null }],
    ["the file did not change", { changes: [change("src/other.py")] }],
    ["the file was deleted", { changes: [change("src/Commands.py", { status: "removed" })] }],
    ["the file was moved", { changes: [change("src/new.py", { status: "renamed", previousPath: "src/Commands.py" })] }],
    ["GitHub left out the change", { changes: [change("src/Commands.py", { patch: null })] }],
    ["the fix silences the scanner in the code", { changes: [change("src/Commands.py", { patch: "@@ -1 +1 @@\n-run(x)\n+run(x)  # nosec B602" })] }],
    ["the fix changes what the scanner ignores", { changes: [change("src/Commands.py"), change(".bandit", { status: "added" })] }],
    ["the scanner could not read the file", { scan: { findings: [], scanners: [{ scanner: "bandit", status: "complete" }], filesRead: { bandit: ["src/other.py"] } } }],
    ["the problem moved to another changed file", {
      changes: [change("src/Commands.py"), change("src/helper.py", { status: "added" })],
      scan: { findings: [{ ...code, fingerprint: "bandit:2", filePath: "src/helper.py" }], scanners: [{ scanner: "bandit", status: "complete" }], filesRead: { bandit: ["src/Commands.py"] } },
    }],
  ])("stays untested when %s", (_name, extra) => {
    expect(recheck(code, extra).status).toBe("untested");
  });

  it("does not mind an ignore comment that the fix removes", () => {
    expect(recheck(code, { changes: [change("src/Commands.py", { patch: "@@ -1 +1 @@\n-run(x)  # nosec\n+run([x])" })] }).status).toBe("passed");
  });

  it.each([
    ["no dependency file changed", [change("src/app.js")]],
    ["a dependency file was removed", [change("package.json"), change("package-lock.json", { status: "removed" })]],
    ["the scanner is told to ignore the advisory", [change("package-lock.json"), change(".trivyignore", { status: "added" })]],
  ])("keeps a dependency finding untested when %s", (_name, changes) => {
    expect(recheck(dependency, { changes }).status).toBe("untested");
  });

  it("keeps a dependency finding untested when Trivy did not read the lockfile", () => {
    expect(recheck(dependency, { scan: { findings: [], scanners: [{ scanner: "trivy", status: "complete" }], filesRead: { trivy: [] } } }).status).toBe("untested");
  });

  it("stays untested for a finding from a tool Bankai does not run", () => {
    expect(recheck({ ...code, findingType: "Fortify" }).status).toBe("untested");
    expect(recheck({ ...code, findingType: null }, { status: "complete" }).status).toBe("untested");
  });
});
