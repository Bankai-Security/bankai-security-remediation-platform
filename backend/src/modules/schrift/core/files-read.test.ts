import { describe, expect, it } from "vitest";
import { filesRead } from "./files-read.js";

// The shapes below are what semgrep 1.186.0, bandit 1.9.4 and trivy 0.76.2 print.
describe("the files a scanner read", () => {
  it("leaves out files Semgrep only partly parsed", () => {
    const data = { results: [], errors: [{ type: ["PartialParsing", []], level: "warn", path: "/tmp/r/app.py" }], paths: { scanned: ["/tmp/r/app.py", "/tmp/r/src/ok.py"] } };
    expect(filesRead("semgrep", data, "/tmp/r")).toEqual(["src/ok.py"]);
  });

  it("leaves out files Bandit could not parse, although its metrics list them", () => {
    const data = { results: [], errors: [{ filename: "/tmp/r/app.py", reason: "syntax error while parsing AST from file" }], metrics: { "/tmp/r/app.py": {}, "/tmp/r/ok.py": {}, _totals: {} } };
    expect(filesRead("bandit", data, "/tmp/r")).toEqual(["ok.py"]);
  });

  it("counts the files Trivy names, clean or not", () => {
    const data = { Results: [{ Target: "package-lock.json", Class: "lang-pkgs" }, { Target: "Dockerfile", Class: "config", MisconfSummary: { Successes: 27, Failures: 0 } }] };
    expect(filesRead("trivy", data, "/tmp/r")).toEqual(["package-lock.json", "Dockerfile"]);
    expect(filesRead("trivy", {}, "/tmp/r")).toEqual([]);
  });

  it("says nothing for scanners that do not list files, and claims nothing when a list is missing", () => {
    expect(filesRead("gitleaks", [], "/tmp/r")).toBeNull();
    expect(filesRead("semgrep", { results: [] }, "/tmp/r")).toEqual([]);
  });
});
