// Signs in to a user's own Jenkins with its own login page (password, GitHub, Google, SAML or any other SSO it uses)
// and creates Bankai's API token from that session. Bankai never sees the password, and the session is erased after.
const {mintApiToken, whoAmI, tokenNameForThisComputer} = require('./jenkins-token.cjs');

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

/** Top-level navigations stay on Jenkins or go to an HTTPS identity provider and back. */
function allowedSignInNavigation(jenkinsUrl, target) {
  try {
    const base = new URL(jenkinsUrl);
    const url = new URL(target);
    if (url.username || url.password) return false;
    if (url.origin === base.origin) return true;
    return url.protocol === 'https:';
  } catch { return false; }
}

/**
 * Opens Jenkins' login page in a modal window on a throwaway session, waits until the session is signed in, then
 * mints a token. Resolves {username, apiToken}; rejects if the user closes the window or takes over 10 minutes.
 */
async function signInAndMintToken({electron, parent, jenkinsUrl, timeoutMs = SIGN_IN_TIMEOUT_MS, pollMs = 1500}) {
  const {BrowserWindow, session} = electron;
  const base = jenkinsUrl.replace(/\/$/, '');
  const partition = `bankai-jenkins-signin-${Date.now()}`;
  const signInSession = session.fromPartition(partition, {cache: false});
  const sessionFetch = (url, options) => signInSession.fetch(url, {...options, credentials: 'include'});
  const window = new BrowserWindow({
    parent, modal: Boolean(parent), width: 520, height: 720, title: 'Sign in to Jenkins', autoHideMenuBar: true,
    webPreferences: {session: signInSession, contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: false},
  });
  window.webContents.setWindowOpenHandler(({url}) => {
    if (allowedSignInNavigation(base, url)) void window.loadURL(url);
    return {action: 'deny'};
  });
  const guard = (event, url) => { if (!allowedSignInNavigation(base, url)) event.preventDefault(); };
  window.webContents.on('will-navigate', guard);
  window.webContents.on('will-redirect', guard);

  let closed = false;
  window.on('closed', () => { closed = true; });
  try {
    await window.loadURL(`${base}/login?from=${encodeURIComponent('/')}`).catch(() => undefined);
    const deadline = Date.now() + timeoutMs;
    while (!closed && Date.now() < deadline) {
      const identity = await whoAmI(base, {fetchImpl: sessionFetch}).catch(() => ({authenticated: false}));
      if (identity.authenticated) {
        if (!closed) window.hide();
        return await mintApiToken(base, {fetchImpl: sessionFetch, tokenName: tokenNameForThisComputer()});
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    throw new Error(closed ? 'Jenkins sign-in was closed before it finished. Click Connect to try again.'
      : 'Jenkins sign-in timed out. Click Connect to try again.');
  } finally {
    if (!closed) window.destroy();
    await signInSession.clearStorageData().catch(() => undefined);
  }
}

module.exports = {signInAndMintToken, allowedSignInNavigation};
