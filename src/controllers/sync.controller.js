const cronService = require('../services/cron.service');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');




const syncContests = asyncHandler(async (req, res) => {
  const result = await cronService.syncContests();

  return sendSuccess(res, 200, 'Contest sync complete', result);
});

const userRepository = require('../repositories/user.repository');
const User = require('../models/User');
const {
  addPlatformSyncJob,
  getJobStatus,
  isRedisUnavailableError,
  IN_PROGRESS_JOB_STATES,
} = require('../jobs/queues');
const dataSyncService = require('../services/dataSync.service');
const upsolvingService = require('../services/upsolving.service');
const platformAggregator = require('../services/platformAggregator.service');
const AppError = require('../utils/AppError');
const cacheMiddleware = require('../middleware/cache.middleware');


const syncMyRatings = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const user = await userRepository.findById(userId);

  if (!user) {
    throw AppError.notFound('User not found');
  }

  const handles = User.resolveHandles(user);
  const configuredEntries = Object.entries(handles).filter(([, handle]) => Boolean(handle));

  if (configuredEntries.length === 0) {
    throw AppError.badRequest('No platform handles configured to sync.');
  }

  const queuedPlatforms = [];
  const newlyQueuedPlatforms = [];
  const alreadyRunningPlatforms = [];
  const syncedPlatforms = [];
  const failedPlatforms = [];
  const platformStatus = {};

  for (const [platform, handle] of configuredEntries) {
    try {
      const queueResult = await addPlatformSyncJob(userId, platform, handle);

      if (queueResult && (queueResult.status === 'already_queued' || queueResult.newlyQueued === false)) {
        queuedPlatforms.push(platform);
        alreadyRunningPlatforms.push(platform);
        platformStatus[platform] = {
          status: 'queued',
          newlyQueued: false,
          alreadyRunning: true,
          jobState: queueResult.state || 'active',
        };
      } else {
        queuedPlatforms.push(platform);
        newlyQueuedPlatforms.push(platform);
        platformStatus[platform] = {
          status: 'queued',
          newlyQueued: true,
          alreadyRunning: false,
          jobState: queueResult?.state || 'waiting',
        };
      }
    } catch (queueErr) {
      // Skip redundant Redis lookup when queue failure is clearly a Redis outage/timeout
      let existingJob = null;
      if (!isRedisUnavailableError(queueErr)) {
        try {
          existingJob = await getJobStatus(userId, platform);
        } catch {
          existingJob = null;
        }
      }

      // Skip fallback ONLY for genuinely in-progress/pending jobs
      if (existingJob && IN_PROGRESS_JOB_STATES.has(existingJob.state)) {
        queuedPlatforms.push(platform);
        alreadyRunningPlatforms.push(platform);
        platformStatus[platform] = {
          status: 'queued',
          newlyQueued: false,
          alreadyRunning: true,
          jobState: existingJob.state,
        };
        continue;
      }

      try {
        const data = await platformAggregator.fetchSingleProfile(platform, handle);
        if (!data || data.status === 'failed') {
          const errMsg = data?.error || `Failed to sync ${platform}`;
          failedPlatforms.push({ platform, error: errMsg });
          platformStatus[platform] = { status: 'failed', error: errMsg };
          continue;
        }

        await dataSyncService.persistPlatformStats(userId, data);
        await upsolvingService.persistSyncedSubmissions(userId, data);
        syncedPlatforms.push(platform);
        platformStatus[platform] = { status: 'synced' };
      } catch (fallbackErr) {
        failedPlatforms.push({ platform, error: fallbackErr.message || `Failed to sync ${platform}` });
        platformStatus[platform] = { status: 'failed', error: fallbackErr.message || `Failed to sync ${platform}` };
      }
    }
  }

  if (queuedPlatforms.length === 0 && syncedPlatforms.length === 0) {
    throw AppError.serviceUnavailable(
      `Failed to sync platform data: ${failedPlatforms.map((f) => `${f.platform} (${f.error})`).join('; ')}`
    );
  }

  await cacheMiddleware.clearUserCache(userId);

  const hasFailures = failedPlatforms.length > 0;
  const hasQueued = queuedPlatforms.length > 0;
  const statusCode = hasQueued ? 202 : 200;

  let message = 'Data sync jobs enqueued successfully';
  if (hasFailures) {
    message = 'Data sync completed with partial failures';
  } else if (!hasQueued) {
    message = 'Data synced successfully';
  } else if (newlyQueuedPlatforms.length === 0 && alreadyRunningPlatforms.length > 0) {
    message = 'Sync jobs are already running or queued in the background';
  }

  return sendSuccess(res, statusCode, message, {
    partial: hasFailures,
    queuedPlatforms,
    newlyQueuedPlatforms,
    alreadyRunningPlatforms,
    syncedPlatforms,
    failedPlatforms,
    platformStatus,
    message: hasQueued
      ? (newlyQueuedPlatforms.length === 0 && alreadyRunningPlatforms.length > 0
        ? 'Sync is already running in the background. Please refresh the page in a few moments.'
        : 'Sync is running in the background. Please refresh the page in a few moments.')
      : message,
  });
});

module.exports = {
  syncContests,
  syncMyRatings,
  isRedisUnavailableError,
};
