const fs = require('fs');
const path = require('path');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function createMockStorage() {
  const store = new Map();
  return {
    getItem: jest.fn((key) => (store.has(key) ? store.get(key) : null)),
    setItem: jest.fn((key, val) => {
      store.set(String(key), String(val));
    }),
    removeItem: jest.fn((key) => {
      store.delete(String(key));
    }),
    clear: jest.fn(() => {
      store.clear();
    }),
    _dump: () => Object.fromEntries(store.entries()),
  };
}

function loadClientModule(relPath, customRequireMap = {}, importMetaEnv = { VITE_API_URL: '/api' }) {
  const absPath = path.join(CLIENT_ROOT, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const rewritten = source.replace(/import\.meta\.env/g, JSON.stringify(importMetaEnv));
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
      return require(require.resolve(specifier, { paths: [path.dirname(absPath), path.join(CLIENT_ROOT, 'node_modules')] }));
    } catch {
      return require(specifier);
    }
  };

  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(localRequire, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

describe('Milestone 2 Track 2 Frontend Auth UX, Storage Precedence & Reset Privacy', () => {
  const originalWindow = global.window;

  afterEach(() => {
    global.window = originalWindow;
    jest.restoreAllMocks();
  });

  describe('sanitizeRedirectPath open-redirect and auth-loop protection', () => {
    it('allows safe internal routes and blocks external, protocol-relative, backslash, and auth-loop targets', () => {
      const { sanitizeRedirectPath } = loadClientModule('src/api.js');

      expect(sanitizeRedirectPath('/dashboard')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/upsolve?contest=2266#p1')).toBe('/upsolve?contest=2266#p1');
      expect(sanitizeRedirectPath('/settings')).toBe('/settings');

      // Blocks external URLs, protocol-relative, backslashes, control chars, schemes
      expect(sanitizeRedirectPath('https://evil.com/phish')).toBe('/dashboard');
      expect(sanitizeRedirectPath('http://evil.com')).toBe('/dashboard');
      expect(sanitizeRedirectPath('//evil.com/dashboard')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/\\evil.com')).toBe('/dashboard');
      expect(sanitizeRedirectPath('javascript:alert(1)')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/dashboard\r\n')).toBe('/dashboard');
      expect(sanitizeRedirectPath('')).toBe('/dashboard');
      expect(sanitizeRedirectPath(null, '/fallback')).toBe('/fallback');

      // Blocks auth pages to prevent redirect loops
      expect(sanitizeRedirectPath('/login')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/login?redirect=/dashboard')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/register')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/verify-email?token=abc')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/forgot-password')).toBe('/dashboard');
      expect(sanitizeRedirectPath('/reset-password')).toBe('/dashboard');
    });
  });

  describe('authStore Remember Me dual storage & api.js precedence alignment', () => {
    function setupStorageHarness() {
      const localStorage = createMockStorage();
      const sessionStorage = createMockStorage();
      global.window = {
        localStorage,
        sessionStorage,
        location: { pathname: '/dashboard', search: '', hash: '', href: 'https://app.test/dashboard' },
      };

      const apiModule = loadClientModule('src/api.js');
      const authStoreModule = loadClientModule('src/store/authStore.js', {
        '../api': apiModule,
      });

      return {
        localStorage,
        sessionStorage,
        apiModule,
        useAuthStore: authStoreModule.default,
      };
    }

    it('persists checked Remember Me logins to localStorage and unchecked logins to sessionStorage, clearing opposite storage on switch', async () => {
      const { localStorage, sessionStorage, apiModule, useAuthStore } = setupStorageHarness();

      jest.spyOn(apiModule.authAPI, 'login')
        .mockResolvedValueOnce({
          data: {
            user: { id: 'u1', email: 'u1@example.com', username: 'u1' },
            tokens: { accessToken: 'token-local-1' },
          },
        })
        .mockResolvedValueOnce({
          data: {
            user: { id: 'u2', email: 'u2@example.com', username: 'u2' },
            tokens: { accessToken: 'token-session-2' },
          },
        })
        .mockResolvedValueOnce({
          data: {
            user: { id: 'u3', email: 'u3@example.com', username: 'u3' },
            tokens: { accessToken: 'token-local-3' },
          },
        });

      // 1. Checked Remember Me -> localStorage only
      await useAuthStore.getState().login({ email: 'u1@example.com', password: 'Password1' }, { rememberMe: true });
      expect(localStorage._dump().token).toBe('token-local-1');
      expect(sessionStorage._dump().token).toBeUndefined();

      // 2. Existing localStorage session followed by unchecked login -> moves to sessionStorage, clears localStorage
      await useAuthStore.getState().login({ email: 'u2@example.com', password: 'Password1' }, { rememberMe: false });
      expect(sessionStorage._dump().token).toBe('token-session-2');
      expect(localStorage._dump().token).toBeUndefined();
      expect(localStorage._dump().user).toBeUndefined();

      // 3. Existing sessionStorage session followed by checked login -> moves to localStorage, clears sessionStorage
      await useAuthStore.getState().login({ email: 'u3@example.com', password: 'Password1' }, { rememberMe: true });
      expect(localStorage._dump().token).toBe('token-local-3');
      expect(sessionStorage._dump().token).toBeUndefined();
      expect(sessionStorage._dump().user).toBeUndefined();

      // 4. Logout clears both storages
      useAuthStore.getState().logout();
      expect(localStorage._dump()).toEqual({});
      expect(sessionStorage._dump()).toEqual({});
      expect(useAuthStore.getState().user).toBeNull();
    });

    it('resolves orphaned user or invalid token in localStorage consistently with api.js and keeps valid sessionStorage token', async () => {
      const localStorage = createMockStorage();
      const sessionStorage = createMockStorage();
      // Orphaned/corrupted localStorage entries alongside valid sessionStorage session
      localStorage.setItem('user', JSON.stringify({ id: 'stale-local', email: 'stale@example.com' }));
      localStorage.setItem('token', 'null');
      sessionStorage.setItem('token', 'valid-session-jwt');
      sessionStorage.setItem('user', JSON.stringify({ id: 'real-sess', email: 'sess@example.com' }));

      global.window = {
        localStorage,
        sessionStorage,
        location: { pathname: '/dashboard', search: '', hash: '', href: 'https://app.test/dashboard' },
      };

      const apiModule = loadClientModule('src/api.js');
      const authStoreModule = loadClientModule('src/store/authStore.js', {
        '../api': apiModule,
      });
      const useAuthStore = authStoreModule.default;

      // Initial hydration picks sessionStorage's valid token & user, ignoring localStorage's orphaned keys
      expect(useAuthStore.getState().user).toEqual({ id: 'real-sess', email: 'sess@example.com' });

      // API request interceptor attaches sessionStorage token
      const reqCfg = { headers: {} };
      const reqInterceptor = apiModule.default.interceptors.request.handlers[0].fulfilled;
      const modifiedCfg = reqInterceptor(reqCfg);
      expect(modifiedCfg.headers.Authorization).toBe('Bearer valid-session-jwt');

      // checkAuth updates user back into sessionStorage (active token storage), not localStorage
      const freshProfile = { id: 'real-sess', email: 'sess@example.com', username: 'freshsess' };
      jest.spyOn(apiModule.authAPI, 'getProfile').mockResolvedValue({ data: { user: freshProfile } });
      await useAuthStore.getState().checkAuth();

      expect(JSON.parse(sessionStorage._dump().user)).toEqual(freshProfile);
      expect(localStorage._dump().token).toBe('null');
    });
  });

  describe('ResetPasswordPage URL scrubbing and token capture privacy', () => {
    it('extracts token from hash fragment before query fallback and scrubs URL via replaceState without touching Web Storage', () => {
      const localStorage = createMockStorage();
      const sessionStorage = createMockStorage();
      const replaceState = jest.fn();

      global.window = {
        localStorage,
        sessionStorage,
        location: {
          pathname: '/reset-password',
          hash: '#token=secret-fragment-token-123',
          search: '',
        },
        history: {
          state: { idx: 0 },
          replaceState,
        },
      };

      const effectCallbacks = [];
      const mockReact = {
        useState: (init) => [typeof init === 'function' ? init() : init, jest.fn()],
        useRef: (init) => ({ current: init }),
        useEffect: (cb) => {
          effectCallbacks.push(cb);
        },
      };

      const resetModule = loadClientModule('src/pages/ResetPasswordPage.jsx', {
        react: mockReact,
        'react-router-dom': {
          Link: () => null,
          useSearchParams: () => [new URLSearchParams('')],
        },
        '../api': { authAPI: { resetPassword: jest.fn() } },
        '../components/ui': {
          Alert: () => null,
          Button: () => null,
          PasswordInput: () => null,
          useToast: () => ({ success: jest.fn() }),
        },
      });

      expect(
        resetModule.extractResetTokenFromLocation({
          hash: '#token=frag-tok',
          search: '?token=query-tok',
        })
      ).toBe('frag-tok');
      expect(
        resetModule.extractResetTokenFromLocation({
          hash: '',
          search: '?token=query-tok',
        })
      ).toBe('query-tok');

      const element = resetModule.default();
      expect(element).toBeDefined();

      // Run mount effect that scrubs window.location
      expect(effectCallbacks).toHaveLength(1);
      effectCallbacks[0]();

      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith({ idx: 0 }, '', '/reset-password');
      expect(localStorage.setItem).not.toHaveBeenCalled();
      expect(sessionStorage.setItem).not.toHaveBeenCalled();
    });
  });
});
