import type { Ticket } from './api';

export type StageState = 'done' | 'active' | 'error' | 'review' | 'idle' | 'off';
export type StageKey = 'fix' | 'ci' | 'deploy' | 'verify';
export interface Stage { key: StageKey; label: string; state: StageState }
export interface Headline { tone: 'done' | 'active' | 'error' | 'review' | 'idle'; text: string; detail?: string }

/** Closed because a complete scan of the default branch no longer finds the issue, not by a Bankai pull request. */
export function isAlreadyFixed(t: Ticket): boolean {
  return t.status === 'Done' && t.githubPrState === 'resolved_externally';
}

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

/** Verification passed with limits: the right image is deployed and answering, but the app lacks /version, /ready or /smoke. */
export function isLimitedVerification(t: Ticket): boolean {
  return t.cdVerificationStatus === 'passed' && t.pipeline?.verificationState === 'limited';
}

/**
 * CI passed but built no image (no root Dockerfile yet, or the Bankai setup PR is unmerged), so nothing will deploy.
 * The run is complete after CI; showing "Waiting to deploy" would wait forever.
 */
export function isCiOnlyCompletion(t: Ticket): boolean {
  return t.ciStatus === 'passed' && t.pipeline?.verificationState === 'not_configured'
    && (t.cdStatus === 'not_configured' || !t.cdStatus);
}

function deployState(t: Ticket): StageState {
  if (!deployConfigured(t) || isCiOnlyCompletion(t)) return 'off';
  switch (t.cdStatus) {
    case 'passed': return 'done';
    case 'failed': case 'cancelled': return 'error';
    case 'needs_review': return 'review';
    case 'queued': case 'running': return 'active';
    default: return 'idle';
  }
}

function verifyState(t: Ticket): StageState {
  if (!deployConfigured(t) || isCiOnlyCompletion(t)) return 'off';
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

/** Kido's fix loop is working on this open PR (fixing, waiting for a setup PR, or re-running CI). */
export function autoFixActive(t: Ticket): boolean {
  const status = t.autoFix?.status;
  return t.githubPrState === 'open' && (status === 'fixing' || status === 'waiting_setup' || status === 'rebuilding');
}

/** The remediation loop as four stages, in order, for the ticket card's rail. */
export function ticketStages(t: Ticket): Stage[] {
  if (isAlreadyFixed(t)) return [
    { key: 'fix', label: 'Fix', state: 'done' },
    { key: 'ci', label: 'CI', state: 'off' },
    { key: 'deploy', label: 'Deploy', state: 'off' },
    { key: 'verify', label: 'Verify', state: 'off' },
  ];
  const stages: Stage[] = [
    { key: 'fix', label: 'Fix', state: fixState(t) },
    { key: 'ci', label: 'CI', state: ciState(t) },
    { key: 'deploy', label: 'Deploy', state: deployState(t) },
    { key: 'verify', label: isLimitedVerification(t) ? 'Verified (limited)' : 'Verify', state: verifyState(t) },
  ];
  // What passed belongs to a fix that was turned down, so it is no progress for this ticket.
  if (t.githubPrState === 'closed') return stages.map((stage) => ({ ...stage, state: stage.key === 'fix' ? 'review' : stage.state === 'off' ? 'off' : 'idle' }));
  // The failed stage Kido is working on is in progress, not an error.
  if (autoFixActive(t) && t.autoFix?.status === 'fixing' && t.autoFix.stage) {
    const stage = stages.find((item) => item.key === t.autoFix!.stage);
    if (stage && stage.state !== 'off') stage.state = 'active';
  }
  return stages;
}

const AUTO_FIX_STAGE: Record<string, string> = { ci: 'CI failure', deploy: 'deployment failure', verify: 'verification failure' };

/** The loop's own headline, when it is working or has stopped on this open PR. */
function autoFixHeadline(t: Ticket): Headline | null {
  const loop = t.autoFix;
  if (!loop || t.githubPrState !== 'open') return null;
  const detail = loop.message || undefined;
  switch (loop.status) {
    case 'fixing': return { tone: 'active', text: `Kido is fixing the ${AUTO_FIX_STAGE[loop.stage ?? 'ci']}`, detail };
    case 'waiting_setup': return { tone: 'review', text: 'Waiting for the setup pull request',
      detail: `Merge ${loop.setupPrUrl ?? 'it'} and Bankai re-runs the pipeline automatically.` };
    case 'rebuilding': return { tone: 'active', text: 'Re-running the pipeline', detail };
    case 'stopped': return { tone: 'error', text: 'Kido stopped', detail };
    default: return null;
  }
}

const CI_TEXT: Record<string, string> = {
  pending_setup: 'CI setup pending', queued: 'Waiting for Jenkins', running: 'CI running', retrying: 'AI retrying the fix',
  failed: 'CI failed', needs_review: 'CI needs review', cancelled: 'CI cancelled',
};
const DEPLOY_TEXT: Record<string, string> = {
  queued: 'Deployment queued', running: 'Deploying', failed: 'Deployment failed', needs_review: 'Deployment needs review', cancelled: 'Deployment cancelled',
};

const MERGED: Record<NonNullable<Ticket['mergedFix']>, Headline> = {
  waiting: { tone: 'active', text: 'Merged, waiting for a scan to confirm', detail: 'Bankai closes this ticket when a complete scan of the default branch no longer finds the problem.' },
  unconfirmed: { tone: 'review', text: 'Merged, but not confirmed' },
  confirmed: { tone: 'done', text: 'Fix confirmed after merge', detail: 'A complete scan of the default branch no longer finds this problem.' },
  closed: { tone: 'idle', text: 'Closed, not confirmed by a scan', detail: 'The pull request was merged, but no scan of the default branch shows that the problem is gone.' },
};

/** One sentence for the card: the first stage that is not done, or the pipeline's verdict when all are. */
export function ticketHeadline(t: Ticket): Headline {
  if (isAlreadyFixed(t)) return { tone: 'done', text: 'Already fixed, no longer detected',
    detail: 'A complete scan of the default branch no longer finds this issue, so Bankai closed the ticket.' };
  if (t.mergedFix) return { ...MERGED[t.mergedFix], ...(t.mergedFix === 'unconfirmed' && t.githubPrError ? { detail: t.githubPrError } : {}) };
  if (t.githubPrState === 'closed') return { tone: 'review', text: 'Closed without merging', detail: 'The pull request was closed, so its fix is not on the default branch.' };
  const [fix, ci, deploy, verify] = ticketStages(t);
  const env = t.cdVerificationEnvironment ? ` on ${t.cdVerificationEnvironment}` : '';
  if (fix.state === 'error') return { tone: 'error', text: 'Automatic fix needs attention', detail: (t.githubPrError ?? t.githubBranchError) || undefined };
  if (fix.state === 'active') return { tone: 'active', text: 'Preparing the fix pull request' };
  if (fix.state === 'idle') return { tone: 'idle', text: 'No fix started' };
  // A stopped loop only explains a stage that is still failing; a later pass supersedes it.
  const loop = autoFixHeadline(t);
  if (loop && (t.autoFix?.status !== 'stopped' || [ci, deploy, verify].some((stage) => stage.state === 'error' || stage.state === 'review'))) return loop;
  if (ci.state !== 'done') {
    if (ci.state === 'idle' && !t.ciStatus) return { tone: 'idle', text: 'Pull request open' };
    return { tone: ci.state === 'error' ? 'error' : ci.state === 'active' ? 'active' : 'idle', text: CI_TEXT[t.ciStatus ?? ''] ?? 'CI pending', detail: t.ciError || undefined };
  }
  if (isCiOnlyCompletion(t)) {
    return { tone: 'done', text: 'CI passed · not deployed', detail: t.pipeline?.nextAction || t.pipeline?.reason || undefined };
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
  if (isLimitedVerification(t)) return { tone: 'done', text: `Verified (limited)${env}`, detail: t.cdVerificationError || undefined };
  return { tone: 'done', text: t.pipeline?.reason || (verify.state === 'done' ? `Verified${env}` : 'CI passed') };
}
