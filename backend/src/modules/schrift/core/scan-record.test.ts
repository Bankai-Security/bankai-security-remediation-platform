import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addLocations } from "./locations.js";
import { normalizeScannerFindings } from "./normalize.js";
import { readSilencers } from "./silencers.js";
import { trivyDetails } from "./tools.js";

describe("what a scan records", () => {
  it("names Trivy's checks and database, and calls the run repeatable only when it knows both", () => {
    const known = { Version: "0.76.2", VulnerabilityDB: { Version: 2, UpdatedAt: "2026-12-29T06:12:00Z" }, CheckBundle: { Digest: "sha256:abc" } };
    expect(trivyDetails(JSON.stringify(known))).toEqual({ version: "Version: 0.76.2", rules: "sha256:abc", advisories: "database of 2026-12-29T06:12:00Z", repeatable: true });
    expect(trivyDetails(JSON.stringify({ Version: "0.76.2" }))).toMatchObject({ repeatable: false });
    expect(trivyDetails("Version: 0.76.2\nmore")).toEqual({ version: "Version: 0.76.2", repeatable: false });
    expect(trivyDetails("")).toEqual({ version: "version unavailable", repeatable: false });
  });

  it("keeps every place a rule matched in a file, with an unchanged fingerprint", () => {
    const match = (line: number) => ({ check_id: "python.exec", path: "app.py", start: { line }, extra: { message: "exec", severity: "ERROR" } });
    const make = (...lines: number[]) => normalizeScannerFindings("semgrep", { results: lines.map(match) }, "o/r", "a".repeat(40), "/repo");
    const findings = make(4, 9, 9);
    addLocations(findings);
    expect(new Set(findings.map((item) => item.fingerprint))).toEqual(new Set([make(4)[0]!.fingerprint]));
    expect(findings[0]!.scannerProvenance).toEqual([{ scanner: "semgrep", nativeId: "python.exec", component: null, locations: [{ path: "app.py", line: 4 }, { path: "app.py", line: 9 }], locationCount: 2 }]);
  });

  it("keeps both scanners that reported one advisory, and says how many places it left out", () => {
    const vulnerability = { VulnerabilityID: "CVE-2024-1", PkgName: "lodash" };
    const trivy = normalizeScannerFindings("trivy", { Results: Array.from({ length: 120 }, (_, i) => ({ Target: `p${i}/package-lock.json`, Vulnerabilities: [vulnerability] })) }, "o/r", "a", "/repo");
    const osv = normalizeScannerFindings("osv", { results: [{ source: { path: "package-lock.json" }, packages: [{ package: { name: "lodash" }, vulnerabilities: [{ id: "GHSA-9", aliases: ["CVE-2024-1"] }] }] }] }, "o/r", "a", "/repo");
    const findings = [...trivy, ...osv];
    addLocations(findings);
    const provenance = findings[0]!.scannerProvenance as Array<{ scanner: string; locations: unknown[]; locationCount: number }>;
    expect(provenance.map((item) => [item.scanner, item.locations.length, item.locationCount])).toEqual([["trivy", 100, 120], ["osv", 1, 1]]);
  });

  it("counts comments that silence a scanner, and notices changed ignore settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "silencers-"));
    try {
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src/App.py"), "run(x)  # nosec\nrun(y)  # nosemgrep\nrun(z)  # NOSEC\n");
      await writeFile(join(root, ".trivyignore"), "CVE-1\n");
      const first = await readSilencers(root, ["src", "src/App.py", ".trivyignore", "gone.py"]);
      expect(first.comments).toEqual({ bandit: { "src/app.py": 2 }, semgrep: { "src/app.py": 1 } });
      expect(Object.keys(first.settings)).toEqual(["trivy"]);
      await writeFile(join(root, ".trivyignore"), "CVE-1\nCVE-2\n");
      expect((await readSilencers(root, [".trivyignore"])).settings.trivy).not.toBe(first.settings.trivy);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
