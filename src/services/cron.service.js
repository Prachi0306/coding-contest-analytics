const mongoose = require('mongoose');
const dataSyncService = require('./dataSync.service');
const SyncLog = require('../models/SyncLog');
const distributedLock = require('../utils/distributedLock');
const cacheMiddleware = require('../middleware/cache.middleware');
const logger = require('../utils/logger');

const CONTEST_SYNC_LOCK_KEY = 'lock:cron:contest_sync';
const CONTEST_SYNC_LOCK_TTL_MS = 120000;
const FALLBACK_COOLDOWN_MS = 5 * 60 * 1000;


class CronService {

  async syncContests(options = {}) {
    const {
      source = 'manual',
      respectCooldown = false,
      lockTtlMs = CONTEST_SYNC_LOCK_TTL_MS,
      cooldownMs = FALLBACK_COOLDOWN_MS,
    } = options;

    const lockOutcome = await distributedLock.withLock(
      CONTEST_SYNC_LOCK_KEY,
      lockTtlMs,
      async ({ backend }) => {
        // When Redis lock is unavailable, check recent SyncLog cooldown before running scheduled/startup sync
        if (respectCooldown && backend !== 'redis' && mongoose.connection?.readyState === 1) {
          try {
            const cutoff = new Date(Date.now() - cooldownMs);
            const recentLog = await SyncLog.findOne({
              jobName: 'contest_sync',
              status: { $in: ['success', 'partial'] },
              createdAt: { $gte: cutoff },
            })
              .sort({ createdAt: -1 })
              .lean();

            if (recentLog) {
              logger.info(`[CRON] Skipping ${source} contest sync — recent run completed within cooldown`, {
                lastSyncAt: recentLog.createdAt,
              });
              return {
                status: 'skipped',
                reason: 'Recent sync completed within cooldown',
                durationMs: 0,
                results: { codeforces: null, leetcode: null, codechef: null },
                errors: [],
              };
            }
          } catch (cooldownErr) {
            logger.debug('[CRON] Cooldown check failed, continuing with sync', { error: cooldownErr.message });
          }
        }

        const startTime = Date.now();
        const results = { codeforces: null, leetcode: null, codechef: null };
        const errors = [];

        logger.info(`[CRON] Starting contest sync (${source}, lock=${backend})...`);

        try {
          results.codeforces = await this._retry(
            () => dataSyncService.syncCodeforcesContests(),
            'Codeforces'
          );
        } catch (err) {
          errors.push({ platform: 'codeforces', message: err.message });
          logger.error('[CRON] Codeforces sync failed after retries', { error: err.message });
        }

        try {
          results.leetcode = await this._retry(
            () => dataSyncService.syncLeetCodeContests(),
            'LeetCode'
          );
        } catch (err) {
          errors.push({ platform: 'leetcode', message: err.message });
          logger.error('[CRON] LeetCode sync failed after retries', { error: err.message });
        }

        try {
          results.codechef = await this._retry(
            () => dataSyncService.syncCodeChefContests(),
            'CodeChef'
          );
        } catch (err) {
          errors.push({ platform: 'codechef', message: err.message });
          logger.error('[CRON] CodeChef sync failed after retries', { error: err.message });
        }

        const durationMs = Date.now() - startTime;
        let status = 'success';
        if (errors.length === 3) status = 'failed';
        else if (errors.length > 0) status = 'partial';

        try {
          await SyncLog.create({
            jobName: 'contest_sync',
            status,
            durationMs,
            details: results,
            error: errors.length > 0 ? JSON.stringify(errors) : null,
          });
        } catch (logErr) {
          logger.error('[CRON] Failed to save SyncLog', { error: logErr.message });
        }

        logger.info(`[CRON] Contest sync completed in ${durationMs}ms`, {
          status,
          errors: errors.length,
        });

        if (status === 'success' || status === 'partial') {
          if (typeof cacheMiddleware.clearContestCache === 'function') {
            try {
              await cacheMiddleware.clearContestCache();
            } catch (cacheErr) {
              logger.warn('[CRON] Failed to invalidate contest cache after sync', {
                error: cacheErr.message,
              });
            }
          }
        }

        return { status, durationMs, results, errors };
      }
    );

    if (!lockOutcome.acquired) {
      logger.info(`[CRON] Skipping ${source} contest sync — distributed lock already held`);
      return {
        status: 'skipped',
        reason: 'Contest sync already in progress',
        durationMs: 0,
        results: { codeforces: null, leetcode: null, codechef: null },
        errors: [],
      };
    }

    return lockOutcome.result;
  }


  async _retry(fn, label, maxRetries = 2) {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const isPermanent = err?.statusCode && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429;
        if (isPermanent || attempt > maxRetries) {
          break;
        }
        const delay = attempt * 2000;
        logger.warn(`[CRON] ${label} attempt ${attempt} failed, retrying in ${delay}ms...`, {
          error: err.message,
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    throw lastError;
  }
}

module.exports = new CronService();
