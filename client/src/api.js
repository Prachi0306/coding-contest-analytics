import axios from 'axios';

export const API_BASE_URL = (import.meta.env.VITE_API_URL || '/api').replace(/\/+$/, '');

export const getBackendOrigin = () => {
  if (/^https?:\/\//i.test(API_BASE_URL)) {
    try {
      return new URL(API_BASE_URL).origin;
    } catch {
      return API_BASE_URL.replace(/\/api\/?$/, '');
    }
  }
  return '';
};

export const getCalendarIcsUrl = (contestId) => {
  if (!contestId) return '#';
  return `${API_BASE_URL}/calendar/${encodeURIComponent(contestId)}`;
};

export const resolveAssetUrl = (assetUrl) => {
  if (!assetUrl || typeof assetUrl !== 'string') return '';
  const trimmed = assetUrl.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    const origin = getBackendOrigin();
    return origin ? `${origin}${trimmed}` : trimmed;
  }
  return trimmed;
};

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: { 'Content-Type': 'application/json' },
  timeout: 60000,
});

const INTENTIONAL_AUTH_401_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/resend-verification',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/change-password',
];

const AUTH_PAGE_PATHS = [
  '/login',
  '/register',
  '/verify-email',
  '/forgot-password',
  '/reset-password',
];

const PUBLIC_BROWSE_PATHS = ['/', '/contests', '/leaderboard'];

export const sanitizeRedirectPath = (rawTarget, fallback = '/dashboard') => {
  if (typeof rawTarget !== 'string') return fallback;
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\\]/.test(trimmed)) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;

  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return fallback;
    const normalizedPathname = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
    if (!normalizedPathname.startsWith('/')) return fallback;

    const isAuthRoute = AUTH_PAGE_PATHS.some(
      (p) => normalizedPathname === p || normalizedPathname.startsWith(`${p}/`)
    );
    if (isAuthRoute) return fallback;

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
};

let unauthorizedHandler = null;
let isRedirectingToLogin = false;

export const setUnauthorizedHandler = (handler) => {
  unauthorizedHandler = typeof handler === 'function' ? handler : null;
};

export const resetAuthRedirectState = () => {
  isRedirectingToLogin = false;
};

const getRequestPathname = (url) => {
  if (!url || typeof url !== 'string') return '';
  try {
    if (/^https?:\/\//i.test(url)) {
      return new URL(url).pathname.replace(/\/+$/, '');
    }
  } catch {
    // Fall back to string normalization
  }
  return url.split('?')[0].split('#')[0].replace(/\/+$/, '');
};

const isIntentionalAuthFailure = (url) => {
  const path = getRequestPathname(url);
  return INTENTIONAL_AUTH_401_PATHS.some((p) => path === p || path.endsWith(p));
};

const isProfileCheckRequest = (url) => {
  const path = getRequestPathname(url);
  return path === '/auth/me' || path.endsWith('/auth/me');
};

const readTokenFromStorage = (storage) => {
  try {
    const raw = storage?.getItem('token');
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return '';
    return trimmed;
  } catch {
    return '';
  }
};

const getSafeToken = () => {
  if (typeof window === 'undefined') return '';
  return (
    readTokenFromStorage(window.localStorage) ||
    readTokenFromStorage(window.sessionStorage)
  );
};

const clearAuthFallback = () => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem('token');
    window.localStorage.removeItem('user');
  } catch {
    // Ignore storage access restrictions
  }
  try {
    window.sessionStorage.removeItem('token');
    window.sessionStorage.removeItem('user');
  } catch {
    // Ignore storage access restrictions
  }
};

api.interceptors.request.use((config) => {
  const token = getSafeToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res.data,
  (error) => {
    const message =
      error.response?.data?.message || error.message || 'Something went wrong';
    const status = error.response?.status;

    if (status === 401 && !isIntentionalAuthFailure(error.config?.url)) {
      if (unauthorizedHandler) {
        unauthorizedHandler();
      } else {
        clearAuthFallback();
      }

      if (typeof window !== 'undefined') {
        const currentPathname = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
        const onAuthPage = AUTH_PAGE_PATHS.some(
          (p) => currentPathname === p || currentPathname.startsWith(`${p}/`)
        );
        const onPublicBrowseWithProfileCheck =
          isProfileCheckRequest(error.config?.url) &&
          PUBLIC_BROWSE_PATHS.includes(currentPathname);

        if (!onAuthPage && !onPublicBrowseWithProfileCheck && !isRedirectingToLogin) {
          isRedirectingToLogin = true;
          const returnUrl = `${window.location.pathname}${window.location.search || ''}${window.location.hash || ''}`;
          const target =
            returnUrl && returnUrl !== '/' && !returnUrl.startsWith('/login')
              ? `/login?redirect=${encodeURIComponent(returnUrl)}`
              : '/login';
          window.location.href = target;
        }
      }
    }

    return Promise.reject({ message, status });
  }
);

export const authAPI = {
  register: (data) => api.post('/auth/register', data),
  login: (data) => api.post('/auth/login', data),
  getProfile: () => api.get('/auth/me'),
  changePassword: (data) => api.put('/auth/change-password', data),
  updateUsername: (data) => api.put('/auth/username', data),
  updateAvatar: (data) => api.put('/auth/avatar', data),
  verifyEmail: (data) => api.post('/auth/verify-email', data),
  resendVerification: (data) => api.post('/auth/resend-verification', data),
  forgotPassword: (data) => api.post('/auth/forgot-password', data),
  resetPassword: (data) => api.post('/auth/reset-password', data),
};

export const platformsAPI = {
  getProfile: () => api.get('/platforms/profile'),
  getStatus: () => api.get('/platforms/status'),
  connect: (data) => api.post('/platforms/connect', data),
};

export const contestAPI = {
  getContests: (params) => api.get('/contests', { params }),
  getCategorizedContests: (params) => api.get('/contests/categorized', { params }),
  getContestById: (id, platform) =>
    api.get(`/contests/${id}`, { params: { platform } }),
  getContestStats: () => api.get('/contests/stats'),
};

export const scheduleAPI = {
  getSchedule: () => api.get('/schedule'),
  addBookmark: (contestId) => api.post('/schedule/star', { contestId }),
  removeBookmark: (contestId) => api.delete('/schedule/unstar', { data: { contestId } }),
};

export const statsAPI = {
  getRatingHistory: (platform) =>
    api.get('/stats/rating-history', { params: { platform } }),
  getSummary: (platform) =>
    api.get('/stats/summary', { params: { platform } }),
  getContestHistory: (params) =>
    api.get('/stats/contest-history', { params }),
  getLatestRating: (platform) =>
    api.get('/stats/latest-rating', { params: { platform } }),
  getCodeforcesProfile: () => api.get('/stats/codeforces-profile'),
  getLeaderboard: (params) =>
    api.get('/leaderboard', { params }),
};

export const syncAPI = {
  syncContests: () => api.post('/sync/contests'),
  syncMyRatings: () => api.post('/sync/my-ratings'),
};

export const upsolveAPI = {
  getUpsolveList: (contestId) => api.get(`/upsolve/${contestId}`),
  updateSolveStatus: (contestId, problemId, data) =>
    api.put(`/upsolve/${contestId}/${problemId}`, data),
  getStats: () => api.get('/upsolve/stats'),
  getContests: () => api.get('/upsolve/contests'),
  getRecommendations: (params) => api.get('/upsolve/recommendations', { params }),
  syncContest: (contestId, platform = 'codeforces') =>
    api.post(`/upsolve/sync/${contestId}`, { platform }, { params: { platform } }),
};

export default api;
