const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {startsInBackground, registerLoginItem, createActivityTracker, wireUpdateInstall} = require('./background.cjs');

test('starts hidden only when Windows launched it at sign-in', () => {
  assert.equal(startsInBackground(['Bankai.exe', '--background']), true);
  assert.equal(startsInBackground(['Bankai.exe']), false);
});

test('only installed builds register to start at sign-in', () => {
  const calls = [];
  const app = isPackaged => ({isPackaged, setLoginItemSettings: settings => calls.push(settings)});
  assert.equal(registerLoginItem(app(false)), false);
  assert.equal(calls.length, 0);
  if (process.platform !== 'linux') {
    assert.equal(registerLoginItem(app(true)), true);
    assert.deepEqual(calls[0], {openAtLogin: true, args: ['--background']});
  }
});

test('a downloaded update waits for running builds and a hidden window', async () => {
  const activity = createActivityTracker();
  const updater = new EventEmitter();
  let visible = true;
  let installs = 0;
  wireUpdateInstall({autoUpdater: updater, activity, isWindowVisible: () => visible, quitAndInstall: () => { installs += 1; }, schedule: () => ({})});
  let finish;
  const build = activity.track(() => new Promise(resolve => { finish = resolve; }));
  updater.emit('update-downloaded');
  assert.equal(installs, 0, 'never while the window is in use');
  visible = false;
  updater.emit('update-downloaded');
  assert.equal(installs, 0, 'never while a build is being watched');
  finish();
  await build;
  assert.equal(installs, 1, 'installs as soon as the last build finishes');
});

test('activity is idle again after a failed build', async () => {
  const activity = createActivityTracker();
  await assert.rejects(activity.track(async () => { throw new Error('boom'); }));
  assert.equal(activity.busy, false);
});
