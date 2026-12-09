import type { ReactNode } from 'react';
import type { Ticket } from '../../lib/api';
import { ticketHeadline, ticketStages, type Headline } from '../../lib/ticket-stages';

const STATE_WORDS: Record<string, string> = { done: 'done', active: 'in progress', error: 'failed', review: 'needs review', idle: 'not started', off: 'not set up' };

/** Fix → CI → Deploy → Verify, one segment each, so the card shows where the remediation stands at a glance. */
export function PipelineRail({ ticket }: { ticket: Ticket }) {
  const stages = ticketStages(ticket);
  return (
    <ol className="tcp-rail" aria-label="Remediation stages">
      {stages.map((stage) => (
        <li key={stage.key} className={`tcp-stage tcp-stage--${stage.state}`} aria-label={`${stage.label}: ${STATE_WORDS[stage.state]}`}>
          <span className="tcp-bar" aria-hidden="true" />
          <span className="tcp-stage-label" aria-hidden="true">{stage.label}</span>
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
export function PipelineHeadline({ ticket, action }: { ticket: Ticket; action?: ReactNode }) {
  const headline = ticketHeadline(ticket);
  const sha = ticket.pipeline?.commitSha?.slice(0, 7);
  const facts = [ticket.cdVerificationStatus === 'passed' ? ticket.cdVerificationEnvironment : null, sha].filter(Boolean).join(' · ');
  return (
    <div className={`tcp-headline tcp-headline--${headline.tone}`} role="status">
      <div className="tcp-headline-row">
        <HeadlineIcon tone={headline.tone} />
        <span className="tcp-headline-text">{headline.text}</span>
        {action && <span className="tcp-headline-action">{action}</span>}
      </div>
      {headline.tone === 'active' && !ticket.githubPrNumber && (
        <p className="tcp-headline-detail">Bankai is writing the change and will open a pull request for you to review.</p>
      )}
      {headline.detail && <p className="tcp-headline-detail tcp-headline-detail--clamp" title={headline.detail}>{headline.detail}</p>}
      {facts && headline.tone === 'done' && <p className="tcp-headline-facts ws-mono">{facts}</p>}
    </div>
  );
}
