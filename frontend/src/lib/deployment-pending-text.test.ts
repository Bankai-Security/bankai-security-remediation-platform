import { describe, expect, it } from 'vitest';
import { deploymentPendingText } from './deployment-pending-text';

describe('deploymentPendingText', () => {
  it('says Bankai Desktop is next only while the run is waiting to be claimed', () => {
    expect(deploymentPendingText('passed', 'ci_passed')).toBe('Deployment pending - waiting for Bankai Desktop');
    expect(deploymentPendingText('passed', undefined)).toBe('Deployment pending - waiting for Bankai Desktop');
  });

  it('does not blame Bankai Desktop when the run cannot be deployed', () => {
    for (const state of ['not_configured', 'timed_out', 'infra_error', 'superseded', 'skipped'])
      expect(deploymentPendingText('passed', state), state).toBe('Deployment not started');
  });

  it('waits for CI before anything else', () => {
    expect(deploymentPendingText('running', 'ci_running')).toBe('Deployment waiting for CI');
  });
});
