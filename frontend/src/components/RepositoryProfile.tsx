import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, approveRepositoryProfile, getRepositoryProfile, type ApprovedApp, type ProfiledApp, type ProjectRole, type RepositoryProfileResponse } from '../lib/api';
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

interface Draft { include: boolean; install: string; build: string; start: string; test: string; port: string; services: string[]; network: boolean }

/** Starts from an approval when there is one, else from the guess. Services and internet access are never switched on by a guess. */
function draftOf(app: ProfiledApp, approved: ApprovedApp | undefined, include: boolean): Draft {
  if (approved) {
    return {
      include, install: approved.install ?? '', build: approved.build ?? '', start: approved.start, test: approved.test ?? '', port: String(approved.port),
      services: approved.services.filter((name) => app.services.some((service) => service.name === name)), network: approved.network,
    };
  }
  return {
    include, install: app.install?.value ?? '', build: app.build?.value ?? '', start: app.start?.value ?? '', test: app.test?.value ?? '', port: String(app.port?.value ?? ''),
    services: [], network: false,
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
      return [keyOf(app), draftOf(app, approved, known.length === 0 || Boolean(approved))];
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
        test: draft.test.trim() || null, port: Number(draft.port), services: draft.services, network: draft.network,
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
        Bankai reads this from the files of the last scanned commit. These are guesses until you approve them. Bankai does not run any of it yet, and each new commit needs a new approval.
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
                  ? <AppForm app={app} draft={drafts[keyOf(app)]!} onChange={(part) => change(keyOf(app), part)} />
                  : <AppFacts app={app} approved={approval?.apps.find((item) => keyOf(item) === keyOf(app))} partly={approval !== null} />)}
              </li>
            ))}
          </ul>
          {editing ? (
            <div className="settings-jira-actions">
              <button type="submit" className="ws-btn ws-btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Approve for this commit'}</button>
              <button type="button" className="ws-btn ws-btn-secondary" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
            </div>
          ) : supported.length > 0 && (
            <div className="settings-jira-actions">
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
          <dd>{app.runtime ? <code>{app.ecosystem === 'node' ? 'Node.js' : 'Python'} {app.runtime.value}</code> : <span className="repo-profile-none">Not found</span>}</dd>
          <dd className="repo-profile-from">{app.runtime && `from ${app.runtime.from}`}</dd>
        </div>
        <div>
          <dt>Needs</dt>
          <dd>{app.services.length ? app.services.map((service) => service.name).join(', ') : <span className="repo-profile-none">No database or queue found</span>}</dd>
          <dd className="repo-profile-from">{approved ? `Allowed: ${approved.services.join(', ') || 'none'} · internet ${approved.network ? 'allowed' : 'not allowed'}` : app.services.map((service) => service.from).join(', ')}</dd>
        </div>
      </dl>
      {!approved && app.missing.length > 0 && <ul className="repo-profile-missing">{app.missing.map((item) => <li key={item}>{MISSING[item]}</li>)}</ul>}
      {app.settings.length > 0 && (
        <details className="repo-profile-more">
          <summary>{app.settings.length} {app.settings.length === 1 ? 'setting' : 'settings'} the code reads ({app.settings.filter((item) => !item.optional).length} without a default)</summary>
          <ul>{app.settings.map((item) => <li key={item.name}><code>{item.name}</code>{item.secret && ' · looks secret'}{!item.optional && ' · no default found'} <span className="repo-profile-from">{item.from}</span></li>)}</ul>
        </details>
      )}
      {app.routes.length > 0 && (
        <details className="repo-profile-more">
          <summary>{app.routes.length} {app.routes.length === 1 ? 'route' : 'routes'} found in the code</summary>
          <p className="ws-card-hint">A prefix added where a router is mounted is not shown.</p>
          <ul>{app.routes.map((route) => <li key={`${route.file}:${route.line}:${route.method}`}><code>{route.method} {route.path}</code> <span className="repo-profile-from">{route.file}:{route.line}</span></li>)}</ul>
        </details>
      )}
    </>
  );
}

function AppForm({ app, draft, onChange }: { app: ProfiledApp; draft: Draft; onChange: (part: Partial<Draft>) => void }) {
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
              <label htmlFor={`${id}-port`} className="settings-field-label">Port</label>
              <input id={`${id}-port`} type="number" min={1} max={65535} className="settings-jira-input" value={draft.port} required onChange={(event) => onChange({ port: event.target.value })} />
            </div>
          </div>
          <p className="ws-card-hint repo-profile-warning">Do not put passwords or keys in a command. Everyone in this project can read it.</p>
          {app.services.map((service) => (
            <label key={service.name} className="repo-profile-check">
              <input type="checkbox" checked={draft.services.includes(service.name)} onChange={(event) => onChange({ services: event.target.checked ? [...draft.services, service.name] : draft.services.filter((name) => name !== service.name) })} />
              Allow an empty test {service.name} beside it
            </label>
          ))}
          <label className="repo-profile-check"><input type="checkbox" checked={draft.network} onChange={(event) => onChange({ network: event.target.checked })} /> Allow it to reach the internet while it runs</label>
        </>
      )}
    </fieldset>
  );
}
