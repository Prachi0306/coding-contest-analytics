const express = require('express');
const contestController = require('../controllers/contest.controller');
const cacheMiddleware = require('../middleware/cache.middleware');
const { optionalAuth } = require('../middleware/auth');
const { validate, validateMultiple } = require('../middleware/validate');
const { contestSchemas } = require('../validations');

const router = express.Router();


router.get(
  '/categorized',
  optionalAuth,
  validate(contestSchemas.categorizedQuery, 'query'),
  cacheMiddleware(60),
  contestController.getCategorizedContests
);


router.get('/stats', cacheMiddleware(300), contestController.getContestStats);


router.get(
  '/:contestId',
  validateMultiple({
    params: contestSchemas.contestByIdParams,
    query: contestSchemas.contestByIdQuery,
  }),
  cacheMiddleware(300),
  contestController.getContestById
);


router.get(
  '/',
  optionalAuth,
  validate(contestSchemas.listQuery, 'query'),
  cacheMiddleware(300),
  contestController.getContests
);

module.exports = router;
