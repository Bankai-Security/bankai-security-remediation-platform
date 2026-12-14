// Turns the Docker and Jenkins errors Bankai Desktop raises during Connect Jenkins into something to do about them:
// a short explanation and a button to the right install page for this computer, instead of a raw error message.
// Matching on the message keeps it working with every installed Desktop version, old ones included.

export type DesktopPlatform = 'darwin' | 'win32' | 'linux' | string | undefined;

export const DOCKER_INSTALL_URLS = {
  darwin: 'https://docs.docker.com/desktop/setup/install/mac-install/',
  win32: 'https://docs.docker.com/desktop/setup/install/windows-install/',
  linux: 'https://docs.docker.com/desktop/setup/install/linux/',
} as const;

export const JENKINS_INSTALL_URL = 'https://www.jenkins.io/download/';

export type SetupBlocker = {
  kind: 'docker-missing' | 'docker-stopped' | 'jenkins-unreachable';
  title: string;
  body: string;
  link: { label: string; url: string } | null;
};

export function dockerInstallUrl(platform: DesktopPlatform): string {
  return platform === 'darwin' ? DOCKER_INSTALL_URLS.darwin : platform === 'linux' ? DOCKER_INSTALL_URLS.linux : DOCKER_INSTALL_URLS.win32;
}

/** The blocker an error message describes, or null for any other error (shown as it is). */
export function setupBlocker(message: string | null | undefined, platform: DesktopPlatform): SetupBlocker | null {
  if (!message) return null;
  const computer = platform === 'darwin' ? 'Mac' : 'computer';
  if (/Docker Desktop is not installed|Install Docker, start it|Docker Desktop could not be installed|Could not download Docker Desktop|not signed by Docker Inc/i.test(message)) {
    return {
      kind: 'docker-missing',
      title: 'Install Docker Desktop',
      body: `Bankai runs its own Jenkins in Docker on this ${computer}. Install Docker Desktop, open it once to accept its terms, then click Connect Jenkins.`,
      link: { label: platform === 'darwin' ? 'Download Docker Desktop for Mac' : platform === 'linux' ? 'Download Docker Desktop for Linux' : 'Download Docker Desktop for Windows', url: dockerInstallUrl(platform) },
    };
  }
  if (/Docker Desktop did not start|Docker is running Windows containers/i.test(message)) {
    return {
      kind: 'docker-stopped',
      title: 'Start Docker Desktop',
      body: /Windows containers/i.test(message)
        ? 'Docker is set to Windows containers. Right-click the Docker icon in the taskbar, choose "Switch to Linux containers", then click Connect Jenkins.'
        : `Docker Desktop is installed but isn't running. Open Docker Desktop, accept its terms if it asks, wait until it says it's running, then click Connect Jenkins.`,
      link: null,
    };
  }
  if (/Jenkins is unreachable/i.test(message)) {
    return {
      kind: 'jenkins-unreachable',
      title: "Can't reach your Jenkins",
      body: 'Check that your Jenkins is running and its address is right. If you have no Jenkins yet, install it, or disconnect and let Bankai run its own.',
      link: { label: 'Install Jenkins', url: JENKINS_INSTALL_URL },
    };
  }
  return null;
}
