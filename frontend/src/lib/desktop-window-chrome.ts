// The Bankai Desktop title bar bridge (tools/bankai-desktop/preload.cjs → windowChrome). Present only in Desktop
// builds that draw their own Windows title bar; the browser and older Desktop builds return null.

export type DesktopWindowCommand =
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
  | 'reload' | 'zoomIn' | 'zoomOut' | 'zoomReset' | 'toggleFullScreen'
  | 'minimize' | 'close' | 'quit';

export type DesktopWindowState = {
  customTitleBar: boolean;
  fullScreen: boolean;
  maximized: boolean;
  zoomFactor: number;
  version: string;
};

export type DesktopUpdateCheck =
  | { status: 'current'; current: string }
  | { status: 'available'; current: string; latest: string }
  | { status: 'unavailable' | 'error'; current: string; message: string };

export type DesktopWindowChrome = {
  getState: () => Promise<DesktopWindowState | null>;
  command: (name: DesktopWindowCommand) => Promise<boolean>;
  checkForUpdates: () => Promise<DesktopUpdateCheck>;
  /** Older Desktop builds lack this; the page's own bar still turns light without it. */
  setTheme?: (theme: 'light' | 'system') => Promise<boolean>;
  onStateChange: (callback: (state: DesktopWindowState) => void) => () => void;
};

export function desktopWindowChrome(): DesktopWindowChrome | null {
  const desktop = window.bankaiDesktop as { windowChrome?: DesktopWindowChrome; platform?: string } | undefined;
  if (!desktop?.windowChrome || desktop.platform !== 'win32') return null;
  return desktop.windowChrome;
}
