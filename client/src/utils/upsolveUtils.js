import { resolveContestUrl } from './contestUtils';

export const UPSOLVE_PLATFORMS = [
  { key: 'codeforces', label: 'Codeforces', icon: '🟣', color: '#a78bfa' },
  { key: 'leetcode', label: 'LeetCode', icon: '🟡', color: '#f0a030' },
  { key: 'codechef', label: 'CodeChef', icon: '🔵', color: '#22d3ee' },
];

export const UPSOLVE_RECOMMENDATION_PLATFORM_OPTIONS = [
  { value: 'all', label: 'All Platforms', icon: '🌐' },
  { value: 'codeforces', label: 'Codeforces', icon: '🟣' },
  { value: 'leetcode', label: 'LeetCode', icon: '🟡' },
  { value: 'codechef', label: 'CodeChef', icon: '🔵' },
];

export const UPSOLVE_STATUS_OPTIONS = [
  { value: 'all', label: 'Unsolved & Unattempted' },
  { value: 'unsolved', label: 'Attempted & Unsolved' },
  { value: 'unattempted', label: 'Unattempted Only' },
];

export const UPSOLVE_DIFFICULTY_OPTIONS = [
  { value: '', label: 'All Difficulties' },
  { value: 'easy', label: 'Easy (< 1200)' },
  { value: 'medium', label: 'Medium (1200 - 1799)' },
  { value: 'hard', label: 'Hard (1800+)' },
  { value: 'unrated', label: 'Unrated' },
];

export const UPSOLVE_SORT_OPTIONS = [
  { value: 'priority', label: 'Recommended Priority' },
  { value: 'difficulty_asc', label: 'Difficulty: Low to High' },
  { value: 'difficulty_desc', label: 'Difficulty: High to Low' },
  { value: 'recent', label: 'Most Recent Contest' },
];

export function filterEndedContests(contests = [], nowMs = Date.now()) {
  return (Array.isArray(contests) ? contests : []).filter((c) => {
    if (!c || !c.startTime) return false;
    const startMs = new Date(c.startTime).getTime();
    if (!Number.isFinite(startMs)) return false;
    const durSec = Number(c.duration);
    const validDur = Number.isFinite(durSec) && durSec >= 0 ? durSec : 0;
    return startMs + validDur * 1000 <= nowMs;
  });
}

export function resolveProblemUrl(problem, contest) {
  if (problem && typeof problem.url === 'string' && /^https?:\/\//i.test(problem.url.trim())) {
    return problem.url.trim();
  }
  const platform = String(problem?.platform || contest?.platform || '').trim().toLowerCase();
  const extContestId = contest?.contestId !== undefined && contest?.contestId !== null
    ? String(contest.contestId).trim()
    : (problem?.externalContestId ? String(problem.externalContestId).trim() : '');
  const probId = problem?.problemId || problem?.index || '';
  if (!extContestId || !probId) {
    return '';
  }
  if (platform === 'codeforces') {
    return `https://codeforces.com/contest/${encodeURIComponent(extContestId)}/problem/${encodeURIComponent(String(probId))}`;
  }
  if (platform === 'codechef') {
    return `https://www.codechef.com/${encodeURIComponent(extContestId)}/problems/${encodeURIComponent(String(probId))}`;
  }
  return '';
}

export function mergeTrackedContests(fetchedContests = [], syncedContestDoc = null, extraContests = []) {
  const list = Array.isArray(fetchedContests) ? [...fetchedContests] : [];
  const seen = new Set(list.filter((c) => c && c._id).map((c) => String(c._id)));

  if (Array.isArray(extraContests)) {
    for (const c of extraContests) {
      if (c && c._id && !seen.has(String(c._id))) {
        seen.add(String(c._id));
        list.push(c);
      }
    }
  }

  if (
    syncedContestDoc &&
    syncedContestDoc._id &&
    !seen.has(String(syncedContestDoc._id))
  ) {
    list.unshift(syncedContestDoc);
  }
  return list;
}

export function resolveSafeContestLink(contest) {
  return resolveContestUrl(contest);
}
