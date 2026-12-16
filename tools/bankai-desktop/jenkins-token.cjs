// Creates a Jenkins API token for Bankai from an authenticated session, so nobody has to create and paste one.
// Works with a browser session (the user signed in with Jenkins' own login or SSO) or with the managed controller's
// generated admin password. Jenkins ties CSRF crumbs to the HTTP session, so the session cookie is carried along.

function cookieJar(initial = '') {
  const cookies = new Map();
  const add = header => {
    const pair = String(header).split(';')[0];
    const index = pair.indexOf('=');
    if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  };
  initial.split(/;\s*/).filter(Boolean).forEach(add);
  return {
    absorb(response) {
      const headers = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
      headers.forEach(add);
    },
    header() { return [...cookies].map(([name, value]) => `${name}=${value}`).join('; '); },
  };
}

/** Who the session belongs to. anonymous means not signed in yet. */
async function whoAmI(baseUrl, {fetchImpl = fetch, headers = {}} = {}) {
  const response = await fetchImpl(baseUrl.replace(/\/$/, '') + '/whoAmI/api/json', {headers: {Accept: 'application/json', ...headers}, redirect: 'manual'});
  if (!response.ok) return {authenticated: false, name: null};
  const body = await response.json();
  const name = typeof body.name === 'string' ? body.name : null;
  return {authenticated: Boolean(body.authenticated) && !!name && name !== 'anonymous', name};
}

/**
 * Mints a token named for this computer. `headers` carries Basic auth for the managed controller; for a browser session
 * pass a fetchImpl bound to that session instead. Returns {username, apiToken}.
 */
async function mintApiToken(baseUrl, {fetchImpl = fetch, headers = {}, tokenName = 'Bankai Desktop'} = {}) {
  const base = baseUrl.replace(/\/$/, '');
  const jar = cookieJar(headers.Cookie || '');
  const send = async (url, options = {}) => {
    const cookie = jar.header();
    const response = await fetchImpl(url, {...options, redirect: 'manual',
      headers: {...headers, ...(cookie ? {Cookie: cookie} : {}), ...(options.headers || {})}});
    jar.absorb(response);
    return response;
  };
  const who = await send(base + '/whoAmI/api/json', {headers: {Accept: 'application/json'}});
  const identity = who.ok ? await who.json() : {};
  if (!identity.authenticated || !identity.name || identity.name === 'anonymous') throw new Error('Sign in to Jenkins first.');
  const crumbResponse = await send(base + '/crumbIssuer/api/json', {headers: {Accept: 'application/json'}});
  const crumb = crumbResponse.ok ? await crumbResponse.json() : null;
  if (!crumbResponse.ok && crumbResponse.status !== 404) throw new Error(`Jenkins did not issue a request token (HTTP ${crumbResponse.status}).`);
  const response = await send(base + '/me/descriptorByName/jenkins.security.ApiTokenProperty/generateNewToken', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json',
      ...(crumb?.crumbRequestField && crumb?.crumb ? {[crumb.crumbRequestField]: crumb.crumb} : {})},
    body: new URLSearchParams({newTokenName: tokenName.slice(0, 100)}).toString(),
  });
  if (response.status === 401 || response.status === 403) throw new Error('Jenkins did not let this account create an API token. Sign in with your own Jenkins account.');
  if (!response.ok) throw new Error(`Jenkins could not create an API token for Bankai (HTTP ${response.status}).`);
  const data = (await response.json())?.data;
  const tokenValue = data?.tokenValue;
  if (typeof tokenValue !== 'string' || !/^[A-Za-z0-9]{20,}$/.test(tokenValue)) throw new Error('Jenkins returned an API token in an unexpected format.');
  // tokenUuid identifies this token on the user's account, so it can be revoked later without touching their others.
  return {username: identity.name, apiToken: tokenValue, ...(typeof data?.tokenUuid === 'string' ? {tokenUuid: data.tokenUuid} : {})};
}

function tokenNameForThisComputer(hostname = require('node:os').hostname()) {
  return `Bankai Desktop (${String(hostname).replace(/[^\w.-]/g, '').slice(0, 60) || 'this computer'})`;
}

module.exports = {mintApiToken, whoAmI, tokenNameForThisComputer, cookieJar};
