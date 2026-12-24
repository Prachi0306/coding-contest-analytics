jest.mock('../../src/jobs/queues', () => {
  const actual = jest.requireActual('../../src/jobs/queues');
  return {
    ...actual,
    addPlatformSyncJob: jest.fn(),
    getJobStatus: jest.fn(),
  };
});

const syncController = require('../../src/controllers/sync.controller');
const userRepository = require('../../src/repositories/user.repository');
const queues = require('../../src/jobs/queues');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const platformAggregator = require('../../src/services/platformAggregator.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const Submission = require('../../src/models/Submission');

describe('syncController.syncMyRatings: BullMQ Job States & Redis-Unavailable Fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function invokeSyncMyRatings(req) {
    return new Promise((resolve) => {
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn((payload) => {
          resolve({ res, next, payload });
        }),
      };
      const next = jest.fn((err) => {
        resolve({ res, next, err });
      });
      syncController.syncMyRatings(req, res, next);
    });
  }

  it('Redis connection failure (ECONNREFUSED/ETIMEDOUT/MaxRetriesPerRequestError) skips getJobStatus and runs fallback', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });

    const connErr = new Error('Reached the max retries per request limit (which is 3).');
    connErr.name = 'MaxRetriesPerRequestError';
    queues.addPlatformSyncJob.mockRejectedValue(connErr);

    const cfProfile = {
      platform: 'codeforces',
      status: 'success',
      contests: [{ contestId: '1900', rating: 2000, timestamp: '2025-01-01T00:00:00Z' }],
      submissions: [{ submissionId: 111, contestId: 1900, problem: { contestId: 1900, index: 'A' }, verdict: 'OK' }],
    };
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue(cfProfile);
    const statsSpy = jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(1);
    const upsolveSpy = jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 1, submissionsUpserted: 1 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, next } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(next).not.toHaveBeenCalled();
    expect(queues.getJobStatus).not.toHaveBeenCalled();
    expect(statsSpy).toHaveBeenCalledWith('user1', cfProfile);
    expect(upsolveSpy).toHaveBeenCalledWith('user1', cfProfile);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          partial: false,
          queuedPlatforms: [],
          syncedPlatforms: ['codeforces'],
          failedPlatforms: [],
        }),
      })
    );
  });

  it('non-connection queue error still checks getJobStatus and skips fallback for active, waiting, and delayed jobs', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: 'lc1', codechef: 'cc1' },
      handles: {},
    });
    queues.addPlatformSyncJob.mockRejectedValue(new Error('Job lock error'));
    queues.getJobStatus.mockImplementation(async (_uid, platform) => {
      if (platform === 'codeforces') return { state: 'active' };
      if (platform === 'leetcode') return { state: 'waiting' };
      return { state: 'delayed' };
    });
    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(queues.getJobStatus).toHaveBeenCalledTimes(3);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          queuedPlatforms: ['codeforces', 'leetcode', 'codechef'],
          newlyQueuedPlatforms: [],
          alreadyRunningPlatforms: ['codeforces', 'leetcode', 'codechef'],
          syncedPlatforms: [],
          failedPlatforms: [],
          platformStatus: expect.objectContaining({
            codeforces: expect.objectContaining({ status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'active' }),
            leetcode: expect.objectContaining({ status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'waiting' }),
            codechef: expect.objectContaining({ status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'delayed' }),
          }),
        }),
      })
    );
  });

  it('retained completed job from an earlier sync triggers a fresh fallback instead of pretending today sync ran', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    queues.addPlatformSyncJob.mockRejectedValue(new Error('Queue job conflict'));
    queues.getJobStatus.mockResolvedValue({ state: 'completed' });

    const cfProfile = {
      platform: 'codeforces',
      status: 'success',
      contests: [{ contestId: '1900', rating: 2000, timestamp: '2025-01-01T00:00:00Z' }],
      submissions: [],
    };
    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue(cfProfile);
    const statsSpy = jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(1);
    jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(queues.getJobStatus).toHaveBeenCalledWith('user1', 'codeforces');
    expect(fetchSpy).toHaveBeenCalledWith('codeforces', 'tourist');
    expect(statsSpy).toHaveBeenCalledWith('user1', cfProfile);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          queuedPlatforms: [],
          syncedPlatforms: ['codeforces'],
          failedPlatforms: [],
        }),
      })
    );
  });

  it('failed, missing (null), and unknown job states trigger fallback', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'cf1', leetcode: 'lc1', codechef: 'cc1' },
      handles: {},
    });
    queues.addPlatformSyncJob.mockRejectedValue(new Error('Queue command failure'));
    queues.getJobStatus.mockImplementation(async (_uid, platform) => {
      if (platform === 'codeforces') return { state: 'failed' };
      if (platform === 'leetcode') return null;
      return { state: 'unknown' };
    });

    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile').mockImplementation(async (platform) => ({
      platform,
      status: 'success',
      contests: [],
      submissions: [],
    }));
    jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
    jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          queuedPlatforms: [],
          syncedPlatforms: ['codeforces', 'leetcode', 'codechef'],
          failedPlatforms: [],
        }),
      })
    );
  });

  it('repeated fallback executions do not duplicate submissions (idempotent upsert filter)', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    const connErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
    queues.addPlatformSyncJob.mockRejectedValue(connErr);

    const cfProfile = {
      platform: 'codeforces',
      status: 'success',
      contests: [],
      submissions: [
        {
          submissionId: 777111,
          contestId: 1900,
          problem: { contestId: 1900, index: 'A', name: 'Watermelon', rating: 800 },
          verdict: 'OK',
          participantType: 'CONTESTANT',
          timestamp: '2025-01-01T10:05:00.000Z',
        },
      ],
    };
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue(cfProfile);
    jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
    jest.spyOn(Contest, 'find').mockResolvedValue([{ _id: 'internal1900', contestId: '1900' }]);
    jest.spyOn(Problem, 'bulkWrite').mockResolvedValue({ upsertedCount: 1, modifiedCount: 0 });
    const storedSubs = new Map();
    jest.spyOn(Submission, 'bulkWrite').mockImplementation(async (ops) => {
      let upsertedCount = 0;
      let modifiedCount = 0;
      for (const op of ops) {
        const f = op.updateOne.filter;
        const key = `${f.userId}-${f.contestId}-${f.externalSubmissionId}`;
        if (storedSubs.has(key)) {
          modifiedCount++;
        } else {
          upsertedCount++;
        }
        storedSubs.set(key, op.updateOne.update.$set);
      }
      return { upsertedCount, modifiedCount };
    });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    await invokeSyncMyRatings({ user: { id: 'user1' } });
    await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(storedSubs.size).toBe(1);
    expect(storedSubs.get('user1-internal1900-777111')).toMatchObject({
      externalSubmissionId: '777111',
      verdict: 'OK',
      isDuringContest: true,
    });
  });

  it('does not mark a platform as queued or synced when fetchSingleProfile returns failed, and throws 503 if all fail', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'bad_handle', leetcode: '', codechef: '' },
      handles: {},
    });
    const timeoutErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    queues.addPlatformSyncJob.mockRejectedValue(timeoutErr);
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
      platform: 'codeforces',
      status: 'failed',
      error: 'Handle not found',
    });
    const statsSpy = jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
    const upsolveSpy = jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, next } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(queues.getJobStatus).not.toHaveBeenCalled();
    expect(statsSpy).not.toHaveBeenCalled();
    expect(upsolveSpy).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 503,
        message: expect.stringMatching(/Failed to sync platform data/i),
      })
    );
  });

  it('reports partial platform failure accurately without falsifying failed platforms as queued', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: 'cc_blocked' },
      handles: {},
    });
    queues.addPlatformSyncJob.mockRejectedValue(new Error('Connection is closed.'));
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockImplementation(async (platform) => {
      if (platform === 'codeforces') {
        return { platform: 'codeforces', status: 'success', contests: [], submissions: [] };
      }
      return { platform: 'codechef', status: 'failed', error: 'Cloudflare 429' };
    });
    jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(0);
    jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(queues.getJobStatus).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          partial: true,
          queuedPlatforms: [],
          syncedPlatforms: ['codeforces'],
          failedPlatforms: [{ platform: 'codechef', error: 'Cloudflare 429' }],
          platformStatus: {
            codeforces: { status: 'synced' },
            codechef: { status: 'failed', error: 'Cloudflare 429' },
          },
        }),
      })
    );
  });
});
