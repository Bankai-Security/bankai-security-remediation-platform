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
