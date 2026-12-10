import { describe, expect, it } from "vitest";
import { limitedVerificationCoverage, limitedVerificationMessage } from "./pipeline.controller.js";

const sha = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const run = { deployment_status: "passed", commit_sha: sha, artifact_digest: digest };
const base = ["rollout-ready", "artifact-matches", "version-matches", "health-endpoint", "smoke"];
function report(failed: string[], roots: string[], observedCommitSha: string | null = sha, observedArtifactDigest: string | null = digest) {
  return { deploymentOutcome: "passed", observedCommitSha, observedArtifactDigest,
    checks: [...base.map((name) => ({ name, passed: !failed.includes(name) })), ...roots.map((name) => ({ name: "http-root-for-" + name, passed: true }))] };
}

describe("limitedVerificationCoverage", () => {
  it("treats missing /ready and /smoke as limited", () => {
    expect(limitedVerificationCoverage(run, report(["health-endpoint", "smoke"], ["health-endpoint", "smoke"])))
      .toEqual({ limited: true, missingCoverage: ["/ready", "/smoke"] });
  });

  it("treats a missing /version as limited when the digest matches, even without an observed revision", () => {
    expect(limitedVerificationCoverage(run, report(["version-matches"], ["version-matches"], null)))
      .toEqual({ limited: true, missingCoverage: ["/version"] });
  });

  it("still requires the artifact digest to match", () => {
    expect(limitedVerificationCoverage(run, report(["version-matches"], ["version-matches"], null, "sha256:" + "c".repeat(64))).limited).toBe(false);
    expect(limitedVerificationCoverage(run, report(["version-matches", "artifact-matches"], ["version-matches"], null)).limited).toBe(false);
    expect(limitedVerificationCoverage({ ...run, artifact_digest: null }, report(["smoke"], ["smoke"])).limited).toBe(false);
  });

  it("rejects a wrong reported revision and a failed deployment", () => {
    expect(limitedVerificationCoverage(run, report(["smoke"], ["smoke"], "c".repeat(40))).limited).toBe(false);
    expect(limitedVerificationCoverage({ ...run, deployment_status: "failed" }, report(["smoke"], ["smoke"])).limited).toBe(false);
  });

  it("keeps the full contract as not limited", () => {
    expect(limitedVerificationCoverage(run, report([], []))).toEqual({ limited: false, missingCoverage: [] });
  });

  it("does not excuse a failed endpoint that exists", () => {
    expect(limitedVerificationCoverage(run, report(["smoke", "health-endpoint"], ["smoke"])).limited).toBe(false);
  });
});

describe("limitedVerificationMessage", () => {
  it("says the app is deployed and responding but lacks the endpoints", () => {
    expect(limitedVerificationMessage(["/version", "/ready", "/smoke"])).toMatch(/^Deployed and responding; .*no \/version, \/ready, \/smoke endpoints/);
    expect(limitedVerificationMessage(["/ready"])).toContain("no /ready endpoint,");
  });
});
