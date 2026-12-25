const axios = require('axios');
const AppError = require('../../utils/AppError');
const logger = require('../../utils/logger');



const PLATFORM = 'leetcode';
const LEETCODE_GRAPHQL_URL = 'https://leetcode.com/graphql';
const REQUEST_TIMEOUT = 10000;
const MAX_RETRIES = 2;
const RETRY_DELAY = 1000;


const USER_PROFILE_QUERY = `
  query getUserProfile($username: String!) {
    matchedUser(username: $username) {
      username
      profile {
        ranking
        reputation
        starRating
      }
      submitStatsGlobal {
        acSubmissionNum {
          difficulty
          count
          submissions
        }
      }
      tagProblemCounts {
        advanced {
          tagName
          tagSlug
          problemsSolved
        }
        intermediate {
          tagName
          tagSlug
          problemsSolved
        }
        fundamental {
          tagName
          tagSlug
          problemsSolved
        }
      }
    }
  }
`;

const USER_CONTEST_QUERY = `
  query userContestRankingInfo($username: String!) {
    userContestRanking(username: $username) {
      attendedContestsCount
      rating
      globalRanking
      topPercentage
    }
    userContestRankingHistory(username: $username) {
      attended
      rating
      ranking
      trendDirection
      problemsSolved
      totalProblems
      finishTimeInSeconds
      contest {
        title
        titleSlug
        startTime
      }
    }
  }
`;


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


async function _graphqlRequest(query, variables, attempt = 0) {
  try {
    const response = await axios.post(
      LEETCODE_GRAPHQL_URL,
      { query, variables },
      {
        timeout: REQUEST_TIMEOUT,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'CodingContestAnalytics/1.0',
          'Referer': 'https://leetcode.com',
        },
      }
    );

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
          `LeetCode GraphQL retry ${attempt + 1}/${MAX_RETRIES} in ${delay}ms`,
          { error: error.message }
        );
        await _sleep(delay);
        return _graphqlRequest(query, variables, attempt + 1);
      }
    }

    throw error;
  }
}


function _parseTags(tagProblemCounts) {
  const tags = {};
  if (!tagProblemCounts) return tags;

  const levels = ['fundamental', 'intermediate', 'advanced'];
  for (const level of levels) {
    const items = tagProblemCounts[level] || [];
    for (const item of items) {
      if (item.problemsSolved > 0) {
        tags[item.tagName] = (tags[item.tagName] || 0) + item.problemsSolved;
      }
    }
  }
  return tags;
}


function _shortTitleHash(raw) {
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function _deriveContestId(contestOrTitle, maybeStartTime) {
  const contest =
    contestOrTitle && typeof contestOrTitle === 'object'
      ? contestOrTitle
      : { title: contestOrTitle, startTime: maybeStartTime };

  const titleSlug = typeof contest.titleSlug === 'string' ? contest.titleSlug.trim() : '';
  if (titleSlug) {
    return titleSlug;
  }

  const startTime = contest.startTime;
  const hasValidStart =
    startTime !== undefined && startTime !== null && Number.isFinite(Number(startTime));

  const title = typeof contest.title === 'string' ? contest.title.trim() : '';
  if (title && title.toLowerCase() !== 'unknown') {
    if (/^(weekly|biweekly)\s+contest\s+\d+$/i.test(title)) {
      return title.toLowerCase().replace(/\s+/g, '-');
    }

    const asciiSlug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    const titleHash = _shortTitleHash(title);
    if (hasValidStart) {
      return asciiSlug ? `${asciiSlug}-${titleHash}-${startTime}` : `lc-${titleHash}-${startTime}`;
    }
    return asciiSlug ? `${asciiSlug}-${titleHash}` : `lc-${titleHash}`;
  }

  if (hasValidStart) {
    return `lc-${startTime}`;
  }

  return null;
}

function _normalizeContests(history) {
  if (!Array.isArray(history)) return [];

  const attended = history
    .filter((entry) => entry && entry.attended)
    .map((entry) => {
      const startTime = entry.contest?.startTime;
      const contestName = entry.contest?.title || entry.contest?.titleSlug || 'Unknown';
      const contestId = _deriveContestId(entry.contest);
      const hasNumericRating =
        entry.rating !== undefined &&
        entry.rating !== null &&
        Number.isFinite(Number(entry.rating));
      const rating = hasNumericRating ? Math.round(Number(entry.rating)) : null;
      return {
        contestId,
        contestName,
        rank: entry.ranking ?? null,
        rating,
        newRating: rating,
        problemsSolved: entry.problemsSolved ?? 0,
        totalProblems: entry.totalProblems ?? 0,
        timestamp: startTime
          ? new Date(startTime * 1000).toISOString()
          : null,
        _sortTime: startTime ? Number(startTime) : 0,
      };
    })
    .filter((entry) => entry.contestId !== null);

  attended.sort((a, b) => a._sortTime - b._sortTime);

  let prevRating = null;
  return attended.map(({ _sortTime, ...entry }) => {
    const hasCurrRating = typeof entry.newRating === 'number' && Number.isFinite(entry.newRating);
    const oldRating = prevRating !== null ? prevRating : 0;
    const ratingChange =
      prevRating !== null && hasCurrRating ? entry.newRating - prevRating : 0;
    if (hasCurrRating) {
      prevRating = entry.newRating;
    }
    return {
      ...entry,
      oldRating,
      ratingChange,
    };
  });
}



async function fetchProfile(handle) {
  if (!handle || typeof handle !== 'string' || !handle.trim()) {
    return _buildResponse({
      handle: handle || '',
      status: 'failed',
      error: 'Invalid or empty LeetCode handle',
    });
  }

  const trimmedHandle = handle.trim();

  try {
    const [profileRes, contestRes] = await Promise.allSettled([
      _graphqlRequest(USER_PROFILE_QUERY, { username: trimmedHandle }),
      _graphqlRequest(USER_CONTEST_QUERY, { username: trimmedHandle }),
    ]);

    if (profileRes.status === 'rejected') {
      const reason =
        profileRes.reason?.response?.data?.errors?.[0]?.message ||
        profileRes.reason?.message ||
        'LeetCode API request failed';
      logger.warn(`LeetCode profile fetch failed for ${trimmedHandle}`, { error: reason });
      return _buildResponse({
        handle: trimmedHandle,
        status: 'failed',
        error: reason,
      });
    }

    const profileData = profileRes.value;
    const matchedUser = profileData?.data?.matchedUser;

    if (!matchedUser) {
      return _buildResponse({
        handle: trimmedHandle,
        status: 'failed',
        error: `LeetCode user "${trimmedHandle}" not found or profile is private`,
      });
    }

    const contestData = contestRes.status === 'fulfilled' ? contestRes.value : null;
    if (contestRes.status === 'rejected') {
      logger.warn(`LeetCode contest history fetch failed for ${trimmedHandle}`, {
        error: contestRes.reason?.message,
      });
    }
    const contestRanking = contestData?.data?.userContestRanking;
    const contestHistory = contestData?.data?.userContestRankingHistory || [];

    const rating =
      typeof contestRanking?.rating === 'number' && Number.isFinite(contestRanking.rating)
        ? Math.round(contestRanking.rating)
        : null;

    let maxRating = null;
    if (contestHistory.length > 0) {
      const attendedRatings = contestHistory
        .filter(
          (e) =>
            e &&
            e.attended &&
            typeof e.rating === 'number' &&
            Number.isFinite(e.rating)
        )
        .map((e) => Math.round(e.rating));
      if (attendedRatings.length > 0) {
        maxRating = Math.max(...attendedRatings);
      }
    }

    const tags = _parseTags(matchedUser?.tagProblemCounts);

    const submitStats = matchedUser?.submitStatsGlobal?.acSubmissionNum || [];
    const submissions = submitStats.map((s) => ({
      difficulty: s.difficulty,
      count: s.count,
      totalSubmissions: s.submissions,
    }));

    const contests = _normalizeContests(contestHistory);

    return _buildResponse({
      handle: trimmedHandle,
      rating,
      maxRating,
      contests,
      submissions,
      tags,
    });
  } catch (error) {
    logger.error(`LeetCode platform service error for ${trimmedHandle}`, {
      error: error.message,
    });

    return _buildResponse({
      handle: trimmedHandle,
      status: 'failed',
      error: error.message || 'Unknown LeetCode error',
    });
  }
}

const CONTEST_DETAILS_QUERY = `
  query getContestDetails($titleSlug: String!) {
    contest(titleSlug: $titleSlug) {
      title
      startTime
      duration
      questions {
        titleSlug
        title
      }
    }
  }
`;

async function getContestDetailsAndProblems(contestId) {
  try {
    const data = await _graphqlRequest(CONTEST_DETAILS_QUERY, { titleSlug: contestId });
    const contestData = data?.data?.contest;

    if (!contestData) {
      throw AppError.notFound(`LeetCode contest "${contestId}" not found`);
    }

    const startSec = Number(contestData.startTime);
    if (!Number.isFinite(startSec) || startSec <= 0) {
      throw AppError.badRequest(`LeetCode contest "${contestId}" has an invalid or missing start time`);
    }
    const parsedDur = Number(contestData.duration);
    const duration = Number.isFinite(parsedDur) && parsedDur >= 0 ? Math.round(parsedDur) : 0;

    const contest = {
      platform: PLATFORM,
      contestId: contestId,
      name: contestData.title,
      startTime: new Date(startSec * 1000).toISOString(),
      duration,
    };

    const problems = [];
    if (contestData.questions && Array.isArray(contestData.questions)) {
      contestData.questions.forEach((q, idx) => {
        problems.push({
          contestId: contestId,
          index: `Q${idx + 1}`,
          name: q.title || q.titleSlug,
          slug: typeof q.titleSlug === 'string' ? q.titleSlug.trim() : '',
          rating: null,
          tags: [],
        });
      });
    }

    if (problems.length === 0) {
      throw AppError.badRequest('No problems found for this LeetCode contest');
    }

    return { contest, problems };
  } catch (error) {
    logger.error(`LeetCode getContestDetailsAndProblems error for ${contestId}`, { error: error.message });
    if (error.isOperational) {
      throw error;
    }
    const status = error.statusCode || error.response?.status;
    if (status === 403 || status === 429) {
      throw AppError.serviceUnavailable(
        'LeetCode contest API is temporarily unavailable due to rate limiting or Cloudflare protection.'
      );
    }
    throw AppError.serviceUnavailable('Failed to fetch LeetCode contest details. Please try again later.');
  }
}

async function getUserContestSubmissions(contestId, handle) {
  // LeetCode's GraphQL does not expose a user's submissions for a specific past contest.
  // The REST API for contest rankings requires pagination through thousands of users and is protected by Cloudflare.
  throw AppError.badRequest('LeetCode does not expose a public API to fetch a user\'s submission history for a specific past contest.');
}

module.exports = { fetchProfile, getContestDetailsAndProblems, getUserContestSubmissions, PLATFORM };
