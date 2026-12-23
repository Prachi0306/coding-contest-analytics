const queues = require('./queues');
const workers = require('./workers');
const redisConfig = require('../config/redis');
const logger = require('../utils/logger');

const DEFAULT_RECOVERY_BASE_DELAY_MS = 5000;
const DEFAULT_RECOVERY_MAX_DELAY_MS = 30000;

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

  // Listen to shared Redis 'ready' event for immediate recovery when Redis reconnects
  if (!recoveryReadyHandler && typeof redisConfig.getRedisConnection === 'function') {
    try {
      const sharedClient = redisConfig.getRedisConnection();
      if (sharedClient && typeof sharedClient.once === 'function') {
        recoveryClient = sharedClient;
        recoveryReadyHandler = () => {
          recoveryReadyHandler = null;
          recoveryClient = null;
          if (!initialized && !shuttingDown) {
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
  const baseDelay = options.recoveryDelayMs || DEFAULT_RECOVERY_BASE_DELAY_MS;
  const delay = Math.min(baseDelay * recoveryAttempts, DEFAULT_RECOVERY_MAX_DELAY_MS);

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
        await queues.scheduleRecurringJobs();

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
