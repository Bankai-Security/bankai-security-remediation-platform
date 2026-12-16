// SCMRevisionAction.pullHash describes PR input, not necessarily the revision
// checked out by a merge build. Only checkout evidence establishes CI identity.
function getJenkinsBuildCommit(build) {
  const actions = Array.isArray(build?.actions) ? build.actions : [];
  const revisions = new Set(actions.map(action => action?.lastBuiltRevision?.SHA1)
    .filter(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha))
    .map(sha => sha.toLowerCase()));
  return revisions.size === 1 ? [...revisions][0] : null;
}
async function findMatchingBuild(readPage, threshold, sha, runId) {
  const size = 100;
  for (let offset = 0; ; offset += size) {
    const builds = await readPage(offset, size);
    for (const build of builds) {
      if (!build.url || !Number.isFinite(build.timestamp) || build.timestamp < threshold - 10000) continue;
      const parameters = (build.actions ?? []).flatMap(action => action.parameters ?? []);
      const matches = runId
        ? parameters.some(p => p.name === "BANKAI_RUN_ID" && p.value === runId) &&
          parameters.some(p => p.name === "BANKAI_COMMIT_SHA" && p.value === sha)
        : getJenkinsBuildCommit(build) === sha.toLowerCase();
      if (matches) return build;
    }
    if (builds.length < size) return null;
  }
}
module.exports = { getJenkinsBuildCommit, findMatchingBuild };
