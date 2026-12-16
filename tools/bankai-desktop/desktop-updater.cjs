// Keeps installed Bankai Desktop current from the repository's GitHub releases (electron-updater reads latest.yml from
// the newest full release). Updates download in the background and install when the app quits.
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function startAutoUpdates({app, autoUpdater, env = process.env, log = console.warn, schedule = setInterval}) {
  // Dev builds have no release to compare against; managed installs can opt out and roll out versions themselves.
  if (!app.isPackaged || env.BANKAI_DISABLE_AUTO_UPDATE === '1') return false;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on('error', error => log('Bankai Desktop update failed: ' + (error?.message || error)));
  const check = () => Promise.resolve().then(() => autoUpdater.checkForUpdatesAndNotify())
    .catch(error => log('Bankai Desktop update check failed: ' + (error?.message || error)));
  check();
  schedule(check, CHECK_INTERVAL_MS).unref?.();
  return true;
}

module.exports = {startAutoUpdates, CHECK_INTERVAL_MS};
