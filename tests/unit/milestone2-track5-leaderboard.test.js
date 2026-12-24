const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const esbuild = require('../../client/node_modules/esbuild');

jest.mock('../../src/config/redis', () => {
  const mockRedis = {
    status: 'ready',
    keys: jest.fn(async () => []),
    del: jest.fn(async () => 0),
    get: jest.fn(async () => null),
    setex: jest.fn(async () => 'OK'),
  };
  return {
    getRedisConnection: jest.fn(() => mockRedis),
    createRedisConnection: jest.fn(() => null),
    createWorkerRedisConnection: jest.fn(() => null),
    isRedisAvailable: jest.fn(async () => false),
    closeRedisConnections: jest.fn(async () => {}),
    hasRecentAuthError: jest.fn(() => false),
    __mockRedis: mockRedis,
  };
});

jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  return {
    ...actual,
    Worker: jest.fn((queueName, processor) => ({
      name: queueName,
      processor,
      on: jest.fn(),
      close: jest.fn(async () => {}),
    })),
  };
});

const createApp = require('../../src/app');
const UserStats = require('../../src/models/UserStats');
const User = require('../../src/models/User');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const redisConfig = require('../../src/config/redis');
const userRepository = require('../../src/repositories/user.repository');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const platformAggregator = require('../../src/services/platformAggregator.service');
const authService = require('../../src/services/auth.service');
const queues = require('../../src/jobs/queues');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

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

describe('Milestone 2 Track 5: Accurate Leaderboard (Backend + Cache + Frontend)', () => {
  beforeEach(async () => {
    await resetAllRateLimiters();
    await cacheMiddleware.clearLeaderboardCache();
    await cacheMiddleware.clearContestCache();
    redisConfig.__mockRedis.status = 'ready';
    redisConfig.__mockRedis.keys.mockReset().mockResolvedValue([]);
    redisConfig.__mockRedis.del.mockReset().mockResolvedValue(0);
    redisConfig.__mockRedis.get.mockReset().mockResolvedValue(null);
    redisConfig.__mockRedis.setex.mockReset().mockResolvedValue('OK');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. UserStats.getLeaderboard ranking, tie-breaking, filtering & pagination', () => {
    it('deduplicates users, preserves 0 ratings cleanly, applies competition rank (1, 1, 3) across pages, and filters search before pagination', async () => {
      const sampleRows = [
        { userId: 'u4', username: 'diana', handle: 'd_cf', latestRating: 1500, latestRatingChange: -12, maxRating: 1620, totalContests: 8, latestContest: 'R4', email: 'd@private.test' },
        { userId: 'u2', username: 'bob', handle: 'b_cf', latestRating: 1800, latestRatingChange: 30, maxRating: 1850, totalContests: 12, latestContest: 'R2' },
        { userId: 'u3', username: 'carol', handle: 'c_cf', latestRating: 1800, latestRatingChange: 15, maxRating: 1850, totalContests: 10, latestContest: 'R3' },
        { userId: 'u1', username: 'alice', handle: 'a_cf', latestRating: 2100, latestRatingChange: 0, maxRating: 2150, totalContests: 25, latestContest: 'R1' },
        { userId: 'u2', username: 'bob_dup', handle: 'b_cf', latestRating: 1800, latestRatingChange: 30, maxRating: 1850, totalContests: 12, latestContest: 'R2' },
        { userId: 'u5', username: 'edward', handle: 'e_cf', latestRating: 0, latestRatingChange: 0, maxRating: 0, totalContests: 1, latestContest: 'R5' },
        { userId: 'u_null', username: 'unrated_bad', handle: 'u_cf', latestRating: null, maxRating: null, totalContests: 1, latestContest: 'R0' },
      ];

      jest.spyOn(UserStats, 'aggregate').mockResolvedValue(sampleRows);

      // Page 1 (limit 2): Alice (#1), Bob (#2, beats Carol on totalContests 12 > 10)
      const p1 = await UserStats.getLeaderboard('codeforces', { page: 1, limit: 2, includeMeta: true });
      expect(p1.total).toBe(5);
      expect(p1.totalPages).toBe(3);
      expect(p1.leaderboard.map((u) => [u.username, u.rank, u.latestRating])).toEqual([
        ['alice', 1, 2100],
        ['bob', 2, 1800],
      ]);
      // Legitimate 0 ratingChange on Alice is preserved as numeric 0, not null
      expect(p1.leaderboard[0].latestRatingChange).toBe(0);

      // Page 2 (limit 2): Carol keeps tied rank 2, Diana gets rank 4 (competition ranking skips 3)
      const p2 = await UserStats.getLeaderboard('codeforces', { page: 2, limit: 2, includeMeta: true });
      expect(p2.leaderboard.map((u) => [u.username, u.rank, u.latestRating])).toEqual([
        ['carol', 2, 1800],
        ['diana', 4, 1500],
      ]);
      // Private email leaked from a dirty row is stripped
      expect(p2.leaderboard[1].email).toBeUndefined();

      // Page 3 (limit 2): Edward has legitimate rating 0 and rank 5
      const p3 = await UserStats.getLeaderboard('codeforces', { page: 3, limit: 2, includeMeta: true });
      expect(p3.leaderboard).toHaveLength(1);
      expect(p3.leaderboard[0]).toMatchObject({ username: 'edward', rank: 5, latestRating: 0, latestRatingChange: 0 });

      // Search happens BEFORE pagination and preserves true global rank!
      const searchRes = await UserStats.getLeaderboard('codeforces', {
        page: 1,
        limit: 2,
        search: 'diana',
        includeMeta: true,
      });
      expect(searchRes.total).toBe(1);
      expect(searchRes.totalPages).toBe(1);
      expect(searchRes.leaderboard).toHaveLength(1);
      expect(searchRes.leaderboard[0]).toMatchObject({ username: 'diana', rank: 4 });

      // Sorting by maxRating changes ordering cleanly
      const byMax = await UserStats.getLeaderboard('codeforces', {
        page: 1,
        limit: 5,
        sortBy: 'max',
        includeMeta: true,
      });
      expect(byMax.leaderboard.map((u) => [u.username, u.rank, u.maxRating])).toEqual([
        ['alice', 1, 2150],
        ['bob', 2, 1850],
        ['carol', 2, 1850],
        ['diana', 4, 1620],
        ['edward', 5, 0],
      ]);

      // Out-of-bounds page returns empty page truthfully
      const p99 = await UserStats.getLeaderboard('codeforces', { page: 99, limit: 2, includeMeta: true });
      expect(p99.leaderboard).toEqual([]);
      expect(p99.total).toBe(5);
      expect(p99.totalPages).toBe(3);

      // Legacy numeric signature still returns an Array directly
      const legacyArr = await UserStats.getLeaderboard('codeforces', 2);
      expect(Array.isArray(legacyArr)).toBe(true);
      expect(legacyArr).toHaveLength(2);
    });

    it('builds MongoDB pipeline with active-user check, strict numeric rating filter, deterministic tie-breaking, and handle scoping', async () => {
      const aggSpy = jest.spyOn(UserStats, 'aggregate').mockResolvedValue([]);
      await UserStats.getLeaderboard('leetcode', { page: 1, limit: 15, sortBy: 'contests' });

      const pipeline = aggSpy.mock.calls[0][0];
      const matchStage = pipeline.find((s) => s.$match && s.$match.platform === 'leetcode');
      expect(matchStage.$match).toMatchObject({
        platform: 'leetcode',
        newRating: { $type: 'number', $gte: -1000000 },
        timestamp: { $type: 'date' },
        attributionSource: { $ne: 'ambiguous-legacy' },
      });

      const lookupStage = pipeline.find((s) => s.$lookup && s.$lookup.from === 'users');
      expect(lookupStage.$lookup.pipeline).toEqual(
        expect.arrayContaining([
          { $match: { isActive: { $ne: false } } },
          { $project: { username: 1, handles: 1, platformHandles: 1 } },
        ])
      );

      const chronoSortIdx = pipeline.findIndex((s) => s.$sort && s.$sort.timestamp === 1);
      const groupIdx = pipeline.findIndex((s) => s.$group && s.$group._id === '$userId');
      expect(chronoSortIdx).toBeGreaterThan(-1);
      expect(chronoSortIdx).toBeLessThan(groupIdx);

      const finalSort = pipeline.slice(groupIdx + 1).find((s) => s.$sort);
      expect(finalSort.$sort).toEqual({
        totalContests: -1,
        latestRating: -1,
        maxRating: -1,
        username: 1,
        _id: 1,
      });
    });
  });

  describe('2. API Validation, Security & Cache Invalidation', () => {
    it('validates leaderboard query params, strips spoofed userId params, and caches/invalidates safely', async () => {
      const app = createApp();

      // Invalid params rejected with 422
      expect((await request(app).get('/api/leaderboard?platform=topcoder')).status).toBe(422);
      expect((await request(app).get('/api/leaderboard?page=0')).status).toBe(422);
      expect((await request(app).get('/api/leaderboard?limit=101')).status).toBe(422);
      expect((await request(app).get('/api/leaderboard?sortBy=evilField')).status).toBe(422);

      const getLbSpy = jest.spyOn(UserStats, 'getLeaderboard').mockResolvedValue({
        leaderboard: [
          {
            userId: '507f1f77bcf86cd799439011',
            username: 'alice',
            handle: 'alice_cf',
            latestRating: 1900,
            latestRatingChange: 42,
            maxRating: 1950,
            totalContests: 12,
            rank: 1,
          },
        ],
        total: 1,
        page: 1,
        limit: 10,
        totalPages: 1,
      });

      // Spoofed userId query parameter is stripped by Joi and never forwarded to getLeaderboard
      const res1 = await request(app).get(
        '/api/leaderboard?platform=codeforces&page=1&limit=10&sortBy=rating&search=ali&userId=victim123'
      );
      expect(res1.status).toBe(200);
      expect(res1.body.data).toMatchObject({
        platform: 'codeforces',
        total: 1,
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasPrevPage: false, hasNextPage: false },
      });
      expect(getLbSpy).toHaveBeenCalledWith('codeforces', {
        page: 1,
        limit: 10,
        sortBy: 'rating',
        sortOrder: 'desc',
        search: 'ali',
        includeMeta: true,
      });

      // Second identical call serves from cache (getLeaderboard still called only once)
      const res2 = await request(app).get(
        '/api/leaderboard?platform=codeforces&page=1&limit=10&sortBy=rating&search=ali&userId=victim123'
      );
      expect(res2.status).toBe(200);
      expect(getLbSpy).toHaveBeenCalledTimes(1);

      // Clearing leaderboard cache invalidates both memory and Redis leaderboard keys only
      redisConfig.__mockRedis.keys.mockImplementation(async (pattern) => {
        if (pattern === 'cache:public:/api/leaderboard*') return ['cache:public:/api/leaderboard?platform=codeforces'];
        return [];
      });
      await cacheMiddleware.clearLeaderboardCache();
      expect(redisConfig.__mockRedis.del).toHaveBeenCalledWith('cache:public:/api/leaderboard?platform=codeforces');

      const res3 = await request(app).get(
        '/api/leaderboard?platform=codeforces&page=1&limit=10&sortBy=rating&search=ali&userId=victim123'
      );
      expect(res3.status).toBe(200);
      expect(getLbSpy).toHaveBeenCalledTimes(2);
    });

    it('invalidates leaderboard cache on handle change, inline sync fallback, and username change', async () => {
      const app = createApp();
      const userId = '507f1f77bcf86cd799439055';
      const userDoc = {
        _id: userId,
        id: userId,
        email: 'lbuser@example.com',
        username: 'lbuser',
        isActive: true,
        isVerified: true,
        tokenVersion: 0,
        platformHandles: { codeforces: 'old_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'old_cf', leetcode: '' },
        platformSyncStatus: { codeforces: { status: 'idle', syncGeneration: 0 } },
      };

      jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue(userDoc) });
      jest.spyOn(userRepository, 'findById').mockResolvedValue(userDoc);
      jest.spyOn(dataSyncService, 'preserveHandleHistory').mockResolvedValue({});
      jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true, stale: false });
      jest.spyOn(userRepository, 'updatePlatformHandles').mockResolvedValue({
        ...userDoc,
        platformHandles: { codeforces: 'new_cf', leetcode: '', codechef: '' },
      });

      const clearLbSpy = jest.spyOn(cacheMiddleware, 'clearLeaderboardCache').mockResolvedValue();
      const token = generateAuthTokens(userDoc).accessToken;

      // 1. Handle change invalidates leaderboard cache
      const connectRes = await request(app)
        .post('/api/platforms/connect')
        .set('Authorization', `Bearer ${token}`)
        .send({ codeforces: 'new_cf' });
      expect(connectRes.status).toBe(200);
      expect(clearLbSpy).toHaveBeenCalledTimes(1);

      // 2. Sync ratings fallback success invalidates leaderboard cache
      jest.spyOn(queues, 'addPlatformSyncJob').mockRejectedValue(new Error('Connection is closed'));
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
        platform: 'codeforces',
        handle: 'old_cf',
        status: 'success',
        contests: [],
      });
      jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(1);
      jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue(0);

      const syncRes = await request(app)
        .post('/api/sync/my-ratings')
        .set('Authorization', `Bearer ${token}`);
      expect(syncRes.status).toBe(200);
      expect(clearLbSpy).toHaveBeenCalledTimes(2);

      // 3. Username change invalidates leaderboard cache
      jest.spyOn(authService, 'updateUsername').mockResolvedValue({ ...userDoc, username: 'lbuser_renamed' });
      const userRes = await request(app)
        .put('/api/auth/username')
        .set('Authorization', `Bearer ${token}`)
        .send({ username: 'lbuser_renamed' });
      expect(userRes.status).toBe(200);
      expect(clearLbSpy).toHaveBeenCalledTimes(3);

      // 4. BullMQ platform worker & batch worker invalidate leaderboard cache on success
      const { startWorkers, stopWorkers } = require('../../src/jobs/workers');
      jest.spyOn(dataSyncService, 'isSyncGenerationCurrent').mockResolvedValue(true);
      jest.spyOn(dataSyncService, 'syncAllUsers').mockResolvedValue({ totalUsers: 1, synced: 1, failed: 0 });
      const activeWorkers = startWorkers();
      const cfWorker = activeWorkers.find((w) => w.name === 'sync-codeforces');
      const batchWorker = activeWorkers.find((w) => w.name === 'sync-all-users');
      await cfWorker.processor({
        id: 'cf_lb_job',
        data: { userId, platform: 'codeforces', handle: 'new_cf', syncGeneration: 0 },
        opts: { attempts: 3 },
      });
      await batchWorker.processor({ id: 'batch_lb_job', data: {} });
      await stopWorkers();
      expect(clearLbSpy).toHaveBeenCalledTimes(5);
    });
  });

  describe('3. Frontend leaderboardUtils, dashboardUtils rank & LeaderboardPage UI', () => {
    it('formats zero ratings and deltas honestly without null confusion, and dashboardUtils honors server competition rank', () => {
      const lbUtils = loadClientModule('src/utils/leaderboardUtils.js');
      const dashUtils = loadClientModule('src/utils/dashboardUtils.js');

      expect(lbUtils.formatRatingValue(0)).toBe('0');
      expect(lbUtils.formatRatingValue(null)).toBe('—');
      expect(lbUtils.formatRatingValue(undefined)).toBe('—');
      expect(lbUtils.formatRatingDelta(0)).toEqual({ text: '0', tone: 'muted' });
      expect(lbUtils.formatRatingDelta(45)).toEqual({ text: '+45', tone: 'positive' });
      expect(lbUtils.formatRatingDelta(-12)).toEqual({ text: '-12', tone: 'negative' });
      expect(lbUtils.formatRatingDelta(null)).toEqual({ text: '—', tone: 'muted' });

      expect(lbUtils.getRankBadgeClass(1)).toBe('gold');
      expect(lbUtils.getRankBadgeClass(2)).toBe('silver');
      expect(lbUtils.getRankBadgeClass(3)).toBe('bronze');
      expect(lbUtils.getRankBadgeClass(4)).toBe('');

      // Dashboard rank uses server competition rank when tied at #2
      const derived = dashUtils.computeDashboardDerivedData(
        [],
        [
          { userId: 'u1', rank: 1, latestRating: 2100 },
          { userId: 'u2', rank: 2, latestRating: 1800 },
          { userId: 'u3', rank: 2, latestRating: 1800 },
        ],
        { id: 'u3' }
      );
      expect(derived.userRank).toBe(2);
    });

    function mountLeaderboardPage({ getLeaderboardImpl }) {
      const stateSlots = [];
      const refSlots = [];
      const effectSlots = [];
      const memoSlots = [];

      const shallowEqualDeps = (a, b) => {
        if (!a || !b || a.length !== b.length) return false;
        return a.every((v, i) => Object.is(v, b[i]));
      };

      const utils = loadClientModule('src/utils/leaderboardUtils.js');
      const PassthroughComp = (props) => ({ type: props.id || 'comp', props });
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

      const LeaderboardPage = loadClientModule('src/pages/LeaderboardPage.jsx', {
        react: mockReact,
        'react/jsx-runtime': jsxRuntime,
        'react/jsx-dev-runtime': jsxRuntime,
        '../api': { statsAPI: { getLeaderboard: getLeaderboardImpl } },
        '../utils/leaderboardUtils': utils,
        '../components/ui': {
          Button: PassthroughComp,
          Card: PassthroughComp,
          CustomDropdown: PassthroughComp,
          EmptyState: PassthroughComp,
          ErrorBanner: PassthroughComp,
          PageLoader: PassthroughComp,
          PlatformBadge: PassthroughComp,
        },
      }).default;

      function renderCycle() {
        cursor = { s: 0, r: 0, e: 0, m: 0 };
        currentTree = LeaderboardPage();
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
        getTree: () => currentTree,
        findAll: (pred) => walkAll(currentTree, pred),
        flushMicrotasks: async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        },
        getStateSnapshot: () => ({
          leaderboard: stateSlots[0],
          pagination: stateSlots[1],
          loading: stateSlots[2],
          hasLoadedOnce: stateSlots[3],
          error: stateSlots[4],
          platform: stateSlots[5],
          sortBy: stateSlots[6],
          page: stateSlots[7],
          searchInput: stateSlots[8],
          appliedSearch: stateSlots[9],
        }),
        unmount: () => {
          isMounted = false;
          for (const slot of effectSlots) {
            if (slot && typeof slot.cleanup === 'function') slot.cleanup();
          }
        },
      };
    }

    it('guards against rapid platform-switch race conditions and eliminates fabricated Problems Solved data', async () => {
      const deferreds = {};
      const getMock = jest.fn((params) => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        deferreds[`${params.platform}:${params.page}:${params.sortBy}:${params.search || ''}`] = { resolve, reject, params };
        return promise;
      });

      const h = mountLeaderboardPage({ getLeaderboardImpl: getMock });
      expect(getMock).toHaveBeenCalledWith({ platform: 'codeforces', page: 1, limit: 20, sortBy: 'rating' });

      // Rapid switch: codeforces -> leetcode -> codechef
      h.findAll((n) => String(n.className || '').includes('platform-pill leetcode'))[0].onClick();
      await h.flushMicrotasks();
      h.findAll((n) => String(n.className || '').includes('platform-pill codechef'))[0].onClick();
      await h.flushMicrotasks();

      expect(getMock).toHaveBeenCalledTimes(3);

      // Latest ('codechef') resolves FIRST with real zero-rating & tied-rank entries
      deferreds['codechef:1:rating:'].resolve({
        data: {
          platform: 'codechef',
          total: 25,
          leaderboard: [
            { userId: 'u1', username: 'cc_top', handle: 'cc_one', latestRating: 2200, latestRatingChange: 35, maxRating: 2200, totalContests: 10, rank: 1 },
            { userId: 'u2', username: 'cc_zero', handle: 'cc_zero', latestRating: 0, latestRatingChange: 0, maxRating: 0, totalContests: 1, rank: 2 },
          ],
          pagination: { page: 1, limit: 20, total: 25, totalPages: 2 },
        },
      });
      await h.flushMicrotasks();

      // Stale codeforces resolves & stale leetcode rejects AFTER codechef -> BOTH ignored
      deferreds['codeforces:1:rating:'].resolve({
        data: {
          platform: 'codeforces',
          leaderboard: [{ userId: 'cf_old', username: 'stale_cf', handle: 'cf_s', latestRating: 3000, rank: 1 }],
        },
      });
      deferreds['leetcode:1:rating:'].reject({ message: 'Stale LC error' });
      await h.flushMicrotasks();

      const snap = h.getStateSnapshot();
      expect(snap.platform).toBe('codechef');
      expect(snap.error).toBe('');
      expect(snap.loading).toBe(false);
      expect(snap.leaderboard.map((u) => u.username)).toEqual(['cc_top', 'cc_zero']);

      // Confirm table headers contain NO fabricated "Problems Solved" column and display Peak Rating + Latest Change
      const headers = h.findAll((n) => n.type === 'th').map((n) => n.props.children);
      expect(headers).toEqual(['Rank', 'User', 'Latest Change', 'Contests', 'Peak Rating', 'Rating']);
      expect(JSON.stringify(h.getTree())).not.toContain('Problems Solved');

      // Sort dropdown preserves aria-labelledby & resets page cleanly when changing sort/search
      const sortDropdown = h.findAll((n) => n.id === 'leaderboard-sort-select')[0];
      expect(sortDropdown['aria-labelledby']).toBe('leaderboard-sort-label');
      expect(h.findAll((n) => n['aria-label'] === 'Leaderboard pagination')).toHaveLength(1);

      h.unmount();
    });

    it('handles error + retry without showing misleading empty state on initial failure and renders search empty state', async () => {
      const getMock = jest.fn()
        .mockRejectedValueOnce({ message: 'Leaderboard service timeout' })
        .mockResolvedValueOnce({
          data: {
            platform: 'codeforces',
            total: 0,
            leaderboard: [],
            pagination: { page: 1, limit: 20, total: 0, totalPages: 1 },
          },
        })
        .mockResolvedValueOnce({
          data: {
            platform: 'codeforces',
            total: 0,
            leaderboard: [],
            pagination: { page: 1, limit: 20, total: 0, totalPages: 1 },
          },
        });

      const h = mountLeaderboardPage({ getLeaderboardImpl: getMock });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().error).toBe('Leaderboard service timeout');
      expect(h.getStateSnapshot().hasLoadedOnce).toBe(false);
      // Must NOT show EmptyState beneath initial ErrorBanner
      expect(h.findAll((n) => n.title === 'No Codeforces leaderboard data yet')).toHaveLength(0);

      // Retry succeeds with 0 users -> EmptyState shown cleanly
      h.findAll((n) => typeof n.onRetry === 'function')[0].onRetry();
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().error).toBe('');
      expect(h.findAll((n) => n.title === 'No Codeforces leaderboard data yet')).toHaveLength(1);

      // Search with no results shows search-specific EmptyState with Clear Search action
      h.findAll((n) => n.id === 'leaderboard-search')[0].onChange({ target: { value: 'nonexistent' } });
      await h.flushMicrotasks();
      h.findAll((n) => String(n.className || '').includes('search-box'))[0].onSubmit({ preventDefault: jest.fn() });
      await h.flushMicrotasks();
      expect(h.findAll((n) => n.title === 'No matching users found')).toHaveLength(1);

      h.unmount();
    });

    it('supports pagination Next, sort reset to page 1, and never displays stale prior-platform data on failed switch', async () => {
      const getMock = jest.fn()
        .mockResolvedValueOnce({
          data: {
            platform: 'codeforces',
            total: 25,
            leaderboard: [{ userId: 'u1', username: 'cf_1', handle: 'cf1', latestRating: 2100, rank: 1 }],
            pagination: { page: 1, limit: 20, total: 25, totalPages: 2 },
          },
        })
        .mockResolvedValueOnce({
          data: {
            platform: 'codeforces',
            total: 25,
            leaderboard: [{ userId: 'u21', username: 'cf_21', handle: 'cf21', latestRating: 1200, rank: 21 }],
            pagination: { page: 2, limit: 20, total: 25, totalPages: 2 },
          },
        })
        .mockResolvedValueOnce({
          data: {
            platform: 'codeforces',
            total: 25,
            leaderboard: [{ userId: 'u_max', username: 'cf_max', handle: 'cfm', latestRating: 1900, maxRating: 2600, rank: 1 }],
            pagination: { page: 1, limit: 20, total: 25, totalPages: 2 },
          },
        })
        .mockRejectedValueOnce({ message: 'LeetCode temporary outage' });

      const h = mountLeaderboardPage({ getLeaderboardImpl: getMock });
      await h.flushMicrotasks();

      // Advance to page 2
      h.findAll((n) => n.children === 'Next →' && typeof n.onClick === 'function')[0].onClick();
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenLastCalledWith({ platform: 'codeforces', page: 2, limit: 20, sortBy: 'rating' });
      expect(h.getStateSnapshot().page).toBe(2);

      // Changing sortBy resets page back to 1
      h.findAll((n) => n.id === 'leaderboard-sort-select')[0].onChange('max');
      await h.flushMicrotasks();
      expect(getMock).toHaveBeenLastCalledWith({ platform: 'codeforces', page: 1, limit: 20, sortBy: 'max' });
      expect(h.getStateSnapshot().page).toBe(1);

      // Switch to LeetCode when LeetCode fails -> must clear CF entries & NOT show CF rows under LC
      h.findAll((n) => String(n.className || '').includes('platform-pill leetcode'))[0].onClick();
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().platform).toBe('leetcode');
      expect(h.getStateSnapshot().error).toBe('LeetCode temporary outage');
      expect(h.getStateSnapshot().leaderboard).toEqual([]);
      expect(h.findAll((n) => n.type === 'tr')).toHaveLength(0);

      h.unmount();
    });
  });
});
