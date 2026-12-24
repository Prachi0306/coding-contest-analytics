const Submission = require('../../src/models/Submission');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const upsolvingService = require('../../src/services/upsolving.service');
const { persistUpsolveData } = require('../../src/jobs/workers');

describe('CCA-103 & CCA-104: Submission Multi-User Index & Manual Upsolve Overrides', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('worker persistUpsolveData delegates to shared persistExternalSubmissions with consistent schema', async () => {
    jest.spyOn(Contest, 'find').mockResolvedValue([{ _id: 'internal1900', contestId: '1900' }]);
    jest.spyOn(Problem, 'bulkWrite').mockResolvedValue({ upsertedCount: 1 });
    const bulkSubSpy = jest.spyOn(Submission, 'bulkWrite').mockResolvedValue({ upsertedCount: 1 });

    await persistUpsolveData('user1', {
      platform: 'codeforces',
      submissions: [
        {
          submissionId: 555111,
          contestId: 1900,
          problem: { contestId: 1900, index: 'A', name: 'Watermelon', rating: 800 },
          verdict: 'OK',
          participantType: 'CONTESTANT',
          timestamp: '2025-01-01T10:05:00.000Z',
        },
      ],
    });

    expect(bulkSubSpy).toHaveBeenCalledTimes(1);
    const op = bulkSubSpy.mock.calls[0][0][0].updateOne;
    expect(op.filter).toEqual({
      userId: 'user1',
      contestId: 'internal1900',
      externalSubmissionId: '555111',
    });
    expect(op.update.$set).toMatchObject({
      userId: 'user1',
      contestId: 'internal1900',
      externalSubmissionId: '555111',
      problemId: 'A',
      verdict: 'OK',
      isDuringContest: true,
    });
    expect(op.update.$set.status).toBeUndefined();
    expect(op.update.$set.solvedDuringContest).toBeUndefined();
  });

  it('Submission schema unique index includes userId and excludes empty-string externalSubmissionId', () => {
    const indexes = Submission.schema.indexes();
    const externalUnique = indexes.find(([fields, opts]) => opts && opts.unique);
    expect(externalUnique).toBeDefined();
    expect(externalUnique[0]).toEqual({
      userId: 1,
      externalSubmissionId: 1,
      contestId: 1,
    });
    expect(externalUnique[1].partialFilterExpression).toEqual({
      externalSubmissionId: { $exists: true, $type: 'string', $gt: '' },
    });
  });

  it('persistExternalSubmissions filters by userId, contestId, externalSubmissionId and writes verdict/isDuringContest', async () => {
    const bulkSpy = jest.spyOn(Submission, 'bulkWrite').mockResolvedValue({ upsertedCount: 2 });

    await upsolvingService.persistExternalSubmissions('userA', [
      {
        internalContestId: 'contest1',
        submissionId: 999001,
        problem: { index: 'A' },
        verdict: 'OK',
        participantType: 'CONTESTANT',
        timestamp: '2025-01-10T10:00:00.000Z',
      },
      {
        internalContestId: 'contest1',
        submissionId: 999002,
        problem: { index: 'B' },
        verdict: 'WRONG_ANSWER',
        participantType: 'PRACTICE',
        timestamp: '2025-01-11T10:00:00.000Z',
      },
    ]);

    await upsolvingService.persistExternalSubmissions('userB', [
      {
        internalContestId: 'contest1',
        submissionId: 999001,
        problem: { index: 'A' },
        verdict: 'OK',
        participantType: 'CONTESTANT',
        timestamp: '2025-01-10T10:00:00.000Z',
      },
    ]);

    const opsA = bulkSpy.mock.calls[0][0];
    const opsB = bulkSpy.mock.calls[1][0];
    expect(opsA[0].updateOne.filter).toEqual({
      userId: 'userA',
      contestId: 'contest1',
      externalSubmissionId: '999001',
    });
    expect(opsB[0].updateOne.filter).toEqual({
      userId: 'userB',
      contestId: 'contest1',
      externalSubmissionId: '999001',
    });
    expect(opsA[0].updateOne.update.$set).toMatchObject({
      verdict: 'OK',
      isDuringContest: true,
    });
    expect(opsA[1].updateOne.update.$set).toMatchObject({
      verdict: 'WRONG_ANSWER',
      isDuringContest: false,
    });
  });

  it('Manual status transitions Unattempted -> Solved -> Unsolved -> Solved preserve real external submissions', async () => {
    const contestId = '507f1f77bcf86cd799439022';
    const userId = '507f1f77bcf86cd799439011';
    const startTime = new Date('2025-01-01T10:00:00.000Z');
    const contestDoc = {
      _id: contestId,
      name: 'CF Round 999',
      platform: 'codeforces',
      startTime,
      duration: 7200,
    };

    const problems = [
      { _id: 'pA', problemId: 'A', name: 'Problem A', index: 'A', platform: 'codeforces', url: 'https://cf/A' },
      { _id: 'pB', problemId: 'B', name: 'Problem B', index: 'B', platform: 'codeforces', url: 'https://cf/B' },
      { _id: 'pC', problemId: 'C', name: 'Problem C', index: 'C', platform: 'codeforces', url: 'https://cf/C' },
    ];

    // Simulated persisted Submission store
    const storedSubmissions = [
      {
        _id: 'ext1',
        userId,
        contestId,
        externalSubmissionId: '123456',
        problemId: 'A',
        verdict: 'OK',
        isDuringContest: true,
        timestamp: new Date('2025-01-01T10:20:00.000Z'),
      },
      {
        _id: 'ext2',
        userId,
        contestId,
        externalSubmissionId: '123457',
        problemId: 'C',
        verdict: 'OK',
        isDuringContest: false,
        timestamp: new Date('2025-01-02T10:00:00.000Z'),
      },
    ];

    jest.spyOn(Contest, 'findById').mockImplementation(() => {
      const chainable = {
        select: () => ({ lean: async () => contestDoc }),
        then: (resolve, reject) => Promise.resolve(contestDoc).then(resolve, reject),
      };
      return chainable;
    });
    jest.spyOn(Problem, 'find').mockReturnValue({
      sort: jest.fn().mockResolvedValue(problems),
    });
    jest.spyOn(Problem, 'findOne').mockImplementation(async ({ problemId }) =>
      problems.find((p) => p.problemId === problemId) || null
    );
    jest.spyOn(Submission, 'find').mockImplementation((query) => {
      let filtered = storedSubmissions;
      if (query?.problemId) {
        filtered = filtered.filter((s) => s.problemId === query.problemId);
      }
      if (query?.$or) {
        filtered = filtered.filter((s) => !s.externalSubmissionId);
      }
      return {
        sort: jest.fn().mockImplementation((sortSpec) => {
          const sorted = [...filtered].sort((a, b) => {
            const dir = sortSpec?.timestamp === -1 ? -1 : 1;
            return dir * (new Date(a.timestamp) - new Date(b.timestamp));
          });
          return {
            select: () => ({ lean: async () => sorted }),
            then: (resolve, reject) => Promise.resolve(sorted).then(resolve, reject),
          };
        }),
      };
    });
    jest.spyOn(Submission, 'findOne').mockImplementation(({ problemId }) => ({
      sort: () => ({
        select: () => ({
          lean: async () => {
            const matching = storedSubmissions
              .filter((s) => s.problemId === problemId)
              .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            return matching[0] || null;
          },
        }),
      }),
    }));
    jest.spyOn(Submission, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
      const doc = storedSubmissions.find((s) => s._id === filter._id);
      if (doc) {
        Object.assign(doc, update.$set);
      }
      return doc;
    });
    jest.spyOn(Submission, 'create').mockImplementation(async (data) => {
      const doc = { _id: `manual-${data.problemId}-${storedSubmissions.length}`, ...data };
      storedSubmissions.push(doc);
      return doc;
    });
    jest.spyOn(Submission, 'deleteMany').mockImplementation(async ({ _id }) => {
      const ids = _id?.$in || [];
      for (let i = storedSubmissions.length - 1; i >= 0; i--) {
        if (ids.includes(storedSubmissions[i]._id)) storedSubmissions.splice(i, 1);
      }
      return { deletedCount: ids.length };
    });

    // Step 1: Initial state — A solved during, B unattempted, C upsolved via external OK
    let list = await upsolvingService.getUpsolveList(userId, contestId);
    expect(list.solvedDuringContest.map((p) => p.problemId)).toEqual(['A']);
    expect(list.unattempted.map((p) => p.problemId)).toEqual(['B']);
    expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['C']);
    expect(list.totalAttempts).toBe(2);

    // Step 2: B Unattempted -> Solved (manual override must NOT inflate external attempt count)
    await upsolvingService.updateSolveStatus(userId, contestId, 'B', 'solved', false);
    list = await upsolvingService.getUpsolveList(userId, contestId);
    expect(list.unattempted).toHaveLength(0);
    expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['B', 'C']);
    expect(list.upsolvedAfter.find((p) => p.problemId === 'B').attempts).toBe(0);
    expect(list.totalAttempts).toBe(2);

    // Step 3: B Solved -> Unsolved, and C (has external OK) -> Unsolved without deleting external OK
    await upsolvingService.updateSolveStatus(userId, contestId, 'B', 'unsolved', false);
    await upsolvingService.updateSolveStatus(userId, contestId, 'C', 'unsolved', false);
    list = await upsolvingService.getUpsolveList(userId, contestId);
    expect(list.upsolvedAfter).toHaveLength(0);
    expect(list.unsolved.map((p) => p.problemId)).toEqual(['B', 'C']);
    expect(list.unsolved.find((p) => p.problemId === 'C').attempts).toBe(1);
    expect(storedSubmissions.find((s) => s.externalSubmissionId === '123457')).toBeDefined();

    // Step 4: B Unsolved -> Solved (and repeated toggles)
    await upsolvingService.updateSolveStatus(userId, contestId, 'B', 'solved', false);
    await upsolvingService.updateSolveStatus(userId, contestId, 'B', 'unsolved', false);
    await upsolvingService.updateSolveStatus(userId, contestId, 'B', 'solved', false);
    list = await upsolvingService.getUpsolveList(userId, contestId);
    expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']);
    expect(list.unsolved.map((p) => p.problemId)).toEqual(['C']);
    expect(list.upsolvedAfter.find((p) => p.problemId === 'B').attempts).toBe(0);

    // Step 5: During-contest AC (A) followed by manual Unsolved keeps A in solvedDuringContest and external AC intact
    await upsolvingService.updateSolveStatus(userId, contestId, 'A', 'unsolved', false);
    list = await upsolvingService.getUpsolveList(userId, contestId);
    expect(list.solvedDuringContest.map((p) => p.problemId)).toEqual(['A']);
    expect(list.solvedDuringContest.find((p) => p.problemId === 'A').attempts).toBe(1);
    expect(storedSubmissions.find((s) => s.externalSubmissionId === '123456')).toBeDefined();

    // Step 6: Multiple legacy duplicate manual documents on C are consolidated to 1 without deleting ext2
    storedSubmissions.push({
      _id: 'legacy-dup-C',
      userId,
      contestId,
      problemId: 'C',
      verdict: 'OK',
      isDuringContest: false,
      timestamp: new Date('2025-01-02T12:00:00.000Z'),
    });
    await upsolvingService.updateSolveStatus(userId, contestId, 'C', 'unsolved', false);
    const manualC = storedSubmissions.filter((s) => s.problemId === 'C' && !s.externalSubmissionId);
    expect(manualC).toHaveLength(1);
    expect(storedSubmissions.find((s) => s.externalSubmissionId === '123457')).toBeDefined();
  });

  it('getUserUpsolveStats pipeline aligns with getUpsolveList on contest startTime/endTime and _isDuringValid', async () => {
    const aggSpy = jest.spyOn(Submission, 'aggregate').mockResolvedValue([
      { totalSolvedDuringContest: 1, totalUpsolved: 1, totalUnsolved: 1, contestIds: ['c1'] },
    ]);

    const res = await upsolvingService.getUserUpsolveStats('507f1f77bcf86cd799439011');
    expect(res).toEqual({
      totalContests: 1,
      totalSolvedDuringContest: 1,
      totalUpsolved: 1,
      totalUnsolved: 1,
    });

    const pipeline = aggSpy.mock.calls[0][0];
    const lookupStage = pipeline.find((s) => s.$lookup && s.$lookup.from === 'contests');
    const addFieldsStage = pipeline.find((s) => s.$addFields && s.$addFields._isDuringValid);
    expect(lookupStage).toBeDefined();
    expect(addFieldsStage).toBeDefined();
    expect(JSON.stringify(pipeline)).toContain('$contest.startTime');
    expect(JSON.stringify(pipeline)).toContain('$contest.duration');
  });

  it('handles concurrent identical externalSubmissionId E11000 safely while never swallowing userId_1_contestId_1_problemId_1 errors', async () => {
    const extDupErr = Object.assign(
      new Error('E11000 duplicate key error collection: submissions index: userId_1_externalSubmissionId_1_contestId_1 dup key'),
      {
        code: 11000,
        writeErrors: [
          {
            code: 11000,
            index: 1,
            errmsg: 'E11000 duplicate key error collection: test.submissions index: userId_1_externalSubmissionId_1_contestId_1 dup key',
          },
        ],
        result: { upsertedCount: 1, modifiedCount: 0, matchedCount: 0 },
      }
    );

    const bulkSpy = jest
      .spyOn(Submission, 'bulkWrite')
      .mockRejectedValueOnce(extDupErr)
      .mockResolvedValueOnce({ upsertedCount: 0, modifiedCount: 1, matchedCount: 1 });

    const res = await upsolvingService.persistExternalSubmissions('userRace', [
      {
        internalContestId: 'contest1',
        submissionId: 1001,
        problem: { index: 'A' },
        verdict: 'WRONG_ANSWER',
        participantType: 'CONTESTANT',
        timestamp: '2025-01-10T10:00:00.000Z',
      },
      {
        internalContestId: 'contest1',
        submissionId: 1002,
        problem: { index: 'A' },
        verdict: 'OK',
        participantType: 'CONTESTANT',
        timestamp: '2025-01-10T10:05:00.000Z',
      },
    ]);

    expect(bulkSpy).toHaveBeenCalledTimes(2);
    expect(bulkSpy.mock.calls[1][0]).toHaveLength(1);
    expect(bulkSpy.mock.calls[1][0][0].updateOne.filter.externalSubmissionId).toBe('1002');
    expect(res).toMatchObject({ upsertedCount: 1, modifiedCount: 1 });

    // Must NOT swallow legacy unique problem index E11000
    const problemIdxErr = Object.assign(
      new Error('E11000 duplicate key error collection: submissions index: userId_1_contestId_1_problemId_1 dup key'),
      {
        code: 11000,
        writeErrors: [
          {
            code: 11000,
            index: 1,
            errmsg: 'E11000 duplicate key error collection: test.submissions index: userId_1_contestId_1_problemId_1 dup key',
          },
        ],
      }
    );
    bulkSpy.mockRejectedValueOnce(problemIdxErr);

    await expect(
      upsolvingService.persistExternalSubmissions('userRace', [
        {
          internalContestId: 'contest1',
          submissionId: 2001,
          problem: { index: 'B' },
          verdict: 'WRONG_ANSWER',
          participantType: 'CONTESTANT',
          timestamp: '2025-01-10T10:00:00.000Z',
        },
        {
          internalContestId: 'contest1',
          submissionId: 2002,
          problem: { index: 'B' },
          verdict: 'OK',
          participantType: 'CONTESTANT',
          timestamp: '2025-01-10T10:05:00.000Z',
        },
      ])
    ).rejects.toThrow(/userId_1_contestId_1_problemId_1/);
  });
});
