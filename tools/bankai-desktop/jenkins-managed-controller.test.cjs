const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const {ensureManagedController, ensureManagedControllerRunning, findFreePort, findLocalJenkins} = require('./jenkins-managed-controller.cjs');

const token = '11' + 'b'.repeat(32);

function jenkins({tokenValid = true} = {}) {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({url, ...options});
    const {pathname} = new URL(url);
    if (pathname === '/login') return new Response('ok', {headers: {'X-Jenkins': '2.580.3'}});
    if (pathname === '/whoAmI/api/json') {
      const auth = Buffer.from(String(options.headers?.Authorization || '').replace('Basic ', ''), 'base64').toString();
      const ok = auth.endsWith(':' + token) ? tokenValid : !auth.endsWith(':' + token);
      return Response.json({authenticated: ok, name: ok ? 'bankai-admin' : 'anonymous'});
    }
    if (pathname === '/crumbIssuer/api/json') return Response.json({crumbRequestField: 'Jenkins-Crumb', crumb: 'c'});
    if (pathname.endsWith('/generateNewToken')) return Response.json({data: {tokenValue: token}});
    throw new Error('unexpected ' + url);
  };
  return {requests, fetchImpl};
}

// `removalPolls`: how many times a removed container is still listed before Docker frees its name.
function fakeDocker({existing = null, imageChanges = true, removalPolls = 0} = {}) {
  const calls = [];
  let removing = null;
  let image = 0;
  const docker = async args => {
    calls.push(args);
    if (args[0] === 'rm') removing = removalPolls;
    if (args[0] === 'ps' && removing !== null && removing-- <= 0) { existing = null; removing = null; }
    if (args[0] === 'run' && existing) throw new Error('Conflict. The container name "/bankai-jenkins" is already in use by container "abc123".');
    if (args[0] === 'ps') return existing ? 'abc123\n' : '';
    if (args[0] === 'port') return existing?.port ? `127.0.0.1:${existing.port}\n` : '';
    if (args[0] === 'inspect' && args[2].includes('Labels')) return existing?.inputs ?? '';
    if (args[0] === 'run') existing = {port: Number(args[args.indexOf('-p') + 1].split(':')[1]), inputs: args[args.indexOf('--label') + 1].split('=')[1]};
    if (args[0] === 'image') return 'sha256:' + image;
    if (args[0] === 'build' && imageChanges) image += 1;
    return '';
  };
  return {calls, docker};
}

async function resources() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bankai-mc-'));
  await fs.mkdir(path.join(dir, 'managed-controller'));
  await fs.writeFile(path.join(dir, 'managed-controller', 'Dockerfile'), 'FROM x');
  await fs.writeFile(path.join(dir, 'managed-controller', 'casc.yaml'), 'jenkins: {}');
  return {resourcesDir: dir, contextDir: path.join(dir, 'context'), getPlugin: async () => Buffer.from('PK')};
}

const noWait = {sleep: async () => {}, isFree: async port => port !== 8085};

test('creates a controller on the first free loopback port and mints its own token', async () => {
  const {calls, docker} = fakeDocker();
  const {fetchImpl} = jenkins();
  const result = await ensureManagedController({docker, fetchImpl, ...noWait, ...await resources(), password: () => 'pw'});
  assert.deepEqual(result, {url: 'http://localhost:8086', username: 'bankai-admin', apiToken: token, managed: true, adminPassword: 'pw', agentUrl: 'http://bankai-jenkins:8080'});
  const run = calls.find(call => call[0] === 'run');
  assert.ok(run.includes('127.0.0.1:8086:8080'), 'published on loopback only');
  assert.ok(run.includes('BANKAI_ADMIN_PASSWORD=pw') && run.includes('BANKAI_JENKINS_URL=http://localhost:8086/'));
  assert.ok(run.includes('bankai-ci'));
});

test('reuses a running controller, its port and a still-valid token', async () => {
  const {calls, docker} = fakeDocker();
  const {requests, fetchImpl} = jenkins();
  const dirs = await resources();
  const first = await ensureManagedController({docker, fetchImpl, ...noWait, ...dirs});
  calls.length = 0; requests.length = 0;
  const result = await ensureManagedController({docker, fetchImpl, ...noWait, ...dirs, saved: first});
  assert.equal(result.url, first.url);
  assert.equal(result.apiToken, first.apiToken);
  assert.equal(calls.some(call => call[0] === 'run' || call[0] === 'build'), false, 'not rebuilt or recreated');
  assert.equal(requests.some(request => request.url.endsWith('/generateNewToken')), false);
});

test('a Desktop update that changes the controller inputs rebuilds and recreates it on the same port', async () => {
  const {calls, docker} = fakeDocker();
  const {fetchImpl} = jenkins();
  const dirs = await resources();
  const first = await ensureManagedController({docker, fetchImpl, ...noWait, ...dirs});
  await fs.writeFile(path.join(dirs.resourcesDir, 'managed-controller', 'casc.yaml'), 'jenkins: {systemMessage: v2}');
  calls.length = 0;
  const second = await ensureManagedController({docker, fetchImpl, ...noWait, ...dirs, saved: first});
  assert.ok(calls.some(call => call[0] === 'build') && calls.some(call => call[0] === 'run'));
  assert.equal(second.url, first.url);
});

test('a controller Bankai has no password for gets a new password and keeps its data', async () => {
  const {calls, docker} = fakeDocker({existing: {port: 8090}});
  const {fetchImpl} = jenkins();
  await ensureManagedController({docker, fetchImpl, ...noWait, ...await resources(), password: () => 'new'});
  assert.equal(calls.some(call => call[0] === 'volume'), false, 'jobs, history and credentials are never deleted');
  const run = calls.find(call => call[0] === 'run');
  assert.ok(run.includes('BANKAI_ADMIN_PASSWORD=new'));
  assert.ok(run.includes('bankai-jenkins-home:/var/jenkins_home') && run.includes('127.0.0.1:8090:8080'), 'same volume and port');
  assert.ok(calls.findIndex(call => call[0] === 'build') < calls.findIndex(call => call[0] === 'rm'), 'the old Jenkins runs until its replacement is built');
});

test('port search skips busy ports and gives up with a clear message', async () => {
  assert.equal(await findFreePort({isFree: async port => port === 8087}), 8087);
  await assert.rejects(findFreePort({isFree: async () => false, attempts: 3}), /No free local port between 8085 and 8087/);
});

test('finds a user-owned Jenkins by its X-Jenkins header', async () => {
  const fetchImpl = async url => url.includes(':8081') ? new Response('', {headers: {'X-Jenkins': '2.5'}}) : new Response('', {status: 404});
  assert.equal(await findLocalJenkins({fetchImpl}), 'http://localhost:8081');
  assert.equal(await findLocalJenkins({fetchImpl: async () => { throw new Error('refused'); }}), null);
});

test('a controller stuck in a restart loop fails fast with its boot error', async () => {
  const {docker: base} = fakeDocker();
  const docker = async args => {
    if (args[0] === 'inspect') return '3\n';
    if (args[0] === 'logs') return 'INFO starting\nSEVERE Failed ConfigurationAsCode.init\nio.jenkins.plugins.casc.UnknownAttributesException: bad key\n';
    return base(args);
  };
  const fetchImpl = async () => { throw new Error('connection refused'); };
  await assert.rejects(ensureManagedController({docker, fetchImpl, ...noWait, ...await resources(), password: () => 'pw'}),
    /failed to start: io\.jenkins\.plugins\.casc\.UnknownAttributesException: bad key/);
});

test('a stopped Bankai Jenkins is brought back: Docker started, container started, Jenkins awaited', async () => {
  const calls = [];
  let up = false;
  const docker = async args => { calls.push(args.join(' ')); if (args[0] === 'ps') return 'abc\n'; if (args[0] === 'start') up = true; return ''; };
  const fetchImpl = async () => { if (!up) throw new Error('refused'); return new Response('', {status: 200, headers: {'x-jenkins': '2.580.3'}}); };
  let dockerStarted = false;
  const result = await ensureManagedControllerRunning({docker, url: 'http://localhost:8085', fetchImpl, sleep: async () => {},
    ensureDocker: async () => { dockerStarted = true; return {ready: true}; }});
  assert.deepEqual(result, {restarted: true});
  assert.ok(dockerStarted);
  assert.ok(calls.includes('start bankai-jenkins'));
});

test('a running Bankai Jenkins is left alone', async () => {
  const fetchImpl = async () => new Response('', {status: 200, headers: {'x-jenkins': '2.580.3'}});
  const result = await ensureManagedControllerRunning({docker: async () => { throw new Error('no docker calls'); }, url: 'http://localhost:8085', fetchImpl,
    ensureDocker: async () => { throw new Error('no docker start'); }});
  assert.deepEqual(result, {restarted: false});
});

test('recovery never installs Docker and says what to do when the container is gone', async () => {
  const fetchImpl = async () => { throw new Error('refused'); };
  let installAttempted = false;
  await assert.rejects(ensureManagedControllerRunning({docker: async () => '', url: 'http://localhost:8085', fetchImpl,
    ensureDocker: async ({install}) => { await install().catch(error => { installAttempted = error.message; }); return {ready: true}; }}), /container was removed/);
  assert.match(installAttempted, /Click Connect Jenkins/);
});

test('recreating the controller waits until Docker has freed its name and keeps the volume', async () => {
  const {calls, docker} = fakeDocker({existing: {port: 8090}, removalPolls: 5});
  const {fetchImpl} = jenkins();
  const lines = [];
  await ensureManagedController({docker, fetchImpl, ...noWait, ...await resources(), password: () => 'new', progress: line => lines.push(line)});
  assert.equal(calls.filter(call => call[0] === 'run').length, 1, 'started once, after the name was free');
  assert.ok(calls.find(call => call[0] === 'run').includes('bankai-jenkins-home:/var/jenkins_home'));
  assert.ok(!calls.some(call => call[0] === 'volume' || (call[0] === 'rm' && call.some(arg => /^(-\w*v\w*|--volumes)$/.test(arg)))), 'no volume is removed');
  assert.match(lines[0], /first time can take 15 minutes or longer/);
  assert.ok(lines.some(line => /Waiting for Docker to remove/.test(line)));
});

test('a controller Docker never finishes removing is reported and not started twice', async () => {
  const {calls, docker} = fakeDocker({existing: {port: 8090}, removalPolls: Infinity});
  const {fetchImpl} = jenkins();
  await assert.rejects(ensureManagedController({docker, fetchImpl, ...noWait, ...await resources(), password: () => 'new'}),
    /not finished removing the old bankai-jenkins container.*Restart Docker Desktop/);
  assert.equal(calls.some(call => call[0] === 'run'), false);
});
