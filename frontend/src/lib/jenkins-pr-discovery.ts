import { findPullRequestJob, type JenkinsJobCandidate } from "./jenkins-job-matching";

/** Reconcile discovery before submitting a build; only a PR child is eligible. */
export async function discoverRemediationJob<T extends JenkinsJobCandidate>(input: {
  pipelineUrl: string;
  pr: number;
  scan: () => Promise<unknown>;
  list: () => Promise<T[]>;
  cancelled: () => boolean;
  wait?: () => Promise<void>;
  attempts?: number;
}): Promise<T> {
  if (!Number.isSafeInteger(input.pr) || input.pr < 1) throw new Error("Invalid remediation PR number.");
  await input.scan();
  const wait = input.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 3000)));
  for (let attempt = 0; attempt < (input.attempts ?? 60); attempt++) {
    if (input.cancelled()) throw new Error("PR discovery stopped before build submission.");
    const jobs = await input.list();
    const job = findPullRequestJob(jobs, input.pipelineUrl, new Set([`pr-${input.pr}`]), input.pr);
    if (job) return job;
    await wait();
  }
  throw new Error(`Jenkins has not discovered PR #${input.pr}. Check the repository indexing result and GitHub access.`);
}
