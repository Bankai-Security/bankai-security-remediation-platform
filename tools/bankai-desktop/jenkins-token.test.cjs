const test = require('node:test');
const assert = require('node:assert/strict');
const {mintApiToken, whoAmI, tokenNameForThisComputer} = require('./jenkins-token.cjs');

function fakeJenkins({signedIn = true, crumb = true, mintStatus = 200} = {}) {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({url, ...options});
    const path = new URL(url).pathname;
    if (path === '/whoAmI/api/json') return Response.json({authenticated: signedIn, name: signedIn ? 'alice' : 'anonymous'});
    if (path === '/crumbIssuer/api/json') {
      if (!crumb) return new Response('', {status: 404});
      return new Response(JSON.stringify({crumbRequestField: 'Jenkins-Crumb', crumb: 'c1'}), {headers: {'Set-Cookie': 'JSESSIONID.x=s1; Path=/; HttpOnly'}});
    }
    if (path === '/me/descriptorByName/jenkins.security.ApiTokenProperty/generateNewToken') {
      if (mintStatus !== 200) return new Response('', {status: mintStatus});
      return Response.json({status: 'ok', data: {tokenName: 'Bankai', tokenUuid: 'u', tokenValue: '11' + 'a'.repeat(32)}});
    }
    throw new Error('unexpected ' + url);
  };
  return {requests, fetchImpl};
}

test('mints a token with the crumb and the session cookie the crumb belongs to', async () => {
  const {requests, fetchImpl} = fakeJenkins();
  const result = await mintApiToken('http://localhost:8085/', {fetchImpl, headers: {Authorization: 'Basic x'}, tokenName: 'Bankai Desktop (PC)'});
  assert.deepEqual(result, {username: 'alice', apiToken: '11' + 'a'.repeat(32), tokenUuid: 'u'});
  const post = requests.find(request => request.method === 'POST');
  assert.equal(post.headers['Jenkins-Crumb'], 'c1');
  assert.equal(post.headers.Cookie, 'JSESSIONID.x=s1');
  assert.equal(post.headers.Authorization, 'Basic x');
  assert.equal(new URLSearchParams(post.body).get('newTokenName'), 'Bankai Desktop (PC)');
});

test('works on a controller with CSRF protection off', async () => {
  const {requests, fetchImpl} = fakeJenkins({crumb: false});
  await mintApiToken('http://localhost:8080', {fetchImpl});
  assert.equal(Object.keys(requests.find(request => request.method === 'POST').headers).some(name => /crumb/i.test(name)), false);
});

test('refuses before sign-in and explains a refused token', async () => {
  await assert.rejects(mintApiToken('http://localhost:8080', {fetchImpl: fakeJenkins({signedIn: false}).fetchImpl}), /Sign in to Jenkins first/);
  await assert.rejects(mintApiToken('http://localhost:8080', {fetchImpl: fakeJenkins({mintStatus: 403}).fetchImpl}), /did not let this account/);
});

test('whoAmI treats anonymous as signed out', async () => {
  assert.deepEqual(await whoAmI('http://localhost:8080', {fetchImpl: fakeJenkins({signedIn: false}).fetchImpl}), {authenticated: false, name: 'anonymous'});
  assert.equal((await whoAmI('http://localhost:8080', {fetchImpl: fakeJenkins().fetchImpl})).authenticated, true);
});

test('names the token after this computer without odd characters', () => {
  assert.equal(tokenNameForThisComputer('DESKTOP-1 <x>'), 'Bankai Desktop (DESKTOP-1x)');
});
