import { create } from 'zustand';
import { authAPI, resetAuthRedirectState, setUnauthorizedHandler } from '../api';

const isValidStoredUser = (candidate) => {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return false;
  }
  return Boolean(
    (typeof candidate.id === 'string' && candidate.id.trim()) ||
      (typeof candidate._id === 'string' && candidate._id.trim()) ||
      (typeof candidate.email === 'string' && candidate.email.trim()) ||
      (typeof candidate.username === 'string' && candidate.username.trim())
  );
};

const getBrowserStorage = (kind) => {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
};

const hasStorageKeys = (storage) => {
  if (!storage) return false;
  try {
    return storage.getItem('token') !== null || storage.getItem('user') !== null;
  } catch {
    return false;
  }
};

const readStoredTokenFrom = (storage) => {
  if (!storage) return null;
  try {
    const raw = storage.getItem('token');
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;
    return trimmed;
  } catch {
    return null;
  }
};

const readStoredUserFrom = (storage) => {
  if (!storage) return null;
  try {
    const raw = storage.getItem('user');
    if (!raw || typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw);
    return isValidStoredUser(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const resolveActiveStorageKind = () => {
  const local = getBrowserStorage('local');
  if (readStoredTokenFrom(local)) return 'local';
  const session = getBrowserStorage('session');
  if (readStoredTokenFrom(session)) return 'session';
  return 'local';
};

const readStoredToken = () => {
  const local = getBrowserStorage('local');
  const session = getBrowserStorage('session');
  return readStoredTokenFrom(local) || readStoredTokenFrom(session);
};

const readStoredUser = () => {
  const local = getBrowserStorage('local');
  const session = getBrowserStorage('session');
  if (readStoredTokenFrom(local)) {
    return readStoredUserFrom(local);
  }
  if (readStoredTokenFrom(session)) {
    return readStoredUserFrom(session);
  }
  return null;
};

const hasAnyAuthStorageKey = () => {
  return (
    hasStorageKeys(getBrowserStorage('local')) ||
    hasStorageKeys(getBrowserStorage('session'))
  );
};

const clearSpecificStorage = (storage) => {
  if (!storage) return;
  try {
    storage.removeItem('token');
    storage.removeItem('user');
  } catch {
    // Ignore storage access restrictions
  }
};

const clearAuthStorage = () => {
  clearSpecificStorage(getBrowserStorage('local'));
  clearSpecificStorage(getBrowserStorage('session'));
};

const persistAuthStorage = (token, user, { rememberMe } = {}) => {
  const targetKind =
    typeof rememberMe === 'boolean'
      ? (rememberMe ? 'local' : 'session')
      : resolveActiveStorageKind();

  const targetStorage = getBrowserStorage(targetKind);
  const otherStorage = getBrowserStorage(targetKind === 'local' ? 'session' : 'local');

  if (typeof rememberMe === 'boolean') {
    clearSpecificStorage(otherStorage);
  }

  if (!targetStorage) return;
  try {
    if (typeof token === 'string' && token.trim()) {
      targetStorage.setItem('token', token.trim());
    }
    if (isValidStoredUser(user)) {
      targetStorage.setItem('user', JSON.stringify(user));
    }
  } catch {
    // Ignore storage access restrictions
  }
};

const getInitialAuthState = () => {
  const token = readStoredToken();
  const storedUser = readStoredUser();

  if (!token) {
    return { user: null, loading: false };
  }

  return {
    user: storedUser,
    loading: !storedUser,
  };
};

let inFlightCheckAuth = null;

const initialState = getInitialAuthState();

const useAuthStore = create((set) => ({
  user: initialState.user,
  loading: initialState.loading,
  authCheckFailed: false,

  setLoading: (loading) => set({ loading }),

  clearAuth: () => {
    clearAuthStorage();
    set({ user: null, loading: false, authCheckFailed: false });
  },

  checkAuth: async () => {
    if (inFlightCheckAuth) {
      return inFlightCheckAuth;
    }

    const run = async () => {
      const token = readStoredToken();

      if (token) {
        try {
          const res = await authAPI.getProfile();
          const user = res?.data?.user;
          if (!isValidStoredUser(user)) {
            clearAuthStorage();
            set({ user: null, loading: false, authCheckFailed: false });
            return;
          }
          persistAuthStorage(token, user);
          set({ user, loading: false, authCheckFailed: false });
        } catch (error) {
          if (error?.status === 401) {
            clearAuthStorage();
            set({ user: null, loading: false, authCheckFailed: false });
          } else {
            // Preserve cached credentials on network errors, timeouts, 429, 5xx,
            // and non-401 4xx responses while keeping in-memory user unauthenticated.
            set({ user: null, loading: false, authCheckFailed: true });
          }
        }
      } else {
        if (hasAnyAuthStorageKey()) {
          clearAuthStorage();
        }
        set({ user: null, loading: false, authCheckFailed: false });
      }
    };

    inFlightCheckAuth = run().finally(() => {
      inFlightCheckAuth = null;
    });
    return inFlightCheckAuth;
  },

  login: async (credentials, options = {}) => {
    const res = await authAPI.login(credentials);
    const { user: u, tokens } = res.data;
    if (!tokens?.accessToken || !isValidStoredUser(u)) {
      throw new Error('Invalid authentication response from server');
    }
    const rememberMe = Boolean(options?.rememberMe);
    persistAuthStorage(tokens.accessToken, u, { rememberMe });
    resetAuthRedirectState();
    set({ user: u, loading: false, authCheckFailed: false });
    return u;
  },

  register: async (data) => {
    const res = await authAPI.register(data);
    if (res.data?.requiresVerification) {
      return res.data;
    }
    const { user: u, tokens } = res.data;
    if (!tokens?.accessToken || !isValidStoredUser(u)) {
      throw new Error('Invalid authentication response from server');
    }
    persistAuthStorage(tokens.accessToken, u, { rememberMe: true });
    resetAuthRedirectState();
    set({ user: u, loading: false, authCheckFailed: false });
    return u;
  },

  verifyEmail: async (data) => {
    const res = await authAPI.verifyEmail(data);
    const { user: u, tokens } = res.data;
    if (u && tokens?.accessToken && isValidStoredUser(u)) {
      persistAuthStorage(tokens.accessToken, u, { rememberMe: true });
      resetAuthRedirectState();
      set({ user: u, loading: false, authCheckFailed: false });
    }
    return res.data;
  },

  logout: () => {
    clearAuthStorage();
    resetAuthRedirectState();
    set({ user: null, loading: false, authCheckFailed: false });
  },

  updateUser: (updatedUser) => {
    if (!isValidStoredUser(updatedUser)) return;
    persistAuthStorage(null, updatedUser);
    set({ user: updatedUser });
  },
}));

setUnauthorizedHandler(() => {
  useAuthStore.getState().clearAuth();
});

export default useAuthStore;
