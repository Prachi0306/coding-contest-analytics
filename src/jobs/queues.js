const crypto = require('crypto');
const { Queue } = require('bullmq');
const redisConfig = require('../config/redis');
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

  const defaultJobOptions = {
    attempts: 3,
    backoff: { type: 'exponential', delay: 3000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  };

  queues = {
    syncContests: new Queue(QUEUE_NAMES.SYNC_CONTESTS, {
      connection,
      defaultJobOptions: {
        ...defaultJobOptions,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      },
    }),

    syncCodeforces: new Queue(QUEUE_NAMES.SYNC_CODEFORCES, {
      connection,
      defaultJobOptions,
    }),

    syncLeetcode: new Queue(QUEUE_NAMES.SYNC_LEETCODE, {
      connection,
      defaultJobOptions,
    }),

    syncCodechef: new Queue(QUEUE_NAMES.SYNC_CODECHEF, {
      connection,
      defaultJobOptions,
    }),

    syncAllUsers: new Queue(QUEUE_NAMES.SYNC_ALL_USERS, {
      connection,
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }),
  };

  logger.info('BullMQ queues initialized', { queues: Object.keys(QUEUE_NAMES) });
  return queues;
};



const assertWorkersActive = () => {
  if (!workersActive) {
    const err = new Error('Background workers are inactive; queue unavailable');
    err.code = 'ERR_WORKERS_INACTIVE';
    throw err;
  }
};


const addPlatformSyncJob = async (userId, platform, handle) => {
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

  const jobId = `${userId}-${platform}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    const existingJob = await queue.getJob(jobId);

    if (existingJob) {
      const existingState = await existingJob.getState();

      if (IN_PROGRESS_JOB_STATES.has(existingState)) {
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
          if (existingJob.data?.handle !== handle && typeof existingJob.updateData === 'function') {
            await existingJob.updateData({
              ...(existingJob.data || {}),
              userId,
              handle,
              platform,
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


const getJobStatus = async (userId, platform) => {
  const queueMap = {
    codeforces: queues.syncCodeforces,
    leetcode: queues.syncLeetcode,
    codechef: queues.syncCodechef,
  };

  const queue = queueMap[platform];
  if (!queue) return null;

  const jobId = `${userId}-${platform}`;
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

  await queues.syncContests.add(
    'scheduled-contest-sync',
    { platform: 'all', scheduled: true },
    {
      repeat: { pattern: '0 */6 * * *' },
      jobId: 'recurring-contest-sync',
    }
  );

  await queues.syncAllUsers.add(
    'scheduled-all-users-sync',
    { scheduled: true },
    {
      repeat: { pattern: '0 */12 * * *' },
      jobId: 'recurring-all-users-sync',
    }
  );

  logger.info('Recurring jobs scheduled', {
    contestSync: 'Every 6 hours',
    allUsersSync: 'Every 12 hours',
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
