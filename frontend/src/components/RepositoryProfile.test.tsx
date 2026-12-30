import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../lib/api';
import RepositoryProfile from './RepositoryProfile';

const app = (extra: Partial<api.ProfiledApp> = {}): api.ProfiledApp => ({
  root: '.', ecosystem: 'node', name: 'shop', supported: true, reason: null, framework: { value: 'Express', from: 'package.json: express' }, runtime: { value: '22', from: '.nvmrc' },
  install: { value: 'npm ci', from: 'package-lock.json' }, build: null, start: { value: 'npm start', from: 'package.json: scripts.start' }, test: { value: 'npm test', from: 'package.json: scripts.test' },
  port: { value: 3000, from: 'Dockerfile' }, services: [{ name: 'Redis', from: 'package.json: redis' }], settings: [{ name: 'API_KEY', from: 'a.js', optional: false, secret: true }],
  routes: [{ method: 'GET', path: '/users', file: 'a.js', line: 3 }], missing: [], ...extra,
});
const answer = (apps: api.ProfiledApp[], extra: Partial<api.RepositoryProfileResponse> = {}, approval: api.ProfileApproval | null = null): api.RepositoryProfileResponse => ({
  repository: 'acme/shop', scannedCommit: 'a'.repeat(40), suggested: [],
  current: { id: 'p1', commitSha: 'a'.repeat(40), createdAt: '', approval, profile: { version: 1, monorepo: false, incomplete: null, apps } }, ...extra,
});
const approved: api.ApprovedApp = { root: '.', ecosystem: 'node', install: 'npm ci', build: null, start: 'node server.js', test: null, port: 3000, services: ['Redis'], network: false };
const get = vi.spyOn(api, 'getRepositoryProfile');
const put = vi.spyOn(api, 'approveRepositoryProfile');
const show = (role: api.ProjectRole = 'owner') => render(<RepositoryProfile projectId="p" role={role} />);

beforeEach(() => { get.mockReset(); put.mockReset(); });

describe('RepositoryProfile', () => {
  it('shows guesses as not approved, with where they come from', async () => {
    get.mockResolvedValue(answer([app(), app({ root: 'web', name: 'web', supported: false, reason: 'No supported web framework was found.' })]));
    show();
    expect(await screen.findByText('Not approved')).toBeInTheDocument();
    expect(screen.getByText('from package.json: scripts.start')).toBeInTheDocument();
    expect(screen.getByText('No supported web framework was found.')).toBeInTheDocument();
    expect(screen.queryByText('Approved')).not.toBeInTheDocument();
  });

  it('approves only what was chosen, and turns on no access by itself', async () => {
    get.mockResolvedValue(answer([app({ start: null, missing: ['start'] }), app({ root: 'api', name: 'api' })]));
    put.mockImplementation(async (_project, _id, apps) => ({ approval: { apps, approvedAt: '2026-12-30T00:00:00Z' } }));
    show();
    const user = userEvent.setup();
    expect(await screen.findByText('No start command was found. Add one when you approve.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review and approve' }));
    await user.click(screen.getByRole('checkbox', { name: 'Include api' }));
    const first = within(screen.getByRole('group', { name: 'Setup of shop' }));
    expect(first.getByRole('checkbox', { name: /Redis/ })).not.toBeChecked();
    expect(first.getByRole('checkbox', { name: /internet/ })).not.toBeChecked();
    await user.type(first.getByLabelText('Start command'), 'node server.js');
    await user.click(first.getByRole('checkbox', { name: /Redis/ }));
    await user.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put).toHaveBeenCalledWith('p', 'p1', [{ ...approved, test: 'npm test' }]);
    expect(await screen.findByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Not part of the approval.')).toBeInTheDocument();
    expect(screen.getByText('Approved, differs from what was found')).toBeInTheDocument();
  });

  it('offers an earlier approval as a start, without counting it', async () => {
    get.mockResolvedValue(answer([app()], { suggested: [approved] }));
    show();
    expect(await screen.findByText('Not approved')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review and approve' }));
    expect(screen.getByLabelText('Start command')).toHaveValue('node server.js');
    expect(put).not.toHaveBeenCalled();
  });

  it('withdraws an approval', async () => {
    get.mockResolvedValue(answer([app()], {}, { apps: [approved], approvedAt: '2026-12-30T00:00:00Z' }));
    put.mockResolvedValue({ approval: null });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw approval' }));
    expect(put).toHaveBeenCalledWith('p', 'p1', []);
    expect(await screen.findByText('Not approved')).toBeInTheDocument();
  });

  it('loads the new profile when a newer commit was scanned meanwhile', async () => {
    get.mockResolvedValue(answer([app()]));
    put.mockRejectedValue(new api.ApiError(409, 'A newer commit was scanned. Review its profile first.'));
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Review and approve' }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A newer commit was scanned.');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Approved')).not.toBeInTheDocument();
  });

  it('lets editors read but not approve', async () => {
    get.mockResolvedValue(answer([app()]));
    show('editor');
    expect(await screen.findByRole('button', { name: 'Review and approve' })).toBeDisabled();
    expect(screen.getByText('Only owners and admins can approve this.')).toBeInTheDocument();
  });

  it.each<[Partial<api.RepositoryProfileResponse>, string]>([
    [{ repository: null, scannedCommit: null, current: null }, 'Connect a GitHub repository first.'],
    [{ scannedCommit: null, current: null }, 'Scan the repository to find out how it is built and run.'],
    [{ current: null }, 'The last scanned commit has no profile. Scan the repository again to make one.'],
  ])('says what is missing (%#)', async (extra, text) => {
    get.mockResolvedValue(answer([], extra));
    show();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});
