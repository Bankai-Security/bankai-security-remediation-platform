import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, approveRepositoryProfile, getRepositoryProfile, type ApprovedApp, type ApprovedLogin, type ProfiledApp, type ProjectRole, type RepositoryProfileResponse } from '../lib/api';
import { canManageProject } from '../lib/roles';
import './RepositoryProfile.css';

const COMMANDS = [['install', 'Install'], ['build', 'Build'], ['start', 'Start'], ['test', 'Test']] as const;
const MISSING = {
  start: 'No start command was found. Add one when you approve.',
  port: 'The port is not known. Add it when you approve.',
  lockfile: 'Versions are not locked, so each install can give different packages.',
  runtime: 'The repository does not say which language version it needs.',
};
const keyOf = (app: { root: string; ecosystem: string }) => `${app.ecosystem}:${app.root}`;

interface Draft { include: boolean; install: string; build: string; start: string; test: string; port: string; version: string; services: string[]; settings: Record<string, string>; login: LoginDraft; trace: boolean }

interface LoginDraft { on: boolean; path: string; format: ApprovedLogin['format']; userField: string; user: string; passwordField: string; password: string; signUp: boolean; signUpPath: string; signUpFields: string }

/** Starts from an approved login, else from the login and sign-up routes found in the code. It is never switched on by a guess. */
function loginDraftOf(app: ProfiledApp, approved: ApprovedLogin | null | undefined): LoginDraft {
  if (approved) {
    const password = approved.fields.find((field) => field.name === approved.passwordField);
    const user = approved.fields.find((field) => field !== password);
    return {
      on: true, path: approved.path, format: approved.format, userField: user?.name ?? '', user: user?.value ?? '', passwordField: approved.passwordField, password: password?.value ?? '',
      signUp: approved.signup !== null, signUpPath: approved.signup?.path ?? '', signUpFields: approved.signup?.fields.map((field) => `${field.name}=${field.value}`).join('\n') ?? '',
    };
  }
  const post = app.routes.filter((route) => route.method === 'POST' && route.mounted);
  const login = post.find((route) => /(log|sign)[-_]?in\b|\/token\b/i.test(route.path));
  const names = login?.inputs.map((input) => input.name) ?? [];
  const passwordField = names.find((name) => /pass|pwd/i.test(name)) ?? 'password';
  return {
    on: false, path: login?.path ?? '', format: 'json', userField: names.find((name) => name !== passwordField && /user|mail|login|name/i.test(name)) ?? 'email', user: 'bankai-test@example.com', passwordField, password: '',
    signUp: false, signUpPath: post.find((route) => /(sign[-_]?up|register)\b/i.test(route.path))?.path ?? '', signUpFields: '',
  };
}

function approvedLogin(draft: LoginDraft): ApprovedLogin | null {
  if (!draft.on) return null;
  return {
    path: draft.path.trim(), format: draft.format, passwordField: draft.passwordField.trim(),
    fields: [{ name: draft.userField.trim(), value: draft.user }, { name: draft.passwordField.trim(), value: draft.password }],
    signup: draft.signUp ? {
      path: draft.signUpPath.trim(),
      fields: draft.signUpFields.split('\n').filter((line) => line.trim()).map((line) => { const [name, ...value] = line.split('='); return { name: name!.trim(), value: value.join('=').trim() }; }),
    } : null,
  };
}

/** Starts from an approval when there is one, else from the guess. Services are never switched on by a guess. */
function draftOf(app: ProfiledApp, approved: ApprovedApp | undefined, include: boolean): Draft {
  if (approved) {
    return {
      include, install: approved.install ?? '', build: approved.build ?? '', start: approved.start, test: approved.test ?? '', port: String(approved.port),
      version: approved.version ?? app.version?.value ?? '', services: approved.services.filter((name) => app.services.some((service) => service.name === name)),
      settings: Object.fromEntries(approved.settings.filter((setting) => app.settings.some((item) => item.name === setting.name)).map((setting) => [setting.name, setting.value])),
      login: loginDraftOf(app, approved.login), trace: approved.trace ?? false,
    };
  }
  return {
    include, install: app.install?.value ?? '', build: app.build?.value ?? '', start: app.start?.value ?? '', test: app.test?.value ?? '', port: String(app.port?.value ?? ''),
    version: app.version?.value ?? '', services: [], settings: {}, login: loginDraftOf(app, null), trace: false,
  };
}

export default function RepositoryProfile({ projectId, role }: { projectId: string; role: ProjectRole }) {
  const [data, setData] = useState<RepositoryProfileResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setData(await getRepositoryProfile(projectId)); }
    catch (reason) { setError(reason instanceof ApiError ? reason.message : 'Could not load the repository profile.'); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const current = data?.current ?? null;
  const apps = current?.profile.apps ?? [];
  const supported = apps.filter((app) => app.supported);
  const approval = current?.approval ?? null;
  const mayApprove = canManageProject(role);

  const startEditing = () => {
    const known = approval?.apps ?? data?.suggested ?? [];
    setDrafts(Object.fromEntries(supported.map((app) => {
      const approved = known.find((item) => keyOf(item) === keyOf(app));
      return [keyOf(app), draftOf(app, approved, approved ? true : known.length === 0 && !app.versionProblem)];
    })));
    setError(null);
    setEditing(true);
  };
  const change = (key: string, part: Partial<Draft>) => setDrafts((all) => ({ ...all, [key]: { ...all[key]!, ...part } }));

  const save = async (approved: ApprovedApp[]) => {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await approveRepositoryProfile(projectId, current.id, approved);
      setData((old) => old && old.current ? { ...old, current: { ...old.current, approval: result.approval } } : old);
      setEditing(false);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : 'Could not save the approval.');
      if (reason instanceof ApiError && reason.status === 409) { setEditing(false); await load(); setError(reason.message); }
    } finally { setBusy(false); }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const chosen = supported.filter((app) => drafts[keyOf(app)]?.include);
    if (!chosen.length) { setError('Choose at least one app, or cancel.'); return; }
    void save(chosen.map((app) => {
      const draft = drafts[keyOf(app)]!;
      return {
        root: app.root, ecosystem: app.ecosystem as ApprovedApp['ecosystem'], install: draft.install.trim() || null, build: draft.build.trim() || null, start: draft.start.trim(),
        test: draft.test.trim() || null, port: Number(draft.port), version: draft.version, services: draft.services,
        settings: Object.entries(draft.settings).flatMap(([name, value]) => (value.trim() ? [{ name, value: value.trim() }] : [])),
        login: approvedLogin(draft.login), trace: draft.trace,
      };
    }));
  };

  const empty = !data ? null
    : !data.repository ? 'Connect a GitHub repository first.'
    : !data.scannedCommit ? 'Scan the repository to find out how it is built and run.'
    : !current ? 'The last scanned commit has no profile. Scan the repository again to make one.'
    : !apps.length ? 'No project was found in this repository. Bankai looks for a package.json, requirements.txt, pyproject.toml or Pipfile.' : null;

  return (
    <section className="ws-card settings-section" aria-labelledby="repository-profile-title">
      <div className="settings-section-header" style={{ marginBottom: 0 }}>
        <div>
          <div className="ws-card-eyebrow">Repository</div>
          <h2 id="repository-profile-title" className="settings-h2" style={{ marginBottom: 6 }}>How it runs</h2>
        </div>
        {current && supported.length > 0 && <span className={`ws-badge ${approval ? 'ws-badge--pill-green' : 'ws-badge--medium'}`}>{approval ? 'Approved' : 'Not approved'}</span>}
      </div>
      <p className="ws-card-hint">
        Bankai reads this from the files of the last scanned commit. These are guesses until you approve them. Bankai runs only what you approve, in a sandbox, when an owner or admin starts a live test from AI Triage. Each new commit needs a new approval.
      </p>
      {error && <div className="settings-jira-error" role="alert">{error}</div>}
      {!data && !error && <p className="ws-card-hint">Loading…</p>}
      {!data && error && <button type="button" className="ws-btn ws-btn-secondary" onClick={() => void load()}>Try again</button>}
      {empty && <p className="ws-card-hint">{empty}</p>}

      {current && apps.length > 0 && (
        <form onSubmit={submit}>
          <p className="ws-card-hint">
            Commit <code>{current.commitSha.slice(0, 7)}</code>{approval && <> · approved {new Date(approval.approvedAt).toLocaleDateString()}</>}{current.profile.incomplete && <> · {current.profile.incomplete}</>}
          </p>
          <ul className="repo-profile-apps">
            {apps.map((app) => (
              <li key={keyOf(app)} className="repo-profile-app">
                <AppSummary app={app} />
                {app.supported && (editing && drafts[keyOf(app)]
                  ? <AppForm app={app} versions={data!.versions[app.ecosystem as ApprovedApp['ecosystem']]} draft={drafts[keyOf(app)]!} onChange={(part) => change(keyOf(app), part)} />
                  : <AppFacts app={app} approved={approval?.apps.find((item) => keyOf(item) === keyOf(app))} partly={approval !== null} />)}
              </li>
            ))}
          </ul>
          {/* The keys keep these buttons apart. As one button, "Change approval" became the submit button while it was clicked, and saved at once. */}
          {editing ? (
            <div key="editing" className="settings-jira-actions">
              <button type="submit" className="ws-btn ws-btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Approve for this commit'}</button>
              <button type="button" className="ws-btn ws-btn-secondary" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
            </div>
          ) : supported.length > 0 && (
            <div key="reading" className="settings-jira-actions">
              <button type="button" className="ws-btn ws-btn-secondary" disabled={!mayApprove || busy} onClick={startEditing}>{approval ? 'Change approval' : 'Review and approve'}</button>
              {approval && <button type="button" className="settings-jira-toggle-link" disabled={!mayApprove || busy} onClick={() => void save([])}>Withdraw approval</button>}
              {!mayApprove && <span className="settings-jira-synced">Only owners and admins can approve this.</span>}
            </div>
          )}
        </form>
      )}
    </section>
  );
}

const language = (app: ProfiledApp) => (app.ecosystem === 'node' ? 'Node.js' : 'Python');

function AppSummary({ app }: { app: ProfiledApp }) {
  return (
    <div className="repo-profile-head">
      <div className="repo-profile-title">
        <h3>{app.name}</h3>
        <code>{app.root === '.' ? 'top folder' : app.root}</code>
      </div>
      <span className="ws-badge ws-badge--low">{app.supported ? app.framework?.value : 'Not supported'}</span>
      {!app.supported && <p className="ws-card-hint repo-profile-reason">{app.reason}</p>}
    </div>
  );
}

function AppFacts({ app, approved, partly }: { app: ProfiledApp; approved: ApprovedApp | undefined; partly: boolean }) {
  const rows: [string, string | number | null | undefined, string | undefined][] = [
    ...COMMANDS.map(([key, label]): [string, string | null | undefined, string | undefined] => [label, approved ? approved[key] : app[key]?.value, app[key]?.from]),
    ['Port', approved ? approved.port : app.port?.value, app.port?.from],
  ];
  const version = approved?.version ?? app.version?.value;
  const guessed = (label: string) => (label === 'Port' ? app.port?.value : app[label.toLowerCase() as 'install']?.value) ?? null;
  return (
    <>
      {partly && !approved && <p className="ws-card-hint">Not part of the approval.</p>}
      <dl className="repo-profile-facts">
        {rows.map(([label, value, from]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value ? <code>{value}</code> : <span className="repo-profile-none">{approved ? 'None' : 'Not found'}</span>}</dd>
            <dd className="repo-profile-from">{approved ? ((value ?? null) === guessed(label) ? 'Approved as found' : 'Approved, differs from what was found') : from && `from ${from}`}</dd>
          </div>
        ))}
        <div>
          <dt>Version</dt>
          <dd>{version ? <code>{language(app)} {version}</code> : <span className="repo-profile-none">{app.versionProblem ? 'None fits' : 'Not found'}</span>}</dd>
          <dd className="repo-profile-from">{approved?.version ? (approved.version === app.version?.value ? 'Approved as found' : 'Approved, differs from what was found') : app.version && `from ${app.version.from}`}</dd>
        </div>
        <div>
          <dt>Needs</dt>
          <dd>{app.services.length ? app.services.map((service) => service.name).join(', ') : <span className="repo-profile-none">No database or queue found</span>}</dd>
          <dd className="repo-profile-from">{approved ? `Allowed: ${approved.services.join(', ') || 'none'}` : app.services.map((service) => service.from).join(', ')}</dd>
        </div>
      </dl>
      {approved?.login && (
        <p className="ws-card-hint">Logs in at <code>{approved.login.path}</code> with a test account{approved.login.signup && <>, created at <code>{approved.login.signup.path}</code></>}.</p>
      )}
      {approved?.trace && <p className="ws-card-hint">Records which code answers each route.</p>}
      {app.versionProblem && <p className="repo-profile-missing repo-profile-problem">{app.versionProblem} It will probably not start until that is fixed in the repository.</p>}
      {!approved && app.missing.length > 0 && <ul className="repo-profile-missing">{app.missing.map((item) => <li key={item}>{MISSING[item]}</li>)}</ul>}
      {app.settings.length > 0 && (
        <details className="repo-profile-more">
          <summary>{app.settings.length} {app.settings.length === 1 ? 'setting' : 'settings'} the code reads ({app.settings.filter((item) => !item.optional).length} without a default)</summary>
          <ul>{app.settings.map((item) => <li key={item.name}><code>{item.name}</code>{item.secret && ' · looks secret'}{!item.optional && ' · no default found'}{approved?.settings.some((setting) => setting.name === item.name) && ' · test value set'} <span className="repo-profile-from">{item.from}</span></li>)}</ul>
        </details>
      )}
      {app.routes.length > 0 && (
        <details className="repo-profile-more">
          <summary>{app.routes.length} {app.routes.length === 1 ? 'route' : 'routes'} found in the code</summary>
          {app.routes.some((route) => !route.mounted) && <p className="ws-card-hint">For routes marked “part of the address”, Bankai could not tell what comes in front.</p>}
          <ul>{app.routes.map((route) => <li key={`${route.file}:${route.line}:${route.method}:${route.path}`}><code>{route.method} {route.path}</code>{!route.mounted && ' · part of the address'}{route.inputs.length > 0 && ` · reads ${route.inputs.map((input) => input.name).join(', ')}`} <span className="repo-profile-from">{route.file}:{route.line}</span></li>)}</ul>
        </details>
      )}
    </>
  );
}

function AppForm({ app, versions, draft, onChange }: { app: ProfiledApp; versions: string[]; draft: Draft; onChange: (part: Partial<Draft>) => void }) {
  const id = `repo-profile-${keyOf(app)}`;
  return (
    <fieldset className="repo-profile-form">
      <legend>Setup of {app.name}</legend>
      <label className="repo-profile-check"><input type="checkbox" checked={draft.include} onChange={(event) => onChange({ include: event.target.checked })} /> Include {app.name}</label>
      {draft.include && (
        <>
          <div className="repo-profile-inputs">
            {COMMANDS.map(([key, label]) => (
              <div key={key} className="settings-jira-field">
                <label htmlFor={`${id}-${key}`} className="settings-field-label">{label} command{key !== 'start' && ' (optional)'}</label>
                <input id={`${id}-${key}`} className="settings-jira-input" value={draft[key]} maxLength={300} required={key === 'start'} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ [key]: event.target.value })} />
              </div>
            ))}
            <div className="settings-jira-field">
              <label htmlFor={`${id}-version`} className="settings-field-label">{language(app)} version</label>
              <select id={`${id}-version`} className="settings-jira-input" value={draft.version} required onChange={(event) => onChange({ version: event.target.value })}>
                {!draft.version && <option value="">Choose…</option>}
                {[...versions].sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((version) => <option key={version} value={version}>{version}</option>)}
              </select>
            </div>
            <div className="settings-jira-field">
              <label htmlFor={`${id}-port`} className="settings-field-label">Port</label>
              <input id={`${id}-port`} type="number" min={1} max={65535} className="settings-jira-input" value={draft.port} required onChange={(event) => onChange({ port: event.target.value })} />
            </div>
          </div>
          {app.versionProblem && <p className="ws-card-hint repo-profile-warning">{app.versionProblem}</p>}
          <p className="ws-card-hint repo-profile-warning">Do not put real passwords or keys in this form. Everyone in this project can read it.</p>
          {app.services.map((service) => (
            <label key={service.name} className="repo-profile-check">
              <input type="checkbox" checked={draft.services.includes(service.name)} onChange={(event) => onChange({ services: event.target.checked ? [...draft.services, service.name] : draft.services.filter((name) => name !== service.name) })} />
              Allow an empty test {service.name} beside it
            </label>
          ))}
          <LoginForm app={app} id={id} draft={draft.login} onChange={(part) => onChange({ login: { ...draft.login, ...part } })} />
          <label className="repo-profile-check">
            <input type="checkbox" checked={draft.trace} onChange={(event) => onChange({ trace: event.target.checked })} /> Record which code answers each route
          </label>
          {draft.trace && <p className="ws-card-hint">After the tests, Bankai starts the app once more with a recorder inside it. This links problems to findings in other files, and adds up to three minutes.</p>}
          {app.settings.length > 0 && (
            <details className="repo-profile-more" open={app.settings.some((item) => !item.optional)}>
              <summary>Test values for {app.settings.length} {app.settings.length === 1 ? 'setting' : 'settings'}</summary>
              <p className="ws-card-hint">Use made-up values only. A setting you leave empty is not set, except the port and the address of a test database.</p>
              <div className="repo-profile-inputs">
                {[...app.settings].sort((a, b) => Number(a.optional) - Number(b.optional)).map((item) => (
                  <div key={item.name} className="settings-jira-field">
                    <label htmlFor={`${id}-setting-${item.name}`} className="settings-field-label">{item.name}{!item.optional && ' (no default found)'}</label>
                    <input id={`${id}-setting-${item.name}`} className="settings-jira-input" value={draft.settings[item.name] ?? ''} maxLength={500} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ settings: { ...draft.settings, [item.name]: event.target.value } })} />
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </fieldset>
  );
}

function LoginForm({ app, id, draft, onChange }: { app: ProfiledApp; id: string; draft: LoginDraft; onChange: (part: Partial<LoginDraft>) => void }) {
  const input = (key: 'path' | 'userField' | 'user' | 'passwordField' | 'password' | 'signUpPath', label: string, address = false) => (
    <div className="settings-jira-field">
      <label htmlFor={`${id}-login-${key}`} className="settings-field-label">{label}</label>
      <input id={`${id}-login-${key}`} className="settings-jira-input" value={draft[key]} required maxLength={300} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ [key]: event.target.value })}
        {...(address ? { list: `${id}-login-routes`, pattern: '/[^ ]*', title: 'Starts with / and has no spaces' } : {})} />
    </div>
  );
  return (
    <>
      <label className="repo-profile-check">
        <input type="checkbox" checked={draft.on} onChange={(event) => onChange({ on: event.target.checked })} /> Log in with a test account during a live test
      </label>
      {draft.on && (
        <>
          <p className="ws-card-hint">Use a made-up account, never a real one. It is only used inside the sandbox.</p>
          <datalist id={`${id}-login-routes`}>{app.routes.filter((route) => route.method === 'POST').map((route) => <option key={`${route.file}:${route.line}`} value={route.path} />)}</datalist>
          <div className="repo-profile-inputs">
            {input('path', 'Login address', true)}
            <div className="settings-jira-field">
              <label htmlFor={`${id}-login-format`} className="settings-field-label">Sent as</label>
              <select id={`${id}-login-format`} className="settings-jira-input" value={draft.format} onChange={(event) => onChange({ format: event.target.value as LoginDraft['format'] })}>
                <option value="json">JSON</option>
                <option value="form">HTML form</option>
              </select>
            </div>
            {input('userField', 'Name of the user field')}
            {input('user', 'Test user')}
            {input('passwordField', 'Name of the password field')}
            {input('password', 'Test password')}
          </div>
          <label className="repo-profile-check">
            <input type="checkbox" checked={draft.signUp} onChange={(event) => onChange({ signUp: event.target.checked })} /> Create the account first, because the app starts empty
          </label>
          {draft.signUp && (
            <div className="repo-profile-inputs">
              {input('signUpPath', 'Sign-up address', true)}
              <div className="settings-jira-field">
                <label htmlFor={`${id}-login-extra`} className="settings-field-label">Other sign-up fields (optional, one name=value per line)</label>
                <textarea id={`${id}-login-extra`} className="settings-jira-input" rows={3} value={draft.signUpFields} maxLength={2000} spellCheck={false} onChange={(event) => onChange({ signUpFields: event.target.value })} />
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}
