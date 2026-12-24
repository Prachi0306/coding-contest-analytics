const platformAggregator = require('../services/platformAggregator.service');
const userRepository = require('../repositories/user.repository');
const User = require('../models/User');
const UserStats = require('../models/UserStats');
const dataSyncService = require('../services/dataSync.service');
const upsolvingService = require('../services/upsolving.service');
const queues = require('../jobs/queues');
const redisConfig = require('../config/redis');
const distributedLock = require('../utils/distributedLock');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const cacheMiddleware = require('../middleware/cache.middleware');

const STALE_THRESHOLD_MS = 30 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const INLINE_REFRESH_TIMEOUT_MS = 15000;
const ACTIVE_SYNC_STALE_MS = 5 * 60 * 1000;

const inFlightBackgroundRefreshes = new Map();

const runInlinePlatformRefresh = async (userId, platform, handle, options = {}) => {
  const expectedGeneration =
    Number.isInteger(options?.syncGeneration) && options.syncGeneration >= 0
      ? options.syncGeneration
      : 0;
  const normalizedHandle = String(handle || '').trim().toLowerCase();
  const key = `${userId}:${platform}:${normalizedHandle}:g${expectedGeneration}`;
  if (inFlightBackgroundRefreshes.has(key)) {
    return inFlightBackgroundRefreshes.get(key);
  }

  const task = (async () => {
    let timeoutId;
    const inlineStartedAt = new Date();
    if (typeof dataSyncService.isSyncGenerationCurrent === 'function') {
      const isCurrent = await dataSyncService.isSyncGenerationCurrent(
        userId,
        platform,
        expectedGeneration,
        handle
      );
      if (!isCurrent) {
        inFlightBackgroundRefreshes.delete(key);
        return;
      }
    }

    if (typeof dataSyncService.recordPlatformSyncState === 'function') {
      const startRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'syncing', {
        timestamp: inlineStartedAt,
        startedAt: inlineStartedAt,
        syncGeneration: expectedGeneration,
      });
      if (startRes?.stale) {
        inFlightBackgroundRefreshes.delete(key);
        return;
      }
    }
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Background refresh timed out for ${platform}`)),
          INLINE_REFRESH_TIMEOUT_MS
        );
        if (typeof timeoutId.unref === 'function') timeoutId.unref();
      });

      const data = await Promise.race([
        platformAggregator.fetchSingleProfile(platform, handle),
        timeoutPromise,
      ]);

      if (typeof dataSyncService.isSyncGenerationCurrent === 'function') {
        const stillCurrent = await dataSyncService.isSyncGenerationCurrent(
          userId,
          platform,
          expectedGeneration,
          handle
        );
        if (!stillCurrent) {
          return;
        }
      }

      if (data && data.status !== 'failed') {
        await dataSyncService.persistPlatformStats(userId, data);
        await upsolvingService.persistSyncedSubmissions(userId, data);
        let stateRes = { updated: true, stale: false };
        if (typeof dataSyncService.recordPlatformSyncState === 'function') {
          stateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'success', {
            startedAt: inlineStartedAt,
            syncGeneration: expectedGeneration,
          });
        }
        if (!stateRes?.stale) {
          await cacheMiddleware.clearUserCache(userId);
          if (typeof cacheMiddleware.clearLeaderboardCache === 'function') {
            await cacheMiddleware.clearLeaderboardCache();
          }
        }
      } else {
        const errMsg = data?.error || `Failed to sync ${platform}`;
        let stateRes = { updated: true, stale: false };
        if (typeof dataSyncService.recordPlatformSyncState === 'function') {
          stateRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'failed', {
            error: errMsg,
            startedAt: inlineStartedAt,
            syncGeneration: expectedGeneration,
          });
        }
        if (!stateRes?.stale) {
          await cacheMiddleware.clearUserCache(userId);
          if (typeof cacheMiddleware.clearLeaderboardCache === 'function') {
            await cacheMiddleware.clearLeaderboardCache();
          }
        }
      }
    } catch (err) {
      logger.warn(`Dashboard background refresh failed for ${platform} (user ${userId}): ${err.message}`);
      let errRes = { updated: true, stale: false };
      if (typeof dataSyncService.recordPlatformSyncState === 'function') {
        errRes = await dataSyncService.recordPlatformSyncState(userId, platform, 'failed', {
          error: err?.message || `Background refresh failed for ${platform}`,
          startedAt: inlineStartedAt,
          syncGeneration: expectedGeneration,
        });
      }
      if (!errRes?.stale) {
        await cacheMiddleware.clearUserCache(userId);
      }
    } finally {
      clearTimeout(timeoutId);
      inFlightBackgroundRefreshes.delete(key);
    }
  })();

  inFlightBackgroundRefreshes.set(key, task);
  return task;
};

const triggerStaleBackgroundRefresh = async (userId, staleEntries = []) => {
  if (!staleEntries || staleEntries.length === 0) return false;

  let triggeredAny = false;

  for (const entry of staleEntries) {
    const platform = Array.isArray(entry) ? entry[0] : entry.platform;
    const handle = Array.isArray(entry) ? entry[1] : entry.handle;
    const syncGeneration = Array.isArray(entry)
      ? (Number.isInteger(entry[2]) ? entry[2] : 0)
      : (Number.isInteger(entry?.syncGeneration) ? entry.syncGeneration : 0);

    const cooldownKey = `cooldown:dashboard:refresh:${userId}:${platform}`;
    const lease = await distributedLock.acquireLock(cooldownKey, REFRESH_COOLDOWN_MS);
    if (!lease.acquired) {
      continue;
    }

    triggeredAny = true;

    let redisReady = false;
    try {
      const redis = redisConfig.getRedisConnection();
      redisReady = Boolean(redis && redis.status === 'ready');
    } catch {
      redisReady = false;
    }

    if (redisReady) {
      const enqueuePromise =
        syncGeneration > 0
          ? queues.addPlatformSyncJob(userId, platform, handle, { syncGeneration })
          : queues.addPlatformSyncJob(userId, platform, handle);
      Promise.race([
        enqueuePromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Queue timeout')), 800)),
      ]).catch(() => {
        void runInlinePlatformRefresh(userId, platform, handle, { syncGeneration });
      });
    } else {
      void runInlinePlatformRefresh(userId, platform, handle, { syncGeneration });
    }
  }

  return triggeredAny;
};


const getProfile = asyncHandler(async (req, res) => {
  const user = await userRepository.findById(req.user.id);

  if (!user) {
    throw AppError.notFound('User not found');
  }

  const platformHandles = User.resolveHandles(user);
  const configuredEntries = Object.entries(platformHandles).filter(
    ([, h]) => h && typeof h === 'string' && h.trim()
  );

  if (configuredEntries.length === 0) {
    return sendSuccess(res, 200, 'No platforms connected', {
      platforms: [],
      failedPlatforms: [],
      platformSyncStatus: {},
      summary: { total: 0, success: 0, failed: 0, pending: 0 },
      source: 'database',
      stale: false,
      refreshing: false,
      lastSyncedAt: null,
      lastSyncAttemptAt: null,
    });
  }

  const connectedPlatforms = configuredEntries.map(([platform]) => platform);

  let statsQuery = UserStats.find({
    userId: req.user.id,
    platform: { $in: connectedPlatforms },
  });
  if (statsQuery && typeof statsQuery.sort === 'function') {
    statsQuery = statsQuery.sort({ timestamp: 1 });
  }
  if (statsQuery && typeof statsQuery.lean === 'function') {
    statsQuery = statsQuery.lean();
  }
  const dbStats = (await statsQuery) || [];

  const statsByPlatform = new Map();
  for (const row of dbStats) {
    const plat = String(row.platform || '').toLowerCase();
    if (!statsByPlatform.has(plat)) {
      statsByPlatform.set(plat, []);
    }
    statsByPlatform.get(plat).push(row);
  }

  const syncMetaMap = user.platformSyncStatus || {};
  const platformSyncStatus = {};
  const platforms = [];
  const failedPlatforms = [];
  const staleEntries = [];
  let syncedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let latestSuccessOverallMs = 0;
  let latestAttemptOverallMs = 0;
  let hasActiveSync = false;

  for (const [platform, rawHandle] of configuredEntries) {
    const handle = rawHandle.trim();
    const normalizedHandle = handle.toLowerCase();
    const rawEntries = statsByPlatform.get(platform) || [];
    const entries = rawEntries.filter((row) => {
      const rowHandle = typeof row.handle === 'string' ? row.handle.trim().toLowerCase() : '';
      return !rowHandle || rowHandle === normalizedHandle;
    });

    const meta = syncMetaMap[platform] || {};
    const metaGen = Number(meta.syncGeneration) || 0;
    const metaAttemptMs = meta.lastAttemptAt ? new Date(meta.lastAttemptAt).getTime() : 0;
    const metaSuccessMs = meta.lastSuccessAt ? new Date(meta.lastSuccessAt).getTime() : 0;
    const inlineActive = inFlightBackgroundRefreshes.has(
      `${req.user.id}:${platform}:${normalizedHandle}:g${metaGen}`
    );
    const queueActiveInMeta =
      (meta.status === 'queued' || meta.status === 'syncing') &&
      metaAttemptMs > 0 &&
      Date.now() - metaAttemptMs < ACTIVE_SYNC_STALE_MS;

    if (inlineActive || queueActiveInMeta) {
      hasActiveSync = true;
    }

    if (Number.isFinite(metaAttemptMs) && metaAttemptMs > latestAttemptOverallMs) {
      latestAttemptOverallMs = metaAttemptMs;
    }

    if (entries.length === 0) {
      const effectiveSuccessMs = Number.isFinite(metaSuccessMs) && metaSuccessMs > 0 ? metaSuccessMs : 0;
      if (effectiveSuccessMs > latestSuccessOverallMs) {
        latestSuccessOverallMs = effectiveSuccessMs;
      }

      const isMetaFresh =
        meta.status === 'success' &&
        effectiveSuccessMs > 0 &&
        Date.now() - effectiveSuccessMs <= STALE_THRESHOLD_MS;

      const isFailed = meta.status === 'failed';
      const isSuccessUnrated = meta.status === 'success';
      const isStale = !isMetaFresh;

      if (isStale && !inlineActive && !queueActiveInMeta) {
        staleEntries.push({ platform, handle, syncGeneration: metaGen });
      }

      if (isFailed) {
        failedCount += 1;
        failedPlatforms.push({
          platform,
          handle,
          error: meta.lastError || 'Sync failed',
          lastAttemptAt: metaAttemptMs > 0 ? new Date(metaAttemptMs).toISOString() : null,
          lastSuccessAt: effectiveSuccessMs > 0 ? new Date(effectiveSuccessMs).toISOString() : null,
        });
      } else if (isSuccessUnrated) {
        syncedCount += 1;
      } else {
        pendingCount += 1;
      }

      platformSyncStatus[platform] = {
        status: inlineActive ? 'syncing' : (meta.status && meta.status !== 'idle' ? meta.status : 'pending'),
        lastAttemptAt: metaAttemptMs > 0 ? new Date(metaAttemptMs).toISOString() : null,
        lastSuccessAt: effectiveSuccessMs > 0 ? new Date(effectiveSuccessMs).toISOString() : null,
        lastError: isFailed ? (meta.lastError || 'Sync failed') : '',
      };

      platforms.push({
        platform,
        handle,
        status: isFailed ? 'failed' : (isSuccessUnrated ? 'success' : 'pending'),
        rating: null,
        maxRating: null,
        contests: [],
        stale: isStale,
      });
      continue;
    }

    const sorted = [...entries].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    const numericEntries = sorted.filter(
      (e) => typeof e.newRating === 'number' && Number.isFinite(e.newRating)
    );
    const latestRated = numericEntries.length > 0 ? numericEntries[numericEntries.length - 1] : null;
    const maxRating = numericEntries.length > 0
      ? Math.max(...numericEntries.map((e) => e.newRating))
      : null;

    let platformUpdatedMs = 0;
    const contests = sorted.map((entry) => {
      const updatedMs = new Date(entry.updatedAt || entry.timestamp).getTime();
      if (Number.isFinite(updatedMs) && updatedMs > platformUpdatedMs) {
        platformUpdatedMs = updatedMs;
      }
      return {
        contestId: entry.contestId,
        contestName: entry.contestName || '',
        rank: entry.rank ?? 0,
        rating: entry.newRating ?? null,
        newRating: entry.newRating ?? null,
        oldRating: entry.oldRating ?? 0,
        ratingChange: entry.ratingChange ?? 0,
        timestamp: entry.timestamp,
      };
    });

    const effectiveSuccessMs =
      Number.isFinite(metaSuccessMs) && metaSuccessMs > 0 ? metaSuccessMs : platformUpdatedMs;
    if (effectiveSuccessMs > latestSuccessOverallMs) {
      latestSuccessOverallMs = effectiveSuccessMs;
    }

    const isStale =
      !effectiveSuccessMs || Date.now() - effectiveSuccessMs > STALE_THRESHOLD_MS;

    if (isStale && !inlineActive && !queueActiveInMeta) {
      staleEntries.push({ platform, handle, syncGeneration: metaGen });
    }

    const latestFailed = meta.status === 'failed';
    if (latestFailed) {
      failedPlatforms.push({
        platform,
        handle,
        error: meta.lastError || 'Sync failed',
        lastAttemptAt: metaAttemptMs > 0 ? new Date(metaAttemptMs).toISOString() : null,
        lastSuccessAt: effectiveSuccessMs > 0 ? new Date(effectiveSuccessMs).toISOString() : null,
      });
    }

    platformSyncStatus[platform] = {
      status: inlineActive
        ? 'syncing'
        : (meta.status && meta.status !== 'idle' ? meta.status : 'success'),
      lastAttemptAt: metaAttemptMs > 0
        ? new Date(metaAttemptMs).toISOString()
        : (effectiveSuccessMs > 0 ? new Date(effectiveSuccessMs).toISOString() : null),
      lastSuccessAt: effectiveSuccessMs > 0 ? new Date(effectiveSuccessMs).toISOString() : null,
      lastError: latestFailed ? (meta.lastError || 'Sync failed') : '',
    };

    syncedCount += 1;
    platforms.push({
      platform,
      handle,
      status: 'success',
      rating: latestRated ? latestRated.newRating : null,
      maxRating,
      contests,
      stale: isStale,
    });
  }

  const triggeredRefresh = await triggerStaleBackgroundRefresh(req.user.id, staleEntries);
  const refreshing = Boolean(triggeredRefresh || hasActiveSync);

  return sendSuccess(res, 200, 'Platform profiles retrieved from database', {
    platforms,
    failedPlatforms,
    platformSyncStatus,
    summary: {
      total: configuredEntries.length,
      success: syncedCount,
      failed: failedCount,
      pending: pendingCount,
    },
    source: 'database',
    stale: staleEntries.length > 0,
    refreshing,
    lastSyncedAt: latestSuccessOverallMs > 0 ? new Date(latestSuccessOverallMs).toISOString() : null,
    lastSyncAttemptAt:
      latestAttemptOverallMs > 0
        ? new Date(latestAttemptOverallMs).toISOString()
        : (latestSuccessOverallMs > 0 ? new Date(latestSuccessOverallMs).toISOString() : null),
  });
});


const connectPlatforms = asyncHandler(async (req, res) => {
  const { codeforces, leetcode, codechef } = req.body;

  if (!codeforces && !leetcode && !codechef) {
    throw AppError.badRequest(
      'At least one platform handle must be provided'
    );
  }

  const updates = {};
  if (codeforces !== undefined) updates.codeforces = codeforces.trim();
  if (leetcode !== undefined) updates.leetcode = leetcode.trim();
  if (codechef !== undefined) updates.codechef = codechef.trim();

  const existingUser = await userRepository.findById(req.user.id);
  if (!existingUser) {
    throw AppError.notFound('User not found');
  }
  const oldHandles = User.resolveHandles(existingUser);

  // Preserve historical records under the previous handle before switching handles
  await dataSyncService.preserveHandleHistory(req.user.id, oldHandles, updates);

  const updatedUser = await userRepository.updatePlatformHandles(
    req.user.id,
    updates
  );

  if (!updatedUser) {
    throw AppError.notFound('User not found');
  }

  // Atomically reset sync state & bump syncGeneration AFTER handle update so in-flight
  // workers/inline syncs for the prior handle can never acquire the new generation
  let hasChangedHandle = false;
  for (const plat of ['codeforces', 'leetcode', 'codechef']) {
    if (updates[plat] !== undefined) {
      const prev = (oldHandles[plat] || '').trim().toLowerCase();
      const next = updates[plat].trim().toLowerCase();
      if (prev !== next) {
        hasChangedHandle = true;
        if (typeof dataSyncService.recordPlatformSyncState === 'function') {
          await dataSyncService.recordPlatformSyncState(req.user.id, plat, 'idle');
        }
      }
    }
  }

  logger.info(`Platform handles updated for user ${req.user.id}`, {
    platforms: Object.keys(updates),
  });

  await cacheMiddleware.clearUserCache(req.user.id);
  if (hasChangedHandle && typeof cacheMiddleware.clearLeaderboardCache === 'function') {
    await cacheMiddleware.clearLeaderboardCache();
  }

  return sendSuccess(res, 200, 'Platform handles updated', {
    platformHandles: updatedUser.platformHandles,
  });
});


const getConnectionStatus = asyncHandler(async (req, res) => {
  const user = await userRepository.findById(req.user.id);

  if (!user) {
    throw AppError.notFound('User not found');
  }

  const platformHandles = User.resolveHandles(user);

  const status = {
    codeforces: {
      connected: !!platformHandles.codeforces,
      handle: platformHandles.codeforces || '',
    },
    leetcode: {
      connected: !!platformHandles.leetcode,
      handle: platformHandles.leetcode || '',
    },
    codechef: {
      connected: !!platformHandles.codechef,
      handle: platformHandles.codechef || '',
    },
  };

  return sendSuccess(res, 200, 'Platform connection status', { status });
});

module.exports = {
  getProfile,
  connectPlatforms,
  getConnectionStatus,
  inFlightBackgroundRefreshes,
};
