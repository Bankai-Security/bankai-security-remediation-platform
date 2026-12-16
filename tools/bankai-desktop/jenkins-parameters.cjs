/**
 * Jenkins learns a Pipeline job's parameters only after a build has run its Jenkinsfile. A pull request job that
 * branch indexing just created has none until that first automatic build. Wait for it instead of refusing the job,
 * but still refuse a job whose finished build declared no parameters.
 */
async function waitForJobParameters({readParameters, readJobState, sleep, attempts = 60, intervalMs = 5000}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const parameters = await readParameters();
    if (parameters.length > 0) return parameters;
    const state = await readJobState();
    const firstBuildPending = state.inQueue === true || state.lastBuild?.building === true;
    if (!firstBuildPending && state.lastCompletedBuild) throw new Error('The selected Jenkins job does not accept parameters.');
    await sleep(intervalMs);
  }
  throw new Error('Jenkins has not run its first build of this pull request job, so its parameters are not known yet. Check that branch indexing builds new pull requests, then retry.');
}

module.exports = { waitForJobParameters };
