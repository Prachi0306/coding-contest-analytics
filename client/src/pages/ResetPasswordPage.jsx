import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { authAPI } from '../api';
import {
  Alert,
  AuthLayout,
  Button,
  CheckIcon,
  LockIcon,
  PasswordInput,
  ShieldIcon,
  useToast,
} from '../components/ui';

const PASSWORD_RULES = [
  { id: 'length', label: '8 to 128 characters', test: (v) => v.length >= 8 && v.length <= 128 },
  { id: 'upper', label: 'At least one uppercase letter', test: (v) => /[A-Z]/.test(v) },
  { id: 'lower', label: 'At least one lowercase letter', test: (v) => /[a-z]/.test(v) },
  { id: 'digit', label: 'At least one number', test: (v) => /\d/.test(v) },
];

const RESET_HIGHLIGHTS = [
  {
    icon: <ShieldIcon size={16} />,
    title: 'Session Revocation',
    description: 'Older tokens across devices are invalidated immediately',
    tone: 'success',
  },
  {
    icon: <LockIcon size={16} />,
    title: 'Strong Credentials',
    description: 'Server-enforced password complexity and hashing',
    tone: 'codeforces',
  },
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
    <AuthLayout
      title="Set new password"
      subtitle="Choose a strong password for your Coding Contest Analytics account."
      asideEyebrow="Session Protection"
      asideTitle="Automatic session revocation on reset"
      asideDescription="Resetting your password immediately revokes older authentication tokens across all devices."
      highlights={RESET_HIGHLIGHTS}
      footer={
        !succeeded && token ? (
          <p className="auth-footer-text">
            Back to{' '}
            <Link to="/login" className="auth-link">
              Sign in
            </Link>
          </p>
        ) : null
      }
    >
      {!token && !succeeded && (
        <div className="auth-submitted-block">
          <Alert variant="warning">
            This password reset link is missing a token, has been cleared on refresh, or is
            incomplete. Please request a new reset email.
          </Alert>
          <div className="auth-stack-actions">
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
        <div className="auth-submitted-block">
          <Alert variant="success">
            Your password has been updated. Any previous sessions have been signed out for your
            security.
          </Alert>
          <Button as={Link} to="/login" variant="primary" size="lg" fullWidth>
            Continue to Login
          </Button>
        </div>
      )}

      {token && !succeeded && (
        <form onSubmit={handleSubmit} className="auth-form">
          {error && (
            <Alert variant="error">
              <div>{error}</div>
              <div className="auth-inline-action">
                <Link to="/forgot-password" className="auth-link">
                  Request a new reset link
                </Link>
              </div>
            </Alert>
          )}

          <div className="form-group">
            <label htmlFor="reset-new-password" className="form-label">
              New Password
            </label>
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
            <label htmlFor="reset-confirm-password" className="form-label">
              Confirm New Password
            </label>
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

          <ul className="auth-rules" aria-label="Password requirements">
            {PASSWORD_RULES.map((rule) => {
              const ok = rule.test(newPassword);
              return (
                <li
                  key={rule.id}
                  className={`auth-rules__item ${ok ? 'auth-rules__item--met' : ''}`.trim()}
                >
                  <span className="auth-rules__indicator" aria-hidden="true">
                    {ok ? <CheckIcon size={13} /> : <span className="auth-rules__dot" />}
                  </span>
                  <span>{rule.label}</span>
                </li>
              );
            })}
            <li
              className={`auth-rules__item ${passwordsMatch ? 'auth-rules__item--met' : ''}`.trim()}
            >
              <span className="auth-rules__indicator" aria-hidden="true">
                {passwordsMatch ? <CheckIcon size={13} /> : <span className="auth-rules__dot" />}
              </span>
              <span>Passwords match</span>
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
    </AuthLayout>
  );
}
