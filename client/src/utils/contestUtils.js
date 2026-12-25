export const PLATFORM_CONFIG = {
  all: { label: 'All Platforms', color: 'var(--text-secondary)' },
  codeforces: { label: 'Codeforces', color: 'var(--color-codeforces-text)' },
  leetcode: { label: 'LeetCode', color: 'var(--color-leetcode)' },
  codechef: { label: 'CodeChef', color: 'var(--color-codechef-text)' },
};

const CONTEST_TYPE_OPTIONS_BY_PLATFORM = {
  codeforces: [
    { value: '', label: 'All Types' },
    { value: 'CF', label: 'CF' },
    { value: 'ICPC', label: 'ICPC' },
    { value: 'IOI', label: 'IOI' },
    { value: 'OTHER', label: 'Other' },
  ],
  leetcode: [
    { value: '', label: 'All Types' },
    { value: 'Weekly Contest', label: 'Weekly Contest' },
    { value: 'Biweekly Contest', label: 'Biweekly Contest' },
    { value: 'OTHER', label: 'Other' },
  ],
  codechef: [
    { value: '', label: 'All Types' },
    { value: 'Starters', label: 'Starters' },
    { value: 'Cook-Off', label: 'Cook-Off' },
    { value: 'Lunchtime', label: 'Lunchtime' },
    { value: 'Long Challenge', label: 'Long Challenge' },
    { value: 'DSA Challenge', label: 'DSA Challenge' },
    { value: 'Placement Prep', label: 'Placement Prep' },
    { value: 'OTHER', label: 'Other' },
  ],
};

export function getContestTypeOptions(platform) {
  const key = String(platform || '').trim().toLowerCase();
  return CONTEST_TYPE_OPTIONS_BY_PLATFORM[key] || [];
}

export function isValidContestTypeForPlatform(platform, typeValue) {
  if (!typeValue) return true;
  const options = getContestTypeOptions(platform);
  return options.some((opt) => opt.value === typeValue);
}

export function parseValidDate(value) {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    value === 0 ||
    value === '0' ||
    typeof value === 'boolean'
  ) {
    return null;
  }
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatContestDuration(contestOrSeconds) {
  if (contestOrSeconds && typeof contestOrSeconds === 'object') {
    if (typeof contestOrSeconds.durationFormatted === 'string' && contestOrSeconds.durationFormatted.trim()) {
      return contestOrSeconds.durationFormatted.trim();
    }
    return formatContestDuration(contestOrSeconds.duration);
  }

  const seconds = Number(contestOrSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 'N/A';
  }
  const totalMinutes = Math.floor(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

export function formatContestDate(dateStr) {
  const d = parseValidDate(dateStr);
  if (!d) return 'N/A';
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatContestDateTime(dateStr, { includeTimeZone = true } = {}) {
  const d = parseValidDate(dateStr);
  if (!d) return 'N/A';
  const opts = {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };
  if (includeTimeZone) {
    opts.timeZoneName = 'short';
  }
  return d.toLocaleString('en-US', opts);
}

export function formatLastSyncedAt(isoString) {
  const d = parseValidDate(isoString);
  if (!d) return 'Not synced yet';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

export function getContestTimeRemaining(startTime, durationSec, nowMs = Date.now()) {
  const start = parseValidDate(startTime);
  if (!start) return 'N/A';

  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) {
    return 'Live';
  }

  const endMs = start.getTime() + duration * 1000;
  const diff = endMs - nowMs;
  if (diff <= 0) return 'Ending soon...';

  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  const s = Math.floor((diff % 60000) / 1000);
  if (h > 0) return `${h}h ${m}m ${s}s remaining`;
  if (m > 0) return `${m}m ${s}s remaining`;
  return `${s}s remaining`;
}

export function getContestCountdown(startTime, nowMs = Date.now()) {
  const start = parseValidDate(startTime);
  if (!start) return 'Date TBA';

  const diff = start.getTime() - nowMs;
  if (diff <= 0) return 'Starting now!';
  if (diff < 60000) {
    const secs = Math.ceil(diff / 1000);
    return secs <= 15 ? 'Starting soon!' : `Starts in ${secs}s`;
  }

  const days = Math.floor(diff / 86400000);
  const h = Math.floor((diff % 86400000) / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  if (days > 0) return `Starts in ${days}d ${h}h`;
  if (h > 0) return `Starts in ${h}h ${m}m`;
  return `Starts in ${m}m`;
}

export function resolveContestUrl(contest) {
  if (!contest || typeof contest !== 'object') return '';

  if (typeof contest.url === 'string' && /^https?:\/\//i.test(contest.url.trim())) {
    return contest.url.trim();
  }

  const platform = String(contest.platform || '').trim().toLowerCase();
  const contestId =
    contest.contestId !== undefined && contest.contestId !== null
      ? String(contest.contestId).trim()
      : '';

  if (!contestId) return '';

  if (platform === 'codeforces') {
    return `https://codeforces.com/contest/${encodeURIComponent(contestId)}`;
  }
  if (platform === 'leetcode') {
    return `https://leetcode.com/contest/${encodeURIComponent(contestId)}`;
  }
  if (platform === 'codechef') {
    return `https://www.codechef.com/${encodeURIComponent(contestId)}`;
  }

  return '';
}

export function interpretContestSyncResult(responseData) {
  const payload = responseData && typeof responseData === 'object' ? responseData : {};
  const status = String(payload.status || '').toLowerCase();
  const errors = Array.isArray(payload.errors) ? payload.errors : [];

  if (status === 'success') {
    return {
      variant: 'success',
      shouldRefresh: true,
      message: 'Contests synced from platforms.',
    };
  }

  if (status === 'partial') {
    const failedNames = errors
      .map((e) => (e?.platform ? e.platform : null))
      .filter(Boolean)
      .join(', ');
    return {
      variant: 'warning',
      shouldRefresh: true,
      message: failedNames
        ? `Contests partially synced (failed: ${failedNames}).`
        : 'Contests synced with partial platform warnings.',
    };
  }

  if (status === 'skipped') {
    return {
      variant: 'info',
      shouldRefresh: false,
      message: payload.reason || 'Contest sync skipped because one is already in progress.',
    };
  }

  if (status === 'failed') {
    return {
      variant: 'error',
      shouldRefresh: false,
      message: 'Contest sync failed across all platforms. Please try again later.',
    };
  }

  return {
    variant: 'info',
    shouldRefresh: true,
    message: 'Contest sync finished.',
  };
}

export function formatContestSyncError(err) {
  const msg = typeof err?.message === 'string' && err.message.trim()
    ? err.message.trim()
    : 'Failed to sync contests.';
  if (err?.status === 429) {
    return { variant: 'warning', message: msg };
  }
  return { variant: 'error', message: msg };
}

export function buildGoogleCalendarUrl(contest) {
  if (!contest || typeof contest !== 'object') return '';
  const startTime = parseValidDate(contest.startTime);
  if (!startTime) return '';

  const parsedDur = Number(contest.duration);
  const durationSec = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : 0;
  const endTime = new Date(startTime.getTime() + durationSec * 1000);
  const formatGCalDate = (d) => d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

  const contestUrl = resolveContestUrl(contest);
  const platformLabel = PLATFORM_CONFIG[String(contest.platform || '').toLowerCase()]?.label
    || contest.platform
    || 'N/A';

  const detailLines = [`Platform: ${platformLabel}`];
  if (contestUrl) detailLines.push(`URL: ${contestUrl}`);
  detailLines.push('', 'Generated by Coding Contest Analytics Platform');

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: (typeof contest.name === 'string' && contest.name.trim()) ? contest.name.trim() : 'Coding Contest',
    dates: `${formatGCalDate(startTime)}/${formatGCalDate(endTime)}`,
    details: detailLines.join('\n'),
  });

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export function classifyScheduleContest(contest, nowMs = Date.now()) {
  if (!contest || typeof contest !== 'object') return 'PAST';
  if (contest.phase === 'FINISHED') return 'PAST';

  const start = parseValidDate(contest.startTime);
  if (start) {
    const startMs = start.getTime();
    const parsedDur = Number(contest.duration);
    const durationSec = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : 0;
    const endMs = startMs + durationSec * 1000;

    if (nowMs < startMs) return 'UPCOMING';
    if (nowMs < endMs) return 'LIVE';
    return 'PAST';
  }

  const backendStatus = String(contest.contestStatus || '').toUpperCase();
  if (backendStatus === 'LIVE' || backendStatus === 'UPCOMING' || backendStatus === 'PAST') {
    return backendStatus;
  }
  return 'PAST';
}

export function partitionScheduleContests(contests = [], nowMs = Date.now()) {
  const live = [];
  const upcoming = [];
  const past = [];

  for (const contest of Array.isArray(contests) ? contests : []) {
    if (!contest || typeof contest !== 'object') continue;
    const status = classifyScheduleContest(contest, nowMs);
    const start = parseValidDate(contest.startTime);
    const sortMs = start ? start.getTime() : Number.MAX_SAFE_INTEGER;
    const item = { ...contest, resolvedStatus: status, _sortMs: sortMs };

    if (status === 'LIVE') live.push(item);
    else if (status === 'UPCOMING') upcoming.push(item);
    else past.push(item);
  }

  const byTimeAsc = (a, b) => {
    if (a._sortMs !== b._sortMs) return a._sortMs - b._sortMs;
    return String(a._id || a.bookmarkId || '').localeCompare(String(b._id || b.bookmarkId || ''));
  };

  live.sort(byTimeAsc);
  upcoming.sort(byTimeAsc);
  past.sort(byTimeAsc);

  const stripSortKey = ({ _sortMs, ...rest }) => rest;
  return {
    live: live.map(stripSortKey),
    upcoming: upcoming.map(stripSortKey),
    past: past.map(stripSortKey),
  };
}
