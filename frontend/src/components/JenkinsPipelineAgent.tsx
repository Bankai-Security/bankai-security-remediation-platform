import { useEffect } from "react";
import { claimJenkinsPipeline, finishJenkinsPipeline, getGithubConnection, getJenkinsCheckoutSetup, getVerificationSettings, reportJenkinsSetupFailure, reportJenkinsDeployment, reportJenkinsDeploymentVerification, reportJenkinsPipelineProgress } from "../lib/api";
import { resumedJobUrl } from "../lib/jenkins-resume";
import { prepareDirectJob } from "../lib/api";
import { deploymentJobForBranch } from "../lib/jenkins-job-matching";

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

export default function JenkinsPipelineAgent({ projectId }: { projectId: string }) {
  useEffect(() => {
    const desktop = window.bankaiDesktop;
    if (!desktop) return;
    let stopped = false;
    let working = false;
    let folder: {repo: string; server?: string; url: string} | undefined;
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
            if (!activeDeploymentJobUrl) throw new Error("Bankai could not identify the pinned Jenkins deployment job.");
            const verification = await desktop.getJenkinsDeploymentVerification(activeDeploymentJobUrl, buildUrl, expectedCommitSha, expectedEnvironment);
            if (verification.state === "pending") { await new Promise((resolve) => window.setTimeout(resolve, verification.retryAfterMs ?? 5000)); continue; }
            if (verification.state === "passed" && verification.report) {
            const report = verification.report;
            const checks = report.checks ?? [];
            const hasFailedCheck = checks.some((check) => !check.passed);
            const outcome = report.deploymentOutcome ?? deploymentOutcome;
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
      if (stopped || working || document.hidden) return;
      const selectedJob = localStorage.getItem(`bankai-jenkins-job:${projectId}`);
      if (!selectedJob) return;
      working = true;
      try {
        const connection = await desktop.getJenkinsConnection();
        if (!connection.connected) return;
        if (localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled") {
          const settings = await getVerificationSettings(projectId);
          if (settings.verification_provider !== "jenkins") return;
          localStorage.setItem(`bankai-jenkins-choice:${projectId}`, "enabled");
        }
        const github = await getGithubConnection(projectId);
        if (!github.connected || !github.repo) return;
        if (!desktop.prepareDirectJob) return;
        if (!folder || folder.repo !== github.repo || folder.server !== connection.url) {
          folder = {repo: github.repo, server: connection.url, url: (await desktop.ensureJenkinsPipeline(github.repo)).pipeline.url};
        }
        const scope = folder.url;
        const readiness = await getJenkinsCheckoutSetup(projectId);
        if (!readiness.jenkinsfileReady) {
          await reportJenkinsSetupFailure(projectId, readiness.jenkinsfileMessage);
          return;
        }
        if (selectedJob !== scope) localStorage.setItem(`bankai-jenkins-job:${projectId}`, scope);
        const run = await claimJenkinsPipeline(projectId, { deviceId: desktopId(), jobUrl: scope });
        if (!run) return;
        activeRun = run;
        if (!run.commitSha) throw new Error("Missing PR commit.");
        let job: {url: string};
        let result;
        const previousJob = run.resume && run.buildUrl ? resumedJobUrl(run.jobUrl, run.buildUrl) : null;
        if (run.resume && run.buildUrl && !previousJob) throw new Error("The saved build is outside the claimed Jenkins job. Review it before retrying.");
        if (previousJob && run.buildUrl) {
          job = {url: previousJob};
          activeRunJobUrl = job.url;
          result = await desktop.resumeJenkinsJob(job.url, run.buildUrl);
        } else {
          job = await prepareDirectJob(projectId, github.repo, run.pullRequestNumber, run.commitSha);
          activeRunJobUrl = job.url;
          if (stopped || (localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled" && (await getVerificationSettings(projectId)).verification_provider !== "jenkins")) throw new Error("Automatic verification stopped before queueing the build.");
          if (run.resume) {
            const prior = run.buildSearchSince && await desktop.findRecentJenkinsBuild(job.url, run.buildSearchSince, run.commitSha);
            if (!prior) throw new Error("Cannot confirm whether the previous request queued a build. Check Jenkins before retrying.");
            result = await desktop.resumeJenkinsJob(job.url, prior.url);
          } else {
            result = await desktop.runJenkinsJob(job.url, {}, run.runId);
          }
        }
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
          let targetDeploymentJobUrl = deploymentJobUrl;
          try {
            const jobs = await desktop.listJenkinsJobs();
            const branchJobUrl = deploymentJobForBranch(jobs, deploymentJobUrl, run.branch);
            if (!branchJobUrl) throw new Error(`Jenkins has no discovered job for remediation branch ${run.branch}. Refresh Jenkins job discovery and retry.`);
            targetDeploymentJobUrl = branchJobUrl;
          } catch (reason) {
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: recoveryMessage(reason) });
            return;
          }
          activeDeploymentRunId = run.runId;
          activeDeploymentJobUrl = targetDeploymentJobUrl;
          let deploymentTrackingStarted = false;
          try {
            if (run.resume && run.buildUrl) {
            const resumed = await desktop.resumeJenkinsJob(targetDeploymentJobUrl, run.buildUrl);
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
            const jobParameters = await desktop.getJenkinsJobParameters(targetDeploymentJobUrl);
            if (!jobParameters.supported) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: jobParameters.reason ?? "The selected Jenkins deployment job is no longer available." });
              return;
            }
            let values: Record<string, string> = {};
            try { values = JSON.parse(localStorage.getItem(`bankai-cd-parameters:${projectId}:${deploymentJobUrl}`) || "{}"); } catch { /* use Jenkins defaults */ }
            const verifyDeployment = localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true";
            const environment = localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging";
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "running", jobUrl: targetDeploymentJobUrl,
              ...(verifyDeployment ? { verificationEnvironment: environment } : {}) });
            deploymentTrackingStarted = true;
            try {
            if (!jobParameters.parameters.some((parameter) => parameter.name === "BANKAI_COMMIT_SHA")) throw new Error("The selected deployment job must accept BANKAI_COMMIT_SHA and check out that exact PR commit.");
            values.BANKAI_COMMIT_SHA = run.commitSha;
            const deployment = await desktop.runJenkinsJob(targetDeploymentJobUrl, values);
              if (deployment.state === "success" && (deployment.bankaiCommitSha?.toLowerCase() !== run.commitSha.toLowerCase() || deployment.commitSha?.toLowerCase() !== run.commitSha.toLowerCase())) {
                await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", buildUrl: deployment.buildUrl ?? undefined,
                  buildNumber: deployment.number, error: `Jenkins deployed ${deployment.commitSha ?? "an unconfirmed checkout"} (BANKAI_COMMIT_SHA=${deployment.bankaiCommitSha ?? "missing"}); expected remediation commit ${run.commitSha}.` });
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
            jobUrl: activeRun.resume && !activeRun.buildUrl ? activeRun.jobUrl : activeRunJobUrl ?? undefined, failureLog: recoveryMessage(reason) }).catch(() => undefined);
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

