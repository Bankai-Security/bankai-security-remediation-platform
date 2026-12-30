import { useMemo, useState } from 'react';
import type { Finding } from '../../lib/api';
import {
  BUCKETS, SEV_RANK, bucketBadgeClass, canReopenTicket, displayFindingTitle, hiddenFromActiveTriage, isReplaced, sevBadgeClass, slaColor,
  type FindingKind,
} from './finding-rules';

export interface FindingsPanelProps {
  /** Only this panel's kind of finding. */
  findings: Finding[];
  openId: string | null;
  editable: boolean;
  busy: boolean;
  onOpen: (id: string) => void;
  /** Resolves to true when the tickets were created, so the selection can be cleared. */
  onAssign: (ids: string[]) => Promise<boolean>;
}

interface Props extends FindingsPanelProps {
  kind: FindingKind;
  title: string;
  hint: string;
  empty: { title: string; body: React.ReactNode };
  /** Beside the filters. */
  action?: React.ReactNode;
}

/** Filters, selection and table for one kind of finding. Each kind has its own, so one never changes the other. */
export default function FindingsPanel({ kind, title, hint, empty, action, findings, openId, editable, busy, onOpen, onAssign }: Props) {
  const [fService, setFService] = useState('all');
  const [fSeverity, setFSeverity] = useState('all');
  const [fSla, setFSla] = useState('all');
  const [fBucket, setFBucket] = useState('active');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [sortKey, setSortKey] = useState<'severity' | null>(null);
  const [sortDir, setSortDir] = useState<1 | -1>(-1);

  const services = useMemo(
    () => Array.from(new Set(findings.map((f) => f.service))).sort(),
    [findings],
  );

  const filtered = useMemo(() => {
    let list = findings.filter(
      (r) =>
        (fService === 'all' || r.service === fService) &&
        (fSeverity === 'all' || r.severity === fSeverity) &&
        (fSla === 'all' || r.sla === fSla) &&
        (fBucket === 'active' ? !hiddenFromActiveTriage(r) : fBucket === 'all' || (fBucket === 'replaced' ? isReplaced(r) : r.bucket === fBucket && !isReplaced(r))),
    );
    if (sortKey === 'severity') list = [...list].sort((a, b) => (SEV_RANK[a.severity] - SEV_RANK[b.severity]) * sortDir);
    return list;
  }, [findings, fService, fSeverity, fSla, fBucket, sortKey, sortDir]);

  const selectedIds = findings.filter((row) => selected[row.id]).map((row) => row.id);
  const selCount = selectedIds.length;

  const assign = async () => {
    if (await onAssign(selectedIds)) setSelected({});
  };

  const toggleRow = (row: Finding) => {
    if (row.ticketKey || isReplaced(row)) return; // a ticket or a newer finding covers it — nothing to select
    if (!editable) return;
    setSelected((prev) => ({ ...prev, [row.id]: !prev[row.id] }));
  };

  const toggleSort = (key: 'severity') => {
    if (sortKey === key) setSortDir((d) => (d === -1 ? 1 : -1));
    else {
      setSortKey(key);
      setSortDir(-1);
    }
  };

  const arrow = (key: 'severity') => (sortKey === key ? (sortDir === -1 ? '↓' : '↑') : '↕');

  return (
    <>
      <div className="ws-header-row">
        <div className="triage-panel-intro">
          <h3 className="triage-panel-title">{title}</h3>
          <p className="triage-panel-hint">{hint}</p>
        </div>
        {findings.length > 0 && (
          <div className="triage-filters">
            <select className="ws-select" aria-label="Service" value={fService} onChange={(e) => setFService(e.target.value)}>
              <option value="all">All services</option>
              {services.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select className="ws-select" aria-label="Severity" value={fSeverity} onChange={(e) => setFSeverity(e.target.value)}>
              <option value="all">All severities</option>
              <option value="Critical">Critical</option>
              <option value="High">High</option>
              <option value="Medium">Medium</option>
              <option value="Low">Low</option>
            </select>
            <select className="ws-select" aria-label="SLA status" value={fSla} onChange={(e) => setFSla(e.target.value)}>
              <option value="all">Any SLA status</option>
              <option value="Missed">Missed</option>
              <option value="Approaching">Approaching</option>
              <option value="On track">On track</option>
            </select>
            <select className="ws-select" aria-label="Bucket" value={fBucket} onChange={(e) => setFBucket(e.target.value)}>
              <option value="active">Active findings</option>
              <option value="all">All buckets</option>
              {BUCKETS.map((b) => <option key={b} value={b}>{b}</option>)}
              <option value="replaced">Replaced by newer rules</option>
            </select>
            {action}
          </div>
        )}
      </div>

      {selCount > 0 && (
        <div className="triage-bulk-toolbar">
          <span className="triage-bulk-count">{selCount} selected</span>
          <span style={{ flex: 1 }} />
          <button className="triage-bulk-clear" onClick={() => setSelected({})}>Clear</button>
          <button
            className="triage-bulk-create"
            disabled={busy || !editable}
            onClick={() => void assign()}
          >
            Assign & remediate {selCount} ticket(s)
          </button>
        </div>
      )}

      {findings.length === 0 ? (
        <div className="ws-empty">
          <div className="ws-empty-title">{empty.title}</div>
          <div className="ws-empty-body">{empty.body}</div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="ws-empty">
          <div className="ws-empty-title">No findings match these filters</div>
          <div className="ws-empty-body">Resolved findings stay available in the bucket filter when you need their history.</div>
        </div>
      ) : (
        <section className="ws-table triage-table">
          <div className="ws-table-head triage-grid">
            <span></span>
            <span>ID</span>
            <span>Finding</span>
            <span>Service</span>
            <button className="triage-sort-btn" onClick={() => toggleSort('severity')}>Severity {arrow('severity')}</button>
            <span>SLA status</span>
            <span>AI bucket</span>
            <span className="ws-col-right">Action</span>
          </div>
          {filtered.map((r) => {
            const checked = !!selected[r.id];
            const sla = slaColor(r.sla);
            return (
              <div
                key={r.id}
                className="ws-table-row ws-table-row--clickable triage-grid"
                style={{
                  background: checked ? 'var(--color-blue-bg)' : openId === r.id ? 'var(--color-bg)' : 'transparent',
                  opacity: hiddenFromActiveTriage(r) ? 0.42 : r.ticketKey ? 0.48 : 1,
                }}
                onClick={() => {
                  onOpen(r.id);
                }}
              >
                <span
                  className="triage-checkbox-cell"
                  aria-disabled={!!r.ticketKey || isReplaced(r)}
                  style={r.ticketKey || isReplaced(r) ? { cursor: 'default', opacity: 0.4 } : undefined}
                  title={r.ticketKey ? `Already ticketed as ${r.ticketKey}` : isReplaced(r) ? 'A newer rule reports the same problem' : undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleRow(r);
                  }}
                >
                  <span className={`ws-checkbox ${checked ? 'ws-checkbox--checked' : ''}`} style={r.ticketKey ? { opacity: 0.35 } : undefined}>
                    {checked ? '✓' : ''}
                  </span>
                </span>
                <span className="triage-id" title={r.externalId ?? r.id.slice(0, 8)}>{r.externalId ?? r.id.slice(0, 8)}</span>
                <span className="triage-title" title={r.title}>{displayFindingTitle(r.title)}</span>
                <span className="triage-service">{r.service}</span>
                <span><span className={sevBadgeClass(r.severity)}>{r.severity}</span></span>
                <span className="ws-dot-status" style={{ color: sla.color }}><span className="ws-dot" style={{ background: sla.dot }} />{r.sla}</span>
                <span>
                  {isReplaced(r)
                    ? <span className="ws-badge ws-badge--outline ws-badge--bucket-resolved" title="A newer rule reports the same problem. This does not mean it is fixed.">Replaced</span>
                    : <span className={bucketBadgeClass(r.bucket)}>{r.bucket}</span>}
                  {r.notDetectedInLatestScan && <span className="ws-badge ws-badge--outline ws-badge--bucket-changed" title="Missing from the latest completed repository scan; finding remains open until verified.">Not detected</span>}
                </span>
                <span className="ws-col-right triage-review-link">
                  {canReopenTicket(r) ? 'Reopen' : (r.ticketKey ?? 'Review')}
                </span>
              </div>
            );
          })}
          <div className="triage-count-label">{filtered.length} of {findings.length} {kind} findings</div>
        </section>
      )}
    </>
  );
}
