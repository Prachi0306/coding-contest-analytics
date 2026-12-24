const { rateLimit, MemoryStore, ipKeyGenerator } = require('express-rate-limit');
const redisConfig = require('../config/redis');
const { prefixRedisKey } = require('../utils/redisNamespace');
const logger = require('../utils/logger');

const REDIS_INCREMENT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
  pttl = tonumber(ARGV[1])
end
return { current, pttl }
`;

const REDIS_DECREMENT_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

class RedisBackedRateLimitStore {
  constructor(prefix = 'rl') {
    this.prefix = prefix;
    this.localKeys = false;
    this.windowMs = 15 * 60 * 1000;
    this.memoryFallback = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.memoryFallback.init(options);
  }

  _buildKey(key) {
    return prefixRedisKey(`${this.prefix}:${key}`);
  }

  _getReadyRedis() {
    try {
      const redis = redisConfig.getRedisConnection();
      if (redis && redis.status === 'ready' && typeof redis.eval === 'function') {
        return redis;
      }
    } catch {
      // Ignore and use memory fallback
    }
    return null;
  }

  async _withTimeout(promise, ms = 400) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Redis rate-limit timeout')), ms)),
    ]);
  }

  async increment(key) {
    const redis = this._getReadyRedis();
    if (!redis) {
      return this.memoryFallback.increment(key);
    }

    try {
      const redisKey = this._buildKey(key);
      const res = await this._withTimeout(
        redis.eval(REDIS_INCREMENT_LUA, 1, redisKey, String(this.windowMs))
      );
      const totalHits = Number(res?.[0]);
      const pttl = Number(res?.[1]);

      if (!Number.isFinite(totalHits) || !Number.isFinite(pttl)) {
        return this.memoryFallback.increment(key);
      }

      return {
        totalHits,
        resetTime: new Date(Date.now() + Math.max(0, pttl)),
      };
    } catch (err) {
      logger.debug(`Rate limiter Redis increment fallback (${this.prefix}): ${err.message}`);
      return this.memoryFallback.increment(key);
    }
  }

  async decrement(key) {
    const redis = this._getReadyRedis();
    if (!redis) {
      return this.memoryFallback.decrement(key);
    }

    try {
      await this._withTimeout(redis.eval(REDIS_DECREMENT_LUA, 1, this._buildKey(key)));
    } catch (err) {
      logger.debug(`Rate limiter Redis decrement fallback (${this.prefix}): ${err.message}`);
      return this.memoryFallback.decrement(key);
    }
  }

  async resetKey(key) {
    await this.memoryFallback.resetKey(key);
    const redis = this._getReadyRedis();
    if (redis && typeof redis.del === 'function') {
      try {
        await this._withTimeout(redis.del(this._buildKey(key)));
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  async resetAll() {
    if (typeof this.memoryFallback.resetAll === 'function') {
      await this.memoryFallback.resetAll();
    }
  }

  async shutdown() {
    if (typeof this.memoryFallback.shutdown === 'function') {
      await this.memoryFallback.shutdown();
    }
  }
}

const activeStores = [];

const createRateLimiter = ({
  name = 'general',
  windowMs = 15 * 60 * 1000,
  max = 100,
  message = 'Too many requests. Please try again later.',
  skipSuccessfulRequests = false,
  userScoped = false,
} = {}) => {
  const store = new RedisBackedRateLimitStore(`rl:${name}`);
  activeStores.push(store);

  const limiter = rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests,
    store,
    keyGenerator: (req) => {
      if (userScoped && req.user?.id) {
        return `user:${req.user.id}`;
      }
      return ipKeyGenerator(req.ip || '127.0.0.1');
    },
    handler: (req, res) => {
      logger.warn(`Rate limit exceeded [${name}]`, {
        ip: req.ip,
        userId: req.user?.id,
        path: req.originalUrl,
      });
      return res.status(429).json({
        success: false,
        statusCode: 429,
        message,
      });
    },
  });

  limiter._store = store;
  return limiter;
};

const loginLimiter = createRateLimiter({
  name: 'auth-login',
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  message: 'Too many login attempts. Please try again after 15 minutes.',
});

const registerLimiter = createRateLimiter({
  name: 'auth-register',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many registration attempts. Please try again later.',
});

const verifyLimiter = createRateLimiter({
  name: 'auth-verify',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many verification attempts. Please try again later.',
});

const resendLimiter = createRateLimiter({
  name: 'auth-resend',
  windowMs: 15 * 60 * 1000,
  max: 3,
  message: 'Too many resend attempts. Please try again later.',
});

const forgotPasswordLimiter = createRateLimiter({
  name: 'auth-forgot-password',
  windowMs: 15 * 60 * 1000,
  max: 3,
  message: 'Too many password reset requests. Please try again later.',
});

const resetPasswordLimiter = createRateLimiter({
  name: 'auth-reset-password',
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many password reset attempts. Please try again later.',
});

const changePasswordLimiter = createRateLimiter({
  name: 'auth-change-password',
  windowMs: 15 * 60 * 1000,
  max: 5,
  userScoped: true,
  message: 'Too many password change attempts. Please try again later.',
});

const accountMutationLimiter = createRateLimiter({
  name: 'auth-account-update',
  windowMs: 15 * 60 * 1000,
  max: 20,
  userScoped: true,
  message: 'Too many profile update requests. Please try again later.',
});

const syncLimiter = createRateLimiter({
  name: 'sync',
  windowMs: 15 * 60 * 1000,
  max: 30,
  userScoped: true,
  message: 'Too many sync requests. Please wait a few minutes before syncing again.',
});

const resetAllRateLimiters = async () => {
  await Promise.all(activeStores.map((store) => store.resetAll()));
};

module.exports = {
  RedisBackedRateLimitStore,
  createRateLimiter,
  loginLimiter,
  registerLimiter,
  verifyLimiter,
  resendLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  changePasswordLimiter,
  accountMutationLimiter,
  syncLimiter,
  resetAllRateLimiters,
};
