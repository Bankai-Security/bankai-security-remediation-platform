import { describe, expect, it } from 'vitest';
import { DOCKER_INSTALL_URLS, JENKINS_INSTALL_URL, setupBlocker } from './setup-blockers';

describe('Connect Jenkins setup blockers', () => {
  it('turns "Docker is not installed" into a download button for this computer', () => {
    const mac = setupBlocker('Docker Desktop is not installed. Download Docker Desktop for Mac from https://www.docker.com/products/docker-desktop/, open it once, then click Connect again.', 'darwin');
    expect(mac).toMatchObject({ kind: 'docker-missing', link: { label: 'Download Docker Desktop for Mac', url: DOCKER_INSTALL_URLS.darwin } });
    expect(mac?.body).toContain('this Mac');
    const windows = setupBlocker('Docker Desktop could not be installed (installer exit code 1). Install Docker Desktop from docker.com, then click Connect again.', 'win32');
    expect(windows).toMatchObject({ kind: 'docker-missing', link: { url: DOCKER_INSTALL_URLS.win32 } });
    expect(setupBlocker('Install Docker, start it, then click Connect again.', 'linux')?.link?.url).toBe(DOCKER_INSTALL_URLS.linux);
  });

  it('asks to start Docker when it is installed but not running', () => {
    const stopped = setupBlocker('Docker Desktop did not start within 3 minutes. Open Docker Desktop, accept its terms if it asks, then click Connect again.', 'darwin');
    expect(stopped).toMatchObject({ kind: 'docker-stopped', link: null });
    expect(setupBlocker('Docker is running Windows containers. Right-click…', 'win32')?.body).toMatch(/Switch to Linux containers/);
  });

  it('offers the Jenkins download when a user-run Jenkins cannot be reached', () => {
    expect(setupBlocker('Jenkins is unreachable. Check that it is running and the address is correct, then reconnect from the Bankai Jenkins page.', 'darwin'))
      .toMatchObject({ kind: 'jenkins-unreachable', link: { label: 'Install Jenkins', url: JENKINS_INSTALL_URL } });
  });

  it('leaves every other error as it is', () => {
    expect(setupBlocker('Jenkins refused to create the Bankai CI agent node (HTTP 403).', 'darwin')).toBeNull();
    expect(setupBlocker(null, 'darwin')).toBeNull();
  });
});
