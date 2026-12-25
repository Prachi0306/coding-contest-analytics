import { getCalendarIcsUrl } from '../api';
import { buildGoogleCalendarUrl, parseValidDate } from '../utils/contestUtils';

function CalendarSvg() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="18" height="18" x="3" y="4" rx="2" />
      <line x1="16" x2="16" y1="2" y2="6" />
      <line x1="8" x2="8" y1="2" y2="6" />
      <line x1="3" x2="21" y1="10" y2="10" />
    </svg>
  );
}

function DownloadSvg() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </svg>
  );
}

export default function CalendarButtons({ contest }) {
  if (!contest || typeof contest !== 'object') {
    return null;
  }

  const contestName =
    typeof contest.name === 'string' && contest.name.trim()
      ? contest.name.trim()
      : 'contest';

  const hasValidStart = Boolean(parseValidDate(contest.startTime));
  const googleCalUrl = buildGoogleCalendarUrl(contest);
  const rawContestId = contest._id || contest.id;
  const icsUrl = rawContestId ? getCalendarIcsUrl(rawContestId) : '';
  const hasValidIcs = Boolean(hasValidStart && icsUrl && icsUrl !== '#');

  if (!googleCalUrl && !hasValidIcs) {
    return null;
  }

  return (
    <div className="calendar-actions">
      {googleCalUrl && (
        <a
          href={googleCalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn--sm btn--outline calendar-actions__btn calendar-actions__btn--google"
          title={`Add ${contestName} to Google Calendar`}
          aria-label={`Add ${contestName} to Google Calendar`}
        >
          <CalendarSvg />
          <span>Google Cal</span>
        </a>
      )}
      {hasValidIcs && (
        <a
          href={icsUrl}
          download
          className="btn btn--sm btn--outline calendar-actions__btn"
          title={`Download .ics calendar file for ${contestName}`}
          aria-label={`Download .ics calendar file for ${contestName}`}
        >
          <DownloadSvg />
          <span>.ics</span>
        </a>
      )}
    </div>
  );
}
