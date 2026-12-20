const User = require('../models/User');


class UserRepository {

  async create(userData) {
    const user = new User(userData);
    await user.save();
    return user;
  }


  async findById(id, select = '') {
    return User.findById(id).select(select);
  }


  async findByEmail(email) {
    return User.findByEmail(email);
  }


  async findByUsername(username) {
    return User.findByUsername(username);
  }


  async findByCredentials(identifier) {
    return User.findByCredentials(identifier);
  }


  async emailExists(email) {
    const count = await User.countDocuments({ email: email.toLowerCase() });
    return count > 0;
  }


  async usernameExists(username) {
    const count = await User.countDocuments({ username });
    return count > 0;
  }


  async updateLastLogin(id) {
    return User.findByIdAndUpdate(
      id,
      { lastLogin: new Date() },
      { new: true }
    );
  }


  async updatePassword(id, newPassword) {
    const user = await User.findById(id).select('+password');
    if (!user) return null;
    user.password = newPassword;
    await user.save();
    return user;
  }


  async updateUsername(id, username) {
    return User.findByIdAndUpdate(
      id,
      { $set: { username: username.trim() } },
      { new: true, runValidators: true }
    );
  }


  async updateAvatar(id, avatar) {
    return User.findByIdAndUpdate(
      id,
      { $set: { avatar: avatar.trim() } },
      { new: true, runValidators: true }
    );
  }


  async updateProfile(id, updateData) {
    const allowed = ['username', 'avatar'];
    const update = {};
    for (const key of allowed) {
      if (updateData[key] !== undefined) {
        update[key] = updateData[key];
      }
    }
    return User.findByIdAndUpdate(
      id,
      { $set: update },
      { new: true, runValidators: true }
    );
  }


  async updateHandles(id, handles) {
    const update = {};
    if (handles.codeforces !== undefined) {
      const cf = String(handles.codeforces).trim();
      update['handles.codeforces'] = cf;
      update['platformHandles.codeforces'] = cf;
    }
    if (handles.leetcode !== undefined) {
      const lc = String(handles.leetcode).trim();
      update['handles.leetcode'] = lc;
      update['platformHandles.leetcode'] = lc;
    }
    if (handles.codechef !== undefined) {
      update['platformHandles.codechef'] = String(handles.codechef).trim();
    }

    if (Object.keys(update).length === 0) return this.findById(id);

    return User.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true });
  }


  async updatePlatformHandles(id, platformHandles) {
    const update = {};
    if (platformHandles.codeforces !== undefined) {
      const cf = String(platformHandles.codeforces).trim();
      update['platformHandles.codeforces'] = cf;
      update['handles.codeforces'] = cf;
    }
    if (platformHandles.leetcode !== undefined) {
      const lc = String(platformHandles.leetcode).trim();
      update['platformHandles.leetcode'] = lc;
      update['handles.leetcode'] = lc;
    }
    if (platformHandles.codechef !== undefined) {
      update['platformHandles.codechef'] = String(platformHandles.codechef).trim();
    }

    if (Object.keys(update).length === 0) return this.findById(id);

    return User.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true });
  }


  async addFriend(userId, friendId) {
    return User.findByIdAndUpdate(
      userId,
      { $addToSet: { friends: friendId } },
      { new: true }
    );
  }


  async removeFriend(userId, friendId) {
    return User.findByIdAndUpdate(
      userId,
      { $pull: { friends: friendId } },
      { new: true }
    );
  }


  async getFriends(userId) {
    return User.findById(userId)
      .populate('friends', 'username handles createdAt')
      .select('friends');
  }
}

module.exports = new UserRepository();
