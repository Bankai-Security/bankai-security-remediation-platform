// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

const finding = (id: string, extra = {}) => ({
  id, externalId: id, title: `Title of ${id}`, service: 'web', severity: 'High', cvssScore: null, sla: 'On track', slaDueDate: null, bucket: 'In Progress', notDetectedInLatestScan: false, replaced: false,
  confidence: 90, firstSeen: '2026-01-01', dateFound: null, findingType: 'semgrep', description: null, evidence: '', rationale: `Rationale of ${id}`, fixAvailable: null, sourceUrl: null, ticketId: null, ticketKey: null, ticketStatus: null,
  createdAt: '2026-01-01', source: 'github_ai', remediationGuidance: null, lineStart: null, lineEnd: null, commitSha: null, ...extra,
});
vi.mock('../../lib/project-context', () => ({ useProject: () => ({ project: { id: 'p1', services: [], myRole: 'owner' } }) }));
vi.mock('../../lib/api', async (original) => ({
  ...await original<object>(),
  listFindings: async () => ({ findings: [finding('open-one'), finding('old-one', { replaced: true }), finding('ticketed-one', { replaced: true, ticketId: 't1', ticketKey: 'VP-1', ticketStatus: 'In Progress' })] }),
}));
const { default: AITriage } = await import('./AITriage');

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
