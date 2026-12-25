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
    setItem: jest.fn((key, value) => {
      store.set(String(key), String(value));
    }),
    removeItem: jest.fn((key) => {
      store.delete(String(key));
    }),
  };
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

describe('UI/UX Phase 3: Dashboard, Contests & Leaderboard Redesign', () => {
  const originalWindow = global.window;

  afterEach(() => {
    global.window = originalWindow;
    jest.restoreAllMocks();
  });

  describe('1. Dashboard utilities & theme-aware rendering', () => {
    test('dashboardUtils uses semantic CSS tokens and derives truthful bestRank & ratedContestsCount', () => {
      const utils = loadClientModule('src/utils/dashboardUtils.js');

      for (const cfg of Object.values(utils.PLATFORM_COLORS)) {
        expect(cfg.main).toMatch(/^var\(--/);
        expect(cfg.stroke).toMatch(/^var\(--/);
        expect(cfg.bg).toMatch(/^var\(--/);
        expect(cfg.border).toMatch(/^var\(--/);
      }
      for (const token of utils.DONUT_COLORS) {
        expect(token).toMatch(/^var\(--/);
      }

      const derived = utils.computeDashboardDerivedData(
        [
          {
            platform: 'codeforces',
            handle: 'cf_alice',
            maxRating: 1850,
            contests: [
              { contestId: '1', contestName: 'CF 900', rank: 140, rating: 1700, timestamp: '2026-01-01T10:00:00Z' },
              { contestId: '2', contestName: 'CF 901', rank: 42, rating: 1850, timestamp: '2026-01-10T10:00:00Z' },
            ],
          },
          {
            platform: 'codechef',
            handle: 'cc_alice',
            maxRating: null,
            contests: [
              { contestId: 'S1', contestName: 'Starters Unrated', rank: 0, rating: null, timestamp: '2026-01-12T10:00:00Z' },
            ],
          },
        ],
        [{ userId: 'u1', rank: 4 }],
        { id: 'u1' }
      );

      expect(derived.totalContests).toBe(3);
      expect(derived.ratedContestsCount).toBe(2);
      expect(derived.bestRank).toBe(42);
      expect(derived.userRank).toBe(4);
      expect(derived.maxRating).toBe(1850);
    });

    test('DashboardPage renders quick links, KPI insights, and theme-token chart config cleanly', () => {
      const utils = loadClientModule('src/utils/dashboardUtils.js');
      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: React });
      const { Button } = { Button: (props) => React.createElement('button', props, props.children) };
      const { Card } = loadClientModule('src/components/ui/Card.jsx', { react: React });
      const { Badge, PlatformBadge } = loadClientModule('src/components/ui/Badge.jsx', { react: React });
      const Alert = loadClientModule('src/components/ui/Alert.jsx', { react: React, './Icons': Icons }).default;
      const ErrorBanner = loadClientModule('src/components/ui/ErrorBanner.jsx', {
        react: React,
        './Button': Button,
        './Icons': Icons,
      }).default;
      const EmptyState = loadClientModule('src/components/ui/EmptyState.jsx', { react: React }).default;
      const PageLoader = loadClientModule('src/components/ui/PageLoader.jsx', { react: React }).default;
      const Skeleton = loadClientModule('src/components/ui/Skeleton.jsx', { react: React }).default;

      let sIdx = 0;
      const mockStates = [
        [
          {
            platform: 'codeforces',
            handle: 'cf_dev',
            status: 'success',
            rating: 1725,
            maxRating: 1800,
            stale: false,
            contests: [
              { contestId: '2100', contestName: 'CF Round 2100', rank: 55, rating: 1725, timestamp: '2026-10-01T12:00:00Z' },
            ],
          },
        ],
        [],
        { codeforces: { status: 'success' } },
        [{ userId: 'u_dev', rank: 2 }],
        '',
        false,
        '',
        '',
        true,
        false,
        null,
        false,
        '2026-10-01T13:00:00Z',
        '2026-10-01T13:00:00Z',
        false,
        { codeforces: true, leetcode: true, codechef: true },
      ];

      const mockReact = {
        ...React,
        useState: () => [mockStates[sIdx++], jest.fn()],
        useRef: (init) => ({ current: init }),
        useEffect: jest.fn(),
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
      };

      const ChartStub = ({ stroke, contentStyle, children }) =>
        React.createElement(
          'div',
          {
            'data-stroke': stroke,
            'data-tooltip-bg': contentStyle?.backgroundColor,
          },
          children
        );

      const mod = loadClientModule('src/pages/DashboardPage.jsx', {
        react: mockReact,
        'react-router-dom': {
          Link: ({ to, children, ...rest }) => React.createElement('a', { href: to, ...rest }, children),
        },
        '../store/authStore': (sel) => sel({ user: { id: 'u_dev', username: 'dev_alice' } }),
        '../api': {
          platformsAPI: { getProfile: jest.fn() },
          statsAPI: { getLeaderboard: jest.fn() },
          syncAPI: { syncMyRatings: jest.fn() },
          resolveAssetUrl: () => '',
        },
        '../utils/dashboardUtils': utils,
        '../components/ui': {
          ...Icons,
          Alert,
          Badge,
          Button,
          Card,
          EmptyState,
          ErrorBanner,
          PageLoader,
          PlatformBadge,
          Skeleton,
          useToast: () => ({ success: jest.fn() }),
        },
        recharts: {
          CartesianGrid: ChartStub,
          Cell: ChartStub,
          Legend: ChartStub,
          Line: ChartStub,
          LineChart: ChartStub,
          Pie: ChartStub,
          PieChart: ChartStub,
          ResponsiveContainer: ({ children }) => React.createElement('div', null, children),
          Tooltip: ChartStub,
          XAxis: ChartStub,
          YAxis: ChartStub,
        },
      });

      const markup = renderToStaticMarkup(mod.default());
      expect(markup).toContain('dev_alice');
      expect(markup).toContain('@cf_dev');
      expect(markup).toContain('#2');
      expect(markup).toContain('Best rank #55');
      expect(markup).toContain('/contests');
      expect(markup).toContain('/schedule');
      expect(markup).toContain('/upsolve');
      expect(markup).toContain('data-stroke="var(--chart-grid)"');
      expect(markup).toContain('data-stroke="var(--chart-codeforces)"');
      expect(markup).toContain('data-tooltip-bg="var(--bg-surface-elevated)"');
      expect(markup).not.toContain('rgba(15, 20, 45');
    });
  });

  describe('2. Leaderboard current-user highlighting & token safety', () => {
    test('getStoredActiveUserId checks active token presence and returns user ID safely', () => {
      const utils = loadClientModule('src/utils/leaderboardUtils.js');

      global.window = undefined;
      expect(utils.getStoredActiveUserId()).toBe('');

      const localStorage = createStorageMock({
        token: 'null',
        user: JSON.stringify({ id: 'stale-local' }),
      });
      const sessionStorage = createStorageMock({
        token: 'sess-jwt',
        user: JSON.stringify({ _id: 'user-sess-99' }),
      });
      global.window = { localStorage, sessionStorage };

      expect(utils.getStoredActiveUserId()).toBe('user-sess-99');
    });

    test('LeaderboardPage highlights signed-in user row with You badge and summary rank', () => {
      const utils = loadClientModule('src/utils/leaderboardUtils.js');
      const Icons = loadClientModule('src/components/ui/Icons.jsx', { react: React });
      const { Card } = loadClientModule('src/components/ui/Card.jsx', { react: React });
      const { Badge, PlatformBadge } = loadClientModule('src/components/ui/Badge.jsx', { react: React });
      const Button = (props) => React.createElement('button', props, props.children);
      const EmptyState = loadClientModule('src/components/ui/EmptyState.jsx', { react: React }).default;
      const ErrorBanner = loadClientModule('src/components/ui/ErrorBanner.jsx', {
        react: React,
        './Button': Button,
        './Icons': Icons,
      }).default;
      const PageLoader = loadClientModule('src/components/ui/PageLoader.jsx', { react: React }).default;
      const CustomDropdown = () => React.createElement('div');

      global.window = {
        localStorage: createStorageMock({
          token: 'valid-jwt',
          user: JSON.stringify({ id: 'u2', username: 'me_user' }),
        }),
        sessionStorage: createStorageMock(),
      };

      let sIdx = 0;
      const mockStates = [
        [
          { userId: 'u1', username: 'top_coder', handle: 'top1', latestRating: 2400, latestRatingChange: 50, maxRating: 2400, totalContests: 20, rank: 1 },
          { userId: 'u2', username: 'me_user', handle: 'me_cf', latestRating: 1650, latestRatingChange: -12, maxRating: 1700, totalContests: 15, rank: 2 },
        ],
        { page: 1, limit: 20, total: 2, totalPages: 1, hasPrevPage: false, hasNextPage: false },
        false,
        true,
        '',
        'codeforces',
        'rating',
        1,
        '',
        '',
      ];

      let refIdx = 0;
      const refs = [
        { current: true },
        { current: 0 },
        { current: 'codeforces' },
        { current: { platform: 'codeforces', page: 1, sortBy: 'rating', appliedSearch: '' } },
      ];

      const mockReact = {
        ...React,
        useState: () => [mockStates[sIdx++], jest.fn()],
        useRef: () => refs[refIdx++],
        useEffect: jest.fn(),
        useCallback: (fn) => fn,
      };

      const mod = loadClientModule('src/pages/LeaderboardPage.jsx', {
        react: mockReact,
        '../api': { statsAPI: { getLeaderboard: jest.fn() } },
        '../utils/leaderboardUtils': utils,
        '../components/ui': {
          ...Icons,
          Badge,
          Button,
          Card,
          CustomDropdown,
          EmptyState,
          ErrorBanner,
          PageLoader,
          PlatformBadge,
        },
      });

      const markup = renderToStaticMarkup(mod.default());
      expect(markup).toContain('Your Rank');
      expect(markup).toContain('#2');
      expect(markup).toContain('leaderboard-row--current');
      expect(markup).toContain('leaderboard-user__avatar--current');
      expect(markup).toContain('>You</span>');
      expect(markup).toContain('me_cf');
    });
  });

  describe('3. Contests & CalendarButtons theme tokens and markup', () => {
    test('CalendarButtons uses semantic classes & SVG icons instead of hardcoded blue hex', () => {
      const contestUtils = loadClientModule('src/utils/contestUtils.js');
      const { default: CalendarButtons } = loadClientModule('src/components/CalendarButtons.jsx', {
        react: React,
        '../api': { getCalendarIcsUrl: (id) => `/api/calendar/${id}` },
        '../utils/contestUtils': contestUtils,
      });

      const markup = renderToStaticMarkup(
        CalendarButtons({
          contest: {
            _id: 'c123',
            name: 'Codeforces Round 999',
            platform: 'codeforces',
            startTime: '2027-01-15T14:35:00.000Z',
            duration: 7200,
          },
        })
      );

      expect(markup).toContain('calendar-actions__btn--google');
      expect(markup).toContain('Add Codeforces Round 999 to Google Calendar');
      expect(markup).toContain('Download .ics calendar file for Codeforces Round 999');
      expect(markup).not.toContain('#4285F4');
      expect(markup).not.toContain('🗓️');
      expect(markup).not.toContain('⬇️');
    });
  });

  describe('4. Phase 3 modified files contain zero hardcoded hex/rgb/hsl colors', () => {
    test('Phase 3 pages, utilities, and CalendarButtons rely on CSS tokens instead of hardcoded colors', () => {
      const files = [
        'src/pages/DashboardPage.jsx',
        'src/pages/ContestsPage.jsx',
        'src/pages/LeaderboardPage.jsx',
        'src/utils/dashboardUtils.js',
        'src/utils/contestUtils.js',
        'src/utils/leaderboardUtils.js',
        'src/components/CalendarButtons.jsx',
        'src/styles/pages.css',
      ];

      const colorRegex = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;
      for (const rel of files) {
        const content = fs.readFileSync(path.join(CLIENT_ROOT, rel), 'utf8');
        expect({ file: rel, hasHardcodedColor: colorRegex.test(content) }).toEqual({
          file: rel,
          hasHardcodedColor: false,
        });
      }
    });
  });
});
