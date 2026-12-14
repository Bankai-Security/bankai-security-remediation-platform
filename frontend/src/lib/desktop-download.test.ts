import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopDeepLink, desktopDownloadHref, LATEST_INSTALLER_URL, LATEST_MAC_INSTALLER_URL, visitorDesktopPlatform } from './desktop-download';

describe('desktop download links', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('downloads the newest installer straight from the latest GitHub release', () => {
    vi.stubEnv('VITE_BANKAI_DESKTOP_DOWNLOAD_URL', '');
    expect(LATEST_INSTALLER_URL).toBe('https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/Bankai-Setup.exe');
    expect(desktopDownloadHref('landing')).toBe(LATEST_INSTALLER_URL);
    expect(desktopDownloadHref('web-jenkins', 'p1')).toBe(LATEST_INSTALLER_URL);
  });

  it('downloads the newest Mac disk image for a Mac', () => {
    vi.stubEnv('VITE_BANKAI_DESKTOP_DOWNLOAD_URL', '');
    expect(LATEST_MAC_INSTALLER_URL).toBe('https://github.com/Bankai-Security/bankai-security-remediation-platform/releases/latest/download/Bankai-mac.dmg');
    expect(desktopDownloadHref('landing', undefined, 'mac')).toBe(LATEST_MAC_INSTALLER_URL);
    vi.stubEnv('VITE_BANKAI_DESKTOP_DOWNLOAD_URL', 'https://downloads.example.com/bankai');
    expect(desktopDownloadHref('landing', undefined, 'mac')).toBe('https://downloads.example.com/bankai?source=landing&platform=mac');
  });

  it('recognizes Mac visitors and treats everyone else as Windows', () => {
    expect(visitorDesktopPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe('mac');
    expect(visitorDesktopPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(visitorDesktopPlatform('')).toBe('windows');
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
