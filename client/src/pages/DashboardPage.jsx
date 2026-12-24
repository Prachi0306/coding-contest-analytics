import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { platformsAPI, statsAPI, syncAPI, resolveAssetUrl } from '../api';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  PageLoader,
  PlatformBadge,
  Skeleton,
  useToast,
} from '../components/ui';
import {
  DONUT_COLORS,
  PLATFORM_COLORS,
  buildDashboardHandlesKey,
  computeDashboardDerivedData,
  formatSyncError,
  formatSyncTimestamp,
  hasActiveBackgroundSync,
  interpretSyncResponse,
} from '../utils/dashboardUtils';
import {
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

const POLL_DELAYS_MS = [2500, 3500, 4500, 5000];

const SYNC_BADGE_MAP = {
  success: { variant: 'positive', label: 'Synced' },
  queued: { variant: 'info', label: 'Queued' },
  syncing: { variant: 'info', label: 'Syncing' },
  pending: { variant: 'secondary', label: 'Pending' },
  failed: { variant: 'negative', label: 'Sync failed' },
};

export default function DashboardPage() {
  const user = useAuthStore((state) => state.user);
  const toast = useToast();

  const [platforms, setPlatforms] = useState([]);
  const [failedPlatforms, setFailedPlatforms] = useState([]);
  const [platformSyncStatus, setPlatformSyncStatus] = useState({});
  const [leaderboard, setLeaderboard] = useState([]);
  const [leaderboardError, setLeaderboardError] = useState('');

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [hasLoadedData, setHasLoadedData] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [syncBanner, setSyncBanner] = useState(null);
  const [refreshingInBackground, setRefreshingInBackground] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);
  const [lastSyncAttemptAt, setLastSyncAttemptAt] = useState(null);
  const [avatarLoadError, setAvatarLoadError] = useState(false);

  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const syncInFlightRef = useRef(false);
  const pollTimerRef = useRef(null);

  const resolvedAvatarUrl = resolveAssetUrl(user?.avatar);
  const handlesKey = buildDashboardHandlesKey(user);

  useEffect(() => {
    setAvatarLoadError(false);
  }, [user?.avatar]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const [visibleGraphs, setVisibleGraphs] = useState({
    codeforces: true,
    leetcode: true,
    codechef: true,
  });

  const toggleGraph = (platform) => {
    setVisibleGraphs((prev) => ({ ...prev, [platform]: !prev[platform] }));
  };

  const fetchData = useCallback(async ({ silent = false } = {}) => {
    const reqSeq = ++requestSeqRef.current;

    if (!silent) {
      setLoading(true);
      setLoadError('');
    } else {
      setRefreshError('');
    }

    try {
      const [profResult, leadResult] = await Promise.allSettled([
        platformsAPI.getProfile(),
        statsAPI.getLeaderboard({ platform: 'codeforces', limit: 10 }),
      ]);

      if (!mountedRef.current || reqSeq !== requestSeqRef.current) {
        return null;
      }

      if (profResult.status === 'rejected') {
        const msg =
          profResult.reason?.message || 'Unable to load dashboard profile data right now.';
        if (!silent) {
          setLoadError(msg);
        } else {
          setRefreshError(msg);
        }
        return null;
      }

      const profData = profResult.value?.data || {};
      setPlatforms(profData.platforms || []);
      setFailedPlatforms(profData.failedPlatforms || []);
      setPlatformSyncStatus(profData.platformSyncStatus || {});
      setRefreshingInBackground(Boolean(profData.refreshing));
      setLastSyncedAt(profData.lastSyncedAt || null);
      setLastSyncAttemptAt(profData.lastSyncAttemptAt || profData.lastSyncedAt || null);
      setHasLoadedData(true);
      setLoadError('');
      setRefreshError('');

      if (leadResult.status === 'fulfilled') {
        setLeaderboard(leadResult.value?.data?.leaderboard || []);
        setLeaderboardError('');
      } else {
        setLeaderboardError(leadResult.reason?.message || 'Leaderboard rank temporarily unavailable');
      }

      return profData;
    } finally {
      if (mountedRef.current && reqSeq === requestSeqRef.current && !silent) {
        setLoading(false);
      }
    }
  }, []);

  const schedulePoll = useCallback(
    (attemptIndex = 0, { reportCompletionBanner = false } = {}) => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }

      if (attemptIndex >= POLL_DELAYS_MS.length) {
        if (mountedRef.current && reportCompletionBanner) {
          setSyncBanner({
            variant: 'info',
            title: 'Background sync still running',
            message:
              'External platform servers are taking longer than expected. Refresh in a few moments to see updated stats.',
          });
        }
        return;
      }

      pollTimerRef.current = setTimeout(async () => {
        pollTimerRef.current = null;
        if (!mountedRef.current) return;

        const latestData = await fetchData({ silent: true });
        if (!mountedRef.current || !latestData) return;

        if (hasActiveBackgroundSync(latestData)) {
          schedulePoll(attemptIndex + 1, { reportCompletionBanner });
          return;
        }

        if (reportCompletionBanner) {
          const failedList = latestData.failedPlatforms || [];
          const syncedList = (latestData.platforms || []).filter(
            (p) => p.status === 'success'
          );

          if (failedList.length > 0 && syncedList.length > 0) {
            setSyncBanner({
              variant: 'warning',
              title: 'Background sync finished with partial failures',
              message: `Failed: ${failedList.map((f) => `${f.platform} (${f.error})`).join('; ')}.`,
            });
          } else if (failedList.length > 0) {
            setSyncBanner({
              variant: 'error',
              title: 'Sync failed',
              message: failedList.map((f) => `${f.platform}: ${f.error}`).join('; '),
            });
          } else {
            setSyncBanner({
              variant: 'success',
              title: 'Sync complete',
              message: 'Your platform stats have finished syncing.',
            });
            toast.success('Platform stats synced');
          }
        }
      }, POLL_DELAYS_MS[attemptIndex]);
    },
    [fetchData, toast]
  );

  useEffect(() => {
    if (!user?.id && !user?._id) return undefined;

    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }

    fetchData({ silent: false }).then((data) => {
      if (mountedRef.current && hasActiveBackgroundSync(data)) {
        schedulePoll(0, { reportCompletionBanner: false });
      }
    });

    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [user?.id, user?._id, handlesKey, fetchData, schedulePoll]);

  const handleSync = async () => {
    if (syncInFlightRef.current || syncing || platforms.length === 0) return;
    syncInFlightRef.current = true;
    setSyncing(true);

    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }

    setSyncBanner({
      variant: 'info',
      title: 'Sync in progress',
      message: 'Contacting connected platforms...',
    });

    try {
      const res = await syncAPI.syncMyRatings();
      if (!mountedRef.current) return;

      const outcome = interpretSyncResponse(res?.data);
      setSyncBanner(outcome.banner);

      const refreshed = await fetchData({ silent: true });
      if (!mountedRef.current) return;

      if (outcome.shouldPoll || hasActiveBackgroundSync(refreshed)) {
        schedulePoll(0, { reportCompletionBanner: true });
      } else if (outcome.banner.variant === 'success') {
        toast.success('Platform stats synced');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setSyncBanner(formatSyncError(err));
    } finally {
      syncInFlightRef.current = false;
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  };

  const {
    chartData,
    ratedCountByPlatform,
    recentContests,
    contestsPerPlatform,
    totalContests,
    userRank,
    maxRating,
  } = useMemo(
    () => computeDashboardDerivedData(platforms, leaderboard, user),
    [platforms, leaderboard, user]
  );

  if (loading && !hasLoadedData) {
    return (
      <div className="page">
        <div className="container">
          <PageLoader label="Loading dashboard...">
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <Skeleton variant="card" height={130} />
              <div className="stats-grid">
                <Skeleton variant="card" />
                <Skeleton variant="card" />
                <Skeleton variant="card" />
              </div>
              <Skeleton variant="card" height={280} />
            </div>
          </PageLoader>
        </div>
      </div>
    );
  }

  if (loadError && !hasLoadedData) {
    return (
      <div className="page">
        <div className="container">
          <ErrorBanner
            title="Could not load your dashboard"
            message={loadError}
            onRetry={() => fetchData({ silent: false })}
            retryLabel="Retry Dashboard Load"
          />
        </div>
      </div>
    );
  }

  const showLatestAttemptNote =
    Boolean(lastSyncAttemptAt) &&
    lastSyncAttemptAt !== lastSyncedAt;

  return (
    <div className="page">
      <div className="container">
        <Card style={{ marginBottom: 'var(--space-lg)', padding: '28px 32px' }}>
          <div className="profile-hero" style={{ marginBottom: 0 }}>
            <div
              className="profile-avatar"
              style={{ overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              {resolvedAvatarUrl && !avatarLoadError ? (
                <img
                  src={resolvedAvatarUrl}
                  alt={user?.username || 'User avatar'}
                  onError={() => setAvatarLoadError(true)}
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : (
                '👤'
              )}
            </div>
            <div className="profile-info">
              <h1>{user?.username || 'User'}</h1>
              <p className="profile-subtitle">
                Peak Rating: {maxRating !== null ? maxRating.toLocaleString() : '—'}
              </p>
              {platforms.length > 0 && (
                <div
                  style={{
                    marginTop: '6px',
                    fontSize: '0.78rem',
                    color: 'var(--text-muted)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '12px',
                  }}
                >
                  <span>
                    Last successful sync: <strong>{formatSyncTimestamp(lastSyncedAt)}</strong>
                  </span>
                  {showLatestAttemptNote && (
                    <span>
                      Latest attempt: {formatSyncTimestamp(lastSyncAttemptAt)}
                    </span>
                  )}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '24px', flexWrap: 'wrap' }}>
              {userRank > 0 ? (
                <div className="profile-rank">
                  <div className="rank-label">Leaderboard Rank</div>
                  <div className="rank-number">#{userRank}</div>
                </div>
              ) : leaderboardError ? (
                <div className="profile-rank">
                  <div className="rank-label">Leaderboard Rank</div>
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Unavailable</div>
                </div>
              ) : null}
              <Button
                id="dashboard-sync-btn"
                variant="primary"
                onClick={handleSync}
                loading={syncing}
                disabled={syncing || platforms.length === 0}
              >
                {syncing ? 'Syncing...' : '🔄 Sync Data'}
              </Button>
            </div>
          </div>
        </Card>

        {refreshError && (
          <ErrorBanner
            variant="warning"
            title="Could not refresh latest stats"
            message={`${refreshError} Showing last loaded snapshot.`}
            onRetry={() => fetchData({ silent: true })}
            onDismiss={() => setRefreshError('')}
            style={{ marginBottom: '20px' }}
          />
        )}

        {syncBanner && (
          <Alert
            variant={syncBanner.variant}
            onDismiss={() => setSyncBanner(null)}
            style={{ marginBottom: '20px' }}
          >
            <strong>{syncBanner.title}:</strong> {syncBanner.message}
          </Alert>
        )}

        {refreshingInBackground && !syncBanner && (
          <Alert variant="info" style={{ marginBottom: '20px' }}>
            Refreshing stale platform stats in the background. Last successful sync:{' '}
            <strong>{formatSyncTimestamp(lastSyncedAt)}</strong>.
          </Alert>
        )}

        {failedPlatforms.length > 0 && (
          <Alert variant="warning" style={{ marginBottom: '24px' }}>
            <strong>Partial sync warnings:</strong> Latest sync could not update all platforms
            (any cached stats shown below remain from the last successful sync):
            <ul style={{ marginTop: '8px', paddingLeft: '20px', marginBottom: 0 }}>
              {failedPlatforms.map((fp) => (
                <li key={`${fp.platform}-${fp.handle || 'default'}`}>
                  <strong>{PLATFORM_COLORS[fp.platform]?.label || fp.platform}</strong>
                  {fp.handle ? ` (${fp.handle})` : ''}: {fp.error}
                </li>
              ))}
            </ul>
          </Alert>
        )}

        {platforms.length === 0 ? (
          <EmptyState
            icon="📊"
            title="No platforms connected"
            description="Connect your Codeforces, LeetCode, or CodeChef handles to start tracking ratings and contest history."
            action={
              <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
                <Button as={Link} to="/connect-platforms" variant="primary">
                  Connect Platforms
                </Button>
                <Button as={Link} to="/settings" variant="secondary">
                  Settings
                </Button>
              </div>
            }
          />
        ) : (
          <>
            <Card style={{ marginBottom: 'var(--space-xl)', padding: '24px 32px' }}>
              <div className="dashboard-stats-row" style={{ marginBottom: 0 }}>
                {platforms.map((platform) => {
                  const pc = PLATFORM_COLORS[platform.platform] || {};
                  const meta = platformSyncStatus[platform.platform];
                  const effectiveSyncState = meta?.status || platform.status || 'pending';
                  const badgeCfg = SYNC_BADGE_MAP[effectiveSyncState] || SYNC_BADGE_MAP.pending;

                  let valueDisplay = '—';
                  if (platform.rating !== null && platform.rating !== undefined) {
                    valueDisplay = platform.rating.toLocaleString();
                  } else if (platform.status === 'success') {
                    valueDisplay = 'Unrated';
                  }

                  return (
                    <div key={platform.platform} className="dash-stat">
                      <div className="dash-stat__value" style={{ color: pc.main }}>
                        {valueDisplay}
                      </div>
                      <div
                        className="dash-stat__label"
                        style={{
                          textTransform: 'capitalize',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>{platform.platform}</span>
                        <Badge variant={badgeCfg.variant} dot>
                          {badgeCfg.label}
                        </Badge>
                      </div>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                        @{platform.handle}
                        {platform.stale ? ' · stale' : ''}
                      </div>
                    </div>
                  );
                })}
                <div className="dash-stat">
                  <div className="dash-stat__value" style={{ color: '#34d399' }}>
                    {maxRating !== null ? maxRating.toLocaleString() : '—'}
                  </div>
                  <div className="dash-stat__label">Highest Rating</div>
                </div>
                <div className="dash-stat">
                  <div className="dash-stat__value" style={{ color: '#fbbf24' }}>
                    {totalContests.toLocaleString()}
                  </div>
                  <div className="dash-stat__label">Contests Recorded</div>
                </div>
              </div>
            </Card>

            {totalContests === 0 ? (
              <EmptyState
                icon={refreshingInBackground ? '⏳' : '📈'}
                title={
                  refreshingInBackground
                    ? 'Syncing initial contest history'
                    : 'No contest history available yet'
                }
                description={
                  failedPlatforms.length > 0
                    ? 'One or more platforms failed to sync. Check the warning above and retry Sync Data.'
                    : 'Your connected profiles have no recorded contests yet. Click Sync Data to fetch the latest results.'
                }
                action={
                  <Button
                    variant="primary"
                    onClick={handleSync}
                    loading={syncing}
                    disabled={syncing}
                  >
                    {syncing ? 'Syncing...' : '🔄 Sync Data'}
                  </Button>
                }
              />
            ) : (
              <>
                {chartData.length > 0 ? (
                  <Card style={{ marginBottom: 'var(--space-xl)' }}>
                    <div className="card-header" style={{ flexWrap: 'wrap', gap: '12px' }}>
                      <div>
                        <h2 className="card-title">Multi-Platform Rating History</h2>
                        <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                          {chartData.length} rated contest{chartData.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div className="graph-toggles" style={{ marginLeft: 'auto' }}>
                        {platforms.some((p) => p.platform === 'codeforces') && (
                          <button
                            type="button"
                            className={`graph-toggle codeforces ${visibleGraphs.codeforces ? 'active' : ''}`}
                            onClick={() => toggleGraph('codeforces')}
                          >
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#a78bfa', display: 'inline-block' }} />
                            Codeforces
                          </button>
                        )}
                        {platforms.some((p) => p.platform === 'leetcode') && (
                          <button
                            type="button"
                            className={`graph-toggle leetcode ${visibleGraphs.leetcode ? 'active' : ''}`}
                            onClick={() => toggleGraph('leetcode')}
                          >
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#f0a030', display: 'inline-block' }} />
                            LeetCode
                          </button>
                        )}
                        {platforms.some((p) => p.platform === 'codechef') && (
                          <button
                            type="button"
                            className={`graph-toggle codechef ${visibleGraphs.codechef ? 'active' : ''}`}
                            onClick={() => toggleGraph('codechef')}
                          >
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#22d3ee', display: 'inline-block' }} />
                            CodeChef
                          </button>
                        )}
                      </div>
                    </div>
                    <ResponsiveContainer width="100%" height={340}>
                      <LineChart data={chartData}>
                        <defs>
                          <linearGradient id="cfGrad" x1="0" y1="0" x2="1" y2="0">
                            <stop offset="0%" stopColor="#6c5ce7" />
                            <stop offset="100%" stopColor="#a78bfa" />
                          </linearGradient>
                          <linearGradient id="lcGrad" x1="0" y1="0" x2="1" y2="0">
                            <stop offset="0%" stopColor="#e09000" />
                            <stop offset="100%" stopColor="#f0c060" />
                          </linearGradient>
                          <linearGradient id="ccGrad" x1="0" y1="0" x2="1" y2="0">
                            <stop offset="0%" stopColor="#0891b2" />
                            <stop offset="100%" stopColor="#22d3ee" />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(124,92,252,0.08)" />
                        <XAxis
                          dataKey="name"
                          tick={{ fill: '#5a6a85', fontSize: 11 }}
                          interval={Math.max(0, Math.ceil(chartData.length / 8) - 1)}
                          axisLine={{ stroke: 'rgba(124,92,252,0.1)' }}
                          tickLine={false}
                        />
                        <YAxis
                          tick={{ fill: '#5a6a85', fontSize: 11 }}
                          domain={['auto', 'auto']}
                          axisLine={{ stroke: 'rgba(124,92,252,0.1)' }}
                          tickLine={false}
                        />
                        <Tooltip
                          labelFormatter={(_label, payload) => payload?.[0]?.payload?.fullDate || _label}
                          contentStyle={{
                            background: 'rgba(15, 20, 45, 0.95)',
                            border: '1px solid rgba(124,92,252,0.2)',
                            borderRadius: '12px',
                            color: '#eef2ff',
                            fontSize: '0.82rem',
                            boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
                            backdropFilter: 'blur(12px)',
                          }}
                        />
                        <Legend />
                        {visibleGraphs.codeforces && (
                          <Line
                            type="monotone"
                            dataKey="codeforces"
                            name="Codeforces"
                            stroke="url(#cfGrad)"
                            strokeWidth={2.5}
                            dot={ratedCountByPlatform.codeforces <= 1 ? { r: 4, fill: '#a78bfa' } : false}
                            connectNulls={false}
                            activeDot={{ r: 5, fill: '#a78bfa', stroke: '#6c5ce7', strokeWidth: 2 }}
                          />
                        )}
                        {visibleGraphs.leetcode && (
                          <Line
                            type="monotone"
                            dataKey="leetcode"
                            name="LeetCode"
                            stroke="url(#lcGrad)"
                            strokeWidth={2.5}
                            dot={ratedCountByPlatform.leetcode <= 1 ? { r: 4, fill: '#f0c060' } : false}
                            connectNulls={false}
                            activeDot={{ r: 5, fill: '#f0c060', stroke: '#e09000', strokeWidth: 2 }}
                          />
                        )}
                        {visibleGraphs.codechef && (
                          <Line
                            type="monotone"
                            dataKey="codechef"
                            name="CodeChef"
                            stroke="url(#ccGrad)"
                            strokeWidth={2.5}
                            dot={ratedCountByPlatform.codechef <= 1 ? { r: 4, fill: '#22d3ee' } : false}
                            connectNulls={false}
                            activeDot={{ r: 5, fill: '#22d3ee', stroke: '#0891b2', strokeWidth: 2 }}
                          />
                        )}
                      </LineChart>
                    </ResponsiveContainer>
                  </Card>
                ) : (
                  <Card style={{ marginBottom: 'var(--space-xl)' }}>
                    <h2 className="card-title" style={{ marginBottom: '8px' }}>Multi-Platform Rating History</h2>
                    <p style={{ color: 'var(--text-muted)', fontSize: '0.875rem', marginBottom: 0 }}>
                      Your recorded contests are currently unrated; rating trends will appear after a rated contest.
                    </p>
                  </Card>
                )}

                <div className="submissions-grid">
                  {recentContests.length > 0 && (
                    <Card>
                      <div className="card-header">
                        <h2 className="card-title">Recent Contests</h2>
                      </div>
                      <div className="table-wrapper" style={{ border: 'none', background: 'transparent' }}>
                        <table>
                          <thead>
                            <tr>
                              <th>Platform</th>
                              <th>Contest</th>
                              <th>Date</th>
                              <th>Rank</th>
                              <th>Rating</th>
                            </tr>
                          </thead>
                          <tbody>
                            {recentContests.map((h, i) => (
                              <tr key={`${h.platform}-${h.contestId || i}`}>
                                <td>
                                  <PlatformBadge platform={h.platform} showDot={false} />
                                </td>
                                <td
                                  title={h.contestName}
                                  style={{
                                    maxWidth: '200px',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    fontWeight: 500,
                                  }}
                                >
                                  {h.contestName}
                                </td>
                                <td style={{ fontSize: '0.8rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                  {new Date(h.timestamp).toLocaleDateString('en-US', {
                                    month: 'short',
                                    day: 'numeric',
                                    year: 'numeric',
                                  })}
                                </td>
                                <td style={{ fontWeight: 600 }}>
                                  {h.rank !== null && h.rank > 0 ? `#${h.rank.toLocaleString()}` : '—'}
                                </td>
                                <td>
                                  <span className={`rating-value ${h.platform}`}>
                                    {h.rating !== null ? h.rating.toLocaleString() : '—'}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </Card>
                  )}

                  {contestsPerPlatform.length > 0 && (
                    <Card style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                      <h2 className="card-title" style={{ marginBottom: '16px', alignSelf: 'flex-start' }}>
                        Contests Breakdown
                      </h2>
                      <div style={{ position: 'relative', width: '220px', height: '220px' }}>
                        <ResponsiveContainer width="100%" height="100%">
                          <PieChart>
                            <Pie
                              data={contestsPerPlatform}
                              cx="50%"
                              cy="50%"
                              innerRadius={60}
                              outerRadius={95}
                              paddingAngle={4}
                              dataKey="value"
                              stroke="none"
                            >
                              {contestsPerPlatform.map((entry, index) => (
                                <Cell
                                  key={entry.name}
                                  fill={PLATFORM_COLORS[entry.platform]?.main || DONUT_COLORS[index % DONUT_COLORS.length]}
                                />
                              ))}
                            </Pie>
                            <Tooltip
                              contentStyle={{
                                background: 'rgba(15, 20, 45, 0.95)',
                                border: '1px solid rgba(124,92,252,0.2)',
                                borderRadius: '10px',
                                color: '#eef2ff',
                                fontSize: '0.82rem',
                              }}
                            />
                          </PieChart>
                        </ResponsiveContainer>
                        <div style={{
                          position: 'absolute',
                          top: '50%',
                          left: '50%',
                          transform: 'translate(-50%, -50%)',
                          textAlign: 'center',
                        }}>
                          <div style={{ fontFamily: "'Outfit', sans-serif", fontSize: '1.6rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                            {totalContests}
                          </div>
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            Total
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '16px', marginTop: '16px', flexWrap: 'wrap', justifyContent: 'center' }}>
                        {contestsPerPlatform.map((d) => {
                          const pc = PLATFORM_COLORS[d.platform] || {};
                          return (
                            <div key={d.name} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem' }}>
                              <span style={{ width: 10, height: 10, borderRadius: '50%', background: pc.main, display: 'inline-block' }} />
                              <span style={{ color: 'var(--text-secondary)' }}>{d.name}</span>
                              <span style={{ fontWeight: 700, color: pc.main }}>{d.value}</span>
                            </div>
                          );
                        })}
                      </div>
                    </Card>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
