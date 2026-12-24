/**
 * Non-destructive Milestone 1 handle-history backfill and UserStats index migration.
 * Defaults to dry-run; pass --apply to execute writes after preflight & EJSON backup.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const config = require('../src/config');
const User = require('../src/models/User');
const UserStats = require('../src/models/UserStats');
const Submission = require('../src/models/Submission');
const defaultLogger = require('../src/utils/logger');

const { EJSON } = mongoose.mongo.BSON;

const LEGACY_USERSTATS_UNIQUE_INDEX = 'userId_1_platform_1_contestId_1';
const NEW_USERSTATS_UNIQUE_INDEX = 'userId_1_platform_1_handle_1_contestId_1';
const NEW_USERSTATS_INDEX_KEYS = { userId: 1, platform: 1, handle: 1, contestId: 1 };

function writeBackupFile(backupDir, name, records) {
  if (!records || records.length === 0) return null;
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupDir, `${name}-${timestamp}.ejson.json`);
  fs.writeFileSync(filePath, EJSON.stringify(records, { relaxed: true }, 2), 'utf8');
  return filePath;
}

async function restoreFromBackup(filePath, TargetModel) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const docs = EJSON.parse(raw, { relaxed: true });
  if (!Array.isArray(docs) || docs.length === 0) {
    return { restored: 0, totalInBackup: 0 };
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

function resolveUserPlatformAttribution(userDoc, UserModel) {
  const result = {};
  const ph = userDoc?.platformHandles || {};
  const legacy = userDoc?.handles || {};
  const resolved = UserModel.resolveHandles(userDoc);

  for (const platform of ['codeforces', 'leetcode', 'codechef']) {
    const canon = typeof ph[platform] === 'string' ? ph[platform].trim().toLowerCase() : '';
    const leg = typeof legacy[platform] === 'string' ? legacy[platform].trim().toLowerCase() : '';
    const active = typeof resolved[platform] === 'string' ? resolved[platform].trim().toLowerCase() : '';

    // Divergent legacy vs platformHandles means handle changed prior to Milestone 1 -> ambiguous
    const divergent = Boolean(canon && leg && canon !== leg);
    if (!active || divergent) {
      result[platform] = {
        handle: '',
        ambiguous: true,
        reason: divergent ? 'divergent-legacy-handles' : 'no-active-handle',
      };
    } else {
      result[platform] = {
        handle: active,
        ambiguous: false,
        reason: null,
      };
    }
  }

  return result;
}

async function runPreflightChecks({ models = { User, UserStats, Submission }, logger = defaultLogger } = {}) {
  const existingIndexes = await models.UserStats.collection.indexes();
  const hasNewIndexBefore = existingIndexes.some((i) => i.name === NEW_USERSTATS_UNIQUE_INDEX);
  const hasLegacyIndexBefore = existingIndexes.some((i) => i.name === LEGACY_USERSTATS_UNIQUE_INDEX);

  const users = await models.User.find({})
    .select('_id handles platformHandles')
    .lean();

  const attributionMap = new Map();
  for (const u of users) {
    attributionMap.set(String(u._id), resolveUserPlatformAttribution(u, models.User));
  }

  const allStats = await models.UserStats.find({}).lean();
  const projectedGroups = new Map();

  let untaggedStatsCount = 0;
  let backfillCandidateCount = 0;
  let ambiguousStatsCount = 0;

  for (const stat of allStats) {
    const existingHandle = typeof stat.handle === 'string' ? stat.handle.trim().toLowerCase() : '';
    const existingSource = typeof stat.attributionSource === 'string' ? stat.attributionSource : '';
    const plat = String(stat.platform || '').toLowerCase();
    const uid = String(stat.userId);
    const cid = String(stat.contestId);

    let projectedHandle = existingHandle;
    if (!existingHandle) {
      untaggedStatsCount += 1;
      if (existingSource === 'ambiguous-legacy') {
        projectedHandle = '';
      } else {
        const attr = attributionMap.get(uid)?.[plat];
        if (attr && !attr.ambiguous && attr.handle) {
          projectedHandle = attr.handle;
          backfillCandidateCount += 1;
        } else {
          projectedHandle = '';
          ambiguousStatsCount += 1;
        }
      }
    }

    const groupKey = `${uid}|${plat}|${projectedHandle}|${cid}`;
    if (!projectedGroups.has(groupKey)) {
      projectedGroups.set(groupKey, {
        userId: uid,
        platform: plat,
        projectedHandle,
        contestId: cid,
        documentIds: [],
      });
    }
    projectedGroups.get(groupKey).documentIds.push(String(stat._id));
  }

  const projectedCollisions = [];
  for (const group of projectedGroups.values()) {
    if (group.documentIds.length > 1) {
      projectedCollisions.push(group);
    }
  }

  if (projectedCollisions.length > 0) {
    const summaryDetails = projectedCollisions
      .map(
        (c) =>
          `(${c.userId}, ${c.platform}, handle="${c.projectedHandle}", ${c.contestId}) ids=[${c.documentIds.join(', ')}]`
      )
      .join('; ');
    const err = new Error(
      `Preflight failed: ${projectedCollisions.length} projected post-backfill collision(s) detected on (userId, platform, handle, contestId): ${summaryDetails}`
    );
    err.collisions = projectedCollisions;
    throw err;
  }

  logger.info('Milestone 1 handle-history preflight passed', {
    hasNewIndexBefore,
    hasLegacyIndexBefore,
    totalStats: allStats.length,
    untaggedStatsCount,
    backfillCandidateCount,
    ambiguousStatsCount,
  });

  return {
    hasNewIndexBefore,
    hasLegacyIndexBefore,
    totalStats: allStats.length,
    untaggedStatsCount,
    backfillCandidateCount,
    ambiguousStatsCount,
    projectedCollisions,
    attributionMap,
    allStats,
  };
}

async function runMilestone1HandleMigration({
  dryRun = true,
  backupDir = path.resolve(__dirname, '../backups'),
  models = { User, UserStats, Submission },
  logger = defaultLogger,
} = {}) {
  // All read-only preflight & projected-collision checks execute BEFORE any backups or writes
  const preflight = await runPreflightChecks({ models, logger });
  const { attributionMap, allStats } = preflight;

  const statsOps = [];
  const statsToBackup = [];
  let statsBackfillCandidates = 0;
  let statsAmbiguousCandidates = 0;

  for (const stat of allStats) {
    const existingHandle = typeof stat.handle === 'string' ? stat.handle.trim().toLowerCase() : '';
    const existingSource = typeof stat.attributionSource === 'string' ? stat.attributionSource : '';
    if (existingHandle) continue;

    const attr = attributionMap.get(String(stat.userId))?.[String(stat.platform || '').toLowerCase()];
    if (attr && !attr.ambiguous && attr.handle) {
      statsToBackup.push(stat);
      statsBackfillCandidates += 1;
      statsOps.push({
        updateOne: {
          filter: { _id: stat._id },
          update: {
            $set: {
              handle: attr.handle,
              attributionSource: 'legacy-backfill',
            },
          },
        },
      });
    } else if (existingSource !== 'ambiguous-legacy') {
      statsToBackup.push(stat);
      statsAmbiguousCandidates += 1;
      statsOps.push({
        updateOne: {
          filter: { _id: stat._id },
          update: {
            $set: {
              handle: '',
              attributionSource: 'ambiguous-legacy',
            },
          },
        },
      });
    }
  }

  const untaggedExternalSubs = await models.Submission.find({
    externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
    $or: [{ handle: { $exists: false } }, { handle: '' }, { handle: null }],
  }).lean();

  const subOps = [];
  const subsToBackup = [];
  let subBackfillCandidates = 0;
  let subAmbiguousCandidates = 0;

  for (const sub of untaggedExternalSubs) {
    const existingSource = typeof sub.attributionSource === 'string' ? sub.attributionSource : '';
    const attr = attributionMap.get(String(sub.userId))?.codeforces;
    if (attr && !attr.ambiguous && attr.handle) {
      subsToBackup.push(sub);
      subBackfillCandidates += 1;
      subOps.push({
        updateOne: {
          filter: { _id: sub._id },
          update: {
            $set: {
              handle: attr.handle,
              platform: 'codeforces',
              attributionSource: 'legacy-backfill',
            },
          },
        },
      });
    } else if (existingSource !== 'ambiguous-legacy') {
      subsToBackup.push(sub);
      subAmbiguousCandidates += 1;
      subOps.push({
        updateOne: {
          filter: { _id: sub._id },
          update: {
            $set: {
              handle: '',
              platform: 'codeforces',
              attributionSource: 'ambiguous-legacy',
            },
          },
        },
      });
    }
  }

  let statsBackupFile = null;
  let submissionsBackupFile = null;
  let statsModified = 0;
  let subsModified = 0;
  let legacyIndexDropped = false;
  let newIndexVerified = false;

  if (!dryRun) {
    statsBackupFile = writeBackupFile(backupDir, 'userstats-handle-backfill', statsToBackup);
    submissionsBackupFile = writeBackupFile(backupDir, 'submissions-handle-backfill', subsToBackup);

    if (statsOps.length > 0) {
      const res = await models.UserStats.bulkWrite(statsOps, { ordered: false });
      statsModified = res.modifiedCount || 0;
    }

    if (subOps.length > 0) {
      const res = await models.Submission.bulkWrite(subOps, { ordered: false });
      subsModified = res.modifiedCount || 0;
    }

    // Create and verify new handle-scoped unique index BEFORE dropping legacy index
    await models.UserStats.collection.createIndex(NEW_USERSTATS_INDEX_KEYS, {
      name: NEW_USERSTATS_UNIQUE_INDEX,
      unique: true,
    });

    const refreshedIndexes = await models.UserStats.collection.indexes();
    newIndexVerified = refreshedIndexes.some((i) => i.name === NEW_USERSTATS_UNIQUE_INDEX && i.unique);
    if (!newIndexVerified) {
      throw new Error(`New unique index ${NEW_USERSTATS_UNIQUE_INDEX} failed verification`);
    }

    if (refreshedIndexes.some((i) => i.name === LEGACY_USERSTATS_UNIQUE_INDEX)) {
      await models.UserStats.collection.dropIndex(LEGACY_USERSTATS_UNIQUE_INDEX);
      legacyIndexDropped = true;
    }
  }

  return {
    dryRun,
    preflight: {
      hasNewIndexBefore: preflight.hasNewIndexBefore,
      hasLegacyIndexBefore: preflight.hasLegacyIndexBefore,
      totalStats: preflight.totalStats,
      untaggedStatsCount: preflight.untaggedStatsCount,
      backfillCandidateCount: preflight.backfillCandidateCount,
      ambiguousStatsCount: preflight.ambiguousStatsCount,
      projectedCollisions: preflight.projectedCollisions.length,
    },
    userStats: {
      candidates: statsOps.length,
      backfillCandidates: statsBackfillCandidates,
      ambiguousCandidates: statsAmbiguousCandidates,
      modified: statsModified,
      backupFile: statsBackupFile,
    },
    submissions: {
      candidates: subOps.length,
      backfillCandidates: subBackfillCandidates,
      ambiguousCandidates: subAmbiguousCandidates,
      modified: subsModified,
      backupFile: submissionsBackupFile,
    },
    indexMigration: {
      newIndexVerified,
      legacyIndexDropped,
    },
  };
}

if (require.main === module) {
  const apply = process.argv.slice(2).includes('--apply');
  (async () => {
    try {
      await mongoose.connect(config.mongodbUri, {
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 45000,
        autoIndex: false,
      });
      const summary = await runMilestone1HandleMigration({ dryRun: !apply });
      console.log(EJSON.stringify(summary, { relaxed: false }, 2));
      await mongoose.connection.close();
      process.exit(0);
    } catch (err) {
      console.error('Milestone 1 handle migration failed:', err.message);
      try { await mongoose.connection.close(); } catch {}
      process.exit(1);
    }
  })();
}

module.exports = {
  LEGACY_USERSTATS_UNIQUE_INDEX,
  NEW_USERSTATS_UNIQUE_INDEX,
  resolveUserPlatformAttribution,
  runPreflightChecks,
  runMilestone1HandleMigration,
  restoreFromBackup,
};
