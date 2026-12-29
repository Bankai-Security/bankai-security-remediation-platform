const {readCrumbs, controllerPreflight} = require('./jenkins-preflight.cjs');
const {restoreMissingLocalAgents, ensureRequiredPlugins, ensureLocalVerificationAgent, ensureLocalCiAgent, ensureRootUrl} = require('./jenkins-provision.cjs');
const {syncVerificationJob} = require('./jenkins-executor.cjs');
const {startAutoUpdates} = require('./desktop-updater.cjs');
const {MacSelfUpdater, hasDeveloperIdSignature, appBundlePath} = require('./mac-self-updater.cjs');
const {dockerCli, ensureDocker} = require('./docker-setup.cjs');
const {ensureManagedController, ensureManagedControllerRunning, jenkinsAnswers, findLocalJenkins} = require('./jenkins-managed-controller.cjs');
const {signInAndMintToken} = require('./jenkins-sso-token.cjs');
const {settingsFromDeepLink} = require('./deep-links.cjs');
const {startsInBackground, registerLoginItem, createActivityTracker, wireUpdateInstall} = require('./background.cjs');
const { ensureManagedRepository, bankaiCredentialsPluginSource } = require('./jenkins-managed.cjs');
const { getJenkinsBuildCommit, findMatchingBuild } = require('./jenkins-revision.cjs');
const { prepareJob } = require('./jenkins-direct.cjs');
const { app, BrowserWindow, WebContentsView, Menu, Tray, shell, ipcMain, safeStorage, powerSaveBlocker, nativeTheme, dialog, clipboard } = require('electron');
const {managedJenkinsLogin, copyThenClear} = require('./jenkins-login.cjs');
const { macMenuTemplate, menuContext, updateCheckMessage } = require('./mac-menu.cjs');
const { usesCustomTitleBar, titleBarOverlay, windowBackground, nextZoomFactor, isWindowCommand, titleBarIsDark } = require('./window-chrome.cjs');
const path = require('node:path');
const fs = require('node:fs/promises');
const { buildEndpoint, resolveQueueUrl } = require('./jenkins-build-request.cjs');
const { deploymentReportUrl, parseVerificationReport } = require('./jenkins-verification.cjs');
const { waitForJobParameters } = require('./jenkins-parameters.cjs');
const { repositoryName, pipelineUrl, pipelineConfigXml, jobsForRepository } = require('./jenkins-multibranch.cjs');
const { listJenkinsJobs: collectJenkinsJobs } = require('./jenkins-job-listing.cjs');
const { isCurrentIndexing, indexingFinished, summarizeIndexingLog, rateLimitDelayMs } = require('./jenkins-indexing.cjs');

// GitHub Branch Source can pause PR builds for many minutes while anonymous
// GitHub API requests are rate limited. Keep observing the same Jenkins build
// long enough for that delay instead of reporting a false timeout.
const JENKINS_BUILD_TIMEOUT_MS = 60 * 60_000;

// On Windows the Bankai page draws its own title bar with File/Edit/View/Go/Help menus (see window-chrome.cjs), so
// Electron's default native menu is removed.
if (process.platform === 'win32') Menu.setApplicationMenu(null);

// Host the same frontend origin as the web app. This keeps Bankai's cookie
// session, API runtime config, and OAuth callbacks on their registered origins.
const WEB_URL = process.env.BANKAI_WEB_URL || 'https://bankaisecurity.com';
const WEB_ORIGIN = new URL(WEB_URL).origin;
const isLocalDev = WEB_URL.startsWith('http://localhost:');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
let mainWindow;
let jenkinsBrowserView;
let tray;
let quitting = false;
const activity = createActivityTracker();
let suspensionBlocker = null;
const START_HIDDEN_ONCE = () => path.join(app.getPath('userData'), 'start-hidden-once');
const JENKINS_STORE = () => path.join(app.getPath('userData'), 'jenkins-connection.bin');
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('dom-ready', () => {
    if (window === mainWindow) window.webContents.executeJavaScript("document.documentElement.setAttribute('data-bankai-desktop', 'true')").catch(() => undefined);
  });
});

function validateJenkinsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid Jenkins address.'); }
  if (url.username || url.password || !['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Use an HTTPS address, or an HTTP localhost address for Jenkins.');
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/$/, '');
}
// Every Jenkins action checks first that the saved Jenkins answers (cached for 30 s, shared by concurrent calls).
// Bankai's own Jenkins is brought back if Docker or the computer restarted; for a user's own Jenkins Bankai says at once that
// it is unreachable instead of waiting as if it were restarting.
let jenkinsAvailability = null;
let managedControllerRefreshed = false;
function managedControllerOptions(saved, progress = () => {}) {
  return { docker: runDocker, resourcesDir: jenkinsResources(), saved, progress,
    contextDir: path.join(app.getPath('userData'), 'managed-controller'),
    getPlugin: bankaiCredentialsPluginSource(path.join(jenkinsResources(), 'plugin')) };
}
const DOCKER_NOT_INSTALLED = async () => { throw new Error('Docker Desktop is not installed. Click Connect Jenkins on the Jenkins page to install it.'); };
// Once per launch, Bankai's own Jenkins is brought up to what this Desktop version ships: rebuilt and recreated (jobs,
// agents and credentials kept in its volume) when an update changed its image or configuration, otherwise just started.
async function refreshManagedController(saved) {
  const docker = await ensureDocker({ install: DOCKER_NOT_INSTALLED });
  if (!docker.ready) throw new Error('Restart your computer to finish installing Docker. Bankai Jenkins starts after that.');
  const current = await ensureManagedController(managedControllerOptions(saved));
  managedControllerRefreshed = true;
  if (current.apiToken !== saved.apiToken || current.url !== saved.url) await saveJenkinsCredentials({ ...saved, ...current });
}
// Once per launch, in the background: rebuilding an agent image can take minutes and must not hold up the Jenkins page.
// After a failure, wait five minutes before trying again: every Jenkins call comes through here.
let agentRestore = null;
let agentRestoreAfter = 0;
function restoreAgentsInBackground(credentials) {
  if (Date.now() < agentRestoreAfter) return;
  agentRestore ??= restoreMissingLocalAgents(credentials, jenkinsFetch, {docker: runDocker,
    verificationContext: path.join(jenkinsResources(), 'agent'), ciContext: jenkinsResources()})
    .then(({problems}) => { if (problems.length) throw new Error(problems.join(' ')); })
    .catch((error) => { console.warn('Could not restore the Jenkins build agents:', error.message); agentRestore = null; agentRestoreAfter = Date.now() + 5 * 60_000; });
}
async function usableJenkinsCredentials() {
  const credentials = await readJenkinsCredentials();
  if (!credentials) return null;
  const now = Date.now();
  if (!(jenkinsAvailability?.url === credentials.url && jenkinsAvailability.until > now)) {
    const promise = credentials.managed
      ? (managedControllerRefreshed ? ensureManagedControllerRunning({docker: runDocker, url: credentials.url, ensureDocker}) : refreshManagedController(credentials))
      : jenkinsAnswers(credentials.url).then((answers) => {
        if (!answers) throw new Error(`Bankai can't reach your Jenkins at ${credentials.url}. Start it, or click Connect Jenkins on the Jenkins page to let Bankai set up its own Jenkins.`);
      });
    promise.catch(() => undefined);
    jenkinsAvailability = {url: credentials.url, until: now + 30_000, promise};
  }
  await jenkinsAvailability.promise;
  if (!credentials.managed) return credentials;
  // The refresh above may have saved a new token or address.
  const current = await readJenkinsCredentials();
  if (current?.managed) restoreAgentsInBackground(current);
  return current;
}
async function readJenkinsCredentials() {
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this computer.');
    const encrypted = await fs.readFile(JENKINS_STORE());
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
async function saveJenkinsCredentials(credentials) {
  jenkinsAvailability = null;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this computer.');
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  const temporary = `${JENKINS_STORE()}.tmp`;
  await fs.writeFile(temporary, safeStorage.encryptString(JSON.stringify(credentials)), { mode: 0o600 });
  await fs.rename(temporary, JENKINS_STORE());
}
function jenkinsHeaders(credentials, extra = {}) {
  const auth = Buffer.from(`${credentials.username}:${credentials.apiToken}`).toString('base64');
  return { Authorization: `Basic ${auth}`, Accept: 'application/json', ...extra };
}
async function jenkinsFetch(credentials, url, options = {}) {
  const target = new URL(url);
  const base = new URL(credentials.url);
  if (target.username || target.password || target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) {
    throw new Error('Jenkins returned a link outside the configured server.');
  }
  const canRetry = (options.method || 'GET').toUpperCase() === 'GET';
  for (let attempt = 0; attempt < (canRetry ? 3 : 1); attempt += 1) {
    let response;
    try {
      response = await fetch(target, { ...options, headers: jenkinsHeaders(credentials, options.headers), signal: AbortSignal.timeout(15000), redirect: 'manual' });
    } catch (error) {
      if (attempt + 1 < (canRetry ? 3 : 1)) {
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
        continue;
      }
      if (error.name === 'TimeoutError') throw new Error('Jenkins timed out. Check its status, then reconnect or retry from the Bankai Jenkins page.');
      throw new Error('Jenkins is unreachable. Check that it is running and the address is correct, then reconnect from the Bankai Jenkins page.');
    }
    if (canRetry && (response.status === 429 || response.status >= 500) && attempt + 1 < 3) {
      const retryAfterSeconds = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(retryAfterSeconds) ? Math.min(Math.max(retryAfterSeconds, 0) * 1000, 2500) : 400 * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (response.status === 429) throw new Error('Jenkins is rate limiting requests. Wait briefly, then refresh jobs or retry the build.');
    if (response.status >= 500) {
      const method = (options.method || 'GET').toUpperCase();
      let detail = '';
      try {
        detail = (await response.clone().text())
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, ' ')
          .replace(/(authorization|api[_-]?token|password|secret|crumb)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
          .replace(/\s+/g, ' ').trim().slice(0, 400);
      } catch { /* Jenkins may not return a readable error body. */ }
      throw new Error(`Jenkins returned HTTP ${response.status} for ${method} ${target.pathname}.${detail ? ` ${detail}` : ' Check the Jenkins controller log for this request.'}`);
    }
    if (response.status === 401 || response.status === 403) throw new Error(`Jenkins rejected the saved credentials or permissions (HTTP ${response.status}). Reconnect with a valid Jenkins API token.`);
    return response;
  }
  throw new Error('Jenkins is temporarily unavailable. Check the server, then retry from Bankai.');
}
function jenkinsApiUrl(base, relative) {
  return `${base.replace(/\/$/, '')}/${relative.replace(/^\//, '')}`;
}
function validateJenkinsResourceUrl(credentials, rawUrl) {
  const target = new URL(rawUrl);
  const base = new URL(credentials.url);
  if (target.username || target.password || target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/job/')) {
    throw new Error('Choose a job or build from the connected Jenkins server.');
  }
  target.search = '';
  target.hash = '';
  return target;
}
function runDocker(args) {
  const cli = dockerCli();
  // A fresh Docker install's credential helpers sit next to its CLI, which may not be on this process's PATH yet.
  const env = cli === 'docker' ? process.env : { ...process.env, PATH: `${path.dirname(cli)}${path.delimiter}${process.env.PATH || ''}` };
  return new Promise((resolve, reject) => require('node:child_process').execFile(cli, args, {timeout: 900000, windowsHide: true, env},
    (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).slice(0, 500))) : resolve(stdout)));
}
function jenkinsResources() {
  return app.isPackaged ? path.join(process.resourcesPath, 'jenkins') : path.join(__dirname, '..', '..', 'infrastructure', 'jenkins');
}
async function ensureVerificationExecutor(credentials, repo, environment) {
  const {owner, repository} = repositoryName(repo);
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(environment) || /^(prod|production)(-|$)/.test(environment)) throw new Error('Choose a non-production verification environment.');
  const binding = require('node:crypto').createHash('sha256').update(repo.toLowerCase() + '/' + environment).digest('hex').slice(0, 24);
  const name = 'bankai-verify-' + binding;
  const url = jenkinsApiUrl(credentials.url, 'job/' + name + '/');
  const template = await fs.readFile(path.join(__dirname, 'Jenkinsfile.verification'), 'utf8');
  const verifierPath = app.isPackaged
    ? path.join(process.resourcesPath, 'jenkins', 'verify-deployment.py')
    : path.join(__dirname, '..', '..', 'infrastructure', 'jenkins', 'verify-deployment.py');
  const verifierSource = await fs.readFile(verifierPath, 'utf8');
  const script = template.replace('BANKAI_VERIFIER_SOURCE_BASE64', Buffer.from(verifierSource, 'utf8').toString('base64')).replace(/\r\n/g, '\n').trim();
  return syncVerificationJob(credentials, jenkinsFetch, {url, name, script, description: 'Bankai verification for ' + owner + '/' + repository});
}

async function getJenkinsJobParameters(credentials, jobUrl) {
  const target = validateJenkinsResourceUrl(credentials, jobUrl);
  const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/api/json?tree=property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]]`);
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'Jenkins rejected the credentials or they lack permission to inspect job parameters.' : `Could not inspect Jenkins job parameters (HTTP ${response.status}).`);
  const data = await response.json();
  const definitions = (data.property || []).flatMap((item) => item.parameterDefinitions || []);
  const sensitive = definitions.find((item) => /password|token|secret|credential|private[_-]?key/i.test(`${item.name} ${item.type}`));
  if (sensitive) return { supported: false, reason: 'This job declares a secret parameter. Remove it from the job parameters and keep secrets in Jenkins credentials.', parameters: [] };
  const parameters = definitions.map((item) => ({
    name: String(item.name || ''),
    type: String(item.type || 'StringParameterDefinition'),
    description: String(item.description || '').slice(0, 300),
    defaultValue: String(item.defaultParameterValue?.value ?? ''),
    choices: Array.isArray(item.choices) ? item.choices.map(String).slice(0, 100) : [],
  })).filter((item) => item.name && item.name.length <= 100);
  return { supported: true, reason: null, parameters };
}
async function getJenkinsArtifact(credentials, buildUrl, artifactPath) {
  const build = validateJenkinsResourceUrl(credentials, buildUrl);
  if (!/^(?:artifacts\/[A-Za-z0-9._/-]{1,180}|bankai-(?:verification|artifact)\.json)$/.test(artifactPath) || artifactPath.includes('..')) throw new Error('Choose a valid archived Jenkins artifact.');
  const artifactUrl = `${build.toString().replace(/\/$/, '')}/artifact/${artifactPath.split('/').map(encodeURIComponent).join('/')}`;
  const response = await jenkinsFetch(credentials, artifactUrl, { headers: { Accept: 'application/octet-stream' } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not read the Jenkins verification artifact (HTTP ${response.status}).`);
  const body = await response.text();
  if (body.length > 65536) throw new Error('The Jenkins verification report is too large.');
  return body;
}
async function getJenkinsDeploymentVerification(credentials, jobUrl, buildUrl, expectedSha, environment) {
  const url = deploymentReportUrl(jobUrl, buildUrl);
  const reportResponse = await jenkinsFetch(credentials, url, { headers: { Accept: 'application/json' } });
  if (reportResponse.status === 404) return { state: 'pending', retryAfterMs: 3000 };
  if (!reportResponse.ok) throw new Error(`Could not read the Jenkins verification report (HTTP ${reportResponse.status}).`);
  const body = await reportResponse.text();
  const report = parseVerificationReport(body, expectedSha, environment);
  return { state: 'passed', report: { ...report, deploymentCompletedAt: report.deploymentCompletedAt ?? null } };
}
async function listJenkinsJobs(credentials, repo = null) {
  const jobs = await collectJenkinsJobs(credentials, async (url) => {
    const response = await jenkinsFetch(credentials, `${url.replace(/\/$/, '')}/api/json?tree=jobs[name,url,color,description,_class,properties[_class,branch[head[_class,name,id,number]]]],views[name,url,_class]`);
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'Jenkins rejected the credentials or they lack permission to read jobs.' : `Could not list Jenkins jobs (HTTP ${response.status}).`);
    return response.json();
  });
  return typeof repo === 'string' ? jobsForRepository(jobs, credentials.url, repo) : jobs;
}

async function createRepositoryMultibranchPipeline(credentials, repo) {
  const { owner, repository, name } = repositoryName(repo);
  const jobsResponse = await jenkinsFetch(credentials, jenkinsApiUrl(credentials.url, 'api/json?tree=jobs[name,url,_class]'));
  if (!jobsResponse.ok) throw new Error(`Could not inspect Jenkins jobs (HTTP ${jobsResponse.status}).`);
  const jobs = (await jobsResponse.json()).jobs || [];
  const existing = jobs.find((job) => job.name === name);
  if (existing) {
    if (!String(existing._class || '').toLowerCase().includes('multibranch')) throw new Error(`Jenkins already has a non-multibranch job named ${name}. Rename it before connecting this repository.`);
    const configUrl = new URL(`${String(existing.url).replace(/\/$/, '')}/config.xml`);
    const config = await jenkinsFetch(credentials, configUrl.toString(), { headers: { Accept: 'application/xml' } });
    if (!config.ok) throw new Error(`Could not verify the existing Jenkins pipeline (HTTP ${config.status}).`);
    const xml = await config.text();
    if (!xml.includes(`<repoOwner>${owner}</repoOwner>`) || !xml.includes(`<repository>${repository}</repository>`)) throw new Error(`Jenkins job ${name} exists but is configured for a different GitHub repository.`);
    const validOwnerReference = /<owner\s+class="org\.jenkinsci\.plugins\.workflow\.multibranch\.WorkflowMultiBranchProject"\s+reference="\.\.\/\.\."\s*\/>/g;
    const references = xml.match(validOwnerReference) || [];
    if (references.length !== 3 || !/<folderViews\b[^>]*>\s*<owner\b[^>]*reference="\.\.\/\.\."\s*\/>\s*<\/folderViews>/.test(xml)) {
      // Repair jobs created by older Bankai versions. Missing owner references
      // leave the multibranch view holder uninitialized and Jenkins fails to
      // render the job page. Repost the Bankai-managed pipeline configuration.
      const csrfHeaders = await readCrumbs(credentials, jenkinsFetch);
      const repair = await jenkinsFetch(credentials, configUrl.toString(), {
        method: 'POST',
        headers: { ...csrfHeaders, 'Content-Type': 'application/xml' },
        body: pipelineConfigXml(owner, repository),
      });
      if (![200, 201, 302, 303].includes(repair.status)) throw new Error(`Jenkins could not repair the existing multibranch pipeline (HTTP ${repair.status}).`);
    }
    return { name, url: existing.url, created: false };
  }
  const csrfHeaders = await readCrumbs(credentials, jenkinsFetch);
  const xml = pipelineConfigXml(owner, repository);
  const target = new URL(jenkinsApiUrl(credentials.url, `createItem?name=${encodeURIComponent(name)}`));
  let response;
  try {
    response = await jenkinsFetch(credentials, target.toString(), { method: 'POST', headers: { ...csrfHeaders, 'Content-Type': 'application/xml' }, body: xml });
  } catch (error) {
    // Jenkins can return an error after persisting an item (for example, if
    // indexing fails during the create request). Confirm whether creation
    // actually completed before reporting failure or encouraging another POST.
    if (!/HTTP 500 for POST .*\/createItem\b/i.test(error instanceof Error ? error.message : String(error))) throw error;
    try {
      const refreshed = await jenkinsFetch(credentials, jenkinsApiUrl(credentials.url, 'api/json?tree=jobs[name,url,_class]'));
      const created = ((await refreshed.json()).jobs || []).find((job) => job.name === name
        && String(job._class || '').toLowerCase().includes('multibranch'));
      if (created?.url) {
        const config = await jenkinsFetch(credentials, `${String(created.url).replace(/\/$/, '')}/config.xml`, { headers: { Accept: 'application/xml' } });
        const savedXml = config.ok ? await config.text() : '';
        if (savedXml.includes(`<repoOwner>${owner}</repoOwner>`) && savedXml.includes(`<repository>${repository}</repository>`)) {
          return { name, url: created.url, created: true };
        }
      }
    } catch { /* Keep the original HTTP 500 as the actionable failure. */ }
    throw error;
  }
  if (![200, 201, 302].includes(response.status)) throw new Error(response.status === 404 ? 'Jenkins could not create the pipeline. Install the Pipeline: Multibranch and GitHub Branch Source plugins.' : response.status === 400 ? 'Jenkins rejected the multibranch configuration. Check that Pipeline: Multibranch and GitHub Branch Source plugins are installed.' : `Jenkins could not create the multibranch pipeline (HTTP ${response.status}). Check that this account can create jobs.`);
  return { name, url: pipelineUrl(credentials.url, name), created: true };
}
async function scanJenkinsMultibranchPipeline(credentials, jobUrl) {
  const startedAt = Date.now();
  const target = validateJenkinsResourceUrl(credentials, jobUrl);
  const detail = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/api/json?tree=_class`);
  if (!detail.ok) throw new Error(`Could not inspect the Jenkins multibranch job (HTTP ${detail.status}).`);
  const job = await detail.json();
  if (!String(job._class || '').toLowerCase().includes('multibranch')) throw new Error('Select a Jenkins multibranch pipeline for this repository.');
  const beforeResponse = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/indexing/api/json?tree=building,result,timestamp`);
  let previousTimestamp = null;
  if (beforeResponse.ok) {
    try { previousTimestamp = (await beforeResponse.json()).timestamp ?? null; } catch { /* Continue if this Jenkins version returns a different API shape. */ }
  }
  const csrfHeaders = await readCrumbs(credentials, jenkinsFetch);
  // Jenkins exposes the multibranch "Scan Now" action at the build endpoint.
  // For a computed folder this schedules branch indexing (and PR builds).
  const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/build`, {
    method: 'POST', headers: csrfHeaders,
  });
  if (![200, 201, 202, 204, 302, 303].includes(response.status)) {
    throw new Error(response.status === 404
      ? 'Jenkins could not scan the repository. Check that Pipeline: Multibranch and GitHub Branch Source plugins are installed.'
      : `Jenkins could not start branch discovery (HTTP ${response.status}). Check this account can build and scan the multibranch job.`);
  }
  return { startedAt, previousTimestamp };
}
async function getJenkinsMultibranchIndexingStatus(credentials, jobUrl, scan = {}, includeLog = false) {
  const target = validateJenkinsResourceUrl(credentials, jobUrl);
  const indexingUrl = `${target.toString().replace(/\/$/, '')}/indexing`;
  const response = await jenkinsFetch(credentials, `${indexingUrl}/api/json?tree=building,result,timestamp`);
  if (response.status === 404) return { supported: false, building: false, result: null, timestamp: null, summary: null };
  if (!response.ok) throw new Error(`Could not inspect Jenkins branch discovery (HTTP ${response.status}).`);
  const indexing = await response.json();
  const timestamp = indexing.timestamp ?? null;
  const isCurrentScan = isCurrentIndexing({ ...indexing, timestamp }, scan);
  const status = {
    supported: true,
    current: isCurrentScan,
    building: indexing.building === true,
    result: typeof indexing.result === 'string' ? indexing.result : null,
    timestamp,
    summary: null,
  };
  if (isCurrentScan && (indexingFinished(status, isCurrentScan) || includeLog || indexing.building)) {
    const log = await jenkinsFetch(credentials, `${indexingUrl}/consoleText`, { headers: { Accept: 'text/plain' } });
    if (log.ok) {
      const summary = summarizeIndexingLog(await log.text());
      status.summary = { ...summary, rateLimitDelayMs: rateLimitDelayMs(summary.rateLimitDelay) };
    }
  }
  return status;
}
async function setupRepositoryPullRequestPipeline(credentials, enrollment) {
  const pipeline = await ensureManagedRepository(credentials, enrollment, jenkinsFetch, bankaiCredentialsPluginSource(path.join(jenkinsResources(), 'plugin')));
  const indexing = await scanJenkinsMultibranchPipeline(credentials, pipeline.url);
  const all = await listJenkinsJobs(credentials);
  const jobs = all.filter(job => job.url.startsWith(pipeline.url) && job.url !== pipeline.url);
  jobs.push({ ...pipeline, supportsPullRequests: true, isMultibranch: true, directPullRequest: false, color: '' });
  pipeline.indexing = indexing;
  return { pipeline, jobs };
}
async function getJenkinsCheckedOutCommit(credentials, buildUrl) {
  const target = validateJenkinsResourceUrl(credentials, buildUrl);
  const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/consoleText`, { headers: { Accept: 'text/plain' } });
  if (!response.ok || !response.body) return null;

  // Jenkins SCM metadata is missing from some multibranch build API responses.
  // Read only the beginning of the console, where the checkout revision is logged.
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < 256 * 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.byteLength;
  }
  if (size >= 256 * 1024) await reader.cancel();

  const output = Buffer.concat(chunks).toString('utf8').replace(/\u001b\[[0-9;]*m/g, '');
  const revisions = new Set([...output.matchAll(/Checking out Revision\s+([0-9a-f]{40})\b/gi)].map((match) => match[1].toLowerCase()));
  // If a pipeline checks out multiple different revisions, do not guess which one was tested.
  return revisions.size === 1 ? [...revisions][0] : null;
}
function getJenkinsBuildParameter(build, name) {
  const actions = Array.isArray(build?.actions) ? build.actions : [];
  for (const action of actions) {
    const parameter = action?.parameters?.find((item) => item?.name === name && typeof item?.value === 'string');
    if (parameter) return parameter.value;
  }
  return null;
}
function progress(event, update) {
  if (!event.sender.isDestroyed()) event.sender.send('bankai:jenkins-job-progress', update);
}
async function runJenkinsJob(event, jobUrl, parameters = {}, correlationId) {
  const runCorrelationId = typeof correlationId === 'string' && /^[\w.-]{1,100}$/.test(correlationId) ? correlationId : undefined;
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before starting a build.');
  const target = validateJenkinsResourceUrl(credentials, jobUrl);
  await controllerPreflight(credentials, jenkinsFetch);
  const crumbHeaders = await readCrumbs(credentials, jenkinsFetch);
  let buildUrl = buildEndpoint(target.toString(), false);
  let requestOptions = { method: 'POST', headers: crumbHeaders };
  const entries = Object.entries(parameters || {});
  if (parameters !== undefined) {
    const configuration = await getJenkinsJobParameters(credentials, jobUrl);
    if (!configuration.supported) throw new Error(configuration.reason || 'This Jenkins job cannot be started safely with parameters.');
    let declared = configuration.parameters;
    if (declared.length === 0 && entries.length) {
      // A pull request job that branch indexing just created declares its parameters only after its first build.
      declared = await waitForJobParameters({
        readParameters: async () => {
          const next = await getJenkinsJobParameters(credentials, jobUrl);
          if (!next.supported) throw new Error(next.reason || 'This Jenkins job cannot be started safely with parameters.');
          return next.parameters;
        },
        readJobState: async () => {
          const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/api/json?tree=inQueue,lastBuild[building],lastCompletedBuild[number]`);
          return response.ok ? response.json() : {};
        },
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
    }
    if (declared.length > 0) {
      const definitions = new Map(declared.map((item) => [item.name, item]));
      const form = new URLSearchParams();
      for (const [name, rawValue] of entries) {
        const definition = definitions.get(name);
        if (!definition || /password|token|secret|credential|private[_-]?key/i.test(name) || typeof rawValue !== 'string' || rawValue.length > 2000) throw new Error('Enter only non-secret values for parameters declared by this Jenkins job.');
        if (name === 'BANKAI_PR_NUMBER' && !/^[1-9]\d{0,8}$/.test(rawValue)) throw new Error('Bankai supplied an invalid pull request number.');
        if (name === 'BANKAI_COMMIT_SHA' && !/^[a-f0-9]{40}$/i.test(rawValue)) throw new Error('Bankai supplied an invalid pull request commit SHA.');
        if (definition.choices.length && !definition.choices.includes(rawValue)) throw new Error(`Choose a listed value for ${name}.`);
        form.set(name, rawValue);
      }
      for (const definition of declared) {
        if ((!form.has(definition.name) || !form.get(definition.name)) && !definition.defaultValue) throw new Error(`Enter a value for ${definition.name} before deploying.`);
        if (definition.choices.length && form.has(definition.name) && !definition.choices.includes(form.get(definition.name))) throw new Error(`Choose a listed value for ${definition.name}.`);
      }
      buildUrl = buildEndpoint(target.toString(), true);
      requestOptions = { method: 'POST', headers: { ...crumbHeaders, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() };
    } else if (entries.length) {
      throw new Error('The selected Jenkins job does not accept parameters.');
    }
  }
  const queued = await jenkinsFetch(credentials, buildUrl, requestOptions);
  if (![200, 201, 202].includes(queued.status)) throw new Error(queued.status === 401 || queued.status === 403 ? 'Jenkins rejected the credentials or they lack permission to start this job.' : `Jenkins could not start the build (HTTP ${queued.status}).`);
  const location = queued.headers.get('location');
  if (!location) throw new Error('Jenkins accepted the build but did not return a queue link. Check the Jenkins job page.');
  const queueUrl = resolveQueueUrl(location, buildUrl);
  progress(event, { state: 'queued', jobUrl, correlationId: runCorrelationId });
  let build;
  for (let i = 0; i < 90; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const response = await jenkinsFetch(credentials, `${queueUrl.replace(/\/$/, '')}/api/json`);
    if (!response.ok) throw new Error(`Could not read Jenkins queue status (HTTP ${response.status}).`);
    const queue = await response.json();
    if (queue.cancelled) {
      progress(event, { state: 'aborted', jobUrl, correlationId: runCorrelationId });
      return { state: 'aborted', buildUrl: null, number: null };
    }
    if (queue.executable) { build = queue.executable; break; }
  }
  if (!build?.url) throw new Error('The build is still queued. Open Jenkins to check its status.');
  progress(event, { state: 'running', buildUrl: build.url, number: build.number, jobUrl, correlationId: runCorrelationId });
  const buildDeadline = Date.now() + JENKINS_BUILD_TIMEOUT_MS;
  while (Date.now() < buildDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const response = await jenkinsFetch(credentials, `${build.url.replace(/\/$/, '')}/api/json`);
    if (!response.ok) throw new Error(`Could not read Jenkins build status (HTTP ${response.status}).`);
    const current = await response.json();
    if (!current.building && current.result) {
      const state = current.result === 'SUCCESS' ? 'success' : current.result === 'ABORTED' ? 'aborted' : 'failure';
      let commitSha = getJenkinsBuildCommit(current);
      if (!commitSha) {
        try { commitSha = await getJenkinsCheckedOutCommit(credentials, current.url || build.url); } catch { /* keep the build result; Bankai will request review if the SHA remains unknown */ }
      }
      const targetParameter = current.actions?.flatMap((action) => action.parameters || []).find((item) => /^(deployment_?url|deploy_?url|target_?url)$/i.test(String(item.name || '')) && typeof item.value === 'string');
      let targetUrl = null;
      if (targetParameter) {
        try { const parsedTarget = new URL(targetParameter.value); if (parsedTarget.protocol === 'https:' && !parsedTarget.username && !parsedTarget.password) { parsedTarget.search = ''; parsedTarget.hash = ''; targetUrl = parsedTarget.toString(); } } catch { /* omit Jenkins values that are not safe public URLs */ }
      }
      const result = { state, buildUrl: current.url || build.url, number: current.number, timestamp: current.timestamp || null, durationMs: current.duration || null, commitSha, bankaiCommitSha: getJenkinsBuildParameter(current, 'BANKAI_COMMIT_SHA'), bankaiArtifactDigest: getJenkinsBuildParameter(current, 'BANKAI_ARTIFACT_DIGEST'), targetUrl, jobUrl, correlationId: runCorrelationId };
      progress(event, result);
      return result;
    }
  }
  throw new Error('The Jenkins build is still running. Open Jenkins to check its status.');
}
async function resumeJenkinsJob(event, jobUrl, existingBuildUrl) {
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before checking the existing build.');
  const job = validateJenkinsResourceUrl(credentials, jobUrl);
  let buildUrl = existingBuildUrl;
  if (buildUrl) {
    const build = validateJenkinsResourceUrl(credentials, buildUrl);
    if (build.origin !== job.origin || !build.pathname.startsWith(`${job.pathname.replace(/\/$/, '')}/`)) throw new Error('The recorded build is outside the selected Jenkins job.');
    buildUrl = build.toString();
  } else {
    throw new Error("A recorded or reconciled Jenkins build URL is required.");
  }
  const validatedBuild = validateJenkinsResourceUrl(credentials, buildUrl);
  if (validatedBuild.origin !== job.origin || !validatedBuild.pathname.startsWith(`${job.pathname.replace(/\/$/, '')}/`)) throw new Error('The recorded build is outside the selected Jenkins job.');
  const build = { url: validatedBuild.toString(), number: null };
  progress(event, { state: 'running', buildUrl: build.url, jobUrl });
  const buildDeadline = Date.now() + JENKINS_BUILD_TIMEOUT_MS;
  while (Date.now() < buildDeadline) {
    const response = await jenkinsFetch(credentials, `${build.url.replace(/\/$/, '')}/api/json`);
    if (!response.ok) throw new Error(`Could not read Jenkins build status (HTTP ${response.status}).`);
    const current = await response.json();
    if (!current.building && current.result) {
      const state = current.result === 'SUCCESS' ? 'success' : current.result === 'ABORTED' ? 'aborted' : 'failure';
      let commitSha = getJenkinsBuildCommit(current);
      if (!commitSha) {
        try { commitSha = await getJenkinsCheckedOutCommit(credentials, current.url || build.url); } catch { /* Bankai will request review if the SHA remains unknown */ }
      }
      if (!commitSha) {
        const changedCommits = [...new Set((current.changeSet?.items || []).map((item) => item.commitId).filter((sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)).map((sha) => sha.toLowerCase()))];
        if (changedCommits.length === 1) commitSha = changedCommits[0];
      }
      const result = { state, buildUrl: current.url || build.url, number: current.number ?? build.number, timestamp: current.timestamp || null,
        durationMs: current.duration || null, commitSha, bankaiCommitSha: getJenkinsBuildParameter(current, 'BANKAI_COMMIT_SHA'),
        bankaiArtifactDigest: getJenkinsBuildParameter(current, 'BANKAI_ARTIFACT_DIGEST'), jobUrl };
      progress(event, result);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error('The existing Jenkins build is still running. Open Jenkins to check its status.');
}
async function findRecentJenkinsBuild(jobUrl, since, expectedCommitSha, runId) {
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before checking for an existing build.');
  const job = validateJenkinsResourceUrl(credentials, jobUrl);
  const threshold = Date.parse(since || '');
  if (!Number.isFinite(threshold)) return null;
  if (typeof expectedCommitSha !== 'string' || !/^[a-f0-9]{40}$/i.test(expectedCommitSha)) return null;
  const build = await findMatchingBuild(async (offset, size) => {
    const url = new URL(job.toString().replace(/\/$/, "") + "/api/json");
    url.searchParams.set("tree", `allBuilds[number,url,timestamp,building,actions[parameters[name,value],lastBuiltRevision[SHA1]]]{${offset},${offset + size}}`);
    const response = await jenkinsFetch(credentials, url.toString());
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`Could not inspect Jenkins history (HTTP ${response.status}).`);
    const history = await response.json();
    if (!Array.isArray(history.allBuilds)) throw new Error("Jenkins did not return the requested build history.");
    return history.allBuilds;
  }, threshold, expectedCommitSha, runId);
  if (!build) return null;
  const target = validateJenkinsResourceUrl(credentials, build.url);
  if (target.origin !== job.origin || !target.pathname.startsWith(job.pathname.replace(/\/$/, "") + "/")) throw new Error("Jenkins returned a build outside the selected job.");
  return {url:target.toString(),timestamp:build.timestamp,building:build.building === true};
}
async function getJenkinsBuildLog(buildUrl) {
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before reading build output.');
  const target = validateJenkinsResourceUrl(credentials, buildUrl);
  const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/consoleText`, { headers: { Accept: 'text/plain' } });
  if (!response.ok) return `Jenkins could not return console output (HTTP ${response.status}).`;
  const reader = response.body?.getReader();
  if (!reader) return 'Jenkins did not return console output.';
  const chunks = [];
  let size = 0;
  while (size < 256 * 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value)); size += value.byteLength;
  }
  if (size >= 256 * 1024) await reader.cancel();
  let log = Buffer.concat(chunks).toString('utf8').slice(-12_000);
  const token = credentials.apiToken;
  if (token) log = log.split(token).join('[REDACTED_JENKINS_TOKEN]');
  return log.replace(/(password|token|secret|authorization|api[_-]?key)(\s*[=:]\s*)([^\s,;]+)/gi, '$1$2[REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]');
}
async function cancelJenkinsBuild(buildUrl) {
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before stopping a build.');
  const target = validateJenkinsResourceUrl(credentials, buildUrl);
  const headers = await readCrumbs(credentials, jenkinsFetch);
  const response = await jenkinsFetch(credentials, `${target.toString().replace(/\/$/, '')}/stop`, { method: 'POST', headers });
  if (![200, 201, 202, 302, 303].includes(response.status)) throw new Error(response.status === 404 ? 'The Jenkins build has already finished.' : `Jenkins could not stop this build (HTTP ${response.status}).`);
  return { requested: true };
}

function projectFromDeepLink(value) {
  try {
    const link = new URL(value);
    const id = link.searchParams.get('project');
    return link.protocol === 'bankai:' && link.hostname === 'open' && id && /^[\w-]+$/.test(id) ? id : null;
  } catch { return null; }
}
function authFromDeepLink(value) {
  try {
    const link = new URL(value);
    if (link.protocol !== 'bankai:' || link.hostname !== 'auth') return null;
    if (link.searchParams.get('error') === '1') return { error: true };
    const code = link.searchParams.get('code');
    return code && /^[A-Za-z0-9_-]{43}$/.test(code) ? { code } : null;
  } catch { return null; }
}
function desktopAuthRoute(result) {
  const query = new URLSearchParams(result.code ? { code: result.code } : { error: '1' });
  return `/auth/desktop-callback?${query.toString()}`;
}
function desktopPageUrl(route) {
  const target = new URL(route, WEB_URL);
  target.searchParams.set('_bankaiDesktopLaunch', String(Date.now()));
  return target.toString();
}
let startupProject = process.argv.map(projectFromDeepLink).find(Boolean) || process.argv.find((arg) => arg.startsWith('--project='))?.slice('--project='.length);
let startupAuthResult = process.argv.map(authFromDeepLink).find(Boolean) || null;
let startupSettingsRoute = process.argv.map(settingsFromDeepLink).find(Boolean) || null;
let startupResumeConnect = false;

function allowedBankaiUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === WEB_ORIGIN && (url.protocol === 'https:' || (isLocalDev && url.protocol === 'http:'));
  } catch { return false; }
}
function hardenBankaiWindow(window) {
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (allowedBankaiUrl(url)) return { action: 'allow' };
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url);
      if (!allowedBankaiUrl(url) && target.protocol !== 'https:') event.preventDefault();
    } catch { event.preventDefault(); }
  });
}
function assertBankaiSender(event) {
  const sourceUrl = event.senderFrame?.url;
  if (!mainWindow || event.sender !== mainWindow.webContents || !sourceUrl || !allowedBankaiUrl(sourceUrl)) {
    throw new Error('This Jenkins action can only be started from the signed-in Bankai window.');
  }
}
function showMainWindow() {
  if (!mainWindow) createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function quitBankai() {
  quitting = true;
  app.quit();
}
function createTray() {
  if (tray) return;
  // macOS menu-bar icons are black "Template" images that the system tints for light and dark menu bars; Electron picks
  // trayTemplate@2x.png on Retina screens by itself.
  const trayIcon = { win32: 'icon.ico', darwin: 'trayTemplate.png' }[process.platform] || 'icon.png';
  tray = new Tray(path.join(__dirname, 'build', trayIcon));
  tray.setToolTip('Bankai: remediation runs continue in the background');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Bankai', click: showMainWindow },
    { type: 'separator' },
    { label: 'Quit Bankai (stops automatic remediation)', click: quitBankai },
  ]));
  tray.on('click', showMainWindow);
}
function createMainWindow(options = {}) {
  const customTitleBar = usesCustomTitleBar();
  mainWindow = new BrowserWindow({
    width: 1440, height: 940, minWidth: 960, minHeight: 680, title: 'Bankai',
    autoHideMenuBar: true,
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    ...(customTitleBar ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(nativeTheme.shouldUseDarkColors) } : {}),
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: !options.hidden,
    // The pipeline driver runs in this window. Its timers must keep firing while the window is hidden in the tray.
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: false, backgroundThrottling: false },
  });
  hardenBankaiWindow(mainWindow);
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.webContents.on('dom-ready', () => {
    mainWindow?.webContents.executeJavaScript("document.documentElement.setAttribute('data-bankai-desktop', 'true')").catch(() => undefined);
  });
  const projectId = startupProject;
  const route = startupAuthResult ? desktopAuthRoute(startupAuthResult)
    : startupSettingsRoute ? startupSettingsRoute
    : projectId && /^[\w-]+$/.test(projectId) ? `/workspace/${projectId}/jenkins${startupResumeConnect ? '?resumeConnect=1' : ''}` : '/';
  mainWindow.loadURL(desktopPageUrl(route));
  mainWindow.on('closed', () => { closeJenkinsBrowser(); mainWindow = undefined; });
  for (const name of ['enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize']) mainWindow.on(name, sendWindowState);
  // Ctrl + mouse wheel zooms like a browser, in the same steps as View > Zoom In / Zoom Out.
  mainWindow.webContents.on('zoom-changed', (_event, direction) => setZoom(direction === 'in' ? 1 : -1));
}
function windowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return {
    customTitleBar: usesCustomTitleBar(),
    fullScreen: mainWindow.isFullScreen(),
    maximized: mainWindow.isMaximized(),
    zoomFactor: mainWindow.webContents.getZoomFactor(),
    version: app.getVersion(),
  };
}
function sendWindowState() {
  const state = windowState();
  if (state) mainWindow.webContents.send('bankai:window-state', state);
}
let pageTitleBarTheme = 'system';
function applyTitleBarTheme() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const dark = titleBarIsDark(pageTitleBarTheme, nativeTheme.shouldUseDarkColors);
  mainWindow.setBackgroundColor(windowBackground(dark));
  if (usesCustomTitleBar()) mainWindow.setTitleBarOverlay(titleBarOverlay(dark, mainWindow.webContents.getZoomFactor()));
}
function setZoom(direction) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.setZoomFactor(nextZoomFactor(mainWindow.webContents.getZoomFactor(), direction));
  applyTitleBarTheme();
  sendWindowState();
}
function runWindowCommand(command) {
  const contents = mainWindow.webContents;
  switch (command) {
    case 'undo': return contents.undo();
    case 'redo': return contents.redo();
    case 'cut': return contents.cut();
    case 'copy': return contents.copy();
    case 'paste': return contents.paste();
    case 'selectAll': return contents.selectAll();
    case 'reload': return contents.reload();
    case 'zoomIn': return setZoom(1);
    case 'zoomOut': return setZoom(-1);
    case 'zoomReset': return setZoom(0);
    case 'toggleFullScreen': return mainWindow.setFullScreen(!mainWindow.isFullScreen());
    case 'minimize': return mainWindow.minimize();
    // Closing keeps Bankai in the tray, exactly like the window's close button.
    case 'close': return mainWindow.close();
    case 'quit': return quitBankai();
    default: return undefined;
  }
}
function validateJenkinsBrowserUrl(credentials, rawUrl) {
  let target;
  try { target = new URL(rawUrl); } catch { throw new Error('Enter a valid Jenkins address.'); }
  const base = new URL(credentials.url);
  const basePath = base.pathname.replace(/\/$/, '');
  if (target.username || target.password || target.origin !== base.origin || (target.pathname !== basePath && !target.pathname.startsWith(basePath + '/'))
    || !['https:', 'http:'].includes(target.protocol) || (target.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) {
    throw new Error('Open a Jenkins page from the connected server.');
  }
  return target;
}
function setJenkinsBrowserBounds(bounds) {
  if (!jenkinsBrowserView || !mainWindow || mainWindow.isDestroyed()) return { open: false };
  // The page measures in CSS pixels; the view is placed in window pixels, which differ once View > Zoom is used.
  const zoom = mainWindow.webContents.getZoomFactor() || 1;
  const windowContent = mainWindow.getContentBounds();
  const content = { width: windowContent.width / zoom, height: windowContent.height / zoom };
  const width = Math.max(Math.min(content.width, 280), Math.min(Math.floor(Number(bounds?.width) || 0), content.width));
  const x = Math.max(0, Math.min(Math.floor(Number(bounds?.x) || 0), content.width - width));
  const height = Math.max(Math.min(content.height, 300), Math.min(Math.floor(Number(bounds?.height) || 0), content.height));
  const y = Math.max(0, Math.min(Math.floor(Number(bounds?.y) || 0), content.height - height));
  const appliedBounds = { x, y, width, height };
  jenkinsBrowserView.setBounds({
    x: Math.round((x + 1) * zoom),
    y: Math.round((y + 56) * zoom),
    width: Math.round(Math.max(1, width - 2) * zoom),
    height: Math.round(Math.max(120, height - 57) * zoom),
  });
  return { open: true, bounds: appliedBounds };
}
// The embedded Jenkins view is signed in with the API token Desktop already holds, so Open Jenkins never shows a login
// page (Bankai's own Jenkins has no account the user knows). The header is added only to requests for the connected
// Jenkins origin, and the credentials are read at request time so a reconnect takes effect at once.
let jenkinsBrowserAuth = null;
const hookedJenkinsSessions = new WeakSet();
function signInJenkinsBrowser(webSession, credentials) {
  jenkinsBrowserAuth = { origin: new URL(credentials.url).origin, header: jenkinsHeaders(credentials).Authorization };
  if (hookedJenkinsSessions.has(webSession)) return;
  hookedJenkinsSessions.add(webSession);
  webSession.webRequest.onBeforeSendHeaders((details, callback) => {
    let sameOrigin = false;
    try { sameOrigin = Boolean(jenkinsBrowserAuth) && new URL(details.url).origin === jenkinsBrowserAuth.origin; } catch { /* not a URL */ }
    callback({ requestHeaders: sameOrigin ? { ...details.requestHeaders, Authorization: jenkinsBrowserAuth.header } : details.requestHeaders });
  });
}
async function openJenkinsBrowser(rawUrl, bounds) {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Bankai window is not available.');
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before opening its browser.');
  const target = validateJenkinsBrowserUrl(credentials, rawUrl);
  if (!jenkinsBrowserView) {
    jenkinsBrowserView = new WebContentsView({
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: false, partition: 'persist:bankai-jenkins' },
    });
    jenkinsBrowserView.setBorderRadius(15);
    jenkinsBrowserView.setBackgroundColor('#ffffff');
    mainWindow.contentView.addChildView(jenkinsBrowserView);
    const base = new URL(credentials.url);
    const isJenkinsUrl = (value) => {
      try { const url = new URL(value); const basePath = base.pathname.replace(/\/$/, ''); return url.origin === base.origin && (url.pathname === basePath || url.pathname.startsWith(basePath + '/')); }
      catch { return false; }
    };
    jenkinsBrowserView.webContents.on('will-navigate', (event, value) => { if (!isJenkinsUrl(value)) event.preventDefault(); });
    jenkinsBrowserView.webContents.setWindowOpenHandler(({ url }) => {
      if (isJenkinsUrl(url)) void jenkinsBrowserView?.webContents.loadURL(url);
      return { action: 'deny' };
    });
    jenkinsBrowserView.webContents.on('will-redirect', (event, value) => { if (!isJenkinsUrl(value)) event.preventDefault(); });
    jenkinsBrowserView.webContents.on('did-navigate', (_event, value) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bankai:jenkins-browser-navigation', value);
    });
    jenkinsBrowserView.webContents.on('did-navigate-in-page', (_event, value) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bankai:jenkins-browser-navigation', value);
    });
  }
  signInJenkinsBrowser(jenkinsBrowserView.webContents.session, credentials);
  const applied = setJenkinsBrowserBounds(bounds);
  await jenkinsBrowserView.webContents.loadURL(target.toString());
  return { ...applied, url: target.toString() };
}
function closeJenkinsBrowser() {
  if (!jenkinsBrowserView) return { closed: true };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(jenkinsBrowserView);
  if (!jenkinsBrowserView.webContents.isDestroyed()) jenkinsBrowserView.webContents.close();
  jenkinsBrowserView = undefined;
  return { closed: true };
}
ipcMain.handle('bankai:open-jenkins', (event, url, bounds) => {
  assertBankaiSender(event);
  if (typeof url !== 'string' || url.length > 2048) throw new Error('Enter a valid Jenkins address.');
  return openJenkinsBrowser(url, bounds);
});
ipcMain.handle('bankai:jenkins-browser-bounds', (event, bounds) => {
  assertBankaiSender(event);
  return setJenkinsBrowserBounds(bounds);
});
ipcMain.handle('bankai:jenkins-browser-close', (event) => {
  assertBankaiSender(event);
  return closeJenkinsBrowser();
});
ipcMain.handle('bankai:window-state', (event) => {
  assertBankaiSender(event);
  return windowState();
});
ipcMain.handle('bankai:title-bar-theme', (event, theme) => {
  assertBankaiSender(event);
  pageTitleBarTheme = theme === 'light' ? 'light' : 'system';
  applyTitleBarTheme();
  return true;
});
ipcMain.handle('bankai:window-command', (event, command) => {
  assertBankaiSender(event);
  if (!isWindowCommand(command)) throw new Error('Unknown window command.');
  runWindowCommand(command);
  return true;
});
let updateCheck = null;
ipcMain.handle('bankai:check-for-updates', async (event) => {
  assertBankaiSender(event);
  return checkForUpdatesNow();
});
// The updater for this install: electron-updater on Windows and on a Developer ID signed Mac; Bankai's own Mac
// updater (mac-self-updater.cjs) on an unsigned Mac, whose updates macOS would refuse through electron-updater.
let updaterPromise = null;
function getUpdater() {
  updaterPromise ??= (async () => {
    const { autoUpdater } = require('electron-updater');
    if (process.platform !== 'darwin' || !app.isPackaged) return autoUpdater;
    if (await hasDeveloperIdSignature(appBundlePath(process.execPath))) return autoUpdater;
    return new MacSelfUpdater({ app, openExternal: (url) => void shell.openExternal(url) });
  })();
  return updaterPromise;
}
async function checkForUpdatesNow() {
  const current = app.getVersion();
  if (!app.isPackaged) return { status: 'unavailable', current, message: 'Updates are checked only in installed builds.' };
  updateCheck ??= getUpdater().then((updater) => updater.checkForUpdates())
    .finally(() => { updateCheck = null; });
  try {
    const result = await updateCheck;
    const latest = result?.updateInfo?.version;
    // Downloads start on their own (see desktop-updater.cjs) and install when Bankai is closed to the tray and idle.
    return latest && latest !== current
      ? { status: 'available', current, latest }
      : { status: 'current', current };
  } catch (error) {
    return { status: 'error', current, message: error?.message || 'The update check failed.' };
  }
}
// macOS: Bankai's own menu bar (mac-menu.cjs) instead of Electron's default one. Commands that move inside the app
// go to the page; the page reports whether someone is signed in and which project page is open, so the menu can
// enable and check the right items.
function installMacMenu(context) {
  if (process.platform !== 'darwin') return;
  const pageCommand = (command) => {
    showMainWindow();
    mainWindow?.webContents.send('bankai:menu-command', command);
  };
  const history = () => mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.navigationHistory : null;
  Menu.setApplicationMenu(Menu.buildFromTemplate(macMenuTemplate({ appName: app.name, context, actions: {
    send: pageCommand,
    zoom: (direction) => setZoom(direction),
    reload: () => mainWindow?.webContents.reload(),
    back: () => { if (history()?.canGoBack()) history().goBack(); },
    forward: () => { if (history()?.canGoForward()) history().goForward(); },
    openExternal: (url) => void shell.openExternal(url),
    checkForUpdates: async () => {
      const result = await checkForUpdatesNow();
      const updater = await getUpdater();
      // Bankai's own Mac updater says when the new version is downloaded, so the dialog can offer to restart now.
      const staged = result.status === 'available' && updater.downloaded?.version === result.latest ? updater.downloaded : null;
      const ready = Boolean(staged?.canSwap);
      // Downloaded but Bankai cannot replace itself here (not an administrator, or not in Applications): offer the DMG.
      const manual = Boolean(staged && !staged.canSwap);
      const { message, detail } = updateCheckMessage(result, { ready, manual });
      const buttons = ready ? ['Restart Now', 'Later'] : manual ? ['Download', 'Later'] : ['OK'];
      const options = { type: 'info', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1 };
      const { response } = await (mainWindow && mainWindow.isVisible() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options));
      if ((ready || manual) && response === 0) await updater.quitAndInstall(false, true);
    },
  } })));
}
ipcMain.handle('bankai:menu-context', (event, context) => {
  assertBankaiSender(event);
  installMacMenu(menuContext(context));
  return true;
});
ipcMain.handle('bankai:open-external', (event, value) => {
  assertBankaiSender(event);
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Enter a valid link.');
  let url;
  try { url = new URL(value, WEB_ORIGIN); } catch { throw new Error('Enter a valid link.'); }
  const localHttp = isLocalDev && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password) throw new Error('Only HTTPS links or local development links can be opened externally.');
  return shell.openExternal(url.toString());
});
ipcMain.handle('bankai:jenkins-get-connection', async (event) => {
  assertBankaiSender(event);
  const credentials = await readJenkinsCredentials();
  return credentials ? { connected: true, url: credentials.url, username: credentials.username, managed: credentials.managed === true } : { connected: false };
});
// The sign-in for Bankai's own Jenkins, so the user can open it in their own browser too. The password is sent to the
// page only when the user asks to see it (never with the connection above); copying happens here, so the page that
// asked to copy never receives it, and the clipboard is cleared after a minute.
ipcMain.handle('bankai:jenkins-get-login', async (event) => {
  assertBankaiSender(event);
  return managedJenkinsLogin(await readJenkinsCredentials());
});
ipcMain.handle('bankai:jenkins-copy-password', async (event) => {
  assertBankaiSender(event);
  return copyThenClear({ clipboard, value: managedJenkinsLogin(await readJenkinsCredentials()).password });
});
// Opens Bankai's own Jenkins (a local http address, which bankai:open-external refuses) in the user's browser.
ipcMain.handle('bankai:jenkins-open-in-browser', async (event) => {
  assertBankaiSender(event);
  const { url } = managedJenkinsLogin(await readJenkinsCredentials());
  await shell.openExternal(validateJenkinsUrl(url));
  return { opened: true };
});
// One-time provisioning shared by both connect paths: required plugins, root URL, local Docker agents when Jenkins runs
// on this computer, then the repository pipeline. The connection is saved only after all of it succeeds, so Jenkins
// never looks connected while the pipeline it needs was never made.
async function provisionAndSave(credentials, enrollment, progress = () => {}) {
  progress('agents', 'Installing Jenkins plugins and Bankai build agents…');
  await agentRestore; // never two setups replacing the same agent containers at once
  const plugins = await ensureRequiredPlugins(credentials, jenkinsFetch);
  await ensureRootUrl(credentials, jenkinsFetch);
  const agent = await ensureLocalVerificationAgent(credentials, jenkinsFetch, {docker: runDocker, buildContext: path.join(jenkinsResources(), 'agent')});
  const ciAgent = await ensureLocalCiAgent(credentials, jenkinsFetch, {docker: runDocker, buildContext: jenkinsResources()});
  let preflight;
  try { preflight = await controllerPreflight(credentials, jenkinsFetch); }
  catch (error) { throw new Error(agent.reason && !agent.provisioned ? error.message + '\n' + agent.reason : error.message); }
  progress('pipeline', 'Creating the repository pipeline…');
  const { pipeline, jobs } = await setupRepositoryPullRequestPipeline(credentials, enrollment);
  await saveJenkinsCredentials(credentials);
  return { connected: true, url: credentials.url, username: credentials.username, managed: credentials.managed === true, jobs, pipeline,
    provisioned: { plugins: plugins.installed, verificationAgent: agent.provisioned, ciAgent: ciAgent.provisioned },
    warnings: [...preflight.warnings, ...(ciAgent.provisioned || !preflight.warnings.length ? [] : [ciAgent.reason])] };
}
ipcMain.handle('bankai:jenkins-connect', async (event, input) => {
  assertBankaiSender(event);
  if (!input || typeof input.url !== 'string' || typeof input.username !== 'string' || typeof input.apiToken !== 'string' || typeof input.repo !== 'string' || input.username.length > 256 || input.apiToken.length > 2048) throw new Error('Enter your Jenkins address, username, API token, and connect a GitHub repository to this project.');
  const credentials = { url: validateJenkinsUrl(input.url), username: input.username.trim(), apiToken: input.apiToken };
  if (!credentials.username || !credentials.apiToken) throw new Error('Enter your Jenkins username and API token.');
  return provisionAndSave(credentials, input.enrollment);
});

// One-button connect, in two calls because the repository grant is bound to the Jenkins address, which is only known
// once Bankai has found or started Jenkins. Phase 1 (prepare) makes Docker ready, then uses the Bankai-managed
// controller, or signs in to the user's own Jenkins and mints a token. Phase 2 (finish) provisions with that grant.
const SETUP_STATE = () => path.join(app.getPath('userData'), 'setup-state.json');
let pendingConnection = null;
function sendSetupProgress(event, step, message) {
  if (!event.sender.isDestroyed()) event.sender.send('bankai:jenkins-setup-progress', { step, message });
}
ipcMain.handle('bankai:jenkins-auto-prepare', async (event, input) => {
  assertBankaiSender(event);
  if (!input || typeof input.projectId !== 'string' || !/^[\w-]{1,64}$/.test(input.projectId)) throw new Error('Open a project before connecting Jenkins.');
  const requestedUrl = typeof input.url === 'string' && input.url.trim() ? validateJenkinsUrl(input.url.trim()) : null;
  const progress = (step, message) => sendSetupProgress(event, step, message);
  // Remembered across a restart, so a Docker install that needs one carries on by itself afterwards.
  await fs.writeFile(SETUP_STATE(), JSON.stringify({ projectId: input.projectId, url: requestedUrl })).catch(() => undefined);
  const remote = requestedUrl && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(requestedUrl).hostname);
  if (!remote) {
    progress('docker', 'Checking Docker…');
    const docker = await ensureDocker({ progress: (message) => progress('docker', message) });
    if (docker.rebootRequired) {
      progress('docker', 'Restart your computer to finish installing Docker. Bankai continues setup after you sign back in.');
      return { rebootRequired: true };
    }
  }
  progress('jenkins', 'Looking for Jenkins…');
  const saved = await readJenkinsCredentials().catch(() => null);
  const target = requestedUrl ?? (saved?.managed ? null : await findLocalJenkins());
  let credentials;
  if (target) {
    progress('signin', 'Sign in to Jenkins in the window that opened. Bankai creates its own access token from that sign-in.');
    const token = await signInAndMintToken({ electron: require('electron'), parent: mainWindow, jenkinsUrl: target });
    credentials = { url: target, ...token };
  } else {
    credentials = await ensureManagedController(managedControllerOptions(saved, (message) => progress('jenkins', message)));
  }
  pendingConnection = credentials;
  return { url: credentials.url, managed: credentials.managed === true, username: credentials.username };
});
ipcMain.handle('bankai:jenkins-auto-finish', async (event, input) => {
  assertBankaiSender(event);
  if (!pendingConnection) throw new Error('Click Connect Jenkins again to continue setup.');
  if (!input || typeof input.repo !== 'string') throw new Error('Connect a GitHub repository to this project first.');
  const credentials = pendingConnection;
  const result = await provisionAndSave(credentials, input.enrollment, (step, message) => sendSetupProgress(event, step, message));
  pendingConnection = null;
  await fs.rm(SETUP_STATE(), { force: true }).catch(() => undefined);
  sendSetupProgress(event, 'ready', 'Jenkins is connected. Bankai runs CI, deployment and verification for every fix on its own.');
  return result;
});
// One pipeline device ID per install, kept outside the web cache so clearing site data never orphans a run's claim.
let deviceId = null;
ipcMain.on('bankai:device-id', (event) => {
  try {
    if (!deviceId) {
      const file = path.join(app.getPath('userData'), 'device-id');
      const fsSync = require('node:fs');
      try { deviceId = fsSync.readFileSync(file, 'utf8').trim(); } catch { /* first run */ }
      if (!/^[0-9a-f-]{36}$/i.test(deviceId || '')) {
        deviceId = require('node:crypto').randomUUID();
        fsSync.mkdirSync(path.dirname(file), { recursive: true });
        fsSync.writeFileSync(file, deviceId);
      }
    }
    event.returnValue = event.sender === mainWindow?.webContents ? deviceId : null;
  } catch { event.returnValue = null; }
});
ipcMain.handle('bankai:notify-signed-out', (event) => {
  assertBankaiSender(event);
  const { Notification } = require('electron');
  if (!Notification.isSupported() || mainWindow?.isVisible()) return false;
  const notice = new Notification({ title: 'Bankai is signed out', body: 'Sign in again to keep automatic remediation running.' });
  notice.on('click', showMainWindow);
  notice.show();
  return true;
});
ipcMain.handle('bankai:jenkins-prepare-direct', async (event, input) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect Jenkins before starting checks.');
  return prepareJob(credentials, input, jenkinsFetch);
});
ipcMain.handle('bankai:jenkins-ensure-pipeline', async (event, enrollment) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  const { pipeline, jobs } = await setupRepositoryPullRequestPipeline(credentials, enrollment);
  return { pipeline, jobs };
});
ipcMain.handle('bankai:jenkins-scan-multibranch', async (event, jobUrl) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return scanJenkinsMultibranchPipeline(credentials, jobUrl);
});
ipcMain.handle('bankai:jenkins-indexing-status', async (event, jobUrl, scan, includeLog) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return getJenkinsMultibranchIndexingStatus(credentials, jobUrl, scan, includeLog === true);
});
ipcMain.handle('bankai:jenkins-list-jobs', async (event, repo) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return listJenkinsJobs(credentials, typeof repo === 'string' ? repo : null);
});
ipcMain.handle('bankai:jenkins-disconnect', async (event) => {
  assertBankaiSender(event);
  await fs.rm(JENKINS_STORE(), { force: true });
  return { connected: false };
});
ipcMain.handle('bankai:jenkins-ensure-executor', async (event, repo, environment) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return ensureVerificationExecutor(credentials, repo, environment);
});
// Keep Windows from suspending Bankai while it watches a build, and hold background updates until it is done.
function trackBuild(work) {
  if (!activity.busy && suspensionBlocker === null) suspensionBlocker = powerSaveBlocker.start('prevent-app-suspension');
  return activity.track(work).finally(() => {
    if (!activity.busy && suspensionBlocker !== null) { powerSaveBlocker.stop(suspensionBlocker); suspensionBlocker = null; }
  });
}
ipcMain.handle('bankai:jenkins-run-job', (event, url, parameters, correlationId) => { assertBankaiSender(event); return trackBuild(() => runJenkinsJob(event, url, parameters, correlationId)); });
ipcMain.handle('bankai:jenkins-resume-job', (event, jobUrl, buildUrl) => { assertBankaiSender(event); return trackBuild(() => resumeJenkinsJob(event, jobUrl, buildUrl)); });
ipcMain.handle('bankai:jenkins-find-recent-build', (event, jobUrl, since, expectedCommitSha, runId) => { assertBankaiSender(event); return findRecentJenkinsBuild(jobUrl, since, expectedCommitSha, runId); });
ipcMain.handle('bankai:jenkins-build-log', (event, url) => { assertBankaiSender(event); return getJenkinsBuildLog(url); });
ipcMain.handle('bankai:jenkins-cancel-build', (event, url) => { assertBankaiSender(event); return cancelJenkinsBuild(url); });
ipcMain.handle('bankai:jenkins-get-job-parameters', async (event, url) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return getJenkinsJobParameters(credentials, url);
});
ipcMain.handle('bankai:jenkins-get-artifact', async (event, buildUrl, artifactPath) => {
  assertBankaiSender(event);
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins first.');
  return getJenkinsArtifact(credentials, buildUrl, artifactPath);
});
ipcMain.handle('bankai:jenkins-deployment-verification', async (event, jobUrl, buildUrl, sha, environment) => {
  assertBankaiSender(event);
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha) || typeof environment !== 'string' || !environment.trim() || environment.length > 100) throw new Error('Invalid deployment verification request.');
  const credentials = await usableJenkinsCredentials();
  if (!credentials) throw new Error('Connect to Jenkins before reading deployment verification.');
  return getJenkinsDeploymentVerification(credentials, jobUrl, buildUrl, sha, environment);
});
// A development copy runs as electron.exe plus the app folder; register both, or bankai:// links open an empty Electron.
if (app.isPackaged || process.defaultApp !== true) app.setAsDefaultProtocolClient('bankai');
else app.setAsDefaultProtocolClient('bankai', process.execPath, [path.resolve(process.argv[1])]);
app.on('second-instance', (_event, argv) => {
  const authResult = argv.map(authFromDeepLink).find(Boolean);
  if (authResult) mainWindow?.loadURL(desktopPageUrl(desktopAuthRoute(authResult)));
  const settingsRoute = argv.map(settingsFromDeepLink).find(Boolean);
  if (!authResult && settingsRoute) mainWindow?.loadURL(desktopPageUrl(settingsRoute));
  const projectId = argv.map(projectFromDeepLink).find(Boolean);
  if (!authResult && !settingsRoute && projectId && /^[\w-]+$/.test(projectId)) mainWindow?.loadURL(desktopPageUrl(`/workspace/${projectId}/jenkins`));
  showMainWindow();
});
app.on('open-url', (event, url) => {
  event.preventDefault();
  const settingsRoute = settingsFromDeepLink(url);
  if (settingsRoute) {
    if (mainWindow) { mainWindow.loadURL(desktopPageUrl(settingsRoute)); showMainWindow(); } else startupSettingsRoute = settingsRoute;
    return;
  }
  const authResult = authFromDeepLink(url);
  if (!authResult) return;
  startupAuthResult = authResult;
  if (mainWindow) mainWindow.loadURL(desktopPageUrl(desktopAuthRoute(authResult)));
});
app.whenReady().then(async () => {
  // Started by Windows at sign-in, or relaunched by an update installed in the background: stay in the tray.
  let hidden = startsInBackground(process.argv);
  if (await fs.rm(START_HIDDEN_ONCE()).then(() => true, () => false)) hidden = true;
  // A connect that stopped for a restart (Docker install) reopens its Jenkins page and carries on.
  const resume = await fs.readFile(SETUP_STATE(), 'utf8').then(JSON.parse, () => null);
  if (resume && /^[\w-]{1,64}$/.test(resume.projectId || '') && !startupAuthResult) {
    startupProject = resume.projectId;
    startupResumeConnect = true;
    hidden = false;
  }
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({ applicationName: 'Bankai', copyright: `© ${new Date().getFullYear()} Bankai Security` });
    installMacMenu(menuContext(null));
  }
  createMainWindow({ hidden });
  nativeTheme.on('updated', applyTitleBarTheme);
  // Bring Bankai's own Jenkins back now if Docker or the computer restarted, before the first build needs it.
  void usableJenkinsCredentials().catch(() => undefined);
  createTray();
  registerLoginItem(app);
  const autoUpdater = await getUpdater();
  if (startAutoUpdates({ app, autoUpdater })) {
    wireUpdateInstall({ autoUpdater, activity, isWindowVisible: () => Boolean(mainWindow?.isVisible()),
      quitAndInstall: async () => {
        await fs.writeFile(START_HIDDEN_ONCE(), '').catch(() => undefined);
        quitting = true;
        autoUpdater.quitAndInstall(true, true);
      } });
  }
  app.on('activate', showMainWindow);
});
app.on('before-quit', () => { quitting = true; });
// The tray keeps Bankai running; only Quit in the tray menu (or Windows shutting down) ends it.
app.on('window-all-closed', () => { if (quitting && process.platform !== 'darwin') app.quit(); });
