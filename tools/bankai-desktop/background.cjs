// Bankai Desktop keeps running in the tray so remediation runs continue after the window is closed and after the user
// signs in to Windows. The pipeline driver lives in the hidden window, so the window is hidden, never destroyed.
const BACKGROUND_FLAG = '--background';

function startsInBackground(argv) {
  return argv.includes(BACKGROUND_FLAG);
}

/** Start at sign-in, hidden. Only for installed builds: a dev checkout must never register itself to autostart. */
function registerLoginItem(app) {
  if (!app.isPackaged || process.platform === 'linux') return false;
  app.setLoginItemSettings({openAtLogin: true, args: [BACKGROUND_FLAG]});
  return true;
}

/**
 * Tracks Jenkins builds the Desktop is watching. A downloaded update installs only when nothing is in flight and the
 * window is hidden, so an update never interrupts a run or the person using the window.
 */
function createActivityTracker() {
  let active = 0;
  const idleListeners = new Set();
  return {
    async track(work) {
      active += 1;
      try { return await work(); }
      finally {
        active -= 1;
        if (active === 0) for (const listener of idleListeners) listener();
      }
    },
    get busy() { return active > 0; },
    onIdle(listener) { idleListeners.add(listener); return () => idleListeners.delete(listener); },
  };
}

function wireUpdateInstall({autoUpdater, activity, isWindowVisible, quitAndInstall, schedule = setInterval}) {
  let ready = false;
  const tryInstall = () => {
    if (ready && !activity.busy && !isWindowVisible()) quitAndInstall();
  };
  autoUpdater.on('update-downloaded', () => { ready = true; tryInstall(); });
  activity.onIdle(tryInstall);
  schedule(tryInstall, 10 * 60_000).unref?.();
  return tryInstall;
}

module.exports = {BACKGROUND_FLAG, startsInBackground, registerLoginItem, createActivityTracker, wireUpdateInstall};
