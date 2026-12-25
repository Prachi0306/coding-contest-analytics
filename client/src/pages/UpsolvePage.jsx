import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { upsolveAPI, contestAPI } from '../api';
import {
  Alert,
  Badge,
  Button,
  Card,
  CustomDropdown,
  EmptyState,
  ErrorBanner,
  PageLoader,
  PlatformBadge,
  useToast,
} from '../components/ui';
import {
  UPSOLVE_DIFFICULTY_OPTIONS,
  UPSOLVE_PLATFORMS,
  UPSOLVE_RECOMMENDATION_PLATFORM_OPTIONS,
  UPSOLVE_SORT_OPTIONS,
  UPSOLVE_STATUS_OPTIONS,
  filterEndedContests,
  mergeTrackedContests,
  resolveProblemUrl,
  resolveSafeContestLink,
} from '../utils/upsolveUtils';

const REC_PAGE_LIMIT = 10;

export default function UpsolvePage() {
  const toast = useToast();

  const [contests, setContests] = useState([]);
  const [selectedContest, setSelectedContest] = useState(null);
  const [upsolveData, setUpsolveData] = useState(null);
  const [stats, setStats] = useState(null);

  const [loading, setLoading] = useState(true);
  const [hasLoadedInitial, setHasLoadedInitial] = useState(false);
  const [initialError, setInitialError] = useState('');
  const [loadingProblems, setLoadingProblems] = useState(false);
  const [listError, setListError] = useState('');
  const [togglingProblemKeys, setTogglingProblemKeys] = useState(() => new Set());

  // Platform & Contest Selection (always fresh & unselected on page load/refresh)
  const [selectedPlatform, setSelectedPlatform] = useState('');
  const [platformContests, setPlatformContests] = useState([]);
  const [loadingPlatformContests, setLoadingPlatformContests] = useState(false);
  const [platformContestsError, setPlatformContestsError] = useState('');
  const [selectedContestToSync, setSelectedContestToSync] = useState('');
  const [syncingContest, setSyncingContest] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [syncError, setSyncError] = useState('');

  // Contest-scoped Upsolve Queue
  const [recommendations, setRecommendations] = useState([]);
  const [recPagination, setRecPagination] = useState({
    page: 1,
    limit: REC_PAGE_LIMIT,
    total: 0,
    totalPages: 1,
    hasPrevPage: false,
    hasNextPage: false,
  });
  const [loadingRecs, setLoadingRecs] = useState(false);
  const [recError, setRecError] = useState('');
  const [recPlatform, setRecPlatform] = useState('all');
  const [recStatus, setRecStatus] = useState('all');
  const [recDifficulty, setRecDifficulty] = useState('');
  const [recSortBy, setRecSortBy] = useState('priority');
  const [recSearchInput, setRecSearchInput] = useState('');
  const [recAppliedSearch, setRecAppliedSearch] = useState('');
  const [recPage, setRecPage] = useState(1);

  const mountedRef = useRef(true);
  const platformContestSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const recSeqRef = useRef(0);
  const initialSeqRef = useRef(0);
  const togglingInFlightRef = useRef(new Set());
  const syncingRef = useRef(false);
  const syncSeqRef = useRef(0);
  const statsSeqRef = useRef(0);
  const platformEpochRef = useRef(0);
  const contestEpochRef = useRef(0);
  const selectedPlatformRef = useRef('');
  const contestsRef = useRef([]);
  const skipNextRecEffectRef = useRef(false);
  const selectedContestRef = useRef(null);
  const latestRecQueryRef = useRef({
    contestId: null,
    platform: 'all',
    status: 'all',
    difficulty: '',
    sortBy: 'priority',
    search: '',
    page: 1,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  selectedPlatformRef.current = selectedPlatform;
  contestsRef.current = contests;
  selectedContestRef.current = selectedContest;
  latestRecQueryRef.current = {
    contestId: selectedContest,
    platform: recPlatform,
    status: recStatus,
    difficulty: recDifficulty,
    sortBy: recSortBy,
    search: recAppliedSearch,
    page: recPage,
  };

  const resetQueueState = useCallback(() => {
    recSeqRef.current += 1;
    setRecommendations([]);
    setRecError('');
    setLoadingRecs(false);
    setRecPagination({
      page: 1,
      limit: REC_PAGE_LIMIT,
      total: 0,
      totalPages: 1,
      hasPrevPage: false,
      hasNextPage: false,
    });
  }, []);

  const fetchContestsForPlatform = useCallback(async (plat) => {
    if (!plat) {
      platformContestSeqRef.current += 1;
      setPlatformContests([]);
      setPlatformContestsError('');
      setLoadingPlatformContests(false);
      return;
    }
    const reqSeq = ++platformContestSeqRef.current;
    setLoadingPlatformContests(true);
    setPlatformContestsError('');
    try {
      const res = await contestAPI.getContests({ platform: plat, limit: 100 });
      if (!mountedRef.current || reqSeq !== platformContestSeqRef.current) return;
      const ended = filterEndedContests(res?.data?.contests || []);
      setPlatformContests(ended);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== platformContestSeqRef.current) return;
      setPlatformContests([]);
      setPlatformContestsError(err?.message || `Failed to load ${plat} contests.`);
    } finally {
      if (mountedRef.current && reqSeq === platformContestSeqRef.current) {
        setLoadingPlatformContests(false);
      }
    }
  }, []);

  const fetchRecommendations = useCallback(async (queryObj) => {
    const targetContestId = queryObj?.contestId;
    if (!targetContestId) {
      resetQueueState();
      return;
    }
    const reqSeq = ++recSeqRef.current;
    const capturedContestEpoch = contestEpochRef.current;
    setLoadingRecs(true);
    setRecError('');
    try {
      const params = {
        contestId: targetContestId,
        platform: queryObj.platform || 'all',
        status: queryObj.status,
        sortBy: queryObj.sortBy,
        page: queryObj.page,
        limit: REC_PAGE_LIMIT,
      };
      if (queryObj.difficulty) params.difficulty = queryObj.difficulty;
      if (queryObj.search) params.search = queryObj.search;

      const res = await upsolveAPI.getRecommendations(params);
      if (
        !mountedRef.current ||
        reqSeq !== recSeqRef.current ||
        capturedContestEpoch !== contestEpochRef.current ||
        String(selectedContestRef.current || '') !== String(targetContestId)
      ) {
        return;
      }
      const data = res?.data || {};
      setRecommendations(Array.isArray(data.recommendations) ? data.recommendations : []);
      setRecPagination({
        page: data.page || queryObj.page || 1,
        limit: data.limit || REC_PAGE_LIMIT,
        total: typeof data.total === 'number' ? data.total : 0,
        totalPages: typeof data.totalPages === 'number' ? Math.max(1, data.totalPages) : 1,
        hasPrevPage: Boolean(data.hasPrevPage),
        hasNextPage: Boolean(data.hasNextPage),
      });
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== recSeqRef.current ||
        capturedContestEpoch !== contestEpochRef.current ||
        String(selectedContestRef.current || '') !== String(targetContestId)
      ) {
        return;
      }
      setRecommendations([]);
      setRecError(err?.message || 'Failed to load upsolve recommendations.');
    } finally {
      if (
        mountedRef.current &&
        reqSeq === recSeqRef.current &&
        capturedContestEpoch === contestEpochRef.current &&
        String(selectedContestRef.current || '') === String(targetContestId)
      ) {
        setLoadingRecs(false);
      }
    }
  }, [resetQueueState]);

  useEffect(() => {
    if (skipNextRecEffectRef.current) {
      skipNextRecEffectRef.current = false;
      return;
    }
    if (!selectedContest) {
      resetQueueState();
      return;
    }
    fetchRecommendations({
      contestId: selectedContest,
      platform: recPlatform,
      status: recStatus,
      difficulty: recDifficulty,
      sortBy: recSortBy,
      search: recAppliedSearch,
      page: recPage,
    });
  }, [selectedContest, recPlatform, recStatus, recDifficulty, recSortBy, recAppliedSearch, recPage, fetchRecommendations, resetQueueState]);

  const handleSelectContest = useCallback(async (contestId, options = {}) => {
    if (!contestId) return;
    const {
      userInitiated = false,
      contestPlatform = '',
      preserveWhileLoading = false,
    } = options;
    const reqSeq = ++listSeqRef.current;
    const isSwitchingContest = String(selectedContestRef.current || '') !== String(contestId);
    if (!preserveWhileLoading || isSwitchingContest) {
      contestEpochRef.current += 1;
    }
    const capturedContestEpoch = contestEpochRef.current;

    setSelectedContest(contestId);
    selectedContestRef.current = contestId;
    setListError('');
    if (!preserveWhileLoading) {
      setLoadingProblems(true);
      if (isSwitchingContest) {
        setUpsolveData(null);
        resetQueueState();
      }
    }

    const inferredPlatform =
      contestPlatform ||
      (contestsRef.current || []).find((c) => String(c._id) === String(contestId))?.platform ||
      '';
    const normalizedPlat = String(inferredPlatform).trim().toLowerCase();

    if (normalizedPlat) {
      if (latestRecQueryRef.current.platform !== normalizedPlat || latestRecQueryRef.current.page !== 1) {
        setRecPlatform(normalizedPlat);
        setRecPage(1);
      }
      if (userInitiated && normalizedPlat !== selectedPlatformRef.current) {
        platformEpochRef.current += 1;
        selectedPlatformRef.current = normalizedPlat;
        setSelectedPlatform(normalizedPlat);
        setSelectedContestToSync('');
        setSearchQuery('');
        setSyncError('');
        setPlatformContests([]);
        fetchContestsForPlatform(normalizedPlat);
      }
    }

    try {
      const res = await upsolveAPI.getUpsolveList(contestId);
      if (
        !mountedRef.current ||
        reqSeq !== listSeqRef.current ||
        capturedContestEpoch !== contestEpochRef.current ||
        String(selectedContestRef.current || '') !== String(contestId)
      ) {
        return;
      }
      setUpsolveData(res?.data || null);
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== listSeqRef.current ||
        capturedContestEpoch !== contestEpochRef.current ||
        String(selectedContestRef.current || '') !== String(contestId)
      ) {
        return;
      }
      setUpsolveData(null);
      setListError(err?.message || 'Failed to load contest problem list.');
    } finally {
      if (
        mountedRef.current &&
        reqSeq === listSeqRef.current &&
        capturedContestEpoch === contestEpochRef.current
      ) {
        setLoadingProblems(false);
      }
    }
  }, [fetchContestsForPlatform, resetQueueState]);

  const fetchInitial = useCallback(async () => {
    const reqSeq = ++initialSeqRef.current;
    setLoading(true);
    setInitialError('');
    try {
      const [contestsRes, statsRes] = await Promise.all([
        upsolveAPI.getContests(),
        upsolveAPI.getStats(),
      ]);
      if (!mountedRef.current || reqSeq !== initialSeqRef.current) return;

      const fetchedContests = contestsRes?.data?.contests || [];
      setContests(fetchedContests);
      contestsRef.current = fetchedContests;
      setStats(statsRes?.data || null);
      setHasLoadedInitial(true);
      // Fresh state on load/refresh: never preselect a contest or trigger a global queue fetch
    } catch (err) {
      if (!mountedRef.current || reqSeq !== initialSeqRef.current) return;
      setInitialError(err?.message || 'Failed to load upsolve tracker.');
    } finally {
      if (mountedRef.current && reqSeq === initialSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    fetchInitial();
  }, [fetchInitial]);

  const handlePlatformChange = (newPlatform) => {
    const normalizedPlat = typeof newPlatform === 'string' ? newPlatform.trim().toLowerCase() : '';
    if (!normalizedPlat || normalizedPlat === selectedPlatformRef.current) return;

    platformEpochRef.current += 1;
    contestEpochRef.current += 1;
    listSeqRef.current += 1;
    selectedPlatformRef.current = normalizedPlat;

    setSelectedPlatform(normalizedPlat);
    setSelectedContestToSync('');
    setSearchQuery('');
    setSyncError('');
    setListError('');
    setPlatformContests([]);

    // Immediately clear previous contest analysis and queue so stale problems never stay visible
    selectedContestRef.current = null;
    setSelectedContest(null);
    setUpsolveData(null);
    setLoadingProblems(false);
    resetQueueState();
    setRecPlatform(normalizedPlat);
    setRecPage(1);

    fetchContestsForPlatform(normalizedPlat);
  };

  const handleContestDropdownChange = (extContestId) => {
    const nextExternalId = typeof extContestId === 'string' ? extContestId.trim() : '';
    setSelectedContestToSync(nextExternalId);
    setSyncError('');
    setListError('');

    const currentPlat = String(selectedPlatformRef.current || '').toLowerCase();
    const matchedTracked = (contestsRef.current || []).find(
      (c) =>
        String(c.platform || '').toLowerCase() === currentPlat &&
        String(c.contestId) === nextExternalId
    );

    if (matchedTracked?._id) {
      handleSelectContest(matchedTracked._id, {
        userInitiated: true,
        contestPlatform: currentPlat,
      });
      return;
    }

    contestEpochRef.current += 1;
    listSeqRef.current += 1;
    selectedContestRef.current = null;
    setSelectedContest(null);
    setUpsolveData(null);
    setLoadingProblems(false);
    resetQueueState();
  };

  const handleSyncContest = async () => {
    if (!selectedPlatformRef.current || !selectedContestToSync || syncingRef.current || syncingContest) return;
    syncingRef.current = true;
    const syncSeq = ++syncSeqRef.current;
    const targetPlatform = String(selectedPlatformRef.current).toLowerCase();
    const targetExternalId = selectedContestToSync;
    const capturedPlatformEpoch = platformEpochRef.current;

    setSyncingContest(true);
    setSyncError('');
    if (upsolveData && String(upsolveData?.contest?.contestId || '') !== String(targetExternalId)) {
      setUpsolveData(null);
      resetQueueState();
    }

    try {
      const syncRes = await upsolveAPI.syncContest(targetExternalId, targetPlatform);
      if (!mountedRef.current || syncSeq !== syncSeqRef.current) return;
      const syncedContestId = syncRes?.data?.contestId;
      const syncedContestDoc = syncRes?.data?.contest;
      const syncWarning = syncRes?.data?.submissionSyncWarning;

      const [contestsRes, statsRes] = await Promise.all([
        upsolveAPI.getContests(),
        upsolveAPI.getStats(),
      ]);
      if (!mountedRef.current || syncSeq !== syncSeqRef.current) return;

      const newContests = mergeTrackedContests(
        contestsRes?.data?.contests || [],
        syncedContestDoc,
        contestsRef.current
      );
      setContests(newContests);
      contestsRef.current = newContests;
      setStats(statsRes?.data || null);

      if (platformEpochRef.current !== capturedPlatformEpoch) {
        return;
      }

      const nextTargetId =
        syncedContestId ||
        newContests.find(
          (c) =>
            String(c.platform || '').toLowerCase() === targetPlatform &&
            String(c.contestId) === String(targetExternalId)
        )?._id ||
        null;

      if (nextTargetId) {
        const sameContest = String(selectedContestRef.current || '') === String(nextTargetId);
        const recWillTriggerViaEffect =
          !sameContest ||
          latestRecQueryRef.current.platform !== targetPlatform ||
          latestRecQueryRef.current.page !== 1;

        const targetRecQuery = {
          ...latestRecQueryRef.current,
          contestId: nextTargetId,
          platform: targetPlatform,
          page: 1,
        };
        if (recWillTriggerViaEffect) {
          skipNextRecEffectRef.current = true;
        }
        setRecPlatform(targetPlatform);
        setRecPage(1);
        latestRecQueryRef.current = targetRecQuery;

        await handleSelectContest(nextTargetId, { contestPlatform: targetPlatform });
        if (!mountedRef.current || syncSeq !== syncSeqRef.current || platformEpochRef.current !== capturedPlatformEpoch) {
          return;
        }
        await fetchRecommendations(targetRecQuery);
      }

      if (!mountedRef.current || syncSeq !== syncSeqRef.current || platformEpochRef.current !== capturedPlatformEpoch) {
        return;
      }
      if (syncWarning) {
        toast.info(syncWarning);
      } else {
        toast.success('Contest problems synced to your upsolve tracker.');
      }
    } catch (err) {
      if (!mountedRef.current || syncSeq !== syncSeqRef.current || platformEpochRef.current !== capturedPlatformEpoch) {
        return;
      }
      const msg = err?.message || 'Failed to sync contest problems';
      setSyncError(msg);
      toast.error(msg);
    } finally {
      if (syncSeq === syncSeqRef.current) {
        syncingRef.current = false;
        if (mountedRef.current) {
          setSyncingContest(false);
        }
      }
    }
  };

  const handleToggleStatus = async (contestId, problemId, currentStatus) => {
    const targetContestId = contestId || selectedContestRef.current;
    if (!targetContestId || !problemId) return;
    const toggleKey = `${String(targetContestId)}:${String(problemId)}`;
    if (togglingInFlightRef.current.has(toggleKey)) return;

    const capturedContestId = String(targetContestId);
    const capturedContestEpoch = contestEpochRef.current;
    const statsSeq = ++statsSeqRef.current;
    const newStatus = currentStatus === 'solved' ? 'unsolved' : 'solved';
    togglingInFlightRef.current.add(toggleKey);
    setTogglingProblemKeys((prev) => {
      const next = new Set(prev);
      next.add(toggleKey);
      return next;
    });

    try {
      await upsolveAPI.updateSolveStatus(targetContestId, problemId, {
        status: newStatus,
        solvedDuringContest: false,
      });
      if (!mountedRef.current) return;

      const isStillSameContest =
        String(selectedContestRef.current || '') === capturedContestId &&
        contestEpochRef.current === capturedContestEpoch;

      const refreshes = [
        upsolveAPI.getStats(),
        upsolveAPI.getContests(),
      ];
      if (isStillSameContest) {
        refreshes.push(
          fetchRecommendations({ ...latestRecQueryRef.current, contestId: targetContestId }),
          handleSelectContest(targetContestId, { preserveWhileLoading: true })
        );
      }

      const [statsRes, contestsRes] = await Promise.all(refreshes);
      if (!mountedRef.current) return;
      if (statsRes?.data && statsSeq === statsSeqRef.current) {
        setStats(statsRes.data);
      }
      if (contestsRes?.data?.contests) {
        const mergedContests = mergeTrackedContests(
          contestsRes.data.contests,
          null,
          contestsRef.current
        );
        setContests(mergedContests);
        contestsRef.current = mergedContests;
      }
      toast.success(`Marked problem ${problemId} as ${newStatus}.`);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err?.message || 'Failed to update problem status.');
    } finally {
      togglingInFlightRef.current.delete(toggleKey);
      if (mountedRef.current) {
        setTogglingProblemKeys((prev) => {
          if (!prev.has(toggleKey)) return prev;
          const next = new Set(prev);
          next.delete(toggleKey);
          return next;
        });
      }
    }
  };

  const handleRecSearch = (e) => {
    e.preventDefault();
    if (!selectedContestRef.current) return;
    const trimmed = recSearchInput.trim();
    if (trimmed !== recAppliedSearch || recPage !== 1) {
      setRecAppliedSearch(trimmed);
      setRecPage(1);
      return;
    }
    fetchRecommendations({
      ...latestRecQueryRef.current,
      contestId: selectedContestRef.current,
      search: trimmed,
      page: 1,
    });
  };

  const handleClearRecSearch = () => {
    setRecSearchInput('');
    if (recAppliedSearch !== '' || recPage !== 1 || recDifficulty !== '' || recStatus !== 'all') {
      setRecStatus('all');
      setRecDifficulty('');
      setRecAppliedSearch('');
      setRecPage(1);
    }
  };

  const filteredContests = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = platformContests.filter((c) => {
      if (!q) return true;
      return (
        c.name?.toLowerCase().includes(q) ||
        c.contestId?.toString().toLowerCase().includes(q)
      );
    });
    return list.map((c) => ({
      value: c.contestId,
      label: `${c.name} (#${c.contestId})`,
      badge: c.type,
    }));
  }, [platformContests, searchQuery]);

  const activeContestLink = upsolveData?.contest ? resolveSafeContestLink(upsolveData.contest) : '';
  const activePlatformLabel =
    UPSOLVE_PLATFORMS.find((p) => p.key === selectedPlatform)?.label || selectedPlatform;

  return (
    <div className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="section-title">Upsolve Tracker</h1>
            <p className="section-subtitle">
              Track problems you solved during contests and upsolve the rest.
            </p>
          </div>
          <span style={{ fontSize: '2.5rem' }} aria-hidden="true">🧩</span>
        </div>

        <ErrorBanner message={initialError} onRetry={fetchInitial} retrying={loading} />

        {loading && !hasLoadedInitial ? (
          <PageLoader label="Loading upsolve tracker..." />
        ) : (initialError && !hasLoadedInitial) ? null : (
          <>
            {stats && (
              <div className="stats-grid" style={{ marginBottom: 'var(--space-xl)' }}>
                <div className="stat-card">
                  <div className="stat-card__icon" aria-hidden="true">📊</div>
                  <div className="stat-card__label">Contests Tracked</div>
                  <div className="stat-card__value stat-card__value--accent">
                    {stats.totalContests}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-card__icon" aria-hidden="true">✅</div>
                  <div className="stat-card__label">Solved During Contest</div>
                  <div className="stat-card__value stat-card__value--positive">
                    {stats.totalSolvedDuringContest}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-card__icon" aria-hidden="true">🔄</div>
                  <div className="stat-card__label">Upsolved After</div>
                  <div className="stat-card__value stat-card__value--cyan">
                    {stats.totalUpsolved}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-card__icon" aria-hidden="true">❌</div>
                  <div className="stat-card__label">Unsolved</div>
                  <div className="stat-card__value stat-card__value--negative">
                    {stats.totalUnsolved}
                  </div>
                </div>
              </div>
            )}

            {/* Platform + Contest Selection Card */}
            <Card
              className="card--dropdown-container"
              style={{
                marginBottom: 'var(--space-xl)',
                padding: '20px 24px',
                position: 'relative',
                zIndex: 30,
              }}
            >
              <div className="upsolve-track-header">
                <div>
                  <h2
                    style={{
                      fontFamily: 'var(--font-display)',
                      fontSize: '1.1rem',
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      marginBottom: '2px',
                    }}
                  >
                    Analyze a Past Contest
                  </h2>
                  <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    Select a past contest to review its problems and track your upsolve progress.
                  </p>
                </div>

                <div className="upsolve-controls-row">
                  <CustomDropdown
                    id="upsolve-platform-select"
                    aria-label="Select platform for upsolve"
                    value={selectedPlatform}
                    onChange={handlePlatformChange}
                    placeholder="Select platform..."
                    options={UPSOLVE_PLATFORMS.map((p) => ({
                      value: p.key,
                      label: p.label,
                      icon: p.icon,
                    }))}
                    minWidth="160px"
                  />

                  <input
                    id="upsolve-contest-filter"
                    type="text"
                    aria-label="Filter platform contests"
                    placeholder="Filter contests..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="upsolve-filter-input"
                    disabled={!selectedPlatform}
                  />

                  <CustomDropdown
                    id="upsolve-contest-select"
                    aria-label="Select contest to analyze"
                    value={selectedContestToSync}
                    onChange={handleContestDropdownChange}
                    disabled={!selectedPlatform || loadingPlatformContests || filteredContests.length === 0}
                    placeholder={
                      !selectedPlatform
                        ? 'Select a platform first...'
                        : loadingPlatformContests
                          ? 'Loading contests...'
                          : filteredContests.length === 0
                            ? `No ${activePlatformLabel} contests found`
                            : `Select ${activePlatformLabel} contest...`
                    }
                    options={filteredContests}
                    minWidth="250px"
                    maxWidth="400px"
                  />

                  <Button
                    id="upsolve-sync-btn"
                    variant="primary"
                    size="sm"
                    className="upsolve-sync-btn"
                    onClick={handleSyncContest}
                    loading={syncingContest}
                    disabled={!selectedPlatform || !selectedContestToSync || syncingContest}
                  >
                    {syncingContest ? 'Syncing...' : '🔄 Sync'}
                  </Button>
                </div>
              </div>

              {platformContestsError && (
                <ErrorBanner
                  variant="warning"
                  message={platformContestsError}
                  onRetry={() => fetchContestsForPlatform(selectedPlatform)}
                  retrying={loadingPlatformContests}
                  style={{ marginTop: '12px' }}
                />
              )}

              <Alert
                variant="error"
                onDismiss={syncError ? () => setSyncError('') : null}
                style={{ marginTop: '12px', fontSize: '0.82rem' }}
              >
                {syncError}
              </Alert>
            </Card>

            {/* Recommended Unsolved Queue */}
            <section className="contest-section" id="upsolve-recommendations-section">
              <Card style={{ marginBottom: 'var(--space-xl)', padding: '20px 24px' }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '12px',
                    flexWrap: 'wrap',
                    marginBottom: '16px',
                  }}
                >
                  <div>
                    <h2
                      style={{
                        fontFamily: 'var(--font-display)',
                        fontSize: '1.1rem',
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                        marginBottom: '2px',
                      }}
                    >
                      Upsolve Queue
                    </h2>
                    <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                      Unsolved problems from the currently selected contest.
                    </p>
                  </div>
                  <Badge variant="info">{selectedContest ? recPagination.total : 0} queued</Badge>
                </div>

                {!selectedContest ? (
                  <EmptyState
                    compact
                    icon="🧩"
                    title="No contest selected"
                    description="Select a platform and contest to view upsolve problems."
                  />
                ) : (
                  <>
                <form
                  onSubmit={handleRecSearch}
                  className="search-box"
                  style={{
                    display: 'flex',
                    gap: '8px',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    marginBottom: '16px',
                  }}
                >
                  <CustomDropdown
                    id="upsolve-rec-platform"
                    aria-label="Filter recommendations by platform"
                    value={recPlatform}
                    onChange={(val) => {
                      setRecPlatform(val);
                      setRecPage(1);
                    }}
                    options={UPSOLVE_RECOMMENDATION_PLATFORM_OPTIONS}
                    minWidth="145px"
                  />
                  <CustomDropdown
                    id="upsolve-rec-status"
                    aria-label="Filter recommendations by status"
                    value={recStatus}
                    onChange={(val) => {
                      setRecStatus(val);
                      setRecPage(1);
                    }}
                    options={UPSOLVE_STATUS_OPTIONS}
                    minWidth="175px"
                  />
                  <CustomDropdown
                    id="upsolve-rec-difficulty"
                    aria-label="Filter recommendations by difficulty"
                    value={recDifficulty}
                    onChange={(val) => {
                      setRecDifficulty(val);
                      setRecPage(1);
                    }}
                    options={UPSOLVE_DIFFICULTY_OPTIONS}
                    minWidth="165px"
                  />
                  <CustomDropdown
                    id="upsolve-rec-sort"
                    aria-label="Sort recommendations"
                    value={recSortBy}
                    onChange={(val) => {
                      setRecSortBy(val);
                      setRecPage(1);
                    }}
                    options={UPSOLVE_SORT_OPTIONS}
                    minWidth="180px"
                  />
                  <input
                    id="upsolve-rec-search"
                    type="text"
                    aria-label="Search recommended problems"
                    placeholder="Search problem or contest..."
                    value={recSearchInput}
                    onChange={(e) => setRecSearchInput(e.target.value)}
                    style={{ flex: '1', minWidth: '180px' }}
                  />
                  <Button type="submit" variant="primary" size="sm">
                    Search
                  </Button>
                  {(recSearchInput || recAppliedSearch || recDifficulty || recStatus !== 'all') && (
                    <Button type="button" variant="secondary" size="sm" onClick={handleClearRecSearch}>
                      Clear
                    </Button>
                  )}
                </form>

                <ErrorBanner
                  message={recError}
                  onRetry={() => fetchRecommendations(latestRecQueryRef.current)}
                  retrying={loadingRecs}
                />

                {loadingRecs ? (
                  <PageLoader compact label="Loading upsolve recommendations..." />
                ) : recError ? null : recommendations.length === 0 ? (
                  recPagination.total > 0 && recPage > recPagination.totalPages ? (
                    <EmptyState
                      compact
                      icon="📄"
                      title="Page out of range"
                      description={`Showing page ${recPage} of ${recPagination.totalPages}.`}
                      action={
                        <Button type="button" variant="primary" size="sm" onClick={() => setRecPage(1)}>
                          Go to Page 1
                        </Button>
                      }
                    />
                  ) : (
                    <EmptyState
                      compact
                      icon="✨"
                      title="No matching upsolve recommendations"
                      description={
                        (recPlatform === 'leetcode' || recPlatform === 'codechef') &&
                        !recAppliedSearch &&
                        !recDifficulty &&
                        recStatus === 'all'
                          ? 'Automated submission history is unavailable for this platform. Problems you manually mark as unsolved will appear here.'
                          : recAppliedSearch || recDifficulty || recStatus !== 'all' || recPlatform !== 'all'
                            ? 'Try adjusting your filters or search query.'
                            : 'All problems with verified submission history in this contest are solved.'
                      }
                    />
                  )
                ) : (
                  <>
                    <div className="upsolve-problem-list">
                      {recommendations.map((prob) => {
                        const platCfg = UPSOLVE_PLATFORMS.find((p) => p.key === prob.platform) || UPSOLVE_PLATFORMS[0];
                        const toggleKey = `${String(prob.contestId)}:${String(prob.problemId)}`;
                        const isToggling = togglingProblemKeys.has(toggleKey);
                        const problemUrl = resolveProblemUrl(prob, {
                          platform: prob.platform,
                          contestId: prob.externalContestId,
                        });
                        const isAttemptedUnsolved = prob.status === 'unsolved';

                        return (
                          <div key={`${prob.contestId}-${prob.platform}-${prob.problemId}`} className="upsolve-problem-row">
                            <div className="upsolve-problem-row__left">
                              <PlatformBadge
                                platform={prob.platform}
                                showDot={false}
                                label={`${platCfg.icon} ${platCfg.label}`}
                                style={{ fontSize: '0.68rem', padding: '2px 8px' }}
                              />
                              {prob.index && <span className="upsolve-problem-index">{prob.index}</span>}
                              {problemUrl ? (
                                <a
                                  href={problemUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="upsolve-problem-name"
                                  style={{ color: 'inherit', textDecoration: 'none' }}
                                >
                                  {prob.name} ↗
                                </a>
                              ) : (
                                <span className="upsolve-problem-name">{prob.name}</span>
                              )}
                              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                                ({prob.contestName})
                              </span>
                              {prob.difficulty && (
                                <Badge variant="info" style={{ fontSize: '0.65rem' }}>
                                  {prob.difficulty}
                                </Badge>
                              )}
                              {prob.attempts > 0 && (
                                <Badge variant="secondary" style={{ fontSize: '0.65rem' }}>
                                  {prob.attempts} {prob.attempts === 1 ? 'Attempt' : 'Attempts'}
                                </Badge>
                              )}
                            </div>
                            <div className="upsolve-problem-row__right">
                              <Badge variant={isAttemptedUnsolved ? 'negative' : 'secondary'}>
                                {isAttemptedUnsolved ? 'Attempted' : 'Unattempted'}
                              </Badge>
                              <Button
                                size="sm"
                                variant="outline"
                                loading={isToggling}
                                disabled={isToggling}
                                aria-label={`Mark ${prob.name} as solved`}
                                onClick={() => handleToggleStatus(prob.contestId, prob.problemId, 'unsolved')}
                              >
                                Mark Solved
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {recPagination.totalPages > 1 && (
                      <div className="pagination" aria-label="Recommendations pagination" style={{ marginTop: '16px' }}>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={recPagination.page <= 1 || loadingRecs}
                          onClick={() => setRecPage((p) => Math.max(1, p - 1))}
                        >
                          ← Prev
                        </Button>
                        <span style={{ fontSize: '0.82rem', color: 'var(--text-muted)', padding: '0 8px' }}>
                          Page {recPagination.page} of {recPagination.totalPages}
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={recPagination.page >= recPagination.totalPages || loadingRecs}
                          onClick={() => setRecPage((p) => p + 1)}
                        >
                          Next →
                        </Button>
                      </div>
                    )}
                  </>
                )}
                  </>
                )}
              </Card>
            </section>

            {/* Tracked Contests Selector / Tabs */}
            {contests.length > 0 && (
              <div
                role="tablist"
                aria-label="Tracked contests"
                style={{ marginBottom: 'var(--space-lg)', display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}
              >
                {contests.map((c) => {
                  const isSelected = String(selectedContest) === String(c._id);
                  const platCfg = UPSOLVE_PLATFORMS.find((p) => p.key === c.platform) || UPSOLVE_PLATFORMS[0];
                  return (
                    <Button
                      key={c._id}
                      role="tab"
                      aria-selected={isSelected}
                      onClick={() => handleSelectContest(c._id, { userInitiated: true, contestPlatform: c.platform })}
                      variant={isSelected ? 'primary' : 'outline'}
                      size="sm"
                      style={{
                        whiteSpace: 'nowrap',
                        borderColor: isSelected ? undefined : 'var(--border-color)',
                      }}
                    >
                      <span aria-hidden="true">{platCfg.icon}</span>
                      <span>{c.name}</span>
                    </Button>
                  );
                })}
              </div>
            )}

            <ErrorBanner
              message={listError}
              onRetry={() => handleSelectContest(selectedContest)}
              retrying={loadingProblems}
            />

            {loadingProblems ? (
              <PageLoader compact label="Loading problems..." />
            ) : listError ? null : upsolveData ? (
              <div className="upsolve-results">
                <Card style={{ marginBottom: 'var(--space-lg)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
                    <h3 style={{ fontFamily: 'var(--font-display)', fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
                      {upsolveData.contest?.name}
                    </h3>
                    {activeContestLink && (
                      <Button
                        as="a"
                        href={activeContestLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="outline"
                        size="sm"
                      >
                        View Contest
                      </Button>
                    )}
                  </div>
                  {upsolveData.submissionHistoryAvailable === false ? (
                    <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      <span>📊 {upsolveData.totalProblems} total problems</span>
                      {(upsolveData.upsolvedAfter?.length || 0) > 0 && (
                        <span style={{ color: 'var(--accent-cyan)' }}>
                          🔄 {upsolveData.upsolvedAfter.length} manually marked solved
                        </span>
                      )}
                      {(upsolveData.unsolved?.length || 0) > 0 && (
                        <span style={{ color: 'var(--accent-red)' }}>
                          ❌ {upsolveData.unsolved.length} manually marked unsolved
                        </span>
                      )}
                      <span style={{ color: 'var(--text-muted)' }}>
                        ❔ {upsolveData.unknownStatus?.length || 0} submission status unknown
                      </span>
                      <span style={{ color: 'var(--text-muted)' }}>
                        (Automated submission history unavailable)
                      </span>
                    </div>
                  ) : upsolveData.participated !== false ? (
                    <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      <span>📊 {upsolveData.totalProblems} total problems</span>
                      <span style={{ color: 'var(--accent-green)' }}>
                        ✅ {upsolveData.solvedDuringContest?.length || 0} solved during contest
                      </span>
                      <span style={{ color: 'var(--accent-cyan)' }}>
                        🔄 {upsolveData.upsolvedAfter?.length || 0} upsolved
                      </span>
                      <span style={{ color: 'var(--accent-red)' }}>
                        ❌ {upsolveData.unsolved?.length || 0} unsolved
                      </span>
                      <span style={{ color: 'var(--text-muted)' }}>
                        ⚪ {upsolveData.unattempted?.length || 0} unattempted
                      </span>
                      <span style={{ color: 'var(--text-primary)' }}>
                        📝 {(upsolveData.totalProblems || 0) - (upsolveData.unattempted?.length || 0) - (upsolveData.unknownStatus?.length || 0)} attempted
                      </span>
                      <span style={{ color: 'var(--text-primary)', opacity: 0.8 }}>
                        (Total Attempts: {upsolveData.totalAttempts || 0})
                      </span>
                    </div>
                  ) : (
                    <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                      📊 {upsolveData.totalProblems} total problems — {upsolveData.contest?.platform || 'Contest'}
                    </div>
                  )}
                </Card>

                {upsolveData.submissionHistoryAvailable === false && upsolveData.submissionHistoryReason && (
                  <Alert variant="info" style={{ marginBottom: 'var(--space-md)' }}>
                    {upsolveData.submissionHistoryReason}
                  </Alert>
                )}

                {upsolveData.submissionHistoryAvailable !== false && upsolveData.participated === false && upsolveData.totalProblems > 0 && (
                  <Alert
                    variant="info"
                    style={{ marginBottom: 'var(--space-md)' }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <span>No contest submissions were found for your active handle. You can still review problems and track upsolves manually below.</span>
                      {activeContestLink && (
                        <Button
                          as="a"
                          href={activeContestLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          variant="outline"
                          size="sm"
                        >
                          View Contest
                        </Button>
                      )}
                    </div>
                  </Alert>
                )}

                {!upsolveData.available ? (
                  <EmptyState
                    icon="⚠️"
                    title="Data Unavailable"
                    description={upsolveData.reason || 'This platform does not expose required contest data.'}
                  />
                ) : (
                  <>
                    {upsolveData.solvedDuringContest?.length > 0 && (
                      <ProblemSection
                        title="Solved During Contest"
                        icon="✅"
                        iconClass="upsolve-section-icon--green"
                        contest={upsolveData.contest}
                        problems={upsolveData.solvedDuringContest}
                        statusLabel="Solved"
                        statusVariant="positive"
                        togglingProblemKeys={togglingProblemKeys}
                        onToggle={null}
                      />
                    )}

                    {upsolveData.upsolvedAfter?.length > 0 && (
                      <ProblemSection
                        title="Upsolved After Contest"
                        icon="🔄"
                        iconClass="upsolve-section-icon--cyan"
                        contest={upsolveData.contest}
                        problems={upsolveData.upsolvedAfter}
                        statusLabel="Upsolved"
                        statusVariant="info"
                        togglingProblemKeys={togglingProblemKeys}
                        onToggle={(p) => handleToggleStatus(selectedContest, p.problemId, 'solved')}
                        toggleLabel="Mark Unsolved"
                      />
                    )}

                    {upsolveData.unsolved?.length > 0 && (
                      <ProblemSection
                        title="Attempted & Unsolved"
                        icon="❌"
                        iconClass="upsolve-section-icon--red"
                        contest={upsolveData.contest}
                        problems={upsolveData.unsolved}
                        statusLabel="Unsolved"
                        statusVariant="negative"
                        togglingProblemKeys={togglingProblemKeys}
                        onToggle={(p) => handleToggleStatus(selectedContest, p.problemId, 'unsolved')}
                        toggleLabel="Mark Solved"
                      />
                    )}

                    {upsolveData.unattempted?.length > 0 && (
                      <ProblemSection
                        title="Unattempted Problems"
                        icon="⚪"
                        iconClass="upsolve-section-icon--gray"
                        contest={upsolveData.contest}
                        problems={upsolveData.unattempted}
                        statusLabel="Unattempted"
                        statusVariant="secondary"
                        togglingProblemKeys={togglingProblemKeys}
                        onToggle={(p) => handleToggleStatus(selectedContest, p.problemId, 'unsolved')}
                        toggleLabel="Mark Solved"
                      />
                    )}

                    {upsolveData.unknownStatus?.length > 0 && (
                      <ProblemSection
                        title="Submission Status Unknown (Manual Tracking)"
                        icon="❔"
                        iconClass="upsolve-section-icon--gray"
                        contest={upsolveData.contest}
                        problems={upsolveData.unknownStatus}
                        statusLabel="Status Unknown"
                        statusVariant="secondary"
                        togglingProblemKeys={togglingProblemKeys}
                        onToggle={(p) => handleToggleStatus(selectedContest, p.problemId, 'unsolved')}
                        toggleLabel="Mark Solved"
                      />
                    )}

                    {upsolveData.totalProblems === 0 && (
                      <EmptyState
                        icon="📋"
                        title="No problems registered"
                        description="This contest doesn't have any problems added yet."
                      />
                    )}
                  </>
                )}
              </div>
            ) : selectedContest ? (
              <EmptyState
                icon="📋"
                title="No problems loaded"
                description="Click Sync above or select another contest to view upsolve problems."
              />
            ) : (
              <EmptyState
                icon="🧩"
                title="Select a platform and contest"
                description="Select a platform and contest to view upsolve problems."
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ProblemSection({
  title,
  icon,
  iconClass,
  contest,
  problems,
  statusLabel,
  statusVariant,
  togglingProblemKeys,
  onToggle,
  toggleLabel,
}) {
  return (
    <Card style={{ marginBottom: 'var(--space-md)' }}>
      <div className="upsolve-section-header">
        <span className={`upsolve-section-icon ${iconClass}`} aria-hidden="true">{icon}</span>
        <h3 className="upsolve-section-title">{title}</h3>
        <span className="upsolve-section-count">{problems.length}</span>
      </div>
      <div className="upsolve-problem-list">
        {problems.map((problem) => {
          const problemUrl = resolveProblemUrl(problem, contest);
          const toggleKey = `${String(contest?._id || '')}:${String(problem.problemId)}`;
          const isToggling = togglingProblemKeys.has(toggleKey);

          return (
            <div key={problem.problemId} className="upsolve-problem-row">
              <div className="upsolve-problem-row__left">
                {problem.index && (
                  <span className="upsolve-problem-index">{problem.index}</span>
                )}
                {problemUrl ? (
                  <a
                    href={problemUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="upsolve-problem-name"
                    style={{ color: 'inherit', textDecoration: 'none' }}
                  >
                    {problem.name} ↗
                  </a>
                ) : (
                  <span className="upsolve-problem-name">{problem.name}</span>
                )}
                {problem.difficulty && (
                  <Badge variant="info" style={{ fontSize: '0.65rem' }}>
                    {problem.difficulty}
                  </Badge>
                )}
                {problem.attempts > 0 && (
                  <Badge variant="secondary" style={{ fontSize: '0.65rem' }}>
                    {problem.attempts} {problem.attempts === 1 ? 'Attempt' : 'Attempts'}
                  </Badge>
                )}
              </div>
              <div className="upsolve-problem-row__right">
                <Badge variant={statusVariant}>{statusLabel}</Badge>
                {onToggle && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={isToggling}
                    disabled={isToggling}
                    aria-label={`${toggleLabel} for ${problem.name}`}
                    onClick={() => onToggle(problem)}
                  >
                    {toggleLabel}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
