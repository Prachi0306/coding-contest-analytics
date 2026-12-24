jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const capturedWorkerProcessors = {};
jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  return {
    ...actual,
    Worker: jest.fn((queueName, processor) => {
      capturedWorkerProcessors[queueName] = processor;
      return { name: queueName, on: jest.fn(), close: jest.fn(async () => {}) };
    }),
  };
});

const fs = require('fs');
const path = require('path');
const { UnrecoverableError } = require('bullmq');
const esbuild = require('../../client/node_modules/esbuild');

const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const userRepository = require('../../src/repositories/user.repository');
const syncController = require('../../src/controllers/sync.controller');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const platformAggregator = require('../../src/services/platformAggregator.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const distributedLock = require('../../src/utils/distributedLock');
const queues = require('../../src/jobs/queues');
const platformController = require('../../src/controllers/platform.controller');
const { startWorkers, stopWorkers } = require('../../src/jobs/workers');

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

describe('Milestone 2 Track 3: Dashboard Reliability, Retry Safety & Sync Lifecycle', () => {
  afterEach(async () => {
    jest.useRealTimers();
    distributedLock.clearLocalLocks();
    if (platformController.inFlightBackgroundRefreshes.size > 0) {
      await Promise.allSettled([...platformController.inFlightBackgroundRefreshes.values()]);
      platformController.inFlightBackgroundRefreshes.clear();
    }
    await stopWorkers();
    jest.restoreAllMocks();
  });

  describe('1. Backend truthful sync metadata, BullMQ retry semantics & 503 cache clear', () => {
    it('dataSyncService.recordPlatformSyncState distinguishes lastAttemptAt from lastSuccessAt and filters stale timestamps', async () => {
      const updateSpy = jest.spyOn(User, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
      const userId = '507f1f77bcf86cd799439011';
      const t0 = new Date('2026-12-24T10:00:00Z');

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'queued', {
        timestamp: t0,
        startedAt: t0,
      });
      const [f0, u0] = updateSpy.mock.calls[0];
      expect(f0.$and).toHaveLength(2);
      expect(u0.$set['platformSyncStatus.codeforces.status']).toBe('queued');
      expect(u0.$set['platformSyncStatus.codeforces.lastAttemptAt']).toEqual(t0);
      expect(u0.$set['platformSyncStatus.codeforces.lastSuccessAt']).toBeUndefined();

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'failed', {
        error: 'CF 429 limit',
        startedAt: t0,
      });
      expect(updateSpy.mock.calls[1][1].$set['platformSyncStatus.codeforces.status']).toBe('failed');
      expect(updateSpy.mock.calls[1][1].$set['platformSyncStatus.codeforces.lastError']).toBe('CF 429 limit');
      expect(updateSpy.mock.calls[1][1].$set['platformSyncStatus.codeforces.lastSuccessAt']).toBeUndefined();

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'success', {
        startedAt: t0,
      });
      expect(updateSpy.mock.calls[2][1].$set['platformSyncStatus.codeforces.status']).toBe('success');
      expect(updateSpy.mock.calls[2][1].$set['platformSyncStatus.codeforces.lastSuccessAt']).toBeInstanceOf(Date);
      expect(updateSpy.mock.calls[2][1].$set['platformSyncStatus.codeforces.lastError']).toBe('');
    });

    it('workers keep platform status syncing on intermediate retries and record failed only when attempts are exhausted', async () => {
      Object.keys(capturedWorkerProcessors).forEach((k) => delete capturedWorkerProcessors[k]);
      const redisConfig = require('../../src/config/redis');
      jest.spyOn(redisConfig, 'createWorkerRedisConnection').mockReturnValue({});

      const clearCacheSpy = jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();
      const recordStateSpy = jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true });
      jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(1);
      jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });

      startWorkers();

      // Attempt 1 of 3 fails (attemptsMade: 0, opts.attempts: 3) -> MUST remain 'syncing', NOT 'failed'
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValueOnce({
        platform: 'codeforces',
        status: 'failed',
        error: 'Temporary 429',
      });
      await expect(
        capturedWorkerProcessors['sync-codeforces']({
          id: 'job-retry',
          attemptsMade: 0,
          opts: { attempts: 3 },
          data: { userId: 'u1', handle: 'cf1' },
        })
      ).rejects.toThrow('Temporary 429');

      expect(recordStateSpy).toHaveBeenCalledWith(
        'u1',
        'codeforces',
        'syncing',
        expect.objectContaining({ startedAt: expect.any(Date) })
      );
      expect(recordStateSpy).not.toHaveBeenCalledWith('u1', 'codeforces', 'failed', expect.anything());
      expect(clearCacheSpy).toHaveBeenCalledWith('u1');

      // Attempt 2 of 3 succeeds -> marks 'success'
      recordStateSpy.mockClear();
      clearCacheSpy.mockClear();
      const clearLeaderboardSpy = jest
        .spyOn(cacheMiddleware, 'clearLeaderboardCache')
        .mockResolvedValue();
      const persistStatsSpy = jest
        .spyOn(dataSyncService, 'persistPlatformStats')
        .mockResolvedValue(1);
      const persistUpsolveSpy = jest
        .spyOn(upsolvingService, 'persistSyncedSubmissions')
        .mockResolvedValue({ problemsUpserted: 1, submissionsUpserted: 2 });
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValueOnce({
        platform: 'codeforces',
        status: 'success',
        contests: [{ contestId: '1', timestamp: new Date() }],
        submissions: [
          {
            submissionId: '11',
            contestId: '1',
            problem: { contestId: '1', index: 'A' },
            verdict: 'WRONG_ANSWER',
            timestamp: new Date(),
          },
          {
            submissionId: '12',
            contestId: '1',
            problem: { contestId: '1', index: 'A' },
            verdict: 'OK',
            timestamp: new Date(),
          },
        ],
      });
      await capturedWorkerProcessors['sync-codeforces']({
        id: 'job-retry',
        attemptsMade: 1,
        opts: { attempts: 3 },
        data: { userId: 'u1', handle: 'cf1' },
      });
      expect(persistStatsSpy).toHaveBeenCalledTimes(1);
      expect(persistUpsolveSpy).toHaveBeenCalledTimes(1);
      expect(recordStateSpy).toHaveBeenCalledWith(
        'u1',
        'codeforces',
        'success',
        expect.objectContaining({ startedAt: expect.any(Date) })
      );
      expect(clearCacheSpy).toHaveBeenCalledWith('u1');
      expect(clearLeaderboardSpy).toHaveBeenCalledTimes(1);

      // Final Attempt 3 of 3 fails (attemptsMade: 2, opts.attempts: 3) -> terminal 'failed'
      recordStateSpy.mockClear();
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValueOnce({
        platform: 'leetcode',
        status: 'failed',
        error: 'LC GraphQL 429',
      });
      await expect(
        capturedWorkerProcessors['sync-leetcode']({
          id: 'job-final',
          attemptsMade: 2,
          opts: { attempts: 3 },
          data: { userId: 'u1', handle: 'lc1' },
        })
      ).rejects.toThrow('LC GraphQL 429');

      expect(recordStateSpy).toHaveBeenCalledWith(
        'u1',
        'leetcode',
        'failed',
        expect.objectContaining({ error: 'LC GraphQL 429', startedAt: expect.any(Date) })
      );

      // UnrecoverableError on Attempt 1 -> immediate terminal 'failed'
      recordStateSpy.mockClear();
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockRejectedValueOnce(
        new UnrecoverableError('Invalid handle syntax')
      );
      await expect(
        capturedWorkerProcessors['sync-codechef']({
          id: 'job-unrec',
          attemptsMade: 0,
          opts: { attempts: 3 },
          data: { userId: 'u1', handle: 'cc_bad' },
        })
      ).rejects.toThrow('Invalid handle syntax');

      expect(recordStateSpy).toHaveBeenCalledWith(
        'u1',
        'codechef',
        'failed',
        expect.objectContaining({ error: 'Invalid handle syntax' })
      );
    });

    it('total 503 fallback failure clears user cache before throwing and still throws 503 if cache clear rejects', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user_fail_all',
        platformHandles: { codeforces: 'cf_bad', leetcode: '', codechef: '' },
        handles: {},
      });
      jest.spyOn(queues, 'addPlatformSyncJob').mockRejectedValue(
        Object.assign(new Error('Redis down'), { code: 'ECONNREFUSED' })
      );
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
        platform: 'codeforces',
        status: 'failed',
        error: 'CF unavailable',
      });
      jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true });

      const clearCacheSpy = jest.spyOn(cacheMiddleware, 'clearUserCache').mockRejectedValueOnce(
        new Error('Redis delete failed')
      );

      let caughtErr;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn(resolve) };
        const next = jest.fn((err) => {
          caughtErr = err;
          resolve();
        });
        syncController.syncMyRatings({ user: { id: 'user_fail_all' } }, res, next);
      });

      expect(clearCacheSpy).toHaveBeenCalledTimes(1);
      expect(clearCacheSpy).toHaveBeenCalledWith('user_fail_all');
      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(503);
    });

    it('platformController.getProfile reports partial failures, synced unrated profiles, and distinct lastSyncedAt vs lastSyncAttemptAt', async () => {
      const successTime = new Date(Date.now() - 10 * 60 * 1000);
      const failAttemptTime = new Date(Date.now() - 2 * 60 * 1000);

      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'u_partial',
        handles: {},
        platformHandles: {
          codeforces: 'cf_user',
          leetcode: 'lc_unrated',
          codechef: 'cc_broken',
        },
        platformSyncStatus: {
          codeforces: { status: 'success', lastAttemptAt: successTime, lastSuccessAt: successTime, lastError: '' },
          leetcode: { status: 'success', lastAttemptAt: successTime, lastSuccessAt: successTime, lastError: '' },
          codechef: { status: 'failed', lastAttemptAt: failAttemptTime, lastSuccessAt: null, lastError: 'CodeChef 503' },
        },
      });

      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              userId: 'u_partial',
              platform: 'codeforces',
              handle: 'cf_user',
              contestId: '2000',
              contestName: 'CF Round',
              rank: 42,
              newRating: 1650,
              oldRating: 1600,
              ratingChange: 50,
              timestamp: new Date('2026-12-01T10:00:00Z'),
              updatedAt: successTime,
            },
          ]),
        }),
      });

      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
        platform: 'codechef',
        status: 'failed',
        error: 'CodeChef 503',
      });

      let payload;
      await new Promise((resolve) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn((p) => { payload = p; resolve(); }),
        };
        platformController.getProfile({ user: { id: 'u_partial' } }, res, resolve);
      });

      expect(payload.data.summary).toEqual({
        total: 3,
        success: 2,
        failed: 1,
        pending: 0,
      });
      expect(payload.data.lastSyncedAt).toBe(successTime.toISOString());
      expect(payload.data.lastSyncAttemptAt).toBe(failAttemptTime.toISOString());
      const lc = payload.data.platforms.find((p) => p.platform === 'leetcode');
      expect(lc).toMatchObject({ status: 'success', rating: null, maxRating: null, stale: false });
    });

    it('idle reset increments syncGeneration and non-idle updates include generation & active-syncing guards', async () => {
      const updateSpy = jest.spyOn(User, 'updateOne').mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      const userId = '507f1f77bcf86cd799439012';
      const t0 = new Date('2026-12-24T12:00:00Z');

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'idle');
      expect(updateSpy.mock.calls[0][1].$inc['platformSyncStatus.codeforces.syncGeneration']).toBe(1);
      expect(updateSpy.mock.calls[0][1].$set['platformSyncStatus.codeforces.status']).toBe('idle');

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'queued', {
        timestamp: t0,
        startedAt: t0,
        syncGeneration: 2,
      });
      const [fQueued] = updateSpy.mock.calls[1];
      expect(fQueued['platformSyncStatus.codeforces.syncGeneration']).toBe(2);
      expect(fQueued.$nor).toEqual([
        expect.objectContaining({
          'platformSyncStatus.codeforces.status': 'syncing',
        }),
      ]);

      await dataSyncService.recordPlatformSyncState(userId, 'codeforces', 'success', {
        timestamp: t0,
        startedAt: t0,
        syncGeneration: 0,
      });
      expect(updateSpy.mock.calls[2][0]['platformSyncStatus.codeforces.syncGeneration']).toEqual({ $in: [0, null] });
    });

    it('worker aborts stale handle/generation jobs before fetch and discards mid-flight stale results before persistence', async () => {
      Object.keys(capturedWorkerProcessors).forEach((k) => delete capturedWorkerProcessors[k]);
      const redisConfig = require('../../src/config/redis');
      jest.spyOn(redisConfig, 'createWorkerRedisConnection').mockReturnValue({});

      startWorkers();

      // Case 1: generation already changed before job starts -> skip fetch & persistence completely
      const genCheckSpy = jest.spyOn(dataSyncService, 'isSyncGenerationCurrent').mockResolvedValueOnce(false);
      const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
      const persistSpy = jest.spyOn(dataSyncService, 'persistPlatformStats');

      const res1 = await capturedWorkerProcessors['sync-codeforces']({
        id: 'stale-before-start',
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: { userId: 'u_stale', handle: 'old_cf', syncGeneration: 0 },
      });
      expect(res1).toEqual({ skipped: true, reason: 'stale-generation' });
      expect(genCheckSpy).toHaveBeenCalledWith('u_stale', 'codeforces', 0, 'old_cf');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(persistSpy).not.toHaveBeenCalled();

      // Case 2: handle switches mid-fetch -> fetch returns old data, worker discards it before persistence
      genCheckSpy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true, stale: false });
      fetchSpy.mockResolvedValueOnce({
        platform: 'codeforces',
        handle: 'old_cf',
        status: 'success',
        contests: [{ contestId: '1', timestamp: new Date() }],
        submissions: [],
      });

      const res2 = await capturedWorkerProcessors['sync-codeforces']({
        id: 'stale-mid-fetch',
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: { userId: 'u_stale', handle: 'old_cf', syncGeneration: 0 },
      });
      expect(res2).toEqual({ skipped: true, reason: 'stale-generation' });
      expect(persistSpy).not.toHaveBeenCalled();
    });

    it('syncMyRatings preserves active syncing status instead of downgrading to queued and distinguishes job states', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'u_active_job',
        platformHandles: { codeforces: 'cf1', leetcode: 'lc1', codechef: 'cc1' },
        handles: {},
        platformSyncStatus: {
          codeforces: { status: 'syncing', syncGeneration: 1 },
          leetcode: { status: 'queued', syncGeneration: 0 },
          codechef: { status: 'idle', syncGeneration: 0 },
        },
      });
      jest.spyOn(queues, 'addPlatformSyncJob').mockImplementation(async (_uid, plat) => {
        if (plat === 'codeforces') {
          return { id: 'j1', state: 'active', status: 'already_queued', newlyQueued: false };
        }
        if (plat === 'leetcode') {
          return { id: 'j2', state: 'waiting', status: 'already_queued', newlyQueued: false };
        }
        return { id: 'j3', state: 'waiting', status: 'queued', newlyQueued: true };
      });
      const recordSpy = jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true });
      jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

      let payload;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((p) => { payload = p; resolve(); }) };
        syncController.syncMyRatings({ user: { id: 'u_active_job' } }, res, resolve);
      });

      // Only the genuinely newly queued waiting job (codechef) writes 'queued'
      expect(recordSpy).toHaveBeenCalledTimes(1);
      expect(recordSpy).toHaveBeenCalledWith(
        'u_active_job',
        'codechef',
        'queued',
        expect.objectContaining({ syncGeneration: 0 })
      );
      expect(payload.data.platformStatus.codeforces).toMatchObject({
        alreadyRunning: true,
        newlyQueued: false,
        jobState: 'active',
      });
      expect(payload.data.platformStatus.leetcode).toMatchObject({
        alreadyRunning: true,
        newlyQueued: false,
        jobState: 'waiting',
      });
      expect(payload.data.platformStatus.codechef).toMatchObject({
        alreadyRunning: false,
        newlyQueued: true,
        jobState: 'waiting',
      });
    });

    it('syncMyRatings delegates stale syncing recovery to recordPlatformSyncState on newly queued waiting jobs while blocking active state overwrites', async () => {
      const staleAttemptAt = new Date(Date.now() - 6 * 60 * 1000);
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'u_stale_syncing',
        platformHandles: { codeforces: 'cf1', leetcode: 'lc1', codechef: 'cc1' },
        handles: {},
        platformSyncStatus: {
          codeforces: { status: 'syncing', lastAttemptAt: staleAttemptAt, syncGeneration: 0 },
          leetcode: { status: 'syncing', lastAttemptAt: new Date(), syncGeneration: 0 },
          codechef: { status: 'syncing', lastAttemptAt: staleAttemptAt, syncGeneration: 0 },
        },
      });
      jest.spyOn(queues, 'addPlatformSyncJob').mockImplementation(async (_uid, plat) => {
        if (plat === 'codeforces') {
          return { id: 'j_cf', state: 'waiting', status: 'queued', newlyQueued: true };
        }
        if (plat === 'leetcode') {
          return { id: 'j_lc', state: 'active', status: 'queued', newlyQueued: true };
        }
        return { id: 'j_cc', state: 'delayed', status: 'already_queued', newlyQueued: false };
      });
      const recordSpy = jest.spyOn(dataSyncService, 'recordPlatformSyncState').mockResolvedValue({ updated: true });
      jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

      let payload;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((p) => { payload = p; resolve(); }) };
        syncController.syncMyRatings({ user: { id: 'u_stale_syncing' } }, res, resolve);
      });

      // Stale codeforces with newly queued waiting job reaches recordPlatformSyncState; active leetcode & delayed codechef do not
      expect(recordSpy).toHaveBeenCalledTimes(1);
      expect(recordSpy).toHaveBeenCalledWith(
        'u_stale_syncing',
        'codeforces',
        'queued',
        expect.objectContaining({
          syncGeneration: 0,
          timestamp: expect.any(Date),
        })
      );
      expect(payload.data.platformStatus).toMatchObject({
        codeforces: { status: 'queued', newlyQueued: true, alreadyRunning: false, jobState: 'waiting' },
        leetcode: { status: 'queued', newlyQueued: true, alreadyRunning: false, jobState: 'active' },
        codechef: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'delayed' },
      });
    });
  });

  describe('2. Frontend dashboard utilities & data accuracy', () => {
    it('interpretSyncResponse, formatSyncError, and computeDashboardDerivedData preserve truthful states and ratings', () => {
      const utils = loadClientModule('src/utils/dashboardUtils.js');

      const queuedOutcome = utils.interpretSyncResponse({
        queuedPlatforms: ['codeforces'],
        newlyQueuedPlatforms: ['codeforces'],
        alreadyRunningPlatforms: [],
        syncedPlatforms: [],
        failedPlatforms: [],
      });
      expect(queuedOutcome.shouldPoll).toBe(true);
      expect(queuedOutcome.banner.variant).toBe('info');

      expect(utils.formatSyncError({ status: 429, message: 'Too many sync requests.' })).toEqual({
        variant: 'warning',
        title: 'Sync rate limit reached',
        message: 'Too many sync requests.',
      });

      const unrated = utils.computeDashboardDerivedData(
        [{
          platform: 'codechef',
          handle: 'cc_new',
          status: 'success',
          rating: null,
          maxRating: null,
          contests: [{ contestId: 'c1', contestName: 'Starters 100', rank: 0, rating: null, timestamp: '2025-01-10T10:00:00Z' }],
        }],
        [],
        { id: 'u1' }
      );
      expect(unrated.maxRating).toBeNull();
      expect(unrated.chartData).toHaveLength(0);
    });
  });

  describe('3. DashboardPage genuine hook/effect/timer polling & unmount lifecycle', () => {
    function mountDashboardWithTimers({ getProfileImpl, getLeaderboardImpl, syncMyRatingsImpl }) {
      const stateSlots = [];
      const refSlots = [];
      const effectSlots = [];
      const memoSlots = [];

      const shallowEqualDeps = (a, b) => {
        if (!a || !b || a.length !== b.length) return false;
        return a.every((v, i) => Object.is(v, b[i]));
      };

      const utils = loadClientModule('src/utils/dashboardUtils.js');
      const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() };
      const mockApi = {
        platformsAPI: { getProfile: getProfileImpl },
        statsAPI: { getLeaderboard: getLeaderboardImpl },
        syncAPI: { syncMyRatings: syncMyRatingsImpl || jest.fn() },
        resolveAssetUrl: (u) => u || '',
      };

      const DummyComp = (props) => props;
      let cursor = { s: 0, r: 0, e: 0, m: 0 };
      let currentTree = null;
      let isMounted = true;
      let pendingRender = false;

      const mockReact = {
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

      const mod = loadClientModule('src/pages/DashboardPage.jsx', {
        react: mockReact,
        'react-router-dom': { Link: 'a' },
        '../store/authStore': (sel) => sel({ user: { id: 'u_dash', username: 'dashuser', platformHandles: { codeforces: 'cf1' } } }),
        '../api': mockApi,
        '../utils/dashboardUtils': utils,
        '../components/ui': {
          Alert: DummyComp,
          Badge: DummyComp,
          Button: DummyComp,
          Card: DummyComp,
          EmptyState: DummyComp,
          ErrorBanner: DummyComp,
          PageLoader: DummyComp,
          PlatformBadge: DummyComp,
          Skeleton: DummyComp,
          useToast: () => mockToast,
        },
        recharts: new Proxy({}, { get: () => DummyComp }),
      });

      function renderCycle() {
        cursor = { s: 0, r: 0, e: 0, m: 0 };
        currentTree = mod.default();
        for (const slot of effectSlots) {
          if (!slot || !slot.pendingCb) continue;
          const shouldRun =
            slot.lastDeps === undefined || !shallowEqualDeps(slot.lastDeps, slot.deps);
          const cb = slot.pendingCb;
          slot.pendingCb = null;
          if (shouldRun) {
            if (typeof slot.cleanup === 'function') {
              slot.cleanup();
            }
            slot.lastDeps = slot.deps;
            slot.cleanup = cb();
          }
        }
        return currentTree;
      }

      const flushMicrotasks = async () => {
        await jest.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 8; i++) {
          await Promise.resolve();
        }
      };

      const findPropHandler = (predicate) => {
        let found = null;
        const walk = (node) => {
          if (found || !node || typeof node !== 'object') return;
          if (predicate(node)) {
            found = node;
            return;
          }
          Object.values(node).forEach((v) => {
            if (Array.isArray(v)) v.forEach(walk);
            else if (v && typeof v === 'object') walk(v);
          });
        };
        walk(currentTree);
        return found;
      };

      const unmount = () => {
        isMounted = false;
        for (const slot of effectSlots) {
          if (slot && typeof slot.cleanup === 'function') {
            slot.cleanup();
            slot.cleanup = null;
          }
        }
      };

      renderCycle();

      return {
        flushMicrotasks,
        getTree: () => currentTree,
        getStateSnapshot: () => ({
          platforms: stateSlots[0],
          failedPlatforms: stateSlots[1],
          platformSyncStatus: stateSlots[2],
          loading: stateSlots[5],
          loadError: stateSlots[6],
          refreshError: stateSlots[7],
          syncing: stateSlots[9],
          syncBanner: stateSlots[10],
        }),
        findNode: findPropHandler,
        mockToast,
        unmount,
      };
    }

    it('polls through an intermediate BullMQ retry state and settles on success banner + toast', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });

      const getProfileMock = jest.fn()
        // Initial load
        .mockResolvedValueOnce({
          data: {
            platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false }],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'success' } },
            refreshing: false,
            lastSyncedAt: '2026-12-24T09:00:00Z',
          },
        })
        // Immediate silent fetch after 202 syncMyRatings -> queued
        .mockResolvedValueOnce({
          data: {
            platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false }],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'queued' } },
            refreshing: true,
          },
        })
        // Poll 1 (2500ms): attempt 1 failed upstream, worker kept status 'syncing' -> MUST keep polling
        .mockResolvedValueOnce({
          data: {
            platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false }],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'syncing' } },
            refreshing: true,
          },
        })
        // Poll 2 (+3500ms): attempt 2 succeeded -> rating 1750, terminal success!
        .mockResolvedValueOnce({
          data: {
            platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1750, maxRating: 1750, contests: [], stale: false }],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'success' } },
            refreshing: false,
            lastSyncedAt: '2026-12-24T10:00:00Z',
          },
        });

      const syncMock = jest.fn().mockResolvedValue({
        data: {
          queuedPlatforms: ['codeforces'],
          newlyQueuedPlatforms: ['codeforces'],
          alreadyRunningPlatforms: [],
          syncedPlatforms: [],
          failedPlatforms: [],
          partial: false,
        },
      });

      const h = mountDashboardWithTimers({
        getProfileImpl: getProfileMock,
        getLeaderboardImpl: jest.fn().mockResolvedValue({ data: { leaderboard: [] } }),
        syncMyRatingsImpl: syncMock,
      });

      await h.flushMicrotasks();
      expect(h.getStateSnapshot().platforms[0].rating).toBe(1500);

      const syncBtn = h.findNode((n) => n.id === 'dashboard-sync-btn');
      const syncPromise = syncBtn.onClick();
      await h.flushMicrotasks();
      await syncPromise;
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().syncBanner.variant).toBe('info');

      // Poll 1 at 2500ms: still syncing (retry pending)
      await jest.advanceTimersByTimeAsync(2500);
      await h.flushMicrotasks();
      expect(getProfileMock).toHaveBeenCalledTimes(3);
      expect(h.getStateSnapshot().syncBanner.variant).toBe('info');
      expect(h.mockToast.success).not.toHaveBeenCalled();

      // Poll 2 at +3500ms: retry succeeded
      await jest.advanceTimersByTimeAsync(3500);
      await h.flushMicrotasks();
      expect(getProfileMock).toHaveBeenCalledTimes(4);
      expect(h.getStateSnapshot().platforms[0].rating).toBe(1750);
      expect(h.getStateSnapshot().syncBanner.variant).toBe('success');
      expect(h.mockToast.success).toHaveBeenCalledTimes(1);

      // No further polls after completion
      await jest.advanceTimersByTimeAsync(20000);
      expect(getProfileMock).toHaveBeenCalledTimes(4);
    });

    it('settles on partial-failure warning when polling completes with failed platforms', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });

      const getProfileMock = jest.fn()
        .mockResolvedValueOnce({
          data: {
            platforms: [
              { platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false },
              { platform: 'leetcode', handle: 'lc1', status: 'success', rating: 1700, maxRating: 1700, contests: [], stale: false },
            ],
            failedPlatforms: [],
            platformSyncStatus: {},
            refreshing: false,
          },
        })
        .mockResolvedValueOnce({
          data: {
            platforms: [
              { platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false },
              { platform: 'leetcode', handle: 'lc1', status: 'success', rating: 1700, maxRating: 1700, contests: [], stale: false },
            ],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'queued' }, leetcode: { status: 'queued' } },
            refreshing: true,
          },
        })
        .mockResolvedValueOnce({
          data: {
            platforms: [
              { platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1600, maxRating: 1600, contests: [], stale: false },
              { platform: 'leetcode', handle: 'lc1', status: 'success', rating: 1700, maxRating: 1700, contests: [], stale: false },
            ],
            failedPlatforms: [{ platform: 'leetcode', handle: 'lc1', error: 'LC 429' }],
            platformSyncStatus: { codeforces: { status: 'success' }, leetcode: { status: 'failed' } },
            refreshing: false,
          },
        });

      const h = mountDashboardWithTimers({
        getProfileImpl: getProfileMock,
        getLeaderboardImpl: jest.fn().mockResolvedValue({ data: { leaderboard: [] } }),
        syncMyRatingsImpl: jest.fn().mockResolvedValue({
          data: { queuedPlatforms: ['codeforces', 'leetcode'], newlyQueuedPlatforms: ['codeforces', 'leetcode'], alreadyRunningPlatforms: [] },
        }),
      });

      await h.flushMicrotasks();
      await h.findNode((n) => n.id === 'dashboard-sync-btn').onClick();
      await h.flushMicrotasks();

      await jest.advanceTimersByTimeAsync(2500);
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().syncBanner.variant).toBe('warning');
      expect(h.getStateSnapshot().syncBanner.title).toMatch(/partial failures/i);
      expect(h.mockToast.success).not.toHaveBeenCalled();
    });

    it('stops polling gracefully with timeout banner after max attempts when job stays active', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });

      const activePayload = {
        data: {
          platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1500, maxRating: 1500, contests: [], stale: false }],
          failedPlatforms: [],
          platformSyncStatus: { codeforces: { status: 'syncing' } },
          refreshing: true,
        },
      };

      const getProfileMock = jest.fn()
        .mockResolvedValueOnce({
          data: {
            platforms: activePayload.data.platforms,
            failedPlatforms: [],
            platformSyncStatus: {},
            refreshing: false,
          },
        })
        .mockResolvedValue(activePayload);

      const h = mountDashboardWithTimers({
        getProfileImpl: getProfileMock,
        getLeaderboardImpl: jest.fn().mockResolvedValue({ data: { leaderboard: [] } }),
        syncMyRatingsImpl: jest.fn().mockResolvedValue({
          data: { queuedPlatforms: ['codeforces'], newlyQueuedPlatforms: ['codeforces'], alreadyRunningPlatforms: [] },
        }),
      });

      await h.flushMicrotasks();
      await h.findNode((n) => n.id === 'dashboard-sync-btn').onClick();
      await h.flushMicrotasks();

      // Advance through all 4 poll delays: 2500 + 3500 + 4500 + 5000 = 15500 ms
      await jest.advanceTimersByTimeAsync(2500);
      await h.flushMicrotasks();
      await jest.advanceTimersByTimeAsync(3500);
      await h.flushMicrotasks();
      await jest.advanceTimersByTimeAsync(4500);
      await h.flushMicrotasks();
      await jest.advanceTimersByTimeAsync(5000);
      await h.flushMicrotasks();

      expect(getProfileMock).toHaveBeenCalledTimes(6); // initial + post-sync + 4 polls
      expect(h.getStateSnapshot().syncBanner.variant).toBe('info');
      expect(h.getStateSnapshot().syncBanner.title).toMatch(/still running/i);

      // No further polls after timeout
      await jest.advanceTimersByTimeAsync(30000);
      expect(getProfileMock).toHaveBeenCalledTimes(6);
    });

    it('preserves loaded statistics on refresh failure and clears pending timers cleanly on unmount', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });

      const getProfileMock = jest.fn()
        .mockResolvedValueOnce({
          data: {
            platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1850, maxRating: 1850, contests: [], stale: false }],
            failedPlatforms: [],
            platformSyncStatus: { codeforces: { status: 'syncing' } },
            refreshing: true,
          },
        })
        // First poll fails transiently
        .mockRejectedValueOnce({ status: 500, message: 'Gateway timeout' });

      const h = mountDashboardWithTimers({
        getProfileImpl: getProfileMock,
        getLeaderboardImpl: jest.fn().mockResolvedValue({ data: { leaderboard: [] } }),
      });

      await h.flushMicrotasks();
      expect(h.getStateSnapshot().platforms[0].rating).toBe(1850);

      // Initial mount saw refreshing: true -> scheduled poll at 2500ms; firing fails silently
      await jest.advanceTimersByTimeAsync(2500);
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().platforms[0].rating).toBe(1850); // Preserved!
      expect(h.getStateSnapshot().refreshError).toBe('Gateway timeout');

      // Now test unmount timer cancellation: remount with active sync and unmount before 2500ms
      const getProfileUnmountMock = jest.fn().mockResolvedValue({
        data: {
          platforms: [{ platform: 'codeforces', handle: 'cf1', status: 'success', rating: 1850, maxRating: 1850, contests: [], stale: false }],
          failedPlatforms: [],
          platformSyncStatus: { codeforces: { status: 'queued' } },
          refreshing: true,
        },
      });
      const h2 = mountDashboardWithTimers({
        getProfileImpl: getProfileUnmountMock,
        getLeaderboardImpl: jest.fn().mockResolvedValue({ data: { leaderboard: [] } }),
      });
      await h2.flushMicrotasks();
      expect(getProfileUnmountMock).toHaveBeenCalledTimes(1);

      h2.unmount();
      await jest.advanceTimersByTimeAsync(20000);
      expect(getProfileUnmountMock).toHaveBeenCalledTimes(1);
    });
  });
});
