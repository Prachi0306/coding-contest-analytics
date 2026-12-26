import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { platformsAPI, statsAPI, syncAPI, resolveAssetUrl } from '../api';
import {
  ActivityIcon,
  Alert,
  AwardIcon,
  Badge,
  BarChartIcon,
  Button,
  CalendarIcon,
  Card,
  ClockIcon,
  CodeIcon,
  EmptyState,
  ErrorBanner,
  LinkIcon,
  PageLoader,
  PlatformBadge,
  RefreshIcon,
  Skeleton,
  TrophyIcon,
  UserIcon,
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

const CHART_TOOLTIP_STYLE = {
  backgroundColor: 'var(--bg-surface-elevated)',
  border: '1px solid var(--border-default)',
  borderRadius: 'var(--radius-md)',
  color: 'var(--text-primary)',
  fontSize: '0.8125rem',
  boxShadow: 'var(--shadow-lg)',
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
    ratedContestsCount,
    bestRank,
    userRank,
    maxRating,
  } = useMemo(
    () => computeDashboardDerivedData(platforms, leaderboard, user),
    [platforms, leaderboard, user]
  );

  if (loading && !hasLoadedData) {
    return (
      <main id="main-content" tabIndex={-1} className="page">
        <div className="container">
          <PageLoader label="Loading dashboard...">
            <div className="dash-skeleton-stack">
              <Skeleton variant="card" height={124} />
              <div className="stats-grid">
                <Skeleton variant="card" />
                <Skeleton variant="card" />
                <Skeleton variant="card" />
              </div>
              <Skeleton variant="card" height={300} />
            </div>
          </PageLoader>
        </div>
      </main>
    );
  }

  if (loadError && !hasLoadedData) {
    return (
      <main id="main-content" tabIndex={-1} className="page">
        <div className="container">
          <ErrorBanner
            title="Could not load your dashboard"
            message={loadError}
            onRetry={() => fetchData({ silent: false })}
            retryLabel="Retry Dashboard Load"
          />
        </div>
      </main>
    );
  }

  const showLatestAttemptNote =
    Boolean(lastSyncAttemptAt) &&
    lastSyncAttemptAt !== lastSyncedAt;

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container">
        <Card className="dash-hero-card">
          <div className="profile-hero">
            <div className="profile-avatar">
              {resolvedAvatarUrl && !avatarLoadError ? (
                <img
                  src={resolvedAvatarUrl}
                  alt={user?.username || 'User avatar'}
                  onError={() => setAvatarLoadError(true)}
                  className="profile-avatar__img"
                />
              ) : (
                <UserIcon size={28} />
              )}
            </div>

            <div className="profile-info">
              <div className="profile-info__top">
                <h1>{user?.username || 'Developer'}</h1>
                {maxRating !== null && (
                  <Badge variant="info">Peak {maxRating.toLocaleString()}</Badge>
                )}
              </div>

              {platforms.length > 0 ? (
                <div className="profile-handles">
                  {platforms.map((p) => (
                    <PlatformBadge
                      key={p.platform}
                      platform={p.platform}
                      label={`@${p.handle}`}
                    />
                  ))}
                </div>
              ) : (
                <p className="profile-subtitle">
                  Connect Codeforces, LeetCode, or CodeChef handles to start syncing ratings.
                </p>
              )}

              {platforms.length > 0 && (
                <div className="profile-sync-meta">
                  <span className="profile-sync-meta__item">
                    <ClockIcon size={13} />
                    <span>
                      Last synced: <strong>{formatSyncTimestamp(lastSyncedAt)}</strong>
                    </span>
                  </span>
                  {showLatestAttemptNote && (
                    <span className="profile-sync-meta__item">
                      Latest attempt: {formatSyncTimestamp(lastSyncAttemptAt)}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="profile-actions">
              {userRank > 0 ? (
                <div className="profile-rank">
                  <div className="rank-label">CF Rank</div>
                  <div className="rank-number">#{userRank}</div>
                </div>
              ) : leaderboardError ? (
                <div className="profile-rank">
                  <div className="rank-label">CF Rank</div>
                  <div className="profile-rank__na">Unavailable</div>
                </div>
              ) : null}

              <div className="profile-actions__buttons">
                <Button
                  as={Link}
                  to="/connect-platforms"
                  variant="outline"
                  size="sm"
                  leftIcon={<LinkIcon size={14} />}
                >
                  Handles
                </Button>
                <Button
                  id="dashboard-sync-btn"
                  variant="primary"
                  size="sm"
                  onClick={handleSync}
                  loading={syncing}
                  disabled={syncing || platforms.length === 0}
                  leftIcon={!syncing ? <RefreshIcon size={14} /> : null}
                >
                  {syncing ? 'Syncing...' : 'Sync Data'}
                </Button>
              </div>
            </div>
          </div>

          <div className="dash-quick-links">
            <Link to="/contests" className="dash-quick-link">
              <TrophyIcon size={14} />
              <span>Contests</span>
            </Link>
            <Link to="/schedule" className="dash-quick-link">
              <CalendarIcon size={14} />
              <span>My Schedule</span>
            </Link>
            <Link to="/upsolve" className="dash-quick-link">
              <CodeIcon size={14} />
              <span>Upsolve Tracker</span>
            </Link>
            <Link to="/leaderboard" className="dash-quick-link">
              <BarChartIcon size={14} />
              <span>Leaderboard</span>
            </Link>
          </div>
        </Card>

        {refreshError && (
          <ErrorBanner
            variant="warning"
            title="Could not refresh latest stats"
            message={`${refreshError} Showing last loaded snapshot.`}
            onRetry={() => fetchData({ silent: true })}
            onDismiss={() => setRefreshError('')}
          />
        )}

        {syncBanner && (
          <Alert
            variant={syncBanner.variant}
            onDismiss={() => setSyncBanner(null)}
          >
            <strong>{syncBanner.title}:</strong> {syncBanner.message}
          </Alert>
        )}

        {refreshingInBackground && !syncBanner && (
          <Alert variant="info">
            Refreshing stale platform stats in the background. Last successful sync:{' '}
            <strong>{formatSyncTimestamp(lastSyncedAt)}</strong>.
          </Alert>
        )}

        {failedPlatforms.length > 0 && (
          <Alert variant="warning">
            <strong>Partial sync warnings:</strong> Latest sync could not update all platforms
            (any cached stats shown below remain from the last successful sync):
            <ul className="dash-warning-list">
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
            icon={<BarChartIcon size={32} />}
            title="No platforms connected"
            description="Connect your Codeforces, LeetCode, or CodeChef handles to start tracking ratings and contest history."
            action={
              <div className="dash-empty-actions">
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
            <div className="dash-kpi-grid">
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
                  <Card key={platform.platform} padding="md" className="dash-kpi-card">
                    <div className="dash-kpi-card__head">
                      <span className="dash-kpi-card__label">
                        <span className={`platform-pill__dot ${platform.platform}`} aria-hidden="true" />
                        <span>{pc.label || platform.platform}</span>
                      </span>
                      <Badge variant={badgeCfg.variant} dot>
                        {badgeCfg.label}
                      </Badge>
                    </div>
                    <div
                      className="dash-kpi-card__value"
                      style={{ color: pc.main || 'var(--text-primary)' }}
                    >
                      {valueDisplay}
                    </div>
                    <div className="dash-kpi-card__foot">
                      <span>@{platform.handle}</span>
                      {platform.maxRating !== null && platform.maxRating !== undefined && (
                        <span>Peak {platform.maxRating.toLocaleString()}</span>
                      )}
                      {platform.stale && <Badge variant="warning">Stale</Badge>}
                    </div>
                  </Card>
                );
              })}

              <Card padding="md" className="dash-kpi-card">
                <div className="dash-kpi-card__head">
                  <span className="dash-kpi-card__label">Highest Rating</span>
                  <AwardIcon size={15} className="dash-kpi-card__icon" />
                </div>
                <div className="dash-kpi-card__value dash-kpi-card__value--positive">
                  {maxRating !== null ? maxRating.toLocaleString() : '—'}
                </div>
                <div className="dash-kpi-card__foot">
                  <span>
                    {bestRank !== null ? `Best rank #${bestRank.toLocaleString()}` : 'Across connected platforms'}
                  </span>
                </div>
              </Card>

              <Card padding="md" className="dash-kpi-card">
                <div className="dash-kpi-card__head">
                  <span className="dash-kpi-card__label">Contests Recorded</span>
                  <ActivityIcon size={15} className="dash-kpi-card__icon" />
                </div>
                <div className="dash-kpi-card__value dash-kpi-card__value--gold">
                  {totalContests.toLocaleString()}
                </div>
                <div className="dash-kpi-card__foot">
                  <span>{ratedContestsCount.toLocaleString()} rated entries</span>
                </div>
              </Card>
            </div>

            {totalContests === 0 ? (
              <EmptyState
                icon={refreshingInBackground ? <ClockIcon size={32} /> : <BarChartIcon size={32} />}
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
                    leftIcon={!syncing ? <RefreshIcon size={14} /> : null}
                  >
                    {syncing ? 'Syncing...' : 'Sync Data'}
                  </Button>
                }
              />
            ) : (
              <>
                {chartData.length > 0 ? (
                  <Card className="dash-chart-card">
                    <div className="card-header dash-chart-header">
                      <div>
                        <h2 className="card-title">Multi-Platform Rating History</h2>
                        <p className="card-subtitle">
                          {chartData.length} rated contest{chartData.length === 1 ? '' : 's'}
                        </p>
                      </div>
                      <div className="graph-toggles" role="group" aria-label="Toggle rating curves">
                        {platforms.some((p) => p.platform === 'codeforces') && (
                          <button
                            type="button"
                            aria-pressed={visibleGraphs.codeforces}
                            className={`graph-toggle codeforces ${visibleGraphs.codeforces ? 'active' : ''}`}
                            onClick={() => toggleGraph('codeforces')}
                          >
                            <span className="platform-pill__dot codeforces" aria-hidden="true" />
                            <span>Codeforces</span>
                          </button>
                        )}
                        {platforms.some((p) => p.platform === 'leetcode') && (
                          <button
                            type="button"
                            aria-pressed={visibleGraphs.leetcode}
                            className={`graph-toggle leetcode ${visibleGraphs.leetcode ? 'active' : ''}`}
                            onClick={() => toggleGraph('leetcode')}
                          >
                            <span className="platform-pill__dot leetcode" aria-hidden="true" />
                            <span>LeetCode</span>
                          </button>
                        )}
                        {platforms.some((p) => p.platform === 'codechef') && (
                          <button
                            type="button"
                            aria-pressed={visibleGraphs.codechef}
                            className={`graph-toggle codechef ${visibleGraphs.codechef ? 'active' : ''}`}
                            onClick={() => toggleGraph('codechef')}
                          >
                            <span className="platform-pill__dot codechef" aria-hidden="true" />
                            <span>CodeChef</span>
                          </button>
                        )}
                      </div>
                    </div>
                    <ResponsiveContainer width="100%" height={330}>
                      <LineChart data={chartData}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
                        <XAxis
                          dataKey="name"
                          tick={{ fill: 'var(--chart-axis)', fontSize: 11 }}
                          interval={Math.max(0, Math.ceil(chartData.length / 8) - 1)}
                          axisLine={{ stroke: 'var(--chart-grid)' }}
                          tickLine={false}
                        />
                        <YAxis
                          tick={{ fill: 'var(--chart-axis)', fontSize: 11 }}
                          domain={['auto', 'auto']}
                          axisLine={{ stroke: 'var(--chart-grid)' }}
                          tickLine={false}
                        />
                        <Tooltip
                          labelFormatter={(_label, payload) => payload?.[0]?.payload?.fullDate || _label}
                          contentStyle={CHART_TOOLTIP_STYLE}
                          labelStyle={{ color: 'var(--text-secondary)', fontWeight: 600, marginBottom: '4px' }}
                          itemStyle={{ color: 'var(--text-primary)' }}
                        />
                        <Legend />
                        {visibleGraphs.codeforces && (
                          <Line
                            type="monotone"
                            dataKey="codeforces"
                            name="Codeforces"
                            stroke="var(--chart-codeforces)"
                            strokeWidth={2.25}
                            dot={
                              ratedCountByPlatform.codeforces <= 1
                                ? { r: 4, fill: 'var(--chart-codeforces)' }
                                : false
                            }
                            connectNulls={false}
                            activeDot={{
                              r: 5,
                              fill: 'var(--chart-codeforces)',
                              stroke: 'var(--bg-surface)',
                              strokeWidth: 2,
                            }}
                          />
                        )}
                        {visibleGraphs.leetcode && (
                          <Line
                            type="monotone"
                            dataKey="leetcode"
                            name="LeetCode"
                            stroke="var(--chart-leetcode)"
                            strokeWidth={2.25}
                            dot={
                              ratedCountByPlatform.leetcode <= 1
                                ? { r: 4, fill: 'var(--chart-leetcode)' }
                                : false
                            }
                            connectNulls={false}
                            activeDot={{
                              r: 5,
                              fill: 'var(--chart-leetcode)',
                              stroke: 'var(--bg-surface)',
                              strokeWidth: 2,
                            }}
                          />
                        )}
                        {visibleGraphs.codechef && (
                          <Line
                            type="monotone"
                            dataKey="codechef"
                            name="CodeChef"
                            stroke="var(--chart-codechef)"
                            strokeWidth={2.25}
                            dot={
                              ratedCountByPlatform.codechef <= 1
                                ? { r: 4, fill: 'var(--chart-codechef)' }
                                : false
                            }
                            connectNulls={false}
                            activeDot={{
                              r: 5,
                              fill: 'var(--chart-codechef)',
                              stroke: 'var(--bg-surface)',
                              strokeWidth: 2,
                            }}
                          />
                        )}
                      </LineChart>
                    </ResponsiveContainer>
                  </Card>
                ) : (
                  <Card className="dash-chart-card">
                    <h2 className="card-title">Multi-Platform Rating History</h2>
                    <p className="card-subtitle">
                      Your recorded contests are currently unrated; rating trends will appear after a rated contest.
                    </p>
                  </Card>
                )}

                <div className="submissions-grid">
                  {recentContests.length > 0 && (
                    <Card padding="none" className="dash-recent-card">
                      <div className="card-header dash-recent-card__header">
                        <div>
                          <h2 className="card-title">Recent Contests</h2>
                          <p className="card-subtitle">Latest {recentContests.length} entries across platforms</p>
                        </div>
                        <Link to="/contests" className="dash-card-link">
                          View all
                        </Link>
                      </div>
                      <div
                        className="table-wrapper dash-recent-table"
                        role="region"
                        aria-label="Recent contests table"
                        tabIndex={0}
                      >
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
                                  <PlatformBadge platform={h.platform} />
                                </td>
                                <td title={h.contestName} className="dash-contest-name-cell">
                                  {h.contestName}
                                </td>
                                <td className="dash-date-cell">
                                  {new Date(h.timestamp).toLocaleDateString('en-US', {
                                    month: 'short',
                                    day: 'numeric',
                                    year: 'numeric',
                                  })}
                                </td>
                                <td className="dash-numeric-cell">
                                  {h.rank !== null && h.rank > 0 ? `#${h.rank.toLocaleString()}` : '—'}
                                </td>
                                <td className="dash-numeric-cell">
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
                    <Card className="dash-breakdown-card">
                      <div className="card-header">
                        <div>
                          <h2 className="card-title">Contests Breakdown</h2>
                          <p className="card-subtitle">Share by connected platform</p>
                        </div>
                      </div>
                      <div className="dash-donut-wrap">
                        <ResponsiveContainer width="100%" height="100%">
                          <PieChart>
                            <Pie
                              data={contestsPerPlatform}
                              cx="50%"
                              cy="50%"
                              innerRadius={60}
                              outerRadius={92}
                              paddingAngle={3}
                              dataKey="value"
                              stroke="none"
                            >
                              {contestsPerPlatform.map((entry, index) => (
                                <Cell
                                  key={entry.name}
                                  fill={PLATFORM_COLORS[entry.platform]?.stroke || DONUT_COLORS[index % DONUT_COLORS.length]}
                                />
                              ))}
                            </Pie>
                            <Tooltip
                              contentStyle={CHART_TOOLTIP_STYLE}
                              itemStyle={{ color: 'var(--text-primary)' }}
                            />
                          </PieChart>
                        </ResponsiveContainer>
                        <div className="dash-donut-center">
                          <div className="dash-donut-center__value">{totalContests}</div>
                          <div className="dash-donut-center__label">Total</div>
                        </div>
                      </div>
                      <div className="dash-breakdown-legend">
                        {contestsPerPlatform.map((d) => {
                          const pc = PLATFORM_COLORS[d.platform] || {};
                          return (
                            <div key={d.name} className="dash-breakdown-item">
                              <span className="dash-breakdown-item__label">
                                <span className={`platform-pill__dot ${d.platform}`} aria-hidden="true" />
                                <span>{d.name}</span>
                              </span>
                              <span
                                className="dash-breakdown-item__value"
                                style={{ color: pc.main || 'var(--text-primary)' }}
                              >
                                {d.value}
                              </span>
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
    </main>
  );
}
