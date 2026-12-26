const fs = require('fs');
const path = require('path');
const React = require('../../client/node_modules/react');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function readClientFile(relPath) {
  return fs.readFileSync(path.join(CLIENT_ROOT, relPath), 'utf8');
}

function relativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const [R, G, B] = [r, g, b].map((v) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

function contrastRatio(hex1, hex2) {
  const l1 = relativeLuminance(hex1);
  const l2 = relativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractThemeBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  return match ? match[1] : '';
}

function extractCustomProps(block) {
  const map = new Map();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m;
  while ((m = re.exec(block)) !== null) {
    map.set(m[1], m[2].trim());
  }
  return map;
}

function loadClientModule(relPath, customRequireMap = {}) {
  const absPath = path.join(CLIENT_ROOT, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const rewritten = source.replace(
    /import\.meta\.env/g,
    JSON.stringify({ VITE_API_URL: '/api', DEV: false })
  );
  const { code } = esbuild.transformSync(rewritten, {
    loader: absPath.endsWith('.jsx') ? 'jsx' : 'js',
    format: 'cjs',
    target: 'node18',
    jsx: 'automatic',
  });

  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(customRequireMap, specifier)) {
      return customRequireMap[specifier];
    }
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

  const fn = new Function('require', 'module', 'exports', code);
  fn(localRequire, mod, mod.exports);
  return mod.exports;
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children !== undefined && node.props?.children !== null) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(css|jsx?|tsx?)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('Phase 5 — Final Responsive, Accessibility & Theme QA', () => {
  test('tokens.css keeps Light/Dark parity and primary button fill/hover meet WCAG AA (>= 4.5:1)', () => {
    const tokensCss = readClientFile('src/styles/tokens.css');
    const lightBlock = extractThemeBlock(tokensCss, ':root,\n:root[data-theme="light"]');
    const darkBlock = extractThemeBlock(tokensCss, ':root[data-theme="dark"]');

    expect(lightBlock).toBeTruthy();
    expect(darkBlock).toBeTruthy();

    const lightProps = extractCustomProps(lightBlock);
    const darkProps = extractCustomProps(darkBlock);

    expect(Array.from(lightProps.keys()).sort()).toEqual(Array.from(darkProps.keys()).sort());

    const checks = [
      ['Light fill', lightProps.get('--accent-primary-fill'), lightProps.get('--text-on-accent')],
      ['Light hover fill', lightProps.get('--accent-primary-fill-hover'), lightProps.get('--text-on-accent')],
      ['Dark fill', darkProps.get('--accent-primary-fill'), darkProps.get('--text-on-accent')],
      ['Dark hover fill', darkProps.get('--accent-primary-fill-hover'), darkProps.get('--text-on-accent')],
    ];

    for (const [, bg, fg] of checks) {
      expect(bg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(fg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrastRatio(bg, fg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('layout.css, components.css, and pages.css wire fill-hover, skip-link, and responsive fixes', () => {
    const layoutCss = readClientFile('src/styles/layout.css');
    const componentsCss = readClientFile('src/styles/components.css');
    const pagesCss = readClientFile('src/styles/pages.css');

    expect(layoutCss).toContain('.skip-link');
    expect(layoutCss).toContain('.skip-link:focus');
    expect(layoutCss).toContain('var(--accent-primary-fill-hover)');

    expect(componentsCss).toContain('var(--accent-primary-fill-hover)');
    expect(componentsCss).toContain('@media (max-width: 420px)');

    expect(pagesCss).toContain('.profile-actions');
    expect(pagesCss).toContain('.schedule-calendar-card');
    expect(pagesCss).toContain('.upsolve-tab-btn');
    expect(pagesCss).toContain('#main-content:focus');
  });

  test('App.jsx exposes skip-to-content link targeting #main-content before Navbar', () => {
    const appSource = readClientFile('src/App.jsx');
    const skipIdx = appSource.indexOf('<a href="#main-content" className="skip-link">');
    const navIdx = appSource.indexOf('<Navbar />');

    expect(skipIdx).toBeGreaterThan(-1);
    expect(navIdx).toBeGreaterThan(skipIdx);
  });

  test('all pages, AuthLayout, and ErrorBoundary expose main#main-content landmark with tabIndex={-1}', () => {
    const landmarkFiles = [
      'src/components/AuthLayout.jsx',
      'src/components/ui/ErrorBoundary.jsx',
      'src/pages/HomePage.jsx',
      'src/pages/VerifyEmailPage.jsx',
      'src/pages/NotFoundPage.jsx',
      'src/pages/DashboardPage.jsx',
      'src/pages/ContestsPage.jsx',
      'src/pages/LeaderboardPage.jsx',
      'src/pages/SchedulePage.jsx',
      'src/pages/UpsolvePage.jsx',
      'src/pages/SettingsPage.jsx',
      'src/pages/ConnectPlatformsPage.jsx',
    ];

    for (const rel of landmarkFiles) {
      const content = readClientFile(rel);
      expect(content).toContain('<main id="main-content" tabIndex={-1}');
      expect(content).toContain('</main>');
    }

    // Rendered smoke check on HomePage to ensure runtime tree exposes <main id="main-content">
    let currentState = [];
    let cursor = 0;
    const mockReact = {
      ...React,
      useState: (init) => {
        const idx = cursor++;
        if (!(idx in currentState)) currentState[idx] = typeof init === 'function' ? init() : init;
        return [currentState[idx], (v) => { currentState[idx] = v; }];
      },
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
    };

    const iconStubs = new Proxy(
      {},
      {
        get: (_, key) =>
          typeof key === 'string'
            ? (props) => React.createElement('svg', { 'data-icon': key, ...props })
            : undefined,
      }
    );
    const uiStubs = new Proxy(
      {
        Button: ({ children, ...props }) => React.createElement('button', props, children),
        Card: ({ children, ...props }) => React.createElement('div', props, children),
        Badge: ({ children, ...props }) => React.createElement('span', props, children),
        PlatformBadge: ({ label, platform }) => React.createElement('span', null, label || platform),
      },
      {
        get: (target, key) =>
          key in target ? target[key] : iconStubs[key],
      }
    );

    const HomeMod = loadClientModule('src/pages/HomePage.jsx', {
      react: mockReact,
      'react/jsx-runtime': require('../../client/node_modules/react/jsx-runtime'),
      'react-router-dom': { Link: ({ children, ...props }) => React.createElement('a', props, children) },
      '../store/authStore': (sel) => (typeof sel === 'function' ? sel({ user: null }) : null),
      '../components/ui': uiStubs,
      '../components/ui/Button': uiStubs.Button,
      '../components/ui/Card': uiStubs.Card,
      '../components/ui/Badge': uiStubs.Badge,
    });
    const tree = HomeMod.default();
    const mains = findElements(tree, (el) => el.type === 'main' && el.props?.id === 'main-content');
    expect(mains).toHaveLength(1);
    expect(mains[0].props.tabIndex).toBe(-1);
  });

  test('SchedulePage replaces bare role="grid" with valid role="group" and tables expose keyboard-accessible regions', () => {
    const scheduleSource = readClientFile('src/pages/SchedulePage.jsx');
    expect(scheduleSource).not.toContain('role="grid"');
    expect(scheduleSource).toContain('className="schedule-calendar-grid" role="group"');

    const tablePages = [
      { file: 'src/pages/DashboardPage.jsx', label: 'Recent contests table' },
      { file: 'src/pages/ContestsPage.jsx', label: 'Past contests table' },
      { file: 'src/pages/LeaderboardPage.jsx', label: 'Leaderboard rankings table' },
    ];

    for (const { file, label } of tablePages) {
      const content = readClientFile(file);
      expect(content).toContain('role="region"');
      expect(content).toContain(`aria-label="${label}"`);
      expect(content).toContain('tabIndex={0}');
    }
  });

  test('Navbar closes mobile menu and restores scroll lock when viewport expands past 980px', () => {
    const effects = [];
    let menuOpen = true;
    const setMenuOpen = jest.fn((next) => {
      menuOpen = typeof next === 'function' ? next(menuOpen) : next;
    });
    let stateCall = 0;

    const mockReact = {
      ...React,
      useState: (init) => {
        const idx = stateCall++;
        if (idx === 0) return [menuOpen, setMenuOpen];
        return [typeof init === 'function' ? init() : init, jest.fn()];
      },
      useEffect: (fn) => {
        effects.push(fn);
      },
      useCallback: (fn) => fn,
      useId: () => 'nav-id',
      useRef: (v) => ({ current: v }),
    };

    const listeners = {};
    const mqlListeners = [];
    global.window = {
      innerWidth: 500,
      matchMedia: jest.fn(() => ({
        matches: false,
        addEventListener: jest.fn((_, cb) => mqlListeners.push(cb)),
        removeEventListener: jest.fn(),
      })),
      addEventListener: jest.fn((ev, cb) => {
        listeners[ev] = cb;
      }),
      removeEventListener: jest.fn(),
    };
    global.document = {
      body: { style: { overflow: '' } },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    try {
      const iconStubs = new Proxy(
        {},
        {
          get: (_, key) =>
            typeof key === 'string'
              ? (props) => React.createElement('svg', { 'data-icon': key, ...props })
              : undefined,
        }
      );
      const NavMod = loadClientModule('src/components/Navbar.jsx', {
        react: mockReact,
        'react/jsx-runtime': require('../../client/node_modules/react/jsx-runtime'),
        'react-router-dom': {
          Link: ({ children, ...props }) => React.createElement('a', props, children),
          useLocation: () => ({ pathname: '/dashboard' }),
          useNavigate: () => jest.fn(),
        },
        '../store/authStore': (sel) =>
          sel({ user: { username: 'alice' }, logout: jest.fn() }),
        '../api': { resolveAssetUrl: (u) => u },
        './ThemeSwitcher': () => React.createElement('div'),
        './ui/Icons': iconStubs,
      });

      NavMod.default();

      const cleanups = [];
      for (const eff of effects) {
        const ret = eff();
        if (typeof ret === 'function') cleanups.push(ret);
      }

      expect(global.document.body.style.overflow).toBe('hidden');
      expect(mqlListeners.length + (listeners.resize ? 1 : 0)).toBeGreaterThan(0);

      // Simulate expanding desktop viewport > 980px
      global.window.innerWidth = 1280;
      if (listeners.resize) listeners.resize();
      expect(setMenuOpen).toHaveBeenCalledWith(false);

      // Cleanup must restore body scroll lock
      for (const fn of cleanups) fn();
      expect(global.document.body.style.overflow).toBe('');
    } finally {
      delete global.window;
      delete global.document;
    }
  });

  test('no hardcoded hex, rgb(), or hsl() colors appear in client/src outside tokens.css', () => {
    const srcDir = path.join(CLIENT_ROOT, 'src');
    const files = walkFiles(srcDir).filter(
      (f) => path.normalize(f) !== path.normalize(path.join(srcDir, 'styles/tokens.css'))
    );

    const colorPattern = /(#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\()/;
    const violations = [];

    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (colorPattern.test(line)) {
          violations.push(`${path.relative(CLIENT_ROOT, file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
