const {test} = require('node:test');
const assert = require('node:assert/strict');
const {restoreMissingLocalAgents, ensureRequiredPlugins, ensureLocalVerificationAgent, ensureLocalCiAgent, imagePlatform, REQUIRED_PLUGINS} = require('./jenkins-provision.cjs');

const local = {url:'http://localhost:8080', username:'admin', apiToken:'t'};
const crumb = () => Response.json({crumbRequestField:'Jenkins-Crumb', crumb:'c1'});
const noWait = {sleep:async () => {}};

function pluginController({installed = [], failInstall = false, restartNeeded = true} = {}) {
  const state = {active:new Set(installed), requested:null, restarted:false, posts:[]};
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (options.method === 'POST') state.posts.push({url, headers:options.headers});
    if (url.includes('pluginManager/api/json')) return Response.json({plugins:[...state.active].map(shortName => ({shortName, active:true}))});
    if (url.endsWith('/pluginManager/installNecessaryPlugins')) {
      state.requested = [...String(options.body).matchAll(/plugin="([a-z0-9-]+)@latest"/g)].map(m => m[1]);
      return new Response('', {status:302});
    }
    if (url.includes('updateCenter/api/json')) return Response.json({restartRequiredForCompletion:restartNeeded,
      jobs:(state.requested || []).map(name => ({name, status:{success:!failInstall, type:failInstall ? 'Failure' : 'Success'}}))});
    if (url.endsWith('/safeRestart')) { state.restarted = true; for (const p of state.requested) state.active.add(p); return new Response('', {status:302}); }
    throw new Error('unexpected ' + url);
  };
  return {state, fetchJenkins};
}

test('installs exactly the missing plugins with a crumb, restarts and waits until active', async () => {
  const {state, fetchJenkins} = pluginController({installed:['cloudbees-folder']});
  const result = await ensureRequiredPlugins(local, fetchJenkins, noWait);
  assert.deepEqual(state.requested.sort(), REQUIRED_PLUGINS.filter(p => p !== 'cloudbees-folder').sort());
  assert.ok(state.restarted);
  assert.ok(state.posts.every(post => post.headers['Jenkins-Crumb'] === 'c1'));
  assert.deepEqual(result.installed.sort(), state.requested.sort());
});

test('does nothing when every required plugin is active', async () => {
  const {state, fetchJenkins} = pluginController({installed:REQUIRED_PLUGINS});
  assert.deepEqual((await ensureRequiredPlugins(local, fetchJenkins, noWait)).installed, []);
  assert.equal(state.posts.length, 0);
});

test('names the plugins and the manual fix when the update center fails', async () => {
  const {fetchJenkins} = pluginController({failInstall:true});
  await assert.rejects(ensureRequiredPlugins(local, fetchJenkins, noWait), e => /github-branch-source/.test(e.message) && /Manage Jenkins/.test(e.message));
});

function agentController({executors = 0, nodeExists = false, label = 'trusted-docker', node = 'bankai-trusted-docker-local',
  config = `<slave><name>${node}</name><nodeProperties/></slave>`} = {}) {
  const state = {created:null, posts:[], config, configWrites:0};
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (options.method === 'POST') state.posts.push({url, headers:options.headers, body:options.body});
    if (url.includes(`/label/${label}/api/json`)) return Response.json({totalExecutors:executors, clouds:[]});
    if (url.includes(`/computer/${node}/api/json`)) return nodeExists || state.created ? Response.json({offline:!state.created}) : new Response('', {status:404});
    if (url.endsWith(`/computer/${node}/config.xml`)) {
      if (options.method === 'POST') { state.config = options.body; state.configWrites++; return new Response(''); }
      return nodeExists || state.created ? new Response(state.config) : new Response('', {status:404});
    }
    if (url.endsWith('/computer/doCreateItem')) { state.created = new URLSearchParams(options.body); return new Response('', {status:302}); }
    if (url.endsWith(`/computer/${node}/jenkins-agent.jnlp`))
      return new Response('<jnlp><application-desc><argument>' + 'f'.repeat(64) + `</argument><argument>${node}</argument></application-desc></jnlp>`);
    throw new Error('unexpected ' + url);
  };
  return {state, fetchJenkins};
}

function fakeDocker({available = true, running = false} = {}) {
  const calls = [];
  const docker = async (args) => {
    calls.push(args);
    if (args[0] === 'version') { if (!available) throw new Error('docker: not found'); return '29.6.1'; }
    if (args[0] === 'ps') return running ? 'bankai-verification-agent' : '';
    return '';
  };
  return {calls, docker};
}

test('provisions a Docker verification agent for a local controller', async () => {
  const {state, fetchJenkins} = agentController();
  const {calls, docker} = fakeDocker();
  const result = await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait});
  assert.equal(result.provisioned, true);
  const form = JSON.parse(state.created.get('json'));
  assert.equal(form.labelString, 'trusted-docker');
  assert.equal(form.mode, 'EXCLUSIVE');
  assert.equal(form.launcher.webSocket, true);
  assert.ok(state.posts.every(post => post.headers['Jenkins-Crumb'] === 'c1'));
  assert.ok(calls.some(c => c[0] === 'build' && c.includes('/ctx')));
  const run = calls.find(c => c[0] === 'run');
  assert.ok(run.includes('/var/run/docker.sock:/var/run/docker.sock'));
  assert.ok(run.includes('BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1'));
  assert.deepEqual(run.slice(run.indexOf('-url'), run.indexOf('-url') + 2), ['-url', 'http://host.docker.internal:8080']);
  assert.ok(run.includes('f'.repeat(64)) && run.includes('-webSocket'));
});

function managedAgents(existing = []) {
  const nodes = new Set(existing), created = [];
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (url.includes('/label/')) return Response.json({totalExecutors:0, clouds:[]});
    if (url.endsWith('/computer/doCreateItem')) { const name = new URLSearchParams(options.body).get('name'); nodes.add(name); created.push(name); return new Response('', {status:302}); }
    const node = url.match(/\/computer\/([^/]+)\//)?.[1];
    if (!nodes.has(node)) return new Response('', {status:404});
    if (url.includes('/api/json')) return Response.json({offline:!created.includes(node)});
    if (url.endsWith('/config.xml')) return new Response('<slave><nodeProperties/></slave>');
    if (url.endsWith('/jenkins-agent.jnlp')) return new Response('<argument>' + 'a'.repeat(64) + '</argument>');
    throw new Error('unexpected ' + url);
  };
  return {created, fetchJenkins};
}
const contexts = {verificationContext:'/ctx/agent', ciContext:'/ctx'};

test('a recreated Jenkins gets both agents back with new secrets', async () => {
  const {created, fetchJenkins} = managedAgents();
  const {calls, docker} = fakeDocker();
  const managed = {...local, managed:true, agentUrl:'http://bankai-jenkins:8080'};
  assert.deepEqual(await restoreMissingLocalAgents(managed, fetchJenkins, {docker, ...contexts, ...noWait}), {restored:2, problems:[]});
  assert.deepEqual(created, ['bankai-trusted-docker-local', 'bankai-pr-container-local']);
  const runs = calls.filter(call => call[0] === 'run' && call.includes('-secret'));
  assert.equal(runs.length, 2);
  assert.ok(runs.every(run => run.includes('a'.repeat(64)) && run.includes('http://bankai-jenkins:8080')));
});

test('agents Jenkins still knows are left alone while they reconnect, and problems are reported', async () => {
  const known = managedAgents(['bankai-trusted-docker-local', 'bankai-pr-container-local']);
  const {calls, docker} = fakeDocker();
  assert.deepEqual(await restoreMissingLocalAgents(local, known.fetchJenkins, {docker, ...contexts, ...noWait}), {restored:0, problems:[]});
  assert.equal(calls.length, 0);
  const lost = await restoreMissingLocalAgents(local, managedAgents().fetchJenkins, {docker:fakeDocker({available:false}).docker, ...contexts, ...noWait});
  assert.equal(lost.restored, 0);
  assert.match(lost.problems[0], /Start Docker/);
});

test('leaves existing trusted-docker capacity alone', async () => {
  const {state, fetchJenkins} = agentController({executors:1});
  const {calls, docker} = fakeDocker();
  assert.equal((await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait})).provisioned, false);
  assert.equal(state.posts.length + calls.length, 0);
});

test('never attaches this machine to a remote controller', async () => {
  const {state, fetchJenkins} = agentController();
  const {calls, docker} = fakeDocker();
  const result = await ensureLocalVerificationAgent({...local, url:'https://jenkins.corp.example'}, fetchJenkins, {docker, buildContext:'/ctx', ...noWait});
  assert.equal(result.provisioned, false);
  assert.match(result.reason, /remote/i);
  assert.equal(state.posts.length + calls.length, 0);
});

test('reports a missing Docker engine instead of failing connect', async () => {
  const {fetchJenkins} = agentController();
  const {docker} = fakeDocker({available:false});
  const result = await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait});
  assert.equal(result.provisioned, false);
  assert.match(result.reason, /Docker/);
});

test('waits for every requested plugin to finish before checking or restarting', async () => {
  const polls = [
    [{name:'github-branch-source', status:{type:'Downloading'}}],
    [{name:'github-branch-source', status:{type:'Success'}}],
    [{name:'github-branch-source', status:{type:'Success'}}, {name:'workflow-multibranch', status:{type:'Success'}},
      {name:'pipeline-model-definition', status:{type:'Success'}}, {name:'cloudbees-folder', status:{type:'Success'}}, {name:null}],
  ];
  let poll = 0, restarted = false;
  const active = new Set();
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (url.includes('pluginManager/api/json')) return Response.json({plugins:[...active].map(shortName => ({shortName, active:true}))});
    if (url.endsWith('/installNecessaryPlugins')) return new Response('', {status:302});
    if (url.includes('updateCenter/api/json')) {
      const jobs = polls[Math.min(poll++, polls.length - 1)];
      if (poll >= polls.length) REQUIRED_PLUGINS.forEach(p => active.add(p)); // loaded dynamically once all finished
      return Response.json({restartRequiredForCompletion:false, jobs});
    }
    if (url.endsWith('/safeRestart')) { restarted = true; return new Response('', {status:302}); }
    throw new Error('unexpected ' + url);
  };
  const result = await ensureRequiredPlugins(local, fetchJenkins, noWait);
  assert.equal(restarted, false, 'a dynamically loaded install needs no restart');
  assert.equal(result.restarted, false);
  assert.ok(poll >= 3);
});

test('sets the Jenkins URL to the connected address when a fresh controller has none', async () => {
  const {ensureRootUrl} = require('./jenkins-provision.cjs');
  let configured = null, posts = [];
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (url.includes('/api/json?tree=url')) return Response.json({url:configured});
    if (url.endsWith('/setupWizard/configureInstance')) {
      posts.push(options.headers['Jenkins-Crumb']);
      configured = new URLSearchParams(options.body).get('rootUrl');
      return Response.json({status:'ok'});
    }
    throw new Error('unexpected ' + url);
  };
  assert.deepEqual(await ensureRootUrl(local, fetchJenkins), {configured:true, url:'http://localhost:8080/'});
  assert.deepEqual(posts, ['c1']);
  assert.deepEqual(await ensureRootUrl(local, fetchJenkins), {configured:false, url:'http://localhost:8080/'});
});

test('a retry ignores update-center failures left over from an earlier attempt', async () => {
  const stale = [{id:26, name:'jjwt-api', status:{type:'Failure'}}, {id:88, name:'github-branch-source', status:{type:'Failure'}}];
  let requested = false;
  const active = new Set(REQUIRED_PLUGINS.filter(p => p !== 'github-branch-source'));
  const fetchJenkins = async (_c, url) => {
    if (url.endsWith('/crumbIssuer/api/json')) return crumb();
    if (url.includes('pluginManager/api/json')) return Response.json({plugins:[...active].map(shortName => ({shortName, active:true}))});
    if (url.endsWith('/installNecessaryPlugins')) { requested = true; return new Response('', {status:302}); }
    if (url.includes('updateCenter/api/json')) {
      if (!requested) return Response.json({restartRequiredForCompletion:false, jobs:stale});
      active.add('github-branch-source');
      return Response.json({restartRequiredForCompletion:false, jobs:[...stale, {id:6396, name:'jjwt-api', status:{type:'Success'}},
        {id:6398, name:'github-branch-source', status:{type:'Success'}}]});
    }
    throw new Error('unexpected ' + url);
  };
  assert.deepEqual(await ensureRequiredPlugins(local, fetchJenkins, noWait), {installed:['github-branch-source'], restarted:false});
});

test('puts the verification agent on the CI network and trusts only the local registry', async () => {
  const {fetchJenkins} = agentController();
  const {calls, docker} = fakeDocker();
  await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait});
  assert.ok(calls.some(c => c.join(' ') === 'network create bankai-ci'));
  assert.ok(calls.find(c => c[0] === 'build').includes('BANKAI_INSECURE_REGISTRY=bankai-registry:5000'));
  const run = calls.find(c => c[0] === 'run');
  assert.deepEqual(run.slice(run.indexOf('--network'), run.indexOf('--network') + 2), ['--network', 'bankai-ci']);
});

test('provisions an unprivileged pr-container CI agent and a local registry for a local controller', async () => {
  const {state, fetchJenkins} = agentController({label:'pr-container', node:'bankai-pr-container-local'});
  const {calls, docker} = fakeDocker();
  const result = await ensureLocalCiAgent(local, fetchJenkins, {docker, buildContext:'/jenkins', ...noWait});
  assert.equal(result.provisioned, true);
  const form = JSON.parse(state.created.get('json'));
  assert.equal(form.labelString, 'pr-container');
  assert.equal(form.mode, 'EXCLUSIVE');
  assert.ok(state.posts.every(post => post.headers['Jenkins-Crumb'] === 'c1'));
  const registry = calls.find(c => c[0] === 'run' && c.includes('bankai-registry'));
  assert.ok(registry && registry.includes('bankai-ci') && registry.includes('registry:2.8.3'));
  assert.ok(!registry.some(arg => /^\d+:5000$|:5000:5000$/.test(arg)), 'the registry is not published on the host');
  const build = calls.find(c => c[0] === 'build');
  assert.ok(build.includes('/jenkins') && build.includes('BANKAI_IMAGE_REGISTRY=bankai-registry:5000'));
  assert.equal(build[build.indexOf('-f') + 1].replace(/\\/g, '/'), '/jenkins/ci-agent/Dockerfile');
  const run = calls.find(c => c[0] === 'run' && c.includes('bankai-ci-agent:local'));
  assert.ok(run.includes('seccomp=unconfined'));
  assert.ok(!run.some(arg => /docker\.sock|privileged|cap-add/.test(arg)), 'untrusted PR code gets no Docker socket or privileges');
  assert.deepEqual(run.slice(run.indexOf('--network'), run.indexOf('--network') + 2), ['--network', 'bankai-ci']);
  assert.deepEqual(run.slice(run.indexOf('-url'), run.indexOf('-url') + 2), ['-url', 'http://host.docker.internal:8080']);
  assert.ok(calls.some(c => c.join(' ') === 'network connect bankai-ci bankai-verification-agent'));
});

test('the CI agent is never provisioned for a remote controller or when capacity exists', async () => {
  for (const [creds, options] of [[{...local, url:'https://jenkins.corp.example'}, {}], [local, {executors:2}]]) {
    const {state, fetchJenkins} = agentController({label:'pr-container', node:'bankai-pr-container-local', ...options});
    const {calls, docker} = fakeDocker();
    assert.equal((await ensureLocalCiAgent(creds, fetchJenkins, {docker, buildContext:'/jenkins', ...noWait})).provisioned, false);
    assert.equal(state.posts.length + calls.length, 0);
  }
});

test('PR images build for this computer by default, or for the CPU BANKAI_IMAGE_PLATFORM names', async () => {
  for (const [env, expected] of [[{}, 'BANKAI_IMAGE_PLATFORM='], [{BANKAI_IMAGE_PLATFORM: 'linux/amd64'}, 'BANKAI_IMAGE_PLATFORM=linux/amd64']]) {
    const {fetchJenkins} = agentController({label:'pr-container', node:'bankai-pr-container-local'});
    const {calls, docker} = fakeDocker();
    await ensureLocalCiAgent(local, fetchJenkins, {docker, buildContext:'/jenkins', env, ...noWait});
    assert.ok(calls.find(c => c[0] === 'build').includes(expected));
  }
  assert.throws(() => imagePlatform({BANKAI_IMAGE_PLATFORM: 'windows/amd64'}), /linux\/amd64 or linux\/arm64/);
});

const gitOnPath = /<hudson\.tools\.ToolLocationNodeProperty>.*<type>hudson\.plugins\.git\.GitTool\$DescriptorImpl<\/type><name>Default<\/name><home>git<\/home>/s;

test('points a new Linux agent at git on its PATH, not the Windows controller git.exe', async () => {
  const {state, fetchJenkins} = agentController({label:'pr-container', node:'bankai-pr-container-local'});
  await ensureLocalCiAgent(local, fetchJenkins, {docker:fakeDocker().docker, buildContext:'/jenkins', ...noWait});
  assert.match(state.config, gitOnPath);
  assert.match(state.config, /^<slave><name>bankai-pr-container-local<\/name>/);
});

test('repairs the git location of an existing Bankai agent without re-provisioning it', async () => {
  const {state, fetchJenkins} = agentController({executors:1, nodeExists:true});
  const {calls, docker} = fakeDocker();
  assert.equal((await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait})).provisioned, false);
  assert.match(state.config, gitOnPath);
  assert.equal(calls.length, 0);
  assert.ok(state.posts.every(post => post.headers['Jenkins-Crumb'] === 'c1'));
  await ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait});
  assert.equal(state.configWrites, 1, 'an agent that already has the location is left alone');
});

test('agents of the Bankai-managed controller connect over the private Docker network', async () => {
  const {fetchJenkins} = agentController();
  const {calls, docker} = fakeDocker();
  const managed = {...local, agentUrl:'http://bankai-jenkins:8080'};
  assert.equal((await ensureLocalVerificationAgent(managed, fetchJenkins, {docker, buildContext:'/ctx', ...noWait})).provisioned, true);
  const run = calls.find(c => c[0] === 'run');
  assert.deepEqual(run.slice(run.indexOf('-url'), run.indexOf('-url') + 2), ['-url', 'http://bankai-jenkins:8080']);
  assert.ok(run.includes('BANKAI_ALLOW_LOCAL_JENKINS_HTTP=1'));
});

test('both agents wait for Docker to free the old container name before starting the replacement', async () => {
  for (const [ensure, options, container] of [[ensureLocalVerificationAgent, {}, 'bankai-verification-agent'],
    [ensureLocalCiAgent, {label:'pr-container', node:'bankai-pr-container-local'}, 'bankai-ci-agent']]) {
    const {fetchJenkins} = agentController(options);
    const {calls, docker:base} = fakeDocker();
    let polls = 0;
    const docker = async args => {
      const output = await base(args);
      if (args[0] === 'ps' && args.includes(`name=^${container}$`)) return ++polls < 4 ? 'abc123\n' : '';
      if (args[0] === 'run' && args.includes(container) && polls < 4) throw new Error(`Conflict. The container name "/${container}" is already in use`);
      return output;
    };
    const lines = [];
    assert.equal((await ensure(local, fetchJenkins, {docker, buildContext:'/ctx', progress:line => lines.push(line), ...noWait})).provisioned, true);
    assert.equal(polls, 4);
    assert.equal(calls.filter(call => call[0] === 'run' && call.includes(container)).length, 1);
    assert.ok(calls.findIndex(call => call[0] === 'build') < calls.findIndex(call => call[0] === 'rm'), 'the old agent runs until its replacement is built');
    assert.match(lines[0], /first build can take 15 minutes or longer/);
  }
});

test('an agent container Docker never finishes removing stops setup with a clear error', async () => {
  const {fetchJenkins} = agentController();
  const {calls, docker} = fakeDocker({running:true});
  await assert.rejects(ensureLocalVerificationAgent(local, fetchJenkins, {docker, buildContext:'/ctx', ...noWait}),
    /not finished removing the old bankai-verification-agent container.*Restart Docker Desktop/);
  assert.equal(calls.some(call => call[0] === 'run'), false);
});
