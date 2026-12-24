import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { authAPI } from '../api';
import { Alert, Button } from '../components/ui';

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
    <div className="login-layout">
      <div className="login-form-side">
        <div className="login-card">
          <div style={{ marginBottom: '28px' }}>
            <h1 style={{ fontSize: '1.75rem', fontWeight: 800, marginBottom: '8px' }}>
              Reset Password
            </h1>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>
              Enter your account email and we will send a password reset link.
            </p>
          </div>

          {error && (
            <Alert variant="error" className="mb-4" style={{ marginBottom: '20px' }}>
              {error}
            </Alert>
          )}

          {submitted ? (
            <div>
              <Alert variant="success" style={{ marginBottom: '20px' }}>
                If an account exists for <strong>{submittedEmail}</strong>, a password reset link has been sent.
                The link expires in 15 minutes.
              </Alert>

              <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '20px' }}>
                Check your inbox and spam folder. Only verified accounts can receive reset emails.
              </p>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
            <form onSubmit={handleSubmit}>
              <div className="form-group">
                <label htmlFor="forgot-email" className="form-label">Email Address</label>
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

          <p style={{ textAlign: 'center', marginTop: '24px', fontSize: '0.875rem', color: 'var(--text-muted)' }}>
            Remembered your password?{' '}
            <Link to="/login" style={{ fontWeight: 600 }}>Sign in</Link>
          </p>
        </div>
      </div>

      <div className="login-visual-side">
        <div className="login-visual-content">
          <div style={{
            width: '120px',
            height: '120px',
            margin: '0 auto 24px',
            borderRadius: '50%',
            background: 'linear-gradient(135deg, rgba(108,92,231,0.2), rgba(34,211,238,0.12))',
            border: '1px solid rgba(124,92,252,0.2)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '3.25rem',
          }}>
            🔐
          </div>

          <h2>Account Recovery</h2>
          <p style={{ margin: '0 auto' }}>
            Single-use, time-limited reset tokens keep your contest analytics and connected handles secure.
          </p>
        </div>
      </div>
    </div>
  );
}
