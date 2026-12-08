const { createHash } = require('node:crypto');

function repositoryName(repo) {
  const parts = typeof repo === 'string' ? repo.split('/') : [];
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new Error('Connect a GitHub repository to this Bankai project before setting up Jenkins.');
  }
  const [owner, repository] = parts;
  const name = `bankai-${owner}-${repository}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100);
  return { owner, repository, name };
}

function xmlEscape(value) {
  return String(value).replace(/[<>&"']/g, (character) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]);
}

function directPullRequestJobName(repo) {
  const { owner, repository } = repositoryName(repo);
  const base = `bankai-pr-${owner}-${repository}`.replace(/[^A-Za-z0-9_.-]/g, '-');
  const suffix = createHash('sha256').update(`${owner.toLowerCase()}/${repository.toLowerCase()}`).digest('hex').slice(0, 8);
  return `${base.slice(0, 90)}-${suffix}`;
}

function pipelineUrl(jenkinsUrl, name) {
  return `${jenkinsUrl.replace(/\/$/, '')}/job/${encodeURIComponent(name)}/`;
}

function pipelineConfigXml(owner, repository) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject plugin="workflow-multibranch"><actions/><description>Created by Bankai for ${owner}/${repository}</description><properties/><folderViews class="jenkins.branch.MultiBranchProjectViewHolder"><owner class="org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject" reference="../.."/></folderViews><healthMetrics/><icon class="jenkins.branch.MetadataActionFolderIcon"/><orphanedItemStrategy class="com.cloudbees.hudson.plugins.folder.computed.DefaultOrphanedItemStrategy"><pruneDeadBranches>true</pruneDeadBranches><daysToKeep>-1</daysToKeep><numToKeep>-1</numToKeep><abortBuilds>true</abortBuilds></orphanedItemStrategy><triggers/><sources class="jenkins.branch.MultiBranchProject$BranchSourceList"><owner class="org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject" reference="../.."/><data><jenkins.branch.BranchSource><source class="org.jenkinsci.plugins.github_branch_source.GitHubSCMSource"><id>bankai-${owner}-${repository}</id><repoOwner>${owner}</repoOwner><repository>${repository}</repository><credentialsId>bankai-repository-checkout</credentialsId><traits><io.jenkins.plugins.checks.github.status.GitHubSCMSourceStatusChecksTrait plugin="github-checks"><name>Bankai</name><skip>true</skip><skipNotifications>true</skipNotifications></io.jenkins.plugins.checks.github.status.GitHubSCMSourceStatusChecksTrait><org.jenkinsci.plugins.github__branch__source.BranchDiscoveryTrait><strategyId>1</strategyId></org.jenkinsci.plugins.github__branch__source.BranchDiscoveryTrait><org.jenkinsci.plugins.github__branch__source.OriginPullRequestDiscoveryTrait><strategyId>1</strategyId></org.jenkinsci.plugins.github__branch__source.OriginPullRequestDiscoveryTrait><org.jenkinsci.plugins.github__branch__source.ForkPullRequestDiscoveryTrait><strategyId>0</strategyId><trust class="org.jenkinsci.plugins.github_branch_source.ForkPullRequestDiscoveryTrait$TrustPermission"/></org.jenkinsci.plugins.github__branch__source.ForkPullRequestDiscoveryTrait></traits></source><strategy class="jenkins.branch.DefaultBranchPropertyStrategy"><properties class="empty-list"/></strategy></jenkins.branch.BranchSource></data></sources><factory class="org.jenkinsci.plugins.workflow.multibranch.WorkflowBranchProjectFactory"><owner class="org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject" reference="../.."/><scriptPath>Jenkinsfile</scriptPath></factory></org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject>`;
}

function directPullRequestPipelineUrl(jenkinsUrl, repo) {
  return pipelineUrl(jenkinsUrl, directPullRequestJobName(repo));
}

function directPullRequestPipelineConfigXml(repo, pr, sha, privateRepo) {
  const { owner, repository } = repositoryName(repo);
  if (!Number.isSafeInteger(pr) || pr < 1 || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid PR revision.');
  const remote = xmlEscape(`https://github.com/${owner}/${repository}.git`);
  const description = xmlEscape(`Bankai managed direct PR verification for ${owner}/${repository}. Uses Git refs and does not call the GitHub API.`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<flow-definition plugin="workflow-job"><actions/><description>${description}</description><keepDependencies>false</keepDependencies><properties/><definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps"><scm class="hudson.plugins.git.GitSCM" plugin="git"><configVersion>2</configVersion><userRemoteConfigs><hudson.plugins.git.UserRemoteConfig><url>${remote}</url>${privateRepo ? '<credentialsId>bankai-checkout</credentialsId>' : ''}<refspec>+refs/pull/${pr}/head:refs/remotes/origin/bankai/pr/${pr}</refspec></hudson.plugins.git.UserRemoteConfig></userRemoteConfigs><branches><hudson.plugins.git.BranchSpec><name>${sha}</name></hudson.plugins.git.BranchSpec></branches><doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations><submoduleCfg class="empty-list"/><extensions><hudson.plugins.git.extensions.impl.CloneOption><shallow>false</shallow><noTags>true</noTags><reference></reference><timeout>10</timeout><honorRefspec>true</honorRefspec></hudson.plugins.git.extensions.impl.CloneOption></extensions></scm><scriptPath>Jenkinsfile</scriptPath><lightweight>false</lightweight></definition><disabled>false</disabled></flow-definition>`;
}

function directPullRequestDeploymentConfigXml(repo, pr, sha, privateRepo) {
  const { owner, repository } = repositoryName(repo);
  if (!Number.isSafeInteger(pr) || pr < 1 || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid PR revision.');
  const remote = xmlEscape(`https://github.com/${owner}/${repository}.git`);
  const description = xmlEscape(`Bankai managed deployment for ${owner}/${repository}, pinned to PR #${pr} commit ${sha}.`);
  const trustedJenkinsfile = `${remote}/blob/${sha}/Jenkinsfile`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<flow-definition plugin="workflow-job"><actions/><description>${description}</description><keepDependencies>false</keepDependencies><properties/><definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps"><scm class="hudson.plugins.git.GitSCM" plugin="git"><configVersion>2</configVersion><userRemoteConfigs><hudson.plugins.git.UserRemoteConfig><url>${remote}</url>${privateRepo ? '<credentialsId>bankai-checkout</credentialsId>' : ''}<refspec>+refs/pull/${pr}/head:refs/remotes/origin/bankai/pr/${pr}</refspec></hudson.plugins.git.UserRemoteConfigs><branches><hudson.plugins.git.BranchSpec><name>${sha}</name></hudson.plugins.git.BranchSpec></branches><doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations><submoduleCfg class="empty-list"/><extensions><hudson.plugins.git.extensions.impl.CloneOption><shallow>false</shallow><noTags>true</noTags><reference></reference><timeout>10</timeout><honorRefspec>true</honorRefspec></hudson.plugins.git.extensions.impl.CloneOption></extensions></scm><scriptPath></scriptPath><lightweight>false</lightweight></definition><disabled>false</disabled></flow-definition>`;
}

function jobsForRepository(jobs, jenkinsUrl, repo) {
  const { name } = repositoryName(repo);
  const directName = directPullRequestJobName(repo);
  const root = new URL(pipelineUrl(jenkinsUrl, name));
  const direct = new URL(pipelineUrl(jenkinsUrl, directName));
  const rootPath = root.pathname.replace(/\/+$/, '');
  const directPath = direct.pathname.replace(/\/+$/, '');
  return jobs.filter((job) => {
    try {
      const candidate = new URL(job.url);
      const path = candidate.pathname.replace(/\/+$/, '');
      return candidate.origin === root.origin && (path === directPath || path === rootPath || path.startsWith(`${rootPath}/job/`));
    } catch { return false; }
  });
}

module.exports = { repositoryName, pipelineUrl, pipelineConfigXml, jobsForRepository, directPullRequestJobName, directPullRequestPipelineUrl, directPullRequestPipelineConfigXml, directPullRequestDeploymentConfigXml };
