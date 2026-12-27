/**
 * Applies the saved theme and accent to an extension page. The colors come from
 * `color-tokens.css`, which selects them by the attributes set here.
 */

export const THEMES = ['system', 'light', 'dark'];
export const ACCENTS = ['lime', 'amber', 'iris', 'coral', 'teal'];

const light = window.matchMedia('(prefers-color-scheme: light)');
let current = { theme: 'system', accent: 'lime' };

export function applyTheme({ theme, accent }) {
  current = {
    theme: THEMES.includes(theme) ? theme : 'system',
    accent: ACCENTS.includes(accent) ? accent : 'lime',
  };
  const html = document.documentElement;
  const system = light.matches ? 'light' : 'dark';
  html.dataset.accent = current.accent;
  html.dataset.theme = current.theme === 'system' ? system : current.theme;
}

light.addEventListener('change', () => applyTheme(current));

/** The page stays blank until this ran, so it never shows the wrong theme first. */
export async function loadTheme() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get(['theme', 'accent']);
  } finally {
    applyTheme(stored);
  }
}
