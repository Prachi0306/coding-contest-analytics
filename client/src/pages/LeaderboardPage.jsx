import { useState, useEffect, useCallback, useRef } from 'react';
import { statsAPI } from '../api';
import {
  Button,
  Card,
  CustomDropdown,
  EmptyState,
  ErrorBanner,
  PageLoader,
  PlatformBadge,
} from '../components/ui';
import {
  LEADERBOARD_PLATFORMS,
  LEADERBOARD_SORT_OPTIONS,
  formatLeaderboardResponse,
  formatRatingDelta,
  formatRatingValue,
  getRankBadgeClass,
  getUserInitials,
  resolveDisplayRank,
} from '../utils/leaderboardUtils';

const PAGE_LIMIT = 20;

export default function LeaderboardPage() {
  const [leaderboard, setLeaderboard] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: PAGE_LIMIT,
    total: 0,
    totalPages: 1,
    hasPrevPage: false,
    hasNextPage: false,
  });
  const [loading, setLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [error, setError] = useState('');
  const [platform, setPlatform] = useState('codeforces');
  const [sortBy, setSortBy] = useState('rating');
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const loadedPlatformRef = useRef('');
  const latestQueryRef = useRef({
    platform: 'codeforces',
    page: 1,
    sortBy: 'rating',
    appliedSearch: '',
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  latestQueryRef.current = {
    platform,
    page,
    sortBy,
    appliedSearch,
  };

  const fetchLeaderboard = useCallback(async ({ plat, pageNum, sortField, searchTerm }) => {
    const reqSeq = ++requestSeqRef.current;
    setLoading(true);
    setError('');

    try {
      const params = {
        platform: plat,
        page: pageNum,
        limit: PAGE_LIMIT,
        sortBy: sortField,
      };
      if (searchTerm) {
        params.search = searchTerm;
      }

      const res = await statsAPI.getLeaderboard(params);
      if (!mountedRef.current || reqSeq !== requestSeqRef.current) {
        return;
      }

      const formatted = formatLeaderboardResponse(res?.data, pageNum, PAGE_LIMIT);
      loadedPlatformRef.current = plat;
      setLeaderboard(formatted.entries);
      setPagination(formatted.pagination);
      setHasLoadedOnce(true);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== requestSeqRef.current) {
        return;
      }
      setError(err?.message || 'Failed to load leaderboard.');
    } finally {
      if (mountedRef.current && reqSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    fetchLeaderboard({
      plat: platform,
      pageNum: page,
      sortField: sortBy,
      searchTerm: appliedSearch,
    });
  }, [platform, page, sortBy, appliedSearch, fetchLeaderboard]);

  const handlePlatformChange = (nextPlatform) => {
    if (nextPlatform === platform) return;
    // Clear prior platform rows immediately so stale ratings from another scale never render under the new pill
    loadedPlatformRef.current = '';
    setLeaderboard([]);
    setHasLoadedOnce(false);
    setPlatform(nextPlatform);
    setPage(1);
    setSearchInput('');
    setAppliedSearch('');
  };

  const handleSortChange = (nextSort) => {
    if (!nextSort || nextSort === sortBy) return;
    setSortBy(nextSort);
    setPage(1);
  };

  const handleSearch = (e) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (trimmed !== appliedSearch || page !== 1) {
      setAppliedSearch(trimmed);
      setPage(1);
      return;
    }
    fetchLeaderboard({
      plat: platform,
      pageNum: 1,
      sortField: sortBy,
      searchTerm: trimmed,
    });
  };

  const handleClearSearch = () => {
    setSearchInput('');
    if (appliedSearch !== '' || page !== 1) {
      setAppliedSearch('');
      setPage(1);
    }
  };

  const handleRetry = () => {
    const q = latestQueryRef.current;
    fetchLeaderboard({
      plat: q.platform,
      pageNum: q.page,
      sortField: q.sortBy,
      searchTerm: q.appliedSearch,
    });
  };

  const currentPlatform = LEADERBOARD_PLATFORMS[platform] || LEADERBOARD_PLATFORMS.codeforces;
  const isShowingCurrentPlatform = loadedPlatformRef.current === platform;
  const visibleEntries = isShowingCurrentPlatform ? leaderboard : [];
  const startRankIndex = (pagination.page - 1) * pagination.limit;

  return (
    <div className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="section-title">Leaderboard</h1>
            <p className="section-subtitle">
              Top rated competitive programmers on {currentPlatform.label}
            </p>
          </div>

          <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '0.82rem',
                color: 'var(--text-muted)',
              }}
            >
              <span id="leaderboard-sort-label">Sort by:</span>
              <CustomDropdown
                id="leaderboard-sort-select"
                aria-labelledby="leaderboard-sort-label"
                value={sortBy}
                onChange={handleSortChange}
                options={LEADERBOARD_SORT_OPTIONS}
                minWidth="130px"
              />
            </div>
          </div>
        </div>

        <div
          style={{
            marginBottom: 'var(--space-xl)',
            display: 'flex',
            flexWrap: 'wrap',
            gap: '12px',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div className="platform-filters" role="group" aria-label="Filter leaderboard by platform">
            {Object.entries(LEADERBOARD_PLATFORMS).map(([key, cfg]) => (
              <button
                type="button"
                key={key}
                aria-pressed={platform === key}
                className={`platform-pill ${key} ${platform === key ? 'active' : ''}`}
                onClick={() => handlePlatformChange(key)}
              >
                <span className={`platform-pill__dot ${key}`} aria-hidden="true" />
                {cfg.label}
              </button>
            ))}
          </div>

          <form
            onSubmit={handleSearch}
            className="search-box"
            style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}
          >
            <input
              id="leaderboard-search"
              type="text"
              aria-label="Search leaderboard by username or handle"
              placeholder="Search username or handle..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              maxLength={64}
              style={{ minWidth: '210px' }}
            />
            <Button type="submit" variant="primary" size="sm">
              Search
            </Button>
            {(searchInput || appliedSearch) && (
              <Button type="button" variant="secondary" size="sm" onClick={handleClearSearch}>
                Clear
              </Button>
            )}
          </form>
        </div>

        <ErrorBanner message={error} onRetry={handleRetry} retrying={loading} />

        {loading && !hasLoadedOnce ? (
          <PageLoader label="Loading leaderboard..." />
        ) : (error && (!hasLoadedOnce || !isShowingCurrentPlatform)) ? null : visibleEntries.length === 0 ? (
          loading ? (
            <PageLoader label="Updating leaderboard..." />
          ) : pagination.total > 0 && page > pagination.totalPages ? (
            <EmptyState
              icon="📄"
              title="Page out of range"
              description={`Showing page ${page} of ${pagination.totalPages}.`}
              action={
                <Button type="button" variant="primary" size="sm" onClick={() => setPage(1)}>
                  Go to Page 1
                </Button>
              }
            />
          ) : appliedSearch ? (
            <EmptyState
              icon="🔍"
              title="No matching users found"
              description={`No ranked ${currentPlatform.label} users matched "${appliedSearch}".`}
              action={
                <Button type="button" variant="secondary" size="sm" onClick={handleClearSearch}>
                  Clear Search
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon="🏅"
              title={`No ${currentPlatform.label} leaderboard data yet`}
              description="Users need to connect a handle and sync their contest ratings to appear here."
            />
          )
        ) : (
          <>
            <Card padding="none" style={{ overflow: 'hidden' }}>
              <div className="table-wrapper" style={{ border: 'none', borderRadius: 'var(--radius-lg)' }}>
                <table>
                  <thead>
                    <tr>
                      <th style={{ width: '72px' }}>Rank</th>
                      <th>User</th>
                      <th>Latest Change</th>
                      <th>Contests</th>
                      <th>Peak Rating</th>
                      <th>Rating</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleEntries.map((u, i) => {
                      const rank = resolveDisplayRank(u, startRankIndex + i + 1);
                      const rankType = getRankBadgeClass(rank);
                      const deltaInfo = formatRatingDelta(u.latestRatingChange);
                      const deltaColor =
                        deltaInfo.tone === 'positive'
                          ? 'var(--accent-green)'
                          : deltaInfo.tone === 'negative'
                            ? 'var(--accent-red)'
                            : 'var(--text-muted)';

                      return (
                        <tr key={String(u.userId)}>
                          <td>
                            <span className={`leaderboard-rank ${rankType}`}>
                              {rank}
                            </span>
                          </td>
                          <td>
                            <div className="leaderboard-user">
                              <div
                                className="leaderboard-user__avatar"
                                style={{
                                  background:
                                    rankType === 'gold'
                                      ? 'rgba(240,178,50,0.15)'
                                      : rankType === 'silver'
                                        ? 'rgba(160,174,192,0.12)'
                                        : rankType === 'bronze'
                                          ? 'rgba(205,127,50,0.12)'
                                          : 'var(--bg-card)',
                                  borderColor:
                                    rankType === 'gold'
                                      ? 'rgba(240,178,50,0.3)'
                                      : rankType === 'silver'
                                        ? 'rgba(160,174,192,0.2)'
                                        : rankType === 'bronze'
                                          ? 'rgba(205,127,50,0.2)'
                                          : 'var(--border-color)',
                                }}
                              >
                                {getUserInitials(u.username)}
                              </div>
                              <div>
                                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: '0.9rem' }}>
                                  {u.username}
                                </div>
                                {u.handle && (
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                    <PlatformBadge
                                      platform={platform}
                                      showDot={false}
                                      label={`${currentPlatform.icon} ${u.handle}`}
                                      style={{ padding: '2px 8px', fontSize: '0.68rem' }}
                                    />
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td>
                            <span style={{ color: deltaColor, fontWeight: 600 }}>
                              {deltaInfo.text}
                            </span>
                          </td>
                          <td style={{ fontWeight: 500 }}>
                            {formatRatingValue(u.totalContests)}
                          </td>
                          <td style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                            {formatRatingValue(u.maxRating)}
                          </td>
                          <td>
                            <span className={`rating-value ${platform}`} style={{ fontSize: '1.05rem' }}>
                              {formatRatingValue(u.latestRating)}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>

            {pagination.totalPages > 1 && (
              <div className="pagination" aria-label="Leaderboard pagination">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pagination.page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  ← Prev
                </Button>

                <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                  {Array.from({ length: Math.min(pagination.totalPages, 5) }, (_, i) => {
                    const totalPages = pagination.totalPages;
                    let pageNum;
                    if (totalPages <= 5) {
                      pageNum = i + 1;
                    } else if (pagination.page <= 3) {
                      pageNum = i + 1;
                    } else if (pagination.page >= totalPages - 2) {
                      pageNum = totalPages - 4 + i;
                    } else {
                      pageNum = pagination.page - 2 + i;
                    }
                    const isCurrent = pageNum === pagination.page;
                    return (
                      <Button
                        key={pageNum}
                        variant={isCurrent ? 'primary' : 'outline'}
                        size="sm"
                        disabled={loading}
                        aria-current={isCurrent ? 'page' : undefined}
                        onClick={() => setPage(pageNum)}
                        style={{ minWidth: '36px' }}
                      >
                        {pageNum}
                      </Button>
                    );
                  })}
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pagination.page >= pagination.totalPages || loading}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next →
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
