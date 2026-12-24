const { verifyToken } = require('../utils/jwt');
const userRepository = require('../repositories/user.repository');
const AppError = require('../utils/AppError');
const asyncHandler = require('../utils/asyncHandler');
const logger = require('../utils/logger');


const _isTokenInvalidatedByPasswordChange = (decoded, user) => {
  const currentVersion = typeof user.tokenVersion === 'number' ? user.tokenVersion : 0;
  if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== currentVersion) {
    return true;
  }
  if (
    decoded.tokenVersion === undefined &&
    user.passwordChangedAt &&
    decoded.iat &&
    decoded.iat * 1000 < new Date(user.passwordChangedAt).getTime()
  ) {
    return true;
  }
  return false;
};


const authenticate = asyncHandler(async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw AppError.unauthorized('Access denied. No token provided.');
  }

  const token = authHeader.split(' ')[1];

  if (!token || token === 'null' || token === 'undefined') {
    throw AppError.unauthorized('Access denied. Invalid token format.');
  }

  let decoded;
  try {
    decoded = verifyToken(token);
  } catch (error) {

    throw error;
  }

  const user = await userRepository.findById(decoded.id);

  if (!user) {
    logger.warn('Token valid but user no longer exists', { userId: decoded.id });
    throw AppError.unauthorized('The user belonging to this token no longer exists.');
  }

  if (!user.isActive) {
    logger.warn('Token valid but user account is deactivated', { userId: decoded.id });
    throw AppError.forbidden('This account has been deactivated. Please contact support.');
  }

  if (_isTokenInvalidatedByPasswordChange(decoded, user)) {
    throw AppError.unauthorized('Session expired due to password change. Please log in again.');
  }

  req.user = {
    id: user._id.toString(),
    email: user.email,
    username: user.username,
    platformHandles: typeof user.getResolvedHandles === 'function'
      ? user.getResolvedHandles()
      : (user.platformHandles || user.handles || {}),
  };

  next();
});


const optionalAuth = asyncHandler(async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next();
  }

  const token = authHeader.split(' ')[1];

  if (!token || token === 'null' || token === 'undefined') {
    return next();
  }

  try {
    const decoded = verifyToken(token);
    const user = await userRepository.findById(decoded.id);

    if (user && user.isActive && !_isTokenInvalidatedByPasswordChange(decoded, user)) {
      req.user = {
        id: user._id.toString(),
        email: user.email,
        username: user.username,
        platformHandles: typeof user.getResolvedHandles === 'function'
          ? user.getResolvedHandles()
          : (user.platformHandles || user.handles || {}),
      };
    }
  } catch (error) {
    logger.debug('Optional auth: token invalid, proceeding as anonymous', {
      error: error.message,
    });
  }

  next();
});

module.exports = { authenticate, optionalAuth };
