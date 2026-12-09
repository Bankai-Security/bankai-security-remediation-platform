import { describe, expect, it } from "vitest";
import { canRebuildWithoutImage, deriveVerificationState, vulnerabilityRecheck, type StateInput, type StateRun } from "./remediation-verification-state.js";

const sha = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const t0 = new Date("2026-12-09T10:00:00Z");
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000).toISOString();
const verifiedRun: StateRun = {commit_sha:sha,status:"completed",conclusion:"passed",created_at:at(0),claimed_at:at(1),completed_at:at(5),
  deployment_status:"passed",deployment_started_at:at(6),deployment_completed_at:at(8),verification_status:"passed",
  verification_started_at:at(9),verification_completed_at:at(10),verification_report:null,artifact_digest:digest,
  artifact_manifest_digest:digest,verification_commit_sha:sha,verification_artifact_digest:digest,
  artifact_uri:"registry.local/app@"+digest,automation_version:1};
const base: StateInput = {now:new Date(at(11)),pr:{open:true,headSha:sha,fromFork:false},run:verifiedRun,
  deploymentConfigured:true,verificationConfigured:true,githubEvidence:"published",jiraRequired:false,jiraEvidence:null};
const state = (changes: Partial<StateInput> = {}, run: Partial<StateRun> = {}) =>
  deriveVerificationState({...base,...changes,run:changes.run === null ? null : {...verifiedRun,...run}});

describe("deriveVerificationState", () => {
  it("is ready only when the shared readiness decision is ready", () => {
    expect(state()).toMatchObject({state:"ready",terminal:true,deadlineAt:null,label:"Ready for manual merge"});
  });

  it("walks the pipeline stages with a persisted deadline on every non-terminal state", () => {
    const cases: [Partial<StateRun>, string][] = [
      [{status:"queued",conclusion:null,claimed_at:null},"queued"],
      [{status:"running",conclusion:null},"ci_running"],
      [{deployment_status:null,verification_status:null},"ci_passed"],
      [{deployment_status:"running",verification_status:null},"deploying"],
      [{verification_status:null},"deployed"],
      [{verification_status:"running"},"verifying"],
    ];
    for (const [run, expected] of cases) {
      const result = state({now:new Date(at(0))}, run);
      expect(result.state, expected).toBe(expected);
      expect(result.terminal).toBe(false);
      expect(result.deadlineAt, expected).toMatch(/^2026-12-09T/);
    }
  });

  it("does not wait for Bankai Desktop when the passing CI run recorded no deployable image", () => {
    const pending = {deployment_status:null,verification_status:null};
    for (const missing of [{artifact_digest:null},{artifact_manifest_digest:null},{artifact_uri:null},{automation_version:0}]) {
      const result = state({now:new Date(at(0))}, {...pending,...missing});
      expect(result, JSON.stringify(missing)).toMatchObject({state:"not_configured",terminal:true,deadlineAt:null});
      expect(result.reason).toContain("no built image");
      expect(result.nextAction).toContain("Retry CI");
    }
    expect(state({now:new Date(at(0))}, pending).state).toBe("ci_passed");
  });

  it("times out a stage whose deadline has passed", () => {
    const result = state({now:new Date(at(600))}, {verification_status:"running"});
    expect(result).toMatchObject({state:"timed_out",terminal:true});
    expect(result.reason).toContain("verifying");
  });

  it("separates code failures from infrastructure failures", () => {
    expect(state({}, {conclusion:"failed"}).state).toBe("ci_failed");
    expect(state({}, {status:"needs_review",conclusion:"needs_review"}).state).toBe("infra_error");
    expect(state({}, {deployment_status:"failed",verification_status:null}).state).toBe("deploy_failed");
    expect(state({}, {verification_status:"failed",verification_report:{failureClass:"code",failureCode:"version_mismatch"}}).state).toBe("verify_failed");
    const infra = state({}, {verification_status:"failed",verification_report:{failureClass:"infrastructure",failureCode:"registry_unreachable",
      failureSummary:"skopeo failed",nextAction:"Check registry access."}});
    expect(infra).toMatchObject({state:"infra_error",reason:"skopeo failed",nextAction:"Check registry access."});
  });

  it("never reports limited coverage as verified or ready", () => {
    expect(state({}, {verification_status:"needs_review",verification_report:{verificationState:"limited",missingCoverage:["/ready"]}}))
      .toMatchObject({state:"limited",terminal:true});
  });

  it("expires readiness when the head moves or the PR closes", () => {
    expect(state({pr:{open:true,headSha:"c".repeat(40),fromFork:false}}).state).toBe("superseded");
    expect(state({pr:{open:false,headSha:sha,fromFork:false}})).toMatchObject({state:"skipped",reason:"Pull request is closed"});
    expect(state({pr:null}).state).toBe("infra_error");
  });

  it("skips untrusted fork pull requests before any privileged stage", () => {
    expect(state({pr:{open:true,headSha:sha,fromFork:true}})).toMatchObject({state:"skipped",terminal:true});
  });

  it("waits for each required evidence destination and then times out", () => {
    expect(state({githubEvidence:"failed"}).state).toBe("evidence_publishing");
    expect(state({jiraRequired:true,jiraEvidence:"queued"}).state).toBe("evidence_publishing");
    expect(state({jiraRequired:true,jiraEvidence:"failed",now:new Date(at(600))}).state).toBe("timed_out");
  });

  it("reports incomplete setup instead of substituting a pass", () => {
    expect(state({deploymentConfigured:false}, {deployment_status:null,verification_status:null}).state).toBe("not_configured");
    expect(state({deploymentConfigured:false}).state, "recorded evidence outlives a later settings change").toBe("ready");
    expect(state({verificationConfigured:false}, {verification_status:null}).state).toBe("not_configured");
  });

  it("does not let a verified run with mismatched identity become ready", () => {
    expect(state({}, {verification_artifact_digest:"sha256:" + "c".repeat(64)}).state).toBe("verify_failed");
  });
});

describe("vulnerabilityRecheck", () => {
  it("passes only for a linked check on the same revision", () => {
    expect(vulnerabilityRecheck(sha, null)).toBe("untested");
    expect(vulnerabilityRecheck(sha, {status:"passed",commitSha:sha,findingId:"f1"})).toBe("passed");
    expect(vulnerabilityRecheck(sha, {status:"passed",commitSha:"c".repeat(40),findingId:"f1"})).toBe("untested");
    expect(vulnerabilityRecheck(sha, {status:"passed",commitSha:sha})).toBe("untested");
    expect(vulnerabilityRecheck(sha, {status:"failed",commitSha:sha,findingId:"f1"})).toBe("failed");
  });
});

describe("canRebuildWithoutImage", () => {
  const passedNoImage = {...verifiedRun, deployment_status:null, verification_status:null, artifact_digest:null};
  it("allows a CI rebuild only for a passing, undeployed run that recorded no image", () => {
    expect(canRebuildWithoutImage(true, "passed", passedNoImage)).toBe(true);
    expect(canRebuildWithoutImage(true, "passed", {...passedNoImage, artifact_digest:digest, automation_version:0})).toBe(true);
  });
  it("refuses everything else", () => {
    expect(canRebuildWithoutImage(false, "passed", passedNoImage)).toBe(false);
    expect(canRebuildWithoutImage(true, "failed", passedNoImage)).toBe(false);
    expect(canRebuildWithoutImage(true, "passed", null)).toBe(false);
    expect(canRebuildWithoutImage(true, "passed", {...passedNoImage, conclusion:"failed"})).toBe(false);
    expect(canRebuildWithoutImage(true, "passed", {...passedNoImage, deployment_status:"running"})).toBe(false);
    expect(canRebuildWithoutImage(true, "passed", {...passedNoImage, artifact_digest:digest})).toBe(false);
  });
});

describe("ownsDeploymentVerification", () => {
  it("lets the device holding the run's claim report verification, even after a Desktop restart", async () => {
    const { ownsDeploymentVerification } = await import("./remediation-verification-state.js");
    expect(ownsDeploymentVerification({claimed_by:"desk-a", verification_device_id:"desk-a"}, "desk-a")).toBe(true);
    expect(ownsDeploymentVerification({claimed_by:"desk-b", verification_device_id:"desk-a"}, "desk-b")).toBe(true);
    expect(ownsDeploymentVerification({claimed_by:"desk-b", verification_device_id:"desk-a"}, "desk-a")).toBe(false);
    expect(ownsDeploymentVerification({claimed_by:"desk-a", verification_device_id:null}, "desk-a")).toBe(false);
  });
});
