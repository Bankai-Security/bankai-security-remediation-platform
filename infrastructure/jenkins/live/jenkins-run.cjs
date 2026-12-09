// Live harness: install Jenkinsfile.verification the way Bankai Desktop does (main.cjs ensureVerificationExecutor),
// trigger it with parameters, wait for the build, and parse the archived report with Desktop's own parser.
// Usage: node jenkins-run.cjs <jenkinsUrl> <user> <token> <jobName> <paramsJson>
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.join(__dirname, '..', '..', '..', 'tools', 'bankai-desktop');
const {withCrumbs} = require(path.join(desktop, 'jenkins-preflight.cjs'));
const {parseVerificationReport} = require(path.join(desktop, 'jenkins-verification.cjs'));
const [url, user, token, job, paramsJson] = process.argv.slice(2);
const params = JSON.parse(paramsJson);
const raw = (_c, u, o = {}) => fetch(u, {...o, redirect:'manual', headers:{...(o.headers || {}), Authorization:'Basic ' + Buffer.from(user + ':' + token).toString('base64')}});
const request = withCrumbs({url}, raw);
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
(async () => {
  const template = fs.readFileSync(path.join(desktop, 'Jenkinsfile.verification'), 'utf8');
  const verifier = fs.readFileSync(path.join(__dirname, '..', 'verify-deployment.py'), 'utf8');
  const script = template.replace('BANKAI_VERIFIER_SOURCE_BASE64', Buffer.from(verifier).toString('base64')).replace(/\r\n/g, '\n').trim();
  const names = [...script.matchAll(/string\(name: '([A-Z_]+)'\)/g)].map(m => m[1]);
  const xml = '<flow-definition><description>live</description><properties><hudson.model.ParametersDefinitionProperty><parameterDefinitions>'
    + names.map(n => '<hudson.model.StringParameterDefinition><name>' + n + '</name></hudson.model.StringParameterDefinition>').join('')
    + '</parameterDefinitions></hudson.model.ParametersDefinitionProperty></properties><definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition"><script>'
    + esc(script) + '</script><sandbox>true</sandbox></definition><disabled>false</disabled></flow-definition>';
  const exists = await raw(null, `${url}/job/${job}/config.xml`);
  const write = await request(null, exists.ok ? `${url}/job/${job}/config.xml` : `${url}/createItem?name=${job}`, {method:'POST', headers:{'Content-Type':'application/xml'}, body:xml});
  if (!write.ok) throw new Error('job write HTTP ' + write.status);
  const queued = await request(null, `${url}/job/${job}/buildWithParameters`, {method:'POST', body:new URLSearchParams(params)});
  const queueUrl = queued.headers.get('location');
  if (!queueUrl) throw new Error('trigger HTTP ' + queued.status);
  let build;
  for (let i = 0; i < 400 && !build; i++) {
    const item = await (await raw(null, queueUrl.replace(/\/?$/, '/') + 'api/json')).json();
    if (item.cancelled) throw new Error('queue item cancelled');
    build = item.executable?.url; if (!build) await new Promise(r => setTimeout(r, 2000));
  }
  const api = build.replace('http://localhost:8080', url);
  let info;
  for (let i = 0; i < 600; i++) { info = await (await raw(null, api + 'api/json')).json(); if (!info.building) break; await new Promise(r => setTimeout(r, 3000)); }
  const log = await (await raw(null, api + 'consoleText')).text();
  const artifact = await raw(null, api + 'artifact/bankai-verification.json');
  console.log(JSON.stringify({build, result:info.result, archived:artifact.ok, logTail:log.split('\n').slice(-12).join('\n')}, null, 1));
  if (artifact.ok) {
    const text = await artifact.text();
    try { const r = parseVerificationReport(text, params.BANKAI_COMMIT_SHA, params.BANKAI_ENVIRONMENT);
      console.log('DESKTOP PARSE OK', JSON.stringify({deploymentOutcome:r.deploymentOutcome, failureClass:r.failureClass, failureCode:r.failureCode, verificationState:r.verificationState, failed:r.checks.filter(c=>!c.passed).map(c=>c.name)}));
    } catch (e) { console.log('DESKTOP PARSE REJECTED', e.message); }
  }
})().catch(e => { console.error('HARNESS ERROR', e.message); process.exit(2); });
