const test = require('node:test');
const assert = require('node:assert/strict');
const {detectDocker, installDocker, startDocker, ensureDocker, verifyDockerSignature, dockerCli} = require('./docker-setup.cjs');

const env = {ProgramFiles: 'C:\\Program Files'};
const desktop = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
const noFile = async () => { throw new Error('ENOENT'); };

test('detects a ready Linux engine, Windows containers, a stopped install and a missing one', async () => {
  assert.equal((await detectDocker({exec: async () => 'linux\n', access: noFile, env, platform: 'win32', cli: 'docker'})).state, 'ready');
  assert.equal((await detectDocker({exec: async () => 'windows', access: noFile, env, platform: 'win32', cli: 'docker'})).state, 'windows-containers');
  const down = async () => { throw new Error('cannot connect'); };
  assert.deepEqual(await detectDocker({exec: down, access: async file => { if (file !== desktop) throw new Error(); }, env, platform: 'win32', cli: 'docker'}),
    {state: 'stopped', desktopPath: desktop});
  assert.equal((await detectDocker({exec: down, access: noFile, env, platform: 'win32', cli: 'docker'})).state, 'missing');
});

test('prefers the installed CLI over PATH, which a fresh install has not updated yet', () => {
  const cli = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
  assert.equal(dockerCli({env, platform: 'win32', existsSync: file => file === cli}), cli);
  assert.equal(dockerCli({env, platform: 'win32', existsSync: () => false}), 'docker');
  assert.equal(dockerCli({env, platform: 'linux', existsSync: () => true}), 'docker');
});

test('installs with winget in one elevated step and accepts Docker license flags', async () => {
  const calls = [];
  const exec = async (file, args) => { calls.push([file, ...args]); return ''; };
  assert.deepEqual(await installDocker({exec}), {rebootRequired: false});
  const elevated = calls.filter(call => call[0] === 'powershell.exe');
  assert.equal(elevated.length, 1, 'one UAC prompt when WSL is already present');
  const script = elevated[0].at(-1);
  assert.match(script, /-Verb RunAs/);
  assert.match(script, /'Docker\.DockerDesktop'/);
  assert.match(script, /--accept-license/);
});

test('a missing WSL is installed too and asks for a restart', async () => {
  const exec = async (file, args) => {
    if (file === 'wsl.exe') throw new Error('not installed');
    return '';
  };
  assert.deepEqual(await installDocker({exec}), {rebootRequired: true});
});

test('installer exit 3010 means installed, restart to finish', async () => {
  const exec = async (file, args) => {
    if (file === 'powershell.exe' && args.at(-1).includes('Docker.DockerDesktop')) throw Object.assign(new Error('exit'), {code: 3010});
    return '';
  };
  assert.deepEqual(await installDocker({exec}), {rebootRequired: true});
});

test('declining the Windows prompt explains how to continue', async () => {
  const exec = async (file, args) => {
    if (file === 'powershell.exe') throw new Error('This command cannot be run due to the error: The operation was canceled by the user.');
    return '';
  };
  await assert.rejects(installDocker({exec}), /choose Yes on the Windows prompt/);
});

test('without winget, the downloaded installer must be signed by Docker Inc before it runs', async () => {
  const ran = [];
  const exec = async (file, args) => {
    if (file === 'winget') throw new Error('not found');
    if (args.at(-1).includes('Get-AuthenticodeSignature')) return 'Valid|CN=Docker Inc, O=Docker Inc, L=Palo Alto';
    ran.push(args.at(-1));
    return '';
  };
  await installDocker({exec, env: {}, download: async () => 'C:\\tmp\\docker.exe'});
  assert.ok(ran.some(script => script.includes("'C:\\tmp\\docker.exe'") && script.includes('--backend=wsl-2')));
  await assert.rejects(verifyDockerSignature(async () => 'Valid|CN=Someone Else', 'x.exe'), /not signed by Docker Inc/);
  await assert.rejects(verifyDockerSignature(async () => 'HashMismatch|CN=Docker Inc, O=Docker Inc', 'x.exe'), /not signed/);
});

test('starts a stopped Docker Desktop and waits for the engine', async () => {
  const states = [{state: 'stopped', desktopPath: desktop}, {state: 'stopped', desktopPath: desktop}, {state: 'ready'}];
  const spawned = [];
  const status = await startDocker({detect: async () => states.shift(), spawn: file => spawned.push(file), sleep: async () => {}, env, platform: 'win32'});
  assert.equal(status.state, 'ready');
  assert.deepEqual(spawned, [desktop]);
});

test('switches a Windows-container engine to Linux', async () => {
  const states = [{state: 'windows-containers'}, {state: 'ready'}];
  const calls = [];
  await startDocker({detect: async () => states.shift(), exec: async (file, args) => { calls.push([file, ...args]); return ''; }, sleep: async () => {}, env, platform: 'win32'});
  assert.ok(calls.some(call => call[0].endsWith('DockerCli.exe') && call[1] === '-SwitchLinuxEngine'));
});

test('ensureDocker reports a needed restart instead of trying to start', async () => {
  const lines = [];
  const result = await ensureDocker({platform: 'win32', progress: line => lines.push(line), detect: async () => ({state: 'missing'}),
    install: async () => ({rebootRequired: true}), start: async () => { throw new Error('must not start'); }});
  assert.deepEqual(result, {ready: false, rebootRequired: true});
  assert.match(lines[0], /permission once/);
});

test('finds a per-user Docker Desktop install and its CLI', async () => {
  const userEnv = {ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local'};
  const perUser = 'C:\\Users\\a\\AppData\\Local\\Programs\\DockerDesktop\\Docker Desktop.exe';
  const down = async () => { throw new Error('cannot connect'); };
  assert.deepEqual(await detectDocker({exec: down, access: async file => { if (file !== perUser) throw new Error(); }, env: userEnv, platform: 'win32', cli: 'docker'}),
    {state: 'stopped', desktopPath: perUser});
  const cli = 'C:\\Users\\a\\AppData\\Local\\Programs\\DockerDesktop\\resources\\bin\\docker.exe';
  assert.equal(dockerCli({env: userEnv, platform: 'win32', existsSync: file => file === cli}), cli);
});

test('a working docker CLI is never treated as missing, even in an unknown location', async () => {
  const exec = async (file, args) => { if (args[0] === 'version') throw new Error('engine stopped'); return 'Docker version 29.6.1'; };
  assert.deepEqual(await detectDocker({exec, access: noFile, env, platform: 'win32', cli: 'docker'}), {state: 'stopped', desktopPath: null});
});

test('uses winget from WindowsApps when it is not on PATH', async () => {
  const calls = [];
  const alias = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'winget') throw new Error('not found');
    return '';
  };
  await installDocker({exec, env: {LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local'}, download: async () => { throw new Error('must not download'); }});
  assert.ok(calls.some(call => call[0] === 'powershell.exe' && call.at(-1).includes(alias.replace(/'/g, "''"))));
});

test('a stopped Docker with an unknown location is started from its CLI', async () => {
  const states = [{state: 'stopped', desktopPath: null}, {state: 'ready'}];
  const calls = [];
  await startDocker({detect: async () => states.shift(), exec: async (file, args) => { calls.push(args.join(' ')); return ''; }, sleep: async () => {}, env, platform: 'win32'});
  assert.ok(calls.includes('desktop start --detach'));
});

test('on macOS finds the docker CLI outside the system PATH a Finder-launched app gets', () => {
  const macEnv = {HOME: '/Users/a'};
  assert.equal(dockerCli({env: macEnv, platform: 'darwin', existsSync: file => file === '/Users/a/.docker/bin/docker'}), '/Users/a/.docker/bin/docker');
  assert.equal(dockerCli({env: macEnv, platform: 'darwin', existsSync: file => file === '/opt/homebrew/bin/docker'}), '/opt/homebrew/bin/docker');
  const bundled = '/Applications/Docker.app/Contents/Resources/bin/docker';
  assert.equal(dockerCli({env: macEnv, platform: 'darwin', existsSync: file => file === bundled}), bundled);
  assert.equal(dockerCli({env: macEnv, platform: 'darwin', existsSync: () => false}), 'docker');
});

test('on macOS a stopped Docker.app is detected and opened in the background', async () => {
  const down = async () => { throw new Error('cannot connect'); };
  const perUser = '/Users/a/Applications/Docker.app';
  assert.deepEqual(await detectDocker({exec: down, access: async file => { if (file !== perUser) throw new Error(); }, env: {HOME: '/Users/a'}, platform: 'darwin', cli: 'docker'}),
    {state: 'stopped', desktopPath: perUser});

  const states = [{state: 'stopped', desktopPath: '/Applications/Docker.app'}, {state: 'ready'}];
  const calls = [];
  await startDocker({detect: async () => states.shift(), exec: async (file, args) => { calls.push([file, ...args]); return ''; },
    spawn: () => { throw new Error('must not spawn an .app'); }, sleep: async () => {}, platform: 'darwin'});
  assert.deepEqual(calls, [['/usr/bin/open', '-g', '-a', '/Applications/Docker.app']]);
});

test('on macOS a missing Docker points to the Mac download instead of installing', async () => {
  await assert.rejects(ensureDocker({platform: 'darwin', detect: async () => ({state: 'missing'}), install: async () => { throw new Error('must not install'); }}),
    /Docker Desktop for Mac from https:\/\/www\.docker\.com/);
});

test('ensureDocker passes the platform on to detection and start', async () => {
  const seen = [];
  await ensureDocker({platform: 'darwin', detect: async ({platform}) => { seen.push(platform); return {state: 'stopped'}; },
    start: async ({platform}) => { seen.push(platform); }});
  assert.deepEqual(seen, ['darwin', 'darwin']);
});
