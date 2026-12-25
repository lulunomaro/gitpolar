/**
 * Unified browser storage namespace, legacy branchline:* preference migration,
 * and cross-tab session / unread cache synchronization.
 */

export const STORAGE_KEYS = Object.freeze({
  SESSION_CACHE: 'gitpolar:shell-session:v1',
  SESSION_UID: 'gitpolar:session-uid:v1',
  NOTIFY_UNREAD: 'gitpolar:notify-unread:v1',
  NAV_TRANSITION: 'gitpolar:nav-transition:v1',
  APPEARANCE: 'gitpolar:appearance:v1',
  PREF_PREFIX: 'gitpolar:pref:v1:',
  LEGACY_PREF_PREFIX: 'branchline:',
  SESSION_CHANNEL: 'gitpolar:session-sync:v1',
});

const SESSION_CACHE_MAX_AGE_MS = 30 * 60 * 1000;

function safeLocalStorage(override) {
  if (override !== undefined) return override;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function safeSessionStorage(override) {
  if (override !== undefined) return override;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function safeBroadcastChannelCtor(override) {
  if (override !== undefined) return override;
  try {
    return typeof globalThis.BroadcastChannel === 'function' ? globalThis.BroadcastChannel : null;
  } catch {
    return null;
  }
}

function safeGet(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return { ok: false, value: null };
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch {
    return { ok: false, value: null };
  }
}

function safeSet(storage, key, value) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(storage, key) {
  if (!storage || typeof storage.removeItem !== 'function') return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function broadcastSessionCleared(BroadcastChannelCtor) {
  const Ctor = safeBroadcastChannelCtor(BroadcastChannelCtor);
  if (typeof Ctor !== 'function') return false;
  let channel = null;
  try {
    channel = new Ctor(STORAGE_KEYS.SESSION_CHANNEL);
    channel.postMessage({ type: 'session-cleared', ts: Date.now() });
    return true;
  } catch {
    return false;
  } finally {
    try {
      channel?.close?.();
    } catch {
      // Closing a transient BroadcastChannel must not break logout flow.
    }
  }
}

/**
 * Read a JSON preference from gitpolar:pref:v1:<key>.
 * Automatically migrates legacy branchline:<key> on first hit and cleans up the legacy key.
 */
export function readPref(key, fallback = undefined, { storage } = {}) {
  const store = safeLocalStorage(storage);
  if (!store) return fallback;

  const cleanKey = String(key);
  const currentKey = `${STORAGE_KEYS.PREF_PREFIX}${cleanKey}`;
  const current = safeGet(store, currentKey);
  if (current.ok && current.value !== null && current.value !== undefined) {
    try {
      const parsed = JSON.parse(current.value);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  const legacyKey = `${STORAGE_KEYS.LEGACY_PREF_PREFIX}${cleanKey}`;
  const legacy = safeGet(store, legacyKey);
  if (legacy.ok && legacy.value !== null && legacy.value !== undefined) {
    try {
      const parsed = JSON.parse(legacy.value);
      if (safeSet(store, currentKey, JSON.stringify(parsed))) {
        safeRemove(store, legacyKey);
      }
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  return fallback;
}

/**
 * Persist a JSON preference under gitpolar:pref:v1:<key> and clean any legacy branchline:<key>.
 */
export function writePref(key, value, { storage } = {}) {
  if (value === undefined) return removePref(key, { storage });
  const store = safeLocalStorage(storage);
  if (!store) return false;
  const cleanKey = String(key);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined) return removePref(key, { storage });
  const written = safeSet(store, `${STORAGE_KEYS.PREF_PREFIX}${cleanKey}`, serialized);
  if (written) {
    safeRemove(store, `${STORAGE_KEYS.LEGACY_PREF_PREFIX}${cleanKey}`);
  }
  return written;
}

/**
 * Remove both current and legacy preference keys.
 */
export function removePref(key, { storage } = {}) {
  const store = safeLocalStorage(storage);
  if (!store) return false;
  const cleanKey = String(key);
  const removedCurrent = safeRemove(store, `${STORAGE_KEYS.PREF_PREFIX}${cleanKey}`);
  const removedLegacy = safeRemove(store, `${STORAGE_KEYS.LEGACY_PREF_PREFIX}${cleanKey}`);
  return removedCurrent || removedLegacy;
}

/**
 * Atomically clear cached session & unread counts.
 * Uses removeItem (never empty string) and broadcasts session-cleared over BroadcastChannel.
 */
export function clearSessionCache({
  broadcast = true,
  sessionStorage,
  localStorage,
  BroadcastChannel,
} = {}) {
  const sessStore = safeSessionStorage(sessionStorage);
  safeRemove(sessStore, STORAGE_KEYS.SESSION_CACHE);
  safeRemove(sessStore, STORAGE_KEYS.NOTIFY_UNREAD);
  if (broadcast) {
    const localStore = safeLocalStorage(localStorage);
    safeRemove(localStore, STORAGE_KEYS.SESSION_UID);
    broadcastSessionCleared(BroadcastChannel);
  }
}

/**
 * Cache session metadata (accepts either a full session object or a bare user object).
 * Wire-compatible with ui/navigation.js v1 cache schema.
 */
export function writeCachedSession(
  sessionOrUser,
  {
    namespace,
    avatars,
    capabilities,
    visibleLinks,
    sessionStorage,
    localStorage,
    BroadcastChannel,
    now = Date.now(),
  } = {},
) {
  const isWrapped = Boolean(
    sessionOrUser && typeof sessionOrUser === 'object' && Object.hasOwn(sessionOrUser, 'user'),
  );
  const user = isWrapped ? sessionOrUser.user : sessionOrUser;
  if (!user || user.id === null || user.id === undefined || !user.username) {
    clearSessionCache({ broadcast: true, sessionStorage, localStorage, BroadcastChannel });
    return false;
  }

  const username = String(user.username);
  const resolvedAvatars = isWrapped ? sessionOrUser.avatars : avatars;
  const avatarVersion =
    resolvedAvatars && typeof resolvedAvatars === 'object' && Object.hasOwn(resolvedAvatars, username)
      ? resolvedAvatars[username]
      : null;
  const resolvedCapabilities = isWrapped ? sessionOrUser.capabilities : capabilities;
  const resolvedVisibleLinks = Array.isArray(visibleLinks)
    ? [...visibleLinks]
    : isWrapped && Array.isArray(sessionOrUser.visibleLinks)
      ? [...sessionOrUser.visibleLinks]
      : null;

  const localStore = safeLocalStorage(localStorage);
  const uidSynced = safeSet(localStore, STORAGE_KEYS.SESSION_UID, String(user.id));

  const payload = {
    v: 1,
    ts: Number.isFinite(now) ? now : Date.now(),
    namespace: String((isWrapped ? sessionOrUser.namespace : namespace) || 'polar-lab'),
    user: {
      id: user.id,
      username,
      login: String(user.login || username),
      name: String(user.name || username),
      role: String(user.role || 'reader'),
      personalOnly: Boolean(user.personalOnly),
      contributor: Boolean(user.contributor),
      agency: Boolean(user.agency),
      company: String(user.company || ''),
      bitLearner: Boolean(user.bitLearner),
    },
    avatarVersion,
    capabilities: {
      adminConsole: Boolean(resolvedCapabilities?.adminConsole),
      autoApproval: Boolean(resolvedCapabilities?.autoApproval),
      procurement: Boolean(resolvedCapabilities?.procurement),
      personalWorkbench: Boolean(resolvedCapabilities?.personalWorkbench),
    },
    uidSynced,
    ...(resolvedVisibleLinks ? { visibleLinks: resolvedVisibleLinks } : {}),
  };

  const sessStore = safeSessionStorage(sessionStorage);
  return safeSet(sessStore, STORAGE_KEYS.SESSION_CACHE, JSON.stringify(payload));
}

/**
 * Read cached session if present, unexpired, and consistent with cross-tab active user id.
 * Treats removed SESSION_UID (null) as logged out when localStorage is readable and uid was synced.
 */
export function readCachedSession({
  sessionStorage,
  localStorage,
  now = Date.now(),
  maxAgeMs = SESSION_CACHE_MAX_AGE_MS,
} = {}) {
  const sessStore = safeSessionStorage(sessionStorage);
  const rawResult = safeGet(sessStore, STORAGE_KEYS.SESSION_CACHE);
  if (!rawResult.ok || !rawResult.value) return null;

  let parsed;
  try {
    parsed = JSON.parse(rawResult.value);
  } catch {
    return null;
  }

  if (!parsed || parsed.v !== 1 || !parsed.user?.username || parsed.user.id === null || parsed.user.id === undefined) {
    return null;
  }
  if (!Number.isFinite(parsed.ts) || now - parsed.ts > maxAgeMs) {
    safeRemove(sessStore, STORAGE_KEYS.SESSION_CACHE);
    return null;
  }

  const localStore = safeLocalStorage(localStorage);
  const activeUid = safeGet(localStore, STORAGE_KEYS.SESSION_UID);
  if (activeUid.ok && parsed.uidSynced !== false) {
    if (activeUid.value !== String(parsed.user.id)) {
      safeRemove(sessStore, STORAGE_KEYS.SESSION_CACHE);
      safeRemove(sessStore, STORAGE_KEYS.NOTIFY_UNREAD);
      return null;
    }
  }

  const avatars = parsed.avatarVersion != null ? { [parsed.user.username]: parsed.avatarVersion } : {};
  return {
    cached: true,
    namespace: parsed.namespace || 'polar-lab',
    user: parsed.user,
    avatars,
    capabilities: parsed.capabilities || {},
    visibleLinks: Array.isArray(parsed.visibleLinks) ? parsed.visibleLinks : null,
  };
}

/**
 * Read cached unread notification count for a given userId.
 */
export function readCachedUnread(
  userId,
  { sessionStorage, now = Date.now(), maxAgeMs = SESSION_CACHE_MAX_AGE_MS } = {},
) {
  if (userId === null || userId === undefined) return null;
  const sessStore = safeSessionStorage(sessionStorage);
  const rawResult = safeGet(sessStore, STORAGE_KEYS.NOTIFY_UNREAD);
  if (!rawResult.ok || !rawResult.value) return null;

  try {
    const parsed = JSON.parse(rawResult.value);
    if (!parsed || String(parsed.uid) !== String(userId) || !Number.isFinite(parsed.total)) {
      return null;
    }
    if (!Number.isFinite(parsed.ts) || now - parsed.ts > maxAgeMs) return null;
    return parsed.total;
  } catch {
    return null;
  }
}

/**
 * Write cached unread notification count for a given userId.
 */
export function writeCachedUnread(userId, count, { sessionStorage, now = Date.now() } = {}) {
  if (userId === null || userId === undefined) return false;
  const sessStore = safeSessionStorage(sessionStorage);
  const payload = {
    uid: String(userId),
    total: Math.max(0, Number(count) || 0),
    ts: Number.isFinite(now) ? now : Date.now(),
  };
  return safeSet(sessStore, STORAGE_KEYS.NOTIFY_UNREAD, JSON.stringify(payload));
}
