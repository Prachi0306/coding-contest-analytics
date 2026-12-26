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
  parseValidDate,
  partitionScheduleContests,
  resolveContestUrl,
} from '../utils/contestUtils';

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function SvgIcon({ size = 14, className = '', children }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

function CalendarSvg({ size = 16 }) {
  return (
    <SvgIcon size={size}>
      <rect width="18" height="18" x="3" y="4" rx="2" />
      <line x1="16" x2="16" y1="2" y2="6" />
      <line x1="8" x2="8" y1="2" y2="6" />
      <line x1="3" x2="21" y1="10" y2="10" />
    </SvgIcon>
  );
}

function ClockSvg({ size = 14 }) {
  return (
    <SvgIcon size={size}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </SvgIcon>
  );
}

function ExternalLinkSvg({ size = 13 }) {
  return (
    <SvgIcon size={size}>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </SvgIcon>
  );
}

function StarSvg({ size = 14 }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

function ChevronLeftSvg({ size = 15 }) {
  return (
    <SvgIcon size={size}>
      <path d="m15 18-6-6 6-6" />
    </SvgIcon>
  );
}

function ChevronRightSvg({ size = 15 }) {
  return (
    <SvgIcon size={size}>
      <path d="m9 18 6-6-6-6" />
    </SvgIcon>
  );
}

function toLocalDateKey(dateObj) {
  if (!dateObj || Number.isNaN(dateObj.getTime())) return '';
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildMonthGrid(monthCursor) {
  const year = monthCursor.getFullYear();
  const month = monthCursor.getMonth();
  const firstDay = new Date(year, month, 1);
  const startOffset = firstDay.getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];

  for (let i = 0; i < startOffset; i += 1) {
    cells.push(null);
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const dt = new Date(year, month, day);
    cells.push({
      day,
      key: toLocalDateKey(dt),
      date: dt,
    });
  }
  return cells;
}

function ScheduleContestCard({ contest, status, nowMs, isRemoving, onRemove }) {
  const platKey = String(contest.platform || '').toLowerCase();
  const platCfg = PLATFORM_CONFIG[platKey];
  const platformLabel = platCfg ? platCfg.label : (contest.platform?.toUpperCase() || 'CONTEST');
  const contestUrl = resolveContestUrl(contest);
  const titleText =
    typeof contest.name === 'string' && contest.name.trim()
      ? contest.name.trim()
      : 'Untitled Contest';

  let statusText = 'Ended';
  if (status === 'LIVE') {
    statusText = getContestTimeRemaining(contest.startTime, contest.duration, nowMs);
  } else if (status === 'UPCOMING') {
    statusText = getContestCountdown(contest.startTime, nowMs);
  }

  return (
    <article
      className={status === 'LIVE' ? 'contest-live-card' : 'contest-upcoming-card'}
      data-contest-status={status}
    >
      <div className={status === 'LIVE' ? 'contest-live-card__content' : 'contest-upcoming-card__content'}>
        <div
          className={status === 'LIVE' ? 'contest-live-card__header' : 'contest-upcoming-card__header'}
        >
          <div className="contest-upcoming-card__badges">
            {status === 'LIVE' && (
              <span className="contest-live-badge">
                <span className="contest-live-badge__dot" aria-hidden="true" />
                LIVE
              </span>
            )}
            {status === 'UPCOMING' && <Badge variant="warning">Upcoming</Badge>}
            {status === 'PAST' && <Badge variant="neutral">Ended</Badge>}
            <PlatformBadge platform={platKey} label={platformLabel} />
            {contest.type && <Badge variant="secondary">{contest.type}</Badge>}
          </div>
          {contest._id && (
            <Button
              variant="danger"
              size="sm"
              onClick={() => onRemove(contest._id)}
              loading={isRemoving}
              disabled={isRemoving}
              leftIcon={<StarSvg size={13} />}
              title={`Remove ${titleText} from schedule`}
              aria-label={`Remove ${titleText} from schedule`}
            >
              Unstar
            </Button>
          )}
        </div>

        <h3 className={status === 'LIVE' ? 'contest-live-card__title' : 'contest-upcoming-card__title'}>
          {contestUrl ? (
            <a
              href={contestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="contest-card-link"
            >
              <span>{titleText}</span>
              <ExternalLinkSvg size={13} />
            </a>
          ) : (
            titleText
          )}
        </h3>

        <div className={status === 'LIVE' ? 'contest-live-card__meta' : 'contest-upcoming-card__details'}>
          <div className={status === 'LIVE' ? 'contest-live-card__meta-item' : 'contest-upcoming-card__detail'}>
            <CalendarSvg size={14} />
            <span>{formatContestDateTime(contest.startTime)}</span>
          </div>
          <div className={status === 'LIVE' ? 'contest-live-card__meta-item' : 'contest-upcoming-card__detail'}>
            <ClockSvg size={14} />
            <span>{formatContestDuration(contest)}</span>
          </div>
        </div>

        <div className={status === 'LIVE' ? 'contest-live-card__countdown' : 'contest-upcoming-card__countdown'}>
          <span
            className={`contest-countdown ${
              status === 'LIVE'
                ? 'contest-countdown--live'
                : status === 'PAST'
                  ? 'schedule-countdown--past'
                  : ''
            }`.trim()}
          >
            {statusText}
          </span>
        </div>
        <CalendarButtons contest={contest} />
      </div>
    </article>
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
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [selectedDateKey, setSelectedDateKey] = useState(() => toLocalDateKey(new Date()));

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

  const eventsByDate = useMemo(() => {
    const map = new Map();
    const groups = [
      ...live.map((c) => ({ ...c, _groupStatus: 'LIVE' })),
      ...upcoming.map((c) => ({ ...c, _groupStatus: 'UPCOMING' })),
      ...past.map((c) => ({ ...c, _groupStatus: 'PAST' })),
    ];
    for (const item of groups) {
      const parsed = parseValidDate(item.startTime);
      if (!parsed) continue;
      const key = toLocalDateKey(parsed);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return map;
  }, [live, upcoming, past]);

  const monthCells = useMemo(() => buildMonthGrid(calendarMonth), [calendarMonth]);
  const todayKey = toLocalDateKey(new Date(nowMs));
  const selectedDayEvents = eventsByDate.get(selectedDateKey) || [];

  const handlePrevMonth = () => {
    setCalendarMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1));
  };

  const handleNextMonth = () => {
    setCalendarMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1));
  };

  const handleJumpToday = () => {
    const nowDate = new Date();
    setCalendarMonth(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1));
    setSelectedDateKey(toLocalDateKey(nowDate));
  };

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

  const monthTitle = calendarMonth.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="page-heading">My Schedule</h1>
            <p className="section-subtitle">
              Your bookmarked competitive programming contests and daily agenda across platforms.
            </p>
          </div>
          <Button as={Link} to="/contests" variant="secondary" size="sm">
            Discover Contests
          </Button>
        </div>

        {hasLoadedOnce && schedule.length > 0 && (
          <div className="summary-strip" aria-label="Schedule summary">
            <div className="summary-strip__item">
              <span className="summary-strip__label">Bookmarked</span>
              <span className="summary-strip__value">{schedule.length}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Live Now</span>
              <span className="summary-strip__value summary-strip__value--live">{live.length}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Upcoming</span>
              <span className="summary-strip__value">{upcoming.length}</span>
            </div>
            <div className="summary-strip__item">
              <span className="summary-strip__label">Past / Ended</span>
              <span className="summary-strip__value">{past.length}</span>
            </div>
          </div>
        )}

        <ErrorBanner message={error} onRetry={fetchSchedule} retrying={loading} />

        {loading ? (
          <PageLoader label="Loading schedule..." />
        ) : (error && !hasLoadedOnce) ? null : schedule.length === 0 ? (
          <EmptyState
            icon={<CalendarSvg size={32} />}
            title="Your schedule is empty"
            description="Go to the Contests page and click Save on upcoming rounds to build your personal contest agenda."
            action={
              <Button as={Link} to="/contests" variant="primary">
                Browse Contests
              </Button>
            }
          />
        ) : (
          <>
            <section className="schedule-planner" aria-label="Contest calendar and daily agenda">
              <div className="schedule-calendar-card">
                <div className="schedule-calendar-header">
                  <h2 className="schedule-calendar-title">{monthTitle}</h2>
                  <div className="schedule-calendar-controls">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handlePrevMonth}
                      aria-label="Previous month"
                    >
                      <ChevronLeftSvg size={15} />
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={handleJumpToday}
                    >
                      Today
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleNextMonth}
                      aria-label="Next month"
                    >
                      <ChevronRightSvg size={15} />
                    </Button>
                  </div>
                </div>

                <div className="schedule-calendar-weekdays" aria-hidden="true">
                  {WEEKDAY_LABELS.map((label) => (
                    <span key={label} className="schedule-calendar-weekday">
                      {label}
                    </span>
                  ))}
                </div>

                <div className="schedule-calendar-grid" role="group" aria-label={monthTitle}>
                  {monthCells.map((cell, idx) => {
                    if (!cell) {
                      return <div key={`blank-${idx}`} className="schedule-calendar-empty" />;
                    }
                    const dayEvents = eventsByDate.get(cell.key) || [];
                    const isSelected = cell.key === selectedDateKey;
                    const isToday = cell.key === todayKey;

                    return (
                      <button
                        key={cell.key}
                        type="button"
                        onClick={() => setSelectedDateKey(cell.key)}
                        className={`schedule-calendar-day ${
                          isSelected ? 'schedule-calendar-day--selected' : ''
                        } ${isToday ? 'schedule-calendar-day--today' : ''} ${
                          dayEvents.length > 0 ? 'schedule-calendar-day--has-events' : ''
                        }`.trim()}
                        aria-pressed={isSelected}
                        aria-label={`${cell.date.toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}${dayEvents.length > 0 ? `, ${dayEvents.length} contest${dayEvents.length > 1 ? 's' : ''}` : ''}`}
                      >
                        <span className="schedule-calendar-day__num">{cell.day}</span>
                        {dayEvents.length > 0 && (
                          <span className="schedule-calendar-day__dots" aria-hidden="true">
                            {dayEvents.slice(0, 3).map((ev, dotIdx) => (
                              <span
                                key={`${cell.key}-dot-${dotIdx}`}
                                className={`schedule-calendar-dot schedule-calendar-dot--${String(
                                  ev.platform || ''
                                ).toLowerCase()}`}
                              />
                            ))}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="schedule-agenda-card" aria-live="polite">
                <div className="schedule-agenda-header">
                  <div>
                    <h2 className="schedule-agenda-title">Daily Agenda</h2>
                    <p className="schedule-agenda-date">
                      {selectedDateKey
                        ? new Date(`${selectedDateKey}T12:00:00`).toLocaleDateString('en-US', {
                            weekday: 'long',
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                          })
                        : 'Select a date'}
                    </p>
                  </div>
                  <Badge variant="info">
                    {selectedDayEvents.length} event{selectedDayEvents.length === 1 ? '' : 's'}
                  </Badge>
                </div>

                {selectedDayEvents.length === 0 ? (
                  <div className="schedule-agenda-empty">
                    <p>No bookmarked contests on this date.</p>
                    <span className="schedule-agenda-hint">
                      Highlighted calendar dates indicate saved contests.
                    </span>
                  </div>
                ) : (
                  <ul className="schedule-agenda-list">
                    {selectedDayEvents.map((ev, idx) => {
                      const platKey = String(ev.platform || '').toLowerCase();
                      const url = resolveContestUrl(ev);
                      return (
                        <li
                          key={ev.bookmarkId || ev._id || `agenda-${idx}`}
                          className="schedule-agenda-item"
                        >
                          <div className="schedule-agenda-item__top">
                            <PlatformBadge platform={platKey} />
                            <Badge
                              variant={
                                ev._groupStatus === 'LIVE'
                                  ? 'negative'
                                  : ev._groupStatus === 'UPCOMING'
                                    ? 'warning'
                                    : 'neutral'
                              }
                            >
                              {ev._groupStatus === 'LIVE'
                                ? 'Live'
                                : ev._groupStatus === 'UPCOMING'
                                  ? 'Upcoming'
                                  : 'Ended'}
                            </Badge>
                          </div>
                          <div className="schedule-agenda-item__title">
                            {url ? (
                              <a
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="contest-card-link"
                              >
                                <span>{ev.name}</span>
                                <ExternalLinkSvg size={12} />
                              </a>
                            ) : (
                              ev.name
                            )}
                          </div>
                          <div className="schedule-agenda-item__meta">
                            <span>{formatContestDateTime(ev.startTime)}</span>
                            <span>{formatContestDuration(ev)}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>

            {live.length > 0 && (
              <section className="contest-section" id="schedule-live-contests">
                <div className="contest-section-header">
                  <div className="contest-section-header__icon contest-section-header__icon--live" aria-hidden="true">
                    <span className="contest-live-badge__dot" />
                  </div>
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
                  <div className="contest-section-header__icon contest-section-header__icon--upcoming" aria-hidden="true">
                    <CalendarSvg size={18} />
                  </div>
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
                  <div className="contest-section-header__icon contest-section-header__icon--past" aria-hidden="true">
                    <ClockSvg size={18} />
                  </div>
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
    </main>
  );
}
