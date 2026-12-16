// bankai:// links that finish in the system browser and must reopen Bankai Desktop on the right page.

/**
 * bankai://settings?github_account=connected|error (or jira_account), sent when an account connect finishes in the
 * browser. Returns the Account Settings route to open, keeping only known status values, or null for other links.
 */
function settingsFromDeepLink(value) {
  try {
    const link = new URL(value);
    if (link.protocol !== 'bankai:' || link.hostname !== 'settings') return null;
    const query = new URLSearchParams();
    for (const key of ['github_account', 'jira_account']) {
      const status = link.searchParams.get(key);
      if (status === 'connected' || status === 'error') query.set(key, status);
    }
    const rest = query.toString();
    return `/settings${rest ? `?${rest}` : ''}`;
  } catch { return null; }
}

module.exports = {settingsFromDeepLink};
