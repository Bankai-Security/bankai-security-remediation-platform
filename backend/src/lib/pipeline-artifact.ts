import { z } from "zod";

export const pipelineArtifactSchema = z.object({
  commitSha:z.string().regex(/^[a-f0-9]{40}$/),
  digest:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  uri:z.string().max(2048).refine(value => {
    // An OCI image reference must be immutable and must not contain credentials.
    return /^[a-z0-9][a-z0-9.:-]*\/[a-z0-9][a-z0-9/_.-]*@sha256:[a-f0-9]{64}$/.test(value);
  }, "Use an immutable OCI image reference."),
}).strict().refine(value => value.uri.endsWith(`@${value.digest}`), "The artifact URI and digest differ.");

export function parsePipelineArtifact(value: unknown, expectedSha: string) {
  const parsed = pipelineArtifactSchema.parse(value);
  if (parsed.commitSha !== expectedSha.toLowerCase()) throw new Error("CI artifact belongs to a different PR revision.");
  return parsed;
}
