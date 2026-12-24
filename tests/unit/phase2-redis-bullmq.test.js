const EventEmitter = require('events');

const makeFakeRedisClient = () => {
  const ee = new EventEmitter();
  ee.status = 'ready';
  ee.options = { maxRetriesPerRequest: 3 };
  ee.quit = jest.fn(async () => {
    ee.status = 'end';
    ee.emit('end');
    return 'OK';
  });
  ee.disconnect = jest.fn(() => {
    ee.status = 'end';
    ee.emit('end');
  });
  return ee;
};

describe('CCA-205: Redis & BullMQ reliability', () => {
  afterEach(() => {
    jest.dontMock('bullmq');
    jest.dontMock('../../src/config/redis');
    jest.dontMock('../../src/jobs/queues');
    jest.dontMock('../../src/jobs/workers');
    jest.resetModules();
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('1. Redis role separation, BullMQ blocking check, and retry strategy', () => {
    test('shared client keeps maxRetriesPerRequest=3 while worker connections use null and pass BullMQ RedisConnection check', async () => {
      jest.resetModules();
      const { RedisConnection } = require('bullmq/dist/cjs/classes/redis-connection');
      const redisConfig = require('../../src/config/redis');

      const sharedConn = redisConfig.createRedisConnection('shared', { lazyConnect: true });
      const workerConn = redisConfig.createWorkerRedisConnection('worker-codeforces', { lazyConnect: true });
      const autoWorkerConn = redisConfig.createRedisConnection('worker-contests', { lazyConnect: true });

      expect(sharedConn.options.maxRetriesPerRequest).toBe(3);
      expect(sharedConn.options.enableReadyCheck).toBe(true);
      expect(workerConn.options.maxRetriesPerRequest).toBeNull();
      expect(workerConn.options.enableReadyCheck).toBe(true);
      expect(autoWorkerConn.options.maxRetriesPerRequest).toBeNull();
      expect(redisConfig.getTrackedConnectionCount()).toBe(3);

      expect(
        () => new RedisConnection(sharedConn, {
          blocking: true,
          skipVersionCheck: true,
          skipWaitingForReady: true,
        })
      ).toThrow('BullMQ: Your redis options maxRetriesPerRequest must be null.');

      let bullWorkerConn1;
      let bullWorkerConn2;
      expect(() => {
        bullWorkerConn1 = new RedisConnection(workerConn, {
          blocking: true,
          skipVersionCheck: true,
          skipWaitingForReady: true,
        });
        bullWorkerConn2 = new RedisConnection(autoWorkerConn, {
          blocking: true,
          skipVersionCheck: true,
          skipWaitingForReady: true,
        });
      }).not.toThrow();

      await bullWorkerConn1.close(true);
      await bullWorkerConn2.close(true);
      await redisConfig.closeRedisConnections();
      expect(redisConfig.getTrackedConnectionCount()).toBe(0);
    });

    test('defaultRetryStrategy stays active past attempt 5 and caps delay at 15000ms', () => {
      jest.resetModules();
      const { defaultRetryStrategy } = require('../../src/config/redis');
      const strategy = defaultRetryStrategy('worker-test');

      expect(strategy(1)).toBe(1000);
      expect(strategy(5)).toBe(5000);
      expect(strategy(6)).toBe(6000);
      expect(strategy(15)).toBe(15000);
      expect(strategy(50)).toBe(15000);
      expect(strategy(200)).toBe(15000);
    });

    test('defaultRetryStrategy backs off and stops after repeated auth failures without dropping transient retries', () => {
      jest.resetModules();
      const { defaultRetryStrategy, isRedisAuthError } = require('../../src/config/redis');

      const authState = { authFailed: true };
      const authStrategy = defaultRetryStrategy('shared', authState);
      expect(authStrategy(1)).toBe(30000);
      expect(authStrategy(2)).toBe(60000);
      expect(authStrategy(3)).toBeNull();

      expect(isRedisAuthError(new Error('WRONGPASS invalid username-password pair'))).toBe(true);
      expect(isRedisAuthError(new Error('NOAUTH Authentication required.'))).toBe(true);
      expect(isRedisAuthError(new Error('connect ECONNREFUSED 127.0.0.1:6379'))).toBe(false);
    });

    test('invalid credentials trigger neither ready event nor rapid retry loop', async () => {
      const net = require('net');
      let connectionCount = 0;
      const server = net.createServer((socket) => {
        connectionCount += 1;
        socket.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          if (/AUTH/i.test(text)) {
            socket.write('-WRONGPASS invalid username-password pair\r\n');
          } else {
            socket.write('-NOAUTH Authentication required.\r\n');
          }
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const prevRedisUrl = process.env.REDIS_URL;
      process.env.REDIS_URL = `redis://default:supersecret_do_not_log@127.0.0.1:${port}`;

      try {
        jest.resetModules();
        const logger = require('../../src/utils/logger');
        const infoSpy = jest.spyOn(logger, 'info');
        const errSpy = jest.spyOn(logger, 'error');
        const redisConfig = require('../../src/config/redis');
        const jobSystem = require('../../src/jobs/index');

        const ok = await jobSystem.initJobSystem({ recoveryDelayMs: 30, authRecoveryDelayMs: 5000 });
        expect(ok).toBe(false);
        expect(jobSystem.isJobSystemActive()).toBe(false);
        expect(redisConfig.hasRecentAuthError()).toBe(true);

        // Also test direct createRedisConnection('shared') on bad credentials
        const sharedClient = redisConfig.getRedisConnection();
        let readyFired = false;
        sharedClient.on('ready', () => {
          readyFired = true;
        });

        await new Promise((r) => setTimeout(r, 400));

        expect(readyFired).toBe(false);
        // Should only have seen the single probe + initial shared attempt (no 1-second loop)
        expect(connectionCount).toBeLessThanOrEqual(2);
        expect(infoSpy.mock.calls.some((c) => String(c[0]).includes('Redis shared: ready'))).toBe(false);
        expect(errSpy).toHaveBeenCalled();
        const errorText = errSpy.mock.calls.map((c) => JSON.stringify(c)).join('\n');
        expect(errorText).not.toContain('supersecret_do_not_log');

        await jobSystem.shutdownJobSystem();
      } finally {
        if (prevRedisUrl === undefined) {
          delete process.env.REDIS_URL;
        } else {
          process.env.REDIS_URL = prevRedisUrl;
        }
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test('workers.startWorkers creates dedicated worker connections with maxRetriesPerRequest=null', async () => {
      jest.resetModules();
      const workerMockInstances = [];
      const MockWorker = jest.fn((name, processor, opts) => {
        const instance = new EventEmitter();
        instance.name = name;
        instance.opts = opts;
        instance.close = jest.fn(async () => {});
        workerMockInstances.push(instance);
        return instance;
      });

      jest.doMock('bullmq', () => ({
        Worker: MockWorker,
        Queue: jest.fn(() => ({
          add: jest.fn(async () => ({ id: 'j1' })),
          getJob: jest.fn(async () => null),
          getJobSchedulers: jest.fn(async () => []),
          close: jest.fn(async () => {}),
        })),
      }));

      const redisConfig = require('../../src/config/redis');
      const createdConns = [];
      jest.spyOn(redisConfig, 'createWorkerRedisConnection').mockImplementation((role, options = {}) => {
        const conn = makeFakeRedisClient();
        conn.role = role;
        conn.options = { ...options, maxRetriesPerRequest: null };
        createdConns.push(conn);
        return conn;
      });

      const workers = require('../../src/jobs/workers');
      const started = workers.startWorkers();

      expect(started).toHaveLength(5);
      expect(MockWorker).toHaveBeenCalledTimes(5);
      expect(createdConns).toHaveLength(5);
      for (const call of MockWorker.mock.calls) {
        expect(call[2].connection.options.maxRetriesPerRequest).toBeNull();
      }
      expect(workers.hasActiveWorkers()).toBe(true);

      // Idempotent second call must not create extra workers
      const second = workers.startWorkers();
      expect(second).toHaveLength(5);
      expect(MockWorker).toHaveBeenCalledTimes(5);

      await workers.stopWorkers();
      expect(workers.hasActiveWorkers()).toBe(false);
    });
  });

  describe('2. Startup recovery, concurrency, rollback, and shutdown cleanup', () => {
    const setupJobSystemHarness = ({ initiallyAvailable = true, scheduleShouldThrow = false } = {}) => {
      jest.resetModules();

      let redisAvailable = initiallyAvailable;
      let throwOnSchedule = scheduleShouldThrow;

      const createdConns = new Set();
      let sharedClient = null;

      const mockRedisConfig = {
        isRedisAvailable: jest.fn(async () => redisAvailable),
        createWorkerRedisConnection: jest.fn((role) => {
          const c = makeFakeRedisClient();
          c.role = role;
          c.options = { maxRetriesPerRequest: null };
          createdConns.add(c);
          return c;
        }),
        createRedisConnection: jest.fn((role) => {
          const c = makeFakeRedisClient();
          c.role = role;
          c.options = { maxRetriesPerRequest: role.startsWith('worker') ? null : 3 };
          createdConns.add(c);
          return c;
        }),
        getRedisConnection: jest.fn(() => {
          if (!sharedClient || sharedClient.status === 'end') {
            sharedClient = makeFakeRedisClient();
            sharedClient.role = 'shared';
            createdConns.add(sharedClient);
          }
          return sharedClient;
        }),
        closeRedisConnections: jest.fn(async () => {
          for (const c of Array.from(createdConns)) {
            await c.quit();
            createdConns.delete(c);
          }
          sharedClient = null;
        }),
        getTrackedConnectionCount: jest.fn(() => createdConns.size),
      };

      const queuesClosed = [];
      const mockQueues = {
        initQueues: jest.fn(() => ({ contestSyncQueue: {}, platformSyncQueue: {}, batchSyncQueue: {} })),
        scheduleRecurringJobs: jest.fn(async () => {
          if (throwOnSchedule) {
            throw new Error('Redis OOM during repeat registration');
          }
        }),
        setWorkersActive: jest.fn((v) => {
          mockQueues._workersActive = Boolean(v);
        }),
        areWorkersActive: jest.fn(() => Boolean(mockQueues._workersActive)),
        closeQueues: jest.fn(async () => {
          mockQueues._workersActive = false;
          queuesClosed.push(true);
        }),
        _workersActive: false,
      };

      let activeWorkers = [];
      const mockWorkers = {
        startWorkers: jest.fn(() => {
          if (activeWorkers.length > 0) return activeWorkers;
          activeWorkers = [{ close: jest.fn() }, { close: jest.fn() }];
          return activeWorkers;
        }),
        stopWorkers: jest.fn(async () => {
          activeWorkers = [];
        }),
        hasActiveWorkers: jest.fn(() => activeWorkers.length > 0),
      };

      jest.doMock('../../src/config/redis', () => mockRedisConfig);
      jest.doMock('../../src/jobs/queues', () => mockQueues);
      jest.doMock('../../src/jobs/workers', () => mockWorkers);

      const jobSystem = require('../../src/jobs/index');

      return {
        jobSystem,
        mockRedisConfig,
        mockQueues,
        mockWorkers,
        setRedisAvailable: (v) => {
          redisAvailable = v;
        },
        setThrowOnSchedule: (v) => {
          throwOnSchedule = v;
        },
        emitSharedReady: () => {
          if (sharedClient) sharedClient.emit('ready');
        },
      };
    };

    test('recovers automatically when Redis is unavailable at startup and becomes available later without duplicates', async () => {
      const h = setupJobSystemHarness({ initiallyAvailable: false });

      const firstOk = await h.jobSystem.initJobSystem({ recoveryDelayMs: 25 });
      expect(firstOk).toBe(false);
      expect(h.jobSystem.isJobSystemActive()).toBe(false);
      expect(h.mockWorkers.startWorkers).not.toHaveBeenCalled();

      // Redis comes online before timer fires
      h.setRedisAvailable(true);
      await new Promise((r) => setTimeout(r, 80));

      expect(h.jobSystem.isJobSystemActive()).toBe(true);
      expect(h.mockQueues.initQueues).toHaveBeenCalledTimes(1);
      expect(h.mockWorkers.startWorkers).toHaveBeenCalledTimes(1);
      expect(h.mockQueues.scheduleRecurringJobs).toHaveBeenCalledTimes(1);
      expect(h.mockQueues.areWorkersActive()).toBe(true);

      // Re-calling initJobSystem after recovery stays idempotent
      const secondOk = await h.jobSystem.initJobSystem({ recoveryDelayMs: 25 });
      expect(secondOk).toBe(true);
      expect(h.mockWorkers.startWorkers).toHaveBeenCalledTimes(1);
      expect(h.mockQueues.scheduleRecurringJobs).toHaveBeenCalledTimes(1);

      await h.jobSystem.shutdownJobSystem();
    });

    test('recovers immediately when shared Redis emits ready event', async () => {
      const h = setupJobSystemHarness({ initiallyAvailable: false });

      const firstOk = await h.jobSystem.initJobSystem({ recoveryDelayMs: 5000 });
      expect(firstOk).toBe(false);

      h.setRedisAvailable(true);
      h.emitSharedReady();
      await new Promise((r) => setTimeout(r, 30));

      expect(h.jobSystem.isJobSystemActive()).toBe(true);
      expect(h.mockWorkers.startWorkers).toHaveBeenCalledTimes(1);

      await h.jobSystem.shutdownJobSystem();
    });

    test('concurrent initJobSystem calls coalesce into a single initialization', async () => {
      const h = setupJobSystemHarness({ initiallyAvailable: true });

      const results = await Promise.all([
        h.jobSystem.initJobSystem({ recoveryDelayMs: 20 }),
        h.jobSystem.initJobSystem({ recoveryDelayMs: 20 }),
        h.jobSystem.initJobSystem({ recoveryDelayMs: 20 }),
      ]);

      expect(results).toEqual([true, true, true]);
      expect(h.mockQueues.initQueues).toHaveBeenCalledTimes(1);
      expect(h.mockWorkers.startWorkers).toHaveBeenCalledTimes(1);
      expect(h.mockQueues.scheduleRecurringJobs).toHaveBeenCalledTimes(1);

      await h.jobSystem.shutdownJobSystem();
    });

    test('partial initialization failure rolls back workers, queues, and workersActive state', async () => {
      const h = setupJobSystemHarness({ initiallyAvailable: true, scheduleShouldThrow: true });

      const ok = await h.jobSystem.initJobSystem({ disableRecovery: true });
      expect(ok).toBe(false);
      expect(h.jobSystem.isJobSystemActive()).toBe(false);
      expect(h.mockQueues.setWorkersActive).toHaveBeenCalledWith(false);
      expect(h.mockQueues.areWorkersActive()).toBe(false);
      expect(h.mockWorkers.stopWorkers).toHaveBeenCalledTimes(1);
      expect(h.mockQueues.closeQueues).toHaveBeenCalledTimes(1);

      // Once Redis recovers from partial error, retry succeeds cleanly
      h.setThrowOnSchedule(false);
      const retryOk = await h.jobSystem.initJobSystem({ disableRecovery: true });
      expect(retryOk).toBe(true);
      expect(h.jobSystem.isJobSystemActive()).toBe(true);

      await h.jobSystem.shutdownJobSystem();
    });

    test('graceful shutdown clears workers, queues, recovery timers, tracked Redis connections, and handles repeated calls', async () => {
      const h = setupJobSystemHarness({ initiallyAvailable: false });

      await h.jobSystem.initJobSystem({ recoveryDelayMs: 30 });
      expect(h.mockRedisConfig.getTrackedConnectionCount()).toBeGreaterThan(0);

      await h.jobSystem.shutdownJobSystem();
      await h.jobSystem.shutdownJobSystem(); // idempotent repeat call

      expect(h.mockWorkers.stopWorkers).toHaveBeenCalledTimes(2);
      expect(h.mockQueues.closeQueues).toHaveBeenCalledTimes(2);
      expect(h.mockRedisConfig.closeRedisConnections).toHaveBeenCalledTimes(2);
      expect(h.mockRedisConfig.getTrackedConnectionCount()).toBe(0);

      // Ensure scheduled recovery timer was cancelled and does NOT re-start after shutdown
      h.setRedisAvailable(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(h.mockWorkers.startWorkers).not.toHaveBeenCalled();
      expect(h.jobSystem.isJobSystemActive()).toBe(false);
    });
  });

  describe('3. Orphan-job prevention when workers are inactive', () => {
    test('addPlatformSyncJob, addContestSyncJob, and addBatchSyncJob refuse to enqueue when workers are inactive', async () => {
      jest.resetModules();
      const queueAddMock = jest.fn(async () => ({ id: 'unexpected' }));

      jest.doMock('bullmq', () => ({
        Queue: jest.fn(() => ({
          add: queueAddMock,
          getJob: jest.fn(async () => null),
          getJobSchedulers: jest.fn(async () => []),
          close: jest.fn(async () => {}),
        })),
      }));

      jest.doMock('../../src/config/redis', () => ({
        getRedisConnection: jest.fn(() => makeFakeRedisClient()),
        createRedisConnection: jest.fn(() => makeFakeRedisClient()),
        createWorkerRedisConnection: jest.fn(() => makeFakeRedisClient()),
      }));

      const queues = require('../../src/jobs/queues');
      queues.initQueues();
      queues.setWorkersActive(false);

      await expect(queues.addPlatformSyncJob('u1', 'codeforces', 'tourist'))
        .rejects.toMatchObject({ code: 'ERR_WORKERS_INACTIVE' });
      await expect(queues.addContestSyncJob())
        .rejects.toMatchObject({ code: 'ERR_WORKERS_INACTIVE' });
      await expect(queues.addBatchSyncJob())
        .rejects.toMatchObject({ code: 'ERR_WORKERS_INACTIVE' });

      expect(queueAddMock).not.toHaveBeenCalled();
      expect(queues.isRedisUnavailableError({ code: 'ERR_WORKERS_INACTIVE' })).toBe(true);

      await queues.closeQueues();
    });

    test('syncMyRatings runs synchronous fallback instead of claiming queued when workers are inactive', async () => {
      jest.resetModules();
      const queueAddMock = jest.fn();

      jest.doMock('bullmq', () => ({
        Queue: jest.fn(() => ({
          add: queueAddMock,
          getJob: jest.fn(async () => null),
          getJobSchedulers: jest.fn(async () => []),
          close: jest.fn(async () => {}),
        })),
      }));

      jest.doMock('../../src/config/redis', () => ({
        getRedisConnection: jest.fn(() => makeFakeRedisClient()),
        createRedisConnection: jest.fn(() => makeFakeRedisClient()),
        createWorkerRedisConnection: jest.fn(() => makeFakeRedisClient()),
      }));

      const queues = require('../../src/jobs/queues');
      queues.setWorkersActive(false);

      const userRepository = require('../../src/repositories/user.repository');
      const dataSyncService = require('../../src/services/dataSync.service');
      const upsolvingService = require('../../src/services/upsolving.service');
      const platformAggregator = require('../../src/services/platformAggregator.service');
      const cacheMiddleware = require('../../src/middleware/cache.middleware');

      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'user-1',
        platformHandles: { codeforces: 'tourist' },
      });
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
        status: 'ok',
        handle: 'tourist',
        currentRating: 3500,
        contests: [],
      });
      jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(true);
      jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ persisted: 0 });
      jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue(true);

      const syncController = require('../../src/controllers/sync.controller');
      const { res, next } = await new Promise((resolve) => {
        const mockRes = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn(() => resolve({ res: mockRes, next: mockNext })),
        };
        const mockNext = jest.fn((err) => resolve({ res: mockRes, next: mockNext, err }));
        syncController.syncMyRatings({ user: { id: 'user-1' } }, mockRes, mockNext);
      });

      expect(next).not.toHaveBeenCalled();
      expect(queueAddMock).not.toHaveBeenCalled();
      expect(platformAggregator.fetchSingleProfile).toHaveBeenCalledWith('codeforces', 'tourist');
      expect(dataSyncService.persistPlatformStats).toHaveBeenCalledTimes(1);
      expect(upsolvingService.persistSyncedSubmissions).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
      const body = res.json.mock.calls[0][0];
      expect(body.data.queuedPlatforms).toEqual([]);
      expect(body.data.syncedPlatforms).toEqual(['codeforces']);
      expect(body.data.platformStatus.codeforces.status).toBe('synced');

      await queues.closeQueues();
    });
  });
});
