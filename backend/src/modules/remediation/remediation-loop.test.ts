import { describe, expect, it } from "vitest";
import { MAX_REMEDIATION_ATTEMPTS, routeFailure, verificationEvidence } from "./remediation-loop.js";

const route = (stage: "ci" | "deploy" | "verify", log: string, attempts = 0, rebuiltOnce = false) => routeFailure({ stage, log, attempts, rebuiltOnce });

describe("routeFailure", () => {
  it("sends test, deploy and verification failures to Kido", () => {
    expect(route("ci", "FAIL test/app.test.js\n  ● renders the view\nnpm ERR! Test failed.")).toEqual({ action: "kido" });
    expect(route("deploy", "Error: Cannot find module '/app/src/server.js'\nContainer exited with code 1")).toEqual({ action: "kido" });
    expect(route("verify", "- health-endpoint: GET /ready returned 500")).toEqual({ action: "kido" });
  });

  it("sends a failure with no test or compile wording to Kido (the BT-30 case)", () => {
    // The old gate called this "setup or environment" and stopped; Kido now decides whether the repo can fix it.
    const log = "[Pipeline] sh\n+ python3 /opt/bankai/build-oci.py\nmissing Dockerfile at repository root\nscript returned exit code 1\nFinished: FAILURE";
    expect(route("ci", log)).toEqual({ action: "kido" });
    expect(route("ci", "Invalid configuration: PORT must be set\nFinished: FAILURE")).toEqual({ action: "kido" });
  });

  it("rebuilds CI once for a temporary Jenkins problem, then lets Kido look", () => {
    const log = "Cannot contact pr-container-7: java.lang.InterruptedException\nAgent went offline during the build\nFinished: FAILURE";
    expect(route("ci", log)).toEqual({ action: "rebuild", reason: "The CI build hit a temporary Jenkins or network problem" });
    expect(route("ci", log, 0, true)).toEqual({ action: "kido" });
    expect(route("deploy", "connection refused\nFinished: FAILURE")).toMatchObject({ action: "human", message: expect.stringContaining("Retry the deployment") });
  });

  it("stops for problems only a human can fix", () => {
    expect(route("ci", "docker push registry.example/app\ndenied: requested access to the resource is denied")).toMatchObject({
      action: "human", message: expect.stringContaining("credential or permission problem"),
    });
    expect(route("deploy", "ERROR: Could not find credentials entry with ID 'registry'")).toMatchObject({ action: "human" });
    expect(route("ci", "npm ERR! nospc ENOSPC: no space left on device")).toMatchObject({ action: "human", message: expect.stringContaining("disk space") });
  });

  it("stops after the attempt budget, across stages", () => {
    expect(route("verify", "- smoke: 502", MAX_REMEDIATION_ATTEMPTS - 1)).toEqual({ action: "kido" });
    expect(route("verify", "- smoke: 502", MAX_REMEDIATION_ATTEMPTS)).toEqual({
      action: "exhausted", message: "Kido made 5 fix attempts and the deployment verification still fails. Review the latest build output and the pull request.",
    });
  });

  it("judges the end of a long log, where Jenkins reports the cause", () => {
    const noise = "401 in a test fixture name\n".repeat(1) + "x".repeat(10_000);
    expect(route("ci", `${noise}\nAssertionError: expected 200 to equal 201\nFinished: FAILURE`)).toEqual({ action: "kido" });
  });
});

describe("verificationEvidence", () => {
  it("lists the failed checks with their details", () => {
    expect(verificationEvidence({
      checks: [{ name: "rollout-ready", passed: true }, { name: "health-endpoint", passed: false, detail: "GET /ready returned 500" }, { name: "smoke", passed: false }],
      observedCommitSha: "a".repeat(40),
    })).toBe(`The deployment of this pull request completed, but these verification checks failed:\n- health-endpoint: GET /ready returned 500\n- smoke\nObserved running commit: ${"a".repeat(40)}`);
  });
});
