import { useState, useEffect, useCallback, useRef } from 'react';
import { statsAPI } from '../api';
import {
  Badge,
  BarChartIcon,
  Button,
  Card,
  CustomDropdown,
  EmptyState,
  ErrorBanner,
  PageLoader,
  PlatformBadge,
  SearchIcon,
  TrophyIcon,
} from '../components/ui';
import {
  LEADERBOARD_PLATFORMS,
  LEADERBOARD_SORT_OPTIONS,
  formatLeaderboardResponse,
  formatRatingDelta,
  formatRatingValue,
  getRankBadgeClass,
  getStoredActiveUserId,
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
  const activeSortOption =
    LEADERBOARD_SORT_OPTIONS.find((opt) => opt.value === sortBy) || LEADERBOARD_SORT_OPTIONS[0];
  const isShowingCurrentPlatform = loadedPlatformRef.current === platform;
  const visibleEntries = isShowingCurrentPlatform ? leaderboard : [];
  const startRankIndex = (pagination.page - 1) * pagination.limit;
  const currentUserId = getStoredActiveUserId();
  const currentUserRow = currentUserId
    ? visibleEntries.find((u) => String(u.userId) === currentUserId)
    : null;

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="page-heading">Leaderboard</h1>
            <p className="section-subtitle">
              Ranked competitive programmers on {currentPlatform.label} by {activeSortOption.label.toLowerCase()}.
            </p>
          </div>

          <div className="leaderboard-sort-control">
            <span id="leaderboard-sort-label" className="leaderboard-sort-control__label">
              Sort by
            </span>
            <CustomDropdown
              id="leaderboard-sort-select"
              aria-labelledby="leaderboard-sort-label"
              value={sortBy}
              onChange={handleSortChange}
              options={LEADERBOARD_SORT_OPTIONS}
              minWidth="140px"
            />
          </div>
        </div>

        {hasLoadedOnce && isShowingCurrentPlatform && (
          <div className="summary-strip" aria-label="Leaderboard summary">
            <div className="summary-strip__item">
              <span className="summary-strip__label">Platform</span>
              <span className="summary-strip__value">{currentPlatform.label}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Ranked Users</span>
              <span className="summary-strip__value">{(pagination.total || 0).toLocaleString()}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Page</span>
              <span className="summary-strip__value">
                {pagination.page} / {pagination.totalPages}
              </span>
            </div>
            {currentUserRow && (
              <div className="summary-strip__item summary-strip__item--highlight">
                <span className="summary-strip__label">Your Rank</span>
                <span className="summary-strip__value">
                  #{resolveDisplayRank(currentUserRow, 1)}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="leaderboard-toolbar">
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
                <span>{cfg.label}</span>
              </button>
            ))}
          </div>

          <form
            onSubmit={handleSearch}
            className="search-box leaderboard-search-form"
          >
            <div className="search-input-wrap">
              <SearchIcon size={15} className="search-input-wrap__icon" />
              <input
                id="leaderboard-search"
                type="text"
                aria-label="Search leaderboard by username or handle"
                placeholder="Search username or handle..."
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                maxLength={64}
              />
            </div>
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
              icon={<BarChartIcon size={28} />}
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
              icon={<SearchIcon size={28} />}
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
              icon={<TrophyIcon size={28} />}
              title={`No ${currentPlatform.label} leaderboard data yet`}
              description="Users need to connect a handle and sync their contest ratings to appear here."
            />
          )
        ) : (
          <>
            <Card padding="none" className="table-card">
              <div
                className="table-wrapper table-wrapper--flush"
                role="region"
                aria-label="Leaderboard rankings table"
                tabIndex={0}
              >
                <table>
                  <thead>
                    <tr>
                      <th className="leaderboard-col-rank">Rank</th>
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
                      const isCurrentUser = Boolean(currentUserId && String(u.userId) === currentUserId);
                      const deltaInfo = formatRatingDelta(u.latestRatingChange);
                      const deltaClass =
                        deltaInfo.tone === 'positive'
                          ? 'leaderboard-delta--positive'
                          : deltaInfo.tone === 'negative'
                            ? 'leaderboard-delta--negative'
                            : 'leaderboard-delta--muted';

                      return (
                        <tr
                          key={String(u.userId)}
                          className={isCurrentUser ? 'leaderboard-row--current' : undefined}
                        >
                          <td>
                            <span className={`leaderboard-rank ${rankType}`}>
                              {rank}
                            </span>
                          </td>
                          <td>
                            <div className="leaderboard-user">
                              <div
                                className={`leaderboard-user__avatar ${
                                  rankType ? `leaderboard-user__avatar--${rankType}` : ''
                                } ${isCurrentUser ? 'leaderboard-user__avatar--current' : ''}`.trim()}
                              >
                                {getUserInitials(u.username)}
                              </div>
                              <div className="leaderboard-user__meta">
                                <div className="leaderboard-user__name-row">
                                  <span className="leaderboard-user__name">{u.username}</span>
                                  {isCurrentUser && <Badge variant="info">You</Badge>}
                                </div>
                                {u.handle && (
                                  <div className="leaderboard-user__handle">
                                    <PlatformBadge
                                      platform={platform}
                                      label={u.handle}
                                      className="leaderboard-handle-badge"
                                    />
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="leaderboard-numeric-cell">
                            <span className={`leaderboard-delta ${deltaClass}`}>
                              {deltaInfo.text}
                            </span>
                          </td>
                          <td className="leaderboard-numeric-cell">
                            {formatRatingValue(u.totalContests)}
                          </td>
                          <td className="leaderboard-numeric-cell leaderboard-muted-cell">
                            {formatRatingValue(u.maxRating)}
                          </td>
                          <td className="leaderboard-numeric-cell">
                            <span className={`rating-value rating-value--lg ${platform}`}>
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

                <div className="pagination__pages">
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
                        className="pagination__page-btn"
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
    </main>
  );
}
