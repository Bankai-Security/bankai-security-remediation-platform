import { describe, expect, it } from 'vitest';
import { canRetryJenkinsVerification } from './jenkins-retry';

const open = { githubPrState: 'open' };
describe('canRetryJenkinsVerification', () => {
  it('offers retry for failed or unconfirmed CI on an open PR', () => {
    expect(canRetryJenkinsVerification({ ...open, ciStatus: 'failed' })).toBe(true);
    expect(canRetryJenkinsVerification({ ...open, ciStatus: 'needs_review' })).toBe(true);
    expect(canRetryJenkinsVerification({ githubPrState: 'closed', ciStatus: 'failed' })).toBe(false);
  });

  it('offers a rebuild for passing CI only when the run recorded no deployable image', () => {
    expect(canRetryJenkinsVerification({ ...open, ciStatus: 'passed', pipeline: { ciRebuildable: true } })).toBe(true);
    expect(canRetryJenkinsVerification({ ...open, ciStatus: 'passed', pipeline: { ciRebuildable: false } })).toBe(false);
    expect(canRetryJenkinsVerification({ ...open, ciStatus: 'passed' })).toBe(false);
  });
});
