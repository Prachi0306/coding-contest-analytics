const express = require('express');
const { downloadCalendarICS } = require('../controllers/calendar.controller');
const { validate } = require('../middleware/validate');
const { calendarSchemas } = require('../validations');

const router = express.Router();


router.get('/:contestId', validate(calendarSchemas.calendarParams, 'params'), downloadCalendarICS);

module.exports = router;
