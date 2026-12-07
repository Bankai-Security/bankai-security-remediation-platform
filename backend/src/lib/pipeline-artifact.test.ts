import { expect,it } from "vitest";
import { parsePipelineArtifact } from "./pipeline-artifact.js";
const sha="a".repeat(40),digest=`sha256:${"b".repeat(64)}`;
it("binds an immutable artifact to the exact CI revision",()=>{
  expect(parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@${digest}`},sha).digest).toBe(digest);
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:"registry.example/repo:latest"},sha)).toThrow();
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@${digest}`},"c".repeat(40))).toThrow();
  expect(()=>parsePipelineArtifact({commitSha:sha,digest,uri:`registry.example/repo@sha256:${"c".repeat(64)}`},sha)).toThrow();
});
