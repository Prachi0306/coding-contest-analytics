const Joi = require('joi');
const { objectId } = require('./common.validation');

const calendarParams = Joi.object({
  contestId: objectId.required().label('contestId'),
});

module.exports = {
  calendarParams,
};
