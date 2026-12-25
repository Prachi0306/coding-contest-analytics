import { useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { sanitizeRedirectPath } from '../api';
import {
  Alert,
  AuthLayout,
  BarChartIcon,
  Button,
  CodeIcon,
  PasswordInput,
  RefreshIcon,
  TrophyIcon,
  useToast,
} from '../components/ui';

const LOGIN_HIGHLIGHTS = [
  {
    icon: <BarChartIcon size={16} />,
    title: 'Rating Analytics',
    description: 'Track trajectories across contests',
    tone: 'codeforces',
  },
  {
    icon: <TrophyIcon size={16} />,
    title: 'Global Leaderboard',
    description: 'Compare progress with peers',
    tone: 'leetcode',
  },
  {
    icon: <CodeIcon size={16} />,
    title: 'Curated Upsolving',
    description: 'Review unsolved contest problems',
    tone: 'success',
  },
  {
    icon: <RefreshIcon size={16} />,
    title: 'Automated Sync',
    description: 'Fresh snapshots from connected handles',
    tone: 'codechef',
  },
];

export default function LoginPage() {
  const login = useAuthStore((state) => state.login);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const toast = useToast();
  const [form, setForm] = useState({ email: '', password: '' });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const submittingRef = useRef(false);

  const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'), '');

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setError('');
    setLoading(true);
    try {
      const identifier = form.email.trim();
      const payload = { password: form.password };
      if (identifier.includes('@')) {
        payload.email = identifier;
      } else {
        payload.username = identifier;
      }
      const user = await login(payload, { rememberMe });
      toast.success('Signed in successfully');

      const hasPlatformHandles =
        user.platformHandles &&
        Object.values(user.platformHandles).some((h) => h && h.trim());
      const hasLegacyHandles =
        user.handles && Object.values(user.handles).some((h) => h && h.trim());

      if (!hasPlatformHandles && !hasLegacyHandles) {
        navigate('/connect-platforms', { replace: true });
      } else {
        navigate(redirectTarget || '/dashboard', { replace: true });
      }
    } catch (err) {
      setError(err.message || 'Login failed');
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Sign in with your email or username to open your analytics workspace."
      asideEyebrow="Competitive Programming Workspace"
      asideTitle="Your contest history, organized in one place"
      asideDescription="Track rating changes across Codeforces, LeetCode, and CodeChef, bookmark upcoming rounds, and manage contest upsolves."
      highlights={LOGIN_HIGHLIGHTS}
      footer={
        <p className="auth-footer-text">
          Don&apos;t have an account?{' '}
          <Link to="/register" className="auth-link">
            Sign up
          </Link>
        </p>
      }
    >
      <Alert variant="error" onDismiss={error ? () => setError('') : null}>
        {error}
      </Alert>

      <form onSubmit={handleSubmit} className="auth-form">
        <div className="form-group">
          <label htmlFor="login-email" className="form-label">
            Email Address or Username
          </label>
          <input
            id="login-email"
            type="text"
            className="form-input"
            placeholder="you@example.com or handle"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            required
            autoComplete="off"
          />
        </div>

        <div className="form-group">
          <label htmlFor="login-password" className="form-label">
            Password
          </label>
          <PasswordInput
            id="login-password"
            placeholder="Enter your password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
            required
            autoComplete="new-password"
          />
        </div>

        <div className="auth-extras">
          <label className="auth-checkbox-label">
            <input
              type="checkbox"
              className="auth-checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
            />
            <span>Remember me</span>
          </label>
          <Link to="/forgot-password" className="auth-link auth-link--subtle">
            Forgot password?
          </Link>
        </div>

        <Button
          id="login-submit"
          type="submit"
          variant="primary"
          size="lg"
          fullWidth
          loading={loading}
        >
          {loading ? 'Signing in...' : 'Sign In'}
        </Button>
      </form>
    </AuthLayout>
  );
}
