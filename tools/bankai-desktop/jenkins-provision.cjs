// One-time Jenkins connect provisioning: install the plugins Bankai's pipelines need and, for a controller on this
// machine, start a Docker-based trusted verification agent. Nothing here runs against a remote controller's agents.
const {withCrumbs} = require('./jenkins-preflight.cjs');
const {replaceContainer} = require('./docker-commands.cjs');

// timestamper: Bankai's generated Jenkinsfile uses options { timestamps() }, which a stock Jenkins rejects without it.
const REQUIRED_PLUGINS = ['github-branch-source', 'workflow-multibranch', 'pipeline-model-definition', 'cloudbees-folder', 'timestamper'];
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

const CI_NETWORK = 'bankai-ci';
const LOCAL_REGISTRY = 'bankai-registry:5000';
const CI_NODE = 'bankai-pr-container-local';
const CI_CONTAINER = 'bankai-ci-agent';
const CI_IMAGE = 'bankai-ci-agent:local';

/** A private Docker network for the local agents and registry. Nothing on it is published on the host. */
async function ensureCiNetwork(docker) {
  await docker(['network', 'create', CI_NETWORK]).catch(error => {
    if (!/already exists/i.test(error.message)) throw error;
  });
}

const GIT_ON_PATH = '<hudson.tools.ToolLocationNodeProperty><locations><hudson.tools.ToolLocationNodeProperty_-ToolLocation>'
  + '<type>hudson.plugins.git.GitTool$DescriptorImpl</type><name>Default</name><home>git</home>'
  + '</hudson.tools.ToolLocationNodeProperty_-ToolLocation></locations></hudson.tools.ToolLocationNodeProperty>';

/**
 * A controller on Windows gives its default Git tool the path git.exe, which a Linux agent cannot run.
 * Point Bankai's own agent at the git on its PATH. Leaves a node that is missing or already set alone.
 */
async function ensureAgentGitOnPath(credentials, fetchJenkins, post, nodeUrl) {
  const current = await fetchJenkins(credentials, nodeUrl + 'config.xml');
  if (!current.ok) return;
  const xml = await current.text();
  if (xml.includes('hudson.plugins.git.GitTool$DescriptorImpl')) return;
  const updated = /<nodeProperties\s*\/>/.test(xml) ? xml.replace(/<nodeProperties\s*\/>/, `<nodeProperties>${GIT_ON_PATH}</nodeProperties>`)
    : xml.includes('</nodeProperties>') ? xml.replace('</nodeProperties>', GIT_ON_PATH + '</nodeProperties>') : null;
  if (!updated) return;
  const saved = await post(credentials, nodeUrl + 'config.xml', {method:'POST', headers:{'Content-Type':'application/xml'}, body:updated});
  if (!saved.ok) throw new Error(`Jenkins refused to set the git location for ${nodeUrl} (HTTP ${saved.status}). Connect with an administrator API token.`);
}

/**
 * Register an inbound agent node for `label` and run it as a Docker container on this computer. Only for a controller
 * that also runs here: Bankai never enrolls a developer workstation into someone else's Jenkins.
 */
async function provisionLocalAgent(credentials, fetchJenkins, {docker, sleep, attempts, label, node: nodeName, description, container,
  build, runOptions, setup = async () => {}, remoteHint, purpose, progress = () => {}}) {
  const base = credentials.url.replace(/\/$/, '');
  if (!isLoopback(base)) return {provisioned:false, reason:`Jenkins is remote, so Bankai does not attach this computer as its agent. ${remoteHint}`};
  const post = withCrumbs(credentials, fetchJenkins);
  const node = `${base}/computer/${nodeName}/`;
  await ensureAgentGitOnPath(credentials, fetchJenkins, post, node);
  const capacity = await fetchJenkins(credentials, `${base}/label/${label}/api/json?tree=totalExecutors,clouds[name]`);
  if (capacity.ok) {
    const body = await capacity.json();
    if (body.totalExecutors > 0 || (Array.isArray(body.clouds) && body.clouds.length)) return {provisioned:false, reason:`A ${label} agent is already available.`};
  }
  try { await docker(['version', '--format', '{{.Server.Version}}']); }
  catch { return {provisioned:false, reason:`Start Docker on this computer so Bankai can run the ${purpose}, then reconnect.`}; }

  if ((await fetchJenkins(credentials, node + 'api/json?tree=offline')).status === 404) {
    const form = {name:nodeName, nodeDescription:description, numExecutors:'1',
      remoteFS:'/home/jenkins/agent', labelString:label, mode:'EXCLUSIVE', type:'hudson.slaves.DumbSlave',
      launcher:{'stapler-class':'hudson.slaves.JNLPLauncher', $class:'hudson.slaves.JNLPLauncher', webSocket:true,
        workDirSettings:{disabled:false, workDirPath:'', internalDir:'remoting', failIfWorkDirIsMissing:false}},
      retentionStrategy:{'stapler-class':'hudson.slaves.RetentionStrategy$Always', $class:'hudson.slaves.RetentionStrategy$Always'},
      nodeProperties:{'stapler-class-bag':'true'}};
    const created = await post(credentials, base + '/computer/doCreateItem', {method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({name:nodeName, type:'hudson.slaves.DumbSlave', json:JSON.stringify(form)}).toString()});
    if (!created.ok && ![302, 303].includes(created.status)) throw new Error(`Jenkins refused to create the Bankai ${purpose} node (HTTP ${created.status}). Connect with an administrator API token.`);
    await ensureAgentGitOnPath(credentials, fetchJenkins, post, node);
  }
  const jnlp = await fetchJenkins(credentials, node + 'jenkins-agent.jnlp');
  const secret = jnlp.ok ? (await jnlp.text()).match(/<argument>([0-9a-f]{64})<\/argument>/)?.[1] : null;
  if (!secret) throw new Error(`Jenkins did not provide the ${purpose} connection secret. Connect with an administrator API token.`);

  // The Bankai-managed controller shares the agents' Docker network; a user's own controller is reached through the host.
  const target = new URL(credentials.agentUrl || base);
  if (!credentials.agentUrl) target.hostname = 'host.docker.internal';
  await ensureCiNetwork(docker);
  await setup();
  progress(`Building the Bankai ${purpose}. The first build can take 15 minutes or longer on a slow connection…`);
  await docker(['build', '-q', ...build]);
  progress(`Starting the Bankai ${purpose}…`);
  await replaceContainer(docker, container, ['--restart', 'unless-stopped', '--network', CI_NETWORK, '--add-host', 'host.docker.internal:host-gateway',
    ...runOptions, ...(target.protocol === 'http:' ? ['-e', 'BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1'] : []),
    build[build.indexOf('-t') + 1], '-url', target.toString().replace(/\/$/, ''), '-secret', secret, '-name', nodeName, '-webSocket', '-workDir', '/home/jenkins/agent'], {sleep, progress});
  for (let i = 0; i < attempts; i++) {
    const state = await fetchJenkins(credentials, node + 'api/json?tree=offline').catch(() => null);
    if (state?.ok && (await state.json()).offline === false) return {provisioned:true};
    await sleep(3000);
  }
  return {provisioned:false, reason:`The ${purpose} container started but has not connected to Jenkins. Check "docker logs ${container}".`};
}

/** The trusted-docker verification agent. It drives the host Docker engine to create disposable kind clusters. */
function ensureLocalVerificationAgent(credentials, fetchJenkins, {docker, buildContext, sleep = defaultSleep, attempts = 40, progress}) {
  return provisionLocalAgent(credentials, fetchJenkins, {docker, sleep, attempts, progress, label:'trusted-docker', node:AGENT_NODE,
    description:'Bankai trusted verification agent (Docker on this computer)', container:AGENT_CONTAINER, purpose:'verification agent',
    remoteHint:'Add a trusted-docker agent there (infrastructure/jenkins/agent).',
    build:['--build-arg', 'BANKAI_INSECURE_REGISTRY=' + LOCAL_REGISTRY, '-t', AGENT_IMAGE, buildContext],
    runOptions:['-v', '/var/run/docker.sock:/var/run/docker.sock']});
}

/**
 * The CPU PR images are built for. Empty (the default) builds for this computer, which the local kind verification
 * runs natively. Set BANKAI_IMAGE_PLATFORM=linux/amd64 when an Apple Silicon Mac builds images for Intel/AMD servers;
 * Docker Desktop emulates the other CPU during the build.
 */
function imagePlatform(env = process.env) {
  const value = String(env.BANKAI_IMAGE_PLATFORM || '').trim();
  if (value && !/^linux\/(amd64|arm64)$/.test(value)) throw new Error('BANKAI_IMAGE_PLATFORM must be linux/amd64 or linux/arm64.');
  return value;
}

/**
 * The pr-container CI agent, plus a registry it pushes PR images to. It runs untrusted pull-request code, so it gets
 * no Docker socket, no added capabilities and no host ports. Rootless buildah needs user namespaces, which Docker's
 * default seccomp profile blocks; that is the only relaxation.
 */
async function ensureLocalCiAgent(credentials, fetchJenkins, {docker, buildContext, sleep = defaultSleep, attempts = 40, env = process.env, progress}) {
  const result = await provisionLocalAgent(credentials, fetchJenkins, {docker, sleep, attempts, progress, label:'pr-container', node:CI_NODE,
    description:'Bankai pull-request CI agent (Docker on this computer)', container:CI_CONTAINER, purpose:'CI agent',
    remoteHint:'Add a pr-container agent there (infrastructure/jenkins/ci-agent).',
    setup: async () => {
      if (!String(await docker(['ps', '-aq', '--filter', 'name=^bankai-registry$'])).trim()) {
        await docker(['run', '-d', '--name', 'bankai-registry', '--restart', 'unless-stopped', '--network', CI_NETWORK,
          '--network-alias', 'bankai-registry', '-v', 'bankai-registry-data:/var/lib/registry', 'registry:2.8.3']);
      } else await docker(['start', 'bankai-registry']).catch(() => {});
      // A verification agent from an earlier connect may predate the network; it must reach the registry to verify.
      await docker(['network', 'connect', CI_NETWORK, AGENT_CONTAINER]).catch(() => {});
    },
    build:['-f', require('node:path').join(buildContext, 'ci-agent', 'Dockerfile'), '--build-arg', 'BANKAI_IMAGE_REGISTRY=' + LOCAL_REGISTRY,
      '--build-arg', 'BANKAI_INSECURE_REGISTRY=' + LOCAL_REGISTRY, '--build-arg', 'BANKAI_IMAGE_PLATFORM=' + imagePlatform(env),
      '-t', CI_IMAGE, buildContext],
    runOptions:['--security-opt', 'seccomp=unconfined']});
  return result;
}

/**
 * Registers Bankai's local agents again when the managed controller no longer knows them, for example because its volume
 * was lost and Jenkins was recreated: their containers keep retrying with a secret the new Jenkins refuses. A node that
 * exists is left alone, even offline, because its agent reconnects by itself after a restart.
 */
async function restoreMissingLocalAgents(credentials, fetchJenkins, {docker, verificationContext, ciContext, ...options}) {
  const base = credentials.url.replace(/\/$/, '');
  const missing = async node => (await fetchJenkins(credentials, `${base}/computer/${node}/api/json?tree=offline`)).status === 404;
  const results = [];
  if (await missing(AGENT_NODE)) results.push(await ensureLocalVerificationAgent(credentials, fetchJenkins, {docker, buildContext:verificationContext, ...options}));
  if (await missing(CI_NODE)) results.push(await ensureLocalCiAgent(credentials, fetchJenkins, {docker, buildContext:ciContext, ...options}));
  return {restored:results.filter(result => result.provisioned).length, problems:results.filter(result => !result.provisioned).map(result => result.reason)};
}

module.exports = {restoreMissingLocalAgents, ensureRequiredPlugins, ensureLocalVerificationAgent, ensureLocalCiAgent, imagePlatform, ensureRootUrl, REQUIRED_PLUGINS, AGENT_NODE, AGENT_CONTAINER};
