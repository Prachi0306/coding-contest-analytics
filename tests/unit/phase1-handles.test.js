const User = require('../../src/models/User');
const UserStats = require('../../src/models/UserStats');
const userRepository = require('../../src/repositories/user.repository');
const authService = require('../../src/services/auth.service');
const emailService = require('../../src/services/email.service');
const dataSyncService = require('../../src/services/dataSync.service');
const platformController = require('../../src/controllers/platform.controller');
const platformAggregator = require('../../src/services/platformAggregator.service');
const redisConfig = require('../../src/config/redis');

describe('CCA-101: Unify handles and platformHandles', () => {
  afterEach(async () => {
    if (platformController.inFlightBackgroundRefreshes.size > 0) {
      await Promise.allSettled([...platformController.inFlightBackgroundRefreshes.values()]);
      platformController.inFlightBackgroundRefreshes.clear();
    }
    jest.restoreAllMocks();
  });

  it('User.resolveHandles resolves platformHandles preferentially and falls back to legacy handles', () => {
    const legacyOnly = {
      handles: { codeforces: 'tourist', leetcode: 'neetcode' },
      platformHandles: {},
    };
    expect(User.resolveHandles(legacyOnly)).toEqual({
      codeforces: 'tourist',
      leetcode: 'neetcode',
      codechef: '',
    });

    const both = {
      handles: { codeforces: 'old_cf', leetcode: 'old_lc' },
      platformHandles: { codeforces: 'new_cf', leetcode: '', codechef: 'cc_user' },
    };
    expect(User.resolveHandles(both)).toEqual({
      codeforces: 'new_cf',
      leetcode: 'old_lc',
      codechef: 'cc_user',
    });
  });

  it('authService.register stores handles in both canonical platformHandles and legacy handles', async () => {
    jest.spyOn(User, 'findOne').mockResolvedValue(null);
    const createSpy = jest.spyOn(userRepository, 'create').mockResolvedValue({
      _id: '507f1f77bcf86cd799439011',
      email: 'alice@example.com',
    });
    jest.spyOn(User, 'updateOne').mockResolvedValue({ acknowledged: true });
    jest.spyOn(emailService, 'sendVerificationEmail').mockResolvedValue(true);

    await authService.register({
      email: 'alice@example.com',
      username: 'alice_cp',
      password: 'Password123',
      handles: { codeforces: 'tourist', leetcode: 'alice_lc', codechef: 'alice_cc' },
    });

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        handles: { codeforces: 'tourist', leetcode: 'alice_lc' },
        platformHandles: { codeforces: 'tourist', leetcode: 'alice_lc', codechef: 'alice_cc' },
      })
    );
  });

  it('userRepository.updatePlatformHandles mirrors changes to handles including clearing a handle', async () => {
    const updateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({ _id: 'u1' });

    await userRepository.updatePlatformHandles('u1', {
      codeforces: 'Benq',
      leetcode: '',
      codechef: 'gennady',
    });

    expect(updateSpy).toHaveBeenCalledWith(
      'u1',
      {
        $set: {
          'platformHandles.codeforces': 'Benq',
          'handles.codeforces': 'Benq',
          'platformHandles.leetcode': '',
          'handles.leetcode': '',
          'platformHandles.codechef': 'gennady',
        },
      },
      { new: true, runValidators: true }
    );
  });

  it('platformController.getProfile & getConnectionStatus work for signup handles (legacy) and Settings handles', async () => {
    jest.spyOn(userRepository, 'findById').mockResolvedValue({
      _id: 'u1',
      handles: { codeforces: 'signup_cf', leetcode: '' },
      platformHandles: { codeforces: '', leetcode: 'settings_lc', codechef: 'settings_cc' },
    });
    jest.spyOn(redisConfig, 'getRedisConnection').mockReturnValue(null);
    jest.spyOn(UserStats, 'find').mockReturnValue({
      sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    const singleSpy = jest.spyOn(platformAggregator, 'fetchSingleProfile').mockResolvedValue({
      status: 'failed',
      error: 'Mocked offline',
    });

    const resProfile = await new Promise((resolve, reject) => {
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(() => resolve(res)),
      };
      platformController.getProfile({ user: { id: 'u1' } }, res, reject);
    });

    expect(resProfile.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          platforms: expect.arrayContaining([
            expect.objectContaining({ platform: 'codeforces', handle: 'signup_cf' }),
            expect.objectContaining({ platform: 'leetcode', handle: 'settings_lc' }),
            expect.objectContaining({ platform: 'codechef', handle: 'settings_cc' }),
          ]),
        }),
      })
    );
    await Promise.allSettled([...platformController.inFlightBackgroundRefreshes.values()]);
    expect(singleSpy).toHaveBeenCalledWith('codeforces', 'signup_cf');
    expect(singleSpy).toHaveBeenCalledWith('leetcode', 'settings_lc');
    expect(singleSpy).toHaveBeenCalledWith('codechef', 'settings_cc');

    const resStatus = await new Promise((resolve, reject) => {
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(() => resolve(res)),
      };
      platformController.getConnectionStatus({ user: { id: 'u1' } }, res, reject);
    });

    expect(resStatus.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: {
            codeforces: { connected: true, handle: 'signup_cf' },
            leetcode: { connected: true, handle: 'settings_lc' },
            codechef: { connected: true, handle: 'settings_cc' },
          },
        },
      })
    );
  });

  it('dataSyncService.syncAllUsers queries and syncs both platformHandles and legacy handles', async () => {
    const users = [
      { _id: 'u1', username: 'user1', handles: { codeforces: 'cf1' }, platformHandles: {} },
      { _id: 'u2', username: 'user2', handles: {}, platformHandles: { codeforces: 'cf2' } },
    ];
    const selectMock = jest.fn().mockResolvedValue(users);
    const findSpy = jest.spyOn(User, 'find').mockReturnValue({ select: selectMock });
    const syncSpy = jest.spyOn(dataSyncService, 'syncUserRatingHistory').mockResolvedValue({ synced: 1 });
    jest.spyOn(dataSyncService, '_sleep').mockResolvedValue();

    const result = await dataSyncService.syncAllUsers();

    expect(findSpy).toHaveBeenCalledWith({
      $or: [
        { 'platformHandles.codeforces': { $exists: true, $ne: '' } },
        { 'handles.codeforces': { $exists: true, $ne: '' } },
      ],
      isActive: true,
    });
    expect(syncSpy).toHaveBeenNthCalledWith(1, 'u1', 'cf1');
    expect(syncSpy).toHaveBeenNthCalledWith(2, 'u2', 'cf2');
    expect(result.synced).toBe(2);
  });
});
