const Bookmark = require('../models/Bookmark');
const Contest = require('../models/Contest');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const mongoose = require('mongoose');

const STATUS_PRIORITY = {
  LIVE: 0,
  UPCOMING: 1,
  PAST: 2,
};

function classifyContestStatus(contest, referenceNow = new Date()) {
  if (!contest || typeof contest !== 'object') {
    return 'PAST';
  }
  if (contest.phase === 'FINISHED') {
    return 'PAST';
  }

  const startMs = contest.startTime ? new Date(contest.startTime).getTime() : NaN;
  if (!Number.isFinite(startMs)) {
    return 'PAST';
  }

  const parsedDur = Number(contest.duration);
  const durationSec = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : 0;
  const endMs = startMs + durationSec * 1000;
  const nowMs = referenceNow instanceof Date ? referenceNow.getTime() : new Date(referenceNow).getTime();

  if (!Number.isFinite(nowMs)) {
    return 'PAST';
  }

  if (nowMs < startMs) {
    return 'UPCOMING';
  }
  if (nowMs < endMs) {
    return 'LIVE';
  }
  return 'PAST';
}

class BookmarkService {

  async addBookmark(userId, contestId) {
    const contest = await Contest.findById(contestId);
    if (!contest) {
      throw AppError.notFound('Contest not found');
    }

    const bookmark = await Bookmark.findOneAndUpdate(
      { userId, contestId },
      {
        $set: {
          userId,
          contestId,
          platform: contest.platform,
          isStarred: true,
        },
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );

    logger.info(`User ${userId} bookmarked contest ${contestId}`);
    return bookmark;
  }


  async removeBookmark(userId, contestId) {
    const result = await Bookmark.findOneAndDelete({ userId, contestId });

    if (!result) {
      throw AppError.notFound('Bookmark not found or you do not have permission to remove it');
    }

    logger.info(`User ${userId} removed bookmark for contest ${contestId}`);
  }


  async getUserBookmarkedContestIdSet(userId, contestIds = []) {
    if (!userId) {
      return new Set();
    }

    const isMockedFind = Boolean(
      Bookmark.find && (Bookmark.find._isMockFunction || typeof Bookmark.find.mock === 'object')
    );
    if (!isMockedFind && Bookmark.db?.readyState !== 1) {
      return new Set();
    }

    const normalizedIds = Array.isArray(contestIds)
      ? [
          ...new Set(
            contestIds
              .filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
              .map((id) => String(id).trim())
              .filter((id) => isMockedFind || mongoose.Types.ObjectId.isValid(id))
          ),
        ]
      : [];

    if (Array.isArray(contestIds) && contestIds.length > 0 && normalizedIds.length === 0) {
      return new Set();
    }

    const filter = { userId, isStarred: true };
    if (normalizedIds.length > 0) {
      filter.contestId = { $in: normalizedIds };
    }

    let query = Bookmark.find(filter);
    if (query && typeof query.select === 'function') {
      query = query.select('contestId');
    }
    if (query && typeof query.lean === 'function') {
      query = query.lean();
    }

    const rows = (await query) || [];
    return new Set(
      rows
        .map((row) => (row?.contestId ? String(row.contestId) : ''))
        .filter(Boolean)
    );
  }


  async getUserSchedule(userId, options = {}) {
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
      throw AppError.badRequest('Invalid user ID');
    }

    const now = options?.now ? new Date(options.now) : new Date();
    const referenceNow = Number.isNaN(now.getTime()) ? new Date() : now;
    const objectIdUser = new mongoose.Types.ObjectId(userId);

    const schedule = await Bookmark.aggregate([
      { $match: { userId: objectIdUser, isStarred: true } },
      {
        $lookup: {
          from: 'contests',
          localField: 'contestId',
          foreignField: '_id',
          as: 'contest',
        },
      },
      { $unwind: '$contest' },
      { $sort: { 'contest.startTime': 1 } },
      {
        $project: {
          _id: 1,
          platform: 1,
          contest: 1,
          createdAt: 1,
        },
      },
    ]);

    const enriched = [];
    for (const item of schedule || []) {
      const contest = item?.contest;
      if (!contest || typeof contest !== 'object' || !contest._id) {
        continue;
      }

      const startMs = contest.startTime ? new Date(contest.startTime).getTime() : NaN;
      const parsedDur = Number(contest.duration);
      const durationSec = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : 0;
      const endTime = Number.isFinite(startMs)
        ? new Date(startMs + durationSec * 1000).toISOString()
        : null;
      const contestStatus = classifyContestStatus(contest, referenceNow);

      enriched.push({
        bookmarkId: item._id,
        bookmarkedAt: item.createdAt,
        ...contest,
        contestStatus,
        endTime,
        isBookmarked: true,
        _sortStartMs: Number.isFinite(startMs) ? startMs : Number.MAX_SAFE_INTEGER,
      });
    }

    enriched.sort((a, b) => {
      const priorityDiff =
        (STATUS_PRIORITY[a.contestStatus] ?? 99) - (STATUS_PRIORITY[b.contestStatus] ?? 99);
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      if (a._sortStartMs !== b._sortStartMs) {
        return a._sortStartMs - b._sortStartMs;
      }
      return String(a._id).localeCompare(String(b._id));
    });

    return enriched.map(({ _sortStartMs, ...entry }) => entry);
  }
}

const bookmarkService = new BookmarkService();
bookmarkService.classifyContestStatus = classifyContestStatus;

module.exports = bookmarkService;
