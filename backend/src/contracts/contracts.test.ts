import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { kidoContractJsonSchema, kidoResultProblems, kidoRunRequestSchema } from "./kido.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const result = {
  status: "completed", summary: "Bumped lodash", changed_files: [{ path: "a.txt", op: "modify", diff: "", content: "x", before_sha: "b" }],
  steps: 4, escalation: null, violations: [], usage: { total_tokens: 12, estimated: false, cost_usd: null, cost_source: "provider" },
  checks: [{ path: "a.py", ok: false, kind: "python", hard: true, errors: [{ line: null, message: "bad" }] }], review: null, pr_description: null,
};
const request = { mode: "remediation", repo: { clone_url: "https://github.com/a/b.git", sha: "a".repeat(40), token: "t" }, goal: "Fix it", self_review: true };

describe("contracts", () => {
  it("depend on zod and each other only, so they can become a package", () => {
    for (const file of readdirSync(here).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
      const imports = [...readFileSync(here + file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1]!);
      expect(imports.filter((name) => name !== "zod" && !/^\.\/[\w-]+\.js$/.test(name)), file).toEqual([]);
    }
  });

  it("kido-v1.schema.json is current (regenerate with UPDATE_CONTRACTS=1 npm test)", () => {
    const path = `${here}kido-v1.schema.json`;
    const current = `${JSON.stringify(kidoContractJsonSchema(), null, 2)}\n`;
    if (process.env.UPDATE_CONTRACTS === "1") writeFileSync(path, current);
    expect(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).toBe(current);
  });

  it("accepts results from older and newer Kido versions", () => {
    expect(kidoResultProblems(result)).toEqual([]);
    expect(kidoResultProblems({ ...result, regression_test: null, a_new_field: { x: 1 } })).toEqual([]);
  });

  it("names what is wrong with a result without repeating its content", () => {
    const problems = kidoResultProblems({ ...result, status: "SECRET-status", changed_files: [{ path: "a.txt", op: "SECRET-op", diff: "", content: "SECRET", before_sha: null }] });
    expect(problems).toEqual(["status: invalid_value", "changed_files.0.op: invalid_value"]);
    expect(kidoResultProblems(null)).toEqual(["result: invalid_type"]);
  });

  it("refuses requests Kido would refuse or misread", () => {
    expect(kidoRunRequestSchema.safeParse(request).success).toBe(true);
    expect(kidoRunRequestSchema.safeParse({ ...request, repo: { ...request.repo, clone_url: "http://github.com/a/b.git" } }).success).toBe(false);
    expect(kidoRunRequestSchema.safeParse({ ...request, task_type: "anything" }).success).toBe(false);
    expect(kidoRunRequestSchema.safeParse({ ...request, lessons: Array(7).fill({}) }).success).toBe(false);
  });
});
