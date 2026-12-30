// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Finding } from '../../lib/api';

const { exportSarif } = vi.hoisted(() => ({ exportSarif: vi.fn() }));
vi.mock('../../lib/api', async (original) => ({ ...await original<object>(), exportSarif }));
const { ApiError } = await import('../../lib/api');
const { default: StaticFindings } = await import('./StaticFindings');

const finding = { id: 'f1', externalId: 'rule', title: 'A problem', service: 'web', severity: 'High', sla: 'On track', bucket: 'New Delta', replaced: false, ticketKey: null } as Finding;
const show = () => render(<StaticFindings projectId="p1" findings={[finding]} openId={null} editable busy={false} onOpen={() => {}} onAssign={async () => true} />);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('downloads the report as a SARIF file', async () => {
  const create = vi.fn((_file: Blob) => 'blob:1');
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
  exportSarif.mockResolvedValue({ version: '2.1.0', runs: [] });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Export SARIF' }));
  await waitFor(() => expect(names).toEqual(['bankai-findings.sarif']));
  expect(exportSarif).toHaveBeenCalledWith('p1');
  expect(create.mock.calls[0]![0].type).toBe('application/sarif+json');
});

it('says why nothing was exported', async () => {
  exportSarif.mockRejectedValue(new ApiError(409, 'Scan the repository first.'));
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Export SARIF' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Scan the repository first.');
});
