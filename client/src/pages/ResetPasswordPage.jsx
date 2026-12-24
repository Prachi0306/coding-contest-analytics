import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { authAPI } from '../api';
import { Alert, Button, PasswordInput, useToast } from '../components/ui';

const PASSWORD_RULES = [
  { id: 'length', label: '8 to 128 characters', test: (v) => v.length >= 8 && v.length <= 128 },
  { id: 'upper', label: 'At least one uppercase letter', test: (v) => /[A-Z]/.test(v) },
  { id: 'lower', label: 'At least one lowercase letter', test: (v) => /[a-z]/.test(v) },
  { id: 'digit', label: 'At least one number', test: (v) => /\d/.test(v) },
];

export const extractResetTokenFromLocation = (loc, fallbackSearchParams) => {
  const hashStr = typeof loc?.hash === 'string' ? loc.hash.replace(/^#/, '') : '';
  if (hashStr) {
    const hashToken = new URLSearchParams(hashStr).get('token');
    if (hashToken && hashToken.trim()) {
      return hashToken.trim();
    }
  }
  const searchStr = typeof loc?.search === 'string' ? loc.search : '';
  if (searchStr) {
    const queryToken = new URLSearchParams(searchStr).get('token');
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
  }
  if (fallbackSearchParams && typeof fallbackSearchParams.get === 'function') {
    const paramToken = fallbackSearchParams.get('token');
    if (paramToken && paramToken.trim()) {
      return paramToken.trim();
    }
  }
  return '';
};

export default function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const toast = useToast();

  // Capture synchronously before useEffect scrubs the URL (preserves token across React StrictMode)
  const [token] = useState(() =>
    extractResetTokenFromLocation(
      typeof window !== 'undefined' ? window.location : null,
      searchParams
    )
  );
  const tokenRef = useRef(token);

  useEffect(() => {
    tokenRef.current = token;
    if (
      typeof window !== 'undefined' &&
      (window.location.search || window.location.hash) &&
      typeof window.history?.replaceState === 'function'
    ) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname || '/reset-password'
      );
    }
  }, [token]);

  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [error, setError] = useState('');
  const [succeeded, setSucceeded] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  const passwordsMatch = confirmNewPassword.length > 0 && newPassword === confirmNewPassword;
  const meetsComplexity = PASSWORD_RULES.every((rule) => rule.test(newPassword));

  const handleSubmit = async (e) => {
    e.preventDefault();
    const activeToken = tokenRef.current || token;
    if (submittingRef.current || !activeToken) return;

    if (!meetsComplexity) {
      setError('Password must be 8–128 characters with uppercase, lowercase, and a number.');
      return;
    }

    if (newPassword !== confirmNewPassword) {
      setError('Passwords do not match.');
      return;
    }

    submittingRef.current = true;
    setError('');
    setLoading(true);
    try {
      await authAPI.resetPassword({
        token: activeToken,
        newPassword,
        confirmNewPassword,
      });
      tokenRef.current = '';
      setNewPassword('');
      setConfirmNewPassword('');
      setSucceeded(true);
      toast.success('Password reset complete');
    } catch (err) {
      setError(err.message || 'Password reset failed. Your link may have expired.');
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <div className="login-layout">
      <div className="login-form-side">
        <div className="login-card">
          <div style={{ marginBottom: '28px' }}>
            <h1 style={{ fontSize: '1.75rem', fontWeight: 800, marginBottom: '8px' }}>
              Set New Password
            </h1>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>
              Choose a strong password for your Coding Contest Analytics account.
            </p>
          </div>

          {!token && !succeeded && (
            <div>
              <Alert variant="warning" style={{ marginBottom: '20px' }}>
                This password reset link is missing a token, has been cleared on refresh, or is incomplete.
                Please request a new reset email.
              </Alert>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <Button as={Link} to="/forgot-password" variant="primary" fullWidth>
                  Request New Reset Link
                </Button>
                <Button as={Link} to="/login" variant="secondary" fullWidth>
                  Back to Login
                </Button>
              </div>
            </div>
          )}

          {token && succeeded && (
            <div>
              <Alert variant="success" style={{ marginBottom: '20px' }}>
                Your password has been updated. Any previous sessions have been signed out for your security.
              </Alert>
              <Button as={Link} to="/login" variant="primary" size="lg" fullWidth>
                Continue to Login
              </Button>
            </div>
          )}

          {token && !succeeded && (
            <form onSubmit={handleSubmit}>
              {error && (
                <Alert variant="error" style={{ marginBottom: '20px' }}>
                  <div>{error}</div>
                  <div style={{ marginTop: '8px' }}>
                    <Link to="/forgot-password" style={{ fontWeight: 600, fontSize: '0.82rem' }}>
                      Request a new reset link
                    </Link>
                  </div>
                </Alert>
              )}

              <div className="form-group">
                <label htmlFor="reset-new-password" className="form-label">New Password</label>
                <PasswordInput
                  id="reset-new-password"
                  placeholder="Enter new password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                />
              </div>

              <div className="form-group">
                <label htmlFor="reset-confirm-password" className="form-label">Confirm New Password</label>
                <PasswordInput
                  id="reset-confirm-password"
                  placeholder="Re-enter new password"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  required
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                />
              </div>

              <ul
                aria-label="Password requirements"
                style={{
                  listStyle: 'none',
                  padding: '12px 14px',
                  margin: '0 0 20px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: '0.8rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                }}
              >
                {PASSWORD_RULES.map((rule) => {
                  const ok = rule.test(newPassword);
                  return (
                    <li
                      key={rule.id}
                      style={{ color: ok ? 'var(--accent-success, #34d399)' : 'var(--text-muted)' }}
                    >
                      {ok ? '✓' : '○'} {rule.label}
                    </li>
                  );
                })}
                <li
                  style={{ color: passwordsMatch ? 'var(--accent-success, #34d399)' : 'var(--text-muted)' }}
                >
                  {passwordsMatch ? '✓' : '○'} Passwords match
                </li>
              </ul>

              <Button
                id="reset-submit"
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                loading={loading}
              >
                {loading ? 'Updating Password...' : 'Reset Password'}
              </Button>
            </form>
          )}

          {!succeeded && token && (
            <p style={{ textAlign: 'center', marginTop: '24px', fontSize: '0.875rem', color: 'var(--text-muted)' }}>
              Back to{' '}
              <Link to="/login" style={{ fontWeight: 600 }}>Sign in</Link>
            </p>
          )}
        </div>
      </div>

      <div className="login-visual-side">
        <div className="login-visual-content">
          <div style={{
            width: '120px',
            height: '120px',
            margin: '0 auto 24px',
            borderRadius: '50%',
            background: 'linear-gradient(135deg, rgba(16,185,129,0.18), rgba(108,92,231,0.15))',
            border: '1px solid rgba(52,211,153,0.25)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '3.25rem',
          }}>
            🛡️
          </div>

          <h2>Session Protection</h2>
          <p style={{ margin: '0 auto' }}>
            Resetting your password immediately revokes older authentication tokens across all devices.
          </p>
        </div>
      </div>
    </div>
  );
}
