const axios = require('axios');
const leetcodeService = require('../../src/services/platforms/leetcode.service');
const codechefService = require('../../src/services/platforms/codechef.service');
const dataSyncService = require('../../src/services/dataSync.service');
const UserStats = require('../../src/models/UserStats');
const Contest = require('../../src/models/Contest');
const contestController = require('../../src/controllers/contest.controller');

describe('CCA-102 & CCA-105: Platform Stats Normalization, Aggregation & Contest Lookup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('LeetCode fetchProfile uses canonical titleSlug when present and computes ratingChange chronologically', async () => {
    jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
      if (body.query.includes('getUserProfile')) {
        return {
          data: {
            data: {
              matchedUser: {
                username: 'lc_user',
                submitStatsGlobal: { acSubmissionNum: [] },
                tagProblemCounts: {},
              },
            },
          },
        };
      }
      return {
        data: {
          data: {
            userContestRanking: { rating: 1850 },
            userContestRankingHistory: [
              {
                attended: true,
                rating: 1850,
                ranking: 450,
                contest: { title: 'Weekly Contest 401', titleSlug: 'weekly-contest-401', startTime: 1717296000 },
              },
              {
                attended: true,
                rating: 1720,
                ranking: 900,
                contest: { title: 'Weekly Contest 400', titleSlug: 'weekly-contest-400', startTime: 1716691200 },
              },
              {
                attended: false,
                rating: 1720,
                ranking: 0,
                contest: { title: 'Biweekly Contest 130', titleSlug: 'biweekly-contest-130', startTime: 1716086400 },
              },
            ],
          },
        },
      };
    });

    const profile = await leetcodeService.fetchProfile('lc_user');
    expect(profile.status).toBe('success');
    expect(profile.contests).toHaveLength(2);
    expect(profile.contests[0]).toMatchObject({
      contestId: 'weekly-contest-400',
      newRating: 1720,
      oldRating: 0,
      ratingChange: 0,
    });
    expect(profile.contests[1]).toMatchObject({
      contestId: 'weekly-contest-401',
      newRating: 1850,
      oldRating: 1720,
      ratingChange: 130,
    });
  });

  it('LeetCode contest ID derivation handles Weekly, Biweekly, non-ASCII, similar titles, and missing fields safely', async () => {
    jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
      if (body.query.includes('getUserProfile')) {
        return {
          data: {
            data: {
              matchedUser: {
                username: 'lc_edge',
                submitStatsGlobal: { acSubmissionNum: [] },
                tagProblemCounts: {},
              },
            },
          },
        };
      }
      return {
        data: {
          data: {
            userContestRanking: { rating: 1900 },
            userContestRankingHistory: [
              {
                attended: true,
                rating: 1550,
                ranking: 1000,
                contest: { title: 'Weekly Contest 400', startTime: 1716691200 },
              },
              {
                attended: true,
                rating: 1600,
                ranking: 800,
                contest: { title: 'Biweekly Contest 130', startTime: 1716086400 },
              },
              {
                attended: true,
                rating: 1650,
                ranking: 700,
                contest: { title: '第 300 场周赛', startTime: 1656815400 },
              },
              {
                attended: true,
                rating: 1700,
                ranking: 600,
                contest: { title: '2024 Special Contest!', startTime: 1700000000 },
              },
              {
                attended: true,
                rating: 1750,
                ranking: 500,
                contest: { title: '2024 Special Contest?', startTime: 1700604800 },
              },
              {
                attended: true,
                rating: 1775,
                ranking: 450,
                contest: { title: null, startTime: 1701209600 },
              },
              {
                attended: true,
                rating: 1800,
                ranking: 400,
                contest: { title: 'Unusual Title Without Timestamp', startTime: null },
              },
              {
                attended: true,
                rating: 1825,
                ranking: 350,
                contest: { title: null, startTime: null },
              },
            ],
          },
        },
      };
    });

    const profile = await leetcodeService.fetchProfile('lc_edge');
    const ids = profile.contests.map((c) => c.contestId);

    expect(ids).toContain('weekly-contest-400');
    expect(ids).toContain('biweekly-contest-130');
    expect(ids).toContain('lc-1701209600');
    // Both non-ASCII and missing-title+missing-startTime edge cases handled safely
    expect(ids.some((id) => id.includes('1656815400'))).toBe(true);
    // Similar titles must not collide
    const specialIds = profile.contests
      .filter((c) => c.contestName.startsWith('2024 Special Contest'))
      .map((c) => c.contestId);
    expect(specialIds).toHaveLength(2);
    expect(new Set(specialIds).size).toBe(2);
    // Entry with neither title nor startTime must be omitted (never "undefined"/"null")
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
  });

  it('CodeChef fetchProfile extracts deterministic contestIds, oldRating, and ratingChange', async () => {
    const html = `
      <div class="rating-number">1910</div>
      <div>Highest Rating 1950</div>
      <script>
        var all_rating = [
          {"code":"START151","name":"Starters 151","rating":"1910","rank":"120","end_date":"2025-02-01 22:00:00"},
          {"code":"START150","name":"Starters 150","rating":"1820","rank":"250","end_date":"2025-01-25 22:00:00"}
        ];
      </script>
    `;
    jest.spyOn(axios, 'get').mockResolvedValue({ data: html });

    const profile = await codechefService.fetchProfile('cc_user');
    expect(profile.status).toBe('success');
    expect(profile.contests).toHaveLength(2);
    expect(profile.contests[0]).toMatchObject({
      contestId: 'START150',
      newRating: 1820,
      oldRating: 0,
      ratingChange: 0,
    });
    expect(profile.contests[1]).toMatchObject({
      contestId: 'START151',
      newRating: 1910,
      oldRating: 1820,
      ratingChange: 90,
    });
  });

  it('CodeChef fetchProfile handles valid, invalid, missing, and mixed end_date entries safely without inventing timestamps', async () => {
    const html = `
      <div class="rating-number">1880</div>
      <div>Highest Rating 1900</div>
      <script>
        var all_rating = [
          {"code":"START152","name":"Starters 152","rating":"1880","rank":"100","end_date":"2025-02-08 22:00:00"},
          {"code":"BAD_DATE_WITH_CODE","name":"Malformed Date","rating":"1850","rank":"140","end_date":"not-a-valid-date"},
          {"code":"MISSING_DATE","name":"Missing Date","rating":"1810","rank":"200","end_date":null},
          {"code":"","name":"No Code Invalid Date","rating":"1750","rank":"300","end_date":"invalid-date"},
          {"code":"START150","name":"Starters 150","rating":"1780","rank":"250","end_date":"2025-01-25 22:00:00"}
        ];
      </script>
    `;
    jest.spyOn(axios, 'get').mockResolvedValue({ data: html });

    const profile = await codechefService.fetchProfile('cc_edge');
    expect(profile.status).toBe('success');

    // "No Code Invalid Date" must be skipped because its date is essential to construct contestId
    expect(profile.contests.map((c) => c.contestId)).toEqual([
      'START150',
      'START152',
      'BAD_DATE_WITH_CODE',
      'MISSING_DATE',
    ]);

    // Valid dated contests retain chronological sorting and accurate ratingChange
    expect(profile.contests[0]).toMatchObject({
      contestId: 'START150',
      newRating: 1780,
      oldRating: 0,
      ratingChange: 0,
    });
    expect(profile.contests[1]).toMatchObject({
      contestId: 'START152',
      newRating: 1880,
      oldRating: 1780,
      ratingChange: 100,
    });

    // Invalid and missing dates do NOT invent timestamps
    expect(profile.contests[2].timestamp).toBeNull();
    expect(profile.contests[3].timestamp).toBeNull();
  });

  it('persistPlatformStats rejects missing/"undefined"/"null" contestIds and preserves distinct LC/CC records', async () => {
    const bulkSpy = jest.spyOn(UserStats, 'bulkUpsertStats').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

    const saved = await dataSyncService.persistPlatformStats('507f1f77bcf86cd799439011', {
      platform: 'leetcode',
      status: 'success',
      contests: [
        { contestId: undefined, contestName: 'Bad 1', rating: 1500, timestamp: '2024-06-01T00:00:00Z' },
        { contestId: 'undefined', contestName: 'Bad 2', rating: 1500, timestamp: '2024-06-01T00:00:00Z' },
        { contestId: null, contestName: 'Bad 3', rating: 1500, timestamp: '2024-06-01T00:00:00Z' },
        { contestId: '', contestName: 'Bad 4', rating: 1500, timestamp: '2024-06-01T00:00:00Z' },
        { contestId: 'weekly-contest-400', contestName: 'Weekly Contest 400', rating: 1700, rank: 500, timestamp: '2024-06-02T00:00:00Z' },
        { contestId: 'weekly-contest-401', contestName: 'Weekly Contest 401', rating: 1780, oldRating: 1700, ratingChange: 80, rank: 300, timestamp: 1717891200000 },
      ],
    });

    expect(saved).toBe(2);
    expect(bulkSpy).toHaveBeenCalledTimes(1);
    const persisted = bulkSpy.mock.calls[0][0];
    expect(persisted.map((d) => d.contestId)).toEqual(['weekly-contest-400', 'weekly-contest-401']);
  });

  it('persistPlatformStats validates timestamps strictly and rejects null, undefined, invalid strings, and missing timestamps', async () => {
    const bulkSpy = jest.spyOn(UserStats, 'bulkUpsertStats').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });
    const dateObj = new Date('2025-02-01T22:00:00.000Z');
    const numericTs = 1737842400000;

    const saved = await dataSyncService.persistPlatformStats('507f1f77bcf86cd799439011', {
      platform: 'codechef',
      status: 'success',
      contests: [
        { contestId: 'VALID_NUM', contestName: 'Valid Numeric', rating: 1700, timestamp: numericTs },
        { contestId: 'VALID_DATE', contestName: 'Valid Date', rating: 1750, timestamp: dateObj },
        { contestId: 'NULL_TS', contestName: 'Null TS', rating: 1900, timestamp: null },
        { contestId: 'UNDEF_TS', contestName: 'Undefined TS', rating: 1900, timestamp: undefined },
        { contestId: 'INVALID_STR', contestName: 'Invalid String', rating: 1900, timestamp: 'not-a-date' },
        { contestId: 'EMPTY_STR', contestName: 'Empty String', rating: 1900, timestamp: '   ' },
        { contestId: 'INVALID_DATE_OBJ', contestName: 'Invalid Date', rating: 1900, timestamp: new Date('invalid') },
        { contestId: 'MISSING_TS', contestName: 'Missing TS', rating: 1900 },
      ],
    });

    expect(saved).toBe(2);
    expect(bulkSpy).toHaveBeenCalledTimes(1);
    const persisted = bulkSpy.mock.calls[0][0];
    expect(persisted.map((d) => d.contestId)).toEqual(['VALID_NUM', 'VALID_DATE']);
    expect(persisted[0].timestamp).toEqual(new Date(numericTs));
    expect(persisted[1].timestamp).toEqual(dateObj);
  });

  it('CodeChef mixed valid/invalid/missing dates persist only valid records without synthesizing current date', async () => {
    const html = `
      <div class="rating-number">1880</div>
      <div>Highest Rating 1900</div>
      <script>
        var all_rating = [
          {"code":"START152","name":"Starters 152","rating":"1880","rank":"100","end_date":"2025-02-08 22:00:00"},
          {"code":"OLD_BAD_DATE","name":"Old Bad Date","rating":"1200","rank":"900","end_date":"bad-date"},
          {"code":"OLD_NO_DATE","name":"Old Missing Date","rating":"1100","rank":"950","end_date":null},
          {"code":"START150","name":"Starters 150","rating":"1780","rank":"250","end_date":"2025-01-25 22:00:00"}
        ];
      </script>
    `;
    jest.spyOn(axios, 'get').mockResolvedValue({ data: html });
    const bulkSpy = jest.spyOn(UserStats, 'bulkUpsertStats').mockResolvedValue({ upsertedCount: 2, modifiedCount: 0 });

    const profile = await codechefService.fetchProfile('cc_mixed');
    const saved = await dataSyncService.persistPlatformStats('507f1f77bcf86cd799439011', profile);

    expect(saved).toBe(2);
    const persisted = bulkSpy.mock.calls[0][0];
    expect(persisted.map((d) => d.contestId)).toEqual(['START150', 'START152']);
    expect(persisted.every((d) => d.timestamp instanceof Date && !Number.isNaN(d.timestamp.getTime()))).toBe(true);
  });

  it('UserStats.getStatsSummary sorts chronologically by timestamp before grouping $last', async () => {
    const aggSpy = jest.spyOn(UserStats, 'aggregate').mockResolvedValue([{ totalContests: 2, currentRating: 1650 }]);

    const summary = await UserStats.getStatsSummary('507f1f77bcf86cd799439011', 'codeforces');

    expect(summary).toEqual({ totalContests: 2, currentRating: 1650 });
    const pipeline = aggSpy.mock.calls[0][0];
    const sortIndex = pipeline.findIndex((s) => s.$sort && s.$sort.timestamp === 1);
    const groupIndex = pipeline.findIndex((s) => s.$group);
    expect(sortIndex).toBeGreaterThan(-1);
    expect(sortIndex).toBeLessThan(groupIndex);
  });

  it('contestController.getContestById preserves string slugs and codes for LeetCode and CodeChef', async () => {
    const findSpy = jest.spyOn(Contest, 'findByPlatformAndId').mockResolvedValue({
      platform: 'leetcode',
      contestId: 'weekly-contest-400',
      name: 'Weekly Contest 400',
    });

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await contestController.getContestById(
      { params: { contestId: 'weekly-contest-400' }, query: { platform: 'leetcode' } },
      res,
      jest.fn()
    );

    expect(findSpy).toHaveBeenCalledWith('leetcode', 'weekly-contest-400');

    findSpy.mockResolvedValueOnce({ platform: 'codechef', contestId: 'START150', name: 'Starters 150' });
    await contestController.getContestById(
      { params: { contestId: 'START150' }, query: { platform: 'codechef' } },
      res,
      jest.fn()
    );
    expect(findSpy).toHaveBeenCalledWith('codechef', 'START150');
  });
});
