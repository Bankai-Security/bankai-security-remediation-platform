const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {startAutoUpdates, CHECK_INTERVAL_MS} = require('./desktop-updater.cjs');

function fakes({packaged = true, checkFails = false} = {}) {
  const updater = Object.assign(new EventEmitter(), {checks:0, async checkForUpdatesAndNotify() {
    this.checks++;
    if (checkFails) throw new Error('offline');
  }});
  const timers = [];
  const logs = [];
  return {updater, timers, logs, options:{app:{isPackaged:packaged}, autoUpdater:updater, env:{}, log:m => logs.push(m),
    schedule:(fn, ms) => { timers.push({fn, ms}); return {unref() {}}; }}};
}

test('a packaged app checks GitHub now and on a schedule, installing downloaded updates on quit', async () => {
  const {updater, timers, options} = fakes();
  assert.equal(startAutoUpdates(options), true);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
  await new Promise(setImmediate);
  assert.equal(updater.checks, 1);
  assert.equal(timers[0].ms, CHECK_INTERVAL_MS);
  await timers[0].fn();
  assert.equal(updater.checks, 2);
});

test('an unpackaged dev build or an opted-out install never checks', () => {
  for (const options of [fakes({packaged:false}).options, {...fakes().options, env:{BANKAI_DISABLE_AUTO_UPDATE:'1'}}]) {
    assert.equal(startAutoUpdates(options), false);
    assert.equal(options.autoUpdater.checks, 0);
  }
});

test('update failures are logged and never crash the app', async () => {
  const {updater, logs, options} = fakes({checkFails:true});
  startAutoUpdates(options);
  await new Promise(setImmediate);
  updater.emit('error', new Error('bad signature'));
  assert.ok(logs.some(m => /offline/.test(m)) && logs.some(m => /bad signature/.test(m)));
});
