const fs = require('fs');
const path = require('path');
const axios = require('axios');
const request = require('supertest');
const esbuild = require('../../client/node_modules/esbuild');

jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  return {
    ...actual,
    Worker: jest.fn((queueName, processor) => ({
      name: queueName,
      processor,
      on: jest.fn(),
      close: jest.fn(async () => {}),
    })),
  };
});

const createApp = require('../../src/app');
const Contest = require('../../src/models/Contest');
const Problem = require('../../src/models/Problem');
const Submission = require('../../src/models/Submission');
const User = require('../../src/models/User');
const upsolvingService = require('../../src/services/upsolving.service');
const codeforcesService = require('../../src/services/platforms/codeforces.service');
const leetcodeService = require('../../src/services/platforms/leetcode.service');
const codechefService = require('../../src/services/platforms/codechef.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');

function loadClientModule(relPath, customRequireMap = {}) {
  const absPath = path.join(CLIENT_ROOT, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const rewritten = source.replace(/import\.meta\.env/g, JSON.stringify({ VITE_API_URL: '/api' }));
  const { code } = esbuild.transformSync(rewritten, {
    loader: absPath.endsWith('.jsx') ? 'jsx' : 'js',
    format: 'cjs',
    target: 'node18',
    jsx: 'automatic',
  });

  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(customRequireMap, specifier)) {
      return customRequireMap[specifier];
    }
    try {
      return require(require.resolve(specifier, { paths: [path.dirname(absPath), path.join(CLIENT_ROOT, 'node_modules')] }));
    } catch {
      return require(specifier);
    }
  };

  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(localRequire, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

describe('Milestone 2 Track 6: Functional Upsolve (Service, API, Security & Frontend)', () => {
  beforeEach(async () => {
    await resetAllRateLimiters();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Problem classification, submission capability & duplicate prevention', () => {
    it('classifies solved_during, upsolved, attempted-unsolved, unattempted, and dedupes problem entries cleanly', async () => {
      const contest = {
        _id: '507f1f77bcf86cd799439101',
        contestId: '2060',
        name: 'Codeforces Round 998',
        platform: 'codeforces',
        startTime: new Date('2026-10-01T10:00:00Z'),
        duration: 7200,
      };
      jest.spyOn(Contest, 'findById').mockResolvedValue(contest);
      jest.spyOn(Problem, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { _id: 'p2', problemId: 'B', index: 'B', name: 'Prob B', platform: 'codeforces', difficulty: '1200' },
          { _id: 'p1', problemId: 'A', index: 'A', name: 'Prob A', platform: 'codeforces', difficulty: '800' },
          { _id: 'p1_dup', problemId: 'A', index: 'A', name: 'Prob A', platform: 'codeforces', difficulty: '800' },
          { _id: 'p3', problemId: 'C', index: 'C', name: 'Prob C', platform: 'codeforces', difficulty: '1600' },
          { _id: 'p4', problemId: 'D', index: 'D', name: 'Prob D', platform: 'codeforces', difficulty: '1900' },
        ]),
      });
      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { externalSubmissionId: '10', problemId: 'A', verdict: 'OK', isDuringContest: true, timestamp: new Date('2026-10-01T10:15:00Z') },
          { externalSubmissionId: '11', problemId: 'B', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2026-10-01T10:40:00Z') },
          { externalSubmissionId: '12', problemId: 'B', verdict: 'OK', isDuringContest: false, timestamp: new Date('2026-10-02T09:00:00Z') },
          { externalSubmissionId: '13', problemId: 'C', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2026-10-01T11:20:00Z') },
        ]),
      });

      const list = await upsolvingService.getUpsolveList('507f1f77bcf86cd799439001', contest._id, {
        activeHandle: 'alice_cf',
      });

      expect(list.available).toBe(true);
      expect(list.submissionHistoryAvailable).toBe(true);
      expect(list.totalProblems).toBe(4);
      expect(list.solvedDuringContest.map((p) => p.problemId)).toEqual(['A']);
      expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['B']);
      expect(list.unsolved.map((p) => p.problemId)).toEqual(['C']);
      expect(list.unattempted.map((p) => p.problemId)).toEqual(['D']);
      expect(list.unknownStatus).toEqual([]);
      expect(list.totalAttempts).toBe(4);
    });

    it('treats missing submission history (LeetCode/CodeChef/unconfigured CF handle) as unknownStatus instead of falsely unattempted', async () => {
      const lcContest = {
        _id: '507f1f77bcf86cd799439102',
        contestId: 'weekly-contest-430',
        name: 'Weekly Contest 430',
        platform: 'leetcode',
        startTime: new Date('2026-10-05T02:30:00Z'),
        duration: 5400,
      };
      jest.spyOn(Contest, 'findById').mockResolvedValue(lcContest);
      jest.spyOn(Problem, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { _id: 'lc1', problemId: 'Q1', index: 'Q1', name: 'Two Sum Plus', platform: 'leetcode', url: 'https://leetcode.com/problems/two-sum-plus/' },
          { _id: 'lc2', problemId: 'Q2', index: 'Q2', name: 'Tree Paths', platform: 'leetcode', url: 'https://leetcode.com/problems/tree-paths/' },
        ]),
      });
      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { externalSubmissionId: undefined, problemId: 'Q1', verdict: 'OK', isDuringContest: false, timestamp: new Date('2026-10-06T00:00:00Z') },
        ]),
      });

      const list = await upsolvingService.getUpsolveList('507f1f77bcf86cd799439001', lcContest._id);
      expect(list.available).toBe(true);
      expect(list.submissionHistoryAvailable).toBe(false);
      expect(list.submissionHistoryReason).toMatch(/LeetCode/i);
      expect(list.upsolvedAfter.map((p) => p.problemId)).toEqual(['Q1']);
      expect(list.unattempted).toEqual([]);
      expect(list.unknownStatus.map((p) => p.problemId)).toEqual(['Q2']);
    });

    it('syncContestProblems uses proper platform URLs, avoids fake problem timestamps, and preserves manual data on submission failure', async () => {
      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439001',
        platformHandles: { codeforces: 'alice_cf', leetcode: '', codechef: '' },
        handles: { codeforces: 'alice_cf', leetcode: '' },
      });
      jest.spyOn(Contest, 'findOne').mockReturnValue({
        select: () => ({ lean: async () => null }),
      });
      jest.spyOn(Contest, 'findOneAndUpdate').mockResolvedValue({
        _id: '507f1f77bcf86cd799439103',
        contestId: 'weekly-contest-430',
        name: 'Weekly Contest 430',
        platform: 'leetcode',
        startTime: new Date('2026-10-05T02:30:00Z'),
      });
      jest.spyOn(leetcodeService, 'getContestDetailsAndProblems').mockResolvedValue({
        contest: {
          platform: 'leetcode',
          contestId: 'weekly-contest-430',
          name: 'Weekly Contest 430',
          startTime: '2026-10-05T02:30:00.000Z',
          duration: 5400,
        },
        problems: [
          { contestId: 'weekly-contest-430', index: 'Q1', name: 'Find Peak', slug: 'find-peak', rating: null },
        ],
      });
      const probBulkSpy = jest.spyOn(Problem, 'bulkWrite').mockResolvedValue({ upsertedCount: 1 });

      const res = await upsolvingService.syncContestProblems('507f1f77bcf86cd799439001', 'leetcode', 'weekly-contest-430');
      expect(res.problemsAdded).toBe(1);
      expect(res.submissionSyncWarning).toMatch(/LeetCode/i);
      const savedOp = probBulkSpy.mock.calls[0][0][0].updateOne;
      expect(savedOp.update.$set.url).toBe('https://leetcode.com/problems/find-peak/');
      expect(savedOp.update.$set.difficulty).toBe('');

      // Live/non-ended contest cannot be synced for upsolve
      jest.spyOn(Contest, 'findOne').mockReturnValueOnce({
        select: () => ({
          lean: async () => ({
            _id: 'live1',
            contestId: '2999',
            platform: 'codeforces',
            startTime: new Date(Date.now() - 10000),
            duration: 7200,
          }),
        }),
      });
      await expect(
        upsolvingService.syncContestProblems('507f1f77bcf86cd799439001', 'codeforces', '2999')
      ).rejects.toMatchObject({ statusCode: 400 });

      // Codeforces external submission API failure returns warning while keeping synced problem list intact
      jest.spyOn(Contest, 'findOne').mockReturnValue({
        select: () => ({
          lean: async () => ({
            _id: '507f1f77bcf86cd799439104',
            contestId: '2050',
            platform: 'codeforces',
            name: 'CF Round 2050',
            startTime: new Date('2026-10-01T10:00:00Z'),
            duration: 7200,
          }),
        }),
      });
      jest.spyOn(codeforcesService, 'getContestDetailsAndProblems').mockResolvedValue({
        contest: { platform: 'codeforces', contestId: '2050', name: 'CF Round 2050', startTime: '2026-10-01T10:00:00Z', duration: 7200 },
        problems: [{ contestId: '2050', index: 'A', name: 'Prob A', rating: 800 }],
      });
      jest.spyOn(codeforcesService, 'getUserContestSubmissions').mockRejectedValue(new Error('CF API 503'));
      const cfSync = await upsolvingService.syncContestProblems('507f1f77bcf86cd799439001', 'codeforces', '2050');
      expect(cfSync.problemsAdded).toBe(1);
      expect(cfSync.submissionSyncWarning).toMatch(/CF API 503/);
    });
  });

  describe('2. Recommendations filtering, sorting, pagination & ownership security', () => {
    it('filters by status/difficulty/search before pagination, excludes solved & unknown-history problems, and sorts deterministically', async () => {
      const cf1 = { _id: '507f1f77bcf86cd799439201', contestId: '2050', name: 'CF 2050', platform: 'codeforces', startTime: new Date('2026-10-10T10:00:00Z'), duration: 7200 };
      const lc1 = { _id: '507f1f77bcf86cd799439202', contestId: 'weekly-430', name: 'LC 430', platform: 'leetcode', startTime: new Date('2026-10-12T02:30:00Z'), duration: 5400 };

      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: () => ({
          lean: async () => [
            // Solved during CF 2050 A (excluded from recommendations)
            { contestId: cf1._id, externalSubmissionId: '1', problemId: 'A', handle: 'alice_cf', verdict: 'OK', isDuringContest: true, timestamp: new Date('2026-10-10T10:15:00Z') },
            // Attempted & unsolved B (priority 1)
            { contestId: cf1._id, externalSubmissionId: '2', problemId: 'B', handle: 'alice_cf', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2026-10-10T10:45:00Z') },
            // LeetCode Q1 manual unsolved (included as attempted/unsolved=1); Q2 untouched stays unknown (excluded)
            { contestId: lc1._id, problemId: 'Q1', verdict: 'MANUAL_UNSOLVED', isDuringContest: false, timestamp: new Date('2026-10-13T10:00:00Z') },
          ],
        }),
      });
      jest.spyOn(Contest, 'find').mockReturnValue({
        select: () => ({ lean: async () => [cf1, lc1] }),
      });
      jest.spyOn(Problem, 'find').mockReturnValue({
        sort: () => ({
          lean: async () => [
            { _id: 'pa', contestId: cf1._id, problemId: 'A', index: 'A', name: 'Alpha', platform: 'codeforces', difficulty: '800' },
            { _id: 'pb', contestId: cf1._id, problemId: 'B', index: 'B', name: 'Beta Graph', platform: 'codeforces', difficulty: '1400' },
            { _id: 'pc', contestId: cf1._id, problemId: 'C', index: 'C', name: 'Gamma DP', platform: 'codeforces', difficulty: '1900' },
            { _id: 'pd', contestId: cf1._id, problemId: 'D', index: 'D', name: 'Delta Unrated', platform: 'codeforces', difficulty: '' },
            { _id: 'lq1', contestId: lc1._id, problemId: 'Q1', index: 'Q1', name: 'LC Tagged Unsolved', platform: 'leetcode', difficulty: '' },
            { _id: 'lq2', contestId: lc1._id, problemId: 'Q2', index: 'Q2', name: 'LC Unknown Status', platform: 'leetcode', difficulty: '' },
          ],
        }),
      });

      // No contestId selected -> returns empty without global fallback
      const emptyGlobal = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        page: 1,
        limit: 10,
      });
      expect(emptyGlobal.total).toBe(0);
      expect(emptyGlobal.recommendations).toEqual([]);

      // Contest-scoped CF recommendations: B (unsolved) then C, D (unattempted); A (solved) and LC Q1 excluded
      const cfRecs = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        contestId: cf1._id,
        platform: 'codeforces',
        page: 1,
        limit: 10,
      });
      expect(cfRecs.total).toBe(3);
      expect(cfRecs.recommendations.map((r) => `${r.problemId}:${r.status}`)).toEqual([
        'B:unsolved',
        'C:unattempted',
        'D:unattempted',
      ]);

      // Contest-scoped LC recommendations: only Q1 (MANUAL_UNSOLVED), Q2 (unknown) excluded
      const lcRecs = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        contestId: lc1._id,
        platform: 'leetcode',
        page: 1,
        limit: 10,
      });
      expect(lcRecs.total).toBe(1);
      expect(lcRecs.recommendations.map((r) => `${r.problemId}:${r.status}`)).toEqual(['Q1:unsolved']);

      // Difficulty + search filter + pagination on CF contest
      const hardRecs = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        contestId: cf1._id,
        platform: 'codeforces',
        difficulty: 'hard',
        search: 'dp',
        page: 1,
        limit: 1,
      });
      expect(hardRecs.total).toBe(1);
      expect(hardRecs.recommendations[0].problemId).toBe('C');

      // Paginated page 2 slice on CF contest
      const p2 = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        contestId: cf1._id,
        page: 2,
        limit: 2,
      });
      expect(p2.recommendations.map((r) => r.problemId)).toEqual(['D']);
    });

    it('enforces Joi validation, user isolation against spoofed params, and clears user cache on mutations', async () => {
      const app = createApp();
      const authUserId = '507f1f77bcf86cd799439001';
      const victimUserId = '507f1f77bcf86cd799439999';
      const contestId = '507f1f77bcf86cd799439101';

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: authUserId,
          id: authUserId,
          email: 'u@example.com',
          username: 'u1',
          isActive: true,
          isVerified: true,
          tokenVersion: 0,
        }),
      });
      const token = generateAuthTokens({ _id: authUserId, email: 'u@example.com', username: 'u1', tokenVersion: 0 }).accessToken;

      // Validation rejects malformed query/params/body
      expect((await request(app).get('/api/upsolve/recommendations?platform=topcoder').set('Authorization', `Bearer ${token}`)).status).toBe(422);
      expect((await request(app).get('/api/upsolve/recommendations?page=0').set('Authorization', `Bearer ${token}`)).status).toBe(422);
      expect((await request(app).get('/api/upsolve/recommendations?sortBy=evil').set('Authorization', `Bearer ${token}`)).status).toBe(422);
      expect((await request(app).put(`/api/upsolve/${contestId}/A`).set('Authorization', `Bearer ${token}`).send({ status: 'hacked' })).status).toBe(422);

      const recSpy = jest.spyOn(upsolvingService, 'getUpsolveRecommendations').mockResolvedValue({
        recommendations: [],
        total: 0,
        page: 1,
        limit: 20,
        totalPages: 1,
      });
      // Unrecognized/spoofed userId stripped by Joi validation; service receives authenticated authUserId only
      const recRes = await request(app)
        .get(`/api/upsolve/recommendations?platform=codeforces&status=unsolved&userId=${victimUserId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(recRes.status).toBe(200);
      expect(recSpy).toHaveBeenCalledWith(
        authUserId,
        expect.not.objectContaining({ userId: victimUserId })
      );

      // Mutation clears user cache & uses authenticated authUserId exclusively
      const updateSpy = jest.spyOn(upsolvingService, 'updateSolveStatus').mockResolvedValue({ _id: 'sub1', verdict: 'OK' });
      const clearUserCacheSpy = jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();
      const putRes = await request(app)
        .put(`/api/upsolve/${contestId}/A`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'solved', userId: victimUserId });
      expect(putRes.status).toBe(200);
      expect(updateSpy).toHaveBeenCalledWith(authUserId, contestId, 'A', 'solved', false);
      expect(clearUserCacheSpy).toHaveBeenCalledWith(authUserId);
    });
  });

  describe('3. Frontend upsolveUtils & UpsolvePage request races, toggles, and states', () => {
    function loadUpsolveUtils() {
      const contestUtils = loadClientModule('src/utils/contestUtils.js');
      return loadClientModule('src/utils/upsolveUtils.js', { './contestUtils': contestUtils });
    }

    it('filterEndedContests and resolveProblemUrl handle boundaries and safe URL construction', () => {
      const utils = loadUpsolveUtils();
      const nowMs = new Date('2026-12-24T12:00:00Z').getTime();

      const ended = utils.filterEndedContests(
        [
          { _id: 'ended', startTime: '2026-12-24T10:00:00Z', duration: 7200 },
          { _id: 'live', startTime: '2026-12-24T11:00:00Z', duration: 7200 },
          { _id: 'bad', startTime: null, duration: 7200 },
        ],
        nowMs
      );
      expect(ended.map((c) => c._id)).toEqual(['ended']);

      expect(utils.resolveProblemUrl({ platform: 'codeforces', problemId: 'C' }, { platform: 'codeforces', contestId: '2050' })).toBe(
        'https://codeforces.com/contest/2050/problem/C'
      );
      expect(utils.resolveProblemUrl({ platform: 'leetcode', problemId: 'Q1', url: 'https://leetcode.com/problems/two-sum/' }, {})).toBe(
        'https://leetcode.com/problems/two-sum/'
      );
      expect(utils.resolveProblemUrl({ platform: 'leetcode', problemId: 'Q1', url: 'javascript:alert(1)' }, {})).toBe('');
    });

    function mountUpsolvePage({
      getContestsImpl,
      getStatsImpl,
      getUpsolveListImpl,
      getRecommendationsImpl,
      updateSolveStatusImpl = jest.fn(async () => ({ data: { submission: {} } })),
      syncContestImpl = jest.fn(async () => ({ data: { success: true } })),
      getPublicContestsImpl = jest.fn(async () => ({ data: { contests: [] } })),
    }) {
      const stateSlots = [];
      const refSlots = [];
      const effectSlots = [];
      const memoSlots = [];

      const shallowEqualDeps = (a, b) => {
        if (!a || !b || a.length !== b.length) return false;
        return a.every((v, i) => Object.is(v, b[i]));
      };

      const utils = loadUpsolveUtils();
      const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() };
      const PassthroughComp = (props) => ({ type: props.id || 'comp', props });
      const FragmentSym = Symbol('Fragment');

      let cursor = { s: 0, r: 0, e: 0, m: 0 };
      let currentTree = null;
      let isMounted = true;
      let pendingRender = false;

      const mockReact = {
        Fragment: FragmentSym,
        useState: (init) => {
          const idx = cursor.s++;
          if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init;
          const setter = (valOrFn) => {
            const nextVal = typeof valOrFn === 'function' ? valOrFn(stateSlots[idx]) : valOrFn;
            if (!Object.is(stateSlots[idx], nextVal)) {
              stateSlots[idx] = nextVal;
              if (isMounted && !pendingRender) {
                pendingRender = true;
                queueMicrotask(() => {
                  pendingRender = false;
                  if (isMounted) renderCycle();
                });
              }
            }
          };
          return [stateSlots[idx], setter];
        },
        useRef: (init) => {
          const idx = cursor.r++;
          if (!(idx in refSlots)) refSlots[idx] = { current: init };
          return refSlots[idx];
        },
        useEffect: (cb, deps) => {
          const idx = cursor.e++;
          effectSlots[idx] = { ...(effectSlots[idx] || {}), pendingCb: cb, deps };
        },
        useCallback: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) memoSlots[idx] = { val: fn, deps };
          return memoSlots[idx].val;
        },
        useMemo: (fn, deps) => {
          const idx = cursor.m++;
          const prev = memoSlots[idx];
          if (!prev || !shallowEqualDeps(prev.deps, deps)) memoSlots[idx] = { val: fn(), deps };
          return memoSlots[idx].val;
        },
      };

      const jsxRuntime = {
        Fragment: FragmentSym,
        jsx: (type, props, key) => (typeof type === 'function' ? type({ ...props, key }) : { type, props, key }),
        jsxs: (type, props, key) => (typeof type === 'function' ? type({ ...props, key }) : { type, props, key }),
      };

      const UpsolvePage = loadClientModule('src/pages/UpsolvePage.jsx', {
        react: mockReact,
        'react/jsx-runtime': jsxRuntime,
        'react/jsx-dev-runtime': jsxRuntime,
        '../api': {
          upsolveAPI: {
            getContests: getContestsImpl,
            getStats: getStatsImpl,
            getUpsolveList: getUpsolveListImpl,
            getRecommendations: getRecommendationsImpl,
            updateSolveStatus: updateSolveStatusImpl,
            syncContest: syncContestImpl,
          },
          contestAPI: {
            getContests: getPublicContestsImpl,
          },
        },
        '../utils/upsolveUtils': utils,
        '../components/ui': {
          Alert: PassthroughComp,
          Badge: PassthroughComp,
          Button: PassthroughComp,
          Card: PassthroughComp,
          CustomDropdown: PassthroughComp,
          EmptyState: PassthroughComp,
          ErrorBanner: PassthroughComp,
          PageLoader: PassthroughComp,
          PlatformBadge: PassthroughComp,
          useToast: () => mockToast,
        },
      }).default;

      function renderCycle() {
        cursor = { s: 0, r: 0, e: 0, m: 0 };
        currentTree = UpsolvePage();
        for (let i = 0; i < effectSlots.length; i++) {
          const slot = effectSlots[i];
          if (!slot || !slot.pendingCb) continue;
          if (!slot.hasRun || !shallowEqualDeps(slot.lastDeps, slot.deps)) {
            if (typeof slot.cleanup === 'function') slot.cleanup();
            slot.cleanup = slot.pendingCb();
            slot.lastDeps = slot.deps;
            slot.hasRun = true;
          }
          slot.pendingCb = null;
        }
      }

      renderCycle();

      function walkAll(node, pred, out = []) {
        if (!node || typeof node !== 'object') return out;
        if (pred(node)) out.push(node);
        if (node.props && pred(node.props)) out.push(node.props);
        if (Array.isArray(node)) node.forEach((n) => walkAll(n, pred, out));
        if (node.props?.children) walkAll(node.props.children, pred, out);
        if (node.children) walkAll(node.children, pred, out);
        return out;
      }

      return {
        findAll: (pred) => walkAll(currentTree, pred),
        flushMicrotasks: async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        },
        getStateSnapshot: () => ({
          contests: stateSlots[0],
          selectedContest: stateSlots[1],
          upsolveData: stateSlots[2],
          stats: stateSlots[3],
          loading: stateSlots[4],
          hasLoadedInitial: stateSlots[5],
          initialError: stateSlots[6],
          listError: stateSlots[8],
          togglingProblemKeys: stateSlots[9],
        }),
        toast: mockToast,
        unmount: () => {
          isMounted = false;
          for (const slot of effectSlots) {
            if (slot && typeof slot.cleanup === 'function') slot.cleanup();
          }
        },
      };
    }

    it('rejects stale recommendation/contest-tab responses and prevents duplicate toggle clicks while updating on success', async () => {
      const recDeferreds = {};
      const recMock = jest.fn((params) => {
        let resolve;
        const p = new Promise((res) => { resolve = res; });
        recDeferreds[`${params.contestId}:${params.platform}:${params.page}`] = { resolve };
        return p;
      });

      const listDeferreds = {};
      const listMock = jest.fn((cid) => {
        let resolve;
        const p = new Promise((res) => { resolve = res; });
        listDeferreds[cid] = { resolve };
        return p;
      });

      let resolveToggle;
      const updateMock = jest.fn(() => new Promise((res) => { resolveToggle = res; }));

      const h = mountUpsolvePage({
        getContestsImpl: jest.fn().mockResolvedValue({
          data: {
            contests: [
              { _id: 'c1', contestId: '2050', name: 'CF 2050', platform: 'codeforces' },
              { _id: 'c2', contestId: 'weekly-430', name: 'LC 430', platform: 'leetcode' },
            ],
          },
        }),
        getStatsImpl: jest.fn().mockResolvedValue({
          data: { totalContests: 2, totalSolvedDuringContest: 1, totalUpsolved: 0, totalUnsolved: 1 },
        }),
        getUpsolveListImpl: listMock,
        getRecommendationsImpl: recMock,
        updateSolveStatusImpl: updateMock,
      });
      await h.flushMicrotasks();

      // Fresh load: no contest selected and ZERO global recommendations calls
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(recMock).not.toHaveBeenCalled();

      // Select CF contest c1 while keeping its list/queue pending
      h.findAll((n) => n.role === 'tab' && JSON.stringify(n.children).includes('CF 2050'))[0].onClick();
      await h.flushMicrotasks();
      expect(recDeferreds['c1:codeforces:1']).toBeDefined();

      // Switch to contest tab c2 while c1 is still pending; resolve c2 first then stale c1 -> c2 stays active!
      h.findAll((n) => n.role === 'tab' && JSON.stringify(n.children).includes('LC 430'))[0].onClick();
      await h.flushMicrotasks();
      recDeferreds['c2:leetcode:1'].resolve({
        data: {
          recommendations: [{ contestId: 'c2', externalContestId: 'weekly-430', platform: 'leetcode', problemId: 'Q1', index: 'Q1', name: 'Fresh LC Rec', status: 'unsolved' }],
          total: 1,
          page: 1,
          totalPages: 1,
        },
      });
      recDeferreds['c1:codeforces:1'].resolve({
        data: {
          recommendations: [{ contestId: 'c1', externalContestId: '2050', platform: 'codeforces', problemId: 'A', index: 'A', name: 'Stale CF Rec', status: 'unsolved' }],
          total: 1,
          page: 1,
          totalPages: 1,
        },
      });
      listDeferreds.c2.resolve({
        data: {
          available: true,
          submissionHistoryAvailable: false,
          submissionHistoryReason: 'LeetCode unavailable',
          contest: { _id: 'c2', contestId: 'weekly-430', name: 'LC 430', platform: 'leetcode' },
          totalProblems: 1,
          solvedDuringContest: [],
          upsolvedAfter: [],
          unsolved: [],
          unattempted: [],
          unknownStatus: [{ problemId: 'Q1', index: 'Q1', name: 'LC Unknown Problem', status: 'unknown' }],
        },
      });
      listDeferreds.c1.resolve({
        data: {
          available: true,
          contest: { _id: 'c1', name: 'Stale CF 2050', platform: 'codeforces' },
          totalProblems: 1,
          unsolved: [{ problemId: 'A', name: 'Stale CF Prob' }],
        },
      });
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBe('c2');
      expect(h.getStateSnapshot().upsolveData.unknownStatus[0].name).toBe('LC Unknown Problem');
      expect(JSON.stringify(h.findAll((n) => n.id === 'upsolve-recommendations-section'))).toContain('Fresh LC Rec');
      expect(JSON.stringify(h.findAll((n) => n.id === 'upsolve-recommendations-section'))).not.toContain('Stale CF Rec');

      // Duplicate toggle clicks on Q1 fire only ONE API call until resolved; if switched away before toggle resolves, old contest doesn't overwrite new!
      const toggleBtn = h.findAll((n) => n['aria-label'] === 'Mark Solved for LC Unknown Problem')[0];
      toggleBtn.onClick();
      toggleBtn.onClick();
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock).toHaveBeenCalledWith('c2', 'Q1', { status: 'solved', solvedDuringContest: false });

      resolveToggle({ data: { submission: { verdict: 'OK' } } });
      await h.flushMicrotasks();
      recDeferreds['c2:leetcode:1'].resolve({
        data: { recommendations: [], total: 0, page: 1, totalPages: 1 },
      });
      listDeferreds.c2.resolve({
        data: {
          available: true,
          submissionHistoryAvailable: false,
          contest: { _id: 'c2', name: 'LC 430', platform: 'leetcode' },
          totalProblems: 1,
          upsolvedAfter: [{ problemId: 'Q1', index: 'Q1', name: 'LC Unknown Problem' }],
          unknownStatus: [],
        },
      });
      await h.flushMicrotasks();
      expect(h.toast.success).toHaveBeenCalledWith('Marked problem Q1 as solved.');
      h.unmount();
    });

    it('renders ErrorBanner cleanly without broken empty content on initial failure', async () => {
      const h = mountUpsolvePage({
        getContestsImpl: jest.fn().mockRejectedValue({ message: 'Upsolve API unavailable' }),
        getStatsImpl: jest.fn().mockRejectedValue({ message: 'Upsolve API unavailable' }),
        getUpsolveListImpl: jest.fn(),
        getRecommendationsImpl: jest.fn().mockResolvedValue({ data: { recommendations: [], total: 0 } }),
      });
      await h.flushMicrotasks();

      expect(h.getStateSnapshot().initialError).toBe('Upsolve API unavailable');
      expect(h.findAll((n) => n.title === 'Select a platform and contest')).toHaveLength(0);
      h.unmount();
    });

    it('recovers gracefully when recommendation pagination lands past the final page', async () => {
      const recMock = jest.fn()
        .mockResolvedValueOnce({
          data: {
            recommendations: [{ contestId: 'c1', externalContestId: '2050', platform: 'codeforces', problemId: 'B', index: 'B', name: 'Page1 Prob', status: 'unsolved' }],
            total: 12,
            page: 1,
            limit: 10,
            totalPages: 2,
            hasNextPage: true,
          },
        })
        .mockResolvedValueOnce({
          data: {
            recommendations: [],
            total: 8,
            page: 2,
            limit: 10,
            totalPages: 1,
            hasNextPage: false,
          },
        })
        .mockResolvedValueOnce({
          data: {
            recommendations: [{ contestId: 'c1', externalContestId: '2050', platform: 'codeforces', problemId: 'A', index: 'A', name: 'Back On Page1', status: 'unsolved' }],
            total: 8,
            page: 1,
            limit: 10,
            totalPages: 1,
            hasNextPage: false,
          },
        });

      const h = mountUpsolvePage({
        getContestsImpl: jest.fn().mockResolvedValue({
          data: { contests: [{ _id: 'c1', contestId: '2050', name: 'CF 2050', platform: 'codeforces' }] },
        }),
        getStatsImpl: jest.fn().mockResolvedValue({ data: { totalContests: 1, totalSolvedDuringContest: 0, totalUpsolved: 0, totalUnsolved: 1 } }),
        getUpsolveListImpl: jest.fn().mockResolvedValue({
          data: { available: true, contest: { _id: 'c1', contestId: '2050', name: 'CF 2050', platform: 'codeforces' }, totalProblems: 1, unsolved: [] },
        }),
        getRecommendationsImpl: recMock,
      });
      await h.flushMicrotasks();

      // Select c1 to load recommendations
      h.findAll((n) => n.role === 'tab' && JSON.stringify(n.children).includes('CF 2050'))[0].onClick();
      await h.flushMicrotasks();

      // Advance to page 2 -> backend returns shrunk totalPages=1 -> displays Page out of range with Go to Page 1
      h.findAll((n) => n.children === 'Next →' && typeof n.onClick === 'function')[0].onClick();
      await h.flushMicrotasks();
      expect(h.findAll((n) => n.title === 'Page out of range')).toHaveLength(1);

      // Find Go to Page 1 button inside the Page out of range EmptyState action prop
      const outOfRangeCard = h.findAll((n) => n.title === 'Page out of range')[0];
      outOfRangeCard.action.props.onClick();
      await h.flushMicrotasks();
      expect(recMock).toHaveBeenLastCalledWith(expect.objectContaining({ contestId: 'c1', page: 1 }));
      expect(JSON.stringify(h.findAll((n) => n.id === 'upsolve-recommendations-section'))).toContain('Back On Page1');
      h.unmount();
    });

    it('UpsolvePage does not display misleading 0 solved or Total Attempts: 0 for LeetCode when submissionHistoryAvailable is false', async () => {
      const lcContest = {
        _id: '507f1f77bcf86cd799439177',
        contestId: 'weekly-contest-420',
        platform: 'leetcode',
        name: 'Weekly Contest 420',
        startTime: new Date(Date.now() - 10 * 86400000).toISOString(),
        duration: 5400,
      };
      const reason = 'LeetCode does not expose automated submission history via public APIs; mark problems manually.';

      const h = mountUpsolvePage({
        getContestsImpl: jest.fn().mockResolvedValue({ data: { contests: [lcContest] } }),
        getStatsImpl: jest.fn().mockResolvedValue({ data: { totalContests: 0, totalSolvedDuringContest: 0, totalUpsolved: 0, totalUnsolved: 0 } }),
        getRecommendationsImpl: jest.fn().mockResolvedValue({
          data: { recommendations: [], total: 0, page: 1, limit: 10, totalPages: 0, hasNextPage: false },
        }),
        getUpsolveListImpl: jest.fn().mockResolvedValue({
          data: {
            available: true,
            contest: lcContest,
            participated: true,
            participatedDuringContest: false,
            hasManualOverrides: true,
            submissionHistoryAvailable: false,
            submissionHistoryReason: reason,
            totalProblems: 2,
            totalAttempts: 0,
            solvedDuringContest: [],
            upsolvedAfter: [
              { problemId: 'p1', index: 'Q1', name: 'Two Sum Variant', status: 'upsolved', difficulty: 'Easy', url: 'https://leetcode.com/problems/two-sum/' },
            ],
            unsolved: [],
            unattempted: [],
            unknownStatus: [
              { problemId: 'p2', index: 'Q2', name: 'Medium Task', status: 'unknown', difficulty: 'Medium', url: 'https://leetcode.com/problems/medium-task/' },
            ],
          },
        }),
      });
      await h.flushMicrotasks();

      // Click the LC contest tab to view its problem list
      h.findAll((n) => n.role === 'tab' && JSON.stringify(n.children).includes('Weekly Contest 420'))[0].onClick();
      await h.flushMicrotasks();

      const cardText = JSON.stringify(h.findAll((n) => n.className === 'upsolve-results')[0]);
      expect(cardText).toContain(reason);
      expect(cardText).toContain('submission status unknown');
      expect(cardText).toContain('Automated submission history unavailable');
      expect(cardText).toContain('manually marked solved');
      expect(cardText).not.toContain('solved during contest');
      expect(cardText).not.toContain('Total Attempts');
      h.unmount();
    });

    it('UpsolvePage starts fresh on every load/refresh, enforces contest-scoped queues across CF -> LC -> CC and same-platform switches, and blocks stale delayed toggles/syncs', async () => {
      const cfContestA = { _id: 'cf_a', contestId: '2050', name: 'CF 2050', platform: 'codeforces', startTime: '2026-10-01T10:00:00Z', duration: 7200 };
      const cfContestB = { _id: 'cf_b', contestId: '2051', name: 'CF 2051', platform: 'codeforces', startTime: '2026-10-02T10:00:00Z', duration: 7200 };
      const lcContest = { _id: 'lc_1', contestId: 'weekly-contest-420', name: 'Weekly Contest 420', platform: 'leetcode', startTime: '2026-10-08T02:30:00Z', duration: 5400 };
      const ccContest = { _id: 'cc_1', contestId: 'START270', name: 'Starters 270', platform: 'codechef', startTime: '2026-10-14T14:30:00Z', duration: 7200 };

      let solveState = 'unattempted';
      let statsState = { totalContests: 2, totalSolvedDuringContest: 0, totalUpsolved: 0, totalUnsolved: 1 };

      const getRecMock = jest.fn(async (params) => {
        if (!params.contestId) {
          throw new Error('Must never call getRecommendations without contestId');
        }
        if (params.contestId === ccContest._id) {
          return {
            data: {
              recommendations: solveState === 'unsolved'
                ? [{ contestId: ccContest._id, externalContestId: 'START270', platform: 'codechef', contestName: 'Starters 270', problemId: 'TWOCOUPONS', index: 'TWOCOUPONS', name: 'Two Coupons', status: 'unsolved' }]
                : [],
              total: solveState === 'unsolved' ? 1 : 0,
              page: 1,
              limit: 10,
              totalPages: 1,
              hasNextPage: false,
            },
          };
        }
        if (params.contestId === cfContestA._id) {
          return {
            data: {
              recommendations: [{ contestId: cfContestA._id, externalContestId: '2050', platform: 'codeforces', contestName: 'CF 2050', problemId: 'B', index: 'B', name: 'CF 2050 Queue Item', status: 'unsolved' }],
              total: 1,
              page: 1,
              limit: 10,
              totalPages: 1,
              hasNextPage: false,
            },
          };
        }
        return { data: { recommendations: [], total: 0, page: 1, limit: 10, totalPages: 1, hasNextPage: false } };
      });

      const getListMock = jest.fn(async (cid) => {
        if (cid === ccContest._id) {
          return {
            data: {
              available: true,
              submissionHistoryAvailable: false,
              submissionHistoryReason: 'CodeChef history unavailable',
              contest: ccContest,
              totalProblems: 1,
              totalAttempts: 0,
              solvedDuringContest: [],
              upsolvedAfter: solveState === 'solved' ? [{ problemId: 'TWOCOUPONS', index: 'TWOCOUPONS', name: 'Two Coupons', status: 'upsolved' }] : [],
              unsolved: solveState === 'unsolved' ? [{ problemId: 'TWOCOUPONS', index: 'TWOCOUPONS', name: 'Two Coupons', status: 'unsolved' }] : [],
              unattempted: [],
              unknownStatus: solveState === 'unattempted' ? [{ problemId: 'TWOCOUPONS', index: 'TWOCOUPONS', name: 'Two Coupons', status: 'unknown' }] : [],
            },
          };
        }
        if (cid === lcContest._id) {
          return {
            data: {
              available: true,
              submissionHistoryAvailable: false,
              submissionHistoryReason: 'LeetCode history unavailable',
              contest: lcContest,
              totalProblems: 1,
              totalAttempts: 0,
              solvedDuringContest: [],
              upsolvedAfter: [],
              unsolved: [],
              unattempted: [],
              unknownStatus: [{ problemId: 'Q1', index: 'Q1', name: 'LC Only Problem', status: 'unknown' }],
            },
          };
        }
        return {
          data: {
            available: true,
            submissionHistoryAvailable: true,
            contest: cid === cfContestB._id ? cfContestB : cfContestA,
            totalProblems: 1,
            totalAttempts: 1,
            solvedDuringContest: [],
            upsolvedAfter: [],
            unsolved: [{ problemId: 'B', index: 'B', name: cid === cfContestB._id ? 'CF 2051 Only Item' : 'CF 2050 Analysis Item', status: 'unsolved' }],
            unattempted: [],
            unknownStatus: [],
          },
        };
      });

      const getPublicContestsMock = jest.fn(async ({ platform }) => {
        if (platform === 'codeforces') {
          return { data: { contests: [cfContestA, { contestId: '2999_NEW', name: 'CF Unsynced', startTime: '2026-10-03T10:00:00Z', duration: 7200 }] } };
        }
        if (platform === 'leetcode') {
          return { data: { contests: [{ contestId: 'weekly-contest-420', name: 'Weekly Contest 420', startTime: '2026-10-08T02:30:00Z', duration: 5400 }] } };
        }
        if (platform === 'codechef') {
          return { data: { contests: [{ contestId: 'START270', name: 'Starters 270', startTime: '2026-10-14T14:30:00Z', duration: 7200 }] } };
        }
        return { data: { contests: [] } };
      });

      let resolveDeferredSync;
      let useDeferredSync = false;
      const syncMock = jest.fn((extId, plat) => {
        if (useDeferredSync) {
          return new Promise((res) => { resolveDeferredSync = res; });
        }
        const syncedDoc = plat === 'codechef' ? ccContest : lcContest;
        return Promise.resolve({
          data: {
            success: true,
            problemsAdded: 1,
            contestId: syncedDoc._id,
            contest: syncedDoc,
            submissionHistoryAvailable: false,
            submissionSyncWarning: `${plat} history unavailable`,
          },
        });
      });

      let resolveDeferredToggle;
      let useDeferredToggle = false;
      const updateMock = jest.fn((_cid, _pid, body) => {
        if (useDeferredToggle) {
          return new Promise((res) => { resolveDeferredToggle = res; });
        }
        solveState = body.status === 'solved' ? 'solved' : 'unsolved';
        statsState = body.status === 'solved'
          ? { totalContests: 3, totalSolvedDuringContest: 0, totalUpsolved: 1, totalUnsolved: 1 }
          : { totalContests: 3, totalSolvedDuringContest: 0, totalUpsolved: 0, totalUnsolved: 2 };
        return Promise.resolve({ data: { submission: { verdict: body.status === 'solved' ? 'OK' : 'MANUAL_UNSOLVED' } } });
      });

      const h = mountUpsolvePage({
        getContestsImpl: jest.fn(async () => ({ data: { contests: [cfContestA] } })),
        getStatsImpl: jest.fn(async () => ({ data: statsState })),
        getUpsolveListImpl: getListMock,
        getRecommendationsImpl: getRecMock,
        syncContestImpl: syncMock,
        updateSolveStatusImpl: updateMock,
        getPublicContestsImpl: getPublicContestsMock,
      });
      await h.flushMicrotasks();

      // 1 & 9: Initial / refresh state has NO selected platform, NO selected contest, 0 queued, and ZERO global rec fetches
      const initPageText = JSON.stringify(h.findAll(() => true));
      expect(h.findAll((n) => n.id === 'upsolve-platform-select')[0].value).toBe('');
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(h.getStateSnapshot().upsolveData).toBeNull();
      expect(initPageText).toContain('Select a platform and contest to view upsolve problems.');
      expect(initPageText).toContain('0," queued"');
      expect(getRecMock).not.toHaveBeenCalled();
      expect(getPublicContestsMock).not.toHaveBeenCalled();
      expect(getListMock).not.toHaveBeenCalled();

      // 3: Select Codeforces and tracked contest 2050 -> loads ONLY CF 2050 problems & queue
      h.findAll((n) => n.id === 'upsolve-platform-select')[0].onChange('codeforces');
      await h.flushMicrotasks();
      h.findAll((n) => n.id === 'upsolve-contest-select')[0].onChange('2050');
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBe(cfContestA._id);
      expect(JSON.stringify(h.findAll((n) => n.className === 'upsolve-results')[0])).toContain('CF 2050 Analysis Item');
      expect(getRecMock).toHaveBeenLastCalledWith(expect.objectContaining({ contestId: cfContestA._id, platform: 'codeforces' }));

      // 6: Switching to another contest on the SAME platform (2999_NEW, untracked) immediately clears CF 2050 problems and queue
      h.findAll((n) => n.id === 'upsolve-contest-select')[0].onChange('2999_NEW');
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(h.getStateSnapshot().upsolveData).toBeNull();
      expect(JSON.stringify(h.findAll((n) => n.id === 'upsolve-recommendations-section'))).toContain('0," queued"');

      // Reload CF 2050, start a deferred Mark Solved toggle, switch to LeetCode before it resolves -> stale CF toggle must NOT hijack LeetCode!
      h.findAll((n) => n.id === 'upsolve-contest-select')[0].onChange('2050');
      await h.flushMicrotasks();
      await h.flushMicrotasks();
      useDeferredToggle = true;
      const pendingToggle = h.findAll((n) => n['aria-label'] === 'Mark CF 2050 Queue Item as solved')[0].onClick();
      await h.flushMicrotasks();

      // 4: Switch Codeforces -> LeetCode clears Codeforces problems & queue immediately
      h.findAll((n) => n.id === 'upsolve-platform-select')[0].onChange('leetcode');
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(h.getStateSnapshot().upsolveData).toBeNull();
      expect(JSON.stringify(h.findAll(() => true))).not.toContain('CF 2050 Analysis Item');

      resolveDeferredToggle({ data: { submission: { verdict: 'OK' } } });
      await pendingToggle;
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(h.getStateSnapshot().upsolveData).toBeNull();

      // Trigger deferred LC Sync, switch to CodeChef mid-sync -> resolves without hijacking CodeChef selection!
      useDeferredSync = true;
      h.findAll((n) => n.id === 'upsolve-contest-select')[0].onChange('weekly-contest-420');
      await h.flushMicrotasks();
      const pendingSync = h.findAll((n) => n.id === 'upsolve-sync-btn')[0].onClick();
      await h.flushMicrotasks();

      // 5: Switch LeetCode -> CodeChef clears LeetCode immediately
      h.findAll((n) => n.id === 'upsolve-platform-select')[0].onChange('codechef');
      await h.flushMicrotasks();
      resolveDeferredSync({
        data: {
          success: true,
          problemsAdded: 1,
          contestId: lcContest._id,
          contest: lcContest,
          submissionHistoryAvailable: false,
          submissionSyncWarning: 'LeetCode history unavailable',
        },
      });
      await pendingSync;
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().selectedContest).toBeNull();
      expect(h.getStateSnapshot().upsolveData).toBeNull();

      // 8: Sync CodeChef START270 cleanly -> loads ONLY START270 problems & contestId-scoped queue
      useDeferredSync = false;
      useDeferredToggle = false;
      h.findAll((n) => n.id === 'upsolve-contest-select')[0].onChange('START270');
      await h.flushMicrotasks();
      await h.findAll((n) => n.id === 'upsolve-sync-btn')[0].onClick();
      await h.flushMicrotasks();

      expect(syncMock).toHaveBeenLastCalledWith('START270', 'codechef');
      expect(h.getStateSnapshot().selectedContest).toBe(ccContest._id);
      expect(getRecMock).toHaveBeenLastCalledWith(expect.objectContaining({ contestId: ccContest._id, platform: 'codechef' }));
      expect(JSON.stringify(h.findAll((n) => n.className === 'upsolve-results')[0])).toContain('Two Coupons');

      // Mark Solved & Mark Unsolved update ONLY active START270 counts and queue
      await h.findAll((n) => n['aria-label'] === 'Mark Solved for Two Coupons')[0].onClick();
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().stats.totalUpsolved).toBe(1);
      expect(JSON.stringify(h.findAll((n) => n.className === 'upsolve-results')[0])).toContain('manually marked solved');

      await h.findAll((n) => n['aria-label'] === 'Mark Unsolved for Two Coupons')[0].onClick();
      await h.flushMicrotasks();
      expect(h.getStateSnapshot().stats.totalUnsolved).toBe(2);
      expect(JSON.stringify(h.findAll((n) => n.className === 'upsolve-results')[0])).toContain('manually marked unsolved');
      expect(JSON.stringify(h.findAll((n) => n.id === 'upsolve-recommendations-section'))).toContain('Two Coupons');

      // Every queue call made used a real contestId (never global)
      expect(getRecMock.mock.calls.every(([p]) => Boolean(p.contestId))).toBe(true);
      h.unmount();
    });
  });

  describe('4. Staging Bug Fixes: CodeChef dates & operational errors across platforms', () => {
    it('codechefService parses contest_start_date_iso, Unix time.start/end, naive IST dates, existingContest fallback, and rejects missing dates cleanly', async () => {
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          contest_start_date_iso: '2026-10-14T20:00:00+05:30',
          contest_duration: 120,
          problems: {
            P1: { name: 'Alpha Problem', category_name: 'school' },
          },
        },
      });
      const isoDetails = await codechefService.getContestDetailsAndProblems('START270');
      expect(isoDetails.contest.startTime).toBe('2026-10-14T14:30:00.000Z');
      expect(isoDetails.contest.duration).toBe(7200);
      expect(isoDetails.problems).toHaveLength(1);

      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          time: { start: 1791988200, end: 1791995400 },
          problems: [{ problem_code: 'P2', problem_name: 'Beta Problem' }],
        },
      });
      const unixDetails = await codechefService.getContestDetailsAndProblems('START270');
      expect(unixDetails.contest.startTime).toBe(new Date(1791988200 * 1000).toISOString());
      expect(unixDetails.contest.duration).toBe(7200);
      expect(unixDetails.problems[0].index).toBe('P2');
      expect(unixDetails.problems[0].name).toBe('Beta Problem');

      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          start_date: '14 Oct 2026  20:00:00',
          problems: { P3: { name: 'Gamma' } },
        },
      });
      const istDetails = await codechefService.getContestDetailsAndProblems('START270');
      expect(istDetails.contest.startTime).toBe('2026-10-14T14:30:00.000Z');

      const storedStart = new Date('2026-10-14T14:30:00.000Z');
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          problems: { P4: { name: 'Delta' } },
        },
      });
      const fallbackDetails = await codechefService.getContestDetailsAndProblems('START270', {
        existingContest: { startTime: storedStart, duration: 7200 },
      });
      expect(fallbackDetails.contest.startTime).toBe(storedStart.toISOString());
      expect(fallbackDetails.contest.duration).toBe(7200);

      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          problems: { P5: { name: 'No Date' } },
        },
      });
      await expect(codechefService.getContestDetailsAndProblems('START270')).rejects.toMatchObject({
        name: 'AppError',
        statusCode: 400,
        isOperational: true,
      });
    });

    it('POST /api/upsolve/sync/:contestId returns 200 with existingContest fallback and operational 400/404/503 (never 500) on upstream errors', async () => {
      const app = createApp();
      const userId = '507f1f77bcf86cd799439199';
      const tokens = generateAuthTokens({ id: userId, email: 'u@example.com', username: 'u_test' });
      const userDoc = {
        _id: userId,
        email: 'u@example.com',
        username: 'u_test',
        isActive: true,
        handles: { codechef: 'cc_u', leetcode: 'lc_u' },
        getResolvedHandles: () => ({ codechef: 'cc_u', leetcode: 'lc_u' }),
      };

      jest.spyOn(User, 'findById').mockImplementation(() => ({
        select: jest.fn().mockResolvedValue(userDoc),
      }));
      jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();

      const makeQuery = (val) => {
        const q = Promise.resolve(val);
        q.select = jest.fn(() => q);
        q.lean = jest.fn(() => q);
        return q;
      };

      // Case 1: Stored CodeChef contest provides startTime fallback -> HTTP 200
      const storedContest = {
        _id: '507f1f77bcf86cd799439188',
        contestId: 'START270',
        platform: 'codechef',
        name: 'Starters 270',
        startTime: new Date('2026-10-14T14:30:00.000Z'),
        duration: 7200,
      };
      jest.spyOn(Contest, 'findOne').mockImplementation(() => makeQuery(storedContest));
      jest.spyOn(Contest, 'findOneAndUpdate').mockResolvedValue(storedContest);
      jest.spyOn(Contest, 'findById').mockResolvedValue(storedContest);
      jest.spyOn(Problem, 'bulkWrite').mockResolvedValue({ upsertedCount: 1 });
      jest.spyOn(Problem, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([
          { _id: 'p_cc_1', problemId: 'ST270A', index: 'ST270A', name: 'Chef Problem A', platform: 'codechef', difficulty: 'school', url: 'https://www.codechef.com/problems/ST270A' },
        ]),
      });
      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          problems: { ST270A: { name: 'Chef Problem A', category_name: 'school' } },
        },
      });

      const okRes = await request(app)
        .post('/api/upsolve/sync/START270?platform=codechef')
        .set('Authorization', `Bearer ${tokens.accessToken}`);

      expect(okRes.status).toBe(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.data.submissionHistoryAvailable).toBe(false);

      // Case 2: No stored contest and API omits startDate -> operational HTTP 400, not 500
      jest.spyOn(Contest, 'findOne').mockImplementation(() => makeQuery(null));
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'START270',
          name: 'Starters 270',
          problems: { ST270A: { name: 'Chef Problem A' } },
        },
      });

      const badDateRes = await request(app)
        .post('/api/upsolve/sync/START270?platform=codechef')
        .set('Authorization', `Bearer ${tokens.accessToken}`);

      expect(badDateRes.status).toBe(400);
      expect(badDateRes.body.success).toBe(false);

      // Case 3: LeetCode GraphQL error -> operational 503 (or 404 when missing), not 500
      const err403 = Object.assign(new Error('Request failed with status code 403'), {
        response: { status: 403 },
      });
      jest.spyOn(axios, 'post').mockRejectedValueOnce(err403);
      const lcBlockedRes = await request(app)
        .post('/api/upsolve/sync/weekly-contest-420?platform=leetcode')
        .set('Authorization', `Bearer ${tokens.accessToken}`);

      expect(lcBlockedRes.status).toBe(503);
      expect(lcBlockedRes.body.success).toBe(false);

      jest.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: { contest: null } } });
      const lcNotFoundRes = await request(app)
        .post('/api/upsolve/sync/missing-lc-contest?platform=leetcode')
        .set('Authorization', `Bearer ${tokens.accessToken}`);

      expect(lcNotFoundRes.status).toBe(404);
      expect(lcNotFoundRes.body.success).toBe(false);
    });

    it('codechefService extracts START270 problems via child_contests, deduplicates divisions, and distinguishes genuine empty vs Cloudflare/upstream block', async () => {
      jest.spyOn(axios, 'get').mockImplementation(async (url) => {
        if (url.endsWith('/START270')) {
          return {
            data: {
              status: 'success',
              code: 'START270',
              name: 'Starters 270(Rated till 5 Star)',
              time: { start: 1798036200, end: 1798043400 },
              is_a_parent_contest: true,
              problems: [],
              child_contests: {
                div_1: { contest_code: 'START270A' },
                div_2: { contest_code: 'START270B' },
                div_3: { contest_code: 'START270C' },
                div_4: { contest_code: 'START270D' },
              },
            },
          };
        }
        if (url.endsWith('/START270A')) {
          return {
            data: {
              status: 'success',
              code: 'START270A',
              problems: {
                TWOCOUPONS: { code: 'TWOCOUPONS', name: 'Two Coupons (Unscored Div1)', category_name: 'unscored', problem_url: '/problems/TWOCOUPONS' },
                PERMGRID: { code: 'PERMGRID', name: 'Permutation Grid', category_name: 'main', problem_url: '/problems/PERMGRID' },
              },
            },
          };
        }
        if (url.endsWith('/START270B') || url.endsWith('/START270C')) {
          return {
            data: {
              status: 'success',
              code: url.split('/').pop(),
              problems: {
                TWOCOUPONS: { code: 'TWOCOUPONS', name: 'Two Coupons (Unscored)', category_name: 'unscored', problem_url: '/problems/TWOCOUPONS' },
              },
            },
          };
        }
        if (url.endsWith('/START270D')) {
          return {
            data: {
              status: 'success',
              code: 'START270D',
              problems: {
                TWOCOUPONS: { code: 'TWOCOUPONS', name: 'Two Coupons', category_name: 'main', problem_url: '/problems/TWOCOUPONS' },
                SHOOTSTREAK: { code: 'SHOOTSTREAK', name: 'Shooting Streak', category_name: 'main', problem_url: '/problems/SHOOTSTREAK' },
              },
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const start270 = await codechefService.getContestDetailsAndProblems('START270');
      expect(start270.contest).toMatchObject({
        platform: 'codechef',
        contestId: 'START270',
        duration: 7200,
      });
      expect(start270.problems).toHaveLength(3);
      const coupons = start270.problems.find((p) => p.index === 'TWOCOUPONS');
      expect(coupons).toMatchObject({
        name: 'Two Coupons',
        url: 'https://www.codechef.com/problems/TWOCOUPONS',
      });

      // Cloudflare HTML HTTP 200 payload -> 503 serviceUnavailable, NOT "not found" or "No problems found"
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: '<!DOCTYPE html><html><title>Just a moment...</title></html>',
      });
      await expect(codechefService.getContestDetailsAndProblems('START270')).rejects.toMatchObject({
        statusCode: 503,
        isOperational: true,
      });

      // Parent succeeds, all child contest fetches fail with 403 -> 503 serviceUnavailable
      jest.spyOn(axios, 'get').mockImplementation(async (url) => {
        if (url.endsWith('/START270')) {
          return {
            data: {
              status: 'success',
              code: 'START270',
              time: { start: 1798036200, end: 1798043400 },
              problems: [],
              child_contests: { div_1: { contest_code: 'START270A' } },
            },
          };
        }
        throw Object.assign(new Error('Request failed with status code 403'), {
          response: { status: 403 },
        });
      });
      await expect(codechefService.getContestDetailsAndProblems('START270')).rejects.toMatchObject({
        statusCode: 503,
        isOperational: true,
      });

      // Genuine empty contest with no child problems -> 400 badRequest ('No problems found...')
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        data: {
          status: 'success',
          code: 'EMPTY_CC',
          time: { start: 1798036200, end: 1798043400 },
          problems: [],
        },
      });
      await expect(codechefService.getContestDetailsAndProblems('EMPTY_CC')).rejects.toMatchObject({
        statusCode: 400,
        message: 'No problems found for this CodeChef contest',
      });
    });

    it('getUpsolveRecommendations supports contestId + platform scoping while preserving global queue', async () => {
      const cfA = { _id: '507f1f77bcf86cd799439211', contestId: '2050', name: 'CF 2050', platform: 'codeforces', startTime: new Date('2026-10-10T10:00:00Z'), duration: 7200 };
      const cfB = { _id: '507f1f77bcf86cd799439212', contestId: '2051', name: 'CF 2051', platform: 'codeforces', startTime: new Date('2026-10-11T10:00:00Z'), duration: 7200 };

      jest.spyOn(Submission, 'find').mockReturnValue({
        sort: () => ({
          lean: async () => [
            { contestId: cfA._id, externalSubmissionId: '1', problemId: 'A', handle: 'alice_cf', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2026-10-10T10:15:00Z') },
            { contestId: cfB._id, externalSubmissionId: '2', problemId: 'B', handle: 'alice_cf', verdict: 'WRONG_ANSWER', isDuringContest: true, timestamp: new Date('2026-10-11T10:15:00Z') },
          ],
        }),
      });
      jest.spyOn(Contest, 'find').mockImplementation((filter) => {
        const ids = (filter?._id?.$in || []).map(String);
        const rows = [cfA, cfB].filter((c) => ids.includes(String(c._id)));
        return { select: () => ({ lean: async () => rows }) };
      });
      jest.spyOn(Problem, 'find').mockImplementation((filter) => {
        const ids = (filter?.contestId?.$in || []).map(String);
        const all = [
          { _id: 'pa', contestId: cfA._id, problemId: 'A', index: 'A', name: 'Only In 2050', platform: 'codeforces' },
          { _id: 'pb', contestId: cfB._id, problemId: 'B', index: 'B', name: 'Only In 2051', platform: 'codeforces' },
        ].filter((p) => ids.includes(String(p.contestId)));
        return { sort: () => ({ lean: async () => all }) };
      });

      const scoped = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        contestId: cfB._id,
      });
      expect(scoped.total).toBe(1);
      expect(scoped.recommendations[0].name).toBe('Only In 2051');

      const emptyWithoutContest = await upsolvingService.getUpsolveRecommendations('507f1f77bcf86cd799439001', {
        activeHandle: 'alice_cf',
        platform: 'all',
      });
      expect(emptyWithoutContest.total).toBe(0);
      expect(emptyWithoutContest.recommendations).toEqual([]);
    });
  });
});
