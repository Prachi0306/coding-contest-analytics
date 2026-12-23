const express = require('express');
const statsController = require('../controllers/stats.controller');
const { validate } = require('../middleware/validate');
const { statsSchemas } = require('../validations');
const cacheMiddleware = require('../middleware/cache.middleware');

const router = express.Router();


router.get('/', validate(statsSchemas.leaderboardQuery, 'query'), cacheMiddleware(600), statsController.getLeaderboard);

module.exports = router;
