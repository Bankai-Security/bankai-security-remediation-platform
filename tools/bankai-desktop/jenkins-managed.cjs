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

async function pluginInventory(credentials, fetchJenkins) {
  const response = await fetchJenkins(credentials, credentials.url.replace(/\/$/,'') + '/pluginManager/api/json?tree=plugins[shortName,active,version]');
  if (!response.ok) throw new Error('Jenkins must allow Bankai to inspect installed plugins.');
  const body = await response.json();
  return Array.isArray(body.plugins) ? body.plugins : [];
}

async function ensureBankaiCredentialsPlugin(credentials, fetchJenkins, getPlugin = downloadBankaiCredentialsPlugin) {
  let plugins = await pluginInventory(credentials, fetchJenkins);
  if (plugins.some(plugin => plugin.shortName === 'bankai-credentials' && plugin.active)) return;

  let archive;
  try { archive = await getPlugin(); }
  catch (error) { throw error instanceof Error ? error : new Error('Could not download the Bankai Jenkins plugin.'); }
  const form = new FormData();
  form.append('file', new Blob([archive], {type:'application/octet-stream'}), 'bankai-credentials.hpi');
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

  const installed = async () => (await pluginInventory(credentials, fetchJenkins))
    .find(plugin => plugin.shortName === 'bankai-credentials');
  let state;
  try { state = await installed(); } catch { /* A restart can briefly take Jenkins offline. */ }
  if (state?.active) return;
  if (!state && uploadError) {
    if (/rejected the saved credentials|permission|HTTP 403/i.test(uploadError.message))
      throw new Error('Installing the Bankai Jenkins plugin requires Jenkins administrator permission (Overall/Administer). Connect with an administrator API token.');
    if (!/HTTP 500/i.test(uploadError.message))
      throw new Error(`Jenkins could not install the Bankai credentials plugin. ${uploadError.message}`);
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
  if (uploadError && /HTTP 500/i.test(uploadError.message)) {
    const loggingId = uploadError.message.match(/Logging ID\s*=\s*([A-Za-z0-9-]+)/i)?.[1];
    throw new Error(`Jenkins returned HTTP 500 while installing the Bankai plugin and it is still not active after a safe restart. Check Manage Jenkins → System Log for the upload failure${loggingId ? ` (Logging ID ${loggingId})` : ''}, then retry. Check administrator permission and plugin compatibility.`);
  }
  throw new Error('The Bankai plugin was uploaded, but Jenkins has not finished restarting with it active. Keep this page open and retry Jenkins setup shortly.');
}

/** No Script Console access or global credential is needed. Reconciliation only touches our marker. */
async function ensureManagedRepository(credentials, input, fetchJenkins, getPlugin) {
  validateEnrollment(input);
  await ensureBankaiCredentialsPlugin(credentials, fetchJenkins, getPlugin);
  const plugins = await pluginInventory(credentials, fetchJenkins);
  const installed = new Set(plugins.filter(p => p.active).map(p => p.shortName));
  const missing = ['github-branch-source','workflow-multibranch','cloudbees-folder'].filter(p => !installed.has(p));
  if (missing.length) throw new Error('Jenkins setup requires plugins: ' + missing.join(', ') + '.');
  const name = `bankai-repository-${input.repositoryId}`;
  const url = pipelineUrl(credentials.url, name);
  const marker = `Bankai managed repository ID ${input.repositoryId}`;
  const id = `bankai-repository-${input.repositoryId}-checkout`;
  const {owner, repository} = repositoryName(input.repo);
  const xml = pipelineConfigXml(owner, repository)
    .replace(/<description>.*?<\/description>/, `<description>${marker}</description>`)
    .replace(/<id>bankai-.*?<\/id>/, `<id>${name}</id>`).replace('<repository>'+repository+'</repository>', '<repository>'+repository+'</repository><credentialsId>'+id+'</credentialsId>')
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
module.exports = { ensureManagedRepository, ensureBankaiCredentialsPlugin, downloadBankaiCredentialsPlugin, validateEnrollment };
