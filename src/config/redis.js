const IORedis = require('ioredis');
const config = require('./index');
const logger = require('../utils/logger');
const {
  normalizeRedisKeyPrefix,
  getRedisKeyPrefix,
  prefixRedisKey,
  prefixRedisPattern,
  isKeyInNamespace,
  stripRedisKeyPrefix,
  getBullMQPrefix,
  getBullMQJobScope,
  buildScopedJobId,
} = require('../utils/redisNamespace');

const MAX_RECONNECT_DELAY_MS = 15000;
const AUTH_RETRY_BASE_DELAY_MS = 30000;
const AUTH_RETRY_MAX_DELAY_MS = 60000;
const MAX_AUTH_RETRY_ATTEMPTS = 2;

let connectionInstance = null;
let recentAuthError = false;
const trackedConnections = new Set();

const isRedisAuthError = (err) => {
  const msg = err && err.message ? String(err.message) : String(err || '');
  return /WRONGPASS|NOAUTH|invalid username-password pair|ERR invalid password|AUTH failed/i.test(msg);
};

const sanitizeErrorMessage = (err) => {
  const msg = err && err.message ? String(err.message) : String(err || 'Unknown Redis error');
  return msg.replace(/[a-z0-9+.-]+:\/\/[^\s]+/gi, '<REDACTED_URL>');
};

const hasRecentAuthError = () => recentAuthError;

const defaultRetryStrategy = (role = 'default', state = null) => (times) => {
  if (state && state.authFailed) {
    if (times > MAX_AUTH_RETRY_ATTEMPTS) {
      logger.error(`Redis ${role}: stopping reconnect attempts after ${MAX_AUTH_RETRY_ATTEMPTS} authentication failures`);
      return null;
    }
    const authDelay = Math.min(AUTH_RETRY_BASE_DELAY_MS * Math.max(1, times), AUTH_RETRY_MAX_DELAY_MS);
    logger.warn(`Redis ${role}: authentication failure backoff, retry ${times} in ${authDelay}ms`);
    return authDelay;
  }

  const delay = Math.min(Math.max(1, times) * 1000, MAX_RECONNECT_DELAY_MS);
  if (times === 5 || times % 10 === 0) {
    logger.warn(`Redis ${role}: reconnect attempt ${times}, retrying in ${delay}ms`);
  }
  return delay;
};


const isRedisAvailable = async () => {
  let probeAuthError = false;
  const testConn = new IORedis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    connectTimeout: 3000,
    retryStrategy: () => null,
  });

  testConn.on('error', (err) => {
    if (isRedisAuthError(err)) {
      probeAuthError = true;
      recentAuthError = true;
      logger.error(`Redis availability probe authentication failed: ${sanitizeErrorMessage(err)}`);
    }
  });

  try {
    const result = await testConn.ping();
    await testConn.quit();
    if (result === 'PONG') {
      recentAuthError = false;
      return true;
    }
    return false;
  } catch (err) {
    if (isRedisAuthError(err)) {
      probeAuthError = true;
      recentAuthError = true;
    } else if (!probeAuthError) {
      recentAuthError = false;
    }
    try { testConn.disconnect(); } catch {}
    return false;
  }
};


const createRedisConnection = (role = 'default', options = {}) => {
  const isWorkerRole = typeof role === 'string' && role.startsWith('worker');
  const resolvedMaxRetries =
    options.maxRetriesPerRequest !== undefined
      ? options.maxRetriesPerRequest
      : (isWorkerRole ? null : 3);

  const connState = { authFailed: false };

  const connectionOptions = {
    enableReadyCheck: true,
    connectTimeout: 5000,
    retryStrategy: options.retryStrategy || defaultRetryStrategy(role, connState),
    ...options,
    maxRetriesPerRequest: resolvedMaxRetries,
  };
  // Never pass ioredis keyPrefix because BullMQ rejects it and shared clients use explicit prefixing
  delete connectionOptions.keyPrefix;

  const connection = new IORedis(config.redisUrl, connectionOptions);

  trackedConnections.add(connection);
  connection.once('end', () => {
    trackedConnections.delete(connection);
    if (connectionInstance === connection) {
      connectionInstance = null;
    }
  });

  connection.on('ready', () => {
    connState.authFailed = false;
    recentAuthError = false;
    logger.info(`Redis ${role}: ready`);
  });

  connection.on('error', (err) => {
    if (isRedisAuthError(err)) {
      const firstAuthHit = !connState.authFailed;
      connState.authFailed = true;
      recentAuthError = true;
      if (firstAuthHit) {
        logger.error(`Redis ${role}: authentication failed (${sanitizeErrorMessage(err)})`);
      }
      return;
    }

    connState.authFailed = false;
    logger.debug(`Redis ${role}: ${sanitizeErrorMessage(err)}`);
  });

  return connection;
};


const createWorkerRedisConnection = (role = 'worker', options = {}) => {
  return createRedisConnection(role, {
    ...options,
    maxRetriesPerRequest: null,
  });
};


const getRedisConnection = () => {
  if (!connectionInstance || connectionInstance.status === 'end') {
    connectionInstance = createRedisConnection('shared', { maxRetriesPerRequest: 3 });
  }
  return connectionInstance;
};


const closeRedisConnections = async () => {
  const toClose = new Set(trackedConnections);
  if (connectionInstance) {
    toClose.add(connectionInstance);
  }
  connectionInstance = null;
  trackedConnections.clear();

  for (const conn of toClose) {
    try {
      if (conn.status === 'ready' || conn.status === 'connect') {
        await conn.quit();
      } else {
        conn.disconnect();
      }
    } catch (error) {
      logger.warn(`Redis close error (safe to ignore): ${error.message}`);
      try { conn.disconnect(); } catch {}
    }
  }

  if (toClose.size > 0) {
    logger.info(`Closed ${toClose.size} Redis connection(s)`);
  }
};


const getTrackedConnectionCount = () => trackedConnections.size;

module.exports = {
  isRedisAvailable,
  createRedisConnection,
  createWorkerRedisConnection,
  getRedisConnection,
  closeRedisConnections,
  defaultRetryStrategy,
  getTrackedConnectionCount,
  isRedisAuthError,
  hasRecentAuthError,
  normalizeRedisKeyPrefix,
  getRedisKeyPrefix,
  prefixRedisKey,
  prefixRedisPattern,
  isKeyInNamespace,
  stripRedisKeyPrefix,
  getBullMQPrefix,
  getBullMQJobScope,
  buildScopedJobId,
};

