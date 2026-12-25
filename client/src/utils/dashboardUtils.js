export const PLATFORM_COLORS = {
  codeforces: {
    main: 'var(--color-codeforces-text)',
    stroke: 'var(--chart-codeforces)',
    bg: 'var(--color-codeforces-bg)',
    border: 'var(--color-codeforces-border)',
    label: 'Codeforces',
  },
  leetcode: {
    main: 'var(--color-leetcode)',
    stroke: 'var(--chart-leetcode)',
    bg: 'var(--color-leetcode-bg)',
    border: 'var(--color-leetcode-border)',
    label: 'LeetCode',
  },
  codechef: {
    main: 'var(--color-codechef-text)',
    stroke: 'var(--chart-codechef)',
    bg: 'var(--color-codechef-bg)',
    border: 'var(--color-codechef-border)',
    label: 'CodeChef',
  },
};

export const DONUT_COLORS = [
  'var(--chart-codeforces)',
  'var(--chart-leetcode)',
  'var(--chart-codechef)',
  'var(--accent-green)',
  'var(--accent-red)',
  'var(--accent-yellow)',
  'var(--accent-orange)',
  'var(--accent-primary)',
];

export function buildDashboardHandlesKey(user) {
  if (!user || typeof user !== 'object') return '';
  const ph = user.platformHandles || {};
  const legacy = user.handles || {};
  return JSON.stringify({
    codeforces: String(ph.codeforces || legacy.codeforces || '').trim().toLowerCase(),
    leetcode: String(ph.leetcode || legacy.leetcode || '').trim().toLowerCase(),
    codechef: String(ph.codechef || '').trim().toLowerCase(),
  });
}

export function formatSyncTimestamp(isoString) {
  if (!isoString) return 'Not synced yet';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'Not synced yet';
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function interpretSyncResponse(data) {
  const payload = data && typeof data === 'object' ? data : {};
  const queued = Array.isArray(payload.queuedPlatforms) ? payload.queuedPlatforms : [];
  const newlyQueued = Array.isArray(payload.newlyQueuedPlatforms) ? payload.newlyQueuedPlatforms : [];
  const alreadyRunning = Array.isArray(payload.alreadyRunningPlatforms) ? payload.alreadyRunningPlatforms : [];
  const synced = Array.isArray(payload.syncedPlatforms) ? payload.syncedPlatforms : [];
  const failed = Array.isArray(payload.failedPlatforms) ? payload.failedPlatforms : [];
  const hasFailures = Boolean(payload.partial || failed.length > 0);

  if (queued.length > 0) {
    const onlyAlreadyRunning = newlyQueued.length === 0 && alreadyRunning.length > 0;
    if (hasFailures) {
      return {
        shouldPoll: true,
        banner: {
          variant: 'warning',
          title: 'Background sync running with partial failures',
          message: `Queued: ${queued.join(', ')}. Failed: ${failed.map((f) => `${f.platform} (${f.error})`).join('; ')}.`,
        },
      };
    }

    return {
      shouldPoll: true,
      banner: {
        variant: 'info',
        title: onlyAlreadyRunning ? 'Sync already running in background' : 'Sync queued in background',
        message:
          payload.message ||
          `Checking status for ${queued.join(', ')}. Stats will refresh automatically once finished.`,
      },
    };
  }

  if (hasFailures) {
    return {
      shouldPoll: false,
      banner: {
        variant: 'warning',
        title: 'Sync completed with partial failures',
        message: `${synced.length > 0 ? `Synced: ${synced.join(', ')}. ` : ''}Failed: ${failed.map((f) => `${f.platform} (${f.error})`).join('; ')}.`,
      },
    };
  }

  if (synced.length > 0) {
    return {
      shouldPoll: false,
      banner: {
        variant: 'success',
        title: 'Sync complete',
        message: `Updated stats for ${synced.join(', ')}.`,
      },
    };
  }

  return {
    shouldPoll: false,
    banner: {
      variant: 'info',
      title: 'Sync status updated',
      message: payload.message || 'No changes were returned by platform sync.',
    },
  };
}

export function formatSyncError(err) {
  const status = err?.status;
  const rawMessage = typeof err?.message === 'string' && err.message.trim()
    ? err.message.trim()
    : 'Sync failed';

  if (status === 429) {
    return {
      variant: 'warning',
      title: 'Sync rate limit reached',
      message: rawMessage,
    };
  }

  if (status === 503) {
    return {
      variant: 'error',
      title: 'Platform sync unavailable',
      message: rawMessage,
    };
  }

  return {
    variant: 'error',
    title: 'Sync failed',
    message: rawMessage,
  };
}

export function hasActiveBackgroundSync(profileData) {
  if (!profileData || typeof profileData !== 'object') return false;
  if (profileData.refreshing) return true;
  const metaMap = profileData.platformSyncStatus || {};
  return Object.values(metaMap).some(
    (entry) => entry && (entry.status === 'queued' || entry.status === 'syncing')
  );
}

export function computeDashboardDerivedData(platforms = [], leaderboard = [], user = null) {
  const allEvents = [];
  for (const p of platforms) {
    for (const c of p?.contests || []) {
      if (!c?.timestamp) continue;
      const ts = new Date(c.timestamp).getTime();
      if (!Number.isFinite(ts)) continue;
      const rawRating = c.rating !== undefined && c.rating !== null ? c.rating : c.newRating;
      const numericRating =
        rawRating !== undefined && rawRating !== null && Number.isFinite(Number(rawRating))
          ? Number(rawRating)
          : null;

      allEvents.push({
        platform: p.platform,
        timestamp: ts,
        rating: numericRating,
        contestName: c.contestName || 'Unknown Contest',
        rank: typeof c.rank === 'number' && Number.isFinite(c.rank) ? c.rank : null,
        contestId: c.contestId || c._id || '',
      });
    }
  }

  allEvents.sort((a, b) => a.timestamp - b.timestamp);

  const ratedEvents = allEvents.filter((e) => e.rating !== null);
  const spansMultipleYears =
    ratedEvents.length > 1 &&
    new Date(ratedEvents[0].timestamp).getFullYear() !==
      new Date(ratedEvents[ratedEvents.length - 1].timestamp).getFullYear();

  const chartData = [];
  const lastRatings = { codeforces: null, leetcode: null, codechef: null };
  const ratedCountByPlatform = { codeforces: 0, leetcode: 0, codechef: 0 };

  for (const event of ratedEvents) {
    lastRatings[event.platform] = event.rating;
    if (ratedCountByPlatform[event.platform] !== undefined) {
      ratedCountByPlatform[event.platform] += 1;
    }

    const d = new Date(event.timestamp);
    chartData.push({
      timestamp: event.timestamp,
      name: d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        ...(spansMultipleYears ? { year: '2-digit' } : {}),
      }),
      fullDate: d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }),
      codeforces: lastRatings.codeforces,
      leetcode: lastRatings.leetcode,
      codechef: lastRatings.codechef,
    });
  }

  const recentContests = [...allEvents].reverse().slice(0, 8);

  const contestsPerPlatform = platforms
    .map((p) => ({
      name: PLATFORM_COLORS[p.platform]?.label || p.platform,
      value: (p.contests || []).length,
      platform: p.platform,
    }))
    .filter((d) => d.value > 0);

  const totalContests = platforms.reduce((sum, p) => sum + (p.contests || []).length, 0);

  const activeUserId = user?.id || user?._id;
  const matchedLeader = activeUserId
    ? leaderboard.find((u) => String(u.userId) === String(activeUserId))
    : null;
  const userRank = matchedLeader
    ? (Number.isInteger(Number(matchedLeader.rank)) && Number(matchedLeader.rank) > 0
      ? Number(matchedLeader.rank)
      : leaderboard.findIndex((u) => String(u.userId) === String(activeUserId)) + 1)
    : 0;

  const numericMaxRatings = platforms
    .map((p) => p.maxRating)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const maxRating = numericMaxRatings.length > 0 ? Math.max(...numericMaxRatings) : null;

  const positiveRanks = allEvents
    .map((e) => e.rank)
    .filter((r) => typeof r === 'number' && Number.isFinite(r) && r > 0);
  const bestRank = positiveRanks.length > 0 ? Math.min(...positiveRanks) : null;

  return {
    allEvents,
    chartData,
    ratedCountByPlatform,
    recentContests,
    contestsPerPlatform,
    totalContests,
    ratedContestsCount: ratedEvents.length,
    bestRank,
    userRank,
    maxRating,
  };
}
