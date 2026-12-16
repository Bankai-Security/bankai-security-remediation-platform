const {test} = require('node:test');
const assert = require('node:assert/strict');
test('preflight reports missing plugins, agent and crumb together', async () => {
  const {controllerPreflight} = require('./jenkins-preflight.cjs');
  const fetch = async (_, url) => {
    if (url.includes('crumbIssuer')) return new Response('{}', {status:403});
    return Response.json(url.includes('pluginManager') ? {plugins:[]} : url.includes('computer/') ? {computer:[]} : {authenticated:true});
  };
  await assert.rejects(controllerPreflight({url:'https://jenkins'}, fetch), e =>
    ['CSRF crumb','github-branch-source','trusted-docker'].every(s=>e.message.includes(s)));
});

function healthy(labels) {
  return async (_, url) => {
    if (url.includes('crumbIssuer')) return Response.json({crumbRequestField:'Jenkins-Crumb', crumb:'c'});
    if (url.includes('pluginManager')) return Response.json({plugins:['github-branch-source','workflow-multibranch','pipeline-model-definition','cloudbees-folder'].map(shortName=>({shortName,active:true}))});
    const label = url.match(/label\/([^/]+)\//)?.[1];
    if (label) return labels[label] ? Response.json(labels[label]) : new Response('', {status:404});
    return Response.json({authenticated:true});
  };
}

test('preflight accepts a cloud that can provision an idle label', async () => {
  const {controllerPreflight} = require('./jenkins-preflight.cjs');
  const cloud = {totalExecutors:0, clouds:[{}]};
  await controllerPreflight({url:'https://jenkins'}, healthy({'trusted-docker':cloud, 'pr-container':cloud}));
});

test('preflight warns about a missing CI build agent without blocking connect', async () => {
  const {controllerPreflight} = require('./jenkins-preflight.cjs');
  const result = await controllerPreflight({url:'https://jenkins'}, healthy({'trusted-docker':{totalExecutors:1, clouds:[]}}));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /pr-container/);
});
