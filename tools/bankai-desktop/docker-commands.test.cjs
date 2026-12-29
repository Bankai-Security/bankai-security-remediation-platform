const test = require('node:test');
const assert = require('node:assert/strict');
const {runDocker, replaceContainer} = require('./docker-commands.cjs');

const conflict = new Error('docker: Error response from daemon: Conflict. The container name "/agent" is already in use by container "abc".');

test('only image builds get the longer time limit', async () => {
  const limits = {};
  const execFile = (_file, args, options, done) => { limits[args[0]] = options.timeout / 60_000; done(null, 'ok', ''); };
  for (const command of ['build', 'run', 'rm', 'ps']) assert.equal(await runDocker([command], {cli: 'docker', execFile}), 'ok');
  assert.deepEqual(limits, {build: 60, run: 15, rm: 15, ps: 15});
  await runDocker(['rm'], {cli: 'docker', timeout: 60_000, execFile});
  assert.equal(limits.rm, 1);
});

test('a command stopped by its limit says so without repeating its arguments', async () => {
  const execFile = (_file, args, _options, done) => done(Object.assign(new Error('Command failed: docker ' + args.join(' ')), {killed: true, code: null, signal: 'SIGTERM'}), '', '');
  await assert.rejects(runDocker(['run', '-e', 'PASSWORD=hidden'], {cli: 'docker', execFile}),
    error => /"docker run" did not finish within 15 minutes/.test(error.message) && !error.message.includes('hidden'));
});

test('a failed command reports what Docker said', async () => {
  const execFile = (_file, _args, _options, done) => done(Object.assign(new Error('Command failed'), {code: 1}), '', 'no such image');
  await assert.rejects(runDocker(['run'], {cli: 'docker', execFile}), /^Error: no such image$/);
});

test('a name Docker releases only after it stops listing the container is tried again', async () => {
  let runs = 0;
  const docker = async args => { if (args[0] === 'run' && ++runs < 3) throw conflict; return ''; };
  await replaceContainer(docker, 'agent', ['image'], {sleep: async () => {}});
  assert.equal(runs, 3);
});

test('any other start failure is reported at once', async () => {
  let runs = 0;
  const docker = async args => { if (args[0] === 'run') { runs++; throw new Error('Bind for 127.0.0.1:8085 failed: port is already allocated'); } return ''; };
  await assert.rejects(replaceContainer(docker, 'agent', ['image'], {sleep: async () => {}}), /port is already allocated/);
  assert.equal(runs, 1);
});

test('a failed removal is asked for again, and the last failure is reported', async () => {
  let removals = 0;
  const docker = async args => { if (args[0] === 'rm') { removals++; throw new Error('driver failed to remove root filesystem'); } return args[0] === 'ps' ? 'abc' : ''; };
  await assert.rejects(replaceContainer(docker, 'agent', ['image'], {sleep: async () => {}}), /old agent container.*driver failed to remove/);
  assert.equal(removals, 5);
});
