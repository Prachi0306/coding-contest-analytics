const crypto = require('crypto');
const { Queue } = require('bullmq');
const redisConfig = require('../config/redis');
const { getBullMQPrefix, buildScopedJobId } = require('../utils/redisNamespace');
const logger = require('../utils/logger');


const QUEUE_NAMES = {
  SYNC_CONTESTS: 'sync-contests',
  SYNC_CODEFORCES: 'sync-codeforces',
  SYNC_LEETCODE: 'sync-leetcode',
  SYNC_CODECHEF: 'sync-codechef',
  SYNC_ALL_USERS: 'sync-all-users',
};

const IN_PROGRESS_JOB_STATES = new Set([
  'active',
  'waiting',
  'delayed',
  'prioritized',
  'waiting-children',
]);

const TERMINAL_JOB_STATES = new Set(['completed', 'failed']);

const REDIS_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'NR_CLOSED',
  'ERR_REDIS_UNAVAILABLE',
  'ERR_WORKERS_INACTIVE',
]);

const REDIS_UNAVAILABLE_NAMES = new Set([
  'MaxRetriesPerRequestError',
  'ConnectionError',
]);

const REDIS_UNAVAILABLE_MSG_REGEX =
  /econnrefused|etimedout|enotfound|econnreset|connection is closed|connection timeout|connect timeout|command timed out|max retries per request|stream isn'?t writeable|redis.*(unavailable|not ready|connection|failed|timeout)|enableofflinequeue/i;

const isRedisUnavailableError = (err) => {
  if (!err || typeof err !== 'object') return false;

  const checkSingle = (e) => {
    if (!e || typeof e !== 'object') return false;
    if (e.code && REDIS_UNAVAILABLE_CODES.has(String(e.code).toUpperCase())) {
      return true;
    }
    if (e.name && REDIS_UNAVAILABLE_NAMES.has(e.name)) {
      return true;
    }
    if (typeof e.message === 'string' && REDIS_UNAVAILABLE_MSG_REGEX.test(e.message)) {
      return true;
    }
    return false;
  };

  return checkSingle(err) || checkSingle(err.cause);
};


let queues = {};
let workersActive = false;

const setWorkersActive = (active) => {
  workersActive = Boolean(active);
};

const areWorkersActive = () => workersActive;


const initQueues = () => {
  if (Object.keys(queues).length > 0) {
    return queues;
  }

  const connection = redisConfig.getRedisConnection();
  const bullPrefix = getBullMQPrefix();

  const defaultJobOptions = {
    attempts: 3,
    backoff: { type: 'exponential', delay: 3000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  };

  queues = {
    syncContests: new Queue(QUEUE_NAMES.SYNC_CONTESTS, {
      connection,
      prefix: bullPrefix,
      defaultJobOptions: {
        ...defaultJobOptions,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      },
    }),

    syncCodeforces: new Queue(QUEUE_NAMES.SYNC_CODEFORCES, {
      connection,
      prefix: bullPrefix,
      defaultJobOptions,
    }),

    syncLeetcode: new Queue(QUEUE_NAMES.SYNC_LEETCODE, {
      connection,
      prefix: bullPrefix,
      defaultJobOptions,
    }),

    syncCodechef: new Queue(QUEUE_NAMES.SYNC_CODECHEF, {
      connection,
      prefix: bullPrefix,
      defaultJobOptions,
    }),

    syncAllUsers: new Queue(QUEUE_NAMES.SYNC_ALL_USERS, {
      connection,
      prefix: bullPrefix,
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }),
  };

  logger.info('BullMQ queues initialized', { queues: Object.keys(QUEUE_NAMES), prefix: bullPrefix });
  return queues;
};



const assertWorkersActive = () => {
  if (!workersActive) {
    const err = new Error('Background workers are inactive; queue unavailable');
    err.code = 'ERR_WORKERS_INACTIVE';
    throw err;
  }
};


const buildPlatformSyncJobId = (userId, platform, syncGeneration = 0) => {
  const gen = Number.isInteger(syncGeneration) && syncGeneration > 0 ? syncGeneration : 0;
  const baseId = gen > 0 ? `${userId}-${platform}-g${gen}` : `${userId}-${platform}`;
  return buildScopedJobId(baseId);
};


const addPlatformSyncJob = async (userId, platform, handle, options = {}) => {
  assertWorkersActive();

  const getQueue = (p) => {
    switch (p) {
      case 'codeforces': return queues.syncCodeforces;
      case 'leetcode': return queues.syncLeetcode;
      case 'codechef': return queues.syncCodechef;
      default: return null;
    }
  };

  let queue = getQueue(platform);

  if (!queue) {
    const validPlatforms = new Set(['codeforces', 'leetcode', 'codechef']);
    if (!validPlatforms.has(platform)) {
      throw new Error(`Invalid platform for queue: ${platform}`);
    }
    const err = new Error(`Queue not initialized for platform: ${platform}`);
    err.code = 'ERR_WORKERS_INACTIVE';
    throw err;
  }

  const expectedGen =
    Number.isInteger(options?.syncGeneration) && options.syncGeneration >= 0
      ? options.syncGeneration
      : 0;
  const normalizedHandle = String(handle || '').trim().toLowerCase();
  const jobId = buildPlatformSyncJobId(userId, platform, expectedGen);

  const isStaleQueuedPayload = (jobData) => {
    if (!jobData || typeof jobData !== 'object') return false;
    const jobHandle =
      typeof jobData.handle === 'string' ? jobData.handle.trim().toLowerCase() : '';
    const hasGen = Number.isInteger(jobData.syncGeneration) && jobData.syncGeneration >= 0;
    const genMismatch = hasGen && jobData.syncGeneration !== expectedGen;
    const handleMismatch = Boolean(jobHandle && normalizedHandle && jobHandle !== normalizedHandle);
    return genMismatch || handleMismatch;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const existingJob = await queue.getJob(jobId);

    if (existingJob) {
      const existingState = await existingJob.getState();

      if (IN_PROGRESS_JOB_STATES.has(existingState)) {
        // Never treat a waiting/delayed job for an old handle/generation as running for the new handle
        if (
          existingState !== 'active' &&
          isStaleQueuedPayload(existingJob.data) &&
          typeof existingJob.remove === 'function'
        ) {
          try {
            await existingJob.remove();
            logger.info(`[Job] Removed stale ${existingState} ${platform} sync job before re-queuing (Job ID: ${existingJob.id || jobId})`);
            continue;
          } catch (removeErr) {
            if (isRedisUnavailableError(removeErr)) {
              throw removeErr;
            }
          }
        }

        const resolvedId = existingJob.id || jobId;
        logger.info(`[Job] ${platform} sync for ${handle} already ${existingState} (Job ID: ${resolvedId})`);
        return {
          id: resolvedId,
          jobId: resolvedId,
          job: existingJob,
          state: existingState,
          status: 'already_queued',
          newlyQueued: false,
        };
      }

      if (TERMINAL_JOB_STATES.has(existingState) && typeof existingJob.retry === 'function') {
        try {
          const needsDataUpdate =
            existingJob.data?.handle !== handle ||
            existingJob.data?.syncGeneration !== expectedGen;
          if (needsDataUpdate && typeof existingJob.updateData === 'function') {
            await existingJob.updateData({
              ...(existingJob.data || {}),
              userId,
              handle,
              platform,
              syncGeneration: expectedGen,
              triggeredAt: new Date().toISOString(),
            });
          }

          await existingJob.retry(existingState, {
            resetAttemptsMade: true,
            resetAttemptsStarted: true,
          });

          const resolvedId = existingJob.id || jobId;
          logger.info(`[Job] Re-queued ${platform} sync from ${existingState} for ${handle} (Job ID: ${resolvedId})`);
          return {
            id: resolvedId,
            jobId: resolvedId,
            job: existingJob,
            state: 'waiting',
            status: 'queued',
            newlyQueued: true,
          };
        } catch (retryErr) {
          if (isRedisUnavailableError(retryErr)) {
            throw retryErr;
          }

          const rechecked = await queue.getJob(jobId);
          if (rechecked) {
            const recheckedState = await rechecked.getState();
            if (IN_PROGRESS_JOB_STATES.has(recheckedState)) {
              const resolvedId = rechecked.id || jobId;
              logger.info(`[Job] ${platform} sync for ${handle} already ${recheckedState} concurrently (Job ID: ${resolvedId})`);
              return {
                id: resolvedId,
                jobId: resolvedId,
                job: rechecked,
                state: recheckedState,
                status: 'already_queued',
                newlyQueued: false,
              };
            }
          }
          continue;
        }
      }
    }

    const enqueueToken = crypto.randomUUID();
    const job = await queue.add(
      `sync-${platform}-${handle}`,
      {
        userId,
        handle,
        platform,
        syncGeneration: expectedGen,
        triggeredAt: new Date().toISOString(),
        enqueueToken,
      },
      { jobId }
    );

    const storedJob = await queue.getJob(jobId);
    if (storedJob) {
      const storedState = await storedJob.getState();
      const storedToken = storedJob.data && storedJob.data.enqueueToken;
      const isOurJob = storedToken
        ? storedToken === enqueueToken
        : job?.data?.enqueueToken === enqueueToken && !TERMINAL_JOB_STATES.has(storedState);

      if (!isOurJob) {
        if (IN_PROGRESS_JOB_STATES.has(storedState)) {
          const resolvedId = storedJob.id || jobId;
          logger.info(`[Job] ${platform} sync for ${handle} already ${storedState} concurrently (Job ID: ${resolvedId})`);
          return {
            id: resolvedId,
            jobId: resolvedId,
            job: storedJob,
            state: storedState,
            status: 'already_queued',
            newlyQueued: false,
          };
        }
        if (TERMINAL_JOB_STATES.has(storedState)) {
          continue;
        }
      }

      const resolvedId = storedJob.id || job?.id || jobId;
      logger.info(`[Job] Added ${platform} sync for ${handle} (Job ID: ${resolvedId})`);
      return {
        id: resolvedId,
        jobId: resolvedId,
        job: storedJob,
        state: storedState && storedState !== 'unknown' ? storedState : 'waiting',
        status: 'queued',
        newlyQueued: true,
      };
    }

    const resolvedId = job?.id || jobId;
    logger.info(`[Job] Added ${platform} sync for ${handle} (Job ID: ${resolvedId})`);
    return {
      id: resolvedId,
      jobId: resolvedId,
      job,
      state: 'waiting',
      status: 'queued',
      newlyQueued: true,
    };
  }

  const finalJob = await queue.getJob(jobId);
  if (finalJob) {
    const finalState = await finalJob.getState();
    if (IN_PROGRESS_JOB_STATES.has(finalState)) {
      const resolvedId = finalJob.id || jobId;
      return {
        id: resolvedId,
        jobId: resolvedId,
        job: finalJob,
        state: finalState,
        status: 'already_queued',
        newlyQueued: false,
      };
    }
  }

  throw new Error(`Unable to schedule ${platform} sync job due to concurrent state contention`);
};


const getJobStatus = async (userId, platform, syncGeneration = 0) => {
  const queueMap = {
    codeforces: queues.syncCodeforces,
    leetcode: queues.syncLeetcode,
    codechef: queues.syncCodechef,
  };

  const queue = queueMap[platform];
  if (!queue) return null;

  const jobId = buildPlatformSyncJobId(userId, platform, syncGeneration);
  const job = await queue.getJob(jobId);

  if (!job) return null;

  const state = await job.getState();
  return {
    jobId,
    platform,
    state,
    progress: job.progress,
    failedReason: job.failedReason,
  };
};


const addContestSyncJob = async () => {
  assertWorkersActive();
  if (!queues.syncContests) {
    const err = new Error('Contest sync queue not initialized');
    err.code = 'ERR_WORKERS_INACTIVE';
    throw err;
  }
  const job = await queues.syncContests.add('sync-all-contests', {
    platform: 'all',
    triggeredAt: new Date().toISOString(),
  });
  logger.info(`Contest sync job added: ${job.id}`);
  return job;
};


const addBatchSyncJob = async () => {
  assertWorkersActive();
  if (!queues.syncAllUsers) {
    const err = new Error('Batch sync queue not initialized');
    err.code = 'ERR_WORKERS_INACTIVE';
    throw err;
  }
  const job = await queues.syncAllUsers.add('sync-all-users', {
    triggeredAt: new Date().toISOString(),
  });
  logger.info(`Batch sync job added: ${job.id}`);
  return job;
};


const scheduleRecurringJobs = async () => {
  if (!queues.syncContests || !queues.syncAllUsers) {
    initQueues();
  }

  const contestRecurringJobId = buildScopedJobId('recurring-contest-sync');
  const allUsersRecurringJobId = buildScopedJobId('recurring-all-users-sync');

  await queues.syncContests.add(
    'scheduled-contest-sync',
    { platform: 'all', scheduled: true },
    {
      repeat: { pattern: '0 */6 * * *' },
      jobId: contestRecurringJobId,
    }
  );

  await queues.syncAllUsers.add(
    'scheduled-all-users-sync',
    { scheduled: true },
    {
      repeat: { pattern: '0 */12 * * *' },
      jobId: allUsersRecurringJobId,
    }
  );

  logger.info('Recurring jobs scheduled', {
    contestSync: 'Every 6 hours',
    allUsersSync: 'Every 12 hours',
    prefix: getBullMQPrefix(),
  });
};


const closeQueues = async () => {
  workersActive = false;
  const queueEntries = Object.entries(queues);
  queues = {};
  for (const [name, queue] of queueEntries) {
    try {
      await queue.close();
      logger.info(`Queue closed: ${name}`);
    } catch (error) {
      logger.warn(`Error closing queue ${name}: ${error.message}`);
    }
  }
};

module.exports = {
  QUEUE_NAMES,
  IN_PROGRESS_JOB_STATES,
  TERMINAL_JOB_STATES,
  isRedisUnavailableError,
  buildPlatformSyncJobId,
  setWorkersActive,
  areWorkersActive,
  initQueues,
  addContestSyncJob,
  addPlatformSyncJob,
  getJobStatus,
  addBatchSyncJob,
  scheduleRecurringJobs,
  closeQueues,
};
