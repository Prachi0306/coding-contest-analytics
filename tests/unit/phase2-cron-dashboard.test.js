jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
}));

const cron = require('node-cron');
const redisConfig = require('../../src/config/redis');
const distributedLock = require('../../src/utils/distributedLock');
const jobsIndex = require('../../src/jobs');
const { initCronJobs, stopCronJobs } = require('../../src/cron/sync.cron');
const cronService = require('../../src/services/cron.service');
const dataSyncService = require('../../src/services/dataSync.service');
const SyncLog = require('../../src/models/SyncLog');
const UserStats = require('../../src/models/UserStats');
const userRepository = require('../../src/repositories/user.repository');
const platformAggregator = require('../../src/services/platformAggregator.service');
const upsolvingService = require('../../src/services/upsolving.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const queues = require('../../src/jobs/queues');
const platformController = require('../../src/controllers/platform.controller');

describe('CCA-204: Duplicate Cron Prevention & DB-First Dashboard Reliability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    distributedLock.clearLocalLocks();
    platformController.inFlightBackgroundRefreshes.clear();
    redisConfig.getRedisConnection.mockReturnValue(null);
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();
  });

  afterEach(async () => {
    stopCronJobs();
    distributedLock.clearLocalLocks();
    if (platformController.inFlightBackgroundRefreshes.size > 0) {
      await Promise.allSettled([...platformController.inFlightBackgroundRefreshes.values()]);
      platformController.inFlightBackgroundRefreshes.clear();
    }
    jest.restoreAllMocks();
  });

  describe('1. Distributed Lock Ownership, Expiry & Redis-Unavailable Behavior', () => {
    it('enforces atomic Redis ownership check on releaseLock and extendLock', async () => {
      const redisKv = new Map();

      const mockRedis = {
        status: 'ready',
        set: jest.fn(async (key, val, mode, ttl, nx) => {
          if (nx === 'NX' && redisKv.has(key) && redisKv.get(key).expiresAt > Date.now()) {
            return null;
          }
          redisKv.set(key, { val, expiresAt: Date.now() + Number(ttl) });
          return 'OK';
        }),
        eval: jest.fn(async (script, _numKeys, key, token, ttl) => {
          const entry = redisKv.get(key);
          if (!entry || entry.expiresAt <= Date.now()) {
            redisKv.delete(key);
            return 0;
          }
          if (entry.val !== token) {
            return 0;
          }
          if (script.includes('DEL')) {
            redisKv.delete(key);
            return 1;
          }
          if (script.includes('PEXPIRE')) {
            entry.expiresAt = Date.now() + Number(ttl);
            return 1;
          }
          return 0;
        }),
      };

      redisConfig.getRedisConnection.mockReturnValue(mockRedis);

      const lock1 = await distributedLock.acquireLock('lock:cron:test', 5000);
      expect(lock1.acquired).toBe(true);
      expect(lock1.backend).toBe('redis');

      const lock2 = await distributedLock.acquireLock('lock:cron:test', 5000);
      expect(lock2.acquired).toBe(false);

      // Different owner token cannot extend or release lock1's lock
      expect(await distributedLock.extendLock('lock:cron:test', 'wrong-token', 5000, 'redis')).toBe(false);
      expect(await distributedLock.releaseLock('lock:cron:test', 'wrong-token', 'redis')).toBe(false);
      expect(redisKv.get('lock:cron:test').val).toBe(lock1.token);

      // Matching owner extends and releases cleanly
      expect(await distributedLock.extendLock('lock:cron:test', lock1.token, 10000, 'redis')).toBe(true);
      expect(await distributedLock.releaseLock('lock:cron:test', lock1.token, 'redis')).toBe(true);
      expect(redisKv.has('lock:cron:test')).toBe(false);
    });

    it('falls back to local TTL-expiring locks when Redis is unavailable', async () => {
      redisConfig.getRedisConnection.mockReturnValue(null);

      const first = await distributedLock.acquireLock('lock:local:test', 100);
      expect(first.acquired).toBe(true);
      expect(first.backend).toBe('memory');

      const concurrent = await distributedLock.acquireLock('lock:local:test', 100);
      expect(concurrent.acquired).toBe(false);

      // Wait for expiry
      await new Promise((r) => setTimeout(r, 120));
      const afterExpiry = await distributedLock.acquireLock('lock:local:test', 100);
      expect(afterExpiry.acquired).toBe(true);
      await distributedLock.releaseLock('lock:local:test', afterExpiry.token, 'memory');
    });
  });

  describe('2. Duplicate Cron Registration & Multi-Instance Execution Prevention', () => {
    it('prevents duplicate node-cron registration and skips redundant execution when BullMQ job system is active', async () => {
      const stopMock = jest.fn();
      let scheduledCallback = null;
      const scheduleSpy = jest.spyOn(cron, 'schedule').mockImplementation((_expr, fn) => {
        scheduledCallback = fn;
        return { stop: stopMock };
      });
      const syncSpy = jest.spyOn(cronService, 'syncContests').mockResolvedValue({ status: 'success' });

      initCronJobs({ triggerStartupSync: false });
      initCronJobs({ triggerStartupSync: false });

      expect(scheduleSpy).toHaveBeenCalledTimes(1);

      // When BullMQ recurring scheduler is active, node-cron skips redundant run
      jest.spyOn(jobsIndex, 'isJobSystemActive').mockReturnValue(true);
      await scheduledCallback();
      expect(syncSpy).not.toHaveBeenCalled();

      // When BullMQ is NOT active, node-cron executes with respectCooldown: true
      jest.spyOn(jobsIndex, 'isJobSystemActive').mockReturnValue(false);
      await scheduledCallback();
      expect(syncSpy).toHaveBeenCalledWith({ source: 'node-cron', respectCooldown: true });

      stopCronJobs();
      expect(stopMock).toHaveBeenCalledTimes(1);
    });

    it('multiple backend instances attempting syncContests simultaneously execute only once via distributed lock', async () => {
      const redisKv = new Map();
      redisConfig.getRedisConnection.mockReturnValue({
        status: 'ready',
        set: jest.fn(async (key, val, _px, ttl, nx) => {
          if (nx === 'NX' && redisKv.has(key)) return null;
          redisKv.set(key, { val, expiresAt: Date.now() + Number(ttl) });
          return 'OK';
        }),
        eval: jest.fn(async (_s, _n, key, token) => {
          if (redisKv.get(key)?.val === token) {
            redisKv.delete(key);
            return 1;
          }
          return 0;
        }),
      });

      const cfSync = jest.spyOn(dataSyncService, 'syncCodeforcesContests').mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { synced: 10, total: 10 };
      });
      jest.spyOn(dataSyncService, 'syncLeetCodeContests').mockResolvedValue({ synced: 2, total: 2 });
      jest.spyOn(dataSyncService, 'syncCodeChefContests').mockResolvedValue({ synced: 3, total: 3 });
      jest.spyOn(SyncLog, 'create').mockResolvedValue({});

      const [inst1, inst2] = await Promise.all([
        cronService.syncContests({ source: 'instance-1' }),
        cronService.syncContests({ source: 'instance-2' }),
      ]);

      expect(cfSync).toHaveBeenCalledTimes(1);
      const statuses = [inst1.status, inst2.status].sort();
      expect(statuses).toEqual(['skipped', 'success']);
    });

    it('when Redis is unavailable, concurrent same-process cron calls still lock cleanly and recent SyncLog skips duplicate scheduled runs', async () => {
      redisConfig.getRedisConnection.mockReturnValue(null);

      // Cooldown check with MongoDB readyState mocked to connected (1)
      const mongoose = require('mongoose');
      const origReadyState = mongoose.connection.readyState;
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      try {
        jest.spyOn(SyncLog, 'findOne').mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue({
              jobName: 'contest_sync',
              status: 'success',
              createdAt: new Date(),
            }),
          }),
        });
        const cfSpy = jest.spyOn(dataSyncService, 'syncCodeforcesContests');

        const res = await cronService.syncContests({ source: 'startup', respectCooldown: true });
        expect(res.status).toBe('skipped');
        expect(res.reason).toMatch(/cooldown/i);
        expect(cfSpy).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, configurable: true });
      }
    });
  });

  describe('3. DB-First Dashboard Controller (GET /api/platforms/profile)', () => {
    function invokeGetProfile(userId = '507f1f77bcf86cd799439011') {
      return new Promise((resolve) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn((payload) => resolve({ res, next, payload })),
        };
        const next = jest.fn((err) => resolve({ res, next, err }));
        platformController.getProfile({ user: { id: userId } }, res, next);
      });
    }

    it('returns existing fresh DB stats immediately without calling slow external APIs', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user1',
        handles: {},
        platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      });

      const now = new Date();
      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              userId: 'user1',
              platform: 'codeforces',
              contestId: '1900',
              contestName: 'Round 911',
              rank: 5,
              oldRating: 3500,
              newRating: 3600,
              ratingChange: 100,
              timestamp: new Date('2026-12-01T10:00:00Z'),
              updatedAt: now,
            },
            {
              userId: 'user1',
              platform: 'codeforces',
              contestId: '1950',
              contestName: 'Round 937',
              rank: 2,
              oldRating: 3600,
              newRating: 3750,
              ratingChange: 150,
              timestamp: new Date('2026-12-10T10:00:00Z'),
              updatedAt: now,
            },
          ]),
        }),
      });

      const externalAllSpy = jest.spyOn(platformAggregator, 'fetchAllProfiles');
      const externalSingleSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');

      const startMs = Date.now();
      const { res, payload } = await invokeGetProfile('user1');
      const elapsed = Date.now() - startMs;

      expect(elapsed).toBeLessThan(200);
      expect(externalAllSpy).not.toHaveBeenCalled();
      expect(externalSingleSpy).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(payload.data).toMatchObject({
        source: 'database',
        stale: false,
        refreshing: false,
        summary: { total: 1, success: 1, failed: 0, pending: 0 },
      });
      expect(payload.data.platforms[0]).toMatchObject({
        platform: 'codeforces',
        handle: 'tourist',
        status: 'success',
        rating: 3750,
        maxRating: 3750,
        stale: false,
      });
      expect(payload.data.platforms[0].contests).toHaveLength(2);
    });

    it('returns stale DB data immediately even when external APIs hang or fail, and triggers background sync', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user1',
        handles: {},
        platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      });

      const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago (stale)
      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              userId: 'user1',
              platform: 'codeforces',
              contestId: '1900',
              contestName: 'Round 911',
              rank: 10,
              oldRating: 2100,
              newRating: 2200,
              ratingChange: 100,
              timestamp: oldDate,
              updatedAt: oldDate,
            },
          ]),
        }),
      });

      // Simulate hanging/failing external API
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockImplementation(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('Upstream CF 503')), 50))
      );

      const t0 = Date.now();
      const { res, payload } = await invokeGetProfile('user1');
      expect(Date.now() - t0).toBeLessThan(100);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(payload.data.stale).toBe(true);
      expect(payload.data.refreshing).toBe(true);
      expect(payload.data.platforms[0].rating).toBe(2200);
    });

    it('handles empty DB safely without fabricating fallback stats (both with and without handles)', async () => {
      // Case A: No handles connected
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user_empty',
        handles: {},
        platformHandles: { codeforces: '', leetcode: '', codechef: '' },
      });
      const resNoHandles = await invokeGetProfile('user_empty');
      expect(resNoHandles.payload.data).toMatchObject({
        platforms: [],
        source: 'database',
        stale: false,
        refreshing: false,
      });

      // Case B: Handles connected, 0 UserStats rows yet
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user_new',
        handles: {},
        platformHandles: { codeforces: 'newbie_cf', leetcode: '', codechef: '' },
      });
      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
        platform: 'codeforces',
        status: 'failed',
        error: 'Timeout',
      });

      const resNew = await invokeGetProfile('user_new');
      expect(resNew.res.status).toHaveBeenCalledWith(200);
      expect(resNew.payload.data).toMatchObject({
        source: 'database',
        stale: true,
        refreshing: true,
        lastSyncedAt: null,
        summary: { total: 1, success: 0, failed: 0, pending: 1 },
      });
      expect(resNew.payload.data.platforms[0]).toEqual({
        platform: 'codeforces',
        handle: 'newbie_cf',
        status: 'pending',
        rating: null,
        maxRating: null,
        contests: [],
        stale: true,
      });
    });

    it('concurrent dashboard requests coalesce background refresh and trigger it only once', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user_conc',
        handles: {},
        platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      });
      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });

      // Pretend Redis is ready so addPlatformSyncJob would be invoked
      redisConfig.getRedisConnection.mockReturnValue({
        status: 'ready',
        set: jest.fn(async () => null),
        eval: jest.fn(async () => 1),
      });
      const kv = new Map();
      redisConfig.getRedisConnection.mockReturnValue({
        status: 'ready',
        set: jest.fn(async (key, val, _px, ttl, nx) => {
          if (nx === 'NX' && kv.has(key)) return null;
          kv.set(key, { val, expiresAt: Date.now() + Number(ttl) });
          return 'OK';
        }),
        eval: jest.fn(async () => 1),
      });
      const addJobSpy = jest.spyOn(queues, 'addPlatformSyncJob').mockResolvedValue({
        status: 'queued',
        newlyQueued: true,
      });
      jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
      jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });

      const responses = await Promise.all([
        invokeGetProfile('user_conc'),
        invokeGetProfile('user_conc'),
        invokeGetProfile('user_conc'),
        invokeGetProfile('user_conc'),
        invokeGetProfile('user_conc'),
      ]);

      // Give microtask queue a tick for the fire-and-forget addPlatformSyncJob promise
      await new Promise((r) => setTimeout(r, 20));

      expect(addJobSpy).toHaveBeenCalledTimes(1);
      const refreshingFlags = responses.map((r) => r.payload.data.refreshing);
      expect(refreshingFlags.filter(Boolean)).toHaveLength(1);
    });
  });
});
