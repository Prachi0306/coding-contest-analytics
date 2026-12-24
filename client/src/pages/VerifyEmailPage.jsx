import { useState, useEffect } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { Button, Card, PageLoader } from '../components/ui';

export default function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const email = searchParams.get('email');
  const token = searchParams.get('token');
  const navigate = useNavigate();
  const verifyEmailAction = useAuthStore(state => state.verifyEmail);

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
    <div className="page" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '80vh' }}>
      <Card style={{ maxWidth: '400px', width: '100%', textAlign: 'center', padding: '40px 24px' }}>
        {status === 'loading' && (
          <>
            <PageLoader compact label="Verifying your email... Please wait while we verify your account." />
          </>
        )}

        {status === 'success' && (
          <>
            <div style={{ fontSize: '3rem', marginBottom: '16px' }} aria-hidden="true">✅</div>
            <h2>Verification Successful</h2>
            <p className="text-muted" style={{ marginBottom: '24px' }}>{message}</p>
            <Button as={Link} to="/dashboard" variant="primary" fullWidth>Go to Dashboard</Button>
          </>
        )}

        {status === 'error' && (
          <>
            <div style={{ fontSize: '3rem', marginBottom: '16px' }} aria-hidden="true">❌</div>
            <h2>Verification Failed</h2>
            <p className="text-muted" style={{ marginBottom: '24px' }}>{message}</p>
            <Button as={Link} to="/register" variant="outline" fullWidth>Return to Sign Up</Button>
          </>
        )}
      </Card>
    </div>
  );
}
