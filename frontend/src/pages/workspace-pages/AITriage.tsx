import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import MarkdownText from '../../components/MarkdownText';
import StaticFindings from '../../components/triage/StaticFindings';
import DynamicFindings from '../../components/triage/DynamicFindings';
import {
  BUCKETS, canReopenTicket, displayFindingTitle, findingIsResolved, findingKind, hiddenFromActiveTriage, isReplaced, LINK_LABEL, liveProblems, sevBadgeClass, slaColor, type FindingKind,
} from '../../components/triage/finding-rules';
import {
  ApiError,
  createTickets,
  listFindings,
  reassignFindingBucket,
  reassignFindingService,
  reopenTicket,
  type Bucket,
  type Finding,
  type LiveTest,
  type Severity,
} from '../../lib/api';
import { canEdit } from '../../lib/roles';
import { Link, useSearchParams } from 'react-router-dom';
import { useProject } from '../../lib/project-context';
import './AITriage.css';

function suggestedPriority(sev: Severity): string {
  if (sev === 'Critical') return 'P1 — fix this sprint';
  if (sev === 'High') return 'P2 — next sprint';
  if (sev === 'Medium') return 'P3 — backlog';
  return 'P4 — routine';
}

const KINDS: { key: FindingKind; label: string }[] = [
  { key: 'static', label: 'Static' },
  { key: 'dynamic', label: 'Dynamic' },
];

/** A repository scan cannot see a dynamic finding, so missing from one says nothing about it. */
function readFindings(rows: Finding[]): Finding[] {
  return rows.map((row) => (row.notDetectedInLatestScan && findingKind(row) === 'dynamic' ? { ...row, notDetectedInLatestScan: false } : row));
}

export default function AITriage() {
  const { project } = useProject();
  const [findings, setFindings] = useState<Finding[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [params, setParams] = useSearchParams();
  const kind: FindingKind = params.get('type') === 'dynamic' ? 'dynamic' : 'static';
  const [openId, setOpenId] = useState<string | null>(null);
  // Undefined while it is not known, so that no number is shown for it.
  const [liveResult, setLiveResult] = useState<LiveTest | null | undefined>(undefined);
  const [reassigning, setReassigning] = useState(false);
  const [reassigningService, setReassigningService] = useState(false);
  const [customServiceMode, setCustomServiceMode] = useState(false);
  const [customService, setCustomService] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    listFindings(project.id)
      .then(({ findings: fetched }) => {
        if (!cancelled) setFindings(readFindings(fetched));
      })
      .catch(() => {
        if (!cancelled) setLoadError('Could not load findings. Please try again.');
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  const byKind = useMemo(() => {
    const groups: Record<FindingKind, Finding[]> = { static: [], dynamic: [] };
    for (const row of findings ?? []) groups[findingKind(row)].push(row);
    return groups;
  }, [findings]);

  // The project's own declared services (set up in New Project / Settings).
  // The filters list whatever values the findings already have instead.
  const projectServices = project?.services ?? [];

  const openRow = (findings ?? []).find((r) => r.id === openId) ?? null;
  const openLinked = (id: string) => ((findings ?? []).some((row) => row.id === id) ? () => openFinding(id) : null);
  const seenLive = openRow ? liveProblems(liveResult).flatMap((problem) => (problem.match?.links ?? []).filter((link) => link.findingId === openRow.id).map((link) => ({ problem, link }))) : [];

  const showKind = (next: FindingKind) => {
    setOpenId(null);
    setParams((prev) => {
      const query = new URLSearchParams(prev);
      if (next === 'dynamic') query.set('type', next);
      else query.delete('type');
      return query;
    }, { replace: true });
  };

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next: FindingKind = kind === 'static' ? 'dynamic' : 'static';
    showKind(next);
    document.getElementById(`triage-tab-${next}`)?.focus();
  };

  const openFinding = (id: string) => {
    setOpenId(id);
    setReassigning(false);
    setReassigningService(false);
    setCustomServiceMode(false);
    setCustomService('');
  };

  const updateLocalFinding = (updated: Finding) => {
    setFindings((prev) => (prev ? readFindings(prev.map((f) => (f.id === updated.id ? updated : f))) : prev));
  };

  const handleReassign = async (bucket: Bucket) => {
    if (!project || !openRow || openRow.ticketKey) return;
    setBusy(true);
    setActionError(null);
    try {
      const { finding } = await reassignFindingBucket(project.id, openRow.id, bucket);
      updateLocalFinding(finding);
      setReassigning(false);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not reassign this finding.');
    } finally {
      setBusy(false);
    }
  };

  const handleReassignService = async (service: string) => {
    if (!project || !openRow || openRow.ticketKey || !service.trim()) return;
    setBusy(true);
    setActionError(null);
    try {
      const { finding } = await reassignFindingService(project.id, openRow.id, service.trim());
      updateLocalFinding(finding);
      setReassigningService(false);
      setCustomServiceMode(false);
      setCustomService('');
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not reassign this finding.');
    } finally {
      setBusy(false);
    }
  };

  const handleMarkForJira = async (findingIds: string[]): Promise<boolean> => {
    if (!project) return false;
    // Ticketed findings must go through their existing ticket. A completed
    // ticket has an explicit Reopen action; it must never be reassigned here.
    const eligibleIds = findingIds.filter((id) => {
      const row = findings?.find((f) => f.id === id);
      if (!row) return true;
      return !row.ticketKey;
    });
    if (eligibleIds.length === 0) {
      setActionError('Every selected finding is already assigned to a ticket. Reopen a completed ticket from its finding row if the issue has returned.');
      return false;
    }

    setBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const result = await createTickets(project.id, eligibleIds);
      const { findings: refreshed } = await listFindings(project.id);
      setFindings(readFindings(refreshed));
      const count = result.queued.length;
      setActionSuccess(`${count} ${count === 1 ? 'ticket' : 'tickets'} queued. Bankai is opening a remediation branch and pull request for each one, ready for your review.`);
      if (result.failed.length > 0) {
        setActionError(`${result.failed.length} ticket(s) could not enter the queue. Open Tickets to see the stored error and retry.`);
      }
      return true;
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not create tickets for the selected findings.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleReopenTicket = async () => {
    if (!project || !openRow?.ticketId) return;
    setBusy(true);
    setActionError(null);
    try {
      await reopenTicket(project.id, openRow.ticketId);
      const { findings: refreshed } = await listFindings(project.id);
      setFindings(readFindings(refreshed));
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not reopen this ticket.');
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <main className="ws-page">
        <WorkspaceBreadcrumb current="AI Triage" />
        <div className="ws-divider" />
        <div className="ws-empty">
          <div className="ws-empty-title">{loadError}</div>
        </div>
      </main>
    );
  }

  return (
    <main className="ws-page">
      <WorkspaceBreadcrumb current="AI Triage" />
      <div className="ws-divider" />

      <div className="ws-header-row">
        <div>
          <div className="ws-header-eyebrow">{findings ? `${findings.filter((row) => !hiddenFromActiveTriage(row)).length} active findings` : 'Loading…'}</div>
          <h2 className="ws-header-title">Review AI decisions</h2>
        </div>
        <div className="ws-segmented" role="tablist" aria-label="Kind of finding">
          {KINDS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`triage-tab-${key}`}
              aria-controls={`triage-panel-${key}`}
              aria-selected={kind === key}
              tabIndex={kind === key ? 0 : -1}
              className={`ws-segmented-btn ${kind === key ? 'ws-segmented-btn--active' : ''}`}
              onClick={() => showKind(key)}
              onKeyDown={handleTabKey}
            >
              {label}{' '}
              {findings && (key === 'static' || liveResult !== undefined) && <span className="triage-tab-count">{byKind[key].filter((row) => !hiddenFromActiveTriage(row)).length + (key === 'dynamic' ? liveProblems(liveResult).length : 0)}</span>}
            </button>
          ))}
        </div>
      </div>

      {actionError && (
        <div className="triage-action-notice is-error" role="alert">
          <span className="triage-action-notice-icon" aria-hidden="true">!</span>
          <div className="triage-action-notice-content">
            <div className="triage-action-notice-label">COULD NOT ASSIGN</div>
            <p className="triage-action-notice-text">{actionError}</p>
          </div>
          <button type="button" className="triage-action-notice-close" aria-label="Dismiss" onClick={() => setActionError(null)}>×</button>
        </div>
      )}
      {actionSuccess && (
        <div className="triage-action-notice is-success" role="status">
          <span className="triage-action-notice-icon" aria-hidden="true">✓</span>
          <div className="triage-action-notice-content">
            <div className="triage-action-notice-label">SENT TO REMEDIATION</div>
            <p className="triage-action-notice-text">{actionSuccess}</p>
          </div>
          <Link className="triage-action-notice-link" to="../tickets">View tickets</Link>
          <button type="button" className="triage-action-notice-close" aria-label="Dismiss" onClick={() => setActionSuccess(null)}>×</button>
        </div>
      )}

      {!findings ? (
        <div className="page-subtitle">Loading findings…</div>
      ) : (
        KINDS.map(({ key }) => {
          const props = { findings: byKind[key], openId, editable: canEdit(project?.myRole), busy, onOpen: openFinding, onAssign: handleMarkForJira };
          return (
            <section key={key} role="tabpanel" id={`triage-panel-${key}`} aria-labelledby={`triage-tab-${key}`} hidden={kind !== key}>
              {key === 'static' ? <StaticFindings {...props} projectId={project?.id} /> : <DynamicFindings {...props} projectId={project?.id} role={project?.myRole} onLiveResult={setLiveResult} openFinding={openLinked} />}
            </section>
          );
        })
      )}

      {openRow && (
        <>
          <div className="triage-drawer-backdrop" onClick={() => setOpenId(null)} />
          <div className="triage-drawer">
            <div className="triage-drawer-header">
              <div className="triage-drawer-header-content">
                <div className="triage-drawer-tags">
                  <span className="triage-drawer-id" title={openRow.externalId ?? openRow.id.slice(0, 8)}>{openRow.externalId ?? openRow.id.slice(0, 8)}</span>
                  <span className={sevBadgeClass(openRow.severity)} style={{ padding: '3px 9px', fontSize: 10.5 }}>{openRow.severity}</span>
                  <span className={`ws-badge ${openRow.source === 'github_ai' ? 'ws-badge--pill-blue' : 'ws-badge--pill-neutral'}`}>
                    {openRow.source === 'github_ai' ? 'GitHub AI' : openRow.source === 'jira_import' ? 'Jira Import' : 'CSV'}
                  </span>
                  <span className="ws-badge ws-badge--pill-neutral">{findingKind(openRow) === 'dynamic' ? 'Dynamic' : 'Static'}</span>
                  <span className="ws-dot-status" style={{ color: slaColor(openRow.sla).color, fontSize: 11.5 }}>
                    <span className="ws-dot" style={{ width: 6, height: 6, background: slaColor(openRow.sla).dot }} />{openRow.sla}
                  </span>
                </div>
                <div className="triage-drawer-title" title={openRow.title}>{displayFindingTitle(openRow.title)}</div>
                <div className="triage-drawer-meta">
                  {openRow.service} · first seen {new Date(openRow.firstSeen).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </div>
              </div>
              <button className="triage-drawer-close" onClick={() => setOpenId(null)}>✕</button>
            </div>

            <div className="triage-drawer-body">
              <div>
                <div className="triage-drawer-label">FINDING</div>
                <div className="triage-drawer-desc">{openRow.description || 'No description provided in this scan.'}</div>
              </div>
              {openRow.evidence && (
                <div>
                  <div className="triage-drawer-label">EVIDENCE</div>
                  <div className="triage-drawer-evidence">{openRow.evidence}</div>
                </div>
              )}
              {seenLive.length > 0 && (
                <div>
                  <div className="triage-drawer-label">SEEN IN THE RUNNING APP</div>
                  <ul className="triage-drawer-live">
                    {seenLive.map(({ problem, link }) => (
                      <li key={problem.fingerprint}>
                        <strong>{problem.title}</strong> <code>{problem.method} {problem.path}</code>
                        <span>{LINK_LABEL[link.confidence]}. {link.why}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="triage-drawer-live-note">From the live test of commit {liveResult!.commitSha.slice(0, 7)}. The link is Bankai’s estimate and changes nothing about this finding.</p>
                </div>
              )}
              {openRow.notDetectedInLatestScan && (
                <div role="status" className="triage-scan-notice">
                  <span className="triage-scan-notice-icon" aria-hidden="true">i</span>
                  <div className="triage-scan-notice-content">
                    <div className="triage-scan-notice-label">SCAN STATUS</div>
                  <p className="triage-scan-notice-text">This finding was not detected in the latest completed repository scan. Confirm the remediation before treating the finding as resolved.</p>
                  </div>
                </div>
              )}
              {openRow.remediationGuidance && (
                <div>
                  <div className="triage-drawer-label">REMEDIATION GUIDANCE</div>
                  <MarkdownText className="triage-drawer-desc">{openRow.remediationGuidance}</MarkdownText>
                  {openRow.source === 'github_ai' && openRow.sourceUrl && (
                    <a href={openRow.sourceUrl} target="_blank" rel="noreferrer" className="ws-btn ws-btn-outline-blue" style={{ marginTop: 10, display: 'inline-flex' }}>
                      View file on GitHub{openRow.lineStart ? ` (line ${openRow.lineStart}${openRow.lineEnd && openRow.lineEnd !== openRow.lineStart ? `–${openRow.lineEnd}` : ''})` : ''}
                    </a>
                  )}
                </div>
              )}
              <div>
                <div className="triage-drawer-label">TRIAGE RATIONALE</div>
                <div className="triage-drawer-rationale">{openRow.rationale}</div>
              </div>
              <div className="triage-drawer-meta-grid">
                <div className="triage-drawer-meta-tile">
                  <div className="triage-drawer-meta-tile-label">AI bucket</div>
                  <div className="triage-drawer-meta-tile-value">{isReplaced(openRow) ? 'Replaced by newer rules' : openRow.bucket}</div>
                </div>
                <div className="triage-drawer-meta-tile">
                  <div className="triage-drawer-meta-tile-label">Suggested priority</div>
                  <div className="triage-drawer-meta-tile-value">{suggestedPriority(openRow.severity)}</div>
                </div>
              </div>
              {openRow.ticketKey && (
                <div className="triage-drawer-meta-tile">
                  <div className="triage-drawer-meta-tile-label">Ticket</div>
                  <div className="triage-drawer-meta-tile-value">
                    {openRow.ticketKey}
                    {openRow.ticketStatus ? ` · ${openRow.ticketStatus}` : ''}
                  </div>
                </div>
              )}
            </div>

            <div className="triage-drawer-actions">
              {openRow.ticketKey ? (
                <div className="triage-ticket-lock">
                  <span>{openRow.ticketStatus === 'Done' ? 'Remediation complete' : 'Assigned for remediation'} · {openRow.ticketKey}. Triage is locked while the ticket owns this finding.</span>
                  {canReopenTicket(openRow) && (
                    <button className="ws-btn ws-btn-outline-blue" type="button" disabled={busy || !canEdit(project?.myRole)} onClick={() => void handleReopenTicket()}>
                      {busy ? 'Reopening…' : `Reopen ticket · ${openRow.ticketKey}`}
                    </button>
                  )}
                </div>
              ) : findingIsResolved(openRow) ? (
                <div className="triage-ticket-lock">
                  <span>This finding is resolved and no longer detected in the latest scan. Triage actions are disabled.</span>
                </div>
              ) : isReplaced(openRow) ? (
                <div className="triage-ticket-lock">
                  <span>A newer rule reports the same problem. Work on that finding instead; this one stays here as history and does not count as fixed.</span>
                </div>
              ) : reassigning ? (
                <select
                  className="ws-select"
                  style={{ flex: 1 }}
                  autoFocus
                  disabled={busy}
                  defaultValue=""
                  onChange={(e) => e.target.value && void handleReassign(e.target.value as Bucket)}
                  onBlur={() => setReassigning(false)}
                >
                  <option value="" disabled>Reassign to…</option>
                  {BUCKETS.filter((b) => b !== openRow.bucket).map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              ) : reassigningService && customServiceMode ? (
                <form
                  style={{ display: 'flex', flex: 1, gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleReassignService(customService);
                  }}
                >
                  <input
                    type="text"
                    className="ws-select"
                    style={{ flex: 1 }}
                    autoFocus
                    disabled={busy}
                    placeholder="Service name…"
                    value={customService}
                    onChange={(e) => setCustomService(e.target.value)}
                  />
                  <button type="submit" className="ws-btn ws-btn-secondary" disabled={busy || !customService.trim()}>
                    Save
                  </button>
                </form>
              ) : reassigningService ? (
                <select
                  className="ws-select"
                  style={{ flex: 1 }}
                  autoFocus
                  disabled={busy}
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value === '__custom__') setCustomServiceMode(true);
                    else if (e.target.value) void handleReassignService(e.target.value);
                  }}
                  onBlur={() => setReassigningService(false)}
                >
                  <option value="" disabled>Reassign service to…</option>
                  {projectServices.filter((s) => s !== openRow.service).map((s) => <option key={s} value={s}>{s}</option>)}
                  <option value="__custom__">Custom…</option>
                </select>
              ) : (
                <>
                  <button className="ws-btn ws-btn-success" style={{ flex: 1 }} onClick={() => setOpenId(null)}>Close</button>
                  <button
                    className="ws-btn ws-btn-secondary"
                    style={{ flex: 1 }}
                    disabled={!canEdit(project?.myRole)}
                    title={!canEdit(project?.myRole) ? 'Your role does not allow reassigning findings.' : undefined}
                    onClick={() => setReassigning(true)}
                  >
                    Reassign bucket
                  </button>
                  <button
                    className="ws-btn ws-btn-secondary"
                    style={{ flex: 1 }}
                    disabled={!canEdit(project?.myRole)}
                    title={!canEdit(project?.myRole) ? 'Your role does not allow reassigning findings.' : undefined}
                    onClick={() => setReassigningService(true)}
                  >
                    Reassign service
                  </button>
                  <button
                    className="ws-btn ws-btn-outline-blue"
                    style={{ flex: 1 }}
                    disabled={
                      busy ||
                      !canEdit(project?.myRole) ||
                      (!!openRow.ticketKey && !canReopenTicket(openRow))
                    }
                    title={
                      !canEdit(project?.myRole)
                        ? 'Your role does not allow creating tickets.'
                        : canReopenTicket(openRow)
                          ? `Reopen ${openRow.ticketKey} so remediation can continue`
                          : undefined
                    }
                    onClick={() => {
                      if (canReopenTicket(openRow)) void handleReopenTicket();
                      else void handleMarkForJira([openRow.id]);
                    }}
                  >
                    {canReopenTicket(openRow)
                      ? `Reopen ticket · ${openRow.ticketKey}`
                      : openRow.ticketKey
                        ? `Ticketed · ${openRow.ticketKey}`
                        : 'Assign & remediate'}
                  </button>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
