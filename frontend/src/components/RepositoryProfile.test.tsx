import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../lib/api';
import RepositoryProfile from './RepositoryProfile';

const app = (extra: Partial<api.ProfiledApp> = {}): api.ProfiledApp => ({
  root: '.', ecosystem: 'node', name: 'shop', supported: true, reason: null, framework: { value: 'Express', from: 'package.json: express' }, runtime: { value: '>=20', from: 'package.json: engines' },
  version: { value: '22', from: 'package.json: engines' }, versionProblem: null,
  install: { value: 'npm ci', from: 'package-lock.json' }, build: null, start: { value: 'npm start', from: 'package.json: scripts.start' }, test: { value: 'npm test', from: 'package.json: scripts.test' },
  port: { value: 3000, from: 'Dockerfile' }, services: [{ name: 'Redis', from: 'package.json: redis' }], settings: [{ name: 'API_KEY', from: 'a.js', optional: false, secret: true }],
  routes: [{ method: 'GET', path: '/users', file: 'a.js', line: 3, mounted: true, inputs: [{ name: 'q', in: 'query' }] }], missing: [], ...extra,
});
const answer = (apps: api.ProfiledApp[], extra: Partial<api.RepositoryProfileResponse> = {}, approval: api.ProfileApproval | null = null): api.RepositoryProfileResponse => ({
  repository: 'acme/shop', scannedCommit: 'a'.repeat(40), suggested: [], versions: { node: ['22', '24', '20'], python: ['3.12', '3.9'] },
  current: { id: 'p1', commitSha: 'a'.repeat(40), createdAt: '', approval, profile: { version: 1, monorepo: false, incomplete: null, apps } }, ...extra,
});
const approved: api.ApprovedApp = { root: '.', ecosystem: 'node', install: 'npm ci', build: null, start: 'node server.js', test: null, port: 3000, version: '22', services: ['Redis'], settings: [], login: null, trace: false };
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
    expect(first.queryByRole('checkbox', { name: /internet/ })).not.toBeInTheDocument();
    await user.type(first.getByLabelText('Start command'), 'node server.js');
    await user.click(first.getByRole('checkbox', { name: /Redis/ }));
    await user.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put).toHaveBeenCalledWith('p', 'p1', [{ ...approved, test: 'npm test' }]);
    expect(await screen.findByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Not part of the approval.')).toBeInTheDocument();
    expect(screen.getByText('Approved, differs from what was found')).toBeInTheDocument();
  });

  it('sends the chosen version and only the test values that were filled in', async () => {
    const setting = (name: string, optional: boolean) => ({ name, from: 'a.js', optional, secret: false });
    get.mockResolvedValue(answer([app({ settings: [setting('LOG_LEVEL', true), setting('DB_HOST', false)] })]));
    put.mockImplementation(async (_project, _id, apps) => ({ approval: { apps, approvedAt: '2026-12-30T00:00:00Z' } }));
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Review and approve' }));
    expect(screen.getByLabelText('Node.js version')).toHaveValue('22');
    await user.selectOptions(screen.getByLabelText('Node.js version'), '20');
    await user.type(screen.getByLabelText('DB_HOST (no default found)'), 'database');
    await user.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put.mock.calls[0]![2]).toMatchObject([{ version: '20', settings: [{ name: 'DB_HOST', value: 'database' }] }]);
    expect(await screen.findByText('Node.js 20')).toBeInTheDocument();
  });

  it('suggests the login it found, and sends it only when switched on', async () => {
    const post = (path: string, inputs: string[]) => ({ method: 'POST', path, file: 'a.js', line: 1, mounted: true, inputs: inputs.map((name) => ({ name, in: 'body' as const })) });
    get.mockResolvedValue(answer([app({ routes: [post('/auth/login', ['username', 'pass']), post('/auth/register', ['username'])] })]));
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Review and approve' }));
    expect(screen.queryByLabelText('Login address')).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /Log in with a test account/ }));
    expect(screen.getByLabelText('Login address')).toHaveValue('/auth/login');
    await user.type(screen.getByLabelText('Test password'), 'made-up');
    await user.click(screen.getByRole('checkbox', { name: /Create the account first/ }));
    expect(screen.getByLabelText('Sign-up address')).toHaveValue('/auth/register');
    await user.type(screen.getByLabelText(/Other sign-up fields/), 'name=Test=1');
    await user.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put.mock.calls[0]![2]).toMatchObject([{ login: {
      path: '/auth/login', format: 'json', passwordField: 'pass', fields: [{ name: 'username', value: 'bankai-test@example.com' }, { name: 'pass', value: 'made-up' }],
      signup: { path: '/auth/register', fields: [{ name: 'name', value: 'Test=1' }] },
    } }]);
  });

  it.each([['Change approval', { apps: [approved], approvedAt: '2026-12-30T00:00:00Z' }], ['Review and approve', null]])('does not turn "%s" into the button that saves', async (name, approval) => {
    get.mockResolvedValue(answer([app()], {}, approval));
    show();
    const open = await screen.findByRole('button', { name });
    await userEvent.setup().click(open);
    // A browser submits the form when the clicked button is a submit button by the end of the click.
    expect(open).not.toBeInTheDocument();
    expect(open).toHaveAttribute('type', 'button');
    expect(screen.getByRole('button', { name: 'Approve for this commit' })).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('records which code runs only when a person switches it on', async () => {
    get.mockResolvedValue(answer([app()]));
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Review and approve' }));
    const box = screen.getByRole('checkbox', { name: /Record which code answers each route/ });
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put.mock.calls[0]![2]).toMatchObject([{ trace: true }]);
  });

  it('says when no version fits, leaves that app out, and makes the person choose', async () => {
    const versionProblem = 'No Python version fits its packages: A needs 3.10 or later, and B needs 3.9 or earlier.';
    get.mockResolvedValue(answer([app({ ecosystem: 'python', version: null, versionProblem })]));
    show();
    expect(await screen.findByText(new RegExp(versionProblem))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review and approve' }));
    expect(screen.queryByLabelText('Python version')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Include shop' }));
    expect(screen.getByLabelText('Python version')).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Approve for this commit' }));
    expect(put).not.toHaveBeenCalled();
  });

  it('shows what a route reads, and which addresses are not complete', async () => {
    get.mockResolvedValue(answer([app({ routes: [{ method: 'GET', path: '/a', file: 'a.js', line: 1, mounted: false, inputs: [{ name: 'q', in: 'query' }] }] })]));
    show();
    expect(await screen.findByText(/part of the address · reads q/)).toBeInTheDocument();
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
