import type { Bucket, Finding, LiveLink, LiveProblem, LiveTest, Severity } from '../../lib/api';

export type FindingKind = 'static' | 'dynamic';

export const liveProblems = (test: LiveTest | null | undefined): LiveProblem[] => test?.result?.apps.flatMap((app) => [...app.test?.problems ?? [], ...app.browser?.problems ?? [], ...app.api?.problems ?? []]) ?? [];

/** How sure Bankai is that a problem of the running app comes from a finding in the code. */
export const LINK_LABEL: Record<LiveLink['confidence'], string> = { High: 'Likely the cause', Medium: 'Possibly the cause', Low: 'Perhaps related' };

/** Scanners that test a running app, and how reports name that kind of test. A category such as "dynamic code evaluation" is not one. */
const DYNAMIC_TYPE = /\b(?:dast|zap|zaproxy|burp|nuclei|schemathesis|nikto|wapiti|acunetix|invicti|netsparker|stackhawk)\b|^dynamic$|\bdynamic (?:application|analysis|scan|scanner|scanning|test|testing)\b/i;

/** Static unless its type names a dynamic test, because every repository scanner reads files. */
export function findingKind(row: Pick<Finding, 'source' | 'findingType'>): FindingKind {
  if (row.source === 'github_ai') return 'static';
  return DYNAMIC_TYPE.test((row.findingType ?? '').replace(/[_-]+/g, ' ').trim()) ? 'dynamic' : 'static';
}

export const BUCKETS: Bucket[] = ['New Delta', 'In Progress', 'Changed', 'Resolved'];

export function hiddenFromActiveTriage(row: Finding): boolean {
  return isReplaced(row) || findingIsResolved(row);
}

// A ticket keeps its finding, also when a newer rule reports the same problem.
export function isReplaced(row: Finding): boolean {
  return row.replaced && !row.ticketKey;
}

export function findingIsResolved(row: Finding): boolean {
  return row.bucket === 'Resolved' || (row.ticketStatus === 'Done' && row.notDetectedInLatestScan);
}

export function sevBadgeClass(sev: Severity) {
  return `ws-badge ws-badge--${sev.toLowerCase()}`;
}

export function slaColor(sla: string) {
  if (sla === 'Missed') return { color: 'var(--color-error)', dot: 'var(--color-critical)' };
  if (sla === 'Approaching') return { color: 'var(--color-caution)', dot: 'var(--color-warning-dot)' };
  return { color: 'var(--color-positive)', dot: 'var(--color-green)' };
}

export function bucketBadgeClass(bucket: Bucket) {
  if (bucket === 'New Delta') return 'ws-badge ws-badge--outline ws-badge--bucket-new';
  if (bucket === 'In Progress') return 'ws-badge ws-badge--outline ws-badge--bucket-progress';
  if (bucket === 'Changed') return 'ws-badge ws-badge--outline ws-badge--bucket-changed';
  return 'ws-badge ws-badge--outline ws-badge--bucket-resolved';
}

/**
 * Reopening is only appropriate when the issue is still present. Once the latest scan no longer
 * detects it, or triage resolved it, the ticketed finding stays read-only.
 */
export function canReopenTicket(row: Finding): boolean {
  return row.ticketStatus === 'Done' && !!row.ticketId && !findingIsResolved(row);
}

export function displayFindingTitle(value: string): string {
  const plain = value
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= 180) return plain;
  const firstSentence = plain.match(/^.{1,180}?[.!?](?:\s|$)/)?.[0]?.trim();
  const concise = firstSentence && firstSentence.length <= 180 ? firstSentence : plain.slice(0, 177).trimEnd();
  return `${concise}${concise.length < plain.length ? '…' : ''}`;
}

export const SEV_RANK: Record<Severity, number> = { Critical: 4, High: 3, Medium: 2, Low: 1 };
