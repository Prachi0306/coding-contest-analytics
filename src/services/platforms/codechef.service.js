const axios = require('axios');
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
      throw new Error('CodeChef public API quota exceeded (Rate Limited). Please try syncing again in a few minutes.');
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

async function getContestDetailsAndProblems(contestId) {
  try {
    const data = await _requestWithRetry(`https://www.codechef.com/api/contests/${contestId}`);
    if (data.status !== 'success' || !data.code) {
      throw new Error('CodeChef contest not found');
    }

    const parsedStart = data.startDate ? new Date(data.startDate) : new Date(NaN);
    if (Number.isNaN(parsedStart.getTime())) {
      throw new Error('CodeChef contest has an invalid or missing start date');
    }
    const parsedDurMin = parseInt(data.duration, 10);
    const duration = Number.isFinite(parsedDurMin) && parsedDurMin >= 0 ? parsedDurMin * 60 : 0;

    const contest = {
      platform: PLATFORM,
      contestId: data.code,
      name: data.name,
      startTime: parsedStart.toISOString(),
      duration,
    };

    const problems = [];
    if (data.problems) {
      for (const [code, details] of Object.entries(data.problems)) {
        problems.push({
          contestId: data.code,
          index: code,
          name: details.name || code,
          rating: null,
          tags: [],
        });
      }
    }

    if (problems.length === 0) {
      throw new Error('No problems found for this CodeChef contest');
    }

    return { contest, problems };
  } catch (error) {
    logger.error(`CodeChef getContestDetailsAndProblems error for ${contestId}`, { error: error.message });
    throw error;
  }
}

async function getUserContestSubmissions(contestId, handle) {
  // CodeChef's submissions API is heavily protected by Cloudflare.
  // We cannot reliably fetch contest-specific submissions from the backend.
  throw new Error('CodeChef contest submissions API is protected by Cloudflare and cannot be fetched server-side.');
}

module.exports = { fetchProfile, getContestDetailsAndProblems, getUserContestSubmissions, PLATFORM };
