export interface ReadinessInput {
  currentSha: string | null;
  runSha: string | null;
  prOpen: boolean;
  ci: string | null;
  deployment: string | null;
  verification: string | null;
  artifactDigest: string | null;
  observedDigest: string | null;
  observedSha: string | null;
  githubEvidence: string | null;
  jiraRequired: boolean;
  jiraEvidence: string | null;
  artifactProvenance: string | null;
}

export function pipelineReadiness(input: ReadinessInput): {ready: boolean; reason: string} {
  if (!input.prOpen) return {ready:false,reason:"Pull request is closed"};
  if (!input.currentSha || !input.runSha || input.currentSha.toLowerCase() !== input.runSha.toLowerCase()) return {ready:false,reason:"Waiting for the current PR revision"};
  if (input.ci !== "passed") return {ready:false,reason:"CI has not passed"};
  if (!/^sha256:[a-f0-9]{64}$/.test(input.artifactProvenance ?? "")) return {ready:false,reason:"Artifact provenance has not been verified"};
  if (input.deployment !== "passed") return {ready:false,reason:"Deployment has not passed"};
  if (input.verification === "limited") return {ready:false,reason:"Limited verification"};
  if (input.verification !== "passed") return {ready:false,reason:"Verification has not passed"};
  if (input.observedSha?.toLowerCase() !== input.runSha.toLowerCase()) return {ready:false,reason:"The deployed revision does not match"};
  if (!input.artifactDigest || !/^sha256:[a-f0-9]{64}$/.test(input.artifactDigest)
    || input.observedDigest !== input.artifactDigest) return {ready:false,reason:"The deployed artifact has not been verified"};
  if (input.githubEvidence !== "published" || (input.jiraRequired && input.jiraEvidence !== "published")) return {ready:false,reason:"Checks passed — evidence pending"};
  return {ready:true,reason:"Ready for manual merge"};
}
