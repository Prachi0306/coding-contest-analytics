const cronService = require('../services/cron.service');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');




const syncContests = asyncHandler(async (req, res) => {
  const result = await cronService.syncContests();

  if (result && (result.status === 'success' || result.status === 'partial')) {
    if (typeof cacheMiddleware.clearContestCache === 'function') {
      try {
        await cacheMiddleware.clearContestCache();
      } catch (cacheErr) {
        logger.warn(`Failed to clear contest cache after manual contest sync: ${cacheErr.message}`);
      }
    }
  }

  return sendSuccess(res, 200, 'Contest sync complete', result);
});

const userRepository = require('../repositories/user.repository');
const User = require('../models/User');
const queues = require('../jobs/queues');
const {
  isRedisUnavailableError,
  IN_PROGRESS_JOB_STATES,
} = queues;
const dataSyncService = require('../services/dataSync.service');
const upsolvingService = require('../services/upsolving.service');
const platformAggregator = require('../services/platformAggregator.service');
const AppError = require('../utils/AppError');
const cacheMiddleware = require('../middleware/cache.middleware');
const logger = require('../utils/logger');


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
    const syncMeta = user.platformSyncStatus?.[platform] || {};
    const expectedGeneration = Number(syncMeta.syncGeneration) || 0;
    const queuedAt = new Date();

    try {
      const queueResult =
        expectedGeneration > 0
          ? await queues.addPlatformSyncJob(userId, platform, handle, {
              syncGeneration: expectedGeneration,
            })
          : await queues.addPlatformSyncJob(userId, platform, handle);

      const resolvedJobState = queueResult?.state || (queueResult?.newlyQueued === false ? 'active' : 'waiting');

      if (queueResult && (queueResult.status === 'already_queued' || queueResult.newlyQueued === false)) {
        // Never downgrade an already active/syncing job back to 'queued'
        queuedPlatforms.push(platform);
        alreadyRunningPlatforms.push(platform);
        platformStatus[platform] = {
          status: 'queued',
          newlyQueued: false,
          alreadyRunning: true,
          jobState: resolvedJobState,
        };
      } else {
        if (
          resolvedJobState !== 'active' &&
          typeof dataSyncService.recordPlatformSyncState === 'function'
        ) {
          await dataSyncService.recordPlatformSyncState(userId, platform, 'queued', {
            timestamp: queuedAt,
            startedAt: queuedAt,
            syncGeneration: expectedGeneration,
          });
        }
        queuedPlatforms.push(platform);
        newlyQueuedPlatforms.push(platform);
        platformStatus[platform] = {
          status: 'queued',
          newlyQueued: true,
          alreadyRunning: false,
          jobState: resolvedJobState,
        };
      }
    } catch (queueErr) {
      // Skip redundant Redis lookup when queue failure is clearly a Redis outage/timeout
      let existingJob = null;
      if (!isRedisUnavailableError(queueErr)) {
        try {
          existingJob =
            expectedGeneration > 0
              ? await queues.getJobStatus(userId, platform, expectedGeneration)
              : await queues.getJobStatus(userId, platform);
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

      const fallbackStartedAt = new Date();
      if (typeof dataSyncService.recordPlatformSyncState === 'function') {
        const startRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'syncing', {
          timestamp: fallbackStartedAt,
          startedAt: fallbackStartedAt,
          syncGeneration: expectedGeneration,
        });
        if (startRes?.stale) {
          continue;
        }
      }

      try {
        const data = await platformAggregator.fetchSingleProfile(platform, handle);
        if (!data || data.status === 'failed') {
          const errMsg = data?.error || `Failed to sync ${platform}`;
          if (typeof dataSyncService.recordPlatformSyncState === 'function') {
            await dataSyncService.recordPlatformSyncState(userId, platform, 'failed', {
              error: errMsg,
              startedAt: fallbackStartedAt,
              syncGeneration: expectedGeneration,
            });
          }
          failedPlatforms.push({ platform, error: errMsg });
          platformStatus[platform] = { status: 'failed', error: errMsg };
          continue;
        }

        if (typeof dataSyncService.isSyncGenerationCurrent === 'function') {
          const stillCurrent = await dataSyncService.isSyncGenerationCurrent(
            userId,
            platform,
            expectedGeneration,
            handle
          );
          if (!stillCurrent) {
            continue;
          }
        }

        await dataSyncService.persistPlatformStats(userId, data);
        await upsolvingService.persistSyncedSubmissions(userId, data);
        if (typeof dataSyncService.recordPlatformSyncState === 'function') {
          await dataSyncService.recordPlatformSyncState(userId, platform, 'success', {
            startedAt: fallbackStartedAt,
            syncGeneration: expectedGeneration,
          });
        }
        syncedPlatforms.push(platform);
        platformStatus[platform] = { status: 'synced' };
      } catch (fallbackErr) {
        const errMsg = fallbackErr.message || `Failed to sync ${platform}`;
        if (typeof dataSyncService.recordPlatformSyncState === 'function') {
          await dataSyncService.recordPlatformSyncState(userId, platform, 'failed', {
            error: errMsg,
            startedAt: fallbackStartedAt,
            syncGeneration: expectedGeneration,
          });
        }
        failedPlatforms.push({ platform, error: errMsg });
        platformStatus[platform] = { status: 'failed', error: errMsg };
      }
    }
  }

  if (queuedPlatforms.length === 0 && syncedPlatforms.length === 0) {
    try {
      await cacheMiddleware.clearUserCache(userId);
  if (syncedPlatforms.length > 0 && typeof cacheMiddleware.clearLeaderboardCache === 'function') {
    try {
      await cacheMiddleware.clearLeaderboardCache();
    } catch (cacheErr) {
      logger.warn(`Failed to clear leaderboard cache after sync for ${userId}: ${cacheErr.message}`);
    }
  }
    } catch (cacheErr) {
      logger.warn(`Failed to clear user cache after 503 sync failure for ${userId}: ${cacheErr.message}`);
    }
    throw AppError.serviceUnavailable(
      `Failed to sync platform data: ${failedPlatforms.map((f) => `${f.platform} (${f.error})`).join('; ')}`
    );
  }

  await cacheMiddleware.clearUserCache(userId);
  if (syncedPlatforms.length > 0 && typeof cacheMiddleware.clearLeaderboardCache === 'function') {
    try {
      await cacheMiddleware.clearLeaderboardCache();
    } catch (cacheErr) {
      logger.warn(`Failed to clear leaderboard cache after sync for ${userId}: ${cacheErr.message}`);
    }
  }

  const hasFailures = failedPlatforms.length > 0;
  const hasQueued = queuedPlatforms.length > 0;
  const statusCode = hasQueued ? 202 : 200;

  let message = 'Sync jobs queued in the background';
  if (hasFailures && hasQueued) {
    message = 'Sync queued with partial platform failures';
  } else if (hasFailures) {
    message = 'Data sync completed with partial failures';
  } else if (!hasQueued) {
    message = 'Data synced successfully';
  } else if (newlyQueuedPlatforms.length === 0 && alreadyRunningPlatforms.length > 0) {
    message = 'Sync is already running or queued in the background';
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
        ? 'Sync is already running in the background. Stats will update once completed.'
        : 'Sync queued in the background. Stats will update once completed.')
      : message,
  });
});

module.exports = {
  syncContests,
  syncMyRatings,
  isRedisUnavailableError,
};
