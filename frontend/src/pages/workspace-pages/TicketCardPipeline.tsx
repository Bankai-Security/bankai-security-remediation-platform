import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Ticket } from '../../lib/api';
import { isLimitedVerification, ticketHeadline, ticketStages, type Headline } from '../../lib/ticket-stages';

const STATE_WORDS: Record<string, string> = { done: 'done', active: 'in progress', error: 'failed', review: 'needs review', idle: 'not started', off: 'not set up' };

/** Fix → CI → Deploy → Verify, one segment each, so the card shows where the remediation stands at a glance. */
export function PipelineRail({ ticket }: { ticket: Ticket }) {
  const stages = ticketStages(ticket);
  return (
    <ol className="tcp-rail" aria-label="Remediation stages">
      {stages.map((stage) => (
        <li key={stage.key} className={`tcp-stage tcp-stage--${stage.state}`} aria-label={`${stage.label}: ${STATE_WORDS[stage.state]}`}>
          <span className="tcp-bar" aria-hidden="true" />
          <span className="tcp-stage-label" aria-hidden="true" title={stage.label}>{stage.label}</span>
        </li>
      ))}
    </ol>
  );
}

function HeadlineIcon({ tone }: { tone: Headline['tone'] }) {
  if (tone === 'done') return <svg className="tcp-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8.2 3.1 3.1L13 4.5" /></svg>;
  if (tone === 'error') return <svg className="tcp-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>;
  if (tone === 'review') return <svg className="tcp-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 14 13H2L8 2.5Z" /><path d="M8 6v3.2m0 1.8h.01" /></svg>;
  if (tone === 'active') return <span className="tcp-pulse" aria-hidden="true" />;
  return <span className="tcp-dot" aria-hidden="true" />;
}

/** The card's single status sentence, with the one action that moves it forward. */
export function PipelineHeadline({ ticket, action, compact = false }: { ticket: Ticket; action?: ReactNode; compact?: boolean }) {
  const headline = ticketHeadline(ticket);
  const sha = ticket.pipeline?.commitSha?.slice(0, 7);
  const facts = [ticket.cdVerificationStatus === 'passed' ? ticket.cdVerificationEnvironment : null, sha].filter(Boolean).join(' · ');
  return (
    <div className={`tcp-headline tcp-headline--${headline.tone}`} role="status">
      <div className="tcp-headline-row">
        <HeadlineIcon tone={headline.tone} />
        <span className="tcp-headline-text">{headline.text}</span>
        {action && compact && <span className="tcp-headline-action">{action}</span>}
      </div>
      {!compact && headline.tone === 'active' && !ticket.githubPrNumber && (
        <p className="tcp-headline-detail">Bankai is writing the change and will open a pull request for you to review.</p>
      )}
      {headline.detail && <p className="tcp-headline-detail tcp-headline-detail--clamp" title={headline.detail}>{headline.detail}</p>}
      {facts && headline.tone === 'done' && <p className="tcp-headline-facts tcp-mono">{facts}</p>}
      {action && !compact && <div className="tcp-headline-foot">{action}</div>}
    </div>
  );
}

const STATUS_WORDS: Record<string, string> = {
  passed: 'Passed', failed: 'Failed', needs_review: 'Needs review', cancelled: 'Cancelled', queued: 'Queued', running: 'Running',
  retrying: 'AI retrying', pending_setup: 'Setup pending', not_configured: 'Not set up', published: 'Published', pending: 'Pending',
};
const tone = (status: string | null | undefined) => status === 'passed' || status === 'published' ? 'done'
  : status === 'failed' || status === 'cancelled' ? 'error' : status === 'needs_review' ? 'review'
    : status === 'queued' || status === 'running' || status === 'retrying' ? 'active' : 'idle';

const word = (status: string | null) => status ? (STATUS_WORDS[status] ?? status).toLowerCase() : '—';

function StatusValue({ status, href, fallback = 'Not started' }: { status: string | null | undefined; href?: string | null; fallback?: string }) {
  const text = status ? STATUS_WORDS[status] ?? status : fallback;
  return <span className={`tcp-value tcp-value--${tone(status)}`}>
    <span className="tcp-value-dot" aria-hidden="true" />
    {href ? <a href={href} target="_blank" rel="noreferrer">{text}<span aria-hidden="true"> ↗</span></a> : text}
  </span>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

/** The full pipeline record, laid out as label/value rows instead of stacked status blocks. */
export function PipelineDetails({ ticket, projectId, actions, wide = false }: { ticket: Ticket; projectId: string; actions?: ReactNode; wide?: boolean }) {
  const p = ticket.pipeline;
  const deployOn = ticket.cdStatus !== 'not_configured' || Boolean(p?.deploymentConfigured);
  const current = p?.history.find((run) => !run.superseded);
  const older = p?.history.filter((run) => run.superseded) ?? [];
  const problems = [
    ticket.githubPrError ?? ticket.githubBranchError,
    ticket.ciError, ticket.cdError, ticket.cdVerificationError,
  ].filter((m): m is string => Boolean(m));
  const setupProblem = ['failed', 'needs_review', 'cancelled'].includes(ticket.cdStatus);
  return (
    <div className={`tcp-details${wide ? ' tcp-details--wide' : ''}`}>
      <dl className="tcp-rows">
        <Row label="CI"><StatusValue status={ticket.ciStatus} href={ticket.ciRunUrl} /></Row>
        {deployOn && <Row label="Deployment"><StatusValue status={ticket.cdStatus === 'not_configured' ? null : ticket.cdStatus} href={ticket.cdRunUrl} fallback="Waiting" /></Row>}
        {deployOn && <Row label="Verification">
          <StatusValue status={ticket.cdVerificationStatus === 'not_configured' ? null : ticket.cdVerificationStatus} fallback="Waiting" />
          {isLimitedVerification(ticket) && <span className="tcp-env">limited</span>}
          {ticket.cdVerificationEnvironment && <span className="tcp-env tcp-mono">{ticket.cdVerificationEnvironment}</span>}
        </Row>}
        {ticket.cdTargetUrl && <Row label="Target"><a className="tcp-link" href={ticket.cdTargetUrl} target="_blank" rel="noreferrer">Open target ↗</a></Row>}
      </dl>

      {(p?.commitSha || current?.artifactDigest || p?.vulnerabilityRecheck) && <dl className="tcp-rows">
        {p?.commitSha && <Row label="Commit"><span className="tcp-mono" title={p.commitSha}>{p.commitSha.slice(0, 12)}</span></Row>}
        {current?.artifactDigest && <Row label="Image"><span className="tcp-mono tcp-truncate" title={current.artifactDigest}>{current.artifactDigest.slice(0, 19)}</span></Row>}
        {p?.vulnerabilityRecheck && <Row label="Re-check"><StatusValue status={p.vulnerabilityRecheck === 'untested' ? null : p.vulnerabilityRecheck} fallback="Untested" /></Row>}
      </dl>}

      {p && p.evidence.length > 0 && <div className="tcp-block">
        <span className="tcp-block-label">Evidence</span>
        <div className="tcp-chips">
          {p.evidence.map((item) => {
            const name = item.destination === 'github' ? 'GitHub' : item.destination === 'jira' ? 'Jira' : item.destination;
            const body = <><span className={`tcp-value-dot tcp-value--${tone(item.status)}`} aria-hidden="true" />{name}{item.status !== 'published' && ` · ${STATUS_WORDS[item.status] ?? item.status}`}</>;
            return item.url
              ? <a key={item.destination} className="tcp-chip" href={item.url} target="_blank" rel="noreferrer" title={item.error ?? `${name} evidence ${item.status}`}>{body}</a>
              : <span key={item.destination} className="tcp-chip" title={item.error ?? undefined}>{body}</span>;
          })}
        </div>
      </div>}

      {(p?.nextAction || problems.length > 0) && <div className="tcp-block">
        {p?.nextAction && <p className="tcp-note">{p.nextAction}</p>}
        {problems.map((message, i) => <p key={i} className="tcp-problem">{message}</p>)}
        {setupProblem && <Link className="tcp-link" to={`/workspace/${projectId}/jenkins`}>Review Jenkins setup</Link>}
      </div>}

      {actions && <div className="tcp-actions">{actions}</div>}

      {older.length > 0 && <details className="tcp-history">
        <summary>Earlier runs ({older.length})</summary>
        <ul>
          {older.map((run) => <li key={run.runId}>
            <span className="tcp-mono">{run.commitSha?.slice(0, 7) ?? '—'}</span>
            <span>CI {word(run.ci)} · Deploy {word(run.deployment)} · Verify {word(run.verification)}</span>
            {run.buildUrl && <a className="tcp-link" href={run.buildUrl} target="_blank" rel="noreferrer">Build ↗</a>}
          </li>)}
        </ul>
      </details>}
    </div>
  );
}
