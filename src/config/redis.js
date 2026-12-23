const IORedis = require('ioredis');
const config = require('./index');
const logger = require('../utils/logger');

const MAX_RECONNECT_DELAY_MS = 15000;

let connectionInstance = null;
const trackedConnections = new Set();

const defaultRetryStrategy = (role = 'default') => (times) => {
  const delay = Math.min(Math.max(1, times) * 1000, MAX_RECONNECT_DELAY_MS);
  if (times === 5 || times % 10 === 0) {
    logger.warn(`Redis ${role}: reconnect attempt ${times}, retrying in ${delay}ms`);
  }
  return delay;
};


const isRedisAvailable = async () => {
  const testConn = new IORedis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    connectTimeout: 3000,
    retryStrategy: () => null,
  });

  testConn.on('error', () => {});

  try {
    const result = await testConn.ping();
    await testConn.quit();
    return result === 'PONG';
  } catch {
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

  const connection = new IORedis(config.redisUrl, {
    enableReadyCheck: false,
    connectTimeout: 5000,
    retryStrategy: options.retryStrategy || defaultRetryStrategy(role),
    ...options,
    maxRetriesPerRequest: resolvedMaxRetries,
  });

  trackedConnections.add(connection);
  connection.once('end', () => {
    trackedConnections.delete(connection);
    if (connectionInstance === connection) {
      connectionInstance = null;
    }
  });

  connection.on('connect', () => {
    logger.info(`Redis ${role}: connected`);
  });

  connection.on('error', (err) => {
    logger.debug(`Redis ${role}: ${err.message}`);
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
};

