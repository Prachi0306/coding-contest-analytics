const userRepository = require('../repositories/user.repository');
const { generateAuthTokens } = require('../utils/jwt');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');


class AuthService {

  async register({ email, username, password, handles, platformHandles }) {
    const crypto = require('crypto');
    const bcrypt = require('bcryptjs');
    const emailService = require('./email.service');
    const User = require('../models/User');

    let user = await User.findOne({ email: email.toLowerCase() });
    
    if (user && user.isVerified) {
      throw AppError.conflict('An account with this email already exists');
    }

    const usernameTaken = await User.findOne({ username, _id: { $ne: user?._id } });
    if (usernameTaken) {
      throw AppError.conflict('This username is already taken');
    }

    const mergedInput = { ...(handles || {}), ...(platformHandles || {}) };
    const canonicalPlatformHandles = {
      codeforces: (mergedInput.codeforces || '').trim(),
      leetcode: (mergedInput.leetcode || '').trim(),
      codechef: (mergedInput.codechef || '').trim(),
    };
    const legacyHandles = {
      codeforces: canonicalPlatformHandles.codeforces,
      leetcode: canonicalPlatformHandles.leetcode,
    };

    const token = crypto.randomBytes(32).toString('hex');
    const hashedToken = await bcrypt.hash(token, 10);
    const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    if (user) {
      user.verificationToken = hashedToken;
      user.verificationTokenExpiresAt = tokenExpiry;
      user.password = password; // update password to new one if unverified
      user.username = username;
      if (handles || platformHandles) {
        user.platformHandles = {
          codeforces: canonicalPlatformHandles.codeforces || user.platformHandles?.codeforces || '',
          leetcode: canonicalPlatformHandles.leetcode || user.platformHandles?.leetcode || '',
          codechef: canonicalPlatformHandles.codechef || user.platformHandles?.codechef || '',
        };
        user.handles = {
          codeforces: user.platformHandles.codeforces,
          leetcode: user.platformHandles.leetcode,
        };
      }
      user.verificationAttempts = 0;
      user.lastVerificationResend = new Date();
      await user.save();
    } else {
      user = await userRepository.create({
        email,
        username,
        password,
        handles: legacyHandles,
        platformHandles: canonicalPlatformHandles,
      });
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            verificationToken: hashedToken,
            verificationTokenExpiresAt: tokenExpiry,
            isVerified: false,
            verificationAttempts: 0,
            lastVerificationResend: new Date()
          }
        }
      );
    }

    await emailService.sendVerificationEmail(email, token);

    logger.info(`New user registered, verification required: ${username} (${email})`);

    return {
      message: 'Verification email sent. Please verify your account.',
      requiresVerification: true,
      email: user.email,
    };
  }

  async verifyEmail({ email, token }) {
    const bcrypt = require('bcryptjs');
    const User = require('../models/User');
    const user = await User.findOne({ email: email.toLowerCase() }).select('+verificationToken +verificationTokenExpiresAt +verificationAttempts');
    
    if (!user) {
      throw AppError.notFound('User not found');
    }

    if (user.isVerified) {
      throw AppError.badRequest('Email is already verified');
    }

    if (user.verificationAttempts >= 5) {
      throw AppError.tooManyRequests('Too many failed attempts. Please request a new verification code.');
    }

    if (!user.verificationToken) {
      throw AppError.badRequest('No active verification token found');
    }

    const isValid = await bcrypt.compare(token, user.verificationToken);
    if (!isValid) {
      user.verificationAttempts = (user.verificationAttempts || 0) + 1;
      await user.save();
      throw AppError.badRequest('Invalid verification token');
    }

    if (new Date() > user.verificationTokenExpiresAt) {
      throw AppError.badRequest('Verification token has expired');
    }

    user.isVerified = true;
    user.verificationToken = undefined;
    user.verificationTokenExpiresAt = undefined;
    user.verificationAttempts = 0;
    await user.save();

    await userRepository.updateLastLogin(user._id);
    const tokens = generateAuthTokens(user);

    logger.info(`User email verified: ${user.email}`);

    return {
      message: 'Email verified successfully',
      user: user.toJSON(),
      tokens,
    };
  }

  async resendVerification(email) {
    const crypto = require('crypto');
    const bcrypt = require('bcryptjs');
    const emailService = require('./email.service');
    const User = require('../models/User');

    const user = await User.findOne({ email: email.toLowerCase() }).select('+lastVerificationResend');
    
    if (!user || user.isVerified) {
      return { message: 'If your email is registered and unverified, a verification link has been sent.' };
    }

    if (user.lastVerificationResend && (Date.now() - user.lastVerificationResend.getTime() < 60000)) {
      throw AppError.tooManyRequests('Please wait a minute before requesting another verification email');
    }

    const token = crypto.randomBytes(32).toString('hex');
    const hashedToken = await bcrypt.hash(token, 10);
    const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          verificationToken: hashedToken,
          verificationTokenExpiresAt: tokenExpiry,
          verificationAttempts: 0,
          lastVerificationResend: new Date()
        }
      }
    );

    await emailService.sendVerificationEmail(email, token);
    
    return {
      message: 'If your email is registered and unverified, a verification link has been sent.',
    };
  }


  async login({ email, username, password }) {
    const identifier = email || username;

    const user = await userRepository.findByCredentials(identifier);
    if (!user) {
      throw AppError.unauthorized('Invalid email/username or password');
    }

    if (!user.isVerified) {
      throw AppError.forbidden('Email not verified. Please verify your email before logging in.');
    }

    if (!user.isActive) {
      throw AppError.forbidden('This account has been deactivated. Please contact support.');
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      throw AppError.unauthorized('Invalid email/username or password');
    }

    await userRepository.updateLastLogin(user._id);

    const tokens = generateAuthTokens(user);

    logger.info(`User logged in: ${user.username} (${user.email})`);

    return {
      user: user.toJSON(),
      tokens,
    };
  }


  async changePassword(userId, currentPassword, newPassword) {
    const user = await userRepository.findById(userId, '+password');
    if (!user) {
      throw AppError.notFound('User not found');
    }

    const isPasswordValid = await user.comparePassword(currentPassword);
    if (!isPasswordValid) {
      throw AppError.unauthorized('Current password is incorrect');
    }

    const updatedUser = await userRepository.updatePassword(userId, newPassword);

    logger.info(`Password changed for user: ${user.username}`);

    const tokenSource = updatedUser || {
      _id: user._id,
      email: user.email,
      username: user.username,
      tokenVersion: (user.tokenVersion || 0) + 1,
    };
    return { tokens: generateAuthTokens(tokenSource) };
  }

  async forgotPassword(email) {
    const crypto = require('crypto');
    const emailService = require('./email.service');
    const User = require('../models/User');

    const GENERIC_MESSAGE =
      'If an account with that email exists, a password reset link has been sent.';
    const startedAt = Date.now();
    // Bounded minimum response floor + small jitter reduces trivial missing-vs-valid latency oracle
    // without resorting to unreliable fire-and-forget email dispatch.
    const minDurationMs =
      process.env.NODE_ENV === 'test'
        ? 0
        : 220 + crypto.randomInt(0, 61);
    const waitRemainingDelay = async () => {
      const remaining = minDurationMs - (Date.now() - startedAt);
      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
    };

    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalizedEmail) {
      await waitRemainingDelay();
      return { message: GENERIC_MESSAGE };
    }

    const now = new Date();
    const cooldownCutoff = new Date(now.getTime() - 60 * 1000);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
    const tokenExpiry = new Date(now.getTime() + 15 * 60 * 1000);

    // Atomically check account eligibility + 60s cooldown and reserve new reset token in one write lock
    const reservedUser = await User.findOneAndUpdate(
      {
        email: normalizedEmail,
        isActive: true,
        isVerified: true,
        $or: [
          { lastPasswordResetRequest: null },
          { lastPasswordResetRequest: { $exists: false } },
          { lastPasswordResetRequest: { $lte: cooldownCutoff } },
        ],
      },
      {
        $set: {
          resetPasswordToken: hashedToken,
          resetPasswordExpiresAt: tokenExpiry,
          resetPasswordAttempts: 0,
          lastPasswordResetRequest: now,
        },
      },
      { new: true }
    );

    if (!reservedUser) {
      await waitRemainingDelay();
      return { message: GENERIC_MESSAGE };
    }

    try {
      await emailService.sendPasswordResetEmail(reservedUser.email, rawToken);
    } catch (err) {
      await User.updateOne(
        { _id: reservedUser._id, resetPasswordToken: hashedToken },
        {
          $unset: {
            resetPasswordToken: 1,
            resetPasswordExpiresAt: 1,
          },
          $set: {
            resetPasswordAttempts: 0,
          },
        }
      ).catch(() => {});

      logger.error(
        `Password reset email delivery failed for user ${reservedUser._id}: ${err.message}`
      );
    }

    await waitRemainingDelay();
    return { message: GENERIC_MESSAGE };
  }

  async resetPassword({ email, token, newPassword }) {
    const crypto = require('crypto');
    const User = require('../models/User');

    const normalizedEmail =
      typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
    const trimmedToken = typeof token === 'string' ? token.trim() : '';

    if (!trimmedToken) {
      throw AppError.badRequest('Invalid or expired password reset token.');
    }

    const submittedTokenHash = crypto
      .createHash('sha256')
      .update(trimmedToken)
      .digest('hex');
    const now = new Date();

    const claimFilter = {
      resetPasswordToken: submittedTokenHash,
      resetPasswordExpiresAt: { $gt: now },
      resetPasswordAttempts: { $lt: 5 },
      isActive: true,
    };
    if (normalizedEmail) {
      claimFilter.email = normalizedEmail;
    }

    // Atomically consume single-use reset token so concurrent requests cannot replay it
    const claimedUser = await User.findOneAndUpdate(
      claimFilter,
      {
        $unset: {
          resetPasswordToken: 1,
          resetPasswordExpiresAt: 1,
        },
        $set: {
          resetPasswordAttempts: 0,
        },
      },
      { new: false }
    ).select('+password +resetPasswordToken +resetPasswordExpiresAt +resetPasswordAttempts');

    if (claimedUser) {
      const storedHashBuf = Buffer.from(String(claimedUser.resetPasswordToken || ''), 'hex');
      const submittedHashBuf = Buffer.from(submittedTokenHash, 'hex');
      const validHashMatch =
        storedHashBuf.length === submittedHashBuf.length &&
        crypto.timingSafeEqual(storedHashBuf, submittedHashBuf);

      if (!validHashMatch) {
        throw AppError.badRequest('Invalid or expired password reset token.');
      }

      claimedUser.password = newPassword;
      // Save invokes User pre-save hook: bcrypt(12), tokenVersion += 1, passwordChangedAt = now
      await claimedUser.save();

      logger.info(`Password reset completed for user ${claimedUser._id}`);

      return {
        message: 'Password reset successfully. Please sign in with your new password.',
      };
    }

    // Token claim did not succeed: handle attempt tracking, expiry, or invalid token
    if (normalizedEmail) {
      const candidate = await User.findOneAndUpdate(
        {
          email: normalizedEmail,
          resetPasswordToken: { $exists: true },
        },
        { $inc: { resetPasswordAttempts: 1 } },
        { new: true }
      ).select('+resetPasswordToken +resetPasswordExpiresAt +resetPasswordAttempts');

      if (candidate) {
        if ((candidate.resetPasswordAttempts || 0) >= 5) {
          await User.updateOne(
            {
              _id: candidate._id,
              resetPasswordToken: candidate.resetPasswordToken,
            },
            { $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 } }
          );
          throw AppError.tooManyRequests(
            'Too many failed reset attempts. Please request a new password reset link.'
          );
        }

        if (candidate.resetPasswordExpiresAt && candidate.resetPasswordExpiresAt <= now) {
          await User.updateOne(
            {
              _id: candidate._id,
              resetPasswordToken: candidate.resetPasswordToken,
              resetPasswordExpiresAt: { $lte: now },
            },
            {
              $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 },
              $set: { resetPasswordAttempts: 0 },
            }
          );
          throw AppError.badRequest('Password reset link has expired. Please request a new one.');
        }
      }
    } else {
      const exhaustedMatch = await User.findOneAndUpdate(
        {
          resetPasswordToken: submittedTokenHash,
          resetPasswordAttempts: { $gte: 5 },
        },
        {
          $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 },
        },
        { new: true }
      );
      if (exhaustedMatch) {
        throw AppError.tooManyRequests(
          'Too many failed reset attempts. Please request a new password reset link.'
        );
      }

      const expiredMatch = await User.findOneAndUpdate(
        {
          resetPasswordToken: submittedTokenHash,
          resetPasswordExpiresAt: { $lte: now },
        },
        {
          $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 },
          $set: { resetPasswordAttempts: 0 },
        },
        { new: true }
      );
      if (expiredMatch) {
        throw AppError.badRequest('Password reset link has expired. Please request a new one.');
      }
    }

    throw AppError.badRequest('Invalid or expired password reset token.');
  }


  async getProfile(userId) {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw AppError.notFound('User not found');
    }
    return user.toJSON();
  }


  async updateUsername(userId, newUsername) {
    if (!newUsername || typeof newUsername !== 'string') {
      throw AppError.badRequest('Username is required');
    }

    const trimmed = newUsername.trim();
    if (trimmed.length < 3 || trimmed.length > 30) {
      throw AppError.badRequest('Username must be between 3 and 30 characters');
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      throw AppError.badRequest('Username may only contain letters, numbers, underscores, and hyphens');
    }

    const User = require('../models/User');
    const existing = await User.findOne({
      username: new RegExp(`^${trimmed}$`, 'i'),
      _id: { $ne: userId },
    });

    if (existing) {
      throw AppError.conflict('This username is already taken');
    }

    const updatedUser = await userRepository.updateUsername(userId, trimmed);
    if (!updatedUser) {
      throw AppError.notFound('User not found');
    }

    logger.info(`Username updated for user ${userId}: ${trimmed}`);
    return updatedUser.toJSON();
  }


  async updateAvatar(userId, avatarData) {
    if (!avatarData || typeof avatarData !== 'string') {
      throw AppError.badRequest('Valid avatar data or URL is required');
    }

    const trimmed = avatarData.trim();
    let avatarUrl = trimmed;

    if (/^data:image\//i.test(trimmed)) {
      const matches = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!matches) {
        throw AppError.badRequest('Invalid image format. Allowed formats: JPG, JPEG, PNG, WebP');
      }

      const rawFormat = matches[1].toLowerCase();
      const normalizedMime = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
      const cleanBase64 = matches[2].replace(/\s+/g, '');
      const buffer = Buffer.from(cleanBase64, 'base64');

      if (!buffer || buffer.length === 0) {
        throw AppError.badRequest('Invalid image data');
      }

      const MAX_SIZE = 5 * 1024 * 1024; // 5MB
      if (buffer.length > MAX_SIZE) {
        throw AppError.badRequest('Image size exceeds the maximum limit of 5MB');
      }

      const isPng = buffer.length >= 4 &&
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
      const isJpeg = buffer.length >= 3 &&
        buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
      const isWebp = buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP';

      const validMagic =
        (normalizedMime === 'png' && isPng) ||
        (normalizedMime === 'jpeg' && isJpeg) ||
        (normalizedMime === 'webp' && isWebp);

      if (!validMagic) {
        throw AppError.badRequest('Image content does not match the declared format');
      }

      // Persist inline data URL in MongoDB so avatars survive ephemeral container restarts
      avatarUrl = `data:image/${normalizedMime};base64,${cleanBase64}`;
    } else if (/^https?:\/\//i.test(trimmed)) {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw AppError.badRequest('Invalid image URL or image format');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw AppError.badRequest('Invalid image URL or image format');
      }
      avatarUrl = parsed.toString();
    } else if (trimmed.startsWith('/uploads/') && !trimmed.includes('..')) {
      avatarUrl = trimmed;
    } else {
      throw AppError.badRequest('Invalid image URL or image format');
    }

    const updatedUser = await userRepository.updateAvatar(userId, avatarUrl);
    if (!updatedUser) {
      throw AppError.notFound('User not found');
    }

    logger.info(
      `Avatar updated for user ${userId}: ${avatarUrl.startsWith('data:') ? 'data:image (inline)' : avatarUrl}`
    );
    return updatedUser.toJSON();
  }
}

module.exports = new AuthService();

