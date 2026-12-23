const cron = require('node-cron');
const cronService = require('../services/cron.service');
const jobsIndex = require('../jobs');
const logger = require('../utils/logger');



let contestSyncTask = null;
let startupSyncTimer = null;


const initCronJobs = (options = {}) => {
  if (contestSyncTask) {
    logger.warn('[CRON] Cron jobs already initialized, skipping duplicate registration');
    return contestSyncTask;
  }

  contestSyncTask = cron.schedule('0 */6 * * *', async () => {
    if (jobsIndex.isJobSystemActive()) {
      logger.debug('[CRON] BullMQ recurring scheduler active; skipping redundant node-cron trigger');
      return;
    }

    logger.info('[CRON] Triggering scheduled contest sync...');
    try {
      await cronService.syncContests({ source: 'node-cron', respectCooldown: true });
    } catch (err) {
      logger.error('[CRON] Scheduled contest sync threw an unhandled error', {
        error: err.message,
      });
    }
  }, {
    scheduled: true,
    timezone: 'UTC',
  });

  logger.info('═══════════════════════════════════════════════');
  logger.info('  ⏰ Cron jobs initialized');
  logger.info('  📋 Contest Sync: Every 6 hours (UTC) + ON STARTUP');
  logger.info('═══════════════════════════════════════════════');

  // Trigger initial sync on startup for fresh deployments (guarded by distributed lock + cooldown)
  if (options.triggerStartupSync !== false) {
    startupSyncTimer = setTimeout(async () => {
      startupSyncTimer = null;
      logger.info('[CRON] Triggering initial startup contest sync...');
      try {
        await cronService.syncContests({ source: 'startup', respectCooldown: true });
      } catch (err) {
        logger.error('[CRON] Initial sync failed', { error: err.message });
      }
    }, 2000);
    if (typeof startupSyncTimer.unref === 'function') {
      startupSyncTimer.unref();
    }
  }

  return contestSyncTask;
};


const stopCronJobs = () => {
  if (startupSyncTimer) {
    clearTimeout(startupSyncTimer);
    startupSyncTimer = null;
  }
  if (contestSyncTask) {
    contestSyncTask.stop();
    contestSyncTask = null;
    logger.info('[CRON] All cron jobs stopped');
  }
};

module.exports = {
  initCronJobs,
  stopCronJobs,
};
