import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateFix, generatedFixPathsAreInScope, isActionableFixCandidate, isSafePatchPath, normalizeRepositoryFilePath, type FixFindingInput } from "./gemini-fix.js";

const generateContent = vi.fn();

vi.mock("../../lib/gemini.js", () => ({
  getGeminiClient: () => ({
    models: { generateContent },
  }),
}));

const EVAL_FINDING: FixFindingInput = {
  title: "Code Injection via eval()",
  cwe: "CWE-94",
  filePath: "src/legacy/evalRunner.js",
  lineStart: 3,
  lineEnd: 3,
  evidence: "User input is passed directly to eval().",
  remediationGuidance: "Remove eval and validate the expression before executing it.",
};

describe("generateFix", () => {
  beforeEach(() => {
    generateContent.mockReset();
  });

  it("uses Gemini for remediation instead of a deterministic code rewrite", async () => {
    const fixedContent = `export function runExpression(expression) {
  return safeEvaluateExpression(expression);
}
`;
    generateContent.mockResolvedValueOnce({
      text: JSON.stringify({
        confident: true,
        fixedContent,
        summary: "Replaced eval with a safe expression evaluator.",
      }),
    });

    const fix = await generateFix(
      EVAL_FINDING,
      `export function runExpression(expression) {
  return eval(expression);
}
`,
    );

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(fix).toEqual({
      confident: true,
      fixedContent,
      summary: "Replaced eval with a safe expression evaluator.",
    });
  });
});

describe("retry candidate acceptance", () => {
  it("lets deterministic verification judge a changed low-confidence fix", () => {
    expect(isActionableFixCandidate({
      confident: false,
      fixedContent: 'TEST_PASSWORD = "password123"  # nosec B105\n',
      summary: "Annotated the intentional test credential for Bandit.",
    }, 'TEST_PASSWORD = "password123"\n')).toBe(true);
  });

  it("rejects a retry that makes no change", () => {
    expect(isActionableFixCandidate({
      confident: false,
      fixedContent: "unchanged\n",
      summary: "No safe change available.",
    }, "unchanged\n")).toBe(false);
  });
});

describe("generated patch path validation", () => {
  it.each([
    ["tmp/bankai-scan-IFAJcJ/repo/requirements.txt", "requirements.txt"],
    ["tmp/bankai-scan-IFAJcJ/repo/src/commands.py", "src/commands.py"],
    ["/tmp/bankai-scan-IFAJcJ/repo/src/commands.py", "src/commands.py"],
    ["C:\\agent_workspaces\\repo\\src\\commands.py", "src/commands.py"],
  ])("normalizes legacy checkout path %s", (input, expected) => {
    expect(normalizeRepositoryFilePath(input)).toBe(expected);
  });

  const fix = (paths: string[]) => ({
    confident: true,
    fixedContent: "patched",
    summary: "Narrow fix",
    filesToUpdate: paths.map((filePath) => ({ filePath, fixedContent: "context change" })),
  });

  it.each(["../outside.ts", "/etc/passwd", "C:/outside.ts", "src\\outside.ts", "src//file.ts", "src/./file.ts", ".git/config"])(
    "rejects unsafe repository path %s",
    (path) => expect(isSafePatchPath(path)).toBe(false),
  );

  it("permits only supplied context paths and safely ignores a duplicate target", () => {
    const supplied = new Set(["src/helper.ts"]);
    expect(generatedFixPathsAreInScope(fix(["src/helper.ts"]), "src/main.ts", supplied)).toBe(true);
    expect(generatedFixPathsAreInScope(fix(["src/other.ts"]), "src/main.ts", supplied)).toBe(false);
    expect(generatedFixPathsAreInScope(fix(["src/main.ts"]), "src/main.ts", supplied)).toBe(true);
  });
});
