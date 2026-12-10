import { createJenkinsfilePullRequest, generateJenkinsfileProposal, getJenkinsDeploymentSettings, inspectJenkinsfile, saveJenkinsDeploymentSettings } from "./api";

export const DEFAULT_VERIFICATION_ENVIRONMENT = "staging";
export const DEFAULT_CONTAINER_PORT = 8080;

export function isLocalJenkins(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  } catch { return false; }
}

type Desktop = { ensureVerificationExecutor: (repo: string, environment: string) => Promise<{ url: string }> };

/**
 * After a one-button connect to a Jenkins on this computer, turn deployment verification on so the pipeline runs end
 * to end without another settings screen. A saved choice, including "off", is never overridden. Remote controllers
 * have no Bankai agents yet, so they keep it off.
 */
export async function enableDefaultDeploymentVerification(projectId: string, repo: string, desktop: Desktop, jenkinsUrl: string): Promise<boolean> {
  if (!isLocalJenkins(jenkinsUrl)) return false;
  const { configuration } = await getJenkinsDeploymentSettings(projectId);
  if (configuration) return false;
  const executor = await desktop.ensureVerificationExecutor(repo, DEFAULT_VERIFICATION_ENVIRONMENT);
  await saveJenkinsDeploymentSettings(projectId, {
    enabled: true, verificationEnabled: true, environment: DEFAULT_VERIFICATION_ENVIRONMENT,
    jobUrl: executor.url, containerPort: DEFAULT_CONTAINER_PORT, parameters: {},
  });
  return true;
}

export type SetupStepId = "docker" | "jenkins" | "signin" | "agents" | "pipeline" | "ready";
export const SETUP_STEPS: Array<{ id: SetupStepId; label: string }> = [
  { id: "docker", label: "Docker" },
  { id: "jenkins", label: "Jenkins" },
  { id: "signin", label: "Sign in" },
  { id: "agents", label: "Build agents" },
  { id: "pipeline", label: "Repository pipeline" },
  { id: "ready", label: "Ready" },
];

/** done for steps before the current one, waiting for the current one, todo after it. */
export function setupStepState(step: SetupStepId, current: SetupStepId | null): "done" | "waiting" | "todo" {
  if (!current) return "todo";
  const order = SETUP_STEPS.map(item => item.id);
  const at = order.indexOf(current);
  const index = order.indexOf(step);
  if (current === "ready" || index < at) return "done";
  return index === at ? "waiting" : "todo";
}

/**
 * After connect, open the one Bankai setup PR (Jenkinsfile, plus a Dockerfile when the repository has none) so the only
 * step left for the user is merging it. Skipped when the default branch already has a Jenkinsfile. The backend reuses
 * an already-open setup PR, so reconnecting never opens a second one. Returns the PR URL, or null when none was needed.
 */
export async function openSetupPullRequestIfNeeded(projectId: string): Promise<{ url: string; number: number } | null> {
  const inspection = await inspectJenkinsfile(projectId);
  if (inspection.exists) return null;
  const proposal = await generateJenkinsfileProposal(projectId);
  const created = await createJenkinsfilePullRequest(projectId, { baseSha: proposal.baseSha, content: proposal.content,
    summary: proposal.summary, assumptions: proposal.assumptions });
  return { url: created.pullRequest.url, number: created.pullRequest.number };
}
