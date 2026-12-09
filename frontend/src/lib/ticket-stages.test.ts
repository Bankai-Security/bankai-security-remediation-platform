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
});
