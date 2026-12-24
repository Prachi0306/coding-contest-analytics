const { Worker, UnrecoverableError } = require('bullmq');
const redisConfig = require('../config/redis');
const { getBullMQPrefix } = require('../utils/redisNamespace');
const { QUEUE_NAMES } = require('./queues');
const dataSyncService = require('../services/dataSync.service');
const platformAggregator = require('../services/platformAggregator.service');
const upsolvingService = require('../services/upsolving.service');
const cacheMiddleware = require('../middleware/cache.middleware');
const distributedLock = require('../utils/distributedLock');
const logger = require('../utils/logger');



let workers = [];


const hasActiveWorkers = () => workers.length > 0;


const createWorkerConnection = (role) => {
  if (typeof redisConfig.createWorkerRedisConnection === 'function') {
    return redisConfig.createWorkerRedisConnection(role);
  }
  return redisConfig.createRedisConnection(role, { maxRetriesPerRequest: null });
};


const persistPlatformData = async (userId, data) => {
  return dataSyncService.persistPlatformStats(userId, data);
};

const persistUpsolveData = async (userId, data) => {
  return upsolvingService.persistSyncedSubmissions(userId, data);
};


const _willJobRetry = (job, err) => {
  const maxAttempts = Number(job?.opts?.attempts) || 1;
  const attemptsMade = Number(job?.attemptsMade) || 0;
  const isUnrecoverable =
    err instanceof UnrecoverableError || err?.name === 'UnrecoverableError';
  return (
    attemptsMade + 1 < maxAttempts &&
    !job?.discarded &&
    !isUnrecoverable
  );
};

const _processPlatformSyncJob = async (job, platform, { persistUpsolve = false } = {}) => {
  const { userId, handle, syncGeneration } = job.data;
  const expectedGeneration =
    Number.isInteger(syncGeneration) && syncGeneration >= 0 ? syncGeneration : undefined;
  const label = platform.charAt(0).toUpperCase() + platform.slice(1);
  const startedAt = new Date();
  logger.info(`[Worker] Processing ${label} sync: ${job.id}`, { userId, handle });

  if (typeof dataSyncService.isSyncGenerationCurrent === 'function') {
    const isCurrentBeforeStart = await dataSyncService.isSyncGenerationCurrent(
      userId,
      platform,
      expectedGeneration,
      handle
    );
    if (!isCurrentBeforeStart) {
      logger.info(`[Worker] Skipping stale ${label} sync job ${job.id} (handle/generation changed)`, {
        userId,
        handle,
        syncGeneration: expectedGeneration,
      });
      return { skipped: true, reason: 'stale-generation' };
    }
  }

  if (typeof dataSyncService.recordPlatformSyncState === 'function') {
    const startStateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'syncing', {
      timestamp: startedAt,
      startedAt,
      syncGeneration: expectedGeneration,
    });
    if (startStateRes?.stale) {
      logger.info(`[Worker] Aborting stale ${label} sync job ${job.id} before API fetch`, {
        userId,
        handle,
        syncGeneration: expectedGeneration,
      });
      return { skipped: true, reason: 'stale-sync' };
    }
  }

  try {
    const data = await platformAggregator.fetchSingleProfile(platform, handle);
    if (!data || data.status === 'failed') {
      throw new Error(data?.error || `Failed to sync ${platform}`);
    }

    if (typeof dataSyncService.isSyncGenerationCurrent === 'function') {
      const isCurrentAfterFetch = await dataSyncService.isSyncGenerationCurrent(
        userId,
        platform,
        expectedGeneration,
        handle
      );
      if (!isCurrentAfterFetch) {
        logger.info(`[Worker] Discarding stale ${label} sync result for job ${job.id} (handle/generation changed)`, {
          userId,
          handle,
          syncGeneration: expectedGeneration,
        });
        return { skipped: true, reason: 'stale-generation' };
      }
    }

    const savedCount = await persistPlatformData(userId, data);
    if (persistUpsolve) {
      await persistUpsolveData(userId, data);
    }

    let successStateRes = { updated: true, stale: false };
    if (typeof dataSyncService.recordPlatformSyncState === 'function') {
      successStateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'success', {
        startedAt,
        syncGeneration: expectedGeneration,
      });
    }
    if (!successStateRes?.stale && typeof cacheMiddleware.clearUserCache === 'function') {
      await cacheMiddleware.clearUserCache(userId);
    }
    if (!successStateRes?.stale && typeof cacheMiddleware.clearLeaderboardCache === 'function') {
      await cacheMiddleware.clearLeaderboardCache();
    }

    logger.info(`[Worker] ${label} sync complete: ${job.id}`, { savedCount });
    return data;
  } catch (err) {
    const willRetry = _willJobRetry(job, err);
    let errStateRes = { updated: true, stale: false };
    if (typeof dataSyncService.recordPlatformSyncState === 'function') {
      if (willRetry) {
        // Keep platform in active 'syncing' state so Dashboard continues polling until retry settles
        errStateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'syncing', {
          startedAt,
          syncGeneration: expectedGeneration,
        });
      } else {
        errStateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'failed', {
          error: err?.message || `Failed to sync ${platform}`,
          startedAt,
          syncGeneration: expectedGeneration,
        });
      }
    }
    if (!errStateRes?.stale && typeof cacheMiddleware.clearUserCache === 'function') {
      await cacheMiddleware.clearUserCache(userId);
    }
    if (errStateRes?.stale) {
      logger.info(`[Worker] Ignoring failure from stale ${label} sync job ${job.id}`, {
        userId,
        handle,
        syncGeneration: expectedGeneration,
      });
      return { skipped: true, reason: 'stale-generation' };
    }
    throw err;
  }
};


const startWorkers = () => {
  if (workers.length > 0) {
    logger.warn('BullMQ workers already started, skipping duplicate startup');
    return workers;
  }

  const cronService = require('../services/cron.service');
  const bullPrefix = getBullMQPrefix();

  const contestWorker = new Worker(
    QUEUE_NAMES.SYNC_CONTESTS,
    async (job) => {
      logger.info(`[Worker] Processing contest sync job: ${job.id}`, { data: job.data });
      const result = await cronService.syncContests({ source: 'bullmq-worker' });
      logger.info(`[Worker] Contest sync job complete: ${job.id}`, result);
      return result;
    },
    {
      connection: createWorkerConnection('worker-contests'),
      prefix: bullPrefix,
      concurrency: 1,
      limiter: { max: 1, duration: 60000 },
    }
  );

  const codeforcesWorker = new Worker(
    QUEUE_NAMES.SYNC_CODEFORCES,
    async (job) => _processPlatformSyncJob(job, 'codeforces', { persistUpsolve: true }),
    {
      connection: createWorkerConnection('worker-codeforces'),
      prefix: bullPrefix,
      concurrency: 2,
      limiter: { max: 5, duration: 10000 },
    }
  );

  const leetcodeWorker = new Worker(
    QUEUE_NAMES.SYNC_LEETCODE,
    async (job) => _processPlatformSyncJob(job, 'leetcode'),
    {
      connection: createWorkerConnection('worker-leetcode'),
      prefix: bullPrefix,
      concurrency: 2,
    }
  );

  const codechefWorker = new Worker(
    QUEUE_NAMES.SYNC_CODECHEF,
    async (job) => _processPlatformSyncJob(job, 'codechef'),
    {
      connection: createWorkerConnection('worker-codechef'),
      prefix: bullPrefix,
      concurrency: 2,
    }
  );

  const batchSyncWorker = new Worker(
    QUEUE_NAMES.SYNC_ALL_USERS,
    async (job) => {
      logger.info(`[Worker] Processing batch sync job: ${job.id}`);
      const outcome = await distributedLock.withLock(
        'lock:cron:batch_user_sync',
        300000,
        () => dataSyncService.syncAllUsers()
      );
      if (!outcome.acquired) {
        logger.info(`[Worker] Skipping batch sync job ${job.id} — lock already held`);
        return { skipped: true, reason: 'Batch sync already in progress' };
      }
      const result = outcome.result;
      if (result?.synced > 0 && typeof cacheMiddleware.clearLeaderboardCache === 'function') {
        await cacheMiddleware.clearLeaderboardCache();
      }
      logger.info(`[Worker] Batch sync complete: ${job.id}`, {
        synced: result.synced,
        failed: result.failed,
        total: result.totalUsers,
      });
      return result;
    },
    {
      connection: createWorkerConnection('worker-batch-sync'),
      prefix: bullPrefix,
      concurrency: 1,
    }
  );

  const attachEvents = (worker, name) => {
    worker.on('completed', (job, result) => {
      logger.info(`[${name}] Job ${job.id} completed`, {
        duration: `${Date.now() - job.timestamp}ms`,
      });
    });

    worker.on('failed', (job, err) => {
      logger.error(`[${name}] Job ${job?.id} failed`, {
        error: err.message,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts?.attempts,
      });
    });

    worker.on('error', (err) => {
      logger.error(`[${name}] Worker error: ${err.message}`);
    });

    worker.on('stalled', (jobId) => {
      logger.warn(`[${name}] Job ${jobId} stalled`);
    });
  };

  attachEvents(contestWorker, 'ContestSync');
  attachEvents(codeforcesWorker, 'CodeforcesSync');
  attachEvents(leetcodeWorker, 'LeetCodeSync');
  attachEvents(codechefWorker, 'CodeChefSync');
  attachEvents(batchSyncWorker, 'BatchSync');

  workers = [contestWorker, codeforcesWorker, leetcodeWorker, codechefWorker, batchSyncWorker];

  logger.info('BullMQ workers started correctly', {
    workers: workers.map(w => w.name),
  });

  return workers;
};


const stopWorkers = async () => {
  const currentWorkers = [...workers];
  workers = [];
  for (const worker of currentWorkers) {
    try {
      await worker.close();
      logger.info(`Worker closed: ${worker.name}`);
    } catch (error) {
      logger.warn(`Error closing worker ${worker?.name}: ${error.message}`);
    }
  }
};

module.exports = {
  startWorkers,
  stopWorkers,
  hasActiveWorkers,
  persistPlatformData,
  persistUpsolveData,
};
