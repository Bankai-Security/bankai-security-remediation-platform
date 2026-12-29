import { expect, it } from "vitest";
import { pipelineReadiness, type ReadinessInput } from "./pipeline-readiness.js";
const valid: ReadinessInput = {currentSha:"a".repeat(40),runSha:"a".repeat(40),prOpen:true,ci:"passed",deployment:"passed",verification:"passed",
  artifactDigest:`sha256:${"b".repeat(64)}`,observedDigest:`sha256:${"b".repeat(64)}`,observedSha:"a".repeat(40),githubEvidence:"published",jiraRequired:false,jiraEvidence:null,artifactProvenance:"sha256:" + "c".repeat(64)};
it("requires all stages and the deployed artifact of the current revision", () => {
  expect(pipelineReadiness(valid).ready).toBe(true);
  for (const changed of [{ci:"failed"},{deployment:"failed"},{verification:"failed"},{currentSha:"c".repeat(40)},
    {observedSha:"c".repeat(40)},{observedDigest:`sha256:${"c".repeat(64)}`},{artifactDigest:null},{prOpen:false}]) {
    expect(pipelineReadiness({...valid,...changed}).ready).toBe(false);
  }
});
it("only requires Jira evidence when configured as required", () => {
  expect(pipelineReadiness({...valid,jiraRequired:true}).ready).toBe(false);
  expect(pipelineReadiness({...valid,jiraRequired:true,jiraEvidence:"published"}).ready).toBe(true);
  expect(pipelineReadiness({...valid,githubEvidence:"failed"}).reason).toContain("evidence pending");
});
it("requires a valid provenance digest even if deployment settings subsequently change", () => {
  for (const artifactProvenance of ["not_required", "failed", "sha256:invalid", null]) {
    expect(pipelineReadiness({...valid, artifactProvenance}).ready).toBe(false);
  }
});
