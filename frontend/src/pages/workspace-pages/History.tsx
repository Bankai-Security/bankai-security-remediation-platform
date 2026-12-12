import { useEffect, useMemo, useState } from 'react';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import { getHistory, type HistoryLedgerEntry, type RemediationHistory } from '../../lib/api';
import { useProject } from '../../lib/project-context';
import './Overview.css';
import './History.css';

const SEVERITY_COLORS: Record<string, string> = { Critical: 'var(--color-error)', High: 'var(--color-severity-high)', Medium: 'var(--color-warning-dot)', Low: 'var(--color-text-muted)' };
const CHART_MONTHS = 12;

type StatusFilter = 'all' | 'remediated' | 'open';

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatMonth(key: string): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

function formatDays(days: number | null): string {
  if (days === null) return '—';
  if (days < 1) return `${Math.max(1, Math.round(days * 24))}h`;
  return `${days}d`;
}

function methodLabel(entry: HistoryLedgerEntry): string {
  if (entry.method === 'pull_request') return entry.prNumber ? `PR #${entry.prNumber}` : 'Ticket done';
  if (entry.method === 'collateral') return entry.prNumber ? `Fixed by PR #${entry.prNumber}` : 'Collateral fix';
  if (entry.method === 'rescan') return 'Gone on rescan';
  return '';
}

function MonthlyChart({ monthly }: { monthly: RemediationHistory['monthly'] }) {
  const months = monthly.slice(-CHART_MONTHS);
  const width = 720;
  const top = 12;
  const base = 190;
  const max = Math.max(1, ...months.flatMap((m) => [m.found, m.remediated, m.openAtEnd]));
  const slot = (width - 20) / months.length;
  const barW = Math.min(22, slot / 3);
  const y = (v: number) => base - ((base - top) * v) / max;
  const cx = (i: number) => 10 + slot * i + slot / 2;
  const line = months.map((m, i) => `${i === 0 ? 'M' : 'L'}${cx(i).toFixed(1)},${y(m.openAtEnd).toFixed(1)}`).join(' ');

  return (
    <>
      <svg viewBox={`0 0 ${width} 210`} className="history-chart-svg" role="img" aria-label="CVITs found and remediated per month">
        {[0, 1, 2, 3].map((i) => (
          <line key={i} x1="10" x2={width - 10} y1={top + ((base - top) * i) / 3} y2={top + ((base - top) * i) / 3} stroke="var(--color-divider)" strokeWidth="1" />
        ))}
        {months.map((m, i) => (
          <g key={m.month}>
            <title>{`${formatMonth(m.month)}: ${m.found} found, ${m.remediated} remediated, ${m.openAtEnd} open at month end`}</title>
            <rect x={cx(i) - barW - 1.5} y={y(m.found)} width={barW} height={base - y(m.found)} rx="3" fill="var(--color-blue)" />
            <rect x={cx(i) + 1.5} y={y(m.remediated)} width={barW} height={base - y(m.remediated)} rx="3" fill="var(--color-green)" />
          </g>
        ))}
        {months.length > 1 && <path d={line} fill="none" stroke="var(--color-text-muted)" strokeWidth="1.8" strokeDasharray="4 4" strokeLinecap="round" />}
        {months.map((m, i) => (
          <circle key={m.month} cx={cx(i)} cy={y(m.openAtEnd)} r="3.5" fill="var(--color-surface)" stroke="var(--color-text-muted)" strokeWidth="1.8" />
        ))}
      </svg>
      <div className="history-chart-labels" style={{ gridTemplateColumns: `repeat(${months.length}, 1fr)` }}>
        {months.map((m) => <span key={m.month}>{formatMonth(m.month)}</span>)}
      </div>
      <div className="overview-service-legend">
        <span><span className="overview-legend-dot" style={{ background: 'var(--color-blue)' }} />Found</span>
        <span><span className="overview-legend-dot" style={{ background: 'var(--color-green)' }} />Remediated</span>
        <span><span className="history-legend-dash" />Open at month end</span>
      </div>
    </>
  );
}

export default function History() {
  const { project } = useProject();
  const [history, setHistory] = useState<RemediationHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusFilter>('all');
  const [severity, setSeverity] = useState('all');
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    getHistory(project.id)
      .then(({ history: fetched }) => {
        if (!cancelled) setHistory(fetched);
      })
      .catch(() => {
        if (!cancelled) setError('Could not load the remediation history.');
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  const rows = useMemo(() => {
    if (!history) return [];
    const q = query.trim().toLowerCase();
    return history.ledger.filter((e) => {
      if (status === 'remediated' && e.method === null) return false;
      if (status === 'open' && e.method !== null) return false;
      if (severity !== 'all' && e.severity !== severity) return false;
      if (q && !`${e.title} ${e.cve ?? ''} ${e.service ?? ''} ${e.ticketKey ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [history, status, severity, query]);

  if (error || !history) {
    return (
      <main className="ws-page">
        <WorkspaceBreadcrumb current="History" />
        <div className="ws-divider" />
        {error ? <div className="ws-empty"><div className="ws-empty-title">{error}</div></div> : <div className="page-subtitle">Loading history…</div>}
      </main>
    );
  }

  const { kpis } = history;

  return (
    <main className="ws-page">
      <WorkspaceBreadcrumb current="History" />
      <div className="ws-divider" />

      <div className="history-title-row">
        <div className="ws-header-eyebrow">Every CVIT this project has scanned, since the first upload</div>
        <h2 className="ws-header-title">History</h2>
      </div>

      <div className="overview-kpi-grid">
        <div className="ws-card overview-kpi-card">
          <div className="overview-kpi-label">Lifetime CVITs</div>
          <div className="overview-kpi-value">{kpis.lifetimeCvits}</div>
        </div>
        <div className="ws-card overview-kpi-card">
          <div className="overview-kpi-label">Remediated</div>
          <div className="overview-kpi-value">
            {kpis.remediated}
            {kpis.lifetimeCvits > 0 && <span className="overview-kpi-unit"> · {kpis.remediationRatePct}%</span>}
          </div>
        </div>
        <div className="ws-card overview-kpi-card">
          <div className="overview-kpi-label">Still open</div>
          <div className="overview-kpi-value">{kpis.open}</div>
        </div>
        <div className="ws-card overview-kpi-card">
          <div className="overview-kpi-label">Median time to remediate</div>
          <div className="overview-kpi-value">{formatDays(kpis.medianDaysToRemediate)}</div>
          {kpis.fastestDays !== null && kpis.slowestDays !== null && (
            <div className="overview-kpi-delta history-kpi-range">
              Fastest {formatDays(kpis.fastestDays)} · slowest {formatDays(kpis.slowestDays)}
            </div>
          )}
        </div>
      </div>

      <div className="overview-trend-grid">
        <section className="ws-card overview-trend-card">
          <div className="ws-card-eyebrow">{history.monthly.length > CHART_MONTHS ? `Last ${CHART_MONTHS} months` : 'By month'}</div>
          <h2 className="ws-card-title">Found vs remediated</h2>
          {history.monthly.length > 0 ? <MonthlyChart monthly={history.monthly} /> : <div className="page-subtitle">No CVITs yet.</div>}
        </section>

        <section className="ws-card overview-severity-card">
          <div className="ws-card-eyebrow">Lifetime</div>
          <h2 className="ws-card-title">Remediated by severity</h2>
          <div className="overview-severity-list">
            {history.bySeverity.map((s) => (
              <div key={s.label}>
                <div className="overview-severity-row">
                  <span className="overview-severity-name">{s.label}</span>
                  <span className="overview-severity-count">
                    {s.remediated}<span className="history-severity-of"> / {s.found}</span>
                  </span>
                </div>
                <div className="ws-progress-track">
                  <div className="ws-progress-fill" style={{ width: `${s.found > 0 ? (s.remediated / s.found) * 100 : 0}%`, background: SEVERITY_COLORS[s.label] }} />
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      <div className="history-toolbar">
        <div className="history-toolbar-left">
          <div className="ws-segmented">
            {(['all', 'remediated', 'open'] as const).map((key) => (
              <button key={key} className={`ws-segmented-btn ${status === key ? 'ws-segmented-btn--active' : ''}`} onClick={() => setStatus(key)}>
                {key === 'all' ? 'All' : key === 'remediated' ? 'Remediated' : 'Open'}
              </button>
            ))}
          </div>
          <select className="ws-select" value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity">
            <option value="all">All severities</option>
            <option value="Critical">Critical</option>
            <option value="High">High</option>
            <option value="Medium">Medium</option>
            <option value="Low">Low</option>
          </select>
        </div>
        <input
          className="history-search"
          type="search"
          placeholder="Search CVIT, CVE, service or ticket"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search history"
        />
      </div>

      {rows.length === 0 ? (
        <div className="ws-empty">
          <div className="ws-empty-title">{history.ledger.length === 0 ? 'No CVITs yet' : 'Nothing matches these filters'}</div>
          {history.ledger.length === 0 && <div className="ws-empty-body">Upload a scan in Report Intake and every CVIT it finds will be tracked here.</div>}
        </div>
      ) : (
        <section className="ws-table history-table">
          <div className="ws-table-head">
            <span>CVIT</span>
            <span>Severity</span>
            <span>Found</span>
            <span>Remediated</span>
            <span className="ws-col-right">Time to fix</span>
            <span>How</span>
          </div>
          {rows.map((e) => (
            <div key={e.id} className="ws-table-row">
              <div className="history-cvit">
                <span className="history-cvit-title">{e.title}</span>
                <span className="history-cvit-sub">
                  {[e.cve, e.service, e.ticketKey].filter(Boolean).join(' · ') || '—'}
                </span>
              </div>
              <span><span className={`ws-badge ws-badge--${e.severity.toLowerCase()}`}>{e.severity}</span></span>
              <span className="history-date">{formatDate(e.firstSeenAt)}</span>
              <span className="history-date">
                {e.method === null ? <span className="ws-badge ws-badge--pill-neutral">Open</span> : e.remediatedAt ? formatDate(e.remediatedAt) : 'Remediated'}
              </span>
              <span className="ws-col-right history-days">{formatDays(e.daysToRemediate)}</span>
              <span className="history-how">
                {e.method !== null && (e.prUrl ? <a href={e.prUrl} target="_blank" rel="noreferrer">{methodLabel(e)}</a> : methodLabel(e))}
              </span>
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
