export type ThemeMode = 'light' | 'dark';

const STORAGE_KEY = 'lightcut-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

type ThemeListener = (theme: ThemeMode) => void;

const listeners = new Set<ThemeListener>();
let currentTheme: ThemeMode = 'dark';

export function getStoredTheme(): ThemeMode | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): ThemeMode {
  try {
    return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

export function resolveTheme(): ThemeMode {
  return getStoredTheme() ?? systemTheme();
}

export function getTheme(): ThemeMode {
  return currentTheme;
}

export function subscribeTheme(listener: ThemeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function applyTheme(theme: ThemeMode): void {
  currentTheme = theme;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'dark' ? '#0a0a0b' : '#f7f7f8');
  for (const listener of listeners) listener(theme);
}

export function setStoredTheme(theme: ThemeMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Storage can be unavailable in private/locked-down contexts; the in-memory theme still applies.
  }
}

export function toggleTheme(): ThemeMode {
  const next: ThemeMode = currentTheme === 'dark' ? 'light' : 'dark';
  setStoredTheme(next);
  applyTheme(next);
  return next;
}

export function initTheme(): void {
  applyTheme(resolveTheme());
  try {
    const media = window.matchMedia(DARK_QUERY);
    media.addEventListener('change', () => {
      if (!getStoredTheme()) applyTheme(media.matches ? 'dark' : 'light');
    });
  } catch {
    // matchMedia is best-effort; the stored/default theme still works.
  }
}
