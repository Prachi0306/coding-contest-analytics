const fs = require('fs');
const path = require('path');
const esbuild = require('../../client/node_modules/esbuild');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function loadClientModule(relPath, customRequireMap = {}) {
  const absPath = path.join(CLIENT_ROOT, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const rewritten = source.replace(/import\.meta\.env/g, JSON.stringify({ VITE_API_URL: '/api' }));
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

describe('Milestone 2 Track 4 Task 3: contestUtils & ContestsPage Reliability', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('1. contestUtils pure helpers', () => {
    const utils = loadClientModule('src/utils/contestUtils.js');

    it('exposes platform-specific contest type options and validates platform-type compatibility', () => {
      const cf = utils.getContestTypeOptions('codeforces').map((o) => o.value);
      expect(cf).toEqual(['', 'CF', 'ICPC', 'IOI', 'OTHER']);

      const lc = utils.getContestTypeOptions('leetcode').map((o) => o.value);
      expect(lc).toEqual(['', 'Weekly Contest', 'Biweekly Contest', 'OTHER']);

      const cc = utils.getContestTypeOptions('codechef').map((o) => o.value);
      expect(cc).toEqual([
        '',
        'Starters',
        'Cook-Off',
        'Lunchtime',
        'Long Challenge',
        'DSA Challenge',
        'Placement Prep',
        'OTHER',
      ]);

      expect(utils.getContestTypeOptions('all')).toEqual([]);
      expect(utils.isValidContestTypeForPlatform('leetcode', 'Weekly Contest')).toBe(true);
      expect(utils.isValidContestTypeForPlatform('leetcode', 'CF')).toBe(false);
    });

    it('handles countdown boundaries (< 60s without 0m) and missing/invalid dates safely', () => {
      const baseNow = new Date('2026-12-24T12:00:00.000Z').getTime();

      expect(utils.getContestCountdown('2026-12-24T12:00:59.000Z', baseNow)).toBe('Starts in 59s');
      expect(utils.getContestCountdown('2026-12-24T12:00:45.000Z', baseNow)).toBe('Starts in 45s');
      expect(utils.getContestCountdown('2026-12-24T12:00:16.000Z', baseNow)).toBe('Starts in 16s');
      expect(utils.getContestCountdown('2026-12-24T12:00:15.000Z', baseNow)).toBe('Starting soon!');
      expect(utils.getContestCountdown('2026-12-24T12:00:10.000Z', baseNow)).toBe('Starting soon!');
      expect(utils.getContestCountdown('2026-12-24T12:00:00.000Z', baseNow)).toBe('Starting now!');
      expect(utils.getContestCountdown('2026-12-24T12:05:00.000Z', baseNow)).toBe('Starts in 5m');
      expect(utils.getContestCountdown('2026-12-25T14:00:00.000Z', baseNow)).toBe('Starts in 1d 2h');
      expect(utils.getContestCountdown('not-a-date', baseNow)).toBe('Date TBA');
      expect(utils.getContestCountdown(null, baseNow)).toBe('Date TBA');

      expect(utils.getContestTimeRemaining('2026-12-24T11:00:00.000Z', 5400, baseNow)).toBe('30m 0s remaining');
      expect(utils.getContestTimeRemaining('2026-12-24T10:00:00.000Z', 3600, baseNow)).toBe('Ending soon...');
      expect(utils.getContestTimeRemaining('2026-12-24T11:00:00.000Z', 0, baseNow)).toBe('Live');
      expect(utils.getContestTimeRemaining('invalid', 3600, baseNow)).toBe('N/A');

      expect(utils.formatContestDate(null)).toBe('N/A');
      expect(utils.formatContestDate('invalid-date')).toBe('N/A');
      expect(utils.formatContestDateTime('invalid-date')).toBe('N/A');
      expect(utils.formatContestDateTime(false)).toBe('N/A');
      expect(utils.formatContestDateTime('2026-12-24T12:00:00.000Z')).not.toMatch(/Invalid Date|NaN/i);

      expect(utils.formatLastSyncedAt(null)).toBe('Not synced yet');
      expect(utils.formatLastSyncedAt('bad')).toBe('Not synced yet');
      expect(utils.formatLastSyncedAt('2026-12-24T12:00:00.000Z')).not.toMatch(/Not synced|Invalid/i);
    });

    it('resolves canonical platform URLs and handles missing IDs safely', () => {
      expect(utils.resolveContestUrl({ platform: 'codeforces', contestId: '2050' })).toBe(
        'https://codeforces.com/contest/2050'
      );
      expect(utils.resolveContestUrl({ platform: 'leetcode', contestId: 'weekly-contest-430' })).toBe(
        'https://leetcode.com/contest/weekly-contest-430'
      );
      expect(utils.resolveContestUrl({ platform: 'codechef', contestId: 'START165' })).toBe(
        'https://www.codechef.com/START165'
      );
      expect(utils.resolveContestUrl({ platform: 'codeforces', contestId: '' })).toBe('');
      expect(utils.resolveContestUrl({ platform: 'unknown', contestId: '123' })).toBe('');
      expect(utils.resolveContestUrl({ platform: 'codeforces', url: 'https://custom.example.com/1' })).toBe(
        'https://custom.example.com/1'
      );
    });

    it('interprets backend contest sync outcomes accurately without falsifying failures as successes', () => {
      expect(utils.interpretContestSyncResult({ status: 'success' })).toMatchObject({
        variant: 'success',
        shouldRefresh: true,
      });
      expect(
        utils.interpretContestSyncResult({
          status: 'partial',
          errors: [{ platform: 'codechef', message: '429' }],
        })
      ).toMatchObject({
        variant: 'warning',
        shouldRefresh: true,
        message: expect.stringMatching(/codechef/i),
      });
      expect(utils.interpretContestSyncResult({ status: 'skipped', reason: 'Lock held' })).toMatchObject({
        variant: 'info',
        shouldRefresh: false,
        message: 'Lock held',
      });
      expect(utils.interpretContestSyncResult({ status: 'failed' })).toMatchObject({
        variant: 'error',
        shouldRefresh: false,
      });
      expect(utils.formatContestSyncError({ status: 429, message: 'Slow down' })).toEqual({
        variant: 'warning',
        message: 'Slow down',
      });
    });
  });

  describe('2. ContestsPage hook, request-sequence, filter, pagination, bookmark & sync lifecycle', () => {
    function mountContestsPage({
      user = { id: 'u1', username: 'alice' },
      getCategorizedContestsImpl,
      addBookmarkImpl = jest.fn(async () => ({ data: { bookmark: { _id: 'bm1' } } })),
      removeBookmarkImpl = jest.fn(async () => ({ data: null })),
      syncContestsImpl = jest.fn(async () => ({ data: { status: 'success' } })),
    }) {
      const stateSlots = [];
      const refSlots = [];
      const effectSlots = [];
      const memoSlots = [];

      const shallowEqualDeps = (a, b) => {
        if (!a || !b || a.length !== b.length) return false;
        return a.every((v, i) => Object.is(v, b[i]));
      };

      const utils = loadClientModule('src/utils/contestUtils.js');
      const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() };
      const mockApi = {
        contestAPI: { getCategorizedContests: getCategorizedContestsImpl },
        scheduleAPI: { addBookmark: addBookmarkImpl, removeBookmark: removeBookmarkImpl },
        syncAPI: { syncContests: syncContestsImpl },
      };

      const PassthroughComp = ({ children, ...props }) => ({ props, children });
      const FragmentSym = Symbol('Fragment');
      let cursor = { s: 0, r: 0, e: 0, m: 0 };
      let currentTree = null;
      let isMounted = true;
      let pendingRender = false;
      const childEffects = new Map();

      const mockReact = {
        Fragment: FragmentSym,
        useState: (init) => {
          const idx = cursor.s++;
          if (!(idx in stateSlots)) {
            stateSlots[idx] = typeof init === 'function' ? init() : init;
          }
          const setter = (valOrFn) => {
            const nextVal = typeof valOrFn === 'function' ? valOrFn(stateSlots[idx]) : valOrFn;
            if (!Object.is(stateSlots[idx], nextVal)) {
              stateSlots[idx] = nextVal;
              if (isMounted && !pendingRender) {
                pendingRender = true;
                queueMicrotask(() => {
                  pendingRender = false;
                  if (isMounted) renderCycle();
                });
              }
            }
          };
          return [stateSlots[idx], setter];
        },
        useRef: (init) => {
          const idx = cursor.r++;
          if (!(idx in refSlots)) {
            refSlots[idx] = { current: init };
          }
          return refSlots[idx];
        },
        useEffect: (cb, deps) => {
          const idx = cursor.e++;
          effectSlots[idx] = { ...(effectSlots[idx] || {}), pendingCb: cb, deps };
        },
        useCallback: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) {
            memoSlots[idx] = { val: fn, deps };
          }
          return memoSlots[idx].val;
        },
        useMemo: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) {
            memoSlots[idx] = { val: fn(), deps };
          }
          return memoSlots[idx].val;
        },
      };

      const jsxRuntime = {
        Fragment: FragmentSym,
        jsx: (type, props, key) => {
          if (typeof type === 'function') {
            return type({ ...props, key });
          }
          return { type, props, key };
        },
        jsxs: (type, props, key) => {
          if (typeof type === 'function') {
            return type({ ...props, key });
          }
          return { type, props, key };
        },
      };

      // Render inner card components cleanly with their own tiny hook slots when encountered
      function mountSimpleCard(fnComp, props, cardKey) {
        if (!childEffects.has(cardKey)) {
          childEffects.set(cardKey, { s: [], e: [] });
        }
        const store = childEffects.get(cardKey);
        const savedCursor = { ...cursor };
        let ls = 0;
        let le = 0;
        const origUseState = mockReact.useState;
        const origUseEffect = mockReact.useEffect;
        mockReact.useState = (init) => {
          const i = ls++;
          if (!(i in store.s)) store.s[i] = typeof init === 'function' ? init() : init;
          return [store.s[i], (v) => { store.s[i] = typeof v === 'function' ? v(store.s[i]) : v; }];
        };
        mockReact.useEffect = (cb, deps) => {
          const i = le++;
          const prev = store.e[i];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) {
            if (prev && typeof prev.cleanup === 'function') prev.cleanup();
            const cleanup = cb();
            store.e[i] = { deps, cleanup };
          }
        };
        try {
          return fnComp(props);
        } finally {
          mockReact.useState = origUseState;
          mockReact.useEffect = origUseEffect;
          cursor = savedCursor;
        }
      }

      const mod = loadClientModule('src/pages/ContestsPage.jsx', {
        react: mockReact,
        'react/jsx-runtime': jsxRuntime,
        'react/jsx-dev-runtime': jsxRuntime,
        '../store/authStore': (sel) => sel({ user }),
        '../api': mockApi,
        '../components/CalendarButtons': PassthroughComp,
        '../utils/contestUtils': utils,
        '../components/ui': {
          Badge: PassthroughComp,
          Button: PassthroughComp,
          Card: PassthroughComp,
          CustomDropdown: PassthroughComp,
          EmptyState: PassthroughComp,
          ErrorBanner: PassthroughComp,
          PageLoader: PassthroughComp,
          PlatformBadge: PassthroughComp,
          Skeleton: PassthroughComp,
          useToast: () => mockToast,
        },
      });

      // Wrap jsx calls ONLY after ContestsPage itself uses top-level hooks by keeping Page hooks distinct:
      // Actually in ContestsPage.jsx top-level hooks run in ContestsPage, while OngoingCard/UpcomingCard run inside JSX elements!
      const ContestsPage = mod.default;

      // Intercept ContestsPage's rendered tree when OngoingCard/UpcomingCard are called by patching jsx during ContestsPage call:
      let inPageBody = false;
      jsxRuntime.jsx = (type, props, key) => {
        if (inPageBody && typeof type === 'function' && (type.name === 'OngoingCard' || type.name === 'UpcomingCard')) {
          return mountSimpleCard(type, props, `${type.name}:${props?.contest?._id || key}`);
        }
        return { type, props, key };
      };
      jsxRuntime.jsxs = jsxRuntime.jsx;

      function renderCycle() {
        cursor = { s: 0, r: 0, e: 0, m: 0 };
        inPageBody = true;
        try {
          currentTree = ContestsPage();
        } finally {
          inPageBody = false;
        }

        for (let i = 0; i < effectSlots.length; i++) {
          const slot = effectSlots[i];
          if (!slot || !slot.pendingCb) continue;
          const shouldRun = !slot.hasRun || !shallowEqualDeps(slot.lastDeps, slot.deps);
          if (shouldRun) {
            if (typeof slot.cleanup === 'function') {
              slot.cleanup();
            }
            slot.cleanup = slot.pendingCb();
            slot.lastDeps = slot.deps;
            slot.hasRun = true;
          }
          slot.pendingCb = null;
        }
      }

      renderCycle();

      function walkTree(node, predicate) {
        if (!node || typeof node !== 'object') return null;
        if (predicate(node)) return node;
        if (node.props && predicate(node.props)) return node.props;
        if (Array.isArray(node)) {
          for (const item of node) {
            const hit = walkTree(item, predicate);
            if (hit) return hit;
          }
        }
        if (node.props?.children) {
          const hit = walkTree(node.props.children, predicate);
          if (hit) return hit;
        }
        if (node.children) {
          const hit = walkTree(node.children, predicate);
          if (hit) return hit;
        }
        return null;
      }

      return {
        getTree: () => currentTree,
        findNode: (pred) => walkTree(currentTree, pred),
        flushMicrotasks: async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        },
        rerenderSync: () => renderCycle(),
        getStateSnapshot: () => ({
          ongoing: stateSlots[0],
          upcoming: stateSlots[1],
          past: stateSlots[2],
          pastPagination: stateSlots[3],
          lastSyncedAt: stateSlots[4],
          loading: stateSlots[5],
          pastLoading: stateSlots[6],
          hasLoadedOnce: stateSlots[7],
          error: stateSlots[8],
          syncing: stateSlots[9],
          pendingBookmarkIds: stateSlots[10],
          platform: stateSlots[11],
          contestType: stateSlots[12],
          pastPage: stateSlots[13],
          searchInput: stateSlots[14],
          appliedSearch: stateSlots[15],
          showPast: stateSlots[16],
        }),
        toast: mockToast,
        unmount: () => {
          isMounted = false;
          for (const slot of effectSlots) {
            if (slot && typeof slot.cleanup === 'function') {
              slot.cleanup();
            }
          }
          for (const card of childEffects.values()) {
            for (const eff of card.e) {
              if (eff && typeof eff.cleanup === 'function') {
                eff.cleanup();
              }
            }
          }
        },
      };
    }

    it('rejects stale responses and stale loading/error updates during rapid platform switching', async () => {
      const deferreds = {};
      const getCategorizedMock = jest.fn((params) => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        deferreds[params.platform] = { resolve, reject, params };
        return promise;
      });

      const h = mountContestsPage({ getCategorizedContestsImpl: getCategorizedMock });
      expect(getCategorizedMock).toHaveBeenCalledTimes(1);
      expect(getCategorizedMock).toHaveBeenLastCalledWith({
        platform: 'all',
        pastPage: 1,
        pastLimit: 20,
      });

      // Rapidly switch: all -> codeforces -> leetcode before earlier requests resolve
      const cfPill = h.findNode((n) => n.className && String(n.className).includes('platform-pill codeforces'));
      cfPill.onClick();
      await h.flushMicrotasks();

      const lcPill = h.findNode((n) => n.className && String(n.className).includes('platform-pill leetcode'));
      lcPill.onClick();
      await h.flushMicrotasks();

      expect(getCategorizedMock).toHaveBeenCalledTimes(3);

      // 1. Latest request ('leetcode') resolves FIRST -> must become active state
      deferreds.leetcode.resolve({
        data: {
          platform: 'leetcode',
          ongoing: [],
          upcoming: [{ _id: 'lc1', platform: 'leetcode', contestId: 'weekly-500', name: 'LC Weekly 500', startTime: new Date(Date.now() + 3600000).toISOString(), duration: 5400, isBookmarked: true }],
          past: { contests: [], pagination: { page: 1, totalPages: 1, total: 0 } },
          lastSyncedAt: '2026-12-24T12:00:00.000Z',
        },
      });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().platform).toBe('leetcode');
      expect(h.getStateSnapshot().upcoming[0].contestId).toBe('weekly-500');
      expect(h.getStateSnapshot().loading).toBe(false);

      // 2. Stale 'codeforces' resolves AFTER 'leetcode' -> MUST BE IGNORED
      deferreds.codeforces.resolve({
        data: {
          platform: 'codeforces',
          ongoing: [],
          upcoming: [{ _id: 'cf_stale', platform: 'codeforces', contestId: '9999', name: 'Stale CF', startTime: new Date(Date.now() + 3600000).toISOString(), duration: 7200 }],
          past: { contests: [], pagination: { page: 1, totalPages: 1, total: 0 } },
        },
      });
      // 3. Stale 'all' rejects AFTER 'leetcode' -> MUST NOT set error
      deferreds.all.reject({ message: 'Stale all timeout' });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().upcoming).toHaveLength(1);
      expect(h.getStateSnapshot().upcoming[0].contestId).toBe('weekly-500');
      expect(h.getStateSnapshot().error).toBe('');
      h.unmount();
    });

    it('dispatches single API calls on Search and Clear, keeps ongoing/upcoming visible on past pagination, and swaps platform type options', async () => {
      const makePayload = (platform, page = 1, pastNames = ['Past 1']) => ({
        data: {
          platform,
          ongoing: [{ _id: 'on1', platform: 'codeforces', contestId: '100', name: 'Live Round', startTime: new Date(Date.now() - 60000).toISOString(), duration: 7200, isBookmarked: false }],
          upcoming: [{ _id: 'up1', platform: 'codeforces', contestId: '101', name: 'Upcoming Round', startTime: new Date(Date.now() + 3600000).toISOString(), duration: 7200, isBookmarked: true }],
          past: {
            contests: pastNames.map((n, i) => ({ _id: `p_${page}_${i}`, platform, contestId: `p${i}`, name: n, startTime: '2026-12-01T10:00:00Z', duration: 7200 })),
            pagination: { page, totalPages: 3, total: 60 },
          },
          lastSyncedAt: '2026-12-24T12:00:00.000Z',
        },
      });

      let page2Resolve;
      const getMock = jest.fn((params) => {
        if (params.pastPage === 2) {
          return new Promise((res) => {
            page2Resolve = res;
          });
        }
        return Promise.resolve(makePayload(params.platform, params.pastPage));
      });

      const h = mountContestsPage({ getCategorizedContestsImpl: getMock });
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(1);

      // Open Past section
      h.findNode((n) => n['aria-controls'] === 'past-contests-panel').onClick();
      await h.flushMicrotasks();

      // Switch to Page 2 -> triggers pastLoading ONLY; ongoing & upcoming remain visible in tree
      const nextBtn = h.findNode((n) => n.children === 'Next →');
      nextBtn.onClick();
      await h.flushMicrotasks();

      expect(getMock).toHaveBeenCalledTimes(2);
      expect(h.getStateSnapshot().loading).toBe(false);
      expect(h.getStateSnapshot().pastLoading).toBe(true);
      expect(h.findNode((n) => n.id === 'ongoing-contests')).toBeTruthy();
      expect(h.findNode((n) => n.id === 'upcoming-contests')).toBeTruthy();

      page2Resolve(makePayload('all', 2, ['Past Page 2']));
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().pastLoading).toBe(false);
      expect(h.getStateSnapshot().pastPage).toBe(2);

      // Search from Page 2 -> dispatches EXACTLY ONE request with pastPage=1 and search='div3'
      const searchInputNode = h.findNode((n) => n.id === 'past-contest-search');
      searchInputNode.onChange({ target: { value: '  div3  ' } });
      await h.flushMicrotasks();
      const formNode = h.findNode((n) => String(n.className || '').includes('search-box'));
      formNode.onSubmit({ preventDefault: jest.fn() });
      await h.flushMicrotasks();

      expect(getMock).toHaveBeenCalledTimes(3);
      expect(getMock).toHaveBeenLastCalledWith({
        platform: 'all',
        pastPage: 1,
        pastLimit: 20,
        search: 'div3',
      });

      // Switch platform -> codechef exposes CodeChef types; change type -> 'Starters'; then Clear -> single request
      h.findNode((n) => String(n.className || '').includes('platform-pill codechef')).onClick();
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(4);

      const typeDropdown = h.findNode((n) => n.id === 'past-contest-type-select');
      expect(typeDropdown.options.map((o) => o.value)).toContain('Starters');
      expect(typeDropdown.options.map((o) => o.value)).toContain('Cook-Off');
      typeDropdown.onChange('Starters');
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(5);
      expect(getMock).toHaveBeenLastCalledWith({
        platform: 'codechef',
        pastPage: 1,
        pastLimit: 20,
        type: 'Starters',
      });

      // Search + Clear on page 1 resets type & search in a single request
      const searchNode2 = h.findNode((n) => n.id === 'past-contest-search');
      searchNode2.onChange({ target: { value: 'starters 200' } });
      await h.flushMicrotasks();
      h.findNode((n) => String(n.className || '').includes('search-box')).onSubmit({ preventDefault: jest.fn() });
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(6);

      const callsBeforeClear = getMock.mock.calls.length;
      const clearBtn = h.findNode((n) => n.children === 'Clear');
      clearBtn.onClick();
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(callsBeforeClear + 1);
      expect(getMock).toHaveBeenLastCalledWith({
        platform: 'codechef',
        pastPage: 1,
        pastLimit: 20,
      });

      h.unmount();
    });

    it('hydrates isBookmarked, deduplicates bookmark toggles, rolls back on error, and hides auth controls when logged out', async () => {
      let resolveAdd;
      const addMock = jest.fn(() => new Promise((res) => { resolveAdd = res; }));
      const removeMock = jest.fn().mockRejectedValueOnce({ message: 'Bookmark remove failed' }).mockResolvedValueOnce({ data: null });

      const getMock = jest.fn().mockResolvedValue({
        data: {
          platform: 'all',
          ongoing: [{ _id: 'c_live', platform: 'codeforces', contestId: '2100', name: 'Live CF', startTime: new Date(Date.now() - 60000).toISOString(), duration: 7200, isBookmarked: false }],
          upcoming: [{ _id: 'c_up', platform: 'leetcode', contestId: 'weekly-500', name: 'Up LC', startTime: new Date(Date.now() + 3600000).toISOString(), duration: 5400, isBookmarked: true }],
          past: { contests: [], pagination: { page: 1, totalPages: 1, total: 0 } },
          lastSyncedAt: null,
        },
      });

      const h = mountContestsPage({
        user: { id: 'u_bm', username: 'bmuser' },
        getCategorizedContestsImpl: getMock,
        addBookmarkImpl: addMock,
        removeBookmarkImpl: removeMock,
      });
      await h.flushMicrotasks();

      const liveSaveBtn = h.findNode((n) => n.ariaLabel === 'Add contest to My Schedule' || n['aria-label'] === 'Add contest to My Schedule');
      expect(liveSaveBtn['aria-pressed']).toBe(false);

      // Click bookmark twice quickly -> only 1 API call fired and UI waits for completion
      liveSaveBtn.onClick();
      liveSaveBtn.onClick();
      expect(addMock).toHaveBeenCalledTimes(1);
      expect(addMock).toHaveBeenCalledWith('c_live');
      expect(h.getStateSnapshot().ongoing[0].isBookmarked).toBe(false);

      resolveAdd({ data: { bookmark: { _id: 'bm_new' } } });
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().ongoing[0].isBookmarked).toBe(true);
      expect(h.toast.success).toHaveBeenCalledWith('Added to your schedule!');

      // Removing up1 fails -> isBookmarked stays true and toast.error shown
      const upSavedBtn = h.findNode((n) => n['aria-label'] === 'Remove contest from My Schedule' && n.children === '★ Saved' && h.getStateSnapshot().upcoming[0].isBookmarked);
      // Specifically target upcoming card button via second Remove button or unstar c_up
      const removeBtns = [];
      (function collect(node) {
        if (!node || typeof node !== 'object') return;
        if (node.props && node.props['aria-label'] === 'Remove contest from My Schedule') removeBtns.push(node.props);
        if (Array.isArray(node)) node.forEach(collect);
        if (node.props?.children) collect(node.props.children);
      })(h.getTree());
      expect(removeBtns).toHaveLength(2);
      await removeBtns[1].onClick();
      await h.flushMicrotasks();

      expect(removeMock).toHaveBeenCalledWith('c_up');
      expect(h.getStateSnapshot().upcoming[0].isBookmarked).toBe(true);
      expect(h.toast.error).toHaveBeenCalledWith('Bookmark remove failed');

      h.unmount();

      // Logged-out visitor -> bookmark and sync buttons must NOT appear
      const anonMount = mountContestsPage({
        user: null,
        getCategorizedContestsImpl: getMock,
      });
      await anonMount.flushMicrotasks();
      expect(anonMount.findNode((n) => n['aria-label'] === 'Add contest to My Schedule')).toBeNull();
      expect(anonMount.findNode((n) => n.id === 'contests-sync-btn')).toBeNull();
      anonMount.unmount();
    });

    it('handles manual Sync Contests loading, duplicate prevention, partial/failed feedback, and timer cleanup on unmount', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });

      let resolveSync;
      const syncMock = jest.fn(() => new Promise((res) => { resolveSync = res; }));
      const getMock = jest.fn().mockResolvedValue({
        data: {
          platform: 'all',
          ongoing: [{ _id: 'c_live', platform: 'codeforces', contestId: '2100', name: 'Live CF', startTime: new Date(Date.now() - 60000).toISOString(), duration: 7200, isBookmarked: false }],
          upcoming: [{ _id: 'c_up', platform: 'codechef', contestId: 'START200', name: 'CC Up', startTime: new Date(Date.now() + 45000).toISOString(), duration: 7200, isBookmarked: false }],
          past: { contests: [], pagination: { page: 1, totalPages: 1, total: 0 } },
          lastSyncedAt: '2026-12-24T10:00:00.000Z',
        },
      });

      const h = mountContestsPage({
        getCategorizedContestsImpl: getMock,
        syncContestsImpl: syncMock,
      });
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(1);

      const syncBtn = h.findNode((n) => n.id === 'contests-sync-btn');
      syncBtn.onClick();
      syncBtn.onClick();
      expect(syncMock).toHaveBeenCalledTimes(1);

      resolveSync({ data: { status: 'partial', errors: [{ platform: 'codechef', message: 'timeout' }] } });
      await h.flushMicrotasks();

      expect(h.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/codechef/i));
      expect(getMock).toHaveBeenCalledTimes(2);

      // Failed backend sync result -> error toast, no refresh
      syncMock.mockResolvedValueOnce({ data: { status: 'failed' } });
      await h.findNode((n) => n.id === 'contests-sync-btn').onClick();
      await h.flushMicrotasks();
      expect(h.toast.error).toHaveBeenCalled();
      expect(getMock).toHaveBeenCalledTimes(2);

      // Verify clean interval/timeout unmount (zero timer errors or stray callbacks)
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
      h.unmount();
      expect(clearIntervalSpy).toHaveBeenCalled();
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });

    it('switches platforms while Sync Contests is pending without refreshing the stale pre-switch platform', async () => {
      let resolveSync;
      const syncMock = jest.fn(() => new Promise((res) => { resolveSync = res; }));
      const getMock = jest.fn((params) => Promise.resolve({
        data: {
          platform: params.platform,
          ongoing: [],
          upcoming: [
            {
              _id: `up-${params.platform}`,
              platform: params.platform === 'all' ? 'codeforces' : params.platform,
              contestId: params.platform === 'leetcode' ? 'weekly-505' : '2150',
              name: `${params.platform} Round`,
              startTime: new Date(Date.now() + 3600000).toISOString(),
              duration: 5400,
            },
          ],
          past: { contests: [], pagination: { page: 1, totalPages: 1, total: 0 } },
          lastSyncedAt: '2026-12-24T12:00:00.000Z',
        },
      }));

      const h = mountContestsPage({
        getCategorizedContestsImpl: getMock,
        syncContestsImpl: syncMock,
      });
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenCalledTimes(1);
      expect(h.getStateSnapshot().platform).toBe('all');

      // Start sync while on 'all'
      h.findNode((n) => n.id === 'contests-sync-btn').onClick();
      expect(syncMock).toHaveBeenCalledTimes(1);

      // User switches to 'leetcode' while syncAPI.syncContests() is still pending
      h.findNode((n) => String(n.className || '').includes('platform-pill leetcode')).onClick();
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().platform).toBe('leetcode');
      expect(getMock).toHaveBeenCalledTimes(2);
      expect(getMock).toHaveBeenLastCalledWith({ platform: 'leetcode', pastPage: 1, pastLimit: 20 });

      // Sync completes -> post-sync refresh MUST query 'leetcode' (latestQueryRef), NOT 'all'
      resolveSync({ data: { status: 'success' } });
      await h.flushMicrotasks();

      expect(getMock).toHaveBeenCalledTimes(3);
      expect(getMock).toHaveBeenLastCalledWith({ platform: 'leetcode', pastPage: 1, pastLimit: 20 });
      expect(h.getStateSnapshot().platform).toBe('leetcode');
      expect(h.getStateSnapshot().upcoming[0]._id).toBe('up-leetcode');
      h.unmount();
    });

    it('does not render misleading empty upcoming/past states when initial load fails', async () => {
      const getMock = jest.fn().mockRejectedValueOnce({ message: 'Backend temporarily unavailable' });

      const h = mountContestsPage({
        getCategorizedContestsImpl: getMock,
      });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().loading).toBe(false);
      expect(h.getStateSnapshot().hasLoadedOnce).toBe(false);
      expect(h.getStateSnapshot().error).toBe('Backend temporarily unavailable');
      // Neither EmptyState nor Past toggle should render beneath the ErrorBanner on initial failure
      expect(h.findNode((n) => n.id === 'past-contests')).toBeNull();
      expect(h.findNode((n) => n.description === 'No upcoming contests scheduled. Check back later!')).toBeNull();
      h.unmount();
    });
  });
});
