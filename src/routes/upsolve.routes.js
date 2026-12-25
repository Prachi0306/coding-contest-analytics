const express = require('express');
const Joi = require('joi');
const upsolveController = require('../controllers/upsolve.controller');
const { authenticate } = require('../middleware/auth');
const { validate, validateMultiple } = require('../middleware/validate');

const router = express.Router();


const objectId = Joi.string()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({ 'string.pattern.base': '{{#label}} must be a valid MongoDB ObjectId' });

const contestIdParamsSchema = Joi.object({
  contestId: objectId.required().label('contestId'),
});

const updateStatusParamsSchema = Joi.object({
  contestId: objectId.required().label('contestId'),
  problemId: Joi.string()
    .trim()
    .min(1)
    .max(120)
    .pattern(/^[a-zA-Z0-9_.-]+$/)
    .required()
    .label('problemId')
    .messages({ 'string.pattern.base': 'problemId contains invalid characters' }),
});

const updateStatusBodySchema = Joi.object({
  status: Joi.string().valid('solved', 'unsolved').required().label('status'),
  solvedDuringContest: Joi.boolean().optional().label('solvedDuringContest'),
});

const recommendationsQuerySchema = Joi.object({
  platform: Joi.string()
    .trim()
    .lowercase()
    .valid('all', 'codeforces', 'leetcode', 'codechef')
    .default('all')
    .label('platform'),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid('all', 'unsolved', 'unattempted')
    .default('all')
    .label('status'),
  difficulty: Joi.string()
    .trim()
    .lowercase()
    .valid('', 'easy', 'medium', 'hard', 'unrated')
    .default('')
    .label('difficulty'),
  minRating: Joi.number().integer().min(0).max(5000).optional().label('minRating'),
  maxRating: Joi.number().integer().min(0).max(5000).optional().label('maxRating'),
  search: Joi.string().trim().max(120).allow('').default('').label('search'),
  contestId: objectId.optional().label('contestId'),
  sortBy: Joi.string()
    .trim()
    .valid('priority', 'difficulty_asc', 'difficulty_desc', 'recent')
    .default('priority')
    .label('sortBy'),
  page: Joi.number().integer().min(1).max(10000).default(1).label('page'),
  limit: Joi.number().integer().min(1).max(100).default(20).label('limit'),
});

router.use(authenticate);


router.get('/stats', upsolveController.getUpsolveStats);


router.get('/contests', upsolveController.getContestsWithProblems);


router.get(
  '/recommendations',
  validate(recommendationsQuerySchema, 'query'),
  upsolveController.getRecommendations
);

const externalContestIdParamsSchema = Joi.object({
  contestId: Joi.string()
    .trim()
    .min(1)
    .max(120)
    .pattern(/^[a-zA-Z0-9_.-]+$/)
    .required()
    .label('contestId')
    .messages({ 'string.pattern.base': 'contestId contains invalid characters' }),
});

const syncContestPlatformSchema = Joi.object({
  platform: Joi.string().trim().lowercase().valid('codeforces', 'leetcode', 'codechef').optional().label('platform'),
});

router.post(
  '/sync/:contestId',
  validateMultiple({
    params: externalContestIdParamsSchema,
    query: syncContestPlatformSchema,
    body: syncContestPlatformSchema,
  }),
  upsolveController.syncContestProblems
);


router.get(
  '/:contestId',
  validateMultiple({ params: contestIdParamsSchema }),
  upsolveController.getUpsolveList
);


router.put(
  '/:contestId/:problemId',
  validateMultiple({
    params: updateStatusParamsSchema,
    body: updateStatusBodySchema,
  }),
  upsolveController.updateSolveStatus
);

module.exports = router;
