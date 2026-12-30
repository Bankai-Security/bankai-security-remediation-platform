import { resolveApiOrigin } from './api-origin';

const API_BASE_URL = resolveApiOrigin(window.__BANKAI_CONFIG__?.apiBaseUrl, import.meta.env.VITE_API_BASE_URL);
let refreshingSession: Promise<boolean> | null = null;

function refreshSessionCookie(): Promise<boolean> {
  if (!refreshingSession) {
    refreshingSession = fetch(`${API_BASE_URL}/api/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then((response) => {
        if (response.status === 401) window.dispatchEvent(new Event('bankai:auth-expired'));
        return response.ok;
      })
      .catch(() => false)
      .finally(() => { refreshingSession = null; });
  }
  return refreshingSession;
}

export class ApiError extends Error {
  readonly status: number;
  // Validation failures send details as an array of field errors; other errors
  // (e.g. the delete-guard 409) send an object. Keep the raw value in details
  // and expose fieldErrors only when it's actually the array form.
  readonly details?: unknown;
  readonly fieldErrors?: Array<{ path: string; message: string }>;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
    this.fieldErrors = Array.isArray(details) ? (details as Array<{ path: string; message: string }>) : undefined;
  }

  // Number of projects a delete would detach, from the 409 delete-guard.
  get projectCount(): number | null {
    const d = this.details as { projectCount?: unknown } | undefined;
    return typeof d?.projectCount === "number" ? d.projectCount : null;
  }
}

async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  // FormData bodies (file uploads) must NOT get an explicit Content-Type —
  // the browser sets one with the multipart boundary itself.
  const isFormData = options.body instanceof FormData;

  const request = () => fetch(`${API_BASE_URL}/api${path}`, {
    ...options,
    credentials: "include",
    headers: {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    },
  });
  let res = await request();
  if (res.status === 401 && path !== '/auth/refresh' && path !== '/auth/login' && path !== '/auth/signup' && path !== '/auth/reset-password') {
    if (await refreshSessionCookie()) res = await request();
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new ApiError(res.status, body.error ?? "Something went wrong. Please try again.", body.details);
  }

  return body as T;
}

export interface PublicUser {
  id: string;
  email: string | null;
  fullName: string | null;
  // False for accounts created via Google/GitHub SSO that never set a
  // Bankai password — gates whether password-based UI (change password,
  // the delete-account password confirmation) should even be shown.
  hasPassword: boolean;
}

export type SignupResult =
  | { status: "confirmation_required"; message: string }
  | { status: "signed_in"; user: PublicUser };

export function signup(input: { fullName: string; email: string; password: string }): Promise<SignupResult> {
  return apiFetch("/auth/signup", { method: "POST", body: JSON.stringify(input) });
}

export function login(input: { email: string; password: string }): Promise<{ status: "signed_in"; user: PublicUser }> {
  return apiFetch("/auth/login", { method: "POST", body: JSON.stringify(input) });
}

export function logout(): Promise<void> {
  return apiFetch("/auth/logout", { method: "POST" });
}

export function forgotPassword(email: string): Promise<{ message: string }> {
  return apiFetch("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) });
}

export type ResetPasswordResult =
  | { status: "signed_in"; user: PublicUser }
  | { status: "password_reset" };

export function resetPassword(input: { accessToken: string; newPassword: string }): Promise<ResetPasswordResult> {
  return apiFetch("/auth/reset-password", { method: "POST", body: JSON.stringify(input) });
}

// A real browser navigation (the provider's consent screen redirects the
// whole browser), not a fetch — callers should pass the result to
// openOAuthUrl. Works for both login and signup.
export function ssoAuthorizeUrl(provider: 'google' | 'github', desktop = false): string {
  // API_BASE_URL is '' when the API is served from the same origin, so give
  // URL a base; otherwise a relative path throws "Invalid URL".
  const url = new URL(`/api/auth/sso/${provider}`, API_BASE_URL || window.location.origin);
  if (desktop) url.searchParams.set('desktop', '1');
  return url.toString();
}

export function openOAuthUrl(url: string): Promise<void> {
  if (window.bankaiDesktop) return window.bankaiDesktop.openExternal(url);
  window.location.assign(url);
  return Promise.resolve();
}

export function exchangeDesktopAuthTransfer(code: string): Promise<{ user: PublicUser; needsOnboarding: boolean }> {
  return apiFetch('/auth/desktop/exchange', { method: 'POST', body: JSON.stringify({ code }) });
}

export function getSession(): Promise<{ user: PublicUser }> {
  return apiFetch("/auth/session", { method: "GET" });
}

export function updateProfile(input: { fullName: string }): Promise<{ user: PublicUser }> {
  return apiFetch("/auth/profile", { method: "PATCH", body: JSON.stringify(input) });
}

export function changePassword(input: { currentPassword: string; newPassword: string }): Promise<void> {
  return apiFetch("/auth/password", { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteAccount(password?: string): Promise<void> {
  return apiFetch("/auth/account", { method: "DELETE", body: JSON.stringify({ password }) });
}

export interface ProjectStats {
  totalCvits: number;
  slaBreachedPct: number;
  openTickets: number;
}

export interface SlaPolicyDays {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export type ProjectRole = "owner" | "admin" | "editor" | "viewer";

export interface Project {
  id: string;
  name: string;
  description: string | null;
  // Legacy free-text label (deprecated). The hierarchy placement is teams[] /
  // orgId below.
  teamName: string | null;
  // Every team the project belongs to (many-to-many). All share one org.
  teams: { id: string; name: string }[];
  orgId: string | null;
  status: "not_connected" | "active";
  services: string[];
  jiraSite: string | null;
  jiraKey: string | null;
  jiraConnected: boolean;
  slaPolicyDays: SlaPolicyDays;
  myRole: ProjectRole;
  stats: ProjectStats;
  lastIntakeAt: string | null;
  createdAt: string;
}

export function listProjects(): Promise<{ projects: Project[] }> {
  return apiFetch("/projects", { method: "GET" });
}

export function getProject(id: string): Promise<{ project: Project }> {
  return apiFetch(`/projects/${id}`, { method: "GET" });
}

export function createProject(input: {
  name: string;
  description?: string;
  teamIds?: string[];
  services?: string[];
}): Promise<{ project: Project }> {
  return apiFetch("/projects", { method: "POST", body: JSON.stringify(input) });
}

export function deleteProject(id: string, confirmName: string): Promise<void> {
  return apiFetch(`/projects/${id}`, { method: "DELETE", body: JSON.stringify({ confirmName }) });
}

// Sets the full list of teams a project belongs to (replace semantics; an empty
// array unassigns it from every team). All teams must be in one org.
export function updateProjectSettings(projectId: string, input: { teamIds: string[] }): Promise<{ teamIds: string[] }> {
  return apiFetch(`/projects/${projectId}`, { method: "PATCH", body: JSON.stringify(input) });
}

// ---------------------------------------------------------------------
// Jira connection
// ---------------------------------------------------------------------

export interface JiraConnection {
  connected: boolean;
  site: string | null;
  projectKey: string | null;
  email: string | null;
  connectedAt: string | null;
  oauthAuthorized: boolean;
  accountOAuthAvailable?: boolean;
}

export interface JiraAccountOAuthStatus { connected: boolean }
export function getJiraAccountOAuthStatus(): Promise<JiraAccountOAuthStatus> { return apiFetch("/auth/jira/status", { method: "GET" }); }
export function disconnectJiraAccountOAuth(): Promise<JiraAccountOAuthStatus> { return apiFetch("/auth/jira/disconnect", { method: "POST" }); }
export function startJiraAccountOAuth(returnTo?: "onboarding"): Promise<{ authorizationUrl: string }> {
  return apiFetch(`/auth/jira/authorize${returnTo ? `?returnTo=${returnTo}` : ""}`, { method: "GET" });
}
export function getJiraAccountOAuthSites(): Promise<{ sites: JiraOAuthSite[] }> { return apiFetch("/auth/jira/sites", { method: "GET" }); }
export function getJiraAccountOAuthProjects(cloudId: string): Promise<{ projects: JiraOAuthProject[] }> {
  return apiFetch(`/auth/jira/projects?cloudId=${encodeURIComponent(cloudId)}`, { method: "GET" });
}

export interface JiraOAuthSite { id: string; name: string; url: string; scopes: string[] }
export interface JiraOAuthProject { id: string; key: string; name: string; projectTypeKey?: string }

export function getJiraConnection(projectId: string): Promise<JiraConnection> {
  return apiFetch(`/projects/${projectId}/jira`, { method: "GET" });
}

export function connectJira(
  projectId: string,
  input: { site: string; email: string; apiToken: string; projectKey: string },
): Promise<JiraConnection & { reconciled: number; imported: number }> {
  return apiFetch(`/projects/${projectId}/jira/connect`, { method: "POST", body: JSON.stringify(input) });
}

export function disconnectJira(projectId: string): Promise<JiraConnection> {
  return apiFetch(`/projects/${projectId}/jira/disconnect`, { method: "POST" });
}

export interface VerificationSettings {
  verification_provider: "none" | "jenkins" | "hosted_ci";
  ci_bootstrap_status: "none" | "pr_open" | "ready";
  ci_bootstrap_pr_url: string | null;
}

export function getVerificationSettings(projectId: string): Promise<VerificationSettings> {
  return apiFetch(`/projects/${projectId}/verification`, { method: "GET" });
}

export function setVerificationProvider(projectId: string, provider: VerificationSettings["verification_provider"]): Promise<VerificationSettings> {
  return apiFetch(`/projects/${projectId}/verification`, { method: "PUT", body: JSON.stringify({ provider }) });
}

export function startJiraOAuth(projectId: string, returnTo?: "onboarding"): Promise<{ authorizationUrl: string }> {
  return apiFetch(`/projects/${projectId}/jira/oauth/start`, { method: "POST", ...(returnTo ? { body: JSON.stringify({ returnTo }) } : {}) });
}

export function getJiraOAuthSites(projectId: string): Promise<{ sites: JiraOAuthSite[] }> {
  return apiFetch(`/projects/${projectId}/jira/oauth/sites`, { method: "GET" });
}

export function getJiraOAuthProjects(projectId: string, cloudId: string): Promise<{ projects: JiraOAuthProject[] }> {
  return apiFetch(`/projects/${projectId}/jira/oauth/projects?cloudId=${encodeURIComponent(cloudId)}`, { method: "GET" });
}

export function selectJiraOAuthProject(projectId: string, input: { cloudId: string; projectKey: string }): Promise<JiraConnection & { reconciled: number; imported: number }> {
  return apiFetch(`/projects/${projectId}/jira/oauth/select`, { method: "POST", body: JSON.stringify(input) });
}

// ---------------------------------------------------------------------
// GitHub connection
// ---------------------------------------------------------------------

export interface GithubConnection {
  checkoutAppUrl?: string | null;
  connected: boolean;
  repo: string | null;
  defaultBranch: string | null;
  connectedAt: string | null;
  webhookRegistered: boolean;
  workflowRunReporting: boolean;
  webhookUrl: string | null;
  // Only ever present in the response right after connectGithub() — shown
  // once, like the PAT itself, when auto-registration wasn't possible and
  // the user needs to paste it into GitHub's "Add webhook" form manually.
  webhookSecret?: string;
}

export async function prepareDirectJob(projectId: string, repo: string, pr: number, sha: string) {
  if (!window.bankaiDesktop?.prepareDirectJob) throw new Error("Update Bankai Desktop to run direct PR checks.");
  const checkout = await apiFetch<{repo: string; token: string | null}>(`/projects/${projectId}/github/jenkins-checkout`,
    { method: "POST", body: JSON.stringify({pr, sha}) });
  if (checkout.repo !== repo) throw new Error("The connected repository changed. Refresh before starting checks.");
  return window.bankaiDesktop.prepareDirectJob({...checkout, pr, sha});
}

export interface JenkinsCheckoutSetup {
  repo:string; defaultBranch:string; checkoutAppUrl:string|null; appConfigured:boolean;
  jenkinsfileReady:boolean; jenkinsfileMessage:string;
  imageBuildReady?:boolean; imageBuildMessage?:string;
}
export function getJenkinsCheckoutSetup(projectId:string):Promise<JenkinsCheckoutSetup> {
  return apiFetch(`/projects/${projectId}/github/jenkins-setup`,{method:"GET"});
}

/** Verify the open PR still targets the default branch and uses the reviewed Jenkinsfile. */
export async function validateJenkinsPullRequest(projectId:string, pr:number, sha:string):Promise<void> {
  await apiFetch(`/projects/${projectId}/github/jenkins-checkout`,{method:"POST",body:JSON.stringify({pr,sha})});
}


export function getGithubConnection(projectId: string): Promise<GithubConnection> {
  return apiFetch(`/projects/${projectId}/github`, { method: "GET" });
}

export function connectGithub(
  projectId: string,
  input: { repo: string; token: string; baseBranch?: string },
): Promise<GithubConnection> {
  return apiFetch(`/projects/${projectId}/github/connect`, { method: "POST", body: JSON.stringify(input) });
}

export function disconnectGithub(projectId: string): Promise<GithubConnection> {
  return apiFetch(`/projects/${projectId}/github/disconnect`, { method: "POST" });
}

export function scanGithubRepo(projectId: string): Promise<{ scan: Scan }> {
  return apiFetch(`/projects/${projectId}/github/scan`, { method: "POST" });
}

export function connectGithubFromAccount(
  projectId: string,
  input: { repo: string; baseBranch?: string },
): Promise<GithubConnection> {
  return apiFetch(`/projects/${projectId}/github/connect-account`, { method: "POST", body: JSON.stringify(input) });
}

export interface JenkinsfileInspection {
  repo: string;
  branch: string;
  headSha: string;
  exists: boolean;
  path: string;
  content: string | null;
}

export interface JenkinsfileProposal {
  repo: string;
  branch: string;
  baseSha: string;
  path: string;
  content: string;
  summary: string;
  assumptions: string[];
  detectedCommands: Array<{ stage: "Install" | "Build" | "Test"; command: string; evidence: string }>;
}

export interface JenkinsfilePullRequest {
  pullRequest: { number: number; url: string; state: "open" | "closed"; headRef: string | null; headSha: string | null; merged: boolean };
  branchName: string;
  commitSha: string;
  path: string;
}

export interface HostedCiProposal {
  repo: string;
  branch: string;
  baseSha: string;
  path: string;
  content: string;
  summary: string;
  detectedCommands: Array<{ stage: string; command: string; evidence: string }>;
  assumptions: string[];
}

export function generateHostedCiProposal(projectId: string): Promise<HostedCiProposal> {
  return apiFetch(`/projects/${projectId}/github/hosted-ci/proposal`, { method: "POST", body: JSON.stringify({}) });
}

export function createHostedCiSetupPullRequest(projectId: string, input: { baseSha: string; content: string }): Promise<{ pullRequest: JenkinsfilePullRequest; branchName: string; commitSha: string; path: string; setupStatus: "pr_open" }> {
  return apiFetch(`/projects/${projectId}/github/hosted-ci/pull-request`, { method: "POST", body: JSON.stringify(input) });
}

export function inspectJenkinsfile(projectId: string): Promise<JenkinsfileInspection> {
  return apiFetch(`/projects/${projectId}/github/jenkinsfile`, { method: "GET" });
}

export function generateJenkinsfileProposal(projectId: string): Promise<JenkinsfileProposal> {
  return apiFetch(`/projects/${projectId}/github/jenkinsfile/proposal`, { method: "POST", body: JSON.stringify({}) });
}

export function createJenkinsfilePullRequest(projectId: string, input: { baseSha: string; content: string; summary: string; assumptions: string[] }): Promise<JenkinsfilePullRequest> {
  return apiFetch(`/projects/${projectId}/github/jenkinsfile/pull-request`, { method: "POST", body: JSON.stringify(input) });
}

export function updateJenkinsfilePullRequest(projectId: string, input: { prNumber: number; branchName: string; content: string }): Promise<{ commitSha: string; branchName: string; path: string }> {
  return apiFetch(`/projects/${projectId}/github/jenkinsfile/pull-request/update`, { method: "POST", body: JSON.stringify(input) });
}

// ---------------------------------------------------------------------
// GitHub account connection (per-user OAuth grant, reused by the repo
// picker across every project) — distinct from the per-project connection
// above, which stays available as a manual PAT fallback.
// ---------------------------------------------------------------------

export interface GithubAccountStatus {
  connected: boolean;
  login: string | null;
}

export function getGithubAccountStatus(): Promise<GithubAccountStatus> {
  return apiFetch("/auth/github/status", { method: "GET" });
}

export function disconnectGithubAccount(): Promise<GithubAccountStatus> {
  return apiFetch("/auth/github/disconnect", { method: "POST" });
}

export interface GithubUserRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
}

export function listMyGithubRepos(): Promise<{ repos: GithubUserRepo[] }> {
  return apiFetch("/auth/github/repos", { method: "GET" });
}

// Fetch the authorization URL through apiFetch so expired sessions refresh
// before the browser leaves Bankai for GitHub.
export function startGithubAccountOAuth(): Promise<{ authorizationUrl: string }> {
  // From Bankai Desktop, GitHub's callback reopens the app rather than the browser version of Bankai.
  return apiFetch("/auth/github/authorize-url", { method: "POST", body: JSON.stringify(window.bankaiDesktop ? { desktop: true } : {}) });
}

// ---------------------------------------------------------------------
// SLA policy
// ---------------------------------------------------------------------

export function updateSlaPolicy(projectId: string, input: SlaPolicyDays): Promise<SlaPolicyDays> {
  return apiFetch(`/projects/${projectId}/sla`, { method: "PATCH", body: JSON.stringify(input) });
}

// ---------------------------------------------------------------------
// Repository profile
// ---------------------------------------------------------------------

/** What Bankai worked out, and where it saw it. */
export interface Inferred<T> { value: T; from: string }

export interface ProfiledApp {
  root: string;
  ecosystem: "node" | "python" | "other";
  name: string;
  supported: boolean;
  reason: string | null;
  framework: Inferred<string> | null;
  /** The language version as the repository writes it. */
  runtime: Inferred<string> | null;
  /** The one version Bankai suggests, or null with the reason. */
  version: Inferred<string> | null;
  versionProblem: string | null;
  install: Inferred<string> | null;
  build: Inferred<string> | null;
  start: Inferred<string> | null;
  test: Inferred<string> | null;
  port: Inferred<number> | null;
  services: { name: string; from: string }[];
  settings: { name: string; from: string; optional: boolean; secret: boolean }[];
  /** `mounted` says whether the path is the full address. */
  routes: { method: string; path: string; file: string; line: number; mounted: boolean; inputs: { name: string; in: "query" | "body" }[] }[];
  missing: ("start" | "port" | "lockfile" | "runtime")[];
}

/** What a person approved for one app. */
export interface ApprovedApp {
  root: string;
  ecosystem: "node" | "python";
  /** Null only in approvals from before it was asked for. */
  version: string | null;
  install: string | null;
  build: string | null;
  start: string;
  test: string | null;
  port: number;
  services: string[];
  /** Made-up values for a test run. */
  settings: { name: string; value: string }[];
  /** A made-up account. Null when the app is tested without a login. */
  login: ApprovedLogin | null;
  /** Whether a recorder may run inside the app during a live test. Missing in approvals from before it was asked for. */
  trace?: boolean;
}

export interface ApprovedLogin {
  path: string;
  format: "json" | "form";
  fields: { name: string; value: string }[];
  passwordField: string;
  signup: { path: string; fields: { name: string; value: string }[] } | null;
}

export interface ProfileApproval { apps: ApprovedApp[]; approvedAt: string }

export interface RepositoryProfileResponse {
  repository: string | null;
  scannedCommit: string | null;
  /** Null when the last scanned commit has no profile. */
  current: {
    id: string;
    commitSha: string;
    createdAt: string;
    profile: { version: number; monorepo: boolean; apps: ProfiledApp[]; incomplete: string | null };
    approval: ProfileApproval | null;
  } | null;
  /** What was approved for an earlier commit. It approves nothing for this one. */
  suggested: ApprovedApp[];
  /** Language versions to choose from, best first. */
  versions: { node: string[]; python: string[] };
}

export function getRepositoryProfile(projectId: string): Promise<RepositoryProfileResponse> {
  return apiFetch(`/projects/${projectId}/profile`);
}

/** An empty list withdraws the approval. */
export function approveRepositoryProfile(projectId: string, profileId: string, apps: ApprovedApp[]): Promise<{ approval: ProfileApproval | null }> {
  return apiFetch(`/projects/${projectId}/profile/approval`, { method: "PUT", body: JSON.stringify({ profileId, apps }) });
}

// ---------------------------------------------------------------------
// Live tests
// ---------------------------------------------------------------------

/** What ZAP or Schemathesis reported. Its texts quote the tested app: show them as plain text only. */
export interface LiveProblem {
  fingerprint: string;
  title: string;
  severity: "High" | "Medium" | "Low";
  confidence: "High" | "Medium" | "Low";
  cwe: string | null;
  method: string;
  path: string;
  input: string | null;
  attack: string | null;
  evidence: string | null;
  description: string;
  solution: string;
  file: string | null;
  line: number | null;
  places: number;
  /** Findings in the code that may be the cause, or why there are none. Missing in results from before they were matched. */
  match?: { links: LiveLink[]; reason: string | null };
}

export interface LiveLink { findingId: string; title: string; file: string; line: number | null; confidence: "High" | "Medium" | "Low"; why: string }

/** What changed since the test before. A list is null when it cannot be told. */
export type LiveSince = { commitSha: string } & ({ comparable: false; reason: string } | { comparable: true; added: string[] | null; missing: string[] | null; same: string[] });

export interface LiveAppRun {
  root: string;
  ecosystem: "node" | "python";
  outcome: "ran" | "could_not_test";
  reason: string | null;
  log: string;
  test: {
    version: string;
    status: "complete" | "partial" | "failed";
    reason: string | null;
    /** `failing` is missing in results from before it was counted. */
    routes: { known: number; answered: number; behindLogin: number; failing?: number };
    /** Null or missing when no login was set up. */
    login?: { ok: boolean; opened: number } | null;
    problems: LiveProblem[];
  } | null;
  /** What unexpected values did. Missing in results from before it was tested. */
  api?: { version: string; status: "complete" | "partial" | "failed"; reason: string | null; routes: { known: number; tested: number }; problems: LiveProblem[] } | null;
  /** What the app's own OpenAPI description added. Null or missing when it has none. */
  described?: { from: string[]; unreadable: string[]; added: number; unconfirmed: number; cut: boolean } | null;
  /** What a real browser saw. Missing in results from before it was tested. */
  browser?: { version: string; status: "complete" | "partial" | "failed"; reason: string | null; pages: number; added: number; problems: LiveProblem[] } | null;
  /** Which files answered each route. Null or missing when nobody asked for it. */
  trace?: { status: "complete" | "partial" | "failed"; reason: string | null; routes: { method: string; path: string; files: string[] }[] } | null;
  /** Missing when there was no earlier test. */
  since?: { test?: LiveSince; api?: LiveSince; browser?: LiveSince };
}

export interface LiveTest {
  id: string;
  commitSha: string;
  status: "queued" | "running" | "done" | "failed";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Only when it is done. Done means that it ended, not that the app is safe. */
  result: { apps: LiveAppRun[] } | null;
  error: string | null;
}

export interface LiveTestsResponse {
  repository: string | null;
  scannedCommit: string | null;
  /** What can be tested now. Null until a person approved the last scanned commit. */
  approved: { profileId: string; commitSha: string } | null;
  latest: LiveTest | null;
  lastResult: LiveTest | null;
  /** Tests left this month, of `monthly`. */
  left: number;
  monthly: number;
}

export function getLiveTests(projectId: string): Promise<LiveTestsResponse> {
  return apiFetch(`/projects/${projectId}/live-tests`);
}

export function startLiveTest(projectId: string, profileId: string): Promise<{ liveTest: LiveTest }> {
  return apiFetch(`/projects/${projectId}/live-tests`, { method: "POST", body: JSON.stringify({ profileId }) });
}

// ---------------------------------------------------------------------
// Scans (Report Intake)
// ---------------------------------------------------------------------

export interface Scan {
  id: string;
  filename: string | null;
  fileSizeBytes: number;
  rowCount: number;
  serviceCount: number;
  newDeltaCount: number;
  changedCount: number;
  inProgressCount: number;
  notDetectedCount: number;
  status: "Queued" | "Processing" | "Done" | "Failed";
  errorMessage: string | null;
  source: "csv" | "github_ai";
  triggerType: "manual" | "webhook" | "initial" | null;
  scanType?: "baseline" | "push" | "pull_request";
  pullRequestNumber?: number | null;
  commitSha: string | null;
  baseCommitSha: string | null;
  branch: string | null;
  findingCount: number | null;
  scannerRuns: { scanner: string; version: string; findings: number; status: "complete" | "skipped" | "failed"; reason?: string }[];
  scanComplete: boolean;
  createdAt: string;
}

export function listScans(projectId: string): Promise<{ scans: Scan[] }> {
  return apiFetch(`/projects/${projectId}/scans`, { method: "GET" });
}

export function getScan(projectId: string, scanId: string): Promise<{ scan: Scan }> {
  return apiFetch(`/projects/${projectId}/scans/${scanId}`, { method: "GET" });
}

export function uploadScan(projectId: string, file: File): Promise<{ scan: Scan }> {
  const formData = new FormData();
  formData.append("file", file);
  return apiFetch(`/projects/${projectId}/scans`, { method: "POST", body: formData });
}

// ---------------------------------------------------------------------
// Findings (AI Triage)
// ---------------------------------------------------------------------

export type Severity = "Critical" | "High" | "Medium" | "Low";
export type Bucket = "New Delta" | "In Progress" | "Changed" | "Resolved";
export type SlaStatus = "Missed" | "Approaching" | "On track";
export type TicketStatus = "To Do" | "In Progress" | "In Review" | "Done";

export interface Finding {
  id: string;
  externalId: string | null;
  title: string;
  service: string;
  severity: Severity;
  cvssScore: number | null;
  sla: SlaStatus;
  slaDueDate: string | null;
  bucket: Bucket;
  notDetectedInLatestScan: boolean;
  /** A newer rule reports the same problem, so this finding is neither open nor fixed. */
  replaced: boolean;
  confidence: number;
  firstSeen: string;
  dateFound: string | null;
  findingType: string | null;
  description: string | null;
  evidence: string;
  rationale: string | null;
  fixAvailable: string | null;
  sourceUrl: string | null;
  ticketId: string | null;
  ticketKey: string | null;
  ticketStatus: TicketStatus | null;
  createdAt: string;
  source: "csv" | "github_ai" | "jira_import";
  remediationGuidance: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  commitSha: string | null;
}

export interface FindingFilters {
  service?: string;
  severity?: string;
  sla?: string;
  bucket?: string;
  [key: string]: string | undefined;
}

function toQueryString<T extends Record<string, string | undefined>>(filters: T): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value && value !== "all") params.set(key, value);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function listFindings(projectId: string, filters: FindingFilters = {}): Promise<{ findings: Finding[] }> {
  return apiFetch(`/projects/${projectId}/findings${toQueryString(filters)}`, { method: "GET" });
}

/** Open findings of Bankai's own scans, as SARIF for other security tools. */
export function exportSarif(projectId: string): Promise<object> {
  return apiFetch(`/projects/${projectId}/findings?format=sarif`, { method: "GET" });
}

export function reassignFindingBucket(projectId: string, findingId: string, bucket: Bucket): Promise<{ finding: Finding }> {
  return apiFetch(`/projects/${projectId}/findings/${findingId}`, { method: "PATCH", body: JSON.stringify({ bucket }) });
}

export function reassignFindingService(projectId: string, findingId: string, service: string): Promise<{ finding: Finding }> {
  return apiFetch(`/projects/${projectId}/findings/${findingId}`, { method: "PATCH", body: JSON.stringify({ service }) });
}

// ---------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------

export interface Ticket {
  pipeline?: {ready:boolean;reason:string;commitSha:string|null;deploymentConfigured:boolean;ciRebuildable?:boolean;
    verificationState?:string;verificationLabel?:string;deadlineAt?:string|null;nextAction?:string|null;
    vulnerabilityRecheck?:'passed'|'failed'|'pending'|'untested';
    evidence:Array<{destination:string;status:string;url:string|null;error:string|null}>;
    history:Array<{runId:string;commitSha:string|null;ci:string|null;deployment:string|null;verification:string|null;artifactDigest:string|null;buildUrl:string|null;verificationBuildUrl?:string|null;superseded:boolean}>};
  id: string;
  key: string;
  title: string;
  service: string;
  severity: Severity;
  status: TicketStatus;
  dueDate: string | null;
  overdue: boolean;
  findingId: string;
  findingExternalId: string | null;
  jiraIssueKey: string | null;
  jiraIssueUrl: string | null;
  jiraSyncError: string | null;
  githubBranchName: string | null;
  githubBranchUrl: string | null;
  githubBranchError: string | null;
  githubPrNumber: number | null;
  githubPrUrl: string | null;
  /** resolved_externally: a complete scan no longer finds the issue, so Bankai closed the ticket without a merged fix. */
  githubPrState: "open" | "merged" | "closed" | "resolved_externally" | null;
  /** After the merge: whether a scan of the default branch confirmed the fix. "closed" means a person closed it without that. */
  mergedFix?: "waiting" | "unconfirmed" | "confirmed" | "closed" | null;
  githubPrError: string | null;
  githubPrLowConfidence: boolean;
  ciStatus: "pending_setup" | "queued" | "running" | "passed" | "failed" | "retrying" | "needs_review" | "cancelled" | null;
  ciRunUrl: string | null;
  ciError: string | null;
  cdStatus: "not_configured" | "queued" | "running" | "passed" | "failed" | "needs_review" | "cancelled";
  cdVerificationStatus: "not_configured" | "queued" | "running" | "passed" | "failed" | "needs_review" | "cancelled";
  cdVerificationEnvironment: string | null;
  cdVerificationError: string | null;
  cdRunUrl: string | null;
  cdError: string | null;
  cdTargetUrl: string | null;
  /** Kido's fix loop across CI, deployment and verification. */
  autoFix?: {
    status: "idle" | "fixing" | "waiting_setup" | "rebuilding" | "stopped";
    stage: "ci" | "deploy" | "verify" | null;
    setupPrUrl: string | null;
    message: string | null;
  };
  createdAt: string;
}

export interface JenkinsPipelineClaim {
  artifactDigest?: string | null; artifactUri?: string | null;
  ciPassed?: boolean; deploymentConfiguration?: JenkinsDeploymentConfiguration; deploymentSearchSince?: string | null;
  runId: string; ticketId: string; commitSha: string | null; branch: string; pullRequestNumber: number;
  retryCount: number; jobUrl: string; resume?: boolean; manualRetry?: boolean; buildUrl?: string | null; buildNumber?: number | null; buildSearchSince?: string | null;
  deploymentStatus?: string | null; deploymentBuildUrl?: string | null; deploymentJobUrl?: string | null; verificationStatus?: string | null;
}
export interface JenkinsDeploymentConfiguration {
  enabled: boolean; verificationEnabled: boolean; environment: string; jobUrl: string; containerPort?: number; parameters: Record<string, string>;
}
export function getJenkinsDeploymentSettings(projectId: string): Promise<{configuration: JenkinsDeploymentConfiguration | null}> {
  return apiFetch(`/projects/${projectId}/pipeline/deployment-settings`);
}
export function saveJenkinsDeploymentSettings(projectId: string, configuration: JenkinsDeploymentConfiguration): Promise<{configuration: JenkinsDeploymentConfiguration}> {
  return apiFetch(`/projects/${projectId}/pipeline/deployment-settings`, {method: "PUT", body: JSON.stringify(configuration)});
}
export function claimJenkinsPipeline(projectId: string, input: { deviceId: string; jobUrl: string }): Promise<JenkinsPipelineClaim | undefined> {
  return apiFetch(`/projects/${projectId}/pipeline/claim`, { method: "POST", body: JSON.stringify(input) });
}
export function heartbeatJenkinsPipeline(projectId: string, runId: string, deviceId: string): Promise<{accepted: boolean}> {
  return apiFetch(`/projects/${projectId}/pipeline/runs/${runId}/heartbeat`, {method: "POST", body: JSON.stringify({deviceId})});
}
export function reportJenkinsSetupFailure(projectId: string, error: string): Promise<{ updatedRuns: number }> {
  return apiFetch(`/projects/${projectId}/pipeline/setup-failure`, { method: "POST", body: JSON.stringify({ error }) });
}
export function finishJenkinsPipeline(projectId: string, runId: string, input: {
  artifact?: unknown; registryManifest?: string | null;
  deviceId: string; state: "passed" | "failed" | "cancelled" | "needs_review"; jobUrl?: string; buildUrl?: string; buildNumber?: number | null;
  commitSha?: string | null; failureLog?: string;
}): Promise<{ ciStatus: string; retrying: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/runs/${runId}/result`, { method: "POST", body: JSON.stringify(input) });
}
export function reportJenkinsPipelineProgress(projectId: string, runId: string, input: { deviceId: string; jobUrl?: string; buildUrl: string; buildNumber?: number }): Promise<{ accepted: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/runs/${runId}/progress`, { method: "POST", body: JSON.stringify(input) });
}
export function reportJenkinsDeployment(projectId: string, runId: string, input: {
  deviceId: string; state: "running" | "passed" | "failed" | "needs_review" | "cancelled";
  observedArtifactDigest?: string; jobUrl?: string; buildUrl?: string; buildNumber?: number | null; targetUrl?: string | null; error?: string; verificationEnvironment?: string; checkedOutCommitSha?: string | null;
  /** The failed deployment's console output (its last 12 KB, redacted by the desktop): Kido's evidence. */
  failureLog?: string;
}): Promise<{ cdStatus: string }> {
  return apiFetch(`/projects/${projectId}/pipeline/runs/${runId}/deployment`, { method: "POST", body: JSON.stringify(input) });
}
export function reportJenkinsDeploymentVerification(projectId: string, runId: string, input: {
  deviceId: string; state: "running" | "passed" | "failed" | "needs_review";
  environment: string; buildUrl: string; observedArtifactDigest?: string; observedCommitSha?: string; deploymentOutcome?: "passed" | "failed"; deploymentCompletedAt?: string;
  checks?: Array<{ name: string; passed: boolean; detail?: string }>; verificationError?: string;
}): Promise<{ verificationStatus: string }> {
  return apiFetch(`/projects/${projectId}/pipeline/runs/${runId}/verification`, { method: "POST", body: JSON.stringify(input) });
}
export function cancelQueuedJenkinsPipeline(projectId: string, ticketId: string): Promise<{ cancelled: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/tickets/${ticketId}/cancel`, { method: "POST" });
}
export function retryJenkinsVerification(projectId: string, ticketId: string): Promise<{ queued: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/tickets/${ticketId}/retry`, { method: "POST" });
}
export function retryJenkinsDeployment(projectId: string, ticketId: string, input: { deviceId: string; jobUrl: string; targetJobUrl: string; verificationEnvironment?: string | null }): Promise<{
  runId: string; commitSha: string; ciBuildUrl: string; artifactDigest: string | null; artifactUri: string | null; jobUrl: string; verificationEnvironment: string | null;
}> {
  return apiFetch(`/projects/${projectId}/pipeline/tickets/${ticketId}/deployment-retry`, { method: "POST", body: JSON.stringify(input) });
}
export function retryJenkinsDeploymentVerification(projectId: string, ticketId: string, input: { deviceId: string }): Promise<{
  runId: string; buildUrl: string; commitSha: string; environment: string;
}> {
  return apiFetch(`/projects/${projectId}/pipeline/tickets/${ticketId}/deployment-verification-retry`, { method: "POST", body: JSON.stringify(input) });
}
export function reconcileJenkinsDeployment(projectId: string, ticketId: string, input: {
  deviceId: string; buildUrl: string; commitSha: string; state: "passed" | "failed" | "cancelled"; buildNumber?: number | null;
}): Promise<{ cdStatus: "passed" | "failed" | "cancelled"; retryable: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/tickets/${ticketId}/deployment-reconcile`, { method: "POST", body: JSON.stringify(input) });
}
export type JenkinsAuditAction = "connected" | "disconnected" | "ci_job_selected" | "cd_enabled" | "cd_disabled" | "cd_job_selected" | "manual_build_started";
export function recordJenkinsAuditAction(projectId: string, action: JenkinsAuditAction): Promise<{ recorded: boolean }> {
  return apiFetch(`/projects/${projectId}/pipeline/audit`, { method: "POST", body: JSON.stringify({ action }) });
}

export interface TicketFilters {
  service?: string;
  severity?: string;
  status?: string;
  [key: string]: string | undefined;
}

export function listTickets(projectId: string, filters: TicketFilters = {}): Promise<{ tickets: Ticket[] }> {
  return apiFetch(`/projects/${projectId}/tickets${toQueryString(filters)}`, { method: "GET" });
}

export function createTickets(
  projectId: string,
  findingIds: string[],
): Promise<{ tickets: Ticket[]; skipped: string[]; queued: string[]; failed: string[] }> {
  return apiFetch(`/projects/${projectId}/tickets`, { method: "POST", body: JSON.stringify({ findingIds }) });
}

export function updateTicketStatus(projectId: string, ticketId: string, status: TicketStatus): Promise<{ ticket: Ticket }> {
  return apiFetch(`/projects/${projectId}/tickets/${ticketId}`, { method: "PATCH", body: JSON.stringify({ status }) });
}

// Reopens a Done ticket whose finding is still open so triage can drive
// remediation again (e.g. after a stale Done was inherited from Jira).
export function reopenTicket(projectId: string, ticketId: string): Promise<{ ticket: Ticket }> {
  return apiFetch(`/projects/${projectId}/tickets/${ticketId}/reopen`, { method: "POST" });
}

// Re-runs Bankai's fix. Without a PR it retries a failed generation; with an
// unmerged PR it closes that PR, deletes its branch and starts over from Fix.
export function retryTicketFix(projectId: string, ticketId: string): Promise<{ queued: boolean }> {
  return apiFetch(`/projects/${projectId}/tickets/${ticketId}/retry-fix`, { method: "POST" });
}

// Also polls GitHub for any ticket with an open pull request and applies
// the merged/closed transition — a fallback for when GitHub's pull_request
// webhook can't reach this backend (e.g. local dev with no public URL), so
// merges aren't stuck waiting on a webhook that will never arrive.
export function syncTicketsToJira(projectId: string): Promise<{
  synced: number;
  failed: number;
  statusPulled: number;
  removed: number;
  reconciled: number;
  imported: number;
  prMerged: number;
  prClosed: number;
  prFailed: number;
}> {
  return apiFetch(`/projects/${projectId}/tickets/sync`, { method: "POST" });
}

// ---------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------

export interface ActivityEvent {
  id: string;
  type: "upload" | "triage" | "ticket" | "sla" | "pipeline";
  actor: string;
  summary: string;
  linkLabel: string | null;
  linkTo: string | null;
  meta: string | null;
  createdAt: string;
}

export interface Overview {
  kpis: {
    totalCvits: number;
    slaBreachedPct: number;
    openTickets: number;
    inReviewTickets: number;
    meanTimeToRemediateDays: number;
  };
  severityDistribution: { label: Severity; count: number; pct: number }[];
  serviceBreakdown: { name: string; total: number; missed: number; approaching: number; onTrack: number }[];
  trend: { date: string; totalFindings: number }[];
  recentActivity: ActivityEvent[];
}

export function getOverview(projectId: string): Promise<{ overview: Overview }> {
  return apiFetch(`/projects/${projectId}/overview`, { method: "GET" });
}

// ---------------------------------------------------------------------
// History
// ---------------------------------------------------------------------

export type RemediationMethod = "pull_request" | "collateral" | "rescan";

export interface HistoryLedgerEntry {
  id: string;
  title: string;
  cve: string | null;
  severity: Severity;
  service: string | null;
  firstSeenAt: string;
  remediatedAt: string | null;
  daysToRemediate: number | null;
  method: RemediationMethod | null;
  ticketKey: string | null;
  prNumber: number | null;
  prUrl: string | null;
}

export interface RemediationHistory {
  kpis: {
    lifetimeCvits: number;
    remediated: number;
    open: number;
    remediationRatePct: number;
    medianDaysToRemediate: number | null;
    fastestDays: number | null;
    slowestDays: number | null;
  };
  monthly: { month: string; found: number; remediated: number; openAtEnd: number }[];
  bySeverity: { label: Severity; found: number; remediated: number }[];
  ledger: HistoryLedgerEntry[];
}

export function getHistory(projectId: string): Promise<{ history: RemediationHistory }> {
  return apiFetch(`/projects/${projectId}/history`, { method: "GET" });
}

// ---------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------

export interface ActivityFilters {
  type?: string;
  actor?: string;
  [key: string]: string | undefined;
}

export function listActivity(projectId: string, filters: ActivityFilters = {}): Promise<{ activity: ActivityEvent[] }> {
  return apiFetch(`/projects/${projectId}/activity${toQueryString(filters)}`, { method: "GET" });
}

// ---------------------------------------------------------------------
// Members and invites
// ---------------------------------------------------------------------

export type MemberRole = "owner" | "admin" | "editor" | "viewer";

export interface ProjectMember {
  id: string;
  userId: string;
  name: string;
  email: string | null;
  role: MemberRole;
}

export interface PendingProjectInvite {
  id: string;
  token: string;
  email: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
  expiresAt: string;
}

export function listMembers(projectId: string): Promise<{ members: ProjectMember[]; invites: PendingProjectInvite[] }> {
  return apiFetch(`/projects/${projectId}/members`, { method: "GET" });
}

export function inviteMember(
  projectId: string,
  input: { email: string; role: Exclude<MemberRole, "owner"> },
): Promise<{ invite: PendingProjectInvite; inviteUrl: string }> {
  return apiFetch(`/projects/${projectId}/members/invite`, { method: "POST", body: JSON.stringify(input) });
}

export function updateMemberRole(projectId: string, memberId: string, role: Exclude<MemberRole, "owner">): Promise<void> {
  return apiFetch(`/projects/${projectId}/members/${memberId}`, { method: "PATCH", body: JSON.stringify({ role }) });
}

export function removeMember(projectId: string, memberId: string): Promise<void> {
  return apiFetch(`/projects/${projectId}/members/${memberId}`, { method: "DELETE" });
}

export function revokeInvite(projectId: string, inviteId: string): Promise<void> {
  return apiFetch(`/projects/${projectId}/members/invites/${inviteId}`, { method: "DELETE" });
}

// Revokes the pending (possibly expired) invite and issues a fresh link.
export function resendMemberInvite(projectId: string, inviteId: string): Promise<{ invite: PendingProjectInvite; inviteUrl: string }> {
  return apiFetch(`/projects/${projectId}/members/invites/${inviteId}/resend`, { method: "POST" });
}

export interface MyInvite {
  id: string;
  token: string;
  projectId: string | null;
  projectName: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
}

export function listMyInvites(): Promise<{ invites: MyInvite[] }> {
  return apiFetch("/invites", { method: "GET" });
}

export interface InviteDetails {
  id: string;
  projectId: string | null;
  projectName: string;
  role: Exclude<MemberRole, "owner">;
  status: string;
  createdAt: string;
}

export function getInviteByToken(token: string): Promise<InviteDetails> {
  return apiFetch(`/invites/${token}`, { method: "GET" });
}

export function acceptInvite(token: string): Promise<{ projectId: string }> {
  return apiFetch(`/invites/${token}/accept`, { method: "POST" });
}

export function declineInvite(token: string): Promise<void> {
  return apiFetch(`/invites/${token}/decline`, { method: "POST" });
}

// ---------------------------------------------------------------------
// Organizations (Org → Team → Project hierarchy)
// ---------------------------------------------------------------------

export interface OrgSummary {
  id: string;
  name: string;
  myRole: MemberRole;
  createdAt: string;
}

export interface OrgProjectRef {
  id: string;
  name: string;
  status: "not_connected" | "active";
}

export interface OrgTeam {
  id: string;
  name: string;
  projects: OrgProjectRef[];
}

// The teams/projects rollup the API returns is already RLS-scoped to what the
// caller can see — an org member inherits at least viewer on every project in
// the org, a narrower grant returns a narrower tree. The frontend never
// re-filters it; it just renders whatever came back.
export interface OrgDetail extends OrgSummary {
  teams: OrgTeam[];
}

export function listOrgs(): Promise<{ orgs: OrgSummary[] }> {
  return apiFetch("/orgs", { method: "GET" });
}

export function getOrg(id: string): Promise<{ org: OrgDetail }> {
  return apiFetch(`/orgs/${id}`, { method: "GET" });
}

export function createOrg(input: { name: string }): Promise<{ org: OrgDetail }> {
  return apiFetch("/orgs", { method: "POST", body: JSON.stringify(input) });
}

export function updateOrg(orgId: string, input: { name: string }): Promise<{ org: { id: string; name: string } }> {
  return apiFetch(`/orgs/${orgId}`, { method: "PATCH", body: JSON.stringify(input) });
}

export interface OrgActivityEvent {
  id: string;
  type: "org" | "team" | "member" | "invite";
  actor: string;
  summary: string;
  meta: string | null;
  createdAt: string;
}

export function listOrgActivity(orgId: string): Promise<{ activity: OrgActivityEvent[] }> {
  return apiFetch(`/orgs/${orgId}/activity`, { method: "GET" });
}

// force acknowledges that projects assigned to this org's teams will be
// detached; without it the API 409s with { projectCount } in details.
export function deleteOrg(orgId: string, force = false): Promise<void> {
  return apiFetch(`/orgs/${orgId}`, { method: "DELETE", body: JSON.stringify({ force }) });
}

export function leaveOrg(orgId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/members/me`, { method: "DELETE" });
}

// Hands ownership to an existing member; the outgoing owner becomes an admin.
export function transferOrgOwnership(orgId: string, userId: string): Promise<{ ok: true }> {
  return apiFetch(`/orgs/${orgId}/transfer`, { method: "POST", body: JSON.stringify({ userId }) });
}

// --- Org members + invites (mirror the project members API) ---

export interface OrgMember {
  id: string;
  userId: string;
  name: string;
  email: string | null;
  role: MemberRole;
}

export interface PendingOrgInvite {
  id: string;
  token: string;
  email: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
  expiresAt: string;
}

export function listOrgMembers(orgId: string): Promise<{ members: OrgMember[]; invites: PendingOrgInvite[] }> {
  return apiFetch(`/orgs/${orgId}/members`, { method: "GET" });
}

export function inviteOrgMember(
  orgId: string,
  input: { email: string; role: Exclude<MemberRole, "owner"> },
): Promise<{ invite: PendingOrgInvite; inviteUrl: string }> {
  return apiFetch(`/orgs/${orgId}/members/invite`, { method: "POST", body: JSON.stringify(input) });
}

export function updateOrgMemberRole(orgId: string, memberId: string, role: Exclude<MemberRole, "owner">): Promise<void> {
  return apiFetch(`/orgs/${orgId}/members/${memberId}`, { method: "PATCH", body: JSON.stringify({ role }) });
}

export function removeOrgMember(orgId: string, memberId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/members/${memberId}`, { method: "DELETE" });
}

export function revokeOrgInvite(orgId: string, inviteId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/members/invites/${inviteId}`, { method: "DELETE" });
}

export function resendOrgInvite(orgId: string, inviteId: string): Promise<{ invite: PendingOrgInvite; inviteUrl: string }> {
  return apiFetch(`/orgs/${orgId}/members/invites/${inviteId}/resend`, { method: "POST" });
}

// --- Org invite acceptance (mirror /invites) ---

export interface MyOrgInvite {
  id: string;
  token: string;
  orgId: string | null;
  orgName: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
}

export interface OrgInviteDetails {
  id: string;
  orgId: string | null;
  orgName: string;
  role: Exclude<MemberRole, "owner">;
  status: string;
  createdAt: string;
}

export function listMyOrgInvites(): Promise<{ invites: MyOrgInvite[] }> {
  return apiFetch("/org-invites", { method: "GET" });
}

export function getOrgInviteByToken(token: string): Promise<OrgInviteDetails> {
  return apiFetch(`/org-invites/${token}`, { method: "GET" });
}

export function acceptOrgInvite(token: string): Promise<{ orgId: string }> {
  return apiFetch(`/org-invites/${token}/accept`, { method: "POST" });
}

export function declineOrgInvite(token: string): Promise<void> {
  return apiFetch(`/org-invites/${token}/decline`, { method: "POST" });
}

// ---------------------------------------------------------------------
// Teams (within an org)
// ---------------------------------------------------------------------

export interface TeamSummary {
  id: string;
  name: string;
  myRole: MemberRole;
  createdAt: string;
}

export function listTeams(orgId: string): Promise<{ teams: TeamSummary[] }> {
  return apiFetch(`/orgs/${orgId}/teams`, { method: "GET" });
}

export function createTeam(orgId: string, input: { name: string }): Promise<{ team: TeamSummary }> {
  return apiFetch(`/orgs/${orgId}/teams`, { method: "POST", body: JSON.stringify(input) });
}

export function updateTeam(orgId: string, teamId: string, input: { name: string }): Promise<{ team: { id: string; name: string } }> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}`, { method: "PATCH", body: JSON.stringify(input) });
}

// force acknowledges that projects in this team will lose it; without it the
// API 409s with { projectCount } in details.
export function deleteTeam(orgId: string, teamId: string, force = false): Promise<void> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}`, { method: "DELETE", body: JSON.stringify({ force }) });
}

export function leaveTeam(orgId: string, teamId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/me`, { method: "DELETE" });
}

// --- Team members + invites ---

export interface TeamMember {
  id: string;
  userId: string;
  name: string;
  email: string | null;
  role: Exclude<MemberRole, "owner">;
}

export interface PendingTeamInvite {
  id: string;
  token: string;
  email: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
  expiresAt: string;
}

export function listTeamMembers(orgId: string, teamId: string): Promise<{ members: TeamMember[]; invites: PendingTeamInvite[] }> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members`, { method: "GET" });
}

export function inviteTeamMember(
  orgId: string,
  teamId: string,
  input: { email: string; role: Exclude<MemberRole, "owner"> },
): Promise<{ invite: PendingTeamInvite; inviteUrl: string }> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/invite`, { method: "POST", body: JSON.stringify(input) });
}

export function updateTeamMemberRole(orgId: string, teamId: string, memberId: string, role: Exclude<MemberRole, "owner">): Promise<void> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/${memberId}`, { method: "PATCH", body: JSON.stringify({ role }) });
}

export function removeTeamMember(orgId: string, teamId: string, memberId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/${memberId}`, { method: "DELETE" });
}

export function revokeTeamInvite(orgId: string, teamId: string, inviteId: string): Promise<void> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/invites/${inviteId}`, { method: "DELETE" });
}

export function resendTeamInvite(orgId: string, teamId: string, inviteId: string): Promise<{ invite: PendingTeamInvite; inviteUrl: string }> {
  return apiFetch(`/orgs/${orgId}/teams/${teamId}/members/invites/${inviteId}/resend`, { method: "POST" });
}

// --- Team invite acceptance (mirror /invites) ---

export interface MyTeamInvite {
  id: string;
  token: string;
  teamId: string | null;
  teamName: string;
  orgId: string | null;
  orgName: string;
  role: Exclude<MemberRole, "owner">;
  createdAt: string;
}

export interface TeamInviteDetails {
  id: string;
  teamId: string | null;
  teamName: string;
  orgId: string | null;
  orgName: string;
  role: Exclude<MemberRole, "owner">;
  status: string;
  createdAt: string;
}

export function listMyTeamInvites(): Promise<{ invites: MyTeamInvite[] }> {
  return apiFetch("/team-invites", { method: "GET" });
}

export function getTeamInviteByToken(token: string): Promise<TeamInviteDetails> {
  return apiFetch(`/team-invites/${token}`, { method: "GET" });
}

export function acceptTeamInvite(token: string): Promise<{ teamId: string; orgId: string | null }> {
  return apiFetch(`/team-invites/${token}/accept`, { method: "POST" });
}

export function declineTeamInvite(token: string): Promise<void> {
  return apiFetch(`/team-invites/${token}/decline`, { method: "POST" });
}

export interface JenkinsRepositoryEnrollment {
  grantId: string; secret: string; repositoryId: number; repo: string; brokerUrl: string; controllerUrl:string;
}
export async function authorizeJenkinsRepository(projectId: string, controllerUrl: string): Promise<JenkinsRepositoryEnrollment> {
  const grant = await apiFetch<Omit<JenkinsRepositoryEnrollment, "brokerUrl">>(`/projects/${projectId}/pipeline/repository-grant`,
    {method: "POST", body: JSON.stringify({controllerUrl})});
  // The Jenkins plugin runs outside the browser and needs an absolute URL.
  // Production uses a relative /api path because the frontend proxies it to
  // the backend; resolve that path against the frontend origin for Desktop.
  const brokerUrl = new URL("/api/jenkins/repository-token", API_BASE_URL || window.location.origin).toString();
  return {...grant, brokerUrl};
}
