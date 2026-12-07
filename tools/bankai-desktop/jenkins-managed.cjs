const { pipelineConfigXml, pipelineUrl, repositoryName } = require('./jenkins-multibranch.cjs');

function validateEnrollment(input) {
  if (!input || !Number.isSafeInteger(input.repositoryId) || input.repositoryId < 1
    || !/^[A-Za-z0-9_-]{43}$/.test(input.secret || '')) throw new Error('Authorize repository access through Bankai before provisioning Jenkins.');
  repositoryName(input.repo);
  const broker = new URL(input.brokerUrl);
  if (broker.protocol !== 'https:' || broker.username || broker.password || broker.search || broker.hash
    || !broker.pathname.endsWith('/api/jenkins/repository-token')) throw new Error('Configure the public HTTPS Bankai token endpoint.');
  const controller = new URL(input.controllerUrl);
  if (controller.username || controller.password || controller.search || controller.hash || controller.pathname !== '/')
    throw new Error('Authorize this repository for the connected Jenkins controller.');
}
const escape = value => String(value).replace(/[<>&"']/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));

/** No Script Console access or global credential is needed. Reconciliation only touches our marker. */
async function ensureManagedRepository(credentials, input, fetchJenkins) {
  validateEnrollment(input);
  const plugins = await fetchJenkins(credentials, credentials.url.replace(/\/$/,'') + '/pluginManager/api/json?tree=plugins[shortName,active]');
  if (!plugins.ok) throw new Error('Jenkins must allow Bankai to check required plugins.');
  const installed = new Set((await plugins.json()).plugins.filter(p => p.active).map(p => p.shortName));
  const missing = ['bankai-credentials','github-branch-source','workflow-multibranch','cloudbees-folder'].filter(p => !installed.has(p));
  if (missing.length) throw new Error('Jenkins setup requires plugins: ' + missing.join(', ') + '.');
  const name = `bankai-repository-${input.repositoryId}`;
  const url = pipelineUrl(credentials.url, name);
  const marker = `Bankai managed repository ID ${input.repositoryId}`;
  const id = `bankai-repository-${input.repositoryId}-checkout`;
  const {owner, repository} = repositoryName(input.repo);
  const xml = pipelineConfigXml(owner, repository)
    .replace(/<description>.*?<\/description>/, `<description>${marker}</description>`)
    .replace(/<id>bankai-.*?<\/id>/, `<id>${name}</id>`).replace('<repository>'+repository+'</repository>', '<repository>'+repository+'</repository><credentialsId>'+id+'</credentialsId>')
    // Only same-repository PR heads are eligible remediation inputs.
    .replace(/<org\.jenkinsci\.plugins\.github__branch__source\.ForkPullRequestDiscoveryTrait>.*?<\/org\.jenkinsci\.plugins\.github__branch__source\.ForkPullRequestDiscoveryTrait>/, '');
  const existing = await fetchJenkins(credentials, url + 'config.xml');
  if (!existing.ok && existing.status !== 404) throw new Error('Could not inspect the managed repository pipeline.');
  const saved = existing.ok ? await existing.text() : null;
  if (saved !== null && (!saved.includes(`<description>${marker}</description>`) || !saved.includes('WorkflowMultiBranchProject')))
    throw new Error('The managed pipeline name is occupied by an unrelated Jenkins job.');
  // A new item starts disabled; it cannot anonymously index before its credential exists.
  if (!existing.ok) {
    const created = await fetchJenkins(credentials, credentials.url.replace(/\/$/,'') + '/createItem?name=' + name,
      {method:'POST',headers:{'Content-Type':'application/xml'},body:xml.replace('<actions/>','<actions/><disabled>true</disabled>')});
    if (!created.ok) throw new Error('Could not create the managed repository pipeline. Retry setup to reconcile it.');
  }
  const store = url + 'credentials/store/folder/domain/_/';
  const entry = store + 'credential/' + id + '/';
  const credential = await fetchJenkins(credentials, entry + 'api/json');
  if (!credential.ok && credential.status !== 404) throw new Error('Jenkins must allow managing credentials in this repository folder.');
  const credentialXml = `<security.bankai.jenkins.RepositoryCredentials plugin="bankai-credentials"><scope>GLOBAL</scope><id>${id}</id><description>Bankai repository-only renewable access</description><brokerUrl>${escape(input.brokerUrl)}</brokerUrl><controllerUrl>${escape(input.controllerUrl)}</controllerUrl><enrollmentSecret>${escape(input.secret)}</enrollmentSecret></security.bankai.jenkins.RepositoryCredentials>`;
  const stored = await fetchJenkins(credentials, credential.ok ? entry + 'config.xml' : store + 'createCredentials',
    {method:'POST',headers:{'Content-Type':'application/xml'},body:credentialXml});
  if (!stored.ok) throw new Error('Could not save renewable repository access in the Jenkins folder.');
  // Preserve folder credential properties when repairing the SCM configuration.
  const current = await fetchJenkins(credentials, url + 'config.xml');
  if (!current.ok) throw new Error('Could not verify the managed pipeline after saving credentials.');
  const currentXml = await current.text();
  const properties = currentXml.match(/<properties(?:\s[^>]*)?>[\s\S]*?<\/properties>/)?.[0] || '<properties/>';
  const enabledXml = xml.replace('<properties/>',properties).replace('<disabled>true</disabled>','');
  const configured = await fetchJenkins(credentials, url + 'config.xml',
    {method:'POST',headers:{'Content-Type':'application/xml'},body:enabledXml});
  if (!configured.ok) throw new Error('Could not configure authenticated repository discovery.');
  return {name,url,created:!existing.ok};
}
module.exports = { ensureManagedRepository, validateEnrollment };
