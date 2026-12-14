import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ApiError, authorizeJenkinsRepository, type JenkinsRepositoryEnrollment, createJenkinsfilePullRequest, generateJenkinsfileProposal, getGithubConnection, getJenkinsCheckoutSetup, getVerificationSettings, inspectJenkinsfile, recordJenkinsAuditAction, reportJenkinsSetupFailure, setVerificationProvider, updateJenkinsfilePullRequest, type JenkinsCheckoutSetup, type JenkinsfileInspection, type JenkinsfileProposal, type JenkinsfilePullRequest } from '../../lib/api';
import { useProject } from '../../lib/project-context';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import './JenkinsDownload.css';
import JenkinsDeploymentSetup from '../../components/JenkinsDeploymentSetup';
import { canEdit } from '../../lib/roles';
import { SETUP_STEPS, enableDefaultDeploymentVerification, openSetupPullRequestIfNeeded, setupStepState, type SetupStepId } from '../../lib/jenkins-auto-setup';
import { desktopDeepLink, desktopDownloadHref, MAC_BETA_NOTE, visitorDesktopPlatform } from '../../lib/desktop-download';
import { JENKINS_INSTALL_URL, setupBlocker, type SetupBlocker } from '../../lib/setup-blockers';
import JenkinsLoginDetails from '../../components/JenkinsLoginDetails';

type JenkinsJob = { name: string; url: string; color: string; supportsPullRequests?: boolean; isMultibranch?: boolean; directPullRequest?: boolean };
type JenkinsConnection = { connected: boolean; url?: string; username?: string; managed?: boolean };
type JenkinsConnectResult = JenkinsConnection & { jobs: JenkinsJob[]; pipeline: { name: string; url: string; created: boolean }; warnings?: string[] };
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
  const platform = visitorDesktopPlatform();
  const otherPlatform = platform === 'mac' ? 'windows' : 'mac';
  const handoffUrl = desktopDownloadHref('web-jenkins', project?.id, platform);
  const openDesktopLink = desktopDeepLink(project?.id);

  return (
      <main className="ws-page jenkins-download-page">
      <WorkspaceBreadcrumb current="Jenkins" />
      <div className="ws-divider" />
      <div className="jenkins-download-card">
        {desktopStatus === 'desktop' ? <DesktopJenkinsOptions projectId={project?.id ?? ''} canManage={canEdit(project?.myRole)} /> : (
          <div className="jk-web">
            <JenkinsHeader />
            <p className="jenkins-download-copy">Connect Jenkins, run builds, and follow deployment results from the Bankai desktop app. Your repository workspace will be ready when you open it there.</p>
            <div className="jenkins-download-actions">
              <a className="jenkins-download-cta" href={handoffUrl}>
                {platform === 'mac' ? 'Download Bankai Desktop for Mac' : 'Download Bankai Desktop for Windows'}
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3v9m0 0 3.5-3.5M10 12 6.5 8.5M4 13.5v2A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </a>
              <a className="jenkins-desktop-existing-link" href={openDesktopLink}>Already installed? Open Bankai Desktop</a>
            </div>
            <p className="jenkins-download-note">
              <a className="jenkins-desktop-existing-link" href={desktopDownloadHref('web-jenkins', project?.id, otherPlatform)}>
                {otherPlatform === 'mac' ? 'Download for Mac instead' : 'Download for Windows instead'}
              </a>
              {platform === 'mac' && <> · {MAC_BETA_NOTE}</>}
            </p>
            <p className="jenkins-download-note">Jenkins runs in the desktop app. Scanning, triage, remediation, and PR review remain available here.</p>
            <div className="jenkins-download-project">{project?.name ?? 'Current project'}<span className="jenkins-download-project-context">after installing, choose Open Bankai Desktop above to continue with this project</span></div>
          </div>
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
      getJenkinsLogin?: () => Promise<{ url: string; username: string; password: string }>;
      copyJenkinsPassword?: () => Promise<{ copied: boolean; clearsInSeconds?: number }>;
      openJenkinsInBrowser?: () => Promise<{ opened: boolean }>;
      connectJenkins: (input: { url: string; username: string; apiToken: string; repo: string; enrollment: JenkinsRepositoryEnrollment }) => Promise<JenkinsConnectResult>;
      prepareJenkinsAutoConnect?: (input: { projectId: string; url?: string }) => Promise<{ url: string; managed: boolean; username: string; rebootRequired?: undefined } | { rebootRequired: true; url?: undefined }>;
      finishJenkinsAutoConnect?: (input: { repo: string; enrollment: JenkinsRepositoryEnrollment }) => Promise<JenkinsConnectResult>;
      onJenkinsSetupProgress?: (callback: (progress: { step: SetupStepId; message: string }) => void) => () => void;
      notifySignedOut?: () => Promise<boolean>;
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

function JenkinsHeader({ children }: { children?: ReactNode }) {
  return <header className="jk-header">
    <div className="jk-header-copy">
      <h1 className="jenkins-download-title">Jenkins</h1>
      <p>Bankai runs CI, deployment and verification for this repository’s fix pull requests on your Jenkins.</p>
    </div>
    {children && <div className="jk-header-aside">{children}</div>}
  </header>;
}

type StepState = 'done' | 'todo' | 'waiting' | 'optional';
function StepBadge({ state, children }: { state: StepState; children: ReactNode }) {
  return <span className={`jk-badge jk-badge--${state}`}><span className="jk-badge-dot" aria-hidden="true" />{children}</span>;
}

function DesktopJenkinsOptions({ projectId, canManage }: { projectId: string; canManage: boolean }) {
  const api = window.bankaiDesktop;
  const [connection, setConnection] = useState<JenkinsConnection>({ connected: false });
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [setupStep, setSetupStep] = useState<SetupStepId | null>(null);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [setupFailed, setSetupFailed] = useState(false);
  const [advanced, setAdvanced] = useState<'closed' | 'address' | 'token'>('closed');
  const resumedConnect = useRef(false);
  const [jobs, setJobs] = useState<JenkinsJob[]>([]);
  const [selectedJob, setSelectedJob] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<JenkinsCheckoutSetup | null>(null);
  const [busy, setBusy] = useState(false);
  const [deploymentEnabled, setDeploymentEnabled] = useState<boolean | null>(null);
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
        if (active) {
          setJobs(discovered);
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
  // Everything after Jenkins itself is connected: record the choice, show the pipeline and turn on verification.
  const afterConnected = async (result: JenkinsConnectResult, repo: string) => {
    const setup = await getJenkinsCheckoutSetup(projectId);
    setReadiness(setup);
    await setVerificationProvider(projectId, 'jenkins');
    setChoice('enabled');
    try { localStorage.setItem(`bankai-jenkins-choice:${projectId}`, 'enabled'); } catch { /* preference is optional */ }
    void recordJenkinsAuditAction(projectId, 'connected').catch(() => undefined);
    if (api && result.url) {
      await enableDefaultDeploymentVerification(projectId, repo, api, result.url)
        .then((enabled) => { if (enabled) setDeploymentEnabled(true); })
        .catch(() => undefined);
    }
    setConnection(result); setJobs(result.jobs); setApiToken('');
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
    const pipelineNote = `${result.pipeline.created ? 'Created' : 'Verified'} repository multibranch pipeline ${result.pipeline.name} for ${repo}.`;
    if (setup.jenkinsfileReady) { setMessage(`${pipelineNote} ${setup.jenkinsfileMessage}`); return; }
    // The one step left for the user: merge Bankai's setup PR. Open it now instead of asking them to generate it.
    const pullRequest = await openSetupPullRequestIfNeeded(projectId).catch(() => null);
    setMessage(pullRequest
      ? `${pipelineNote} Bankai opened setup PR #${pullRequest.number} (${pullRequest.url}). Merge it to start automatic CI, deployment and verification.`
      : `${pipelineNote} Automatic CI is waiting. ${setup.jenkinsfileMessage}`);
  };
  const requireRepository = async () => {
    const github = await getGithubConnection(projectId);
    if (!github.connected || !github.repo) throw new Error('Connect a GitHub repository in project settings before connecting Jenkins.');
    return github.repo;
  };
  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!api) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const repo = await requireRepository();
      const enrollment = await authorizeRepositoryWithApproval(
        api,
        projectId,
        url,
        (name) => setMessage(`GitHub approval is required once for ${name}. The approval page for that repository's owner has opened; Bankai will continue Jenkins setup automatically when you approve it.`),
      );
      await afterConnected(await api.connectJenkins({ url, username, apiToken, repo, enrollment }), repo);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };
  // One button: Bankai Desktop makes Docker ready, then uses its own Jenkins or signs in to the one on this computer.
  // Install pages open in the person's own browser.
  const openInstallPage = async (link: string) => {
    try { await (api?.openExternal ? api.openExternal(link) : Promise.resolve(void window.open(link, '_blank', 'noopener'))); }
    catch { setError(`Open ${link} in your browser.`); }
  };
  const connectAutomatically = async (address?: string) => {
    if (!api) return;
    if (!api.prepareJenkinsAutoConnect || !api.finishJenkinsAutoConnect) { setError('Update Bankai Desktop to connect Jenkins with one click.'); return; }
    setChoice('enabled');
    setBusy(true); setError(null); setMessage(null); setSetupStep('docker'); setSetupMessage(null); setSetupFailed(false);
    const unsubscribe = api.onJenkinsSetupProgress?.((progress) => { setSetupStep(progress.step); setSetupMessage(progress.message); });
    try {
      const repo = await requireRepository();
      const prepared = await api.prepareJenkinsAutoConnect({ projectId, url: address?.trim() || undefined });
      if (prepared.rebootRequired) return;
      setSetupStep('agents');
      const enrollment = await authorizeRepositoryWithApproval(api, projectId, prepared.url,
        (name) => setSetupMessage(`Approve Bankai's access to ${name} on the GitHub page that opened. Setup continues by itself after you approve.`));
      const result = await api.finishJenkinsAutoConnect({ repo, enrollment });
      await afterConnected(result, repo);
      setSetupStep('ready');
      setAdvanced('closed');
    } catch (reason) {
      setError(errorMessage(reason));
      setSetupFailed(true);
      void reportJenkinsSetupFailure(projectId, errorMessage(reason)).catch(() => undefined);
    } finally { unsubscribe?.(); setBusy(false); }
  };
  useEffect(() => {
    // Bankai Desktop reopens this page with ?resumeConnect=1 after a restart that a Docker install needed.
    if (!api || !canManage || resumedConnect.current) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('resumeConnect') !== '1') return;
    resumedConnect.current = true;
    params.delete('resumeConnect');
    window.history.replaceState(null, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`);
    void connectAutomatically();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, canManage]);
  const disconnect = async () => {
    if (!api) return;
    setBusy(true); setError(null);
    try {
      await api.disconnectJenkins();
      await api.closeJenkinsBrowser();
      setBrowserOpen(false); setBrowserExpanded(false);
      void recordJenkinsAuditAction(projectId, 'disconnected').catch(() => undefined);
      setConnection({ connected: false }); setJobs([]); setSelectedJob('');  setApiToken(''); setRun(null); setMessage('Jenkins disconnected.');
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

  if (!canManage) return <>
    <JenkinsHeader />
    <p className="jk-empty" role="status">Your project role is view only. Ask a project editor to configure or run Jenkins for this repository.</p>
  </>;

  const jenkinsfileState: StepState = readiness ? (readiness.jenkinsfileReady ? 'done' : 'todo') : connection.connected ? 'waiting' : 'optional';

  return (
    <>
      <JenkinsHeader>
        <div className="jk-toggle" role="radiogroup" aria-label="Use Jenkins for this repository">
          <button type="button" role="radio" aria-checked={choice === 'enabled'} className={choice === 'enabled' ? 'jk-toggle-on' : ''} onClick={() => saveChoice('enabled')}>Use Jenkins</button>
          <button type="button" role="radio" aria-checked={choice === 'skipped'} className={choice === 'skipped' ? 'jk-toggle-on' : ''} onClick={() => saveChoice('skipped')}>Skip</button>
        </div>
      </JenkinsHeader>

      {choice !== 'enabled' && <div className="jk-empty" role="status">
        <strong>{choice === 'skipped' ? 'Jenkins is skipped for this repository' : 'Jenkins is not set up yet'}</strong>
        <span>{choice === 'skipped' ? 'Other Bankai features remain available. Choose Use Jenkins at any time to verify fixes in CI.' : 'Connect once. Bankai sets up Docker and Jenkins on this computer, or signs in to the Jenkins you already run, then verifies every fix on its own.'}</span>
        {choice !== 'skipped' && <button className="jenkins-download-cta" type="button" onClick={() => void connectAutomatically()} disabled={busy}>{busy ? 'Connecting…' : 'Connect Jenkins'}</button>}
        {error && <p className="jenkins-browser-error" role="alert">{error}</p>}
        {message && <p className="jenkins-browser-status" role="status">{message}</p>}
      </div>}

      {choice === 'enabled' && <div className="jk-layout">
        <div className="jk-sections">
          <section className="jk-section" aria-labelledby="jk-connect-title">
            <div className="jk-section-head">
              <span className="jk-step" aria-hidden="true">1</span>
              <div><h2 id="jk-connect-title">Connect Jenkins</h2><p>Your login stays on this computer, encrypted in its credential store.</p></div>
              <StepBadge state={connection.connected ? 'done' : 'todo'}>{connection.connected ? 'Connected' : 'Not connected'}</StepBadge>
            </div>
            <div className="jenkins-browser-setup">
              {!connection.connected ? <div className="jk-connect-auto">
                {setupStep ? <ol className="jk-checklist jk-setup-steps" aria-label="Connection progress">
                  {SETUP_STEPS.map((step) => {
                    // The step that was running when setup stopped shows as failed; the error below says why.
                    const state = setupStepState(step.id, setupStep) === 'waiting' && setupFailed ? 'failed' : setupStepState(step.id, setupStep);
                    return <li key={step.id} className={`jk-check jk-check--${state}`}><span className="jk-check-mark" aria-hidden="true" /><div><strong>{step.label}</strong>{state === 'waiting' && setupMessage && <span>{setupMessage}</span>}{state === 'failed' && <span>Needs attention</span>}</div></li>;
                  })}
                </ol> : <p className="jk-hint">Bankai installs and starts Docker if needed, then runs its own Jenkins on this computer, or signs in to the Jenkins you already run here with its usual login. No API tokens to copy.</p>}
                <div className="jk-form-foot">
                  <button className="jenkins-download-cta" type="button" onClick={() => void connectAutomatically(advanced === 'address' ? url : undefined)} disabled={busy}>{busy ? 'Connecting…' : 'Connect Jenkins'}</button>
                  {advanced === 'closed' && <button className="jenkins-text-button" type="button" onClick={() => setAdvanced('address')} disabled={busy}>Use a different Jenkins address</button>}
                </div>
                {advanced !== 'closed' && <div className="jk-field jk-field--wide">
                  <label htmlFor="jenkins-url">Jenkins address</label>
                  <input id="jenkins-url" type="url" autoComplete="url" placeholder="https://jenkins.example.com" value={url} onChange={(event) => setUrl(event.target.value)} />
                  {advanced === 'address' && <p className="jk-hint">Bankai opens this Jenkins' sign-in page and creates its own access token. <button className="jenkins-text-button" type="button" onClick={() => setAdvanced('token')}>Use an API token instead</button></p>}
                  {advanced === 'address' && <p className="jk-hint">No Jenkins yet? Leave the address empty and Bankai runs its own in Docker, or <button className="jenkins-text-button" type="button" onClick={() => void openInstallPage(JENKINS_INSTALL_URL)}>install Jenkins</button>.</p>}
                </div>}
                {advanced === 'token' && <form className="jk-connect-form" onSubmit={(event) => void connect(event)}>
                  <div className="jk-field">
                    <label htmlFor="jenkins-username">Username</label>
                    <input id="jenkins-username" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required />
                  </div>
                  <div className="jk-field">
                    <label htmlFor="jenkins-token">API token</label>
                    <input id="jenkins-token" type="password" autoComplete="new-password" value={apiToken} onChange={(event) => setApiToken(event.target.value)} required />
                  </div>
                  <div className="jk-form-foot">
                    <p className="jk-hint">For Jenkins without a sign-in page Bankai can open. Create the token under your Jenkins user settings.</p>
                    <button className="jk-button" type="submit" disabled={busy || !url}>{busy ? 'Connecting…' : 'Connect with token'}</button>
                  </div>
                </form>}
              </div> : <>
                <div className="jk-server">
                  <div className="jk-server-copy">
                    <span className="jk-server-url">{connection.url}</span>
                    <span className="jk-server-user">{connection.managed ? 'Bankai Jenkins on this computer' : `Signed in as ${connection.username}`}</span>
                  </div>
                  <div className="jk-server-actions">
                    {/* Shown only when the saved Jenkins cannot be reached: one click sets up Bankai's own Jenkins or signs in again. */}
                    {error && /can't reach|unreachable/i.test(error) && <button className="jk-button" type="button" onClick={() => void connectAutomatically()} disabled={busy}>{busy ? 'Connecting…' : 'Connect again'}</button>}
                    <button className="jk-button" type="button" onClick={() => void openJenkinsDashboard()}>Open Jenkins</button>
                    <button className="jk-button jk-button--quiet" type="button" onClick={() => void disconnect()} disabled={busy}>Disconnect</button>
                  </div>
                </div>
                {/* Bankai's own Jenkins: its sign-in, so it can be opened in any browser too (Desktop 0.2.3 and later). */}
                {connection.managed && connection.url && api?.getJenkinsLogin && api.copyJenkinsPassword && api.openJenkinsInBrowser
                  && <JenkinsLoginDetails url={connection.url} username={connection.username || 'bankai-admin'}
                    bridge={{ getJenkinsLogin: api.getJenkinsLogin, copyJenkinsPassword: api.copyJenkinsPassword, openJenkinsInBrowser: api.openJenkinsInBrowser }} />}
                {selectedJob && <p className="jk-hint">Pipeline: <span className="jk-mono">{jobs.find(job => job.url === selectedJob)?.name || selectedJob}</span></p>}
                {run && <div className={`jenkins-run-status jenkins-run-status--${run.state}`} role="status">
                  <strong>{run.state === 'success' ? 'Build succeeded' : run.state === 'failure' ? 'Build failed' : run.state === 'aborted' ? 'Build was stopped' : run.state === 'running' ? 'Build is running' : 'Build is queued'}</strong>
                  {run.number && <span> · #{run.number}</span>}
                  {run.commitSha && <span> · commit <span className="jk-mono">{run.commitSha.slice(0, 10)}</span></span>}
                  {run.durationMs && <span> · {(run.durationMs / 1000).toFixed(1)}s</span>}
                  {run.timestamp && <span> · {new Date(run.timestamp).toLocaleString()}</span>}
                  {run.buildUrl && <button type="button" className="jenkins-text-button" onClick={() => void openBuild()}>Open build in Bankai browser</button>}
                </div>}
              </>}
              {readiness?.checkoutAppUrl && <p className="jk-callout">
                <span>Private repository? Bankai needs checkout access once.</span>
                <a href={readiness.checkoutAppUrl} target="_blank" rel="noreferrer">{readiness.appConfigured ? `Grant access to ${readiness.repo} ↗` : 'GitHub App not configured by the Bankai operator'}</a>
              </p>}
              {error && (() => {
                const blocker = setupBlocker(error, api?.platform);
                return blocker
                  ? <SetupBlockerPanel blocker={blocker} onOpen={(link) => void openInstallPage(link)} />
                  : <p className="jenkins-browser-error jk-callout-error" role="alert"><LinkedText text={error} /></p>;
              })()}
              {message && <p className="jenkins-browser-status" role="status">{message}</p>}
            </div>
          </section>

          <JenkinsfileSetup projectId={projectId} state={jenkinsfileState} readinessMessage={readiness?.jenkinsfileMessage ?? null} />

          <JenkinsDeploymentSetup projectId={projectId} onSavedChange={setDeploymentEnabled} />
        </div>

        <aside className="jk-aside" aria-label="Jenkins setup progress">
          <h2>Setup</h2>
          <ol className="jk-checklist">
            <li className={`jk-check jk-check--${connection.connected ? 'done' : 'todo'}`}><span className="jk-check-mark" aria-hidden="true" /><div><strong>Connect Jenkins</strong><span>{connection.connected ? 'Connected' : 'One click: Docker, Jenkins and agents'}</span></div></li>
            <li className={`jk-check jk-check--${jenkinsfileState}`}><span className="jk-check-mark" aria-hidden="true" /><div><strong>Jenkinsfile on the default branch</strong><span>{jenkinsfileState === 'done' ? 'Reviewed and merged' : jenkinsfileState === 'todo' ? 'Needs setup' : jenkinsfileState === 'waiting' ? 'Checking…' : 'Checked after you connect'}</span></div></li>
            <li className={`jk-check jk-check--${deploymentEnabled ? 'done' : 'optional'}`}><span className="jk-check-mark" aria-hidden="true" /><div><strong>Deployment verification</strong><span>{deploymentEnabled ? 'Enabled' : 'Optional'}</span></div></li>
          </ol>
          <div className="jk-aside-note">
            <strong>How it runs</strong>
            <p>Bankai manages one multibranch pipeline for this repository. Each fix pull request gets its own job, reused across commits.</p>
            <p>Assign a ticket to start. Bankai follows CI, deployment, verification and evidence on its own.</p>
          </div>
        </aside>
      </div>}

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

// Desktop errors arrive as "Error invoking remote method 'bankai:…': Error: <message>"; people only need the message.
function errorMessage(error: unknown) {
  if (!(error instanceof Error)) return 'Something went wrong. Check the connection and try again.';
  return error.message.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, '');
}

/** What to do about a Docker or Jenkins problem during Connect Jenkins: why, and a button to its install page. */
function SetupBlockerPanel({ blocker, onOpen }: { blocker: SetupBlocker; onOpen: (url: string) => void }) {
  return <div className={`jk-blocker jk-blocker--${blocker.kind}`} role="alert">
    <strong className="jk-blocker-title">{blocker.title}</strong>
    <p>{blocker.body}</p>
    {blocker.link && <div className="jk-blocker-actions">
      <button className="jk-button jk-button--primary" type="button" onClick={() => onOpen(blocker.link!.url)}>
        {blocker.link.label}
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3h7v7M13 3 4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
    </div>}
  </div>;
}

/** Text with its https:// addresses as links, so a "download it from …" error can be followed with one click. */
function LinkedText({ text }: { text: string }) {
  return <>{text.split(/(https:\/\/[^\s,]+[^\s,.)])/g).map((part, index) => index % 2
    ? <a key={index} href={part} target="_blank" rel="noreferrer">{part}</a>
    : part)}</>;
}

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

function JenkinsfileSetup({ projectId, state, readinessMessage }: { projectId: string; state: StepState; readinessMessage: string | null }) {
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
    <section className="jk-section jenkinsfile-setup" aria-label="Jenkinsfile setup">
      <div className="jk-section-head">
        <span className="jk-step" aria-hidden="true">2</span>
        <div><h2>Jenkinsfile</h2><p>{readinessMessage ?? 'The pipeline Bankai runs for every fix, from the repository’s default branch.'}</p></div>
        <StepBadge state={state}>{state === 'done' ? 'Ready' : state === 'todo' ? 'Needs setup' : state === 'waiting' ? 'Checking' : 'After connecting'}</StepBadge>
        <button className="jk-button jk-button--quiet" type="button" onClick={() => void refresh()} disabled={busy}>Refresh</button>
      </div>
      {busy && !inspection && <p className="jenkins-download-note">Checking the repository’s default branch…</p>}
      {!busy && githubConnected === false && <p className="jenkins-download-note">Connect this project to GitHub before Bankai can inspect or propose a Jenkinsfile. <a href={`/workspace/${projectId}/settings`}>Open GitHub settings</a>.</p>}
      {inspection?.exists && !createdPr && !proposal && <>
        <details className="jk-code">
          <summary><span>Found <code>{inspection.path}</code> on <code>{inspection.branch}</code></span><span className="jk-code-toggle">View file</span></summary>
          <pre className="jenkinsfile-code-view">{inspection.content}</pre>
        </details>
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
