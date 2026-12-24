const upsolvingService = require('../services/upsolving.service');
const cacheMiddleware = require('../middleware/cache.middleware');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHandler');




const getUpsolveList = asyncHandler(async (req, res) => {
  const { contestId } = req.params;
  const result = await upsolvingService.getUpsolveList(req.user.id, contestId);
  return sendSuccess(res, 200, 'Upsolve list retrieved', result);
});


const updateSolveStatus = asyncHandler(async (req, res) => {
  const { contestId, problemId } = req.params;
  const { status, solvedDuringContest } = req.body;
  const submission = await upsolvingService.updateSolveStatus(
    req.user.id,
    contestId,
    problemId,
    status,
    solvedDuringContest || false
  );
  if (typeof cacheMiddleware.clearUserCache === 'function') {
    await cacheMiddleware.clearUserCache(req.user.id);
  }
  return sendSuccess(res, 200, 'Solve status updated', { submission });
});


const getUpsolveStats = asyncHandler(async (req, res) => {
  const stats = await upsolvingService.getUserUpsolveStats(req.user.id);
  return sendSuccess(res, 200, 'Upsolve stats retrieved', stats);
});


const getContestsWithProblems = asyncHandler(async (req, res) => {
  const contests = await upsolvingService.getContestsWithProblems(req.user.id);
  return sendSuccess(res, 200, 'Contests with problems retrieved', { contests });
});


const getRecommendations = asyncHandler(async (req, res) => {
  const result = await upsolvingService.getUpsolveRecommendations(req.user.id, req.query);
  return sendSuccess(res, 200, 'Upsolve recommendations retrieved', result);
});


const syncContestProblems = asyncHandler(async (req, res) => {
  const { contestId } = req.params;
  const platform = req.query.platform || req.body?.platform || 'codeforces';
  const result = await upsolvingService.syncContestProblems(req.user.id, platform, contestId);
  if (typeof cacheMiddleware.clearUserCache === 'function') {
    await cacheMiddleware.clearUserCache(req.user.id);
  }
  if (typeof cacheMiddleware.clearContestCache === 'function') {
    await cacheMiddleware.clearContestCache();
  }
  return sendSuccess(res, 200, 'Contest problems synced successfully', result);
});

module.exports = {
  getUpsolveList,
  updateSolveStatus,
  getUpsolveStats,
  getContestsWithProblems,
  getRecommendations,
  syncContestProblems,
};
