// The macOS menu bar bridge (tools/bankai-desktop/preload.cjs → menu, built by mac-menu.cjs). The native menu sends
// in-app commands here, and the page reports who is signed in and which project page is open. Present only in Bankai
// Desktop on a Mac; the browser, Windows and older Desktop builds return null.

export type DesktopMenuContext = { signedIn: boolean; projectId: string | null; page: string | null };

export type DesktopMenu = {
  onCommand: (callback: (command: string) => void) => () => void;
  setContext: (context: DesktopMenuContext) => Promise<boolean>;
};

export const MENU_PROJECT_PAGES = ['workflow', 'overview', 'intake', 'triage', 'tickets', 'activity', 'history', 'jenkins'] as const;

export function desktopMenu(): DesktopMenu | null {
  const desktop = window.bankaiDesktop as { menu?: DesktopMenu; platform?: string } | undefined;
  if (!desktop?.menu || desktop.platform !== 'darwin') return null;
  return desktop.menu;
}

/** The open project and project page for a path, as the menu shows them. */
export function menuContextFor(pathname: string, signedIn: boolean): DesktopMenuContext {
  const match = /^\/workspace\/([\w-]{1,64})(?:\/([^/]+))?/.exec(pathname);
  const projectId = signedIn && match ? match[1] : null;
  const page = projectId && (MENU_PROJECT_PAGES as readonly string[]).includes(match?.[2] ?? '') ? match![2] : null;
  return { signedIn, projectId, page };
}

/**
 * Where an in-app menu command goes: a path to open, 'signOut', or null when the command does not apply now
 * (signed out, no open project, or an unknown command).
 */
export function menuCommandTarget(command: string, context: DesktopMenuContext): string | 'signOut' | null {
  switch (command) {
    case 'terms': return '/terms';
    case 'privacy': return '/privacy';
  }
  if (!context.signedIn) return null;
  switch (command) {
    case 'newProject': return '/projects/new';
    case 'newOrganization': return '/orgs/new';
    case 'accountSettings': return '/settings';
    case 'projects': return '/projects';
    case 'signOut': return 'signOut';
    case 'projectSettings': return context.projectId ? `/workspace/${context.projectId}/settings` : null;
  }
  const page = command.startsWith('page:') ? command.slice('page:'.length) : null;
  if (page && context.projectId && (MENU_PROJECT_PAGES as readonly string[]).includes(page)) return `/workspace/${context.projectId}/${page}`;
  return null;
}
