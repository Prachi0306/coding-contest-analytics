import { getCalendarIcsUrl } from '../api';
import { buildGoogleCalendarUrl, parseValidDate } from '../utils/contestUtils';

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
    <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
      {googleCalUrl && (
        <a
          href={googleCalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn--sm btn--outline"
          style={{ flex: 1, textAlign: 'center', borderColor: '#4285F4', color: '#4285F4' }}
          title={`Add ${contestName} to Google Calendar`}
          aria-label={`Add ${contestName} to Google Calendar`}
        >
          🗓️ Google Cal
        </a>
      )}
      {hasValidIcs && (
        <a
          href={icsUrl}
          download
          className="btn btn--sm btn--outline"
          style={{ flex: 1, textAlign: 'center' }}
          title={`Download .ics calendar file for ${contestName}`}
          aria-label={`Download .ics calendar file for ${contestName}`}
        >
          ⬇️ .ics
        </a>
      )}
    </div>
  );
}
