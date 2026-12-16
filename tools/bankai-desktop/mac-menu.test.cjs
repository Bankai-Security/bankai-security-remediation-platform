const test = require('node:test');
const assert = require('node:assert/strict');
const { macMenuTemplate, menuContext, updateCheckMessage, PAGE_COMMANDS } = require('./mac-menu.cjs');

function recordingActions() {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  return { calls, actions: { send: record('send'), zoom: record('zoom'), reload: record('reload'), back: record('back'),
    forward: record('forward'), checkForUpdates: record('checkForUpdates'), openExternal: record('openExternal') } };
}
const menu = (template, label) => template.find((entry) => entry.label === label || entry.role === label);
const item = (submenu, label) => submenu.find((entry) => entry.label === label);

test('the Mac menu bar is Bankai / File / Edit / View / Go / Window / Help, with no developer items', () => {
  const template = macMenuTemplate({ actions: recordingActions().actions });
  assert.deepEqual(template.map((entry) => entry.label || entry.role), ['Bankai', 'File', 'editMenu', 'View', 'Go', 'windowMenu', 'help']);
  const all = JSON.stringify(template);
  assert.doesNotMatch(all, /toggleDevTools|forceReload|electronjs/i);
  assert.equal(item(menu(template, 'Bankai').submenu, 'Quit Bankai').role, 'quit');
  assert.equal(item(menu(template, 'Bankai').submenu, 'About Bankai').role, 'about');
});

test('signed out, only menu items that need no account are enabled', () => {
  const template = macMenuTemplate({ actions: recordingActions().actions });
  assert.equal(item(menu(template, 'Bankai').submenu, 'Settings…').enabled, false);
  assert.equal(item(menu(template, 'File').submenu, 'New Project…').enabled, false);
  assert.ok(menu(template, 'Go').submenu.filter((entry) => entry.type === 'checkbox').every((entry) => entry.enabled === false));
});

test('in a project, the Go menu checks the open page and sends page commands with ⌘1–⌘8', () => {
  const { calls, actions } = recordingActions();
  const template = macMenuTemplate({ actions, context: { signedIn: true, projectId: 'p-1', page: 'triage' } });
  const pages = menu(template, 'Go').submenu.filter((entry) => entry.type === 'checkbox');
  assert.equal(pages.length, 8);
  assert.deepEqual(pages.map((entry) => entry.accelerator), ['Cmd+1', 'Cmd+2', 'Cmd+3', 'Cmd+4', 'Cmd+5', 'Cmd+6', 'Cmd+7', 'Cmd+8']);
  assert.deepEqual(pages.filter((entry) => entry.checked).map((entry) => entry.label), ['AI Triage']);
  item(pages, 'Jenkins').click();
  item(menu(template, 'File').submenu, 'New Project…').click();
  item(menu(template, 'View').submenu, 'Zoom Out').click();
  item(menu(template, 'help').submenu, 'Report an Issue').click();
  assert.deepEqual(calls.slice(0, 3), [['send', 'page:jenkins'], ['send', 'newProject'], ['zoom', -1]]);
  assert.match(calls[3][1], /^https:\/\/github\.com\/Bankai-Security\/.+\/issues\/new$/);
  for (const [, command] of calls.filter(([name]) => name === 'send')) assert.ok(PAGE_COMMANDS.includes(command));
});

test('a malformed page context counts as signed out', () => {
  assert.deepEqual(menuContext({ signedIn: 'yes', projectId: 'p-1', page: 'triage' }), { signedIn: false, projectId: null, page: null });
  assert.deepEqual(menuContext({ signedIn: true, projectId: '../x', page: 'triage' }), { signedIn: true, projectId: null, page: null });
  assert.deepEqual(menuContext({ signedIn: true, projectId: 'p-1', page: 'admin' }), { signedIn: true, projectId: 'p-1', page: null });
});

test('Check for Updates… explains each result in plain words', () => {
  assert.match(updateCheckMessage({ status: 'available', current: '0.2.0', latest: '0.3.0' }).message, /0\.3\.0 is available/);
  assert.match(updateCheckMessage({ status: 'current', current: '0.2.0' }).message, /up to date/);
  assert.match(updateCheckMessage({ status: 'error', current: '0.2.0', message: 'latest-mac.yml not found' }).detail, /Bankai website/);
});
