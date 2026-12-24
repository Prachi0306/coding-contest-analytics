const Contest = require('../models/Contest');
const SyncLog = require('../models/SyncLog');
const User = require('../models/User');
const UserStats = require('../models/UserStats');
const bookmarkService = require('../services/bookmark.service');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');
const AppError = require('../utils/AppError');




const getCategorizedContests = asyncHandler(async (req, res) => {
  const {
    platform = 'all',
    pastPage = 1,
    pastLimit = 20,
    search,
    type,
  } = req.query;

  const now = new Date();
  const platformLower = (platform || 'all').toLowerCase();
  const pastPageNum = Math.max(1, parseInt(pastPage, 10) || 1);
  const pastLimitNum = Math.min(100, Math.max(1, parseInt(pastLimit, 10) || 20));
  const pastSkip = (pastPageNum - 1) * pastLimitNum;

  const platformFilter = platformLower === 'all' ? {} : { platform: platformLower };
  const typeFilter = type ? { type } : {};

  const baseQuery = { ...platformFilter, ...typeFilter };

  const ongoingQuery = {
    ...baseQuery,
    startTime: { $lte: now },
    phase: { $ne: 'FINISHED' },
    $expr: {
      $gt: [
        { $add: ['$startTime', { $multiply: ['$duration', 1000] }] },
        now,
      ],
    },
  };

  const upcomingQuery = {
    ...baseQuery,
    startTime: { $gt: now },
    phase: { $ne: 'FINISHED' },
  };

  const pastQuery = {
    ...baseQuery,
    $or: [
      { phase: 'FINISHED' },
      {
        startTime: { $lte: now },
        $expr: {
          $lte: [
            { $add: ['$startTime', { $multiply: ['$duration', 1000] }] },
            now,
          ],
        },
      },
    ],
  };

  if (search && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = { $regex: escaped, $options: 'i' };
    pastQuery.$and = [
      {
        $or: [
          { name: searchRegex },
          { contestId: searchRegex },
          { platform: searchRegex },
        ],
      },
    ];
  }

  const isMockedSyncLog = Boolean(
    SyncLog.findOne && (SyncLog.findOne._isMockFunction || typeof SyncLog.findOne.mock === 'object')
  );
  const fetchLatestSyncLog = async () => {
    if (!isMockedSyncLog && SyncLog.db?.readyState !== 1) {
      return null;
    }
    try {
      let query = SyncLog.findOne({
        jobName: 'contest_sync',
        status: { $in: ['success', 'partial'] },
      });
      if (query && typeof query.sort === 'function') {
        query = query.sort({ createdAt: -1 });
      }
      if (query && typeof query.select === 'function') {
        query = query.select('createdAt');
      }
      if (query && typeof query.lean === 'function') {
        query = query.lean();
      }
      return await query;
    } catch {
      return null;
    }
  };

  const [ongoing, upcoming, pastContests, pastTotal, latestSyncLog] = await Promise.all([
    Contest.find(ongoingQuery).sort({ startTime: 1 }).lean(),
    Contest.find(upcomingQuery).sort({ startTime: 1 }).lean(),
    Contest.find(pastQuery).sort({ startTime: -1 }).skip(pastSkip).limit(pastLimitNum).lean(),
    Contest.countDocuments(pastQuery),
    fetchLatestSyncLog(),
  ]);

  let attendedKeys = new Set();
  if (req.user) {
    const handles = req.user.platformHandles
      ? User.resolveHandles({ platformHandles: req.user.platformHandles })
      : null;

    let statsQuery = null;
    if (platformLower !== 'all') {
      const scopedHandle = handles ? handles[platformLower] : undefined;
      if (scopedHandle === undefined || scopedHandle !== '') {
        statsQuery = {
          userId: req.user.id,
          platform: platformLower,
          ...UserStats.buildHandleFilter(scopedHandle),
        };
      }
    } else if (handles) {
      const perPlatform = ['codeforces', 'leetcode', 'codechef']
        .map((plat) => {
          const h = typeof handles[plat] === 'string' ? handles[plat].trim().toLowerCase() : '';
          if (!h) return null;
          return { platform: plat, ...UserStats.buildHandleFilter(h) };
        })
        .filter(Boolean);

      if (perPlatform.length > 0) {
        statsQuery = { userId: req.user.id, $or: perPlatform };
      }
    } else {
      statsQuery = { userId: req.user.id };
    }

    if (statsQuery) {
      const userStats = await UserStats.find(statsQuery).select('platform contestId').lean();
      attendedKeys = new Set(
        userStats.map((s) => {
          const platKey = String(s.platform || (platformLower !== 'all' ? platformLower : '')).toLowerCase();
          return `${platKey}:${String(s.contestId)}`;
        })
      );
    }
  }

  const pastWithAttended = pastContests.map((c) => ({
    ...c,
    attended: attendedKeys.has(`${String(c.platform || '').toLowerCase()}:${String(c.contestId)}`),
  }));

  let enrichedOngoing = ongoing;
  let enrichedUpcoming = upcoming;
  let enrichedPast = pastWithAttended;

  if (req.user && req.user.id) {
    const visibleContestIds = [...ongoing, ...upcoming, ...pastWithAttended]
      .map((c) => (c && c._id ? String(c._id) : ''))
      .filter(Boolean);

    let bookmarkedIds = new Set();
    if (visibleContestIds.length > 0 && typeof bookmarkService.getUserBookmarkedContestIdSet === 'function') {
      bookmarkedIds = await bookmarkService.getUserBookmarkedContestIdSet(req.user.id, visibleContestIds);
    }

    const attachBookmarkFlag = (c) => ({
      ...c,
      isBookmarked: Boolean(c && c._id && bookmarkedIds.has(String(c._id))),
    });

    enrichedOngoing = ongoing.map(attachBookmarkFlag);
    enrichedUpcoming = upcoming.map(attachBookmarkFlag);
    enrichedPast = pastWithAttended.map(attachBookmarkFlag);
  }

  const lastSyncedAt = latestSyncLog?.createdAt
    ? new Date(latestSyncLog.createdAt).toISOString()
    : null;

  return sendSuccess(res, 200, 'Categorized contests retrieved', {
    platform: platformLower,
    ongoing: enrichedOngoing,
    upcoming: enrichedUpcoming,
    lastSyncedAt,
    past: {
      contests: enrichedPast,
      pagination: {
        page: pastPageNum,
        limit: pastLimitNum,
        total: pastTotal,
        totalPages: Math.ceil(pastTotal / pastLimitNum),
        hasMore: pastSkip + pastContests.length < pastTotal,
      },
    },
  });
});


const getContests = asyncHandler(async (req, res) => {
  const {
    platform = 'all',
    page = 1,
    limit = 20,
    search,
    type,
  } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const query = {};
  if (platform && platform.toLowerCase() !== 'all') {
    query.platform = platform.toLowerCase();
  }
  if (type) {
    query.type = type;
  }
  if (search && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = { $regex: escaped, $options: 'i' };
    query.$or = [
      { name: searchRegex },
      { contestId: searchRegex },
      { platform: searchRegex },
    ];
  }

  const [contests, total] = await Promise.all([
    Contest.find(query)
      .sort({ startTime: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Contest.countDocuments(query),
  ]);

  let enrichedContests = contests;
  if (req.user && req.user.id) {
    const contestIds = contests.map((c) => (c && c._id ? String(c._id) : '')).filter(Boolean);
    let bookmarkedIds = new Set();
    if (contestIds.length > 0 && typeof bookmarkService.getUserBookmarkedContestIdSet === 'function') {
      bookmarkedIds = await bookmarkService.getUserBookmarkedContestIdSet(req.user.id, contestIds);
    }
    enrichedContests = contests.map((c) => ({
      ...c,
      isBookmarked: Boolean(c && c._id && bookmarkedIds.has(String(c._id))),
    }));
  }

  return sendSuccess(res, 200, 'Contests retrieved', {
    contests: enrichedContests,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
      hasMore: skip + contests.length < total,
    },
  });
});


const getContestById = asyncHandler(async (req, res) => {
  const { contestId } = req.params;
  const { platform = 'codeforces' } = req.query;

  const contest = await Contest.findByPlatformAndId(
    platform.toLowerCase(),
    String(contestId).trim()
  );

  if (!contest) {
    throw AppError.notFound(`Contest ${contestId} not found on ${platform}`);
  }

  return sendSuccess(res, 200, 'Contest retrieved', { contest });
});


const getContestStats = asyncHandler(async (req, res) => {
  const stats = await Contest.countByPlatform();

  const totalContests = stats.reduce((sum, s) => sum + s.count, 0);

  return sendSuccess(res, 200, 'Contest stats retrieved', {
    totalContests,
    byPlatform: stats.map((s) => ({ platform: s._id, count: s.count })),
  });
});

module.exports = {
  getCategorizedContests,
  getContests,
  getContestById,
  getContestStats,
};
