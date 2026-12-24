/**
 * Live local Redis verification of staging namespace isolation (REDIS_KEY_PREFIX).
 * Skips unless TEST_REDIS_URI is set and explicitly refuses non-local Redis hosts.
 */
const IORedis = require('ioredis');

const TEST_REDIS_URI = process.env.TEST_REDIS_URI;
const describeRedis = TEST_REDIS_URI ? describe : describe.skip;

describeRedis('Staging Redis Namespace Isolation Live Integration (TEST_REDIS_URI)', () => {
  let inspector;
  let redisConfig;
  let queues;
  let jobSystem;
  let cacheMiddleware;
  let distributedLock;
  let RedisBackedRateLimitStore;

  const prodSentinels = [
    'cache:user:prod-user-1:/api/stats/summary',
    'cache:public:/api/contests?platform=all',
    'cache:public:/api/leaderboard?platform=codeforces',
    'rl:auth-login:203.0.113.10',
    'lock:cron:contest_sync',
    'ratelimit:codeforces:next_at',
    'cache:codeforces:contest_list',
    'bull:prod-sentinel-queue:meta',
  ];
  let unprefixedBullKeysBefore = [];

  const origEnv = { ...process.env };

  beforeAll(async () => {
    if (/upstash|redislabs|render\.com|amazonaws/i.test(TEST_REDIS_URI) && process.env.ALLOW_REMOTE_TEST_REDIS !== 'true') {
      throw new Error('Refusing to run integration tests against non-local TEST_REDIS_URI.');
    }

    inspector = new IORedis(TEST_REDIS_URI, { maxRetriesPerRequest: 2 });
    await inspector.ping();

    // Seed unprefixed simulated production keys on isolated local Redis
    for (const key of prodSentinels) {
      await inspector.set(key, `prod-value:${key}`);
    }
    unprefixedBullKeysBefore = (await inspector.keys('bull:sync-*')).sort();

    process.env.REDIS_URL = TEST_REDIS_URI;
    process.env.REDIS_KEY_PREFIX = 'cca:staging:';
    process.env.ENABLE_RECURRING_JOBS = 'true';

    jest.resetModules();
    redisConfig = require('../../src/config/redis');
    queues = require('../../src/jobs/queues');
    jobSystem = require('../../src/jobs/index');
    cacheMiddleware = require('../../src/middleware/cache.middleware');
    distributedLock = require('../../src/utils/distributedLock');
    ({ RedisBackedRateLimitStore } = require('../../src/middleware/rateLimiter'));
  });

  afterAll(async () => {
    try {
      if (jobSystem) {
        await jobSystem.shutdownJobSystem();
      }
      if (redisConfig) {
        await redisConfig.closeRedisConnections();
      }
      if (inspector) {
        // Clean up only staging test keys and our prod sentinel test keys
        const keysToDelete = [];
        for (const k of prodSentinels) {
          keysToDelete.push(k);
        }
        let cursor = '0';
        do {
          const [nextCursor, batch] = await inspector.scan(cursor, 'MATCH', 'cca:staging:*', 'COUNT', 200);
          cursor = nextCursor;
          if (batch.length > 0) {
            keysToDelete.push(...batch);
          }
        } while (cursor !== '0');

        if (keysToDelete.length > 0) {
          await inspector.del(...keysToDelete);
        }
        await inspector.quit();
      }
    } finally {
      process.env = { ...origEnv };
    }
  });

  test('isolates BullMQ queues, repeatable jobs, locks, rate limits, and SCAN cache invalidation without touching unprefixed keys', async () => {
    const ok = await jobSystem.initJobSystem({ disableRecovery: true, scheduleRecurring: true });
    expect(ok).toBe(true);
    expect(jobSystem.isJobSystemActive()).toBe(true);

    // Trigger direct Redis operations across subsystems
    const rlStore = new RedisBackedRateLimitStore('rl:auth-login');
    rlStore.init({ windowMs: 60000 });
    const rlRes = await rlStore.increment('203.0.113.10');
    expect(rlRes.totalHits).toBe(1);

    const lockRes = await distributedLock.acquireLock('lock:cron:contest_sync', 5000);
    expect(lockRes.acquired).toBe(true);
    expect(lockRes.key).toBe('cca:staging:lock:cron:contest_sync');
    await distributedLock.releaseLock(lockRes.key, lockRes.token, 'redis');

    // Write and invalidate staging cache while production cache sentinels exist
    const shared = redisConfig.getRedisConnection();
    await shared.setex('cca:staging:cache:user:prod-user-1:/api/stats/summary', 60, JSON.stringify({ staging: true }));
    await shared.setex('cca:staging:cache:public:/api/contests?platform=all', 60, JSON.stringify({ staging: true }));
    await cacheMiddleware.clearUserCache('prod-user-1');
    await cacheMiddleware.clearContestCache();

    // Inspect Redis keyspace
    const stagingKeys = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await inspector.scan(cursor, 'MATCH', 'cca:staging:*', 'COUNT', 200);
      cursor = nextCursor;
      stagingKeys.push(...batch);
    } while (cursor !== '0');

    expect(stagingKeys.some((k) => k.startsWith('cca:staging:bull:sync-contests'))).toBe(true);
    expect(stagingKeys.some((k) => k.startsWith('cca:staging:bull:sync-all-users'))).toBe(true);
    expect(stagingKeys).toContain('cca:staging:rl:auth-login:203.0.113.10');
    expect(stagingKeys).not.toContain('cca:staging:cache:user:prod-user-1:/api/stats/summary');
    expect(stagingKeys).not.toContain('cca:staging:cache:public:/api/contests?platform=all');

    // No new unprefixed BullMQ queue keys may be created (and pre-existing ones stay intact)
    const unprefixedBullKeysAfter = (await inspector.keys('bull:sync-*')).sort();
    expect(unprefixedBullKeysAfter).toEqual(unprefixedBullKeysBefore);

    // Every production sentinel key must still exist with its exact original value
    for (const key of prodSentinels) {
      const val = await inspector.get(key);
      expect(val).toBe(`prod-value:${key}`);
    }

    await jobSystem.shutdownJobSystem();
    expect(jobSystem.isJobSystemActive()).toBe(false);
    expect(redisConfig.getTrackedConnectionCount()).toBe(0);
  });
});
