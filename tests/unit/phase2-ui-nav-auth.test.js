const fs = require('fs');
const path = require('path');
const React = require('../../client/node_modules/react');
const { renderToStaticMarkup } = require('../../client/node_modules/react-dom/server');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function createStorageMock(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: jest.fn((key) => (store.has(key) ? store.get(key) : null)),
    setItem: jest.fn((key, val) => {
      store.set(String(key), String(val));
    }),
    removeItem: jest.fn((key) => {
      store.delete(String(key));
    }),
    _dump: () => Object.fromEntries(store.entries()),
  };
}

function createDocumentMock() {
  const listeners = new Map();
  return {
    documentElement: { dataset: {}, style: {} },
    body: { style: {} },
    activeElement: null,
    contains: () => true,
    addEventListener: jest.fn((event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    }),
    removeEventListener: jest.fn((event, fn) => {
      listeners.get(event)?.delete(fn);
    }),
    _dispatch: (event, payload) => {
      for (const fn of [...(listeners.get(event) || [])]) {
        fn(payload);
      }
    },
    _listenerCount: (event) => listeners.get(event)?.size || 0,
  };
}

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
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useId: () => 'test-id',
    useEffect: (fn, deps) => {
      const idx = effectCursor++;
      effects[idx] = { fn, deps };
    },
  };

  return {
    mockReact,
    render: (renderFn) => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return renderFn();
    },
    flushEffects: () => {
      const cleanups = [];
      for (const eff of effects) {
        if (eff && typeof eff.fn === 'function') {
          const cleanup = eff.fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        }
      }
      return () => {
        for (const c of cleanups) c();
      };
    },
    reset: () => {
      states = [];
      refs = [];
      effects = [];
    },
  };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined && children !== null) {
    findElements(children, predicate, out);
  }
  return out;
}

function getTextContent(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getTextContent).join('');
  if (typeof node === 'object' && node.props?.children !== undefined) {
    return getTextContent(node.props.children);
  }
  return '';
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

describe('UI/UX Phase 2: Shared UI, Navigation, Profile Menu, Theme Switcher & Auth Pages', () => {
  const originalWindow = global.window;
  const originalDocument = global.document;

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  describe('1. ThemeSwitcher + Phase 1 themeStore integration', () => {
    test('supports Light, Dark, and System via existing themeStore and persists choice', () => {
      const harness = createHookHarness();
      const localStorage = createStorageMock();
      const doc = createDocumentMock();
      const mql = {
        matches: true,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.window = {
        localStorage,
        matchMedia: jest.fn(() => mql),
        requestAnimationFrame: (cb) => { cb(); return 1; },
        cancelAnimationFrame: jest.fn(),
      };
      global.document = doc;

      const themeStoreMod = loadClientModule('src/store/themeStore.js');
      const realThemeStore = themeStoreMod.default;
      const useThemeHook = (selector) => selector(realThemeStore.getState());

      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: harness.mockReact });
      const { default: ThemeSwitcher } = loadClientModule('src/components/ThemeSwitcher.jsx', {
        react: harness.mockReact,
        '../store/themeStore': useThemeHook,
        './ui/Icons': Icons,
      });

      const cleanupTheme = realThemeStore.getState().initTheme();
      try {
        let tree = harness.render(() => ThemeSwitcher({ variant: 'segmented' }));
        harness.flushEffects();
        let radios = findElements(tree, (el) => el.props?.role === 'radio');
        expect(radios).toHaveLength(3);
        expect(radios[2].props['aria-checked']).toBe(true); // System default
        expect(doc.documentElement.dataset.theme).toBe('dark');

        // Select Light
        radios[0].props.onClick();
        expect(realThemeStore.getState().preference).toBe('light');
        expect(localStorage.setItem).toHaveBeenCalledWith('cca-theme', 'light');
        expect(doc.documentElement.dataset.theme).toBe('light');

        tree = harness.render(() => ThemeSwitcher({ variant: 'segmented' }));
        radios = findElements(tree, (el) => el.props?.role === 'radio');
        expect(radios[0].props['aria-checked']).toBe(true);

        // Select Dark
        radios[1].props.onClick();
        expect(realThemeStore.getState().preference).toBe('dark');
        expect(localStorage.setItem).toHaveBeenCalledWith('cca-theme', 'dark');
        expect(doc.documentElement.dataset.theme).toBe('dark');

        // Back to System -> respects dark OS matchMedia
        radios[2].props.onClick();
        expect(realThemeStore.getState().preference).toBe('system');
        expect(doc.documentElement.dataset.theme).toBe('dark');
      } finally {
        cleanupTheme();
      }
    });
  });

  describe('2. Navbar, Desktop/Mobile Navigation, Active Routes & Profile Menu', () => {
    function buildNavbarHarness({ user = null, loading = false, pathname = '/contests' } = {}) {
      const harness = createHookHarness();
      const doc = createDocumentMock();
      const navigate = jest.fn();
      const logout = jest.fn();
      const localStorage = createStorageMock();
      global.window = {
        localStorage,
        matchMedia: jest.fn(() => ({
          matches: false,
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
        })),
        requestAnimationFrame: (cb) => { cb(); return 1; },
        cancelAnimationFrame: jest.fn(),
      };
      global.document = doc;

      const themeStoreMod = loadClientModule('src/store/themeStore.js');
      const useThemeStore = themeStoreMod.default;
      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: harness.mockReact });
      const ThemeSwitcherMod = loadClientModule('src/components/ThemeSwitcher.jsx', {
        react: harness.mockReact,
        '../store/themeStore': useThemeStore,
        './ui/Icons': Icons,
      });

      const FakeLink = ({ to, children, ...rest }) =>
        React.createElement('a', { href: to, ...rest }, children);

      const useAuthStore = (selector) => selector({ user, loading, logout });

      const NavbarMod = loadClientModule('src/components/Navbar.jsx', {
        react: harness.mockReact,
        'react-router-dom': {
          Link: FakeLink,
          useLocation: () => ({ pathname, search: '' }),
          useNavigate: () => navigate,
        },
        '../store/authStore': useAuthStore,
        '../api': {
          resolveAssetUrl: (v) => (v && v.startsWith('/') ? `https://api.test${v}` : v || ''),
        },
        './ThemeSwitcher': ThemeSwitcherMod.default,
        './ui/Icons': Icons,
      });

      return { harness, Navbar: NavbarMod.default, doc, navigate, logout };
    }

    test('renders authenticated desktop routes, active aria-current, profile menu with initials/non-sensitive identity, and logout', () => {
      const { harness, Navbar, doc, navigate, logout } = buildNavbarHarness({
        user: {
          _id: 'secret-internal-id-123',
          username: 'coder_jane',
          email: 'jane@example.com',
          avatar: '',
        },
        pathname: '/dashboard',
      });

      let tree = harness.render(() => Navbar());
      harness.flushEffects();

      // Desktop primary routes
      const desktopNav = findElements(tree, (el) => el.props?.['aria-label'] === 'Main navigation')[0];
      const desktopLinks = findElements(desktopNav, (el) => el.props?.to);
      expect(desktopLinks.map((l) => l.props.to)).toEqual([
        '/dashboard',
        '/contests',
        '/leaderboard',
        '/schedule',
        '/upsolve',
      ]);

      const activeDashboard = desktopLinks.find((l) => l.props.to === '/dashboard');
      expect(activeDashboard.props['aria-current']).toBe('page');
      expect(activeDashboard.props.className).toContain('active');

      // Open profile menu
      const profileBtn = findElements(tree, (el) => el.props?.['aria-label'] === 'Account menu')[0];
      expect(profileBtn.props['aria-expanded']).toBe(false);
      profileBtn.props.onClick();

      tree = harness.render(() => Navbar());
      const cleanup = harness.flushEffects();

      const profileMenu = findElements(tree, (el) => el.props?.role === 'menu' && el.props?.['aria-label'] === 'Account options')[0];
      expect(profileMenu).toBeDefined();

      const menuText = getTextContent(profileMenu);
      expect(menuText).toContain('coder_jane');
      expect(menuText).toContain('jane@example.com');
      expect(menuText).not.toContain('secret-internal-id-123');

      // Initials fallback badge
      const initials = findElements(tree, (el) => String(el.props?.className || '').includes('nav-avatar--initials'))[0];
      expect(getTextContent(initials)).toBe('CJ');

      // Links inside profile menu cover Workspace + Settings
      const menuLinks = findElements(profileMenu, (el) => el.props?.to).map((l) => l.props.to);
      expect(menuLinks).toEqual(['/dashboard', '/schedule', '/connect-platforms', '/settings']);

      // Escape closes profile menu
      doc._dispatch('keydown', {
        key: 'Escape',
        preventDefault: jest.fn(),
        stopPropagation: jest.fn(),
      });
      tree = harness.render(() => Navbar());
      expect(findElements(tree, (el) => el.props?.role === 'menu' && el.props?.['aria-label'] === 'Account options')).toHaveLength(0);

      // Open again and click outside closes menu
      findElements(tree, (el) => el.props?.['aria-label'] === 'Account menu')[0].props.onClick();
      tree = harness.render(() => Navbar());
      harness.flushEffects();
      doc._dispatch('mousedown', { target: {} });
      tree = harness.render(() => Navbar());
      expect(findElements(tree, (el) => el.props?.role === 'menu' && el.props?.['aria-label'] === 'Account options')).toHaveLength(0);

      // Open again and trigger Logout
      findElements(tree, (el) => el.props?.['aria-label'] === 'Account menu')[0].props.onClick();
      tree = harness.render(() => Navbar());
      const logoutBtn = findElements(tree, (el) => el.props?.role === 'menuitem' && getTextContent(el) === 'Logout')[0];
      logoutBtn.props.onClick();

      expect(logout).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith('/login');
      cleanup();
    });

    test('renders unauthenticated routes and controls mobile drawer open/close state', () => {
      const { harness, Navbar, doc } = buildNavbarHarness({ user: null, pathname: '/contests' });

      let tree = harness.render(() => Navbar());
      harness.flushEffects();

      const desktopNav = findElements(tree, (el) => el.props?.['aria-label'] === 'Main navigation')[0];
      expect(findElements(desktopNav, (el) => el.props?.to).map((l) => l.props.to)).toEqual([
        '/contests',
        '/leaderboard',
      ]);

      const mobileToggle = findElements(tree, (el) => String(el.props?.className || '').includes('navbar-hamburger'))[0];
      expect(mobileToggle.props['aria-expanded']).toBe(false);

      // Open mobile drawer
      mobileToggle.props.onClick();
      tree = harness.render(() => Navbar());
      const cleanup = harness.flushEffects();

      const openDrawer = findElements(tree, (el) => String(el.props?.className || '').includes('navbar-mobile-menu--open'))[0];
      expect(openDrawer).toBeDefined();
      expect(openDrawer.props['aria-hidden']).toBe(false);

      // Clicking a mobile nav link closes mobile drawer
      const mobileLink = findElements(openDrawer, (el) => el.props?.to === '/leaderboard')[0];
      mobileLink.props.onClick();
      tree = harness.render(() => Navbar());
      expect(findElements(tree, (el) => String(el.props?.className || '').includes('navbar-mobile-menu--open'))).toHaveLength(0);

      // Re-open and close on Escape
      findElements(tree, (el) => String(el.props?.className || '').includes('navbar-hamburger'))[0].props.onClick();
      tree = harness.render(() => Navbar());
      harness.flushEffects();
      doc._dispatch('keydown', {
        key: 'Escape',
        preventDefault: jest.fn(),
        stopPropagation: jest.fn(),
      });
      tree = harness.render(() => Navbar());
      expect(findElements(tree, (el) => String(el.props?.className || '').includes('navbar-mobile-menu--open'))).toHaveLength(0);
      cleanup();
    });
  });

  describe('3. Shared UI Components (Button, PasswordInput, CustomDropdown, Alert, Card, EmptyState, Skeleton)', () => {
    test('PasswordInput starts masked and toggles visibility without form submission', () => {
      const harness = createHookHarness();
      const { default: PasswordInput } = loadClientModule('src/components/ui/PasswordInput.jsx', {
        react: harness.mockReact,
      });

      let tree = harness.render(() => PasswordInput({ id: 'pw', value: 'Secret123', onChange: jest.fn() }));
      let input = findElements(tree, (el) => el.type === 'input')[0];
      let toggle = findElements(tree, (el) => el.type === 'button')[0];

      expect(input.props.type).toBe('password');
      expect(toggle.props.type).toBe('button');
      expect(toggle.props['aria-label']).toBe('Show password');
      expect(toggle.props['aria-pressed']).toBe(false);

      toggle.props.onClick();
      tree = harness.render(() => PasswordInput({ id: 'pw', value: 'Secret123', onChange: jest.fn() }));
      input = findElements(tree, (el) => el.type === 'input')[0];
      toggle = findElements(tree, (el) => el.type === 'button')[0];
      expect(input.props.type).toBe('text');
      expect(toggle.props['aria-label']).toBe('Hide password');
      expect(toggle.props['aria-pressed']).toBe(true);
    });

    test('renders Button variants, Alert, Card, Badge, EmptyState, ErrorBanner, PageLoader, Skeleton, CustomDropdown cleanly', () => {
      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: React });
      const { default: Button } = loadClientModule('src/components/ui/Button.jsx', { react: React });
      const { Card, CardTitle } = loadClientModule('src/components/ui/Card.jsx', { react: React });
      const { Badge, PlatformBadge } = loadClientModule('src/components/ui/Badge.jsx', { react: React });
      const { default: Alert } = loadClientModule('src/components/ui/Alert.jsx', {
        react: React,
        './Icons': Icons,
      });
      const { default: ErrorBanner } = loadClientModule('src/components/ui/ErrorBanner.jsx', {
        react: React,
        './Button': Button,
        './Icons': Icons,
      });
      const { default: EmptyState } = loadClientModule('src/components/ui/EmptyState.jsx', { react: React });
      const { default: PageLoader } = loadClientModule('src/components/ui/PageLoader.jsx', { react: React });
      const { default: Skeleton } = loadClientModule('src/components/ui/Skeleton.jsx', { react: React });
      const { default: CustomDropdown } = loadClientModule('src/components/CustomDropdown.jsx', {
        react: React,
        './ui/Icons': Icons,
      });

      const markup = renderToStaticMarkup(
        React.createElement(
          'div',
          null,
          React.createElement(Button, { variant: 'danger', disabled: true }, 'Delete'),
          React.createElement(Card, { as: 'section', interactive: true }, React.createElement(CardTitle, null, 'Title')),
          React.createElement(Badge, { variant: 'positive', dot: true }, 'Active'),
          React.createElement(PlatformBadge, { platform: 'codeforces' }),
          React.createElement(Alert, { variant: 'error', title: 'Oops', onDismiss: () => {} }, 'Bad input'),
          React.createElement(ErrorBanner, { message: 'Network failed', onRetry: () => {} }),
          React.createElement(EmptyState, { title: 'No data', description: 'Connect a handle' }),
          React.createElement(PageLoader, { compact: true, label: 'Loading' }),
          React.createElement(Skeleton, { variant: 'text', lines: 2 }),
          React.createElement(CustomDropdown, {
            value: 'all',
            options: [{ value: 'all', label: 'All Platforms' }],
            ariaLabel: 'Platform',
          })
        )
      );

      expect(markup).toContain('btn--danger');
      expect(markup).toContain('<section class="card card--interactive">');
      expect(markup).toContain('badge--codeforces');
      expect(markup).toContain('role="alert"');
      expect(markup).toContain('Network failed');
      expect(markup).toContain('No data');
      expect(markup).toContain('skeleton-stack');
      expect(markup).toContain('custom-dropdown__trigger');
      expect(markup).not.toContain('▼');
    });
  });

  describe('4. Authentication Pages preserve API integration, validation & behavior', () => {
    function loadAuthDependencies(harness, overrides = {}) {
      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: harness.mockReact });
      const Button = loadClientModule('src/components/ui/Button.jsx', { react: harness.mockReact }).default;
      const Alert = loadClientModule('src/components/ui/Alert.jsx', {
        react: harness.mockReact,
        './Icons': Icons,
      }).default;
      const PasswordInput = loadClientModule('src/components/ui/PasswordInput.jsx', {
        react: harness.mockReact,
      }).default;
      const AuthLayout = loadClientModule('src/components/AuthLayout.jsx', {
        react: harness.mockReact,
        'react-router-dom': { Link: ({ to, children, ...r }) => React.createElement('a', { href: to, ...r }, children) },
        './ui/Icons': Icons,
      }).default;

      return {
        Icons,
        ui: {
          Alert,
          AuthLayout,
          Button,
          PasswordInput,
          useToast: () => overrides.toast || { success: jest.fn(), error: jest.fn() },
          BarChartIcon: Icons.BarChartIcon,
          CodeIcon: Icons.CodeIcon,
          RefreshIcon: Icons.RefreshIcon,
          TrophyIcon: Icons.TrophyIcon,
          MailIcon: Icons.MailIcon,
          ShieldIcon: Icons.ShieldIcon,
          LockIcon: Icons.LockIcon,
          CheckIcon: Icons.CheckIcon,
          AlertCircleIcon: Icons.AlertCircleIcon,
          CheckCircleIcon: Icons.CheckCircleIcon,
        },
        Link: ({ to, children, ...r }) => React.createElement('a', { href: to, ...r }, children),
      };
    }

    test('LoginPage handles username/email payload, rememberMe flag, and redirect destination', async () => {
      const harness = createHookHarness();
      const loginMock = jest.fn().mockResolvedValue({
        username: 'alice',
        platformHandles: { codeforces: 'alice_cf' },
      });
      const navigate = jest.fn();
      const deps = loadAuthDependencies(harness);

      const { default: LoginPage } = loadClientModule('src/pages/LoginPage.jsx', {
        react: harness.mockReact,
        'react-router-dom': {
          Link: deps.Link,
          useNavigate: () => navigate,
          useSearchParams: () => [new URLSearchParams('redirect=/upsolve')],
        },
        '../store/authStore': (selector) => selector({ login: loginMock }),
        '../api': { sanitizeRedirectPath: (raw, fb) => (raw && raw.startsWith('/') ? raw : fb) },
        '../components/ui': deps.ui,
      });

      let tree = harness.render(() => LoginPage());
      findElements(tree, (el) => el.props?.id === 'login-email')[0].props.onChange({ target: { value: ' alice_cf ' } });
      tree = harness.render(() => LoginPage());
      findElements(tree, (el) => el.props?.id === 'login-password')[0].props.onChange({ target: { value: 'Secret123' } });
      tree = harness.render(() => LoginPage());
      findElements(tree, (el) => el.props?.type === 'checkbox')[0].props.onChange({ target: { checked: true } });

      tree = harness.render(() => LoginPage());
      const form = findElements(tree, (el) => el.type === 'form')[0];
      await form.props.onSubmit({ preventDefault: jest.fn() });

      expect(loginMock).toHaveBeenCalledWith(
        { username: 'alice_cf', password: 'Secret123' },
        { rememberMe: true }
      );
      expect(navigate).toHaveBeenCalledWith('/upsolve', { replace: true });
    });

    test('RegisterPage blocks mismatched passwords and handles verification resend flow', async () => {
      const harness = createHookHarness();
      const registerMock = jest.fn().mockResolvedValue({
        requiresVerification: true,
        email: 'new@example.com',
      });
      const resendVerification = jest.fn().mockResolvedValue({});
      const navigate = jest.fn();
      const toast = { success: jest.fn() };
      const deps = loadAuthDependencies(harness, { toast });

      const { default: RegisterPage } = loadClientModule('src/pages/RegisterPage.jsx', {
        react: harness.mockReact,
        'react-router-dom': { Link: deps.Link, useNavigate: () => navigate },
        '../store/authStore': (selector) => selector({ register: registerMock }),
        '../api': { authAPI: { resendVerification } },
        '../components/ui': deps.ui,
      });

      let tree = harness.render(() => RegisterPage());
      findElements(tree, (el) => el.props?.id === 'register-email')[0].props.onChange({ target: { value: 'new@example.com' } });
      tree = harness.render(() => RegisterPage());
      findElements(tree, (el) => el.props?.id === 'register-username')[0].props.onChange({ target: { value: 'newuser' } });
      tree = harness.render(() => RegisterPage());
      findElements(tree, (el) => el.props?.id === 'register-password')[0].props.onChange({ target: { value: 'Password1' } });
      tree = harness.render(() => RegisterPage());
      findElements(tree, (el) => el.props?.id === 'register-confirm-password')[0].props.onChange({ target: { value: 'Different1' } });

      tree = harness.render(() => RegisterPage());
      await findElements(tree, (el) => el.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
      expect(registerMock).not.toHaveBeenCalled();

      tree = harness.render(() => RegisterPage());
      expect(getTextContent(findElements(tree, (el) => el.type === deps.ui.Alert)[0])).toContain('Passwords do not match');

      // Matching passwords trigger verification pending + resend
      findElements(tree, (el) => el.props?.id === 'register-confirm-password')[0].props.onChange({ target: { value: 'Password1' } });
      tree = harness.render(() => RegisterPage());
      await findElements(tree, (el) => el.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
      expect(registerMock).toHaveBeenCalledTimes(1);

      tree = harness.render(() => RegisterPage());
      const resendBtn = findElements(tree, (el) => el.type === deps.ui.Button)[0];
      await resendBtn.props.onClick();
      expect(resendVerification).toHaveBeenCalledWith({ email: 'new@example.com' });
      expect(toast.success).toHaveBeenCalledWith('Verification email resent!');
    });

    test('ForgotPasswordPage validates email client-side and calls authAPI.forgotPassword', async () => {
      const harness = createHookHarness();
      const forgotPassword = jest.fn().mockResolvedValue({});
      const deps = loadAuthDependencies(harness);

      const { default: ForgotPasswordPage } = loadClientModule('src/pages/ForgotPasswordPage.jsx', {
        react: harness.mockReact,
        'react-router-dom': { Link: deps.Link },
        '../api': { authAPI: { forgotPassword } },
        '../components/ui': deps.ui,
      });

      let tree = harness.render(() => ForgotPasswordPage());
      findElements(tree, (el) => el.props?.id === 'forgot-email')[0].props.onChange({ target: { value: 'bad-email' } });
      tree = harness.render(() => ForgotPasswordPage());
      await findElements(tree, (el) => el.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
      expect(forgotPassword).not.toHaveBeenCalled();

      findElements(tree, (el) => el.props?.id === 'forgot-email')[0].props.onChange({ target: { value: 'user@example.com' } });
      tree = harness.render(() => ForgotPasswordPage());
      await findElements(tree, (el) => el.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });
      expect(forgotPassword).toHaveBeenCalledWith({ email: 'user@example.com' });

      tree = harness.render(() => ForgotPasswordPage());
      expect(getTextContent(tree)).toContain('The link expires in 15 minutes');
    });

    test('ResetPasswordPage enforces complexity and calls authAPI.resetPassword cleanly', async () => {
      const harness = createHookHarness();
      const resetPassword = jest.fn().mockResolvedValue({});
      const toast = { success: jest.fn() };
      const deps = loadAuthDependencies(harness, { toast });

      global.window = {
        location: { pathname: '/reset-password', hash: '#token=tok-999', search: '' },
        history: { state: null, replaceState: jest.fn() },
      };

      const { default: ResetPasswordPage } = loadClientModule('src/pages/ResetPasswordPage.jsx', {
        react: harness.mockReact,
        'react-router-dom': { Link: deps.Link, useSearchParams: () => [new URLSearchParams('')] },
        '../api': { authAPI: { resetPassword } },
        '../components/ui': deps.ui,
      });

      let tree = harness.render(() => ResetPasswordPage());
      findElements(tree, (el) => el.props?.id === 'reset-new-password')[0].props.onChange({ target: { value: 'StrongPass1' } });
      tree = harness.render(() => ResetPasswordPage());
      findElements(tree, (el) => el.props?.id === 'reset-confirm-password')[0].props.onChange({ target: { value: 'StrongPass1' } });

      tree = harness.render(() => ResetPasswordPage());
      await findElements(tree, (el) => el.type === 'form')[0].props.onSubmit({ preventDefault: jest.fn() });

      expect(resetPassword).toHaveBeenCalledWith({
        token: 'tok-999',
        newPassword: 'StrongPass1',
        confirmNewPassword: 'StrongPass1',
      });
      expect(toast.success).toHaveBeenCalledWith('Password reset complete');
    });

    test('VerifyEmailPage renders error on missing params and verifies valid links cleanly', async () => {
      const harness = createHookHarness();
      const verifyEmailMock = jest.fn().mockResolvedValue({ message: 'Verified!' });
      const navigate = jest.fn();
      const deps = loadAuthDependencies(harness);

      const loadVerify = (query) =>
        loadClientModule('src/pages/VerifyEmailPage.jsx', {
          react: harness.mockReact,
          'react-router-dom': {
            Link: deps.Link,
            useNavigate: () => navigate,
            useSearchParams: () => [new URLSearchParams(query)],
          },
          '../store/authStore': (selector) => selector({ verifyEmail: verifyEmailMock }),
          '../components/ui': {
            AlertCircleIcon: deps.ui.AlertCircleIcon,
            Button: deps.ui.Button,
            Card: ({ children, ...r }) => React.createElement('div', r, children),
            CheckCircleIcon: deps.ui.CheckCircleIcon,
            PageLoader: ({ label }) => React.createElement('div', null, label),
          },
        }).default;

      const VerifyInvalid = loadVerify('');
      let tree = harness.render(() => VerifyInvalid());
      harness.flushEffects();
      tree = harness.render(() => VerifyInvalid());
      expect(getTextContent(tree)).toContain('Invalid verification link');

      harness.reset();
      jest.useFakeTimers();
      try {
        const VerifyValid = loadVerify('email=a%40b.com&token=vtok-1');
        tree = harness.render(() => VerifyValid());
        harness.flushEffects();
        await Promise.resolve();
        await Promise.resolve();

        expect(verifyEmailMock).toHaveBeenCalledWith({ email: 'a@b.com', token: 'vtok-1' });
        tree = harness.render(() => VerifyValid());
        expect(getTextContent(tree)).toContain('Verification successful');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('5. Stylesheet & Token Hygiene Invariants', () => {
    test('Phase 2 modified stylesheets and components contain no hardcoded hex/rgb colors and include responsive rules', () => {
      const filesToCheck = [
        'src/styles/layout.css',
        'src/styles/components.css',
        'src/styles/pages.css',
        'src/components/Navbar.jsx',
        'src/components/ThemeSwitcher.jsx',
        'src/components/AuthLayout.jsx',
        'src/components/ui/Icons.jsx',
        'src/pages/LoginPage.jsx',
        'src/pages/RegisterPage.jsx',
        'src/pages/ForgotPasswordPage.jsx',
        'src/pages/ResetPasswordPage.jsx',
        'src/pages/VerifyEmailPage.jsx',
      ];

      const colorRegex = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;
      for (const rel of filesToCheck) {
        const content = fs.readFileSync(path.join(CLIENT_ROOT, rel), 'utf8');
        expect({ file: rel, hasHardcodedColor: colorRegex.test(content) }).toEqual({
          file: rel,
          hasHardcodedColor: false,
        });
      }

      const layoutCss = fs.readFileSync(path.join(CLIENT_ROOT, 'src/styles/layout.css'), 'utf8');
      expect(layoutCss).toContain('@media (max-width: 980px)');
      expect(layoutCss).toContain('@media (max-width: 480px)');

      const pagesCss = fs.readFileSync(path.join(CLIENT_ROOT, 'src/styles/pages.css'), 'utf8');
      expect(pagesCss).toContain('@media (max-width: 980px)');
      expect(pagesCss).toContain('@media (max-width: 768px)');
      expect(pagesCss).toContain('@media (max-width: 480px)');
    });
  });
});
