const test = require('node:test');
const assert = require('node:assert/strict');
const {settingsFromDeepLink} = require('./deep-links.cjs');

test('a finished GitHub account connect opens Account Settings with its result', () => {
  assert.equal(settingsFromDeepLink('bankai://settings?github_account=connected'), '/settings?github_account=connected');
  assert.equal(settingsFromDeepLink('bankai://settings?github_account=error'), '/settings?github_account=error');
});

test('unknown values and other links are not passed into the app', () => {
  assert.equal(settingsFromDeepLink('bankai://settings?github_account=<script>&next=https://evil.example'), '/settings');
  assert.equal(settingsFromDeepLink('bankai://auth?code=x'), null);
  assert.equal(settingsFromDeepLink('https://settings?github_account=connected'), null);
  assert.equal(settingsFromDeepLink('not a url'), null);
});
