const Joi = require('joi');
const { platformHandle } = require('./common.validation');

const codechefHandle = Joi.string()
  .pattern(/^[a-zA-Z0-9_]*$/)
  .max(64)
  .trim()
  .message('{{#label}} must contain only letters, numbers, and underscores');

const connectPlatforms = Joi.object({
  codeforces: platformHandle.allow('').optional().label('codeforces handle'),
  leetcode: platformHandle.allow('').optional().label('leetcode handle'),
  codechef: codechefHandle.allow('').optional().label('codechef handle'),
})
  .min(1)
  .messages({
    'object.min': 'At least one platform handle must be provided',
  });

module.exports = {
  connectPlatforms,
};
