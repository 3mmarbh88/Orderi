import { isAuthenticated } from './authManager';

export const PERSISTENT_SESSION_KEY = 'orderi_persistent_session_active_v1';
export const EXPLICIT_LOGOUT_KEY = 'orderi_explicit_logout_v1';
export const BACKGROUND_MODE_ACTIVE_KEY = 'orderi_background_mode_active_v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

/**
 * Marks the current user session as persistently authenticated across
 * backgrounding, Android Activity recreation, and WebView reloads.
 * Only an explicit logout clears this flag.
 */
export function markAuthenticatedSession(storage?: StorageLike | null): void {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  try {
    store.setItem(PERSISTENT_SESSION_KEY, 'true');
    store.removeItem(EXPLICIT_LOGOUT_KEY);
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Clears persistent session & background mode markers on explicit logout.
 */
export function clearAuthenticatedSession(storage?: StorageLike | null): void {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  try {
    store.removeItem(PERSISTENT_SESSION_KEY);
    store.removeItem(BACKGROUND_MODE_ACTIVE_KEY);
    store.setItem(EXPLICIT_LOGOUT_KEY, 'true');
  } catch {
    // Ignore storage errors
  }
}

/**
 * Returns true if the user already has an active authenticated session and has
 * NOT explicitly logged out. When true, Orderi resumes straight into the main
 * radar workspace without prompting for login a second time.
 */
export function hasPersistedActiveSession(options?: {
  storage?: StorageLike | null;
  hasValidCredentials?: () => boolean;
}): boolean {
  const store = options?.storage ?? getDefaultStorage();
  const credentialsOk = options?.hasValidCredentials
    ? options.hasValidCredentials()
    : isAuthenticated();

  if (!credentialsOk) {
    return false;
  }

  if (!store) {
    return true;
  }

  try {
    if (store.getItem(EXPLICIT_LOGOUT_KEY) === 'true') {
      return false;
    }
    const persistedFlag = store.getItem(PERSISTENT_SESSION_KEY);
    if (persistedFlag === 'true') {
      return true;
    }
    // Existing valid token + user without an explicit logout: upgrade cleanly
    store.setItem(PERSISTENT_SESSION_KEY, 'true');
    return true;
  } catch {
    return credentialsOk;
  }
}

export function setBackgroundModeActive(
  active: boolean,
  storage?: StorageLike | null
): void {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  try {
    if (active) {
      store.setItem(BACKGROUND_MODE_ACTIVE_KEY, 'true');
    } else {
      store.removeItem(BACKGROUND_MODE_ACTIVE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function isBackgroundModeActive(storage?: StorageLike | null): boolean {
  const store = storage ?? getDefaultStorage();
  if (!store) return false;
  try {
    return store.getItem(BACKGROUND_MODE_ACTIVE_KEY) === 'true';
  } catch {
    return false;
  }
}
