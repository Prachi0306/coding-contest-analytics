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

describe('Milestone 2 Track 4 Task 4: SchedulePage & CalendarButtons Alignment', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('1. partitionScheduleContests & buildGoogleCalendarUrl helpers', () => {
    const utils = loadClientModule('src/utils/contestUtils.js');

    it('partitions and chronologically sorts LIVE, UPCOMING, and PAST without dropping malformed valid entries', () => {
      const nowMs = new Date('2026-12-24T12:00:00.000Z').getTime();
      const input = [
        { _id: 'p2', name: 'Past Stale Coding', phase: 'CODING', startTime: '2026-12-24T09:00:00.000Z', duration: 3600 },
        { _id: 'u2', name: 'Upcoming Late', phase: 'BEFORE', startTime: '2026-12-26T12:00:00.000Z', duration: 7200 },
        { _id: 'l2', name: 'Live Second', phase: 'BEFORE', startTime: '2026-12-24T11:30:00.000Z', duration: 5400 },
        { _id: 'bad_date', name: 'Fallback Status Upcoming', contestStatus: 'UPCOMING', startTime: null, duration: 0 },
        { _id: 'p1', name: 'Past Early', phase: 'FINISHED', startTime: '2026-12-23T09:00:00.000Z', duration: 3600 },
        { _id: 'u1', name: 'Upcoming Soon', phase: 'BEFORE', startTime: '2026-12-25T12:00:00.000Z', duration: 5400 },
        { _id: 'l1', name: 'Live First', phase: 'CODING', startTime: '2026-12-24T11:00:00.000Z', duration: 7200 },
      ];

      const { live, upcoming, past } = utils.partitionScheduleContests(input, nowMs);

      expect(live.map((c) => c._id)).toEqual(['l1', 'l2']);
      expect(upcoming.map((c) => c._id)).toEqual(['u1', 'u2', 'bad_date']);
      expect(past.map((c) => c._id)).toEqual(['p1', 'p2']);
    });

    it('builds valid Google Calendar URLs with UTC start/end & contest URL and rejects missing startTime', () => {
      const url = utils.buildGoogleCalendarUrl({
        platform: 'codeforces',
        contestId: '2050',
        name: 'CF Round 2050',
        startTime: '2026-12-25T14:35:00.000Z',
        duration: 7200,
      });

      const parsed = new URL(url);
      expect(parsed.origin).toBe('https://calendar.google.com');
      expect(parsed.searchParams.get('action')).toBe('TEMPLATE');
      expect(parsed.searchParams.get('text')).toBe('CF Round 2050');
      expect(parsed.searchParams.get('dates')).toBe('20261225T143500Z/20261225T163500Z');
      expect(parsed.searchParams.get('details')).toContain('https://codeforces.com/contest/2050');

      expect(utils.buildGoogleCalendarUrl({ name: 'Missing Start', startTime: null, duration: 7200 })).toBe('');
      expect(utils.buildGoogleCalendarUrl({ name: 'Bad Start', startTime: 'invalid', duration: 7200 })).toBe('');
    });
  });

  describe('2. CalendarButtons accessibility and safe fallback rendering', () => {
    const utils = loadClientModule('src/utils/contestUtils.js');
    const CalendarButtons = loadClientModule('src/components/CalendarButtons.jsx', {
      'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
      '../api': { getCalendarIcsUrl: (id) => (id ? `/api/calendar/${encodeURIComponent(id)}` : '#') },
      '../utils/contestUtils': utils,
    }).default;

    function collectAnchors(node, out = []) {
      if (!node || typeof node !== 'object') return out;
      if (node.type === 'a' && node.props) out.push(node.props);
      if (Array.isArray(node)) node.forEach((n) => collectAnchors(n, out));
      if (node.props?.children) collectAnchors(node.props.children, out);
      return out;
    }

    it('renders contest-specific aria-labels and valid URLs when both startTime and contest ID exist', () => {
      const tree = CalendarButtons({
        contest: {
          _id: '507f1f77bcf86cd799439011',
          platform: 'leetcode',
          contestId: 'weekly-contest-430',
          name: 'Weekly Contest 430',
          startTime: '2026-12-27T02:30:00.000Z',
          duration: 5400,
        },
      });
      const anchors = collectAnchors(tree);
      expect(anchors).toHaveLength(2);
      expect(anchors[0]['aria-label']).toBe('Add Weekly Contest 430 to Google Calendar');
      expect(anchors[0].href).toContain('dates=20261227T023000Z%2F20261227T040000Z');
      expect(anchors[1]['aria-label']).toBe('Download .ics calendar file for Weekly Contest 430');
      expect(anchors[1].href).toBe('/api/calendar/507f1f77bcf86cd799439011');
    });

    it('omits broken calendar links cleanly when startTime is missing/invalid and hides .ics without startTime', () => {
      const noDateTree = CalendarButtons({ contest: { _id: 'c1', name: 'No Date', startTime: null } });
      expect(noDateTree).toBeNull();

      const zeroDateTree = CalendarButtons({ contest: { _id: 'c1', name: 'Zero Date', startTime: 0 } });
      expect(zeroDateTree).toBeNull();

      const googleOnlyTree = CalendarButtons({
        contest: { name: 'Valid Date Without ID', startTime: '2026-12-27T02:30:00.000Z', duration: 5400 },
      });
      const googleOnlyAnchors = collectAnchors(googleOnlyTree);
      expect(googleOnlyAnchors).toHaveLength(1);
      expect(googleOnlyAnchors[0]['aria-label']).toBe('Add Valid Date Without ID to Google Calendar');

      const emptyTree = CalendarButtons({ contest: { name: 'Broken Both', startTime: 'bad' } });
      expect(emptyTree).toBeNull();
    });
  });

  describe('3. SchedulePage grouped rendering & concurrent per-contest unstar safety', () => {
    function mountSchedulePage({ getScheduleImpl, removeBookmarkImpl }) {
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
      const PassthroughComp = ({ children, ...props }) => ({ type: PassthroughComp, props, children });
      const FragmentSym = Symbol('Fragment');

      let cursor = { s: 0, r: 0, e: 0, m: 0 };
      let currentTree = null;
      let isMounted = true;
      let pendingRender = false;

      const mockReact = {
        Fragment: FragmentSym,
        useState: (init) => {
          const idx = cursor.s++;
          if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init;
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
          if (!(idx in refSlots)) refSlots[idx] = { current: init };
          return refSlots[idx];
        },
        useEffect: (cb, deps) => {
          const idx = cursor.e++;
          effectSlots[idx] = { ...(effectSlots[idx] || {}), pendingCb: cb, deps };
        },
        useCallback: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) memoSlots[idx] = { val: fn, deps };
          return memoSlots[idx].val;
        },
        useMemo: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) memoSlots[idx] = { val: fn(), deps };
          return memoSlots[idx].val;
        },
      };

      const jsxRuntime = {
        Fragment: FragmentSym,
        jsx: (type, props, key) => (typeof type === 'function' ? type({ ...props, key }) : { type, props, key }),
        jsxs: (type, props, key) => (typeof type === 'function' ? type({ ...props, key }) : { type, props, key }),
      };

      const SchedulePage = loadClientModule('src/pages/SchedulePage.jsx', {
        react: mockReact,
        'react/jsx-runtime': jsxRuntime,
        'react/jsx-dev-runtime': jsxRuntime,
        'react-router-dom': { Link: 'a' },
        '../api': {
          scheduleAPI: {
            getSchedule: getScheduleImpl,
            removeBookmark: removeBookmarkImpl,
          },
          getCalendarIcsUrl: (id) => `/api/calendar/${id}`,
        },
        '../components/CalendarButtons': PassthroughComp,
        '../utils/contestUtils': utils,
        '../components/ui': {
          Badge: PassthroughComp,
          Button: PassthroughComp,
          EmptyState: PassthroughComp,
          ErrorBanner: PassthroughComp,
          PageLoader: PassthroughComp,
          PlatformBadge: PassthroughComp,
          useToast: () => mockToast,
        },
      }).default;

      function renderCycle() {
        cursor = { s: 0, r: 0, e: 0, m: 0 };
        currentTree = SchedulePage();
        for (let i = 0; i < effectSlots.length; i++) {
          const slot = effectSlots[i];
          if (!slot || !slot.pendingCb) continue;
          if (!slot.hasRun || !shallowEqualDeps(slot.lastDeps, slot.deps)) {
            if (typeof slot.cleanup === 'function') slot.cleanup();
            slot.cleanup = slot.pendingCb();
            slot.lastDeps = slot.deps;
            slot.hasRun = true;
          }
          slot.pendingCb = null;
        }
      }

      renderCycle();

      function walkAll(node, pred, out = []) {
        if (!node || typeof node !== 'object') return out;
        if (pred(node)) out.push(node);
        if (node.props && pred(node.props)) out.push(node.props);
        if (Array.isArray(node)) node.forEach((n) => walkAll(n, pred, out));
        if (node.props?.children) walkAll(node.props.children, pred, out);
        if (node.children) walkAll(node.children, pred, out);
        return out;
      }

      return {
        findAll: (pred) => walkAll(currentTree, pred),
        flushMicrotasks: async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        },
        getStateSnapshot: () => ({
          schedule: stateSlots[0],
          loading: stateSlots[1],
          hasLoadedOnce: stateSlots[2],
          error: stateSlots[3],
          removingIds: stateSlots[4],
        }),
        toast: mockToast,
        unmount: () => {
          isMounted = false;
          for (const slot of effectSlots) {
            if (slot && typeof slot.cleanup === 'function') slot.cleanup();
          }
        },
      };
    }

    it('renders separated LIVE, Upcoming, and Past/Ended groups and preserves concurrent per-contest removal safety', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      const now = Date.now();
      const pendingRemovals = {};

      const h = mountSchedulePage({
        getScheduleImpl: jest.fn().mockResolvedValue({
          data: {
            contests: [
              {
                bookmarkId: 'b_live',
                _id: 'c_live',
                platform: 'codeforces',
                contestId: '2100',
                name: 'Live Round',
                startTime: new Date(now - 20 * 60000).toISOString(),
                duration: 7200,
                contestStatus: 'LIVE',
              },
              {
                bookmarkId: 'b_up',
                _id: 'c_up',
                platform: 'leetcode',
                contestId: 'weekly-500',
                name: 'Upcoming Weekly',
                startTime: new Date(now + 2 * 3600000).toISOString(),
                duration: 5400,
                contestStatus: 'UPCOMING',
              },
              {
                bookmarkId: 'b_past',
                _id: 'c_past',
                platform: 'codechef',
                contestId: 'START190',
                name: 'Ended Starters',
                startTime: new Date(now - 5 * 3600000).toISOString(),
                duration: 3600,
                phase: 'CODING', // stale backend phase past endTime
              },
            ],
          },
        }),
        removeBookmarkImpl: jest.fn((id) => new Promise((res, rej) => {
          pendingRemovals[id] = { res, rej };
        })),
      });
      await h.flushMicrotasks();

      expect(h.findAll((n) => n.id === 'schedule-live-contests')).toHaveLength(1);
      expect(h.findAll((n) => n.id === 'schedule-upcoming-contests')).toHaveLength(1);
      expect(h.findAll((n) => n.id === 'schedule-past-contests')).toHaveLength(1);

      const unstarLive = h.findAll((n) => n['aria-label'] === 'Remove Live Round from schedule')[0];
      const unstarPast = h.findAll((n) => n['aria-label'] === 'Remove Ended Starters from schedule')[0];

      // Trigger concurrent removal on TWO DIFFERENT contests, plus duplicate click on c_live
      unstarLive.onClick();
      unstarLive.onClick();
      unstarPast.onClick();

      expect(pendingRemovals.c_live).toBeDefined();
      expect(pendingRemovals.c_past).toBeDefined();
      // Neither is removed from UI before API resolves
      expect(h.getStateSnapshot().schedule).toHaveLength(3);

      // c_past fails -> stays in schedule and error toast fires; c_live succeeds -> removed cleanly
      pendingRemovals.c_past.rej({ message: 'Delete failed' });
      pendingRemovals.c_live.res({ data: null });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().schedule.map((c) => c._id)).toEqual(['c_up', 'c_past']);
      expect(h.toast.error).toHaveBeenCalledWith('Delete failed');
      expect(h.toast.success).toHaveBeenCalledWith('Removed from your schedule.');
      expect(h.getStateSnapshot().removingIds.size).toBe(0);

      // Verify clean unmount timer cleanup
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      h.unmount();
      expect(clearIntervalSpy).toHaveBeenCalled();
    });
  });
});
