const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const config = require('../src/config');
const User = require('../src/models/User');
const UserStats = require('../src/models/UserStats');
const Submission = require('../src/models/Submission');
const defaultLogger = require('../src/utils/logger');

const { EJSON } = mongoose.mongo.BSON;

const SUBMISSION_UNIQUE_INDEX_NAME = 'userId_1_externalSubmissionId_1_contestId_1';
const LEGACY_SUBMISSION_INDEX_NAME = 'externalSubmissionId_1_contestId_1';
const PROBLEM_SUBMISSION_INDEX_NAME = 'userId_1_contestId_1_problemId_1';
const PROBLEM_SUBMISSION_INDEX_KEYS = { userId: 1, contestId: 1, problemId: 1 };
const SUBMISSION_UNIQUE_INDEX_KEYS = { userId: 1, externalSubmissionId: 1, contestId: 1 };
const SUBMISSION_UNIQUE_INDEX_OPTIONS = {
  name: SUBMISSION_UNIQUE_INDEX_NAME,
  unique: true,
  partialFilterExpression: {
    externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
  },
};

function findProblemIndex(indexes = []) {
  return indexes.find((idx) => {
    if (!idx) return false;
    if (idx.name === PROBLEM_SUBMISSION_INDEX_NAME) return true;
    const keys = idx.key && typeof idx.key === 'object' ? Object.entries(idx.key) : [];
    return (
      keys.length === 3 &&
      keys[0][0] === 'userId' &&
      keys[0][1] === 1 &&
      keys[1][0] === 'contestId' &&
      keys[1][1] === 1 &&
      keys[2][0] === 'problemId' &&
      keys[2][1] === 1
    );
  }) || null;
}

function writeBackupFile(backupDir, name, records) {
  if (!records || records.length === 0) return null;
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupDir, `${name}-${timestamp}.ejson.json`);
  const serialized = EJSON.stringify(records, { relaxed: true }, 2);
  fs.writeFileSync(filePath, serialized, 'utf8');
  return filePath;
}

async function restoreFromBackup(filePath, TargetModel) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const docs = EJSON.parse(raw, { relaxed: true });
  if (!Array.isArray(docs) || docs.length === 0) {
    return { restored: 0 };
  }

  const ops = docs.map((doc) => ({
    replaceOne: {
      filter: { _id: doc._id },
      replacement: doc,
      upsert: true,
    },
  }));

  const executor =
    TargetModel.collection && typeof TargetModel.collection.bulkWrite === 'function'
      ? TargetModel.collection
      : TargetModel;
  const res = await executor.bulkWrite(ops, { ordered: false });
  return {
    restored: (res.upsertedCount || 0) + (res.modifiedCount || 0),
    totalInBackup: docs.length,
  };
}

async function migrateUserHandles({ UserModel = User, dryRun = true, logger = defaultLogger } = {}) {
  const candidates = await UserModel.find({
    $or: [
      { 'handles.codeforces': { $exists: true, $ne: '' } },
      { 'handles.leetcode': { $exists: true, $ne: '' } },
    ],
  })
    .select('_id handles platformHandles')
    .lean();

  const ops = [];
  const affectedRecords = [];

  for (const user of candidates) {
    const legacyCf = (user.handles?.codeforces || '').trim();
    const legacyLc = (user.handles?.leetcode || '').trim();
    const platCf = (user.platformHandles?.codeforces || '').trim();
    const platLc = (user.platformHandles?.leetcode || '').trim();

    const setFields = {};
    if (legacyCf && !platCf) setFields['platformHandles.codeforces'] = legacyCf;
    if (legacyLc && !platLc) setFields['platformHandles.leetcode'] = legacyLc;

    if (Object.keys(setFields).length > 0) {
      affectedRecords.push({
        _id: user._id,
        setFields,
      });
      ops.push({
        updateOne: {
          filter: { _id: user._id },
          update: { $set: setFields },
        },
      });
    }
  }

  let modified = 0;
  if (!dryRun && ops.length > 0) {
    const res = await UserModel.bulkWrite(ops, { ordered: false });
    modified = res.modifiedCount || 0;
  }

  logger.info(
    `[Migration:UserHandles] candidates=${candidates.length}, toUpdate=${ops.length}, modified=${modified}, dryRun=${dryRun}`
  );
  return {
    candidates: candidates.length,
    toUpdate: ops.length,
    modified,
    affectedRecords,
  };
}

async function cleanupCorruptedUserStats({
  UserStatsModel = UserStats,
  dryRun = true,
  backupDir = path.resolve(__dirname, '../backups'),
  logger = defaultLogger,
} = {}) {
  const filter = {
    platform: { $in: ['leetcode', 'codechef'] },
    $or: [
      { contestId: { $in: ['undefined', 'null', ''] } },
      { contestId: null },
      { contestId: { $exists: false } },
    ],
  };

  const corrupted = await UserStatsModel.find(filter).lean();
  const affectedRecords = corrupted.map((doc) => ({
    _id: doc._id,
    userId: doc.userId,
    platform: doc.platform,
    contestId: doc.contestId !== undefined ? doc.contestId : null,
  }));

  let backupFile = null;
  let deleted = 0;

  if (!dryRun && corrupted.length > 0) {
    backupFile = writeBackupFile(backupDir, 'userstats-corrupted-backup', corrupted);
    const res = await UserStatsModel.deleteMany(filter);
    deleted = res.deletedCount || 0;
  }

  logger.info(
    `[Migration:UserStats] corruptedFound=${corrupted.length}, deleted=${deleted}, dryRun=${dryRun}`,
    { affectedRecords }
  );
  return {
    corruptedFound: corrupted.length,
    deleted,
    backupFile,
    affectedRecords,
  };
}

async function migrateSubmissionsAndIndexes({
  SubmissionModel = Submission,
  dryRun = true,
  backupDir = path.resolve(__dirname, '../backups'),
  logger = defaultLogger,
} = {}) {
  // 1. Pre-flight inspection for empty-string externalSubmissionId and duplicate (userId, externalSubmissionId, contestId)
  const emptyIdFilter = { externalSubmissionId: '' };
  const emptyIdDocs = await SubmissionModel.find(emptyIdFilter).lean();

  const duplicateGroups = await SubmissionModel.aggregate([
    {
      $match: {
        externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
      },
    },
    {
      $group: {
        _id: {
          userId: '$userId',
          externalSubmissionId: '$externalSubmissionId',
          contestId: '$contestId',
        },
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  if (duplicateGroups.length > 0) {
    throw new Error(
      `Cannot create unique submission index: found ${duplicateGroups.length} duplicate (userId, externalSubmissionId, contestId) group(s)`
    );
  }

  // 2. Inspect existing indexes
  const indexesBefore = await SubmissionModel.collection.indexes();
  const hasNewIndexBefore = indexesBefore.some((idx) => idx.name === SUBMISSION_UNIQUE_INDEX_NAME);
  const hasLegacyIndexBefore = indexesBefore.some((idx) => idx.name === LEGACY_SUBMISSION_INDEX_NAME);
  const problemIndexBefore = findProblemIndex(indexesBefore);
  const hasLegacyProblemIndexBefore = Boolean(problemIndexBefore);
  const hasUniqueProblemIndexBefore = Boolean(problemIndexBefore && problemIndexBefore.unique === true);

  let backupFile = null;
  let emptyIdsCleaned = 0;
  let legacyMigrated = 0;
  let manualDuplicatesRemoved = 0;
  let createdNewIndex = false;
  let verifiedNewIndex = hasNewIndexBefore;
  let droppedLegacyIndex = false;
  let droppedUniqueProblemIndex = false;
  let recreatedNonUniqueProblemIndex = false;
  let verifiedNonUniqueProblemIndex = Boolean(problemIndexBefore && problemIndexBefore.unique !== true);

  // Clean empty-string externalSubmissionId before creating unique index
  if (!dryRun && emptyIdDocs.length > 0) {
    backupFile = writeBackupFile(backupDir, 'submissions-empty-extid-backup', emptyIdDocs);
    const res = await SubmissionModel.updateMany(emptyIdFilter, {
      $unset: { externalSubmissionId: '' },
    });
    emptyIdsCleaned = res.modifiedCount || 0;
  }

  // 3. Explicit index creation & verification BEFORE dropping legacy indexes (never blanket syncIndexes)
  if (!dryRun) {
    if (!hasNewIndexBefore) {
      await SubmissionModel.collection.createIndex(
        SUBMISSION_UNIQUE_INDEX_KEYS,
        SUBMISSION_UNIQUE_INDEX_OPTIONS
      );
      createdNewIndex = true;
    }

    const indexesAfterCreate = await SubmissionModel.collection.indexes();
    const newIndexDoc = indexesAfterCreate.find(
      (idx) => idx.name === SUBMISSION_UNIQUE_INDEX_NAME && idx.unique === true
    );
    if (!newIndexDoc) {
      throw new Error(
        `Verification failed: index ${SUBMISSION_UNIQUE_INDEX_NAME} was not found or is not unique; aborting legacy index drop`
      );
    }
    verifiedNewIndex = true;

    if (hasLegacyIndexBefore) {
      await SubmissionModel.collection.dropIndex(LEGACY_SUBMISSION_INDEX_NAME);
      droppedLegacyIndex = true;
    }

    if (hasUniqueProblemIndexBefore && problemIndexBefore?.name) {
      await SubmissionModel.collection.dropIndex(problemIndexBefore.name);
      droppedUniqueProblemIndex = true;

      await SubmissionModel.collection.createIndex(PROBLEM_SUBMISSION_INDEX_KEYS, {
        name: PROBLEM_SUBMISSION_INDEX_NAME,
      });
      recreatedNonUniqueProblemIndex = true;

      const refreshedProblemIndexes = await SubmissionModel.collection.indexes();
      const recreatedProblemIndex = findProblemIndex(refreshedProblemIndexes);
      if (!recreatedProblemIndex || recreatedProblemIndex.unique === true) {
        throw new Error(
          `Verification failed: index ${PROBLEM_SUBMISSION_INDEX_NAME} could not be recreated as non-unique`
        );
      }
      verifiedNonUniqueProblemIndex = true;
    }
  }

  // 4. Migrate worker-written legacy submission documents without losing data
  const legacyFilter = {
    $or: [
      { status: { $exists: true } },
      { solvedDuringContest: { $exists: true } },
      { solvedAt: { $exists: true } },
    ],
  };

  const legacyDocs = await SubmissionModel.find(legacyFilter).lean();
  const affectedLegacySubmissions = legacyDocs.map((doc) => ({
    _id: doc._id,
    userId: doc.userId,
    contestId: doc.contestId,
    problemId: doc.problemId,
  }));

  let legacyBackupFile = null;
  if (!dryRun && legacyDocs.length > 0) {
    legacyBackupFile = writeBackupFile(backupDir, 'submissions-legacy-backup', legacyDocs);

    const ops = legacyDocs.map((doc) => {
      let verdict = doc.verdict;
      if (!verdict) {
        verdict = doc.status === 'solved' ? 'OK' : 'MANUAL_UNSOLVED';
      }
      const isDuringContest =
        doc.isDuringContest !== undefined
          ? Boolean(doc.isDuringContest)
          : Boolean(doc.solvedDuringContest);
      const timestamp = doc.timestamp || doc.solvedAt || doc.createdAt || new Date();

      return {
        updateOne: {
          filter: { _id: doc._id },
          update: {
            $set: { verdict, isDuringContest, timestamp },
            $unset: { status: '', solvedDuringContest: '', solvedAt: '' },
          },
        },
      };
    });

    const res = await SubmissionModel.bulkWrite(ops, { ordered: false });
    legacyMigrated = res.modifiedCount || 0;
  }

  // 5. Deduplicate legacy multiple manual documents per (userId, contestId, problemId) while preserving external submissions
  const duplicateManualGroups = await SubmissionModel.aggregate([
    {
      $match: {
        $or: [
          { externalSubmissionId: { $exists: false } },
          { externalSubmissionId: null },
          { externalSubmissionId: '' },
        ],
      },
    },
    { $sort: { timestamp: -1, createdAt: -1 } },
    {
      $group: {
        _id: { userId: '$userId', contestId: '$contestId', problemId: '$problemId' },
        docs: { $push: '$$ROOT' },
        count: { $sum: 1 },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  let manualDupBackupFile = null;
  if (!dryRun && duplicateManualGroups.length > 0) {
    const toRemove = duplicateManualGroups.flatMap((g) => g.docs.slice(1));
    manualDupBackupFile = writeBackupFile(backupDir, 'submissions-manual-dups-backup', toRemove);
    const removeIds = toRemove.map((d) => d._id);
    const delRes = await SubmissionModel.deleteMany({ _id: { $in: removeIds } });
    manualDuplicatesRemoved = delRes.deletedCount || 0;
  }

  logger.info(
    `[Migration:Submissions] emptyIdsFound=${emptyIdDocs.length}, duplicateGroups=${duplicateGroups.length}, hasNewIndex=${hasNewIndexBefore}, hasLegacyIndex=${hasLegacyIndexBefore}, hasUniqueProblemIndex=${hasUniqueProblemIndexBefore}, createdNewIndex=${createdNewIndex}, droppedLegacyIndex=${droppedLegacyIndex}, droppedUniqueProblemIndex=${droppedUniqueProblemIndex}, recreatedNonUniqueProblemIndex=${recreatedNonUniqueProblemIndex}, legacyFound=${legacyDocs.length}, legacyMigrated=${legacyMigrated}, manualDupGroups=${duplicateManualGroups.length}, dryRun=${dryRun}`
  );

  return {
    emptyExternalIdFound: emptyIdDocs.length,
    emptyIdsCleaned,
    duplicateGroupsFound: duplicateGroups.length,
    hasNewIndexBefore,
    hasLegacyIndexBefore,
    hasLegacyProblemIndexBefore,
    hasUniqueProblemIndexBefore,
    legacyUniqueProblemIndexName: hasUniqueProblemIndexBefore ? problemIndexBefore.name : null,
    createdNewIndex,
    verifiedNewIndex,
    droppedLegacyIndex,
    droppedUniqueProblemIndex,
    recreatedNonUniqueProblemIndex,
    verifiedNonUniqueProblemIndex,
    legacyFound: legacyDocs.length,
    migrated: legacyMigrated,
    manualDuplicateGroupsFound: duplicateManualGroups.length,
    manualDuplicatesRemoved,
    backupFile: legacyBackupFile || backupFile || manualDupBackupFile,
    emptyIdsBackupFile: backupFile,
    legacyBackupFile,
    manualDupBackupFile,
    affectedLegacySubmissions,
  };
}

async function runPreflightChecks({
  models = { User, UserStats, Submission },
  logger = defaultLogger,
} = {}) {
  const { User: UserModel, UserStats: UserStatsModel, Submission: SubmissionModel } = models;

  if (!UserModel || typeof UserModel.find !== 'function') {
    throw new Error('Preflight failed: User model is required');
  }
  if (!UserStatsModel || typeof UserStatsModel.find !== 'function') {
    throw new Error('Preflight failed: UserStats model is required');
  }
  if (
    !SubmissionModel ||
    typeof SubmissionModel.find !== 'function' ||
    typeof SubmissionModel.aggregate !== 'function' ||
    typeof SubmissionModel.collection?.indexes !== 'function'
  ) {
    throw new Error('Preflight failed: Submission model and collection index API are required');
  }

  const emptyIdFilter = { externalSubmissionId: '' };
  const emptyIdDocs = await SubmissionModel.find(emptyIdFilter).lean();

  const duplicateGroups = await SubmissionModel.aggregate([
    {
      $match: {
        externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
      },
    },
    {
      $group: {
        _id: {
          userId: '$userId',
          externalSubmissionId: '$externalSubmissionId',
          contestId: '$contestId',
        },
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  if (duplicateGroups.length > 0) {
    throw new Error(
      `Preflight failed: found ${duplicateGroups.length} duplicate (userId, externalSubmissionId, contestId) group(s); aborting before any writes`
    );
  }

  const indexesBefore = await SubmissionModel.collection.indexes();
  const existingNewIndex = indexesBefore.find((idx) => idx.name === SUBMISSION_UNIQUE_INDEX_NAME);
  if (existingNewIndex && existingNewIndex.unique !== true) {
    throw new Error(
      `Preflight failed: existing index ${SUBMISSION_UNIQUE_INDEX_NAME} is not unique`
    );
  }

  const hasNewIndexBefore = Boolean(existingNewIndex);
  const hasLegacyIndexBefore = indexesBefore.some((idx) => idx.name === LEGACY_SUBMISSION_INDEX_NAME);
  const problemIndexBefore = findProblemIndex(indexesBefore);
  const hasLegacyProblemIndexBefore = Boolean(problemIndexBefore);
  const hasUniqueProblemIndexBefore = Boolean(problemIndexBefore && problemIndexBefore.unique === true);
  const legacyUniqueProblemIndexName = hasUniqueProblemIndexBefore ? problemIndexBefore.name : null;

  logger.info(
    `[Migration:Preflight] OK (emptyIds=${emptyIdDocs.length}, duplicateGroups=0, hasNewIndex=${hasNewIndexBefore}, hasLegacyIndex=${hasLegacyIndexBefore}, hasLegacyProblemIndex=${hasLegacyProblemIndexBefore}, hasUniqueProblemIndex=${hasUniqueProblemIndexBefore})`
  );

  return {
    emptyIdDocs,
    duplicateGroups,
    indexesBefore,
    hasNewIndexBefore,
    hasLegacyIndexBefore,
    hasLegacyProblemIndexBefore,
    hasUniqueProblemIndexBefore,
    legacyUniqueProblemIndexName,
  };
}

async function runPhase1Migration({
  dryRun = true,
  backupDir = path.resolve(__dirname, '../backups'),
  models = { User, UserStats, Submission },
  logger = defaultLogger,
} = {}) {
  // Run all read-only preflight checks BEFORE any database writes
  const preflight = await runPreflightChecks({ models, logger });

  const userResult = await migrateUserHandles({
    UserModel: models.User,
    dryRun,
    logger,
  });

  const statsResult = await cleanupCorruptedUserStats({
    UserStatsModel: models.UserStats,
    dryRun,
    backupDir,
    logger,
  });

  const submissionResult = await migrateSubmissionsAndIndexes({
    SubmissionModel: models.Submission,
    dryRun,
    backupDir,
    logger,
  });

  return {
    dryRun,
    preflight: {
      emptyExternalIdFound: preflight.emptyIdDocs.length,
      duplicateGroupsFound: preflight.duplicateGroups.length,
      hasNewIndexBefore: preflight.hasNewIndexBefore,
      hasLegacyIndexBefore: preflight.hasLegacyIndexBefore,
      hasLegacyProblemIndexBefore: preflight.hasLegacyProblemIndexBefore,
      hasUniqueProblemIndexBefore: preflight.hasUniqueProblemIndexBefore,
      legacyUniqueProblemIndexName: preflight.legacyUniqueProblemIndexName,
    },
    users: userResult,
    userStats: statsResult,
    submissions: submissionResult,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const dryRun = !apply;

  (async () => {
    try {
      await mongoose.connect(config.mongodbUri, {
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 45000,
      });
      const summary = await runPhase1Migration({ dryRun });
      console.log(EJSON.stringify(summary, { relaxed: false }, 2));
      await mongoose.connection.close();
      process.exit(0);
    } catch (err) {
      console.error('Phase 1 migration failed:', err.message);
      try { await mongoose.connection.close(); } catch {}
      process.exit(1);
    }
  })();
}

module.exports = {
  SUBMISSION_UNIQUE_INDEX_NAME,
  LEGACY_SUBMISSION_INDEX_NAME,
  PROBLEM_SUBMISSION_INDEX_NAME,
  runPreflightChecks,
  runPhase1Migration,
  migrateUserHandles,
  cleanupCorruptedUserStats,
  migrateSubmissionsAndIndexes,
  restoreFromBackup,
};
