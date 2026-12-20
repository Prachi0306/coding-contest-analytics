const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const {
  SUBMISSION_UNIQUE_INDEX_NAME,
  LEGACY_SUBMISSION_INDEX_NAME,
  runPhase1Migration,
  restoreFromBackup,
} = require('../../scripts/migrate-phase1');

const { EJSON } = mongoose.mongo.BSON;

describe('Phase 1 Migration Safety: Scope, Dry-Run Details, EJSON Backup/Restore, Index Guard & Idempotency', () => {
  let tempBackupDir;

  beforeEach(() => {
    tempBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cca-phase1-mig-'));
  });

  afterEach(() => {
    fs.rmSync(tempBackupDir, { recursive: true, force: true });
  });

  function createMockModels({
    failIndexVerification = false,
    withDuplicateExternalIds = false,
    withEmptyExternalId = true,
  } = {}) {
    const uid1 = new mongoose.Types.ObjectId();
    const uid2 = new mongoose.Types.ObjectId();
    const cid1 = new mongoose.Types.ObjectId();

    const users = [
      { _id: uid1, handles: { codeforces: 'tourist', leetcode: 'lc1' }, platformHandles: { codeforces: '', leetcode: '' } },
      { _id: uid2, handles: { codeforces: 'old_cf', leetcode: '' }, platformHandles: { codeforces: 'canonical_cf', leetcode: '' } },
    ];

    const userStats = [
      { _id: new mongoose.Types.ObjectId(), userId: uid1, platform: 'codeforces', contestId: '1900', newRating: 1600, timestamp: new Date('2025-01-01T00:00:00Z') },
      { _id: new mongoose.Types.ObjectId(), userId: uid1, platform: 'codeforces', contestId: '', newRating: 1500, timestamp: new Date('2025-01-02T00:00:00Z') },
      { _id: new mongoose.Types.ObjectId(), userId: uid1, platform: 'leetcode', contestId: 'undefined', newRating: 1700, timestamp: new Date('2025-01-03T00:00:00Z') },
      { _id: new mongoose.Types.ObjectId(), userId: uid1, platform: 'codechef', contestId: null, newRating: 1500, timestamp: new Date('2025-01-04T00:00:00Z') },
    ];

    const submissions = [
      { _id: new mongoose.Types.ObjectId(), userId: uid1, contestId: cid1, problemId: 'A', verdict: 'OK', isDuringContest: true, externalSubmissionId: '98765', timestamp: new Date('2025-01-01T00:00:00Z') },
      { _id: new mongoose.Types.ObjectId(), userId: uid1, contestId: cid1, problemId: 'B', status: 'solved', solvedDuringContest: false, solvedAt: new Date('2025-01-02T00:00:00Z') },
    ];

    if (withEmptyExternalId) {
      submissions.push({
        _id: new mongoose.Types.ObjectId(),
        userId: uid1,
        contestId: cid1,
        problemId: 'C',
        verdict: 'OK',
        externalSubmissionId: '',
        timestamp: new Date('2025-01-03T00:00:00Z'),
      });
    }

    let indexes = [
      { name: '_id_' },
      { name: LEGACY_SUBMISSION_INDEX_NAME, unique: true },
      { name: 'custom_prod_idx_1' },
    ];

    const makeFind = (arr, predicate) => {
      const matched = arr.filter(predicate);
      return {
        select: () => ({ lean: async () => matched }),
        lean: async () => matched,
      };
    };

    const UserModel = {
      find: () => makeFind(users, (u) => u.handles?.codeforces || u.handles?.leetcode),
      bulkWrite: jest.fn(async (ops) => {
        for (const op of ops) {
          const target = users.find((u) => u._id.equals(op.updateOne.filter._id));
          if (target) {
            for (const [k, v] of Object.entries(op.updateOne.update.$set)) {
              const [, subKey] = k.split('.');
              target.platformHandles[subKey] = v;
            }
          }
        }
        return { modifiedCount: ops.length };
      }),
    };

    const isCorruptedLcOrCc = (s) =>
      ['leetcode', 'codechef'].includes(s.platform) &&
      (s.contestId === undefined || s.contestId === null || ['undefined', 'null', ''].includes(s.contestId));

    const UserStatsModel = {
      find: () => makeFind(userStats, isCorruptedLcOrCc),
      deleteMany: jest.fn(async () => {
        const before = userStats.length;
        for (let i = userStats.length - 1; i >= 0; i--) {
          if (isCorruptedLcOrCc(userStats[i])) userStats.splice(i, 1);
        }
        return { deletedCount: before - userStats.length };
      }),
      bulkWrite: jest.fn(async (ops) => {
        for (const op of ops) {
          const replacement = op.replaceOne.replacement;
          const idx = userStats.findIndex((s) => s._id.equals(op.replaceOne.filter._id));
          if (idx >= 0) userStats[idx] = replacement;
          else userStats.push(replacement);
        }
        return { upsertedCount: ops.length, modifiedCount: 0 };
      }),
    };

    const isLegacySub = (s) =>
      s.status !== undefined || s.solvedDuringContest !== undefined || s.solvedAt !== undefined;

    const SubmissionModel = {
      collection: {
        indexes: jest.fn(async () => indexes),
        createIndex: jest.fn(async (_keys, opts) => {
          if (!failIndexVerification) {
            indexes.push({ name: opts.name, unique: true });
          }
        }),
        dropIndex: jest.fn(async (name) => {
          indexes = indexes.filter((i) => i.name !== name);
        }),
      },
      find: (filter) => {
        if (filter && filter.externalSubmissionId === '') {
          return makeFind(submissions, (s) => s.externalSubmissionId === '');
        }
        return makeFind(submissions, isLegacySub);
      },
      updateMany: jest.fn(async (filter, update) => {
        let count = 0;
        for (const s of submissions) {
          if (filter.externalSubmissionId === '' && s.externalSubmissionId === '') {
            if (update.$unset && 'externalSubmissionId' in update.$unset) {
              delete s.externalSubmissionId;
            }
            count++;
          }
        }
        return { modifiedCount: count };
      }),
      aggregate: jest.fn(async (pipeline) => {
        if (pipeline[0]?.$match?.externalSubmissionId && withDuplicateExternalIds) {
          return [{ _id: { userId: uid1, externalSubmissionId: 'dup', contestId: cid1 }, count: 2, ids: ['1', '2'] }];
        }
        return [];
      }),
      bulkWrite: jest.fn(async (ops) => {
        for (const op of ops) {
          const target = submissions.find((s) => s._id.equals(op.updateOne.filter._id));
          if (target) {
            Object.assign(target, op.updateOne.update.$set);
            for (const k of Object.keys(op.updateOne.update.$unset || {})) {
              delete target[k];
            }
          }
        }
        return { modifiedCount: ops.length };
      }),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };

    return { users, userStats, submissions, indexes: () => indexes, UserModel, UserStatsModel, SubmissionModel };
  }

  it('dry-run restricts UserStats cleanup to leetcode/codechef, protects Codeforces, and lists affected records', async () => {
    const mock = createMockModels();
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const report = await runPhase1Migration({
      dryRun: true,
      backupDir: tempBackupDir,
      models: { User: mock.UserModel, UserStats: mock.UserStatsModel, Submission: mock.SubmissionModel },
      logger: quietLogger,
    });

    expect(report.userStats.corruptedFound).toBe(2);
    expect(report.userStats.affectedRecords.map((r) => r.platform)).toEqual(['leetcode', 'codechef']);
    expect(report.userStats.affectedRecords.every((r) => r._id && r.userId && 'contestId' in r)).toBe(true);
    expect(report.submissions.emptyExternalIdFound).toBe(1);
    expect(report.submissions.affectedLegacySubmissions).toHaveLength(1);
    expect(mock.userStats).toHaveLength(4);
  });

  it('apply mode creates EJSON backups preserving ObjectId & Date, never drops unrelated indexes, and restores cleanly', async () => {
    const mock = createMockModels();
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const firstRun = await runPhase1Migration({
      dryRun: false,
      backupDir: tempBackupDir,
      models: { User: mock.UserModel, UserStats: mock.UserStatsModel, Submission: mock.SubmissionModel },
      logger: quietLogger,
    });

    // Both Codeforces records (including blank contestId edge case) remain untouched!
    expect(mock.userStats.map((s) => s.platform)).toEqual(['codeforces', 'codeforces']);
    expect(firstRun.userStats.deleted).toBe(2);

    // Check EJSON backup preserves BSON types
    const rawBackup = fs.readFileSync(firstRun.userStats.backupFile, 'utf8');
    const parsedDocs = EJSON.parse(rawBackup, { relaxed: true });
    expect(parsedDocs[0]._id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(parsedDocs[0].timestamp).toBeInstanceOf(Date);

    // Test restoreFromBackup helper restores exact records
    const restoreRes = await restoreFromBackup(firstRun.userStats.backupFile, mock.UserStatsModel);
    expect(restoreRes.restored).toBe(2);
    expect(mock.userStats).toHaveLength(4);

    // Empty externalSubmissionId cleaned before index creation, new index created before old dropped, custom_prod_idx_1 intact
    expect(firstRun.submissions.emptyIdsCleaned).toBe(1);
    expect(firstRun.submissions.createdNewIndex).toBe(true);
    expect(firstRun.submissions.verifiedNewIndex).toBe(true);
    expect(firstRun.submissions.droppedLegacyIndex).toBe(true);
    expect(mock.indexes().map((i) => i.name)).toContain(SUBMISSION_UNIQUE_INDEX_NAME);
    expect(mock.indexes().map((i) => i.name)).toContain('custom_prod_idx_1');
    expect(mock.indexes().map((i) => i.name)).not.toContain(LEGACY_SUBMISSION_INDEX_NAME);

    // Idempotent second run (first clean restored LC/CC docs out of mock or test submission idempotency)
    await mock.UserStatsModel.deleteMany();
    const secondRun = await runPhase1Migration({
      dryRun: false,
      backupDir: tempBackupDir,
      models: { User: mock.UserModel, UserStats: mock.UserStatsModel, Submission: mock.SubmissionModel },
      logger: quietLogger,
    });
    expect(secondRun.users.toUpdate).toBe(0);
    expect(secondRun.submissions.createdNewIndex).toBe(false);
    expect(secondRun.submissions.droppedLegacyIndex).toBe(false);
    expect(secondRun.submissions.legacyFound).toBe(0);
  });

  it('aborts cleanly before dropping legacy index if duplicates exist or new index verification fails', async () => {
    const dupMock = createMockModels({ withDuplicateExternalIds: true });
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    await expect(
      runPhase1Migration({
        dryRun: false,
        backupDir: tempBackupDir,
        models: { User: dupMock.UserModel, UserStats: dupMock.UserStatsModel, Submission: dupMock.SubmissionModel },
        logger: quietLogger,
      })
    ).rejects.toThrow(/duplicate/i);
    // Preflight must abort BEFORE any mutations to users, userStats, or submissions
    expect(dupMock.UserModel.bulkWrite).not.toHaveBeenCalled();
    expect(dupMock.UserStatsModel.deleteMany).not.toHaveBeenCalled();
    expect(dupMock.SubmissionModel.collection.dropIndex).not.toHaveBeenCalled();
    expect(dupMock.SubmissionModel.bulkWrite).not.toHaveBeenCalled();

    const failVerifyMock = createMockModels({ failIndexVerification: true });
    await expect(
      runPhase1Migration({
        dryRun: false,
        backupDir: tempBackupDir,
        models: { User: failVerifyMock.UserModel, UserStats: failVerifyMock.UserStatsModel, Submission: failVerifyMock.SubmissionModel },
        logger: quietLogger,
      })
    ).rejects.toThrow(/Verification failed/i);
    expect(failVerifyMock.SubmissionModel.collection.dropIndex).not.toHaveBeenCalled();
    expect(failVerifyMock.indexes().map((i) => i.name)).toContain(LEGACY_SUBMISSION_INDEX_NAME);
  });
});
