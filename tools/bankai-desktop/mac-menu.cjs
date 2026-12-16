// Bankai's native macOS menu bar. Windows draws its menus in the page (window-chrome.cjs); a Mac keeps them in the
// system menu bar, with the usual Bankai / File / Edit / View / Go / Window / Help layout and ⌘ shortcuts. This module
// only builds the template, so it can be tested without Electron.

const REPOSITORY_URL = 'https://github.com/Bankai-Security/bankai-security-remediation-platform';

// The project pages, in the same order and with the same ⌘1–⌘8 shortcuts as the Windows Go menu.
const PROJECT_PAGES = Object.freeze([
  ['workflow', 'Remediation Workflow'],
  ['overview', 'Overview'],
  ['intake', 'Report Intake'],
  ['triage', 'AI Triage'],
  ['tickets', 'Tickets'],
  ['activity', 'Activity'],
  ['history', 'History'],
  ['jenkins', 'Jenkins'],
].map(([path, label]) => Object.freeze({ path, label })));

// Commands the page carries out, because they move inside the signed-in app (frontend DesktopMenuBridge).
const PAGE_COMMANDS = Object.freeze([
  'newProject', 'newOrganization', 'accountSettings', 'projectSettings', 'signOut', 'projects', 'terms', 'privacy',
  ...PROJECT_PAGES.map((page) => `page:${page.path}`),
]);

const SIGNED_OUT = Object.freeze({ signedIn: false, projectId: null, page: null });

/** What the page reports about itself, checked before it can change the menu. Anything malformed means signed out. */
function menuContext(value) {
  if (!value || typeof value !== 'object') return SIGNED_OUT;
  const signedIn = value.signedIn === true;
  const projectId = signedIn && typeof value.projectId === 'string' && /^[\w-]{1,64}$/.test(value.projectId) ? value.projectId : null;
  const page = projectId && PROJECT_PAGES.some((entry) => entry.path === value.page) ? value.page : null;
  return { signedIn, projectId, page };
}

/**
 * The menu template. `actions` carries out each item: send(command) for page commands, plus zoom(direction),
 * reload(), back(), forward(), checkForUpdates() and openExternal(url).
 */
function macMenuTemplate({ appName = 'Bankai', context = SIGNED_OUT, actions }) {
  const { signedIn, projectId, page } = menuContext(context);
  const send = (command) => () => actions.send(command);
  return [
    { label: appName, submenu: [
      { role: 'about', label: `About ${appName}` },
      { label: 'Check for Updates…', click: () => actions.checkForUpdates() },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'Cmd+,', enabled: signedIn, click: send('accountSettings') },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide', label: `Hide ${appName}` },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit', label: `Quit ${appName}` },
    ] },
    { label: 'File', submenu: [
      { label: 'New Project…', accelerator: 'Cmd+N', enabled: signedIn, click: send('newProject') },
      { label: 'New Organization…', enabled: signedIn, click: send('newOrganization') },
      { type: 'separator' },
      { label: 'Project Settings', enabled: Boolean(projectId), click: send('projectSettings') },
      { type: 'separator' },
      { label: 'Sign Out', enabled: signedIn, click: send('signOut') },
      { type: 'separator' },
      // Closing hides the window; Bankai keeps running from the menu bar icon, as on Windows from the tray.
      { role: 'close', label: 'Close Window' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Reload', accelerator: 'Cmd+R', click: () => actions.reload() },
      { type: 'separator' },
      { label: 'Actual Size', accelerator: 'Cmd+0', click: () => actions.zoom(0) },
      { label: 'Zoom In', accelerator: 'Cmd+=', click: () => actions.zoom(1) },
      // ⌘+ (Shift+=) zooms too, as in Safari; hidden so the menu shows one Zoom In.
      { label: 'Zoom In', accelerator: 'Cmd+Plus', visible: false, acceleratorWorksWhenHidden: true, click: () => actions.zoom(1) },
      { label: 'Zoom Out', accelerator: 'Cmd+-', click: () => actions.zoom(-1) },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ] },
    { label: 'Go', submenu: [
      { label: 'Back', accelerator: 'Cmd+[', click: () => actions.back() },
      { label: 'Forward', accelerator: 'Cmd+]', click: () => actions.forward() },
      { type: 'separator' },
      { label: 'All Projects', accelerator: 'Cmd+Shift+O', enabled: signedIn, click: send('projects') },
      { type: 'separator' },
      ...PROJECT_PAGES.map((entry, index) => ({
        label: entry.label, accelerator: `Cmd+${index + 1}`, type: 'checkbox', checked: page === entry.path,
        enabled: Boolean(projectId), click: send(`page:${entry.path}`),
      })),
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: 'Documentation', click: () => actions.openExternal(`${REPOSITORY_URL}#readme`) },
      { label: 'Report an Issue', click: () => actions.openExternal(`${REPOSITORY_URL}/issues/new`) },
      { type: 'separator' },
      { label: 'Terms of Service', click: send('terms') },
      { label: 'Privacy Policy', click: send('privacy') },
    ] },
  ];
}

/** The message a Check for Updates… dialog shows for an update check result. `ready`: downloaded, can restart now. */
function updateCheckMessage(result, { ready = false, manual = false } = {}) {
  switch (result?.status) {
    case 'available': return manual
      ? { message: `Bankai ${result.latest} is available.`, detail: "Bankai can't replace itself from where it is installed. Download the new version, then drag Bankai into Applications. Bankai updates itself when it runs from Applications on an administrator account." }
      : ready
      ? { message: `Bankai ${result.latest} is ready to install.`, detail: 'Restart Bankai now to update, or later: it installs by itself the next time Bankai is idle in the menu bar.' }
      : { message: `Bankai ${result.latest} is available.`, detail: 'It downloads in the background and installs the next time Bankai is idle in the menu bar.' };
    case 'current': return { message: "You're up to date.", detail: `Bankai ${result.current} is the newest version.` };
    case 'unavailable': return { message: 'Updates are not available.', detail: result.message || '' };
    default: return { message: "Bankai couldn't check for updates.", detail: `${result?.message || 'The update check failed.'}\n\nYou can download the newest version from the Bankai website.` };
  }
}

module.exports = { PROJECT_PAGES, PAGE_COMMANDS, REPOSITORY_URL, menuContext, macMenuTemplate, updateCheckMessage };
