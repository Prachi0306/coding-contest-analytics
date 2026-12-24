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
const Contest = require('../../src/models/Contest');
const SyncLog = require('../../src/models/SyncLog');
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const codeforcesService = require('../../src/services/codeforces.service');
const dataSyncService = require('../../src/services/dataSync.service');
const cronService = require('../../src/services/cron.service');
const syncController = require('../../src/controllers/sync.controller');
const contestController = require('../../src/controllers/contest.controller');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const redisConfig = require('../../src/config/redis');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

describe('Milestone 2 Track 4 Task 1: Backend Contest Integrity, Sync Ingestion & Cache Invalidation', () => {
  afterEach(async () => {
    codeforcesService._contestListCache = null;
    await resetAllRateLimiters();
    jest.restoreAllMocks();
  });

  describe('1. Codeforces getContestList phases & normalization', () => {
    it('includes PENDING_SYSTEM_TEST and SYSTEM_TEST phases and avoids synthesizing invalid fields', async () => {
      jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: [
            { id: 2101, name: 'Before Round', type: 'CF', phase: 'BEFORE', startTimeSeconds: 1900000000, durationSeconds: 7200 },
            { id: 2102, name: 'Coding Round', type: 'CF', phase: 'CODING', startTimeSeconds: 1800000000, durationSeconds: 7200 },
            { id: 2103, name: 'Pending Sys Round', type: 'ICPC', phase: 'PENDING_SYSTEM_TEST', startTimeSeconds: 1799990000, durationSeconds: 7200 },
            { id: 2104, name: 'Sys Test Round', type: 'IOI', phase: 'SYSTEM_TEST', startTimeSeconds: 1799980000, durationSeconds: 18000 },
            { id: 2105, name: 'Finished Round', type: 'CF', phase: 'FINISHED', startTimeSeconds: 1700000000, durationSeconds: 7200 },
            { id: 2106, name: 'Missing Time', type: 'CF', phase: 'BEFORE', startTimeSeconds: null, durationSeconds: 0 },
          ],
        },
      });

      const list = await codeforcesService.getContestList(false, { forceRefresh: true });
      const byId = Object.fromEntries(list.map((c) => [c.contestId, c]));

      expect(Object.keys(byId).map(Number)).toEqual([2101, 2102, 2103, 2104, 2105, 2106]);
      expect(byId[2103].phase).toBe('PENDING_SYSTEM_TEST');
      expect(byId[2104].phase).toBe('SYSTEM_TEST');
      expect(byId[2106].startTime).toBeNull();
      expect(byId[2106].duration).toBeNull();
      expect(byId[2106].durationFormatted).toBe('N/A');
    });
  });

  describe('2. Multi-platform ingestion validation (no invented timestamps or NaN durations)', () => {
    it('syncCodeforcesContests skips missing startTimes and non-positive/NaN durations without inventing current time', async () => {
      jest.spyOn(codeforcesService, 'getContestList').mockResolvedValue([
        { contestId: '101', name: 'Valid CF', type: 'CF', phase: 'SYSTEM_TEST', startTime: '2026-12-01T14:35:00.000Z', duration: 7200 },
        { contestId: '102', name: 'Missing Start', type: 'CF', phase: 'BEFORE', startTime: null, duration: 7200 },
        { contestId: '103', name: 'Bad Start', type: 'CF', phase: 'BEFORE', startTime: 'not-a-date', duration: 7200 },
        { contestId: '104', name: 'Zero Duration', type: 'CF', phase: 'CODING', startTime: '2026-12-02T14:35:00.000Z', duration: 0 },
        { contestId: '105', name: 'NaN Duration', type: 'CF', phase: 'FINISHED', startTime: '2026-12-03T14:35:00.000Z', duration: Number.NaN },
        { contestId: '106', name: '', type: 'CF', phase: 'FINISHED', startTime: '2026-12-04T14:35:00.000Z', duration: 7200 },
      ]);
      const bulkSpy = jest.spyOn(Contest, 'bulkUpsertContests').mockResolvedValue({ upsertedCount: 1, modifiedCount: 0 });

      const res = await dataSyncService.syncCodeforcesContests();

      expect(bulkSpy).toHaveBeenCalledTimes(1);
      const passedDocs = bulkSpy.mock.calls[0][0];
      expect(passedDocs).toHaveLength(1);
      expect(passedDocs[0]).toMatchObject({
        platform: 'codeforces',
        contestId: '101',
        name: 'Valid CF',
        phase: 'SYSTEM_TEST',
        duration: 7200,
      });
      expect(passedDocs[0].startTime).toEqual(new Date('2026-12-01T14:35:00.000Z'));
      expect(res).toMatchObject({ synced: 1, total: 1, skipped: 5 });
    });

    it('syncLeetCodeContests validates timestamps and durations and deduplicates overlapping contests', async () => {
      const futureSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
      jest.spyOn(axios, 'post').mockResolvedValue({
        data: {
          data: {
            topTwoContests: [
              { title: 'Weekly Contest 500', titleSlug: 'weekly-contest-500', startTime: futureSec, duration: 5400 },
              { title: 'Malformed LC Start', titleSlug: 'bad-lc-1', startTime: null, duration: 5400 },
              { title: 'Negative LC Dur', titleSlug: 'bad-lc-2', startTime: futureSec, duration: -100 },
            ],
            pastContests: {
              data: [
                { title: 'Weekly Contest 500', titleSlug: 'weekly-contest-500', startTime: futureSec, duration: 5400 },
                { title: 'Biweekly Contest 180', titleSlug: 'biweekly-contest-180', startTime: 1700000000, duration: 5400 },
                { title: 'Zero Start', titleSlug: 'bad-lc-3', startTime: 0, duration: 5400 },
              ],
            },
          },
        },
      });
      const bulkSpy = jest.spyOn(Contest, 'bulkUpsertContests').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

      const res = await dataSyncService.syncLeetCodeContests();

      expect(bulkSpy).toHaveBeenCalledTimes(1);
      const passedDocs = bulkSpy.mock.calls[0][0];
      expect(passedDocs).toHaveLength(2);
      expect(passedDocs.map((d) => d.contestId).sort()).toEqual(['biweekly-contest-180', 'weekly-contest-500']);
      expect(res).toEqual({ synced: 2, total: 2, skipped: 3 });
    });

    it('syncCodeChefContests validates ISO dates and numeric minute durations and skips invalid entries', async () => {
      jest.spyOn(axios, 'get').mockResolvedValue({
        data: {
          present_contests: [
            { contest_code: 'START200', contest_name: 'Starters 200', contest_start_date_iso: '2026-12-24T14:30:00Z', contest_duration: '120' },
          ],
          future_contests: [
            { contest_code: 'BAD_DATE', contest_name: 'Invalid Date CC', contest_start_date_iso: 'invalid-iso', contest_duration: '120' },
            { contest_code: 'BAD_DUR', contest_name: 'NaN Duration CC', contest_start_date_iso: '2026-12-28T14:30:00Z', contest_duration: 'abc' },
            { contest_code: 'ZERO_DUR', contest_name: 'Zero Duration CC', contest_start_date_iso: '2026-12-28T14:30:00Z', contest_duration: '0' },
          ],
          past_contests: [
            { contest_code: 'START200', contest_name: 'Starters 200 Duplicate', contest_start_date_iso: '2026-12-24T14:30:00Z', contest_duration: '120' },
            { contest_code: 'START199', contest_name: 'Starters 199', contest_start_date_iso: '2026-12-17T14:30:00Z', contest_duration: 150 },
          ],
        },
      });
      const bulkSpy = jest.spyOn(Contest, 'bulkUpsertContests').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

      const res = await dataSyncService.syncCodeChefContests();

      expect(bulkSpy).toHaveBeenCalledTimes(1);
      const passedDocs = bulkSpy.mock.calls[0][0];
      expect(passedDocs).toHaveLength(2);
      const start200 = passedDocs.find((d) => d.contestId === 'START200');
      const start199 = passedDocs.find((d) => d.contestId === 'START199');
      expect(start200).toMatchObject({ phase: 'CODING', duration: 7200, type: 'Starters' });
      expect(start199).toMatchObject({ phase: 'FINISHED', duration: 9000, type: 'Starters' });
      expect(res).toEqual({ synced: 2, total: 2, skipped: 3 });
    });
  });

  describe('3. Contest.bulkUpsertContests normalization & deduplication', () => {
    it('filters invalid entries, deduplicates within batch, and normalizes durationFormatted', async () => {
      const bulkWriteSpy = jest.spyOn(Contest, 'bulkWrite').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

      await Contest.bulkUpsertContests([
        { platform: 'Codeforces', contestId: 2050, name: 'Round 2050', startTime: new Date('2026-12-10T10:00:00Z'), duration: 7200, phase: 'BEFORE' },
        { platform: 'codeforces', contestId: '2050', name: 'Round 2050 Updated', startTime: new Date('2026-12-10T10:00:00Z'), duration: 8100, phase: 'CODING' },
        { platform: 'leetcode', contestId: 'weekly-401', name: 'Zero Dur Contest', startTime: new Date('2026-12-11T10:00:00Z'), duration: 0 },
        { platform: 'leetcode', contestId: 'bad-date', name: 'Bad Date', startTime: 'not-a-date', duration: 5400 },
        { platform: 'codechef', contestId: 'bad-dur', name: 'Bad Dur', startTime: new Date('2026-12-11T10:00:00Z'), duration: Number.NaN },
        { platform: 'codechef', contestId: 'neg-dur', name: 'Neg Dur', startTime: new Date('2026-12-11T10:00:00Z'), duration: -5 },
      ]);

      expect(bulkWriteSpy).toHaveBeenCalledTimes(1);
      const ops = bulkWriteSpy.mock.calls[0][0];
      expect(ops).toHaveLength(2);
      expect(ops[0].updateOne.update.$set).toMatchObject({
        platform: 'codeforces',
        contestId: '2050',
        name: 'Round 2050 Updated',
        duration: 8100,
        durationFormatted: '2h 15m',
        phase: 'CODING',
      });
      expect(ops[1].updateOne.update.$set).toMatchObject({
        platform: 'leetcode',
        contestId: 'weekly-401',
        duration: 0,
        durationFormatted: 'N/A',
      });
    });
  });

  describe('4. Contest cache invalidation isolation & error resilience + SyncLog lastSyncedAt', () => {
    it('clearContestCache invalidates only /api/contests keys across memory & Redis without touching other user caches', async () => {
      const app = createApp();
      jest.spyOn(User, 'findById').mockImplementation(async (id) => ({
        _id: id,
        id,
        isActive: true,
        isVerified: true,
        tokenVersion: 0,
        platformHandles: { codeforces: id === 'user_a' ? 'cf_a' : 'cf_b', leetcode: '', codechef: '' },
        handles: {},
      }));
      jest.spyOn(Contest, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(Contest, 'countDocuments').mockResolvedValue(0);
      jest.spyOn(UserStats, 'find').mockImplementation(() => ({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      }));

      const tokenA = generateAuthTokens({ _id: '507f1f77bcf86cd7994390a1', tokenVersion: 0 }).accessToken;
      const tokenB = generateAuthTokens({ _id: '507f1f77bcf86cd7994390b2', tokenVersion: 0 }).accessToken;

      // Populate contest caches (public, userA, userB) AND user profile caches (userA, userB)
      await request(app).get('/api/contests/categorized?platform=all');
      await request(app).get('/api/contests/categorized?platform=all').set('Authorization', `Bearer ${tokenA}`);
      await request(app).get('/api/contests/categorized?platform=all').set('Authorization', `Bearer ${tokenB}`);
      await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenA}`);
      await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenB}`);

      // Verify Redis key matching only targets /api/contests keys
      const delMock = jest.fn(async () => 2);
      const keysMock = jest.fn(async (pattern) => (
        pattern.startsWith('cache:public:')
          ? ['cache:public:/api/contests/categorized?platform=all']
          : ['cache:user:507f1f77bcf86cd7994390a1:/api/contests/categorized?platform=all']
      ));
      jest.spyOn(redisConfig, 'getRedisConnection').mockReturnValue({
        status: 'ready',
        keys: keysMock,
        del: delMock,
      });

      const contestFindBefore = Contest.find.mock.calls.length;
      const userStatsBefore = UserStats.find.mock.calls.length;

      jest.spyOn(cronService, 'syncContests').mockResolvedValue({ status: 'success', errors: [] });
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn(resolve) };
        syncController.syncContests({ user: { id: '507f1f77bcf86cd7994390a1' } }, res, resolve);
      });

      expect(keysMock).toHaveBeenCalledWith('cache:public:/api/contests*');
      expect(keysMock).toHaveBeenCalledWith('cache:user:*:/api/contests*');
      expect(delMock).toHaveBeenCalledTimes(2);

      // Re-fetching /api/contests misses cache and queries Contest DB, while /api/platforms/profile stays cached for both users
      redisConfig.getRedisConnection.mockReturnValue(null);
      await request(app).get('/api/contests/categorized?platform=all');
      await request(app).get('/api/contests/categorized?platform=all').set('Authorization', `Bearer ${tokenA}`);
      await request(app).get('/api/contests/categorized?platform=all').set('Authorization', `Bearer ${tokenB}`);
      expect(Contest.find.mock.calls.length).toBeGreaterThan(contestFindBefore);

      const profileFindCallsBefore = UserStats.find.mock.calls.length;
      await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenA}`);
      await request(app).get('/api/platforms/profile').set('Authorization', `Bearer ${tokenB}`);
      expect(UserStats.find.mock.calls.length).toBe(profileFindCallsBefore);
      expect(userStatsBefore).toBeLessThanOrEqual(profileFindCallsBefore);
    });

    it('syncContests succeeds cleanly even when contest cache invalidation throws', async () => {
      jest.spyOn(cronService, 'syncContests').mockResolvedValue({
        status: 'partial',
        durationMs: 120,
        results: { codeforces: { synced: 3 }, leetcode: null, codechef: { synced: 1 } },
        errors: [{ platform: 'leetcode', message: '429' }],
      });
      jest.spyOn(cacheMiddleware, 'clearContestCache').mockRejectedValue(new Error('Cache backend offline'));

      let payload;
      let statusArg;
      let nextErr = null;
      await new Promise((resolve) => {
        const res = {
          status: jest.fn((code) => {
            statusArg = code;
            return res;
          }),
          json: jest.fn((body) => {
            payload = body;
            resolve();
          }),
        };
        const next = jest.fn((err) => {
          nextErr = err;
          resolve();
        });
        syncController.syncContests({ user: { id: 'admin1' } }, res, next);
      });

      expect(nextErr).toBeNull();
      expect(statusArg).toBe(200);
      expect(payload.data).toMatchObject({ status: 'partial', durationMs: 120 });
    });

    it('getCategorizedContests exposes latest SyncLog createdAt as lastSyncedAt without internal error details', async () => {
      const syncDate = new Date('2026-12-24T06:00:00.000Z');
      jest.spyOn(Contest, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(Contest, 'countDocuments').mockResolvedValue(0);
      jest.spyOn(SyncLog, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue({ createdAt: syncDate, error: 'secret stack', details: { raw: 1 } }),
          }),
        }),
      });

      let payload;
      await new Promise((resolve) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn((b) => {
            payload = b;
            resolve();
          }),
        };
        contestController.getCategorizedContests({ query: {} }, res, resolve);
      });

      expect(payload.data.lastSyncedAt).toBe(syncDate.toISOString());
      expect(payload.data.error).toBeUndefined();
      expect(payload.data.details).toBeUndefined();
    });
  });
});
