const { withCrumbs } = require('./jenkins-preflight.cjs');
const { directPullRequestJobName, directPullRequestPipelineConfigXml, pipelineUrl } = require('./jenkins-multibranch.cjs');

function folderName(repo) { return directPullRequestJobName(repo) + '-checks'; }
async function ensureFolder(credentials, repo, fetchJenkins) {
  const name = folderName(repo);
  const url = pipelineUrl(credentials.url, name);
  const marker = 'Bankai direct checks for ' + repo;
  const existing = await fetchJenkins(credentials, url + 'api/json?tree=_class,description');
  if (existing.ok) {
    const item = await existing.json();
    if (!String(item._class || '').toLowerCase().includes('folder') || item.description !== marker)
      throw new Error('The Jenkins checks folder name is already in use.');
    return {name, url, created:false};
  }
  if (existing.status !== 404) throw new Error('Could not verify the Jenkins checks folder.');
  const made = await fetchJenkins(credentials, credentials.url + '/createItem?name=' + name, {
    method:'POST', headers:{'Content-Type':'application/xml'}, body:'<com.cloudbees.hudson.plugins.folder.Folder><description>'+marker+'</description></com.cloudbees.hudson.plugins.folder.Folder>'});
  if (!made.ok) throw new Error('Could not create the Jenkins checks folder. Check Folder plugin and job-create permissions.');
  return {name,url,created:true};
}

async function prepareJob(credentials, input, fetchJenkins) {
  const {repo, pr, sha, token} = input;
  if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(sha) || !(token === null || typeof token === 'string' && /^[A-Za-z0-9_.-]{8,2048}$/.test(token))) throw new Error('Invalid direct checkout.');
  fetchJenkins = withCrumbs(credentials, fetchJenkins);
  const folder = await ensureFolder(credentials, repo, fetchJenkins);
  const id = 'bankai-checkout';
  if (token !== null) {
    const store = folder.url + 'credentials/store/folder/domain/_/';
    try {
      const entry = store + 'credential/' + id + '/';
      const exists = await fetchJenkins(credentials, entry + 'api/json');
      if (!exists.ok && exists.status !== 404) throw new Error();
      const xml = '<com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl><scope>GLOBAL</scope><id>'+id+'</id><description>Bankai temporary read-only checkout</description><username>x-access-token</username><password>'+token+'</password></com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl>';
      const saved = await fetchJenkins(credentials, exists.ok ? entry + 'config.xml' : store + 'createCredentials', {method:'POST',headers:{'Content-Type':'application/xml'}, body:xml});
      if (!saved.ok) throw new Error();
    } catch { throw new Error('Could not provision the folder checkout credential. Check Jenkins folder credential permissions.'); }
  }
  const name = 'PR-' + pr + '-' + sha;
  const url = pipelineUrl(folder.url, name);
  const xml = directPullRequestPipelineConfigXml(repo, pr, sha, token !== null);
  try {
    const existing = await fetchJenkins(credentials, url + 'config.xml');
    if (!existing.ok && existing.status !== 404) throw new Error('Could not verify the pinned job.');
    if (existing.ok && !(await existing.text()).includes('Bankai managed direct PR verification for '+repo+'.')) throw new Error('The Jenkins job name is already in use.');
    const write = await fetchJenkins(credentials, existing.ok ? url+'config.xml' : folder.url+'createItem?name='+name, {method:'POST',headers:{'Content-Type':'application/xml'},body:xml});
    if (!write.ok) throw new Error('Could not configure the pinned checkout job.');
    return {url};
  } finally {
    // Installation tokens expire after one hour. Delete or clear the Jenkins
    // copy immediately after job creation, including on setup failures.
    if (token !== null) {
      try {
        const store = folder.url + 'credentials/store/folder/domain/_/';
        const entry = store + 'credential/' + id + '/';
        const existingCredential = await fetchJenkins(credentials, entry + 'api/json');
        if (existingCredential.ok) {
          const deleted = await fetchJenkins(credentials, entry + 'doDelete', {method:'POST'});
          if (!deleted.ok) throw new Error('Could not remove the temporary GitHub checkout credential.');
        }
      } catch { /* the token expires within an hour and remains read only */ }
    }
  }
}

async function prepareDeploymentJob(credentials, input, fetchJenkins) {
  throw new Error('Deployment must use the explicitly selected Jenkins job configured to check out BANKAI_COMMIT_SHA.');
}
module.exports = {folderName, ensureFolder, prepareJob};
