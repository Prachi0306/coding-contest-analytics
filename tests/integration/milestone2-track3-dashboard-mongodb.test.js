jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const capturedMongoWorkerProcessors = {};
jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  return {
    ...actual,
    Worker: jest.fn((queueName, processor) => {
      capturedMongoWorkerProcessors[queueName] = processor;
      return { name: queueName, on: jest.fn(), close: jest.fn(async () => {}) };
    }),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const { startWorkers, stopWorkers } = require('../../src/jobs/workers');
const createApp = require('../../src/app');
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const dataSyncService = require('../../src/services/dataSync.service');
const platformAggregator = require('../../src/services/platformAggregator.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const distributedLock = require('../../src/utils/distributedLock');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

let MongoMemoryServer = null;
try {
  ({ MongoMemoryServer } = require('mongodb-memory-server'));
} catch {
  MongoMemoryServer = null;
}

const TEST_URI = process.env.TEST_MONGODB_URI;

function assertSafeTestUri(uri) {
  if (!uri || typeof uri !== 'string') {
    throw new Error('TEST_MONGODB_URI is required for MongoDB integration tests.');
  }
  if (uri.startsWith('mongodb+srv://') || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(uri)) {
    throw new Error(`Refusing to run integration tests against non-local MongoDB URI: ${uri}`);
  }
  if (process.env.MONGODB_URI && uri.trim() === process.env.MONGODB_URI.trim()) {
    throw new Error('Refusing to run integration tests against MONGODB_URI.');
  }
}

const canRunMongoTests = Boolean(TEST_URI || (MongoMemoryServer && process.env.ENABLE_MONGOMS === '1'));
const describeMongo = canRunMongoTests ? describe : describe.skip;

describeMongo('Milestone 2 Track 3 MongoDB Integration: Dashboard Truthful Sync & Concurrency', () => {
  let mongoServer;

  beforeAll(async () => {
    let uri = TEST_URI;
    if (uri) {
      assertSafeTestUri(uri);
    } else if (MongoMemoryServer) {
      mongoServer = await MongoMemoryServer.create();
      uri = mongoServer.getUri();
    }
    await mongoose.connect(uri);
    await Promise.all([User.init(), UserStats.init()]);
  }, 120000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  beforeEach(async () => {
    distributedLock.clearLocalLocks();
    await resetAllRateLimiters();
    await Promise.all([User.deleteMany({}), UserStats.deleteMany({})]);
  });

  afterEach(async () => {
    await stopWorkers();
    jest.restoreAllMocks();
  });

  it('tracks partial platform failures truthfully, preserves prior lastSuccessAt on failure, and resets sync state on handle switch', async () => {
    const app = createApp();
    const user = await User.create({
      email: 'dashint@example.com',
      username: 'dashintuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
      platformHandles: { codeforces: 'cf_alpha', leetcode: 'lc_beta', codechef: '' },
      handles: { codeforces: 'cf_alpha', leetcode: 'lc_beta' },
    });
    const token = generateAuthTokens(user).accessToken;

    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockImplementation(async (plat, handle) => {
      if (plat === 'codeforces') {
        return {
          platform: 'codeforces',
          handle,
          status: 'success',
          contests: [
            {
              contestId: '2100',
              contestName: 'CF Good Round',
              rank: 15,
              oldRating: 1500,
              newRating: 1620,
              ratingChange: 120,
              timestamp: new Date('2026-12-01T10:00:00Z'),
            },
          ],
          submissions: [],
        };
      }
      return {
        platform: 'leetcode',
        handle,
        status: 'success',
        contests: [
          {
            contestId: 'weekly-400',
            contestName: 'Weekly Contest 400',
            rank: 40,
            newRating: 1810,
            timestamp: new Date('2026-12-02T10:00:00Z'),
          },
        ],
        submissions: [],
      };
    });

    const sync1 = await request(app)
      .post('/api/sync/my-ratings')
      .set('Authorization', `Bearer ${token}`);
    expect(sync1.status).toBe(200);
    expect(sync1.body.data.syncedPlatforms.sort()).toEqual(['codeforces', 'leetcode']);

    const prof1 = await request(app)
      .get('/api/platforms/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(prof1.status).toBe(200);
    const initialSuccessTimestamp = prof1.body.data.platformSyncStatus.leetcode.lastSuccessAt;
    expect(initialSuccessTimestamp).toBeTruthy();

    await new Promise((r) => setTimeout(r, 25));

    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockImplementation(async (plat, handle) => {
      if (plat === 'codeforces') {
        return {
          platform: 'codeforces',
          handle,
          status: 'success',
          contests: [
            {
              contestId: '2101',
              contestName: 'CF Newer Round',
              rank: 8,
              oldRating: 1620,
              newRating: 1710,
              ratingChange: 90,
              timestamp: new Date('2026-12-10T10:00:00Z'),
            },
          ],
          submissions: [],
        };
      }
      return {
        platform: 'leetcode',
        handle,
        status: 'failed',
        error: 'LeetCode GraphQL HTTP 429',
      };
    });

    const sync2 = await request(app)
      .post('/api/sync/my-ratings')
      .set('Authorization', `Bearer ${token}`);
    expect(sync2.status).toBe(200);
    expect(sync2.body.data.partial).toBe(true);

    await cacheMiddleware.clearUserCache(user._id.toString());
    const prof2 = await request(app)
      .get('/api/platforms/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(prof2.status).toBe(200);

    const lcProfile = prof2.body.data.platforms.find((p) => p.platform === 'leetcode');
    expect(lcProfile.rating).toBe(1810);
    expect(prof2.body.data.platformSyncStatus.leetcode.status).toBe('failed');
    expect(prof2.body.data.platformSyncStatus.leetcode.lastSuccessAt).toBe(initialSuccessTimestamp);
    expect(
      new Date(prof2.body.data.platformSyncStatus.leetcode.lastAttemptAt).getTime()
    ).toBeGreaterThan(new Date(initialSuccessTimestamp).getTime());

    const connectRes = await request(app)
      .post('/api/platforms/connect')
      .set('Authorization', `Bearer ${token}`)
      .send({ codeforces: 'cf_alpha', leetcode: 'lc_new_handle', codechef: '' });
    expect(connectRes.status).toBe(200);

    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
      platform: 'leetcode',
      handle: 'lc_new_handle',
      status: 'failed',
      error: 'Queued later',
    });

    const prof3 = await request(app)
      .get('/api/platforms/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(prof3.status).toBe(200);
    expect(prof3.body.data.platformSyncStatus.leetcode.lastSuccessAt).toBeNull();
  });

  it('prevents concurrent cross-platform status clobbering and blocks older failures from overwriting newer successes', async () => {
    const user = await User.create({
      email: 'concsync@example.com',
      username: 'concsyncuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
      platformHandles: { codeforces: 'cf1', leetcode: 'lc1', codechef: 'cc1' },
    });

    // 1. Concurrent writes for 3 distinct platforms must preserve all 3 independent statuses
    await Promise.all([
      dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'success'),
      dataSyncService.recordPlatformSyncState(user._id, 'leetcode', 'failed', { error: 'LC 429' }),
      dataSyncService.recordPlatformSyncState(user._id, 'codechef', 'syncing'),
    ]);

    const afterMulti = await User.findById(user._id);
    expect(afterMulti.platformSyncStatus.codeforces.status).toBe('success');
    expect(afterMulti.platformSyncStatus.codeforces.lastSuccessAt).toBeInstanceOf(Date);
    expect(afterMulti.platformSyncStatus.leetcode.status).toBe('failed');
    expect(afterMulti.platformSyncStatus.leetcode.lastError).toBe('LC 429');
    expect(afterMulti.platformSyncStatus.codechef.status).toBe('syncing');

    // 2. Same-platform race: older operation starts at t0, newer operation starts at t1 and succeeds at t2
    const baseMs = Math.max(Date.now(), afterMulti.platformSyncStatus.codeforces.lastSuccessAt.getTime()) + 50;
    const t0 = new Date(baseMs);
    const t1 = new Date(baseMs + 20);
    const t2 = new Date(baseMs + 40);

    const newerSuccessRes = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'success', {
      startedAt: t1,
      timestamp: t2,
    });
    expect(newerSuccessRes.updated).toBe(true);

    // Now older operation from t0 tries to write terminal 'failed' -> MUST NOT overwrite newer success
    const staleWriteRes = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'failed', {
      error: 'Old inline timeout',
      startedAt: t0,
    });
    expect(staleWriteRes.updated).toBe(false);

    const afterStaleFailure = await User.findById(user._id);
    expect(afterStaleFailure.platformSyncStatus.codeforces.status).toBe('success');
    expect(afterStaleFailure.platformSyncStatus.codeforces.lastError).toBe('');
    expect(afterStaleFailure.platformSyncStatus.codeforces.lastSuccessAt.getTime()).toBe(t2.getTime());

    // 3. A newer failure (t3 > t2) DOES record 'failed' while preserving t2 as lastSuccessAt
    const t3 = new Date(baseMs + 100);
    const newerFailRes = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'failed', {
      error: 'Newer failure',
      startedAt: t3,
      timestamp: t3,
    });
    expect(newerFailRes.updated).toBe(true);

    const afterNewerFail = await User.findById(user._id);
    expect(afterNewerFail.platformSyncStatus.codeforces.status).toBe('failed');
    expect(afterNewerFail.platformSyncStatus.codeforces.lastError).toBe('Newer failure');
    expect(afterNewerFail.platformSyncStatus.codeforces.lastSuccessAt.getTime()).toBe(t2.getTime());
    expect(afterNewerFail.platformSyncStatus.codeforces.lastAttemptAt.getTime()).toBe(t3.getTime());
  });

  it('total 503 sync failure invalidates only the affected user cache so next profile load shows failure', async () => {
    const app = createApp();
    const [userA, userB] = await Promise.all([
      User.create({
        email: 'usera503@example.com',
        username: 'usera503',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'cf_a', leetcode: '', codechef: '' },
      }),
      User.create({
        email: 'userb503@example.com',
        username: 'userb503',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'cf_b', leetcode: '', codechef: '' },
      }),
    ]);

    const tokenA = generateAuthTokens(userA).accessToken;
    const tokenB = generateAuthTokens(userB).accessToken;

    // Seed initial stats + cache GET /api/platforms/profile for both users
    await UserStats.create([
      {
        userId: userA._id,
        platform: 'codeforces',
        handle: 'cf_a',
        contestId: '1',
        contestName: 'Initial CF',
        rank: 10,
        newRating: 1500,
        timestamp: new Date(),
      },
      {
        userId: userB._id,
        platform: 'codeforces',
        handle: 'cf_b',
        contestId: '1',
        contestName: 'Initial CF B',
        rank: 5,
        newRating: 1900,
        timestamp: new Date(),
      },
    ]);

    // Populate user A & B profile cache
    const preA = await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenA}`);
    const preB = await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenB}`);
    expect(preA.status).toBe(200);
    expect(preB.status).toBe(200);

    // Fail sync for User A -> 503 AND clear User A cache
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
      platform: 'codeforces',
      status: 'failed',
      error: 'Codeforces 503 down',
    });

    const failRes = await request(app)
      .post('/api/sync/my-ratings')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(failRes.status).toBe(503);

    // Refreshing User A immediately hits fresh DB (not stale cache) and reports failure while keeping rating 1500
    const postA = await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenA}`);
    expect(postA.status).toBe(200);
    expect(postA.body.data.platforms[0].rating).toBe(1500);
    expect(postA.body.data.failedPlatforms).toEqual([
      expect.objectContaining({ platform: 'codeforces', error: 'Codeforces 503 down' }),
    ]);

    // User B remains unaffected
    const postB = await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenB}`);
    expect(postB.status).toBe(200);
    expect(postB.body.data.failedPlatforms).toEqual([]);
  });

  it('prevents stale handle syncs, stale queued worker jobs, and handle clears from corrupting new handle state', async () => {
    const app = createApp();
    const user = await User.create({
      email: 'genrace@example.com',
      username: 'genraceuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
      platformHandles: { codeforces: 'cf_handle_a', leetcode: 'lc_handle_a', codechef: 'cc_handle_a' },
      handles: { codeforces: 'cf_handle_a', leetcode: 'lc_handle_a' },
    });
    const token = generateAuthTokens(user).accessToken;

    // 1. Start sync for handle A (generation 0)
    const tAStart = new Date();
    const startARes = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'syncing', {
      timestamp: tAStart,
      startedAt: tAStart,
      syncGeneration: 0,
    });
    expect(startARes.updated).toBe(true);

    // 2 & 3. Switch handle A -> B (resets state to idle and increments syncGeneration)
    const switchRes = await request(app)
      .post('/api/platforms/connect')
      .set('Authorization', `Bearer ${token}`)
      .send({ codeforces: 'cf_handle_b', leetcode: 'lc_handle_a', codechef: 'cc_handle_a' });
    expect(switchRes.status).toBe(200);

    const afterSwitch = await User.findById(user._id);
    expect(afterSwitch.platformSyncStatus.codeforces.status).toBe('idle');
    expect(afterSwitch.platformSyncStatus.codeforces.lastSuccessAt).toBeNull();
    expect(afterSwitch.platformSyncStatus.codeforces.lastAttemptAt).toBeNull();
    expect(afterSwitch.platformSyncStatus.codeforces.syncGeneration).toBe(1);

    // 4 & 5. Old handle A completes successfully AND fails afterward -> MUST NOT touch handle B idle state
    const staleSuccess = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'success', {
      startedAt: tAStart,
      syncGeneration: 0,
    });
    expect(staleSuccess.updated).toBe(false);
    expect(staleSuccess.stale).toBe(true);

    const staleFailure = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'failed', {
      error: 'Old handle A timed out',
      startedAt: tAStart,
      syncGeneration: 0,
    });
    expect(staleFailure.updated).toBe(false);
    expect(staleFailure.stale).toBe(true);

    const afterStaleWrites = await User.findById(user._id);
    expect(afterStaleWrites.platformSyncStatus.codeforces.status).toBe('idle');
    expect(afterStaleWrites.platformSyncStatus.codeforces.lastSuccessAt).toBeNull();
    expect(afterStaleWrites.platformSyncStatus.codeforces.lastError).toBe('');

    // Verify stale queued worker job for old handle A does not execute API fetch or overwrite B
    Object.keys(capturedMongoWorkerProcessors).forEach((k) => delete capturedMongoWorkerProcessors[k]);
    const redisConfig = require('../../src/config/redis');
    redisConfig.createWorkerRedisConnection.mockReturnValue({});
    startWorkers();

    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
    const staleWorkerOutcome = await capturedMongoWorkerProcessors['sync-codeforces']({
      id: `${user._id}-codeforces`,
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: { userId: user._id.toString(), handle: 'cf_handle_a', platform: 'codeforces', syncGeneration: 0 },
    });
    expect(staleWorkerOutcome).toEqual({ skipped: true, reason: 'stale-generation' });
    expect(fetchSpy).not.toHaveBeenCalled();

    const afterOldWorker = await User.findById(user._id);
    expect(afterOldWorker.platformSyncStatus.codeforces.status).toBe('idle');
    expect(afterOldWorker.platformSyncStatus.codeforces.lastSuccessAt).toBeNull();

    // New handle B sync (generation 1) succeeds normally
    fetchSpy.mockImplementation(async (plat, handle) => ({
      platform: plat,
      handle,
      status: 'success',
      contests: plat === 'codeforces' ? [{
        contestId: '2200',
        contestName: 'CF Handle B Round',
        rank: 5,
        oldRating: 1800,
        newRating: 1920,
        ratingChange: 120,
        timestamp: new Date('2026-12-20T10:00:00Z'),
      }] : [],
      submissions: [],
    }));

    const syncBRes = await request(app)
      .post('/api/sync/my-ratings')
      .set('Authorization', `Bearer ${token}`);
    expect(syncBRes.status).toBe(200);

    const afterBSync = await User.findById(user._id);
    expect(afterBSync.platformSyncStatus.codeforces.status).toBe('success');
    expect(afterBSync.platformSyncStatus.codeforces.syncGeneration).toBe(1);
    expect(afterBSync.platformSyncStatus.codeforces.lastSuccessAt).toBeInstanceOf(Date);

    // Clearing leetcode invalidates old leetcode generation
    const tLcStart = new Date();
    await dataSyncService.recordPlatformSyncState(user._id, 'leetcode', 'syncing', {
      startedAt: tLcStart,
      syncGeneration: 0,
    });
    const clearLcRes = await request(app)
      .post('/api/platforms/connect')
      .set('Authorization', `Bearer ${token}`)
      .send({ codeforces: 'cf_handle_b', leetcode: '', codechef: 'cc_handle_a' });
    expect(clearLcRes.status).toBe(200);

    const staleLcAfterClear = await dataSyncService.recordPlatformSyncState(user._id, 'leetcode', 'success', {
      startedAt: tLcStart,
      syncGeneration: 0,
    });
    expect(staleLcAfterClear.updated).toBe(false);

    // Concurrent updates across platforms + active-job 'syncing' guard against late 'queued'
    await Promise.all([
      dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'syncing', { syncGeneration: 1 }),
      dataSyncService.recordPlatformSyncState(user._id, 'codechef', 'success', { syncGeneration: 0 }),
    ]);
    const lateQueuedRes = await dataSyncService.recordPlatformSyncState(user._id, 'codeforces', 'queued', {
      syncGeneration: 1,
    });
    expect(lateQueuedRes.updated).toBe(false);

    const finalUser = await User.findById(user._id);
    expect(finalUser.platformSyncStatus.codeforces.status).toBe('syncing');
    expect(finalUser.platformSyncStatus.codechef.status).toBe('success');
    expect(finalUser.platformSyncStatus.leetcode.status).toBe('idle');
    expect(finalUser.platformSyncStatus.leetcode.lastSuccessAt).toBeNull();
  });

  it('recovers stale syncing older than 5 minutes to queued on new waiting job while preserving active syncing and accurate job states', async () => {
    const app = createApp();
    const queues = require('../../src/jobs/queues');
    const staleAttemptAt = new Date(Date.now() - 6 * 60 * 1000);
    const freshAttemptAt = new Date(Date.now() - 15 * 1000);

    const user = await User.create({
      email: 'stalerecovery@example.com',
      username: 'stalerecoveryuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
      platformHandles: { codeforces: 'cf_stale', leetcode: 'lc_fresh', codechef: 'cc_delayed' },
      platformSyncStatus: {
        codeforces: { status: 'syncing', syncGeneration: 0, lastAttemptAt: staleAttemptAt },
        leetcode: { status: 'syncing', syncGeneration: 0, lastAttemptAt: freshAttemptAt },
        codechef: { status: 'queued', syncGeneration: 0, lastAttemptAt: freshAttemptAt },
      },
    });
    const token = generateAuthTokens(user).accessToken;

    jest.spyOn(queues, 'addPlatformSyncJob').mockImplementation(async (_uid, plat) => {
      if (plat === 'codeforces') {
        // Crashed worker >5m ago left DB syncing; BullMQ queues a fresh waiting job
        return { id: 'j_cf_new', state: 'waiting', status: 'queued', newlyQueued: true };
      }
      if (plat === 'leetcode') {
        // Already-active BullMQ job
        return { id: 'j_lc_active', state: 'active', status: 'already_queued', newlyQueued: false };
      }
      // Existing delayed job
      return { id: 'j_cc_delayed', state: 'delayed', status: 'already_queued', newlyQueued: false };
    });

    const syncRes = await request(app)
      .post('/api/sync/my-ratings')
      .set('Authorization', `Bearer ${token}`);
    expect(syncRes.status).toBe(202);
    expect(syncRes.body.data.platformStatus).toMatchObject({
      codeforces: { status: 'queued', newlyQueued: true, alreadyRunning: false, jobState: 'waiting' },
      leetcode: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'active' },
      codechef: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'delayed' },
    });

    // Stale >5m syncing became queued with refreshed lastAttemptAt; active leetcode remained syncing
    const afterRecovery = await User.findById(user._id);
    expect(afterRecovery.platformSyncStatus.codeforces.status).toBe('queued');
    expect(afterRecovery.platformSyncStatus.codeforces.lastAttemptAt.getTime()).toBeGreaterThan(staleAttemptAt.getTime());
    expect(afterRecovery.platformSyncStatus.leetcode.status).toBe('syncing');
    expect(afterRecovery.platformSyncStatus.leetcode.lastAttemptAt.getTime()).toBe(freshAttemptAt.getTime());

    // Even if a newlyQueued waiting job hits recordPlatformSyncState while DB holds a <5m syncing record, $nor keeps syncing
    const directBlocked = await dataSyncService.recordPlatformSyncState(user._id, 'leetcode', 'queued', {
      syncGeneration: 0,
    });
    expect(directBlocked.updated).toBe(false);
    const afterDirectAttempt = await User.findById(user._id);
    expect(afterDirectAttempt.platformSyncStatus.leetcode.status).toBe('syncing');
    expect(afterDirectAttempt.platformSyncStatus.leetcode.lastAttemptAt.getTime()).toBe(freshAttemptAt.getTime());
  });
});
