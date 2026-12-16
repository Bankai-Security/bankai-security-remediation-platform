const {test} = require('node:test');
const assert = require('node:assert/strict');
const {findMatchingBuild} = require('./jenkins-revision.cjs');

test('recovers an earlier build that finishes last across history pages', async () => {
  const sha = 'a'.repeat(40);
  const builds = Array.from({length:105}, (_,i) => ({
    url:'https://ci/job/review/' + (105-i) + '/', timestamp:2000-i,
    duration:i === 104 ? 5000 : 1, actions:[{parameters:[
      {name:'BANKAI_RUN_ID',value:i===104?'wanted':'other'}, {name:'BANKAI_COMMIT_SHA',value:sha}]}]
  }));
  const match = await findMatchingBuild((offset, size) => builds.slice(offset, offset+size), 0, sha, 'wanted');
  assert.equal(match.url, builds[104].url);
});
