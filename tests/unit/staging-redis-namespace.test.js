const { EventEmitter } = require('events');

jest.mock('../../src/config/redis', () => {
  const actualNs = jest.requireActual('../../src/utils/redisNamespace');
  const mockRedis = {
    status: 'ready',
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
    setex: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 0),
    eval: jest.fn(async () => 0),
    scan: jest.fn(async () => ['0', []]),
    keys: jest.fn(async () => []),
  };
  return {
    ...actualNs,
    getRedisConnection: jest.fn(() => mockRedis),
    createRedisConnection: jest.fn(() => null),
    createWorkerRedisConnection: jest.fn(() => null),
    isRedisAvailable: jest.fn(async () => false),
    closeRedisConnections: jest.fn(async () => {}),
    hasRecentAuthError: jest.fn(() => false),
    __mockRedis: mockRedis,
  };
});

const redisNamespace = require('../../src/utils/redisNamespace');
const redisConfig = require('../../src/config/redis');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const { RedisBackedRateLimitStore } = require('../../src/middleware/rateLimiter');
const distributedLock = require('../../src/utils/distributedLock');
const codeforcesService = require('../../src/services/codeforces.service');
const cronService = require('../../src/services/cron.service');
const dataSyncService = require('../../src/services/dataSync.service');
const SyncLog = require('../../src/models/SyncLog');

describe('Staging Redis Namespace Isolation (REDIS_KEY_PREFIX)', () => {
  const origEnv = { ...process.env };
  const mockRedis = redisConfig.__mockRedis;

  const resetMockRedis = () => {
    mockRedis.status = 'ready';
    mockRedis.get.mockReset().mockResolvedValue(null);
    mockRedis.set.mockReset().mockResolvedValue('OK');
    mockRedis.setex.mockReset().mockResolvedValue('OK');
    mockRedis.del.mockReset().mockResolvedValue(0);
    mockRedis.eval.mockReset().mockResolvedValue(0);
    mockRedis.scan.mockReset().mockResolvedValue(['0', []]);
    mockRedis.keys.mockReset().mockResolvedValue([]);
    redisConfig.getRedisConnection.mockReturnValue(mockRedis);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    resetMockRedis();
    distributedLock.clearLocalLocks();
  });

  afterEach(() => {
    jest.dontMock('bullmq');
    jest.dontMock('../../src/config/redis');
    process.env = { ...origEnv };
    distributedLock.clearLocalLocks();
    jest.restoreAllMocks();
  });

  describe('1. Namespace helper normalization & double-prefix prevention', () => {
    test('preserves empty prefix when REDIS_KEY_PREFIX is unset or blank (production backward compatibility)', () => {
      delete process.env.REDIS_KEY_PREFIX;
      expect(redisNamespace.getRedisKeyPrefix()).toBe('');
      expect(redisNamespace.prefixRedisKey('cache:user:u1:/api/stats')).toBe('cache:user:u1:/api/stats');
      expect(redisNamespace.prefixRedisPattern('cache:user:u1:*')).toBe('cache:user:u1:*');
      expect(redisNamespace.getBullMQPrefix()).toBe('bull');
      expect(redisNamespace.buildScopedJobId('recurring-contest-sync')).toBe('recurring-contest-sync');
      expect(redisNamespace.isKeyInNamespace('cache:user:u1:/api/stats')).toBe(true);

      process.env.REDIS_KEY_PREFIX = '   ';
      expect(redisNamespace.getRedisKeyPrefix()).toBe('');
      expect(redisNamespace.getBullMQPrefix()).toBe('bull');
    });

    test('normalizes staging prefix with or without trailing colons and prevents double-prefixing', () => {
      expect(redisNamespace.normalizeRedisKeyPrefix('cca:staging')).toBe('cca:staging:');
      expect(redisNamespace.normalizeRedisKeyPrefix('cca:staging:')).toBe('cca:staging:');
      expect(redisNamespace.normalizeRedisKeyPrefix('cca:staging:::')).toBe('cca:staging:');

      process.env.REDIS_KEY_PREFIX = 'cca:staging:';
      expect(redisNamespace.prefixRedisKey('lock:cron:contest_sync')).toBe('cca:staging:lock:cron:contest_sync');
      expect(redisNamespace.prefixRedisKey('cca:staging:lock:cron:contest_sync')).toBe(
        'cca:staging:lock:cron:contest_sync'
      );

      expect(redisNamespace.prefixRedisPattern('cache:user:u1:*')).toBe('cca:staging:cache:user:u1:*');
      expect(redisNamespace.prefixRedisPattern('cca:staging:cache:user:u1:*')).toBe(
        'cca:staging:cache:user:u1:*'
      );

      expect(redisNamespace.getBullMQPrefix()).toBe('cca:staging:bull');
      expect(redisNamespace.buildScopedJobId('user1-codeforces')).toBe('cca-staging-user1-codeforces');
      expect(redisNamespace.buildScopedJobId('cca-staging-user1-codeforces')).toBe(
        'cca-staging-user1-codeforces'
      );
      expect(redisNamespace.buildScopedJobId('user1-codeforces')).not.toContain(':');

      expect(redisNamespace.isKeyInNamespace('cca:staging:cache:x')).toBe(true);
      expect(redisNamespace.isKeyInNamespace('cache:x')).toBe(false);
    });
  });

  describe('2. Direct Redis keys, Lua scripts, Rate Limiter, Distributed Lock & Codeforces', () => {
    test('rateLimiter passes unprefixed key in prod and prefixed key in staging to Lua scripts and del', async () => {
      const store = new RedisBackedRateLimitStore('rl:auth-login');
      store.init({ windowMs: 60000 });
      mockRedis.eval.mockResolvedValue([1, 60000]);

      delete process.env.REDIS_KEY_PREFIX;
      await store.increment('10.0.0.1');
      await store.decrement('10.0.0.1');
      await store.resetKey('10.0.0.1');

      expect(mockRedis.eval).toHaveBeenNthCalledWith(1, expect.stringContaining('INCR'), 1, 'rl:auth-login:10.0.0.1', '60000');
      expect(mockRedis.eval).toHaveBeenNthCalledWith(2, expect.stringContaining('DECR'), 1, 'rl:auth-login:10.0.0.1');
      expect(mockRedis.del).toHaveBeenCalledWith('rl:auth-login:10.0.0.1');

      mockRedis.eval.mockClear();
      mockRedis.del.mockClear();

      process.env.REDIS_KEY_PREFIX = 'cca:staging:';
      await store.increment('10.0.0.1');
      await store.decrement('10.0.0.1');
      await store.resetKey('10.0.0.1');

      expect(mockRedis.eval).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('INCR'),
        1,
        'cca:staging:rl:auth-login:10.0.0.1',
        '60000'
      );
      expect(mockRedis.eval).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('DECR'),
        1,
        'cca:staging:rl:auth-login:10.0.0.1'
      );
      expect(mockRedis.del).toHaveBeenCalledWith('cca:staging:rl:auth-login:10.0.0.1');
    });

    test('distributedLock and cron lock use prefixed SET NX PX and Lua KEYS[1] without double-prefixing', async () => {
      process.env.REDIS_KEY_PREFIX = 'cca:staging:';
      mockRedis.eval.mockResolvedValue(1);

      const lock = await distributedLock.acquireLock('lock:cron:contest_sync', 5000);
      expect(lock.acquired).toBe(true);
      expect(lock.key).toBe('cca:staging:lock:cron:contest_sync');
      expect(mockRedis.set).toHaveBeenCalledWith(
        'cca:staging:lock:cron:contest_sync',
        lock.token,
        'PX',
        5000,
        'NX'
      );

      // Releasing via returned scoped key or raw key uses single cca:staging: prefix
      await distributedLock.extendLock(lock.key, lock.token, 10000, 'redis');
      await distributedLock.releaseLock('lock:cron:contest_sync', lock.token, 'redis');

      expect(mockRedis.eval).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('PEXPIRE'),
        1,
        'cca:staging:lock:cron:contest_sync',
        lock.token,
        '10000'
      );
      expect(mockRedis.eval).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('DEL'),
        1,
        'cca:staging:lock:cron:contest_sync',
        lock.token
      );

      // CronService acquires lock under cca:staging:lock:cron:contest_sync
      mockRedis.set.mockClear();
      jest.spyOn(dataSyncService, 'syncCodeforcesContests').mockResolvedValue({ synced: 1 });
      jest.spyOn(dataSyncService, 'syncLeetCodeContests').mockResolvedValue({ synced: 1 });
      jest.spyOn(dataSyncService, 'syncCodeChefContests').mockResolvedValue({ synced: 1 });
      jest.spyOn(SyncLog, 'create').mockResolvedValue({});

      await cronService.syncContests({ source: 'manual' });
      expect(mockRedis.set).toHaveBeenCalledWith(
        'cca:staging:lock:cron:contest_sync',
        expect.any(String),
        'PX',
        expect.any(Number),
        'NX'
      );
    });

    test('codeforcesService namespaces pacing Lua KEYS[1] and contest list cache get/setex', async () => {
      process.env.REDIS_KEY_PREFIX = 'cca:staging:';
      codeforcesService._contestListCache = null;
      codeforcesService.minRequestInterval = 50;
      jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: [{ id: 2050, name: 'CF Round', type: 'CF', phase: 'BEFORE', startTimeSeconds: 1800000000, durationSeconds: 7200 }],
        },
      });

      await codeforcesService.getContestList(false, { forceRefresh: true });

      expect(mockRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('SET', KEYS[1]"),
        1,
        'cca:staging:ratelimit:codeforces:next_at',
        expect.any(String),
        expect.any(String),
        expect.any(String)
      );
      expect(mockRedis.setex).toHaveBeenCalledWith(
        'cca:staging:cache:codeforces:contest_list',
        expect.any(Number),
        expect.any(String)
      );

      codeforcesService._contestListCache = null;
      await codeforcesService.getContestList(false);
      expect(mockRedis.get).toHaveBeenCalledWith('cca:staging:cache:codeforces:contest_list');
    });
  });

  describe('3. Cache read/write/invalidation & SCAN/KEYS safety against deleting production keys', () => {
    const runCacheMiddleware = async (req, body = { ok: true }) => {
      const mw = cacheMiddleware(120);
      const res = {
        statusCode: 200,
        status: jest.fn(function statusFn(code) {
          this.statusCode = code;
          return this;
        }),
        json: jest.fn((payload) => payload),
      };
      const next = jest.fn(() => {
        res.json(body);
      });
      await mw(req, res, next);
      return { res, next };
    };

    test('isolates cache read/write keys under cca:staging: and never deletes unprefixed production keys during SCAN or KEYS invalidation', async () => {
      process.env.REDIS_KEY_PREFIX = 'cca:staging:';

      await runCacheMiddleware(
        { method: 'GET', originalUrl: '/api/stats/summary?v=1', user: { id: 'u42' } },
        { rating: 1900 }
      );

      expect(mockRedis.get).toHaveBeenCalledWith('cca:staging:cache:user:u42:/api/stats/summary?v=1');
      expect(mockRedis.setex).toHaveBeenCalledWith(
        'cca:staging:cache:user:u42:/api/stats/summary?v=1',
        120,
        JSON.stringify({ rating: 1900 })
      );

      // Simulate SCAN returning BOTH a leaked production key and a staging key
      mockRedis.scan
        .mockReset()
        .mockResolvedValueOnce([
          '0',
          ['cache:user:u42:/api/stats/summary?v=1', 'cca:staging:cache:user:u42:/api/stats/summary?v=1'],
        ]);
      mockRedis.del.mockClear();

      await cacheMiddleware.clearUserCache('u42');
      expect(mockRedis.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'cca:staging:cache:user:u42:*',
        'COUNT',
        200
      );
      expect(mockRedis.del).toHaveBeenCalledTimes(1);
      expect(mockRedis.del).toHaveBeenCalledWith('cca:staging:cache:user:u42:/api/stats/summary?v=1');

      // Also verify legacy KEYS fallback safety filter when scan is absent
      const origScan = mockRedis.scan;
      delete mockRedis.scan;
      try {
        mockRedis.keys
          .mockResolvedValueOnce(['cache:public:/api/contests', 'cca:staging:cache:public:/api/contests'])
          .mockResolvedValueOnce(['cache:user:u1:/api/contests', 'cca:staging:cache:user:u1:/api/contests']);
        mockRedis.del.mockClear();

        await cacheMiddleware.clearContestCache();
        expect(mockRedis.keys).toHaveBeenNthCalledWith(1, 'cca:staging:cache:public:/api/contests*');
        expect(mockRedis.keys).toHaveBeenNthCalledWith(2, 'cca:staging:cache:user:*:/api/contests*');
        expect(mockRedis.del).toHaveBeenNthCalledWith(1, 'cca:staging:cache:public:/api/contests');
        expect(mockRedis.del).toHaveBeenNthCalledWith(2, 'cca:staging:cache:user:u1:/api/contests');
      } finally {
        mockRedis.scan = origScan;
      }
    });
  });

  describe('4. BullMQ Queue/Worker prefix, repeatable isolation, recurring cron skip, lifecycle & DB safeguard', () => {
    const setupIsolatedBullMocks = () => {
      const createdQueues = [];
      const createdWorkers = [];
      const addedJobs = [];
      const fakeConn = new EventEmitter();
      fakeConn.status = 'ready';
      fakeConn.options = { maxRetriesPerRequest: null };
      fakeConn.quit = jest.fn(async () => {
        fakeConn.status = 'end';
        fakeConn.emit('end');
        return 'OK';
      });
      fakeConn.disconnect = jest.fn(() => {
        fakeConn.status = 'end';
        fakeConn.emit('end');
      });

      jest.doMock('bullmq', () => {
        class FakeQueue {
          constructor(name, opts) {
            this.name = name;
            this.opts = opts;
            this.add = jest.fn(async (jobName, data, jobOpts = {}) => {
              addedJobs.push({ queueName: name, prefix: opts.prefix, jobName, data, jobOpts });
              return { id: jobOpts.jobId || 'auto-id', name: jobName, data, opts: jobOpts };
            });
            this.getJob = jest.fn(async () => null);
            this.close = jest.fn(async () => {});
            createdQueues.push(this);
          }
        }
        class FakeWorker extends EventEmitter {
          constructor(name, processor, opts) {
            super();
            this.name = name;
            this.processor = processor;
            this.opts = opts;
            this.close = jest.fn(async () => {});
            createdWorkers.push(this);
          }
        }
        class FakeUnrecoverableError extends Error {}
        return { Queue: FakeQueue, Worker: FakeWorker, UnrecoverableError: FakeUnrecoverableError };
      });

      jest.doMock('../../src/config/redis', () => {
        const actualNs = jest.requireActual('../../src/utils/redisNamespace');
        return {
          ...actualNs,
          isRedisAvailable: jest.fn(async () => true),
          getRedisConnection: jest.fn(() => ({ ...fakeConn, options: { maxRetriesPerRequest: 3 } })),
          createRedisConnection: jest.fn(() => fakeConn),
          createWorkerRedisConnection: jest.fn(() => fakeConn),
          closeRedisConnections: jest.fn(async () => {}),
          hasRecentAuthError: jest.fn(() => false),
        };
      });

      return { createdQueues, createdWorkers, addedJobs };
    };

    test('Queue and Worker use matching cca:staging:bull prefix, no ioredis keyPrefix, isolated repeatable jobIds, and skip auto recurring by default', async () => {
      jest.resetModules();
      process.env.REDIS_KEY_PREFIX = 'cca:staging:';
      delete process.env.ENABLE_RECURRING_JOBS;

      const { createdQueues, createdWorkers, addedJobs } = setupIsolatedBullMocks();
      const queues = require('../../src/jobs/queues');
      const workers = require('../../src/jobs/workers');
      const jobSystem = require('../../src/jobs/index');
      const cron = require('node-cron');
      const { initCronJobs, stopCronJobs } = require('../../src/cron/sync.cron');

      const cronScheduleSpy = jest.spyOn(cron, 'schedule');
      expect(initCronJobs()).toBeNull();
      expect(cronScheduleSpy).not.toHaveBeenCalled();

      // Default staging startup initializes workers/queues cleanly without auto-scheduling 6h/12h recurring jobs
      const ok = await jobSystem.initJobSystem({ disableRecovery: true });
      expect(ok).toBe(true);
      expect(queues.areWorkersActive()).toBe(true);
      expect(workers.hasActiveWorkers()).toBe(true);
      expect(createdQueues).toHaveLength(5);
      expect(createdWorkers).toHaveLength(5);

      for (const q of createdQueues) {
        expect(q.opts.prefix).toBe('cca:staging:bull');
        expect(q.opts.connection.options.keyPrefix).toBeUndefined();
      }
      for (const w of createdWorkers) {
        expect(w.opts.prefix).toBe('cca:staging:bull');
        expect(w.opts.connection.options.keyPrefix).toBeUndefined();
        expect(w.opts.connection.options.maxRetriesPerRequest).toBeNull();
      }

      // Auto-recurring skipped unless explicitly scheduled
      expect(addedJobs).toHaveLength(0);

      // When scheduleRecurringJobs IS called explicitly, repeat jobIds are scoped and colon-free
      await queues.scheduleRecurringJobs();
      expect(addedJobs).toHaveLength(2);
      expect(addedJobs[0]).toMatchObject({
        queueName: 'sync-contests',
        prefix: 'cca:staging:bull',
        jobOpts: expect.objectContaining({
          jobId: 'cca-staging-recurring-contest-sync',
        }),
      });
      expect(addedJobs[1]).toMatchObject({
        queueName: 'sync-all-users',
        prefix: 'cca:staging:bull',
        jobOpts: expect.objectContaining({
          jobId: 'cca-staging-recurring-all-users-sync',
        }),
      });

      await jobSystem.shutdownJobSystem();
      expect(jobSystem.isJobSystemActive()).toBe(false);
      stopCronJobs();
    });

    test('real createRedisConnection never attaches ioredis keyPrefix and rejects staging prefix against primary DB in production', async () => {
      jest.resetModules();
      const { RedisConnection } = require('bullmq/dist/cjs/classes/redis-connection');
      const realRedisConfig = jest.requireActual('../../src/config/redis');
      process.env.REDIS_KEY_PREFIX = 'cca:staging:';

      const sharedConn = realRedisConfig.createRedisConnection('shared', { lazyConnect: true });
      const workerConn = realRedisConfig.createWorkerRedisConnection('worker-cf', {
        lazyConnect: true,
        keyPrefix: 'forbidden:',
      });

      expect(sharedConn.options.keyPrefix || '').toBe('');
      expect(workerConn.options.keyPrefix || '').toBe('');
      const bullConn = new RedisConnection(workerConn, {
        blocking: true,
        skipVersionCheck: true,
        skipWaitingForReady: true,
      });
      await bullConn.close(true);
      await realRedisConfig.closeRedisConnections();
      expect(realRedisConfig.getTrackedConnectionCount()).toBe(0);

      // Staging MongoDB safety check in src/config/index.js
      expect(() => {
        jest.isolateModules(() => {
          jest.doMock('dotenv', () => ({ config: jest.fn() }));
          process.env = {
            NODE_ENV: 'production',
            MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/coding-contest-analytics',
            JWT_SECRET: 'super_strong_beta_jwt_secret_value',
            REDIS_URL: 'rediss://default:token@cache.example.io:6379',
            REDIS_KEY_PREFIX: 'cca:staging:',
            CORS_ORIGINS: 'https://staging.example.com',
            FRONTEND_URL: 'https://staging.example.com',
            BREVO_API_KEY: 'xkeysib-placeholder-test-value',
            EMAIL_FROM: 'noreply@example.com',
          };
          require('../../src/config');
        });
      }).toThrow(/coding-contest-analytics-staging/);

      expect(() => {
        jest.isolateModules(() => {
          jest.doMock('dotenv', () => ({ config: jest.fn() }));
          process.env = {
            NODE_ENV: 'production',
            MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/coding-contest-analytics-staging',
            JWT_SECRET: 'super_strong_beta_jwt_secret_value',
            REDIS_URL: 'rediss://default:token@cache.example.io:6379',
            REDIS_KEY_PREFIX: 'cca:staging:',
            CORS_ORIGINS: 'https://staging.example.com',
            FRONTEND_URL: 'https://staging.example.com',
            BREVO_API_KEY: 'xkeysib-placeholder-test-value',
            EMAIL_FROM: 'noreply@example.com',
          };
          const cfg = require('../../src/config');
          expect(cfg.redisKeyPrefix).toBe('cca:staging:');
          expect(cfg.enableRecurringJobs).toBe(false);
        });
      }).not.toThrow();
    });
  });
});
