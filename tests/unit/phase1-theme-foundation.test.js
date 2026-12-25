const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function createStorageMock(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: jest.fn((key) => (store.has(key) ? store.get(key) : null)),
    setItem: jest.fn((key, value) => {
      store.set(String(key), String(value));
    }),
    removeItem: jest.fn((key) => {
      store.delete(String(key));
    }),
    _dump: () => Object.fromEntries(store.entries()),
  };
}

function createMatchMediaMock(initialDark = false) {
  let matches = Boolean(initialDark);
  const listeners = new Set();
  const mql = {
    get matches() {
      return matches;
    },
    media: '(prefers-color-scheme: dark)',
    addEventListener: jest.fn((event, fn) => {
      if (event === 'change' && typeof fn === 'function') {
        listeners.add(fn);
      }
    }),
    removeEventListener: jest.fn((event, fn) => {
      if (event === 'change') {
        listeners.delete(fn);
      }
    }),
    _emitChange: (nextDark) => {
      matches = Boolean(nextDark);
      for (const fn of [...listeners]) {
        fn({ matches });
      }
    },
    _listenerCount: () => listeners.size,
  };
  const matchMedia = jest.fn(() => mql);
  return { matchMedia, mql };
}

function createDocumentMock() {
  return {
    documentElement: {
      dataset: {},
      style: {},
    },
  };
}

function loadThemeStoreModule() {
  const absPath = path.join(CLIENT_ROOT, 'src/store/themeStore.js');
  const source = fs.readFileSync(absPath, 'utf8');
  const { code } = esbuild.transformSync(source, {
    loader: 'js',
    format: 'cjs',
    target: 'node18',
  });

  const mod = { exports: {} };
  const localRequire = (specifier) => {
    try {
      return require(
        require.resolve(specifier, {
          paths: [path.dirname(absPath), path.join(CLIENT_ROOT, 'node_modules')],
        })
      );
    } catch {
      return require(specifier);
    }
  };

  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(localRequire, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

describe('UI/UX Phase 1: Theme Engine, Pre-Paint Init & Semantic Design Tokens', () => {
  const originalWindow = global.window;
  const originalDocument = global.document;
  let cleanupFns = [];

  afterEach(() => {
    for (const fn of cleanupFns) {
      if (typeof fn === 'function') fn();
    }
    cleanupFns = [];
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  function setupDom({ storedTheme, systemDark = false, throwStorage = false } = {}) {
    const localStorage = throwStorage
      ? {
          getItem: jest.fn(() => {
            throw new Error('Storage blocked');
          }),
          setItem: jest.fn(() => {
            throw new Error('Storage blocked');
          }),
        }
      : createStorageMock(storedTheme !== undefined ? { 'cca-theme': storedTheme } : {});

    const { matchMedia, mql } = createMatchMediaMock(systemDark);
    const doc = createDocumentMock();
    global.window = { localStorage, matchMedia };
    global.document = doc;
    return { localStorage, matchMedia, mql, doc };
  }

  test('1-3. Resolves system preference by default and supports explicit light and dark preferences', () => {
    // System dark -> resolves dark
    const darkCtx = setupDom({ systemDark: true });
    let mod = loadThemeStoreModule();
    cleanupFns.push(mod.detachSystemThemeListener);
    let store = mod.default;

    expect(store.getState().preference).toBe('system');
    expect(store.getState().resolvedTheme).toBe('dark');
    expect(darkCtx.doc.documentElement.dataset.theme).toBe('dark');
    expect(darkCtx.doc.documentElement.style.colorScheme).toBe('dark');

    // Explicit light -> updates DOM + storage
    store.getState().setPreference('light');
    expect(store.getState().preference).toBe('light');
    expect(store.getState().resolvedTheme).toBe('light');
    expect(darkCtx.doc.documentElement.dataset.theme).toBe('light');
    expect(darkCtx.doc.documentElement.style.colorScheme).toBe('light');
    expect(darkCtx.localStorage.setItem).toHaveBeenCalledWith('cca-theme', 'light');

    // Explicit dark -> updates DOM + storage
    store.getState().setPreference('dark');
    expect(store.getState().preference).toBe('dark');
    expect(store.getState().resolvedTheme).toBe('dark');
    expect(darkCtx.doc.documentElement.dataset.theme).toBe('dark');
    expect(darkCtx.doc.documentElement.style.colorScheme).toBe('dark');
    expect(darkCtx.localStorage.setItem).toHaveBeenCalledWith('cca-theme', 'dark');

    // System light -> resolves light
    const lightCtx = setupDom({ systemDark: false });
    mod = loadThemeStoreModule();
    cleanupFns.push(mod.detachSystemThemeListener);
    expect(mod.default.getState().preference).toBe('system');
    expect(mod.default.getState().resolvedTheme).toBe('light');
    expect(lightCtx.doc.documentElement.dataset.theme).toBe('light');
    expect(lightCtx.doc.documentElement.style.colorScheme).toBe('light');
  });

  test('4-5. Restores persisted localStorage preference and falls back safely on invalid/blocked storage', () => {
    const validCtx = setupDom({ storedTheme: '  DARK ', systemDark: false });
    let mod = loadThemeStoreModule();
    cleanupFns.push(mod.detachSystemThemeListener);
    expect(mod.default.getState().preference).toBe('dark');
    expect(mod.default.getState().resolvedTheme).toBe('dark');
    expect(validCtx.doc.documentElement.dataset.theme).toBe('dark');

    const invalidCtx = setupDom({ storedTheme: 'midnight-neon', systemDark: false });
    mod = loadThemeStoreModule();
    cleanupFns.push(mod.detachSystemThemeListener);
    expect(mod.default.getState().preference).toBe('system');
    expect(mod.default.getState().resolvedTheme).toBe('light');
    expect(invalidCtx.doc.documentElement.dataset.theme).toBe('light');

    const blockedCtx = setupDom({ throwStorage: true, systemDark: true });
    mod = loadThemeStoreModule();
    cleanupFns.push(mod.detachSystemThemeListener);
    expect(() => mod.default.getState().setPreference('light')).not.toThrow();
    expect(mod.default.getState().resolvedTheme).toBe('light');
    expect(blockedCtx.doc.documentElement.dataset.theme).toBe('light');
  });

  test('6-7. Listens for system theme changes only in system mode and detaches when switching to explicit light/dark', () => {
    const { mql, doc } = setupDom({ storedTheme: 'system', systemDark: false });
    const mod = loadThemeStoreModule();
    const store = mod.default;
    cleanupFns.push(mod.detachSystemThemeListener);

    const unsubscribe = store.getState().initTheme();
    cleanupFns.push(unsubscribe);
    expect(mql._listenerCount()).toBe(1);
    expect(store.getState().resolvedTheme).toBe('light');

    // System switches to dark -> updates store + DOM automatically
    mql._emitChange(true);
    expect(store.getState().resolvedTheme).toBe('dark');
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.documentElement.style.colorScheme).toBe('dark');

    // Switch from system to explicit light -> detaches listener and ignores system flips
    store.getState().setPreference('light');
    expect(mql._listenerCount()).toBe(0);
    expect(store.getState().resolvedTheme).toBe('light');
    mql._emitChange(true);
    expect(store.getState().resolvedTheme).toBe('light');
    expect(doc.documentElement.dataset.theme).toBe('light');

    // Switch back to system -> re-attaches listener and reflects current OS state immediately
    store.getState().setPreference('system');
    expect(mql._listenerCount()).toBe(1);
    expect(store.getState().resolvedTheme).toBe('dark');
    expect(doc.documentElement.dataset.theme).toBe('dark');

    // Unsubscribe removes listener cleanly
    unsubscribe();
    expect(mql._listenerCount()).toBe(0);
  });

  test('8. index.html pre-paint script initializes data-theme and colorScheme before React mounts', () => {
    const html = fs.readFileSync(path.join(CLIENT_ROOT, 'index.html'), 'utf8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const inlineScript = scriptMatch[1];

    const runPrePaint = ({ stored, systemDark, throwStorage = false }) => {
      const doc = createDocumentMock();
      const { matchMedia } = createMatchMediaMock(systemDark);
      const localStorage = throwStorage
        ? {
            getItem: () => {
              throw new Error('blocked');
            },
          }
        : createStorageMock(stored !== undefined ? { 'cca-theme': stored } : {});

      const sandbox = {
        window: { localStorage, matchMedia },
        document: doc,
      };
      vm.runInNewContext(inlineScript, sandbox);
      return doc.documentElement;
    };

    expect(runPrePaint({ stored: undefined, systemDark: true })).toEqual({
      dataset: { theme: 'dark' },
      style: { colorScheme: 'dark' },
    });
    expect(runPrePaint({ stored: undefined, systemDark: false })).toEqual({
      dataset: { theme: 'light' },
      style: { colorScheme: 'light' },
    });
    expect(runPrePaint({ stored: 'light', systemDark: true })).toEqual({
      dataset: { theme: 'light' },
      style: { colorScheme: 'light' },
    });
    expect(runPrePaint({ stored: 'dark', systemDark: false })).toEqual({
      dataset: { theme: 'dark' },
      style: { colorScheme: 'dark' },
    });
    expect(runPrePaint({ stored: 'invalid-value', systemDark: true })).toEqual({
      dataset: { theme: 'dark' },
      style: { colorScheme: 'dark' },
    });
    expect(runPrePaint({ throwStorage: true, systemDark: false })).toEqual({
      dataset: { theme: 'light' },
      style: { colorScheme: 'light' },
    });
  });

  test('9. Semantic CSS tokens match across Light and Dark blocks and CSS modules preserve cascade order', () => {
    const tokensCss = fs.readFileSync(path.join(CLIENT_ROOT, 'src/styles/tokens.css'), 'utf8');
    const lightBlockMatch = tokensCss.match(/:root,\s*:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
    const darkBlockMatch = tokensCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);

    expect(lightBlockMatch).not.toBeNull();
    expect(darkBlockMatch).not.toBeNull();

    const extractVarNames = (block) => {
      const names = new Set();
      const re = /^\s*(--[a-z0-9-]+)\s*:/gm;
      let m;
      while ((m = re.exec(block)) !== null) {
        names.add(m[1]);
      }
      return names;
    };

    const lightVars = extractVarNames(lightBlockMatch[1]);
    const darkVars = extractVarNames(darkBlockMatch[1]);

    // Every semantic token defined in Light exists in Dark and vice-versa
    expect([...lightVars].sort()).toEqual([...darkVars].sort());

    const requiredSemanticTokens = [
      '--bg-canvas',
      '--bg-surface',
      '--bg-surface-elevated',
      '--bg-surface-hover',
      '--text-primary',
      '--text-secondary',
      '--text-muted',
      '--border-color',
      '--border-default',
      '--accent-primary',
      '--accent-secondary',
      '--accent-green',
      '--accent-yellow',
      '--accent-red',
      '--accent-cyan',
      '--focus-ring-color',
      '--focus-ring-shadow',
      '--chart-grid',
      '--chart-axis',
      '--chart-codeforces',
      '--chart-leetcode',
      '--chart-codechef',
    ];
    for (const token of requiredSemanticTokens) {
      expect(lightVars.has(token)).toBe(true);
      expect(darkVars.has(token)).toBe(true);
    }

    // Verify modular CSS imports & tokens import order
    const mainJsx = fs.readFileSync(path.join(CLIENT_ROOT, 'src/main.jsx'), 'utf8');
    expect(mainJsx.indexOf('./styles/tokens.css')).toBeGreaterThan(-1);
    expect(mainJsx.indexOf('./index.css')).toBeGreaterThan(mainJsx.indexOf('./styles/tokens.css'));

    const indexCss = fs.readFileSync(path.join(CLIENT_ROOT, 'src/index.css'), 'utf8');
    const order = ['./styles/reset.css', './styles/layout.css', './styles/components.css', './styles/pages.css'];
    let lastPos = -1;
    for (const sheet of order) {
      expect(fs.existsSync(path.join(CLIENT_ROOT, 'src', sheet))).toBe(true);
      const idx = indexCss.indexOf(sheet);
      expect(idx).toBeGreaterThan(lastPos);
      lastPos = idx;
    }
  });
});
