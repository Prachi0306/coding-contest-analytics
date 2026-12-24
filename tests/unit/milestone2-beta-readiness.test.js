jest.mock('../../src/config/redis', () => {
  const mockRedis = {
    status: 'ready',
    scan: jest.fn(),
    keys: jest.fn(),
    del: jest.fn(async () => 0),
    get: jest.fn(async () => null),
    setex: jest.fn(async () => 'OK'),
  };
  return {
    getRedisConnection: jest.fn(() => mockRedis),
    createRedisConnection: jest.fn(() => null),
    createWorkerRedisConnection: jest.fn(() => null),
    isRedisAvailable: jest.fn(async () => false),
    closeRedisConnections: jest.fn(async () => {}),
    hasRecentAuthError: jest.fn(() => false),
    __mockRedis: mockRedis,
  };
});

const cacheMiddleware = require('../../src/middleware/cache.middleware');
const redisConfig = require('../../src/config/redis');

describe('Beta Readiness Blockers: Config Validation & SCAN Cache Invalidation', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
    jest.restoreAllMocks();
  });

  describe('1. Production environment variable validation in src/config/index.js', () => {
    const loadProdConfig = (overrides = {}) => {
      let loaded;
      jest.isolateModules(() => {
        jest.doMock('dotenv', () => ({ config: jest.fn() }));
        process.env = {
          NODE_ENV: 'production',
          MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/cca',
          JWT_SECRET: 'super_strong_beta_jwt_secret_value',
          REDIS_URL: 'rediss://default:token@cache.example.io:6379',
          CORS_ORIGINS: 'https://cca.example.com',
          FRONTEND_URL: 'https://cca.example.com',
          BREVO_API_KEY: 'xkeysib-placeholder-test-value',
          EMAIL_FROM: 'noreply@example.com',
          ...overrides,
        };
        loaded = require('../../src/config');
      });
      return loaded;
    };

    it('accepts complete valid production configuration', () => {
      const cfg = loadProdConfig();
      expect(cfg.env).toBe('production');
      expect(cfg.trustProxy).toBe(1);
    });

    it('fails fast without exposing values when FRONTEND_URL, BREVO_API_KEY, EMAIL_FROM, or REDIS_URL are missing', () => {
      expect(() => loadProdConfig({ FRONTEND_URL: '' })).toThrow(/FRONTEND_URL/);
      expect(() => loadProdConfig({ BREVO_API_KEY: '' })).toThrow(/BREVO_API_KEY/);
      expect(() => loadProdConfig({ EMAIL_FROM: '' })).toThrow(/EMAIL_FROM/);
      expect(() => loadProdConfig({ REDIS_URL: '' })).toThrow(/REDIS_URL/);
    });

    it('rejects malformed URLs, bad EMAIL_FROM, and placeholder JWT_SECRET cleanly', () => {
      expect(() => loadProdConfig({ FRONTEND_URL: 'not-a-url' })).toThrow(/FRONTEND_URL/);
      expect(() => loadProdConfig({ REDIS_URL: 'http://wrong-protocol' })).toThrow(/REDIS_URL/);
      expect(() => loadProdConfig({ EMAIL_FROM: 'bad-email' })).toThrow(/EMAIL_FROM/);
      expect(() => loadProdConfig({ JWT_SECRET: 'your_jwt_secret_change_in_production' })).toThrow(/JWT_SECRET/);
    });
  });

  describe('2. Non-blocking SCAN cache invalidation in cache.middleware.js', () => {
    it('iterates SCAN cursors across clearUserCache, clearContestCache, and clearLeaderboardCache without calling redis.keys', async () => {
      const { __mockRedis: mockRedis } = redisConfig;
      mockRedis.keys.mockClear();
      mockRedis.del.mockClear().mockResolvedValue(1);
      mockRedis.scan
        .mockReset()
        .mockResolvedValueOnce(['42', ['cache:user:u1:/api/stats/summary']])
        .mockResolvedValueOnce(['0', ['cache:user:u1:/api/platforms/profile']])
        .mockResolvedValueOnce(['0', ['cache:public:/api/contests/categorized']])
        .mockResolvedValueOnce(['0', ['cache:user:u1:/api/contests']])
        .mockResolvedValueOnce(['0', ['cache:public:/api/leaderboard?platform=codeforces']])
        .mockResolvedValueOnce(['0', []]);

      await cacheMiddleware.clearUserCache('u1');
      await cacheMiddleware.clearContestCache();
      await cacheMiddleware.clearLeaderboardCache();

      expect(mockRedis.keys).not.toHaveBeenCalled();
      expect(mockRedis.scan).toHaveBeenCalledTimes(6);
      expect(mockRedis.del).toHaveBeenCalledWith('cache:user:u1:/api/stats/summary');
      expect(mockRedis.del).toHaveBeenCalledWith('cache:user:u1:/api/platforms/profile');
      expect(mockRedis.del).toHaveBeenCalledWith('cache:public:/api/contests/categorized');
      expect(mockRedis.del).toHaveBeenCalledWith('cache:user:u1:/api/contests');
      expect(mockRedis.del).toHaveBeenCalledWith('cache:public:/api/leaderboard?platform=codeforces');
    });
  });
});
