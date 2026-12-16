const {test} = require('node:test');
const assert = require('node:assert/strict');
const {waitForJobParameters} = require('./jenkins-parameters.cjs');

const noSleep = async () => {};
const params = [{name:'BANKAI_RUN_ID'}];

test('waits for the first build of a new pipeline job to register its parameters', async () => {
  const reads = [[], [], params];
  const states = [{inQueue:true}, {lastBuild:{building:true}}];
  const result = await waitForJobParameters({readParameters:async () => reads.shift(), readJobState:async () => states.shift() ?? {}, sleep:noSleep});
  assert.deepEqual(result, params);
});

test('refuses a job whose finished build still declares no parameters', async () => {
  await assert.rejects(waitForJobParameters({readParameters:async () => [], readJobState:async () => ({lastCompletedBuild:{number:1}, lastBuild:{building:false}}), sleep:noSleep}),
    /does not accept parameters/);
});

test('gives up with a clear message when Jenkins never builds the new job', async () => {
  await assert.rejects(waitForJobParameters({readParameters:async () => [], readJobState:async () => ({}), sleep:noSleep, attempts:3}),
    /has not run its first build/);
});

test('returns at once when the job already declares parameters', async () => {
  let states = 0;
  assert.deepEqual(await waitForJobParameters({readParameters:async () => params, readJobState:async () => { states++; return {}; }, sleep:noSleep}), params);
  assert.equal(states, 0);
});
