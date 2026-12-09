// One-time Jenkins connect provisioning: install the plugins Bankai's pipelines need and, for a controller on this
// machine, start a Docker-based trusted verification agent. Nothing here runs against a remote controller's agents.
const {withCrumbs} = require('./jenkins-preflight.cjs');

const REQUIRED_PLUGINS = ['github-branch-source', 'workflow-multibranch', 'pipeline-model-definition', 'cloudbees-folder'];
const AGENT_NODE = 'bankai-trusted-docker-local';
const AGENT_CONTAINER = 'bankai-verification-agent';
const AGENT_IMAGE = 'bankai-verification-agent:local';
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function activePlugins(credentials, fetchJenkins) {
  const response = await fetchJenkins(credentials, credentials.url.replace(/\/$/, '') + '/pluginManager/api/json?tree=plugins[shortName,active]');
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return new Set(((await response.json()).plugins || []).filter(p => p.active).map(p => p.shortName));
}

/** Install missing required plugins from the controller's update center, restarting safely if Jenkins needs it. */
async function ensureRequiredPlugins(credentials, fetchJenkins, {sleep = defaultSleep, attempts = 120} = {}) {
  const base = credentials.url.replace(/\/$/, '');
  const active = await activePlugins(credentials, fetchJenkins);
  const needed = REQUIRED_PLUGINS.filter(p => !active.has(p));
  if (!needed.length) return {installed:[]};
  const manual = `Install ${needed.join(', ')} in Manage Jenkins > Plugins, then reconnect.`;
  const centerUrl = base + '/updateCenter/api/json?tree=restartRequiredForCompletion,jobs[id,name,status[success,type]]';
  // Update-center jobs stay listed until Jenkins restarts, so a failure from an earlier attempt must not fail this one.
  const before = await fetchJenkins(credentials, centerUrl).then(r => r.ok ? r.json() : {jobs:[]}).catch(() => ({jobs:[]}));
  const lastJobId = Math.max(0, ...(before.jobs || []).map(job => Number(job.id) || 0));
  const post = withCrumbs(credentials, fetchJenkins);
  const requested = await post(credentials, base + '/pluginManager/installNecessaryPlugins', {method:'POST',
    headers:{'Content-Type':'text/xml'}, body:'<jenkins>' + needed.map(p => `<install plugin="${p}@latest"/>`).join('') + '</jenkins>'});
  if (!requested.ok && ![302, 303].includes(requested.status)) {
    throw new Error(`Jenkins refused the plugin installation (HTTP ${requested.status}). Connect with an administrator API token, or ${manual}`);
  }
  let center;
  for (let i = 0; i < attempts; i++) {
    const response = await fetchJenkins(credentials, centerUrl);
    if (response.ok) {
      center = await response.json();
      // Only terminal statuses count as finished: unknown or in-progress types (Pending, Installing, ...) keep waiting.
      const terminal = new Set(['Success', 'SuccessButRequiresRestart', 'Skipped', 'Failure']);
      const jobs = (center.jobs || []).filter(job => job.status?.type && !(Number(job.id) <= lastJobId));
      if (jobs.some(job => job.status.type === 'Failure')) throw new Error(`Jenkins could not download the required plugins from its update center. ${manual}`);
      const finished = name => jobs.some(job => job.name === name && terminal.has(job.status.type));
      if (jobs.every(job => terminal.has(job.status.type)) && needed.every(finished)) break;
    }
    await sleep(2500);
  }
  const loaded = await activePlugins(credentials, fetchJenkins).catch(() => new Set());
  if (needed.every(p => loaded.has(p))) return {installed:needed, restarted:false};
  const restart = await post(credentials, base + '/safeRestart', {method:'POST'}).catch(error => ({ok:false, status:0, error}));
  if (!restart.ok && ![0, 302, 303, 503].includes(restart.status)) throw new Error(`Jenkins installed the plugins but refused a safe restart (HTTP ${restart.status}). Restart Jenkins, then reconnect.`);
  for (let i = 0; i < attempts; i++) {
    await sleep(2500);
    try {
      const now = await activePlugins(credentials, fetchJenkins);
      if (needed.every(p => now.has(p))) return {installed:needed, restarted:true};
    } catch { /* Jenkins is restarting. */ }
  }
  throw new Error(`Jenkins has not come back with the new plugins active. Wait for Jenkins to finish restarting, then reconnect. `
    + `If Jenkins runs in a container without a restart policy, start the container again first. If it persists, ${manual}`);
}
/**
 * Builds only get JENKINS_URL once the controller's URL is configured, and a fresh controller has none until someone
 * finishes the setup wizard. The verifier needs it to bind the CI build to this controller, so set it to the address
 * the user connected with. A URL that is already set is never changed.
 */
async function ensureRootUrl(credentials, fetchJenkins) {
  const base = credentials.url.replace(/\/$/, '');
  const read = async () => {
    const response = await fetchJenkins(credentials, base + '/api/json?tree=url');
    return response.ok ? (await response.json()).url : null;
  };
  const current = await read();
  if (current) return {configured:false, url:current};
  const rootUrl = base + '/';
  const post = withCrumbs(credentials, fetchJenkins);
  const saved = await post(credentials, base + '/setupWizard/configureInstance', {method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({rootUrl}).toString()}).catch(() => null);
  if (saved?.ok && await read() === rootUrl) return {configured:true, url:rootUrl};
  throw new Error(`Set the Jenkins URL to ${rootUrl} in Manage Jenkins > System, then reconnect. Builds need it to identify this controller.`);
}

function isLoopback(url) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(url).hostname);
}

/**
 * Start a trusted-docker agent container on this machine for a controller that also runs here. A remote controller
 * keeps using its own agents: Bankai never enrolls a developer workstation into someone else's Jenkins.
 */
async function ensureLocalVerificationAgent(credentials, fetchJenkins, {docker, buildContext, sleep = defaultSleep, attempts = 40}) {
  const base = credentials.url.replace(/\/$/, '');
  if (!isLoopback(base)) return {provisioned:false, reason:'Jenkins is remote, so Bankai does not attach this computer as its agent. Add a trusted-docker agent there (infrastructure/jenkins/agent).'};
  const label = await fetchJenkins(credentials, base + '/label/trusted-docker/api/json?tree=totalExecutors,clouds[name]');
  if (label.ok) {
    const body = await label.json();
    if (body.totalExecutors > 0 || (Array.isArray(body.clouds) && body.clouds.length)) return {provisioned:false, reason:'A trusted-docker agent is already available.'};
  }
  try { await docker(['version', '--format', '{{.Server.Version}}']); }
  catch { return {provisioned:false, reason:'Start Docker on this computer so Bankai can run the verification agent, then reconnect.'}; }

  const post = withCrumbs(credentials, fetchJenkins);
  const node = `${base}/computer/${AGENT_NODE}/`;
  if ((await fetchJenkins(credentials, node + 'api/json?tree=offline')).status === 404) {
    const form = {name:AGENT_NODE, nodeDescription:'Bankai trusted verification agent (Docker on this computer)', numExecutors:'1',
      remoteFS:'/home/jenkins/agent', labelString:'trusted-docker', mode:'EXCLUSIVE', type:'hudson.slaves.DumbSlave',
      launcher:{'stapler-class':'hudson.slaves.JNLPLauncher', $class:'hudson.slaves.JNLPLauncher', webSocket:true,
        workDirSettings:{disabled:false, workDirPath:'', internalDir:'remoting', failIfWorkDirIsMissing:false}},
      retentionStrategy:{'stapler-class':'hudson.slaves.RetentionStrategy$Always', $class:'hudson.slaves.RetentionStrategy$Always'},
      nodeProperties:{'stapler-class-bag':'true'}};
    const created = await post(credentials, base + '/computer/doCreateItem', {method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({name:AGENT_NODE, type:'hudson.slaves.DumbSlave', json:JSON.stringify(form)}).toString()});
    if (!created.ok && ![302, 303].includes(created.status)) throw new Error(`Jenkins refused to create the Bankai verification agent node (HTTP ${created.status}). Connect with an administrator API token.`);
  }
  const jnlp = await fetchJenkins(credentials, node + 'jenkins-agent.jnlp');
  const secret = jnlp.ok ? (await jnlp.text()).match(/<argument>([0-9a-f]{64})<\/argument>/)?.[1] : null;
  if (!secret) throw new Error('Jenkins did not provide the verification agent connection secret. Connect with an administrator API token.');

  const target = new URL(base);
  target.hostname = 'host.docker.internal';
  await docker(['build', '-q', '-t', AGENT_IMAGE, buildContext]);
  await docker(['rm', '-f', AGENT_CONTAINER]).catch(() => {});
  await docker(['run', '-d', '--name', AGENT_CONTAINER, '--restart', 'unless-stopped', '--add-host', 'host.docker.internal:host-gateway',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', ...(target.protocol === 'http:' ? ['-e', 'BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1'] : []),
    AGENT_IMAGE, '-url', target.toString().replace(/\/$/, ''), '-secret', secret, '-name', AGENT_NODE, '-webSocket', '-workDir', '/home/jenkins/agent']);
  for (let i = 0; i < attempts; i++) {
    const state = await fetchJenkins(credentials, node + 'api/json?tree=offline').catch(() => null);
    if (state?.ok && (await state.json()).offline === false) return {provisioned:true};
    await sleep(3000);
  }
  return {provisioned:false, reason:`The verification agent container started but has not connected to Jenkins. Check "docker logs ${AGENT_CONTAINER}".`};
}

module.exports = {ensureRequiredPlugins, ensureLocalVerificationAgent, ensureRootUrl, REQUIRED_PLUGINS, AGENT_NODE, AGENT_CONTAINER};
