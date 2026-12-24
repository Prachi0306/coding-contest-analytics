jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  createWorkerRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
  hasRecentAuthError: jest.fn(() => false),
}));

const axios = require('axios');
const crypto = require('crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const createApp = require('../../src/app');
const User = require('../../src/models/User');
const emailService = require('../../src/services/email.service');
const { resetAllRateLimiters } = require('../../src/middleware/rateLimiter');

let MongoMemoryServer = null;
try {
  ({ MongoMemoryServer } = require('mongodb-memory-server'));
} catch {
  MongoMemoryServer = null;
}

const TEST_URI = process.env.TEST_MONGODB_URI;

function assertSafeTestUri(uri) {
  if (!uri || typeof uri !== 'string') {
    throw new Error('TEST_MONGODB_URI is required for MongoDB integration tests.');
  }
  if (uri.startsWith('mongodb+srv://') || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(uri)) {
    throw new Error(`Refusing to run integration tests against non-local MongoDB URI: ${uri}`);
  }
  if (process.env.MONGODB_URI && uri.trim() === process.env.MONGODB_URI.trim()) {
    throw new Error('Refusing to run integration tests against MONGODB_URI.');
  }
}

function extractTokenFromBrevoHtml(htmlContent) {
  const match = String(htmlContent || '').match(/href="([^"]+)"/);
  if (!match) return { url: null, token: '' };
  const parsed = new URL(match[1]);
  const hashToken = new URLSearchParams(parsed.hash.replace(/^#/, '')).get('token');
  const queryToken = parsed.searchParams.get('token');
  return {
    url: parsed,
    token: (hashToken || queryToken || '').trim(),
  };
}

const canRunMongoTests = Boolean(TEST_URI || (MongoMemoryServer && process.env.ENABLE_MONGOMS === '1'));
const describeMongo = canRunMongoTests ? describe : describe.skip;

describeMongo('Milestone 2 Track 2 MongoDB Integration: Password Reset Concurrency & JWT Invalidation', () => {
  let mongoServer;
  const originalEnv = {
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    FRONTEND_URL: process.env.FRONTEND_URL,
  };
  const originalConfigured = emailService.configured;

  beforeAll(async () => {
    let uri = TEST_URI;
    if (uri) {
      assertSafeTestUri(uri);
    } else if (MongoMemoryServer) {
      mongoServer = await MongoMemoryServer.create();
      uri = mongoServer.getUri();
    }
    await mongoose.connect(uri);
    await User.init();
  }, 120000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  beforeEach(async () => {
    process.env.BREVO_API_KEY = 'test-brevo-key';
    process.env.EMAIL_FROM = 'noreply@codecontest.test';
    process.env.FRONTEND_URL = 'https://app.codecontest.test';
    emailService.configured = true;
    await resetAllRateLimiters();
    await User.deleteMany({});
  });

  afterEach(() => {
    process.env.BREVO_API_KEY = originalEnv.BREVO_API_KEY;
    process.env.EMAIL_FROM = originalEnv.EMAIL_FROM;
    process.env.FRONTEND_URL = originalEnv.FRONTEND_URL;
    emailService.configured = originalConfigured;
    jest.restoreAllMocks();
  });

  it('enforces atomic cooldown on concurrent forgot-password requests and sends only one fragment reset link', async () => {
    const app = createApp();
    const sentTokens = [];

    const axiosPostSpy = jest.spyOn(axios, 'post').mockImplementation(async (_url, payload) => {
      const { url, token } = extractTokenFromBrevoHtml(payload.htmlContent);
      expect(url.search).toBe('');
      expect(url.href.toLowerCase()).not.toContain('raceforgot@example.com');
      sentTokens.push(token);
      return { data: { messageId: `mock-brevo-${sentTokens.length}` } };
    });

    await User.create({
      email: 'raceforgot@example.com',
      username: 'raceforgotuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    // Fire 3 concurrent forgot-password requests (within IP limiter max: 3)
    const responses = await Promise.all([
      request(app).post('/api/auth/forgot-password').send({ email: 'raceforgot@example.com' }),
      request(app).post('/api/auth/forgot-password').send({ email: '  RACEFORGOT@example.com ' }),
      request(app).post('/api/auth/forgot-password').send({ email: 'raceforgot@example.com' }),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body.message).toBe(
        'If an account with that email exists, a password reset link has been sent.'
      );
    }

    expect(axiosPostSpy).toHaveBeenCalledTimes(1);
    expect(sentTokens).toHaveLength(1);
    expect(sentTokens[0]).toMatch(/^[a-f0-9]{64}$/);

    // Token-only reset succeeds with the single dispatched token
    const resetRes = await request(app).post('/api/auth/reset-password').send({
      token: sentTokens[0],
      newPassword: 'NewPassword456',
      confirmNewPassword: 'NewPassword456',
    });
    expect(resetRes.status).toBe(200);
  });

  it('enforces atomic single-use reset under concurrent requests using token alone, invalidates old JWTs, and allows new login', async () => {
    const app = createApp();
    let capturedResetToken = '';

    const axiosPostSpy = jest.spyOn(axios, 'post').mockImplementation(async (_url, payload) => {
      capturedResetToken = extractTokenFromBrevoHtml(payload.htmlContent).token;
      return { data: { messageId: 'mock-brevo-id' } };
    });

    const user = await User.create({
      email: 'concurrent@example.com',
      username: 'concurrentuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'concurrent@example.com', password: 'OldPassword123' });
    expect(loginRes.status).toBe(200);
    const oldAccessToken = loginRes.body.data.tokens.accessToken;

    const meBeforeReset = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldAccessToken}`);
    expect(meBeforeReset.status).toBe(200);

    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'concurrent@example.com' });
    expect(forgotRes.status).toBe(200);
    expect(axiosPostSpy).toHaveBeenCalledTimes(1);
    expect(capturedResetToken).toMatch(/^[a-f0-9]{64}$/);

    const dbUserBeforeReset = await User.findById(user._id).select(
      '+resetPasswordToken +resetPasswordExpiresAt +resetPasswordAttempts'
    );
    const expectedHash = crypto.createHash('sha256').update(capturedResetToken).digest('hex');
    expect(dbUserBeforeReset.resetPasswordToken).toBe(expectedHash);
    expect(dbUserBeforeReset.resetPasswordToken).not.toBe(capturedResetToken);

    const [r1, r2] = await Promise.all([
      request(app).post('/api/auth/reset-password').send({
        token: capturedResetToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
      request(app).post('/api/auth/reset-password').send({
        token: capturedResetToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
    ]);

    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 400]);

    const meAfterReset = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldAccessToken}`);
    expect(meAfterReset.status).toBe(401);

    const oldPwdLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'concurrent@example.com', password: 'OldPassword123' });
    expect(oldPwdLogin.status).toBe(401);

    const newPwdLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'concurrent@example.com', password: 'NewPassword456' });
    expect(newPwdLogin.status).toBe(200);

    const meWithNewJwt = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${newPwdLogin.body.data.tokens.accessToken}`);
    expect(meWithNewJwt.status).toBe(200);
  });

  it('locks out token deterministically under sequential and concurrent failed attempts near the 5-attempt threshold', async () => {
    const app = createApp();
    let capturedResetToken = '';

    jest.spyOn(axios, 'post').mockImplementation(async (_url, payload) => {
      capturedResetToken = extractTokenFromBrevoHtml(payload.htmlContent).token;
      return { data: { messageId: 'mock-brevo-lockout' } };
    });

    const user = await User.create({
      email: 'lockout@example.com',
      username: 'lockoutuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'lockout@example.com' });

    const wrongToken = 'f'.repeat(64);
    for (let i = 1; i <= 3; i += 1) {
      const wrongRes = await request(app).post('/api/auth/reset-password').send({
        email: 'lockout@example.com',
        token: wrongToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      });
      expect(wrongRes.status).toBe(400);
    }

    // Concurrent 4th, 5th, 6th failed attempts
    const concurrentFails = await Promise.all([
      request(app).post('/api/auth/reset-password').send({
        email: 'lockout@example.com',
        token: wrongToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
      request(app).post('/api/auth/reset-password').send({
        email: 'lockout@example.com',
        token: wrongToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
      request(app).post('/api/auth/reset-password').send({
        email: 'lockout@example.com',
        token: wrongToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
    ]);

    expect(concurrentFails.some((r) => r.status === 429)).toBe(true);
    for (const r of concurrentFails) {
      expect([400, 429]).toContain(r.status);
    }

    const dbUserAfterLockout = await User.findById(user._id).select(
      '+resetPasswordToken +resetPasswordExpiresAt'
    );
    expect(dbUserAfterLockout.resetPasswordToken).toBeUndefined();
    expect(dbUserAfterLockout.resetPasswordExpiresAt).toBeUndefined();

    const realAfterLockout = await request(app).post('/api/auth/reset-password').send({
      token: capturedResetToken,
      newPassword: 'NewPassword456',
      confirmNewPassword: 'NewPassword456',
    });
    expect(realAfterLockout.status).toBe(400);
  });

  it('prevents a valid reset and concurrent wrong attempts from creating split state or double-success', async () => {
    const app = createApp();
    let capturedResetToken = '';

    jest.spyOn(axios, 'post').mockImplementation(async (_url, payload) => {
      capturedResetToken = extractTokenFromBrevoHtml(payload.htmlContent).token;
      return { data: { messageId: 'mock-brevo-mixed-race' } };
    });

    const user = await User.create({
      email: 'mixedrace@example.com',
      username: 'mixedraceuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'mixedrace@example.com' });

    // Set attempts to 4 so valid attempt races against multiple wrong attempts right at lockout threshold
    await User.updateOne({ _id: user._id }, { $set: { resetPasswordAttempts: 4 } });

    const [validRes, wrongRes1, wrongRes2] = await Promise.all([
      request(app).post('/api/auth/reset-password').send({
        token: capturedResetToken,
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
      request(app).post('/api/auth/reset-password').send({
        email: 'mixedrace@example.com',
        token: 'a'.repeat(64),
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
      request(app).post('/api/auth/reset-password').send({
        email: 'mixedrace@example.com',
        token: 'b'.repeat(64),
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      }),
    ]);

    expect([200, 400, 429]).toContain(validRes.status);
    expect([400, 429]).toContain(wrongRes1.status);
    expect([400, 429]).toContain(wrongRes2.status);

    // Token must be cleared either way (reset succeeded OR locked out)
    const dbUser = await User.findById(user._id).select('+resetPasswordToken +resetPasswordExpiresAt');
    expect(dbUser.resetPasswordToken).toBeUndefined();
    expect(dbUser.resetPasswordExpiresAt).toBeUndefined();

    // Subsequent replay must never succeed
    const replay = await request(app).post('/api/auth/reset-password').send({
      token: capturedResetToken,
      newPassword: 'AnotherPassword789',
      confirmNewPassword: 'AnotherPassword789',
    });
    expect(replay.status).toBe(400);
  });

  it('cleans up expired reset tokens in MongoDB without deleting newer tokens', async () => {
    const app = createApp();
    const rawExpired = crypto.randomBytes(32).toString('hex');
    const expiredHash = crypto.createHash('sha256').update(rawExpired).digest('hex');

    const user = await User.create({
      email: 'expiredcheck@example.com',
      username: 'expiredcheckuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          resetPasswordToken: expiredHash,
          resetPasswordExpiresAt: new Date(Date.now() - 10 * 1000),
          resetPasswordAttempts: 1,
        },
      }
    );

    const res = await request(app).post('/api/auth/reset-password').send({
      token: rawExpired,
      newPassword: 'NewPassword456',
      confirmNewPassword: 'NewPassword456',
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/expired/i);

    const after = await User.findById(user._id).select('+resetPasswordToken +resetPasswordExpiresAt');
    expect(after.resetPasswordToken).toBeUndefined();
    expect(after.resetPasswordExpiresAt).toBeUndefined();
  });

  it('rolls back failed Brevo token scoped strictly to its own hash so overlapping newer tokens remain intact', async () => {
    const app = createApp();
    let newerRawToken = '';

    const user = await User.create({
      email: 'brevorollback@example.com',
      username: 'brevorollbackuser',
      password: 'OldPassword123',
      isVerified: true,
      isActive: true,
    });

    // Simulate Request A writing tokenA and encountering a Brevo delay during which a newer tokenB exists in DB
    const newerTokenRaw = crypto.randomBytes(32).toString('hex');
    const newerTokenHash = crypto.createHash('sha256').update(newerTokenRaw).digest('hex');

    jest.spyOn(axios, 'post').mockImplementationOnce(async () => {
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            resetPasswordToken: newerTokenHash,
            resetPasswordExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
          },
        }
      );
      newerRawToken = newerTokenRaw;
      throw new Error('Simulated Brevo failure after newer token existed');
    });

    const res = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'brevorollback@example.com' });
    expect(res.status).toBe(200);

    // Scoped rollback must NOT have deleted newerTokenHash
    const dbUser = await User.findById(user._id).select('+resetPasswordToken +resetPasswordExpiresAt');
    expect(dbUser.resetPasswordToken).toBe(newerTokenHash);

    const resetWithNewer = await request(app).post('/api/auth/reset-password').send({
      token: newerRawToken,
      newPassword: 'NewPassword456',
      confirmNewPassword: 'NewPassword456',
    });
    expect(resetWithNewer.status).toBe(200);
  });

  it('enforces resetPasswordLimiter IP cap (10 req / 15m -> 11th returns 429) against MongoDB app', async () => {
    const app = createApp();

    for (let i = 0; i < 10; i += 1) {
      const res = await request(app).post('/api/auth/reset-password').send({
        token: '9'.repeat(64),
        newPassword: 'NewPassword456',
        confirmNewPassword: 'NewPassword456',
      });
      expect(res.status).toBe(400);
    }

    const limitedRes = await request(app).post('/api/auth/reset-password').send({
      token: '9'.repeat(64),
      newPassword: 'NewPassword456',
      confirmNewPassword: 'NewPassword456',
    });
    expect(limitedRes.status).toBe(429);
  });
});
