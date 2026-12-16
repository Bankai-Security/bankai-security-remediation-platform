// Keeps each repository's Bankai verification job identical to the pipeline this Desktop build ships. The job only ever
// runs Bankai's own managed script, so replacing an outdated or altered definition is the safe repair; running it as is
// is never allowed.
const {withCrumbs} = require('./jenkins-preflight.cjs');

const escapeXml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unescapeXml = value => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&');

function verificationJobXml({description, script}) {
  const parameters = [...script.matchAll(/string\(name: '([A-Z_]+)'\)/g)].map(([, parameter]) =>
    '<hudson.model.StringParameterDefinition><name>' + parameter + '</name></hudson.model.StringParameterDefinition>').join('');
  return '<flow-definition><description>' + escapeXml(description) + '</description>' +
    '<properties><hudson.model.ParametersDefinitionProperty><parameterDefinitions>' + parameters +
    '</parameterDefinitions></hudson.model.ParametersDefinitionProperty></properties><definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition">' +
    '<script>' + escapeXml(script) + '</script><sandbox>true</sandbox></definition><disabled>false</disabled></flow-definition>';
}

function matchesManaged(xml, script) {
  const installed = xml.match(/<script>([\s\S]*?)<\/script>/);
  return Boolean(installed) && unescapeXml(installed[1]).replace(/\r\n/g, '\n').trim() === script
    && xml.includes('class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition"') && /<sandbox>true<\/sandbox>/.test(xml);
}

/** Create the job, or replace its definition when it differs from the managed one. Returns whether it was replaced. */
async function syncVerificationJob(credentials, fetchJenkins, {url, name, description, script}) {
  const base = credentials.url.replace(/\/$/, '');
  const post = withCrumbs(credentials, fetchJenkins);
  const xml = verificationJobXml({description, script});
  const inspect = () => fetchJenkins(credentials, url + 'config.xml');
  let config = await inspect();
  let updated = false;
  if (config.status === 404) {
    const created = await post(credentials, base + '/createItem?name=' + encodeURIComponent(name), {method:'POST', headers:{'Content-Type':'application/xml'}, body:xml});
    if (!created.ok) throw new Error('Jenkins could not provision the verification executor.');
    config = await inspect();
  } else if (config.ok && !matchesManaged(await config.clone().text(), script)) {
    const replaced = await post(credentials, url + 'config.xml', {method:'POST', headers:{'Content-Type':'application/xml'}, body:xml});
    if (!replaced.ok) throw new Error(`Jenkins could not update the verification executor to this Bankai version (HTTP ${replaced.status}). Connect with an administrator API token, or delete the ${name} job and retry.`);
    updated = true;
    config = await inspect();
  }
  if (!config.ok) throw new Error('Jenkins could not inspect the trusted verification executor.');
  if (!matchesManaged(await config.text(), script)) throw new Error('The executor definition differs from the managed verification pipeline.');
  return {url, name, updated};
}

module.exports = {syncVerificationJob, verificationJobXml};
