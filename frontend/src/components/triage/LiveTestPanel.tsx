import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, getLiveTests, startLiveTest, type LiveAppRun, type LiveProblem, type LiveTest, type LiveTestsResponse, type ProjectRole } from '../../lib/api';
import { canManageProject } from '../../lib/roles';
import { sevBadgeClass } from './finding-rules';
import './LiveTestPanel.css';

const POLL_MS = 10_000;
const active = (test: LiveTest | null | undefined) => test?.status === 'queued' || test?.status === 'running';
const problemsOf = (test: LiveTest | null) => test?.result?.apps.reduce((sum, app) => sum + (app.test?.problems.length ?? 0) + (app.api?.problems.length ?? 0), 0) ?? 0;
const time = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const messageOf = (reason: unknown, fallback: string) => (reason instanceof ApiError ? reason.message : fallback);

/** Starts a live test and shows what the last one found. Its results are not findings: they make no tickets. */
export default function LiveTestPanel({ projectId, role, onProblems }: { projectId: string; role: ProjectRole | undefined; onProblems: (count: number) => void }) {
  const [data, setData] = useState<LiveTestsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await getLiveTests(projectId));
      setLoadError(null);
    } catch (reason) { setLoadError(messageOf(reason, 'Could not load the live tests.')); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const running = active(data?.latest);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const result = data?.lastResult ?? null;
  const problems = problemsOf(result);
  useEffect(() => { onProblems(problems); return () => onProblems(0); }, [onProblems, problems]);

  const start = async () => {
    if (!data?.approved) return;
    setStarting(true);
    setStartError(null);
    try { await startLiveTest(projectId, data.approved.profileId); }
    catch (reason) { setStartError(messageOf(reason, 'Could not start the live test.')); }
    await load();
    setStarting(false);
  };

  const mayStart = canManageProject(role);
  const blocked = !data ? null
    : !data.repository ? 'Connect a GitHub repository first.'
    : !data.scannedCommit ? 'Scan the repository first.'
    : !data.approved ? <>The last scanned commit is not approved to run. <Link to="../settings">Review it in Settings</Link> under “How it runs”.</>
    : !mayStart ? 'Only owners and admins can start a live test.'
    : data.left <= 0 ? `This project has used its ${data.monthly} live tests for this month.` : null;

  return (
    <section className="live-test" aria-labelledby="live-test-title">
      <div className="ws-header-row">
        <div className="triage-panel-intro">
          <h3 id="live-test-title" className="triage-panel-title">Found in the running app</h3>
          <p className="triage-panel-hint">Bankai starts the approved app in a sandbox without internet access and attacks it with ZAP. Then Schemathesis sends its routes values they do not expect. This takes up to 20 minutes.</p>
        </div>
        <button type="button" className="ws-btn ws-btn-primary" disabled={!data || running || starting || blocked !== null} onClick={() => void start()}>
          {running ? 'Test running…' : starting ? 'Starting…' : 'Run live test'}
        </button>
      </div>

      {loadError && <p className="live-test-note is-error" role="alert">{loadError} {!data && <button type="button" className="live-test-retry" onClick={() => void load()}>Try again</button>}</p>}
      {startError && <p className="live-test-note is-error" role="alert">{startError}</p>}
      {!data && !loadError && <p className="live-test-note">Loading…</p>}
      {data && !running && (blocked
        ? <p className="live-test-note">{blocked}</p>
        : <p className="live-test-note">Tests commit <code>{data.approved!.commitSha.slice(0, 7)}</code>. {data.left} of {data.monthly} tests left this month.</p>)}

      <div role="status">
        {running && <p className="live-test-note is-running">{data!.latest!.status === 'queued' ? 'Waiting to start' : `Running since ${time(data!.latest!.startedAt ?? data!.latest!.createdAt)}`}, on commit <code>{data!.latest!.commitSha.slice(0, 7)}</code>. You can leave this page.</p>}
        {data?.latest?.status === 'failed' && <p className="live-test-note is-warning"><strong>The last test could not be done.</strong> {data.latest.error}</p>}
      </div>

      {data && (result ? <Result test={result} outdated={data.scannedCommit !== result.commitSha} /> : !running && (
        <div className="ws-empty">
          <div className="ws-empty-title">Not tested yet</div>
          <div className="ws-empty-body">Bankai does not know whether the running app has problems.</div>
        </div>
      ))}
    </section>
  );
}

function Result({ test, outdated }: { test: LiveTest; outdated: boolean }) {
  return (
    <div className="ws-card live-test-result">
      <p className="live-test-meta">
        Tested {time(test.finishedAt ?? test.createdAt)} · commit <code>{test.commitSha.slice(0, 7)}</code>{outdated && ' · a newer commit was scanned since then'}
      </p>
      {test.result!.apps.map((app, index) => <AppResult key={`${app.ecosystem}:${app.root}:${index}`} app={app} />)}
    </div>
  );
}

const STATUS = {
  complete: ['Tested', 'ws-badge--pill-blue'],
  partial: ['Partly tested', 'ws-badge--medium'],
  failed: ['Could not test', 'ws-badge--medium'],
} as const;

/** Only as good as the weaker of the two tests. */
function statusOf({ test, api }: LiveAppRun): keyof typeof STATUS {
  if (!test) return 'failed';
  return !api || api.status === test.status ? test.status : 'partial';
}

function AppResult({ app }: { app: LiveAppRun }) {
  const { test, api } = app;
  const [label, badge] = STATUS[statusOf(app)];
  const reason = test ? test.reason : app.reason ?? 'It was not tested.';
  return (
    <div className="live-test-app">
      <div className="live-test-app-head">
        <h4>{app.root === '.' ? 'Top folder' : app.root}</h4>
        <span className={`ws-badge ${badge}`}>{label}</span>
      </div>
      {reason && <p className="live-test-note is-warning">{reason}</p>}
      {test && test.status !== 'failed' && (
        <p className="live-test-reach">
          {test.routes.known === 0 ? 'No routes were known from the code, so ZAP followed links only.' : `${test.routes.answered} of ${test.routes.known} known routes answered.`}
          {test.login?.ok && ` Bankai logged in, which opened ${test.login.opened} ${test.login.opened === 1 ? 'route' : 'routes'}.`}
          {test.routes.behindLogin > 0 && (test.login?.ok
            ? ` ${test.routes.behindLogin} refused the test account, so what is behind ${test.routes.behindLogin === 1 ? 'it' : 'them'} was not tested.`
            : ` ${test.routes.behindLogin} asked for a login, so what is behind it was not tested.`)}
          {test.routes.behindLogin > 0 && !test.login && ' You can add a test account in Settings under “How it runs”.'}
          {(test.routes.failing ?? 0) > 0 && ` ${test.routes.failing} returned only server errors, so ${test.routes.failing === 1 ? 'it was' : 'they were'} probably not really tested.`}
        </p>
      )}
      {test && test.status !== 'failed' && (test.problems.length === 0
        ? <p className="live-test-reach">ZAP reported no problems. This does not mean the running app is safe.</p>
        : (
          <>
            <p className="live-test-reach">ZAP can be wrong. Check a problem before you change code for it.</p>
            <Problems of={test.problems} />
          </>
        ))}
      {api && (
        <div className="live-test-part">
          <h5>Unexpected values</h5>
          {api.reason && <p className="live-test-note is-warning">{api.reason}</p>}
          {api.status !== 'failed' && (
            <p className="live-test-reach">
              Schemathesis tried {api.routes.tested} of {api.routes.known} known routes. {api.problems.length === 0 ? 'It reported no server errors.' : `${api.problems.length} gave a server error.`}
            </p>
          )}
          {api.problems.length > 0 && <Problems of={api.problems} />}
        </div>
      )}
      {app.outcome === 'could_not_test' && app.log && (
        <details className="live-test-log"><summary>Last output of the app</summary><pre>{app.log}</pre></details>
      )}
    </div>
  );
}

function Problems({ of: problems }: { of: LiveProblem[] }) {
  return <ul className="live-test-problems">{problems.map((problem) => <li key={problem.fingerprint}><Problem problem={problem} /></li>)}</ul>;
}

function Problem({ problem }: { problem: LiveProblem }) {
  const facts: [string, string | null][] = [
    ['Input', problem.input], ['Sent', problem.attack], ['Seen', problem.evidence],
    ['Code', problem.file && `${problem.file}${problem.line ? `:${problem.line}` : ''}`],
    ['Confidence', `${problem.confidence}${problem.cwe ? ` · ${problem.cwe}` : ''}`],
  ];
  return (
    <details className="live-test-problem">
      <summary>
        <span className={sevBadgeClass(problem.severity)}>{problem.severity}</span>
        <span className="live-test-problem-title">{problem.title}</span>
        <code>{problem.attack ? `${problem.method} ${problem.path}` : `${problem.places} ${problem.places === 1 ? 'page' : 'pages'}`}</code>
      </summary>
      <div className="live-test-problem-body">
        {problem.description && <p>{problem.description}</p>}
        <dl>{facts.map(([name, value]) => value && <div key={name}><dt>{name}</dt><dd>{name === 'Confidence' ? value : <code>{value}</code>}</dd></div>)}</dl>
        {problem.solution && <p><strong>What helps:</strong> {problem.solution}</p>}
      </div>
    </details>
  );
}
