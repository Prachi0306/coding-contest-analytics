const axios = require('axios');
const config = require('../config');
const redisConfig = require('../config/redis');
const { prefixRedisKey } = require('../utils/redisNamespace');
const Contest = require('../models/Contest');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');

const REDIS_RATE_LIMIT_KEY = 'ratelimit:codeforces:next_at';
const REDIS_CONTEST_LIST_KEY = 'cache:codeforces:contest_list';
const CONTEST_LIST_TTL_MS = 5 * 60 * 1000;

const REDIS_PACING_LUA = `
local last = tonumber(redis.call('GET', KEYS[1]) or '0')
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local target = math.max(now, last + interval)
redis.call('SET', KEYS[1], tostring(target), 'PX', ttl)
return target - now
`;


class CodeforcesService {
  constructor() {
    this.client = axios.create({
      baseURL: config.codeforcesApiBase,
      timeout: 15000,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'CodingContestAnalytics/1.0',
      },
    });

    this.minRequestInterval = Math.max(
      0,
      parseInt(process.env.CODEFORCES_MIN_REQUEST_INTERVAL_MS || '400', 10) || 400
    );
    this.maxConcurrent = Math.max(
      1,
      parseInt(process.env.CODEFORCES_MAX_CONCURRENT || '2', 10) || 2
    );

    this.activeRequests = 0;
    this.requestQueue = [];
    this._pacingTail = Promise.resolve();
    this._lastDispatchedAt = 0;
    this._inFlight = new Map();
    this._contestListCache = null;

    this.maxRetries = 3;
    this.retryDelay = 1000;
  }

  _buildRequestKey(endpoint, params = {}) {
    const sortedParams = Object.keys(params)
      .sort()
      .reduce((acc, k) => {
        acc[k] = params[k];
        return acc;
      }, {});
    return `${endpoint}:${JSON.stringify(sortedParams)}`;
  }

  _acquireConcurrencyPermit() {
    if (this.activeRequests < this.maxConcurrent) {
      this.activeRequests += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.requestQueue.push(resolve);
    });
  }

  _releaseConcurrencyPermit() {
    if (this.requestQueue.length > 0) {
      const nextResolve = this.requestQueue.shift();
      nextResolve();
      return;
    }
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }

  async _getDistributedWaitMs() {
    if (this.minRequestInterval <= 0) return 0;

    let redis = null;
    try {
      redis = redisConfig.getRedisConnection();
    } catch {
      return null;
    }

    if (!redis || redis.status !== 'ready' || typeof redis.eval !== 'function') {
      return null;
    }

    try {
      const now = Date.now();
      const ttl = Math.max(5000, this.minRequestInterval * 20);
      const waitPromise = redis.eval(
        REDIS_PACING_LUA,
        1,
        prefixRedisKey(REDIS_RATE_LIMIT_KEY),
        String(now),
        String(this.minRequestInterval),
        String(ttl)
      );
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Redis pacing timeout')), 300)
      );
      const waitMs = Number(await Promise.race([waitPromise, timeoutPromise]));
      if (!Number.isFinite(waitMs)) return null;
      return Math.min(Math.max(0, waitMs), 5000);
    } catch {
      return null;
    }
  }

  async _waitForPacedSlot() {
    const acquireAndPace = async () => {
      const distributedWait = await this._getDistributedWaitMs();
      if (distributedWait !== null && distributedWait > 0) {
        await this._sleep(distributedWait);
      }

      if (this.minRequestInterval > 0 && this._lastDispatchedAt > 0) {
        let elapsed = Date.now() - this._lastDispatchedAt;
        while (elapsed < this.minRequestInterval) {
          await this._sleep(this.minRequestInterval - elapsed);
          elapsed = Date.now() - this._lastDispatchedAt;
        }
      }

      this._lastDispatchedAt = Date.now();
    };

    const previous = this._pacingTail;
    const next = previous.then(acquireAndPace, acquireAndPace);
    this._pacingTail = next;
    await next;
  }

  async _performSingleHttpRequest(endpoint, params = {}) {
    await this._acquireConcurrencyPermit();
    try {
      logger.debug(`Codeforces API: ${endpoint}`, { params });
      await this._waitForPacedSlot();

      const response = await this.client.get(endpoint, { params });
      const payload = response?.data;

      if (!payload || typeof payload !== 'object' || typeof payload.status !== 'string') {
        const malformedErr = new Error('Malformed response from Codeforces API');
        malformedErr.isMalformedResponse = true;
        throw malformedErr;
      }

      if (payload.status !== 'OK') {
        const comment = String(payload.comment || 'Unknown API error');
        const apiErr = new Error(`Codeforces API error: ${comment}`);
        apiErr.cfComment = comment;
        apiErr.isCodeforcesApiError = true;
        throw apiErr;
      }

      return payload.result;
    } finally {
      this._releaseConcurrencyPermit();
    }
  }

  async _request(endpoint, params = {}, retryCount = 0) {
    if (retryCount === 0) {
      const key = this._buildRequestKey(endpoint, params);
      if (this._inFlight.has(key)) {
        return this._inFlight.get(key);
      }

      const promise = this._requestWithRetry(endpoint, params, 0).finally(() => {
        this._inFlight.delete(key);
      });
      this._inFlight.set(key, promise);
      return promise;
    }

    return this._requestWithRetry(endpoint, params, retryCount);
  }

  async _requestWithRetry(endpoint, params = {}, retryCount = 0) {
    try {
      return await this._performSingleHttpRequest(endpoint, params);
    } catch (error) {
      return this._handleError(error, endpoint, params, retryCount);
    }
  }

  _parseRetryAfterMs(error) {
    const raw = error.response?.headers?.['retry-after'] ?? error.response?.headers?.['Retry-After'];
    if (raw === undefined || raw === null) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 10000);
    }
    return null;
  }

  async _handleError(error, endpoint, params, retryCount) {
    const status = error.response?.status;
    const cfComment = error.cfComment || error.response?.data?.comment || '';
    const commentLower = String(cfComment).toLowerCase();

    const isRateLimitComment =
      /call limit exceeded|too many requests|limit exceeded/i.test(commentLower);
    const isPermanentDomainComment =
      !isRateLimitComment &&
      (commentLower.includes('not found') ||
        commentLower.includes('should contain') ||
        commentLower.includes('invalid'));

    if (status === 404 || (error.isCodeforcesApiError && commentLower.includes('not found'))) {
      logger.warn(`Codeforces 404: Resource not found`, { endpoint, params, comment: cfComment });
      throw AppError.notFound('Codeforces resource not found. Check the handle/contest ID.');
    }

    if (
      (status === 400 && !isRateLimitComment) ||
      status === 401 ||
      status === 403 ||
      status === 422 ||
      (error.isCodeforcesApiError && isPermanentDomainComment)
    ) {
      const message = cfComment || 'Invalid request to Codeforces API';
      logger.warn(`Codeforces ${status || 'API'} permanent error: ${message}`, { endpoint, params });
      throw AppError.badRequest(message);
    }

    if (retryCount < this.maxRetries) {
      const isRetryable =
        status === 429 ||
        isRateLimitComment ||
        error.isMalformedResponse ||
        (status && status >= 500) ||
        error.code === 'ECONNABORTED' ||
        error.code === 'ECONNREFUSED' ||
        error.code === 'ECONNRESET' ||
        error.code === 'ENOTFOUND' ||
        error.code === 'EAI_AGAIN' ||
        error.code === 'ETIMEDOUT' ||
        !error.response;

      if (isRetryable) {
        const retryAfterMs = this._parseRetryAfterMs(error);
        const expDelay = this.retryDelay * Math.pow(2, retryCount);
        const delay = retryAfterMs !== null ? Math.max(retryAfterMs, expDelay) : expDelay;
        logger.warn(
          `Codeforces API retry ${retryCount + 1}/${this.maxRetries} for ${endpoint} in ${delay}ms`,
          { status, error: error.message }
        );
        await this._sleep(delay);
        return this._requestWithRetry(endpoint, params, retryCount + 1);
      }
    }

    logger.error('Codeforces API request failed', {
      endpoint,
      params,
      status,
      message: error.message,
      retryCount,
    });

    if (status === 429 || isRateLimitComment) {
      throw AppError.tooManyRequests('Codeforces API rate limit exceeded. Please try again later.');
    }

    throw AppError.serviceUnavailable(
      'Codeforces API is currently unavailable. Please try again later.'
    );
  }



  async getUserRatingHistory(handle) {
    if (!handle || typeof handle !== 'string') {
      throw AppError.badRequest('A valid Codeforces handle is required');
    }

    const result = await this._request('/user.rating', { handle: handle.trim() });
    if (!Array.isArray(result)) {
      throw AppError.serviceUnavailable('Malformed rating history from Codeforces API');
    }

    return result.map((entry) => this._normalizeRatingEntry(entry));
  }


  async getUserInfo(handle) {
    if (!handle || typeof handle !== 'string') {
      throw AppError.badRequest('A valid Codeforces handle is required');
    }

    const result = await this._request('/user.info', { handles: handle.trim() });

    if (!Array.isArray(result) || result.length === 0) {
      throw AppError.notFound(`Codeforces user "${handle}" not found`);
    }

    return this._normalizeUserInfo(result[0]);
  }


  async getContestList(gym = false, options = {}) {
    const forceRefresh = Boolean(options?.forceRefresh);
    const cacheable = !gym;

    if (cacheable && !forceRefresh) {
      if (this._contestListCache && this._contestListCache.expiresAt > Date.now()) {
        return this._contestListCache.data;
      }

      try {
        const redis = redisConfig.getRedisConnection();
        if (redis && redis.status === 'ready') {
          const cachedRaw = await Promise.race([
            redis.get(prefixRedisKey(REDIS_CONTEST_LIST_KEY)),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Redis timeout')), 300)),
          ]);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            if (Array.isArray(parsed) && parsed.length > 0) {
              this._contestListCache = { data: parsed, expiresAt: Date.now() + CONTEST_LIST_TTL_MS };
              return parsed;
            }
          }
        }
      } catch {
        // Fallback to API on cache read miss/error
      }
    }

    const result = await this._request('/contest.list', { gym });
    if (!Array.isArray(result)) {
      throw AppError.serviceUnavailable('Malformed contest list from Codeforces API');
    }

    const allowedPhases = new Set([
      'FINISHED',
      'BEFORE',
      'CODING',
      'PENDING_SYSTEM_TEST',
      'SYSTEM_TEST',
    ]);
    const normalized = result
      .filter((contest) => contest && allowedPhases.has(contest.phase))
      .map((contest) => this._normalizeContest(contest));

    if (cacheable && normalized.length > 0) {
      this._contestListCache = { data: normalized, expiresAt: Date.now() + CONTEST_LIST_TTL_MS };
      try {
        const redis = redisConfig.getRedisConnection();
        if (redis && redis.status === 'ready') {
          redis.setex(prefixRedisKey(REDIS_CONTEST_LIST_KEY), Math.floor(CONTEST_LIST_TTL_MS / 1000), JSON.stringify(normalized)).catch(() => { });
        }
      } catch {
        // Ignore cache write errors
      }
    }

    return normalized;
  }


  async getContestDetailsAndProblems(contestId, options = {}) {
    const isGym = Boolean(
      options?.gym ||
      options?.existingContest?.gym ||
      options?.existingContest?.isGym ||
      Number(contestId) >= 100000
    );

    // Codeforces rejects extra parameters (from/count) or auth on non-gym standings;
    // non-gym requests must be anonymous GET with only contestId.
    const params = isGym
      ? { contestId, from: 1, count: 1 }
      : { contestId };

    const result = await this._request('/contest.standings', params);

    const problems = result?.problems;
    if (!Array.isArray(problems) || problems.length === 0) {
      throw AppError.badRequest('No problems found for this contest');
    }

    let contest = result.contest ? this._normalizeContest(result.contest) : null;

    if (!contest) {
      try {
        const dbContest = await Contest.findByPlatformAndId('codeforces', String(contestId)).lean();
        if (dbContest) {
          contest = {
            platform: 'codeforces',
            contestId: dbContest.contestId,
            name: dbContest.name,
            type: dbContest.type,
            phase: dbContest.phase,
            startTime: dbContest.startTime ? new Date(dbContest.startTime).toISOString() : null,
            duration: dbContest.duration,
            durationFormatted: dbContest.durationFormatted || this._formatDuration(dbContest.duration),
          };
        }
      } catch {
        // Ignore DB lookup fallback error and try contest.list
      }
    }

    if (!contest) {
      const contests = await this.getContestList();
      contest = contests.find((c) => String(c.contestId) === String(contestId)) || null;
    }

    if (!contest) {
      throw AppError.notFound(`Contest ${contestId} not found in Codeforces list`);
    }

    return {
      contest,
      problems: problems.map((p) => ({
        contestId: p.contestId || contestId,
        index: p.index,
        name: p.name,
        rating: p.rating || null,
        tags: p.tags || [],
      })),
    };
  }


  async getUserContestSubmissions(contestId, handle) {
    if (!handle || typeof handle !== 'string') {
      throw AppError.badRequest('A valid Codeforces handle is required');
    }

    const result = await this._request('/contest.status', {
      contestId,
      handle: handle.trim(),
    });

    if (!Array.isArray(result)) {
      throw AppError.serviceUnavailable('Malformed contest submissions from Codeforces API');
    }

    return result.map((sub) => ({
      submissionId: sub.id,
      contestId: sub.contestId,
      problem: {
        contestId: sub.problem?.contestId,
        index: sub.problem?.index,
        name: sub.problem?.name,
        rating: sub.problem?.rating || null,
        tags: sub.problem?.tags || [],
      },
      verdict: sub.verdict,
      language: sub.programmingLanguage,
      participantType: sub.author?.participantType || 'PRACTICE',
      timestamp: sub.creationTimeSeconds ? new Date(sub.creationTimeSeconds * 1000).toISOString() : null,
    }));
  }

  async getUserSubmissions(handle, count = 100) {
    if (!handle || typeof handle !== 'string') {
      throw AppError.badRequest('A valid Codeforces handle is required');
    }

    const result = await this._request('/user.status', {
      handle: handle.trim(),
      from: 1,
      count,
    });

    if (!Array.isArray(result)) {
      throw AppError.serviceUnavailable('Malformed submissions from Codeforces API');
    }

    return result.map((sub) => ({
      submissionId: sub.id,
      contestId: sub.contestId,
      problem: {
        contestId: sub.problem?.contestId,
        index: sub.problem?.index,
        name: sub.problem?.name,
        rating: sub.problem?.rating || null,
        tags: sub.problem?.tags || [],
      },
      verdict: sub.verdict,
      language: sub.programmingLanguage,
      participantType: sub.author?.participantType || 'PRACTICE',
      timestamp: sub.creationTimeSeconds ? new Date(sub.creationTimeSeconds * 1000).toISOString() : null,
    }));
  }



  _normalizeRatingEntry(entry) {
    return {
      contestId: entry.contestId,
      contestName: entry.contestName,
      rank: entry.rank,
      oldRating: entry.oldRating,
      newRating: entry.newRating,
      ratingChange: entry.newRating - entry.oldRating,
      timestamp: new Date(entry.ratingUpdateTimeSeconds * 1000).toISOString(),
    };
  }


  _normalizeContest(contest) {
    const startSec = Number(contest.startTimeSeconds);
    const hasValidStart = Number.isFinite(startSec) && startSec > 0;
    const durationSec = Number(contest.durationSeconds);
    const validDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;

    return {
      platform: 'codeforces',
      contestId: contest.id,
      name: contest.name,
      type: contest.type,
      phase: contest.phase,
      startTime: hasValidStart ? new Date(startSec * 1000).toISOString() : null,
      duration: validDuration,
      durationFormatted: validDuration !== null ? this._formatDuration(validDuration) : 'N/A',
    };
  }


  _normalizeUserInfo(user) {
    return {
      handle: user.handle,
      rating: user.rating || 0,
      maxRating: user.maxRating || 0,
      rank: user.rank || 'unrated',
      maxRank: user.maxRank || 'unrated',
      contribution: user.contribution || 0,
      registrationTime: user.registrationTimeSeconds
        ? new Date(user.registrationTimeSeconds * 1000).toISOString()
        : null,
      avatar: user.titlePhoto || user.avatar || null,
    };
  }



  _formatDuration(seconds) {
    if (!seconds) return 'N/A';
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h`;
    return `${mins}m`;
  }


  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

module.exports = new CodeforcesService();
