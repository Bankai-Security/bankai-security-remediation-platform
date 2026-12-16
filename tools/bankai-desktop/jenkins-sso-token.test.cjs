const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {allowedSignInNavigation} = require('./jenkins-sso-token.cjs');
const {bankaiCredentialsPluginSource} = require('./jenkins-managed.cjs');

test('sign-in may visit Jenkins and HTTPS identity providers only', () => {
  const jenkins = 'http://localhost:8080';
  assert.equal(allowedSignInNavigation(jenkins, 'http://localhost:8080/securityRealm/commenceLogin'), true);
  assert.equal(allowedSignInNavigation(jenkins, 'https://github.com/login/oauth/authorize?client_id=x'), true);
  assert.equal(allowedSignInNavigation(jenkins, 'http://evil.example/login'), false);
  assert.equal(allowedSignInNavigation(jenkins, 'https://user:pw@idp.example/'), false);
  assert.equal(allowedSignInNavigation(jenkins, 'file:///C:/Windows'), false);
});

test('connect uses the plugin shipped with the installer after checking its checksum', async () => {
  const archive = Buffer.from('PK\x03\x04plugin');
  const sum = createHash('sha256').update(archive).digest('hex');
  const files = {'bankai-credentials.hpi': archive, 'bankai-credentials.hpi.sha256': Buffer.from(`${sum}  target/bankai-credentials.hpi\n`)};
  const readFile = async file => { const name = file.split(/[\\/]/).pop(); if (!files[name]) throw new Error('ENOENT'); return files[name]; };
  let downloaded = false;
  const source = bankaiCredentialsPluginSource('/res/plugin', {readFile, download: async () => { downloaded = true; return Buffer.from('PK'); }});
  assert.deepEqual(await source(), archive);
  assert.equal(downloaded, false);
  files['bankai-credentials.hpi.sha256'] = Buffer.from('0'.repeat(64));
  await assert.rejects(source(), /integrity check/);
  await bankaiCredentialsPluginSource(null, {download: async () => { downloaded = true; return Buffer.from('PK'); }})();
  assert.equal(downloaded, true, 'falls back to the release in a dev checkout');
});
