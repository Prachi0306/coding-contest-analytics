const express = require('express');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { platformSchemas } = require('../validations');
const platformController = require('../controllers/platform.controller');
const cacheMiddleware = require('../middleware/cache.middleware');

const router = express.Router();


router.get('/profile', authenticate, cacheMiddleware(60), platformController.getProfile);

router.get('/status', authenticate, platformController.getConnectionStatus);

router.post('/connect', authenticate, validate(platformSchemas.connectPlatforms), platformController.connectPlatforms);

module.exports = router;
