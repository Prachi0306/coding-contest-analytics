const express = require('express');
const authController = require('../controllers/auth.controller');
const { validate } = require('../middleware/validate');
const { authenticate } = require('../middleware/auth');
const { authSchemas } = require('../validations');
const {
  loginLimiter,
  registerLimiter,
  verifyLimiter,
  resendLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  changePasswordLimiter,
  accountMutationLimiter,
} = require('../middleware/rateLimiter');

const router = express.Router();


router.post(
  '/register',
  registerLimiter,
  validate(authSchemas.register),
  authController.register
);

router.post(
  '/verify-email',
  verifyLimiter,
  validate(authSchemas.verifyEmail),
  authController.verifyEmail
);

router.post(
  '/resend-verification',
  resendLimiter,
  validate(authSchemas.resendVerification),
  authController.resendVerification
);

router.post(
  '/forgot-password',
  forgotPasswordLimiter,
  validate(authSchemas.forgotPassword),
  authController.forgotPassword
);

router.post(
  '/reset-password',
  resetPasswordLimiter,
  validate(authSchemas.resetPassword),
  authController.resetPassword
);


router.post(
  '/login',
  loginLimiter,
  validate(authSchemas.login),
  authController.login
);



router.put(
  '/change-password',
  authenticate,
  changePasswordLimiter,
  validate(authSchemas.changePassword),
  authController.changePassword
);


router.put(
  '/username',
  authenticate,
  accountMutationLimiter,
  validate(authSchemas.updateUsername),
  authController.updateUsername
);


router.put(
  '/avatar',
  authenticate,
  accountMutationLimiter,
  validate(authSchemas.updateAvatar),
  authController.updateAvatar
);


router.get(
  '/me',
  authenticate,
  authController.getProfile
);

module.exports = router;
