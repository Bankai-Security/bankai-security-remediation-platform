const test = require('node:test');
const assert = require('node:assert/strict');
const { getJenkinsBuildCommit } = require('./jenkins-revision.cjs');
const head = 'a'.repeat(40), merge = 'b'.repeat(40);
test('reports actual merge checkout instead of the source PR hash', () => {
  assert.equal(getJenkinsBuildCommit({actions:[{revision:{pullHash:head}}, {lastBuiltRevision:{SHA1:merge}}]}), merge);
});
test('PR metadata alone cannot prove checkout', () => {
  assert.equal(getJenkinsBuildCommit({actions:[{revision:{pullHash:head}}]}), null);
});
test('rejects ambiguous multiple repository checkout evidence', () => {
  assert.equal(getJenkinsBuildCommit({actions:[{lastBuiltRevision:{SHA1:head}}, {lastBuiltRevision:{SHA1:merge}}]}), null);
});
test('accepts repeated evidence for the same revision', () => {
  assert.equal(getJenkinsBuildCommit({actions:[{lastBuiltRevision:{SHA1:head}}, {lastBuiltRevision:{SHA1:head.toUpperCase()}}]}), head);
});
