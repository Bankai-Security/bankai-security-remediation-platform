// Where to download Bankai Desktop: a Windows installer and a universal (Apple Silicon and Intel) Mac disk image.
// Every Desktop release also carries them as Bankai-Setup.exe and Bankai-mac.dmg (see .github/workflows/deploy.yml and
// desktop-macos.yml), so these links always download the newest version directly instead of opening the releases page.
const LATEST_RELEASE_DOWNLOAD = 'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/';
export const LATEST_INSTALLER_URL = LATEST_RELEASE_DOWNLOAD + 'Bankai-Setup.exe';
export const LATEST_MAC_INSTALLER_URL = LATEST_RELEASE_DOWNLOAD + 'Bankai-mac.dmg';

export type DesktopPlatform = 'windows' | 'mac';

/** The visitor's desktop platform, by user agent: Mac for macOS, Windows for everything else. */
export function visitorDesktopPlatform(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent): DesktopPlatform {
  return /Macintosh|Mac OS X/i.test(userAgent) ? 'mac' : 'windows';
}

/**
 * The download link. A custom download server (VITE_BANKAI_DESKTOP_DOWNLOAD_URL) also learns where the visitor
 * came from, their project and, for a Mac, the platform; the GitHub links are left untouched, since GitHub ignores
 * those parameters.
 */
export function desktopDownloadHref(source: string, projectId?: string, platform: DesktopPlatform = 'windows'): string {
  const custom = import.meta.env.VITE_BANKAI_DESKTOP_DOWNLOAD_URL;
  if (!custom) return platform === 'mac' ? LATEST_MAC_INSTALLER_URL : LATEST_INSTALLER_URL;
  const url = new URL(custom);
  if (projectId) url.searchParams.set('project', projectId);
  url.searchParams.set('source', source);
  if (platform === 'mac') url.searchParams.set('platform', 'mac');
  return url.toString();
}

/** What a Mac user must do once while the Mac build is not yet notarized by Apple. */
export const MAC_BETA_NOTE = 'Mac beta, not yet notarized: the first time, right-click Bankai in Applications and choose Open.';

/** Opens an installed Bankai Desktop, optionally on a project. */
export function desktopDeepLink(projectId?: string): string {
  return projectId ? `bankai://open?project=${encodeURIComponent(projectId)}` : 'bankai://open';
}
