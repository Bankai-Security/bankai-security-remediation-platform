import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from './api';
import { enableDefaultDeploymentVerification, isLocalJenkins, setupStepState } from './jenkins-auto-setup';

describe('enableDefaultDeploymentVerification', () => {
  afterEach(() => vi.restoreAllMocks());
  const desktop = { ensureVerificationExecutor: vi.fn(async () => ({ url: 'http://localhost:8085/job/bankai-verify-x/' })) };

  it('turns verification on for a Jenkins on this computer with no saved choice', async () => {
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration: null });
    const save = vi.spyOn(api, 'saveJenkinsDeploymentSettings').mockResolvedValue({} as never);
    expect(await enableDefaultDeploymentVerification('p1', 'owner/app', desktop, 'http://localhost:8085')).toBe(true);
    expect(save).toHaveBeenCalledWith('p1', expect.objectContaining({ enabled: true, verificationEnabled: true, environment: 'staging',
      jobUrl: 'http://localhost:8085/job/bankai-verify-x/', containerPort: 8080 }));
  });

  it('never overrides a saved choice, even "off"', async () => {
    vi.spyOn(api, 'getJenkinsDeploymentSettings').mockResolvedValue({ configuration: { enabled: false } as never });
    const save = vi.spyOn(api, 'saveJenkinsDeploymentSettings');
    expect(await enableDefaultDeploymentVerification('p1', 'owner/app', desktop, 'http://localhost:8085')).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('leaves remote Jenkins alone, which has no Bankai agents yet', async () => {
    const read = vi.spyOn(api, 'getJenkinsDeploymentSettings');
    expect(await enableDefaultDeploymentVerification('p1', 'owner/app', desktop, 'https://jenkins.corp.example')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('setup progress', () => {
  it('marks earlier steps done and the current one in progress', () => {
    expect(setupStepState('docker', 'agents')).toBe('done');
    expect(setupStepState('agents', 'agents')).toBe('waiting');
    expect(setupStepState('pipeline', 'agents')).toBe('todo');
    expect(setupStepState('pipeline', 'ready')).toBe('done');
    expect(setupStepState('docker', null)).toBe('todo');
  });
  it('recognises loopback addresses only', () => {
    expect(isLocalJenkins('http://127.0.0.1:8080')).toBe(true);
    expect(isLocalJenkins('https://ci.example.com')).toBe(false);
    expect(isLocalJenkins('not a url')).toBe(false);
  });
});
