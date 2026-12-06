import { useEffect } from "react";
import { claimJenkinsPipeline, finishJenkinsPipeline, getGithubConnection, reportJenkinsDeployment, reportJenkinsDeploymentVerification, reportJenkinsPipelineProgress } from "../lib/api";
import { findPullRequestJob } from "../lib/jenkins-job-matching";

function desktopId(): string {
  const key = "bankai-pipeline-device-id";
  let id = localStorage.getItem(key);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(key, id); }
  return id;
}

function recoveryMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason ?? "");
  if (/404|not found|deleted/i.test(message)) return "The selected Jenkins job was not found. Refresh the job list on the Bankai Jenkins page, choose an available job, then review this pull request.";
  if (/401|403|credential|permission|authentication/i.test(message)) return "Jenkins rejected the saved credentials or permissions. Reconnect on the Bankai Jenkins page, then check the Jenkins build before retrying.";
  if (/429|rate.?limit/i.test(message)) return "Jenkins is rate limiting requests. Wait briefly, refresh the Jenkins connection, and check the job before retrying.";
  if (/timeout|timed out|still running/i.test(message)) return "Bankai could not confirm whether the Jenkins build finished. Check Jenkins before retrying to avoid a duplicate build.";
  if (/unreach|connection|temporarily unavailable|HTTP 5\d\d/i.test(message)) return "Jenkins is unavailable. Check that it is running, reconnect on the Bankai Jenkins page, and confirm the build state before retrying.";
  const safeMessage = message.replace(/(authorization|api[_-]?token|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]").slice(0, 400);
  if (safeMessage) return `Jenkins: ${safeMessage}`;
  return "Bankai could not confirm the Jenkins result. Check the Jenkins job before retrying to avoid duplicate work.";
}

function buildBelongsToJob(jobUrl: string, buildUrl: string): boolean {
  try {
    const job = new URL(jobUrl);
    const build = new URL(buildUrl);
    return job.origin === build.origin && build.pathname.startsWith(`${job.pathname.replace(/\/+$/, "")}/`);
  } catch { return false; }
}

export default function JenkinsPipelineAgent({ projectId }: { projectId: string }) {
  useEffect(() => {
    const desktop = window.bankaiDesktop;
    if (!desktop) return;
    let stopped = false;
    let working = false;
    let timer = 0;
    let activeRun: Awaited<ReturnType<typeof claimJenkinsPipeline>> | null = null;
    let activeRunJobUrl: string | null = null;
    let activeDeploymentRunId: string | null = null;
    let activeDeploymentJobUrl: string | null = null;
    const terminalReports = new Set<string>();
    const submitVerificationReport = async (runId: string, buildUrl: string, expectedCommitSha: string, expectedEnvironment = localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging", deploymentOutcome: "passed" | "failed" = "passed", deploymentCompletedAt = new Date().toISOString()) => {
      let lastReadError: unknown;
      for (let attempt = 0; attempt < 12 && !stopped; attempt += 1) {
        try {
          const artifact = await desktop.getJenkinsArtifact(buildUrl, "bankai-verification.json");
          if (artifact) {
            const report = JSON.parse(artifact) as { environment?: string; observedCommitSha?: string; deploymentOutcome?: "passed" | "failed"; deploymentCompletedAt?: string; checks?: Array<{ name: string; passed: boolean; detail?: string }> };
            const checks = report.checks ?? [];
            if (typeof report.environment !== "string" || !report.environment.trim()
              || typeof report.observedCommitSha !== "string" || !/^[a-f0-9]{40}$/i.test(report.observedCommitSha)
              || !["passed", "failed"].includes(report.deploymentOutcome ?? "")
              || checks.length === 0 || checks.some((check) => !check || typeof check.name !== "string" || !check.name.trim() || typeof check.passed !== "boolean")) {
              throw new Error("Jenkins archived bankai-verification.json, but it is missing the environment, deployed commit, deployment outcome, or health check results.");
            }
            const hasFailedCheck = checks.some((check) => !check.passed);
            const outcome = report.deploymentOutcome ?? deploymentOutcome;
            if (report.observedCommitSha.toLowerCase() !== expectedCommitSha.toLowerCase()) {
              throw new Error(`Jenkins deployed commit ${report.observedCommitSha}, but Bankai expected remediation commit ${expectedCommitSha}. Configure the deployment job to check out BANKAI_COMMIT_SHA instead of main.`);
            }
            if (outcome === "passed") await reportJenkinsDeployment(projectId, runId, { deviceId: desktopId(), state: "passed", buildUrl,
              checkedOutCommitSha: report.observedCommitSha, verificationEnvironment: expectedEnvironment, error: undefined });
            await reportJenkinsDeploymentVerification(projectId, runId, { deviceId: desktopId(), state: outcome === "failed" || hasFailedCheck ? "failed" : "passed",
              environment: report.environment, buildUrl, observedCommitSha: report.observedCommitSha, deploymentOutcome: outcome,
              deploymentCompletedAt: report.deploymentCompletedAt ?? deploymentCompletedAt, checks });
            return;
          }
        } catch (reason) { lastReadError = reason; }
        // Jenkins publishes archived artifacts just after the build endpoint
        // transitions to complete. Keep reading the same build during that gap.
        await new Promise((resolve) => window.setTimeout(resolve, 5000));
      }
      await reportJenkinsDeploymentVerification(projectId, runId, { deviceId: desktopId(), state: "needs_review",
        environment: expectedEnvironment, buildUrl, deploymentOutcome, deploymentCompletedAt, checks: [],
        verificationError: lastReadError instanceof Error ? lastReadError.message.slice(0, 500) : "Jenkins did not publish bankai-verification.json after the deployment completed." }).catch(() => undefined);
    };
    const unsubscribe = desktop.onJenkinsJobProgress((progress) => {
      if (!progress.buildUrl) return;
      if (activeRun?.runId && progress.jobUrl === activeRunJobUrl) {
        if (progress.state === "running") {
          void reportJenkinsPipelineProgress(projectId, activeRun.runId, { deviceId: desktopId(), jobUrl: progress.jobUrl, buildUrl: progress.buildUrl, buildNumber: progress.number }).catch(() => undefined);
        } else if (["success", "failure", "aborted"].includes(progress.state) && !terminalReports.has(activeRun.runId)) {
          const run = activeRun;
          const runId = run.runId;
          terminalReports.add(runId);
          const state = progress.state === "success" ? "passed" : progress.state === "aborted" ? "cancelled" : "failed";
          void (async () => {
            const failureLog = state === "failed" ? await desktop.getJenkinsBuildLog(progress.buildUrl!).catch(() => "Jenkins build failed; console output could not be retrieved.") : undefined;
            await finishJenkinsPipeline(projectId, runId, { deviceId: desktopId(), state, jobUrl: progress.jobUrl, buildUrl: progress.buildUrl!,
              buildNumber: progress.number, commitSha: progress.commitSha, failureLog });
          })().catch(() => { terminalReports.delete(runId); });
        }
      } else if (activeDeploymentRunId && progress.jobUrl === activeDeploymentJobUrl) {
        if (progress.state === "running") {
          void reportJenkinsDeployment(projectId, activeDeploymentRunId, { deviceId: desktopId(), state: "running", buildUrl: progress.buildUrl, buildNumber: progress.number }).catch(() => undefined);
        }
      }
    });
    const poll = async () => {
      if (stopped || working || document.hidden || localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") return;
      const selectedJob = localStorage.getItem(`bankai-jenkins-job:${projectId}`);
      if (!selectedJob) return;
      working = true;
      try {
        const connection = await desktop.getJenkinsConnection();
        if (!connection.connected) return;
        const github = await getGithubConnection(projectId);
        if (!github.connected || !github.repo) return;
        const jobs = await desktop.listJenkinsJobs(github.repo);
        const expectedPipelineName = `bankai-${github.repo.replace('/', '-')}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100);
        const pipeline = jobs.find((job) => job.name === expectedPipelineName && job.supportsPullRequests && !job.directPullRequest);
        if (!pipeline) return;
        // Migrate stale desktop selections from the old bankai-pr-* job to the
        // one repository multibranch parent before claiming queued PR work.
        const scope = pipeline.url;
        if (selectedJob !== scope) localStorage.setItem(`bankai-jenkins-job:${projectId}`, scope);
        localStorage.setItem(`bankai-jenkins-pr-job:${projectId}`, scope);
        const run = await claimJenkinsPipeline(projectId, { deviceId: desktopId(), jobUrl: scope });
        if (!run) return;
        activeRun = run;
        const expectedNames = new Set([`pr-${run.pullRequestNumber}`.toLowerCase(), `pr_${run.pullRequestNumber}`.toLowerCase(), `pr/${run.pullRequestNumber}`.toLowerCase(), run.branch.toLowerCase()]);
        // Jenkins multibranch discovers the PR child under its repository parent.
        let job = findPullRequestJob(jobs, scope, expectedNames, run.pullRequestNumber);
        let indexingSupported = false;
        let indexingResult: string | null = null;
        let indexingSummary: { rateLimitDelay: string | null; rateLimitDelayMs?: number; result: string | null } | null = null;
        // A retry with a persisted build should reconcile that build directly.
        // Other retries need fresh indexing so Jenkins can rediscover a missing
        // PR branch before Bankai looks for its job.
        if (!run.buildUrl && desktop.scanJenkinsMultibranch) {
          const scan = await desktop.scanJenkinsMultibranch(scope);
          if (desktop.getJenkinsMultibranchIndexingStatus) {
            // Jenkins may be sleeping for a long GitHub API quota window. Extend
            // the observation deadline to cover the reported delay plus a buffer.
            let indexingDeadline = Date.now() + 15 * 60_000;
            let sawActiveIndexing = false;
            while (!stopped && Date.now() < indexingDeadline) {
              const indexing = await desktop.getJenkinsMultibranchIndexingStatus(scope, scan);
              if (!indexing.supported) break;
              indexingSupported = true;
              const isThisScan = indexing.current || indexing.building;
              if (indexing.building) sawActiveIndexing = true;
              if (indexing.summary) {
                indexingSummary = indexing.summary;
                const reportedDelay = indexing.summary.rateLimitDelayMs ?? 0;
                if (reportedDelay > 0) indexingDeadline = Math.max(indexingDeadline, Date.now() + reportedDelay + 2 * 60_000);
              }
              if (isThisScan && !indexing.building && indexing.result) {
                indexingResult = indexing.result;
                break;
              }
              if (stopped || localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") break;
              await new Promise((resolve) => window.setTimeout(resolve, sawActiveIndexing ? 5_000 : 10_000));
            }
            if (stopped || localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") {
              await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "cancelled", buildUrl: selectedJob });
              return;
            }
            if (indexingSupported && !indexingResult) {
              if (!indexingSummary) indexingSummary = (await desktop.getJenkinsMultibranchIndexingStatus(scope, scan, true).catch(() => null))?.summary ?? null;
              const delay = indexingSummary?.rateLimitDelay;
              await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
                failureLog: delay
                  ? `Jenkins GitHub API rate limit delayed PR discovery by ${delay}. Check the repository multibranch job's GitHub Branch Source credentials and try again.`
                  : "Jenkins has not completed PR discovery. Check the repository multibranch job's GitHub Branch Source configuration and try again." });
              return;
            }
            if (indexingResult && indexingResult !== "SUCCESS") {
              await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
                failureLog: `Jenkins branch discovery finished with ${indexingResult}. Bankai did not start a build. Review the indexing log and Jenkins source configuration, then retry verification.` });
              return;
            }
          }
        }
        for (let attempt = 0; attempt < 18 && !run.buildUrl && !job; attempt += 1) {
          if (stopped || localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") break;
          const refreshedJobs = await desktop.listJenkinsJobs();
          job = findPullRequestJob(refreshedJobs, scope, expectedNames, run.pullRequestNumber);
          if (!job && attempt < 17) await new Promise((resolve) => window.setTimeout(resolve, 5_000));
        }
        if (stopped || localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") {
          await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "cancelled", buildUrl: selectedJob });
          return;
        }
        if (!job) {
          await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
            failureLog: indexingSummary?.rateLimitDelay
              ? `Jenkins GitHub API rate limit delayed discovery by ${indexingSummary.rateLimitDelay}, so Bankai did not find PR #${run.pullRequestNumber}. Check the repository multibranch job's GitHub Branch Source credentials and retry.`
              : `Jenkins did not expose a child job for PR #${run.pullRequestNumber}. Check that pull request discovery is enabled on the repository multibranch job and retry.` });
          return;
        }
        activeRunJobUrl = job.url;
        let existingBuild: { url: string; timestamp?: number; building?: boolean } | null = run.buildUrl && buildBelongsToJob(job.url, run.buildUrl) ? { url: run.buildUrl } : null;
        if (!existingBuild && run.buildSearchSince && desktop.findRecentJenkinsBuild) {
          // Jenkins may build a newly discovered PR branch automatically. Give
          // that build a short window to appear before requesting another one.
          // A desktop app can have a newer preload than main process during an
          // in-place rollout; fall back when that process lacks this IPC route.
          for (let attempt = 0; attempt < 18 && !existingBuild; attempt += 1) {
            try {
              existingBuild = await desktop.findRecentJenkinsBuild(job.url, run.buildSearchSince, run.commitSha ?? undefined);
            } catch (reason) {
              const message = reason instanceof Error ? reason.message : String(reason ?? "");
              if (/No handler registered for ['"]?bankai:jenkins-find-recent-build['"]?/i.test(message)) break;
              throw reason;
            }
            if (!existingBuild && attempt < 17) await new Promise((resolve) => window.setTimeout(resolve, 5_000));
          }
        }
        if (!run.manualRetry && !existingBuild) {
          await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", jobUrl: job.url,
            failureLog: `No Jenkins build matching PR #${run.pullRequestNumber} at commit ${run.commitSha} was found. Bankai did not start a duplicate build. Update Bankai Desktop, check that GitHub's Jenkins webhook is configured, and retry after confirming no build was queued.` });
          return;
        }
        const result = existingBuild?.building
          ? await desktop.resumeJenkinsJob(job.url, existingBuild.url)
          : run.manualRetry && !existingBuild
            ? await desktop.runJenkinsJob(job.url)
            : await desktop.resumeJenkinsJob(job.url, existingBuild?.url ?? run.buildUrl);
        const state = result.state === "success" ? "passed" : result.state === "aborted" ? "cancelled" : "failed";
        const failureLog = state === "failed" && result.buildUrl ? await desktop.getJenkinsBuildLog(result.buildUrl).catch(() => "Jenkins build failed; console output could not be retrieved.") : undefined;
        terminalReports.add(run.runId);
        const completion = await finishJenkinsPipeline(projectId, run.runId, { deviceId: desktopId(), state, jobUrl: result.jobUrl ?? job.url, buildUrl: result.buildUrl ?? job.url,
          buildNumber: result.number, commitSha: result.commitSha, failureLog });
        activeRun = null;
        activeRunJobUrl = null;
        if (completion.ciStatus === "passed" && localStorage.getItem(`bankai-cd-enabled:${projectId}`) === "true") {
          if (!run.commitSha) {
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
              error: "Bankai could not confirm the remediation commit to deploy. Review the pull request before retrying." });
            return;
          }
          const deploymentJobUrl = localStorage.getItem(`bankai-cd-job:${projectId}`);
          if (!deploymentJobUrl) return;
          if (run.resume && run.deploymentStatus === "running" && run.deploymentBuildUrl && run.deploymentJobUrl) {
            activeDeploymentRunId = run.runId;
            activeDeploymentJobUrl = run.deploymentJobUrl;
            const resumedDeployment = await desktop.resumeJenkinsJob(run.deploymentJobUrl, run.deploymentBuildUrl);
            if (resumedDeployment.state === "success" || resumedDeployment.state === "running") {
              if (resumedDeployment.state === "running") return;
              if (resumedDeployment.bankaiCommitSha?.toLowerCase() !== run.commitSha.toLowerCase()
                || resumedDeployment.commitSha?.toLowerCase() !== run.commitSha.toLowerCase()) {
                await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", buildUrl: run.deploymentBuildUrl,
                  buildNumber: resumedDeployment.number, error: `Jenkins deployment job used ${resumedDeployment.commitSha ?? "an unconfirmed checkout"} (BANKAI_COMMIT_SHA=${resumedDeployment.bankaiCommitSha ?? "missing"}); expected remediation commit ${run.commitSha}. Configure the job to check out BANKAI_COMMIT_SHA instead of main.` });
                return;
              }
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "passed", buildUrl: run.deploymentBuildUrl,
                checkedOutCommitSha: resumedDeployment.commitSha,
                ...(localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true" ? { verificationEnvironment: localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging" } : {}),
                buildNumber: resumedDeployment.number });
              if (localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true" && run.verificationStatus !== "passed") await submitVerificationReport(run.runId, run.deploymentBuildUrl, run.commitSha);
            } else if (resumedDeployment.state === "failure" || resumedDeployment.state === "aborted") {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: resumedDeployment.state === "aborted" ? "cancelled" : "failed",
                buildUrl: run.deploymentBuildUrl, buildNumber: resumedDeployment.number });
            }
            return;
          }
          activeDeploymentRunId = run.runId;
          activeDeploymentJobUrl = deploymentJobUrl;
          let deploymentTrackingStarted = false;
          try {
            if (run.resume && run.buildUrl) {
            const resumed = await desktop.resumeJenkinsJob(deploymentJobUrl, run.buildUrl);
              if (resumed.state === "success") {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "passed", buildUrl: resumed.buildUrl,
                checkedOutCommitSha: resumed.commitSha,
                ...(localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true" ? { verificationEnvironment: localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging" } : {}),
                buildNumber: resumed.number });
              if (localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true") await submitVerificationReport(run.runId, resumed.buildUrl ?? run.buildUrl, run.commitSha);
              } else if (resumed.state === "failure" || resumed.state === "aborted") {
                await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: resumed.state === "aborted" ? "cancelled" : "failed",
                  buildUrl: resumed.buildUrl, buildNumber: resumed.number });
              }
              return;
            }
            const configuredJob = (await desktop.listJenkinsJobs()).find((item) => item.url === deploymentJobUrl && !item.supportsPullRequests);
            const jobParameters = await desktop.getJenkinsJobParameters(deploymentJobUrl);
            if (!configuredJob || !jobParameters.supported) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: jobParameters.reason ?? "The selected Jenkins deployment job is no longer available." });
              return;
            }
            if (!jobParameters.parameters.some((parameter) => parameter.name === "BANKAI_COMMIT_SHA")) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
                error: "The selected Jenkins deployment job does not accept BANKAI_COMMIT_SHA. Add that parameter and configure checkout/deployment to use its exact commit instead of main." });
              return;
            }
            if (!run.commitSha) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: "Bankai could not confirm the remediation commit to deploy. Review the pull request before retrying." });
              return;
            }
            let values: Record<string, string> = {};
            try { values = JSON.parse(localStorage.getItem(`bankai-cd-parameters:${projectId}:${deploymentJobUrl}`) || "{}"); } catch { /* use Jenkins defaults */ }
            values.BANKAI_COMMIT_SHA = run.commitSha;
            const verifyDeployment = localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true";
            const environment = localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging";
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "running", jobUrl: deploymentJobUrl,
              ...(verifyDeployment ? { verificationEnvironment: environment } : {}) });
            deploymentTrackingStarted = true;
            try {
              const deployment = await desktop.runJenkinsJob(deploymentJobUrl, values);
              if (deployment.state === "success" && (deployment.bankaiCommitSha?.toLowerCase() !== run.commitSha.toLowerCase()
                || deployment.commitSha?.toLowerCase() !== run.commitSha.toLowerCase())) {
                await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", buildUrl: deployment.buildUrl ?? undefined,
                  buildNumber: deployment.number, error: `Jenkins deployment job used ${deployment.commitSha ?? "an unconfirmed checkout"} (BANKAI_COMMIT_SHA=${deployment.bankaiCommitSha ?? "missing"}); expected remediation commit ${run.commitSha}. Configure the job to check out BANKAI_COMMIT_SHA instead of main.` });
                return;
              }
              const deploymentState = deployment.state === "success" ? "passed" : deployment.state === "aborted" ? "cancelled" : "failed";
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: deploymentState, buildUrl: deployment.buildUrl,
                buildNumber: deployment.number, targetUrl: deployment.targetUrl, checkedOutCommitSha: deployment.commitSha,
                error: deploymentState === "failed" ? "Jenkins deployment failed. Review its build output." : undefined });
              if ((deploymentState === "passed" || deploymentState === "failed") && verifyDeployment && deployment.buildUrl) await submitVerificationReport(run.runId, deployment.buildUrl, run.commitSha, environment, deploymentState, new Date().toISOString());
            } catch (reason) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
                error: recoveryMessage(reason) });
            }
          } catch (reason) {
            if (!deploymentTrackingStarted) await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
              error: recoveryMessage(reason) }).catch(() => undefined);
          } finally { activeDeploymentRunId = null; activeDeploymentJobUrl = null; }
        }
      } catch (reason) {
        if (activeRun) {
          await finishJenkinsPipeline(projectId, activeRun.runId, { deviceId: desktopId(), state: "needs_review",
            jobUrl: activeRunJobUrl ?? undefined, buildUrl: activeRunJobUrl ?? activeRun.jobUrl, failureLog: recoveryMessage(reason) }).catch(() => undefined);
        }
        // If Bankai itself is offline, the server's stale-run sweep marks the
        // lease for review after 30 minutes and avoids launching another build.
      } finally { activeRun = null; activeRunJobUrl = null; activeDeploymentRunId = null; activeDeploymentJobUrl = null; working = false; }
    };
    const schedule = () => { if (!stopped) timer = window.setTimeout(async () => { await poll(); schedule(); }, 12_000); };
    void poll().finally(schedule);
    return () => { stopped = true; window.clearTimeout(timer); unsubscribe(); };
  }, [projectId]);
  return null;
}

