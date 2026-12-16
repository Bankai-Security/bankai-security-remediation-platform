const test = require('node:test');
const assert = require('node:assert/strict');
const {syncVerificationJob, verificationJobXml} = require('./jenkins-executor.cjs');

const creds = {url:'http://localhost:8080', username:'u', apiToken:'t'};
const job = {url:'http://localhost:8080/job/bankai-verify-abc/', name:'bankai-verify-abc', description:'Bankai verification for o/r',
  script:"pipeline { parameters { string(name: 'BANKAI_RUN_ID') } } // new verifier & <v2>"};

function fakeJenkins(initialXml) {
  const state = {xml:initialXml, posts:[]};
  state.fetch = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return Response.json({crumbRequestField:'Jenkins-Crumb', crumb:'c1'});
    if (url === job.url + 'config.xml' && (options.method ?? 'GET') === 'GET') return state.xml == null ? new Response('', {status:404}) : new Response(state.xml);
    if (options.method === 'POST') {
      state.posts.push({url, crumb:options.headers?.['Jenkins-Crumb']});
      state.xml = options.body;
      return new Response('', {status:200});
    }
    throw new Error('unexpected ' + url);
  };
  return state;
}

test('creates the managed verification job when it does not exist', async () => {
  const jenkins = fakeJenkins(null);
  assert.deepEqual(await syncVerificationJob(creds, jenkins.fetch, job), {url:job.url, name:job.name, updated:false});
  assert.deepEqual(jenkins.posts, [{url:'http://localhost:8080/createItem?name=bankai-verify-abc', crumb:'c1'}]);
});

test('leaves a job that already matches the managed pipeline untouched', async () => {
  const jenkins = fakeJenkins(verificationJobXml(job));
  assert.deepEqual(await syncVerificationJob(creds, jenkins.fetch, job), {url:job.url, name:job.name, updated:false});
  assert.equal(jenkins.posts.length, 0);
});

test('replaces a job built from an older verifier with the managed pipeline', async () => {
  const jenkins = fakeJenkins(verificationJobXml({...job, script:"pipeline { } // old verifier"}));
  assert.deepEqual(await syncVerificationJob(creds, jenkins.fetch, job), {url:job.url, name:job.name, updated:true});
  assert.deepEqual(jenkins.posts, [{url:job.url + 'config.xml', crumb:'c1'}]);
  assert.equal(jenkins.xml, verificationJobXml(job));
});

test('replaces a job whose definition was switched away from an inline sandboxed script', async () => {
  const scm = '<flow-definition><definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition"><scriptPath>x</scriptPath></definition></flow-definition>';
  const jenkins = fakeJenkins(scm);
  assert.equal((await syncVerificationJob(creds, jenkins.fetch, job)).updated, true);
  assert.equal(jenkins.xml, verificationJobXml(job));
});

test('still refuses to run a job Jenkins will not let Bankai replace', async () => {
  const jenkins = fakeJenkins(verificationJobXml({...job, script:'old'}));
  const realFetch = jenkins.fetch;
  jenkins.fetch = async (c, url, options = {}) => options.method === 'POST' && url.endsWith('config.xml') ? new Response('', {status:403}) : realFetch(c, url, options);
  await assert.rejects(syncVerificationJob(creds, jenkins.fetch, job), /could not update the verification executor.*HTTP 403/i);
});
