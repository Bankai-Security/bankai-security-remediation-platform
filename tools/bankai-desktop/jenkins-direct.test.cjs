const {test} = require('node:test');
const assert = require('node:assert/strict');
const {prepareJob} = require('./jenkins-direct.cjs');
for (const token of [null, 'ghs_test_checkout']) test('pins the exact revision for '+(token?'private':'public')+' checkout', async()=>{
  const calls=[];
  const fetcher=async (_,url,init={})=>{
    calls.push({url,...init});
    if(url.includes('-checks/api/json?tree=_class,description')) return Response.json({_class:'com.cloudbees.hudson.plugins.folder.Folder',description:'Bankai direct checks for owner/repo'});
    if(url.endsWith('/config.xml') && !init.method) return new Response(null,{status:404});
    if(url.includes('/credentials/') && url.endsWith('/api/json')) return new Response(null,{status:calls.filter(c=>c.url.includes('/credentials/') && c.url.endsWith('/api/json')).length === 1 ? 404 : 200});
    if(url.includes('/credentials/') && url.includes('/createCredentials')) return new Response(null,{status:200});
    if(url.endsWith('/config.xml')) return new Response(null,{status:404});
    return new Response(null,{status:['POST','DELETE'].includes(init.method)?200:404});
  };
  const sha='a'.repeat(40);
  const job=await prepareJob({url:'https://jenkins.example/ci'},{repo:'owner/repo',pr:3,sha,token},fetcher);
  assert.ok(job.url.endsWith('/job/PR-3-'+sha+'/'));
  const jobWrite=calls.find(c=>c.url.includes('/createItem?name=PR-'));
  const xml=jobWrite?.body || calls.find(c=>c.url.endsWith('/config.xml')&&c.method==='POST')?.body;
  assert.ok(xml.includes('<name>'+sha+'</name>') && xml.includes('refs/pull/3/head'));
  assert.ok(!xml.includes('BANKAI_PR_NUMBER'));
  assert.equal(xml.includes('<credentialsId>bankai-checkout'),Boolean(token));
  const stores=calls.filter(c=>c.url.includes('/credentials/'));
  if(token) {
    assert.ok(stores.every(c=>c.url.includes('-checks/credentials/store/folder/')));
    assert.ok(!xml.includes(token) && stores.some(c=>c.body?.includes(token)));
    const deleted=calls.find(c=>c.method==='POST' && c.url.endsWith('/credential/bankai-checkout/doDelete'));
    assert.ok(deleted, 'the Jenkins credential is deleted immediately after job configuration');
  } else assert.equal(stores.length,0);
});
