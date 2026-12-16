const test = require('node:test');
const assert = require('node:assert/strict');
const { usesCustomTitleBar, titleBarOverlay, windowBackground, nextZoomFactor, isWindowCommand, titleBarIsDark, TITLE_BAR_HEIGHT } = require('./window-chrome.cjs');

test('only Windows draws the Bankai title bar', () => {
  assert.equal(usesCustomTitleBar('win32'), true);
  assert.equal(usesCustomTitleBar('darwin'), false);
  assert.equal(usesCustomTitleBar('linux'), false);
});

test('the caption buttons use the app background and text colors', () => {
  assert.deepEqual(titleBarOverlay(false), { color: '#F4F4F5', symbolColor: '#1C1C1E', height: TITLE_BAR_HEIGHT });
  assert.deepEqual(titleBarOverlay(true), { color: '#111214', symbolColor: '#F4F4F5', height: TITLE_BAR_HEIGHT });
  assert.equal(windowBackground(true), '#111214');
  assert.equal(windowBackground(false), '#F4F4F5');
});

test('the overlay grows with the page zoom so it lines up with the menu bar', () => {
  assert.equal(titleBarOverlay(false, 1.25).height, 45);
  assert.equal(titleBarOverlay(false, 0.8).height, 29);
});

test('zoom steps through the browser zoom levels and stops at the ends', () => {
  assert.equal(nextZoomFactor(1, 1), 1.1);
  assert.equal(nextZoomFactor(1, -1), 0.9);
  assert.equal(nextZoomFactor(1.1, 1), 1.25);
  assert.equal(nextZoomFactor(2, 1), 2);
  assert.equal(nextZoomFactor(0.5, -1), 0.5);
  assert.equal(nextZoomFactor(1.75, 0), 1);
  assert.equal(nextZoomFactor(1.04, 1), 1.1);
  assert.equal(nextZoomFactor(Number.NaN, 1), 1.1);
});

test('a light-only page keeps the title bar light in dark mode', () => {
  assert.equal(titleBarIsDark('light', true), false);
  assert.equal(titleBarIsDark('system', true), true);
  assert.equal(titleBarIsDark('system', false), false);
  assert.equal(titleBarIsDark('dark-ish', true), true);
});

test('the page may only send known window commands', () => {
  assert.equal(isWindowCommand('copy'), true);
  assert.equal(isWindowCommand('quit'), true);
  assert.equal(isWindowCommand('openDevTools'), false);
  assert.equal(isWindowCommand('__proto__'), false);
  assert.equal(isWindowCommand({}), false);
});
