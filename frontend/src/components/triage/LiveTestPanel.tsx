import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, getLiveTests, startLiveTest, type LiveAppRun, type LiveProblem, type LiveSince, type LiveTest, type LiveTestsResponse, type ProjectRole } from '../../lib/api';
import { canManageProject } from '../../lib/roles';
import { displayFindingTitle, LINK_LABEL, sevBadgeClass } from './finding-rules';
import './LiveTestPanel.css';

const POLL_MS = 10_000;
const active = (test: LiveTest | null | undefined) => test?.status === 'queued' || test?.status === 'running';
const time = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const messageOf = (reason: unknown, fallback: string) => (reason instanceof ApiError ? reason.message : fallback);

/** Opens a finding of the code. It gives nothing for a finding that is not there any more. */
type OpenFinding = (id: string) => (() => void) | null;

/** Starts a live test and shows what the last one found. Its results are not findings: they make no tickets. */
export default function LiveTestPanel({ projectId, role, onResult, openFinding }: { projectId: string; role: ProjectRole | undefined; onResult: (test: LiveTest | null | undefined) => void; openFinding: OpenFinding }) {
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
  const loaded = data !== null;
  // Until the tests are loaded, nobody knows whether there is a result.
  useEffect(() => { onResult(loaded ? result : undefined); return () => onResult(undefined); }, [onResult, loaded, result]);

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
          <p className="triage-panel-hint">Bankai starts the approved app in a sandbox without internet access, opens its pages in a browser and attacks it with ZAP. Then Schemathesis sends its routes values they do not expect. This takes up to 20 minutes.</p>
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

      {data && (result ? <Result test={result} openFinding={openFinding} outdated={data.scannedCommit !== result.commitSha} /> : !running && (
        <div className="ws-empty">
          <div className="ws-empty-title">Not tested yet</div>
          <div className="ws-empty-body">Bankai does not know whether the running app has problems.</div>
        </div>
      ))}
    </section>
  );
}

function Result({ test, outdated, openFinding }: { test: LiveTest; outdated: boolean; openFinding: OpenFinding }) {
  return (
    <div className="ws-card live-test-result">
      <p className="live-test-meta">
        Tested {time(test.finishedAt ?? test.createdAt)} · commit <code>{test.commitSha.slice(0, 7)}</code>{outdated && ' · a newer commit was scanned since then'}
      </p>
      {test.result!.apps.map((app, index) => <AppResult key={`${app.ecosystem}:${app.root}:${index}`} app={app} openFinding={openFinding} />)}
    </div>
  );
}

const STATUS = {
  complete: ['Tested', 'ws-badge--pill-blue'],
  partial: ['Partly tested', 'ws-badge--medium'],
  failed: ['Could not test', 'ws-badge--medium'],
} as const;

/** Only as good as the weakest of the tests. */
function statusOf({ test, api, browser }: LiveAppRun): keyof typeof STATUS {
  if (!test) return 'failed';
  return [api, browser].every((part) => !part || part.status === test.status) ? test.status : 'partial';
}

/** A problem that is missing now is not called fixed: a test cannot show that. */
function Since({ since }: { since: LiveSince | undefined }) {
  if (!since) return null;
  const before = <code>{since.commitSha.slice(0, 7)}</code>;
  if (!since.comparable) return <p className="live-test-reach">Not compared with the test of {before}. {since.reason}</p>;
  return (
    <p className="live-test-reach">
      Since the test of {before}: {since.added ? `${since.added.length} new` : 'what is new cannot be told, because that test was not complete'}
      {', '}{since.missing ? `${since.missing.length} not seen again` : 'what is gone cannot be told, because this test was not complete'}.
      {(since.missing?.length ?? 0) > 0 && ' Not seen again does not mean fixed.'}
    </p>
  );
}

function DescribedRoutes({ of: { from, unreadable, added, unconfirmed, cut } }: { of: NonNullable<LiveAppRun['described']> }) {
  const routes = (count: number) => `${count} ${count === 1 ? 'route' : 'routes'}`;
  return (
    <p className="live-test-reach">
      {from.length > 0 && <>The app describes its routes in <code>{from.join(', ')}</code>. {added === 0 ? 'It added none that Bankai did not know.' : `It added ${routes(added)} that the code did not show.`}</>}
      {unconfirmed > 0 && ` ${routes(unconfirmed)} in it could not be found in the running app, and ${unconfirmed === 1 ? 'was' : 'were'} not tested.`}
      {cut && ' It has more routes than Bankai looks at.'}
      {unreadable.length > 0 && <> Bankai could not read <code>{unreadable.join(', ')}</code>.</>}
    </p>
  );
}

/** What the backend writes instead of an address when a problem is not about one route. */
const ANY_ADDRESS = 'any address';

function AppResult({ app, openFinding }: { app: LiveAppRun; openFinding: OpenFinding }) {
  const { test, api, browser } = app;
  const [label, badge] = STATUS[statusOf(app)];
  const ofRoutes = api?.problems.filter((problem) => problem.path !== ANY_ADDRESS).length ?? 0;
  const unrecorded = test && app.trace ? test.routes.known - app.trace.routes.length : 0;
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
          {test.routes.known === 0 ? 'No routes were known, so ZAP followed links only.' : `${test.routes.answered} of ${test.routes.known} known routes answered.`}
          {test.login?.ok && ` Bankai logged in, which opened ${test.login.opened} ${test.login.opened === 1 ? 'route' : 'routes'}.`}
          {test.routes.behindLogin > 0 && (test.login?.ok
            ? ` ${test.routes.behindLogin} refused the test account, so what is behind ${test.routes.behindLogin === 1 ? 'it' : 'them'} was not tested.`
            : ` ${test.routes.behindLogin} asked for a login, so what is behind it was not tested.`)}
          {test.routes.behindLogin > 0 && !test.login && ' You can add a test account in Settings under “How it runs”.'}
          {(test.routes.failing ?? 0) > 0 && ` ${test.routes.failing} returned only server errors, so ${test.routes.failing === 1 ? 'it was' : 'they were'} probably not really tested.`}
        </p>
      )}
      {test && test.status !== 'failed' && app.described && <DescribedRoutes of={app.described} />}
      {test && test.status !== 'failed' && <Since since={app.since?.test} />}
      {test && test.status !== 'failed' && (test.problems.length === 0
        ? <p className="live-test-reach">ZAP reported no problems. This does not mean the running app is safe.</p>
        : (
          <>
            <p className="live-test-reach">ZAP can be wrong. Check a problem before you change code for it.</p>
            <Problems of={test.problems} since={app.since?.test} openFinding={openFinding} />
          </>
        ))}
      {browser && (
        <div className="live-test-part">
          <h5>In a browser</h5>
          {browser.reason && <p className="live-test-note is-warning">{browser.reason}</p>}
          {browser.status !== 'failed' && (
            <p className="live-test-reach">
              {browser.pages === 0 ? 'No address opened as a page, so there was nothing to test in a browser.' : `Bankai opened ${browser.pages} ${browser.pages === 1 ? 'page' : 'pages'} and put a marker into the inputs of their addresses. ${browser.problems.length === 0 ? 'None ran as code.' : `${browser.problems.length} ran as code.`} It clicked nothing.`}
              {browser.added > 0 && ` The pages use ${browser.added} ${browser.added === 1 ? 'route' : 'routes'} that Bankai did not know.`}
            </p>
          )}
          {browser.status !== 'failed' && <Since since={app.since?.browser} />}
          {browser.problems.length > 0 && <Problems of={browser.problems} since={app.since?.browser} openFinding={openFinding} />}
        </div>
      )}
      {api && (
        <div className="live-test-part">
          <h5>Unexpected values</h5>
          {api.reason && <p className="live-test-note is-warning">{api.reason}</p>}
          {api.status !== 'failed' && (
            <p className="live-test-reach">
              Schemathesis tried {api.routes.tested} of {api.routes.known} known routes. {api.problems.length === 0 ? 'It reported no server errors.' : `${ofRoutes || 'None'} gave a server error.`}
              {api.problems.length > ofRoutes && ' The app also gives one at any address, so that one is not about a route.'}
            </p>
          )}
          {api.status !== 'failed' && <Since since={app.since?.api} />}
          {api.problems.length > 0 && <Problems of={api.problems} since={app.since?.api} openFinding={openFinding} />}
        </div>
      )}
      {app.trace && (
        <div className="live-test-part">
          <h5>Code that ran</h5>
          {app.trace.reason && <p className="live-test-note is-warning">{app.trace.reason}</p>}
          {app.trace.routes.length > 0 && (
            <details className="live-test-log">
              <summary>Recorded for {unrecorded > 0 ? `${app.trace.routes.length} of ${test!.routes.known} known routes` : `${app.trace.routes.length} ${app.trace.routes.length === 1 ? 'route' : 'routes'}`}</summary>
              {unrecorded > 0 && app.trace.status === 'complete' && <p>{unrecorded === 1 ? 'The other one' : `The other ${unrecorded}`} gave nothing to record. A route that answers “not found” to a made-up value is left out, for example.</p>}
              <ul className="live-test-trace">{app.trace.routes.map((route) => <li key={`${route.method} ${route.path}`}><code>{route.method} {route.path}</code> {route.files.join(', ')}</li>)}</ul>
            </details>
          )}
        </div>
      )}
      {app.outcome === 'could_not_test' && app.log && (
        <details className="live-test-log"><summary>Last output of the app</summary><pre>{app.log}</pre></details>
      )}
    </div>
  );
}

function Problems({ of: problems, since, openFinding }: { of: LiveProblem[]; since: LiveSince | undefined; openFinding: OpenFinding }) {
  const added = new Set(since?.comparable ? since.added : []);
  return <ul className="live-test-problems">{problems.map((problem) => <li key={problem.fingerprint}><Problem problem={problem} isNew={added.has(problem.fingerprint)} openFinding={openFinding} /></li>)}</ul>;
}

function Problem({ problem, isNew, openFinding }: { problem: LiveProblem; isNew: boolean; openFinding: OpenFinding }) {
  const facts: [string, string | null][] = [
    ['Input', problem.input], ['Sent', problem.attack], ['Seen', problem.evidence],
    ['Code', problem.file && `${problem.file}${problem.line ? `:${problem.line}` : ''}`],
    ['Confidence', `${problem.confidence}${problem.cwe ? ` · ${problem.cwe}` : ''}`],
  ];
  return (
    <details className="live-test-problem">
      <summary>
        <span className={sevBadgeClass(problem.severity)}>{problem.severity}</span>
        <span className="live-test-problem-title">{problem.title}{isNew && <span className="ws-badge ws-badge--pill-blue live-test-new">New</span>}</span>
        <code>{problem.attack ? `${problem.method} ${problem.path}` : `${problem.places} ${problem.places === 1 ? 'page' : 'pages'}`}</code>
      </summary>
      <div className="live-test-problem-body">
        {problem.description && <p>{problem.description}</p>}
        <dl>{facts.map(([name, value]) => value && <div key={name}><dt>{name}</dt><dd>{name === 'Confidence' ? value : <code>{value}</code>}</dd></div>)}</dl>
        {problem.match && (
          <div className="live-test-links">
            <strong>Findings in the code</strong>
            {problem.match.links.length === 0 ? <p>Not matched. {problem.match.reason}</p> : (
              <ul>
                {problem.match.links.map((link) => {
                  const open = openFinding(link.findingId);
                  return (
                    <li key={link.findingId}>
                      {open ? <button type="button" className="live-test-link" onClick={open}>{displayFindingTitle(link.title)}</button> : <span>{displayFindingTitle(link.title)}</span>}
                      <span>{LINK_LABEL[link.confidence]} · <code>{link.file}{link.line ? `:${link.line}` : ''}</code></span>
                      <span className="live-test-why">{link.why}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
        {problem.solution && <p><strong>What helps:</strong> {problem.solution}</p>}
      </div>
    </details>
  );
}
