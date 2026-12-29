import { createHash } from "node:crypto";
import { z } from "zod";

export const pipelineArtifactSchema = z.object({
  commitSha:z.string().regex(/^[a-f0-9]{40}$/),
  digest:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  uri:z.string().max(2048).refine(value => {
    // An OCI image reference must be immutable and must not contain credentials.
    return /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[_.-]+[a-z0-9]+)*)+@sha256:[a-f0-9]{64}$/.test(value);
  }, "Use an immutable OCI image reference."),
}).strict().refine(value => value.uri.endsWith(`@${value.digest}`), "The artifact URI and digest differ.");

export function parsePipelineArtifact(value: unknown, expectedSha: string) {
  const parsed = pipelineArtifactSchema.parse(value);
  if (parsed.commitSha !== expectedSha.toLowerCase()) throw new Error("CI artifact belongs to a different PR revision.");
  return parsed;
}

const provenanceSchema = z.object({
  schemaVersion: z.literal(1),
  bankaiRunId: z.string().uuid(),
  repository: z.string(),
  pullRequest: z.number().int().positive(),
  commitSha: z.string(),
  jenkinsBuildUrl: z.string().url(),
  createdAt: z.string().datetime(),
  artifact: z.object({type: z.literal("oci-image"), uri: z.string(), digest: z.string()}).strict(),
}).strict();

export function verifyCiArtifact(manifest: unknown, registryManifest: unknown, expected: {
  runId: string; repository: string; pullRequest: number; commitSha: string; buildUrl: string;
}) {
  const provenance = provenanceSchema.parse(manifest);
  if (provenance.bankaiRunId !== expected.runId || provenance.repository !== expected.repository
    || provenance.pullRequest !== expected.pullRequest || provenance.jenkinsBuildUrl.replace(/\/$/, "") !== expected.buildUrl.replace(/\/$/, "")) {
    throw new Error("Artifact provenance differs from the recorded CI build.");
  }
  const {uri, digest} = provenance.artifact;
  if (typeof registryManifest !== "string" || registryManifest.length > 65536 ||
    "sha256:" + createHash("sha256").update(registryManifest).digest("hex") !== digest) {
    throw new Error("Archived OCI manifest digest mismatch.");
  }
  const image = JSON.parse(registryManifest);
  if (image.schemaVersion !== 2 || !image.config?.digest || !Array.isArray(image.layers)) throw new Error("Expected a single-platform OCI manifest.");
  return {...parsePipelineArtifact({commitSha: provenance.commitSha, uri, digest}, expected.commitSha),
    manifestDigest: "sha256:" + createHash("sha256").update(JSON.stringify(provenance)).digest("hex")};
}
