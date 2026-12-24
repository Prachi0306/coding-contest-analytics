import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { scheduleAPI } from '../api';
import CalendarButtons from '../components/CalendarButtons';
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  PageLoader,
  PlatformBadge,
  useToast,
} from '../components/ui';
import {
  PLATFORM_CONFIG,
  formatContestDateTime,
  formatContestDuration,
  getContestCountdown,
  getContestTimeRemaining,
  partitionScheduleContests,
  resolveContestUrl,
} from '../utils/contestUtils';

function ScheduleContestCard({ contest, status, nowMs, isRemoving, onRemove }) {
  const platKey = String(contest.platform || '').toLowerCase();
  const platCfg = PLATFORM_CONFIG[platKey];
  const platformLabel = platCfg ? `${platCfg.icon} ${platCfg.label}` : (contest.platform?.toUpperCase() || 'CONTEST');
  const contestUrl = resolveContestUrl(contest);
  const titleText = (typeof contest.name === 'string' && contest.name.trim()) ? contest.name.trim() : 'Untitled Contest';

  let statusText = 'Ended';
  if (status === 'LIVE') {
    statusText = getContestTimeRemaining(contest.startTime, contest.duration, nowMs);
  } else if (status === 'UPCOMING') {
    statusText = getContestCountdown(contest.startTime, nowMs);
  }

  return (
    <div
      className={status === 'LIVE' ? 'contest-live-card' : 'contest-upcoming-card'}
      data-contest-status={status}
    >
      {status === 'LIVE' && <div className="contest-live-card__glow" />}
      <div className={status === 'LIVE' ? 'contest-live-card__content' : 'contest-upcoming-card__content'}>
        <div
          className={status === 'LIVE' ? 'contest-live-card__header' : 'contest-upcoming-card__header'}
          style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}
        >
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            {status === 'LIVE' && (
              <span className="contest-live-badge">
                <span className="contest-live-badge__dot" />
                LIVE
              </span>
            )}
            {status === 'UPCOMING' && <Badge variant="warning">Upcoming</Badge>}
            {status === 'PAST' && <Badge variant="neutral">Ended</Badge>}
            <PlatformBadge platform={platKey} showDot={false} label={platformLabel} />
            {contest.type && <Badge variant="info">{contest.type}</Badge>}
          </div>
          {contest._id && (
            <Button
              variant="danger"
              size="sm"
              onClick={() => onRemove(contest._id)}
              loading={isRemoving}
              disabled={isRemoving}
              style={{ padding: '4px 8px' }}
              title={`Remove ${titleText} from schedule`}
              aria-label={`Remove ${titleText} from schedule`}
            >
              ★ Unstar
            </Button>
          )}
        </div>
        <h3 className={status === 'LIVE' ? 'contest-live-card__title' : 'contest-upcoming-card__title'}>
          {contestUrl ? (
            <a
              href={contestUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'inherit', textDecoration: 'none' }}
            >
              {titleText} ↗
            </a>
          ) : (
            titleText
          )}
        </h3>
        <div className={status === 'LIVE' ? 'contest-live-card__meta' : 'contest-upcoming-card__details'}>
          <div className={status === 'LIVE' ? 'contest-live-card__meta-item' : 'contest-upcoming-card__detail'}>
            <span>📅 {formatContestDateTime(contest.startTime)}</span>
          </div>
          <div className={status === 'LIVE' ? 'contest-live-card__meta-item' : 'contest-upcoming-card__detail'}>
            <span>⏱ {formatContestDuration(contest)}</span>
          </div>
        </div>
        <div className={status === 'LIVE' ? 'contest-live-card__countdown' : 'contest-upcoming-card__countdown'}>
          <span
            className={`contest-countdown ${status === 'LIVE' ? 'contest-countdown--live' : ''}`}
            style={status === 'PAST' ? { color: 'var(--text-muted)' } : undefined}
          >
            {statusText}
          </span>
        </div>
        <CalendarButtons contest={contest} />
      </div>
    </div>
  );
}

export default function SchedulePage() {
  const toast = useToast();
  const [schedule, setSchedule] = useState([]);
  const [loading, setLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [error, setError] = useState('');
  const [removingIds, setRemovingIds] = useState(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const removingInFlightRef = useRef(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchSchedule = useCallback(async () => {
    const reqSeq = ++fetchSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await scheduleAPI.getSchedule();
      if (!mountedRef.current || reqSeq !== fetchSeqRef.current) {
        return;
      }
      setSchedule(res?.data?.contests || []);
      setNowMs(Date.now());
      setHasLoadedOnce(true);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== fetchSeqRef.current) {
        return;
      }
      setError(err?.message || 'Failed to load your schedule.');
    } finally {
      if (mountedRef.current && reqSeq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    fetchSchedule();
  }, [fetchSchedule]);

  const { live, upcoming, past } = useMemo(
    () => partitionScheduleContests(schedule, nowMs),
    [schedule, nowMs]
  );

  const hasNearStart = upcoming.some((c) => {
    const startMs = c.startTime ? new Date(c.startTime).getTime() : NaN;
    if (!Number.isFinite(startMs)) return false;
    const diff = startMs - nowMs;
    return diff > 0 && diff <= 60000;
  });
  const tickIntervalMs = (live.length > 0 || hasNearStart)
    ? 1000
    : (upcoming.length > 0 ? 60000 : 0);

  useEffect(() => {
    if (!tickIntervalMs) {
      return undefined;
    }

    const id = setInterval(() => {
      if (mountedRef.current) {
        setNowMs(Date.now());
      }
    }, tickIntervalMs);

    return () => clearInterval(id);
  }, [tickIntervalMs]);

  const handleRemove = async (contestId) => {
    if (!contestId || removingInFlightRef.current.has(contestId)) {
      return;
    }

    removingInFlightRef.current.add(contestId);
    setRemovingIds((prev) => {
      const next = new Set(prev);
      next.add(contestId);
      return next;
    });

    try {
      await scheduleAPI.removeBookmark(contestId);
      if (!mountedRef.current) return;
      setSchedule((prev) => prev.filter((c) => c._id !== contestId));
      toast.success('Removed from your schedule.');
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err?.message || 'Failed to remove contest from schedule.');
    } finally {
      removingInFlightRef.current.delete(contestId);
      if (mountedRef.current) {
        setRemovingIds((prev) => {
          if (!prev.has(contestId)) return prev;
          const next = new Set(prev);
          next.delete(contestId);
          return next;
        });
      }
    }
  };

  return (
    <div className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="section-title">My Schedule</h1>
            <p className="section-subtitle">Your bookmarked programming contests across platforms.</p>
          </div>
          <span style={{ fontSize: '2.5rem' }} aria-hidden="true">📅</span>
        </div>

        <ErrorBanner message={error} onRetry={fetchSchedule} retrying={loading} />

        {loading ? (
          <PageLoader label="Loading schedule..." />
        ) : (error && !hasLoadedOnce) ? null : schedule.length === 0 ? (
          <EmptyState
            icon="⭐"
            title="Your schedule is empty"
            description="Go to the Contests page and click the save icon to bookmark upcoming contests."
            action={
              <Button as={Link} to="/contests" variant="primary">
                Browse Contests
              </Button>
            }
          />
        ) : (
          <>
            {live.length > 0 && (
              <section className="contest-section" id="schedule-live-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--live">🔴</div>
                  <div>
                    <h2 className="contest-section-title">Live Contests</h2>
                    <p className="contest-section-subtitle">
                      {live.length} bookmarked contest{live.length > 1 ? 's' : ''} happening right now
                    </p>
                  </div>
                </div>
                <div className="contest-live-grid">
                  {live.map((contest, idx) => (
                    <ScheduleContestCard
                      key={contest.bookmarkId || contest._id || `live-${idx}`}
                      contest={contest}
                      status="LIVE"
                      nowMs={nowMs}
                      isRemoving={removingIds.has(contest._id)}
                      onRemove={handleRemove}
                    />
                  ))}
                </div>
              </section>
            )}

            {upcoming.length > 0 && (
              <section className="contest-section" id="schedule-upcoming-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--upcoming">🟡</div>
                  <div>
                    <h2 className="contest-section-title">Upcoming Contests</h2>
                    <p className="contest-section-subtitle">
                      {upcoming.length} upcoming bookmarked contest{upcoming.length > 1 ? 's' : ''}
                    </p>
                  </div>
                </div>
                <div className="contest-upcoming-grid">
                  {upcoming.map((contest, idx) => (
                    <ScheduleContestCard
                      key={contest.bookmarkId || contest._id || `up-${idx}`}
                      contest={contest}
                      status="UPCOMING"
                      nowMs={nowMs}
                      isRemoving={removingIds.has(contest._id)}
                      onRemove={handleRemove}
                    />
                  ))}
                </div>
              </section>
            )}

            {past.length > 0 && (
              <section className="contest-section" id="schedule-past-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--past">📋</div>
                  <div>
                    <h2 className="contest-section-title">Past / Ended</h2>
                    <p className="contest-section-subtitle">
                      {past.length} completed bookmarked contest{past.length > 1 ? 's' : ''}
                    </p>
                  </div>
                </div>
                <div className="contest-upcoming-grid">
                  {past.map((contest, idx) => (
                    <ScheduleContestCard
                      key={contest.bookmarkId || contest._id || `past-${idx}`}
                      contest={contest}
                      status="PAST"
                      nowMs={nowMs}
                      isRemoving={removingIds.has(contest._id)}
                      onRemove={handleRemove}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
