const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bankaiDesktop', Object.freeze({
  openJenkins: (url, bounds) => ipcRenderer.invoke('bankai:open-jenkins', url, bounds),
  setJenkinsBrowserBounds: (bounds) => ipcRenderer.invoke('bankai:jenkins-browser-bounds', bounds),
  closeJenkinsBrowser: () => ipcRenderer.invoke('bankai:jenkins-browser-close'),
  onJenkinsBrowserNavigation: (callback) => {
    const listener = (_event, url) => callback(url);
    ipcRenderer.on('bankai:jenkins-browser-navigation', listener);
    return () => ipcRenderer.removeListener('bankai:jenkins-browser-navigation', listener);
  },
  openExternal: (url) => ipcRenderer.invoke('bankai:open-external', url),
  getJenkinsConnection: () => ipcRenderer.invoke('bankai:jenkins-get-connection'),
  connectJenkins: (input) => ipcRenderer.invoke('bankai:jenkins-connect', input),
  prepareJenkinsAutoConnect: (input) => ipcRenderer.invoke('bankai:jenkins-auto-prepare', input),
  finishJenkinsAutoConnect: (input) => ipcRenderer.invoke('bankai:jenkins-auto-finish', input),
  onJenkinsSetupProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('bankai:jenkins-setup-progress', listener);
    return () => ipcRenderer.removeListener('bankai:jenkins-setup-progress', listener);
  },
  notifySignedOut: () => ipcRenderer.invoke('bankai:notify-signed-out'),
  prepareDirectJob: (input) => ipcRenderer.invoke('bankai:jenkins-prepare-direct', input),
  ensureJenkinsPipeline: (enrollment) => ipcRenderer.invoke('bankai:jenkins-ensure-pipeline', enrollment),
  scanJenkinsMultibranch: (jobUrl) => ipcRenderer.invoke('bankai:jenkins-scan-multibranch', jobUrl),
  getJenkinsMultibranchIndexingStatus: (jobUrl, scan, includeLog) => ipcRenderer.invoke('bankai:jenkins-indexing-status', jobUrl, scan, includeLog),
  listJenkinsJobs: (repo) => ipcRenderer.invoke('bankai:jenkins-list-jobs', repo),
  disconnectJenkins: () => ipcRenderer.invoke('bankai:jenkins-disconnect'),
  runJenkinsJob: (url, parameters, correlationId) => ipcRenderer.invoke('bankai:jenkins-run-job', url, parameters, correlationId),
  resumeJenkinsJob: (jobUrl, buildUrl) => ipcRenderer.invoke('bankai:jenkins-resume-job', jobUrl, buildUrl),
  ensureVerificationExecutor: (repo, environment) => ipcRenderer.invoke('bankai:jenkins-ensure-executor', repo, environment),
  findRecentJenkinsBuild: (jobUrl, since, expectedCommitSha, runId) => ipcRenderer.invoke('bankai:jenkins-find-recent-build', jobUrl, since, expectedCommitSha, runId),
  getJenkinsJobParameters: (url) => ipcRenderer.invoke('bankai:jenkins-get-job-parameters', url),
  getJenkinsArtifact: (buildUrl, artifactPath) => ipcRenderer.invoke('bankai:jenkins-get-artifact', buildUrl, artifactPath),
  getJenkinsDeploymentVerification: (jobUrl, buildUrl, sha, environment) => ipcRenderer.invoke('bankai:jenkins-deployment-verification', jobUrl, buildUrl, sha, environment),
  getJenkinsBuildLog: (url) => ipcRenderer.invoke('bankai:jenkins-build-log', url),
  cancelJenkinsJob: (url) => ipcRenderer.invoke('bankai:jenkins-cancel-build', url),
  onJenkinsJobProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('bankai:jenkins-job-progress', listener);
    return () => ipcRenderer.removeListener('bankai:jenkins-job-progress', listener);
  },
  deviceId: ipcRenderer.sendSync('bankai:device-id'),
  platform: process.platform,
}));
