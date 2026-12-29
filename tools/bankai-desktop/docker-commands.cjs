// Runs Docker commands for Bankai's local Jenkins and build agents.
const path = require('node:path');
const {dockerCli} = require('./docker-setup.cjs');

const COMMAND_TIMEOUT_MS = 15 * 60_000;
// The first image build downloads base images and packages, which takes well over ten minutes on a slow connection.
const BUILD_TIMEOUT_MS = 60 * 60_000;
const REMOVE_TIMEOUT_MS = 60_000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Runs one Docker command and returns its output. Image builds get a longer limit than every other command. */
function runDocker(args, {timeout = args[0] === 'build' ? BUILD_TIMEOUT_MS : COMMAND_TIMEOUT_MS, cli = dockerCli(),
  execFile = require('node:child_process').execFile} = {}) {
  // A fresh Docker install's credential helpers sit next to its CLI, which may not be on this process's PATH yet.
  const env = cli === 'docker' ? process.env : {...process.env, PATH: `${path.dirname(cli)}${path.delimiter}${process.env.PATH || ''}`};
  return new Promise((resolve, reject) => execFile(cli, args, {timeout, windowsHide: true, env}, (error, stdout, stderr) => {
    if (!error) return resolve(stdout);
    // Stopped by the limit: execFile's own message only repeats the command line.
    if (error.killed && !error.code) return reject(new Error(`"docker ${args[0]}" did not finish within ${Math.round(timeout / 60_000)} minutes, so Bankai stopped it. Check that Docker is responding, then try again.`));
    reject(new Error(String(stderr || error.message).slice(0, 500)));
  }));
}

/**
 * Removes the container called `name`, if there is one, and starts its replacement with `runArgs` (everything after
 * --name). A slow Docker keeps the name reserved while it finishes the removal, sometimes for minutes after `rm`
 * returned, so this waits until the name is free. Volumes are never removed.
 */
async function replaceContainer(docker, name, runArgs, {sleep = defaultSleep, attempts = 100, progress = () => {}} = {}) {
  let removeError = null;
  for (let i = 0; i < attempts; i++) {
    // A removal that failed leaves a dead container behind until it is removed again, so ask again once a minute.
    if (i % 20 === 0) {
      removeError = null;
      await docker(['rm', '-f', name], {timeout: REMOVE_TIMEOUT_MS}).catch(error => { removeError = error; });
    }
    if (!String(await docker(['ps', '-aq', '--filter', `name=^${name}$`], {timeout: REMOVE_TIMEOUT_MS})).trim()) {
      try { return await docker(['run', '-d', '--name', name, ...runArgs]); }
      // Docker can stop listing a container just before it releases the name.
      catch (error) { if (!/container name .* is already in use/i.test(error.message)) throw error; }
    }
    if (i === 0) progress('Waiting for Docker to remove the previous container…');
    await sleep(3000);
  }
  throw new Error(`Docker has not finished removing the old ${name} container, so Bankai could not start its replacement. Restart Docker Desktop, then click Connect again.`
    + (removeError ? ` Docker said: ${removeError.message}` : ''));
}

module.exports = {runDocker, replaceContainer, COMMAND_TIMEOUT_MS, BUILD_TIMEOUT_MS};
