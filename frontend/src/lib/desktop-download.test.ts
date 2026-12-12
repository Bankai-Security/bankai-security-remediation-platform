import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopDeepLink, desktopDownloadHref, LATEST_INSTALLER_URL } from './desktop-download';

describe('desktop download links', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('downloads the newest installer straight from the latest GitHub release', () => {
    vi.stubEnv('VITE_BANKAI_DESKTOP_DOWNLOAD_URL', '');
    expect(LATEST_INSTALLER_URL).toBe('https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/Bankai-Setup.exe');
    expect(desktopDownloadHref('landing')).toBe(LATEST_INSTALLER_URL);
    expect(desktopDownloadHref('web-jenkins', 'p1')).toBe(LATEST_INSTALLER_URL);
  });

  it('tags a custom download server with the source and project', () => {
    vi.stubEnv('VITE_BANKAI_DESKTOP_DOWNLOAD_URL', 'https://downloads.example.com/bankai');
    expect(desktopDownloadHref('web-jenkins', 'p1')).toBe('https://downloads.example.com/bankai?project=p1&source=web-jenkins');
  });

  it('opens an installed Desktop on a project', () => {
    expect(desktopDeepLink('p 1')).toBe('bankai://open?project=p%201');
    expect(desktopDeepLink()).toBe('bankai://open');
  });
});
