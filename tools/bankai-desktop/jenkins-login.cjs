// The sign-in for the Jenkins Bankai runs on this computer (the managed controller), so the user can also open it in
// their own browser. Only the Jenkins Bankai set up has a password Bankai knows; a user's own Jenkins keeps theirs.

/** {url, username, password} of Bankai's own Jenkins from the saved connection record. */
function managedJenkinsLogin(saved) {
  if (!saved?.managed || typeof saved.adminPassword !== 'string' || !saved.adminPassword || typeof saved.username !== 'string' || typeof saved.url !== 'string') {
    throw new Error('Bankai shows sign-in details only for the Jenkins it set up on this computer.');
  }
  return {url: saved.url, username: saved.username, password: saved.adminPassword};
}

/** Copies `value`, then clears the clipboard after `ms` if it still holds `value` (anything copied since is kept). */
function copyThenClear({clipboard, value, ms = 60_000, schedule = setTimeout}) {
  clipboard.writeText(value);
  const timer = schedule(() => { if (clipboard.readText() === value) clipboard.writeText(''); }, ms);
  timer?.unref?.();
  return {copied: true, clearsInSeconds: Math.round(ms / 1000)};
}

module.exports = {managedJenkinsLogin, copyThenClear};
