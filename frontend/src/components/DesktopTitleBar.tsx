import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { logout } from '../lib/api';
import { useCurrentUser } from '../lib/auth-context';
import {
  desktopWindowChrome,
  type DesktopWindowCommand,
  type DesktopWindowState,
  type DesktopUpdateCheck,
} from '../lib/desktop-window-chrome';
import './DesktopTitleBar.css';

// Bankai Desktop's Windows title bar: the Bankai mark, the File / Edit / View / Go / Help menus, and a drag area.
// The native minimize / maximize / close buttons are drawn by Windows in the reserved space on the right.

const REPOSITORY_URL = 'https://github.com/Bankai-Security/bankai-security-remediation-platform';

const PROJECT_PAGES = [
  { path: 'workflow', label: 'Remediation Workflow' },
  { path: 'overview', label: 'Overview' },
  { path: 'intake', label: 'Report Intake' },
  { path: 'triage', label: 'AI Triage' },
  { path: 'tickets', label: 'Tickets' },
  { path: 'activity', label: 'Activity' },
  { path: 'history', label: 'History' },
  { path: 'jenkins', label: 'Jenkins' },
] as const;

// Pages drawn in the landing page's always-light style. The title bar turns light on them to match.
const LIGHT_ONLY_PATHS = ['/', '/terms', '/privacy'];

type MenuAction = {
  kind: 'item';
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  checked?: boolean;
  run: () => void;
};
type MenuEntry = MenuAction | { kind: 'separator'; id: string };
type Menu = { id: string; label: string; mnemonic: string; entries: MenuEntry[] };

const item = (id: string, label: string, run: () => void, options: Partial<Omit<MenuAction, 'kind' | 'id' | 'label' | 'run'>> = {}): MenuAction =>
  ({ kind: 'item', id, label, run, ...options });
const separator = (id: string): MenuEntry => ({ kind: 'separator', id });
const actionable = (entries: MenuEntry[]) => entries.filter((entry): entry is MenuAction => entry.kind === 'item' && !entry.disabled);

export default function DesktopTitleBar() {
  const chrome = desktopWindowChrome();
  if (!chrome) return null;
  return <TitleBar />;
}

function TitleBar() {
  const chrome = desktopWindowChrome()!;
  const navigate = useNavigate();
  const location = useLocation();
  const { user, setUser } = useCurrentUser();
  const [state, setState] = useState<DesktopWindowState | null>(null);
  const [openMenu, setOpenMenu] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(-1);
  const [armed, setArmed] = useState(false); // Alt was pressed: the menu bar takes the keyboard and shows mnemonics.
  const [barFocus, setBarFocus] = useState(0); // The menu title the keyboard is on while the bar is armed.
  const [aboutOpen, setAboutOpen] = useState(false);
  const [update, setUpdate] = useState<DesktopUpdateCheck | 'checking' | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const altAlone = useRef(false);

  const projectId = matchPath('/workspace/:projectId/*', location.pathname)?.params.projectId ?? null;
  const lightOnly = LIGHT_ONLY_PATHS.includes(location.pathname);

  // The native minimize / maximize / close buttons follow the same theme as the bar.
  useEffect(() => {
    void chrome.setTheme?.(lightOnly ? 'light' : 'system').catch(() => undefined);
  }, [chrome, lightOnly]);

  useEffect(() => {
    let live = true;
    void chrome.getState().then((next) => { if (live) setState(next); }).catch(() => undefined);
    const stop = chrome.onStateChange(setState);
    return () => { live = false; stop(); };
  }, [chrome]);

  // Reserve the bar's height for the rest of the app (index.css reads --bankai-titlebar-h).
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-bankai-titlebar', 'true');
    return () => root.removeAttribute('data-bankai-titlebar');
  }, []);

  const command = useCallback((name: DesktopWindowCommand) => { void chrome.command(name).catch(() => undefined); }, [chrome]);

  const checkForUpdates = useCallback(() => {
    setAboutOpen(true);
    setUpdate('checking');
    chrome.checkForUpdates()
      .then(setUpdate)
      .catch((error: unknown) => setUpdate({ status: 'error', current: state?.version ?? '', message: error instanceof Error ? error.message : 'The update check failed.' }));
  }, [chrome, state?.version]);

  const signOut = useCallback(async () => {
    try { await logout(); } catch { /* The session may already be gone; leaving is still right. */ }
    setUser(null);
    navigate('/login');
  }, [navigate, setUser]);

  const openExternal = useCallback((url: string) => { void window.bankaiDesktop?.openExternal(url).catch(() => undefined); }, []);

  const menus = useMemo<Menu[]>(() => {
    const signedOut = !user;
    const zoom = state?.zoomFactor ?? 1;
    return [
      { id: 'file', label: 'File', mnemonic: 'f', entries: [
        item('new-project', 'New Project…', () => navigate('/projects/new'), { shortcut: 'Ctrl+N', disabled: signedOut }),
        item('new-org', 'New Organization…', () => navigate('/orgs/new'), { disabled: signedOut }),
        separator('s1'),
        item('account-settings', 'Account Settings', () => navigate('/settings'), { shortcut: 'Ctrl+,', disabled: signedOut }),
        item('project-settings', 'Project Settings', () => projectId && navigate(`/workspace/${projectId}/settings`), { disabled: signedOut || !projectId }),
        separator('s2'),
        item('sign-out', 'Sign Out', () => void signOut(), { disabled: signedOut }),
        separator('s3'),
        item('close', 'Close to Tray', () => command('close'), { shortcut: 'Ctrl+W' }),
        item('quit', 'Quit Bankai', () => command('quit'), { shortcut: 'Ctrl+Q' }),
      ] },
      { id: 'edit', label: 'Edit', mnemonic: 'e', entries: [
        item('undo', 'Undo', () => command('undo'), { shortcut: 'Ctrl+Z' }),
        item('redo', 'Redo', () => command('redo'), { shortcut: 'Ctrl+Y' }),
        separator('s1'),
        item('cut', 'Cut', () => command('cut'), { shortcut: 'Ctrl+X' }),
        item('copy', 'Copy', () => command('copy'), { shortcut: 'Ctrl+C' }),
        item('paste', 'Paste', () => command('paste'), { shortcut: 'Ctrl+V' }),
        separator('s2'),
        item('select-all', 'Select All', () => command('selectAll'), { shortcut: 'Ctrl+A' }),
      ] },
      { id: 'view', label: 'View', mnemonic: 'v', entries: [
        item('reload', 'Reload', () => command('reload'), { shortcut: 'Ctrl+R' }),
        separator('s1'),
        item('zoom-reset', `Actual Size${Math.abs(zoom - 1) > 0.001 ? ` (${Math.round(zoom * 100)}%)` : ''}`, () => command('zoomReset'), { shortcut: 'Ctrl+0' }),
        item('zoom-in', 'Zoom In', () => command('zoomIn'), { shortcut: 'Ctrl+=' }),
        item('zoom-out', 'Zoom Out', () => command('zoomOut'), { shortcut: 'Ctrl+-' }),
        separator('s2'),
        item('full-screen', 'Full Screen', () => command('toggleFullScreen'), { shortcut: 'F11', checked: Boolean(state?.fullScreen) }),
      ] },
      { id: 'go', label: 'Go', mnemonic: 'g', entries: [
        item('back', 'Back', () => navigate(-1), { shortcut: 'Alt+←' }),
        item('forward', 'Forward', () => navigate(1), { shortcut: 'Alt+→' }),
        separator('s1'),
        item('projects', 'All Projects', () => navigate('/projects'), { shortcut: 'Ctrl+Shift+O', disabled: signedOut }),
        separator('s2'),
        ...PROJECT_PAGES.map((page, index) => {
          const target = projectId ? `/workspace/${projectId}/${page.path}` : null;
          return item(`page-${page.path}`, page.label, () => target && navigate(target), {
            shortcut: `Ctrl+${index + 1}`,
            disabled: signedOut || !target,
            checked: Boolean(target && location.pathname.startsWith(target)),
          });
        }),
      ] },
      { id: 'help', label: 'Help', mnemonic: 'h', entries: [
        item('docs', 'Documentation', () => openExternal(`${REPOSITORY_URL}#readme`)),
        item('issue', 'Report an Issue', () => openExternal(`${REPOSITORY_URL}/issues/new`)),
        separator('s1'),
        item('terms', 'Terms of Service', () => navigate('/terms')),
        item('privacy', 'Privacy Policy', () => navigate('/privacy')),
        separator('s2'),
        item('updates', 'Check for Updates…', checkForUpdates),
        item('about', 'About Bankai', () => { setUpdate(null); setAboutOpen(true); }),
      ] },
    ];
  }, [user, state, projectId, location.pathname, navigate, command, signOut, openExternal, checkForUpdates]);

  const close = useCallback(() => { setOpenMenu(null); setHighlight(-1); setArmed(false); }, []);

  const activate = useCallback((action: MenuAction) => {
    if (action.disabled) return;
    close();
    // Focus never left the page (menu clicks don't take it), so Edit commands act on the field the person was in.
    action.run();
  }, [close]);

  const open = useCallback((index: number, highlightFirst: boolean) => {
    const count = menus.length;
    const next = ((index % count) + count) % count;
    setOpenMenu(next);
    setBarFocus(next);
    const first = menus[next].entries.findIndex((entry) => entry.kind === 'item' && !entry.disabled);
    setHighlight(highlightFirst ? first : -1);
  }, [menus]);

  const moveHighlight = useCallback((direction: 1 | -1 | 'first' | 'last') => {
    if (openMenu === null) return;
    const entries = menus[openMenu].entries;
    const enabled = entries.map((entry, index) => (entry.kind === 'item' && !entry.disabled ? index : -1)).filter((index) => index >= 0);
    if (!enabled.length) return;
    if (direction === 'first') return setHighlight(enabled[0]);
    if (direction === 'last') return setHighlight(enabled[enabled.length - 1]);
    setHighlight((current) => {
      const position = enabled.indexOf(current);
      if (position < 0) return direction === 1 ? enabled[0] : enabled[enabled.length - 1];
      return enabled[(position + direction + enabled.length) % enabled.length];
    });
  }, [menus, openMenu]);

  const shortcutTable = useMemo(() => new Map(menus.flatMap((menu) => actionable(menu.entries)).map((entry) => [entry.id, entry])), [menus]);

  // Keyboard: Alt and mnemonics for the bar, arrows inside menus, and the shortcuts Chromium does not handle itself.
  useEffect(() => {
    const run = (id: string, event: KeyboardEvent) => {
      const action = shortcutTable.get(id);
      event.preventDefault();
      event.stopPropagation();
      if (action) activate(action);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      altAlone.current = event.key === 'Alt' && !event.ctrlKey && !event.shiftKey && !event.metaKey;
      const menuActive = openMenu !== null || armed;

      if (menuActive) {
        const consume = () => { event.preventDefault(); event.stopPropagation(); };
        switch (event.key) {
          // Escape steps back from an open menu to the armed bar, then leaves the bar.
          case 'Escape': consume(); if (openMenu !== null && armed) { setOpenMenu(null); setHighlight(-1); } else close(); return;
          case 'ArrowLeft':
          case 'ArrowRight': {
            consume();
            const step = event.key === 'ArrowLeft' ? -1 : 1;
            if (openMenu !== null) return open(openMenu + step, true);
            return setBarFocus((current) => (current + step + menus.length) % menus.length);
          }
          case 'ArrowDown': consume(); return openMenu === null ? open(barFocus, true) : moveHighlight(1);
          case 'ArrowUp': consume(); return openMenu === null ? open(barFocus, true) : moveHighlight(-1);
          case 'Home': consume(); return moveHighlight('first');
          case 'End': consume(); return moveHighlight('last');
          case 'Enter':
          case ' ': {
            consume();
            if (openMenu === null) return open(barFocus, true);
            const entry = menus[openMenu].entries[highlight];
            if (entry?.kind === 'item') activate(entry);
            return;
          }
          case 'Tab': consume(); return close();
          default: break;
        }
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
          consume();
          const key = event.key.toLowerCase();
          if (openMenu === null) {
            const index = menus.findIndex((menu) => menu.mnemonic === key);
            if (index >= 0) open(index, true);
          } else {
            const match = menus[openMenu].entries.findIndex((entry) => entry.kind === 'item' && !entry.disabled && entry.label.toLowerCase().startsWith(key));
            if (match >= 0) setHighlight(match);
          }
          return;
        }
      }

      // Alt+F, Alt+E, … open a menu directly.
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.length === 1) {
        const index = menus.findIndex((menu) => menu.mnemonic === event.key.toLowerCase());
        if (index >= 0) { event.preventDefault(); setArmed(true); open(index, true); return; }
      }
      if (event.altKey && !event.ctrlKey && event.key === 'ArrowLeft') return run('back', event);
      if (event.altKey && !event.ctrlKey && event.key === 'ArrowRight') return run('forward', event);
      if (event.key === 'F11') return run('full-screen', event);
      if (event.key === 'F5') return run('reload', event);
      if (!event.ctrlKey || event.altKey || event.metaKey) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey) {
        if (key === 'o') run('projects', event);
        if (key === '+') run('zoom-in', event); // Ctrl+Shift+= on US layouts
        return;
      }
      if (key === 'n') return run('new-project', event);
      if (key === ',') return run('account-settings', event);
      if (key === 'w') return run('close', event);
      if (key === 'q') return run('quit', event);
      if (key === 'r') return run('reload', event);
      if (key === '0') return run('zoom-reset', event);
      if (key === '=' || key === '+') return run('zoom-in', event);
      if (key === '-' || key === '_') return run('zoom-out', event);
      const page = Number(key);
      if (page >= 1 && page <= PROJECT_PAGES.length) return run(`page-${PROJECT_PAGES[page - 1].path}`, event);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Alt' || !altAlone.current) return;
      altAlone.current = false;
      event.preventDefault();
      // A lone Alt press toggles the menu bar, as in other Windows apps.
      if (openMenu !== null || armed) close();
      else { setArmed(true); setHighlight(-1); setBarFocus(0); }
    };
    const onPointerDown = () => { altAlone.current = false; };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [activate, armed, barFocus, close, highlight, menus, moveHighlight, open, openMenu, shortcutTable]);

  // Clicking anywhere else, or leaving the window, closes the menus.
  useEffect(() => {
    if (openMenu === null && !armed) return;
    const onPointerDown = (event: PointerEvent) => { if (!barRef.current?.contains(event.target as Node)) close(); };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('blur', close);
    return () => { window.removeEventListener('pointerdown', onPointerDown); window.removeEventListener('blur', close); };
  }, [armed, close, openMenu]);

  useEffect(() => { close(); }, [location.pathname, close]);

  if (state && !state.customTitleBar) return null;
  return (
    <>
      <header
        className={`bankai-titlebar${lightOnly ? ' bankai-titlebar--light' : ''}${state?.fullScreen ? ' bankai-titlebar--fullscreen' : ''}${armed ? ' bankai-titlebar--armed' : ''}`}
        ref={barRef}
      >
        <div className="bankai-titlebar-brand" aria-hidden="true">
          <svg viewBox="0 0 178 147" className="bankai-titlebar-mark">
            <path d="M0.93 144C65.93 118 80.43 78 96.43.5c-4.45 70.03 0 120 80 143.5-80-23.5-100-14-175.5 0Z" />
          </svg>
        </div>
        <nav className="bankai-titlebar-menubar" role="menubar" aria-label="Bankai">
          {menus.map((menu, index) => {
            const expanded = openMenu === index;
            return (
              <div className="bankai-titlebar-menu" key={menu.id}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={expanded}
                  aria-label={menu.label}
                  className={`bankai-titlebar-trigger${expanded ? ' is-open' : ''}${armed && openMenu === null && barFocus === index ? ' is-focused' : ''}`}
                  tabIndex={-1}
                  // Keep focus where it was, so Edit > Paste lands in the field the person was typing in.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => (expanded ? close() : open(index, false))}
                  onMouseEnter={() => { if (openMenu !== null && !expanded) open(index, false); }}
                >
                  <span className="bankai-titlebar-mnemonic">{menu.label[0]}</span>{menu.label.slice(1)}
                </button>
                {expanded && (
                  <div className="bankai-titlebar-dropdown" role="menu" aria-label={menu.label}>
                    {menu.entries.map((entry, entryIndex) => entry.kind === 'separator'
                      ? <div key={entry.id} className="bankai-titlebar-separator" role="separator" />
                      : (
                        <button
                          key={entry.id}
                          type="button"
                          role={entry.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                          aria-checked={entry.checked !== undefined ? entry.checked : undefined}
                          aria-disabled={entry.disabled || undefined}
                          tabIndex={-1}
                          className={`bankai-titlebar-item${highlight === entryIndex ? ' is-highlighted' : ''}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setHighlight(entry.disabled ? -1 : entryIndex)}
                          onMouseLeave={() => setHighlight(-1)}
                          onClick={() => activate(entry)}
                        >
                          <span className="bankai-titlebar-check" aria-hidden="true">
                            {entry.checked && (
                              <svg viewBox="0 0 16 16" width="12" height="12"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg>
                            )}
                          </span>
                          <span className="bankai-titlebar-label">{entry.label}</span>
                          {entry.shortcut && <kbd className="bankai-titlebar-shortcut">{entry.shortcut}</kbd>}
                        </button>
                      ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
        <div className="bankai-titlebar-drag" />
      </header>
      {aboutOpen && <AboutDialog version={state?.version ?? ''} update={update} onCheck={checkForUpdates} onClose={() => setAboutOpen(false)} />}
    </>
  );
}

function AboutDialog({ version, update, onCheck, onClose }: {
  version: string;
  update: DesktopUpdateCheck | 'checking' | null;
  onCheck: () => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const status = update === 'checking' ? { tone: 'muted', text: 'checking for updates…' }
    : update?.status === 'current' ? { tone: 'ok', text: 'up to date' }
      : update?.status === 'available' ? { tone: 'action', text: `v${update.latest} downloading · installs when Bankai is closed to the tray` }
        : update?.status === 'unavailable' ? { tone: 'muted', text: update.message }
          : update?.status === 'error' ? { tone: 'error', text: update.message }
            : null;

  return (
    <div className="bankai-about-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="bankai-about" role="dialog" aria-modal="true" aria-labelledby="bankai-about-title">
        <svg viewBox="0 0 178 147" className="bankai-about-mark" aria-hidden="true">
          <path d="M0.93 144C65.93 118 80.43 78 96.43.5c-4.45 70.03 0 120 80 143.5-80-23.5-100-14-175.5 0Z" />
        </svg>
        <h2 id="bankai-about-title" className="bankai-about-title">Bankai Desktop</h2>
        <p className="bankai-about-copy">Runs your Jenkins pipelines locally and keeps remediation going from the tray.</p>
        <dl className="bankai-about-meta">
          <div><dt>version</dt><dd>{version ? `v${version}` : '—'}</dd></div>
          {status && <div><dt>updates</dt><dd className={`bankai-about-status bankai-about-status--${status.tone}`} aria-live="polite">{status.text}</dd></div>}
        </dl>
        <div className="bankai-about-actions">
          <button type="button" className="bankai-about-secondary" onClick={onCheck} disabled={update === 'checking'}>
            {update === 'checking' ? 'Checking…' : 'Check for updates'}
          </button>
          <button type="button" className="bankai-about-primary" onClick={onClose} ref={closeRef}>Done</button>
        </div>
      </div>
    </div>
  );
}
