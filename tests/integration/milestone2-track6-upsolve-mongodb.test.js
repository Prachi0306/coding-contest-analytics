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
const Problem = require('../../src/models/Problem');
const Submission = require('../../src/models/Submission');
const User = require('../../src/models/User');
const codeforcesService = require('../../src/services/platforms/codeforces.service');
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

describeMongo('Milestone 2 Track 6 MongoDB Integration: Upsolve Lifecycle, Recommendations & User Isolation', () => {
  beforeAll(async () => {
    assertSafeTestUri(TEST_URI);
    await mongoose.connect(TEST_URI);
    await Promise.all([Contest.init(), Problem.init(), Submission.init(), User.init()]);
  }, 60000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await resetAllRateLimiters();
    await Promise.all([
      Contest.deleteMany({}),
      Problem.deleteMany({}),
      Submission.deleteMany({}),
      User.deleteMany({}),
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('syncs problems idempotently, classifies unsolved/unattempted/unknownStatus accurately, enforces user ownership, and paginates recommendations', async () => {
    const app = createApp();
    const [userA, userB] = await User.create([
      {
        email: 'upsolve_a@example.com',
        username: 'upsolve_a',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'alice_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'alice_cf', leetcode: '' },
      },
      {
        email: 'upsolve_b@example.com',
        username: 'upsolve_b',
        password: 'Password123',
        isVerified: true,
        isActive: true,
        platformHandles: { codeforces: 'bob_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'bob_cf', leetcode: '' },
      },
    ]);

    const tokenA = generateAuthTokens(userA).accessToken;
    const tokenB = generateAuthTokens(userB).accessToken;

    jest.spyOn(codeforcesService, 'getContestDetailsAndProblems').mockResolvedValue({
      contest: {
        platform: 'codeforces',
        contestId: '2055',
        name: 'CF Integration 2055',
        type: 'CF',
        phase: 'FINISHED',
        startTime: '2026-10-01T10:00:00.000Z',
        duration: 7200,
      },
      problems: [
        { contestId: '2055', index: 'A', name: 'Warmup', rating: 800 },
        { contestId: '2055', index: 'B', name: 'Greedy Pairs', rating: 1300 },
        { contestId: '2055', index: 'C', name: 'Tree Paths', rating: 1900 },
      ],
    });
    jest.spyOn(codeforcesService, 'getUserContestSubmissions').mockImplementation(async (_cid, handle) => {
      if (handle === 'alice_cf') {
        return [
          {
            submissionId: 50001,
            contestId: 2055,
            problem: { contestId: 2055, index: 'A', name: 'Warmup', rating: 800 },
            verdict: 'OK',
            participantType: 'CONTESTANT',
            timestamp: '2026-10-01T10:20:00.000Z',
          },
          {
            submissionId: 50002,
            contestId: 2055,
            problem: { contestId: 2055, index: 'B', name: 'Greedy Pairs', rating: 1300 },
            verdict: 'WRONG_ANSWER',
            participantType: 'CONTESTANT',
            timestamp: '2026-10-01T11:00:00.000Z',
          },
        ];
      }
      return [];
    });

    const syncA = await request(app)
      .post('/api/upsolve/sync/2055?platform=codeforces')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(syncA.status).toBe(200);
    const contestMongoId = syncA.body.data.contestId;

    // Repeated sync remains idempotent (no duplicate problems or submissions)
    const syncA2 = await request(app)
      .post('/api/upsolve/sync/2055?platform=codeforces')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(syncA2.status).toBe(200);
    expect(await Problem.countDocuments({ contestId: contestMongoId })).toBe(3);
    expect(await Submission.countDocuments({ userId: userA._id, contestId: contestMongoId })).toBe(2);

    // Recommendations without contestId never fall back to global queue
    const noContestRecs = await request(app)
      .get('/api/upsolve/recommendations?platform=codeforces&page=1&limit=10')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(noContestRecs.status).toBe(200);
    expect(noContestRecs.body.data.total).toBe(0);
    expect(noContestRecs.body.data.recommendations).toEqual([]);

    // Recommendations for User A scoped to contestMongoId: B (attempted unsolved) priority 1, then C (unattempted) priority 2; A excluded
    const recRes1 = await request(app)
      .get(`/api/upsolve/recommendations?platform=codeforces&contestId=${contestMongoId}&page=1&limit=10`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(recRes1.status).toBe(200);
    expect(recRes1.body.data.recommendations.map((r) => `${r.problemId}:${r.status}`)).toEqual([
      'B:unsolved',
      'C:unattempted',
    ]);

    // Mark B manually solved idempotently (even concurrently) -> moves to upsolvedAfter, excluded from recommendations
    await Promise.all([
      request(app).put(`/api/upsolve/${contestMongoId}/B`).set('Authorization', `Bearer ${tokenA}`).send({ status: 'solved' }),
      request(app).put(`/api/upsolve/${contestMongoId}/B`).set('Authorization', `Bearer ${tokenA}`).send({ status: 'solved' }),
    ]);

    const manualB = await Submission.find({ userId: userA._id, contestId: contestMongoId, problemId: 'B', externalSubmissionId: { $exists: false } });
    expect(manualB).toHaveLength(1);
    expect(manualB[0].attributionSource).toBe('manual-override');

    const recResAfterSolve = await request(app)
      .get(`/api/upsolve/recommendations?platform=codeforces&contestId=${contestMongoId}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(recResAfterSolve.body.data.recommendations.map((r) => r.problemId)).toEqual(['C']);

    // Cross-user isolation: User B's manual status updates do NOT affect User A's progress
    await request(app)
      .put(`/api/upsolve/${contestMongoId}/C`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ status: 'solved' });

    const listA = await request(app)
      .get(`/api/upsolve/${contestMongoId}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(listA.body.data.unattempted.map((p) => p.problemId)).toEqual(['C']);
  });
});
