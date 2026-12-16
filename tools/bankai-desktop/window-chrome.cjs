// Bankai's Windows title bar. The window keeps the native caption buttons (minimize, maximize, close) through
// Electron's title bar overlay, and the Bankai page draws the rest of the bar: the mark and the File / Edit / View /
// Go / Help menus. This module holds the parts that do not need Electron, so they can be tested on their own.

// Height of the bar in CSS pixels at 100% zoom. The page's .bankai-titlebar uses the same value.
const TITLE_BAR_HEIGHT = 36;

// Colors match the app's --color-bg and --color-text tokens (frontend/src/index.css), light and dark.
const THEMES = Object.freeze({
  light: Object.freeze({ color: '#F4F4F5', symbolColor: '#1C1C1E', background: '#F4F4F5' }),
  dark: Object.freeze({ color: '#111214', symbolColor: '#F4F4F5', background: '#111214' }),
});

// Chromium's own zoom steps, so Ctrl+= and Ctrl+- land on the same values as a browser.
const ZOOM_FACTORS = Object.freeze([0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);

// The only commands the page may ask the window for. Anything else is refused.
const WINDOW_COMMANDS = Object.freeze([
  'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll',
  'reload', 'zoomIn', 'zoomOut', 'zoomReset', 'toggleFullScreen',
  'minimize', 'close', 'quit',
]);

function usesCustomTitleBar(platform = process.platform) {
  return platform === 'win32';
}

function titleBarOverlay(dark, zoomFactor = 1) {
  const theme = dark ? THEMES.dark : THEMES.light;
  // The overlay is sized in window pixels and the page's bar in CSS pixels, so the overlay follows the page zoom.
  return { color: theme.color, symbolColor: theme.symbolColor, height: Math.round(TITLE_BAR_HEIGHT * zoomFactor) };
}

function windowBackground(dark) {
  return dark ? THEMES.dark.background : THEMES.light.background;
}

function nextZoomFactor(current, direction) {
  if (direction === 0) return 1;
  const value = Number.isFinite(current) && current > 0 ? current : 1;
  if (direction > 0) return ZOOM_FACTORS.find((step) => step > value + 0.001) ?? ZOOM_FACTORS[ZOOM_FACTORS.length - 1];
  return [...ZOOM_FACTORS].reverse().find((step) => step < value - 0.001) ?? ZOOM_FACTORS[0];
}

// Some pages (the legal pages) are always light. The page can ask for a light title bar there; otherwise the bar
// follows the Windows light / dark setting.
function titleBarIsDark(pageTheme, systemDark) {
  return pageTheme === 'light' ? false : Boolean(systemDark);
}

function isWindowCommand(value) {
  return typeof value === 'string' && WINDOW_COMMANDS.includes(value);
}

module.exports = {
  TITLE_BAR_HEIGHT, ZOOM_FACTORS, WINDOW_COMMANDS,
  usesCustomTitleBar, titleBarOverlay, windowBackground, nextZoomFactor, isWindowCommand, titleBarIsDark,
};
