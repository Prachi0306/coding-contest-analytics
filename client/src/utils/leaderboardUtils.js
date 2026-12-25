export const LEADERBOARD_PLATFORMS = {
  codeforces: { label: 'Codeforces', color: 'var(--color-codeforces-text)' },
  leetcode: { label: 'LeetCode', color: 'var(--color-leetcode)' },
  codechef: { label: 'CodeChef', color: 'var(--color-codechef-text)' },
};

export const LEADERBOARD_SORT_OPTIONS = [
  { value: 'rating', label: 'Rating' },
  { value: 'max', label: 'Max Rating' },
  { value: 'contests', label: 'Contests' },
];

export function formatRatingValue(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return '—';
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return '—';
  }
  return num.toLocaleString('en-US');
}

export function formatRatingDelta(delta) {
  if (delta === null || delta === undefined || valueIsInvalid(delta)) {
    return { text: '—', tone: 'muted' };
  }
  const num = Number(delta);
  if (num > 0) {
    return { text: `+${num}`, tone: 'positive' };
  }
  if (num < 0) {
    return { text: `${num}`, tone: 'negative' };
  }
  return { text: '0', tone: 'muted' };
}

function valueIsInvalid(val) {
  if (typeof val === 'boolean' || val === '') return true;
  return !Number.isFinite(Number(val));
}

export function resolveDisplayRank(entry, fallbackRank = 1) {
  const serverRank = Number(entry?.rank);
  if (Number.isInteger(serverRank) && serverRank > 0) {
    return serverRank;
  }
  const fb = Number(fallbackRank);
  return Number.isInteger(fb) && fb > 0 ? fb : 1;
}

export function getRankBadgeClass(rank) {
  if (rank === 1) return 'gold';
  if (rank === 2) return 'silver';
  if (rank === 3) return 'bronze';
  return '';
}

export function getUserInitials(username) {
  if (typeof username !== 'string' || !username.trim()) {
    return '?';
  }
  return username.trim().charAt(0).toUpperCase();
}

export function getStoredActiveUserId() {
  if (typeof window === 'undefined') return '';
  const readFrom = (storage) => {
    try {
      if (!storage) return '';
      const token = storage.getItem('token');
      if (typeof token !== 'string' || !token.trim() || token === 'null' || token === 'undefined') {
        return '';
      }
      const rawUser = storage.getItem('user');
      if (!rawUser) return '';
      const parsed = JSON.parse(rawUser);
      const id = parsed?.id || parsed?._id;
      return id ? String(id) : '';
    } catch {
      return '';
    }
  };
  return readFrom(window.localStorage) || readFrom(window.sessionStorage);
}

export function formatLeaderboardResponse(responseData, requestedPage = 1, requestedLimit = 20) {
  const payload = responseData && typeof responseData === 'object' ? responseData : {};
  const entries = Array.isArray(payload.leaderboard) ? payload.leaderboard : [];
  const rawPag = payload.pagination && typeof payload.pagination === 'object' ? payload.pagination : {};

  const limit = Math.max(1, Number(rawPag.limit) || requestedLimit || 20);
  const page = Math.max(1, Number(rawPag.page) || requestedPage || 1);
  const total =
    typeof rawPag.total === 'number' && Number.isFinite(rawPag.total)
      ? rawPag.total
      : (typeof payload.total === 'number' && Number.isFinite(payload.total)
          ? payload.total
          : entries.length);
  const totalPages =
    typeof rawPag.totalPages === 'number' && Number.isFinite(rawPag.totalPages)
      ? Math.max(1, rawPag.totalPages)
      : Math.max(1, Math.ceil(total / limit));

  return {
    entries,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasPrevPage: page > 1 && total > 0,
      hasNextPage: page < totalPages,
    },
  };
}
