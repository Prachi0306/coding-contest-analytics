jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const crypto = require('crypto');
const axios = require('axios');
const request = require('supertest');
const createApp = require('../../src/app');
const User = require('../../src/models/User');
const authService = require('../../src/services/auth.service');
const emailService = require('../../src/services/email.service');
const userRepository = require('../../src/repositories/user.repository');
const { generateAuthTokens } = require('../../src/utils/jwt');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');
const logger = require('../../src/utils/logger');

const GENERIC_FORGOT_MSG =
  'If an account with that email exists, a password reset link has been sent.';

const makeSelectableResult = (value) => ({
  select: jest.fn().mockResolvedValue(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

describe('Milestone 2 Track 2: Auth UX & Password Reset Security', () => {
  const originalEnv = {
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    FRONTEND_URL: process.env.FRONTEND_URL,
  };
  const originalConfigured = emailService.configured;

  beforeEach(() => {
    process.env.BREVO_API_KEY = 'test-brevo-key';
    process.env.EMAIL_FROM = 'noreply@codecontest.test';
    process.env.FRONTEND_URL = 'https://app.codecontest.test';
    emailService.configured = true;
  });

  afterEach(async () => {
    process.env.BREVO_API_KEY = originalEnv.BREVO_API_KEY;
    process.env.EMAIL_FROM = originalEnv.EMAIL_FROM;
    process.env.FRONTEND_URL = originalEnv.FRONTEND_URL;
    emailService.configured = originalConfigured;
    await resetAllRateLimiters();
    jest.restoreAllMocks();
  });

  describe('User schema reset fields hygiene', () => {
    it('strips resetPasswordToken and related sensitive fields in toJSON and toObject', () => {
      const user = new User({
        email: 'hygiene@example.com',
        username: 'hygieneuser',
        password: 'Password123',
        resetPasswordToken: 'deadbeef'.repeat(8),
        resetPasswordExpiresAt: new Date(Date.now() + 900000),
        resetPasswordAttempts: 2,
        lastPasswordResetRequest: new Date(),
        tokenVersion: 3,
        passwordChangedAt: new Date(),
      });

      const asJson = user.toJSON();
      const asObj = user.toObject();

      for (const serialized of [asJson, asObj]) {
        expect(serialized.resetPasswordToken).toBeUndefined();
        expect(serialized.resetPasswordExpiresAt).toBeUndefined();
        expect(serialized.resetPasswordAttempts).toBeUndefined();
        expect(serialized.lastPasswordResetRequest).toBeUndefined();
        expect(serialized.passwordChangedAt).toBeUndefined();
        expect(serialized.tokenVersion).toBeUndefined();
        expect(serialized.password).toBeUndefined();
      }
    });
  });

  describe('POST /api/auth/forgot-password', () => {
    it('atomically reserves cooldown with 256-bit token, stores SHA-256 hash, sends fragment-only URL without email, and never logs token', async () => {
      const userId = '507f1f77bcf86cd799439021';
      const findOneAndUpdateSpy = jest.spyOn(User, 'findOneAndUpdate').mockImplementation(
        async (filter, update) => ({
          _id: userId,
          email: filter.email,
          isActive: true,
          isVerified: true,
          resetPasswordToken: update.$set.resetPasswordToken,
          resetPasswordExpiresAt: update.$set.resetPasswordExpiresAt,
          resetPasswordAttempts: update.$set.resetPasswordAttempts,
          lastPasswordResetRequest: update.$set.lastPasswordResetRequest,
        })
      );
      const axiosSpy = jest
        .spyOn(axios, 'post')
        .mockResolvedValue({ data: { messageId: 'brevo-msg-1' } });
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      const beforeTs = Date.now();
      const app = createApp();
      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: '  Alice@Example.COM  ' });
      const afterTs = Date.now();

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        message: GENERIC_FORGOT_MSG,
      });

      expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
      const [filter, updateOp, options] = findOneAndUpdateSpy.mock.calls[0];
      expect(filter.email).toBe('alice@example.com');
      expect(filter.isActive).toBe(true);
      expect(filter.isVerified).toBe(true);
      expect(Array.isArray(filter.$or)).toBe(true);
      expect(filter.$or).toHaveLength(3);
      expect(options).toEqual({ new: true });

      const storedHash = updateOp.$set.resetPasswordToken;
      const expiryMs = new Date(updateOp.$set.resetPasswordExpiresAt).getTime();

      expect(storedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(updateOp.$set.resetPasswordAttempts).toBe(0);
      expect(expiryMs).toBeGreaterThanOrEqual(beforeTs + 15 * 60 * 1000 - 1000);
      expect(expiryMs).toBeLessThanOrEqual(afterTs + 15 * 60 * 1000 + 1000);

      expect(axiosSpy).toHaveBeenCalledTimes(1);
      const [brevoUrl, brevoPayload, brevoConfig] = axiosSpy.mock.calls[0];
      expect(brevoUrl).toBe('https://api.brevo.com/v3/smtp/email');
      expect(brevoConfig.timeout).toBe(10000);
      expect(brevoConfig.headers['api-key']).toBe('test-brevo-key');
      expect(brevoPayload.sender.email).toBe('noreply@codecontest.test');
      expect(brevoPayload.to).toEqual([{ email: 'alice@example.com' }]);

      const linkMatch = brevoPayload.htmlContent.match(/href="([^"]+)"/);
      expect(linkMatch).not.toBeNull();
      const parsedResetUrl = new URL(linkMatch[1]);
      expect(parsedResetUrl.origin).toBe('https://app.codecontest.test');
      expect(parsedResetUrl.pathname).toBe('/reset-password');
      // Must NOT expose email or token in query parameters
      expect(parsedResetUrl.search).toBe('');
      expect(parsedResetUrl.href.toLowerCase()).not.toContain('alice@example.com');

      const hashParams = new URLSearchParams(parsedResetUrl.hash.replace(/^#/, ''));
      const rawToken = hashParams.get('token');
      expect(rawToken).toMatch(/^[a-f0-9]{64}$/);
      expect(rawToken).not.toBe(storedHash);
      const computedHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      expect(computedHash).toBe(storedHash);

      const combinedLogs = [
        ...infoSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat(),
      ].join(' ');
      expect(combinedLogs).not.toContain(rawToken);
      expect(combinedLogs).not.toContain(linkMatch[1]);
    });

    it('returns identical generic 200 when atomic reservation returns null (missing/unverified/inactive/cooldown) or Brevo fails', async () => {
      const findOneAndUpdateSpy = jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue(null);
      const axiosSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: { messageId: 'm' } });
      const app = createApp();

      for (const addr of ['missing@example.com', 'unverified@example.com', 'cooldown@example.com']) {
        await resetAllRateLimiters();
        const res = await request(app)
          .post('/api/auth/forgot-password')
          .send({ email: addr });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, message: GENERIC_FORGOT_MSG });
      }
      expect(axiosSpy).not.toHaveBeenCalled();

      // Brevo failure scopes rollback to exact { _id, resetPasswordToken: hashedToken } and still returns 200
      await resetAllRateLimiters();
      let capturedHash = '';
      findOneAndUpdateSpy.mockImplementationOnce(async (_filter, update) => {
        capturedHash = update.$set.resetPasswordToken;
        return {
          _id: '507f1f77bcf86cd799439022',
          email: 'brevoerr@example.com',
          isActive: true,
          isVerified: true,
          resetPasswordToken: capturedHash,
        };
      });
      const updateSpy = jest.spyOn(User, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
      axiosSpy.mockRejectedValueOnce(new Error('Brevo upstream timeout'));
      jest.spyOn(logger, 'error').mockImplementation(() => {});

      const errRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'brevoerr@example.com' });

      expect(errRes.status).toBe(200);
      expect(errRes.body).toEqual({ success: true, message: GENERIC_FORGOT_MSG });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith(
        { _id: '507f1f77bcf86cd799439022', resetPasswordToken: capturedHash },
        {
          $unset: {
            resetPasswordToken: 1,
            resetPasswordExpiresAt: 1,
          },
          $set: {
            resetPasswordAttempts: 0,
          },
        }
      );
    });

    it('rejects invalid email with 422 and rate-limits after 3 requests per 15m IP window with 429', async () => {
      jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue(null);
      const app = createApp();

      const badRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'not-an-email' });
      expect(badRes.status).toBe(422);

      await resetAllRateLimiters();

      for (let i = 0; i < 3; i += 1) {
        const res = await request(app)
          .post('/api/auth/forgot-password')
          .send({ email: `user${i}@example.com` });
        expect(res.status).toBe(200);
      }

      const limitedRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'user4@example.com' });
      expect(limitedRes.status).toBe(429);
    });
  });

  describe('POST /api/auth/reset-password', () => {
    it('validates password complexity and confirmation matching via Joi and enforces resetPasswordLimiter 429', async () => {
      jest.spyOn(User, 'findOneAndUpdate').mockReturnValue(makeSelectableResult(null));
      const app = createApp();

      const weakRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: 'a'.repeat(64),
          newPassword: 'weak',
          confirmNewPassword: 'weak',
        });
      expect(weakRes.status).toBe(422);

      const mismatchRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: 'a'.repeat(64),
          newPassword: 'StrongPassword1',
          confirmNewPassword: 'StrongPassword2',
        });
      expect(mismatchRes.status).toBe(422);

      await resetAllRateLimiters();

      // resetPasswordLimiter allows max 10 requests per 15m IP window; 11th returns 429
      for (let i = 0; i < 10; i += 1) {
        const res = await request(app)
          .post('/api/auth/reset-password')
          .send({
            token: 'd'.repeat(64),
            newPassword: 'StrongPassword1',
            confirmNewPassword: 'StrongPassword1',
          });
        expect(res.status).toBe(400);
      }

      const limited = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: 'd'.repeat(64),
          newPassword: 'StrongPassword1',
          confirmNewPassword: 'StrongPassword1',
        });
      expect(limited.status).toBe(429);
    });

    it('atomically consumes valid token, saves new password to trigger tokenVersion/passwordChangedAt bump, and rejects replay', async () => {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      const mockUserDoc = {
        _id: '507f1f77bcf86cd799439031',
        email: 'reset@example.com',
        username: 'resetuser',
        tokenVersion: 0,
        resetPasswordToken: tokenHash,
        save: jest.fn(async function save() {
          this.tokenVersion += 1;
          this.passwordChangedAt = new Date();
          return this;
        }),
      };

      const findUpdateSpy = jest
        .spyOn(User, 'findOneAndUpdate')
        .mockReturnValueOnce(makeSelectableResult(mockUserDoc))
        .mockReturnValueOnce(makeSelectableResult(null))
        .mockReturnValueOnce(makeSelectableResult(null))
        .mockReturnValueOnce(makeSelectableResult(null));

      const app = createApp();
      const firstRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: rawToken,
          newPassword: 'NewStrongPassword1',
          confirmNewPassword: 'NewStrongPassword1',
        });

      expect(firstRes.status).toBe(200);
      expect(firstRes.body.success).toBe(true);
      expect(mockUserDoc.password).toBe('NewStrongPassword1');
      expect(mockUserDoc.save).toHaveBeenCalledTimes(1);
      expect(mockUserDoc.tokenVersion).toBe(1);
      expect(findUpdateSpy.mock.calls[0][1].$unset).toEqual({
        resetPasswordToken: 1,
        resetPasswordExpiresAt: 1,
      });

      const replayRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: rawToken,
          newPassword: 'NewStrongPassword2',
          confirmNewPassword: 'NewStrongPassword2',
        });

      expect(replayRes.status).toBe(400);
      expect(replayRes.body.message).toMatch(/invalid or expired/i);
    });

    it('scopes expired-token cleanup using both _id, resetPasswordToken, and expiry cutoff', async () => {
      const updateOneSpy = jest.spyOn(User, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(User, 'findOneAndUpdate')
        .mockReturnValueOnce(makeSelectableResult(null))
        .mockReturnValueOnce(
          makeSelectableResult({
            _id: '507f1f77bcf86cd799439032',
            resetPasswordToken: 'old_hash_val',
            resetPasswordExpiresAt: new Date(Date.now() - 1000),
            resetPasswordAttempts: 1,
          })
        );

      const app = createApp();
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'expired@example.com',
          token: 'b'.repeat(64),
          newPassword: 'NewStrongPassword1',
          confirmNewPassword: 'NewStrongPassword1',
        });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/expired/i);
      expect(updateOneSpy).toHaveBeenCalledWith(
        {
          _id: '507f1f77bcf86cd799439032',
          resetPasswordToken: 'old_hash_val',
          resetPasswordExpiresAt: { $lte: expect.any(Date) },
        },
        {
          $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 },
          $set: { resetPasswordAttempts: 0 },
        }
      );
    });

    it('scopes 5-attempt lockout cleanup by _id and exact resetPasswordToken and handles token-only exhausted tokens', async () => {
      const updateOneSpy = jest.spyOn(User, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(User, 'findOneAndUpdate')
        .mockReturnValueOnce(makeSelectableResult(null))
        .mockReturnValueOnce(
          makeSelectableResult({
            _id: '507f1f77bcf86cd799439033',
            resetPasswordToken: 'locked_hash_val',
            resetPasswordExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
            resetPasswordAttempts: 5,
          })
        );

      const app = createApp();
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'locked@example.com',
          token: 'c'.repeat(64),
          newPassword: 'NewStrongPassword1',
          confirmNewPassword: 'NewStrongPassword1',
        });

      expect(res.status).toBe(429);
      expect(res.body.message).toMatch(/too many failed reset attempts/i);
      expect(updateOneSpy).toHaveBeenCalledWith(
        {
          _id: '507f1f77bcf86cd799439033',
          resetPasswordToken: 'locked_hash_val',
        },
        { $unset: { resetPasswordToken: 1, resetPasswordExpiresAt: 1 } }
      );

      // Token-only path against exhausted token (claimFilter miss -> exhaustedMatch hit) returns 429
      jest.spyOn(User, 'findOneAndUpdate')
        .mockReturnValueOnce(makeSelectableResult(null))
        .mockReturnValueOnce(
          makeSelectableResult({
            _id: '507f1f77bcf86cd799439035',
          })
        );

      const tokenOnlyExhausted = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: 'e'.repeat(64),
          newPassword: 'NewStrongPassword1',
          confirmNewPassword: 'NewStrongPassword1',
        });
      expect(tokenOnlyExhausted.status).toBe(429);
    });

    it('supports token-only reset without email and enforces Milestone 1 JWT invalidation on authenticate middleware', async () => {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      const userState = {
        _id: '507f1f77bcf86cd799439034',
        email: 'jwtcheck@example.com',
        username: 'jwtcheckuser',
        role: 'user',
        isActive: true,
        tokenVersion: 0,
        passwordChangedAt: null,
        resetPasswordToken: tokenHash,
        save: jest.fn(async function save() {
          this.tokenVersion += 1;
          this.passwordChangedAt = new Date();
          return this;
        }),
      };

      const oldTokens = generateAuthTokens({
        _id: userState._id,
        email: userState.email,
        username: userState.username,
        tokenVersion: 0,
      });

      jest.spyOn(User, 'findOneAndUpdate').mockReturnValueOnce(makeSelectableResult(userState));
      await authService.resetPassword({
        token: rawToken,
        newPassword: 'NewStrongPassword1',
      });

      expect(userState.tokenVersion).toBe(1);
      expect(userState.passwordChangedAt).toBeInstanceOf(Date);

      jest.spyOn(userRepository, 'findById').mockResolvedValue({
        _id: userState._id,
        email: userState.email,
        username: userState.username,
        role: 'user',
        isActive: true,
        tokenVersion: userState.tokenVersion,
        passwordChangedAt: userState.passwordChangedAt,
      });

      const app = createApp();
      const oldJwtRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${oldTokens.accessToken}`);

      expect(oldJwtRes.status).toBe(401);
      expect(oldJwtRes.body.message).toMatch(/session expired|password change/i);
    });
  });
});
