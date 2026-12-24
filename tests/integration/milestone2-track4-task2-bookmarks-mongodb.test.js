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
const Bookmark = require('../../src/models/Bookmark');
const Contest = require('../../src/models/Contest');
const User = require('../../src/models/User');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const { generateAuthTokens } = require('../../src/utils/jwt');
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

describeMongo('Milestone 2 Track 4 Task 2 MongoDB Integration: Bookmark Enrichment & Schedule Isolation', () => {
  beforeAll(async () => {
    assertSafeTestUri(TEST_URI);
    await mongoose.connect(TEST_URI);
    await Promise.all([Bookmark.init(), Contest.init(), User.init()]);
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
    await Promise.all([Bookmark.deleteMany({}), Contest.deleteMany({}), User.deleteMany({})]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('isolates bookmarks per user, reflects isBookmarked cleanly after star/unstar cache invalidation, and handles missing references', async () => {
    const app = createApp();
    const [userA, userB] = await Promise.all([
      User.create({
        email: 'bma@example.com',
        username: 'bmusera',
        password: 'Password123',
        isVerified: true,
        isActive: true,
      }),
      User.create({
        email: 'bmb@example.com',
        username: 'bmuserb',
        password: 'Password123',
        isVerified: true,
        isActive: true,
      }),
    ]);
    const tokenA = generateAuthTokens(userA).accessToken;
    const tokenB = generateAuthTokens(userB).accessToken;

    const now = Date.now();
    const [cLive, cUp, cPast] = await Contest.create([
      {
        platform: 'codeforces',
        contestId: 'bm-live',
        name: 'BM Live Contest',
        type: 'CF',
        phase: 'CODING',
        startTime: new Date(now - 20 * 60 * 1000),
        duration: 7200,
      },
      {
        platform: 'leetcode',
        contestId: 'bm-up',
        name: 'BM Upcoming Contest',
        type: 'Weekly Contest',
        phase: 'BEFORE',
        startTime: new Date(now + 2 * 3600 * 1000),
        duration: 5400,
      },
      {
        platform: 'codechef',
        contestId: 'bm-past',
        name: 'BM Past Contest',
        type: 'Starters',
        phase: 'CODING', // stale phase past endTime
        startTime: new Date(now - 4 * 3600 * 1000),
        duration: 3600,
      },
    ]);

    // Warm User A's contest cache while bookmarks are empty
    const preA = await request(app)
      .get('/api/contests/categorized?platform=all')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(preA.status).toBe(200);
    expect(preA.body.data.ongoing[0].isBookmarked).toBe(false);
    expect(preA.body.data.upcoming[0].isBookmarked).toBe(false);

    // Unauthenticated response remains backward-compatible without isBookmarked
    const anonRes = await request(app).get('/api/contests/categorized?platform=all');
    expect(anonRes.status).toBe(200);
    expect(anonRes.body.data.ongoing[0].isBookmarked).toBeUndefined();

    // User A stars cLive twice (idempotent) & cUp
    const star1 = await request(app)
      .post('/api/schedule/star')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ contestId: cLive._id.toString() });
    expect(star1.status).toBe(201);

    const starDup = await request(app)
      .post('/api/schedule/star')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ contestId: cLive._id.toString() });
    expect(starDup.status).toBe(201);
    expect(await Bookmark.countDocuments({ userId: userA._id, contestId: cLive._id })).toBe(1);

    await request(app)
      .post('/api/schedule/star')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ contestId: cUp._id.toString() });

    // User B stars cPast only; User A's /api/contests cache invalidated so User A sees updated bookmarks
    await request(app)
      .post('/api/schedule/star')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ contestId: cPast._id.toString() });

    const postA = await request(app)
      .get(`/api/contests/categorized?platform=all&userId=${userB._id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(postA.status).toBe(200);
    expect(postA.body.data.ongoing[0].isBookmarked).toBe(true);
    expect(postA.body.data.upcoming[0].isBookmarked).toBe(true);
    expect(postA.body.data.past.contests[0].isBookmarked).toBe(false);

    // GET /api/contests also returns isBookmarked for authenticated User B
    const listB = await request(app)
      .get('/api/contests?platform=all')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(listB.status).toBe(200);
    const bPastEntry = listB.body.data.contests.find((c) => c._id === cPast._id.toString());
    const bLiveEntry = listB.body.data.contests.find((c) => c._id === cLive._id.toString());
    expect(bPastEntry.isBookmarked).toBe(true);
    expect(bLiveEntry.isBookmarked).toBe(false);

    // User B cannot remove User A's bookmark
    const unauthDel = await request(app)
      .delete('/api/schedule/unstar')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ contestId: cLive._id.toString() });
    expect(unauthDel.status).toBe(404);
    expect(await Bookmark.countDocuments({ userId: userA._id, contestId: cLive._id })).toBe(1);

    // Add an orphaned bookmark referencing a deleted contest -> getSchedule skips it cleanly
    const deletedId = new mongoose.Types.ObjectId();
    await Bookmark.create({ userId: userA._id, contestId: deletedId, platform: 'codeforces', isStarred: true });

    const schedA = await request(app)
      .get('/api/schedule')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(schedA.status).toBe(200);
    expect(schedA.body.data.total).toBe(2);
    expect(schedA.body.data.contests.map((c) => c.contestId)).toEqual(['bm-live', 'bm-up']);
    expect(schedA.body.data.contests.map((c) => c.contestStatus)).toEqual(['LIVE', 'UPCOMING']);

    const schedB = await request(app)
      .get('/api/schedule')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(schedB.status).toBe(200);
    expect(schedB.body.data.total).toBe(1);
    expect(schedB.body.data.contests[0]).toMatchObject({
      contestId: 'bm-past',
      contestStatus: 'PAST',
      isBookmarked: true,
    });

    // User A unstars cLive -> invalidated cache reflects isBookmarked: false; second unstar returns 404
    const delA = await request(app)
      .delete('/api/schedule/unstar')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ contestId: cLive._id.toString() });
    expect(delA.status).toBe(200);

    const delMissing = await request(app)
      .delete('/api/schedule/unstar')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ contestId: cLive._id.toString() });
    expect(delMissing.status).toBe(404);

    const afterUnstarA = await request(app)
      .get('/api/contests/categorized?platform=all')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(afterUnstarA.body.data.ongoing[0].isBookmarked).toBe(false);
  });

  it('sorts schedule with LIVE first, UPCOMING second, and PAST last in chronological order', async () => {
    const app = createApp();
    const user = await User.create({
      email: 'orderbm@example.com',
      username: 'orderbmuser',
      password: 'Password123',
      isVerified: true,
      isActive: true,
    });
    const token = generateAuthTokens(user).accessToken;
    const now = Date.now();

    const created = await Contest.create([
      { platform: 'codeforces', contestId: 'ord-p2', name: 'Past 2', type: 'CF', phase: 'CODING', startTime: new Date(now - 3 * 3600 * 1000), duration: 3600 },
      { platform: 'codeforces', contestId: 'ord-u2', name: 'Upcoming 2', type: 'CF', phase: 'BEFORE', startTime: new Date(now + 4 * 3600 * 1000), duration: 3600 },
      { platform: 'leetcode', contestId: 'ord-l2', name: 'Live 2', type: 'Weekly Contest', phase: 'BEFORE', startTime: new Date(now - 10 * 60 * 1000), duration: 7200 },
      { platform: 'codeforces', contestId: 'ord-p1', name: 'Past 1', type: 'CF', phase: 'FINISHED', startTime: new Date(now - 6 * 3600 * 1000), duration: 3600 },
      { platform: 'codechef', contestId: 'ord-u1', name: 'Upcoming 1', type: 'Starters', phase: 'BEFORE', startTime: new Date(now + 1 * 3600 * 1000), duration: 3600 },
      { platform: 'codeforces', contestId: 'ord-l1', name: 'Live 1', type: 'CF', phase: 'CODING', startTime: new Date(now - 30 * 60 * 1000), duration: 7200 },
    ]);

    for (const c of created) {
      await request(app)
        .post('/api/schedule/star')
        .set('Authorization', `Bearer ${token}`)
        .send({ contestId: c._id.toString() });
    }

    const res = await request(app).get('/api/schedule').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.contests.map((c) => c.contestId)).toEqual([
      'ord-l1',
      'ord-l2',
      'ord-u1',
      'ord-u2',
      'ord-p1',
      'ord-p2',
    ]);
    expect(res.body.data.contests.map((c) => c.contestStatus)).toEqual([
      'LIVE',
      'LIVE',
      'UPCOMING',
      'UPCOMING',
      'PAST',
      'PAST',
    ]);
  });
});
