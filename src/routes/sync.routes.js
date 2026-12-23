const express = require('express');
const syncController = require('../controllers/sync.controller');
const { authenticate } = require('../middleware/auth');
const { syncLimiter } = require('../middleware/rateLimiter');

const router = express.Router();



router.post('/contests', authenticate, syncLimiter, syncController.syncContests);


router.post('/my-ratings', authenticate, syncLimiter, syncController.syncMyRatings);

module.exports = router;
