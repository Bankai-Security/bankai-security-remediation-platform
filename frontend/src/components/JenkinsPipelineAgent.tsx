import { useEffect } from "react";
import { authorizeJenkinsRepository, heartbeatJenkinsPipeline, getJenkinsDeploymentSettings, type JenkinsDeploymentConfiguration, claimJenkinsPipeline, finishJenkinsPipeline, getGithubConnection, getJenkinsCheckoutSetup, getVerificationSettings, reportJenkinsSetupFailure, reportJenkinsDeployment, reportJenkinsDeploymentVerification, reportJenkinsPipelineProgress, validateJenkinsPullRequest } from "../lib/api";
import { resumedJobUrl } from "../lib/jenkins-resume";
import { discoverRemediationJob } from "../lib/jenkins-pr-discovery";
import { desktopPipelineId } from "../lib/desktop-device-id";

function recoveryMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason ?? "");
  if (/still restarting or recovering|Jenkins is restarting|safe restart/i.test(message)) return "Jenkins is restarting. Wait for its login page to return; Bankai will retry pipeline setup automatically.";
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
    // Stable across restarts: the backend hands a run's verification to the device holding its claim.
    const workerId = desktopPipelineId();
    const desktopId = () => workerId;
    // The console output Kido works from when a deployment fails; a read error still leaves the report useful.
    const deploymentLog = (buildUrl: string | null | undefined) => buildUrl
      ? desktop.getJenkinsBuildLog(buildUrl).catch(() => "Jenkins deployment failed; console output could not be retrieved.")
      : Promise.resolve(undefined);
    let leaseRunId: string | null = null;
    let stopped = false;
    let working = false;
    let folder: {repo: string; server?: string; url: string} | undefined;
    let timer = 0;
    let activeRun: Awaited<ReturnType<typeof claimJenkinsPipeline>> | null = null;
    let activeRunJobUrl: string | null = null;
    let activeDeploymentRunId: string | null = null;
    let activeDeploymentJobUrl: string | null = null;
    let deploymentConfiguration: JenkinsDeploymentConfiguration | null = null;
    const terminalReports = new Set<string>();
    // The run's artifact digest is passed in: activeRun only lives through the CI stage.
    const submitVerificationReport = async (runId: string, buildUrl: string, expectedCommitSha: string, expectedArtifactDigest: string | null | undefined, expectedEnvironment = deploymentConfiguration?.environment || "staging", deploymentOutcome: "passed" | "failed" = "passed", deploymentCompletedAt = new Date().toISOString()) => {
      let lastReadError: unknown;
      for (let attempt = 0; attempt < 12 && !stopped; attempt += 1) {
        try {
          if (!activeDeploymentJobUrl) throw new Error("Bankai could not identify the pinned Jenkins deployment job.");
          const verification = await desktop.getJenkinsDeploymentVerification(activeDeploymentJobUrl, buildUrl, expectedCommitSha, expectedEnvironment);
          if (verification.state === "pending") { await new Promise((resolve) => window.setTimeout(resolve, verification.retryAfterMs ?? 5000)); continue; }
          if (verification.state === "passed" && verification.report) {
            const report = verification.report;
            if (report.bankaiRunId !== runId || report.expectedCommitSha !== expectedCommitSha
              || !expectedArtifactDigest || report.expectedArtifactDigest !== expectedArtifactDigest) {
              throw new Error("The archived verification report does not match this run, commit, or artifact.");
            }
            const checks = report.checks ?? [];
            const hasFailedCheck = checks.some((check) => !check.passed);
            const outcome = report.deploymentOutcome ?? deploymentOutcome;
            await reportJenkinsDeployment(projectId, runId, { deviceId: desktopId(), state: outcome === "passed" ? "passed" : "failed", buildUrl,
              checkedOutCommitSha: report.rolloutCommitSha ?? report.observedCommitSha, observedArtifactDigest: report.rolloutArtifactDigest ?? report.observedArtifactDigest,
              verificationEnvironment: expectedEnvironment, error: outcome === "failed" ? "Trusted executor could not complete rollout." : undefined,
              failureLog: outcome === "failed" ? await deploymentLog(buildUrl) : undefined });
            await reportJenkinsDeploymentVerification(projectId, runId, { deviceId: desktopId(), state: outcome === "failed" || hasFailedCheck ? "failed" : "passed",
              environment: report.environment, buildUrl, observedArtifactDigest: report.observedArtifactDigest, observedCommitSha: report.observedCommitSha, deploymentOutcome: outcome,
              deploymentCompletedAt: report.deploymentCompletedAt ?? deploymentCompletedAt, checks });
            return;
          }
        } catch (reason) { lastReadError = reason; }
        // Jenkins publishes archived artifacts just after the build endpoint
        // transitions to complete. Keep reading the same build during that gap.
        await new Promise((resolve) => window.setTimeout(resolve, 5000));
      }
      if (stopped) return;
      await reportJenkinsDeployment(projectId, runId, {deviceId: desktopId(), state: "needs_review",
        error: "The executor did not publish a valid rollout report for this build."}).catch(() => undefined);
      await reportJenkinsDeploymentVerification(projectId, runId, { deviceId: desktopId(), state: "needs_review",
        environment: expectedEnvironment, buildUrl, deploymentOutcome, deploymentCompletedAt, checks: [],
        verificationError: lastReadError instanceof Error ? lastReadError.message.slice(0, 500) : "Jenkins did not publish bankai-verification.json after the deployment completed." }).catch(() => undefined);
    };
    const unsubscribe = desktop.onJenkinsJobProgress((progress) => {
      if (!progress.buildUrl) return;
      if (activeRun?.runId && progress.jobUrl === activeRunJobUrl) {
        if (progress.state === "running") {
          void reportJenkinsPipelineProgress(projectId, activeRun.runId, { deviceId: desktopId(), jobUrl: progress.jobUrl, buildUrl: progress.buildUrl, buildNumber: progress.number }).catch(() => undefined);
        }
      } else if (activeDeploymentRunId && progress.jobUrl === activeDeploymentJobUrl) {
        if (progress.state === "running") {
          void reportJenkinsDeployment(projectId, activeDeploymentRunId, { deviceId: desktopId(), state: "running", buildUrl: progress.buildUrl, buildNumber: progress.number }).catch(() => undefined);
        }
      }
    });
    const poll = async () => {
      if (stopped || working) return;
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
        if (!folder || folder.repo !== github.repo || folder.server !== connection.url) {
          try {
            const enrollment = await authorizeJenkinsRepository(projectId, connection.url!);
            const setup = await desktop.ensureJenkinsPipeline(enrollment);
            folder = {repo: github.repo, server: connection.url, url: setup.pipeline.url};
          } catch (reason) {
            // Do not leave remediation executions looking queued when Jenkins
            // has no managed pipeline yet. The backend marks them setup-blocked
            // and automatically requeues them after a later successful setup.
            if (!stopped) await reportJenkinsSetupFailure(projectId, recoveryMessage(reason)).catch(() => undefined);
            return;
          }
        }
        const scope = folder.url;
        deploymentConfiguration = (await getJenkinsDeploymentSettings(projectId)).configuration;
          if (deploymentConfiguration?.enabled) {
            const executor = await desktop.ensureVerificationExecutor(github.repo, deploymentConfiguration.environment);
            if (executor.url.replace(/\/$/, "") !== deploymentConfiguration.jobUrl.replace(/\/$/, "")) {
              await reportJenkinsSetupFailure(projectId, "The saved deployment executor differs from Bankai's managed executor. Save the deployment settings again.");
              return;
            }
          }
        const readiness = await getJenkinsCheckoutSetup(projectId);
        if (!readiness.jenkinsfileReady) {
          await reportJenkinsSetupFailure(projectId, readiness.jenkinsfileMessage);
          return;
        }
        const selectedJob = localStorage.getItem(`bankai-jenkins-job:${projectId}`);
        if (selectedJob !== scope) localStorage.setItem(`bankai-jenkins-job:${projectId}`, scope);
        const run = await claimJenkinsPipeline(projectId, { deviceId: desktopId(), jobUrl: scope });
        if (!run) return;
        activeRun = run;
        leaseRunId = run.runId;
        if (run.deploymentConfiguration) deploymentConfiguration = run.deploymentConfiguration;
        if (!run.commitSha) throw new Error("Missing PR commit.");
        // Multibranch executes the Jenkinsfile from the PR revision. Reject
        // modified/unreviewed Jenkinsfiles and stale PR heads before any CI,
        // deployment, or verification result can be accepted.
        await validateJenkinsPullRequest(projectId, run.pullRequestNumber, run.commitSha);
        let completion: {ciStatus: string} = {ciStatus: "passed"};
        if (!run.ciPassed) {
        let job: {url: string};
        let result;
        const previousJob = run.resume && run.buildUrl ? resumedJobUrl(run.jobUrl, run.buildUrl) : null;
        if (run.resume && run.buildUrl && !previousJob) throw new Error("The saved build is outside the claimed Jenkins job. Review it before retrying.");
        if (previousJob && run.buildUrl) {
          job = {url: previousJob};
          activeRunJobUrl = job.url;
          result = await desktop.resumeJenkinsJob(job.url, run.buildUrl);
        } else {
          const child = await discoverRemediationJob({ pipelineUrl: scope, pr: run.pullRequestNumber,
            scan: () => desktop.scanJenkinsMultibranch(scope), list: () => desktop.listJenkinsJobs(),
            cancelled: () => stopped });
          job = {url: child.url};
          activeRunJobUrl = job.url;
          if (stopped || (localStorage.getItem(`bankai-jenkins-choice:${projectId}`) !== "enabled" && (await getVerificationSettings(projectId)).verification_provider !== "jenkins")) throw new Error("Automatic verification stopped before queueing the build.");
          if (deploymentConfiguration?.enabled && !run.resume) {
            result = await desktop.runJenkinsJob(job.url, {BANKAI_RUN_ID: run.runId, BANKAI_COMMIT_SHA: run.commitSha}, run.runId);
          } else if (run.manualRetry && !run.resume) {
            result = await desktop.runJenkinsJob(job.url, {}, run.runId);
          } else {
            // Jenkins indexing owns normal CI scheduling. Observing its build
            // avoids a second POST racing the automatic branch-source trigger.
            let prior = null;
            for (let attempt = 0; attempt < 40 && !stopped; attempt++) {
              prior = await desktop.findRecentJenkinsBuild(job.url, run.buildSearchSince ?? "1970-01-01T00:00:00Z", run.commitSha, deploymentConfiguration?.enabled ? run.runId : undefined);
              if (prior) break;
              await new Promise(resolve => window.setTimeout(resolve, 3000));
            }
            if (!prior) return; // Keep the claim recoverable while Jenkins is queued.
            result = await desktop.resumeJenkinsJob(job.url, prior.url);
          }
        }
        const state = result.state === "success" ? "passed" : result.state === "aborted" ? "cancelled" : "failed";
        const failureLog = state === "failed" && result.buildUrl ? await desktop.getJenkinsBuildLog(result.buildUrl).catch(() => "Jenkins build failed; console output could not be retrieved.") : undefined;
        terminalReports.add(run.runId);
        let artifact: unknown;
        let registryManifest: string | null = null;
        if (state === "passed" && result.buildUrl) {
          const manifest = await desktop.getJenkinsArtifact(result.buildUrl, "bankai-artifact.json");
          if (manifest) {
            artifact = JSON.parse(manifest);
            registryManifest = await desktop.getJenkinsArtifact(result.buildUrl, "artifacts/oci-manifest.json");
          }
        }
        completion = await finishJenkinsPipeline(projectId, run.runId, { artifact, registryManifest, deviceId: desktopId(), state, jobUrl: result.jobUrl ?? job.url, buildUrl: result.buildUrl ?? job.url,
          buildNumber: result.number, commitSha: result.commitSha, failureLog });
        }
        activeRun = null;
        activeRunJobUrl = null;
        if (!run.ciPassed) return; // The backend claims the next stage independently.
        if (completion.ciStatus === "passed" && deploymentConfiguration?.enabled === true) {
          if (!run.commitSha) {
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review",
              error: "Bankai could not confirm the remediation commit to deploy. Review the pull request before retrying." });
            return;
          }
          const deploymentJobUrl = deploymentConfiguration?.jobUrl;
          if (!deploymentJobUrl) return;
          if (run.deploymentStatus === "passed" && run.deploymentBuildUrl && run.deploymentJobUrl) {
            activeDeploymentRunId = run.runId;
            activeDeploymentJobUrl = run.deploymentJobUrl;
            if (deploymentConfiguration.verificationEnabled && run.verificationStatus !== "passed") await submitVerificationReport(run.runId, run.deploymentBuildUrl, run.commitSha, run.artifactDigest);
            return;
          }
          if (run.deploymentStatus === "needs_review" && !run.deploymentBuildUrl) return;
          if (run.deploymentStatus === "running" && !run.deploymentBuildUrl && !run.resume) {
            // An accepted submission may have lost its response. Never deploy
            // again merely because the original queue/build URL is unavailable.
            if (!run.deploymentJobUrl || !run.deploymentSearchSince) return;
            const prior = await desktop.findRecentJenkinsBuild(run.deploymentJobUrl, run.deploymentSearchSince, run.commitSha, run.runId);
            if (!prior) return;
            run.deploymentBuildUrl = prior.url;
          }
          if (run.resume && run.deploymentStatus === "running" && run.deploymentBuildUrl && run.deploymentJobUrl) {
            activeDeploymentRunId = run.runId;
            activeDeploymentJobUrl = run.deploymentJobUrl;
            const resumedDeployment = await desktop.resumeJenkinsJob(run.deploymentJobUrl, run.deploymentBuildUrl);
            if (resumedDeployment.state === "success" || resumedDeployment.state === "running") {
              if (resumedDeployment.state === "running") return;
              if (deploymentConfiguration.verificationEnabled) await submitVerificationReport(run.runId, run.deploymentBuildUrl, run.commitSha, run.artifactDigest);
              else await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "passed", buildUrl: run.deploymentBuildUrl,
                buildNumber: resumedDeployment.number, checkedOutCommitSha: resumedDeployment.commitSha,
                observedArtifactDigest: resumedDeployment.bankaiArtifactDigest ?? undefined });
            } else if (resumedDeployment.state === "failure" || resumedDeployment.state === "aborted") {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: resumedDeployment.state === "aborted" ? "cancelled" : "failed",
                buildUrl: run.deploymentBuildUrl, buildNumber: resumedDeployment.number,
                failureLog: resumedDeployment.state === "failure" ? await deploymentLog(run.deploymentBuildUrl) : undefined });
            }
            return;
          }
          let targetDeploymentJobUrl = deploymentJobUrl;
          try {
            const executor = await desktop.ensureVerificationExecutor(folder.repo, deploymentConfiguration.environment);
            if (executor.url.replace(/\/$/, "") !== deploymentJobUrl.replace(/\/$/, "")) throw new Error("Save the managed executor in verification settings.");
            targetDeploymentJobUrl = executor.url;
          } catch (reason) {
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: recoveryMessage(reason) });
            return;
          }
          activeDeploymentRunId = run.runId;
          activeDeploymentJobUrl = targetDeploymentJobUrl;
          let deploymentTrackingStarted = false;
          try {
            const jobParameters = await desktop.getJenkinsJobParameters(targetDeploymentJobUrl);
            if (!jobParameters.supported) {
              await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "needs_review", error: jobParameters.reason ?? "The selected Jenkins deployment job is no longer available." });
              return;
            }
            const values: Record<string, string> = { ...deploymentConfiguration?.parameters };
            const environment = deploymentConfiguration?.environment || "staging";
            try {
            if (!jobParameters.parameters.some((parameter) => parameter.name === "BANKAI_COMMIT_SHA")) throw new Error("The selected deployment job must accept BANKAI_COMMIT_SHA and verify the artifact for that commit.");
            if (!run.artifactDigest || !run.artifactUri) throw new Error("CI must archive bankai-artifact.json with its immutable image digest before deployment.");
            for (const name of ["BANKAI_REPOSITORY","BANKAI_CONTAINER_PORT","BANKAI_CI_BUILD_URL","BANKAI_PULL_REQUEST","BANKAI_ARTIFACT_URI","BANKAI_ARTIFACT_DIGEST","BANKAI_RUN_ID","BANKAI_ENVIRONMENT"]) {
              if (!jobParameters.parameters.some(parameter => parameter.name === name)) throw new Error(`The trusted deployment job must accept ${name}.`);
            }
            if (!run.buildUrl) throw new Error("CI build identity is missing.");
            values.BANKAI_CI_BUILD_URL = run.buildUrl;
            values.BANKAI_REPOSITORY = folder.repo;
            values.BANKAI_CONTAINER_PORT = String(deploymentConfiguration?.containerPort ?? 8080);
            values.BANKAI_ARTIFACT_URI = run.artifactUri;
            values.BANKAI_ARTIFACT_DIGEST = run.artifactDigest;
            values.BANKAI_PULL_REQUEST = String(run.pullRequestNumber);
            values.BANKAI_RUN_ID = run.runId;
            values.BANKAI_ENVIRONMENT = environment;
            values.BANKAI_COMMIT_SHA = run.commitSha;
            await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "running", jobUrl: targetDeploymentJobUrl,
              verificationEnvironment: deploymentConfiguration?.verificationEnabled ? environment : undefined });
            deploymentTrackingStarted = true;

            const deployment = await desktop.runJenkinsJob(targetDeploymentJobUrl, values, run.runId);
              if (deployment.state === "success" && deployment.buildUrl) {
                if (deploymentConfiguration?.verificationEnabled) await submitVerificationReport(run.runId, deployment.buildUrl, run.commitSha, run.artifactDigest, environment);
                else await reportJenkinsDeployment(projectId, run.runId, { deviceId: desktopId(), state: "passed", buildUrl: deployment.buildUrl,
                  buildNumber: deployment.number, checkedOutCommitSha: deployment.commitSha,
                  observedArtifactDigest: deployment.bankaiArtifactDigest ?? undefined, targetUrl: deployment.targetUrl });
              } else {
                await reportJenkinsDeployment(projectId, run.runId, {deviceId:desktopId(),state:deployment.state === "aborted" ? "cancelled" : "failed",
                  buildUrl:deployment.buildUrl,buildNumber:deployment.number,error:"Trusted deployment failed. Review its build output.",
                  failureLog: deployment.state === "aborted" ? undefined : await deploymentLog(deployment.buildUrl)});
              }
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
      } finally { leaseRunId = null; activeRun = null; activeRunJobUrl = null; activeDeploymentRunId = null; activeDeploymentJobUrl = null; working = false; }
    };
    const heartbeatTimer = window.setInterval(() => {
      if (leaseRunId && !stopped) void heartbeatJenkinsPipeline(projectId, leaseRunId, workerId)
        .catch(() => { /* Reconciliation retains the existing Jenkins execution. */ });
    }, 20_000);
    const schedule = () => { if (!stopped) timer = window.setTimeout(async () => { await poll(); schedule(); }, 12_000); };
    void poll().finally(schedule);
    return () => { stopped = true; window.clearTimeout(timer); window.clearInterval(heartbeatTimer); unsubscribe(); };
  }, [projectId]);
  return null;
}

