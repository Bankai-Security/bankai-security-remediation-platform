import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '../lib/api';
import JenkinsPipelineAgent from './JenkinsPipelineAgent';

const sha = 'f3c2764a79a70057edcc5ae7869b1f61807d6374';
const digest = 'sha256:' + '3b'.repeat(32);
const runId = '61f445c2-3e6a-46dd-b26a-3e1be9271413';
const jobUrl = 'http://localhost:8080/job/bankai-verify-x/';
const buildUrl = jobUrl + '7/';

describe('JenkinsPipelineAgent', () => {
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); delete (window as { bankaiDesktop?: unknown }).bankaiDesktop; });

  it('accepts the verification report of a deployment it picks up after CI', async () => {
    localStorage.setItem('bankai-jenkins-choice:p1', 'enabled');
    const configuration = { enabled: true, verificationEnabled: true, environment: 'staging', containerPort: 8080, jobUrl, parameters: {} };
    vi.spyOn(api, 'getGithubConnection').mockResolvedValue({ connected: true, repo: 'owner/app' } as never);
    vi.spyOn(api, 'authorizeJenkinsRepository').mockResolvedValue({} as never);
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration } as never);
    vi.spyOn(api, 'getJenkinsCheckoutSetup').mockResolvedValue({ jenkinsfileReady: true, jenkinsfileMessage: '' } as never);
    vi.spyOn(api, 'validateJenkinsPullRequest').mockResolvedValue({} as never);
    vi.spyOn(api, 'claimJenkinsPipeline').mockResolvedValueOnce({ runId, ticketId: 't1', commitSha: sha, pullRequestNumber: 3, resume: true, ciPassed: true,
      deploymentStatus: 'passed', deploymentBuildUrl: buildUrl, deploymentJobUrl: jobUrl, verificationStatus: null,
      deploymentConfiguration: configuration, artifactDigest: digest, artifactUri: 'bankai-registry:5000/owner/app@' + digest } as never).mockResolvedValue(null as never);
    const deployment = vi.spyOn(api, 'reportJenkinsDeployment').mockResolvedValue({} as never);
    const verification = vi.spyOn(api, 'reportJenkinsDeploymentVerification').mockResolvedValue({} as never);
    (window as { bankaiDesktop?: unknown }).bankaiDesktop = {
      getJenkinsConnection: () => Promise.resolve({ connected: true, url: 'http://localhost:8080' }),
      ensureJenkinsPipeline: () => Promise.resolve({ pipeline: { url: 'http://localhost:8080/job/bankai-repository-1/' } }),
      ensureVerificationExecutor: () => Promise.resolve({ url: jobUrl }),
      onJenkinsJobProgress: () => () => undefined,
      getJenkinsDeploymentVerification: () => Promise.resolve({ state: 'passed', report: { bankaiRunId: runId, expectedCommitSha: sha,
        expectedArtifactDigest: digest, environment: 'staging', deploymentOutcome: 'passed', observedCommitSha: sha, observedArtifactDigest: digest,
        checks: [{ name: 'smoke', passed: true }] } }),
    };
    const view = render(<JenkinsPipelineAgent projectId="p1" />);
    await waitFor(() => expect(verification).toHaveBeenCalledWith('p1', runId, expect.objectContaining({ state: 'passed' })));
    expect(deployment).toHaveBeenCalledWith('p1', runId, expect.objectContaining({ state: 'passed', buildUrl }));
    expect(deployment).not.toHaveBeenCalledWith('p1', runId, expect.objectContaining({ state: 'needs_review' }));
    view.unmount();
  });

  it('keeps the same device ID across restarts so it can finish its own runs', async () => {
    localStorage.setItem('bankai-pipeline-device-id', 'stable-device-1234');
    vi.spyOn(api, 'getVerificationSettings').mockResolvedValue({ verification_provider: 'jenkins' } as never);
    vi.spyOn(api, 'getGithubConnection').mockResolvedValue({ connected: true, repo: 'owner/app' } as never);
    vi.spyOn(api, 'authorizeJenkinsRepository').mockResolvedValue({} as never);
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration: null } as never);
    vi.spyOn(api, 'getJenkinsCheckoutSetup').mockResolvedValue({ jenkinsfileReady: true, jenkinsfileMessage: '' } as never);
    const claim = vi.spyOn(api, 'claimJenkinsPipeline').mockResolvedValue(null as never);
    (window as { bankaiDesktop?: unknown }).bankaiDesktop = {
      getJenkinsConnection: () => Promise.resolve({ connected: true, url: 'http://localhost:8080' }),
      ensureJenkinsPipeline: () => Promise.resolve({ pipeline: { url: 'http://localhost:8080/job/bankai-repository-1/' } }),
      onJenkinsJobProgress: () => () => undefined,
    };
    const view = render(<JenkinsPipelineAgent projectId="p1" />);
    await waitFor(() => expect(claim).toHaveBeenCalledWith('p1', expect.objectContaining({ deviceId: 'stable-device-1234' })));
    view.unmount();
  });
});
