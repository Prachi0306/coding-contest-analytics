const fs = require('fs');
const path = require('path');
const React = require('../../client/node_modules/react');
const { renderToStaticMarkup } = require('../../client/node_modules/react-dom/server');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function createHookHarness() {
  let states = [];
  let refs = [];
  let effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const mockReact = {
    ...React,
    useState: (init) => {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setter = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next;
      };
      return [states[idx], setter];
    },
    useRef: (init) => {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: (fn, deps) => {
      const idx = effectCursor++;
      effects[idx] = { fn, deps };
    },
  };

  return {
    mockReact,
    render: (fn) => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return fn();
    },
    flushEffects: () => {
      for (const eff of effects) {
        if (eff && typeof eff.fn === 'function') eff.fn();
      }
    },
  };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const c of node) findElements(c, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children !== undefined && node.props?.children !== null) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

function loadClientModule(relPath, customRequireMap = {}) {
  const absPath = path.join(CLIENT_ROOT, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const rewritten = source.replace(/import\.meta\.env/g, JSON.stringify({ VITE_API_URL: '/api', DEV: false }));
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

  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(localRequire, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

describe('UI/UX Phase 4: Home, Schedule, Upsolve, Settings & Connect Platforms Redesign', () => {
  test('1. HomePage renders authenticated & visitor CTAs, supported PlatformBadges, and workflow steps', () => {
    const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: React });
    const Button = loadClientModule('src/components/ui/Button.jsx', { react: React }).default;
    const { Card } = loadClientModule('src/components/ui/Card.jsx', { react: React });
    const { Badge, PlatformBadge } = loadClientModule('src/components/ui/Badge.jsx', { react: React });
    const FakeLink = ({ to, children, ...rest }) => React.createElement('a', { href: to, ...rest }, children);

    const loadHome = (user) =>
      loadClientModule('src/pages/HomePage.jsx', {
        react: React,
        'react-router-dom': { Link: FakeLink },
        '../store/authStore': (sel) => sel({ user }),
        '../components/ui': { ...Icons, PlatformBadge },
        '../components/ui/Button': Button,
        '../components/ui/Card': Card,
        '../components/ui/Badge': Badge,
      }).default;

    const HomeVisitor = loadHome(null);
    const visitorHtml = renderToStaticMarkup(React.createElement(HomeVisitor));
    expect(visitorHtml).toContain('Get Started Free');
    expect(visitorHtml).toContain('href="/register"');
    expect(visitorHtml).toContain('Browse Contests');
    expect(visitorHtml).toContain('View Leaderboard');
    expect(visitorHtml).toContain('Codeforces');
    expect(visitorHtml).toContain('LeetCode');
    expect(visitorHtml).toContain('CodeChef');
    expect(visitorHtml).not.toContain('🚀');

    const HomeAuth = loadHome({ id: 'u1', username: 'alice' });
    const authHtml = renderToStaticMarkup(React.createElement(HomeAuth));
    expect(authHtml).toContain('Open Dashboard');
    expect(authHtml).toContain('href="/dashboard"');
    expect(authHtml).toContain('Open Upsolve Tracker');
  });

  test('2. SettingsPage integrates ThemeSwitcher, preserves username edit & platform handle update payloads', async () => {
    const harness = createHookHarness();
    const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: harness.mockReact });
    const Button = (props) => React.createElement('button', props, props.children);
    const { Card } = loadClientModule('src/components/ui/Card.jsx', { react: harness.mockReact });
    const { Badge } = loadClientModule('src/components/ui/Badge.jsx', { react: harness.mockReact });
    const Alert = loadClientModule('src/components/ui/Alert.jsx', {
      react: harness.mockReact,
      './Icons': Icons,
    }).default;

    const updateUsername = jest.fn().mockResolvedValue({ data: { user: { id: 'u1', username: 'new_alice', email: 'a@b.com' } } });
    const connect = jest.fn().mockResolvedValue({ data: { success: true } });
    const getStatus = jest.fn().mockResolvedValue({
      data: { status: { codeforces: { handle: 'cf_old' }, leetcode: { handle: '' }, codechef: { handle: '' } } },
    });
    const checkAuth = jest.fn().mockResolvedValue();
    const updateUser = jest.fn();

    let tree = null;
    const FakeThemeSwitcher = (props) => React.createElement('div', { ...props, 'data-theme-switcher': props.variant });
    const { default: SettingsPage } = loadClientModule('src/pages/SettingsPage.jsx', {
      react: harness.mockReact,
      'react-router-dom': { useNavigate: () => jest.fn() },
      '../api': {
        platformsAPI: { getStatus, connect },
        authAPI: { updateUsername, updateAvatar: jest.fn() },
        resolveAssetUrl: () => '',
      },
      '../store/authStore': (sel) =>
        sel({
          user: { id: 'u1', username: 'alice', email: 'a@b.com' },
          updateUser,
          checkAuth,
          logout: jest.fn(),
        }),
      '../store/themeStore': (sel) => sel({ preference: 'system', resolvedTheme: 'dark' }),
      '../components/ThemeSwitcher': FakeThemeSwitcher,
      '../components/ui': {
        ...Icons,
        Alert,
        Badge,
        Button,
        Card,
        ConfirmModal: (props) => React.createElement('div', { 'data-modal-open': String(Boolean(props.open)) }),
        PageLoader: ({ label }) => React.createElement('div', null, label),
      },
    });

    tree = harness.render(() => SettingsPage());
    harness.flushEffects();
    await Promise.resolve();
    await Promise.resolve();

    tree = harness.render(() => SettingsPage());
    expect(findElements(tree, (n) => n.type === FakeThemeSwitcher && n.props?.variant === 'segmented')).toHaveLength(1);

    // Trigger username edit and save
    const editUserBtn = findElements(tree, (n) => n.props?.title === 'Edit username')[0];
    editUserBtn.props.onClick();
    tree = harness.render(() => SettingsPage());

    const usernameInput = findElements(tree, (n) => n.props?.['aria-label'] === 'New username')[0];
    usernameInput.props.onChange({ target: { value: 'new_alice' } });
    tree = harness.render(() => SettingsPage());

    const usernameForm = findElements(tree, (n) => n.type === 'form' && String(n.props?.className || '').includes('settings-username-form'))[0];
    await usernameForm.props.onSubmit({ preventDefault: jest.fn() });
    expect(updateUsername).toHaveBeenCalledWith({ username: 'new_alice' });

    // Edit platform handles and save
    tree = harness.render(() => SettingsPage());
    const editHandlesBtn = findElements(
      tree,
      (n) => n.type === Button && JSON.stringify(n.props?.children || '').includes('Handles')
    )[0];
    editHandlesBtn.props.onClick();
    tree = harness.render(() => SettingsPage());

    const lcInput = findElements(tree, (n) => n.props?.id === 'settings-handle-leetcode')[0];
    lcInput.props.onChange({ target: { value: 'lc_alice' } });
    tree = harness.render(() => SettingsPage());

    const handleForm = findElements(tree, (n) => n.type === 'form' && String(n.props?.className || '').includes('settings-handle-form'))[0];
    await handleForm.props.onSubmit({ preventDefault: jest.fn() });
    expect(connect).toHaveBeenCalledWith({
      codeforces: 'cf_old',
      leetcode: 'lc_alice',
      codechef: '',
    });
  });

  test('3. ConnectPlatformsPage validates empty submission and connects handles before redirecting', async () => {
    const harness = createHookHarness();
    const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: harness.mockReact });
    const Button = (props) => React.createElement('button', props, props.children);
    const { Card } = loadClientModule('src/components/ui/Card.jsx', { react: harness.mockReact });
    const { Badge } = loadClientModule('src/components/ui/Badge.jsx', { react: harness.mockReact });
    const Alert = loadClientModule('src/components/ui/Alert.jsx', {
      react: harness.mockReact,
      './Icons': Icons,
    }).default;

    const connect = jest.fn().mockResolvedValue({ data: { success: true } });
    const getStatus = jest.fn().mockResolvedValue({
      data: { status: { codeforces: {}, leetcode: {}, codechef: {} } },
    });
    const navigate = jest.fn();
    const checkAuth = jest.fn().mockResolvedValue();

    const { default: ConnectPlatformsPage } = loadClientModule('src/pages/ConnectPlatformsPage.jsx', {
      react: harness.mockReact,
      'react-router-dom': { useNavigate: () => navigate },
      '../api': { platformsAPI: { getStatus, connect } },
      '../store/authStore': (sel) => sel({ checkAuth }),
      '../components/ui': {
        ...Icons,
        Alert,
        Badge,
        Button,
        Card,
        PageLoader: ({ label }) => React.createElement('div', null, label),
      },
    });

    let tree = harness.render(() => ConnectPlatformsPage());
    harness.flushEffects();
    await Promise.resolve();
    await Promise.resolve();

    // Empty submit shows error
    tree = harness.render(() => ConnectPlatformsPage());
    await findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
    expect(connect).not.toHaveBeenCalled();

    // Enter Codeforces handle -> calls connect
    findElements(tree, (n) => n.props?.id === 'connect-codeforces')[0].props.onChange({ target: { value: 'tourist' } });
    tree = harness.render(() => ConnectPlatformsPage());

    jest.useFakeTimers();
    try {
      await findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
      expect(connect).toHaveBeenCalledWith({ codeforces: 'tourist', leetcode: '', codechef: '' });
      expect(checkAuth).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1000);
      expect(navigate).toHaveBeenCalledWith('/dashboard');
    } finally {
      jest.useRealTimers();
    }
  });

  test('4. SchedulePage calendar navigation & daily agenda work cleanly without hardcoded colors', () => {
    const htmlIconsCheck = fs.readFileSync(path.join(CLIENT_ROOT, 'src/pages/SchedulePage.jsx'), 'utf8');
    expect(htmlIconsCheck).toContain('schedule-planner');
    expect(htmlIconsCheck).toContain('Daily Agenda');
    expect(htmlIconsCheck).toContain('Previous month');
    expect(htmlIconsCheck).toContain('Next month');

    const colorRegex = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;
    const filesToCheck = [
      'src/pages/HomePage.jsx',
      'src/pages/SchedulePage.jsx',
      'src/pages/UpsolvePage.jsx',
      'src/pages/SettingsPage.jsx',
      'src/pages/ConnectPlatformsPage.jsx',
      'src/utils/upsolveUtils.js',
      'src/styles/pages.css',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(CLIENT_ROOT, rel), 'utf8');
      expect({ file: rel, hasHardcodedColor: colorRegex.test(content) }).toEqual({
        file: rel,
        hasHardcodedColor: false,
      });
    }
  });
});
