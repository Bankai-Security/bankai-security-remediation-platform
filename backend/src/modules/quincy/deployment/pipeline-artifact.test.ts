import { expect,it } from "vitest";
import { createHash } from "node:crypto";
import { verifyCiArtifact, parsePipelineArtifact } from "./pipeline-artifact.js";
const sha="a".repeat(40),digest=`sha256:${"b".repeat(64)}`;
it("binds an immutable artifact to the exact CI revision",()=>{
  expect(parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@${digest}`},sha).digest).toBe(digest);
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:"registry.example/repo:latest"},sha)).toThrow();
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@${digest}`},"c".repeat(40))).toThrow();
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@sha256:${"c".repeat(64)}`},sha)).toThrow();
});

it("validates the archived OCI bytes against the producing run and numbered build", () => {
  const bytes = JSON.stringify({schemaVersion: 2, config: {digest}, layers: []});
  const imageDigest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const expected = {runId: "fa64bbce-2a0d-4a5e-be1c-addad44181cd", repository: "owner/repo",
    pullRequest: 10, commitSha: sha, buildUrl: "https://jenkins/job/PR-10/7/"};
  const manifest = {schemaVersion: 1, bankaiRunId: expected.runId, repository: expected.repository,
    pullRequest: 10, commitSha: sha, jenkinsBuildUrl: expected.buildUrl, createdAt: new Date().toISOString(),
    artifact: {type: "oci-image", uri: "registry.example/repo@" + imageDigest, digest: imageDigest}};
  expect(verifyCiArtifact(manifest, bytes, expected).digest).toBe(imageDigest);
  expect(() => verifyCiArtifact(manifest, bytes + " ", expected)).toThrow();
  for (const override of [{repository: "owner/other"}, {pullRequest: 11}, {commitSha: "b".repeat(40)}, {buildUrl: expected.buildUrl + "other"}, {runId: "different"}]) {
    expect(() => verifyCiArtifact(manifest, bytes, {...expected, ...override})).toThrow();
  }
});
