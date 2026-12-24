jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const axios = require('axios');
const request = require('supertest');
const createApp = require('../../src/app');
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const Submission = require('../../src/models/Submission');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const userRepository = require('../../src/repositories/user.repository');
const authService = require('../../src/services/auth.service');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const leetcodeService = require('../../src/services/platforms/leetcode.service');
const codechefService = require('../../src/services/platforms/codechef.service');
const platformController = require('../../src/controllers/platform.controller');
const platformAggregator = require('../../src/services/platformAggregator.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const redisConfig = require('../../src/config/redis');
const queues = require('../../src/jobs/queues');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { authenticate } = require('../../src/middleware/auth');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

describe('Milestone 1: Handle Integrity, Platform Reliability, Password JWT Invalidation & Contracts', () => {
  afterEach(async () => {
    if (platformController.inFlightBackgroundRefreshes.size > 0) {
      await Promise.allSettled([...platformController.inFlightBackgroundRefreshes.values()]);
      platformController.inFlightBackgroundRefreshes.clear();
    }
    await resetAllRateLimiters();
    jest.restoreAllMocks();
  });

  describe('1. Handle-change data integrity (non-destructive history preservation)', () => {
    it('dataSyncService.preserveHandleHistory tags untagged UserStats & external Submissions without deleting manual records', async () => {
      const statsUpdateSpy = jest.spyOn(UserStats, 'updateMany').mockResolvedValue({ modifiedCount: 3 });
      const subUpdateSpy = jest.spyOn(Submission, 'updateMany').mockResolvedValue({ modifiedCount: 5 });

      const result = await dataSyncService.preserveHandleHistory(
        '507f1f77bcf86cd799439011',
        { codeforces: 'Old_CF', leetcode: 'Old_LC', codechef: '' },
        { codeforces: 'New_CF', leetcode: 'Old_LC', codechef: 'New_CC' }
      );

      expect(result).toEqual({
        userStatsTagged: 3,
        userStatsMarkedAmbiguous: 0,
        submissionsTagged: 5,
      });
      expect(statsUpdateSpy).toHaveBeenCalledTimes(1);
      expect(statsUpdateSpy).toHaveBeenCalledWith(
        {
          userId: '507f1f77bcf86cd799439011',
          platform: 'codeforces',
          attributionSource: { $ne: 'ambiguous-legacy' },
          $or: [{ handle: { $exists: false } }, { handle: '' }, { handle: null }],
        },
        { $set: { handle: 'old_cf', attributionSource: 'handle-change-backfill' } }
      );

      // Must restrict Submission backfill strictly to externalSubmissionId docs (never manual overrides)
      expect(subUpdateSpy).toHaveBeenCalledTimes(1);
      expect(subUpdateSpy).toHaveBeenCalledWith(
        {
          userId: '507f1f77bcf86cd799439011',
          externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
          attributionSource: { $ne: 'ambiguous-legacy' },
          $or: [{ handle: { $exists: false } }, { handle: '' }, { handle: null }],
        },
        { $set: { handle: 'old_cf', platform: 'codeforces', attributionSource: 'handle-change-backfill' } }
      );
    });

    it('dataSyncService.preserveHandleHistory preserves E11000 colliding untagged UserStats as ambiguous-legacy instead of failing', async () => {
      const dupErr = new Error('E11000 duplicate key error');
      dupErr.code = 11000;
      jest.spyOn(UserStats, 'updateMany').mockRejectedValue(dupErr);
      jest.spyOn(UserStats, 'find')
        .mockReturnValueOnce({
          select: () => ({
            lean: async () => [
              { _id: 'u_untagged_dup', contestId: '1900' },
              { _id: 'u_untagged_ok', contestId: '1901' },
            ],
          }),
        })
        .mockReturnValueOnce({
          select: () => ({
            lean: async () => [{ contestId: '1900' }],
          }),
        });
      const bulkSpy = jest.spyOn(UserStats, 'bulkWrite').mockResolvedValue({ modifiedCount: 2 });
      jest.spyOn(Submission, 'updateMany').mockResolvedValue({ modifiedCount: 0 });

      const result = await dataSyncService.preserveHandleHistory(
        '507f1f77bcf86cd799439011',
        { codeforces: 'Old_CF' },
        { codeforces: 'New_CF' }
      );

      expect(result).toEqual({
        userStatsTagged: 1,
        userStatsMarkedAmbiguous: 1,
        submissionsTagged: 0,
      });
      expect(bulkSpy).toHaveBeenCalledWith(
        [
          {
            updateOne: {
              filter: { _id: 'u_untagged_dup' },
              update: { $set: { handle: '', attributionSource: 'ambiguous-legacy' } },
            },
          },
          {
            updateOne: {
              filter: { _id: 'u_untagged_ok' },
              update: { $set: { handle: 'old_cf', attributionSource: 'handle-change-backfill' } },
            },
          },
        ],
        { ordered: false }
      );
    });

    it('platformController.getProfile filters stats strictly to the active handle', async () => {
      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: 'u1',
        platformHandles: { codeforces: 'New_CF', leetcode: '', codechef: '' },
        handles: {},
      });
      jest.spyOn(redisConfig, 'getRedisConnection').mockReturnValue(null);
      jest.spyOn(UserStats, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { platform: 'codeforces', handle: 'old_cf', contestId: '1900', newRating: 2400, timestamp: new Date('2025-01-01T00:00:00Z'), updatedAt: new Date() },
            { platform: 'codeforces', handle: 'new_cf', contestId: '1901', newRating: 1550, timestamp: new Date('2025-01-05T00:00:00Z'), updatedAt: new Date() },
          ]),
        }),
      });

      const res = await new Promise((resolve, reject) => {
        const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn(() => resolve(mockRes)) };
        platformController.getProfile({ user: { id: 'u1' } }, mockRes, reject);
      });

      const payload = res.json.mock.calls[0][0].data;
      expect(payload.platforms).toHaveLength(1);
      expect(payload.platforms[0]).toMatchObject({
        platform: 'codeforces',
        handle: 'New_CF',
        rating: 1550,
        maxRating: 1550,
      });
      expect(payload.platforms[0].contests.map((c) => c.contestId)).toEqual(['1901']);
    });

    it('upsolvingService preserves manual upsolve overrides across handle switches while isolating external submissions', async () => {
      jest.spyOn(Contest, 'findById').mockResolvedValue({
        _id: 'c1',
        platform: 'codeforces',
        startTime: new Date('2025-01-01T10:00:00Z'),
        duration: 7200,
      });
      jest.spyOn(Problem, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { _id: 'p1', problemId: 'A', name: 'Problem A', index: 'A', platform: 'codeforces' },
          { _id: 'p2', problemId: 'B', name: 'Problem B', index: 'B', platform: 'codeforces' },
        ]),
      });
      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          // Old handle participated & solved A during contest
          { externalSubmissionId: '101', problemId: 'A', handle: 'old_cf', verdict: 'OK', isDuringContest: true, timestamp: new Date('2025-01-01T10:15:00Z') },
          // New handle also participated & only attempted A
          { externalSubmissionId: '202', problemId: 'A', handle: 'new_cf', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2025-01-01T10:20:00Z') },
          // User manually marked Problem B solved (no externalSubmissionId)
          { externalSubmissionId: undefined, problemId: 'B', handle: '', verdict: 'OK', isDuringContest: false, timestamp: new Date('2025-01-02T10:00:00Z') },
        ]),
      });

      const listNew = await upsolvingService.getUpsolveList('u1', 'c1', { activeHandle: 'new_cf' });
      expect(listNew.participated).toBe(true);
      expect(listNew.solvedDuringContest).toEqual([]);
      expect(listNew.unsolved.map((p) => p.problemId)).toEqual(['A']);
      expect(listNew.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']); // manual override preserved!

      // Switching back to old_cf restores old_cf's historical data immediately
      const listOld = await upsolvingService.getUpsolveList('u1', 'c1', { activeHandle: 'old_cf' });
      expect(listOld.solvedDuringContest.map((p) => p.problemId)).toEqual(['A']);
      expect(listOld.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']);

      // Switching to non-participating handle cf_never still keeps manual override B visible!
      const listNever = await upsolvingService.getUpsolveList('u1', 'c1', { activeHandle: 'cf_never' });
      expect(listNever.participated).toBe(true);
      expect(listNever.participatedDuringContest).toBe(false);
      expect(listNever.hasManualOverrides).toBe(true);
      expect(listNever.solvedDuringContest).toEqual([]);
      expect(listNever.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']);
    });

    it('persistPlatformStats preserves zero ratings and keeps null/unavailable ratings as null instead of 0', async () => {
      const bulkSpy = jest.spyOn(UserStats, 'bulkUpsertStats').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

      await dataSyncService.persistPlatformStats('507f1f77bcf86cd799439011', {
        platform: 'leetcode',
        handle: 'lc_zero',
        status: 'success',
        contests: [
          { contestId: 'weekly-400', contestName: 'W400', rating: 0, oldRating: 0, ratingChange: 0, timestamp: '2025-01-01T00:00:00Z' },
          { contestId: 'weekly-401', contestName: 'W401', rating: null, newRating: null, oldRating: null, ratingChange: null, timestamp: '2025-01-08T00:00:00Z' },
        ],
      });

      const ops = bulkSpy.mock.calls[0][0];
      expect(ops[0].handle).toBe('lc_zero');
      expect(ops[0].newRating).toBe(0);
      expect(ops[1].newRating).toBeNull();
      expect(ops[1].ratingChange).toBeNull();
    });
  });

  describe('2. LeetCode failure-status & zero-rating fixes', () => {
    it('returns status failed when LeetCode GraphQL profile query rejects (no silent empty success)', async () => {
      jest.spyOn(axios, 'post').mockRejectedValue(new Error('Request failed with status code 429'));
      const res = await leetcodeService.fetchProfile('lc_user');

      expect(res.status).toBe('failed');
      expect(res.error).toMatch(/429|failed/i);
    });

    it('preserves real zero rating on LeetCode profile and contest entries', async () => {
      jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
        if (body.query.includes('getUserProfile')) {
          return {
            data: { data: { matchedUser: { username: 'zero_user', submitStatsGlobal: { acSubmissionNum: [] }, tagProblemCounts: {} } } },
          };
        }
        return {
          data: {
            data: {
              userContestRanking: { rating: 0 },
              userContestRankingHistory: [
                {
                  attended: true,
                  rating: 0,
                  ranking: 5000,
                  contest: { title: 'Weekly Contest 405', titleSlug: 'weekly-contest-405', startTime: 1718000000 },
                },
              ],
            },
          },
        };
      });

      const res = await leetcodeService.fetchProfile('zero_user');
      expect(res.status).toBe('success');
      expect(res.rating).toBe(0);
      expect(res.maxRating).toBe(0);
      expect(res.contests[0].newRating).toBe(0);
    });
  });

  describe('3. CodeChef unrated-profile & retry improvements', () => {
    it('treats valid unrated CodeChef user HTML as success with null rating', async () => {
      const unratedHtml = `
        <html><body>
          <section class="user-details-container">
            <h1>Test User (@unrated_cc)</h1>
            <div>Problems Solved: 0</div>
          </section>
        </body></html>
      `;
      jest.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: unratedHtml });

      const res = await codechefService.fetchProfile('unrated_cc');
      expect(res.status).toBe('success');
      expect(res.rating).toBeNull();
      expect(res.maxRating).toBeNull();
      expect(res.contests).toEqual([]);
    });

    it('fails cleanly on 404 without claiming Cloudflare and retries transient 500 errors', async () => {
      const getSpy = jest.spyOn(axios, 'get');
      const err404 = new Error('Not Found');
      err404.response = { status: 404 };
      getSpy.mockRejectedValueOnce(err404);

      const missingRes = await codechefService.fetchProfile('nonexistent_cc');
      expect(missingRes.status).toBe('failed');
      expect(missingRes.error).toMatch(/not found/i);
      expect(getSpy).toHaveBeenCalledTimes(1);

      getSpy.mockClear();
      const err500 = new Error('Upstream 500');
      err500.response = { status: 500 };
      getSpy
        .mockRejectedValueOnce(err500)
        .mockResolvedValueOnce({ status: 200, data: '<div class="rating-number">1620</div><div>Highest Rating 1650</div>' });

      const recovered = await codechefService.fetchProfile('retry_cc');
      expect(recovered.status).toBe('success');
      expect(recovered.rating).toBe(1620);
      expect(getSpy).toHaveBeenCalledTimes(2);
    });

    it('reports Cloudflare challenge distinctly from unrated or missing users', async () => {
      jest.spyOn(axios, 'get').mockResolvedValue({
        status: 200,
        data: '<html><title>Just a moment...</title><div>cf-browser-verification</div></html>',
      });

      const res = await codechefService.fetchProfile('blocked_cc');
      expect(res.status).toBe('failed');
      expect(res.error).toMatch(/cloudflare|rate limited/i);
    });
  });

  describe('4. Password-change JWT invalidation & API Contracts', () => {
    it('invalidates prior JWTs immediately when tokenVersion increments or passwordChangedAt advances', async () => {
      const oldToken = generateAuthTokens({
        _id: '507f1f77bcf86cd799439011',
        email: 'u@example.com',
        username: 'u1',
        tokenVersion: 0,
      }).accessToken;

      const newToken = generateAuthTokens({
        _id: '507f1f77bcf86cd799439011',
        email: 'u@example.com',
        username: 'u1',
        tokenVersion: 1,
      }).accessToken;

      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439011',
        email: 'u@example.com',
        username: 'u1',
        isActive: true,
        tokenVersion: 1,
        passwordChangedAt: new Date(),
      });

      await new Promise((resolve) => {
        const next = (err) => {
          expect(err).toBeDefined();
          expect(err.statusCode).toBe(401);
          resolve();
        };
        authenticate({ headers: { authorization: `Bearer ${oldToken}` } }, {}, next);
      });

      await new Promise((resolve, reject) => {
        const req = { headers: { authorization: `Bearer ${newToken}` } };
        authenticate(req, {}, (err) => {
          if (err) return reject(err);
          expect(req.user.id).toBe('507f1f77bcf86cd799439011');
          resolve();
        });
      });

      const userDoc = new User({
        email: 'sec@example.com',
        username: 'sec_check',
        password: 'Password123',
        tokenVersion: 2,
        passwordChangedAt: new Date(),
      });
      const json = userDoc.toJSON();
      expect(json.tokenVersion).toBeUndefined();
      expect(json.passwordChangedAt).toBeUndefined();
    });

    it('enforces API contracts for GET /api/contests, PUT /api/auth/change-password, POST /api/sync/my-ratings, and GET /api/leaderboard', async () => {
      const app = createApp({ trustProxy: 1 });
      const userId = '507f1f77bcf86cd799439011';
      let activeTokenVersion = 0;

      jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();
      jest.spyOn(userRepository, 'findById').mockImplementation(async (id) => {
        if (String(id) !== userId) return null;
        return {
          _id: userId,
          email: 'a@example.com',
          username: 'user_a',
          isActive: true,
          tokenVersion: activeTokenVersion,
          platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
          handles: {},
          comparePassword: async (pw) => pw === 'Password123',
          toJSON() {
            return { _id: userId, email: 'a@example.com', username: 'user_a' };
          },
        };
      });
      jest.spyOn(userRepository, 'updatePassword').mockImplementation(async () => {
        activeTokenVersion += 1;
        return { _id: userId, email: 'a@example.com', username: 'user_a', tokenVersion: activeTokenVersion };
      });

      const token0 = generateAuthTokens({ _id: userId, email: 'a@example.com', username: 'user_a', tokenVersion: 0 }).accessToken;

      // Change password returns fresh token and invalidates token0 immediately
      const cpRes = await request(app)
        .put('/api/auth/change-password')
        .set('Authorization', `Bearer ${token0}`)
        .send({
          currentPassword: 'Password123',
          newPassword: 'NewPassword123!',
          confirmNewPassword: 'NewPassword123!',
        });
      expect(cpRes.status).toBe(200);
      expect(cpRes.body.data.tokens.accessToken).toBeTruthy();

      const oldTokenAttempt = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token0}`);
      expect(oldTokenAttempt.status).toBe(401);

      const newTokenAttempt = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${cpRes.body.data.tokens.accessToken}`);
      expect(newTokenAttempt.status).toBe(200);

      // GET /api/contests rejects limit > 100 and accepts valid query
      const badContests = await request(app).get('/api/contests?platform=codeforces&limit=500');
      expect(badContests.status).toBe(422);

      jest.spyOn(Contest, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([{ contestId: '1900', name: 'R900' }]) }),
          }),
        }),
      });
      jest.spyOn(Contest, 'countDocuments').mockResolvedValue(1);
      const okContests = await request(app).get('/api/contests?platform=codeforces&limit=50&search=R900');
      expect(okContests.status).toBe(200);
      expect(okContests.body.data).toHaveProperty('contests');
      expect(okContests.body.data).toHaveProperty('pagination');

      // POST /api/sync/my-ratings contract (fallback 200)
      jest.spyOn(queues, 'addPlatformSyncJob').mockRejectedValue(Object.assign(new Error('Workers inactive'), { code: 'ERR_WORKERS_INACTIVE' }));
      jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({ status: 'success', platform: 'codeforces', handle: 'tourist', contests: [], submissions: [] });
      jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
      jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });

      const syncRes = await request(app)
        .post('/api/sync/my-ratings')
        .set('Authorization', `Bearer ${cpRes.body.data.tokens.accessToken}`);
      expect(syncRes.status).toBe(200);
      expect(syncRes.body.data).toMatchObject({
        partial: false,
        queuedPlatforms: [],
        syncedPlatforms: ['codeforces'],
        failedPlatforms: [],
      });

      // GET /api/leaderboard contract
      jest.spyOn(UserStats, 'getLeaderboard').mockResolvedValue([]);
      const lbRes = await request(app).get('/api/leaderboard?platform=codeforces&limit=20');
      expect(lbRes.status).toBe(200);
      expect(lbRes.body.data).toMatchObject({ platform: 'codeforces', total: 0, leaderboard: [] });
    });

    it('optionalAuth treats pre-password-change JWT as anonymous on GET /api/contests/categorized', async () => {
      const { optionalAuth } = require('../../src/middleware/auth');
      const express = require('express');
      const testApp = express();
      testApp.get('/opt', optionalAuth, (req, res) => {
        res.json({ authenticated: Boolean(req.user), userId: req.user?.id || null });
      });

      const oldToken = generateAuthTokens({
        _id: '507f1f77bcf86cd799439011',
        email: 'a@example.com',
        username: 'user_a',
        tokenVersion: 0,
      }).accessToken;

      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439011',
        email: 'a@example.com',
        username: 'user_a',
        isActive: true,
        tokenVersion: 1,
        passwordChangedAt: new Date(),
      });

      const anonRes = await request(testApp)
        .get('/opt')
        .set('Authorization', `Bearer ${oldToken}`);
      expect(anonRes.status).toBe(200);
      expect(anonRes.body).toEqual({ authenticated: false, userId: null });
    });
  });
});
