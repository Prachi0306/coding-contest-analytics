jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const mongoose = require('mongoose');
const request = require('supertest');
const createApp = require('../../src/app');
const Contest = require('../../src/models/Contest');
const SyncLog = require('../../src/models/SyncLog');
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const cronService = require('../../src/services/cron.service');
const dataSyncService = require('../../src/services/dataSync.service');
const codeforcesService = require('../../src/services/codeforces.service');
const { generateAuthTokens } = require('../../src/utils/jwt');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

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

const describeMongo = TEST_URI ? describe : describe.skip;

describeMongo('Milestone 2 Track 4 Task 1 MongoDB Integration: Contest Time Classification & Bulk Sync', () => {
  beforeAll(async () => {
    assertSafeTestUri(TEST_URI);
    await mongoose.connect(TEST_URI);
    await Promise.all([Contest.init(), SyncLog.init(), User.init(), UserStats.init()]);
  }, 60000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await cacheMiddleware.clearContestCache();
    await resetAllRateLimiters();
    await Promise.all([
      Contest.deleteMany({}),
      SyncLog.deleteMany({}),
      User.deleteMany({}),
      UserStats.deleteMany({}),
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('authoritatively classifies stale CODING / SYSTEM_TEST contests past endTime into past while keeping genuinely live and upcoming accurate', async () => {
    const app = createApp();
    const now = Date.now();

    await Contest.create([
      {
        platform: 'codeforces',
        contestId: 'cf-stale-coding',
        name: 'Expired Still CODING',
        type: 'CF',
        phase: 'CODING',
        startTime: new Date(now - 4 * 3600 * 1000),
        duration: 7200, // ended 2h ago
      },
      {
        platform: 'codeforces',
        contestId: 'cf-stale-systest',
        name: 'Expired Still SYSTEM_TEST',
        type: 'CF',
        phase: 'SYSTEM_TEST',
        startTime: new Date(now - 3 * 3600 * 1000),
        duration: 5400, // ended 1.5h ago
      },
      {
        platform: 'codeforces',
        contestId: 'cf-stale-pending-sys',
        name: 'Expired Still PENDING_SYSTEM_TEST',
        type: 'CF',
        phase: 'PENDING_SYSTEM_TEST',
        startTime: new Date(now - 5 * 3600 * 1000),
        duration: 3600, // ended 4h ago
      },
      {
        platform: 'leetcode',
        contestId: 'lc-live-now',
        name: 'Live LeetCode Weekly',
        type: 'Weekly Contest',
        phase: 'BEFORE', // even if cron hasn't switched phase from BEFORE -> CODING yet
        startTime: new Date(now - 15 * 60 * 1000),
        duration: 5400,
      },
      {
        platform: 'codechef',
        contestId: 'cc-upcoming',
        name: 'Upcoming Starters',
        type: 'Starters',
        phase: 'BEFORE',
        startTime: new Date(now + 2 * 3600 * 1000),
        duration: 7200,
      },
      {
        platform: 'codeforces',
        contestId: 'cf-finished-early',
        name: 'Explicitly Finished Contest',
        type: 'CF',
        phase: 'FINISHED',
        startTime: new Date(now - 24 * 3600 * 1000),
        duration: 7200,
      },
    ]);

    const res = await request(app).get('/api/contests/categorized?platform=all');
    expect(res.status).toBe(200);

    const { ongoing, upcoming, past } = res.body.data;
    expect(ongoing.map((c) => c.contestId)).toEqual(['lc-live-now']);
    expect(upcoming.map((c) => c.contestId)).toEqual(['cc-upcoming']);
    expect(past.contests.map((c) => c.contestId).sort()).toEqual([
      'cf-finished-early',
      'cf-stale-coding',
      'cf-stale-pending-sys',
      'cf-stale-systest',
    ]);
    expect(past.pagination.total).toBe(4);
    expect(res.body.data.lastSyncedAt).toBeNull();
  });

  it('persists only valid ingested contests in MongoDB, deduplicates repeats, invalidates /api/contests cache, and exposes lastSyncedAt', async () => {
    const app = createApp();
    const user = await User.create({
      email: 't4sync@example.com',
      username: 't4syncuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
    });
    const token = generateAuthTokens(user).accessToken;

    // Warm /api/contests cache before sync
    const preRes = await request(app).get('/api/contests/categorized?platform=all');
    expect(preRes.status).toBe(200);
    expect(preRes.body.data.upcoming).toHaveLength(0);

    // Mock Codeforces contest list with SYSTEM_TEST + malformed entry
    const futureStart = new Date(Date.now() + 3600 * 1000);
    jest.spyOn(codeforcesService, 'getContestList').mockResolvedValue([
      {
        contestId: '3001',
        name: 'CF Live SysTest',
        type: 'CF',
        phase: 'SYSTEM_TEST',
        startTime: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        duration: 7200,
      },
      {
        contestId: '3002',
        name: 'CF Upcoming Round',
        type: 'ICPC',
        phase: 'BEFORE',
        startTime: futureStart.toISOString(),
        duration: 10800,
      },
      {
        contestId: '3003',
        name: 'CF Null Start Invalid',
        type: 'CF',
        phase: 'BEFORE',
        startTime: null,
        duration: 7200,
      },
    ]);
    jest.spyOn(dataSyncService, 'syncLeetCodeContests').mockResolvedValue({ synced: 0, total: 0, skipped: 0 });
    jest.spyOn(dataSyncService, 'syncCodeChefContests').mockResolvedValue({ synced: 0, total: 0, skipped: 0 });

    // Run sync twice to verify deduplication & cache invalidation
    const sync1 = await request(app).post('/api/sync/contests').set('Authorization', `Bearer ${token}`);
    expect(sync1.status).toBe(200);

    const sync2 = await request(app).post('/api/sync/contests').set('Authorization', `Bearer ${token}`);
    expect(sync2.status).toBe(200);

    const storedCount = await Contest.countDocuments({ platform: 'codeforces' });
    expect(storedCount).toBe(2);

    const postRes = await request(app).get('/api/contests/categorized?platform=all');
    expect(postRes.status).toBe(200);
    expect(postRes.body.data.ongoing.map((c) => c.contestId)).toEqual(['3001']);
    expect(postRes.body.data.upcoming.map((c) => c.contestId)).toEqual(['3002']);
    expect(postRes.body.data.lastSyncedAt).toBeTruthy();

    // Ensure cronService syncContests log created a SyncLog
    expect(await SyncLog.countDocuments({ jobName: 'contest_sync' })).toBe(2);
    expect(typeof cronService.syncContests).toBe('function');
  });
});
