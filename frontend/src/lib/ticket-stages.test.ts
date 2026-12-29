import { describe, expect, it } from 'vitest';
import { ticketStages, ticketHeadline } from './ticket-stages';
import type { Ticket } from './api';

const base = {
  status: 'In Review', githubPrNumber: 4, githubPrError: null, githubBranchError: null, githubPrState: 'open',
  ciStatus: 'passed', ciError: null, cdStatus: 'passed', cdError: null, cdVerificationStatus: 'passed', cdVerificationError: null,
  cdVerificationEnvironment: 'staging',
  pipeline: { ready: true, reason: 'Ready for manual merge', commitSha: '6fbceaf1a60c0000', deploymentConfigured: true, verificationState: 'ready', evidence: [], history: [] },
} as unknown as Ticket;
const t = (over: Partial<Ticket>) => ({ ...base, ...over }) as Ticket;
const states = (ticket: Ticket) => ticketStages(ticket).map(s => `${s.key}:${s.state}`).join(' ');

describe('ticketStages', () => {
  it('shows every stage done for a verified fix', () => {
    expect(states(base)).toBe('fix:done ci:done deploy:done verify:done');
    expect(ticketHeadline(base)).toEqual({ tone: 'done', text: 'Ready for manual merge' });
  });

  it('shows the fix stage working while the pull request is prepared', () => {
    const ticket = t({ status: 'In Progress', githubPrNumber: null, ciStatus: null, cdStatus: 'not_configured', cdVerificationStatus: 'not_configured', pipeline: undefined });
    expect(states(ticket)).toBe('fix:active ci:idle deploy:off verify:off');
    expect(ticketHeadline(ticket)).toEqual({ tone: 'active', text: 'Preparing the fix pull request' });
  });

  it('says a scan-closed ticket is already fixed, with or without an earlier closed pull request', () => {
    for (const githubPrNumber of [null, 4]) {
      const ticket = t({ status: 'Done', githubPrState: 'resolved_externally', githubPrNumber, ciStatus: null, cdStatus: 'not_configured', cdVerificationStatus: 'not_configured', pipeline: undefined });
      expect(states(ticket)).toBe('fix:done ci:off deploy:off verify:off');
      expect(ticketHeadline(ticket)).toMatchObject({ tone: 'done', text: 'Already fixed, no longer detected' });
    }
  });

  it('does not call a merged fix done until a scan confirms it', () => {
    const merged = (over: Partial<Ticket>) => ticketHeadline(t({ status: 'In Review', githubPrState: 'merged', ...over }));
    expect(merged({ mergedFix: 'waiting' })).toMatchObject({ tone: 'active', text: 'Merged, waiting for a scan to confirm' });
    expect(merged({ mergedFix: 'unconfirmed', githubPrError: 'Still there.' })).toEqual({ tone: 'review', text: 'Merged, but not confirmed', detail: 'Still there.' });
    expect(merged({ status: 'Done', mergedFix: 'confirmed' })).toMatchObject({ tone: 'done', text: 'Fix confirmed after merge' });
    expect(merged({ status: 'Done', mergedFix: 'closed' }).tone).toBe('idle');
  });

  it('does not show a pull request closed without merging as progress, whatever passed on it', () => {
    const closed = t({ githubPrState: 'closed', githubPrError: 'Pull request was closed without being merged.', pipeline: { ...base.pipeline!, ready: false, reason: 'Pull request is closed', verificationState: 'skipped' } });
    expect(states(closed)).toBe('fix:review ci:idle deploy:idle verify:idle');
    expect(ticketHeadline(closed)).toMatchObject({ tone: 'review', text: 'Closed without merging' });
    expect(states({ ...closed, cdStatus: 'not_configured', pipeline: undefined } as Ticket)).toBe('fix:review ci:idle deploy:off verify:off');
  });

  it('shows a reopened ticket as work again, not as already fixed', () => {
    const ticket = t({ status: 'In Progress', githubPrState: 'resolved_externally', githubPrNumber: null, ciStatus: null, cdStatus: 'not_configured', cdVerificationStatus: 'not_configured', pipeline: undefined });
    expect(ticketHeadline(ticket).text).toBe('Preparing the fix pull request');
  });

  it('points at the first stage that needs attention', () => {
    const ticket = t({ ciStatus: 'needs_review', ciError: 'Jenkins job does not accept parameters', cdStatus: 'not_configured', cdVerificationStatus: 'not_configured' });
    expect(states(ticket)).toBe('fix:done ci:error deploy:idle verify:idle');
    expect(ticketHeadline(ticket)).toEqual({ tone: 'error', text: 'CI needs review', detail: 'Jenkins job does not accept parameters' });
  });

  it('treats a deployed run awaiting verification as verifying', () => {
    const ticket = t({ cdVerificationStatus: null as never, pipeline: { ...base.pipeline!, ready: false, reason: 'Deployed. Waiting for verification', verificationState: 'deployed' } });
    expect(states(ticket)).toBe('fix:done ci:done deploy:done verify:active');
    expect(ticketHeadline(ticket).text).toBe('Verifying on staging');
  });

  it('flags a fix that failed before any pull request', () => {
    const ticket = t({ status: 'In Progress', githubPrNumber: null, githubPrError: 'Could not push branch', ciStatus: null, cdStatus: 'not_configured', cdVerificationStatus: 'not_configured', pipeline: undefined });
    expect(states(ticket)).toBe('fix:error ci:idle deploy:off verify:off');
    expect(ticketHeadline(ticket)).toEqual({ tone: 'error', text: 'Automatic fix needs attention', detail: 'Could not push branch' });
  });

  it('labels passed-with-limits verification as Verified (limited), never Verified', () => {
    const detail = 'Deployed and responding; the running image matches the CI build, but the app has no /version endpoint, so Bankai could not check it.';
    const ticket = t({ cdVerificationError: detail, pipeline: { ...base.pipeline!, ready: false, reason: 'Limited verification. Missing coverage: /version', verificationState: 'limited' } });
    expect(states(ticket)).toBe('fix:done ci:done deploy:done verify:done');
    expect(ticketStages(ticket)[3]!.label).toBe('Verified (limited)');
    expect(ticketHeadline(ticket)).toEqual({ tone: 'done', text: 'Verified (limited) on staging', detail });
    expect(ticketStages(base)[3]!.label).toBe('Verify');
  });

  it('completes CI-only when the run built no image instead of waiting to deploy', () => {
    const ticket = t({ cdStatus: 'not_configured', cdVerificationStatus: 'not_configured', pipeline: { ...base.pipeline!, ready: false,
      reason: 'This CI run recorded no built image, so Bankai cannot deploy it', verificationState: 'not_configured',
      nextAction: 'Retry CI to build an image. The repository needs a Dockerfile, and its Jenkinsfile needs Bankai\'s image publish stage.' } });
    expect(states(ticket)).toBe('fix:done ci:done deploy:off verify:off');
    expect(ticketHeadline(ticket)).toMatchObject({ tone: 'done', text: 'CI passed · not deployed' });
    expect(ticketHeadline(ticket).detail).toContain('Dockerfile');
  });
});

describe("Kido's fix loop on the card", () => {
  const loop = (autoFix: Ticket['autoFix'], over: Partial<Ticket> = {}) => t({ autoFix, ...over });

  it('shows Kido working on a failed deployment, with the attempt', () => {
    const ticket = loop({ status: 'fixing', stage: 'deploy', setupPrUrl: null, message: 'Attempt 2 of 5.' }, { cdStatus: 'failed', cdVerificationStatus: 'not_configured' });
    expect(states(ticket)).toBe('fix:done ci:done deploy:active verify:idle');
    expect(ticketHeadline(ticket)).toEqual({ tone: 'active', text: 'Kido is fixing the deployment failure', detail: 'Attempt 2 of 5.' });
  });

  it('asks for the setup pull request to be merged', () => {
    const ticket = loop({ status: 'waiting_setup', stage: 'ci', setupPrUrl: 'https://github.com/o/r/pull/7', message: null }, { ciStatus: 'needs_review' });
    expect(ticketHeadline(ticket)).toEqual({ tone: 'review', text: 'Waiting for the setup pull request',
      detail: 'Merge https://github.com/o/r/pull/7 and Bankai re-runs the pipeline automatically.' });
  });

  it("shows Kido's reason when the loop stops on a failing stage", () => {
    const message = 'Kido made 5 fix attempts and the deployment verification still fails.';
    const ticket = loop({ status: 'stopped', stage: 'verify', setupPrUrl: null, message }, { cdVerificationStatus: 'failed' });
    expect(ticketHeadline(ticket)).toEqual({ tone: 'error', text: 'Kido stopped', detail: message });
  });

  it('ignores a stopped loop once every stage passes, and any loop on a closed PR', () => {
    expect(ticketHeadline(loop({ status: 'stopped', stage: 'ci', setupPrUrl: null, message: 'old' }))).toEqual({ tone: 'done', text: 'Ready for manual merge' });
    expect(ticketHeadline(loop({ status: 'fixing', stage: 'ci', setupPrUrl: null, message: null }, { githubPrState: 'merged' })).text).toBe('Ready for manual merge');
  });
});
