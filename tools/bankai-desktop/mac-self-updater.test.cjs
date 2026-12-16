const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {MacSelfUpdater, parseLatestMac, isNewer, appBundlePath, hasDeveloperIdSignature, INSTALL_SCRIPT} = require('./mac-self-updater.cjs');

const ZIP = Buffer.from('bankai 0.2.2 universal zip bytes');
const SHA = crypto.createHash('sha512').update(ZIP).digest('base64');
const LATEST = `version: 0.2.2
files:
  - url: Bankai-0.2.2-mac-universal.zip
    sha512: ${SHA}
    size: ${ZIP.length}
  - url: Bankai-0.2.2-mac-universal.dmg
    sha512: ${SHA}
    size: 999
path: Bankai-0.2.2-mac-universal.zip
sha512: ${SHA}
releaseDate: '2026-12-14T13:00:00.000Z'
`;

function harness({latest = LATEST, zip = ZIP, current = '0.2.1', plist = {CFBundleIdentifier: 'security.bankai.desktop', CFBundleShortVersionString: '0.2.2'},
  writable = true} = {}) {
  const fetched = [];
  const execs = [];
  const spawned = [];
  const written = new Map();
  const app = Object.assign(new EventEmitter(), {getVersion: () => current, quits: 0, quit() { this.quits += 1; }});
  const body = async function* () { yield zip.subarray(0, 10); yield zip.subarray(10); };
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.endsWith('latest-mac.yml')) return {ok: true, status: 200, text: async () => latest};
    return {ok: true, status: 200, body: body()};
  };
  const fsp = {
    rm: async () => {}, mkdir: async () => {},
    writeFile: async (file, data) => { written.set(file, data); },
    open: async (file) => { const chunks = []; return {write: async (chunk) => { chunks.push(chunk); }, close: async () => { written.set(file, Buffer.concat(chunks)); }}; },
    access: async () => { if (!writable) throw new Error('EACCES'); },
  };
  const exec = async (file, args) => {
    execs.push([file, ...args]);
    if (file === '/usr/bin/plutil') return plist[args[1]] + '\n';
    return '';
  };
  const opened = [];
  const updater = new MacSelfUpdater({app, fetchImpl, exec, fsp, spawn: (file, args) => spawned.push([file, ...args]),
    execPath: '/Applications/Bankai.app/Contents/MacOS/Bankai', workDir: '/tmp/bankai-update', openExternal: (url) => opened.push(url)});
  return {app, updater, fetched, execs, spawned, written, opened};
}

test('reads the version and update zip from latest-mac.yml', () => {
  assert.deepEqual(parseLatestMac(LATEST), {version: '0.2.2', zip: {url: 'Bankai-0.2.2-mac-universal.zip', sha512: SHA, size: ZIP.length}});
  assert.throws(() => parseLatestMac('version: 0.2.2\nfiles: []\n'), /no valid Mac update zip/);
  assert.throws(() => parseLatestMac(LATEST.replace('Bankai-0.2.2-mac-universal.zip\n', '../evil.zip\n')), /no valid Mac update zip/);
});

test('compares versions numerically and finds the app bundle', () => {
  assert.ok(isNewer('0.2.10', '0.2.9'));
  assert.ok(!isNewer('0.2.1', '0.2.1'));
  assert.ok(!isNewer('0.1.9', '0.2.0'));
  assert.equal(appBundlePath('/Applications/Bankai.app/Contents/MacOS/Bankai'), '/Applications/Bankai.app');
  assert.throws(() => appBundlePath('/usr/local/bin/bankai'), /not running from an app bundle/);
});

test('downloads, checks and stages a newer version, then announces it', async () => {
  const {updater, fetched, execs} = harness();
  const announced = [];
  updater.on('update-downloaded', (info) => announced.push(info.version));
  const result = await updater.checkForUpdates();
  assert.equal(result.updateInfo.version, '0.2.2');
  assert.equal(fetched[0], 'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/latest-mac.yml');
  assert.equal(fetched[1], 'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/download/bankai-desktop-v0.2.2/Bankai-0.2.2-mac-universal.zip');
  assert.ok(execs.some(([file, flag]) => file === '/usr/bin/ditto' && flag === '-x'));
  assert.deepEqual(announced, ['0.2.2']);
  assert.equal(updater.downloaded.version, '0.2.2');
  assert.equal(updater.downloaded.canSwap, true);
});

test('does nothing when the installed version is current', async () => {
  const {updater, fetched} = harness({current: '0.2.2'});
  await updater.checkForUpdates();
  assert.equal(fetched.length, 1);
  assert.equal(updater.downloaded, null);
});

test('refuses a download whose checksum, size or contents do not match', async () => {
  await assert.rejects(harness({zip: Buffer.from('tampered bytes, same length as before!!').subarray(0, ZIP.length)}).updater.checkForUpdates(), /does not match its checksum/);
  await assert.rejects(harness({zip: Buffer.concat([ZIP, Buffer.from('x')])}).updater.checkForUpdates(), /larger than its release says/);
  await assert.rejects(harness({zip: ZIP.subarray(1)}).updater.checkForUpdates(), /incomplete/);
  await assert.rejects(harness({plist: {CFBundleIdentifier: 'com.example.other', CFBundleShortVersionString: '0.2.2'}}).updater.checkForUpdates(), /not Bankai/);
  await assert.rejects(harness({plist: {CFBundleIdentifier: 'security.bankai.desktop', CFBundleShortVersionString: '0.2.1'}}).updater.checkForUpdates(), /not Bankai 0\.2\.2/);
});

test('restart installs through a script that gets the paths as arguments, then quits', async () => {
  const {app, updater, spawned} = harness();
  await updater.checkForUpdates();
  assert.equal(await updater.quitAndInstall(false, true), true);
  assert.equal(spawned.length, 1);
  const [file, script, pid, target, staged, relaunch, hidden] = spawned[0];
  assert.equal(file, '/bin/bash');
  assert.equal(script.replace(/\\/g, '/'), '/tmp/bankai-update/install.sh');
  assert.equal(pid, String(process.pid));
  assert.equal(target, '/Applications/Bankai.app');
  assert.equal(staged.replace(/\\/g, '/'), '/tmp/bankai-update/unpacked/Bankai.app');
  assert.deepEqual([relaunch, hidden], ['1', '0']);
  assert.equal(app.quits, 1);
  assert.doesNotMatch(INSTALL_SCRIPT, /Applications|Bankai\.app/, 'no paths baked into the script');
  assert.match(INSTALL_SCRIPT, /mv "\$backup" "\$target"/, 'the old app is restored if the swap fails');
});

test('quitting with a downloaded update installs it without reopening Bankai, once', async () => {
  const {app, updater, spawned} = harness();
  await updater.checkForUpdates();
  app.emit('will-quit');
  app.emit('will-quit');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].slice(5), ['0', '0']);
});

test('when Bankai cannot replace itself, it never announces the update and offers the DMG on request', async () => {
  const {updater, spawned, opened, app} = harness({writable: false});
  const announced = [];
  updater.on('update-downloaded', () => announced.push(true));
  await updater.checkForUpdates();
  assert.deepEqual(announced, []);
  app.emit('will-quit');
  assert.equal(await updater.quitAndInstall(false, true), false);
  assert.equal(spawned.length, 0);
  assert.equal(app.quits, 0);
  assert.match(opened[0], /bankai-desktop-v0\.2\.2\/Bankai-0\.2\.2-mac-universal\.dmg$/);
});

test('only a Developer ID signature with a team counts as signed', async () => {
  const signed = 'Authority=Developer ID Application: Bankai Security (ABCDE12345)\nTeamIdentifier=ABCDE12345\n';
  assert.equal(await hasDeveloperIdSignature('/Applications/Bankai.app', {exec: async () => signed}), true);
  assert.equal(await hasDeveloperIdSignature('/Applications/Bankai.app', {exec: async () => 'Signature=adhoc\nTeamIdentifier=not set\n'}), false);
  assert.equal(await hasDeveloperIdSignature('/Applications/Bankai.app', {exec: async () => { throw new Error('code object is not signed at all'); }}), false);
});

test('a failed check is reported to listeners and to the caller', async () => {
  const {updater} = harness({latest: 'not yaml'});
  const errors = [];
  updater.on('error', (error) => errors.push(error.message));
  await assert.rejects(updater.checkForUpdates(), /no valid version/);
  assert.equal(errors.length, 1);
  // Without a listener it still rejects instead of crashing.
  updater.removeAllListeners('error');
  await assert.rejects(updater.checkForUpdates(), /no valid version/);
});
