jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const fs = require('fs');
const path = require('path');
const os = require('os');
const mongoose = require('mongoose');
const request = require('supertest');
const createApp = require('../../src/app');
const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const Submission = require('../../src/models/Submission');
const dataSyncService = require('../../src/services/dataSync.service');
const upsolvingService = require('../../src/services/upsolving.service');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const {
  LEGACY_USERSTATS_UNIQUE_INDEX,
  NEW_USERSTATS_UNIQUE_INDEX,
  runMilestone1HandleMigration,
  restoreFromBackup,
} = require('../../scripts/migrate-milestone1-handles');

const TEST_MONGODB_URI = process.env.TEST_MONGODB_URI;
const describeMongo = TEST_MONGODB_URI ? describe : describe.skip;

describeMongo('Milestone 1 MongoDB-Backed Integration Tests (Handle Preservation & Password Invalidation)', () => {
  let tempBackupDir;
  let app;

  beforeAll(async () => {
    if (/mongodb\+srv|mongodb\.net/i.test(TEST_MONGODB_URI) && process.env.ALLOW_REMOTE_TEST_DB !== 'true') {
      throw new Error('Refusing to run integration tests against remote/production MongoDB Atlas URI.');
    }
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([
      User.init(),
      UserStats.init(),
      Contest.init(),
      Problem.init(),
      Submission.init(),
    ]);
    app = createApp({ trustProxy: 1 });
    tempBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cca-m1-backup-'));
  });

  afterAll(async () => {
    await resetAllRateLimiters();
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close();
    }
    if (tempBackupDir && fs.existsSync(tempBackupDir)) {
      fs.rmSync(tempBackupDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      UserStats.deleteMany({}),
      Contest.deleteMany({}),
      Problem.deleteMany({}),
      Submission.deleteMany({}),
    ]);
  });

  it('migrates legacy untagged UserStats & external Submissions cleanly, upgrades index safely, and preserves backups', async () => {
    const user = await User.create({
      email: 'mig_m1@example.com',
      username: 'mig_m1_user',
      password: 'Password123',
      isVerified: true,
      platformHandles: { codeforces: 'Legacy_CF', leetcode: '', codechef: '' },
      handles: { codeforces: 'Legacy_CF', leetcode: '' },
    });

    const contest = await Contest.create({
      platform: 'codeforces',
      contestId: '1900',
      name: 'Round 900',
      startTime: new Date('2025-01-01T10:00:00Z'),
      duration: 7200,
      phase: 'FINISHED',
    });

    // Simulate legacy pre-Milestone-1 index & untagged documents
    const idxs = await UserStats.collection.indexes();
    if (idxs.some((i) => i.name === NEW_USERSTATS_UNIQUE_INDEX)) {
      await UserStats.collection.dropIndex(NEW_USERSTATS_UNIQUE_INDEX);
    }
    await UserStats.collection.createIndex(
      { userId: 1, platform: 1, contestId: 1 },
      { name: LEGACY_USERSTATS_UNIQUE_INDEX, unique: true }
    );

    await UserStats.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      userId: user._id,
      platform: 'codeforces',
      contestId: '1900',
      contestName: 'Round 900',
      rank: 100,
      newRating: 1850,
      timestamp: new Date('2025-01-01T12:00:00Z'),
    });

    await Submission.collection.insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        userId: user._id,
        contestId: contest._id,
        problemId: 'A',
        externalSubmissionId: '777111',
        verdict: 'OK',
        isDuringContest: true,
        timestamp: new Date('2025-01-01T10:15:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: user._id,
        contestId: contest._id,
        problemId: 'B',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-02T10:00:00Z'),
      },
    ]);

    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const drySummary = await runMilestone1HandleMigration({
      dryRun: true,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(drySummary.userStats.candidates).toBe(1);
    expect(drySummary.submissions.candidates).toBe(1);

    const applySummary = await runMilestone1HandleMigration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(applySummary.userStats.modified).toBe(1);
    expect(applySummary.submissions.modified).toBe(1);
    expect(applySummary.indexMigration.newIndexVerified).toBe(true);
    expect(applySummary.indexMigration.legacyIndexDropped).toBe(true);

    const updatedStat = await UserStats.findOne({ userId: user._id }).lean();
    expect(updatedStat.handle).toBe('legacy_cf');
    expect(updatedStat.attributionSource).toBe('legacy-backfill');

    // Manual override must stay handle-agnostic (empty handle)
    const manualDoc = await Submission.findOne({ userId: user._id, problemId: 'B' }).lean();
    expect(manualDoc.handle || '').toBe('');

    // Rerun safety: second --apply pass performs zero extra mutations
    const rerunSummary = await runMilestone1HandleMigration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(rerunSummary.userStats.modified).toBe(0);
    expect(rerunSummary.submissions.modified).toBe(0);
    expect(rerunSummary.indexMigration.legacyIndexDropped).toBe(false);

    // Backup restore round-trip
    await UserStats.deleteMany({ userId: user._id });
    const restored = await restoreFromBackup(applySummary.userStats.backupFile, UserStats);
    expect(restored.restored).toBe(1);
  });

  it('aborts migration preflight before backups or writes when projected post-backfill collision exists and marks ambiguous records safely', async () => {
    const user = await User.create({
      email: 'coll@example.com',
      username: 'coll_user',
      password: 'Password123',
      isVerified: true,
      platformHandles: { codeforces: 'coll_cf', leetcode: '', codechef: '' },
      handles: { codeforces: 'coll_cf', leetcode: '' },
    });

    // Ensure new index doesn't block setup so untagged + tagged conflict can simulate pre-migration state
    const idxs = await UserStats.collection.indexes();
    if (idxs.some((i) => i.name === NEW_USERSTATS_UNIQUE_INDEX)) {
      await UserStats.collection.dropIndex(NEW_USERSTATS_UNIQUE_INDEX);
    }

    const id1 = new mongoose.Types.ObjectId();
    const id2 = new mongoose.Types.ObjectId();
    await UserStats.collection.insertMany([
      {
        _id: id1,
        userId: user._id,
        platform: 'codeforces',
        contestId: '1920',
        rank: 100,
        newRating: 1600,
        timestamp: new Date('2025-01-01T12:00:00Z'),
      },
      {
        _id: id2,
        userId: user._id,
        platform: 'codeforces',
        handle: 'coll_cf',
        attributionSource: 'verified-sync',
        contestId: '1920',
        rank: 100,
        newRating: 1600,
        timestamp: new Date('2025-01-01T12:00:00Z'),
      },
    ]);

    const collisionBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cca-m1-coll-'));
    const quietLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    try {
      await expect(
        runMilestone1HandleMigration({
          dryRun: false,
          backupDir: collisionBackupDir,
          logger: quietLogger,
        })
      ).rejects.toThrow(/projected post-backfill collision/i);

      // Zero backup files created, zero docs mutated, zero index changes
      expect(fs.readdirSync(collisionBackupDir)).toHaveLength(0);
      const untaggedAfter = await UserStats.findById(id1).lean();
      expect(untaggedAfter.handle || '').toBe('');
    } finally {
      fs.rmSync(collisionBackupDir, { recursive: true, force: true });
      await UserStats.collection.createIndex(
        { userId: 1, platform: 1, handle: 1, contestId: 1 },
        { name: NEW_USERSTATS_UNIQUE_INDEX, unique: true }
      ).catch(() => {});
    }

    // Also test ambiguous divergent legacy handles are NOT falsely attributed to current handle
    await UserStats.deleteMany({});
    const ambUser = await User.create({
      email: 'amb@example.com',
      username: 'amb_user',
      password: 'Password123',
      isVerified: true,
      platformHandles: { codeforces: 'new_cf', leetcode: '', codechef: '' },
      handles: { codeforces: 'old_cf', leetcode: '' },
    });
    const ambStatId = new mongoose.Types.ObjectId();
    await UserStats.collection.insertOne({
      _id: ambStatId,
      userId: ambUser._id,
      platform: 'codeforces',
      contestId: '1930',
      rank: 200,
      newRating: 1700,
      timestamp: new Date('2025-01-03T12:00:00Z'),
    });

    const ambResult = await runMilestone1HandleMigration({
      dryRun: false,
      backupDir: tempBackupDir,
      logger: quietLogger,
    });
    expect(ambResult.userStats.ambiguousCandidates).toBe(1);
    const preservedAmb = await UserStats.findById(ambStatId).lean();
    expect(preservedAmb.handle).toBe('');
    expect(preservedAmb.attributionSource).toBe('ambiguous-legacy');
    // Ambiguous record preserved in DB without leaking onto active handle queries
    expect(await UserStats.getRatingHistory(ambUser._id, 'codeforces', 'new_cf')).toHaveLength(0);
  });

  it('preserves historical stats & manual upsolve overrides on handle change (even across same contestId) without polluting leaderboard', async () => {
    const user = await User.create({
      email: 'switch@example.com',
      username: 'switch_user',
      password: 'Password123',
      isVerified: true,
      platformHandles: { codeforces: 'handle_high', leetcode: '', codechef: '' },
      handles: { codeforces: 'handle_high', leetcode: '' },
    });

    const contest = await Contest.create({
      platform: 'codeforces',
      contestId: '1950',
      name: 'Round 950',
      startTime: new Date('2025-02-01T10:00:00Z'),
      duration: 7200,
      phase: 'FINISHED',
    });
    await Problem.create({
      contestId: contest._id,
      problemId: 'A',
      name: 'Problem A',
      index: 'A',
      platform: 'codeforces',
    });
    await Problem.create({
      contestId: contest._id,
      problemId: 'B',
      name: 'Problem B',
      index: 'B',
      platform: 'codeforces',
    });

    await dataSyncService.persistPlatformStats(user._id, {
      platform: 'codeforces',
      handle: 'handle_high',
      status: 'success',
      contests: [{ contestId: '1950', contestName: 'Round 950', rank: 10, newRating: 2500, timestamp: '2025-02-01T12:00:00Z' }],
    });

    await upsolvingService.persistExternalSubmissions(
      user._id,
      [{ internalContestId: contest._id, submissionId: '888111', problem: { index: 'A' }, verdict: 'OK', participantType: 'CONTESTANT', timestamp: '2025-02-01T10:15:00Z' }],
      'handle_high'
    );
    await upsolvingService.updateSolveStatus(user._id, contest._id, 'B', 'solved', false);

    // Switch handle to handle_low (who also played contest 1950 with rating 1400)
    await dataSyncService.preserveHandleHistory(user._id, { codeforces: 'handle_high' }, { codeforces: 'handle_low' });
    await User.findByIdAndUpdate(user._id, {
      $set: { 'platformHandles.codeforces': 'handle_low', 'handles.codeforces': 'handle_low' },
    });

    await dataSyncService.persistPlatformStats(user._id, {
      platform: 'codeforces',
      handle: 'handle_low',
      status: 'success',
      contests: [{ contestId: '1950', contestName: 'Round 950', rank: 5000, newRating: 1400, timestamp: '2025-02-01T12:00:00Z' }],
    });

    // Both records coexist non-destructively in MongoDB!
    const allStatsCount = await UserStats.countDocuments({ userId: user._id });
    expect(allStatsCount).toBe(2);

    // Active handle stats and leaderboard reflect ONLY handle_low (1400, not 2500)
    const activeSummary = await UserStats.getStatsSummary(user._id.toString(), 'codeforces', 'handle_low');
    expect(activeSummary.currentRating).toBe(1400);

    const lb = await UserStats.getLeaderboard('codeforces', 10);
    expect(lb).toHaveLength(1);
    expect(lb[0]).toMatchObject({ username: 'switch_user', handle: 'handle_low', latestRating: 1400 });

    // Manual upsolve override for Problem B remains solved even after switching away from handle_high
    const upsolveStats = await upsolvingService.getUserUpsolveStats(user._id.toString(), { activeHandle: 'handle_low' });
    expect(upsolveStats.totalUpsolved).toBe(1);
    expect(upsolveStats.totalSolvedDuringContest).toBe(0);

    // Manual override for Problem B remains visible in getUpsolveList even when new handle did NOT participate
    const upsolveListAfterSwitch = await upsolvingService.getUpsolveList(user._id.toString(), contest._id.toString(), { activeHandle: 'handle_low' });
    expect(upsolveListAfterSwitch.participated).toBe(true);
    expect(upsolveListAfterSwitch.participatedDuringContest).toBe(false);
    expect(upsolveListAfterSwitch.solvedDuringContest).toEqual([]);
    expect(upsolveListAfterSwitch.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']);

    // Categorized contests attendance reflects ONLY active handle (handle_low attended 1950; clear hides 1950; retired contest not shown)
    const retiredContest = await Contest.create({
      platform: 'codeforces',
      contestId: '1888',
      name: 'Retired Round 888',
      startTime: new Date('2024-12-01T10:00:00Z'),
      duration: 7200,
      phase: 'FINISHED',
    });
    await dataSyncService.persistPlatformStats(user._id, {
      platform: 'codeforces',
      handle: 'handle_high',
      status: 'success',
      contests: [{ contestId: '1888', contestName: 'Retired Round 888', rank: 15, newRating: 2450, timestamp: '2024-12-01T12:00:00Z' }],
    });

    const tokenSwitch = generateAuthTokens(user).accessToken;
    const catRes = await request(app)
      .get('/api/contests/categorized?platform=codeforces')
      .set('Authorization', `Bearer ${tokenSwitch}`);
    expect(catRes.status).toBe(200);
    const pastById = Object.fromEntries(catRes.body.data.past.contests.map((c) => [c.contestId, c]));
    expect(pastById['1950'].attended).toBe(true);
    expect(pastById['1888'].attended).toBe(false);

    // Clear user handle -> both leaderboard and categorized attendance exclude cleared user, while preserving DB records
    await dataSyncService.preserveHandleHistory(user._id, { codeforces: 'handle_low' }, { codeforces: '' });
    await User.findByIdAndUpdate(user._id, {
      $set: { 'platformHandles.codeforces': '', 'handles.codeforces': '' },
    });
    await cacheMiddleware.clearUserCache(user._id.toString());

    expect(await UserStats.countDocuments({ userId: user._id })).toBe(3); // preserved!
    expect(await UserStats.getLeaderboard('codeforces', 10)).toEqual([]);

    const clearedCatRes = await request(app)
      .get('/api/contests/categorized?platform=codeforces')
      .set('Authorization', `Bearer ${tokenSwitch}`);
    expect(clearedCatRes.status).toBe(200);
    expect(clearedCatRes.body.data.past.contests.every((c) => c.attended === false)).toBe(true);
  });

  it('real User password change invalidates prior JWTs via /api/auth/me and /api/auth/change-password', async () => {
    const user = await User.create({
      email: 'pw_m1@example.com',
      username: 'pw_m1_user',
      password: 'Password123',
      isVerified: true,
      platformHandles: { codeforces: 'pw_cf' },
      handles: { codeforces: 'pw_cf' },
    });

    const tokenOld = generateAuthTokens(user).accessToken;

    const okBefore = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tokenOld}`);
    expect(okBefore.status).toBe(200);

    const cpRes = await request(app)
      .put('/api/auth/change-password')
      .set('Authorization', `Bearer ${tokenOld}`)
      .send({
        currentPassword: 'Password123',
        newPassword: 'UpdatedPassword123!',
        confirmNewPassword: 'UpdatedPassword123!',
      });
    expect(cpRes.status).toBe(200);

    const afterOld = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tokenOld}`);
    expect(afterOld.status).toBe(401);

    const afterNew = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${cpRes.body.data.tokens.accessToken}`);
    expect(afterNew.status).toBe(200);

    // optionalAuth treats pre-password-change JWT as anonymous without error
    await Contest.create({
      platform: 'codeforces',
      contestId: '1999',
      name: 'OptionalAuth Check',
      startTime: new Date('2025-01-01T10:00:00Z'),
      duration: 7200,
      phase: 'FINISHED',
    });
    await UserStats.create({
      userId: user._id,
      platform: 'codeforces',
      handle: 'pw_cf',
      contestId: '1999',
      rank: 10,
      newRating: 1900,
      timestamp: new Date('2025-01-01T12:00:00Z'),
    });

    const catAnon = await request(app)
      .get('/api/contests/categorized?platform=codeforces')
      .set('Authorization', `Bearer ${tokenOld}`);
    expect(catAnon.status).toBe(200);
    expect(catAnon.body.data.past.contests[0].attended).toBe(false);

    const catAuthed = await request(app)
      .get('/api/contests/categorized?platform=codeforces')
      .set('Authorization', `Bearer ${cpRes.body.data.tokens.accessToken}`);
    expect(catAuthed.status).toBe(200);
    expect(catAuthed.body.data.past.contests[0].attended).toBe(true);
  });
});
