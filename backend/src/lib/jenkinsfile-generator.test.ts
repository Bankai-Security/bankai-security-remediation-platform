import { describe, expect, it } from "vitest";
import { buildJenkinsfile, type GeneratedPlan } from "./jenkinsfile-generator.js";

const plan: GeneratedPlan = {
  steps: [{ stage: "Test", command: "./mvnw -B -ntp test" }],
  summary: "Run the repository test suite.",
  assumptions: [],
};

describe("buildJenkinsfile", () => {
  it("uses the provisioned isolated PR container fleet for OCI artifacts", () => {
    const pipeline = buildJenkinsfile(plan, true);
    expect(pipeline).toContain("agent { label 'pr-container' }");
    expect(pipeline).toContain("skipDefaultCheckout(true)");
    expect(pipeline).toContain("stage('Publish verification artifact')");
    expect(pipeline).toContain("BANKAI_COMMIT_SHA");
  });

  it("does not assign an artifact builder to repositories without a Dockerfile", () => {
    const pipeline = buildJenkinsfile(plan, false);
    expect(pipeline).toContain("agent any");
    expect(pipeline).not.toContain("pr-container");
    expect(pipeline).not.toContain("Publish verification artifact");
  });
});
