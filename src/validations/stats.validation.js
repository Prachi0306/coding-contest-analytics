const Joi = require('joi');
const { objectId, paginationQuery } = require('./common.validation');


const statsParams = Joi.object({
  userId: objectId.required().label('userId'),
});


const statsQuery = Joi.object({
  platform: Joi.string()
    .trim()
    .lowercase()
    .valid('codeforces', 'leetcode', 'codechef')
    .label('platform'),
  from: Joi.date()
    .iso()
    .label('from'),
  to: Joi.date()
    .iso()
    .min(Joi.ref('from'))
    .label('to')
    .messages({ 'date.min': '"to" must be after "from"' }),
}).and('from', 'to').messages({
  'object.and': 'Both "from" and "to" date filters must be provided together',
}).options({ allowUnknown: false });

const ratingPlatformQuery = Joi.object({
  platform: Joi.string()
    .trim()
    .lowercase()
    .valid('codeforces', 'leetcode', 'codechef')
    .default('codeforces')
    .label('platform'),
});

const contestHistoryQuery = Joi.object({
  platform: Joi.string()
    .trim()
    .lowercase()
    .valid('codeforces', 'leetcode', 'codechef')
    .optional()
    .label('platform'),
  page: Joi.number().integer().min(1).max(10000).default(1).label('page'),
  limit: Joi.number().integer().min(1).max(100).default(20).label('limit'),
});

const leaderboardQuery = paginationQuery.keys({
  platform: Joi.string()
    .trim()
    .lowercase()
    .valid('codeforces', 'leetcode', 'codechef')
    .default('codeforces')
    .label('platform'),
  period: Joi.string()
    .valid('all', '30d', '90d', '1y')
    .default('all')
    .label('period'),
});

module.exports = {
  statsParams,
  statsQuery,
  ratingPlatformQuery,
  contestHistoryQuery,
  leaderboardQuery,
};
