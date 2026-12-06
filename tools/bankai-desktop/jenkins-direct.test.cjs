const {test} = require('node:test');
const assert = require('node:assert/strict');
const {prepareJob} = require('./jenkins-direct.cjs');
for (const token of [null, 'ghs_test_checkout']) test('pins the exact revision for '+(token?'private':'public')+' checkout', async()=>{
  const calls=[];
  const fetcher=async (_,url,init={})=>{
    calls.push({url,...init});
    return new Response(null,{status:init.method==='POST'?200:404});
  };
  const sha='a'.repeat(40);
  const job=await prepareJob({url:'https://jenkins.example/ci'},{repo:'owner/repo',pr:3,sha,token},fetcher);
  assert.ok(job.url.endsWith('/job/PR-3-'+sha+'/'));
  const xml=calls.at(-1).body;
  assert.ok(xml.includes('<name>'+sha+'</name>') && xml.includes('refs/pull/3/head'));
  assert.ok(!xml.includes('BANKAI_PR_NUMBER'));
  assert.equal(xml.includes('<credentialsId>bankai-checkout'),Boolean(token));
  const stores=calls.filter(c=>c.url.includes('/credentials/'));
  if(token) {
    assert.ok(stores.every(c=>c.url.includes('-checks/credentials/store/folder/')));
    assert.ok(!xml.includes(token) && stores.some(c=>c.body?.includes(token)));
  } else assert.equal(stores.length,0);
});
