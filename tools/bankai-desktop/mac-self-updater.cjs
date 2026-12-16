// Updates the Mac app while it is not yet signed with an Apple Developer ID. macOS refuses unsigned updates through
// electron-updater (Squirrel.Mac checks the signature), so Bankai updates itself instead: it reads latest-mac.yml from
// the newest GitHub release, downloads that version's zip, checks its size and SHA-512 against latest-mac.yml, unpacks
// it and checks it is Bankai at that version, then swaps it in for the installed app after Bankai quits and reopens
// it. It acts like electron-updater's autoUpdater (checkForUpdates, 'update-downloaded', quitAndInstall), so the rest
// of the app treats both the same. A Developer ID signed app keeps using electron-updater.
//
// The checksum comes from the same release as the zip: it catches broken or partial downloads, not a tampered release.
// Only Apple signing proves where an update came from.
const {EventEmitter} = require('node:events');
const path = require('node:path');
const crypto = require('node:crypto');

const OWNER_REPO = 'Bankai-Security/bankai-security-remediation-platform';
const RELEASES = `https://github.com/${OWNER_REPO}/releases`;
const BUNDLE_ID = 'security.bankai.desktop';
const MAX_ZIP_BYTES = 1024 * 1024 * 1024;

/** The fields Bankai needs from electron-builder's latest-mac.yml: version, and each file's url, sha512 and size. */
function parseLatestMac(text) {
  const version = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text)?.[1];
  const files = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const field = /^\s*(-\s+)?(url|sha512|size):\s*['"]?([^'"]*?)['"]?\s*$/.exec(line);
    if (!field) { if (/^\S/.test(line)) current = null; continue; }
    if (field[1]) { current = {}; files.push(current); }
    if (current) current[field[2]] = field[2] === 'size' ? Number(field[3]) : field[3];
  }
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('latest-mac.yml has no valid version.');
  const zip = files.find(file => /\.zip$/.test(file.url || ''));
  if (!zip || !/^[\w.-]+\.zip$/.test(zip.url) || !/^[A-Za-z0-9+/]{86}==$/.test(zip.sha512 || '') || !(zip.size > 0 && zip.size < MAX_ZIP_BYTES)) {
    throw new Error('latest-mac.yml has no valid Mac update zip.');
  }
  return {version, zip};
}

/** True when version a is newer than b (plain x.y.z versions, as Bankai Desktop uses). */
function isNewer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

/** /Applications/Bankai.app from /Applications/Bankai.app/Contents/MacOS/Bankai. */
function appBundlePath(execPath) {
  const bundle = path.posix.resolve(execPath, '..', '..', '..');
  if (!bundle.endsWith('.app')) throw new Error('Bankai is not running from an app bundle.');
  return bundle;
}

// Waits for Bankai to quit, swaps the new app in (restoring the old one if the swap fails), then reopens it.
// Paths arrive as arguments, never inside the script text.
const INSTALL_SCRIPT = `#!/bin/bash
pid="$1"; target="$2"; staged="$3"; relaunch="$4"; hidden="$5"
for _ in $(seq 1 240); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
backup="$target.bankai-old"
rm -rf "$backup"
if mv "$target" "$backup"; then
  if mv "$staged" "$target"; then rm -rf "$backup"; else mv "$backup" "$target"; fi
fi
xattr -dr com.apple.quarantine "$target" 2>/dev/null
if [ "$relaunch" = "1" ]; then
  if [ "$hidden" = "1" ]; then open -g "$target" --args --background; else open "$target"; fi
fi
`;

function defaultExec(file, args, options = {}) {
  return new Promise((resolve, reject) => require('node:child_process').execFile(file, args, {timeout: 120_000, ...options},
    (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).slice(0, 300))) : resolve(String(stdout))));
}

/** A Developer ID signature names a team; an unsigned or ad-hoc signed app does not. */
async function hasDeveloperIdSignature(bundle, {exec = defaultExec} = {}) {
  try {
    const out = await exec('/bin/sh', ['-c', 'codesign -dv --verbose=2 "$1" 2>&1', 'sh', bundle]);
    return /^TeamIdentifier=(?!not set)\w+/m.test(out) && /^Authority=Developer ID Application/m.test(out);
  } catch { return false; }
}

class MacSelfUpdater extends EventEmitter {
  constructor({app, fetchImpl = fetch, exec = defaultExec, fsp = require('node:fs/promises'), spawn = defaultSpawn, execPath = process.execPath,
    workDir = path.join(app.getPath('userData'), 'mac-update'), openExternal = () => undefined} = {}) {
    super();
    Object.assign(this, {app, fetchImpl, exec, fsp, spawn, execPath, workDir, openExternal});
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.downloaded = null;
    this.checking = null;
    this.installing = false;
    // Like electron-updater: a downloaded update also installs when Bankai is quit, without reopening it.
    app.on?.('will-quit', () => {
      if (this.autoInstallOnAppQuit) this.install({relaunch: false, hidden: false});
    });
  }

  checkForUpdatesAndNotify() { return this.checkForUpdates(); }

  /** Checks the newest release and, when it is newer, downloads and stages it. Resolves like electron-updater's. */
  checkForUpdates() {
    this.checking ??= this.check().finally(() => { this.checking = null; });
    return this.checking;
  }

  async check() {
    try {
      const response = await this.fetchImpl(`${RELEASES}/latest/download/latest-mac.yml`, {redirect: 'follow', signal: AbortSignal.timeout(30_000)});
      if (!response.ok) throw new Error(`The newest release has no Mac update file (HTTP ${response.status}).`);
      const latest = parseLatestMac(await response.text());
      const current = this.app.getVersion();
      if (!isNewer(latest.version, current)) return {updateInfo: {version: latest.version}};
      if (this.downloaded?.version !== latest.version && this.autoDownload) await this.download(latest);
      return {updateInfo: {version: latest.version}};
    } catch (error) {
      if (this.listenerCount('error')) this.emit('error', error);
      throw error;
    }
  }

  async download({version, zip}) {
    const {fsp, workDir} = this;
    await fsp.rm(workDir, {recursive: true, force: true});
    await fsp.mkdir(workDir, {recursive: true});
    const url = `${RELEASES}/download/bankai-desktop-v${version}/${encodeURIComponent(zip.url)}`;
    const response = await this.fetchImpl(url, {redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000)});
    if (!response.ok) throw new Error(`Could not download Bankai ${version} (HTTP ${response.status}).`);
    // Streamed to disk while hashing, so the ~200 MB zip never sits in memory.
    const archive = path.join(workDir, 'update.zip');
    const unpacked = path.join(workDir, 'unpacked');
    const hash = crypto.createHash('sha512');
    let size = 0;
    const file = await fsp.open(archive, 'w');
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > zip.size) throw new Error(`The Bankai ${version} download is larger than its release says.`);
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally { await file.close(); }
    if (size !== zip.size) throw new Error(`The Bankai ${version} download is incomplete.`);
    if (hash.digest('base64') !== zip.sha512) throw new Error(`The Bankai ${version} download does not match its checksum.`);
    await this.exec('/usr/bin/ditto', ['-x', '-k', archive, unpacked]);
    const staged = path.join(unpacked, 'Bankai.app');
    const plist = path.join(staged, 'Contents', 'Info.plist');
    const read = key => this.exec('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]).then(out => out.trim());
    if (await read('CFBundleIdentifier') !== BUNDLE_ID) throw new Error('The downloaded update is not Bankai.');
    if (await read('CFBundleShortVersionString') !== version) throw new Error(`The downloaded update is not Bankai ${version}.`);
    await fsp.rm(archive, {force: true});
    // Everything the swap needs is ready now, so installing while Bankai quits only has to start the script.
    const canSwap = await this.canInstall();
    const script = path.join(workDir, 'install.sh');
    if (canSwap) await fsp.writeFile(script, INSTALL_SCRIPT, {mode: 0o700});
    this.downloaded = {version, staged, canSwap, script};
    // Only an update Bankai can swap in is announced; background installs never open the browser or quit for nothing.
    if (canSwap) this.emit('update-downloaded', {version});
  }

  /** True when this Mac user can replace the installed app (an admin user, with Bankai in a writable folder). */
  async canInstall() {
    try {
      const bundle = appBundlePath(this.execPath);
      if (bundle.includes('/AppTranslocation/') || bundle.startsWith('/Volumes/')) return false;
      await this.fsp.access(path.dirname(bundle), require('node:fs').constants.W_OK);
      await this.fsp.access(bundle, require('node:fs').constants.W_OK);
      return true;
    } catch { return false; }
  }

  /**
   * Quits Bankai and swaps the staged update in, reopening it (hidden when `isSilent`, as after a background install).
   * When Bankai cannot replace itself, the new disk image opens in the browser instead.
   */
  async quitAndInstall(isSilent = false, isForceRunAfter = true) {
    if (!this.downloaded) return false;
    if (!this.downloaded.canSwap) {
      this.openExternal(`${RELEASES}/download/bankai-desktop-v${this.downloaded.version}/Bankai-${this.downloaded.version}-mac-universal.dmg`);
      return false;
    }
    this.install({relaunch: isForceRunAfter, hidden: isSilent});
    this.app.quit();
    return true;
  }

  /** Starts the script that swaps the update in once this process has exited. Synchronous, so it works during quit. */
  install({relaunch, hidden}) {
    if (this.installing || !this.downloaded?.canSwap) return false;
    this.installing = true;
    this.spawn('/bin/bash', [this.downloaded.script, String(process.pid), appBundlePath(this.execPath), this.downloaded.staged,
      relaunch ? '1' : '0', hidden ? '1' : '0']);
    return true;
  }
}

function defaultSpawn(file, args) {
  require('node:child_process').spawn(file, args, {detached: true, stdio: 'ignore'}).unref();
}

module.exports = {MacSelfUpdater, parseLatestMac, isNewer, appBundlePath, hasDeveloperIdSignature, INSTALL_SCRIPT};
