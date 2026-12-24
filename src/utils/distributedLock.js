const crypto = require('crypto');
const redisConfig = require('../config/redis');
const { prefixRedisKey } = require('../utils/redisNamespace');
const logger = require('../utils/logger');

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const EXTEND_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

const localLocks = new Map();

function _getReadyRedis() {
  try {
    const redis = redisConfig.getRedisConnection();
    if (redis && redis.status === 'ready' && typeof redis.set === 'function' && typeof redis.eval === 'function') {
      return redis;
    }
  } catch {
    // Fallback to in-process lock
  }
  return null;
}

function _withTimeout(promise, ms = 400) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Redis lock operation timeout')), ms)),
  ]);
}

function _acquireLocalLock(key, token, ttlMs) {
  const now = Date.now();
  const existing = localLocks.get(key);
  if (existing && existing.expiresAt > now) {
    return false;
  }
  localLocks.set(key, { token, expiresAt: now + ttlMs });
  return true;
}

function _releaseLocalLock(key, token) {
  const existing = localLocks.get(key);
  if (existing && existing.token === token) {
    localLocks.delete(key);
    return true;
  }
  return false;
}

function _extendLocalLock(key, token, ttlMs) {
  const now = Date.now();
  const existing = localLocks.get(key);
  if (existing && existing.token === token && existing.expiresAt > now) {
    existing.expiresAt = now + ttlMs;
    return true;
  }
  return false;
}

async function acquireLock(lockKey, ttlMs = 60000) {
  const token = crypto.randomUUID();
  const safeTtl = Math.max(100, Number(ttlMs) || 60000);
  const scopedKey = prefixRedisKey(lockKey);
  const redis = _getReadyRedis();

  if (redis) {
    try {
      const ok = await _withTimeout(redis.set(scopedKey, token, 'PX', safeTtl, 'NX'));
      if (ok === 'OK') {
        return { acquired: true, token, key: scopedKey, backend: 'redis' };
      }
      return { acquired: false, token: null, key: scopedKey, backend: 'redis' };
    } catch (err) {
      logger.debug(`Distributed lock Redis acquire fallback (${scopedKey}): ${err.message}`);
    }
  }

  const localOk = _acquireLocalLock(scopedKey, token, safeTtl);
  return {
    acquired: localOk,
    token: localOk ? token : null,
    key: scopedKey,
    backend: 'memory',
  };
}

async function releaseLock(lockKey, token, backend = 'auto') {
  if (!lockKey || !token) return false;
  const scopedKey = prefixRedisKey(lockKey);

  if (backend === 'memory') {
    return _releaseLocalLock(scopedKey, token);
  }

  const redis = _getReadyRedis();
  if (redis && (backend === 'redis' || backend === 'auto')) {
    try {
      const res = await _withTimeout(redis.eval(RELEASE_LOCK_LUA, 1, scopedKey, token));
      _releaseLocalLock(scopedKey, token);
      return Number(res) === 1;
    } catch (err) {
      logger.debug(`Distributed lock Redis release fallback (${scopedKey}): ${err.message}`);
    }
  }

  return _releaseLocalLock(scopedKey, token);
}

async function extendLock(lockKey, token, ttlMs = 60000, backend = 'auto') {
  if (!lockKey || !token) return false;
  const safeTtl = Math.max(100, Number(ttlMs) || 60000);
  const scopedKey = prefixRedisKey(lockKey);

  if (backend === 'memory') {
    return _extendLocalLock(scopedKey, token, safeTtl);
  }

  const redis = _getReadyRedis();
  if (redis && (backend === 'redis' || backend === 'auto')) {
    try {
      const res = await _withTimeout(redis.eval(EXTEND_LOCK_LUA, 1, scopedKey, token, String(safeTtl)));
      return Number(res) === 1;
    } catch (err) {
      logger.debug(`Distributed lock Redis extend fallback (${scopedKey}): ${err.message}`);
    }
  }

  return _extendLocalLock(scopedKey, token, safeTtl);
}

async function withLock(lockKey, ttlMs, fn) {
  const lock = await acquireLock(lockKey, ttlMs);
  if (!lock.acquired) {
    return { acquired: false, backend: lock.backend, result: null };
  }

  try {
    const result = await fn({ key: lockKey, token: lock.token, backend: lock.backend });
    return { acquired: true, backend: lock.backend, result };
  } finally {
    await releaseLock(lockKey, lock.token, lock.backend);
  }
}

function clearLocalLocks() {
  localLocks.clear();
}

module.exports = {
  acquireLock,
  releaseLock,
  extendLock,
  withLock,
  clearLocalLocks,
  RELEASE_LOCK_LUA,
  EXTEND_LOCK_LUA,
};
