const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const User = require('../../src/models/User');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const Submission = require('../../src/models/Submission');
const UserStats = require('../../src/models/UserStats');
const upsolvingService = require('../../src/services/upsolving.service');
const {
  SUBMISSION_UNIQUE_INDEX_NAME,
  LEGACY_SUBMISSION_INDEX_NAME,
  PROBLEM_SUBMISSION_INDEX_NAME,
  runPhase1Migration,
  restoreFromBackup,
} = require('../../scripts/migrate-phase1');

let MongoMemoryServer = null;
try {
  ({ MongoMemoryServer } = require('mongodb-memory-server'));
} catch {
  MongoMemoryServer = null;
}

const TEST_URI = process.env.TEST_MONGODB_URI;

function assertSafeTestUri(uri) {
  if (!uri || typeof uri !== 'string') {
    throw new Error('TEST_MONGODB_URI is required for MongoDB integration tests.');
  }
  if (uri.startsWith('mongodb+srv://') || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(uri)) {
    throw new Error(`Refusing to run integration tests against non-local MongoDB URI: ${uri}`);
  }
  if (process.env.MONGODB_URI && uri.trim() === process.env.MONGODB_URI.trim()) {
    throw new Error('Refusing to run integration tests against MONGODB_URI.');
  }
}

const canRunMongoTests = Boolean(TEST_URI || (MongoMemoryServer && process.env.ENABLE_MONGOMS === '1'));
const describeMongo = canRunMongoTests ? describe : describe.skip;

describeMongo('Phase 1 MongoDB-Backed Integration Tests', () => {
  let mongoServer;
  let tempBackupDir;

  beforeAll(async () => {
    let uri = TEST_URI;
    if (uri) {
      assertSafeTestUri(uri);
    } else if (MongoMemoryServer) {
      mongoServer = await MongoMemoryServer.create();
      uri = mongoServer.getUri();
    }
    await mongoose.connect(uri);
    await Promise.all([
      User.init(),
      Contest.init(),
      Problem.init(),
      Submission.init(),
      UserStats.init(),
    ]);
  }, 120000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  beforeEach(async () => {
    tempBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cca-mongo-mig-'));
    await Promise.all([
      User.deleteMany({}),
      Contest.deleteMany({}),
      Problem.deleteMany({}),
      Submission.deleteMany({}),
      UserStats.deleteMany({}),
    ]);
  });

  afterEach(() => {
    fs.rmSync(tempBackupDir, { recursive: true, force: true });
  });

  it('enforces Submission partial unique index per userId while allowing shared handles and empty/manual docs', async () => {
    const userA = new mongoose.Types.ObjectId();
    const userB = new mongoose.Types.ObjectId();
    const contestId = new mongoose.Types.ObjectId();

    // Two different users can sync the exact same Codeforces externalSubmissionId
    await Submission.create({
      userId: userA,
      contestId,
      problemId: 'A',
      externalSubmissionId: '999001',
      verdict: 'OK',
      isDuringContest: true,
    });

    await Submission.create({
      userId: userB,
      contestId,
      problemId: 'A',
      externalSubmissionId: '999001',
      verdict: 'OK',
      isDuringContest: true,
    });

    // Same user + same externalSubmissionId + same contestId MUST throw E11000
    await expect(
      Submission.create({
        userId: userA,
        contestId,
        problemId: 'A',
        externalSubmissionId: '999001',
        verdict: 'OK',
        isDuringContest: true,
      })
    ).rejects.toMatchObject({ code: 11000 });

    // Multiple manual docs without externalSubmissionId and empty-string externalSubmissionId do NOT collide
    await Submission.create({ userId: userA, contestId, problemId: 'B', verdict: 'OK' });
    await Submission.create({ userId: userA, contestId, problemId: 'C', verdict: 'MANUAL_UNSOLVED' });
    await Submission.create({ userId: userA, contestId, problemId: 'D', externalSubmissionId: '', verdict: 'OK' });
    await Submission.create({ userId: userA, contestId, problemId: 'E', externalSubmissionId: '', verdict: 'OK' });
  });

  it('UserStats.getStatsSummary sorts chronologically before $last and isolates platforms', async () => {
    const userId = new mongoose.Types.ObjectId();

    // Insert intentionally OUT OF CHRONOLOGICAL ORDER
    await UserStats.insertMany([
      {
        userId,
        platform: 'codeforces',
        contestId: '2050',
        contestName: 'Newest Contest',
        rank: 150,
        oldRating: 1650,
        newRating: 1820,
        ratingChange: 170,
        timestamp: new Date('2025-02-01T00:00:00Z'),
      },
      {
        userId,
        platform: 'codeforces',
        contestId: '1900',
        contestName: 'Oldest Contest',
        rank: 900,
        oldRating: 0,
        newRating: 1400,
        ratingChange: 0,
        timestamp: new Date('2024-01-01T00:00:00Z'),
      },
      {
        userId,
        platform: 'codeforces',
        contestId: '1980',
        contestName: 'Middle Contest (Inserted Last)',
        rank: 400,
        oldRating: 1400,
        newRating: 1650,
        ratingChange: 250,
        timestamp: new Date('2024-08-01T00:00:00Z'),
      },
      {
        userId,
        platform: 'leetcode',
        contestId: 'weekly-contest-400',
        contestName: 'Weekly Contest 400',
        rank: 200,
        oldRating: 1700,
        newRating: 2100,
        ratingChange: 400,
        timestamp: new Date('2025-03-01T00:00:00Z'),
      },
    ]);

    const cfSummary = await UserStats.getStatsSummary(userId.toString(), 'codeforces');
    expect(cfSummary).toMatchObject({
      totalContests: 3,
      currentRating: 1820,
      maxRating: 1820,
      bestRank: 150,
    });

    const lcSummary = await UserStats.getStatsSummary(userId.toString(), 'leetcode');
    expect(lcSummary).toMatchObject({
      totalContests: 1,
      currentRating: 2100,
      maxRating: 2100,
    });
  });

  it('migrates real MongoDB collections safely, preserves unrelated indexes, and round-trips EJSON backup/restore', async () => {
    const userId = new mongoose.Types.ObjectId();
    const contestId = new mongoose.Types.ObjectId();

    await User.create({
      email: 'mig@example.com',
      username: 'mig_user',
      password: 'Password123',
      handles: { codeforces: 'tourist', leetcode: 'lc_mig' },
      platformHandles: { codeforces: '', leetcode: '', codechef: '' },
    });

    // Mix of valid CF, edge CF, and dirty LC/CC stats
    await UserStats.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        platform: 'codeforces',
        contestId: '1900',
        rank: 100,
        newRating: 1700,
        timestamp: new Date('2025-01-01T00:00:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        platform: 'leetcode',
        contestId: 'undefined',
        rank: 200,
        newRating: 1800,
        timestamp: new Date('2025-01-02T00:00:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        platform: 'codechef',
        contestId: null,
        rank: 50,
        newRating: 1900,
        timestamp: new Date('2025-01-03T00:00:00Z'),
      },
    ]);

    // Simulate legacy submission state + custom production index + old unique index
    await Submission.collection.dropIndex(SUBMISSION_UNIQUE_INDEX_NAME);
    await Submission.collection.createIndex(
      { externalSubmissionId: 1, contestId: 1 },
      { name: LEGACY_SUBMISSION_INDEX_NAME, unique: true, partialFilterExpression: { externalSubmissionId: { $exists: true, $type: 'string' } } }
    );
    await Submission.collection.createIndex({ createdAt: -1 }, { name: 'custom_prod_idx_1' });

    await Submission.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'A',
        externalSubmissionId: '777001',
        verdict: 'OK',
        isDuringContest: true,
        timestamp: new Date('2025-01-01T10:10:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'B',
        status: 'solved',
        solvedDuringContest: false,
        solvedAt: new Date('2025-01-02T10:10:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'C',
        verdict: 'OK',
        externalSubmissionId: '',
        timestamp: new Date('2025-01-03T10:10:00Z'),
      },
      // Two legacy manual duplicates on problem D
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'D',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-04T10:00:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'D',
        verdict: 'MANUAL_UNSOLVED',
        isDuringContest: false,
        timestamp: new Date('2025-01-05T10:00:00Z'),
      },
    ]);

    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const indexesBeforeDry = (await Submission.collection.indexes()).map((i) => i.name).sort();
    const dryReport = await runPhase1Migration({
      dryRun: true,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(dryReport.userStats.corruptedFound).toBe(2);
    expect(dryReport.userStats.affectedRecords.map((r) => r.platform).sort()).toEqual(['codechef', 'leetcode']);

    // Verify dry-run mutated neither documents nor indexes
    const indexesAfterDry = (await Submission.collection.indexes()).map((i) => i.name).sort();
    expect(indexesAfterDry).toEqual(indexesBeforeDry);
    expect(await UserStats.countDocuments({})).toBe(3);
    expect(await Submission.countDocuments({})).toBe(5);

    const applyReport = await runPhase1Migration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(applyReport.users.modified).toBe(1);
    expect(applyReport.userStats.deleted).toBe(2);
    expect(applyReport.submissions.emptyIdsCleaned).toBe(1);
    expect(applyReport.submissions.createdNewIndex).toBe(true);
    expect(applyReport.submissions.verifiedNewIndex).toBe(true);
    expect(applyReport.submissions.droppedLegacyIndex).toBe(true);
    expect(applyReport.submissions.migrated).toBe(1);
    expect(applyReport.submissions.manualDuplicatesRemoved).toBe(1);

    // Check remaining UserStats & Submission indexes
    const remainingStats = await UserStats.find({}).lean();
    expect(remainingStats).toHaveLength(1);
    expect(remainingStats[0].platform).toBe('codeforces');

    const finalIndexes = (await Submission.collection.indexes()).map((i) => i.name);
    expect(finalIndexes).toContain(SUBMISSION_UNIQUE_INDEX_NAME);
    expect(finalIndexes).toContain('custom_prod_idx_1');
    expect(finalIndexes).not.toContain(LEGACY_SUBMISSION_INDEX_NAME);

    // Restore backed-up UserStats and verify BSON ObjectId and Date types are preserved
    const restoreRes = await restoreFromBackup(applyReport.userStats.backupFile, UserStats);
    expect(restoreRes.restored).toBe(2);
    const restoredLc = await UserStats.findOne({ platform: 'leetcode' }).lean();
    expect(restoredLc.userId).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(restoredLc.userId.equals(userId)).toBe(true);
    expect(restoredLc.timestamp).toBeInstanceOf(Date);

    // Verify duplicate-key failure aborts safely without dropping existing indexes
    await Submission.collection.dropIndex(SUBMISSION_UNIQUE_INDEX_NAME);
    await Submission.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'E',
        externalSubmissionId: '888001',
        verdict: 'OK',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'E',
        externalSubmissionId: '888001',
        verdict: 'OK',
      },
    ]);
    await expect(
      runPhase1Migration({ dryRun: false, backupDir: tempBackupDir, logger: quietLogger })
    ).rejects.toThrow(/duplicate/i);
    const indexesAfterAbort = (await Submission.collection.indexes()).map((i) => i.name);
    expect(indexesAfterAbort).toContain('custom_prod_idx_1');
    // Re-create schema index for subsequent tests
    await Submission.deleteMany({ externalSubmissionId: '888001' });
    await Submission.createIndexes();
  });

  it('maintains complete consistency between getUpsolveList and getUserUpsolveStats across all manual override scenarios', async () => {
    const userId = new mongoose.Types.ObjectId();
    const contest = await Contest.create({
      platform: 'codeforces',
      contestId: '2100',
      name: 'CF Integration Round',
      startTime: new Date('2025-01-01T10:00:00Z'),
      duration: 7200, // ends 12:00:00Z
    });

    await Problem.insertMany([
      { contestId: contest._id, problemId: 'A', name: 'Prob A', index: 'A', platform: 'codeforces' },
      { contestId: contest._id, problemId: 'B', name: 'Prob B', index: 'B', platform: 'codeforces' },
      { contestId: contest._id, problemId: 'C', name: 'Prob C', index: 'C', platform: 'codeforces' },
      { contestId: contest._id, problemId: 'D', name: 'Prob D', index: 'D', platform: 'codeforces' },
    ]);

    // Real external submissions:
    // A: solved during contest
    // B: 2 attempts post-contest (WA then AC)
    // C: unattempted externally, but seed 2 legacy duplicate manual docs
    // D: unattempted
    await Submission.insertMany([
      {
        userId,
        contestId: contest._id,
        problemId: 'A',
        externalSubmissionId: '1001',
        verdict: 'OK',
        isDuringContest: true,
        timestamp: new Date('2025-01-01T10:30:00Z'),
      },
      {
        userId,
        contestId: contest._id,
        problemId: 'B',
        externalSubmissionId: '1002',
        verdict: 'WRONG_ANSWER',
        isDuringContest: false,
        timestamp: new Date('2025-01-02T10:00:00Z'),
      },
      {
        userId,
        contestId: contest._id,
        problemId: 'B',
        externalSubmissionId: '1003',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-02T11:00:00Z'),
      },
      // Two legacy manual docs for C
      {
        userId,
        contestId: contest._id,
        problemId: 'C',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-03T10:00:00Z'),
      },
      {
        userId,
        contestId: contest._id,
        problemId: 'C',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-03T11:00:00Z'),
      },
    ]);

    // 1. During-contest AC (A) followed by manual Unsolved -> stays in solvedDuringContest!
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'A', 'unsolved', false);
    // 2. Post-contest AC (B) followed by manual Unsolved -> moves to unsolved, attempts stays 2!
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'B', 'unsolved', false);
    // 3. Multiple legacy manual docs on C -> toggle to Unsolved deduplicates to 1 manual doc, attempts=0!
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'C', 'unsolved', false);
    // 4. Repeated toggles on D: Unattempted -> Solved -> Unsolved -> Solved
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'D', 'solved', false);
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'D', 'unsolved', false);
    await upsolvingService.updateSolveStatus(userId.toString(), contest._id.toString(), 'D', 'solved', false);

    const list = await upsolvingService.getUpsolveList(userId.toString(), contest._id.toString());
    const stats = await upsolvingService.getUserUpsolveStats(userId.toString());

    expect(list.solvedDuringContest.map((p) => p.problemId)).toEqual(['A']);
    expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['D']);
    expect(list.unsolved.map((p) => p.problemId)).toEqual(['B', 'C']);
    expect(list.unattempted).toHaveLength(0);

    // Attempt counts reflect external submissions ONLY
    expect(list.solvedDuringContest.find((p) => p.problemId === 'A').attempts).toBe(1);
    expect(list.unsolved.find((p) => p.problemId === 'B').attempts).toBe(2);
    expect(list.unsolved.find((p) => p.problemId === 'C').attempts).toBe(0);
    expect(list.upsolvedAfter.find((p) => p.problemId === 'D').attempts).toBe(0);
    expect(list.totalAttempts).toBe(3);

    // Stats aggregation matches list counts identically
    expect(stats).toEqual({
      totalContests: 1,
      totalSolvedDuringContest: list.solvedDuringContest.length,
      totalUpsolved: list.upsolvedAfter.length,
      totalUnsolved: list.unsolved.length,
    });

    // External submissions remain 100% intact, and legacy duplicates on C were consolidated to 1
    const extDocs = await Submission.find({ userId, externalSubmissionId: { $exists: true } }).lean();
    expect(extDocs.map((d) => d.externalSubmissionId).sort()).toEqual(['1001', '1002', '1003']);
    const cManualDocs = await Submission.find({
      userId,
      contestId: contest._id,
      problemId: 'C',
      externalSubmissionId: { $exists: false },
    }).lean();
    expect(cManualDocs).toHaveLength(1);
  });

  it('aborts migration preflight before any writes when duplicate submission keys exist', async () => {
    const userId = new mongoose.Types.ObjectId();
    const contestId = new mongoose.Types.ObjectId();

    const user = await User.create({
      email: 'preflight@example.com',
      username: 'preflight_user',
      password: 'Password123',
      handles: { codeforces: 'tourist', leetcode: '' },
      platformHandles: { codeforces: '', leetcode: '', codechef: '' },
    });

    await UserStats.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId: user._id,
        platform: 'codeforces',
        contestId: '1900',
        rank: 50,
        newRating: 1700,
        timestamp: new Date('2025-01-01T00:00:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: user._id,
        platform: 'leetcode',
        contestId: 'undefined',
        rank: 100,
        newRating: 1800,
        timestamp: new Date('2025-01-02T00:00:00Z'),
      },
    ]);

    const existingIdx = await Submission.collection.indexes();
    if (existingIdx.some((i) => i.name === SUBMISSION_UNIQUE_INDEX_NAME)) {
      await Submission.collection.dropIndex(SUBMISSION_UNIQUE_INDEX_NAME);
    }
    await Submission.collection.createIndex({ createdAt: -1 }, { name: 'custom_prod_idx_1' });
    await Submission.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'A',
        externalSubmissionId: '900001',
        verdict: 'OK',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId,
        contestId,
        problemId: 'A',
        externalSubmissionId: '900001',
        verdict: 'OK',
      },
    ]);

    const indexesBefore = (await Submission.collection.indexes()).map((i) => i.name).sort();
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    await expect(
      runPhase1Migration({ dryRun: false, backupDir: tempBackupDir, logger: quietLogger })
    ).rejects.toThrow(/preflight failed.*duplicate/i);

    // Users, UserStats, Submissions, and indexes must ALL remain completely unchanged
    const freshUser = await User.findById(user._id).lean();
    expect(freshUser.platformHandles.codeforces).toBe('');
    expect(await UserStats.countDocuments({})).toBe(2);
    expect(await Submission.countDocuments({})).toBe(2);
    const indexesAfter = (await Submission.collection.indexes()).map((i) => i.name).sort();
    expect(indexesAfter).toEqual(indexesBefore);
    expect(fs.readdirSync(tempBackupDir)).toHaveLength(0);

    // Restore Submission schema index for clean state
    await Submission.deleteMany({});
    await Submission.createIndexes();
  });

  it('repairs legacy unique userId_1_contestId_1_problemId_1 index, preserves all docs, syncs WA+OK+manual & concurrent upserts cleanly', async () => {
    const userId = new mongoose.Types.ObjectId();
    const contest = await Contest.create({
      platform: 'codeforces',
      contestId: '2200',
      name: 'CF Legacy Problem Index Repair Round',
      startTime: new Date('2025-02-01T10:00:00Z'),
      duration: 7200,
    });
    const problem = await Problem.create({
      contestId: contest._id,
      problemId: 'A',
      name: 'Problem A',
      index: 'A',
      platform: 'codeforces',
    });

    // Seed pre-existing manual + external submission data before repairing legacy unique problem index
    await Submission.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      userId,
      contestId: contest._id,
      problemId: 'A',
      externalSubmissionId: '5001',
      verdict: 'WRONG_ANSWER',
      platform: 'codeforces',
      isDuringContest: true,
      timestamp: new Date('2025-02-01T10:15:00Z'),
    });

    // Simulate legacy MongoDB state: unique userId_1_contestId_1_problemId_1
    const idxBefore = await Submission.collection.indexes();
    if (idxBefore.some((i) => i.name === PROBLEM_SUBMISSION_INDEX_NAME)) {
      await Submission.collection.dropIndex(PROBLEM_SUBMISSION_INDEX_NAME);
    }
    await Submission.collection.createIndex(
      { userId: 1, contestId: 1, problemId: 1 },
      { name: PROBLEM_SUBMISSION_INDEX_NAME, unique: true }
    );

    // Dry-run detects unique problem index without touching DB
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const dryReport = await runPhase1Migration({
      dryRun: true,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(dryReport.preflight.hasUniqueProblemIndexBefore).toBe(true);
    const indexesAfterDry = await Submission.collection.indexes();
    expect(indexesAfterDry.find((i) => i.name === PROBLEM_SUBMISSION_INDEX_NAME).unique).toBe(true);
    expect(await Submission.countDocuments({ userId })).toBe(1);

    // Apply repairs unique -> non-unique cleanly and preserves existing docs
    const applyReport = await runPhase1Migration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(applyReport.submissions.droppedUniqueProblemIndex).toBe(true);
    expect(applyReport.submissions.recreatedNonUniqueProblemIndex).toBe(true);
    expect(applyReport.submissions.verifiedNonUniqueProblemIndex).toBe(true);

    const indexesAfterApply = await Submission.collection.indexes();
    expect(indexesAfterApply.find((i) => i.name === SUBMISSION_UNIQUE_INDEX_NAME).unique).toBe(true);
    const repairedProblemIdx = indexesAfterApply.find((i) => i.name === PROBLEM_SUBMISSION_INDEX_NAME);
    expect(repairedProblemIdx).toBeDefined();
    expect(repairedProblemIdx.unique).toBeFalsy();

    // Idempotent second run
    const secondApply = await runPhase1Migration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(secondApply.preflight.hasUniqueProblemIndexBefore).toBe(false);
    expect(secondApply.submissions.droppedUniqueProblemIndex).toBe(false);

    // Now persistSyncedSubmissions stores WA + OK + manual override for same problem, including concurrent identical upserts
    const syncPayload = {
      platform: 'codeforces',
      handle: 'cf_handle',
      submissions: [
        {
          submissionId: '5001',
          contestId: '2200',
          problem: { contestId: '2200', index: 'A', name: problem.name },
          verdict: 'WRONG_ANSWER',
          participantType: 'CONTESTANT',
          timestamp: '2025-02-01T10:15:00.000Z',
        },
        {
          submissionId: '5002',
          contestId: '2200',
          problem: { contestId: '2200', index: 'A', name: problem.name },
          verdict: 'OK',
          participantType: 'PRACTICE',
          timestamp: '2025-02-02T10:15:00.000Z',
        },
      ],
    };

    const [syncA, syncB] = await Promise.all([
      upsolvingService.persistSyncedSubmissions(userId, syncPayload),
      upsolvingService.persistSyncedSubmissions(userId, syncPayload),
    ]);
    expect(syncA.submissionsUpserted + syncB.submissionsUpserted).toBeGreaterThanOrEqual(1);

    // Add manual override on top of external WA + OK without losing external submissions
    await upsolvingService.updateSolveStatus(userId, contest._id, 'A', 'unsolved', false);
    let upsolveList = await upsolvingService.getUpsolveList(userId, contest._id, { activeHandle: 'cf_handle' });
    expect(upsolveList.unsolved.map((p) => p.problemId)).toEqual(['A']);
    expect(upsolveList.unsolved[0].attempts).toBe(2);

    // Toggle back to solved and verify attempts === 2 and all 3 docs (2 ext + 1 manual) preserved
    await upsolvingService.updateSolveStatus(userId, contest._id, 'A', 'solved', false);
    upsolveList = await upsolvingService.getUpsolveList(userId, contest._id, { activeHandle: 'cf_handle' });
    expect(upsolveList.upsolvedAfter.map((p) => p.problemId)).toEqual(['A']);
    expect(upsolveList.upsolvedAfter[0].attempts).toBe(2);

    const allDocs = await Submission.find({ userId, contestId: contest._id, problemId: 'A' }).lean();
    expect(allDocs).toHaveLength(3);
  });
});
