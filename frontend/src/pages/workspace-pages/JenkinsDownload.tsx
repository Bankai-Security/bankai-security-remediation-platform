import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { ApiError, authorizeJenkinsRepository, type JenkinsRepositoryEnrollment, createJenkinsfilePullRequest, generateJenkinsfileProposal, getGithubConnection, getJenkinsCheckoutSetup, getVerificationSettings, inspectJenkinsfile, recordJenkinsAuditAction, reportJenkinsSetupFailure, setVerificationProvider, updateJenkinsfilePullRequest, type JenkinsCheckoutSetup, type JenkinsfileInspection, type JenkinsfileProposal, type JenkinsfilePullRequest } from '../../lib/api';
import jenkinsLogo from '../../assets/jenkins.svg';
import { useProject } from '../../lib/project-context';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import './JenkinsDownload.css';
import JenkinsDeploymentSetup from '../../components/JenkinsDeploymentSetup';
import { canEdit } from '../../lib/roles';


const downloadUrl = import.meta.env.VITE_BANKAI_DESKTOP_DOWNLOAD_URL;
type JenkinsJob = { name: string; url: string; color: string; supportsPullRequests?: boolean; isMultibranch?: boolean; directPullRequest?: boolean };
type JenkinsConnection = { connected: boolean; url?: string; username?: string };
type JenkinsJobProgress = { state: 'queued' | 'running' | 'success' | 'failure' | 'aborted'; buildUrl?: string; number?: number; timestamp?: number | null; durationMs?: number | null; commitSha?: string | null; bankaiCommitSha?: string | null; bankaiArtifactDigest?: string | null; targetUrl?: string | null; jobUrl?: string; correlationId?: string };
type JenkinsParameterDefinition = { name: string; type: string; description: string; defaultValue: string; choices: string[] };
type JenkinsBrowserBounds = { x: number; y: number; width: number; height: number };
type JenkinsBrowserBoundsResult = { open: boolean; bounds?: JenkinsBrowserBounds };

function clampJenkinsBrowserWidth(width: number): number {
  const page = document.querySelector('.jenkins-download-page');
  const availableWidth = page?.getBoundingClientRect().width ?? window.innerWidth;
  return Math.max(280, Math.min(Math.round(width), Math.max(280, availableWidth - 520)));
}

function jenkinsBrowserBounds(width: number): JenkinsBrowserBounds {
  const paneWidth = clampJenkinsBrowserWidth(width);
  const page = document.querySelector('.jenkins-download-page');
  const pageBounds = page?.getBoundingClientRect();
  const card = document.querySelector('.jenkins-download-card');
  const cardBounds = card?.getBoundingClientRect();
  const top = Math.max(16, Math.round(cardBounds?.top ?? 64));
  return {
    x: Math.max(0, Math.round((pageBounds?.right ?? window.innerWidth) - paneWidth - 24)),
    y: top,
    width: paneWidth,
    height: Math.max(300, Math.round(window.innerHeight - top - 20)),
  };
}

export default function JenkinsDownload() {
  const { project } = useProject();
  const [desktopStatus] = useState<'web' | 'desktop'>(typeof window !== 'undefined' && Boolean(window.bankaiDesktop) ? 'desktop' : 'web');
  const desktopHref = downloadUrl || 'https://github.com/anubhavgpta/bankai-security-remediation-platform/releases/latest';
  const handoffUrl = new URL(desktopHref);
  if (project?.id) handoffUrl.searchParams.set('project', project.id);
  handoffUrl.searchParams.set('source', 'web-jenkins');
  const desktopDeepLink = project?.id ? `bankai://open?project=${encodeURIComponent(project.id)}` : 'bankai://open';

  return (
      <main className="ws-page jenkins-download-page">
      <WorkspaceBreadcrumb current="Jenkins" />
      <div className="ws-divider" />
      <div className="jenkins-download-card">
        <div className="jenkins-download-heading">
          <img src={jenkinsLogo} className="jenkins-download-mark jenkins-download-mark--large" alt="Jenkins" />
          <h1 className="jenkins-download-title">Run Jenkins from Bankai</h1>
        </div>
        {desktopStatus === 'desktop' ? <DesktopJenkinsOptions projectId={project?.id ?? ''} canManage={canEdit(project?.myRole)} /> : (
          <>
            <p className="jenkins-download-copy">Connect Jenkins, run builds, and follow deployment results from the Bankai desktop app. Your repository workspace will be ready when you open it there.</p>
            <div className="jenkins-download-actions">
              <a className="jenkins-download-cta" href={handoffUrl.toString()}>
                Download Bankai Desktop
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3v9m0 0 3.5-3.5M10 12 6.5 8.5M4 13.5v2A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </a>
              <a className="jenkins-desktop-existing-link" href={desktopDeepLink}>Already installed? Open Bankai Desktop</a>
            </div>
            <p className="jenkins-download-note">Jenkins runs in the desktop app. Scanning, triage, remediation, and PR review remain available here.</p>
            <div className="jenkins-download-project">{project?.name ?? 'Current project'}<span className="jenkins-download-project-context">will be included when you continue</span></div>
          </>
        )}
      </div>
    </main>
  );
}

declare global {
  interface Window {
    bankaiDesktop?: {
      openJenkins: (url: string, bounds: JenkinsBrowserBounds) => Promise<{ open: boolean; url: string; bounds?: JenkinsBrowserBounds }>;
      setJenkinsBrowserBounds: (bounds: JenkinsBrowserBounds) => Promise<JenkinsBrowserBoundsResult>;
      closeJenkinsBrowser: () => Promise<{ closed: boolean }>;
      onJenkinsBrowserNavigation: (callback: (url: string) => void) => () => void;
      openExternal: (url: string) => Promise<void>;
      getJenkinsConnection: () => Promise<JenkinsConnection>;
      connectJenkins: (input: { url: string; username: string; apiToken: string; repo: string; enrollment: JenkinsRepositoryEnrollment }) => Promise<JenkinsConnection & { jobs: JenkinsJob[]; pipeline: { name: string; url: string; created: boolean } }>;
      prepareDirectJob: (input: {repo: string; pr: number; sha: string; token: string | null}) => Promise<{url:string}>;
      ensureJenkinsPipeline: (enrollment: JenkinsRepositoryEnrollment) => Promise<{ jobs: JenkinsJob[]; pipeline: { name: string; url: string; created: boolean } }>;
      scanJenkinsMultibranch: (jobUrl: string) => Promise<{ startedAt: number; previousTimestamp: number | string | null }>;
      getJenkinsMultibranchIndexingStatus: (jobUrl: string, scan: { startedAt: number; previousTimestamp: number | string | null }, includeLog?: boolean) => Promise<{ supported: boolean; current: boolean; building: boolean; result: string | null; timestamp: number | string | null; summary: { rateLimitDelay: string | null; rateLimitDelayMs?: number; result: string | null } | null }>;
      listJenkinsJobs: (repo?: string) => Promise<JenkinsJob[]>;
      disconnectJenkins: () => Promise<void>;
      runJenkinsJob: (url: string, parameters?: Record<string, string>, correlationId?: string) => Promise<JenkinsJobProgress>;
      resumeJenkinsJob: (jobUrl: string, buildUrl?: string | null) => Promise<JenkinsJobProgress>;
      ensureVerificationExecutor: (repo: string, environment: string) => Promise<{url: string; name: string}>;
      findRecentJenkinsBuild: (jobUrl: string, since?: string | null, expectedCommitSha?: string, runId?: string) => Promise<{ url: string; timestamp: number; building?: boolean } | null>;
      getJenkinsJobParameters: (url: string) => Promise<{ supported: boolean; reason: string | null; parameters: JenkinsParameterDefinition[] }>;
      getJenkinsArtifact: (buildUrl: string, artifactPath: string) => Promise<string | null>;
      getJenkinsDeploymentVerification: (jobUrl: string, buildUrl: string, sha: string, environment: string) => Promise<{state: "pending" | "passed"; report?: {bankaiRunId: string; expectedCommitSha: string; expectedArtifactDigest: string; rolloutCommitSha?: string; rolloutArtifactDigest?: string; environment: string; observedArtifactDigest?: string; observedCommitSha?: string; deploymentOutcome: "passed" | "failed"; deploymentCompletedAt?: string | null; checks: Array<{name: string; passed: boolean}>}; retryAfterMs?: number}>;
      getJenkinsBuildLog: (url: string) => Promise<string>;
      cancelJenkinsJob: (url: string) => Promise<{ requested: boolean }>;
      onJenkinsJobProgress: (callback: (progress: JenkinsJobProgress) => void) => () => void;
      platform: string;
    };
  }
}

function DesktopJenkinsOptions({ projectId, canManage }: { projectId: string; canManage: boolean }) {
  const api = window.bankaiDesktop;
  const [connection, setConnection] = useState<JenkinsConnection>({ connected: false });
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [jobs, setJobs] = useState<JenkinsJob[]>([]);
  const [deploymentJobs, setDeploymentJobs] = useState<JenkinsJob[]>([]);
  const [selectedJob, setSelectedJob] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<JenkinsCheckoutSetup | null>(null);
  const [deploymentStatus, setDeploymentStatus] = useState<{enabled: boolean; verificationEnabled: boolean} | null>(null);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<JenkinsJobProgress | null>(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserExpanded, setBrowserExpanded] = useState(false);
  const [browserWidth, setBrowserWidth] = useState(() => clampJenkinsBrowserWidth(Math.round(window.innerWidth * .38)));
  const [appliedBrowserBounds, setAppliedBrowserBounds] = useState<JenkinsBrowserBounds | null>(null);
  const [browserUrl, setBrowserUrl] = useState('');
  const browserWidthRef = useRef(browserWidth);
  const queueBrowserBoundsRef = useRef<() => void>(() => undefined);
  const browserResizeStart = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const browserRestoredWidth = useRef(browserWidth);
  const updateDeploymentStatus = useCallback((status: {enabled: boolean; verificationEnabled: boolean}) => setDeploymentStatus(status), []);
  const [choice, setChoice] = useState<'unset' | 'enabled' | 'skipped'>(() => {
    try {
      const saved = localStorage.getItem(`bankai-jenkins-choice:${projectId}`);
      return saved === 'enabled' || saved === 'skipped' ? saved : 'unset';
    } catch { return 'unset'; }
  });

  useEffect(() => {
    if (!api) return;
    let active = true;
    void getVerificationSettings(projectId).then((settings) => {
      if (!active) return;
      if (settings.verification_provider === 'jenkins') {
        setChoice('enabled');
        try { localStorage.setItem(`bankai-jenkins-choice:${projectId}`, 'enabled'); } catch { /* optional preference */ }
      } else {
        setChoice('unset');
        try { localStorage.removeItem(`bankai-jenkins-choice:${projectId}`); } catch { /* optional preference */ }
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, [api, projectId, canManage]);

  useEffect(() => {
    if (!api || !browserOpen) return;
    let frame: number | null = null;
    let inFlight = false;
    let queued = false;
    let disposed = false;
    const flushBounds = () => {
      frame = null;
      if (disposed || inFlight || !queued) return;
      queued = false;
      inFlight = true;
      void api.setJenkinsBrowserBounds(jenkinsBrowserBounds(browserWidthRef.current)).then((result) => {
        if (result.open && result.bounds) setAppliedBrowserBounds(result.bounds);
      }).catch(() => undefined).finally(() => {
        inFlight = false;
        if (queued && frame === null) frame = window.requestAnimationFrame(flushBounds);
      });
    };
    const queueBounds = () => {
      queued = true;
      if (!inFlight && frame === null) frame = window.requestAnimationFrame(flushBounds);
    };
    const updateBounds = () => {
      const width = clampJenkinsBrowserWidth(browserWidthRef.current);
      if (width !== browserWidthRef.current) {
        browserWidthRef.current = width;
        setBrowserWidth(width);
      }
      queueBounds();
    };
    queueBrowserBoundsRef.current = queueBounds;
    window.addEventListener('resize', updateBounds);
    window.addEventListener('scroll', updateBounds, true);
    queueBounds();
    return () => {
      disposed = true;
      if (frame !== null) window.cancelAnimationFrame(frame);
      queueBrowserBoundsRef.current = () => undefined;
      window.removeEventListener('resize', updateBounds);
      window.removeEventListener('scroll', updateBounds, true);
    };
  }, [api, browserOpen]);

  useEffect(() => {
    const root = document.documentElement;
    if (browserOpen) {
      root.classList.add('jenkins-browser-open');
      const pageRight = document.querySelector('.jenkins-download-page')?.getBoundingClientRect().right ?? window.innerWidth;
      const paneX = appliedBrowserBounds?.x ?? jenkinsBrowserBounds(browserWidth).x;
      root.style.setProperty('--jenkins-in-app-browser-reserve', `${Math.max(48, Math.round(pageRight - paneX + 24))}px`);
    } else {
      root.classList.remove('jenkins-browser-open');
      root.style.removeProperty('--jenkins-in-app-browser-reserve');
    }
    return () => {
      root.classList.remove('jenkins-browser-open');
      root.style.removeProperty('--jenkins-in-app-browser-reserve');
    };
  }, [browserOpen, browserWidth, appliedBrowserBounds]);

  useEffect(() => {
    if (!api) return;
    return api.onJenkinsBrowserNavigation((nextUrl) => setBrowserUrl(nextUrl));
  }, [api]);

  useEffect(() => () => { void api?.closeJenkinsBrowser().catch(() => undefined); }, [api]);

  useEffect(() => {
    if (!api || !canManage) return;
    if (!api.ensureJenkinsPipeline) {
      setError('Update Bankai Desktop to use managed multibranch pipelines.');
      return;
    }
    let active = true;
    void api.getJenkinsConnection().then(async (saved) => {
      if (!active) return;
      setConnection(saved);
      if (saved.connected) {
        setUrl(saved.url || '');
        setUsername(saved.username || '');
        let discovered: JenkinsJob[];
        let pipelineUrl: string | null = null;
        const github = await getGithubConnection(projectId);
        if (!github.connected || !github.repo) {
          discovered = [];
          if (choice === 'enabled') setError('Connect a GitHub repository to this project to show its Jenkins jobs.');
        } else if (choice === 'enabled') {
          setBusy(true);
            const setup = await api.ensureJenkinsPipeline(await authorizeRepositoryWithApproval(
              api,
              projectId,
              saved.url!,
              (repo) => { if (active) setMessage(`Waiting for GitHub to approve Bankai access to ${repo}. Bankai will continue Jenkins setup automatically after approval.`); },
              () => active,
            ));
            discovered = setup.jobs;
            pipelineUrl = setup.pipeline.url;
            if (active) setMessage(`${setup.pipeline.created ? 'Created' : 'Verified'} repository multibranch pipeline ${setup.pipeline.name} for ${github.repo}. Bankai starts checks for the exact PR commit.`);
        } else {
          discovered = await api.listJenkinsJobs(github.repo);
        }
        if (github.connected && github.repo && active) {
          const readinessState = await getJenkinsCheckoutSetup(projectId);
          setReadiness(readinessState);
          if (choice === 'enabled' && !readinessState.jenkinsfileReady) setError(readinessState.jenkinsfileMessage);
        }
        const availableDeploymentJobs: JenkinsJob[] = [];
        if (active) {
          setJobs(discovered);
          setDeploymentJobs(availableDeploymentJobs);
          try {
            const savedJob = localStorage.getItem(`bankai-jenkins-job:${projectId}`) || '';
            const selected = discovered.find((job) => job.url === pipelineUrl) ?? discovered.find((job) => job.url === savedJob);
            setSelectedJob(selected?.url ?? '');

            try {
              if (selected) localStorage.setItem(`bankai-jenkins-job:${projectId}`, selected.url);
              else localStorage.removeItem(`bankai-jenkins-job:${projectId}`);
              if (selected?.supportsPullRequests) localStorage.setItem(`bankai-jenkins-pr-job:${projectId}`, selected.url);
              else localStorage.removeItem(`bankai-jenkins-pr-job:${projectId}`);
            } catch { /* optional readiness hint */ }
          } catch { /* optional convenience */ }
        }
      }
    }).catch((reason) => {
      if (!active) return;
      const message = errorMessage(reason);
      setError(message);
      if (choice === 'enabled') void reportJenkinsSetupFailure(projectId, message).catch(() => undefined);
    }).finally(() => { if (active) setBusy(false); });
    const unsubscribe = api.onJenkinsJobProgress((progress) => setRun(progress));
    return () => { active = false; unsubscribe(); };
  }, [api, projectId, canManage, choice]);

  const saveChoice = async (next: 'enabled' | 'skipped') => {
    setBusy(true); setError(null); setMessage(null);
    try {
      await setVerificationProvider(projectId, next === 'enabled' ? 'jenkins' : 'none');
      setChoice(next);
      try { localStorage.setItem(`bankai-jenkins-choice:${projectId}`, next); } catch { /* optional preference */ }
      setMessage(next === 'enabled' ? 'Jenkins selected for pull request verification.' : 'Jenkins skipped for this project.');
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!api) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const github = await getGithubConnection(projectId);
      if (!github.connected || !github.repo) throw new Error('Connect a GitHub repository in project settings before connecting Jenkins.');
      const enrollment = await authorizeRepositoryWithApproval(
        api,
        projectId,
        url,
        (repo) => setMessage(`GitHub approval is required once for ${repo}. The approval page for that repository's owner has opened; Bankai will continue Jenkins setup automatically when you approve it.`),
      );
      const result = await api.connectJenkins({ url, username, apiToken, repo: github.repo, enrollment });
      const setup = await getJenkinsCheckoutSetup(projectId);
      setReadiness(setup);
      await setVerificationProvider(projectId, 'jenkins');
      setChoice('enabled');
      try { localStorage.setItem(`bankai-jenkins-choice:${projectId}`, 'enabled'); } catch { /* preference is optional */ }
      void recordJenkinsAuditAction(projectId, 'connected').catch(() => undefined);
      setConnection(result); setJobs(result.jobs); setDeploymentJobs([]); setApiToken('');
      let savedJob = '';
      try { savedJob = localStorage.getItem(`bankai-jenkins-job:${projectId}`) || ''; } catch { /* optional convenience */ }
      const validSavedJob = result.jobs.find((job) => job.url === result.pipeline.url) || result.jobs.find((job) => job.url === savedJob);
      setSelectedJob(validSavedJob?.url ?? '');  setRun(null);
      try {
        if (validSavedJob) localStorage.setItem(`bankai-jenkins-job:${projectId}`, validSavedJob.url);
        else localStorage.removeItem(`bankai-jenkins-job:${projectId}`);
        if (validSavedJob?.supportsPullRequests) localStorage.setItem(`bankai-jenkins-pr-job:${projectId}`, validSavedJob.url);
        else localStorage.removeItem(`bankai-jenkins-pr-job:${projectId}`);
      } catch { /* optional readiness hint */ }
      setMessage(`${result.pipeline.created ? 'Created' : 'Verified'} repository multibranch pipeline ${result.pipeline.name} for ${github.repo}. ${setup.jenkinsfileReady ? setup.jenkinsfileMessage : `Automatic CI is waiting. ${setup.jenkinsfileMessage}`}`);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  const disconnect = async () => {
    if (!api) return;
    setBusy(true); setError(null);
    try {
      await api.disconnectJenkins();
      await api.closeJenkinsBrowser();
      setBrowserOpen(false); setBrowserExpanded(false);
      void recordJenkinsAuditAction(projectId, 'disconnected').catch(() => undefined);
      setConnection({ connected: false }); setJobs([]); setDeploymentJobs([]); setSelectedJob('');  setApiToken(''); setRun(null); setMessage('Jenkins disconnected.');
      try { localStorage.removeItem(`bankai-jenkins-choice:${projectId}`); } catch { /* optional preference */ }
      try { localStorage.removeItem(`bankai-jenkins-job:${projectId}`); } catch { /* optional preference */ }
      try { localStorage.removeItem(`bankai-jenkins-pr-job:${projectId}`); } catch { /* optional preference */ }
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  const openJenkinsInApp = async (targetUrl: string) => {
    if (!api) return;
    const width = clampJenkinsBrowserWidth(browserWidth);
    browserWidthRef.current = width;
    setBrowserWidth(width);
    setBrowserUrl(targetUrl);
    setBrowserExpanded(false);
    setBrowserOpen(true);
    try {
      const result = await api.openJenkins(targetUrl, jenkinsBrowserBounds(width));
      if (result.bounds) setAppliedBrowserBounds(result.bounds);
      setError(null);
    } catch (reason) {
      setBrowserOpen(false);
      setAppliedBrowserBounds(null);
      setError(errorMessage(reason));
    }
  };
  const closeJenkinsInApp = async () => {
    await api?.closeJenkinsBrowser().catch(() => undefined);
    setBrowserOpen(false);
    setBrowserExpanded(false);
    setAppliedBrowserBounds(null);
  };
  const resizeJenkinsBrowser = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.type === 'pointerdown') {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      browserResizeStart.current = { pointerId: event.pointerId, x: event.clientX, width: browserWidth };
      return;
    }
    const start = browserResizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const width = clampJenkinsBrowserWidth(start.width + start.x - event.clientX);
    browserWidthRef.current = width;
    setBrowserWidth(width);
    queueBrowserBoundsRef.current();
  };
  const stopResizingJenkinsBrowser = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (browserResizeStart.current?.pointerId === event.pointerId) browserResizeStart.current = null;
  };
  const handleJenkinsBrowserResizeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const width = clampJenkinsBrowserWidth(browserWidthRef.current + (event.key === 'ArrowLeft' ? 32 : -32));
    browserWidthRef.current = width;
    setBrowserWidth(width);
    queueBrowserBoundsRef.current();
  };
  const toggleJenkinsBrowserSize = () => {
    if (browserExpanded) {
      const width = clampJenkinsBrowserWidth(browserRestoredWidth.current);
      browserWidthRef.current = width;
      setBrowserWidth(width);
      setBrowserExpanded(false);
    } else {
      browserRestoredWidth.current = browserWidth;
      const width = clampJenkinsBrowserWidth((document.querySelector('.jenkins-download-page')?.getBoundingClientRect().width ?? window.innerWidth) - 520);
      browserWidthRef.current = width;
      setBrowserWidth(width);
      setBrowserExpanded(true);
    }
    queueBrowserBoundsRef.current();
  };
  const openBuild = async () => {
    if (run?.buildUrl) await openJenkinsInApp(run.buildUrl);
  };
  const openJenkinsDashboard = async () => {
    if (!connection.url) return;
    await openJenkinsInApp(connection.url);
  };
  const browserPaneBounds = browserOpen ? appliedBrowserBounds ?? jenkinsBrowserBounds(browserWidth) : null;

  if (!canManage) return <p className="jenkins-download-note" role="status">Your project role is view only. Ask a project editor to configure or run Jenkins for this repository.</p>;

  return (
    <>
      <p className="jenkins-download-copy">Choose whether Bankai should use Jenkins for this repository. Your Jenkins login is stored on this computer.</p>
      <div className="jenkins-choice-group" role="group" aria-label="Jenkins preference">
        <button className={`jenkins-choice-card ${choice === 'enabled' ? 'jenkins-choice-card--selected' : ''}`} onClick={() => saveChoice('enabled')}><strong>Use Jenkins</strong><span>Connect, find a build job, and run it from Bankai.</span></button>
        <button className={`jenkins-choice-card ${choice === 'skipped' ? 'jenkins-choice-card--selected' : ''}`} onClick={() => saveChoice('skipped')}><strong>Skip Jenkins</strong><span>Keep using Bankai without Jenkins jobs.</span></button>
      </div>
      {choice === 'enabled' && (
        <>
        <p className="jenkins-download-note">Bankai manages one multibranch pipeline per repository. Each remediation PR reuses its own child job across commits.</p>
        {readiness && <div className="jenkins-download-note" role="status"><strong>CI {readiness.jenkinsfileReady ? 'ready' : 'needs setup'}</strong><p>{readiness.jenkinsfileMessage}</p>{readiness.checkoutAppUrl && <p>Private checkout access <a href={readiness.checkoutAppUrl} target="_blank" rel="noreferrer">Grant Bankai GitHub App access for {readiness.repo}</a>. {readiness.appConfigured ? 'Authorize this repository once.' : 'The Bankai operator still needs to configure the GitHub App.'}</p>}{deploymentStatus && <p>Deployment {deploymentStatus.enabled ? 'enabled' : 'optional, off'} · Post-deployment verification {deploymentStatus.verificationEnabled ? 'enabled' : 'optional, off'}</p>}</div>}
        <section className="jenkins-browser-setup" aria-label="Jenkins setup">
          {!connection.connected ? <form onSubmit={(event) => void connect(event)}>
            <label htmlFor="jenkins-url">Jenkins address</label>
            <input id="jenkins-url" type="url" autoComplete="url" placeholder="https://jenkins.example.com" value={url} onChange={(event) => setUrl(event.target.value)} required />
            <label htmlFor="jenkins-username">Username</label>
            <input id="jenkins-username" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required />
            <label htmlFor="jenkins-token">API token</label>
            <input id="jenkins-token" type="password" autoComplete="new-password" value={apiToken} onChange={(event) => setApiToken(event.target.value)} required />
            <p className="jenkins-download-note">Create an API token in Jenkins under your user settings. Bankai encrypts it in your computer’s secure credential store.</p>
            <button className="jenkins-download-cta" type="submit" disabled={busy}>{busy ? 'Connecting…' : 'Connect and find jobs'}</button>
          </form> : <>
            <div className="jenkins-connected-row"><div><strong>Connected to Jenkins</strong><span>{connection.url} · {connection.username}</span></div><div className="jenkins-connected-actions"><button className="jenkins-text-button" type="button" onClick={() => void openJenkinsDashboard()}>Open Jenkins</button><button className="jenkins-text-button" type="button" onClick={() => void disconnect()} disabled={busy}>Disconnect</button></div></div>
            {readiness && !readiness.jenkinsfileReady && <p className="jenkins-download-note">Automatic CI is waiting. {readiness.jenkinsfileMessage} After the Jenkinsfile is reviewed and merged, reconnect Jenkins or refresh this page.</p>}
            <strong>Managed repository pipeline</strong>
            <p className="jenkins-download-note">Assign a remediation ticket to start the workflow. Bankai discovers its PR and follows CI, deployment, verification, and evidence automatically.</p>
            {selectedJob && <p className="jenkins-download-note">{jobs.find(job => job.url === selectedJob)?.name || selectedJob}</p>}
            {run && <div className={`jenkins-run-status jenkins-run-status--${run.state}`} role="status">
              <strong>{run.state === 'success' ? 'Build succeeded' : run.state === 'failure' ? 'Build failed' : run.state === 'aborted' ? 'Build was stopped' : run.state === 'running' ? 'Build is running' : 'Build is queued'}</strong>
              {run.number && <span> · #{run.number}</span>}
              {run.commitSha && <span> · commit {run.commitSha.slice(0, 10)}</span>}
              {run.durationMs && <span> · {(run.durationMs / 1000).toFixed(1)}s</span>}
              {run.timestamp && <span> · {new Date(run.timestamp).toLocaleString()}</span>}
              {run.buildUrl && <button type="button" className="jenkins-text-button" onClick={() => void openBuild()}>Open build in Bankai browser</button>}
            </div>}
          </>}
          {error && <p className="jenkins-browser-error" role="alert">{error}</p>}
          {message && <p className="jenkins-browser-status" role="status">{message}</p>}
        </section>
        <JenkinsDeploymentSetup projectId={projectId} jobs={deploymentJobs} onStatusChange={updateDeploymentStatus} />
        <JenkinsfileSetup projectId={projectId} />
        </>
      )}
      {choice === 'skipped' && <p className="jenkins-download-note" role="status">Jenkins is skipped for this repository. Other Bankai features remain available.</p>}
      {choice === 'unset' && <p className="jenkins-download-note">No Jenkins jobs will run until you choose Use Jenkins.</p>}
      {browserOpen && browserPaneBounds && <div className="jenkins-in-app-browser-shell" style={{ left: browserPaneBounds.x, top: browserPaneBounds.y, width: browserPaneBounds.width, height: browserPaneBounds.height }}>
        <div className="jenkins-in-app-browser-toolbar">
          <div
            className="jenkins-in-app-browser-resize"
            role="separator"
            aria-label="Resize Jenkins pane"
            aria-orientation="vertical"
            aria-valuenow={browserWidth}
            aria-valuemin={280}
            aria-valuemax={Math.max(280, (document.querySelector('.jenkins-download-page')?.getBoundingClientRect().width ?? window.innerWidth) - 520)}
            tabIndex={0}
            onPointerDown={resizeJenkinsBrowser}
            onPointerMove={resizeJenkinsBrowser}
            onPointerUp={stopResizingJenkinsBrowser}
            onPointerCancel={stopResizingJenkinsBrowser}
            onLostPointerCapture={() => { browserResizeStart.current = null; }}
            onKeyDown={handleJenkinsBrowserResizeKey}
            title="Drag to resize"
          />
          <div className="jenkins-in-app-browser-omnibox" title={browserUrl}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="M3.5 10h13M10 3c2 2 3 4.4 3 7s-1 5-3 7c-2-2-3-4.4-3-7s1-5 3-7Z" /></svg>
            <span>{browserUrl}</span>
          </div>
          <div className="jenkins-in-app-browser-controls">
            <button type="button" aria-label={browserExpanded ? 'Restore Jenkins browser size' : 'Expand Jenkins browser'} title={browserExpanded ? 'Restore size' : 'Expand'} onClick={toggleJenkinsBrowserSize}>{browserExpanded ? '↙' : '↗'}</button>
            <button type="button" aria-label="Close Jenkins browser" title="Close" onClick={() => void closeJenkinsInApp()}>×</button>
          </div>
        </div>
      </div>}
    </>
  );
}

function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong. Check the connection and try again.'; }

async function authorizeRepositoryWithApproval(
  api: NonNullable<Window['bankaiDesktop']>,
  projectId: string,
  controllerUrl: string,
  onWaiting: (repository: string) => void,
  isActive: () => boolean = () => true,
): Promise<JenkinsRepositoryEnrollment> {
  try {
    return await authorizeJenkinsRepository(projectId, controllerUrl);
  } catch (error) {
    const details = error instanceof ApiError ? error.details as { code?: string; installUrl?: string | null; repository?: string } | undefined : undefined;
    if (details?.code !== 'GITHUB_APP_INSTALLATION_REQUIRED') throw error;
    const github = await getGithubConnection(projectId);
    const installUrl = details.installUrl || github.checkoutAppUrl;
    if (!installUrl) throw new Error('Bankai needs GitHub App approval, but its app installation URL is not configured. Contact your Bankai administrator.');

    onWaiting(details.repository || github.repo || 'the connected repository');
    await api.openExternal(installUrl);
    const deadline = Date.now() + 10 * 60 * 1000;
    while (isActive() && Date.now() < deadline) {
      await new Promise((resolve) => window.setTimeout(resolve, 4000));
      if (!isActive()) break;
      try {
        return await authorizeJenkinsRepository(projectId, controllerUrl);
      } catch (retryError) {
        const retryDetails = retryError instanceof ApiError ? retryError.details as { code?: string } | undefined : undefined;
        if (retryDetails?.code === 'GITHUB_APP_INSTALLATION_REQUIRED') continue;
        throw retryError;
      }
    }
    throw new Error('Bankai is still waiting for GitHub App approval. Approve access for this repository in GitHub, then reconnect Jenkins to continue.');
  }
}

function JenkinsfileSetup({ projectId }: { projectId: string }) {
  const [checkoutAppUrl, setCheckoutAppUrl] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [inspection, setInspection] = useState<JenkinsfileInspection | null>(null);
  const [proposal, setProposal] = useState<JenkinsfileProposal | null>(null);
  const [createdPr, setCreatedPr] = useState<JenkinsfilePullRequest | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setBusy(true); setError(null); setProposal(null); setCreatedPr(null);
    try {
      const github = await getGithubConnection(projectId);
      setGithubConnected(github.connected);
      setCheckoutAppUrl(github.checkoutAppUrl ?? null);
      if (github.connected) setInspection(await inspectJenkinsfile(projectId));
      else setInspection(null);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); }, [projectId]);

  const generate = async () => {
    setBusy(true); setError(null); setCreatedPr(null);
    try { setProposal(await generateJenkinsfileProposal(projectId)); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  const accept = async () => {
    if (!proposal) return;
    setBusy(true); setError(null);
    try {
      if (createdPr) {
        await updateJenkinsfilePullRequest(projectId, { prNumber: createdPr.pullRequest.number, branchName: createdPr.branchName, content: proposal.content });

      } else {
        const result = await createJenkinsfilePullRequest(projectId, { baseSha: proposal.baseSha, content: proposal.content, summary: proposal.summary, assumptions: proposal.assumptions });
        setCreatedPr(result);

      }
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };



  return (
    <section className="jenkinsfile-setup" aria-label="Jenkinsfile setup">
      <div className="jenkinsfile-setup-heading"><div><span className="jenkinsfile-setup-eyebrow">Repository setup</span><h2>Jenkinsfile</h2></div><button className="jenkins-text-button" type="button" onClick={() => void refresh()} disabled={busy}>Refresh</button></div>
      {busy && !inspection && <p className="jenkins-download-note">Checking the repository’s default branch…</p>}
      {githubConnected && checkoutAppUrl && <p className="jenkins-download-note">Using a private repository? <a href={checkoutAppUrl} target="_blank" rel="noreferrer">Grant Bankai checkout access on GitHub</a> once. Public repositories need no checkout credentials.</p>}
      {!busy && githubConnected === false && <p className="jenkins-download-note">Connect this project to GitHub before Bankai can inspect or propose a Jenkinsfile. <a href={`/workspace/${projectId}/settings`}>Open GitHub settings</a>.</p>}
      {inspection?.exists && !createdPr && !proposal && <>
        <p className="jenkins-browser-status" role="status">Found <code>{inspection.path}</code> on <code>{inspection.branch}</code>.</p>
        <p className="jenkins-download-note">Review and merge the Jenkinsfile on the default branch before enabling automatic verification.</p>
        <pre className="jenkinsfile-code-view">{inspection.content}</pre>
      </>}
      {inspection && !inspection.exists && !proposal && !createdPr && <>
        <p className="jenkins-download-note">No Jenkinsfile was found on <code>{inspection.branch}</code>. Bankai can inspect the manifests and existing CI files and prepare a draft for you to review.</p>
        <button className="jenkins-download-cta" type="button" onClick={() => void generate()} disabled={busy}>{busy ? 'Inspecting repository…' : 'Generate Jenkinsfile draft'}</button>
      </>}
      {proposal && <div className="jenkinsfile-proposal">
        <p className="jenkinsfile-proposal-summary">{proposal.summary}</p>
        {proposal.detectedCommands.length > 0 && <details className="jenkinsfile-detected-commands"><summary>Commands Bankai found in the repo</summary><ul>{proposal.detectedCommands.map((item) => <li key={`${item.stage}:${item.command}`}><code>{item.command}</code><span>{item.evidence}</span></li>)}</ul></details>}
        <label htmlFor="jenkinsfile-draft">Review and edit the complete Jenkinsfile</label>
        <textarea id="jenkinsfile-draft" spellCheck={false} value={proposal.content} onChange={(event) => setProposal({ ...proposal, content: event.target.value })} />
        {proposal.assumptions.length > 0 && <div className="jenkinsfile-assumptions"><strong>Assumptions to review</strong><ul>{proposal.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
        <p className="jenkins-download-note">The draft uses commands found in repository manifests. It includes no deployment steps or credentials. Accepting creates a PR that adds only <code>Jenkinsfile</code>; Bankai will not merge it.</p>
        <div className="jenkins-job-actions"><button className="jenkins-download-cta" type="button" onClick={() => void accept()} disabled={busy}>{busy ? (createdPr ? 'Updating PR…' : 'Creating PR…') : (createdPr ? 'Update pull request' : 'Accept and create pull request')}</button>{!createdPr && <button className="jenkins-text-button" type="button" onClick={() => setProposal(null)} disabled={busy}>Discard draft</button>}</div>
      </div>}
      {createdPr && <div className="jenkinsfile-created-pr"><strong>Jenkinsfile pull request created</strong><span>Review the generated pipeline before merging.</span><a href={createdPr.pullRequest.url} target="_blank" rel="noreferrer">Open PR #{createdPr.pullRequest.number} on GitHub</a></div>}
      {error && <p className="jenkins-browser-error" role="alert">{error}</p>}
      {!busy && githubConnected && !inspection && error && <button className="jenkins-text-button" type="button" onClick={() => void refresh()}>Try again</button>}
    </section>
  );
}
