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

  async getUpsolveList(userId, contestId) {
    const contest = await Contest.findById(contestId);
    if (!contest) {
      throw AppError.notFound('Contest not found');
    }

    if (contest.platform === 'leetcode') {
      return {
        available: false,
        reason: "LeetCode does not expose a public API to fetch a user's submission history for a specific past contest. Contest rankings are protected by Cloudflare.",
      };
    }

    if (contest.platform === 'codechef') {
      return {
        available: false,
        reason: "CodeChef's contest submissions API is protected by Cloudflare and cannot be fetched server-side.",
      };
    }

    const now = new Date();
    const endTime = new Date(contest.startTime.getTime() + (contest.duration * 1000));
    
    const problems = await Problem.find({ contestId }).sort({ index: 1 });
    const submissions = await Submission.find({ userId, contestId }).sort({ timestamp: 1 });

    const participated = submissions.some(sub => sub.isDuringContest);
    
    if (!participated) {
      return {
        available: true,
        participated: false,
        contest: {
          _id: contest._id,
          name: contest.name,
          platform: contest.platform,
          startTime: contest.startTime,
          duration: contest.duration,
        }
      };
    }

    const submissionGroups = {};
    submissions.forEach((sub) => {
      if (new Date(sub.timestamp) < contest.startTime) return; // Do not count submissions before contest started
      if (!submissionGroups[sub.problemId]) {
        submissionGroups[sub.problemId] = [];
      }
      submissionGroups[sub.problemId].push(sub);
    });

    const solvedDuringContest = [];
    const upsolvedAfter = [];
    const unsolved = [];
    const unattempted = [];

    let totalAttempts = 0;

    problems.forEach((problem) => {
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
        platform: problem.platform,
        difficulty: problem.difficulty,
        url: problem.url,
        attempts,
      };

      if (subs.length === 0) {
        unattempted.push(problemData);
        return;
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
        solvedDuringContest.push({ ...problemData, solvedDuringContest: true });
      } else if (solvedAfter) {
        upsolvedAfter.push({ ...problemData, solvedDuringContest: false });
      } else if (externalSubs.length > 0 || manualSubs.some((s) => s.verdict === 'MANUAL_UNSOLVED')) {
        unsolved.push(problemData);
      } else {
        unattempted.push(problemData);
      }
    });

    return {
      available: true,
      participated: true,
      contest: {
        _id: contest._id,
        name: contest.name,
        platform: contest.platform,
        startTime: contest.startTime,
        duration: contest.duration,
      },
      totalProblems: problems.length,
      totalAttempts,
      solvedDuringContest,
      upsolvedAfter,
      unsolved,
      unattempted,
    };
  }


  async updateSolveStatus(userId, contestId, problemId, status, solvedDuringContest = false) {
    const problem = await Problem.findOne({ contestId, problemId });
    if (!problem) {
      throw AppError.notFound('Problem not found for this contest');
    }

    const contest = await Contest.findById(contestId).select('startTime duration').lean();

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
        verdict,
        isDuringContest,
        timestamp: overrideTimestamp,
      });
    }

    logger.info(`User ${userId} marked problem ${problemId} as ${status} for contest ${contestId}`);
    return submission;
  }


  async getUserUpsolveStats(userId) {
    const objectIdUser = new mongoose.Types.ObjectId(userId);

    const stats = await Submission.aggregate([
      { $match: { userId: objectIdUser } },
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


  async getContestsWithProblems(userId) {
    const objectIdUser = new mongoose.Types.ObjectId(userId);

    const contests = await Submission.aggregate([
      { $match: { userId: objectIdUser } },
      {
        $group: {
          _id: '$contestId',
          totalProblems: { $sum: 1 },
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
      { $sort: { 'contest.startTime': -1 } },
      {
        $project: {
          _id: '$contest._id',
          contestId: '$contest.contestId',
          name: '$contest.name',
          platform: '$contest.platform',
          startTime: '$contest.startTime',
          totalProblems: 1,
        },
      },
    ]);

    return contests;
  }
  async persistExternalSubmissions(userId, submissionsWithInternalContestId) {
    if (!Array.isArray(submissionsWithInternalContestId) || submissionsWithInternalContestId.length === 0) {
      return { upsertedCount: 0, modifiedCount: 0 };
    }

    const submissionOps = submissionsWithInternalContestId
      .map((sub) => {
        if (!sub || !sub.internalContestId || !sub.submissionId || !sub.problem?.index) {
          return null;
        }

        const extId = String(sub.submissionId).trim();
        if (!extId || extId === 'undefined' || extId === 'null') return null;

        return {
          updateOne: {
            filter: {
              userId,
              contestId: sub.internalContestId,
              externalSubmissionId: extId,
            },
            update: {
              $set: {
                userId,
                contestId: sub.internalContestId,
                externalSubmissionId: extId,
                problemId: String(sub.problem.index),
                verdict: sub.verdict || 'UNKNOWN',
                isDuringContest: ['CONTESTANT', 'OUT_OF_COMPETITION', 'VIRTUAL'].includes(sub.participantType),
                timestamp: sub.timestamp ? new Date(sub.timestamp) : new Date(),
              },
            },
            upsert: true,
          },
        };
      })
      .filter(Boolean);

    if (submissionOps.length === 0) {
      return { upsertedCount: 0, modifiedCount: 0 };
    }

    return Submission.bulkWrite(submissionOps, { ordered: false });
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
          url: `https://codeforces.com/contest/${sub.problem.contestId}/problem/${sub.problem.index}`,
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
      const subRes = await this.persistExternalSubmissions(userId, mappedSubmissions);
      submissionsUpserted = (subRes.upsertedCount || 0) + (subRes.modifiedCount || 0);
    }

    return { problemsUpserted, submissionsUpserted };
  }

  async syncContestProblems(userId, platform = 'codeforces', externalContestId) {
    const user = await User.findById(userId);
    if (!user) throw AppError.notFound('User not found');

    const plat = (platform || 'codeforces').toLowerCase();

    let contest = await Contest.findOne({
      platform: plat,
      contestId: String(externalContestId),
    })
      .select('_id contestId name type phase startTime duration')
      .lean();

    if (contest) {
      const endTime = new Date(contest.startTime.getTime() + (contest.duration * 1000));
      if (new Date() < endTime) {
        throw AppError.badRequest('This contest has not ended yet. Upsolve is available for past contests only.');
      }
    }

    if (plat === 'codeforces' || plat === 'codechef' || plat === 'leetcode') {
      const resolvedHandles = User.resolveHandles(user);
      let handle;
      let serviceAdapter;
      
      if (plat === 'codeforces') {
        handle = resolvedHandles.codeforces;
        serviceAdapter = codeforcesService;
        if (!handle) throw AppError.badRequest('No Codeforces handle configured. Please add one in Settings.');
      } else if (plat === 'codechef') {
        handle = resolvedHandles.codechef;
        serviceAdapter = codechefService;
        if (!handle) throw AppError.badRequest('No CodeChef handle configured. Please add one in Settings.');
      } else if (plat === 'leetcode') {
        handle = resolvedHandles.leetcode;
        serviceAdapter = leetcodeService;
        if (!handle) throw AppError.badRequest('No LeetCode handle configured. Please add one in Settings.');
      }

      const data = await serviceAdapter.getContestDetailsAndProblems(externalContestId);
      
      // Secondary check in case the contest was not found in DB
      const startTime = data.contest.startTime ? new Date(data.contest.startTime) : new Date();
      const duration = data.contest.duration || 0;
      const endTime = new Date(startTime.getTime() + (duration * 1000));
      if (new Date() < endTime) {
        throw AppError.badRequest('This contest has not ended yet. Upsolve is available for past contests only.');
      }
      if (!data || !data.problems || data.problems.length === 0) {
        throw AppError.badRequest('No problems found for this contest');
      }

      const contestDoc = {
        platform: plat,
        contestId: String(externalContestId),
        name: data.contest.name,
        type: data.contest.type || 'OTHER',
        phase: data.contest.phase || 'FINISHED',
        startTime: data.contest.startTime ? new Date(data.contest.startTime) : new Date(),
        duration: data.contest.duration || 0,
      };

      contest = await Contest.findOneAndUpdate(
        { platform: plat, contestId: String(externalContestId) },
        { $set: contestDoc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      const problemOps = data.problems.map(p => {
        let problemUrl = '';
        if (plat === 'codeforces') problemUrl = `https://codeforces.com/contest/${externalContestId}/problem/${p.index}`;
        else if (plat === 'codechef') problemUrl = `https://www.codechef.com/${externalContestId}/problems/${p.index}`;
        else if (plat === 'leetcode') problemUrl = `https://leetcode.com/problems/${p.name}/`;

        return {
          updateOne: {
            filter: { contestId: contest._id, problemId: String(p.index), platform: plat },
            update: {
              $set: {
                contestId: contest._id,
                problemId: String(p.index),
                name: p.name || 'Unknown',
                index: String(p.index),
                platform: plat,
                difficulty: p.rating ? String(p.rating) : '',
                url: problemUrl,
              }
            },
            upsert: true
          }
        };
      });

      if (problemOps.length > 0) {
        await Problem.bulkWrite(problemOps, { ordered: false });
      }

      let userSubmissions = [];
      try {
        if (serviceAdapter.getUserContestSubmissions) {
          userSubmissions = await serviceAdapter.getUserContestSubmissions(externalContestId, handle);
        }
      } catch (err) {
        logger.warn(`Failed to fetch contest submissions for user ${handle}: ${err.message}`);
      }

      await this.persistExternalSubmissions(
        user._id,
        userSubmissions.map((sub) => ({ ...sub, internalContestId: contest._id }))
      );

      return { 
        success: true, 
        problemsAdded: problemOps.length, 
        contestId: contest._id,
        contest: {
          _id: contest._id,
          contestId: contest.contestId,
          name: contest.name,
          platform: contest.platform,
          startTime: contest.startTime,
          totalProblems: problemOps.length
        }
      };
    } else {
      throw AppError.badRequest(`Unsupported platform: ${platform}`);
    }
  }
}

module.exports = new UpsolvingService();
