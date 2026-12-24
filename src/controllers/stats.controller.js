const UserStats = require('../models/UserStats');
const User = require('../models/User');
const userRepository = require('../repositories/user.repository');
const codeforcesService = require('../services/codeforces.service');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');
const AppError = require('../utils/AppError');




const _resolveUserHandles = async (req) => {
  if (req.user && req.user.platformHandles && typeof req.user.platformHandles === 'object') {
    return User.resolveHandles({ platformHandles: req.user.platformHandles });
  }
  if (req.user?.id) {
    const user = await userRepository.findById(req.user.id);
    if (user) return User.resolveHandles(user);
  }
  return undefined;
};


const getRatingHistory = asyncHandler(async (req, res) => {
  const { platform = 'codeforces' } = req.query;
  const handles = await _resolveUserHandles(req);
  const activeHandle = handles ? handles[platform.toLowerCase()] : undefined;

  const history = await UserStats.getRatingHistory(req.user.id, platform, activeHandle);

  return sendSuccess(res, 200, 'Rating history retrieved', {
    platform,
    totalContests: history.length,
    history,
  });
});


const getStatsSummary = asyncHandler(async (req, res) => {
  const { platform = 'codeforces' } = req.query;
  const handles = await _resolveUserHandles(req);
  const activeHandle = handles ? handles[platform.toLowerCase()] : undefined;

  const summary = await UserStats.getStatsSummary(req.user.id, platform, activeHandle);

  if (!summary) {
    return sendSuccess(res, 200, 'No stats available yet. Sync your data first.', {
      platform,
      summary: null,
    });
  }

  return sendSuccess(res, 200, 'Stats summary retrieved', {
    platform,
    summary,
  });
});


const getContestHistory = asyncHandler(async (req, res) => {
  const {
    platform,
    page = 1,
    limit = 20,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const handles = await _resolveUserHandles(req);
  const options = { limit: limitNum, skip };
  if (platform) options.platform = platform;
  if (handles) options.activeHandles = handles;

  const history = await UserStats.getContestHistory(req.user.id, options);

  return sendSuccess(res, 200, 'Contest history retrieved', {
    page: pageNum,
    limit: limitNum,
    count: history.length,
    history,
  });
});


const getLatestRating = asyncHandler(async (req, res) => {
  const { platform = 'codeforces' } = req.query;
  const handles = await _resolveUserHandles(req);
  const activeHandle = handles ? handles[platform.toLowerCase()] : undefined;

  const latest = await UserStats.getLatestRating(req.user.id, platform, activeHandle);

  return sendSuccess(res, 200, 'Latest rating retrieved', {
    platform,
    latest: latest || null,
  });
});


const getCodeforcesProfile = asyncHandler(async (req, res) => {
  const user = await userRepository.findById(req.user.id);
  const handle = User.resolveHandles(user).codeforces;

  if (!handle) {
    throw AppError.badRequest(
      'No Codeforces handle configured. Update your profile first.'
    );
  }

  const profile = await codeforcesService.getUserInfo(handle);

  return sendSuccess(res, 200, 'Codeforces profile retrieved', { profile });
});


const getLeaderboard = asyncHandler(async (req, res) => {
  const {
    platform = 'codeforces',
    page = 1,
    limit = 20,
    sortBy = 'rating',
    sortOrder = 'desc',
    search = '',
  } = req.query;

  const normalizedPlatform = String(platform || 'codeforces').trim().toLowerCase();
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const cleanSearch = typeof search === 'string' ? search.trim() : '';

  const result = await UserStats.getLeaderboard(normalizedPlatform, {
    page: pageNum,
    limit: limitNum,
    sortBy,
    sortOrder,
    search: cleanSearch,
    includeMeta: true,
  });

  const isStructured =
    result && !Array.isArray(result) && Array.isArray(result.leaderboard);
  const leaderboard = isStructured
    ? result.leaderboard
    : Array.isArray(result)
      ? result
      : [];
  const total =
    isStructured && typeof result.total === 'number'
      ? result.total
      : leaderboard.length;
  const totalPages =
    isStructured && typeof result.totalPages === 'number'
      ? result.totalPages
      : Math.max(1, Math.ceil(total / limitNum));

  return sendSuccess(res, 200, 'Leaderboard retrieved', {
    platform: normalizedPlatform,
    total,
    leaderboard,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages,
      hasPrevPage: pageNum > 1 && total > 0,
      hasNextPage: pageNum < totalPages,
    },
  });
});

module.exports = {
  getRatingHistory,
  getStatsSummary,
  getContestHistory,
  getLatestRating,
  getCodeforcesProfile,
  getLeaderboard,
};
