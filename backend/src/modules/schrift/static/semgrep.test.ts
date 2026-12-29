import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeScannerFindings } from "../core/normalize.js";
import { RETIRED_RULE_CWE } from "./retired-semgrep-rules.js";
import { SEMGREP_RULES, semgrepRuleExists, semgrepRules } from "./semgrep.js";

const LICENCES: Record<string, RegExp | null> = {
  bankai: null,
  gitlab: /^# License: (License: )?(MIT \(c\) GitLab Inc\.|Apache 2\.0 \(c\) gosec)$/m,
  "gitlab-lgpl": /^# License: GNU Lesser General Public License v3\.0$/m,
};

describe("Bankai's copy of the Semgrep rules", () => {
  // The name is part of stored fingerprints, and Bankai looks rules up by file name.
  it("holds one rule per file, named after the file, under an allowed licence", () => {
    expect(readdirSync(SEMGREP_RULES, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort()).toEqual(Object.keys(LICENCES).sort());
    for (const [folder, licence] of Object.entries(LICENCES)) {
      const files = readdirSync(join(SEMGREP_RULES, folder)).filter((file) => file.endsWith(".yml"));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const text = readFileSync(join(SEMGREP_RULES, folder, file), "utf8");
        const id = /^\s*-\s+id:\s*["']?([\w.-]+)/m.exec(text)?.[1];
        expect(`${id}.yml`).toBe(file);
        if (licence) expect(text, file).toMatch(licence);
      }
    }
  });

  it("knows which rules Bankai still runs", () => {
    expect(semgrepRules()).toMatch(/sha256:[0-9a-f]{64}$/);
    expect(semgrepRuleExists({ findingType: "semgrep", externalId: "bankai.javascript-sql-injection" })).toBe(true);
    expect(semgrepRuleExists({ findingType: "semgrep", externalId: "gitlab.python_eval_rule-eval" })).toBe(true);
    expect(semgrepRuleExists({ findingType: "Semgrep", externalId: "python.lang.security.audit.eval-detected.eval-detected" })).toBe(false);
    expect(semgrepRuleExists({ findingType: "semgrep", externalId: null })).toBe(false);
    expect(semgrepRuleExists({ findingType: "bandit", externalId: "B307" })).toBe(true);
  });

  it("uses the rule's short title and own severity, and falls back to Semgrep's", () => {
    const result = (metadata: object) => ({ check_id: "r", path: "/repo/a.js", start: { line: 1 }, extra: { message: "A long text.", severity: "ERROR", metadata } });
    const read = (metadata: object) => normalizeScannerFindings("semgrep", { results: [result(metadata)] }, "o/r", "a", "/repo")[0]!;
    expect(read({ shortDescription: "Open redirect", "security-severity": "Medium" })).toMatchObject({ title: "Open redirect", severity: "Medium", description: "A long text." });
    expect(read({ "security-severity": "Info" })).toMatchObject({ title: "A long text.", severity: "Low" });
    expect(read({})).toMatchObject({ title: "A long text.", severity: "Critical" });
    expect(read({}).fingerprint).toBe(read({ shortDescription: "Open redirect", "security-severity": "Medium" }).fingerprint);
  });
});

it("knows the weakness of every rule, and lists as retired only rules that are gone", () => {
  for (const folder of Object.keys(LICENCES)) {
    for (const file of readdirSync(join(SEMGREP_RULES, folder)).filter((name) => name.endsWith(".yml"))) {
      expect(readFileSync(join(SEMGREP_RULES, folder, file), "utf8"), file).toMatch(/^\s*cwe:\s*["']?CWE-\d+/m);
    }
  }
  expect(RETIRED_RULE_CWE.size).toBe(124);
  for (const name of RETIRED_RULE_CWE.keys()) expect(semgrepRuleExists({ findingType: "semgrep", externalId: name }), name).toBe(false);
});
