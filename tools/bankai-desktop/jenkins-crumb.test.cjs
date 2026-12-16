const {test} = require('node:test');
const assert = require('node:assert/strict');
const {ensureManagedRepository} = require('./jenkins-managed.cjs');
const {prepareJob} = require('./jenkins-direct.cjs');

const credentials = {url:'https://jenkins.example', username:'bankai', apiToken:'secret'};
const input = {repositoryId:1, repo:'owner/app', brokerUrl:'https://bankai.example/api/jenkins/repository-token',
  controllerUrl:'https://jenkins.example/', secret:'s'.repeat(43)};

function controller({crumbStatus = 200} = {}) {
  const posts = [];
  const fetchJenkins = async (_c, url, options = {}) => {
    if (url.endsWith('/crumbIssuer/api/json')) return Response.json({crumbRequestField:'Jenkins-Crumb', crumb:'c1'}, {status:crumbStatus});
    if (url.includes('pluginManager')) return Response.json({plugins:['bankai-credentials','github-branch-source','workflow-multibranch','cloudbees-folder'].map(shortName=>({shortName,active:true}))});
    if (options.method === 'POST') { posts.push({url, headers:{...options.headers}}); return new Response('', {status:200}); }
    if (url.endsWith('config.xml') && url.includes('bankai-repository-') && posts.length) return new Response('<properties/>', {status:200});
    return new Response('', {status:404});
  };
  return {fetchJenkins, posts};
}

test('managed repository writes send a CSRF crumb on every POST', async () => {
  const {fetchJenkins, posts} = controller();
  await ensureManagedRepository(credentials, input, fetchJenkins);
  assert.ok(posts.length >= 3);
  for (const post of posts) assert.equal(post.headers['Jenkins-Crumb'], 'c1', post.url);
});

test('managed repository setup surfaces a crumb failure as a crumb failure', async () => {
  const {fetchJenkins} = controller({crumbStatus:403});
  await assert.rejects(ensureManagedRepository(credentials, input, fetchJenkins), /CSRF crumb/);
});

test('direct checks surface a crumb failure as a crumb failure', async () => {
  const {fetchJenkins} = controller({crumbStatus:403});
  await assert.rejects(prepareJob(credentials, {repo:'owner/app', pr:1, sha:'a'.repeat(40), token:null}, fetchJenkins), /CSRF crumb/);
});
