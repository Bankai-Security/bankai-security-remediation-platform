const test = require('node:test');
const assert = require('node:assert/strict');
const {managedJenkinsLogin, copyThenClear} = require('./jenkins-login.cjs');

const managed = {url: 'http://localhost:8085', username: 'bankai-admin', apiToken: 'token', managed: true, adminPassword: 'p4ss'};

test("returns the sign-in of Bankai's own Jenkins, never its API token", () => {
  assert.deepEqual(managedJenkinsLogin(managed), {url: 'http://localhost:8085', username: 'bankai-admin', password: 'p4ss'});
});

test("refuses a user's own Jenkins, a record without a password, or no connection", () => {
  for (const saved of [{...managed, managed: false}, {...managed, adminPassword: undefined}, {...managed, adminPassword: ''}, null]) {
    assert.throws(() => managedJenkinsLogin(saved), /only for the Jenkins it set up/);
  }
});

function fakeClipboard() {
  return {text: '', writeText(value) { this.text = value; }, readText() { return this.text; }};
}

test('copies the password and clears it later', () => {
  const clipboard = fakeClipboard();
  const timers = [];
  const result = copyThenClear({clipboard, value: 'p4ss', schedule: (fn, ms) => { timers.push({fn, ms}); }});
  assert.deepEqual(result, {copied: true, clearsInSeconds: 60});
  assert.equal(clipboard.text, 'p4ss');
  assert.equal(timers[0].ms, 60_000);
  timers[0].fn();
  assert.equal(clipboard.text, '');
});

test('keeps anything copied after the password', () => {
  const clipboard = fakeClipboard();
  let clear;
  copyThenClear({clipboard, value: 'p4ss', schedule: (fn) => { clear = fn; }});
  clipboard.writeText('something else');
  clear();
  assert.equal(clipboard.text, 'something else');
});
