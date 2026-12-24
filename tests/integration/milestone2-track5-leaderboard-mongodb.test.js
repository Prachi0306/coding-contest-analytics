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
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const dataSyncService = require('../../src/services/dataSync.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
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

describeMongo('Milestone 2 Track 5 MongoDB Integration: Accurate Leaderboard & Cache Isolation', () => {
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
    await cacheMiddleware.clearLeaderboardCache();
    await resetAllRateLimiters();
    await Promise.all([User.deleteMany({}), UserStats.deleteMany({})]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enforces competition ranking across pages, deterministic tie-breakers, search before pagination, and excludes inactive/unrated/legacy-ambiguous stats', async () => {
    const app = createApp();

    const [uAlice, uBob, uCarol, uDiana, uZero, uInactive, uUnrated] = await User.create([
      {
        email: 'alice_lb@example.com',
        username: 'alice_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'AliceCF', leetcode: 'alice_lc', codechef: '' },
        handles: { codeforces: 'AliceCF', leetcode: 'alice_lc' },
      },
      {
        email: 'bob_lb@example.com',
        username: 'bob_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'bob_cf', leetcode: 'bob_lc', codechef: '' },
        handles: { codeforces: 'bob_cf', leetcode: 'bob_lc' },
      },
      {
        email: 'carol_lb@example.com',
        username: 'carol_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'carol_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'carol_cf', leetcode: '' },
      },
      {
        email: 'diana_lb@example.com',
        username: 'diana_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'diana_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'diana_cf', leetcode: '' },
      },
      {
        email: 'zero_lb@example.com',
        username: 'zero_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'zero_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'zero_cf', leetcode: '' },
      },
      {
        email: 'inactive_lb@example.com',
        username: 'inactive_lb',
        password: 'Password123',
        isVerified: true,
        isActive: false,
        platformHandles: { codeforces: 'inactive_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'inactive_cf', leetcode: '' },
      },
      {
        email: 'unrated_lb@example.com',
        username: 'unrated_lb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: '', leetcode: '', codechef: 'unrated_cc' },
      },
    ]);

    await UserStats.create([
      // Alice: CF two contests (out of order timestamps!) -> latestRating 2100, change +100
      { userId: uAlice._id, platform: 'codeforces', handle: 'alicecf', contestId: '2001', contestName: 'CF 1', rank: 50, oldRating: 1900, newRating: 2000, ratingChange: 100, timestamp: new Date('2026-01-01T10:00:00Z') },
      { userId: uAlice._id, platform: 'codeforces', handle: 'alicecf', contestId: '2002', contestName: 'CF 2', rank: 10, oldRating: 2000, newRating: 2100, ratingChange: 100, timestamp: new Date('2026-02-01T10:00:00Z') },
      // Alice also has LeetCode rating 2400 (must stay isolated from Codeforces!)
      { userId: uAlice._id, platform: 'leetcode', handle: 'alice_lc', contestId: 'weekly-450', contestName: 'LC 450', rank: 5, oldRating: 2300, newRating: 2400, ratingChange: 100, timestamp: new Date('2026-02-02T10:00:00Z') },
      // Alice also has an ambiguous-legacy CF record with inflated 3500 rating (must be excluded!)
      { userId: uAlice._id, platform: 'codeforces', handle: '', attributionSource: 'ambiguous-legacy', contestId: '999', contestName: 'Legacy', rank: 1, oldRating: 3400, newRating: 3500, ratingChange: 100, timestamp: new Date('2026-03-01T10:00:00Z') },

      // Bob & Carol tie at latestRating 1800, maxRating 1850; Bob has 2 contests > Carol's 1 contest
      { userId: uBob._id, platform: 'codeforces', handle: 'bob_cf', contestId: '2001', contestName: 'CF 1', rank: 20, oldRating: 1800, newRating: 1850, ratingChange: 50, timestamp: new Date('2026-01-01T10:00:00Z') },
      { userId: uBob._id, platform: 'codeforces', handle: 'bob_cf', contestId: '2002', contestName: 'CF 2', rank: 90, oldRating: 1850, newRating: 1800, ratingChange: -50, timestamp: new Date('2026-02-01T10:00:00Z') },
      { userId: uCarol._id, platform: 'codeforces', handle: 'carol_cf', contestId: '2001', contestName: 'CF 1', rank: 30, oldRating: 1700, newRating: 1800, ratingChange: 100, timestamp: new Date('2026-01-01T10:00:00Z') },

      // Diana: 1500
      { userId: uDiana._id, platform: 'codeforces', handle: 'diana_cf', contestId: '2001', contestName: 'CF 1', rank: 100, oldRating: 1450, newRating: 1500, ratingChange: 50, timestamp: new Date('2026-01-01T10:00:00Z') },

      // Zero: valid numeric 0 rating
      { userId: uZero._id, platform: 'codeforces', handle: 'zero_cf', contestId: '2001', contestName: 'CF 1', rank: 500, oldRating: 0, newRating: 0, ratingChange: 0, timestamp: new Date('2026-01-01T10:00:00Z') },

      // Inactive user: 3200 (must NOT appear!)
      { userId: uInactive._id, platform: 'codeforces', handle: 'inactive_cf', contestId: '2001', contestName: 'CF 1', rank: 1, oldRating: 3000, newRating: 3200, ratingChange: 200, timestamp: new Date('2026-01-01T10:00:00Z') },

      // Unrated CodeChef record: newRating null (must NOT appear with fake 0!)
      { userId: uUnrated._id, platform: 'codechef', handle: 'unrated_cc', contestId: 'START100', contestName: 'Starters 100', rank: 0, oldRating: null, newRating: null, ratingChange: null, timestamp: new Date('2026-01-05T10:00:00Z') },
    ]);

    // Page 1 (limit 2): Alice (#1, 2100), Bob (#2, 1800)
    const res1 = await request(app).get('/api/leaderboard?platform=codeforces&page=1&limit=2');
    expect(res1.status).toBe(200);
    expect(res1.body.data.total).toBe(5);
    expect(res1.body.data.pagination).toMatchObject({ page: 1, limit: 2, total: 5, totalPages: 3 });
    expect(res1.body.data.leaderboard.map((u) => [u.username, u.rank, u.latestRating, u.handle])).toEqual([
      ['alice_lb', 1, 2100, 'AliceCF'],
      ['bob_lb', 2, 1800, 'bob_cf'],
    ]);
    // No private fields exposed
    expect(res1.body.data.leaderboard[0].email).toBeUndefined();
    expect(res1.body.data.leaderboard[0].password).toBeUndefined();

    // Page 2 (limit 2): Carol (#2 tied with Bob), Diana (#4)
    const res2 = await request(app).get('/api/leaderboard?platform=codeforces&page=2&limit=2');
    expect(res2.status).toBe(200);
    expect(res2.body.data.leaderboard.map((u) => [u.username, u.rank, u.latestRating])).toEqual([
      ['carol_lb', 2, 1800],
      ['diana_lb', 4, 1500],
    ]);

    // Page 3 (limit 2): Zero (#5, rating 0 preserved)
    const res3 = await request(app).get('/api/leaderboard?platform=codeforces&page=3&limit=2');
    expect(res3.status).toBe(200);
    expect(res3.body.data.leaderboard.map((u) => [u.username, u.rank, u.latestRating])).toEqual([
      ['zero_lb', 5, 0],
    ]);

    // Search filters BEFORE pagination and retains global rank #4
    const searchRes = await request(app).get('/api/leaderboard?platform=codeforces&page=1&limit=2&search=diana');
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.total).toBe(1);
    expect(searchRes.body.data.leaderboard).toHaveLength(1);
    expect(searchRes.body.data.leaderboard[0]).toMatchObject({ username: 'diana_lb', rank: 4, latestRating: 1500 });

    // CodeChef unrated user does not appear with fabricated 0 rating
    const ccRes = await request(app).get('/api/leaderboard?platform=codechef&page=1&limit=10');
    expect(ccRes.status).toBe(200);
    expect(ccRes.body.data.leaderboard).toEqual([]);

    // Handle switch + username change both invalidate leaderboard cache cleanly
    const tokenDiana = generateAuthTokens(uDiana).accessToken;
    const renameRes = await request(app)
      .put('/api/auth/username')
      .set('Authorization', `Bearer ${tokenDiana}`)
      .send({ username: 'diana_renamed' });
    expect(renameRes.status).toBe(200);

    const afterRename = await request(app).get('/api/leaderboard?platform=codeforces&page=2&limit=2');
    expect(afterRename.status).toBe(200);
    expect(afterRename.body.data.leaderboard[1].username).toBe('diana_renamed');

    // Switching Diana's handle via connect invalidates leaderboard cache and hides old handle's rating until new handle syncs
    const switchRes = await request(app)
      .post('/api/platforms/connect')
      .set('Authorization', `Bearer ${tokenDiana}`)
      .send({ codeforces: 'diana_fresh_cf' });
    expect(switchRes.status).toBe(200);

    const afterSwitch = await request(app).get('/api/leaderboard?platform=codeforces&page=1&limit=10');
    expect(afterSwitch.status).toBe(200);
    expect(afterSwitch.body.data.leaderboard.some((u) => String(u.userId) === String(uDiana._id))).toBe(false);
    // Original stats remained safely preserved in MongoDB
    expect(await UserStats.countDocuments({ userId: uDiana._id })).toBe(1);
  });
});
