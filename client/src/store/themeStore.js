import { create } from 'zustand';

export const THEME_STORAGE_KEY = 'cca-theme';
export const DEFAULT_THEME_PREFERENCE = 'system';
export const VALID_THEME_PREFERENCES = ['light', 'dark', 'system'];
export const SYSTEM_COLOR_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export function normalizeThemePreference(raw, fallback = DEFAULT_THEME_PREFERENCE) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toLowerCase();
  return VALID_THEME_PREFERENCES.includes(trimmed) ? trimmed : fallback;
}

export function getBrowserLocalStorage() {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage || null;
  } catch {
    return null;
  }
}

export function readStoredThemePreference() {
  const storage = getBrowserLocalStorage();
  if (!storage) return DEFAULT_THEME_PREFERENCE;
  try {
    return normalizeThemePreference(storage.getItem(THEME_STORAGE_KEY), DEFAULT_THEME_PREFERENCE);
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

export function persistThemePreference(preference) {
  const storage = getBrowserLocalStorage();
  if (!storage) return false;
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
    return true;
  } catch {
    return false;
  }
}

export function getSystemMediaQueryList() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  try {
    return window.matchMedia(SYSTEM_COLOR_SCHEME_QUERY);
  } catch {
    return null;
  }
}

export function getSystemTheme() {
  const mql = getSystemMediaQueryList();
  return mql && mql.matches ? 'dark' : 'light';
}

export function resolveTheme(preference, systemTheme = getSystemTheme()) {
  const normalized = normalizeThemePreference(preference, DEFAULT_THEME_PREFERENCE);
  if (normalized === 'system') {
    return systemTheme === 'dark' ? 'dark' : 'light';
  }
  return normalized;
}

export function applyResolvedTheme(resolvedTheme) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const theme = resolvedTheme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

let activeMediaQueryList = null;
let activeMediaListener = null;

function detachSystemThemeListener() {
  if (activeMediaQueryList && activeMediaListener) {
    if (typeof activeMediaQueryList.removeEventListener === 'function') {
      activeMediaQueryList.removeEventListener('change', activeMediaListener);
    } else if (typeof activeMediaQueryList.removeListener === 'function') {
      activeMediaQueryList.removeListener(activeMediaListener);
    }
  }
  activeMediaQueryList = null;
  activeMediaListener = null;
}

function attachSystemThemeListener(onSystemChange) {
  detachSystemThemeListener();
  const mql = getSystemMediaQueryList();
  if (!mql || typeof onSystemChange !== 'function') return () => {};

  const handler = (event) => {
    onSystemChange(event?.matches ? 'dark' : 'light');
  };

  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handler);
  } else if (typeof mql.addListener === 'function') {
    mql.addListener(handler);
  }

  activeMediaQueryList = mql;
  activeMediaListener = handler;
  return detachSystemThemeListener;
}

function getInitialThemeState() {
  // Reuse any pre-paint value already resolved by index.html while reading preference safely
  const preference = readStoredThemePreference();
  const resolvedTheme = resolveTheme(preference);
  return { preference, resolvedTheme };
}

const initial = getInitialThemeState();
if (typeof document !== 'undefined') {
  applyResolvedTheme(initial.resolvedTheme);
}

const useThemeStore = create((set, get) => ({
  preference: initial.preference,
  resolvedTheme: initial.resolvedTheme,

  initTheme: () => {
    const { preference, resolvedTheme } = get();
    const nextResolved = resolveTheme(preference);
    applyResolvedTheme(nextResolved);
    if (nextResolved !== resolvedTheme) {
      set({ resolvedTheme: nextResolved });
    }

    if (preference === 'system') {
      return attachSystemThemeListener(() => {
        const current = get();
        if (current.preference !== 'system') return;
        const resolved = resolveTheme('system');
        applyResolvedTheme(resolved);
        if (current.resolvedTheme !== resolved) {
          set({ resolvedTheme: resolved });
        }
      });
    }

    detachSystemThemeListener();
    return () => {};
  },

  setPreference: (nextPreference) => {
    const normalized = normalizeThemePreference(nextPreference, DEFAULT_THEME_PREFERENCE);
    const resolved = resolveTheme(normalized);
    const current = get();

    persistThemePreference(normalized);
    applyResolvedTheme(resolved);

    if (current.preference !== normalized || current.resolvedTheme !== resolved) {
      set({ preference: normalized, resolvedTheme: resolved });
    }

    if (normalized === 'system') {
      get().initTheme();
    } else {
      detachSystemThemeListener();
    }
  },

  cycleTheme: () => {
    const order = ['system', 'light', 'dark'];
    const current = get().preference;
    const nextIdx = (order.indexOf(current) + 1) % order.length;
    get().setPreference(order[nextIdx]);
  },
}));

export { detachSystemThemeListener };
export default useThemeStore;
