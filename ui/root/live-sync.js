/**
 * Live server synchronization, Coalesced Single-Flight refreshLive({ force }),
 * Deferred Render (universal isUserEditing() guard replacing hardcoded selectors),
 * repository SSE, and unified cross-tab notification stream integration.
 */

import { createScope } from '../core/lifecycle.js';
import { applyNotificationDot, subscribeNotifications } from '../core/notify-stream.js';
import { STORAGE_KEYS } from '../core/storage.js';
import {
  clearCachedSession,
  renderWorkspaceTabs,
  writeCachedSession,
} from '../navigation.js';
import { parseRoute, readPrefArray, relativeTime } from './store.js';

/**
 * Detect whether the user is actively editing content inside #view or has any
 * uncommitted [data-dirty] form, without hardcoding feature-specific selectors.
 */
export function isUserEditing(doc = globalThis.document) {
  if (!doc) return false;
  if (typeof doc.querySelector === 'function' && doc.querySelector('[data-dirty="true"], [data-dirty]')) {
    return true;
  }
  const el = doc.activeElement;
  if (!el || el === doc.body) return false;
  if (typeof el.matches === 'function' && el.matches('input, textarea, select, [contenteditable="true"]')) {
    return Boolean(typeof el.closest === 'function' && el.closest('#view'));
  }
  return false;
}

export function createLiveSync({
  store,
  onRender,
  onAccountUpdate,
  onCadLocksRefresh,
  onInvalidateExternal,
  onNotify,
  env = {},
} = {}) {
  const getWin = () => (env.window !== undefined ? env.window : globalThis.window);
  const getDoc = () => (env.document !== undefined ? env.document : globalThis.document);
  const getLoc = () => (env.location !== undefined ? env.location : globalThis.location);
  const getEventSourceCtor = () =>
    env.EventSource !== undefined ? env.EventSource : globalThis.EventSource;
  const subscribeNotifyFn = env.subscribeNotifications || subscribeNotifications;
  const applyNotifyDotFn = env.applyNotificationDot || applyNotificationDot;
  const renderTabsFn = env.renderWorkspaceTabs || renderWorkspaceTabs;
  const writeSessionFn = env.writeCachedSession || writeCachedSession;
  const clearSessionFn = env.clearCachedSession || clearCachedSession;

  const scope = createScope({
    doc: getDoc(),
    setTimeoutFn: env.setTimeoutFn,
    clearTimeoutFn: env.clearTimeoutFn,
    setIntervalFn: env.setIntervalFn,
    clearIntervalFn: env.clearIntervalFn,
  });

  let liveEvents = null;
  let unsubscribeNotify = null;
  let notifySubscribedUserId = null;
  let cancelHideTimer = null;

  // Deferred render state
  let pendingRender = false;
  let cancelBlurCheck = null;

  // Coalesced Single-Flight refreshLive state
  let activeRefresh = null;
  let trailingRefresh = false;
  let trailingImmediate = false;
  let trailingPromise = null;
  let resolveTrailingWaiters = null;

  function applyGlobalNotifyDot(summary) {
    applyNotifyDotFn(summary, {
      userId: store.session?.user?.id ?? null,
      persist: true,
      doc: getDoc(),
      storageOptions: store.storageOptions,
    });
  }

  function refreshGlobalNotifyDot() {
    if (!store.onServer || !store.session?.user || typeof store.api !== 'function') return Promise.resolve();
    return store
      .api('notifications/summary')
      .then((summary) => applyGlobalNotifyDot(summary))
      .catch(() => {});
  }

  function requestRender({ immediate = false } = {}) {
    const doc = getDoc();
    if (immediate || !isUserEditing(doc)) {
      pendingRender = false;
      onRender?.();
      return true;
    }
    pendingRender = true;
    return false;
  }

  function flushPendingRender({ force = false } = {}) {
    if (!pendingRender) return false;
    const doc = getDoc();
    if (!force && isUserEditing(doc)) return false;
    pendingRender = false;
    onRender?.();
    return true;
  }

  function closeRepoStream() {
    if (!liveEvents) return;
    const es = liveEvents;
    liveEvents = null;
    try {
      es.close?.();
    } catch {
      // Ignore already-closed EventSource.
    }
  }

  function closeNotifySubscription() {
    if (unsubscribeNotify) {
      const fn = unsubscribeNotify;
      unsubscribeNotify = null;
      notifySubscribedUserId = null;
      try {
        fn();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  function closeLiveStreams() {
    if (cancelHideTimer) {
      cancelHideTimer();
      cancelHideTimer = null;
    }
    closeRepoStream();
    closeNotifySubscription();
  }

  function ensureLiveStreams() {
    const doc = getDoc();
    if (!store.onServer || doc?.hidden || !store.session?.user) return;
    const ESCtor = getEventSourceCtor();
    if (!store.session.user.personalOnly && !liveEvents && typeof ESCtor === 'function') {
      const es = new ESCtor('/api/events');
      liveEvents = es;
      es.addEventListener?.('repository', () => {
        // Always refresh memory state & CAD locks immediately; commit DOM immediately or defer if user is editing.
        store.browseCache.clear();
        void refreshLive({ force: false, reason: 'sse' }).catch((error) => onNotify?.(error.message));
        Promise.resolve(onCadLocksRefresh?.()).catch((error) => onNotify?.(error.message));
      });
      es.addEventListener?.('superseded', () => {
        if (liveEvents === es) closeRepoStream();
      });
    }

    const uid = String(store.session.user.id);
    if (!unsubscribeNotify || notifySubscribedUserId !== uid) {
      closeNotifySubscription();
      notifySubscribedUserId = uid;
      unsubscribeNotify = subscribeNotifyFn({
        userId: uid,
        onEvent: (eventName, payload) => {
          if (eventName === 'summary' && typeof payload?.totalUnread === 'number') {
            applyGlobalNotifyDot(payload);
            return;
          }
          void refreshGlobalNotifyDot();
        },
        onSummary: (summary) => {
          applyGlobalNotifyDot(summary);
        },
        onWake: () => {
          void refreshGlobalNotifyDot();
        },
      });
    }
  }

  async function runRefreshCycle({ immediate }) {
    const doc = getDoc();
    const loc = getLoc();
    try {
      const previousUser = store.session?.user?.id;
      store.session = await store.api('session');
      onAccountUpdate?.();
      if (store.session?.user) writeSessionFn(store.session);
      else clearSessionFn();

      const { parts } = parseRoute(loc?.hash || '');
      const defaultPage = store.session?.capabilities?.personalWorkbench && !loc?.hash ? 'workbench' : 'home';
      renderTabsFn(doc?.querySelector?.('.gp-workspace-tabs'), '/#/' + (parts[0] || defaultPage), store.session);

      if (previousUser !== store.session?.user?.id) {
        store.resetForUserChange();
        onInvalidateExternal?.();
        closeLiveStreams();
      }

      if (!store.session?.user && store.session?.authProvider === 'feishu') {
        if (loc?.replace) {
          const destination = (loc.pathname || '/') + (loc.search || '') + (loc.hash || '');
          loc.replace('/login/?returnTo=' + encodeURIComponent(destination));
        }
        return;
      }

      if (store.session?.user) {
        store.pinned = readPrefArray('pinned:' + store.session.user.id, [], store.storageOptions);
        const team = !store.session.user.personalOnly;
        const [catalog, data, personal, prData, notifySummary] = await Promise.all([
          team
            ? store.api('repos')
            : { repos: [], groups: [], selectableGroups: [], userGroups: [], groupEnforced: false },
          team ? store.api('issues') : { issues: [] },
          store.session.capabilities?.personalWorkbench ? store.api('workbench') : null,
          team ? store.api('pulls') : { pulls: [] },
          store.api('notifications/summary').catch(() => ({ totalUnread: 0 })),
        ]);
        store.codePulls = prData.pulls || [];
        applyGlobalNotifyDot(notifySummary);
        store.workbench = personal;
        store.repoGroups = Array.isArray(catalog.groups) ? catalog.groups : [];
        store.selectableRepoGroups = Array.isArray(catalog.selectableGroups)
          ? catalog.selectableGroups
          : store.repoGroups;
        store.currentUserGroups = Array.isArray(catalog.userGroups) ? catalog.userGroups : [];
        store.repoGroupEnforced = Boolean(catalog.groupEnforced);
        store.repos.splice(
          0,
          store.repos.length,
          ...(catalog.repos || []).map((r) => ({ ...r, updatedAt: r.updated, updated: relativeTime(r.updated) })),
        );
        store.tickets.splice(
          0,
          store.tickets.length,
          ...(data.issues || []).map((t) => ({ ...t, updatedAt: t.updated, updated: relativeTime(t.updated) })),
        );
        store.starred = store.repos.filter((r) => r.starred).map((r) => r.name);
        store.watched = store.repos.filter((r) => r.watched).map((r) => r.name);
        store.activity.splice(
          0,
          store.activity.length,
          ...store.tickets.slice(0, 6).map((t) => ({ repo: t.repo, kind: 'issues', id: t.id })),
        );
      } else {
        store.clearCatalogData();
        closeLiveStreams();
      }

      store.catalogReady = true;
      store.backendError = '';
      onInvalidateExternal?.();
      requestRender({ immediate });
      ensureLiveStreams();
    } catch (error) {
      store.backendError = error?.message || String(error || '同步失败');
      requestRender({ immediate: !store.catalogReady || immediate });
    }
  }

  function startCycle(immediate) {
    const cycle = runRefreshCycle({ immediate }).finally(() => {
      if (activeRefresh === cycle) activeRefresh = null;
      if (trailingRefresh) {
        const nextImmediate = trailingImmediate;
        const resolveWaiters = resolveTrailingWaiters;
        trailingRefresh = false;
        trailingImmediate = false;
        trailingPromise = null;
        resolveTrailingWaiters = null;
        const nextCycle = startCycle(nextImmediate);
        nextCycle.then(
          () => resolveWaiters?.(),
          () => resolveWaiters?.(),
        );
      }
    });
    activeRefresh = cycle;
    return cycle;
  }

  function refreshLive({ force = false, reason = 'manual' } = {}) {
    const immediate = Boolean(force || reason !== 'sse');
    if (activeRefresh) {
      if (!force) {
        return trailingPromise || activeRefresh;
      }
      trailingRefresh = true;
      if (immediate) trailingImmediate = true;
      if (!trailingPromise) {
        trailingPromise = new Promise((resolve) => {
          resolveTrailingWaiters = resolve;
        });
      }
      return trailingPromise;
    }
    return startCycle(immediate);
  }

  // Lifecycle & deferred-render flush listeners
  const win = getWin();
  const doc = getDoc();

  if (doc) {
    scope.on(doc, 'focusout', () => {
      if (!pendingRender) return;
      if (cancelBlurCheck) {
        cancelBlurCheck();
        cancelBlurCheck = null;
      }
      cancelBlurCheck = scope.setTimeout(() => {
        cancelBlurCheck = null;
        flushPendingRender();
      }, 0);
    });

    scope.on(doc, 'submit', () => {
      if (!pendingRender) return;
      scope.setTimeout(() => {
        flushPendingRender();
      }, 0);
    });

    scope.on(doc, 'visibilitychange', () => {
      if (!store.onServer) return;
      if (doc.hidden) {
        if (cancelHideTimer) cancelHideTimer();
        cancelHideTimer = scope.setTimeout(() => {
          cancelHideTimer = null;
          closeRepoStream();
        }, 4000);
      } else {
        if (cancelHideTimer) {
          cancelHideTimer();
          cancelHideTimer = null;
        }
        if (store.session?.user && (!unsubscribeNotify || (!store.session.user.personalOnly && !liveEvents))) {
          ensureLiveStreams();
          void refreshGlobalNotifyDot();
        }
      }
    });
  }

  if (win) {
    scope.on(win, 'beforeunload', closeLiveStreams);
    scope.on(win, 'pagehide', closeLiveStreams);
    scope.on(win, 'pageshow', (event) => {
      if (event?.persisted && store.onServer && store.session?.user) {
        void refreshLive({ force: false, reason: 'pageshow' }).catch(() => {});
      }
    });
    scope.on(win, 'focus', () => {
      if (store.onServer && !getDoc()?.hidden && store.session?.user) {
        ensureLiveStreams();
      }
    });
    scope.on(win, 'hashchange', () => {
      pendingRender = false;
    });
    scope.on(win, 'gitpolar:notifications-summary', (event) => {
      if (event?.detail) applyGlobalNotifyDot(event.detail);
    });
    scope.on(win, 'storage', (event) => {
      if (!store.onServer || event?.key !== STORAGE_KEYS.SESSION_UID) return;
      const currentId = store.session?.user?.id != null ? String(store.session.user.id) : '';
      if (currentId !== String(event.newValue || '')) {
        closeLiveStreams();
        void refreshLive({ force: true, reason: 'storage' }).catch(() => {});
      }
    });
  }

  return {
    refreshLive,
    ensureLiveStreams,
    closeLiveStreams,
    refreshGlobalNotifyDot,
    applyGlobalNotifyDot,
    requestRender,
    flushPendingRender,
    isPendingRender: () => pendingRender,
    dispose() {
      closeLiveStreams();
      scope.dispose();
    },
  };
}
