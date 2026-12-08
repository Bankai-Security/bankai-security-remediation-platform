export type JenkinsJobCandidate = { name: string; url: string; supportsPullRequests?: boolean; isMultibranch?: boolean; pullRequestNumber?: number; branchName?: string };

function sameJobUrl(leftUrl: string, rightUrl: string): boolean {
  try {
    const left = new URL(leftUrl);
    const right = new URL(rightUrl);
    return left.origin === right.origin && left.pathname.replace(/\/+$/, "") === right.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

export function isJobNestedUnder(parentUrl: string, candidateUrl: string): boolean {
  try {
    const parent = new URL(parentUrl);
    const candidate = new URL(candidateUrl);
    const parentPath = parent.pathname.replace(/\/+$/, "");
    const candidatePath = candidate.pathname.replace(/\/+$/, "");

    return parent.origin === candidate.origin
      && candidatePath.startsWith(`${parentPath}/`);
  } catch {
    return false;
  }
}

/** Resolve a selected multibranch child to the child for this remediation's branch. */
export function deploymentJobForBranch<T extends JenkinsJobCandidate>(jobs: T[], selectedUrl: string, branchName: string): string | undefined {
  const selected = jobs.find((job) => sameJobUrl(job.url, selectedUrl));
  if (!selected || !branchName.trim()) return undefined;

  const multibranchParent = selected.isMultibranch
    ? selected
    : jobs.find((job) => job.isMultibranch && isJobNestedUnder(job.url, selectedUrl))
      ?? jobs.find((job) => job.supportsPullRequests && isJobNestedUnder(job.url, selectedUrl));
  if (!multibranchParent) return selected.url;

  // Deploy through the origin remediation branch job, not PR-<number>, which
  // is the CI child and must remain an independent execution.
  const candidates = jobs.filter((job) => !job.supportsPullRequests && job.pullRequestNumber == null
    && isJobNestedUnder(multibranchParent.url, job.url));
  const branchKey = branchName.toLowerCase();
  const match = candidates.find((job) => {
    if (job.branchName?.toLowerCase() === branchKey) return true;
    try { return decodeURIComponent(job.name).toLowerCase() === branchKey; }
    catch { return job.name.toLowerCase() === branchKey; }
  });
  return match?.url;
}

function pullRequestNumberFromJobUrl(jobUrl: string): number | undefined {
  try {
    const path = decodeURIComponent(new URL(jobUrl).pathname);
    const match = path.match(/(?:^|\/)job\/(?:pr|pull)[-_]?(\d+)(?:[-_/](?:head|merge))?(?:\/|$)/i);
    if (!match) return undefined;
    const number = Number(match[1]);
    return Number.isInteger(number) && number > 0 ? number : undefined;
  } catch {
    return undefined;
  }
}

export function findPullRequestJob<T extends JenkinsJobCandidate>(jobs: T[], selectedUrl: string, expectedNames: Set<string>, pullRequestNumber?: number): T | undefined {
  const isExpectedPullRequest = (job: JenkinsJobCandidate) => job.supportsPullRequests
    && (pullRequestNumber != null ? job.pullRequestNumber === pullRequestNumber : false);
  const scope = resolveVerificationScope(jobs, selectedUrl);
  const identifiedPr = jobs.find((job) => isExpectedPullRequest(job) && isJobNestedUnder(scope, job.url));
  if (identifiedPr) return identifiedPr;

  const isExpectedName = (job: JenkinsJobCandidate) => expectedNames.has(job.name.toLowerCase());
  const isConventionalPullRequestName = (job: JenkinsJobCandidate) => pullRequestNumber != null
    && ( [`pr-${pullRequestNumber}`, `pr_${pullRequestNumber}`, `pr/${pullRequestNumber}`, `pull-${pullRequestNumber}`].includes(job.name.toLowerCase())
      || pullRequestNumberFromJobUrl(job.url) === pullRequestNumber );
  const selectedPrJob = jobs.find((job) => isExpectedName(job) && job.supportsPullRequests && sameJobUrl(job.url, selectedUrl));
  if (selectedPrJob) return selectedPrJob;

  // Jenkins can omit PullRequestSCMHead metadata for an origin branch that
  // serves as the source branch of an open PR. The run's saved branch name is
  // exact and unique within this multibranch parent, so it is safe to match it
  // even when Jenkins does not classify the item as a PR.
  const exactBranchJob = jobs.find((job) => isJobNestedUnder(scope, job.url) && (
    isExpectedName(job)
    || (job.branchName != null && expectedNames.has(job.branchName.toLowerCase()))
    || (() => {
      try { return expectedNames.has(decodeURIComponent(job.name).toLowerCase()); }
      catch { return false; }
    })()
  ));
  if (exactBranchJob) return exactBranchJob;

  const prJob = jobs.find((job) => isJobNestedUnder(scope, job.url) && (
    (job.supportsPullRequests && (isExpectedName(job) || (job.branchName != null && expectedNames.has(job.branchName.toLowerCase()))))
    || isConventionalPullRequestName(job)
  ));
  if (prJob) return prJob;

  // Origin branch discovery can expose the PR head as remediation%2F...
  // while the PR-number job is absent. Only use a direct job of this parent.
  return jobs.find((job) => {
    if (job.pullRequestNumber != null || !isJobNestedUnder(scope, job.url)) return false;
    try {
      const name = decodeURIComponent(job.name);
      const child = new URL(job.url).pathname.slice(new URL(scope).pathname.replace(/\/+$/, "").length);
      return /^\/job\/[^/]+\/?$/.test(child) && name.startsWith("remediation/") && expectedNames.has(name);
    } catch { return false; }
  });
}

// A saved selection may point to main or to a PR that Jenkins has since pruned.
// Resolve its immediate job parent, including URLs exposed through Jenkins views.
export function resolveVerificationScope(jobs: JenkinsJobCandidate[], selectedUrl: string): string {
  try {
    const parent = new URL(selectedUrl);
    const path = parent.pathname.replace(/\/+$/, "");
    const boundary = path.lastIndexOf("/job/");
    if (boundary < 0) return selectedUrl;
    parent.pathname = path.slice(0, boundary).replace(/\/view\/[^/]+$/, "") + "/";
    return jobs.find((job) => job.supportsPullRequests && sameJobUrl(job.url, parent.href))?.url ?? selectedUrl;
  } catch {
    return selectedUrl;
  }
}
