const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureBankaiCredentialsPlugin } = require('./jenkins-managed.cjs');

const credentials = {url:'https://jenkins.example',username:'bankai',apiToken:'secret'};
const response = (status, body = {}) => new Response(JSON.stringify(body), {status,headers:{'Content-Type':'application/json'}});

test('skips download and installation when the Bankai plugin is already active', async () => {
  let downloads = 0;
  const fetchJenkins = async (_credentials, url) => response(200, {plugins:url.includes('pluginManager')
    ? [{shortName:'bankai-credentials',active:true}] : []});
  await ensureBankaiCredentialsPlugin(credentials, fetchJenkins, async () => { downloads += 1; return Buffer.from(''); });
  assert.equal(downloads, 0);
});

test('uploads the Bankai plugin without dynamic loading and activates it after a safe restart', async () => {
  let active = false;
  let uploaded;
  let downloads = 0;
  const fetchJenkins = async (_credentials, url, options = {}) => {
    if (url.includes('pluginManager/api')) return response(200, {plugins:active?[{shortName:'bankai-credentials',active:true}]:[]});
    if (url.endsWith('/crumbIssuer/api/json')) return response(200, {crumbRequestField:'Jenkins-Crumb',crumb:'crumb'});
    if (url.includes('/uploadPlugin?dynamicLoad=false')) {
      uploaded = options.body;
      return new Response('', {status:200});
    }
    if (url.endsWith('/safeRestart')) { active = true; return new Response('', {status:302}); }
    throw new Error(`Unexpected Jenkins request ${url}`);
  };
  await ensureBankaiCredentialsPlugin(credentials, fetchJenkins, async () => { downloads += 1; return Buffer.from('PK\x03\x04test'); });
  assert.equal(downloads, 1);
  assert.ok(uploaded instanceof FormData);
  assert.equal(uploaded.get('file').name, 'bankai-credentials.hpi');
  assert.deepEqual([...uploaded.keys()], ['file', 'url']);
  assert.equal(uploaded.get('url'), '');
});

test('explains the Jenkins administrator permission needed for plugin installation', async () => {
  const fetchJenkins = async (_credentials, url) => {
    if (url.includes('pluginManager/api')) return response(200, {plugins:[]});
    if (url.endsWith('/crumbIssuer/api/json')) return response(200, {crumbRequestField:'Jenkins-Crumb',crumb:'crumb'});
    if (url.includes('/uploadPlugin?')) return response(403, {});
    throw new Error(`Unexpected Jenkins request ${url}`);
  };
  await assert.rejects(ensureBankaiCredentialsPlugin(credentials, fetchJenkins, async () => Buffer.from('PK\x03\x04test')),
    /requires Jenkins administrator permission \(Overall\/Administer\)/);
});

test('does not restart Jenkins after a rejected plugin upload and preserves the server detail', async () => {
  let restartRequested = false;
  const fetchJenkins = async (_credentials, url) => {
    if (url.includes('pluginManager/api')) return response(200, {plugins:[]});
    if (url.endsWith('/crumbIssuer/api/json')) return response(200, {crumbRequestField:'Jenkins-Crumb',crumb:'crumb'});
    if (url.includes('/uploadPlugin?')) throw new Error('Jenkins returned HTTP 500 for POST /pluginManager/uploadPlugin. Plugin archive rejected. Logging ID = abc-123');
    if (url.endsWith('/safeRestart')) { restartRequested = true; return new Response('', {status:302}); }
    throw new Error(`Unexpected Jenkins request ${url}`);
  };
  await assert.rejects(ensureBankaiCredentialsPlugin(credentials, fetchJenkins, async () => Buffer.from('PK\x03\x04test')),
    /did not accept the Bankai plugin upload \(Logging ID abc-123\).*Plugin archive rejected/);
  assert.equal(restartRequested, false);
});
