// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LiveAppRun, LiveProblem, LiveTest, LiveTestsResponse, ProjectRole } from '../../lib/api';
import { liveProblems } from './finding-rules';

const { getLiveTests, startLiveTest } = vi.hoisted(() => ({ getLiveTests: vi.fn(), startLiveTest: vi.fn() }));
vi.mock('../../lib/api', async (original) => ({ ...await original<object>(), getLiveTests, startLiveTest }));
const { default: LiveTestPanel } = await import('./LiveTestPanel');
const { ApiError } = await import('../../lib/api');

const SHA = 'a'.repeat(40);
const problem: LiveProblem = {
  fingerprint: 'f', title: 'SQL Injection', severity: 'High', confidence: 'Medium', cwe: 'CWE-89', method: 'GET', path: '/users/:id', input: 'q', attack: "'", evidence: '<img src=x>',
  description: 'About it', solution: 'Do this', file: 'routes.js', line: 4, places: 1,
};
const tested = (extra: Partial<NonNullable<LiveAppRun['test']>> = {}): LiveAppRun => ({
  root: '.', ecosystem: 'node', outcome: 'ran', reason: null, log: '', test: { version: '2.17.1', status: 'complete', reason: null, routes: { known: 5, answered: 4, behindLogin: 1 }, problems: [], ...extra },
});
const test = (status: LiveTest['status'], extra: Partial<LiveTest> = {}): LiveTest => ({ id: 't', commitSha: SHA, status, createdAt: '2026-12-30T10:00:00Z', startedAt: null, finishedAt: null, result: null, error: null, ...extra });
const done = (...apps: LiveAppRun[]) => test('done', { finishedAt: '2026-12-30T10:10:00Z', result: { apps } });
const answer = (extra: Partial<LiveTestsResponse> = {}): LiveTestsResponse => ({ repository: 'o/r', scannedCommit: SHA, approved: { profileId: 'p', commitSha: SHA }, latest: null, lastResult: null, left: 20, monthly: 20, ...extra });
const onResult = vi.fn();
const opened = vi.fn();
const show = async (extra: Partial<LiveTestsResponse> = {}, role: ProjectRole = 'owner') => {
  getLiveTests.mockResolvedValue(answer(extra));
  const view = render(<MemoryRouter><LiveTestPanel projectId="x" role={role} onResult={onResult} openFinding={(id) => (id === 'gone' ? null : () => opened(id))} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  return view;
};
const button = () => screen.getByRole('button', { name: /live test|Test running/ }) as HTMLButtonElement;

beforeEach(() => { getLiveTests.mockReset(); startLiveTest.mockReset().mockResolvedValue({}); onResult.mockReset(); opened.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('starts a test of what was approved, and looks again until it has ended', async () => {
  await show();
  expect(screen.getByText('Not tested yet')).toBeTruthy();
  getLiveTests.mockResolvedValue(answer({ latest: test('queued') }));
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(button()); });
  expect(startLiveTest).toHaveBeenCalledWith('x', 'p');
  expect(button().disabled).toBe(true);
  expect(screen.getByText(/Waiting to start/)).toBeTruthy();
  getLiveTests.mockResolvedValue(answer({ latest: done(tested()), lastResult: done(tested()) }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(screen.getByText('Tested')).toBeTruthy();
  const calls = getLiveTests.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(getLiveTests).toHaveBeenCalledTimes(calls);
});

it.each<[string, Partial<LiveTestsResponse>, ProjectRole, RegExp]>([
  ['nothing is approved', { approved: null }, 'owner', /not approved to run/],
  ['the person may not', {}, 'editor', /Only owners and admins/],
  ['the month is used up', { left: 0 }, 'owner', /used its 20 live tests/],
])('cannot start when %s, and says why', async (_name, extra, role, reason) => {
  await show(extra, role);
  expect(button().disabled).toBe(true);
  expect(screen.getByText(reason)).toBeTruthy();
});

it('says why a test did not start', async () => {
  await show();
  startLiveTest.mockRejectedValue(new ApiError(409, 'A live test is already running for this project.'));
  fireEvent.click(button());
  expect((await screen.findByRole('alert')).textContent).toContain('already running');
});

it('never shows an app that could not be tested as tested', async () => {
  const broken: LiveAppRun = { ...tested(), root: 'api', outcome: 'could_not_test', reason: 'It did not answer.', log: 'boom', test: null };
  await show({ lastResult: done(broken, tested({ status: 'partial', reason: 'ZAP ran out of time.' }), tested({ status: 'failed', reason: 'ZAP ended without a report.' })) });
  expect(screen.queryByText('Tested')).toBeNull();
  expect(screen.getAllByText('Could not test')).toHaveLength(2);
  expect(screen.getByText('Partly tested')).toBeTruthy();
  for (const text of ['It did not answer.', 'ZAP ran out of time.', 'ZAP ended without a report.', 'boom']) expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getAllByText(/no problems/)).toHaveLength(1);
});

it('does not call an app safe when nothing was found, and says what was not reached', async () => {
  await show({ lastResult: done(tested()) });
  expect(screen.getByText(/does not mean the running app is safe/)).toBeTruthy();
  expect(screen.getByText(/4 of 5 known routes answered. 1 asked for a login/)).toBeTruthy();
});

it('does not count an error of the whole app as a route', async () => {
  const shared = { ...problem, fingerprint: 'g', path: 'any address', file: null, line: null };
  const api = { version: '4', status: 'complete' as const, reason: null, routes: { known: 5, tested: 3 }, problems: [shared, { ...problem, fingerprint: 'h' }] };
  await show({ lastResult: done({ ...tested(), api }) });
  expect(screen.getByText(/tried 3 of 5 known routes. 1 gave a server error. The app also gives one at any address/)).toBeTruthy();
});

it('shows what unexpected values did, and is only as good as the weaker test', async () => {
  const api = { version: '4', status: 'partial' as const, reason: 'The app stopped during the test.', routes: { known: 5, tested: 3 }, problems: [{ ...problem, fingerprint: 'g', title: 'Server error on an unexpected value', attack: 'POST /orders' }] };
  await show({ lastResult: done({ ...tested({ problems: [problem] }), api }) });
  expect(screen.getByText('Partly tested')).toBeTruthy();
  expect(screen.getByText(/tried 3 of 5 known routes. 1 gave a server error/)).toBeTruthy();
  expect(screen.getByText('Server error on an unexpected value')).toBeTruthy();
  expect(liveProblems(onResult.mock.lastCall![0])).toHaveLength(2);
});

it('links a problem to findings in the code, says how sure it is, and why there is no link', async () => {
  const link = (findingId: string, confidence: 'High' | 'Low') => ({ findingId, title: `Finding ${findingId}`, file: 'routes.js', line: 5, confidence, why: `Why ${findingId}` });
  await show({ lastResult: done(tested({ problems: [
    { ...problem, match: { links: [link('one', 'High'), link('gone', 'Low')], reason: null } },
    { ...problem, fingerprint: 'g', match: { links: [], reason: 'Nothing is in this code.' } },
  ] })) });
  expect(screen.getByText(/Likely the cause/)).toBeTruthy();
  expect(screen.getByText('Not matched. Nothing is in this code.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Finding one', hidden: true }));
  expect(opened).toHaveBeenCalledWith('one');
  expect(screen.queryByRole('button', { name: 'Finding gone', hidden: true })).toBeNull();
});

it('says what changed since the test before, without calling anything fixed', async () => {
  const commitSha = 'b'.repeat(40);
  await show({ lastResult: done({ ...tested({ problems: [problem] }), since: { test: { commitSha, comparable: true, added: ['f'], missing: ['x'], same: [] } } }) });
  expect(screen.getByText('New')).toBeTruthy();
  expect(screen.getByText(/1 new, 1 not seen again. Not seen again does not mean fixed/)).toBeTruthy();
  cleanup();
  await show({ lastResult: done({ ...tested({ status: 'partial', reason: 'x' }), since: { test: { commitSha, comparable: true, added: [], missing: null, same: [] } } }) });
  expect(screen.getByText(/what is gone cannot be told/)).toBeTruthy();
  cleanup();
  await show({ lastResult: done({ ...tested(), since: { test: { commitSha, comparable: false, reason: 'The two tests differ in the login.' } } }) });
  expect(screen.getByText(/Not compared with the test of/)).toBeTruthy();
});

it('says what a login opened, and offers one when it is missing', async () => {
  await show({ lastResult: done(tested()) });
  expect(screen.getByText(/You can add a test account/)).toBeTruthy();
  cleanup();
  await show({ lastResult: done(tested({ routes: { known: 5, answered: 4, behindLogin: 1 }, login: { ok: true, opened: 3 } })) });
  expect(screen.getByText(/Bankai logged in, which opened 3 routes. 1 refused the test account/)).toBeTruthy();
  expect(screen.queryByText(/You can add a test account/)).toBeNull();
});

it('says when routes returned only server errors', async () => {
  await show({ lastResult: done(tested({ routes: { known: 5, answered: 3, behindLogin: 0, failing: 2 } })) });
  expect(screen.getByText(/3 of 5 known routes answered. 2 returned only server errors, so they were probably not really tested/)).toBeTruthy();
});

it('shows a problem with its place in the code, and the app\'s own text only as text', async () => {
  const { container } = await show({ scannedCommit: 'b'.repeat(40), lastResult: done(tested({ problems: [problem] })) });
  expect(screen.getByText('SQL Injection')).toBeTruthy();
  expect(screen.getByText('GET /users/:id')).toBeTruthy();
  expect(screen.getByText('routes.js:4')).toBeTruthy();
  expect(screen.getByText('<img src=x>')).toBeTruthy();
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText(/a newer commit was scanned/)).toBeTruthy();
  expect(liveProblems(onResult.mock.lastCall![0])).toHaveLength(1);
});

it('keeps the last result when a later test failed, and says so', async () => {
  await show({ latest: test('failed', { error: 'The test was interrupted.' }), lastResult: done(tested()) });
  expect(screen.getByText(/The test was interrupted/)).toBeTruthy();
  expect(screen.getByText('Tested')).toBeTruthy();
  expect(button().disabled).toBe(false);
});

it("says what the app's own description added, and what it could not find or read", async () => {
  const described = { from: ['docs/openapi.yaml'], unreadable: ['swagger.json'], added: 2, unconfirmed: 1, cut: false };
  await show({ lastResult: done({ ...tested(), described }) });
  const line = screen.getByText(/The app describes its routes/);
  expect(line.textContent).toBe('The app describes its routes in docs/openapi.yaml. It added 2 routes that the code did not show. 1 route in it could not be found in the running app, and was not tested. Bankai could not read swagger.json.');
});

it('shows what a browser saw, and is only as good as the weakest test', async () => {
  const browser = { version: 'x', status: 'partial' as const, reason: '1 address did not open.', pages: 3, added: 1, problems: [{ ...problem, title: 'In the page' }] };
  const { unmount } = await show({ lastResult: done({ ...tested(), browser }) });
  expect(screen.getByText('Partly tested')).toBeTruthy();
  expect(screen.getByText('1 address did not open.')).toBeTruthy();
  expect(screen.getByText(/Bankai opened 3 pages/).textContent).toContain('1 ran as code. It clicked nothing. The pages use 1 route that Bankai did not know.');
  expect(screen.getByText('In the page')).toBeTruthy();
  expect(liveProblems(done({ ...tested(), browser }))).toHaveLength(1);
  unmount();
  await show({ lastResult: done({ ...tested(), browser: { ...browser, status: 'complete', reason: null, pages: 0, added: 0, problems: [] } }) });
  expect(screen.getByText(/nothing to test in a browser/)).toBeTruthy();
});

it('shows which code ran, without changing how well the app was tested', async () => {
  await show({ lastResult: done({ ...tested(), trace: { status: 'partial', reason: 'Time ran out before every route was called.', routes: [{ method: 'GET', path: '/users', files: ['server.js', 'lib/users.js'] }] } }) });
  expect(screen.getByText('Tested')).toBeTruthy();
  expect(screen.getByText(/Time ran out/)).toBeTruthy();
  expect(screen.getByText('Recorded for 1 of 5 known routes')).toBeTruthy();
  // They were not called, so nothing is known about them.
  expect(screen.queryByText(/nothing to record/)).toBeNull();
  expect(screen.getByText(/lib\/users.js/)).toBeTruthy();
});

it('says how many routes gave nothing to record', async () => {
  await show({ lastResult: done({ ...tested({ routes: { known: 2, answered: 1, behindLogin: 0 } }), trace: { status: 'complete', reason: null, routes: [{ method: 'GET', path: '/users', files: ['server.js'] }] } }) });
  expect(screen.getByText('Recorded for 1 of 2 known routes')).toBeTruthy();
  expect(screen.getByText(/The other one gave nothing to record/)).toBeTruthy();
});

it('does not speak of missing routes when every route was recorded', async () => {
  await show({ lastResult: done({ ...tested({ routes: { known: 1, answered: 1, behindLogin: 0 } }), trace: { status: 'complete', reason: null, routes: [{ method: 'GET', path: '/users', files: ['server.js'] }] } }) });
  expect(screen.getByText('Recorded for 1 route')).toBeTruthy();
  expect(screen.queryByText(/nothing to record/)).toBeNull();
});
