const axios = require('axios');
const AppError = require('../../utils/AppError');
const logger = require('../../utils/logger');



const PLATFORM = 'codechef';
const CODECHEF_API_BASE = 'https://codechef-api.vercel.app/handle';
const REQUEST_TIMEOUT = 10000;
const MAX_RETRIES = 2;
const RETRY_DELAY = 1000;


function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _buildResponse(overrides = {}) {
  return {
    platform: PLATFORM,
    status: 'success',
    handle: '',
    rating: null,
    maxRating: null,
    contests: [],
    submissions: [],
    tags: {},
    error: null,
    ...overrides,
  };
}


async function _requestWithRetry(url, attempt = 0) {
  try {
    const response = await axios.get(url, {
      timeout: REQUEST_TIMEOUT,
      headers: {
        'User-Agent': 'CodingContestAnalytics/1.0',
        Accept: 'application/json',
      },
    });

    return response.data;
  } catch (error) {
    if (attempt < MAX_RETRIES) {
      const isRetryable =
        !error.response ||
        error.response.status >= 500 ||
        error.response.status === 429 ||
        error.code === 'ECONNABORTED';

      if (isRetryable) {
        const delay = RETRY_DELAY * Math.pow(2, attempt);
        logger.warn(
          `CodeChef API retry ${attempt + 1}/${MAX_RETRIES} in ${delay}ms`,
          { error: error.message }
        );
        await _sleep(delay);
        return _requestWithRetry(url, attempt + 1);
      }
    }

    if (error.response?.status === 402 || error.response?.status === 429) {
      throw AppError.serviceUnavailable(
        'CodeChef public API quota exceeded (Rate Limited). Please try syncing again in a few minutes.'
      );
    }

    throw error;
  }
}


function _deriveCodeChefContestId(entry) {
  if (entry.code && String(entry.code).trim()) {
    return String(entry.code).trim();
  }
  if (entry.name && String(entry.name).trim() && entry.end_date) {
    const parsedDate = new Date(entry.end_date);
    if (!Number.isNaN(parsedDate.getTime())) {
      const ts = parsedDate.getTime();
      const slug = String(entry.name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      if (slug) return `${slug}-${ts}`;
    }
  }
  return null;
}

function _parseContests(data) {
  try {
    const ratingData = Array.isArray(data) ? data : (data?.ratingData || []);
    const dated = [];
    const undated = [];

    for (const entry of ratingData) {
      if (!entry) continue;
      const contestId = _deriveCodeChefContestId(entry);
      if (!contestId) continue;

      const rating = parseInt(entry.rating, 10);
      const newRating = Number.isFinite(rating) ? rating : 0;
      const parsedRank = parseInt(entry.rank, 10);

      let timestamp = null;
      let sortTime = null;
      if (entry.end_date) {
        const parsedDate = new Date(entry.end_date);
        if (!Number.isNaN(parsedDate.getTime())) {
          timestamp = parsedDate.toISOString();
          sortTime = parsedDate.getTime();
        }
      }

      const item = {
        contestId,
        contestName: entry.name || entry.code || 'Unknown',
        contestCode: entry.code || null,
        rating: Number.isFinite(rating) ? rating : null,
        newRating,
        rank: Number.isFinite(parsedRank) ? parsedRank : null,
        timestamp,
        _sortTime: sortTime,
      };

      if (sortTime !== null) {
        dated.push(item);
      } else {
        undated.push(item);
      }
    }

    dated.sort((a, b) => a._sortTime - b._sortTime);

    let prevRating = null;
    const datedNormalized = dated.map(({ _sortTime, ...entry }) => {
      const oldRating = prevRating !== null ? prevRating : 0;
      const ratingChange = prevRating !== null ? entry.newRating - prevRating : 0;
      prevRating = entry.newRating;
      return {
        ...entry,
        oldRating,
        ratingChange,
      };
    });

    const undatedNormalized = undated.map(({ _sortTime, ...entry }) => ({
      ...entry,
      oldRating: 0,
      ratingChange: 0,
    }));

    return [...datedNormalized, ...undatedNormalized];
  } catch (error) {
    logger.warn('CodeChef: failed to parse contest data', { error: error.message });
    return [];
  }
}


function _parseSubmissions(data) {
  try {
    const submissions = [];

    if (data.fullySolved) {
      submissions.push({
        difficulty: 'fullySolved',
        count: parseInt(data.fullySolved, 10) || 0,
      });
    }
    if (data.partiallySolved) {
      submissions.push({
        difficulty: 'partiallySolved',
        count: parseInt(data.partiallySolved, 10) || 0,
      });
    }

    return submissions;
  } catch (error) {
    logger.warn('CodeChef: failed to parse submission data', { error: error.message });
    return [];
  }
}



async function _fetchHtmlWithRetry(url, attempt = 0) {
  try {
    const response = await axios.get(url, {
      timeout: REQUEST_TIMEOUT,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml',
      },
    });
    return response;
  } catch (error) {
    const status = error.response?.status;
    if (status === 404) {
      const notFoundErr = new Error('CodeChef user not found');
      notFoundErr.statusCode = 404;
      throw notFoundErr;
    }

    if (attempt < MAX_RETRIES) {
      const isRetryable =
        !error.response ||
        status >= 500 ||
        status === 429 ||
        error.code === 'ECONNABORTED' ||
        error.code === 'ECONNRESET' ||
        error.code === 'ETIMEDOUT';

      if (isRetryable) {
        const delay = RETRY_DELAY * Math.pow(2, attempt);
        logger.warn(
          `CodeChef profile HTML retry ${attempt + 1}/${MAX_RETRIES} in ${delay}ms`,
          { error: error.message }
        );
        await _sleep(delay);
        return _fetchHtmlWithRetry(url, attempt + 1);
      }
    }

    throw error;
  }
}

function _isCloudflareChallenge(html = '', status = 200) {
  if (status === 403 || status === 429) return true;
  return /cf-browser-verification|Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|Checking your browser before accessing/i.test(
    html
  );
}

function _hasValidProfileHtml(html = '', handle = '') {
  if (/user-details-container|header-profile|rating-header|rating-data-section|Problems Solved|Fully Solved/i.test(html)) {
    return true;
  }
  if (handle && new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(html)) {
    return true;
  }
  return false;
}

async function fetchProfile(handle) {
  if (!handle || typeof handle !== 'string' || !handle.trim()) {
    return _buildResponse({ handle: handle || '', status: 'failed', error: 'Invalid or empty CodeChef handle' });
  }

  const trimmedHandle = handle.trim();

  try {
    const rawHtmlResponse = await _fetchHtmlWithRetry(`https://www.codechef.com/users/${trimmedHandle}`);
    const rawHtml = rawHtmlResponse.data;

    if (!rawHtml || typeof rawHtml !== 'string') {
      throw new Error('Invalid HTML received from CodeChef');
    }

    if (_isCloudflareChallenge(rawHtml, rawHtmlResponse.status)) {
      const cfErr = new Error('CodeChef profile blocked by Cloudflare or rate limit.');
      cfErr.statusCode = rawHtmlResponse.status === 403 ? 403 : 429;
      throw cfErr;
    }

    let currentRating = null;
    let highestRating = null;

    const ratingMatch =
      rawHtml.match(/class=["']rating-number["'][^>]*>(\d+)/i) ||
      rawHtml.match(/class=["']rating["'][^>]*>(\d{3,})/i);
    if (ratingMatch) currentRating = parseInt(ratingMatch[1], 10);

    const maxRatingMatch = rawHtml.match(/Highest Rating\s*(\d+)/i);
    if (maxRatingMatch) highestRating = parseInt(maxRatingMatch[1], 10);

    const submissions = [];
    const solvedMatch = rawHtml.match(/Fully Solved\s*\(\s*(\d+)/i);
    if (solvedMatch) {
      submissions.push({ difficulty: 'fullySolved', count: parseInt(solvedMatch[1], 10) });
    }
    const partialMatch = rawHtml.match(/Partially Solved\s*\(\s*(\d+)/i);
    if (partialMatch) {
      submissions.push({ difficulty: 'partiallySolved', count: parseInt(partialMatch[1], 10) });
    }

    let contests = [];
    const historyMatch = rawHtml.match(/var all_rating = (\[.*?\]);/s);
    if (historyMatch) {
      try {
        const ratingData = JSON.parse(historyMatch[1]);
        contests = _parseContests(ratingData);
      } catch (err) {
        logger.warn(`CodeChef failed to parse native contest array for ${trimmedHandle}`);
      }
    }

    // Distinguish valid unrated CodeChef profiles from 404/broken HTML
    if (currentRating === null && highestRating === null && contests.length === 0) {
      if (!_hasValidProfileHtml(rawHtml, trimmedHandle)) {
        const notFoundErr = new Error(`CodeChef user "${trimmedHandle}" not found or layout unavailable`);
        notFoundErr.statusCode = 404;
        throw notFoundErr;
      }
      logger.info(`CodeChef user "${trimmedHandle}" found cleanly as unrated`);
    }

    return _buildResponse({
      handle: trimmedHandle,
      rating: currentRating,
      maxRating: highestRating,
      contests,
      submissions,
      tags: {},
    });
  } catch (error) {
    logger.error(`CodeChef platform service error for ${trimmedHandle}`, { error: error.message });

    const status = error.statusCode || error.response?.status;
    let safeMessage = 'Failed to fetch CodeChef profile. Please try again later.';
    if (status === 404) {
      safeMessage = `CodeChef user "${trimmedHandle}" not found.`;
    } else if (status === 403 || status === 429) {
      safeMessage = 'CodeChef public profile temporarily unavailable (rate limited or Cloudflare challenge).';
    }

    return _buildResponse({
      handle: trimmedHandle,
      status: 'failed',
      error: safeMessage,
    });
  }
}

function _parseCodeChefDate(value) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) || value.getUTCFullYear() < 2005
      ? null
      : new Date(value.getTime());
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2005 ? null : d;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;

    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return _parseCodeChefDate(Number(trimmed));
    }

    const collapsed = trimmed.replace(/\s+/g, ' ');

    // CodeChef frequently returns IST strings without an explicit timezone offset
    const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)$/i.test(collapsed);
    if (!hasExplicitTz) {
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(collapsed)) {
        const isoBase = collapsed.replace(' ', 'T');
        const withSecs = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(isoBase) ? `${isoBase}:00` : isoBase;
        const istParsed = new Date(`${withSecs}+05:30`);
        if (!Number.isNaN(istParsed.getTime()) && istParsed.getUTCFullYear() >= 2005) {
          return istParsed;
        }
      }
      const istNamed = new Date(`${collapsed} +0530`);
      if (!Number.isNaN(istNamed.getTime()) && istNamed.getUTCFullYear() >= 2005) {
        return istNamed;
      }
    }

    const parsed = new Date(collapsed);
    if (!Number.isNaN(parsed.getTime()) && parsed.getUTCFullYear() >= 2005) {
      return parsed;
    }
  }

  return null;
}

function _extractCodeChefContestTiming(data, existingContest = null) {
  const startCandidates = [
    data?.contest_start_date_iso,
    data?.startDate,
    data?.start_date,
    data?.startTime,
    data?.start_time,
    data?.time?.start,
    data?.time?.start_time,
    data?.time?.startDate,
    data?.contest_start_date,
  ];

  let parsedStart = null;
  for (const candidate of startCandidates) {
    parsedStart = _parseCodeChefDate(candidate);
    if (parsedStart) break;
  }

  if (!parsedStart && existingContest?.startTime) {
    parsedStart = _parseCodeChefDate(existingContest.startTime);
  }

  if (!parsedStart) {
    return null;
  }

  const endCandidates = [
    data?.contest_end_date_iso,
    data?.endDate,
    data?.end_date,
    data?.endTime,
    data?.end_time,
    data?.time?.end,
    data?.time?.end_time,
    data?.time?.endDate,
    data?.contest_end_date,
  ];

  let parsedEnd = null;
  for (const candidate of endCandidates) {
    parsedEnd = _parseCodeChefDate(candidate);
    if (parsedEnd) break;
  }

  let duration = null;
  const rawDurMin = data?.duration ?? data?.contest_duration;
  const parsedDurMin = Number(rawDurMin);
  if (
    rawDurMin !== null &&
    rawDurMin !== undefined &&
    rawDurMin !== '' &&
    Number.isFinite(parsedDurMin) &&
    parsedDurMin > 0
  ) {
    duration = Math.round(parsedDurMin * 60);
  } else if (parsedEnd && parsedEnd.getTime() > parsedStart.getTime()) {
    duration = Math.round((parsedEnd.getTime() - parsedStart.getTime()) / 1000);
  } else if (
    existingContest &&
    existingContest.duration !== undefined &&
    existingContest.duration !== null &&
    Number.isFinite(Number(existingContest.duration)) &&
    Number(existingContest.duration) >= 0
  ) {
    duration = Math.round(Number(existingContest.duration));
  } else {
    duration = 0;
  }

  return { parsedStart, duration };
}

function _normalizeCodeChefProblemUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `https://www.codechef.com${trimmed}`;
  return '';
}

function _extractProblemsFromPayload(rawProblems, contestCode) {
  const map = new Map();
  if (!rawProblems) return map;

  const upsertEntry = (rawCode, details) => {
    if (!details || typeof details !== 'object') return;
    const code = String(details.code || details.problem_code || rawCode || '').trim();
    if (!code) return;
    const name = String(details.name || details.problem_name || code).trim() || code;
    const url = _normalizeCodeChefProblemUrl(details.problem_url || details.url);
    const category = String(details.category_name || '').toLowerCase();
    const isMain = category === 'main';

    const existing = map.get(code);
    if (!existing || (!existing._isMain && isMain)) {
      map.set(code, {
        contestId: contestCode,
        index: code,
        name,
        rating: null,
        tags: [],
        url,
        _isMain: isMain,
      });
    }
  };

  if (Array.isArray(rawProblems)) {
    for (const item of rawProblems) {
      upsertEntry('', item);
    }
  } else if (typeof rawProblems === 'object') {
    if (
      (Array.isArray(rawProblems.problems) || (rawProblems.problems && typeof rawProblems.problems === 'object')) &&
      !rawProblems.code &&
      !rawProblems.problem_code &&
      !rawProblems.name
    ) {
      return _extractProblemsFromPayload(rawProblems.problems, contestCode);
    }
    for (const [key, details] of Object.entries(rawProblems)) {
      upsertEntry(key, details);
    }
  }

  return map;
}

function _extractChildContestCodes(childContests, parentCode) {
  if (!childContests) return [];
  const entries = Array.isArray(childContests)
    ? childContests
    : (typeof childContests === 'object' ? Object.values(childContests) : []);

  const seen = new Set();
  const codes = [];
  const normalizedParent = String(parentCode || '').trim().toUpperCase();

  for (const entry of entries) {
    let rawCode = '';
    if (typeof entry === 'string') {
      rawCode = entry;
    } else if (entry && typeof entry === 'object') {
      rawCode = entry.contest_code || entry.code || '';
      if (!rawCode && typeof entry.contest_link === 'string') {
        rawCode = entry.contest_link.replace(/^\/+|\/+$/g, '');
      }
    }
    const code = String(rawCode).trim();
    if (!code) continue;
    if (code.toUpperCase() === normalizedParent) continue;
    if (!seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  }

  return codes;
}

function _assertValidCodeChefJsonPayload(data) {
  if (typeof data === 'string') {
    throw AppError.serviceUnavailable(
      'CodeChef contest API returned an unexpected non-JSON response (possibly rate limited or Cloudflare protected).'
    );
  }
  if (!data || typeof data !== 'object') {
    throw AppError.notFound('CodeChef contest not found');
  }
  if (data.status !== 'success' || !data.code) {
    const msg = String(data.message || data.error || '').toLowerCase();
    if (/rate|limit|cloudflare|busy|timeout|unavailable/.test(msg)) {
      throw AppError.serviceUnavailable(
        'CodeChef contest API is temporarily unavailable due to rate limiting or Cloudflare protection.'
      );
    }
    throw AppError.notFound('CodeChef contest not found');
  }
}

async function getContestDetailsAndProblems(contestId, options = {}) {
  const existingContest = options?.existingContest || null;
  try {
    const data = await _requestWithRetry(`https://www.codechef.com/api/contests/${encodeURIComponent(String(contestId))}`);
    _assertValidCodeChefJsonPayload(data);

    const timing = _extractCodeChefContestTiming(data, existingContest);
    if (!timing) {
      throw AppError.badRequest(
        'CodeChef contest has an invalid or missing start date and no valid stored start time'
      );
    }

    const contest = {
      platform: PLATFORM,
      contestId: data.code,
      name: data.name || existingContest?.name || data.code,
      startTime: timing.parsedStart.toISOString(),
      duration: timing.duration,
    };

    const problemMap = _extractProblemsFromPayload(data.problems, data.code);

    // CodeChef parent Starters contests (e.g. START270) return problems: [] and list division
    // sub-contests under child_contests (START270A..D) where actual problems reside.
    if (problemMap.size === 0 && !options._skipChildLookup) {
      const childCodes = _extractChildContestCodes(data.child_contests, data.code);
      if (childCodes.length > 0) {
        const childResults = await Promise.allSettled(
          childCodes.map((childCode) =>
            _requestWithRetry(
              `https://www.codechef.com/api/contests/${encodeURIComponent(String(childCode))}`
            )
          )
        );

        let succeededChildren = 0;
        let lastChildError = null;
        for (const res of childResults) {
          if (res.status !== 'fulfilled') {
            lastChildError = res.reason;
            continue;
          }
          const childData = res.value;
          if (!childData || typeof childData !== 'object' || childData.status !== 'success') {
            if (typeof childData === 'string') {
              lastChildError = AppError.serviceUnavailable(
                'CodeChef contest API is temporarily unavailable due to rate limiting or Cloudflare protection.'
              );
            }
            continue;
          }
          succeededChildren += 1;
          const childMap = _extractProblemsFromPayload(childData.problems, data.code);
          for (const [code, prob] of childMap.entries()) {
            const existing = problemMap.get(code);
            if (!existing || (!existing._isMain && prob._isMain)) {
              problemMap.set(code, prob);
            }
          }
        }

        if (problemMap.size === 0 && (succeededChildren === 0 || lastChildError)) {
          if (lastChildError?.isOperational) {
            throw lastChildError;
          }
          const childStatus = lastChildError?.statusCode || lastChildError?.response?.status;
          if (childStatus === 402 || childStatus === 403 || childStatus === 429) {
            throw AppError.serviceUnavailable(
              'CodeChef contest API is temporarily unavailable due to rate limiting or Cloudflare protection.'
            );
          }
          throw AppError.serviceUnavailable(
            'Failed to fetch CodeChef division contest problems. Please try again later.'
          );
        }
      }
    }

    const problems = Array.from(problemMap.values()).map(({ _isMain, ...rest }) => rest);

    if (problems.length === 0) {
      throw AppError.badRequest('No problems found for this CodeChef contest');
    }

    return { contest, problems };
  } catch (error) {
    logger.error(`CodeChef getContestDetailsAndProblems error for ${contestId}`, { error: error.message });
    if (error.isOperational) {
      throw error;
    }
    const status = error.statusCode || error.response?.status;
    if (status === 404) {
      throw AppError.notFound('CodeChef contest not found');
    }
    if (status === 402 || status === 403 || status === 429) {
      throw AppError.serviceUnavailable(
        'CodeChef contest API is temporarily unavailable due to rate limiting or Cloudflare protection.'
      );
    }
    throw AppError.serviceUnavailable('Failed to fetch CodeChef contest details. Please try again later.');
  }
}

async function getUserContestSubmissions(contestId, handle) {
  // CodeChef's submissions API is heavily protected by Cloudflare.
  // We cannot reliably fetch contest-specific submissions from the backend.
  throw AppError.badRequest('CodeChef contest submissions API is protected by Cloudflare and cannot be fetched server-side.');
}

module.exports = {
  fetchProfile,
  getContestDetailsAndProblems,
  getUserContestSubmissions,
  _parseCodeChefDate,
  PLATFORM,
};
