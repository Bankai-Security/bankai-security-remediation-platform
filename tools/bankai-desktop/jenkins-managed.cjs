const { pipelineConfigXml, pipelineUrl, repositoryName } = require('./jenkins-multibranch.cjs');
const { createHash } = require('node:crypto');

const BANKAI_PLUGIN_RELEASE = 'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/download/bankai-credentials';

function validateEnrollment(input) {
  if (!input || !Number.isSafeInteger(input.repositoryId) || input.repositoryId < 1
    || !/^[A-Za-z0-9_-]{43}$/.test(input.secret || '')) throw new Error('Authorize repository access through Bankai before provisioning Jenkins.');
  repositoryName(input.repo);
  const broker = new URL(input.brokerUrl);
  if (broker.protocol !== 'https:' || broker.username || broker.password || broker.search || broker.hash
    || !broker.pathname.endsWith('/api/jenkins/repository-token')) throw new Error('Configure the public HTTPS Bankai token endpoint.');
  const controller = new URL(input.controllerUrl);
  if (controller.username || controller.password || controller.search || controller.hash || controller.pathname !== '/')
    throw new Error('Authorize this repository for the connected Jenkins controller.');
}
const escape = value => String(value).replace(/[<>&"']/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));

async function downloadBankaiCredentialsPlugin() {
  async function download(name) {
    const url = `${BANKAI_PLUGIN_RELEASE}/${name}`;
    const response = await fetch(url, {redirect:'follow',signal:AbortSignal.timeout(30000)});
    if (!response.ok) throw new Error(`Bankai Jenkins plugin package is not available yet (HTTP ${response.status}). Retry Jenkins connection after the main build finishes.`);
    const finalUrl = new URL(response.url || url);
    if (finalUrl.protocol !== 'https:' || !['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(finalUrl.hostname))
      throw new Error('Bankai Jenkins plugin download redirected to an untrusted host.');
    const length = Number(response.headers.get('content-length') || 0);
    if (length > 20 * 1024 * 1024) throw new Error('Bankai Jenkins plugin package exceeds the allowed size.');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('Bankai Jenkins plugin package has an invalid size.');
    return bytes;
  }
  const [archive, checksumFile] = await Promise.all([download('bankai-credentials.hpi'), download('bankai-credentials.hpi.sha256')]);
  const expected = checksumFile.toString('utf8').trim().split(/\s+/)[0];
  const actual = createHash('sha256').update(archive).digest('hex');
  if (!/^[a-f0-9]{64}$/i.test(expected) || actual !== expected.toLowerCase()) throw new Error('Bankai Jenkins plugin package failed its integrity check.');
  if (archive[0] !== 0x50 || archive[1] !== 0x4b) throw new Error('Bankai Jenkins plugin package is not a valid HPI archive.');
  return archive;
}

async function pluginInventory(credentials, fetchJenkins, { waitMs = 180000 } = {}) {
  const base = credentials.url.replace(/\/$/,'');
  const inventoryUrl = base + '/pluginManager/api/json?tree=plugins[shortName,active,version]';
  const deadline = Date.now() + waitMs;
  let sawRestart = false;
  let delayMs = 1500;
  let lastError;

  // A prior connection attempt may have already asked Jenkins to restart to
  // activate the plugin. The controller returns 503 during shutdown/startup;
  // wait for it to become healthy before interpreting later auth responses.
  while (Date.now() < deadline) {
    try {
      const response = await fetchJenkins(credentials, inventoryUrl);
      if (response.ok) {
        const body = await response.json();
        return Array.isArray(body.plugins) ? body.plugins : [];
      }
      if ([502, 503, 504].includes(response.status)) {
        sawRestart = true;
        lastError = new Error(`Jenkins returned HTTP ${response.status} while restarting.`);
      } else if ([401, 403].includes(response.status)) {
        if (sawRestart) {
          try {
            const health = await fetchJenkins(credentials, base + '/api/json?tree=mode');
            if (health.ok) throw new Error('Jenkins is online, but this account cannot inspect plugins. Connect Jenkins with an administrator API token that has Overall/Read and Overall/Administer permissions.');
          } catch (healthError) {
            if (/Overall\/(?:Read|Administer)/.test(healthError.message)) throw healthError;
            if (!/(?:HTTP 502|HTTP 503|HTTP 504|unreachable|timed out|timeout|fetch failed)/i.test(healthError.message)) throw healthError;
          }
        } else {
          throw new Error('Jenkins rejected the saved credentials or permissions while reading its plugins. Reconnect with a valid API token that can administer Jenkins.');
        }
        sawRestart = true;
        lastError = new Error(`Jenkins returned HTTP ${response.status} while recovering from a restart.`);
      } else {
        throw new Error(`Jenkins must allow Bankai to inspect installed plugins (HTTP ${response.status}).`);
      }
    } catch (error) {
      if (/Overall\/(?:Read|Administer)/.test(error.message)) throw error;
      if (/(?:HTTP 401|HTTP 403)/i.test(error.message)) {
        if (!sawRestart) throw error;
        try {
          const health = await fetchJenkins(credentials, base + '/api/json?tree=mode');
          if (health.ok) throw new Error('Jenkins is online, but this account cannot inspect plugins. Connect Jenkins with an administrator API token that has Overall/Read and Overall/Administer permissions.');
          lastError = new Error(`Jenkins returned HTTP ${health.status} while recovering from a restart.`);
        } catch (healthError) {
          if (/Overall\/(?:Read|Administer)/.test(healthError.message)) throw healthError;
          if (!/(?:HTTP 500|HTTP 502|HTTP 503|HTTP 504|unreachable|timed out|timeout|ECONNRESET|fetch failed)/i.test(healthError.message)) throw healthError;
          lastError = healthError;
        }
        sawRestart = true;
        await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, Math.max(0, deadline - Date.now()))));
        delayMs = Math.min(delayMs + 1000, 5000);
        continue;
      }
      if (!/(?:HTTP 500|HTTP 502|HTTP 503|HTTP 504|unreachable|timed out|timeout|ECONNRESET|fetch failed)/i.test(error.message)) throw error;
      sawRestart = true;
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, Math.max(0, deadline - Date.now()))));
    delayMs = Math.min(delayMs + 1000, 5000);
  }
  if (sawRestart) throw new Error(`Jenkins is still restarting or recovering. Bankai waited ${waitMs >= 60000 ? 'up to 3 minutes' : 'briefly'}; no pipeline setup was run during the outage. Wait for the Jenkins login page to return, then retry setup.`);
  throw lastError || new Error('Jenkins must allow Bankai to inspect installed plugins.');
}

async function ensureBankaiCredentialsPlugin(credentials, fetchJenkins, getPlugin = downloadBankaiCredentialsPlugin) {
  let plugins = await pluginInventory(credentials, fetchJenkins);
  if (plugins.some(plugin => plugin.shortName === 'bankai-credentials' && plugin.active)) return;

  let archive;
  try { archive = await getPlugin(); }
  catch (error) { throw error instanceof Error ? error : new Error('Could not download the Bankai Jenkins plugin.'); }
  const form = new FormData();
  form.append('file', new Blob([archive], {type:'application/octet-stream'}), 'bankai-credentials.hpi');
  // Jenkins 2.580.x parses uploadPlugin's multipart request as an ordered list
  // and unconditionally reads item 1 as the optional URL field. If only the
  // file part is sent, Jenkins throws IndexOutOfBoundsException and returns
  // HTTP 500 before writing the HPI. Keep the empty URL field second, matching
  // the Advanced > Deploy Plugin form (file first, URL second).
  form.append('url', '');
  const base = credentials.url.replace(/\/$/,'');
  let crumbs = {};
  const crumbResponse = await fetchJenkins(credentials, `${base}/crumbIssuer/api/json`);
  if (crumbResponse.ok) {
    const crumb = await crumbResponse.json();
    if (crumb.crumbRequestField && crumb.crumb) crumbs[crumb.crumbRequestField] = crumb.crumb;
  } else if (crumbResponse.status !== 404) throw new Error('Could not prepare authenticated plugin installation in Jenkins.');

  let uploadError = null;
  try {
    // Avoid Jenkins' dynamic plugin loader here. It can throw an HTTP 500 after
    // writing the HPI (especially on newer controllers); a safe restart below
    // activates it in a supported, deterministic way.
    const upload = await fetchJenkins(credentials, `${base}/pluginManager/uploadPlugin?dynamicLoad=false`,
      {method:'POST',headers:crumbs,body:form});
    if (!upload.ok && ![302,303].includes(upload.status)) throw new Error(`Jenkins returned HTTP ${upload.status} while installing the Bankai plugin.`);
  } catch (error) { uploadError = error; }

  const installed = async () => (await pluginInventory(credentials, fetchJenkins, {waitMs:5000}))
    .find(plugin => plugin.shortName === 'bankai-credentials');
  let state;
  try { state = await installed(); } catch (error) {
    if (/Jenkins is still restarting or recovering/i.test(error.message)) throw error;
    // Jenkins may not expose inventory until its plugin manager finishes booting.
  }
  if (state?.active) return;
  if (uploadError) {
    if (/rejected the saved credentials|permission|HTTP 403/i.test(uploadError.message))
      throw new Error('Installing the Bankai Jenkins plugin requires Jenkins administrator permission (Overall/Administer). Connect with an administrator API token.');
    const loggingId = uploadError.message.match(/Logging ID\s*=\s*([A-Za-z0-9-]+)/i)?.[1];
    const detail = uploadError.message.slice(0, 900);
    // A failed upload is not proof that an HPI was installed. Restarting in
    // this state bounced Jenkins on every retry even when no plugin was written.
    // Only request a restart after Jenkins has accepted the upload.
    throw new Error(`Jenkins did not accept the Bankai plugin upload${loggingId ? ` (Logging ID ${loggingId})` : ''}. No restart was requested. ${detail}`);
  }

  // Some Jenkins controllers cannot dynamically load plugins. The uploaded
  // HPI is already on disk in that case; request a graceful restart and wait
  // for Jenkins to report the plugin active before provisioning any jobs.
  const restartCrumbs = await fetchJenkins(credentials, `${base}/crumbIssuer/api/json`).catch(() => null);
  let restartHeaders = {};
  if (restartCrumbs?.ok) {
    const crumb = await restartCrumbs.json().catch(() => ({}));
    if (crumb.crumbRequestField && crumb.crumb) restartHeaders[crumb.crumbRequestField] = crumb.crumb;
  }
  try {
    const restart = await fetchJenkins(credentials, `${base}/safeRestart`, {method:'POST',headers:restartHeaders});
    if (!restart.ok && ![302,303,503].includes(restart.status)) throw new Error(`Jenkins returned HTTP ${restart.status} while safely restarting for plugin activation.`);
  } catch (error) {
    if (!/unreachable|timed out|timeout|ECONNRESET|fetch failed/i.test(error.message)) throw error;
  }
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    try {
      state = await installed();
      if (state?.active) return;
    } catch { /* Jenkins is restarting. */ }
  }
  throw new Error('The Bankai plugin was uploaded, but Jenkins has not finished restarting with it active. Keep this page open and retry Jenkins setup shortly.');
}

async function ensureGitHubChecksPlugin(credentials, fetchJenkins) {
  const base = credentials.url.replace(/\/$/,'');
  let plugins = await pluginInventory(credentials, fetchJenkins);
  if (plugins.some(plugin => plugin.shortName === 'github-checks' && plugin.active)) return;

  if (!plugins.some(plugin => plugin.shortName === 'github-checks')) {
    const crumbResponse = await fetchJenkins(credentials, `${base}/crumbIssuer/api/json`);
    const headers = {'Content-Type':'text/xml'};
    if (crumbResponse.ok) {
      const crumb = await crumbResponse.json();
      if (crumb.crumbRequestField && crumb.crumb) headers[crumb.crumbRequestField] = crumb.crumb;
    } else if (crumbResponse.status !== 404) {
      throw new Error('Could not prepare GitHub status-notification setup in Jenkins.');
    }
    let install;
    try {
      install = await fetchJenkins(credentials, `${base}/pluginManager/installNecessaryPlugins`, {
        method:'POST',headers,body:'<jenkins><install plugin="github-checks" /></jenkins>',
      });
    } catch (error) {
      throw new Error(`Could not ask Jenkins to install the GitHub Checks plugin from its update center: ${error.message}`);
    }
    if (!install.ok && ![302,303].includes(install.status)) {
      throw new Error(`Jenkins returned HTTP ${install.status} while installing the GitHub Checks plugin. Check Jenkins administrator permission and update-center connectivity.`);
    }

    const installDeadline = Date.now() + 60000;
    while (Date.now() < installDeadline) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      try {
        plugins = await pluginInventory(credentials, fetchJenkins, {waitMs:5000});
        if (plugins.some(plugin => plugin.shortName === 'github-checks')) break;
      } catch (error) {
        if (!/Jenkins is still restarting or recovering/i.test(error.message)) throw error;
      }
    }
    if (!plugins.some(plugin => plugin.shortName === 'github-checks')) {
      throw new Error('Jenkins did not install the GitHub Checks plugin. Check Manage Jenkins → Plugins and the configured update center, then retry.');
    }
    if (plugins.some(plugin => plugin.shortName === 'github-checks' && plugin.active)) return;
  }

  // Plugin files can be installed but remain inactive until Jenkins restarts.
  const crumbResponse = await fetchJenkins(credentials, `${base}/crumbIssuer/api/json`).catch(() => null);
  const headers = {};
  if (crumbResponse?.ok) {
    const crumb = await crumbResponse.json().catch(() => ({}));
    if (crumb.crumbRequestField && crumb.crumb) headers[crumb.crumbRequestField] = crumb.crumb;
  }
  const restart = await fetchJenkins(credentials, `${base}/safeRestart`, {method:'POST',headers});
  if (!restart.ok && ![302,303,503].includes(restart.status)) {
    throw new Error(`Jenkins returned HTTP ${restart.status} while restarting to activate GitHub Checks.`);
  }
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    try {
      plugins = await pluginInventory(credentials, fetchJenkins, {waitMs:5000});
      if (plugins.some(plugin => plugin.shortName === 'github-checks' && plugin.active)) return;
    } catch { /* Jenkins is restarting. */ }
  }
  throw new Error('GitHub Checks was installed, but Jenkins has not activated it after restart. Wait for Jenkins to finish restarting, then retry setup.');
}

/** No Script Console access or global credential is needed. Reconciliation only touches our marker. */
async function ensureManagedRepository(credentials, input, fetchJenkins, getPlugin) {
  validateEnrollment(input);
  await ensureBankaiCredentialsPlugin(credentials, fetchJenkins, getPlugin);
  const plugins = await pluginInventory(credentials, fetchJenkins);
  const installed = new Set(plugins.filter(p => p.active).map(p => p.shortName));
  const missing = ['github-branch-source','workflow-multibranch','cloudbees-folder'].filter(p => !installed.has(p));
  if (missing.length) throw new Error('Jenkins setup requires plugins: ' + missing.join(', ') + '.');
  await ensureGitHubChecksPlugin(credentials, fetchJenkins);
  const name = `bankai-repository-${input.repositoryId}`;
  const url = pipelineUrl(credentials.url, name);
  const marker = `Bankai managed repository ID ${input.repositoryId}`;
  const id = `bankai-repository-${input.repositoryId}-checkout`;
  const {owner, repository} = repositoryName(input.repo);
  const xml = pipelineConfigXml(owner, repository)
    .replace(/<description>.*?<\/description>/, `<description>${marker}</description>`)
    .replace(/<id>bankai-.*?<\/id>/, `<id>${name}</id>`)
    // Bind the branch source to the folder-scoped renewable credential. Do not
    // append a second credentialsId: Jenkins reads the first one and would
    // otherwise index anonymously using the template placeholder.
    .replace('<credentialsId>bankai-repository-checkout</credentialsId>', `<credentialsId>${id}</credentialsId>`)
    // Only same-repository PR heads are eligible remediation inputs.
    .replace(/<org\.jenkinsci\.plugins\.github__branch__source\.ForkPullRequestDiscoveryTrait>.*?<\/org\.jenkinsci\.plugins\.github__branch__source\.ForkPullRequestDiscoveryTrait>/, '');
  const existing = await fetchJenkins(credentials, url + 'config.xml');
  if (!existing.ok && existing.status !== 404) throw new Error('Could not inspect the managed repository pipeline.');
  const saved = existing.ok ? await existing.text() : null;
  if (saved !== null && (!saved.includes(`<description>${marker}</description>`) || !saved.includes('WorkflowMultiBranchProject')))
    throw new Error('The managed pipeline name is occupied by an unrelated Jenkins job.');
  // A new item starts disabled; it cannot anonymously index before its credential exists.
  if (!existing.ok) {
    const created = await fetchJenkins(credentials, credentials.url.replace(/\/$/,'') + '/createItem?name=' + name,
      {method:'POST',headers:{'Content-Type':'application/xml'},body:xml.replace('<actions/>','<actions/><disabled>true</disabled>')});
    if (!created.ok) throw new Error('Could not create the managed repository pipeline. Retry setup to reconcile it.');
  }
  const store = url + 'credentials/store/folder/domain/_/';
  const entry = store + 'credential/' + id + '/';
  const credential = await fetchJenkins(credentials, entry + 'api/json');
  if (!credential.ok && credential.status !== 404) throw new Error('Jenkins must allow managing credentials in this repository folder.');
  const credentialXml = `<security.bankai.jenkins.RepositoryCredentials plugin="bankai-credentials"><scope>GLOBAL</scope><id>${id}</id><description>Bankai repository-only renewable access</description><brokerUrl>${escape(input.brokerUrl)}</brokerUrl><controllerUrl>${escape(input.controllerUrl)}</controllerUrl><enrollmentSecret>${escape(input.secret)}</enrollmentSecret></security.bankai.jenkins.RepositoryCredentials>`;
  const stored = await fetchJenkins(credentials, credential.ok ? entry + 'config.xml' : store + 'createCredentials',
    {method:'POST',headers:{'Content-Type':'application/xml'},body:credentialXml});
  if (!stored.ok) throw new Error('Could not save renewable repository access in the Jenkins folder.');
  // Preserve folder credential properties when repairing the SCM configuration.
  const current = await fetchJenkins(credentials, url + 'config.xml');
  if (!current.ok) throw new Error('Could not verify the managed pipeline after saving credentials.');
  const currentXml = await current.text();
  const properties = currentXml.match(/<properties(?:\s[^>]*)?>[\s\S]*?<\/properties>/)?.[0] || '<properties/>';
  const enabledXml = xml.replace('<properties/>',properties).replace('<disabled>true</disabled>','');
  const configured = await fetchJenkins(credentials, url + 'config.xml',
    {method:'POST',headers:{'Content-Type':'application/xml'},body:enabledXml});
  if (!configured.ok) throw new Error('Could not configure authenticated repository discovery.');
  return {name,url,created:!existing.ok};
}
module.exports = { ensureManagedRepository, ensureBankaiCredentialsPlugin, ensureGitHubChecksPlugin, downloadBankaiCredentialsPlugin, validateEnrollment };
