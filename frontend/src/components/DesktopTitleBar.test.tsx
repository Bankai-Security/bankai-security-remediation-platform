import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '../lib/api';
import { AuthProvider } from '../lib/auth-context';
import DesktopTitleBar from './DesktopTitleBar';

function installBridge(platform = 'win32') {
  const command = vi.fn().mockResolvedValue(true);
  const checkForUpdates = vi.fn().mockResolvedValue({ status: 'current', current: '0.1.22' });
  (window as { bankaiDesktop?: unknown }).bankaiDesktop = {
    platform,
    openExternal: vi.fn().mockResolvedValue(undefined),
    windowChrome: {
      getState: () => Promise.resolve({ customTitleBar: true, fullScreen: false, maximized: false, zoomFactor: 1, version: '0.1.22' }),
      command,
      checkForUpdates,
      onStateChange: () => () => undefined,
    },
  };
  return { command, checkForUpdates };
}

function renderBar(path = '/workspace/p1/overview') {
  vi.spyOn(api, 'getSession').mockResolvedValue({ user: { id: '1', email: 'ada@example.com', fullName: null, hasPassword: true } });
  return render(<MemoryRouter initialEntries={[path]}><AuthProvider>
    <DesktopTitleBar />
    <Routes>
      <Route path="*" element={<div data-testid="page" />} />
      <Route path="/projects/new" element={<div>New project page</div>} />
      <Route path="/workspace/:projectId/tickets" element={<div>Tickets page</div>} />
    </Routes>
  </AuthProvider></MemoryRouter>);
}

describe('DesktopTitleBar', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { bankaiDesktop?: unknown }).bankaiDesktop;
    document.documentElement.removeAttribute('data-bankai-titlebar');
  });

  it('renders nothing in the browser or on other platforms', () => {
    renderBar();
    expect(screen.queryByRole('menubar')).not.toBeInTheDocument();
    installBridge('darwin');
    renderBar();
    expect(screen.queryByRole('menubar')).not.toBeInTheDocument();
  });

  it('shows the menus and reserves room for the bar', async () => {
    installBridge();
    renderBar();
    const bar = await screen.findByRole('menubar');
    expect(bar).toHaveTextContent('FileEditViewGoHelp');
    expect(document.documentElement).toHaveAttribute('data-bankai-titlebar', 'true');
  });

  it('sends Edit commands to the window', async () => {
    const { command } = installBridge();
    renderBar();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Paste/ }));
    expect(command).toHaveBeenCalledWith('paste');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('opens project pages from Go and from Ctrl+number', async () => {
    installBridge();
    renderBar();
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'File' })).toBeInTheDocument());
    await waitFor(() => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
      expect(screen.getByRole('menuitem', { name: /New Project/ })).not.toHaveAttribute('aria-disabled');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    act(() => { fireEvent.keyDown(window, { key: '5', ctrlKey: true }); });
    expect(await screen.findByText('Tickets page')).toBeInTheDocument();
  });

  it('opens a menu with Alt+letter and moves through it with the keyboard', async () => {
    const { command } = installBridge();
    renderBar();
    await screen.findByRole('menubar');
    fireEvent.keyDown(window, { key: 'v', altKey: true });
    expect(screen.getByRole('menu', { name: 'View' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(command).toHaveBeenCalledWith('zoomReset');
  });

  it('turns light on the always-light legal pages and asks the window to match', async () => {
    const setTheme = vi.fn().mockResolvedValue(true);
    installBridge();
    (window as unknown as { bankaiDesktop: { windowChrome: { setTheme: unknown } } }).bankaiDesktop.windowChrome.setTheme = setTheme;
    renderBar('/terms');
    const bar = await screen.findByRole('menubar');
    expect(bar.closest('header')).toHaveClass('bankai-titlebar--light');
    expect(setTheme).toHaveBeenCalledWith('light');
  });

  it('checks for updates from Help', async () => {
    const { checkForUpdates } = installBridge();
    renderBar();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Help' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Check for Updates/ }));
    expect(checkForUpdates).toHaveBeenCalled();
    expect(await screen.findByText('up to date')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('v0.1.22');
  });
});
