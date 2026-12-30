// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findingKind } from '../../components/triage/finding-rules';

const finding = (id: string, extra = {}) => ({
  id, externalId: id, title: `Title of ${id}`, service: 'web', severity: 'High', cvssScore: null, sla: 'On track', slaDueDate: null, bucket: 'In Progress', notDetectedInLatestScan: false, replaced: false,
  confidence: 90, firstSeen: '2026-01-01', dateFound: null, findingType: 'semgrep', description: null, evidence: '', rationale: `Rationale of ${id}`, fixAvailable: null, sourceUrl: null, ticketId: null, ticketKey: null, ticketStatus: null,
  createdAt: '2026-01-01', source: 'github_ai', remediationGuidance: null, lineStart: null, lineEnd: null, commitSha: null, ...extra,
});
vi.mock('../../lib/project-context', () => ({ useProject: () => ({ project: { id: 'p1', services: [], myRole: 'owner' } }) }));
const { listFindings, createTickets, getLiveTests } = vi.hoisted(() => ({ listFindings: vi.fn(), createTickets: vi.fn(), getLiveTests: vi.fn() }));
vi.mock('../../lib/api', async (original) => ({
  ...await original<object>(),
  listFindings, createTickets, getLiveTests,
}));
const { default: AITriage } = await import('./AITriage');

const show = (path = '/') => render(<MemoryRouter initialEntries={[path]}><AITriage /></MemoryRouter>);
const dynamic = (id: string, extra = {}) => finding(id, { source: 'csv', findingType: 'DAST', ...extra });

beforeEach(() => {
  createTickets.mockReset();
  getLiveTests.mockResolvedValue({ repository: null, scannedCommit: null, approved: null, latest: null, lastResult: null, left: 20, monthly: 20 });
  listFindings.mockResolvedValue({ findings: [finding('open-one'), finding('old-one', { replaced: true }), finding('ticketed-one', { replaced: true, ticketId: 't1', ticketKey: 'VP-1', ticketStatus: 'In Progress' })] });
});
afterEach(cleanup);

it('keeps a replaced finding out of the active list, and shows it as replaced and not as resolved', async () => {
  const { container } = render(<MemoryRouter><AITriage /></MemoryRouter>);
  await screen.findByText('Title of open-one');
  expect(screen.getByText('2 active findings')).toBeTruthy();
  expect(screen.queryByText('Title of old-one')).toBeNull();
  expect(screen.getByText('Title of ticketed-one')).toBeTruthy();

  const buckets = [...container.querySelectorAll('select')].find((select) => select.value === 'active')!;
  fireEvent.change(buckets, { target: { value: 'In Progress' } });
  expect(screen.queryByText('Title of old-one')).toBeNull();
  fireEvent.change(buckets, { target: { value: 'replaced' } });
  await waitFor(() => expect(screen.queryByText('Title of open-one')).toBeNull());
  expect(screen.getByText('Replaced')).toBeTruthy();

  fireEvent.click(screen.getByText('Title of old-one'));
  expect(screen.getByText(/does not count as fixed/)).toBeTruthy();
  expect(screen.queryByText('Assign & remediate')).toBeNull();
});

it('keeps static and dynamic findings in separate lists', async () => {
  listFindings.mockResolvedValue({ findings: [finding('code-one'), dynamic('live-one')] });
  show();
  const code = await screen.findByRole('tabpanel', { name: /Static/ });
  expect(within(code).getByText('Title of code-one')).toBeTruthy();
  expect(within(code).queryByText('Title of live-one')).toBeNull();
  expect(screen.getByRole('tab', { name: 'Static 1' }).getAttribute('aria-selected')).toBe('true');

  fireEvent.keyDown(screen.getByRole('tab', { name: 'Static 1' }), { key: 'ArrowRight' });
  const live = screen.getByRole('tabpanel', { name: /Dynamic/ });
  expect(within(live).getByText('Title of live-one')).toBeTruthy();
  expect(within(live).queryByText('Title of code-one')).toBeNull();
  expect(document.activeElement).toBe(await screen.findByRole('tab', { name: 'Dynamic 1' }));
});

it('assigns only what was selected in the list on screen', async () => {
  listFindings.mockResolvedValue({ findings: [finding('code-one'), dynamic('live-one')] });
  createTickets.mockResolvedValue({ queued: [{}], failed: [] });
  const { container } = show();
  await screen.findByText('Title of code-one');
  for (const box of container.querySelectorAll('.triage-checkbox-cell')) fireEvent.click(box);
  fireEvent.click(screen.getByRole('tab', { name: /Dynamic/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Assign & remediate 1 ticket(s)' }));
  await waitFor(() => expect(createTickets).toHaveBeenCalledWith('p1', ['live-one']));
  fireEvent.click(screen.getByRole('tab', { name: /Static/ }));
  expect(screen.getByText('1 selected')).toBeTruthy();
});

it('does not present an untested app as safe', async () => {
  show('/?type=dynamic');
  expect(await screen.findByText('No uploaded dynamic findings')).toBeTruthy();
  expect(screen.getByText(/does not mean the running app is safe/)).toBeTruthy();
});

it('does not take a repository scan as proof that a dynamic finding is gone', async () => {
  const missing = { notDetectedInLatestScan: true, ticketId: 't1', ticketKey: 'VP-1', ticketStatus: 'Done' };
  listFindings.mockResolvedValue({ findings: [finding('code-one', missing), dynamic('live-one', missing)] });
  show('/?type=dynamic');
  expect(await screen.findByText('Title of live-one')).toBeTruthy();
  expect(screen.queryByText('Not detected')).toBeNull();
  expect(screen.queryByText('Title of code-one')).toBeNull();
});

it.each([
  ['DAST', 'dynamic'], ['OWASP ZAP', 'dynamic'], ['burp_suite', 'dynamic'], ['Dynamic Analysis', 'dynamic'], ['dynamic', 'dynamic'],
  ['SAST', 'static'], ['Dynamic code evaluation', 'static'], ['Dependency', 'static'], [null, 'static'],
])('reads a report type of %s as %s', (findingType, kind) => {
  expect(findingKind({ source: 'csv', findingType })).toBe(kind);
});

it('opens the finding behind a live problem, and shows there what was seen in the running app', async () => {
  listFindings.mockResolvedValue({ findings: [finding('code-one')] });
  const match = { reason: null, links: [{ findingId: 'code-one', title: 'Title of code-one', file: 'a.js', line: 3, confidence: 'High', why: 'Same route.' }] };
  const problem = { fingerprint: 'f', title: 'Command injection', severity: 'High', confidence: 'High', cwe: null, method: 'GET', path: '/ping', input: 'host', attack: 'x', evidence: null, description: '', solution: '', file: 'a.js', line: 1, places: 1, match };
  const test = { version: '2', status: 'complete', reason: null, routes: { known: 1, answered: 1, behindLogin: 0 }, problems: [problem] };
  const result = { id: 't', commitSha: 'c'.repeat(40), status: 'done', createdAt: '2026-12-30T10:00:00Z', startedAt: null, finishedAt: null, error: null, result: { apps: [{ root: '.', ecosystem: 'node', outcome: 'ran', reason: null, log: '', test }] } };
  getLiveTests.mockResolvedValue({ repository: 'o/r', scannedCommit: 'c'.repeat(40), approved: null, latest: result, lastResult: result, left: 20, monthly: 20 });
  show('?type=dynamic');
  fireEvent.click(await screen.findByRole('button', { name: 'Title of code-one', hidden: true }));
  expect(await screen.findByText('SEEN IN THE RUNNING APP')).toBeTruthy();
  expect(screen.getByText(/Likely the cause. Same route./)).toBeTruthy();
});

it('shows no number for dynamic problems until the live tests are loaded, or when they cannot be', async () => {
  let answer!: (value: object) => void, fail!: (reason: Error) => void;
  getLiveTests.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const { unmount } = show();
  expect(await screen.findByRole('tab', { name: 'Static 2' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Dynamic' })).toBeTruthy();
  answer({ repository: null, scannedCommit: null, approved: null, latest: null, lastResult: null, left: 20, monthly: 20 });
  expect(await screen.findByRole('tab', { name: 'Dynamic 0' })).toBeTruthy();
  unmount();

  getLiveTests.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
  show('/?type=dynamic');
  await screen.findByRole('tab', { name: 'Static 2' });
  fail(new Error('down'));
  expect(await screen.findByText(/Could not load the live tests/)).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Dynamic' })).toBeTruthy();
});
