import type { Severity } from "../findings/finding-types.js";

const SEVERITIES: Severity[] = ["Critical", "High", "Medium", "Low"];
const DAY_MS = 86_400_000;

export interface HistoryFindingRow {
  id: string;
  title: string;
  severity: Severity;
  service: string | null;
  external_id: string | null;
  cves: string | null;
  bucket: string;
  first_seen_at: string;
  resolved_at: string | null;
  ticket: {
    key: string;
    status: string;
    completed_at: string | null;
    github_pr_number: number | null;
    github_pr_url: string | null;
  } | null;
  collateral: { source_pr_number: number; resolved_at: string } | null;
}

export type RemediationMethod = "pull_request" | "collateral" | "rescan";

export interface HistoryLedgerEntry {
  id: string;
  title: string;
  cve: string | null;
  severity: Severity;
  service: string | null;
  firstSeenAt: string;
  remediatedAt: string | null;
  daysToRemediate: number | null;
  method: RemediationMethod | null;
  ticketKey: string | null;
  prNumber: number | null;
  prUrl: string | null;
}

export interface RemediationHistory {
  kpis: {
    lifetimeCvits: number;
    remediated: number;
    open: number;
    remediationRatePct: number;
    medianDaysToRemediate: number | null;
    fastestDays: number | null;
    slowestDays: number | null;
  };
  monthly: { month: string; found: number; remediated: number; openAtEnd: number }[];
  bySeverity: { label: Severity; found: number; remediated: number }[];
  ledger: HistoryLedgerEntry[];
}

function firstCve(cves: string | null, externalId: string | null): string | null {
  const fromList = cves?.match(/CVE-\d{4}-\d{4,}/i)?.[0];
  if (fromList) return fromList.toUpperCase();
  return externalId?.trim() || null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

function nextMonth(key: string): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export function toLedgerEntry(row: HistoryFindingRow): HistoryLedgerEntry {
  const ticketDone = row.ticket?.status === "Done";
  const findingResolved = row.bucket === "Resolved";

  let method: RemediationMethod | null = null;
  let remediatedAt: string | null = null;
  let prNumber: number | null = row.ticket?.github_pr_number ?? null;

  if (ticketDone) {
    method = "pull_request";
    remediatedAt = row.ticket!.completed_at ?? row.resolved_at;
  } else if (row.collateral) {
    method = "collateral";
    remediatedAt = row.collateral.resolved_at;
    prNumber = row.collateral.source_pr_number;
  } else if (findingResolved) {
    method = "rescan";
    remediatedAt = row.resolved_at;
  }

  const remediated = method !== null;
  const daysToRemediate =
    remediated && remediatedAt
      ? round1(Math.max(0, (new Date(remediatedAt).getTime() - new Date(row.first_seen_at).getTime()) / DAY_MS))
      : null;

  return {
    id: row.id,
    title: row.title,
    cve: firstCve(row.cves, row.external_id),
    severity: row.severity,
    service: row.service,
    firstSeenAt: row.first_seen_at,
    remediatedAt: remediated ? remediatedAt : null,
    daysToRemediate,
    method,
    ticketKey: row.ticket?.key ?? null,
    prNumber,
    prUrl: method === "collateral" ? null : row.ticket?.github_pr_url ?? null,
  };
}

export function buildRemediationHistory(rows: HistoryFindingRow[], now: Date = new Date()): RemediationHistory {
  const ledger = rows
    .map(toLedgerEntry)
    .sort((a, b) => (b.remediatedAt ?? b.firstSeenAt).localeCompare(a.remediatedAt ?? a.firstSeenAt));

  const remediatedEntries = ledger.filter((e) => e.method !== null);
  const durations = remediatedEntries.map((e) => e.daysToRemediate).filter((d): d is number => d !== null);
  const lifetimeCvits = ledger.length;
  const remediated = remediatedEntries.length;

  const bySeverity = SEVERITIES.map((label) => ({
    label,
    found: ledger.filter((e) => e.severity === label).length,
    remediated: remediatedEntries.filter((e) => e.severity === label).length,
  }));

  const monthly: RemediationHistory["monthly"] = [];
  if (ledger.length > 0) {
    const found = new Map<string, number>();
    const fixed = new Map<string, number>();
    for (const e of ledger) {
      found.set(monthKey(e.firstSeenAt), (found.get(monthKey(e.firstSeenAt)) ?? 0) + 1);
      if (e.method !== null && e.remediatedAt) {
        fixed.set(monthKey(e.remediatedAt), (fixed.get(monthKey(e.remediatedAt)) ?? 0) + 1);
      }
    }
    const first = [...found.keys()].sort()[0]!;
    const last = [monthKey(now.toISOString()), ...found.keys(), ...fixed.keys()].sort().at(-1)!;
    // Remediated items with no timestamp still count as closed; take them out
    // of the backlog from the start so openAtEnd matches the KPI.
    let open = -remediatedEntries.filter((e) => !e.remediatedAt).length;
    for (let key = first; key <= last; key = nextMonth(key)) {
      const f = found.get(key) ?? 0;
      const r = fixed.get(key) ?? 0;
      open += f - r;
      monthly.push({ month: key, found: f, remediated: r, openAtEnd: Math.max(0, open) });
    }
  }

  return {
    kpis: {
      lifetimeCvits,
      remediated,
      open: lifetimeCvits - remediated,
      remediationRatePct: lifetimeCvits > 0 ? round1((remediated / lifetimeCvits) * 100) : 0,
      medianDaysToRemediate: median(durations) === null ? null : round1(median(durations)!),
      fastestDays: durations.length ? Math.min(...durations) : null,
      slowestDays: durations.length ? Math.max(...durations) : null,
    },
    monthly,
    bySeverity,
    ledger,
  };
}
