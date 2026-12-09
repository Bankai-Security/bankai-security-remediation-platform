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

describe('verificationStatusLabel', () => {
  it('says pending, not "not configured", while a deployed run waits for verification', async () => {
    const { verificationStatusLabel } = await import('./deployment-pending-text');
    expect(verificationStatusLabel(null, 'deployed')).toBe('pending');
    expect(verificationStatusLabel(null, 'verifying')).toBe('pending');
    expect(verificationStatusLabel(null, 'not_configured')).toBe('not configured');
    expect(verificationStatusLabel(null, undefined)).toBe('not configured');
    expect(verificationStatusLabel('passed', 'ready')).toBe('passed');
    expect(verificationStatusLabel('needs_review', 'infra_error')).toBe('needs review');
  });
});
