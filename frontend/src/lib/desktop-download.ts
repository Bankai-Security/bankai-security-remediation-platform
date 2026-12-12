// Where to download Bankai Desktop. Only a Windows installer is released today.
// Every Desktop release also carries its installer as Bankai-Setup.exe (see .github/workflows/deploy.yml), so this
// link always downloads the newest version directly instead of opening the releases page.
export const LATEST_INSTALLER_URL =
  'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/Bankai-Setup.exe';

export function desktopDownloadUrl(): string {
  return import.meta.env.VITE_BANKAI_DESKTOP_DOWNLOAD_URL || LATEST_INSTALLER_URL;
}

/**
 * The download link. A custom download server (VITE_BANKAI_DESKTOP_DOWNLOAD_URL) also learns where the visitor
 * came from and their project; the GitHub installer link is left untouched, since GitHub ignores those parameters.
 */
export function desktopDownloadHref(source: string, projectId?: string): string {
  const custom = import.meta.env.VITE_BANKAI_DESKTOP_DOWNLOAD_URL;
  if (!custom) return LATEST_INSTALLER_URL;
  const url = new URL(custom);
  if (projectId) url.searchParams.set('project', projectId);
  url.searchParams.set('source', source);
  return url.toString();
}

/** Opens an installed Bankai Desktop, optionally on a project. */
export function desktopDeepLink(projectId?: string): string {
  return projectId ? `bankai://open?project=${encodeURIComponent(projectId)}` : 'bankai://open';
}
