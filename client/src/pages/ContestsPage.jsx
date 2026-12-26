import { useState, useEffect, useCallback, useRef } from 'react';
import { contestAPI, scheduleAPI, syncAPI } from '../api';
import useAuthStore from '../store/authStore';
import CalendarButtons from '../components/CalendarButtons';
import {
  Badge,
  Button,
  CalendarIcon,
  Card,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CustomDropdown,
  EmptyState,
  ErrorBanner,
  ExternalLinkIcon,
  PageLoader,
  PlatformBadge,
  RefreshIcon,
  SearchIcon,
  Skeleton,
  StarIcon,
  TagIcon,
  TrophyIcon,
  useToast,
} from '../components/ui';
import {
  PLATFORM_CONFIG,
  formatContestDate,
  formatContestDateTime,
  formatContestDuration,
  formatContestSyncError,
  formatLastSyncedAt,
  getContestCountdown,
  getContestTimeRemaining,
  getContestTypeOptions,
  interpretContestSyncResult,
  isValidContestTypeForPlatform,
  parseValidDate,
  resolveContestUrl,
} from '../utils/contestUtils';

function OngoingCard({ contest, isAuthenticated, isBookmarkPending, onToggleBookmark }) {
  const [timeLeft, setTimeLeft] = useState(() =>
    getContestTimeRemaining(contest.startTime, contest.duration)
  );
  const cfg = PLATFORM_CONFIG[contest.platform] || PLATFORM_CONFIG.codeforces;
  const isBookmarked = Boolean(contest.isBookmarked);
  const contestUrl = resolveContestUrl(contest);

  useEffect(() => {
    const tick = () => setTimeLeft(getContestTimeRemaining(contest.startTime, contest.duration));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [contest.startTime, contest.duration]);

  return (
    <article className="contest-live-card">
      <div className="contest-live-card__content">
        <div className="contest-live-card__header">
          <span className="contest-live-badge">
            <span className="contest-live-badge__dot" aria-hidden="true" />
            LIVE
          </span>
          <PlatformBadge platform={contest.platform} label={cfg.label} />
          {isAuthenticated && (
            <Button
              variant="ghost"
              size="sm"
              loading={isBookmarkPending}
              disabled={isBookmarkPending}
              onClick={() => onToggleBookmark(contest)}
              className={`contest-bookmark-btn ${isBookmarked ? 'contest-bookmark-btn--active' : ''}`.trim()}
              leftIcon={<StarIcon size={14} filled={isBookmarked} />}
              title={isBookmarked ? 'Remove from My Schedule' : 'Add to My Schedule'}
              aria-label={isBookmarked ? 'Remove contest from My Schedule' : 'Add contest to My Schedule'}
              aria-pressed={isBookmarked}
            >
              {isBookmarked ? 'Saved' : 'Save'}
            </Button>
          )}
        </div>

        <h3 className="contest-live-card__title">
          {contestUrl ? (
            <a
              href={contestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="contest-card-link"
            >
              <span>{contest.name}</span>
              <ExternalLinkIcon size={14} className="contest-card-link__icon" />
            </a>
          ) : (
            contest.name
          )}
        </h3>

        <div className="contest-live-card__meta">
          <div className="contest-live-card__meta-item">
            <ClockIcon size={14} className="contest-meta-icon" />
            <span>{formatContestDuration(contest)}</span>
          </div>
          <div className="contest-live-card__meta-item">
            <CalendarIcon size={14} className="contest-meta-icon" />
            <span>{formatContestDateTime(contest.startTime)}</span>
          </div>
          {contest.type && (
            <div className="contest-live-card__meta-item">
              <TagIcon size={14} className="contest-meta-icon" />
              <span>{contest.type}</span>
            </div>
          )}
        </div>

        <div className="contest-live-card__countdown">
          <span className="contest-countdown contest-countdown--live">{timeLeft}</span>
        </div>
      </div>
    </article>
  );
}

function UpcomingCard({ contest, isFirst, isAuthenticated, isBookmarkPending, onToggleBookmark }) {
  const [countdown, setCountdown] = useState(() => getContestCountdown(contest.startTime));
  const cfg = PLATFORM_CONFIG[contest.platform] || PLATFORM_CONFIG.codeforces;
  const isBookmarked = Boolean(contest.isBookmarked);
  const contestUrl = resolveContestUrl(contest);

  useEffect(() => {
    let timerId = null;

    const scheduleNextTick = () => {
      setCountdown(getContestCountdown(contest.startTime));
      const startDate = parseValidDate(contest.startTime);
      if (!startDate) return;

      const diff = startDate.getTime() - Date.now();
      if (diff <= 0) return;

      const delay = diff <= 60000
        ? 1000
        : Math.min(60000, Math.max(1000, diff - 60000));
      timerId = setTimeout(scheduleNextTick, delay);
    };

    scheduleNextTick();
    return () => {
      if (timerId) clearTimeout(timerId);
    };
  }, [contest.startTime]);

  return (
    <article className={`contest-upcoming-card ${isFirst ? 'contest-upcoming-card--next' : ''}`}>
      <div className="contest-upcoming-card__content">
        <div className="contest-upcoming-card__header">
          <div className="contest-upcoming-card__badges">
            <PlatformBadge platform={contest.platform} label={cfg.label} />
            {isFirst && <span className="contest-next-badge">NEXT UP</span>}
            {contest.type && <Badge variant="secondary">{contest.type}</Badge>}
          </div>
          {isAuthenticated && (
            <Button
              variant="ghost"
              size="sm"
              loading={isBookmarkPending}
              disabled={isBookmarkPending}
              onClick={() => onToggleBookmark(contest)}
              className={`contest-bookmark-btn ${isBookmarked ? 'contest-bookmark-btn--active' : ''}`.trim()}
              leftIcon={<StarIcon size={14} filled={isBookmarked} />}
              title={isBookmarked ? 'Remove from My Schedule' : 'Add to My Schedule'}
              aria-label={isBookmarked ? 'Remove contest from My Schedule' : 'Add contest to My Schedule'}
              aria-pressed={isBookmarked}
            >
              {isBookmarked ? 'Saved' : 'Save'}
            </Button>
          )}
        </div>

        <h3 className="contest-upcoming-card__title">
          {contestUrl ? (
            <a
              href={contestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="contest-card-link"
            >
              <span>{contest.name}</span>
              <ExternalLinkIcon size={14} className="contest-card-link__icon" />
            </a>
          ) : (
            contest.name
          )}
        </h3>

        <div className="contest-upcoming-card__details">
          <div className="contest-upcoming-card__detail">
            <CalendarIcon size={14} className="contest-meta-icon" />
            <span>{formatContestDateTime(contest.startTime)}</span>
          </div>
          <div className="contest-upcoming-card__detail">
            <ClockIcon size={14} className="contest-meta-icon" />
            <span>{formatContestDuration(contest)}</span>
          </div>
        </div>

        <div className="contest-upcoming-card__countdown">
          <span className="contest-countdown">{countdown}</span>
        </div>
        <CalendarButtons contest={{ ...contest, platform: contest.platform }} />
      </div>
    </article>
  );
}

export default function ContestsPage() {
  const user = useAuthStore((state) => state.user);
  const userKey = user?.id || user?._id || '';
  const toast = useToast();

  const [ongoing, setOngoing] = useState([]);
  const [upcoming, setUpcoming] = useState([]);
  const [past, setPast] = useState([]);
  const [pastPagination, setPastPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [lastSyncedAt, setLastSyncedAt] = useState(null);

  const [loading, setLoading] = useState(true);
  const [pastLoading, setPastLoading] = useState(false);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [pendingBookmarkIds, setPendingBookmarkIds] = useState(() => new Set());

  const [platform, setPlatform] = useState('all');
  const [contestType, setContestType] = useState('');
  const [pastPage, setPastPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [showPast, setShowPast] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const prevQueryRef = useRef({ platform: 'all', contestType: '', appliedSearch: '', userKey: '' });
  const latestQueryRef = useRef({
    platform: 'all',
    pastPage: 1,
    appliedSearch: '',
    contestType: '',
  });
  const syncingRef = useRef(false);
  const bookmarkInFlightRef = useRef(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchContests = useCallback(
    async ({ plat, page, searchTerm, cType, isPastOnly = false }) => {
      const reqSeq = ++requestSeqRef.current;

      if (!hasLoadedOnceRef.current || !isPastOnly) {
        setLoading(true);
      } else {
        setPastLoading(true);
      }
      setError('');

      try {
        const params = { platform: plat, pastPage: page, pastLimit: 20 };
        if (searchTerm) params.search = searchTerm;
        if (cType) params.type = cType;

        const res = await contestAPI.getCategorizedContests(params);
        if (!mountedRef.current || reqSeq !== requestSeqRef.current) {
          return;
        }

        const data = res?.data || {};
        setOngoing(data.ongoing || []);
        setUpcoming(data.upcoming || []);
        setPast(data.past?.contests || []);
        setPastPagination(data.past?.pagination || { page: 1, totalPages: 1, total: 0 });
        setLastSyncedAt(data.lastSyncedAt || null);
        hasLoadedOnceRef.current = true;
        setHasLoadedOnce(true);
      } catch (err) {
        if (!mountedRef.current || reqSeq !== requestSeqRef.current) {
          return;
        }
        setError(err?.message || 'Failed to load contests.');
      } finally {
        if (mountedRef.current && reqSeq === requestSeqRef.current) {
          setLoading(false);
          setPastLoading(false);
        }
      }
    },
    []
  );

  latestQueryRef.current = {
    platform,
    pastPage,
    appliedSearch,
    contestType,
  };

  useEffect(() => {
    const prev = prevQueryRef.current;
    const isPastOnly =
      hasLoadedOnceRef.current &&
      prev.platform === platform &&
      prev.userKey === userKey;

    prevQueryRef.current = { platform, contestType, appliedSearch, userKey };

    fetchContests({
      plat: platform,
      page: pastPage,
      searchTerm: appliedSearch,
      cType: contestType,
      isPastOnly,
    });
  }, [platform, pastPage, appliedSearch, contestType, userKey, fetchContests]);

  const handlePlatformChange = (nextPlatform) => {
    if (nextPlatform === platform) return;
    setPlatform(nextPlatform);
    setPastPage(1);
    setSearchInput('');
    setAppliedSearch('');
    setContestType('');
  };

  const handleTypeChange = (nextType) => {
    const resolvedType = isValidContestTypeForPlatform(platform, nextType) ? nextType : '';
    if (resolvedType === contestType) return;
    setContestType(resolvedType);
    setPastPage(1);
  };

  const handleSearch = (e) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (trimmed !== appliedSearch || pastPage !== 1) {
      setAppliedSearch(trimmed);
      setPastPage(1);
      return;
    }
    fetchContests({
      plat: platform,
      page: 1,
      searchTerm: trimmed,
      cType: contestType,
      isPastOnly: hasLoadedOnceRef.current,
    });
  };

  const handleClear = () => {
    setSearchInput('');
    if (appliedSearch !== '' || contestType !== '' || pastPage !== 1) {
      setAppliedSearch('');
      setContestType('');
      setPastPage(1);
    }
  };

  const handleToggleBookmark = async (contest) => {
    if (!user || !contest?._id) return;
    const contestId = contest._id;
    if (bookmarkInFlightRef.current.has(contestId)) return;

    bookmarkInFlightRef.current.add(contestId);
    setPendingBookmarkIds((prev) => {
      const next = new Set(prev);
      next.add(contestId);
      return next;
    });

    const currentlyBookmarked = Boolean(contest.isBookmarked);
    try {
      if (currentlyBookmarked) {
        await scheduleAPI.removeBookmark(contestId);
      } else {
        await scheduleAPI.addBookmark(contestId);
      }
      if (!mountedRef.current) return;

      const nextFlag = !currentlyBookmarked;
      const patchList = (list) =>
        list.map((item) => (item._id === contestId ? { ...item, isBookmarked: nextFlag } : item));
      setOngoing((prev) => patchList(prev));
      setUpcoming((prev) => patchList(prev));
      setPast((prev) => patchList(prev));
      toast.success(nextFlag ? 'Added to your schedule!' : 'Removed from your schedule.');
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err?.message || 'Failed to update schedule bookmark.');
    } finally {
      bookmarkInFlightRef.current.delete(contestId);
      if (mountedRef.current) {
        setPendingBookmarkIds((prev) => {
          if (!prev.has(contestId)) return prev;
          const next = new Set(prev);
          next.delete(contestId);
          return next;
        });
      }
    }
  };

  const handleManualSync = async () => {
    if (!user || syncingRef.current || syncing) return;
    syncingRef.current = true;
    setSyncing(true);

    try {
      const res = await syncAPI.syncContests();
      if (!mountedRef.current) return;

      const outcome = interpretContestSyncResult(res?.data);
      if (outcome.variant === 'success') toast.success(outcome.message);
      else if (outcome.variant === 'warning') toast.warning(outcome.message);
      else if (outcome.variant === 'error') toast.error(outcome.message);
      else toast.info(outcome.message);

      if (outcome.shouldRefresh) {
        const activeQuery = latestQueryRef.current;
        await fetchContests({
          plat: activeQuery.platform,
          page: activeQuery.pastPage,
          searchTerm: activeQuery.appliedSearch,
          cType: activeQuery.contestType,
          isPastOnly: false,
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const errOutcome = formatContestSyncError(err);
      if (errOutcome.variant === 'warning') toast.warning(errOutcome.message);
      else toast.error(errOutcome.message);
    } finally {
      syncingRef.current = false;
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  };

  const currentPlatform = PLATFORM_CONFIG[platform] || PLATFORM_CONFIG.all;
  const typeOptions = getContestTypeOptions(platform);

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container">
        <div className="contests-header">
          <div>
            <h1 className="page-heading">Contests</h1>
            <p className="subtitle">
              Track ongoing, upcoming, and past competitive programming rounds across platforms.
            </p>
          </div>

          <div className="contests-header__actions">
            {hasLoadedOnce && (
              <span className="contests-sync-stamp">
                <ClockIcon size={13} />
                <span>Synced {formatLastSyncedAt(lastSyncedAt)}</span>
              </span>
            )}
            {user && (
              <Button
                id="contests-sync-btn"
                variant="secondary"
                size="sm"
                loading={syncing}
                disabled={syncing}
                onClick={handleManualSync}
                leftIcon={!syncing ? <RefreshIcon size={14} /> : null}
              >
                {syncing ? 'Syncing Contests...' : 'Sync Contests'}
              </Button>
            )}
          </div>
        </div>

        {hasLoadedOnce && (
          <div className="summary-strip" aria-label="Contest summary">
            <div className="summary-strip__item">
              <span className="summary-strip__label">Live Now</span>
              <span className="summary-strip__value summary-strip__value--live">{ongoing.length}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Upcoming</span>
              <span className="summary-strip__value">{upcoming.length}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Past Archive</span>
              <span className="summary-strip__value">{(pastPagination.total || 0).toLocaleString()}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Scope</span>
              <span className="summary-strip__value">{currentPlatform.label}</span>
            </div>
          </div>
        )}

        <div className="contests-toolbar">
          <div className="platform-filters" role="group" aria-label="Filter contests by platform">
            {Object.entries(PLATFORM_CONFIG).map(([key, cfg]) => (
              <button
                key={key}
                type="button"
                aria-pressed={platform === key}
                className={`platform-pill ${key} ${platform === key ? 'active' : ''}`}
                onClick={() => handlePlatformChange(key)}
              >
                {key !== 'all' && <span className={`platform-pill__dot ${key}`} aria-hidden="true" />}
                <span>{cfg.label}</span>
              </button>
            ))}
          </div>
        </div>

        <ErrorBanner
          message={error}
          onRetry={() =>
            fetchContests({
              plat: platform,
              page: pastPage,
              searchTerm: appliedSearch,
              cType: contestType,
              isPastOnly: false,
            })
          }
          retrying={loading || pastLoading}
        />

        {loading && !pastLoading ? (
          <PageLoader label="Loading contests..." />
        ) : (error && !hasLoadedOnce) ? null : (
          <>
            {ongoing.length > 0 && (
              <section className="contest-section" id="ongoing-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--live" aria-hidden="true">
                    <span className="contest-live-badge__dot" />
                  </div>
                  <div>
                    <h2 className="contest-section-title">Ongoing Contests</h2>
                    <p className="contest-section-subtitle">
                      {ongoing.length} contest{ongoing.length > 1 ? 's' : ''} currently in progress
                    </p>
                  </div>
                </div>
                <div className="contest-live-grid">
                  {ongoing.map((c) => (
                    <OngoingCard
                      key={c._id}
                      contest={c}
                      isAuthenticated={Boolean(user)}
                      isBookmarkPending={pendingBookmarkIds.has(c._id)}
                      onToggleBookmark={handleToggleBookmark}
                    />
                  ))}
                </div>
              </section>
            )}

            {upcoming.length > 0 ? (
              <section className="contest-section" id="upcoming-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--upcoming" aria-hidden="true">
                    <CalendarIcon size={18} />
                  </div>
                  <div>
                    <h2 className="contest-section-title">Upcoming Contests</h2>
                    <p className="contest-section-subtitle">
                      {upcoming.length} contest{upcoming.length > 1 ? 's' : ''} scheduled
                    </p>
                  </div>
                </div>
                <div className="contest-upcoming-grid">
                  {upcoming.map((c, i) => (
                    <UpcomingCard
                      key={c._id}
                      contest={c}
                      isFirst={i === 0}
                      isAuthenticated={Boolean(user)}
                      isBookmarkPending={pendingBookmarkIds.has(c._id)}
                      onToggleBookmark={handleToggleBookmark}
                    />
                  ))}
                </div>
              </section>
            ) : (
              !ongoing.length && (
                <section className="contest-section">
                  <div className="contest-section-header">
                    <div className="contest-section-header__icon contest-section-header__icon--upcoming" aria-hidden="true">
                      <CalendarIcon size={18} />
                    </div>
                    <div>
                      <h2 className="contest-section-title">Upcoming Contests</h2>
                      <p className="contest-section-subtitle">No upcoming {currentPlatform.label} contests found</p>
                    </div>
                  </div>
                  <EmptyState
                    compact
                    icon={<CalendarIcon size={28} />}
                    description="No upcoming contests scheduled. Check back later!"
                  />
                </section>
              )
            )}

            <section className="contest-section" id="past-contests">
              <div className="contest-past-toggle-wrapper">
                <button
                  type="button"
                  aria-expanded={showPast}
                  aria-controls="past-contests-panel"
                  className={`contest-past-toggle ${showPast ? 'contest-past-toggle--open' : ''}`}
                  onClick={() => setShowPast((prev) => !prev)}
                >
                  <div className="contest-past-toggle__left">
                    <span className="contest-section-header__icon contest-section-header__icon--past" aria-hidden="true">
                      <TrophyIcon size={18} />
                    </span>
                    <div>
                      <span className="contest-past-toggle__title">Past Contests</span>
                      <span className="contest-past-toggle__count">
                        {(pastPagination.total || 0).toLocaleString()} {currentPlatform.label} contests
                      </span>
                    </div>
                  </div>
                  <span
                    className={`contest-past-toggle__arrow ${showPast ? 'contest-past-toggle__arrow--open' : ''}`}
                    aria-hidden="true"
                  >
                    <ChevronDownIcon size={16} />
                  </span>
                </button>
              </div>

              {showPast && (
                <div
                  id="past-contests-panel"
                  className="contest-past-content"
                >
                  <form
                    onSubmit={handleSearch}
                    className="search-box contest-search-bar"
                  >
                    <div className="search-input-wrap">
                      <SearchIcon size={15} className="search-input-wrap__icon" />
                      <input
                        id="past-contest-search"
                        type="text"
                        aria-label="Search past contests"
                        placeholder="Search contests by name..."
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                      />
                    </div>

                    <div className="contest-search-controls">
                      <CustomDropdown
                        id="past-contest-platform-select"
                        ariaLabel="Filter past contests by platform"
                        value={platform}
                        onChange={handlePlatformChange}
                        options={[
                          { value: 'all', label: 'All Platforms' },
                          { value: 'codeforces', label: 'Codeforces' },
                          { value: 'leetcode', label: 'LeetCode' },
                          { value: 'codechef', label: 'CodeChef' },
                        ]}
                        minWidth="150px"
                      />

                      {typeOptions.length > 0 && (
                        <CustomDropdown
                          id="past-contest-type-select"
                          ariaLabel="Filter contests by type"
                          value={contestType}
                          onChange={handleTypeChange}
                          options={typeOptions}
                          minWidth="145px"
                        />
                      )}
                      <Button type="submit" variant="primary" size="sm">Search</Button>
                      {(searchInput || appliedSearch || contestType) && (
                        <Button type="button" variant="secondary" size="sm" onClick={handleClear}>
                          Clear
                        </Button>
                      )}
                    </div>
                  </form>

                  {pastLoading ? (
                    <div className="contests-past-skeleton">
                      <Skeleton variant="text" lines={5} height={24} />
                    </div>
                  ) : past.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<SearchIcon size={28} />}
                      title="No past contests found"
                      description="Try a different search term or filter."
                    />
                  ) : (
                    <>
                      <Card padding="none" className="table-card">
                        <div
                          className="table-wrapper table-wrapper--flush"
                          role="region"
                          aria-label="Past contests table"
                          tabIndex={0}
                        >
                          <table>
                            <thead>
                              <tr>
                                <th className="contest-col-attended">Attended</th>
                                <th>Platform</th>
                                <th>Name</th>
                                <th>Type</th>
                                <th>Duration</th>
                                <th>Date</th>
                              </tr>
                            </thead>
                            <tbody>
                              {past.map((c) => {
                                const contestUrl = resolveContestUrl(c);
                                const platCfg = PLATFORM_CONFIG[c.platform];
                                return (
                                  <tr key={c._id} className={c.attended ? 'contest-row--attended' : ''}>
                                    <td className="contest-attended-cell">
                                      {c.attended && (
                                        <span className="contest-attended-tick" title="You participated!">
                                          <CheckIcon size={13} />
                                        </span>
                                      )}
                                    </td>
                                    <td>
                                      <PlatformBadge
                                        platform={c.platform}
                                        label={platCfg ? platCfg.label : c.platform}
                                      />
                                    </td>
                                    <td className="contest-name-cell">
                                      {contestUrl ? (
                                        <a
                                          href={contestUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="contest-card-link"
                                        >
                                          <span>{c.name}</span>
                                          <ExternalLinkIcon size={13} className="contest-card-link__icon" />
                                        </a>
                                      ) : (
                                        c.name
                                      )}
                                    </td>
                                    <td>
                                      <Badge variant="secondary">{c.type || 'N/A'}</Badge>
                                    </td>
                                    <td className="contest-table-muted">
                                      <span className="contest-inline-meta">
                                        <ClockIcon size={13} />
                                        <span>{formatContestDuration(c)}</span>
                                      </span>
                                    </td>
                                    <td className="contest-table-muted">
                                      <span className="contest-inline-meta">
                                        <CalendarIcon size={13} />
                                        <span>{formatContestDate(c.startTime)}</span>
                                      </span>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </Card>

                      <div className="pagination" aria-label="Past contests pagination">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={pastPage <= 1 || pastLoading}
                          onClick={() => setPastPage((p) => p - 1)}
                        >
                          ← Prev
                        </Button>

                        <div className="pagination__pages">
                          {Array.from({ length: Math.min(pastPagination.totalPages || 1, 5) }, (_, i) => {
                            const totalPages = pastPagination.totalPages || 1;
                            let pageNum;
                            if (totalPages <= 5) {
                              pageNum = i + 1;
                            } else if (pastPage <= 3) {
                              pageNum = i + 1;
                            } else if (pastPage >= totalPages - 2) {
                              pageNum = totalPages - 4 + i;
                            } else {
                              pageNum = pastPage - 2 + i;
                            }
                            return (
                              <Button
                                key={pageNum}
                                variant={pageNum === pastPage ? 'primary' : 'outline'}
                                size="sm"
                                disabled={pastLoading}
                                aria-current={pageNum === pastPage ? 'page' : undefined}
                                onClick={() => setPastPage(pageNum)}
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
                          disabled={pastPage >= (pastPagination.totalPages || 1) || pastLoading}
                          onClick={() => setPastPage((p) => p + 1)}
                        >
                          Next →
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  );
}
