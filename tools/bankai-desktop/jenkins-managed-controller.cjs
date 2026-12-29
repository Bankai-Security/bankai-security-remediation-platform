// A Jenkins controller Bankai Desktop runs for users who have none. Desktop generates the admin password, keeps it in
// the OS credential store and mints its own API token; the Jenkins page shows the sign-in so the user can open it too.
const path = require('node:path');
const {randomBytes, createHash} = require('node:crypto');
const {mintApiToken, tokenNameForThisComputer} = require('./jenkins-token.cjs');
const {replaceContainer} = require('./docker-commands.cjs');

const CONTAINER = 'bankai-jenkins';
const IMAGE = 'bankai-jenkins:local';
const VOLUME = 'bankai-jenkins-home';
const NETWORK = 'bankai-ci';
const ADMIN_USER = 'bankai-admin';
const INPUTS_LABEL = 'security.bankai.controller-inputs';
const FIRST_PORT = 8085;
// Agents on the private Docker network reach the controller by container name.
const AGENT_URL = `http://${CONTAINER}:8080`;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The first free loopback port from 8085 up, skipping ports in use by anything else on this computer. */
async function findFreePort({start = FIRST_PORT, attempts = 50, isFree = portIsFree} = {}) {
  for (let port = start; port < start + attempts; port++) if (await isFree(port)) return port;
  throw new Error(`No free local port between ${start} and ${start + attempts - 1} for Jenkins. Close an app using these ports, then click Connect again.`);
}

function portIsFree(port) {
  return new Promise(resolve => {
    const server = require('node:net').createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

/** Host port of an existing managed controller, or null when there is none. */
async function existingController(docker) {
  const id = String(await docker(['ps', '-aq', '--filter', `name=^${CONTAINER}$`])).trim();
  if (!id) return null;
  const port = String(await docker(['port', CONTAINER, '8080/tcp']).catch(() => '')).match(/:(\d+)\s*$/m)?.[1];
  const inputs = String(await docker(['inspect', '--format', `{{index .Config.Labels "${INPUTS_LABEL}"}}`, CONTAINER]).catch(() => '')).trim();
  return {port: port ? Number(port) : null, inputs};
}

/**
 * Writes the image build context (Dockerfile and casc.yaml from the app's resources, plus the verified plugin) and
 * returns a hash of it. Image IDs change on every rebuild with Docker's containerd store, so this hash, kept as a
 * container label, is what says whether a Desktop update changed the controller.
 */
async function writeBuildContext({resourcesDir, contextDir, getPlugin, fsp = require('node:fs/promises')}) {
  await fsp.mkdir(contextDir, {recursive: true});
  const hash = createHash('sha256');
  for (const name of ['Dockerfile', 'casc.yaml']) {
    const bytes = await fsp.readFile(path.join(resourcesDir, 'managed-controller', name));
    hash.update(name).update(bytes);
    await fsp.writeFile(path.join(contextDir, name), bytes);
  }
  const plugin = await getPlugin();
  hash.update('plugin').update(plugin);
  await fsp.writeFile(path.join(contextDir, 'bankai-credentials.hpi'), plugin);
  return hash.digest('hex').slice(0, 32);
}

/** A controller that failed to boot restarts in a loop; report its last error instead of waiting out the timeout. */
async function bootFailure(docker) {
  if (!docker) return null;
  const restarts = Number(String(await docker(['inspect', '--format', '{{.RestartCount}}', CONTAINER]).catch(() => '0')).trim()) || 0;
  if (restarts < 2) return null;
  const log = String(await docker(['logs', '--tail', '200', CONTAINER]).catch(() => ''));
  const lines = log.split(/\r?\n/);
  // Prefer the exception text over the generic "Failed ConfigurationAsCode.init" line before it.
  const line = lines.find(entry => /Exception:/.test(entry)) || lines.find(entry => /SEVERE/.test(entry)) || 'see "docker logs bankai-jenkins"';
  return `Bankai Jenkins failed to start: ${line.trim().slice(0, 300)}`;
}

async function waitForJenkins(url, {fetchImpl = fetch, sleep = defaultSleep, attempts = 100, docker = null} = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i % 5 === 4) { const failure = await bootFailure(docker); if (failure) throw new Error(failure); }
    try {
      const response = await fetchImpl(url.replace(/\/$/, '') + '/login', {redirect: 'manual', signal: AbortSignal.timeout(5000)});
      if (response.status === 200 && response.headers.get('x-jenkins')) return;
    } catch { /* Still starting. */ }
    await sleep(3000);
  }
  throw new Error('The Bankai Jenkins container started but Jenkins did not come up within 5 minutes. Check "docker logs bankai-jenkins", then click Connect again.');
}

/**
 * Starts (or reuses) the managed controller and returns credentials for it.
 * `saved` is the earlier connection record, if any: its admin password and token are reused while they still work.
 */
async function ensureManagedController({docker, resourcesDir, contextDir, getPlugin, saved = null, fetchImpl = fetch, sleep = defaultSleep,
  isFree = portIsFree, progress = () => {}, password = () => randomBytes(24).toString('base64url')}) {
  const knowsPassword = Boolean(saved?.managed && saved.adminPassword);
  const adminPassword = knowsPassword ? saved.adminPassword : password();
  const current = await existingController(docker);
  const port = current?.port ?? await findFreePort({isFree});
  const url = `http://localhost:${port}`;

  progress('Preparing Bankai Jenkins (the first time can take 15 minutes or longer on a slow connection)…');
  const inputs = await writeBuildContext({resourcesDir, contextDir, getPlugin});
  await docker(['network', 'create', NETWORK]).catch(error => { if (!/already exists/i.test(error.message)) throw error; });

  // Rebuild and recreate only when the container is missing, a Desktop update changed its inputs, or this Bankai does not
  // know its admin password (another Bankai profile made it, or the user disconnected). Jenkins applies the password in
  // casc.yaml on every start, so a new container signs in with the new one. Never delete the volume: it holds the user's
  // jobs, build history, agents and credentials.
  if (!current || current.inputs !== inputs || !knowsPassword) {
    await docker(['build', '-q', '-t', IMAGE, contextDir]);
    progress('Starting Bankai Jenkins…');
    await replaceContainer(docker, CONTAINER, ['--restart', 'unless-stopped', '--network', NETWORK, '--network-alias', CONTAINER,
      '-p', `127.0.0.1:${port}:8080`, '-v', `${VOLUME}:/var/jenkins_home`,
      '-e', `BANKAI_ADMIN_USER=${ADMIN_USER}`, '-e', `BANKAI_ADMIN_PASSWORD=${adminPassword}`, '-e', `BANKAI_JENKINS_URL=${url}/`,
      '--label', `${INPUTS_LABEL}=${inputs}`, IMAGE], {sleep, progress});
  } else {
    await docker(['start', CONTAINER]).catch(() => undefined);
  }
  await waitForJenkins(url, {fetchImpl, sleep, docker});

  const basic = {Authorization: 'Basic ' + Buffer.from(`${ADMIN_USER}:${adminPassword}`).toString('base64')};
  let apiToken = saved?.managed && saved.url === url ? saved.apiToken : null;
  if (apiToken) {
    const check = await fetchImpl(url + '/whoAmI/api/json', {headers: {Authorization: 'Basic ' + Buffer.from(`${ADMIN_USER}:${apiToken}`).toString('base64')}}).catch(() => null);
    if (!check?.ok || !(await check.json()).authenticated) apiToken = null;
  }
  if (!apiToken) ({apiToken} = await mintApiToken(url, {fetchImpl, headers: basic, tokenName: tokenNameForThisComputer()}));
  return {url, username: ADMIN_USER, apiToken, managed: true, adminPassword, agentUrl: AGENT_URL};
}

/** Is a user-owned Jenkins listening on one of the usual local ports? Returns its base URL or null. */
async function findLocalJenkins({fetchImpl = fetch, ports = [8080, 8081, 8090]} = {}) {
  for (const port of ports) {
    const url = `http://localhost:${port}`;
    try {
      const response = await fetchImpl(url + '/login', {redirect: 'manual', signal: AbortSignal.timeout(2500)});
      if (response.headers.get('x-jenkins')) return url;
    } catch { /* Nothing there. */ }
  }
  return null;
}

/** True when a Jenkins answers at `url` (any response with the X-Jenkins header, or a non-5xx page). */
async function jenkinsAnswers(url, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(url.replace(/\/$/, '') + '/login', {redirect: 'manual', signal: AbortSignal.timeout(5000)});
    return Boolean(response.headers.get('x-jenkins')) || response.status < 500;
  } catch { return false; }
}

/**
 * Brings Bankai's own Jenkins back after Docker or the computer restarted: starts Docker Desktop (never installs it here)
 * and the controller container, then waits for Jenkins. The volume keeps jobs, agents and credentials.
 */
async function ensureManagedControllerRunning({docker, url, ensureDocker, fetchImpl = fetch, sleep = defaultSleep, progress = () => {}}) {
  if (await jenkinsAnswers(url, fetchImpl)) return {restarted: false};
  progress('Starting Bankai Jenkins…');
  const status = await ensureDocker({progress, install: async () => { throw new Error('Docker Desktop is not installed. Click Connect Jenkins on the Jenkins page to install it.'); }});
  if (!status.ready) throw new Error('Restart your computer to finish installing Docker. Bankai Jenkins starts after that.');
  if (!(await existingController(docker))) throw new Error("Bankai's Jenkins container was removed. Click Connect Jenkins on the Jenkins page to set it up again.");
  await docker(['start', CONTAINER]);
  await waitForJenkins(url, {fetchImpl, sleep, docker});
  return {restarted: true};
}

module.exports = {ensureManagedController, ensureManagedControllerRunning, jenkinsAnswers, findLocalJenkins, findFreePort, existingController, CONTAINER, IMAGE, VOLUME, ADMIN_USER, AGENT_URL};
