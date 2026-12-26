import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { platformsAPI } from '../api';
import useAuthStore from '../store/authStore';
import {
  Alert,
  Badge,
  Button,
  Card,
  CheckIcon,
  LinkIcon,
  PageLoader,
} from '../components/ui';

const PLATFORMS = [
  { key: 'codeforces', label: 'Codeforces', placeholder: 'e.g. tourist' },
  { key: 'leetcode', label: 'LeetCode', placeholder: 'e.g. neetcode' },
  { key: 'codechef', label: 'CodeChef', placeholder: 'e.g. codechef_master' },
];

export default function ConnectPlatformsPage() {
  const navigate = useNavigate();
  const checkAuth = useAuthStore((state) => state.checkAuth);

  const [form, setForm] = useState({ codeforces: '', leetcode: '', codechef: '' });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    const fetchStatus = async () => {
      try {
        const res = await platformsAPI.getStatus();
        const { status } = res.data;
        setForm({
          codeforces: status.codeforces?.handle || '',
          leetcode: status.leetcode?.handle || '',
          codechef: status.codechef?.handle || '',
        });
      } catch (err) {
        console.error('Failed to fetch platform status:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchStatus();
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (!form.codeforces.trim() && !form.leetcode.trim() && !form.codechef.trim()) {
      setError('Please provide at least one platform handle to continue.');
      return;
    }

    setSaving(true);
    try {
      await platformsAPI.connect(form);
      setSuccess('Platforms connected successfully! Redirecting...');
      await checkAuth();
      setTimeout(() => {
        navigate('/dashboard');
      }, 1000);
    } catch (err) {
      setError(err.message || 'Failed to connect platforms. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = () => {
    navigate('/dashboard');
  };

  const enteredCount = Object.values(form).filter((v) => v && v.trim()).length;

  if (loading) {
    return (
      <main id="main-content" tabIndex={-1} className="page">
        <PageLoader label="Loading platform status..." />
      </main>
    );
  }

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container connect-container">
        <Card padding="lg" className="connect-card">
          <div className="connect-header">
            <div className="connect-header__icon" aria-hidden="true">
              <LinkIcon size={24} />
            </div>
            <h1 className="connect-header__title">Connect Your Platforms</h1>
            <p className="connect-header__subtitle">
              Link your competitive programming profiles to track rating progression, schedules,
              and upsolves in one workspace.
            </p>
            <div className="connect-header__meta">
              <Badge variant={enteredCount > 0 ? 'positive' : 'neutral'} dot>
                {enteredCount}/3 configured
              </Badge>
              <span className="connect-header__note">
                You can update handles anytime in Settings.
              </span>
            </div>
          </div>

          <Alert variant="error" onDismiss={error ? () => setError('') : null}>
            {error}
          </Alert>
          <Alert variant="success">{success}</Alert>

          <form onSubmit={handleSubmit} className="connect-form">
            {PLATFORMS.map((p) => {
              const hasValue = Boolean(form[p.key] && form[p.key].trim());
              return (
                <div
                  key={p.key}
                  className={`connect-platform-card ${
                    hasValue ? 'connect-platform-card--filled' : ''
                  }`.trim()}
                >
                  <div className="connect-platform-card__top">
                    <label htmlFor={`connect-${p.key}`} className="form-label connect-platform-label">
                      <span className={`platform-pill__dot ${p.key}`} aria-hidden="true" />
                      <span>{p.label} Handle</span>
                    </label>
                    {hasValue && (
                      <Badge variant="positive" className="connect-platform-badge">
                        <CheckIcon size={11} />
                        <span>Ready</span>
                      </Badge>
                    )}
                  </div>
                  <input
                    id={`connect-${p.key}`}
                    type="text"
                    className="form-input"
                    placeholder={p.placeholder}
                    value={form[p.key]}
                    onChange={(e) => setForm({ ...form, [p.key]: e.target.value })}
                    maxLength={64}
                  />
                </div>
              );
            })}

            <div className="connect-actions">
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={handleSkip}
                disabled={saving}
                className="connect-actions__skip"
              >
                Skip for now
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="lg"
                loading={saving}
                leftIcon={!saving ? <LinkIcon size={16} /> : null}
                className="connect-actions__submit"
              >
                {saving ? 'Connecting...' : 'Connect Accounts'}
              </Button>
            </div>
          </form>
        </Card>
      </div>
    </main>
  );
}
