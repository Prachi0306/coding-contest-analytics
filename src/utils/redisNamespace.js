/**
 * Configurable Redis key namespace helpers for safely isolating staging keys
 * on a shared Redis instance while keeping production keys unchanged when
 * REDIS_KEY_PREFIX is unset.
 */

const normalizeRedisKeyPrefix = (raw) => {
  if (raw === undefined || raw === null) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/:+$/, '');
  return stripped ? `${stripped}:` : '';
};

const getRedisKeyPrefix = () => {
  return normalizeRedisKeyPrefix(process.env.REDIS_KEY_PREFIX);
};

const prefixRedisKey = (key, prefixOverride = undefined) => {
  const rawKey = key === undefined || key === null ? '' : String(key);
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix || !rawKey) {
    return rawKey;
  }

  if (rawKey.startsWith(prefix)) {
    return rawKey;
  }

  return `${prefix}${rawKey}`;
};

const prefixRedisPattern = (pattern, prefixOverride = undefined) => {
  const rawPattern = pattern === undefined || pattern === null ? '' : String(pattern);
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix) {
    return rawPattern;
  }

  if (!rawPattern) {
    return `${prefix}*`;
  }

  if (rawPattern.startsWith(prefix)) {
    return rawPattern;
  }

  return `${prefix}${rawPattern}`;
};

const isKeyInNamespace = (key, prefixOverride = undefined) => {
  if (typeof key !== 'string') return false;
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix) {
    return true;
  }

  return key.startsWith(prefix);
};

const stripRedisKeyPrefix = (key, prefixOverride = undefined) => {
  if (typeof key !== 'string') return '';
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix || !key.startsWith(prefix)) {
    return key;
  }

  return key.slice(prefix.length);
};

const getBullMQPrefix = (prefixOverride = undefined) => {
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix) {
    return 'bull';
  }

  if (prefix.endsWith(':bull:') || prefix === 'bull:') {
    return prefix.slice(0, -1);
  }

  return `${prefix}bull`;
};

const getBullMQJobScope = (prefixOverride = undefined) => {
  const prefix =
    prefixOverride !== undefined
      ? normalizeRedisKeyPrefix(prefixOverride)
      : getRedisKeyPrefix();

  if (!prefix) {
    return '';
  }

  // BullMQ forbids ':' in custom job IDs, so convert delimiters cleanly
  return prefix
    .replace(/:+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
};

const buildScopedJobId = (baseJobId, prefixOverride = undefined) => {
  const rawId = baseJobId === undefined || baseJobId === null ? '' : String(baseJobId).trim();
  if (!rawId) return '';

  const scope = getBullMQJobScope(prefixOverride);
  if (!scope) {
    return rawId;
  }

  const expectedPrefix = `${scope}-`;
  if (rawId.startsWith(expectedPrefix)) {
    return rawId;
  }

  return `${expectedPrefix}${rawId}`;
};

module.exports = {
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
