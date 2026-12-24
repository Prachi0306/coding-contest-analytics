jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const mongoose = require('mongoose');
const Bookmark = require('../../src/models/Bookmark');
const Contest = require('../../src/models/Contest');
const SyncLog = require('../../src/models/SyncLog');
const UserStats = require('../../src/models/UserStats');
const bookmarkService = require('../../src/services/bookmark.service');
const contestController = require('../../src/controllers/contest.controller');
const scheduleController = require('../../src/controllers/schedule.controller');
const cacheMiddleware = require('../../src/middleware/cache.middleware');

describe('Milestone 2 Track 4 Task 2: Bookmark Enrichment & Schedule Status Metadata', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Schedule LIVE / UPCOMING / PAST classification & boundary rules', () => {
    const { classifyContestStatus } = bookmarkService;

    it('classifies LIVE, UPCOMING, PAST at exact startTime === now, endTime === now, and zero-duration boundaries', () => {
      const now = new Date('2026-12-24T12:00:00.000Z');

      // Exact startTime === now with positive duration -> LIVE
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-24T12:00:00.000Z'), duration: 7200, phase: 'BEFORE' },
          now
        )
      ).toBe('LIVE');

      // Exact endTime === now -> PAST (even if stale CODING phase)
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-24T10:00:00.000Z'), duration: 7200, phase: 'CODING' },
          now
        )
      ).toBe('PAST');

      // Exact startTime === now with zero duration -> PAST
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-24T12:00:00.000Z'), duration: 0, phase: 'BEFORE' },
          now
        )
      ).toBe('PAST');

      // Stale SYSTEM_TEST past endTime -> PAST
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-24T09:00:00.000Z'), duration: 3600, phase: 'SYSTEM_TEST' },
          now
        )
      ).toBe('PAST');

      // Future startTime -> UPCOMING
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-24T12:00:01.000Z'), duration: 3600, phase: 'BEFORE' },
          now
        )
      ).toBe('UPCOMING');

      // Explicit FINISHED even with future startTime -> PAST
      expect(
        classifyContestStatus(
          { startTime: new Date('2026-12-25T12:00:00.000Z'), duration: 3600, phase: 'FINISHED' },
          now
        )
      ).toBe('PAST');

      // Missing/invalid startTime -> safely PAST
      expect(classifyContestStatus({ startTime: null, duration: 3600, phase: 'CODING' }, now)).toBe('PAST');
      expect(classifyContestStatus(null, now)).toBe('PAST');
    });

    it('getUserSchedule groups LIVE first, UPCOMING second, PAST last chronologically and skips malformed entries', async () => {
      const now = new Date('2026-12-24T12:00:00.000Z');
      const userId = '507f1f77bcf86cd799439011';

      jest.spyOn(Bookmark, 'aggregate').mockResolvedValue([
        {
          _id: 'bm_past_late',
          createdAt: now,
          contest: {
            _id: 'c_past2',
            contestId: 'p2',
            name: 'Past 2',
            platform: 'codeforces',
            phase: 'CODING', // stale phase
            startTime: new Date('2026-12-24T08:00:00.000Z'),
            duration: 7200,
          },
        },
        {
          _id: 'bm_up_later',
          createdAt: now,
          contest: {
            _id: 'c_up2',
            contestId: 'u2',
            name: 'Upcoming 2',
            platform: 'codechef',
            phase: 'BEFORE',
            startTime: new Date('2026-12-26T12:00:00.000Z'),
            duration: 7200,
          },
        },
        {
          _id: 'bm_deleted',
          createdAt: now,
          contest: null,
        },
        {
          _id: 'bm_live_second',
          createdAt: now,
          contest: {
            _id: 'c_live2',
            contestId: 'l2',
            name: 'Live 2',
            platform: 'leetcode',
            phase: 'BEFORE',
            startTime: new Date('2026-12-24T11:30:00.000Z'),
            duration: 5400,
          },
        },
        {
          _id: 'bm_past_early',
          createdAt: now,
          contest: {
            _id: 'c_past1',
            contestId: 'p1',
            name: 'Past 1',
            platform: 'codeforces',
            phase: 'FINISHED',
            startTime: new Date('2026-12-23T08:00:00.000Z'),
            duration: 7200,
          },
        },
        {
          _id: 'bm_up_sooner',
          createdAt: now,
          contest: {
            _id: 'c_up1',
            contestId: 'u1',
            name: 'Upcoming 1',
            platform: 'codeforces',
            phase: 'BEFORE',
            startTime: new Date('2026-12-25T12:00:00.000Z'),
            duration: 7200,
          },
        },
        {
          _id: 'bm_live_first',
          createdAt: now,
          contest: {
            _id: 'c_live1',
            contestId: 'l1',
            name: 'Live 1',
            platform: 'codeforces',
            phase: 'CODING',
            startTime: new Date('2026-12-24T11:00:00.000Z'),
            duration: 7200,
          },
        },
      ]);

      const schedule = await bookmarkService.getUserSchedule(userId, { now });

      expect(schedule.map((c) => c._id)).toEqual([
        'c_live1',
        'c_live2',
        'c_up1',
        'c_up2',
        'c_past1',
        'c_past2',
      ]);
      expect(schedule.map((c) => c.contestStatus)).toEqual([
        'LIVE',
        'LIVE',
        'UPCOMING',
        'UPCOMING',
        'PAST',
        'PAST',
      ]);
      expect(schedule[0]).toMatchObject({
        bookmarkId: 'bm_live_first',
        contestStatus: 'LIVE',
        endTime: '2026-12-24T13:00:00.000Z',
        isBookmarked: true,
      });
    });
  });

  describe('2. Single-query bookmark enrichment & auth scoping in contestController', () => {
    function setupContestMocks() {
      const ongoingDocs = [{ _id: 'c_on', contestId: '1', name: 'Live CF', platform: 'codeforces' }];
      const upcomingDocs = [
        { _id: 'c_up1', contestId: '2', name: 'Upcoming LC', platform: 'leetcode' },
        { _id: 'c_up2', contestId: '3', name: 'Upcoming CC', platform: 'codechef' },
      ];
      const pastDocs = [{ _id: 'c_past', contestId: '4', name: 'Past CF', platform: 'codeforces' }];

      let findCall = 0;
      jest.spyOn(Contest, 'find').mockImplementation(() => {
        findCall += 1;
        const idx = findCall;
        return {
          sort: jest.fn().mockReturnValue({
            skip: jest.fn().mockReturnValue({
              limit: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue(pastDocs),
              }),
            }),
            lean: jest.fn().mockResolvedValue(idx === 1 ? ongoingDocs : upcomingDocs),
          }),
        };
      });
      jest.spyOn(Contest, 'countDocuments').mockResolvedValue(1);
      jest.spyOn(SyncLog, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
        }),
      });
      jest.spyOn(UserStats, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      });
    }

    it('enriches isBookmarked using a single Bookmark query for authenticated user and leaves unauthenticated responses unchanged', async () => {
      setupContestMocks();

      // 1. Unauthenticated request: does not query Bookmark and does not add isBookmarked
      const bmFindSpy = jest.spyOn(Bookmark, 'find');
      let anonPayload;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((b) => { anonPayload = b; resolve(); }) };
        contestController.getCategorizedContests({ query: { userId: 'attacker_id' } }, res, resolve);
      });
      expect(bmFindSpy).not.toHaveBeenCalled();
      expect(anonPayload.data.ongoing[0].isBookmarked).toBeUndefined();
      expect(anonPayload.data.upcoming[0].isBookmarked).toBeUndefined();
      expect(anonPayload.data.past.contests[0].isBookmarked).toBeUndefined();

      // 2. Authenticated request: uses req.user.id exclusively (ignores query.userId) in one Bookmark.find call
      jest.restoreAllMocks();
      setupContestMocks();
      const selectSpy = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ contestId: 'c_up1' }, { contestId: 'c_past' }]),
      });
      const bmAuthSpy = jest.spyOn(Bookmark, 'find').mockReturnValue({ select: selectSpy });

      let authPayload;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((b) => { authPayload = b; resolve(); }) };
        contestController.getCategorizedContests(
          {
            user: { id: '507f1f77bcf86cd7994390aa', platformHandles: {} },
            query: { userId: '507f1f77bcf86cd7994390bb' },
          },
          res,
          resolve
        );
      });

      expect(bmAuthSpy).toHaveBeenCalledTimes(1);
      expect(bmAuthSpy).toHaveBeenCalledWith({
        userId: '507f1f77bcf86cd7994390aa',
        isStarred: true,
        contestId: { $in: ['c_on', 'c_up1', 'c_up2', 'c_past'] },
      });
      expect(authPayload.data.ongoing[0].isBookmarked).toBe(false);
      expect(authPayload.data.upcoming.find((c) => c._id === 'c_up1').isBookmarked).toBe(true);
      expect(authPayload.data.upcoming.find((c) => c._id === 'c_up2').isBookmarked).toBe(false);
      expect(authPayload.data.past.contests[0].isBookmarked).toBe(true);
    });
  });

  describe('3. Schedule controller cache invalidation resilience', () => {
    it('addBookmark and removeBookmark invalidate only req.user contest cache and ignore cache errors', async () => {
      jest.spyOn(bookmarkService, 'addBookmark').mockResolvedValue({ _id: 'bm1' });
      jest.spyOn(bookmarkService, 'removeBookmark').mockResolvedValue();
      const clearSpy = jest.spyOn(cacheMiddleware, 'clearUserCache').mockRejectedValueOnce(new Error('Redis down'));

      let addRes;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((b) => { addRes = b; resolve(); }) };
        scheduleController.addBookmark(
          { user: { id: 'u1' }, body: { contestId: new mongoose.Types.ObjectId().toString() } },
          res,
          resolve
        );
      });
      expect(clearSpy).toHaveBeenCalledWith('u1', '/api/contests');
      expect(addRes.success).toBe(true);

      clearSpy.mockResolvedValueOnce();
      let delRes;
      await new Promise((resolve) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn((b) => { delRes = b; resolve(); }) };
        scheduleController.removeBookmark(
          { user: { id: 'u1' }, body: { contestId: new mongoose.Types.ObjectId().toString() } },
          res,
          resolve
        );
      });
      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(delRes.success).toBe(true);
    });
  });
});
