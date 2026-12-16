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

/** Wrap a Jenkins fetch so every POST carries a crumb and a crumb failure is reported as one. */
function withCrumbs(credentials, request) {
  let crumbs;
  return async (target, url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() !== 'POST') return request(target, url, options);
    crumbs ??= readCrumbs(credentials, request);
    return request(target, url, {...options, headers:{...(await crumbs), ...(options.headers || {})}});
  };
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
    // A cloud-backed label has no executors while idle, so a cloud that can provision it also counts.
    ...[['trusted-docker', 'Verification agent: bring a trusted-docker executor online or add a cloud that provisions it (see infrastructure/jenkins/agent).'],
      ['pr-container', 'CI build agent: container-image CI builds wait until a pr-container executor or cloud is online.']].map(([name, fix]) => [fix, async () => {
      const label = await read('label/' + name + '/api/json?tree=totalExecutors,clouds[name]');
      return label.totalExecutors > 0 || (Array.isArray(label.clouds) && label.clouds.length > 0);
    }]),
  ];
  const results = await Promise.all(checks.map(async ([fix, check]) => {
    try {
      const result = await check();
      return typeof result === 'string' ? result : result ? null : fix;
    } catch { return fix; }
  }));
  // A missing CI agent only delays container-image builds, so it is a warning. Everything else blocks connect.
  const warnings = results.filter(r => r && r.startsWith('CI build agent:'));
  const failures = results.filter(r => r && !r.startsWith('CI build agent:'));
  if (failures.length) throw new Error(failures.join('\n'));
  return {warnings};
}
module.exports = {readCrumbs, withCrumbs, controllerPreflight};
