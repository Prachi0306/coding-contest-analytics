import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { platformsAPI, authAPI, resolveAssetUrl } from '../api';
import useAuthStore from '../store/authStore';
import useThemeStore from '../store/themeStore';
import ThemeSwitcher from '../components/ThemeSwitcher';
import {
  Alert,
  Badge,
  Button,
  CameraIcon,
  Card,
  CheckIcon,
  ConfirmModal,
  EditIcon,
  ExternalLinkIcon,
  InfoIcon,
  LinkIcon,
  LogOutIcon,
  PageLoader,
  RefreshIcon,
  TargetIcon,
  UserIcon,
} from '../components/ui';

const PLATFORMS = [
  {
    key: 'codeforces',
    label: 'Codeforces',
    placeholder: 'e.g. tourist',
    profileUrl: (h) => `https://codeforces.com/profile/${h}`,
  },
  {
    key: 'leetcode',
    label: 'LeetCode',
    placeholder: 'e.g. neetcode',
    profileUrl: (h) => `https://leetcode.com/u/${h}`,
  },
  {
    key: 'codechef',
    label: 'CodeChef',
    placeholder: 'e.g. codechef_master',
    profileUrl: (h) => `https://www.codechef.com/users/${h}`,
  },
];

export default function SettingsPage() {
  const user = useAuthStore((state) => state.user);
  const updateUser = useAuthStore((state) => state.updateUser);
  const checkAuth = useAuthStore((state) => state.checkAuth);
  const logout = useAuthStore((state) => state.logout);
  const themePreference = useThemeStore((state) => state.preference);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const navigate = useNavigate();

  const fileInputRef = useRef(null);
  const [logoutModalOpen, setLogoutModalOpen] = useState(false);

  const handleConfirmLogout = () => {
    setLogoutModalOpen(false);
    logout();
    navigate('/login');
  };

  const [form, setForm] = useState({ codeforces: '', leetcode: '', codechef: '' });
  const [original, setOriginal] = useState({ codeforces: '', leetcode: '', codechef: '' });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [editMode, setEditMode] = useState(false);

  const [editingUsername, setEditingUsername] = useState(false);
  const [usernameInput, setUsernameInput] = useState(user?.username || '');
  const [savingUsername, setSavingUsername] = useState(false);
  const [usernameMsg, setUsernameMsg] = useState({ error: '', success: '' });

  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [avatarMsg, setAvatarMsg] = useState({ error: '', success: '' });
  const [avatarLoadError, setAvatarLoadError] = useState(false);

  const resolvedAvatarUrl = resolveAssetUrl(user?.avatar);

  useEffect(() => {
    if (user?.username) {
      setUsernameInput(user.username);
    }
    setAvatarLoadError(false);
  }, [user]);

  useEffect(() => {
    const fetchStatus = async () => {
      try {
        const res = await platformsAPI.getStatus();
        const { status } = res.data;
        const handles = {
          codeforces: status.codeforces?.handle || '',
          leetcode: status.leetcode?.handle || '',
          codechef: status.codechef?.handle || '',
        };
        setForm(handles);
        setOriginal(handles);
      } catch (err) {
        console.error('Failed to fetch platform status:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchStatus();
  }, []);

  const compressImage = (file, maxSize = 400, quality = 0.7) => {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let { width, height } = img;
        if (width > height) {
          if (width > maxSize) {
            height = Math.round((height * maxSize) / width);
            width = maxSize;
          }
        } else if (height > maxSize) {
          width = Math.round((width * maxSize) / height);
          height = maxSize;
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  };

  const handleAvatarFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setAvatarMsg({ error: '', success: '' });

    const validTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!validTypes.includes(file.type)) {
      setAvatarMsg({ error: 'Invalid file format. Please upload JPG, PNG, or WebP.', success: '' });
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setAvatarMsg({ error: 'File size exceeds 5MB limit.', success: '' });
      return;
    }

    setUploadingAvatar(true);
    try {
      const compressedDataUrl = await compressImage(file);
      const res = await authAPI.updateAvatar({ avatar: compressedDataUrl });
      if (res.data?.user) {
        updateUser(res.data.user);
        await checkAuth();
        setAvatarMsg({ error: '', success: 'Profile picture updated successfully!' });
        setTimeout(() => setAvatarMsg((prev) => ({ ...prev, success: '' })), 4000);
      }
    } catch (err) {
      setAvatarMsg({ error: err.message || 'Failed to upload profile picture.', success: '' });
    } finally {
      setUploadingAvatar(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSaveUsername = async (e) => {
    e.preventDefault();
    setUsernameMsg({ error: '', success: '' });

    const trimmed = usernameInput.trim();
    if (!trimmed || trimmed.length < 3 || trimmed.length > 30) {
      setUsernameMsg({ error: 'Username must be between 3 and 30 characters.', success: '' });
      return;
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      setUsernameMsg({
        error: 'Username may only contain letters, numbers, underscores, and hyphens.',
        success: '',
      });
      return;
    }

    setSavingUsername(true);
    try {
      const res = await authAPI.updateUsername({ username: trimmed });
      if (res.data?.user) {
        updateUser(res.data.user);
        await checkAuth();
        setUsernameMsg({ error: '', success: 'Username updated successfully!' });
        setEditingUsername(false);
        setTimeout(() => setUsernameMsg((prev) => ({ ...prev, success: '' })), 4000);
      }
    } catch (err) {
      setUsernameMsg({ error: err.message || 'Failed to update username.', success: '' });
    } finally {
      setSavingUsername(false);
    }
  };

  const hasAnyHandle = Object.values(original).some((h) => h && h.trim());
  const hasChanges = JSON.stringify(form) !== JSON.stringify(original);

  const handleSave = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (!form.codeforces.trim() && !form.leetcode.trim() && !form.codechef.trim()) {
      setError('Please provide at least one platform handle.');
      return;
    }

    setSaving(true);
    try {
      await platformsAPI.connect(form);
      setOriginal({ ...form });
      setSuccess('Platform handles updated successfully!');
      setEditMode(false);
      await checkAuth();
      setTimeout(() => setSuccess(''), 4000);
    } catch (err) {
      setError(err.message || 'Failed to update handles. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setForm({ ...original });
    setEditMode(false);
    setError('');
    setSuccess('');
  };

  const connectedCount = Object.values(original).filter((h) => h && h.trim()).length;

  if (loading) {
    return (
      <main id="main-content" tabIndex={-1} className="page">
        <PageLoader label="Loading settings..." />
      </main>
    );
  }

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container settings-container">
        <div className="settings-header">
          <h1 className="page-heading">Settings</h1>
          <p className="section-subtitle">
            Manage your profile identity, connected platform handles, and workspace theme.
          </p>
        </div>

        {/* Profile & Account Card */}
        <Card className="settings-section-card">
          <Alert
            variant="error"
            onDismiss={avatarMsg.error ? () => setAvatarMsg((p) => ({ ...p, error: '' })) : null}
          >
            {avatarMsg.error}
          </Alert>
          <Alert variant="success">{avatarMsg.success}</Alert>
          <Alert
            variant="error"
            onDismiss={usernameMsg.error ? () => setUsernameMsg((p) => ({ ...p, error: '' })) : null}
          >
            {usernameMsg.error}
          </Alert>
          <Alert variant="success">{usernameMsg.success}</Alert>

          <div className="settings-profile-row">
            <div className="settings-avatar-wrap">
              <button
                type="button"
                className="settings-avatar"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadingAvatar}
                aria-label="Upload new profile picture"
                title="Click to change profile picture"
              >
                {resolvedAvatarUrl && !avatarLoadError ? (
                  <img
                    src={resolvedAvatarUrl}
                    alt={user?.username || 'Profile'}
                    onError={() => setAvatarLoadError(true)}
                    className="settings-avatar__img"
                  />
                ) : (
                  <UserIcon size={26} />
                )}

                {uploadingAvatar && (
                  <span className="settings-avatar__overlay" aria-live="polite">
                    Uploading...
                  </span>
                )}
              </button>

              <button
                type="button"
                className="settings-avatar__trigger"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadingAvatar}
                title="Change Avatar"
                aria-label="Change profile picture"
              >
                <CameraIcon size={13} />
              </button>

              <input
                ref={fileInputRef}
                type="file"
                aria-label="Upload profile picture"
                accept="image/png,image/jpeg,image/jpg,image/webp"
                className="settings-hidden-file"
                onChange={handleAvatarFileChange}
              />
            </div>

            <div className="settings-identity">
              {!editingUsername ? (
                <div className="settings-username-row">
                  <h2 className="settings-username">{user?.username || 'User'}</h2>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setUsernameInput(user?.username || '');
                      setEditingUsername(true);
                      setUsernameMsg({ error: '', success: '' });
                    }}
                    leftIcon={<EditIcon size={13} />}
                    title="Edit username"
                  >
                    Edit
                  </Button>
                </div>
              ) : (
                <form onSubmit={handleSaveUsername} className="settings-username-form">
                  <input
                    type="text"
                    aria-label="New username"
                    className="form-input settings-username-input"
                    value={usernameInput}
                    onChange={(e) => setUsernameInput(e.target.value)}
                    placeholder="New username"
                    maxLength={30}
                    autoFocus
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={savingUsername}
                    disabled={!usernameInput.trim()}
                  >
                    {savingUsername ? 'Saving...' : 'Save'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setEditingUsername(false);
                      setUsernameInput(user?.username || '');
                    }}
                  >
                    Cancel
                  </Button>
                </form>
              )}
              <div className="settings-email">{user?.email || ''}</div>
            </div>

            <div className="settings-account-actions">
              <Badge variant={connectedCount > 0 ? 'positive' : 'warning'} dot>
                {connectedCount}/3 Connected
              </Badge>
              <Button
                variant="danger"
                size="sm"
                onClick={() => setLogoutModalOpen(true)}
                leftIcon={<LogOutIcon size={14} />}
              >
                Logout
              </Button>
            </div>
          </div>
        </Card>

        {/* Application Theme Preference Card */}
        <Card className="settings-section-card">
          <div className="settings-preference-row">
            <div>
              <h2 className="card-title">Appearance</h2>
              <p className="card-subtitle">
                Choose Light, Dark, or match your system preference (currently {themePreference} →{' '}
                {resolvedTheme}).
              </p>
            </div>
            <div className="settings-theme-control">
              <ThemeSwitcher variant="segmented" />
            </div>
          </div>
        </Card>

        {/* Platform Handles Card */}
        <Card className="settings-section-card">
          <div className="card-header settings-card-header">
            <div>
              <h2 className="card-title settings-card-title-row">
                <LinkIcon size={17} />
                <span>Platform Handles</span>
              </h2>
              <p className="card-subtitle">
                {hasAnyHandle
                  ? 'Your linked competitive programming profiles'
                  : 'Link your profiles to start tracking contest ratings and submissions'}
              </p>
            </div>
            {!editMode && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setEditMode(true)}
                leftIcon={<EditIcon size={14} />}
              >
                {hasAnyHandle ? 'Edit Handles' : 'Add Handles'}
              </Button>
            )}
          </div>

          <Alert variant="error" onDismiss={error ? () => setError('') : null}>
            {error}
          </Alert>
          <Alert variant="success">{success}</Alert>

          {!editMode ? (
            <div className="settings-platform-list">
              {PLATFORMS.map((p) => {
                const handle = original[p.key];
                const isConnected = Boolean(handle && handle.trim());
                return (
                  <div
                    key={p.key}
                    className={`settings-platform-item ${
                      isConnected ? 'settings-platform-item--connected' : ''
                    }`.trim()}
                  >
                    <div className={`settings-platform-icon settings-platform-icon--${p.key}`} aria-hidden="true">
                      <span className={`platform-pill__dot ${p.key}`} />
                    </div>
                    <div className="settings-platform-meta">
                      <div className={`settings-platform-label settings-platform-label--${p.key}`}>
                        {p.label}
                      </div>
                      {isConnected ? (
                        <a
                          href={p.profileUrl(handle)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="settings-platform-link"
                        >
                          <span>{handle}</span>
                          <ExternalLinkIcon size={12} />
                        </a>
                      ) : (
                        <div className="settings-platform-empty">Not connected</div>
                      )}
                    </div>
                    <Badge variant={isConnected ? 'positive' : 'neutral'} dot>
                      {isConnected ? 'Connected' : 'Unlinked'}
                    </Badge>
                  </div>
                );
              })}

              {!hasAnyHandle && (
                <div className="settings-empty-handles">
                  <p>No platform handles connected yet.</p>
                  <Button variant="outline" size="sm" onClick={() => setEditMode(true)}>
                    Add Handles
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleSave} className="settings-handle-form">
              {PLATFORMS.map((p) => {
                const modified = form[p.key] !== original[p.key];
                const connectedUnchanged = Boolean(form[p.key]) && !modified;
                return (
                  <div key={p.key} className="form-group">
                    <label htmlFor={`settings-handle-${p.key}`} className="form-label settings-handle-label">
                      <span className={`platform-pill__dot ${p.key}`} aria-hidden="true" />
                      <span>{p.label} Handle</span>
                    </label>
                    <div className="settings-handle-input-wrap">
                      <input
                        id={`settings-handle-${p.key}`}
                        type="text"
                        className={`form-input ${modified ? 'settings-input--has-badge' : ''}`.trim()}
                        placeholder={p.placeholder}
                        value={form[p.key]}
                        onChange={(e) => setForm({ ...form, [p.key]: e.target.value })}
                        maxLength={64}
                      />
                      {modified && (
                        <Badge variant="warning" className="settings-modified-badge">
                          Modified
                        </Badge>
                      )}
                    </div>
                    {connectedUnchanged && (
                      <div className="settings-handle-status settings-handle-status--connected">
                        <CheckIcon size={12} />
                        <span>Currently connected</span>
                      </div>
                    )}
                    {form[p.key] && modified && (
                      <div className="settings-handle-status settings-handle-status--modified">
                        <RefreshIcon size={12} />
                        <span>Will be updated on save</span>
                      </div>
                    )}
                  </div>
                );
              })}

              <div className="settings-form-actions">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleCancel}
                  disabled={saving}
                  className="settings-form-actions__cancel"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  loading={saving}
                  disabled={!hasChanges}
                  className="settings-form-actions__save"
                >
                  {saving ? 'Saving...' : 'Save Changes'}
                </Button>
              </div>

              {!hasChanges && (
                <div className="settings-no-changes">No changes to save</div>
              )}
            </form>
          )}
        </Card>

        {/* Guidelines Card */}
        <Card className="settings-section-card">
          <h3 className="card-title settings-tips-title">
            <InfoIcon size={16} />
            <span>Handle Guidelines</span>
          </h3>
          <div className="settings-tips-list">
            <div className="settings-tip-item">
              <TargetIcon size={14} className="settings-tip-icon" />
              <span>Use your exact handle as shown on Codeforces, LeetCode, or CodeChef.</span>
            </div>
            <div className="settings-tip-item">
              <RefreshIcon size={14} className="settings-tip-icon" />
              <span>Changing a handle resets that platform&apos;s sync queue safely without losing other history.</span>
            </div>
            <div className="settings-tip-item">
              <CheckIcon size={14} className="settings-tip-icon" />
              <span>Run Sync Data on your Dashboard after saving handle updates.</span>
            </div>
          </div>
        </Card>

        <ConfirmModal
          open={logoutModalOpen}
          title="Log out of your account?"
          description="You will need to sign in again to access your dashboard, schedule, and upsolve tracker."
          confirmLabel="Logout"
          cancelLabel="Cancel"
          destructive
          onConfirm={handleConfirmLogout}
          onCancel={() => setLogoutModalOpen(false)}
        />
      </div>
    </main>
  );
}
