const mongoose = require('mongoose');


const PLATFORMS = ['codeforces', 'leetcode', 'codechef'];


const userStatsSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true,
    },

    platform: {
      type: String,
      required: [true, 'Platform is required'],
      enum: {
        values: PLATFORMS,
        message: 'Platform must be one of: {VALUE}',
      },
      lowercase: true,
      trim: true,
    },

    handle: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },

    attributionSource: {
      type: String,
      trim: true,
      default: '',
    },

    contestId: {
      type: String,
      required: [true, 'Contest ID is required'],
    },

    contestName: {
      type: String,
      trim: true,
      maxlength: [300, 'Contest name must not exceed 300 characters'],
      default: '',
    },

    rank: {
      type: Number,
      required: [true, 'Rank is required'],
      min: [0, 'Rank cannot be negative'],
    },

    oldRating: {
      type: Number,
      default: 0,
    },

    newRating: {
      type: Number,
      default: 0,
    },

    ratingChange: {
      type: Number,
      default: 0,
    },

    timestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform(doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);


userStatsSchema.index(
  { userId: 1, platform: 1, handle: 1, contestId: 1 },
  { name: 'userId_1_platform_1_handle_1_contestId_1', unique: true }
);

userStatsSchema.index({ userId: 1, platform: 1, timestamp: -1 });

userStatsSchema.index({ platform: 1, userId: 1, timestamp: -1 });



userStatsSchema.statics.buildHandleFilter = function (activeHandle) {
  if (activeHandle === undefined) {
    return {};
  }
  const normalized = typeof activeHandle === 'string' ? activeHandle.trim().toLowerCase() : '';
  if (!normalized) {
    return { handle: '__NONE_CLEARED__' };
  }
  return {
    $and: [
      { attributionSource: { $ne: 'ambiguous-legacy' } },
      {
        $or: [
          { handle: normalized },
          { handle: { $exists: false } },
          { handle: '' },
          { handle: null },
        ],
      },
    ],
  };
};


userStatsSchema.statics.upsertStats = function (statsData) {
  const { userId, platform, contestId, handle = '', ...updateFields } = statsData;

  const stringId = String(contestId);
  const normalizedPlatform = platform.toLowerCase();
  const normalizedHandle = typeof handle === 'string' ? handle.trim().toLowerCase() : '';

  return this.findOneAndUpdate(
    { userId, platform: normalizedPlatform, handle: normalizedHandle, contestId: stringId },
    {
      $set: {
        userId,
        platform: normalizedPlatform,
        handle: normalizedHandle,
        contestId: stringId,
        ...updateFields,
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );
};


userStatsSchema.statics.bulkUpsertStats = function (statsArray) {
  if (!statsArray || statsArray.length === 0) {
    return Promise.resolve({ modifiedCount: 0, upsertedCount: 0 });
  }

  const operations = statsArray.map((stat) => {
    const normalizedHandle = typeof stat.handle === 'string' ? stat.handle.trim().toLowerCase() : '';
    const normalizedPlatform = stat.platform.toLowerCase();
    const stringId = String(stat.contestId);
    return {
      updateOne: {
        filter: {
          userId: stat.userId,
          platform: normalizedPlatform,
          handle: normalizedHandle,
          contestId: stringId,
        },
        update: {
          $set: {
            ...stat,
            handle: normalizedHandle,
            contestId: stringId,
            platform: normalizedPlatform,
          },
        },
        upsert: true,
      },
    };
  });

  return this.bulkWrite(operations, { ordered: false });
};


userStatsSchema.statics.getRatingHistory = function (userId, platform, activeHandle) {
  const query = { userId, platform: platform.toLowerCase(), ...this.buildHandleFilter(activeHandle) };
  return this.find(query)
    .sort({ timestamp: 1 })
    .lean();
};


userStatsSchema.statics.getLatestRating = function (userId, platform, activeHandle) {
  const query = { userId, platform: platform.toLowerCase(), ...this.buildHandleFilter(activeHandle) };
  return this.findOne(query)
    .sort({ timestamp: -1 })
    .lean();
};


userStatsSchema.statics.getContestHistory = function (userId, options = {}) {
  const { limit = 50, skip = 0, platform, activeHandle, activeHandles } = options;

  let query = { userId };
  if (platform) {
    query.platform = platform.toLowerCase();
    const scoped = activeHandle !== undefined ? activeHandle : activeHandles?.[query.platform];
    query = { ...query, ...this.buildHandleFilter(scoped) };
  } else if (activeHandles && typeof activeHandles === 'object') {
    const perPlatform = ['codeforces', 'leetcode', 'codechef']
      .map((plat) => {
        const h = typeof activeHandles[plat] === 'string' ? activeHandles[plat].trim().toLowerCase() : '';
        if (!h) return null;
        return { platform: plat, ...this.buildHandleFilter(h) };
      })
      .filter(Boolean);

    if (perPlatform.length === 0) {
      query = { userId, handle: '__NONE_CLEARED__' };
    } else {
      query = { userId, $or: perPlatform };
    }
  }

  return this.find(query)
    .sort({ timestamp: -1 })
    .skip(skip)
    .limit(limit)
    .lean();
};


userStatsSchema.statics.getStatsSummary = function (userId, platform, activeHandle) {
  const match = {
    userId: new mongoose.Types.ObjectId(userId),
    platform: platform.toLowerCase(),
    ...this.buildHandleFilter(activeHandle),
  };
  return this.aggregate([
    { $match: match },
    { $sort: { timestamp: 1 } },
    {
      $group: {
        _id: null,
        totalContests: { $sum: 1 },
        currentRating: { $last: '$newRating' },
        maxRating: { $max: '$newRating' },
        bestRank: { $min: '$rank' },
        avgRank: { $avg: '$rank' },
        totalPositiveChanges: {
          $sum: { $cond: [{ $gt: ['$ratingChange', 0] }, 1, 0] },
        },
        totalNegativeChanges: {
          $sum: { $cond: [{ $lt: ['$ratingChange', 0] }, 1, 0] },
        },
        maxRatingChange: { $max: '$ratingChange' },
        minRatingChange: { $min: '$ratingChange' },
      },
    },
    {
      $project: {
        _id: 0,
        totalContests: 1,
        currentRating: 1,
        maxRating: 1,
        bestRank: 1,
        avgRank: { $round: ['$avgRank', 0] },
        totalPositiveChanges: 1,
        totalNegativeChanges: 1,
        maxRatingChange: 1,
        minRatingChange: 1,
      },
    },
  ]).then((results) => results[0] || null);
};


const toFiniteNumberOrNull = (val) => {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return null;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
};

const comparePrimitive = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

userStatsSchema.statics.getLeaderboard = async function (platform, limitOrOptions = 20) {
  const isOptionsObj =
    limitOrOptions && typeof limitOrOptions === 'object' && !Array.isArray(limitOrOptions);
  const opts = isOptionsObj ? limitOrOptions : { limit: limitOrOptions };
  const includeMeta = Boolean(opts.includeMeta);

  const plat = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  const pageNum = Math.max(1, parseInt(opts.page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(opts.limit, 10) || 20));
  const rawSortBy = typeof opts.sortBy === 'string' ? opts.sortBy.trim() : 'rating';
  const sortOrder = opts.sortOrder === 'asc' ? 'asc' : 'desc';
  const sortDir = sortOrder === 'asc' ? 1 : -1;
  const search = typeof opts.search === 'string' ? opts.search.trim() : '';

  if (!PLATFORMS.includes(plat)) {
    return includeMeta
      ? {
          leaderboard: [],
          total: 0,
          page: pageNum,
          limit: limitNum,
          totalPages: 1,
          sortBy: rawSortBy,
          sortOrder,
        }
      : [];
  }

  let primaryField = 'latestRating';
  let sortSpec = {
    latestRating: sortDir,
    maxRating: -1,
    totalContests: -1,
    username: 1,
    _id: 1,
  };
  if (rawSortBy === 'max' || rawSortBy === 'maxRating') {
    primaryField = 'maxRating';
    sortSpec = {
      maxRating: sortDir,
      latestRating: -1,
      totalContests: -1,
      username: 1,
      _id: 1,
    };
  } else if (rawSortBy === 'contests' || rawSortBy === 'totalContests') {
    primaryField = 'totalContests';
    sortSpec = {
      totalContests: sortDir,
      latestRating: -1,
      maxRating: -1,
      username: 1,
      _id: 1,
    };
  }

  const rawRows = await this.aggregate([
    {
      $match: {
        platform: plat,
        newRating: { $type: 'number', $gte: -1000000 },
        timestamp: { $type: 'date' },
        attributionSource: { $ne: 'ambiguous-legacy' },
      },
    },
    {
      $lookup: {
        from: 'users',
        localField: 'userId',
        foreignField: '_id',
        as: 'user',
        pipeline: [
          { $match: { isActive: { $ne: false } } },
          { $project: { username: 1, handles: 1, platformHandles: 1 } },
        ],
      },
    },
    { $unwind: '$user' },
    {
      $addFields: {
        _trimmedPlatformHandle: {
          $trim: { input: { $ifNull: [`$user.platformHandles.${plat}`, ''] } },
        },
        _trimmedLegacyHandle: {
          $trim: { input: { $ifNull: [`$user.handles.${plat}`, ''] } },
        },
        _docHandle: { $toLower: { $trim: { input: { $ifNull: ['$handle', ''] } } } },
      },
    },
    {
      $addFields: {
        _rawHandle: {
          $cond: {
            if: { $gt: [{ $strLenCP: '$_trimmedPlatformHandle' }, 0] },
            then: '$_trimmedPlatformHandle',
            else: '$_trimmedLegacyHandle',
          },
        },
      },
    },
    {
      $addFields: {
        _activeHandle: { $toLower: '$_rawHandle' },
      },
    },
    {
      $match: {
        _activeHandle: { $ne: '' },
        $expr: {
          $or: [
            { $eq: ['$_docHandle', '$_activeHandle'] },
            { $eq: ['$_docHandle', ''] },
          ],
        },
      },
    },
    { $sort: { timestamp: 1, _id: 1 } },
    {
      $group: {
        _id: '$userId',
        username: { $first: '$user.username' },
        handle: { $first: '$_rawHandle' },
        latestRating: { $last: '$newRating' },
        latestRatingChange: { $last: '$ratingChange' },
        maxRating: { $max: '$newRating' },
        totalContests: { $sum: 1 },
        latestContest: { $last: '$contestName' },
        latestContestAt: { $last: '$timestamp' },
      },
    },
    { $sort: sortSpec },
    {
      $project: {
        _id: 0,
        userId: '$_id',
        username: 1,
        handle: 1,
        latestRating: 1,
        latestRatingChange: 1,
        maxRating: 1,
        totalContests: 1,
        latestContest: 1,
        latestContestAt: 1,
      },
    },
  ]);

  const seenUserIds = new Set();
  const normalized = [];
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    if (!row || typeof row !== 'object') continue;
    const rawUserId = row.userId ?? row._id;
    const userIdKey = rawUserId !== undefined && rawUserId !== null ? String(rawUserId) : '';
    if (!userIdKey || seenUserIds.has(userIdKey)) continue;
    seenUserIds.add(userIdKey);

    const latestRating = toFiniteNumberOrNull(row.latestRating);
    if (latestRating === null) continue;

    normalized.push({
      userId: rawUserId,
      username: typeof row.username === 'string' && row.username.trim() ? row.username.trim() : 'Unknown',
      handle: typeof row.handle === 'string' ? row.handle.trim() : '',
      latestRating,
      latestRatingChange: toFiniteNumberOrNull(row.latestRatingChange),
      maxRating: toFiniteNumberOrNull(row.maxRating),
      totalContests: toFiniteNumberOrNull(row.totalContests),
      latestContest: typeof row.latestContest === 'string' ? row.latestContest : '',
      latestContestAt: row.latestContestAt || null,
    });
  }

  const compareNullableMetric = (valA, valB, dir) => {
    const hasA = typeof valA === 'number' && Number.isFinite(valA);
    const hasB = typeof valB === 'number' && Number.isFinite(valB);
    if (!hasA && !hasB) return 0;
    if (!hasA) return 1;
    if (!hasB) return -1;
    if (valA === valB) return 0;
    return valA > valB ? dir : -dir;
  };

  normalized.sort((a, b) => {
    const primaryCmp = compareNullableMetric(a[primaryField], b[primaryField], sortDir);
    if (primaryCmp !== 0) return primaryCmp;

    if (primaryField !== 'latestRating') {
      const lrCmp = compareNullableMetric(a.latestRating, b.latestRating, -1);
      if (lrCmp !== 0) return lrCmp;
    }
    if (primaryField !== 'maxRating') {
      const mrCmp = compareNullableMetric(a.maxRating, b.maxRating, -1);
      if (mrCmp !== 0) return mrCmp;
    }
    if (primaryField !== 'totalContests') {
      const tcCmp = compareNullableMetric(a.totalContests, b.totalContests, -1);
      if (tcCmp !== 0) return tcCmp;
    }

    const nameCmp = comparePrimitive(a.username, b.username);
    if (nameCmp !== 0) return nameCmp;

    return comparePrimitive(String(a.userId), String(b.userId));
  });

  // Assign global standard competition ranks (1, 1, 3) before search & pagination
  let prevMetric = undefined;
  let prevRank = 0;
  const ranked = normalized.map((entry, idx) => {
    const metricVal = entry[primaryField];
    const isComparable = typeof metricVal === 'number' && Number.isFinite(metricVal);
    let rank;
    if (idx === 0) {
      rank = 1;
    } else if (isComparable && metricVal === prevMetric) {
      rank = prevRank;
    } else {
      rank = idx + 1;
    }
    prevMetric = isComparable ? metricVal : undefined;
    prevRank = rank;
    return { ...entry, rank };
  });

  const searchLower = search.toLowerCase();
  const filtered = searchLower
    ? ranked.filter(
        (entry) =>
          entry.username.toLowerCase().includes(searchLower) ||
          entry.handle.toLowerCase().includes(searchLower)
      )
    : ranked;

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limitNum));
  const skip = (pageNum - 1) * limitNum;
  const leaderboard = filtered.slice(skip, skip + limitNum);

  if (!includeMeta) {
    return leaderboard;
  }

  return {
    leaderboard,
    total,
    page: pageNum,
    limit: limitNum,
    totalPages,
    sortBy: rawSortBy,
    sortOrder,
  };
};


const UserStats = mongoose.model('UserStats', userStatsSchema);

module.exports = UserStats;
