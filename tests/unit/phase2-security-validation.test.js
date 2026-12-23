jest.mock('../../src/config/redis', () => ({
  getRedisConnection: jest.fn(() => null),
  createRedisConnection: jest.fn(() => null),
  isRedisAvailable: jest.fn(async () => false),
  closeRedisConnections: jest.fn(async () => {}),
}));

const request = require('supertest');
const createApp = require('../../src/app');
const redisConfig = require('../../src/config/redis');
const userRepository = require('../../src/repositories/user.repository');
const authService = require('../../src/services/auth.service');
const UserStats = require('../../src/models/UserStats');
const Contest = require('../../src/models/Contest');
const Bookmark = require('../../src/models/Bookmark');
const upsolvingService = require('../../src/services/upsolving.service');
const cacheMiddleware = require('../../src/middleware/cache.middleware');
const { generateAuthTokens } = require('../../src/utils/jwt');
const {
  RedisBackedRateLimitStore,
  createRateLimiter,
  resetAllRateLimiters,
} = require('../../src/middleware/rateLimiter');
const { globalErrorHandler } = require('../../src/middleware/errorHandler');
const User = require('../../src/models/User');

describe('CCA-203: Backend Security, Trust Proxy, Rate Limiting & Joi Validation', () => {
  const userAId = '507f1f77bcf86cd799439011';
  const userBId = '507f1f77bcf86cd799439022';
  const validContestId = '507f1f77bcf86cd799439033';

  let app;
  let tokenA;

  beforeAll(() => {
    app = createApp({ trustProxy: 1 });
    tokenA = generateAuthTokens({ _id: userAId, email: 'a@example.com', username: 'user_a' }).accessToken;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    redisConfig.getRedisConnection.mockReturnValue(null);
    await resetAllRateLimiters();
    jest.spyOn(cacheMiddleware, 'clearUserCache').mockResolvedValue();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockAuthenticatedUser(uid = userAId) {
    jest.spyOn(userRepository, 'findById').mockImplementation(async (id) => {
      if (String(id) === uid) {
        return {
          _id: uid,
          email: 'a@example.com',
          username: 'user_a',
          isActive: true,
          isVerified: true,
          handles: {},
          platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
          toJSON() {
            return { _id: uid, username: 'user_a', email: 'a@example.com', avatar: '' };
          },
        };
      }
      return null;
    });
  }

  describe('1. Trust Proxy & Client IP Detection', () => {
    it('with trustProxy: 1 extracts rightmost proxy-appended client IP and ignores spoofed left X-Forwarded-For entries', async () => {
      const express = require('express');
      const testApp = express();
      testApp.set('trust proxy', 1);
      const limiter = createRateLimiter({ name: 'test-proxy-1', windowMs: 60000, max: 2 });
      testApp.get('/ping', limiter, (req, res) => res.json({ ip: req.ip }));

      // Spoofed 9.9.9.9 on left; proxy appended real client 203.0.113.5 on right
      const r1 = await request(testApp).get('/ping').set('X-Forwarded-For', '9.9.9.9, 203.0.113.5');
      expect(r1.status).toBe(200);
      expect(r1.body.ip).toBe('203.0.113.5');

      // Attacker changes spoofed left IP, same proxy-appended client IP -> still shares same rate-limit bucket
      const r2 = await request(testApp).get('/ping').set('X-Forwarded-For', '8.8.8.8, 203.0.113.5');
      expect(r2.status).toBe(200);

      const r3 = await request(testApp).get('/ping').set('X-Forwarded-For', '1.1.1.1, 203.0.113.5');
      expect(r3.status).toBe(429);

      // Different real client IP has its own bucket
      const rOther = await request(testApp).get('/ping').set('X-Forwarded-For', '9.9.9.9, 203.0.113.99');
      expect(rOther.status).toBe(200);
      expect(rOther.body.ip).toBe('203.0.113.99');
    });

    it('with trustProxy: false ignores X-Forwarded-For headers', async () => {
      const directApp = createApp({ trustProxy: false });
      expect(directApp.get('trust proxy')).toBe(false);

      const express = require('express');
      const testApp = express();
      testApp.set('trust proxy', false);
      testApp.get('/ip', (req, res) => res.json({ ip: req.ip }));

      const res = await request(testApp).get('/ip').set('X-Forwarded-For', '203.0.113.77');
      expect(res.body.ip).not.toBe('203.0.113.77');
    });
  });

  describe('2. Authentication Rate Limits & Redis-Backed Store', () => {
    it('enforces login rate limit on repeated failed logins (HTTP 429) while skipping successful logins', async () => {
      jest.spyOn(authService, 'login').mockImplementation(async ({ password }) => {
        if (password === 'WrongPass1!') {
          const err = new Error('Invalid email/username or password');
          err.statusCode = 401;
          err.isOperational = true;
          throw err;
        }
        return { user: { id: userAId }, tokens: { accessToken: 'tok' } };
      });

      // Valid login should not exhaust failed-login budget
      const okRes = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', '198.51.100.10')
        .send({ email: 'a@example.com', password: 'RightPassword1!' });
      expect(okRes.status).toBe(200);

      for (let i = 0; i < 10; i++) {
        const failRes = await request(app)
          .post('/api/auth/login')
          .set('X-Forwarded-For', '198.51.100.10')
          .send({ email: 'a@example.com', password: 'WrongPass1!' });
        expect(failRes.status).toBe(401);
      }

      const blocked = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', '198.51.100.10')
        .send({ email: 'a@example.com', password: 'WrongPass1!' });

      expect(blocked.status).toBe(429);
      expect(blocked.body).toMatchObject({
        success: false,
        statusCode: 429,
      });
    });

    it('enforces register rate limit (max 5 -> 6th returns HTTP 429)', async () => {
      jest.spyOn(authService, 'register').mockResolvedValue({
        requiresVerification: true,
        email: 'new@example.com',
        message: 'Verification email sent',
      });

      for (let i = 0; i < 5; i++) {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', '198.51.100.20')
          .send({
            email: `u${i}@example.com`,
            username: `user_${i}`,
            password: 'Password123',
            confirmPassword: 'Password123',
          });
        expect(res.status).toBe(201);
      }

      const blocked = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.20')
        .send({
          email: 'u6@example.com',
          username: 'user_6',
          password: 'Password123',
          confirmPassword: 'Password123',
        });
      expect(blocked.status).toBe(429);
    });

    it('enforces change-password rate limit per user (max 5 -> 6th returns HTTP 429)', async () => {
      mockAuthenticatedUser(userAId);
      jest.spyOn(authService, 'changePassword').mockResolvedValue();

      for (let i = 0; i < 5; i++) {
        const res = await request(app)
          .put('/api/auth/change-password')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({
            currentPassword: 'Password123',
            newPassword: 'Password456',
            confirmNewPassword: 'Password456',
          });
        expect(res.status).toBe(200);
      }

      const blocked = await request(app)
        .put('/api/auth/change-password')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          currentPassword: 'Password456',
          newPassword: 'Password789',
          confirmNewPassword: 'Password789',
        });
      expect(blocked.status).toBe(429);
    });

    it('RedisBackedRateLimitStore uses Redis eval when ready and falls back to memory when Redis fails', async () => {
      const store = new RedisBackedRateLimitStore('rl:unit');
      store.init({ windowMs: 60000 });

      const evalMock = jest.fn().mockResolvedValue([2, 45000]);
      redisConfig.getRedisConnection.mockReturnValue({
        status: 'ready',
        eval: evalMock,
      });

      const redisHit = await store.increment('1.2.3.4');
      expect(evalMock).toHaveBeenCalledTimes(1);
      expect(redisHit.totalHits).toBe(2);

      // Redis fails -> seamless memory fallback
      evalMock.mockRejectedValue(new Error('Connection is closed'));
      const memHit = await store.increment('1.2.3.4');
      expect(memHit.totalHits).toBe(1);
    });
  });

  describe('3. Joi Request Body, Query & Params Validation', () => {
    it('rejects malformed auth payloads (/resend-verification, /verify-email, /username, /avatar) and accepts valid ones', async () => {
      mockAuthenticatedUser(userAId);
      jest.spyOn(authService, 'resendVerification').mockResolvedValue({ message: 'Sent' });
      jest.spyOn(authService, 'updateUsername').mockResolvedValue({ username: 'valid_name' });

      const badResend = await request(app).post('/api/auth/resend-verification').send({ email: 'not-an-email' });
      expect(badResend.status).toBe(422);

      const okResend = await request(app).post('/api/auth/resend-verification').send({ email: 'a@example.com' });
      expect(okResend.status).toBe(200);

      const badVerify = await request(app).post('/api/auth/verify-email').send({ email: 'a@example.com' });
      expect(badVerify.status).toBe(422);

      const badUser = await request(app)
        .put('/api/auth/username')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ username: 'bad name!' });
      expect(badUser.status).toBe(422);

      const okUser = await request(app)
        .put('/api/auth/username')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ username: 'valid_name' });
      expect(okUser.status).toBe(200);

      const badAvatar = await request(app)
        .put('/api/auth/avatar')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ avatar: '' });
      expect(badAvatar.status).toBe(422);
    });

    it('validates POST /api/platforms/connect handles safely without breaking partial clearing', async () => {
      mockAuthenticatedUser(userAId);
      jest.spyOn(userRepository, 'updatePlatformHandles').mockResolvedValue({
        platformHandles: { codeforces: 'tourist', leetcode: '', codechef: '' },
      });

      const emptyObj = await request(app)
        .post('/api/platforms/connect')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({});
      expect(emptyObj.status).toBe(422);

      const nosqlObj = await request(app)
        .post('/api/platforms/connect')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ codeforces: { $ne: '' } });
      expect(nosqlObj.status).toBe(422);

      const badChars = await request(app)
        .post('/api/platforms/connect')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ codeforces: 'handle with spaces' });
      expect(badChars.status).toBe(422);

      const validClear = await request(app)
        .post('/api/platforms/connect')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ codeforces: 'tourist', leetcode: '' });
      expect(validClear.status).toBe(200);
    });

    it('validates stats, leaderboard, contests, calendar, and upsolve params & queries', async () => {
      mockAuthenticatedUser(userAId);
      jest.spyOn(UserStats, 'getRatingHistory').mockResolvedValue([]);
      jest.spyOn(UserStats, 'getLeaderboard').mockResolvedValue([]);
      jest.spyOn(Contest, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
        }),
      });
      jest.spyOn(Contest, 'countDocuments').mockResolvedValue(0);
      jest.spyOn(Contest, 'findByPlatformAndId').mockResolvedValue({ contestId: 'weekly-contest-400' });
      jest.spyOn(upsolvingService, 'syncContestProblems').mockResolvedValue({ success: true });

      expect((await request(app).get('/api/stats/rating-history?platform=invalid').set('Authorization', `Bearer ${tokenA}`)).status).toBe(422);
      expect((await request(app).get('/api/stats/rating-history?platform=codechef').set('Authorization', `Bearer ${tokenA}`)).status).toBe(200);

      expect((await request(app).get('/api/leaderboard?limit=9999')).status).toBe(422);
      expect((await request(app).get('/api/leaderboard?platform=codechef&limit=10')).status).toBe(200);

      expect((await request(app).get('/api/contests?page=-1&limit=500')).status).toBe(422);
      expect((await request(app).get('/api/contests?platform=leetcode&page=1&limit=10')).status).toBe(200);

      expect((await request(app).get('/api/contests/bad$contest!id')).status).toBe(422);
      expect((await request(app).get('/api/contests/weekly-contest-400?platform=leetcode')).status).toBe(200);

      // Invalid MongoDB ObjectIds blocked before controller
      expect((await request(app).get('/api/calendar/not-a-mongo-id')).status).toBe(422);
      expect((await request(app).get('/api/upsolve/not-a-mongo-id').set('Authorization', `Bearer ${tokenA}`)).status).toBe(422);
      expect((await request(app).post('/api/schedule/star').set('Authorization', `Bearer ${tokenA}`).send({ contestId: 'bad-id' })).status).toBe(422);

      // Valid upsolve sync without body + valid platform query
      const syncOk = await request(app)
        .post('/api/upsolve/sync/1900?platform=codeforces')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(syncOk.status).toBe(200);
      expect((await request(app).post('/api/upsolve/sync/1900?platform=badplat').set('Authorization', `Bearer ${tokenA}`)).status).toBe(422);
    });
  });

  describe('4. Authorization Boundaries & Secret/Error Non-Disclosure', () => {
    it('blocks unauthenticated access to protected endpoints', async () => {
      expect((await request(app).get('/api/auth/me')).status).toBe(401);
      expect((await request(app).post('/api/platforms/connect').send({ codeforces: 'tourist' })).status).toBe(401);
      expect((await request(app).get('/api/stats/summary')).status).toBe(401);
      expect((await request(app).post('/api/sync/my-ratings')).status).toBe(401);
      expect((await request(app).get('/api/schedule')).status).toBe(401);
      expect((await request(app).get(`/api/upsolve/${validContestId}`)).status).toBe(401);
    });

    it('prevents cross-user bookmark deletion and upsolve IDOR via spoofed body.userId', async () => {
      mockAuthenticatedUser(userAId);
      const delSpy = jest.spyOn(Bookmark, 'findOneAndDelete').mockResolvedValue(null);

      // User A sends spoofed userId: userBId trying to delete User B's bookmark
      const res = await request(app)
        .delete('/api/schedule/unstar')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ contestId: validContestId, userId: userBId });

      // Must query strictly using authenticated userAId, never spoofed userBId
      expect(delSpy).toHaveBeenCalledWith({ userId: userAId, contestId: validContestId });
      expect(res.status).toBe(404);

      const upsolveSpy = jest.spyOn(upsolvingService, 'getUpsolveList').mockResolvedValue({ available: true });
      await request(app)
        .get(`/api/upsolve/${validContestId}?userId=${userBId}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(upsolveSpy).toHaveBeenCalledWith(userAId, validContestId);
    });

    it('masks internal non-operational 500 error details and omits sensitive token fields in User.toJSON()', () => {
      const req = { method: 'GET', originalUrl: '/api/test', ip: '127.0.0.1' };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const internalErr = new Error('mongodb+srv://admin:secretpass@cluster.mongodb.net failure');

      globalErrorHandler(internalErr, req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          message: 'Internal Server Error',
        })
      );
      const sentPayload = JSON.stringify(res.json.mock.calls[0][0]);
      expect(sentPayload).not.toContain('secretpass');
      expect(sentPayload).not.toContain('stack');

      const doc = new User({
        email: 'sec@example.com',
        username: 'sec_user',
        password: 'HashedPassword1',
        verificationToken: 'hashed_tok_secret',
        verificationTokenExpiresAt: new Date(),
        verificationAttempts: 2,
        lastVerificationResend: new Date(),
      });
      const json = doc.toJSON();
      expect(json.password).toBeUndefined();
      expect(json.verificationToken).toBeUndefined();
      expect(json.verificationTokenExpiresAt).toBeUndefined();
      expect(json.verificationAttempts).toBeUndefined();
      expect(json.lastVerificationResend).toBeUndefined();
    });
  });
});
