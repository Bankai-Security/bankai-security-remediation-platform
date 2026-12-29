import { useEffect, useMemo, useState } from 'react';
import { canRetryJenkinsVerification } from '../../lib/jenkins-retry';
import { autoFixActive } from '../../lib/ticket-stages';
import { desktopPipelineId } from '../../lib/desktop-device-id';
import { Link } from 'react-router-dom';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import GithubIcon from '../../components/GithubIcon';
import JiraIcon from '../../components/JiraIcon';
import MarkdownText from '../../components/MarkdownText';
import { PipelineDetails, PipelineHeadline, PipelineRail } from './TicketCardPipeline';
import { ApiError, getGithubConnection, cancelQueuedJenkinsPipeline, getJenkinsDeploymentSettings, getVerificationSettings, listTickets, reconcileJenkinsDeployment, reportJenkinsDeployment, reportJenkinsDeploymentVerification, retryJenkinsDeployment, retryJenkinsDeploymentVerification, retryJenkinsVerification, retryTicketFix, syncTicketsToJira, updateTicketStatus, type Severity, type Ticket, type TicketStatus } from '../../lib/api';
import { canEdit } from '../../lib/roles';
import { useProject } from '../../lib/project-context';
import './Tickets.css';

const COLUMNS: { name: TicketStatus; dot: string }[] = [
  { name: 'To Do', dot: 'var(--color-text-muted)' },
  { name: 'In Progress', dot: 'var(--color-blue)' },
  { name: 'In Review', dot: 'var(--color-warning-dot)' },
  { name: 'Done', dot: 'var(--color-green)' },
];

function sevBadgeClass(sev: Severity) {
  return `ws-badge ws-badge--${sev.toLowerCase()}`;
}

function statusColor(status: TicketStatus) {
  if (status === 'To Do') return { dot: 'var(--color-text-muted)', color: 'var(--color-text-subtle)' };
  if (status === 'In Progress') return { dot: 'var(--color-blue)', color: 'var(--color-blue-text)' };
  if (status === 'In Review') return { dot: 'var(--color-warning-dot)', color: 'var(--color-yellow-text)' };
  return { dot: 'var(--color-green)', color: 'var(--color-green-text)' };
}

function formatDue(dueDate: string | null): string {
  if (!dueDate) return 'No due date';
  return new Date(`${dueDate}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function canRetryFix(t: Ticket): boolean {
  // A failure can happen before Bankai creates the remediation branch (for
  // example, when validating the original finding path). Retrying that ticket
  // lets the worker normalize the path and create the branch from scratch.
  return !t.githubPrNumber && !!t.githubPrError;
}

// Once a PR exists (open, closed, or merged without fixing the problem) the user can throw that fix
// away and have Bankai generate a fresh one: the old PR is closed, its branch
// deleted, and the ticket runs through Fix → CI → Deploy → Verify again.
function canRedoFix(t: Ticket): boolean {
  return t.githubPrNumber != null && t.status !== 'Done' && (t.githubPrState !== 'merged' || t.mergedFix === 'unconfirmed');
}

function prBadgeTitle(t: Ticket): string {
  const state = t.githubPrState === 'merged' ? ' (merged)' : t.githubPrState === 'closed' ? ' (closed)' : '';
  const lowConfidence = t.githubPrLowConfidence ? ' — low-confidence AI fix, review carefully before merging' : '';
  return `Open pull request #${t.githubPrNumber}${state}${lowConfidence}`;
}

function BranchIcon({ size }: { size: number }) {
  return (
    <svg className="tickets-branch-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="4" r="2" />
      <circle cx="18" cy="20" r="2" />
      <circle cx="6" cy="20" r="2" />
      <path d="M6 6v12" />
      <path d="M18 18v-2a4 4 0 0 0-4-4H10a4 4 0 0 1-4-4V6" />
    </svg>
  );
}

function isJenkinsBuildUrl(value: string | null): boolean {
  if (!value) return false;
  try { return /(?:\/job\/[^/]+)+\/\d+\/?$/.test(new URL(value).pathname); } catch { return false; }
}

function jenkinsJobUrlForBuild(value: string | null): string | undefined {
  if (!value || !isJenkinsBuildUrl(value)) return undefined;
  try {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/\d+\/?$/, '').replace(/\/$/, '');
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch { return undefined; }
}

function canRetryDeploymentFor(ticket: Ticket): boolean {
  return (['failed', 'cancelled'].includes(ticket.cdStatus)
    || (ticket.cdStatus === 'needs_review' && isJenkinsBuildUrl(ticket.cdRunUrl))
    || (ticket.cdStatus === 'passed' && ticket.cdVerificationStatus === 'needs_review'))
    && ticket.ciStatus === 'passed' && ticket.githubPrState === 'open';
}

function hasPipelineDetails(t: Ticket): boolean {
  return Boolean(t.ciStatus || t.cdStatus !== 'not_configured' || t.pipeline || t.githubPrError || t.githubBranchError);
}

export default function Tickets() {
  const { project } = useProject();
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fService, setFService] = useState('all');
  const [fSeverity, setFSeverity] = useState('all');
  const [view, setView] = useState<'kanban' | 'table'>('kanban');
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [retryingFixId, setRetryingFixId] = useState<string | null>(null);
  const [retryingPipelineId, setRetryingPipelineId] = useState<string | null>(null);
  const [retryingDeploymentId, setRetryingDeploymentId] = useState<string | null>(null);
  const [verificationProvider, setVerificationProvider] = useState<'none' | 'jenkins' | 'hosted_ci'>('none');

  useEffect(() => {
    if (!project) return;
    let active = true;
    void getVerificationSettings(project.id).then((settings) => {
      if (active) setVerificationProvider(settings.verification_provider);
    }).catch(() => { if (active) setVerificationProvider('none'); });
    return () => { active = false; };
  }, [project?.id]);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<TicketStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const editable = canEdit(project?.myRole);
  const hasActiveRemediation = tickets?.some(
    (ticket) => ticket.status === 'In Progress' && !ticket.githubPrNumber && !ticket.githubPrError,
  ) ?? false;

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    listTickets(project.id)
      .then(({ tickets: fetched }) => {
        if (!cancelled) setTickets(fetched);
      })
      .catch(() => {
        if (!cancelled) setError('Could not load tickets. Please try again.');
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await listTickets(project.id);
        if (!cancelled) setTickets(result.tickets);
      } catch { /* Keep the last known ticket state during a temporary outage. */ }
      finally { pending = false; }
    }, hasActiveRemediation ? 2_000 : 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [project?.id, hasActiveRemediation]);

  const services = useMemo(() => Array.from(new Set((tickets ?? []).map((t) => t.service))).sort(), [tickets]);

  const handleSync = async () => {
    if (!project) return;
    setSyncing(true);
    setSyncMessage(null);
    try {
      const { synced, failed, statusPulled, removed, reconciled, imported, prMerged, prClosed, prFailed } = await syncTicketsToJira(project.id);
      const parts = [
        synced > 0 && `${synced} created`,
        reconciled > 0 && `${reconciled} linked to existing Jira issue(s)`,
        imported > 0 && `${imported} imported from another project's Jira issue(s)`,
        statusPulled > 0 && `${statusPulled} status update(s) pulled`,
        removed > 0 && `${removed} removed (deleted in Jira)`,
        prMerged > 0 && `${prMerged} pull request(s) merged`,
        prClosed > 0 && `${prClosed} pull request(s) closed without merge`,
        prFailed > 0 && `${prFailed} merged pull request(s) could not be recorded`,
        failed > 0 && `${failed} failed`,
      ].filter(Boolean);
      setSyncMessage(parts.length > 0 ? parts.join(', ') : 'Everything is already up to date.');
      const { tickets: refreshed } = await listTickets(project.id);
      setTickets(refreshed);
    } catch (err) {
      setSyncMessage(err instanceof ApiError ? err.message : 'Could not sync tickets to Jira.');
    } finally {
      setSyncing(false);
    }
  };

  const handleRetryFix = async (ticketId: string) => {
    if (!project) return;
    setRetryingFixId(ticketId);
    try {
      await retryTicketFix(project.id, ticketId);
      const { tickets: refreshed } = await listTickets(project.id);
      setTickets(refreshed);
    } catch {
      // The ticket's githubPrError is the durable source of truth.
    } finally {
      setRetryingFixId(null);
    }
  };

  const handleRedoFix = async (t: Ticket) => {
    if (!project) return;
    const prNote = t.githubPrState === 'open' ? `close PR #${t.githubPrNumber}, ` : '';
    if (!window.confirm(`Redo the fix for ${t.key}? Bankai will ${prNote}delete its branch, write a new fix, open a new pull request and run the pipeline again.`)) return;
    setRetryingFixId(t.id);
    setStatusError(null);
    try {
      await retryTicketFix(project.id, t.id);
      const { tickets: refreshed } = await listTickets(project.id);
      setTickets(refreshed);
    } catch (reason) {
      setStatusError(reason instanceof ApiError ? reason.message : 'Could not redo the fix.');
    } finally {
      setRetryingFixId(null);
    }
  };

  const handleRetryJenkins = async (ticketId: string) => {
    if (!project) return;
    setRetryingPipelineId(ticketId);
    setStatusError(null);
    try {
      await retryJenkinsVerification(project.id, ticketId);
      const { tickets: refreshed } = await listTickets(project.id);
      setTickets(refreshed);
    } catch (reason) {
      setStatusError(reason instanceof ApiError ? reason.message : 'Could not queue the Jenkins verification retry.');
    } finally {
      setRetryingPipelineId(null);
    }
  };

  const handleCancelPipeline = async (ticketId: string) => {
    if (!project) return;
    try {
      const ticket = tickets?.find((item) => item.id === ticketId);
      if (ticket?.ciStatus === 'running' && ticket.ciRunUrl && window.bankaiDesktop) {
        await window.bankaiDesktop.cancelJenkinsJob(ticket.ciRunUrl);
        setStatusError('Jenkins stop requested. Bankai will update the run when Jenkins confirms it stopped.');
      } else {
        await cancelQueuedJenkinsPipeline(project.id, ticketId);
        setTickets((current) => current?.map((item) => item.id === ticketId ? { ...item, ciStatus: 'cancelled' } : item) ?? current);
      }
    } catch (reason) {
      setStatusError(reason instanceof ApiError ? reason.message : 'Could not cancel the queued Jenkins run.');
    }
  };

  const handleStopDeployment = async (ticketId: string) => {
    const ticket = tickets?.find((item) => item.id === ticketId);
    if (!ticket?.cdRunUrl || !window.bankaiDesktop) return;
    try {
      await window.bankaiDesktop.cancelJenkinsJob(ticket.cdRunUrl);
      setStatusError('Jenkins stop requested. Bankai will update deployment status when Jenkins confirms it stopped.');
    } catch (reason) {
      setStatusError(reason instanceof Error ? reason.message : 'Could not stop the Jenkins deployment.');
    }
  };

  const handleRetryJenkinsDeploymentVerification = async (ticketId: string) => {
    if (!project) return;
    const desktop = window.bankaiDesktop;
    const ticket = tickets?.find((item) => item.id === ticketId);
    if (!desktop || !ticket) return;
    setRetryingDeploymentId(ticketId);
    setStatusError(null);
    let retry: Awaited<ReturnType<typeof retryJenkinsDeploymentVerification>> | null = null;
    const deviceId = desktopPipelineId();
    try {
      retry = await retryJenkinsDeploymentVerification(project.id, ticketId, { deviceId });
      let artifact: string | null = null;
      for (let attempt = 0; attempt < 12 && !artifact; attempt += 1) {
        artifact = await desktop.getJenkinsArtifact(retry.buildUrl, 'bankai-verification.json');
        if (!artifact && attempt < 11) await new Promise((resolve) => window.setTimeout(resolve, 5000));
      }
      if (!artifact) throw new Error('Jenkins did not archive bankai-verification.json for the completed deployment build.');
      let report: { bankaiRunId?: string; observedArtifactDigest?: string; environment?: string; observedCommitSha?: string; deploymentOutcome?: 'passed' | 'failed'; deploymentCompletedAt?: string; checks?: Array<{ name: string; passed: boolean; detail?: string }> };
      try { report = JSON.parse(artifact); }
      catch { throw new Error('Jenkins archived an invalid bankai-verification.json report.'); }
      const checks = Array.isArray(report.checks) ? report.checks : [];
      const hasValidEvidence = report.bankaiRunId === retry.runId && report.environment?.toLowerCase() === retry.environment.toLowerCase()
        && report.observedCommitSha?.toLowerCase() === retry.commitSha.toLowerCase()
        && (report.deploymentOutcome === 'passed' || report.deploymentOutcome === 'failed')
        && checks.length > 0 && checks.every((check) => typeof check?.name === 'string' && typeof check.passed === 'boolean');
      if (!hasValidEvidence) {
        throw new Error('Jenkins report is missing the expected environment, deployed commit, outcome, or health checks.');
      }
      const state = report.deploymentOutcome === 'failed' || checks.some((check) => !check.passed) ? 'failed' : 'passed';
      await reportJenkinsDeploymentVerification(project.id, retry.runId, { deviceId, state,
        environment: report.environment!, buildUrl: retry.buildUrl, observedArtifactDigest: report.observedArtifactDigest, observedCommitSha: report.observedCommitSha,
        deploymentOutcome: report.deploymentOutcome, deploymentCompletedAt: report.deploymentCompletedAt, checks });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Bankai could not confirm the Jenkins verification report.';
      if (retry) {
        try {
          await reportJenkinsDeploymentVerification(project.id, retry.runId, { deviceId, state: 'needs_review',
            environment: retry.environment, buildUrl: retry.buildUrl, deploymentOutcome: 'passed', checks: [], verificationError: message });
        } catch (reportError) {
          setStatusError(reportError instanceof ApiError ? reportError.message : message);
        }
      } else {
        setStatusError(reason instanceof ApiError ? reason.message : message);
      }
    } finally {
      setRetryingDeploymentId(null);
      try {
        const { tickets: refreshed } = await listTickets(project.id);
        setTickets(refreshed);
      } catch { /* The normal ticket refresh will reconcile after a temporary API outage. */ }
    }
  };

  const handleRetryJenkinsDeployment = async (ticketId: string) => {
    if (!project) return;
    const desktop = window.bankaiDesktop;
    const ticket = tickets?.find((item) => item.id === ticketId);
    if (!desktop || !ticket) return;
    setRetryingDeploymentId(ticketId);
    setStatusError(null);
    let deploymentRetry: Awaited<ReturnType<typeof retryJenkinsDeployment>> | null = null;
    let unsubscribe: (() => void) | null = null;
    let deviceId = '';
    try {
      deviceId = desktopPipelineId();
      const verificationNeedsReview = ticket.cdStatus === 'passed' && ticket.cdVerificationStatus === 'needs_review';
      if (ticket.ciStatus !== 'passed' || ticket.githubPrState !== 'open'
        || (!['failed', 'cancelled', 'needs_review'].includes(ticket.cdStatus) && !verificationNeedsReview)) {
        throw new Error('Retry requires a passing CI result for an open PR and a failed, cancelled, or review-needed deployment.');
      }
      const { configuration } = await getJenkinsDeploymentSettings(project.id);
      const enabled = configuration?.enabled === true;
      const jobUrl = configuration?.jobUrl || '';
      if (!enabled || !jobUrl) throw new Error('Enable CD and select a Jenkins deployment job in CD settings before retrying.');
      if (ticket.cdStatus === 'needs_review' && !verificationNeedsReview) {
        if (!isJenkinsBuildUrl(ticket.cdRunUrl)) throw new Error('Bankai has no specific Jenkins build to reconcile. Review Jenkins before retrying.');
        const previousBuild = await desktop.resumeJenkinsJob(jenkinsJobUrlForBuild(ticket.cdRunUrl) ?? jobUrl, ticket.cdRunUrl);
        if (!previousBuild.buildUrl || !previousBuild.bankaiCommitSha) throw new Error('Jenkins could not confirm the recorded deployment build and its Bankai commit. Review Jenkins before retrying.');
        const previousState = previousBuild.state === 'success' ? 'passed' : previousBuild.state === 'aborted' ? 'cancelled' : previousBuild.state === 'failure' ? 'failed' : null;
        if (!previousState) throw new Error('The recorded Jenkins deployment is still running. Bankai will not start a duplicate.');
        const reconciliation = await reconcileJenkinsDeployment(project.id, ticketId, { deviceId, buildUrl: previousBuild.buildUrl,
          commitSha: previousBuild.bankaiCommitSha, state: previousState, buildNumber: previousBuild.number });
        if (!reconciliation.retryable) return;
      }
      const {repo} = await getGithubConnection(project.id);
      if (!repo) throw new Error('Reconnect the repository before retrying deployment.');
      const managed = await desktop.ensureVerificationExecutor(repo, configuration.environment);
      const targetJobUrl = managed.url;
      if (targetJobUrl.replace(/\/$/, '') !== jobUrl.replace(/\/$/, '')) throw new Error('Save the managed verification executor before retrying deployment.');
      if (verificationNeedsReview) {
        const verificationRetry = await retryJenkinsDeploymentVerification(project.id, ticketId, {deviceId});
        const verification = await desktop.getJenkinsDeploymentVerification(targetJobUrl, verificationRetry.buildUrl, verificationRetry.commitSha, verificationRetry.environment);
        const report = verification.report;
        if (!report || report.bankaiRunId !== verificationRetry.runId || report.expectedCommitSha !== verificationRetry.commitSha
          || report.expectedArtifactDigest !== ticket.pipeline?.history.find(run => run.runId === verificationRetry.runId)?.artifactDigest) {
          throw new Error('The deployment build has no matching verification report.');
        }
        await reportJenkinsDeploymentVerification(project.id, verificationRetry.runId, {deviceId, buildUrl: verificationRetry.buildUrl, environment: verificationRetry.environment,
          state: report.deploymentOutcome === 'failed' || report.checks.some(c => !c.passed) ? 'failed' : 'passed',
          observedArtifactDigest: report.observedArtifactDigest, observedCommitSha: report.observedCommitSha,
          deploymentOutcome: report.deploymentOutcome, deploymentCompletedAt: report.deploymentCompletedAt ?? undefined, checks: report.checks});
        return;
      }
      const parameterInfo = await desktop.getJenkinsJobParameters(targetJobUrl);
      if (!parameterInfo.supported) throw new Error(parameterInfo.reason ?? 'This Jenkins deployment job cannot be started safely.');
      const parameterNames = new Set(parameterInfo.parameters.map((parameter) => parameter.name));
      const requiredParameters = ['BANKAI_REPOSITORY', 'BANKAI_CONTAINER_PORT', 'BANKAI_CI_BUILD_URL', 'BANKAI_PULL_REQUEST', 'BANKAI_COMMIT_SHA', 'BANKAI_ARTIFACT_URI', 'BANKAI_ARTIFACT_DIGEST', 'BANKAI_RUN_ID', 'BANKAI_ENVIRONMENT'];
      const missingParameters = requiredParameters.filter((name) => !parameterNames.has(name));
      if (missingParameters.length) throw new Error(`The selected Jenkins job must accept these Bankai parameters: ${missingParameters.join(', ')}.`);

      const values = Object.fromEntries(Object.entries(configuration?.parameters ?? {})
        .filter(([name, value]) => parameterNames.has(name) && typeof value === 'string')) as Record<string, string>;
      if (parameterNames.has('BANKAI_PULL_REQUEST')) values.BANKAI_PULL_REQUEST = String(ticket.githubPrNumber);
      if (repo) values.BANKAI_REPOSITORY = repo;
      values.BANKAI_CONTAINER_PORT = String(configuration?.containerPort ?? 8080);
      const verifyDeployment = configuration?.verificationEnabled === true;
      const environment = verifyDeployment ? (configuration?.environment || 'staging').trim() : null;
      if (verifyDeployment && !environment) throw new Error('Enter a deployment environment in CD settings before retrying.');

      const retryRun = await retryJenkinsDeployment(project.id, ticketId, { deviceId, jobUrl, targetJobUrl, verificationEnvironment: environment });
      deploymentRetry = retryRun;
      values.BANKAI_CI_BUILD_URL = retryRun.ciBuildUrl;
      values.BANKAI_COMMIT_SHA = retryRun.commitSha;
      if (!retryRun.artifactDigest || !retryRun.artifactUri) throw new Error('The passing CI execution has no immutable deployable artifact. Rerun CI with bankai-artifact.json publishing enabled.');
      values.BANKAI_ARTIFACT_URI = retryRun.artifactUri;
      values.BANKAI_ARTIFACT_DIGEST = retryRun.artifactDigest;
      values.BANKAI_RUN_ID = retryRun.runId;
      values.BANKAI_ENVIRONMENT = environment ?? configuration?.environment ?? 'staging';
      const correlationId = crypto.randomUUID();
      unsubscribe = desktop.onJenkinsJobProgress((progress) => {
        if (progress.correlationId !== correlationId || progress.jobUrl !== retryRun.jobUrl || progress.state !== 'running' || !progress.buildUrl) return;
        void reportJenkinsDeployment(project.id, retryRun.runId, { deviceId, state: 'running', buildUrl: progress.buildUrl, buildNumber: progress.number })
          .catch(() => undefined);
      });

      const result = await desktop.runJenkinsJob(retryRun.jobUrl, values, correlationId);
      if (result.state !== 'success' || !result.buildUrl || !environment) {
        await reportJenkinsDeployment(project.id, retryRun.runId, {deviceId, state: result.state === 'aborted' ? 'cancelled' : 'failed', buildUrl: result.buildUrl});
        return;
      }
      const verification = await desktop.getJenkinsDeploymentVerification(targetJobUrl, result.buildUrl, retryRun.commitSha, environment);
      const report = verification.report;
      if (!report || report.bankaiRunId !== retryRun.runId) throw new Error('The deployment build has no matching verification report.');
      await reportJenkinsDeployment(project.id, retryRun.runId, {deviceId, state: report.deploymentOutcome,
        buildUrl: result.buildUrl, checkedOutCommitSha: report.rolloutCommitSha, observedArtifactDigest: report.rolloutArtifactDigest});
      await reportJenkinsDeploymentVerification(project.id, retryRun.runId, {deviceId, buildUrl: result.buildUrl, environment,
        state: report.deploymentOutcome === 'failed' || report.checks.some(c => !c.passed) ? 'failed' : 'passed',
        observedArtifactDigest: report.observedArtifactDigest, observedCommitSha: report.observedCommitSha,
        deploymentOutcome: report.deploymentOutcome, deploymentCompletedAt: report.deploymentCompletedAt ?? undefined, checks: report.checks});
    } catch (reason) {
      if (deploymentRetry && deviceId) {
        const message = reason instanceof Error ? reason.message : 'Bankai could not confirm the Jenkins deployment result.';
        await reportJenkinsDeployment(project.id, deploymentRetry.runId, { deviceId, state: 'needs_review', error: message }).catch(() => undefined);
      }
      setStatusError(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Could not retry the Jenkins deployment. Review Jenkins before trying again.');
    } finally {
      unsubscribe?.();
      setRetryingDeploymentId(null);
      try {
        const { tickets: refreshed } = await listTickets(project.id);
        setTickets(refreshed);
      } catch { /* The normal ticket refresh will reconcile after a temporary API outage. */ }
    }
  };

  // Native HTML5 drag-and-drop between Kanban columns — no dnd dependency.
  // Optimistically moves the card, then reconciles with the server's ticket
  // (or reverts on error, e.g. a 422 when trying to close a ticket that still
  // has an in-flight automated fix).
  const handleDropOnColumn = async (status: TicketStatus) => {
    const id = draggingId;
    setDragOverCol(null);
    setDraggingId(null);
    if (!id || !project || !editable) return;
    const moved = tickets?.find((t) => t.id === id);
    if (!moved || moved.status === status) return;

    const snapshot = tickets;
    setStatusError(null);
    setTickets((ts) => ts?.map((t) => (t.id === id ? { ...t, status } : t)) ?? ts);
    try {
      const { ticket } = await updateTicketStatus(project.id, id, status);
      setTickets((ts) => ts?.map((t) => (t.id === id ? ticket : t)) ?? ts);
    } catch (err) {
      setTickets(snapshot ?? null);
      setStatusError(err instanceof ApiError ? err.message : 'Could not update the ticket status.');
    }
  };

  const filtered = useMemo(
    () => (tickets ?? []).filter((t) => (fService === 'all' || t.service === fService) && (fSeverity === 'all' || t.severity === fSeverity)),
    [tickets, fService, fSeverity],
  );

  const columns = COLUMNS.map((c) => ({ ...c, cards: filtered.filter((t) => t.status === c.name) }));

  if (error) {
    return (
      <main className="ws-page">
        <WorkspaceBreadcrumb current="Tickets" />
        <div className="ws-divider" />
        <div className="ws-empty">
          <div className="ws-empty-title">{error}</div>
        </div>
      </main>
    );
  }


  function primaryAction(t: Ticket) {
    if (!editable) return undefined;
    if (canRetryFix(t)) return <button type="button" className="tcp-retry" onClick={() => void handleRetryFix(t.id)} disabled={retryingFixId === t.id}>{retryingFixId === t.id ? 'Retrying…' : 'Retry fix'}</button>;
    // Kido's loop owns the PR while it works; retrying by hand would race it.
    if (autoFixActive(t)) return undefined;
    if (verificationProvider === 'jenkins' && canRetryJenkinsVerification(t)) return <button type="button" className="tcp-retry" onClick={() => void handleRetryJenkins(t.id)} disabled={retryingPipelineId === t.id}>{retryingPipelineId === t.id ? 'Retrying…' : 'Retry CI'}</button>;
    if (verificationProvider === 'jenkins' && window.bankaiDesktop && canRetryDeploymentFor(t)) {
      const verificationOnly = t.cdStatus === 'passed' && t.cdVerificationStatus === 'needs_review';
      return <button type="button" className="tcp-retry" onClick={() => void (verificationOnly ? handleRetryJenkinsDeploymentVerification(t.id) : handleRetryJenkinsDeployment(t.id))} disabled={retryingDeploymentId === t.id}>{retryingDeploymentId === t.id ? 'Retrying…' : verificationOnly ? 'Retry verification' : 'Retry deploy'}</button>;
    }
    if (canRedoFix(t)) return redoFixButton(t);
    return undefined;
  }

  function redoFixButton(t: Ticket, quiet = false) {
    return <button type="button" className={`tcp-retry${quiet ? ' tcp-retry--quiet' : ''}`} onClick={(e) => { e.stopPropagation(); void handleRedoFix(t); }} disabled={retryingFixId === t.id}
      title={t.githubPrState === 'merged' ? 'Have Bankai write another fix' : 'Close the current pull request and have Bankai write a new fix'}>{retryingFixId === t.id ? 'Redoing…' : 'Redo fix'}</button>;
  }

  function detailActions(t: Ticket) {
    if (!editable) return undefined;
    const cancelCi = t.ciStatus === 'queued' || t.ciStatus === 'retrying' || (t.ciStatus === 'running' && Boolean(t.ciRunUrl && window.bankaiDesktop));
    const stopDeploy = t.cdStatus === 'running' && Boolean(window.bankaiDesktop) && isJenkinsBuildUrl(t.cdRunUrl);
    // When a CI/deploy retry owns the primary slot, keep Redo fix reachable here.
    const pipelineRetryIsPrimary = verificationProvider === 'jenkins'
      && (canRetryJenkinsVerification(t) || (Boolean(window.bankaiDesktop) && canRetryDeploymentFor(t)));
    const redo = canRedoFix(t) && pipelineRetryIsPrimary;
    if (!cancelCi && !stopDeploy && !redo) return undefined;
    return <>
      {redo && redoFixButton(t, true)}
      {cancelCi && <button type="button" className="tcp-retry tcp-retry--quiet" onClick={() => void handleCancelPipeline(t.id)}>{t.ciStatus === 'queued' ? 'Cancel queued run' : t.ciStatus === 'running' ? 'Stop CI run' : 'Cancel AI retry'}</button>}
      {stopDeploy && <button type="button" className="tcp-retry tcp-retry--quiet" onClick={() => void handleStopDeployment(t.id)}>Stop deployment</button>}
    </>;
  }

  return (
    <main className="ws-page">
      <WorkspaceBreadcrumb current="Tickets" />
      <div className="ws-divider" />
      <p className="ws-card-hint">Bankai prepares a remediation branch and pull request. Review the changes and merge the pull request manually in GitHub.</p>

      <div className="tickets-title-row">
        <div className="ws-header-eyebrow">
          {project?.jiraConnected ? `Synced to Jira · project ${project.jiraKey}` : 'Bankai-internal tickets · Jira sync not connected'}
        </div>
        <h2 className="ws-header-title">Tickets</h2>
      </div>

      <div className="tickets-toolbar">
        <div className="tickets-toolbar-left">
          <select className="ws-select" value={fService} onChange={(e) => setFService(e.target.value)}>
            <option value="all">All services</option>
            {services.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <select className="ws-select" value={fSeverity} onChange={(e) => setFSeverity(e.target.value)}>
            <option value="all">All severities</option>
            <option value="Critical">Critical</option>
            <option value="High">High</option>
            <option value="Medium">Medium</option>
            <option value="Low">Low</option>
          </select>
          <div className="ws-segmented">
            <button className={`ws-segmented-btn ${view === 'kanban' ? 'ws-segmented-btn--active' : ''}`} onClick={() => setView('kanban')}>Kanban</button>
            <button className={`ws-segmented-btn ${view === 'table' ? 'ws-segmented-btn--active' : ''}`} onClick={() => setView('table')}>Table</button>
          </div>
        </div>
        <div className="tickets-toolbar-right">
          {statusError && <span style={{ fontSize: 12, color: 'var(--color-error)' }}>{statusError}</span>}
          {syncMessage && <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{syncMessage}</span>}
          <button
            className={`ws-btn ${project?.jiraConnected && canEdit(project?.myRole) ? 'ws-btn-secondary' : 'ws-btn-disabled'}`}
            disabled={!project?.jiraConnected || !canEdit(project?.myRole) || syncing}
            onClick={handleSync}
            title={
              !canEdit(project?.myRole)
                ? 'Your role does not allow syncing tickets.'
                : !project?.jiraConnected
                  ? 'Connect Jira in Settings to start syncing tickets.'
                  : 'Checks every ticket against Jira and (re)creates any that are missing or were deleted.'
            }
            style={{ padding: '9px 18px', fontSize: 13, cursor: project?.jiraConnected && canEdit(project?.myRole) ? 'pointer' : 'not-allowed' }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 1.5v3h-3" /></svg>
            {syncing ? 'Syncing…' : 'Sync with Jira'}
          </button>
        </div>
      </div>

      {!tickets ? (
        <div className="page-subtitle">Loading tickets…</div>
      ) : tickets.length === 0 ? (
        <div className="ws-empty">
          <div className="ws-empty-title">No tickets yet</div>
          <div className="ws-empty-body">Accept findings in AI Triage and mark them for Jira to create tickets here.</div>
        </div>
      ) : (
        <>
          {view === 'kanban' && (
            <div className="tickets-board"><div className="tickets-kanban">
              {columns.map((col) => (
                <div
                  key={col.name}
                  className={`tickets-kanban-col${dragOverCol === col.name ? ' tickets-kanban-col--dragover' : ''}`}
                  onDragOver={(e) => {
                    if (!draggingId || !editable) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverCol !== col.name) setDragOverCol(col.name);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    void handleDropOnColumn(col.name);
                  }}
                >
                  <div className="tickets-kanban-col-header">
                    <span className="ws-dot" style={{ background: col.dot }} />
                    <span className="tickets-kanban-col-name">{col.name}</span>
                    <span className="tickets-kanban-col-count">{col.cards.length}</span>
                  </div>
                  <div className="tickets-kanban-cards">
                    {col.cards.map((t) => (
                      <div
                        key={t.id}
                        className={`tickets-kanban-card${draggingId === t.id ? ' tickets-kanban-card--dragging' : ''}`}
                        draggable={editable}
                        onDragStart={(e) => {
                          setDraggingId(t.id);
                          e.dataTransfer.effectAllowed = 'move';
                          // Required for Firefox to actually start the drag.
                          e.dataTransfer.setData('text/plain', t.id);
                        }}
                        onDragEnd={() => {
                          setDraggingId(null);
                          setDragOverCol(null);
                        }}
                        title={editable ? 'Drag to change status' : undefined}
                      >
                        <div className="tickets-kanban-card-top">
                          <span className="ws-mono tickets-kanban-card-key">{t.jiraIssueKey ?? t.key}</span>
                          <span className={sevBadgeClass(t.severity)} style={{ padding: '2.5px 9px', fontSize: 10.5 }}>{t.severity}</span>
                        </div>
                        <MarkdownText className="tickets-kanban-card-title">{t.title}</MarkdownText>
                        <PipelineRail ticket={t} />
                        <PipelineHeadline ticket={t} action={primaryAction(t)} />
                        <div className="tickets-kanban-card-meta">
                          {t.service}
                          {t.findingExternalId && (
                            <>
                              {' · '}
                              <Link to={`/workspace/${project?.id}/triage`} className="tickets-kanban-card-cvit">
                                {t.findingExternalId}
                              </Link>
                            </>
                          )}
                        </div>
                        <div className="tickets-card-foot">
                          <div className="tickets-kanban-card-actions">
                            {t.jiraIssueUrl ? (
                              <a
                                href={t.jiraIssueUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="ws-icon-btn ws-icon-btn--jira"
                                title={`Open ${t.jiraIssueKey ?? t.key} in Jira`}
                              >
                                <JiraIcon size={13} />
                              </a>
                            ) : null}
                            {t.jiraSyncError ? (
                              <span className="ws-icon-btn ws-icon-btn--warn" title={t.jiraSyncError}>!</span>
                            ) : null}

                            {t.githubPrUrl ? (
                              <a
                                href={t.githubPrUrl}
                                target="_blank"
                                rel="noreferrer"
                                className={`ws-icon-btn ws-icon-btn--github ws-icon-btn--label${t.githubPrLowConfidence ? ' ws-icon-btn--low-confidence' : ''}`}
                                title={prBadgeTitle(t)}
                              >
                                <GithubIcon size={14} />
                                <span>#{t.githubPrNumber}</span>
                              </a>
                            ) : t.githubBranchUrl ? (
                              <a
                                href={t.githubBranchUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="ws-icon-btn ws-icon-btn--github ws-icon-btn--branch"
                                title={`Open remediation branch ${t.githubBranchName}`}
                              >
                                <BranchIcon size={14} />
                              </a>
                            ) : null}

                          </div>
                          <span className="tickets-kanban-card-due" style={{ color: t.overdue ? 'var(--color-error)' : 'var(--color-text-muted)' }}>
                            {t.overdue ? 'Overdue · ' : 'Due '}{formatDue(t.dueDate)}
                          </span>
                        </div>
                        {hasPipelineDetails(t) && <details className="tickets-card-details" onDragStart={(e) => e.stopPropagation()}>
                          <summary>Pipeline details</summary>
                          <div className="tickets-card-details-body">
                            <PipelineDetails ticket={t} projectId={project?.id ?? ''} actions={detailActions(t)} />
                          </div>
                        </details>}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div></div>
          )}

          {view === 'table' && (
            <section className="ws-table tickets-table">
              <div className="ws-table-head tickets-grid">
                <span>Key</span><span>Finding</span><span>Severity</span><span>Pipeline</span><span>Status</span><span className="ws-col-right">SLA due</span><span>Links</span><span aria-hidden="true" />
              </div>
              {filtered.map((t) => {
                const sc = statusColor(t.status);
                const expanded = expandedId === t.id;
                const detailsId = `ticket-details-${t.id}`;
                return (
                  <div key={t.id} className={`tickets-table-item${expanded ? ' tickets-table-item--open' : ''}`}>
                  <div className="ws-table-row tickets-grid">
                    <span className="ws-mono tickets-table-key">{t.jiraIssueKey ?? t.key}</span>
                    <span className="tickets-table-title">
                      <MarkdownText className="tickets-table-title-markdown" title={t.title}>{t.title}</MarkdownText>
                      <span className="tickets-table-sub">
                        {t.service}
                        {t.findingExternalId && <> · <span className="tcp-mono" title={t.findingExternalId}>{t.findingExternalId}</span></>}
                      </span>
                    </span>
                    <span className="tickets-table-severity"><span className={sevBadgeClass(t.severity)}>{t.severity}</span></span>
                    <span className="tickets-table-pipeline">
                      <PipelineRail ticket={t} />
                      <PipelineHeadline ticket={t} action={primaryAction(t)} compact />
                    </span>
                    <span className="tickets-table-status"><span className="ws-dot-status" style={{ color: sc.color }}><span className="ws-dot" style={{ background: sc.dot }} />{t.status}</span></span>
                    <span className="ws-col-right tickets-table-due" style={{ color: t.overdue ? 'var(--color-error)' : 'var(--color-text-muted)' }}>
                      {t.overdue ? 'Overdue · ' : 'Due '}{formatDue(t.dueDate)}
                    </span>
                    <span className="tickets-table-actions">
                        {t.jiraIssueUrl ? (
                          <a
                            href={t.jiraIssueUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ws-icon-btn ws-icon-btn--jira ws-icon-btn--sm"
                            title={`Open ${t.jiraIssueKey ?? t.key} in Jira`}
                          >
                            <JiraIcon size={11} />
                          </a>
                        ) : null}
                        {t.jiraSyncError ? (
                          <span className="ws-icon-btn ws-icon-btn--warn ws-icon-btn--sm" title={t.jiraSyncError}>!</span>
                        ) : null}

                        {t.githubPrUrl ? (
                          <a
                            href={t.githubPrUrl}
                            target="_blank"
                            rel="noreferrer"
                            className={`ws-icon-btn ws-icon-btn--github ws-icon-btn--sm ws-icon-btn--label${t.githubPrLowConfidence ? ' ws-icon-btn--low-confidence' : ''}`}
                            title={prBadgeTitle(t)}
                          >
                            <GithubIcon size={11} />
                            <span>#{t.githubPrNumber}</span>
                          </a>
                        ) : t.githubBranchUrl ? (
                          <a
                            href={t.githubBranchUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ws-icon-btn ws-icon-btn--branch ws-icon-btn--sm"
                            title={`Open remediation branch ${t.githubBranchName}`}
                          >
                            <BranchIcon size={11} />
                          </a>
                        ) : null}

                    </span>
                    <span className="tickets-table-expand-cell">
                      {hasPipelineDetails(t) && <button type="button" className="tickets-table-expand" aria-expanded={expanded} aria-controls={detailsId}
                        aria-label={expanded ? 'Hide pipeline details' : 'Show pipeline details'} title={expanded ? 'Hide pipeline details' : 'Show pipeline details'}
                        onClick={() => setExpandedId(expanded ? null : t.id)}>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
                      </button>}
                    </span>
                  </div>
                  {expanded && <div className="tickets-table-panel" id={detailsId}>
                    <PipelineDetails ticket={t} projectId={project?.id ?? ''} actions={detailActions(t)} wide />
                  </div>}
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}
    </main>
  );
}
