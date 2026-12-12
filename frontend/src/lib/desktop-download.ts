// Where to download Bankai Desktop. Only a Windows installer is released today.
const RELEASES_URL = 'https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest';

export function desktopDownloadUrl(): string {
  return import.meta.env.VITE_BANKAI_DESKTOP_DOWNLOAD_URL || RELEASES_URL;
}

/** The download link tagged with where the visitor came from (and their project, when known). */
export function desktopDownloadHref(source: string, projectId?: string): string {
  const url = new URL(desktopDownloadUrl());
  if (projectId) url.searchParams.set('project', projectId);
  url.searchParams.set('source', source);
  return url.toString();
}

/** Opens an installed Bankai Desktop, optionally on a project. */
export function desktopDeepLink(projectId?: string): string {
  return projectId ? `bankai://open?project=${encodeURIComponent(projectId)}` : 'bankai://open';
}
