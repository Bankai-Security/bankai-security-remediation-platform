import type { Ticket } from './api';

export type StageState = 'done' | 'active' | 'error' | 'review' | 'idle' | 'off';
export type StageKey = 'fix' | 'ci' | 'deploy' | 'verify';
export interface Stage { key: StageKey; label: string; state: StageState }
export interface Headline { tone: 'done' | 'active' | 'error' | 'review' | 'idle'; text: string; detail?: string }

function fixState(t: Ticket): StageState {
  if (t.githubPrNumber) return 'done';
  if (t.githubPrError || t.githubBranchError) return 'error';
  return t.status === 'In Progress' ? 'active' : 'idle';
}

function ciState(t: Ticket): StageState {
  switch (t.ciStatus) {
    case 'passed': return 'done';
    case 'failed': case 'needs_review': case 'cancelled': return 'error';
    case 'queued': case 'running': case 'retrying': return 'active';
    default: return 'idle';
  }
}

function deployConfigured(t: Ticket): boolean {
  return t.cdStatus !== 'not_configured' || Boolean(t.pipeline?.deploymentConfigured);
}

function deployState(t: Ticket): StageState {
  if (!deployConfigured(t)) return 'off';
  switch (t.cdStatus) {
    case 'passed': return 'done';
    case 'failed': case 'cancelled': return 'error';
    case 'needs_review': return 'review';
    case 'queued': case 'running': return 'active';
    default: return 'idle';
  }
}

function verifyState(t: Ticket): StageState {
  if (!deployConfigured(t)) return 'off';
  switch (t.cdVerificationStatus) {
    case 'passed': return 'done';
    case 'failed': return 'error';
    case 'needs_review': return 'review';
    case 'queued': case 'running': return 'active';
    default: {
      const waiting = t.pipeline?.verificationState === 'deployed' || t.pipeline?.verificationState === 'verifying';
      return waiting ? 'active' : 'idle';
    }
  }
}

/** The remediation loop as four stages, in order, for the ticket card's rail. */
export function ticketStages(t: Ticket): Stage[] {
  return [
    { key: 'fix', label: 'Fix', state: fixState(t) },
    { key: 'ci', label: 'CI', state: ciState(t) },
    { key: 'deploy', label: 'Deploy', state: deployState(t) },
    { key: 'verify', label: 'Verify', state: verifyState(t) },
  ];
}

const CI_TEXT: Record<string, string> = {
  pending_setup: 'CI setup pending', queued: 'Waiting for Jenkins', running: 'CI running', retrying: 'AI retrying the fix',
  failed: 'CI failed', needs_review: 'CI needs review', cancelled: 'CI cancelled',
};
const DEPLOY_TEXT: Record<string, string> = {
  queued: 'Deployment queued', running: 'Deploying', failed: 'Deployment failed', needs_review: 'Deployment needs review', cancelled: 'Deployment cancelled',
};

/** One sentence for the card: the first stage that is not done, or the pipeline's verdict when all are. */
export function ticketHeadline(t: Ticket): Headline {
  const [fix, ci, deploy, verify] = ticketStages(t);
  const env = t.cdVerificationEnvironment ? ` on ${t.cdVerificationEnvironment}` : '';
  if (fix.state === 'error') return { tone: 'error', text: 'Automatic fix needs attention', detail: (t.githubPrError ?? t.githubBranchError) || undefined };
  if (fix.state === 'active') return { tone: 'active', text: 'Preparing the fix pull request' };
  if (fix.state === 'idle') return { tone: 'idle', text: 'No fix started' };
  if (ci.state !== 'done') {
    if (ci.state === 'idle' && !t.ciStatus) return { tone: 'idle', text: 'Pull request open' };
    return { tone: ci.state === 'error' ? 'error' : ci.state === 'active' ? 'active' : 'idle', text: CI_TEXT[t.ciStatus ?? ''] ?? 'CI pending', detail: t.ciError || undefined };
  }
  if (deploy.state !== 'done' && deploy.state !== 'off') {
    if (deploy.state === 'idle') return { tone: 'idle', text: 'Waiting to deploy' };
    return { tone: deploy.state === 'error' ? 'error' : deploy.state === 'review' ? 'review' : 'active', text: DEPLOY_TEXT[t.cdStatus] ?? 'Deployment pending', detail: t.cdError || undefined };
  }
  if (verify.state !== 'done' && verify.state !== 'off') {
    if (verify.state === 'active') return { tone: 'active', text: `Verifying${env}` };
    if (verify.state === 'error') return { tone: 'error', text: `Verification failed${env}`, detail: t.cdVerificationError || undefined };
    if (verify.state === 'review') return { tone: 'review', text: 'Verification needs review', detail: t.cdVerificationError || undefined };
    return { tone: 'idle', text: 'Waiting for verification' };
  }
  return { tone: 'done', text: t.pipeline?.reason || (verify.state === 'done' ? `Verified${env}` : 'CI passed') };
}
