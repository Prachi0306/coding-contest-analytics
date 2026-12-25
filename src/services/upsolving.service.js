const Problem = require('../models/Problem');
const Submission = require('../models/Submission');
const Contest = require('../models/Contest');
const User = require('../models/User');
const codeforcesService = require('./platforms/codeforces.service');
const codechefService = require('./platforms/codechef.service');
const leetcodeService = require('./platforms/leetcode.service');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const mongoose = require('mongoose');

class UpsolvingService {
  constructor() {
    this._manualOverrideLocks = new Map();
  }

  async _withManualOverrideLock(key, task) {
    const prev = this._manualOverrideLocks.get(key) || Promise.resolve();
    let releaseCurrent;
    const current = new Promise((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this._manualOverrideLocks.set(key, tail);

    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this._manualOverrideLocks.get(key) === tail) {
        this._manualOverrideLocks.delete(key);
      }
    }
  }

  async _resolveActiveCodeforcesHandle(userId, explicitHandle) {
    if (explicitHandle !== undefined) {
      return typeof explicitHandle === 'string' ? explicitHandle.trim().toLowerCase() : '';
    }
    if (mongoose.connection?.readyState !== 1) {
      return undefined;
    }
    try {
      const userDoc = await User.findById(userId).select('handles platformHandles').lean();
      if (!userDoc) return undefined;
      return User.resolveHandles(userDoc).codeforces.trim().toLowerCase();
    } catch {
      return undefined;
    }
  }

  _filterSubmissionsByHandle(submissions = [], activeHandle) {
    if (activeHandle === undefined) return submissions;
    const normalizedActive = typeof activeHandle === 'string' ? activeHandle.trim().toLowerCase() : '';
    return submissions.filter((sub) => {
      const isManual = !sub.externalSubmissionId || String(sub.externalSubmissionId).trim() === '';
      if (isManual) return true; // Always preserve manual upsolve overrides across handle changes
      if (!normalizedActive) return false; // Cleared handle hides retired external handle submissions
      const subHandle = typeof sub.handle === 'string' ? sub.handle.trim().toLowerCase() : '';
      return !subHandle || subHandle === normalizedActive;
    });
  }

  _buildSubmissionVisibilityMatch(userId, activeHandle) {
    const objectIdUser = new mongoose.Types.ObjectId(userId);
    if (activeHandle === undefined) {
      return { userId: objectIdUser };
    }
    const normalizedActive = typeof activeHandle === 'string' ? activeHandle.trim().toLowerCase() : '';
    const manualClause = {
      $or: [
        { externalSubmissionId: { $exists: false } },
        { externalSubmissionId: null },
        { externalSubmissionId: '' },
      ],
    };
    if (!normalizedActive) {
      return { userId: objectIdUser, ...manualClause };
    }
    return {
      userId: objectIdUser,
      $or: [
        { externalSubmissionId: { $exists: false } },
        { externalSubmissionId: null },
        { externalSubmissionId: '' },
        { handle: normalizedActive },
        { handle: { $exists: false } },
        { handle: '' },
        { handle: null },
      ],
    };
  }

  _getSubmissionHistoryCapability(platform, activeHandle) {
    const plat = String(platform || '').toLowerCase();
    if (plat === 'leetcode') {
      return {
        submissionHistoryAvailable: false,
        submissionHistoryReason:
          "LeetCode does not expose a public API to fetch a user's submission history for a specific past contest. Contest rankings are protected by Cloudflare.",
      };
    }
    if (plat === 'codechef') {
      return {
        submissionHistoryAvailable: false,
        submissionHistoryReason:
          "CodeChef's contest submissions API is protected by Cloudflare and cannot be fetched server-side.",
      };
    }
    if (plat === 'codeforces' && activeHandle === '') {
      return {
        submissionHistoryAvailable: false,
        submissionHistoryReason:
          'No active Codeforces handle configured. Connect a Codeforces handle in Settings to fetch automated submission history; manual upsolve tracking remains available.',
      };
    }
    return {
      submissionHistoryAvailable: true,
      submissionHistoryReason: null,
    };
  }

  _dedupeAndSortProblems(problems = [], fallbackPlatform = 'codeforces') {
    const seen = new Set();
    const deduped = [];
    for (const p of Array.isArray(problems) ? problems : []) {
      if (!p || !p.problemId) continue;
      const plat = String(p.platform || fallbackPlatform || '').toLowerCase();
      const key = `${plat}:${String(p.problemId).trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(p);
    }

    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    deduped.sort((a, b) => {
      const idxCmp = collator.compare(String(a.index || a.problemId || ''), String(b.index || b.problemId || ''));
      if (idxCmp !== 0) return idxCmp;
      return collator.compare(String(a.problemId || ''), String(b.problemId || ''));
    });

    return deduped;
  }

  _classifyContestProblems(contest, problems, submissions, { submissionHistoryAvailable = true } = {}) {
    const startTime = contest.startTime ? new Date(contest.startTime) : null;
    const startMs = startTime && !Number.isNaN(startTime.getTime()) ? startTime.getTime() : 0;
    const durationSec = Number.isFinite(Number(contest.duration)) && Number(contest.duration) >= 0
      ? Number(contest.duration)
      : 0;
    const endTime = new Date(startMs + durationSec * 1000);

    const submissionGroups = {};
    for (const sub of Array.isArray(submissions) ? submissions : []) {
      if (!sub || !sub.problemId) continue;
      if (startTime && new Date(sub.timestamp) < startTime) continue; // Do not count submissions before contest started
      if (!submissionGroups[sub.problemId]) {
        submissionGroups[sub.problemId] = [];
      }
      submissionGroups[sub.problemId].push(sub);
    }

    const dedupedProblems = this._dedupeAndSortProblems(problems, contest.platform);
    const solvedDuringContest = [];
    const upsolvedAfter = [];
    const unsolved = [];
    const unattempted = [];
    const unknownStatus = [];
    let totalAttempts = 0;

    for (const problem of dedupedProblems) {
      const subs = submissionGroups[problem.problemId] || [];
      const externalSubs = subs.filter(
        (s) => typeof s.externalSubmissionId === 'string' && s.externalSubmissionId.trim() !== ''
      );
      const manualSubs = subs.filter(
        (s) => !s.externalSubmissionId || String(s.externalSubmissionId).trim() === ''
      );
      const attempts = externalSubs.length;
      totalAttempts += attempts;

      const problemData = {
        _id: problem._id,
        problemId: problem.problemId,
        name: problem.name,
        index: problem.index,
        platform: problem.platform || contest.platform,
        difficulty: problem.difficulty || '',
        url: problem.url || '',
        attempts,
      };

      if (subs.length === 0) {
        if (submissionHistoryAvailable) {
          unattempted.push({ ...problemData, status: 'unattempted' });
        } else {
          unknownStatus.push({ ...problemData, status: 'unknown' });
        }
        continue;
      }

      let solvedDuring = false;
      let solvedAfter = false;
      let firstSolvedAt = null;

      const validPostDecisions = [];
      for (const sub of subs) {
        const isOk = sub.verdict === 'OK' || sub.verdict === 'AC';
        const isDuringValid = isOk && new Date(sub.timestamp) <= endTime && sub.isDuringContest;
        if (isDuringValid) {
          solvedDuring = true;
          if (!firstSolvedAt) firstSolvedAt = sub.timestamp;
        } else if (isOk || sub.verdict === 'MANUAL_UNSOLVED') {
          validPostDecisions.push(sub);
          if (isOk && !firstSolvedAt) firstSolvedAt = sub.timestamp;
        }
      }

      if (validPostDecisions.length > 0) {
        const latestDecision = validPostDecisions[validPostDecisions.length - 1];
        if (latestDecision.verdict === 'OK' || latestDecision.verdict === 'AC') {
          solvedAfter = true;
        }
      }

      problemData.solvedAt = firstSolvedAt;

      // Solved during always takes precedence, even if AC later or manually toggled
      if (solvedDuring) {
        solvedDuringContest.push({ ...problemData, solvedDuringContest: true, status: 'solved_during' });
      } else if (solvedAfter) {
        upsolvedAfter.push({ ...problemData, solvedDuringContest: false, status: 'upsolved' });
      } else if (externalSubs.length > 0 || manualSubs.some((s) => s.verdict === 'MANUAL_UNSOLVED')) {
        unsolved.push({ ...problemData, status: 'unsolved' });
      } else if (submissionHistoryAvailable) {
        unattempted.push({ ...problemData, status: 'unattempted' });
      } else {
        unknownStatus.push({ ...problemData, status: 'unknown' });
      }
    }

    return {
      totalProblems: dedupedProblems.length,
      totalAttempts,
      solvedDuringContest,
      upsolvedAfter,
      unsolved,
      unattempted,
      unknownStatus,
    };
  }

  async getUpsolveList(userId, contestId, options = {}) {
    const contest = await Contest.findById(contestId);
    if (!contest) {
      throw AppError.notFound('Contest not found');
    }

    const activeHandle =
      contest.platform === 'codeforces'
        ? await this._resolveActiveCodeforcesHandle(userId, options.activeHandle)
        : undefined;

    const { submissionHistoryAvailable, submissionHistoryReason } =
      this._getSubmissionHistoryCapability(contest.platform, activeHandle);

    const problems = await Problem.find({ contestId, platform: contest.platform }).sort({ index: 1 });
    const rawSubmissions = await Submission.find({ userId, contestId }).sort({ timestamp: 1 });
    const submissions =
      contest.platform === 'codeforces'
        ? this._filterSubmissionsByHandle(rawSubmissions, activeHandle)
        : this._filterSubmissionsByHandle(rawSubmissions, '');

    const participatedDuringContest = submissions.some((sub) => sub.isDuringContest);
    const hasManualOverrides = submissions.some(
      (sub) => !sub.externalSubmissionId || String(sub.externalSubmissionId).trim() === ''
    );

    const classified = this._classifyContestProblems(contest, problems, submissions, {
      submissionHistoryAvailable,
    });

    const participated = participatedDuringContest || hasManualOverrides;

    return {
      available: true,
      submissionHistoryAvailable,
      submissionHistoryReason,
      participated,
      participatedDuringContest,
      hasManualOverrides,
      contest: {
        _id: contest._id,
        contestId: contest.contestId,
        name: contest.name,
        platform: contest.platform,
        startTime: contest.startTime,
        duration: contest.duration,
      },
      ...classified,
    };
  }


  async updateSolveStatus(userId, contestId, problemId, status, solvedDuringContest = false) {
    const lockKey = `${String(userId)}:${String(contestId)}:${String(problemId)}`;
    return this._withManualOverrideLock(lockKey, async () => {
      const contest = await Contest.findById(contestId).select('platform startTime duration').lean();
      if (!contest) {
        throw AppError.notFound('Contest not found');
      }

      const problem = await Problem.findOne({ contestId, problemId });
      if (!problem) {
        throw AppError.notFound('Problem not found for this contest');
      }

      const latestExisting = await Submission.findOne({ userId, contestId, problemId })
        .sort({ timestamp: -1 })
        .select('timestamp')
        .lean();

      const nowMs = Date.now();
      const latestMs = latestExisting?.timestamp ? new Date(latestExisting.timestamp).getTime() : 0;
      const overrideTimestamp = new Date(Math.max(nowMs, latestMs + 1));

      const verdict = status === 'solved' ? 'OK' : 'MANUAL_UNSOLVED';
      let isDuringContest = false;
      if (status === 'solved' && Boolean(solvedDuringContest)) {
        if (contest && contest.startTime) {
          const endMs = new Date(contest.startTime).getTime() + (contest.duration || 0) * 1000;
          isDuringContest = overrideTimestamp.getTime() <= endMs;
        } else {
          isDuringContest = true;
        }
      }

      const manualFilter = {
        userId,
        contestId,
        problemId,
        $or: [
          { externalSubmissionId: { $exists: false } },
          { externalSubmissionId: null },
          { externalSubmissionId: '' },
        ],
      };

      const existingManualDocs = await Submission.find(manualFilter)
        .sort({ timestamp: -1, createdAt: -1 })
        .select('_id')
        .lean();

      const targetPlatform = problem.platform || contest.platform || '';
      let submission;
      if (existingManualDocs.length > 0) {
        const keepId = existingManualDocs[0]._id;
        submission = await Submission.findOneAndUpdate(
          { _id: keepId },
          {
            $set: {
              userId,
              contestId,
              problemId,
              platform: targetPlatform,
              attributionSource: 'manual-override',
              verdict,
              isDuringContest,
              timestamp: overrideTimestamp,
            },
            $unset: { externalSubmissionId: '' },
          },
          { new: true, runValidators: true }
        );

        if (existingManualDocs.length > 1) {
          const duplicateIds = existingManualDocs.slice(1).map((d) => d._id);
          await Submission.deleteMany({ _id: { $in: duplicateIds } });
        }
      } else {
        submission = await Submission.create({
          userId,
          contestId,
          problemId,
          platform: targetPlatform,
          attributionSource: 'manual-override',
          verdict,
          isDuringContest,
          timestamp: overrideTimestamp,
        });
      }

      logger.info(`User ${userId} marked problem ${problemId} as ${status} for contest ${contestId}`);
      return submission;
    });
  }


  async getUserUpsolveStats(userId, options = {}) {
    const activeHandle = await this._resolveActiveCodeforcesHandle(userId, options.activeHandle);
    const matchFilter = this._buildSubmissionVisibilityMatch(userId, activeHandle);

    const stats = await Submission.aggregate([
      { $match: matchFilter },
      {
        $lookup: {
          from: 'contests',
          localField: 'contestId',
          foreignField: '_id',
          as: 'contest',
        },
      },
      {
        $unwind: {
          path: '$contest',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $match: {
          $expr: {
            $or: [
              { $not: '$contest' },
              { $gte: ['$timestamp', '$contest.startTime'] },
            ],
          },
        },
      },
      {
        $addFields: {
          _isDuringValid: {
            $and: [
              { $in: ['$verdict', ['OK', 'AC']] },
              '$isDuringContest',
              {
                $or: [
                  { $not: '$contest' },
                  {
                    $lte: [
                      '$timestamp',
                      { $add: ['$contest.startTime', { $multiply: ['$contest.duration', 1000] }] },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      { $sort: { timestamp: 1 } },
      {
        $group: {
          _id: { contestId: '$contestId', problemId: '$problemId' },
          submissions: { $push: '$$ROOT' },
        },
      },
      {
        $project: {
          contestId: '$_id.contestId',
          problemId: '$_id.problemId',
          solvedDuringContest: {
            $gt: [
              {
                $size: {
                  $filter: {
                    input: '$submissions',
                    as: 'sub',
                    cond: '$$sub._isDuringValid',
                  },
                },
              },
              0,
            ],
          },
          postContestDecisions: {
            $filter: {
              input: '$submissions',
              as: 'sub',
              cond: {
                $and: [
                  { $not: '$$sub._isDuringValid' },
                  { $in: ['$$sub.verdict', ['OK', 'AC', 'MANUAL_UNSOLVED']] },
                ],
              },
            },
          },
        },
      },
      {
        $project: {
          contestId: 1,
          problemId: 1,
          solvedDuringContest: 1,
          lastPostDecision: { $arrayElemAt: ['$postContestDecisions', -1] },
        },
      },
      {
        $project: {
          contestId: 1,
          problemId: 1,
          solvedDuringContest: 1,
          upsolvedAfter: {
            $in: ['$lastPostDecision.verdict', ['OK', 'AC']],
          },
        },
      },
      {
        $group: {
          _id: null,
          totalSolvedDuringContest: {
            $sum: { $cond: ['$solvedDuringContest', 1, 0] },
          },
          totalUpsolved: {
            $sum: { $cond: [{ $and: [{ $not: '$solvedDuringContest' }, '$upsolvedAfter'] }, 1, 0] },
          },
          totalUnsolved: {
            $sum: { $cond: [{ $and: [{ $not: '$solvedDuringContest' }, { $not: '$upsolvedAfter' }] }, 1, 0] },
          },
          contestIds: { $addToSet: '$contestId' },
        },
      },
    ]);

    if (stats.length === 0) {
      return {
        totalContests: 0,
        totalSolvedDuringContest: 0,
        totalUpsolved: 0,
        totalUnsolved: 0,
      };
    }

    return {
      totalContests: stats[0].contestIds.length,
      totalSolvedDuringContest: stats[0].totalSolvedDuringContest,
      totalUpsolved: stats[0].totalUpsolved,
      totalUnsolved: stats[0].totalUnsolved,
    };
  }


  async getContestsWithProblems(userId, options = {}) {
    const activeHandle = await this._resolveActiveCodeforcesHandle(userId, options.activeHandle);
    const matchFilter = this._buildSubmissionVisibilityMatch(userId, activeHandle);

    const contests = await Submission.aggregate([
      { $match: matchFilter },
      {
        $group: {
          _id: '$contestId',
          trackedSubmissions: { $sum: 1 },
        },
      },
      {
        $lookup: {
          from: 'contests',
          localField: '_id',
          foreignField: '_id',
          as: 'contest',
        },
      },
      { $unwind: '$contest' },
      {
        $lookup: {
          from: 'problems',
          localField: '_id',
          foreignField: 'contestId',
          as: '_problems',
          pipeline: [{ $count: 'count' }],
        },
      },
      { $sort: { 'contest.startTime': -1 } },
      {
        $project: {
          _id: '$contest._id',
          contestId: '$contest.contestId',
          name: '$contest.name',
          platform: '$contest.platform',
          startTime: '$contest.startTime',
          totalProblems: { $ifNull: [{ $arrayElemAt: ['$_problems.count', 0] }, 0] },
        },
      },
    ]);

    return contests;
  }

  async getUpsolveRecommendations(userId, options = {}) {
    const platform = typeof options.platform === 'string' ? options.platform.trim().toLowerCase() : 'all';
    const statusFilter = typeof options.status === 'string' ? options.status.trim().toLowerCase() : 'all';
    const difficultyFilter = typeof options.difficulty === 'string' ? options.difficulty.trim().toLowerCase() : '';
    const minRating = Number.isFinite(Number(options.minRating)) ? Number(options.minRating) : null;
    const maxRating = Number.isFinite(Number(options.maxRating)) ? Number(options.maxRating) : null;
    const search = typeof options.search === 'string' ? options.search.trim().toLowerCase() : '';
    const contestIdFilter = options.contestId ? String(options.contestId).trim() : '';
    const sortBy = typeof options.sortBy === 'string' ? options.sortBy.trim() : 'priority';
    const pageNum = Math.max(1, parseInt(options.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 20));

    const activeHandle = await this._resolveActiveCodeforcesHandle(userId, options.activeHandle);
    const matchFilter = this._buildSubmissionVisibilityMatch(userId, activeHandle);

    let subQuery = Submission.find(matchFilter);
    if (subQuery && typeof subQuery.sort === 'function') {
      subQuery = subQuery.sort({ timestamp: 1 });
    }
    if (subQuery && typeof subQuery.lean === 'function') {
      subQuery = subQuery.lean();
    }
    const rawSubmissions = (await subQuery) || [];
    const visibleSubmissions = this._filterSubmissionsByHandle(rawSubmissions, activeHandle);

    const subsByContest = new Map();
    const contestIdList = [];
    const seenContestIds = new Set();

    for (const sub of visibleSubmissions) {
      if (!sub || !sub.contestId) continue;
      const cid = String(sub.contestId);
      if (!subsByContest.has(cid)) {
        subsByContest.set(cid, []);
      }
      subsByContest.get(cid).push(sub);
      if (!seenContestIds.has(cid)) {
        seenContestIds.add(cid);
        contestIdList.push(sub.contestId);
      }
    }

    if (contestIdList.length === 0) {
      return {
        recommendations: [],
        total: 0,
        page: pageNum,
        limit: limitNum,
        totalPages: 1,
        hasPrevPage: false,
        hasNextPage: false,
      };
    }

    const filteredContestIds = contestIdFilter
      ? contestIdList.filter((id) => String(id) === contestIdFilter)
      : contestIdList;

    if (filteredContestIds.length === 0) {
      return {
        recommendations: [],
        total: 0,
        page: pageNum,
        limit: limitNum,
        totalPages: 1,
        hasPrevPage: false,
        hasNextPage: false,
      };
    }

    const contestQueryFilter = { _id: { $in: filteredContestIds } };
    if (platform && platform !== 'all') {
      contestQueryFilter.platform = platform;
    }

    let contestQuery = Contest.find(contestQueryFilter);
    if (contestQuery && typeof contestQuery.select === 'function') {
      contestQuery = contestQuery.select('_id contestId name platform startTime duration');
    }
    if (contestQuery && typeof contestQuery.lean === 'function') {
      contestQuery = contestQuery.lean();
    }
    const contests = (await contestQuery) || [];

    if (contests.length === 0) {
      return {
        recommendations: [],
        total: 0,
        page: pageNum,
        limit: limitNum,
        totalPages: 1,
        hasPrevPage: false,
        hasNextPage: false,
      };
    }

    const matchedContestIds = contests.map((c) => c._id);
    let probQuery = Problem.find({ contestId: { $in: matchedContestIds } });
    if (probQuery && typeof probQuery.sort === 'function') {
      probQuery = probQuery.sort({ index: 1 });
    }
    if (probQuery && typeof probQuery.lean === 'function') {
      probQuery = probQuery.lean();
    }
    const allProblems = (await probQuery) || [];

    const problemsByContest = new Map();
    for (const prob of allProblems) {
      if (!prob || !prob.contestId) continue;
      const cid = String(prob.contestId);
      if (!problemsByContest.has(cid)) {
        problemsByContest.set(cid, []);
      }
      problemsByContest.get(cid).push(prob);
    }

    const candidates = [];
    const seenProblemKey = new Set();

    for (const contest of contests) {
      const cid = String(contest._id);
      const contestProblems = (problemsByContest.get(cid) || []).filter(
        (p) => !p.platform || String(p.platform).toLowerCase() === String(contest.platform).toLowerCase()
      );
      if (contestProblems.length === 0) continue;

      const contestSubs = subsByContest.get(cid) || [];
      const scopedSubs =
        contest.platform === 'codeforces'
          ? contestSubs
          : this._filterSubmissionsByHandle(contestSubs, '');

      const { submissionHistoryAvailable } = this._getSubmissionHistoryCapability(
        contest.platform,
        contest.platform === 'codeforces' ? activeHandle : ''
      );

      const classified = this._classifyContestProblems(contest, contestProblems, scopedSubs, {
        submissionHistoryAvailable,
      });

      const addCandidate = (prob, priorityRank) => {
        const plat = String(prob.platform || contest.platform || '').toLowerCase();
        const dedupeKey = `${cid}:${plat}:${prob.problemId}`;
        if (seenProblemKey.has(dedupeKey)) return;
        seenProblemKey.add(dedupeKey);

        const parsedRating =
          prob.difficulty !== undefined && prob.difficulty !== null && String(prob.difficulty).trim() !== ''
            ? Number(prob.difficulty)
            : NaN;
        const numericDifficulty = Number.isFinite(parsedRating) ? parsedRating : null;

        candidates.push({
          ...prob,
          platform: plat,
          contestId: contest._id,
          externalContestId: contest.contestId,
          contestName: contest.name,
          contestStartTime: contest.startTime,
          numericDifficulty,
          priorityRank,
        });
      };

      // Priority 1: attempted (or explicitly marked MANUAL_UNSOLVED) & not solved
      for (const p of classified.unsolved) {
        addCandidate(p, 1);
      }

      // Priority 2: contest-unattempted problems ONLY when submission history is verified available
      if (submissionHistoryAvailable) {
        for (const p of classified.unattempted) {
          addCandidate(p, 2);
        }
      }
    }

    const filtered = candidates.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) {
        return false;
      }

      if (difficultyFilter) {
        const r = item.numericDifficulty;
        if (difficultyFilter === 'easy' && (r === null || r >= 1200)) return false;
        if (difficultyFilter === 'medium' && (r === null || r < 1200 || r >= 1800)) return false;
        if (difficultyFilter === 'hard' && (r === null || r < 1800)) return false;
        if (difficultyFilter === 'unrated' && r !== null) return false;
      }

      if (minRating !== null && (item.numericDifficulty === null || item.numericDifficulty < minRating)) {
        return false;
      }
      if (maxRating !== null && (item.numericDifficulty === null || item.numericDifficulty > maxRating)) {
        return false;
      }

      if (search) {
        const haystack = [
          item.name,
          item.index,
          item.problemId,
          item.contestName,
          item.externalContestId,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(search)) return false;
      }

      return true;
    });

    const compareNullableNum = (a, b, dir = 1) => {
      const hasA = typeof a === 'number' && Number.isFinite(a);
      const hasB = typeof b === 'number' && Number.isFinite(b);
      if (!hasA && !hasB) return 0;
      if (!hasA) return 1;
      if (!hasB) return -1;
      if (a === b) return 0;
      return a < b ? -dir : dir;
    };

    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    filtered.sort((a, b) => {
      if (sortBy === 'difficulty_asc') {
        const d = compareNullableNum(a.numericDifficulty, b.numericDifficulty, 1);
        if (d !== 0) return d;
      } else if (sortBy === 'difficulty_desc') {
        const d = compareNullableNum(a.numericDifficulty, b.numericDifficulty, -1);
        if (d !== 0) return d;
      } else if (sortBy === 'recent') {
        const t = (new Date(b.contestStartTime || 0).getTime() || 0) - (new Date(a.contestStartTime || 0).getTime() || 0);
        if (t !== 0) return t;
      }

      if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;

      if (sortBy !== 'recent') {
        const t = (new Date(b.contestStartTime || 0).getTime() || 0) - (new Date(a.contestStartTime || 0).getTime() || 0);
        if (t !== 0) return t;
      }

      if (sortBy === 'priority') {
        const d = compareNullableNum(a.numericDifficulty, b.numericDifficulty, 1);
        if (d !== 0) return d;
      }

      const idxCmp = collator.compare(String(a.index || a.problemId || ''), String(b.index || b.problemId || ''));
      if (idxCmp !== 0) return idxCmp;
      return String(a._id || a.problemId || '').localeCompare(String(b._id || b.problemId || ''));
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const skip = (pageNum - 1) * limitNum;
    const recommendations = filtered.slice(skip, skip + limitNum);

    return {
      recommendations,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
      hasPrevPage: pageNum > 1 && total > 0,
      hasNextPage: pageNum < totalPages,
    };
  }

  async persistExternalSubmissions(userId, submissionsWithInternalContestId, handle = '') {
    if (!Array.isArray(submissionsWithInternalContestId) || submissionsWithInternalContestId.length === 0) {
      return { upsertedCount: 0, modifiedCount: 0 };
    }

    const normalizedHandle = typeof handle === 'string' ? handle.trim().toLowerCase() : '';
    const dedupedOpsMap = new Map();

    for (const sub of submissionsWithInternalContestId) {
      if (!sub || !sub.internalContestId || !sub.submissionId || !sub.problem?.index) {
        continue;
      }

      const extId = String(sub.submissionId).trim();
      if (!extId || extId === 'undefined' || extId === 'null') continue;

      const parsedTs = sub.timestamp ? new Date(sub.timestamp) : new Date();
      if (Number.isNaN(parsedTs.getTime())) continue;

      const setFields = {
        userId,
        contestId: sub.internalContestId,
        externalSubmissionId: extId,
        problemId: String(sub.problem.index),
        verdict: sub.verdict || 'UNKNOWN',
        platform: sub.platform || 'codeforces',
        attributionSource: 'verified-sync',
        isDuringContest: ['CONTESTANT', 'OUT_OF_COMPETITION', 'VIRTUAL'].includes(sub.participantType),
        timestamp: parsedTs,
      };
      if (normalizedHandle) {
        setFields.handle = normalizedHandle;
      }

      const opKey = `${String(userId)}:${String(sub.internalContestId)}:${extId}`;
      dedupedOpsMap.set(opKey, {
        updateOne: {
          filter: {
            userId,
            contestId: sub.internalContestId,
            externalSubmissionId: extId,
          },
          update: {
            $set: setFields,
          },
          upsert: true,
        },
      });
    }

    const submissionOps = Array.from(dedupedOpsMap.values());
    if (submissionOps.length === 0) {
      return { upsertedCount: 0, modifiedCount: 0 };
    }

    try {
      return await Submission.bulkWrite(submissionOps, { ordered: false });
    } catch (err) {
      const rawWriteErrors = Array.isArray(err?.writeErrors)
        ? err.writeErrors
        : (err?.code === 11000 ? [err] : null);

      const isExternalIdDuplicateError = (writeErr) => {
        if (!writeErr || writeErr.code !== 11000) return false;
        const msg = String(writeErr.errmsg || writeErr.message || '');
        if (/userId_1_contestId_1_problemId_1/i.test(msg)) return false;
        return /userId_1_externalSubmissionId_1_contestId_1|externalSubmissionId/i.test(msg);
      };

      // Only retry E11000 errors scoped to concurrent identical externalSubmissionId upserts
      if (rawWriteErrors && rawWriteErrors.length > 0 && rawWriteErrors.every(isExternalIdDuplicateError)) {
        const retryOps = [];
        for (const writeErr of rawWriteErrors) {
          const idx = typeof writeErr?.index === 'number' ? writeErr.index : -1;
          if (idx >= 0 && submissionOps[idx]) {
            retryOps.push(submissionOps[idx]);
          }
        }
        const opsToRetry = retryOps.length > 0 ? retryOps : submissionOps;
        const retryResult = await Submission.bulkWrite(opsToRetry, { ordered: false });
        const baseRes = err?.result || {};
        return {
          upsertedCount: (baseRes.upsertedCount || baseRes.nUpserted || 0) + (retryResult?.upsertedCount || 0),
          modifiedCount: (baseRes.modifiedCount || baseRes.nModified || 0) + (retryResult?.modifiedCount || 0),
          matchedCount: (baseRes.matchedCount || baseRes.nMatched || 0) + (retryResult?.matchedCount || 0),
        };
      }

      throw err;
    }
  }

  async persistSyncedSubmissions(userId, data) {
    if (!data?.submissions || data.submissions.length === 0 || data.platform !== 'codeforces') {
      return { problemsUpserted: 0, submissionsUpserted: 0 };
    }

    const contestIds = [
      ...new Set(
        data.submissions
          .map((s) => s?.contestId)
          .filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
          .map((id) => String(id).trim())
      ),
    ];
    if (contestIds.length === 0) {
      return { problemsUpserted: 0, submissionsUpserted: 0 };
    }

    const contests = await Contest.findByPlatformAndIds(data.platform, contestIds, '_id contestId');

    const contestMap = {};
    contests.forEach((c) => {
      contestMap[c.contestId] = c._id;
    });

    const problemsMap = new Map();
    const mappedSubmissions = [];

    for (const sub of data.submissions) {
      if (!sub.problem || !sub.problem.contestId || !sub.problem.index) continue;
      const internalContestId = contestMap[String(sub.problem.contestId)];
      if (!internalContestId) continue;

      const probKey = `${internalContestId}-${sub.problem.index}`;
      if (!problemsMap.has(probKey)) {
        problemsMap.set(probKey, {
          contestId: internalContestId,
          problemId: sub.problem.index,
          name: sub.problem.name || 'Unknown',
          index: sub.problem.index,
          platform: data.platform,
          difficulty: sub.problem.rating ? String(sub.problem.rating) : '',
          url: `https://codeforces.com/contest/${encodeURIComponent(String(sub.problem.contestId))}/problem/${encodeURIComponent(String(sub.problem.index))}`,
        });
      }

      mappedSubmissions.push({
        ...sub,
        internalContestId,
      });
    }

    let problemsUpserted = 0;
    if (problemsMap.size > 0) {
      const problemOps = Array.from(problemsMap.values()).map((p) => ({
        updateOne: {
          filter: { contestId: p.contestId, problemId: p.problemId, platform: p.platform },
          update: { $set: p },
          upsert: true,
        },
      }));
      const probRes = await Problem.bulkWrite(problemOps, { ordered: false });
      problemsUpserted = (probRes.upsertedCount || 0) + (probRes.modifiedCount || 0);
    }

    let submissionsUpserted = 0;
    if (mappedSubmissions.length > 0) {
      const subRes = await this.persistExternalSubmissions(
        userId,
        mappedSubmissions,
        data.handle || ''
      );
      submissionsUpserted = (subRes.upsertedCount || 0) + (subRes.modifiedCount || 0);
    }

    return { problemsUpserted, submissionsUpserted };
  }

  async syncContestProblems(userId, platform = 'codeforces', externalContestId) {
    const user = await User.findById(userId);
    if (!user) throw AppError.notFound('User not found');

    const plat = (platform || 'codeforces').toLowerCase();
    if (!['codeforces', 'codechef', 'leetcode'].includes(plat)) {
      throw AppError.badRequest(`Unsupported platform: ${platform}`);
    }

    const existingContest = await Contest.findOne({
      platform: plat,
      contestId: String(externalContestId),
    })
      .select('_id contestId name type phase startTime duration platform')
      .lean();

    if (existingContest) {
      const existingStart = existingContest.startTime ? new Date(existingContest.startTime) : new Date(NaN);
      if (!Number.isNaN(existingStart.getTime())) {
        const endTime = new Date(
          existingStart.getTime() + (existingContest.duration || 0) * 1000
        );
        if (new Date() < endTime) {
          throw AppError.badRequest('This contest has not ended yet. Upsolve is available for past contests only.');
        }
      }
    }

    const resolvedHandles = User.resolveHandles(user);
    const handle = resolvedHandles[plat] || '';
    let serviceAdapter;
    if (plat === 'codeforces') serviceAdapter = codeforcesService;
    else if (plat === 'codechef') serviceAdapter = codechefService;
    else serviceAdapter = leetcodeService;

    const data = existingContest
      ? await serviceAdapter.getContestDetailsAndProblems(externalContestId, { existingContest })
      : await serviceAdapter.getContestDetailsAndProblems(externalContestId);
    if (!data || !Array.isArray(data.problems) || data.problems.length === 0) {
      throw AppError.badRequest('No problems found for this contest');
    }

    let contest = existingContest;
    if (!contest) {
      const parsedStart = data.contest?.startTime ? new Date(data.contest.startTime) : new Date(NaN);
      if (Number.isNaN(parsedStart.getTime())) {
        throw AppError.badRequest('Contest start time is missing or invalid');
      }
      const parsedDuration = Number(data.contest?.duration);
      const duration = Number.isFinite(parsedDuration) && parsedDuration >= 0 ? Math.round(parsedDuration) : 0;
      const endTime = new Date(parsedStart.getTime() + duration * 1000);
      if (new Date() < endTime) {
        throw AppError.badRequest('This contest has not ended yet. Upsolve is available for past contests only.');
      }

      const contestDoc = {
        platform: plat,
        contestId: String(externalContestId),
        name: data.contest?.name || `Contest ${externalContestId}`,
        type: data.contest?.type || 'OTHER',
        phase: data.contest?.phase || 'FINISHED',
        startTime: parsedStart,
        duration,
        durationFormatted: Contest.formatDuration(duration),
      };

      contest = await Contest.findOneAndUpdate(
        { platform: plat, contestId: String(externalContestId) },
        { $setOnInsert: contestDoc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    const dedupedOps = new Map();
    for (const p of data.problems) {
      if (!p || !p.index) continue;
      const idxStr = String(p.index).trim();
      if (!idxStr) continue;

      let problemUrl = typeof p.url === 'string' && /^https?:\/\//i.test(p.url.trim())
        ? p.url.trim()
        : '';
      if (!problemUrl) {
        if (plat === 'codeforces') {
          problemUrl = `https://codeforces.com/contest/${encodeURIComponent(String(externalContestId))}/problem/${encodeURIComponent(idxStr)}`;
        } else if (plat === 'codechef') {
          problemUrl = `https://www.codechef.com/${encodeURIComponent(String(externalContestId))}/problems/${encodeURIComponent(idxStr)}`;
        } else if (plat === 'leetcode' && typeof p.slug === 'string' && p.slug.trim()) {
          problemUrl = `https://leetcode.com/problems/${encodeURIComponent(p.slug.trim())}/`;
        }
      }

      dedupedOps.set(`${plat}:${idxStr}`, {
        updateOne: {
          filter: { contestId: contest._id, problemId: idxStr, platform: plat },
          update: {
            $set: {
              contestId: contest._id,
              problemId: idxStr,
              name: p.name || idxStr,
              index: idxStr,
              platform: plat,
              difficulty: p.rating ? String(p.rating) : '',
              url: problemUrl,
            },
          },
          upsert: true,
        },
      });
    }

    const problemOps = [...dedupedOps.values()];
    if (problemOps.length > 0) {
      await Problem.bulkWrite(problemOps, { ordered: false });
    }

    let userSubmissions = [];
    let submissionSyncWarning = null;
    let submissionHistoryAvailable = true;
    if (plat === 'codeforces') {
      if (!handle) {
        submissionHistoryAvailable = false;
        submissionSyncWarning =
          'No Codeforces handle configured. Problem list synced without automated submission history.';
      } else {
        try {
          if (serviceAdapter.getUserContestSubmissions) {
            userSubmissions = await serviceAdapter.getUserContestSubmissions(externalContestId, handle);
          }
        } catch (err) {
          submissionHistoryAvailable = false;
          submissionSyncWarning =
            err?.message || 'Failed to fetch Codeforces contest submissions; showing problem list without synced submissions.';
          logger.warn(`Failed to fetch contest submissions for user ${handle}: ${err.message}`);
        }
      }
    } else {
      const cap = this._getSubmissionHistoryCapability(plat, '');
      submissionHistoryAvailable = cap.submissionHistoryAvailable;
      submissionSyncWarning = cap.submissionHistoryReason;
    }

    await this.persistExternalSubmissions(
      user._id,
      userSubmissions.map((sub) => ({ ...sub, internalContestId: contest._id })),
      handle
    );

    return {
      success: true,
      problemsAdded: problemOps.length,
      contestId: contest._id,
      submissionHistoryAvailable,
      submissionHistoryReason: submissionHistoryAvailable ? null : submissionSyncWarning,
      submissionSyncWarning,
      contest: {
        _id: contest._id,
        contestId: contest.contestId,
        name: contest.name,
        platform: contest.platform,
        startTime: contest.startTime,
        totalProblems: problemOps.length,
      },
    };
  }
}

module.exports = new UpsolvingService();
