const mongoose = require('mongoose');


const PLATFORMS = ['codeforces', 'leetcode', 'codechef'];
const CONTEST_PHASES = ['BEFORE', 'CODING', 'PENDING_SYSTEM_TEST', 'SYSTEM_TEST', 'FINISHED'];
const CONTEST_TYPES = ['CF', 'IOI', 'ICPC', 'OTHER'];


const contestSchema = new mongoose.Schema(
  {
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

    contestId: {
      type: String,
      required: [true, 'Contest ID is required'],
    },

    name: {
      type: String,
      required: [true, 'Contest name is required'],
      trim: true,
      maxlength: [300, 'Contest name must not exceed 300 characters'],
    },

    type: {
      type: String,
      trim: true,
      default: 'OTHER',
    },

    phase: {
      type: String,
      enum: {
        values: CONTEST_PHASES,
        message: 'Contest phase must be one of: {VALUE}',
      },
      default: 'FINISHED',
    },

    startTime: {
      type: Date,
      required: [true, 'Start time is required'],
      index: true,
    },

    duration: {
      type: Number,
      required: [true, 'Duration is required'],
      min: [0, 'Duration cannot be negative'],
    },

    durationFormatted: {
      type: String,
      default: '',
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


contestSchema.index({ platform: 1, contestId: 1 }, { unique: true });

contestSchema.index({ platform: 1, phase: 1, startTime: -1 });

contestSchema.index({ platform: 1, startTime: -1 });

contestSchema.index({ name: 'text' });



contestSchema.pre('save', function (next) {
  if (this.isModified('duration')) {
    this.durationFormatted = Contest.formatDuration(this.duration);
  }
  next();
});



contestSchema.statics.findByPlatformAndId = function (platform, contestId) {
  return this.findOne({ platform: platform.toLowerCase(), contestId: String(contestId) });
};


contestSchema.statics.findByPlatformAndIds = function (platform, contestIds = [], projection = '_id contestId name startTime duration phase type') {
  if (!platform || !Array.isArray(contestIds) || contestIds.length === 0) {
    return Promise.resolve([]);
  }
  const uniqueIds = [
    ...new Set(
      contestIds
        .filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
        .map((id) => String(id).trim())
    ),
  ];
  if (uniqueIds.length === 0) {
    return Promise.resolve([]);
  }
  let query = this.find({
    platform: String(platform).toLowerCase().trim(),
    contestId: { $in: uniqueIds },
  });
  if (query && typeof query.select === 'function') {
    query = query.select(projection);
  }
  if (query && typeof query.lean === 'function') {
    return query.lean();
  }
  return query;
};


contestSchema.statics.findByPlatform = function (platform, options = {}) {
  const { limit = 50, skip = 0 } = options;
  return this.find({ platform: platform.toLowerCase() })
    .sort({ startTime: -1 })
    .skip(skip)
    .limit(limit);
};


contestSchema.statics.upsertContest = function (contestData) {
  const { platform, contestId, ...updateFields } = contestData;

  if (updateFields.duration) {
    updateFields.durationFormatted = Contest.formatDuration(updateFields.duration);
  }

  const stringId = String(contestId);

  return this.findOneAndUpdate(
    { platform: platform.toLowerCase(), contestId: stringId },
    { $set: { platform: platform.toLowerCase(), contestId: stringId, ...updateFields } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );
};


contestSchema.statics.bulkUpsertContests = function (contests) {
  if (!Array.isArray(contests) || contests.length === 0) {
    return Promise.resolve({ modifiedCount: 0, upsertedCount: 0 });
  }

  const dedupedOps = new Map();

  for (const contest of contests) {
    if (!contest || typeof contest !== 'object') continue;

    const platform = typeof contest.platform === 'string'
      ? contest.platform.toLowerCase().trim()
      : '';
    const contestId =
      contest.contestId !== undefined && contest.contestId !== null
        ? String(contest.contestId).trim()
        : '';
    const name = typeof contest.name === 'string' ? contest.name.trim() : '';

    const parsedStart =
      contest.startTime instanceof Date
        ? new Date(contest.startTime.getTime())
        : (contest.startTime !== undefined && contest.startTime !== null && typeof contest.startTime !== 'boolean'
          ? new Date(contest.startTime)
          : new Date(NaN));
    const parsedDuration =
      typeof contest.duration === 'number'
        ? contest.duration
        : (typeof contest.duration === 'string' && contest.duration.trim() ? Number(contest.duration.trim()) : NaN);

    if (
      !PLATFORMS.includes(platform) ||
      !contestId ||
      !name ||
      Number.isNaN(parsedStart.getTime()) ||
      !Number.isFinite(parsedDuration) ||
      parsedDuration < 0
    ) {
      continue;
    }

    const phase = CONTEST_PHASES.includes(contest.phase) ? contest.phase : 'FINISHED';
    const type = typeof contest.type === 'string' && contest.type.trim() ? contest.type.trim() : 'OTHER';
    const duration = Math.round(parsedDuration);

    dedupedOps.set(`${platform}:${contestId}`, {
      updateOne: {
        filter: { platform, contestId },
        update: {
          $set: {
            platform,
            contestId,
            name,
            type,
            phase,
            startTime: parsedStart,
            duration,
            durationFormatted: Contest.formatDuration(duration),
          },
        },
        upsert: true,
      },
    });
  }

  const operations = [...dedupedOps.values()];
  if (operations.length === 0) {
    return Promise.resolve({ modifiedCount: 0, upsertedCount: 0 });
  }

  return this.bulkWrite(operations, { ordered: false });
};


contestSchema.statics.countByPlatform = function () {
  return this.aggregate([
    { $group: { _id: '$platform', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
  ]);
};


contestSchema.statics.formatDuration = function (seconds) {
  if (!seconds || seconds <= 0) return 'N/A';
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
};



contestSchema.methods.isFinished = function () {
  return this.phase === 'FINISHED';
};


contestSchema.methods.getEndTime = function () {
  return new Date(this.startTime.getTime() + this.duration * 1000);
};


const Contest = mongoose.model('Contest', contestSchema);

module.exports = Contest;
