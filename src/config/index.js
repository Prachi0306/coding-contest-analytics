const dotenv = require('dotenv');
const path = require('path');
const { normalizeRedisKeyPrefix } = require('../utils/redisNamespace');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const parseOptionalBoolean = (raw) => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
};

const parseTrustProxy = (raw, env) => {
  if (raw === undefined || raw === null || raw === '') {
    return env === 'production' ? 1 : false;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  if (/^\d+$/.test(normalized)) {
    const hops = parseInt(normalized, 10);
    return hops > 0 ? hops : false;
  }
  if (normalized === 'true') {
    return 1;
  }
  return String(raw).trim();
};

const env = process.env.NODE_ENV || 'development';
const rawRedisKeyPrefix = process.env.REDIS_KEY_PREFIX;
const redisKeyPrefix = normalizeRedisKeyPrefix(rawRedisKeyPrefix);
const explicitRecurringJobs = parseOptionalBoolean(process.env.ENABLE_RECURRING_JOBS);
const enableRecurringJobs =
  explicitRecurringJobs !== undefined ? explicitRecurringJobs : !redisKeyPrefix;

const config = {
  env,
  port: parseInt(process.env.PORT, 10) || 5000,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, env),

  mongodbUri: process.env.MONGODB_URI || 'mongodb://localhost:27017/coding-contest-analytics',

  jwtSecret: process.env.JWT_SECRET || 'fallback_secret_do_not_use_in_prod',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  redisKeyPrefix,
  enableRecurringJobs,

  codeforcesApiBase: process.env.CODEFORCES_API_BASE || 'https://codeforces.com/api',

  logLevel: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),

  corsOrigins: process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:5173', 'http://localhost:3000'],
};

if (config.env === 'production') {
  const required = [
    'MONGODB_URI',
    'JWT_SECRET',
    'REDIS_URL',
    'CORS_ORIGINS',
    'FRONTEND_URL',
    'BREVO_API_KEY',
    'EMAIL_FROM',
  ];
  const missing = required.filter(
    (key) => !process.env[key] || !String(process.env[key]).trim()
  );
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const invalid = [];

  const mongoUri = String(process.env.MONGODB_URI).trim();
  if (!/^mongodb(?:\+srv)?:\/\/.+/i.test(mongoUri)) {
    invalid.push('MONGODB_URI (must start with mongodb:// or mongodb+srv://)');
  }

  if (rawRedisKeyPrefix !== undefined && /[\s\r\n\u0000-\u001F]/.test(String(rawRedisKeyPrefix).trim())) {
    invalid.push('REDIS_KEY_PREFIX (must not contain whitespace or control characters)');
  }

  if (
    /staging/i.test(redisKeyPrefix) &&
    process.env.ALLOW_PRIMARY_DB_IN_STAGING !== 'true'
  ) {
    try {
      const parsedMongo = new URL(mongoUri);
      const dbName = parsedMongo.pathname.replace(/^\/+/, '').trim().toLowerCase();
      if (dbName === 'coding-contest-analytics') {
        invalid.push(
          'MONGODB_URI (staging REDIS_KEY_PREFIX must not target primary database coding-contest-analytics; use coding-contest-analytics-staging)'
        );
      }
    } catch {
      // Malformed URI already captured above
    }
  }

  const redisUrl = String(process.env.REDIS_URL).trim();
  if (!/^rediss?:\/\/.+/i.test(redisUrl)) {
    invalid.push('REDIS_URL (must start with redis:// or rediss://)');
  } else {
    try {
      new URL(redisUrl);
    } catch {
      invalid.push('REDIS_URL (malformed URL)');
    }
  }

  const jwtSecret = String(process.env.JWT_SECRET).trim();
  if (
    jwtSecret === 'your_jwt_secret_change_in_production' ||
    jwtSecret === 'fallback_secret_do_not_use_in_prod' ||
    jwtSecret.length < 16
  ) {
    invalid.push('JWT_SECRET (must be a strong non-placeholder secret >= 16 characters)');
  }

  const frontendUrl = String(process.env.FRONTEND_URL).trim();
  try {
    const parsedFrontend = new URL(frontendUrl);
    if (parsedFrontend.protocol !== 'http:' && parsedFrontend.protocol !== 'https:') {
      invalid.push('FRONTEND_URL (must use http or https protocol)');
    }
  } catch {
    invalid.push('FRONTEND_URL (must be a valid http/https URL)');
  }

  const emailFrom = String(process.env.EMAIL_FROM).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailFrom)) {
    invalid.push('EMAIL_FROM (must be a valid email address)');
  }

  if (config.corsOrigins.filter((o) => Boolean(o)).length === 0) {
    invalid.push('CORS_ORIGINS (must contain at least one origin)');
  }

  if (invalid.length > 0) {
    throw new Error(`Invalid production environment variables: ${invalid.join('; ')}`);
  }
}

module.exports = config;
