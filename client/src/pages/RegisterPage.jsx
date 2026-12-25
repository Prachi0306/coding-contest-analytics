import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { authAPI } from '../api';
import {
  Alert,
  AuthLayout,
  BarChartIcon,
  Button,
  MailIcon,
  PasswordInput,
  ShieldIcon,
  TrophyIcon,
  useToast,
} from '../components/ui';

const REGISTER_HIGHLIGHTS = [
  {
    icon: <TrophyIcon size={16} />,
    title: 'Multi-Platform Sync',
    description: 'Link Codeforces, LeetCode & CodeChef handles',
    tone: 'codeforces',
  },
  {
    icon: <BarChartIcon size={16} />,
    title: 'Unified Metrics',
    description: 'Inspect rank progression and contest participation',
    tone: 'leetcode',
  },
  {
    icon: <ShieldIcon size={16} />,
    title: 'Verified Profiles',
    description: 'Protected email onboarding and session security',
    tone: 'success',
  },
];

export default function RegisterPage() {
  const register = useAuthStore((state) => state.register);
  const navigate = useNavigate();
  const toast = useToast();
  const [form, setForm] = useState({
    email: '',
    username: '',
    password: '',
    confirmPassword: '',
  });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [verificationPending, setVerificationPending] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (form.password !== form.confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setLoading(true);
    try {
      const result = await register(form);

      if (result.requiresVerification) {
        setVerificationPending(true);
        setVerificationEmail(result.email);
        return;
      }

      const user = result;
      const hasPlatformHandles =
        user.platformHandles &&
        Object.values(user.platformHandles).some((h) => h && h.trim());
      const hasLegacyHandles =
        user.handles && Object.values(user.handles).some((h) => h && h.trim());

      if (!hasPlatformHandles && !hasLegacyHandles) {
        navigate('/connect-platforms');
      } else {
        navigate('/dashboard');
      }
    } catch (err) {
      setError(err.message || 'Registration failed');
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (resending) return;
    setError('');
    setResending(true);
    try {
      await authAPI.resendVerification({ email: verificationEmail });
      toast.success('Verification email resent!');
    } catch (err) {
      setError(err.message || 'Failed to resend email');
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthLayout
      title={verificationPending ? 'Verify your email' : 'Create your account'}
      subtitle={
        verificationPending
          ? 'One final step before accessing your analytics workspace.'
          : 'Start tracking your competitive programming progress across platforms.'
      }
      asideEyebrow="Developer Onboarding"
      asideTitle="Build a unified profile across competitive judges"
      asideDescription="Connect your handles once to monitor upcoming rounds, rating trends, and problem upsolve queues."
      highlights={REGISTER_HIGHLIGHTS}
      footer={
        <p className="auth-footer-text">
          Already have an account?{' '}
          <Link to="/login" className="auth-link">
            Sign in
          </Link>
        </p>
      }
    >
      <Alert variant="error" onDismiss={error ? () => setError('') : null}>
        {error}
      </Alert>

      {verificationPending ? (
        <div className="auth-status-panel">
          <div className="auth-status-panel__icon auth-status-panel__icon--info" aria-hidden="true">
            <MailIcon size={22} />
          </div>
          <h2 className="auth-status-panel__title">Check your inbox</h2>
          <p className="auth-status-panel__desc">
            We sent a verification link to <strong>{verificationEmail}</strong>. Open the link in
            that email to activate your account.
          </p>
          <div className="auth-status-panel__actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleResend}
              loading={resending}
            >
              {resending ? 'Sending...' : 'Resend verification email'}
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} autoComplete="off" className="auth-form">
          <div className="form-group">
            <label htmlFor="register-email" className="form-label">
              Email Address
            </label>
            <input
              id="register-email"
              type="email"
              className="form-input"
              placeholder="you@example.com"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              required
              autoComplete="off"
            />
          </div>

          <div className="form-group">
            <label htmlFor="register-username" className="form-label">
              Username
            </label>
            <input
              id="register-username"
              type="text"
              className="form-input"
              placeholder="your_handle"
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              required
              minLength={3}
              maxLength={30}
              pattern="^[a-zA-Z0-9_\-]+$"
              title="Username may only contain letters, numbers, underscores, and hyphens"
              autoComplete="off"
            />
          </div>

          <div className="form-group">
            <label htmlFor="register-password" className="form-label">
              Password
            </label>
            <PasswordInput
              id="register-password"
              placeholder="Min 8 characters"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
            />
            <small className="form-hint">
              Use 8–128 characters with uppercase, lowercase, and a number.
            </small>
          </div>

          <div className="form-group">
            <label htmlFor="register-confirm-password" className="form-label">
              Confirm Password
            </label>
            <PasswordInput
              id="register-confirm-password"
              placeholder="Re-enter your password"
              value={form.confirmPassword}
              onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
            />
            <small className="form-hint">Must match the password entered above.</small>
          </div>

          <Button
            id="register-submit"
            type="submit"
            variant="primary"
            size="lg"
            fullWidth
            loading={loading}
          >
            {loading ? 'Creating account...' : 'Create Account'}
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
