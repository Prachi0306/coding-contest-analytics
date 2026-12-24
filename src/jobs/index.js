const queues = require('./queues');
const workers = require('./workers');
const redisConfig = require('../config/redis');
const { getRedisKeyPrefix } = require('../utils/redisNamespace');
const logger = require('../utils/logger');

const _shouldScheduleRecurringJobs = (options = {}) => {
  if (typeof options.scheduleRecurring === 'boolean') {
    return options.scheduleRecurring;
  }
  const raw = process.env.ENABLE_RECURRING_JOBS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const normalized = String(raw).trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return !getRedisKeyPrefix();
};

const DEFAULT_RECOVERY_BASE_DELAY_MS = 5000;
const DEFAULT_RECOVERY_MAX_DELAY_MS = 30000;
const DEFAULT_AUTH_RECOVERY_DELAY_MS = 60000;

let initialized = false;
let initPromise = null;
let shuttingDown = false;
let recoveryTimer = null;
let recoveryAttempts = 0;
let recoveryClient = null;
let recoveryReadyHandler = null;


const _clearRecovery = () => {
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  if (recoveryClient && recoveryReadyHandler) {
    try {
      if (typeof recoveryClient.off === 'function') {
        recoveryClient.off('ready', recoveryReadyHandler);
      } else if (typeof recoveryClient.removeListener === 'function') {
        recoveryClient.removeListener('ready', recoveryReadyHandler);
      }
    } catch {
      // Ignore listener detach errors
    }
  }
  recoveryClient = null;
  recoveryReadyHandler = null;
};


const _scheduleRecovery = (options = {}) => {
  if (initialized || shuttingDown || options.disableRecovery) {
    return;
  }

  const authError =
    typeof redisConfig.hasRecentAuthError === 'function' && redisConfig.hasRecentAuthError();

  // Attach 'ready' recovery listener only when not in an auth-failure loop
  if (!authError && !recoveryReadyHandler && typeof redisConfig.getRedisConnection === 'function') {
    try {
      const sharedClient = redisConfig.getRedisConnection();
      if (sharedClient && sharedClient.status !== 'end' && typeof sharedClient.once === 'function') {
        recoveryClient = sharedClient;
        recoveryReadyHandler = () => {
          const clientRef = recoveryClient;
          recoveryReadyHandler = null;
          recoveryClient = null;
          if (!initialized && !shuttingDown && clientRef && clientRef.status === 'ready') {
            void initJobSystem(options);
          }
        };
        sharedClient.once('ready', recoveryReadyHandler);
      }
    } catch {
      // Fall back to periodic timer probe only
    }
  }

  if (recoveryTimer) {
    return;
  }

  recoveryAttempts += 1;
  const delay = authError
    ? (options.authRecoveryDelayMs || DEFAULT_AUTH_RECOVERY_DELAY_MS)
    : Math.min((options.recoveryDelayMs || DEFAULT_RECOVERY_BASE_DELAY_MS) * recoveryAttempts, DEFAULT_RECOVERY_MAX_DELAY_MS);

  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    if (!initialized && !shuttingDown) {
      void initJobSystem(options);
    }
  }, delay);

  if (typeof recoveryTimer.unref === 'function') {
    recoveryTimer.unref();
  }
};


const initJobSystem = async (options = {}) => {
  if (initialized) {
    logger.warn('Job system already initialized, skipping');
    return true;
  }

  if (shuttingDown) {
    return false;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const redisUp = await redisConfig.isRedisAvailable();
      if (!redisUp) {
        logger.warn('Redis is not available — background jobs disabled until Redis recovers.');
        _scheduleRecovery(options);
        return false;
      }

      if (shuttingDown) {
        return false;
      }

      _clearRecovery();

      try {
        queues.initQueues();
        workers.startWorkers();
        queues.setWorkersActive(true);
        if (_shouldScheduleRecurringJobs(options)) {
          await queues.scheduleRecurringJobs();
        } else {
          logger.info('Skipping automatic recurring BullMQ jobs (ENABLE_RECURRING_JOBS disabled / namespaced staging)');
        }

        if (shuttingDown) {
          throw new Error('Job system shutdown requested during initialization');
        }

        initialized = true;
        recoveryAttempts = 0;
        logger.info('Background job system fully initialized');
        return true;
      } catch (setupErr) {
        // Roll back any partially initialized workers/queues
        queues.setWorkersActive(false);
        await workers.stopWorkers().catch(() => {});
        await queues.closeQueues().catch(() => {});
        initialized = false;
        throw setupErr;
      }
    } catch (error) {
      logger.error('Failed to initialize job system', {
        error: error.message,
        stack: error.stack,
      });
      logger.warn('Server will continue without background jobs');
      _scheduleRecovery(options);
      return false;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
};


const shutdownJobSystem = async () => {
  shuttingDown = true;
  _clearRecovery();

  if (initPromise) {
    try {
      await initPromise;
    } catch {
      // Ignore init error during shutdown
    }
  }

  try {
    queues.setWorkersActive(false);
    await workers.stopWorkers();
    await queues.closeQueues();
    await redisConfig.closeRedisConnections();
    initialized = false;
    recoveryAttempts = 0;
    logger.info('Background job system shut down');
  } catch (error) {
    logger.error('Error shutting down job system', { error: error.message });
  } finally {
    shuttingDown = false;
  }
};

const isJobSystemActive = () => initialized && workers.hasActiveWorkers();

module.exports = {
  initJobSystem,
  shutdownJobSystem,
  isJobSystemActive,
};
