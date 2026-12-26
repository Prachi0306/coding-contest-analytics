import { useState, useEffect } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import {
  AlertCircleIcon,
  Button,
  Card,
  CheckCircleIcon,
  PageLoader,
} from '../components/ui';

export default function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const email = searchParams.get('email');
  const token = searchParams.get('token');
  const navigate = useNavigate();
  const verifyEmailAction = useAuthStore((state) => state.verifyEmail);

  const [status, setStatus] = useState('loading');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!email || !token) {
      setStatus('error');
      setMessage('Invalid verification link. Missing email or token.');
      return;
    }

    const verify = async () => {
      try {
        const res = await verifyEmailAction({ email, token });
        setStatus('success');
        setMessage(res.message || 'Email verified successfully! Redirecting to dashboard...');
        setTimeout(() => navigate('/dashboard'), 2000);
      } catch (err) {
        setStatus('error');
        setMessage(err.message || 'Verification failed. The link may have expired or is invalid.');
      }
    };

    verify();
  }, [email, token, navigate, verifyEmailAction]);

  return (
    <main id="main-content" tabIndex={-1} className="page auth-verify-page">
      <Card padding="lg" className="auth-verify-card">
        {status === 'loading' && (
          <PageLoader
            compact
            label="Verifying your email... Please wait while we verify your account."
          />
        )}

        {status === 'success' && (
          <div className="auth-status-panel">
            <div className="auth-status-panel__icon auth-status-panel__icon--success" aria-hidden="true">
              <CheckCircleIcon size={24} />
            </div>
            <h1 className="auth-status-panel__title">Verification successful</h1>
            <p className="auth-status-panel__desc">{message}</p>
            <Button as={Link} to="/dashboard" variant="primary" fullWidth>
              Go to Dashboard
            </Button>
          </div>
        )}

        {status === 'error' && (
          <div className="auth-status-panel">
            <div className="auth-status-panel__icon auth-status-panel__icon--error" aria-hidden="true">
              <AlertCircleIcon size={24} />
            </div>
            <h1 className="auth-status-panel__title">Verification failed</h1>
            <p className="auth-status-panel__desc">{message}</p>
            <Button as={Link} to="/register" variant="outline" fullWidth>
              Return to Sign Up
            </Button>
          </div>
        )}
      </Card>
    </main>
  );
}
