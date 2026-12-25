const Contest = require('../../src/models/Contest');
const User = require('../../src/models/User');
const userRepository = require('../../src/repositories/user.repository');
const redisConfig = require('../../src/config/redis');
const codeforcesService = require('../../src/services/codeforces.service');
const codeforcesPlatform = require('../../src/services/platforms/codeforces.service');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const cronService = require('../../src/services/cron.service');

describe('CCA-202: Codeforces API Throttling & Contest Lookup Optimization', () => {
  const originalSettings = {
    minRequestInterval: codeforcesService.minRequestInterval,
    maxConcurrent: codeforcesService.maxConcurrent,
    maxRetries: codeforcesService.maxRetries,
    retryDelay: codeforcesService.retryDelay,
  };

  function resetCfState() {
    codeforcesService.minRequestInterval = 25;
    codeforcesService.maxConcurrent = 2;
    codeforcesService.maxRetries = 2;
    codeforcesService.retryDelay = 10;
    codeforcesService.activeRequests = 0;
    codeforcesService.requestQueue = [];
    codeforcesService._pacingTail = Promise.resolve();
    codeforcesService._lastDispatchedAt = 0;
    codeforcesService._inFlight.clear();
    codeforcesService._contestListCache = null;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    resetCfState();
    jest.spyOn(redisConfig, 'getRedisConnection').mockReturnValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    codeforcesService.minRequestInterval = originalSettings.minRequestInterval;
    codeforcesService.maxConcurrent = originalSettings.maxConcurrent;
    codeforcesService.maxRetries = originalSettings.maxRetries;
    codeforcesService.retryDelay = originalSettings.retryDelay;
    codeforcesService._contestListCache = null;
    codeforcesService._inFlight.clear();
  });

  describe('Throttling, concurrency bounds, Redis pacing & coalescing', () => {
    it('paces concurrent distinct requests and caps active concurrency', async () => {
      codeforcesService.minRequestInterval = 50;
      codeforcesService.maxConcurrent = 2;

      let active = 0;
      let maxObservedConcurrent = 0;
      const startTimes = [];

      jest.spyOn(codeforcesService.client, 'get').mockImplementation(async (_endpoint, { params }) => {
        active += 1;
        maxObservedConcurrent = Math.max(maxObservedConcurrent, active);
        startTimes.push(Date.now());
        await new Promise((r) => setTimeout(r, 40));
        active -= 1;
        return {
          data: {
            status: 'OK',
            result: [{ handle: params.handles, rating: 1500, maxRating: 1600 }],
          },
        };
      });

      const results = await Promise.all([
        codeforcesService.getUserInfo('user1'),
        codeforcesService.getUserInfo('user2'),
        codeforcesService.getUserInfo('user3'),
        codeforcesService.getUserInfo('user4'),
        codeforcesService.getUserInfo('user5'),
      ]);

      expect(results).toHaveLength(5);
      expect(maxObservedConcurrent).toBeLessThanOrEqual(2);
      expect(startTimes).toHaveLength(5);
      expect(startTimes[4] - startTimes[0]).toBeGreaterThanOrEqual(160);
      for (let i = 1; i < startTimes.length; i++) {
        expect(startTimes[i] - startTimes[i - 1]).toBeGreaterThanOrEqual(35);
      }
    });

    it('reuses Redis for distributed pacing when ready, and falls back gracefully when Redis fails', async () => {
      const evalMock = jest.fn().mockResolvedValue(0);
      jest.spyOn(redisConfig, 'getRedisConnection').mockReturnValue({
        status: 'ready',
        eval: evalMock,
        get: jest.fn().mockResolvedValue(null),
        setex: jest.fn().mockResolvedValue('OK'),
      });

      jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: { status: 'OK', result: [{ handle: 'tourist', rating: 3800, maxRating: 3900 }] },
      });

      const info = await codeforcesService.getUserInfo('tourist');
      expect(info.handle).toBe('tourist');
      expect(evalMock).toHaveBeenCalledTimes(1);

      evalMock.mockRejectedValue(new Error('Connection is closed'));
      const info2 = await codeforcesService.getUserInfo('petr');
      expect(info2.rating).toBe(3800);
    });

    it('coalesces simultaneous identical requests into one HTTP call', async () => {
      let httpCalls = 0;
      jest.spyOn(codeforcesService.client, 'get').mockImplementation(async () => {
        httpCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {
          data: {
            status: 'OK',
            result: [{ handle: 'tourist', rating: 3800, maxRating: 3900 }],
          },
        };
      });

      const [r1, r2, r3] = await Promise.all([
        codeforcesService.getUserInfo('tourist'),
        codeforcesService.getUserInfo('tourist'),
        codeforcesService.getUserInfo('tourist'),
      ]);

      expect(httpCalls).toBe(1);
      expect(r1.handle).toBe('tourist');
      expect(r2.handle).toBe('tourist');
      expect(r3.handle).toBe('tourist');
    });
  });

  describe('HTTP 429, transient failures, malformed payloads & permanent failures', () => {
    it('retries HTTP 429 with bounded retries and succeeds on recovery', async () => {
      codeforcesService.maxRetries = 2;
      codeforcesService.retryDelay = 5;

      const err429 = Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, headers: { 'retry-after': '0' }, data: {} },
      });

      const getSpy = jest
        .spyOn(codeforcesService.client, 'get')
        .mockRejectedValueOnce(err429)
        .mockRejectedValueOnce(err429)
        .mockResolvedValueOnce({
          data: { status: 'OK', result: [{ handle: 'tourist', rating: 3800 }] },
        });

      const res = await codeforcesService.getUserInfo('tourist');
      expect(getSpy).toHaveBeenCalledTimes(3);
      expect(res.rating).toBe(3800);
    });

    it('throws 429 AppError after exhausting bounded retries on persistent 429', async () => {
      codeforcesService.maxRetries = 2;
      codeforcesService.retryDelay = 5;

      const err429 = Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, headers: {}, data: {} },
      });
      const getSpy = jest.spyOn(codeforcesService.client, 'get').mockRejectedValue(err429);

      await expect(codeforcesService.getUserInfo('tourist')).rejects.toMatchObject({
        statusCode: 429,
      });
      expect(getSpy).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    });

    it('retries transient 503/timeouts/malformed responses and throws 503 when exhausted', async () => {
      codeforcesService.maxRetries = 2;
      codeforcesService.retryDelay = 5;

      const timeoutErr = Object.assign(new Error('timeout of 15000ms exceeded'), {
        code: 'ETIMEDOUT',
      });
      const getSpy = jest
        .spyOn(codeforcesService.client, 'get')
        .mockResolvedValueOnce({ data: '<html>Cloudflare challenge</html>' })
        .mockRejectedValueOnce(timeoutErr)
        .mockRejectedValueOnce({ response: { status: 503, data: {} }, message: 'Service Unavailable' });

      await expect(codeforcesService.getUserRatingHistory('tourist')).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(getSpy).toHaveBeenCalledTimes(3);
    });

    it('does NOT retry permanent 400, 404, or Codeforces FAILED not-found domain errors', async () => {
      codeforcesService.maxRetries = 3;

      const err404 = Object.assign(new Error('Not Found'), {
        response: { status: 404, data: { comment: 'handles: User not found' } },
      });
      const getSpy = jest.spyOn(codeforcesService.client, 'get').mockRejectedValueOnce(err404);
      await expect(codeforcesService.getUserInfo('nonexistent')).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(getSpy).toHaveBeenCalledTimes(1);

      getSpy.mockResolvedValueOnce({
        data: { status: 'FAILED', comment: 'handles: User with handle bad_user not found' },
      });
      await expect(codeforcesService.getUserInfo('bad_user')).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(getSpy).toHaveBeenCalledTimes(2);

      const err400 = Object.assign(new Error('Bad Request'), {
        response: { status: 400, data: { comment: 'handle: Field should contain only Latin letters' } },
      });
      getSpy.mockRejectedValueOnce(err400);
      await expect(codeforcesService.getUserInfo('invalid!!')).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(getSpy).toHaveBeenCalledTimes(3);

      // Permanent error in CronService._retry does not retry
      const cronFn = jest.fn().mockRejectedValue(Object.assign(new Error('Bad handle'), { statusCode: 400 }));
      await expect(cronService._retry(cronFn, 'Test', 2)).rejects.toMatchObject({ statusCode: 400 });
      expect(cronFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('Contest lookup optimization & deduplication', () => {
    it('getContestDetailsAndProblems uses single anonymous /contest.standings GET with contestId only for non-gym contests', async () => {
      const getSpy = jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: {
            contest: {
              id: 2050,
              name: 'Codeforces Round 991 (Div. 3)',
              type: 'ICPC',
              phase: 'FINISHED',
              startTimeSeconds: 1733409300,
              durationSeconds: 8100,
            },
            problems: [
              { contestId: 2050, index: 'A', name: 'Line Breaks', rating: 800, tags: ['strings'] },
              { contestId: 2050, index: 'B', name: 'Transfusion', rating: 1100, tags: ['math'] },
            ],
            rows: [],
          },
        },
      });
      const listSpy = jest.spyOn(codeforcesService, 'getContestList');

      const details = await codeforcesService.getContestDetailsAndProblems(2050);

      expect(listSpy).not.toHaveBeenCalled();
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith('/contest.standings', {
        params: { contestId: 2050 },
      });
      expect(getSpy.mock.calls[0][1].params.from).toBeUndefined();
      expect(getSpy.mock.calls[0][1].params.count).toBeUndefined();
      expect(getSpy.mock.calls[0][1].params.apiKey).toBeUndefined();
      expect(getSpy.mock.calls[0][1].headers).toBeUndefined();
      expect(details.contest.contestId).toBe(2050);
      expect(details.contest.name).toBe('Codeforces Round 991 (Div. 3)');
      expect(details.problems).toHaveLength(2);
    });

    it('getContestDetailsAndProblems preserves from/count parameters for gym contests', async () => {
      const getSpy = jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: {
            contest: {
              id: 100500,
              name: '2014 Gym Contest',
              type: 'ICPC',
              phase: 'FINISHED',
              startTimeSeconds: 1410000000,
              durationSeconds: 18000,
            },
            problems: [
              { contestId: 100500, index: 'A', name: 'Problem A', tags: [] },
            ],
            rows: [],
          },
        },
      });

      const detailsByFlag = await codeforcesService.getContestDetailsAndProblems(9001, { gym: true });
      const detailsById = await codeforcesService.getContestDetailsAndProblems(100500);

      expect(getSpy).toHaveBeenNthCalledWith(1, '/contest.standings', {
        params: { contestId: 9001, from: 1, count: 1 },
      });
      expect(getSpy).toHaveBeenNthCalledWith(2, '/contest.standings', {
        params: { contestId: 100500, from: 1, count: 1 },
      });
      expect(detailsById.problems).toHaveLength(1);
      expect(detailsByFlag.problems).toHaveLength(1);
    });

    it('falls back to MongoDB Contest lookup before calling /contest.list when standings omits contest metadata', async () => {
      jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: {
            problems: [{ contestId: 1900, index: 'A', name: 'Cover in Water' }],
          },
        },
      });
      const dbLean = jest.fn().mockResolvedValue({
        contestId: '1900',
        name: 'Codeforces Round 911 (Div. 2)',
        type: 'CF',
        phase: 'FINISHED',
        startTime: new Date('2023-11-26T14:35:00.000Z'),
        duration: 7200,
      });
      const findDbSpy = jest.spyOn(Contest, 'findByPlatformAndId').mockReturnValue({ lean: dbLean });
      const listSpy = jest.spyOn(codeforcesService, 'getContestList');

      const details = await codeforcesService.getContestDetailsAndProblems(1900);

      expect(findDbSpy).toHaveBeenCalledWith('codeforces', '1900');
      expect(listSpy).not.toHaveBeenCalled();
      expect(details.contest.name).toBe('Codeforces Round 911 (Div. 2)');
    });

    it('caches getContestList(false) across repeated lookups and bypasses cache when forceRefresh is true', async () => {
      const getSpy = jest.spyOn(codeforcesService.client, 'get').mockResolvedValue({
        data: {
          status: 'OK',
          result: [
            { id: 1, name: 'Round 1', type: 'CF', phase: 'FINISHED', startTimeSeconds: 1700000000, durationSeconds: 7200 },
          ],
        },
      });

      const first = await codeforcesService.getContestList(false);
      const second = await codeforcesService.getContestList(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);

      await codeforcesService.getContestList(false, { forceRefresh: true });
      expect(getSpy).toHaveBeenCalledTimes(2);
    });

    it('Contest.findByPlatformAndIds deduplicates IDs cleanly and upsolving.persistSyncedSubmissions uses projected lean lookup', async () => {
      const leanMock = jest.fn().mockResolvedValue([{ _id: 'c1', contestId: '1900' }]);
      const selectMock = jest.fn().mockReturnValue({ lean: leanMock });
      const findSpy = jest.spyOn(Contest, 'find').mockReturnValue({ select: selectMock });

      const result = await Contest.findByPlatformAndIds('CODEFORCES', ['1900', '1900', '', null, ' 1900 '], '_id contestId');

      expect(findSpy).toHaveBeenCalledWith({
        platform: 'codeforces',
        contestId: { $in: ['1900'] },
      });
      expect(selectMock).toHaveBeenCalledWith('_id contestId');
      expect(result).toEqual([{ _id: 'c1', contestId: '1900' }]);

      jest.spyOn(Contest, 'findByPlatformAndIds').mockResolvedValue([]);
      const emptyRes = await upsolvingService.persistSyncedSubmissions('u1', {
        platform: 'codeforces',
        submissions: [{ submissionId: 1, contestId: 9999, problem: { contestId: 9999, index: 'A' } }],
      });
      expect(emptyRes).toEqual({ problemsUpserted: 0, submissionsUpserted: 0 });
    });

    it('Contest schema includes platform+phase+startTime compound index', () => {
      const indexes = Contest.schema.indexes();
      const hasPhaseIndex = indexes.some(
        ([fields]) => fields.platform === 1 && fields.phase === 1 && fields.startTime === -1
      );
      expect(hasPhaseIndex).toBe(true);
    });
  });

  describe('Multi-user sync isolation & failure integrity', () => {
    it('does not silently mark failed Codeforces API calls as status=success in fetchProfile', async () => {
      codeforcesService.maxRetries = 0;

      jest.spyOn(codeforcesService.client, 'get').mockRejectedValue(
        Object.assign(new Error('Too Many Requests'), {
          response: { status: 429, headers: {}, data: {} },
        })
      );

      const profile = await codeforcesPlatform.fetchProfile('tourist');
      expect(profile.status).toBe('failed');
      expect(profile.error).toMatch(/rate limit|unavailable|failed/i);
    });

    it('simultaneous multi-user profile sync isolates a failing user from succeeding users cleanly', async () => {
      codeforcesService.maxRetries = 0;
      codeforcesService.minRequestInterval = 15;

      jest.spyOn(codeforcesService.client, 'get').mockImplementation(async (endpoint, { params }) => {
        const handle = params.handle || params.handles;
        if (handle === 'missing_user') {
          const err = new Error('Not found');
          err.response = { status: 404, data: { comment: 'handles: User with handle missing_user not found' } };
          throw err;
        }
        if (endpoint === '/user.info') {
          return { data: { status: 'OK', result: [{ handle, rating: 1800, maxRating: 1900 }] } };
        }
        return { data: { status: 'OK', result: [] } };
      });

      const [resOk1, resFail, resOk2] = await Promise.all([
        codeforcesPlatform.fetchProfile('alice'),
        codeforcesPlatform.fetchProfile('missing_user'),
        codeforcesPlatform.fetchProfile('bob'),
      ]);

      expect(resOk1.status).toBe('success');
      expect(resOk1.rating).toBe(1800);
      expect(resFail.status).toBe('failed');
      expect(resFail.error).toBeTruthy();
      expect(resOk2.status).toBe('success');
      expect(resOk2.rating).toBe(1800);
    });

    it('dataSyncService.syncAllUsers isolates one failed user without aborting remaining users', async () => {
      const users = [
        { _id: 'u1', username: 'user1', platformHandles: { codeforces: 'bad_user' }, handles: {} },
        { _id: 'u2', username: 'user2', platformHandles: { codeforces: 'good_user' }, handles: {} },
      ];
      jest.spyOn(User, 'find').mockReturnValue({ select: jest.fn().mockResolvedValue(users) });
      jest.spyOn(userRepository, 'findById').mockResolvedValue({ _id: 'u2' });
      jest.spyOn(dataSyncService, 'syncUserRatingHistory')
        .mockRejectedValueOnce(new Error('Codeforces API rate limit exceeded'))
        .mockResolvedValueOnce({ synced: 3, total: 3 });

      const result = await dataSyncService.syncAllUsers();

      expect(result.totalUsers).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.synced).toBe(1);
      expect(result.details[0]).toMatchObject({ username: 'user1', status: 'failed' });
      expect(result.details[1]).toMatchObject({ username: 'user2', status: 'success', synced: 3 });
    });
  });
});
