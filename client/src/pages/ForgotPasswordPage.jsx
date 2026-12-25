import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { authAPI } from '../api';
import { Alert, AuthLayout, Button, LockIcon, MailIcon, ShieldIcon } from '../components/ui';

const RECOVERY_HIGHLIGHTS = [
  {
    icon: <LockIcon size={16} />,
    title: 'Single-Use Tokens',
    description: 'Reset links expire automatically after 15 minutes',
    tone: 'codeforces',
  },
  {
    icon: <MailIcon size={16} />,
    title: 'Verified Delivery',
    description: 'Sent only to verified account email addresses',
    tone: 'codechef',
  },
  {
    icon: <ShieldIcon size={16} />,
    title: 'Protected Accounts',
    description: 'Your ratings and connected handles stay intact',
    tone: 'success',
  },
];

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [submittedEmail, setSubmittedEmail] = useState('');
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;

    const normalized = email.trim();
    if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      setError('Please enter a valid email address.');
      return;
    }

    submittingRef.current = true;
    setError('');
    setLoading(true);
    try {
      await authAPI.forgotPassword({ email: normalized });
      setSubmittedEmail(normalized);
      setSubmitted(true);
    } catch (err) {
      setError(err.message || 'Unable to process password reset request right now.');
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <AuthLayout
      title="Reset your password"
      subtitle="Enter your account email and we will send a single-use password reset link."
      asideEyebrow="Account Recovery"
      asideTitle="Regain access safely without losing history"
      asideDescription="Single-use, time-limited reset tokens keep your contest analytics and connected handles secure."
      highlights={RECOVERY_HIGHLIGHTS}
      footer={
        <p className="auth-footer-text">
          Remembered your password?{' '}
          <Link to="/login" className="auth-link">
            Sign in
          </Link>
        </p>
      }
    >
      <Alert variant="error" onDismiss={error ? () => setError('') : null}>
        {error}
      </Alert>

      {submitted ? (
        <div className="auth-submitted-block">
          <Alert variant="success">
            If an account exists for <strong>{submittedEmail}</strong>, a password reset link has
            been sent. The link expires in 15 minutes.
          </Alert>

          <p className="auth-helper-note">
            Check your inbox and spam folder. Only verified accounts can receive reset emails.
          </p>

          <div className="auth-stack-actions">
            <Button
              type="button"
              variant="secondary"
              fullWidth
              onClick={() => {
                setSubmitted(false);
                setError('');
              }}
            >
              Try Another Email
            </Button>
            <Button as={Link} to="/login" variant="primary" fullWidth>
              Back to Login
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="auth-form">
          <div className="form-group">
            <label htmlFor="forgot-email" className="form-label">
              Email Address
            </label>
            <input
              id="forgot-email"
              type="email"
              className="form-input"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
            />
          </div>

          <Button
            id="forgot-submit"
            type="submit"
            variant="primary"
            size="lg"
            fullWidth
            loading={loading}
          >
            {loading ? 'Sending Reset Link...' : 'Send Reset Link'}
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
