async function readCrumbs(credentials, request) {
  try {
    const response = await request(credentials, credentials.url.replace(/\/$/, '') + '/crumbIssuer/api/json');
    if (response.status === 404) return {};
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const {crumbRequestField, crumb} = await response.json();
    if (typeof crumb !== 'string' || !crumb || !/^[A-Za-z0-9_-]+$/.test(crumbRequestField || '')) throw new Error('invalid issuer response');
    return {[crumbRequestField]:crumb};
  } catch (cause) {
    throw new Error('Jenkins CSRF crumb lookup failed. Check token permissions and proxy access to crumbIssuer.', {cause});
  }
}

async function controllerPreflight(credentials, request) {
  async function read(path) {
    const response = await request(credentials, credentials.url.replace(/\/$/, '') + '/' + path);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }
  const checks = [
    ['Jenkins authentication: verify the controller URL and API token.', async () => (await read('whoAmI/api/json')).authenticated === true],
    ['Jenkins CSRF crumb: check the issuer and reverse proxy.', () => readCrumbs(credentials, request)],
    ['Jenkins plugins: allow reading plugin inventory.', async () => {
      const {plugins} = await read('pluginManager/api/json?tree=plugins[shortName,active]');
      const missing = ['github-branch-source','workflow-multibranch','pipeline-model-definition','cloudbees-folder'].filter(id =>
        !plugins.some(p => p.active && p.shortName === id));
      return missing.length ? missing.map(id=>'Install or enable ' + id + '.').join('\n') : true;
    }],
    ['Verification agent: bring a trusted-docker executor online.', async () => {
      const label = await read('label/trusted-docker/api/json?tree=totalExecutors');
      return label.totalExecutors > 0;
    }],
  ];
  const results = await Promise.all(checks.map(async ([fix, check]) => {
    try {
      const result = await check();
      return typeof result === 'string' ? result : result ? null : fix;
    } catch { return fix; }
  }));
  const failures = results.filter(Boolean);
  if (failures.length) throw new Error(failures.join('\n'));
}
module.exports = {readCrumbs, controllerPreflight};
