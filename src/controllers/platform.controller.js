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

const inFlightBackgroundRefreshes = new Map();

const runInlinePlatformRefresh = async (userId, platform, handle) => {
  const key = `${userId}:${platform}`;
  if (inFlightBackgroundRefreshes.has(key)) {
    return inFlightBackgroundRefreshes.get(key);
  }

  const task = (async () => {
    let timeoutId;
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

      if (data && data.status !== 'failed') {
        await dataSyncService.persistPlatformStats(userId, data);
        await upsolvingService.persistSyncedSubmissions(userId, data);
        await cacheMiddleware.clearUserCache(userId);
      }
    } catch (err) {
      logger.warn(`Dashboard background refresh failed for ${platform} (user ${userId}): ${err.message}`);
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

  for (const [platform, handle] of staleEntries) {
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
      Promise.race([
        queues.addPlatformSyncJob(userId, platform, handle),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Queue timeout')), 800)),
      ]).catch(() => {
        void runInlinePlatformRefresh(userId, platform, handle);
      });
    } else {
      void runInlinePlatformRefresh(userId, platform, handle);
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
      summary: { total: 0, success: 0, failed: 0 },
      source: 'database',
      stale: false,
      refreshing: false,
      lastSyncedAt: null,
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

  const platforms = [];
  const staleEntries = [];
  let syncedCount = 0;
  let pendingCount = 0;
  let latestOverallMs = 0;

  for (const [platform, rawHandle] of configuredEntries) {
    const handle = rawHandle.trim();
    const entries = statsByPlatform.get(platform) || [];

    if (entries.length === 0) {
      pendingCount += 1;
      staleEntries.push([platform, handle]);
      platforms.push({
        platform,
        handle,
        status: 'pending',
        rating: null,
        maxRating: null,
        contests: [],
        stale: true,
      });
      continue;
    }

    const sorted = [...entries].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    const latest = sorted[sorted.length - 1];
    const numericRatings = sorted
      .map((e) => e.newRating)
      .filter((r) => typeof r === 'number' && Number.isFinite(r));
    const maxRating = numericRatings.length > 0 ? Math.max(...numericRatings) : null;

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

    if (platformUpdatedMs > latestOverallMs) {
      latestOverallMs = platformUpdatedMs;
    }

    const isStale =
      !platformUpdatedMs || Date.now() - platformUpdatedMs > STALE_THRESHOLD_MS;

    if (isStale) {
      staleEntries.push([platform, handle]);
    }

    syncedCount += 1;
    platforms.push({
      platform,
      handle,
      status: 'success',
      rating: typeof latest.newRating === 'number' ? latest.newRating : null,
      maxRating,
      contests,
      stale: isStale,
    });
  }

  const refreshing = await triggerStaleBackgroundRefresh(req.user.id, staleEntries);

  return sendSuccess(res, 200, 'Platform profiles retrieved from database', {
    platforms,
    failedPlatforms: [],
    summary: {
      total: configuredEntries.length,
      success: syncedCount,
      failed: 0,
      pending: pendingCount,
    },
    source: 'database',
    stale: staleEntries.length > 0,
    refreshing,
    lastSyncedAt: latestOverallMs > 0 ? new Date(latestOverallMs).toISOString() : null,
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

  const updatedUser = await userRepository.updatePlatformHandles(
    req.user.id,
    updates
  );

  if (!updatedUser) {
    throw AppError.notFound('User not found');
  }

  logger.info(`Platform handles updated for user ${req.user.id}`, {
    platforms: Object.keys(updates),
  });

  await cacheMiddleware.clearUserCache(req.user.id);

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
