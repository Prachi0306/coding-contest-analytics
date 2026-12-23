const Joi = require('joi');

const PLATFORMS_OR_ALL = ['all', 'codeforces', 'leetcode', 'codechef'];
const PLATFORMS = ['codeforces', 'leetcode', 'codechef'];

const categorizedQuery = Joi.object({
  platform: Joi.string().trim().lowercase().valid(...PLATFORMS_OR_ALL).default('all').label('platform'),
  pastPage: Joi.number().integer().min(1).max(10000).default(1).label('pastPage'),
  pastLimit: Joi.number().integer().min(1).max(100).default(20).label('pastLimit'),
  search: Joi.string().trim().max(200).allow('').optional().label('search'),
  type: Joi.string().trim().max(50).allow('').optional().label('type'),
});

const listQuery = Joi.object({
  platform: Joi.string().trim().lowercase().valid(...PLATFORMS_OR_ALL).default('all').label('platform'),
  page: Joi.number().integer().min(1).max(10000).default(1).label('page'),
  limit: Joi.number().integer().min(1).max(100).default(20).label('limit'),
  search: Joi.string().trim().max(200).allow('').optional().label('search'),
  type: Joi.string().trim().max(50).allow('').optional().label('type'),
});

const contestByIdParams = Joi.object({
  contestId: Joi.string()
    .trim()
    .min(1)
    .max(120)
    .pattern(/^[a-zA-Z0-9_.-]+$/)
    .required()
    .label('contestId')
    .messages({
      'string.pattern.base': 'contestId contains invalid characters',
    }),
});

const contestByIdQuery = Joi.object({
  platform: Joi.string().trim().lowercase().valid(...PLATFORMS).default('codeforces').label('platform'),
});

module.exports = {
  categorizedQuery,
  listQuery,
  contestByIdParams,
  contestByIdQuery,
};
