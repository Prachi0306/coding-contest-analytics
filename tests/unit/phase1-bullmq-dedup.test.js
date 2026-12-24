/**
 * Faithful BullMQ 5.73.5 Queue simulator tests exercising REAL src/jobs/queues.js
 * and REAL src/controllers/sync.controller.js together.
 *
 * Models BullMQ's addStandardJob / handleDuplicatedJob / reprocessJob semantics:
 * - queue.add() with an existing jobId in ANY state (waiting, active, delayed,
 *   completed, failed) DOES NOT throw and DOES NOT replace/re-queue the job.
 * - job.retry(expectedState) atomically verifies state === expectedState before
 *   moving the job to waiting, throwing on concurrent state changes.
 */

const mockQueueStores = new Map();

class MockFaithfulBullMQJob {
  constructor(queue, name, data, opts, state = 'waiting') {
    this.queue = queue;
    this.name = name;
    this.id = opts.jobId;
    this.data = data;
    this.opts = { ...opts };
    this._state = state;
    this.progress = 0;
    this.failedReason = undefined;
    this.attemptsMade = 0;
    this.attemptsStarted = 0;
  }

  async getState() {
    const current = this.queue._jobs.get(this.id);
    if (!current) return 'unknown';
    return current._state;
  }

  async updateData(newData) {
    const current = this.queue._jobs.get(this.id);
    if (!current) {
      throw new Error(`Missing key for job ${this.id}. updateData`);
    }
    current.data = newData;
    this.data = newData;
  }

  async retry(expectedState = 'failed', opts = {}) {
    await Promise.resolve();
    const current = this.queue._jobs.get(this.id);
    if (!current) {
      throw new Error(`Missing key for job ${this.id}. reprocessJob`);
    }
    if (current._state !== expectedState) {
      throw new Error(`Job ${this.id} was not in the expected state ${expectedState}.`);
    }
    current._state = 'waiting';
    current.failedReason = undefined;
    if (opts.resetAttemptsMade) current.attemptsMade = 0;
    if (opts.resetAttemptsStarted) current.attemptsStarted = 0;
    this.queue._scheduledCount += 1;
    this.queue._scheduleHistory.push({ type: 'retry', from: expectedState, jobId: this.id, data: { ...current.data } });
  }

  async remove() {
    const current = this.queue._jobs.get(this.id);
    if (!current) return;
    if (current._state === 'active') {
      throw new Error(`Job ${this.id} could not be removed because it is locked by another worker`);
    }
    this.queue._jobs.delete(this.id);
  }
}

class MockFaithfulBullMQQueue {
  constructor(name) {
    this.name = name;
    this._jobs = new Map();
    this._scheduledCount = 0;
    this._scheduleHistory = [];
    this._redisError = null;
    mockQueueStores.set(name, this);
  }

  async getJob(jobId) {
    if (this._redisError) throw this._redisError;
    return this._jobs.get(jobId) || null;
  }

  async add(name, data, opts = {}) {
    if (this._redisError) throw this._redisError;
    await Promise.resolve();
    const jobId = opts.jobId;
    if (jobId && this._jobs.has(jobId)) {
      return this._jobs.get(jobId);
    }
    const job = new MockFaithfulBullMQJob(this, name, data, opts, 'waiting');
    this._jobs.set(jobId, job);
    this._scheduledCount += 1;
    this._scheduleHistory.push({ type: 'add', jobId, data: { ...data } });
    return job;
  }

  async close() {}
}

jest.mock('bullmq', () => ({
  Queue: MockFaithfulBullMQQueue,
}));

jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => ({})),
  createRedisConnection: jest.fn(() => ({})),
}));

const queuesModule = require('../../src/jobs/queues');
const syncController = require('../../src/controllers/sync.controller');
const userRepository = require('../../src/repositories/user.repository');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const platformAggregator = require('../../src/services/platformAggregator.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');

describe('BullMQ duplicate jobId resolution and syncMyRatings distinction (faithful Queue simulator)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueueStores.clear();
    queuesModule.initQueues();
    queuesModule.setWorkersActive(true);
  });

  afterEach(async () => {
    await queuesModule.closeQueues();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function seedJob(queueName, jobId, state, data = {}) {
    const queue = mockQueueStores.get(queueName);
    const job = new MockFaithfulBullMQJob(
      queue,
      `sync-${jobId}`,
      data,
      { jobId },
      state
    );
    queue._jobs.set(jobId, job);
    return { queue, job };
  }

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

  it('existing completed job: repeat sync schedules a fresh waiting job instead of silently returning old completed job', async () => {
    const { queue } = seedJob('sync-codeforces', 'user1-codeforces', 'completed', {
      userId: 'user1',
      handle: 'old_handle',
      platform: 'codeforces',
    });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(queue._scheduledCount).toBe(1);
    const stored = queue._jobs.get('user1-codeforces');
    expect(stored._state).toBe('waiting');
    expect(stored.data.handle).toBe('tourist');

    expect(res.status).toHaveBeenCalledWith(202);
    expect(payload.data).toMatchObject({
      queuedPlatforms: ['codeforces'],
      newlyQueuedPlatforms: ['codeforces'],
      alreadyRunningPlatforms: [],
      syncedPlatforms: [],
      failedPlatforms: [],
      platformStatus: {
        codeforces: {
          status: 'queued',
          newlyQueued: true,
          alreadyRunning: false,
          jobState: 'waiting',
        },
      },
    });
  });

  it('existing failed job: repeat sync schedules a fresh waiting job without executing fallback', async () => {
    const { queue } = seedJob('sync-leetcode', 'user1-leetcode', 'failed', {
      userId: 'user1',
      handle: 'lc_user',
      platform: 'leetcode',
    });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: '', leetcode: 'lc_user', codechef: '' },
      handles: {},
    });
    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(queue._scheduledCount).toBe(1);
    expect(queue._jobs.get('user1-leetcode')._state).toBe('waiting');
    expect(res.status).toHaveBeenCalledWith(202);
    expect(payload.data).toMatchObject({
      queuedPlatforms: ['leetcode'],
      newlyQueuedPlatforms: ['leetcode'],
      alreadyRunningPlatforms: [],
      platformStatus: {
        leetcode: { status: 'queued', newlyQueued: true, alreadyRunning: false, jobState: 'waiting' },
      },
    });
  });

  it('existing active, waiting, and delayed jobs: preserves deduplication, skips fallback, and reports alreadyRunning', async () => {
    const cf = seedJob('sync-codeforces', 'user1-codeforces', 'active', { userId: 'user1', handle: 'cf1', platform: 'codeforces' });
    const lc = seedJob('sync-leetcode', 'user1-leetcode', 'waiting', { userId: 'user1', handle: 'lc1', platform: 'leetcode' });
    const cc = seedJob('sync-codechef', 'user1-codechef', 'delayed', { userId: 'user1', handle: 'cc1', platform: 'codechef' });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'cf1', leetcode: 'lc1', codechef: 'cc1' },
      handles: {},
    });
    const fetchSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile');
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cf.queue._scheduledCount).toBe(0);
    expect(lc.queue._scheduledCount).toBe(0);
    expect(cc.queue._scheduledCount).toBe(0);
    expect(cf.queue._jobs.get('user1-codeforces')._state).toBe('active');
    expect(lc.queue._jobs.get('user1-leetcode')._state).toBe('waiting');
    expect(cc.queue._jobs.get('user1-codechef')._state).toBe('delayed');

    expect(res.status).toHaveBeenCalledWith(202);
    expect(payload.data).toMatchObject({
      queuedPlatforms: ['codeforces', 'leetcode', 'codechef'],
      newlyQueuedPlatforms: [],
      alreadyRunningPlatforms: ['codeforces', 'leetcode', 'codechef'],
      syncedPlatforms: [],
      platformStatus: {
        codeforces: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'active' },
        leetcode: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'waiting' },
        codechef: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'delayed' },
      },
    });
  });

  it('API response accurately distinguishes newly queued vs already-running jobs in the same request', async () => {
    seedJob('sync-codeforces', 'user1-codeforces', 'completed', { userId: 'user1', handle: 'tourist', platform: 'codeforces' });
    seedJob('sync-leetcode', 'user1-leetcode', 'active', { userId: 'user1', handle: 'lc1', platform: 'leetcode' });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: 'lc1', codechef: '' },
      handles: {},
    });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(res.status).toHaveBeenCalledWith(202);
    expect(payload.data).toMatchObject({
      queuedPlatforms: ['codeforces', 'leetcode'],
      newlyQueuedPlatforms: ['codeforces'],
      alreadyRunningPlatforms: ['leetcode'],
      platformStatus: {
        codeforces: { status: 'queued', newlyQueued: true, alreadyRunning: false, jobState: 'waiting' },
        leetcode: { status: 'queued', newlyQueued: false, alreadyRunning: true, jobState: 'active' },
      },
    });
  });

  it('concurrent repeated requests against no existing job: schedules only ONE job and reports only one caller as newlyQueued', async () => {
    const cfQueue = mockQueueStores.get('sync-codeforces');

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const [first, second] = await Promise.all([
      invokeSyncMyRatings({ user: { id: 'user1' } }),
      invokeSyncMyRatings({ user: { id: 'user1' } }),
    ]);

    expect(cfQueue._scheduledCount).toBe(1);
    expect(cfQueue._jobs.get('user1-codeforces')._state).toBe('waiting');

    const results = [first.payload.data, second.payload.data];
    const newlyQueuedCounts = results.map((d) => d.newlyQueuedPlatforms.length).sort();
    const alreadyRunningCounts = results.map((d) => d.alreadyRunningPlatforms.length).sort();

    expect(newlyQueuedCounts).toEqual([0, 1]);
    expect(alreadyRunningCounts).toEqual([0, 1]);
  });

  it('concurrent repeated requests against retained completed job: atomically schedules ONE waiting job without deleting winner job', async () => {
    const { queue } = seedJob('sync-codeforces', 'user1-codeforces', 'completed', {
      userId: 'user1',
      handle: 'tourist',
      platform: 'codeforces',
    });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const [first, second] = await Promise.all([
      invokeSyncMyRatings({ user: { id: 'user1' } }),
      invokeSyncMyRatings({ user: { id: 'user1' } }),
    ]);

    expect(queue._scheduledCount).toBe(1);
    expect(queue._jobs.get('user1-codeforces')).toBeTruthy();
    expect(queue._jobs.get('user1-codeforces')._state).toBe('waiting');

    const results = [first.payload.data, second.payload.data];
    const newlyQueuedCounts = results.map((d) => d.newlyQueuedPlatforms.length).sort();
    const alreadyRunningCounts = results.map((d) => d.alreadyRunningPlatforms.length).sort();

    expect(newlyQueuedCounts).toEqual([0, 1]);
    expect(alreadyRunningCounts).toEqual([0, 1]);
  });

  it('Redis unavailable during addPlatformSyncJob falls back cleanly to synchronous persistence', async () => {
    const cfQueue = mockQueueStores.get('sync-codeforces');
    cfQueue._redisError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });

    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      handles: {},
    });
    const cfProfile = {
      platform: 'codeforces',
      status: 'success',
      contests: [{ contestId: '1900', rating: 2000, timestamp: '2025-01-01T00:00:00Z' }],
      submissions: [],
    };
    jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue(cfProfile);
    const statsSpy = jest.spyOn(dataSyncService, 'persistPlatformStats').mockResolvedValue(1);
    const upsolveSpy = jest.spyOn(upsolvingService, 'persistSyncedSubmissions').mockResolvedValue({ problemsUpserted: 0, submissionsUpserted: 0 });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });

    expect(statsSpy).toHaveBeenCalledWith('user1', cfProfile);
    expect(upsolveSpy).toHaveBeenCalledWith('user1', cfProfile);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(payload.data).toMatchObject({
      partial: false,
      queuedPlatforms: [],
      syncedPlatforms: ['codeforces'],
      failedPlatforms: [],
      platformStatus: { codeforces: { status: 'synced' } },
    });
  });

  it('stale waiting/delayed old-handle job is replaced cleanly and generation bump allows immediate enqueue despite active old job', async () => {
    const cfQueue = mockQueueStores.get('sync-codeforces');
    // Stale waiting job for old_cf on same generation
    seedJob('sync-codeforces', 'user1-codeforces', 'delayed', {
      userId: 'user1',
      handle: 'old_cf',
      platform: 'codeforces',
      syncGeneration: 0,
    });

    const replaced = await queuesModule.addPlatformSyncJob('user1', 'codeforces', 'new_cf', {
      syncGeneration: 0,
    });
    expect(replaced.newlyQueued).toBe(true);
    expect(cfQueue._jobs.get('user1-codeforces').data.handle).toBe('new_cf');
    expect(cfQueue._jobs.get('user1-codeforces')._state).toBe('waiting');

    // Simulate active job from old handle at gen 0 while user switched handle -> gen 1
    cfQueue._jobs.get('user1-codeforces')._state = 'active';
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'user1',
      platformHandles: { codeforces: 'brand_new_cf', leetcode: '', codechef: '' },
      handles: {},
      platformSyncStatus: {
        codeforces: { status: 'idle', syncGeneration: 1 },
      },
    });
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

    const { res, payload } = await invokeSyncMyRatings({ user: { id: 'user1' } });
    expect(res.status).toHaveBeenCalledWith(202);
    expect(payload.data.newlyQueuedPlatforms).toEqual(['codeforces']);
    expect(cfQueue._jobs.get('user1-codeforces-g1')).toBeTruthy();
    expect(cfQueue._jobs.get('user1-codeforces-g1').data).toMatchObject({
      handle: 'brand_new_cf',
      syncGeneration: 1,
    });
  });
});
