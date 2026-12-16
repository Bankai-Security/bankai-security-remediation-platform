const test = require('node:test');
const assert = require('node:assert/strict');
const { listJenkinsJobs } = require('./jenkins-job-listing.cjs');

test('descends into a multibranch pipeline and identifies its PR branch jobs', async () => {
  const responses = new Map([
    ['https://jenkins.example/ci', { jobs: [
      { name: 'bankai-owner-repo', url: 'https://jenkins.example/ci/job/bankai-owner-repo/', _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject' },
    ] }],
    ['https://jenkins.example/ci/job/bankai-owner-repo/', { jobs: [
      { name: 'PR-16', url: 'https://jenkins.example/ci/job/bankai-owner-repo/job/PR-16/', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', properties: [
        { _class: 'jenkins.branch.BranchJobProperty', branch: { head: { _class: 'org.jenkinsci.plugins.github_branch_source.PullRequestSCMHead', number: 16, name: 'remediation/sql-injection' } } },
      ] },
    ] }],
  ]);
  const jobs = await listJenkinsJobs({ url: 'https://jenkins.example/ci' }, async (url) => responses.get(url));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].supportsPullRequests, true);
  assert.equal(jobs[1].supportsPullRequests, true);
  assert.equal(jobs[1].pullRequestNumber, 16);
  assert.equal(jobs[1].branchName, 'remediation/sql-injection');
});

test('recognizes a discovered PR-10 job when Jenkins omits its branch metadata', async () => {
  const responses = new Map([
    ['https://jenkins.example/', { jobs: [
      { name: 'bankai-owner-repo', url: 'https://jenkins.example/job/bankai-owner-repo/', _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject' },
    ] }],
    ['https://jenkins.example/job/bankai-owner-repo/', { jobs: [
      { name: 'PR-10', url: 'https://jenkins.example/job/bankai-owner-repo/job/PR-10/', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', properties: [] },
    ] }],
  ]);
  const jobs = await listJenkinsJobs({ url: 'https://jenkins.example/' }, async (url) => responses.get(url));
  assert.equal(jobs[1].supportsPullRequests, true);
  assert.equal(jobs[1].pullRequestNumber, 10);
  assert.equal(jobs[1].branchName, 'PR-10');
});

test('scopes a repository listing to its multibranch parent', async () => {
  const responses = new Map([
    ['https://jenkins.example/', { jobs: [
      { name: 'bankai-owner-repo', url: 'https://jenkins.example/job/bankai-owner-repo/', _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject' },
      { name: 'bankai-owner-other', url: 'https://jenkins.example/job/bankai-owner-other/', _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject' },
    ] }],
    ['https://jenkins.example/job/bankai-owner-repo/', { jobs: [
      { name: 'PR-42', url: 'https://jenkins.example/job/bankai-owner-repo/job/PR-42/', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', properties: [] },
    ] }],
    ['https://jenkins.example/job/bankai-owner-other/', { jobs: [
      { name: 'PR-9', url: 'https://jenkins.example/job/bankai-owner-other/job/PR-9/', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', properties: [] },
    ] }],
  ]);
  const jobs = await listJenkinsJobs({ url: 'https://jenkins.example/' }, async (url) => responses.get(url), 'owner/repo');
  assert.deepEqual(jobs.map((job) => job.name), ['bankai-owner-repo']);
});
