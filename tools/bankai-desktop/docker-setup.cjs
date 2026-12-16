// Makes Docker Desktop (Linux engine) available: detect it, start it and, on Windows, install it with one elevation
// prompt and switch it to Linux containers. On macOS it is detected and started; installing it is left to the user.
// Every pipeline stage after this runs inside Docker.
const path = require('node:path');

const WINGET_ID = 'Docker.DockerDesktop';
const START_TIMEOUT_MS = 3 * 60_000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function defaultExec(file, args, options = {}) {
  return new Promise((resolve, reject) => require('node:child_process').execFile(file, args, {windowsHide: true, timeout: 120_000, ...options},
    (error, stdout, stderr) => error ? reject(Object.assign(new Error(String(stderr || error.message).slice(0, 500)), {code: error.code})) : resolve(String(stdout))));
}

const MAC_DOCKER_DOWNLOAD = 'https://www.docker.com/products/docker-desktop/';

/**
 * Windows: machine-wide installs live in Program Files; newer per-user installs live in the user's AppData.
 * macOS: the app bundle in /Applications, or ~/Applications for a per-user copy.
 */
function dockerDesktopPaths(env = process.env, platform = process.platform) {
  if (platform === 'darwin') return ['/Applications/Docker.app', ...(env.HOME ? [path.posix.join(env.HOME, 'Applications', 'Docker.app')] : [])];
  const roots = [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter(Boolean);
  const machine = [...new Set(roots)].map(root => path.win32.join(root, 'Docker', 'Docker', 'Docker Desktop.exe'));
  const user = env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'DockerDesktop', 'Docker Desktop.exe')] : [];
  return [...machine, ...user];
}

/**
 * Absolute paths where the docker CLI is installed on macOS. An app opened from Finder gets only the system PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), so a bare `docker` is not found there even when Docker Desktop is running.
 */
function macDockerCliPaths(env = process.env) {
  return [
    ...(env.HOME ? [path.posix.join(env.HOME, '.docker', 'bin', 'docker')] : []),
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
    ...dockerDesktopPaths(env, 'darwin').map(app => path.posix.join(app, 'Contents', 'Resources', 'bin', 'docker')),
  ];
}

/**
 * The docker CLI a fresh install puts in Program Files is not on this process's PATH until Bankai restarts, and a Mac
 * app never sees the shell's PATH, so prefer the absolute path when it exists.
 */
function dockerCli({env = process.env, existsSync = require('node:fs').existsSync, platform = process.platform} = {}) {
  if (platform === 'darwin') return macDockerCliPaths(env).find(file => existsSync(file)) || 'docker';
  if (platform !== 'win32') return 'docker';
  for (const desktop of dockerDesktopPaths(env, 'win32')) {
    const cli = path.win32.join(path.win32.dirname(desktop), 'resources', 'bin', 'docker.exe');
    if (existsSync(cli)) return cli;
  }
  return 'docker';
}

async function exists(file, access) {
  try { await access(file); return true; } catch { return false; }
}

/**
 * ready: the engine answers and runs Linux containers. windows-containers: it answers in Windows-container mode.
 * stopped: Docker Desktop is installed but its engine is not answering. missing: not installed.
 */
async function detectDocker({exec = defaultExec, access = require('node:fs/promises').access, env = process.env, platform = process.platform,
  cli = dockerCli({env, platform})} = {}) {
  try {
    const os = (await exec(cli, ['version', '--format', '{{.Server.Os}}'], {timeout: 20_000})).trim();
    if (os === 'linux') return {state: 'ready'};
    if (os === 'windows') return {state: 'windows-containers'};
  } catch { /* The CLI may be missing, or the engine stopped. */ }
  for (const file of dockerDesktopPaths(env, platform)) if (await exists(file, access)) return {state: 'stopped', desktopPath: file};
  // Installed somewhere Bankai does not know: a working CLI means Docker is there and must never be installed again.
  try { await exec(cli, ['--version'], {timeout: 20_000}); return {state: 'stopped', desktopPath: null}; }
  catch { return {state: 'missing'}; }
}

/** winget is an App Execution Alias in WindowsApps, which a process started without the user's full PATH may not see. */
async function findWinget(exec, env = process.env) {
  const candidates = ['winget', ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'winget.exe')] : [])];
  for (const file of candidates) {
    try { await exec(file, ['--version'], {timeout: 20_000}); return file; } catch { /* try the next */ }
  }
  return null;
}

/** Runs one command elevated (a single UAC prompt) and waits for it. Returns its exit code. */
async function runElevated(exec, file, args) {
  const quote = value => `'${String(value).replace(/'/g, "''")}'`;
  const script = `$p = Start-Process -FilePath ${quote(file)} -ArgumentList @(${args.map(quote).join(',')}) -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
  try {
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {timeout: 45 * 60_000});
    return 0;
  } catch (error) {
    if (/canceled by the user|operation was canceled/i.test(error.message)) throw new Error('Windows did not get permission to install Docker. Click Connect again and choose Yes on the Windows prompt.');
    return typeof error.code === 'number' ? error.code : 1;
  }
}

// Exit codes Windows installers use to say "installed, restart to finish".
const REBOOT_CODES = new Set([3010, 1641]);

/**
 * Installs Docker Desktop with the WSL 2 backend. Prefers winget; falls back to Docker's signed installer, which is
 * checked for Docker Inc's Authenticode signature before it runs. Returns {rebootRequired}.
 */
async function installDocker({exec = defaultExec, download = downloadDockerInstaller, verifySignature = verifyDockerSignature, tempDir = require('node:os').tmpdir(), env = process.env} = {}) {
  let code;
  const winget = await findWinget(exec, env);
  if (winget) {
    // --override passes Docker's own flags so its license is accepted and the first start shows no setup screens.
    code = await runElevated(exec, winget, ['install', '-e', '--id', WINGET_ID, '--accept-package-agreements', '--accept-source-agreements', '--silent',
      '--override', 'install --quiet --accept-license --backend=wsl-2']);
  } else {
    const installer = await download(tempDir);
    await verifySignature(exec, installer);
    try { code = await runElevated(exec, installer, ['install', '--quiet', '--accept-license', '--backend=wsl-2']); }
    finally { await require('node:fs/promises').rm(installer, {force: true}).catch(() => undefined); }
  }
  if (code !== 0 && !REBOOT_CODES.has(code)) throw new Error(`Docker Desktop could not be installed (installer exit code ${code}). Install Docker Desktop from docker.com, then click Connect again.`);
  let rebootRequired = REBOOT_CODES.has(code);
  // Docker Desktop needs WSL 2. A fresh Windows install may not have it; installing it usually needs a restart.
  try { await exec('wsl.exe', ['--status'], {timeout: 30_000}); }
  catch {
    const wsl = await runElevated(exec, 'wsl.exe', ['--install', '--no-distribution']);
    if (wsl !== 0 && !REBOOT_CODES.has(wsl)) throw new Error('Windows Subsystem for Linux could not be installed. Turn on virtualization in your BIOS settings, then click Connect again.');
    rebootRequired = true;
  }
  return {rebootRequired};
}

async function downloadDockerInstaller(tempDir, {fetchImpl = fetch, writeFile = require('node:fs/promises').writeFile} = {}) {
  const response = await fetchImpl('https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe', {redirect: 'follow', signal: AbortSignal.timeout(15 * 60_000)});
  const finalUrl = new URL(response.url || 'https://desktop.docker.com/');
  if (!response.ok || finalUrl.protocol !== 'https:' || !/(^|\.)docker\.com$/.test(finalUrl.hostname)) throw new Error('Could not download Docker Desktop. Install it from docker.com, then click Connect again.');
  const file = path.join(tempDir, `bankai-docker-desktop-${Date.now()}.exe`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

async function verifyDockerSignature(exec, file) {
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`;
  const [status, subject = ''] = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).trim().split('|');
  if (status !== 'Valid' || !/O=Docker Inc/i.test(subject)) throw new Error('The downloaded Docker Desktop installer is not signed by Docker Inc, so Bankai did not run it.');
}

/** Starts Docker Desktop and waits for a Linux engine. Switches a Windows-container engine to Linux. */
async function startDocker({exec = defaultExec, spawn = defaultSpawn, sleep = defaultSleep, timeoutMs = START_TIMEOUT_MS, detect = detectDocker,
  env = process.env, platform = process.platform} = {}) {
  let status = await detect({exec, env, platform});
  if (status.state === 'ready') return status;
  if (status.state === 'missing') throw new Error('Docker Desktop is not installed.');
  if (status.state === 'stopped' && platform === 'darwin') {
    // An .app bundle is a folder: Launch Services starts it. -g keeps Docker from taking focus from Bankai.
    await exec('/usr/bin/open', ['-g', '-a', status.desktopPath || 'Docker'], {timeout: 60_000}).catch(() => undefined);
  } else if (status.state === 'stopped') {
    // Docker Desktop 4.37+ can start itself from its CLI; used when the app's location is unknown.
    if (status.desktopPath) spawn(status.desktopPath);
    else await exec(dockerCli({env}), ['desktop', 'start', '--detach'], {timeout: 60_000}).catch(() => undefined);
  }
  if (status.state === 'windows-containers') {
    const fsSync = require('node:fs');
    const clis = dockerDesktopPaths(env, 'win32').map(file => path.win32.join(path.win32.dirname(file), 'DockerCli.exe'));
    const cli = clis.find(file => fsSync.existsSync(file)) || clis[0];
    await exec(cli, ['-SwitchLinuxEngine'], {timeout: 120_000}).catch(() => undefined);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(3000);
    status = await detect({exec, env, platform});
    if (status.state === 'ready') return status;
  }
  throw new Error(status.state === 'windows-containers'
    ? 'Docker is running Windows containers. Right-click the Docker icon in the taskbar, choose "Switch to Linux containers", then click Connect again.'
    : 'Docker Desktop did not start within 3 minutes. Open Docker Desktop, accept its terms if it asks, then click Connect again.');
}

function defaultSpawn(file) {
  require('node:child_process').spawn(file, [], {detached: true, stdio: 'ignore', windowsHide: false}).unref();
}

/**
 * The whole readiness step: ready -> nothing; stopped -> start; missing -> install, then start or ask for a restart.
 * `progress` receives short status lines for the UI.
 */
async function ensureDocker({progress = () => {}, platform = process.platform, ...deps} = {}) {
  const detect = deps.detect || detectDocker;
  let status = await detect({platform, ...deps});
  if (status.state === 'ready') return {ready: true};
  if (platform === 'darwin' && status.state === 'missing') {
    throw new Error(`Docker Desktop is not installed. Download Docker Desktop for Mac from ${MAC_DOCKER_DOWNLOAD}, open it once, then click Connect again.`);
  }
  if (platform !== 'win32' && status.state === 'missing') throw new Error('Install Docker, start it, then click Connect again.');
  if (status.state === 'missing') {
    progress('Installing Docker Desktop. Windows will ask for permission once; this takes about 5 minutes.');
    const {rebootRequired} = await (deps.install || installDocker)(deps);
    if (rebootRequired) return {ready: false, rebootRequired: true};
  }
  progress('Starting Docker…');
  await (deps.start || startDocker)({platform, ...deps});
  return {ready: true};
}

module.exports = {dockerCli, macDockerCliPaths, detectDocker, installDocker, startDocker, ensureDocker, verifyDockerSignature, dockerDesktopPaths, REBOOT_CODES};
