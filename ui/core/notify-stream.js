/**
 * Cross-tab singleton notification SSE client with BroadcastChannel Leader election,
 * event fanout, Android/fallback direct mode, and superseded backoff + focus wake recovery.
 */

import { isAndroidApp } from './android-bridge.js';
import { writeCachedUnread } from './storage.js';

export const NOTIFY_BUS_CHANNEL = 'gitpolar:notify-bus:v1';
export const DEFAULT_NOTIFY_STREAM_URL = '/api/notifications/stream';

const DEFAULT_TIMING = Object.freeze({
  leaseMs: 12_000,
  heartbeatMs: 4_000,
  electionDelayMs: 120,
  hideResignMs: 4_000,
  supersededBaseMs: 45_000,
  supersededJitterMs: 10_000,
  supersededMaxMs: 120_000,
  errorReconnectMs: 5_000,
  errorMaxMs: 30_000,
});

let tabCounter = 0;

function generateTabId() {
  tabCounter += 1;
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(36)
    .padStart(3, '0');
  return `${Date.now().toString(36)}-${String(tabCounter).padStart(4, '0')}-${rand}`;
}

function outranks(candidate, incumbent) {
  if (candidate.visible !== incumbent.visible) {
    return Boolean(candidate.visible);
  }
  return String(candidate.tabId) < String(incumbent.tabId);
}

function parseEventPayload(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function extractTotalUnread(summary) {
  if (typeof summary === 'number') {
    return Math.max(0, Number.isFinite(summary) ? summary : 0);
  }
  const raw = summary?.totalUnread ?? summary?.total ?? 0;
  return Math.max(0, Number(raw) || 0);
}

/**
 * Update all notification dots and notification action labels in a document,
 * and optionally persist the unread count to session cache.
 */
export function applyNotificationDot(
  summary,
  { userId = null, persist = true, doc = globalThis.document, storageOptions } = {},
) {
  const total = extractTotalUnread(summary);
  if (doc && typeof doc.querySelectorAll === 'function') {
    for (const dot of doc.querySelectorAll('.notification-dot')) {
      dot.hidden = !(total > 0);
    }
    const label = total > 0 ? `通知（${total > 99 ? '99+' : total} 条未读）` : '通知';
    for (const trigger of doc.querySelectorAll('[data-action="notifications"], a[href="/notifications/"]')) {
      trigger.title = label;
      trigger.setAttribute?.('aria-label', label);
    }
  }
  if (persist && userId !== null && userId !== undefined) {
    writeCachedUnread(userId, total, storageOptions);
  }
  return total;
}

/**
 * Create an isolated per-tab notification stream coordinator.
 * Production pages use the default module singleton via subscribeNotifications();
 * tests can instantiate multiple clients sharing a mock BroadcastChannel.
 */
export function createNotifyClient(env = {}) {
  const tabId = env.tabId || generateTabId();
  const timing = { ...DEFAULT_TIMING, ...(env.timing || {}) };
  const streamUrl = env.streamUrl || DEFAULT_NOTIFY_STREAM_URL;

  const getWin = () => (env.win !== undefined ? env.win : globalThis.window);
  const getDoc = () => (env.doc !== undefined ? env.doc : globalThis.document);
  const getNav = () => (env.nav !== undefined ? env.nav : globalThis.navigator);
  const getEventSourceCtor = () =>
    env.EventSource !== undefined ? env.EventSource : globalThis.EventSource;
  const getBroadcastChannelCtor = () =>
    env.BroadcastChannel !== undefined ? env.BroadcastChannel : globalThis.BroadcastChannel;
  const getNow = () => (typeof env.now === 'function' ? env.now() : Date.now());
  const getRandom = () => (typeof env.random === 'function' ? env.random() : Math.random());
  const setTimer = (fn, ms) => (env.setTimeoutFn || globalThis.setTimeout)(fn, ms);
  const clearTimer = (id) => (env.clearTimeoutFn || globalThis.clearTimeout)(id);
  const setLoop = (fn, ms) => (env.setIntervalFn || globalThis.setInterval)(fn, ms);
  const clearLoop = (id) => (env.clearIntervalFn || globalThis.clearInterval)(id);

  const subscribers = new Set();
  let activeUserId = null;
  let directMode = false;
  let role = 'idle'; // 'idle' | 'follower' | 'leader'
  let currentLeader = null; // { tabId, visible, expiresAt }
  let eventSource = null;
  let channel = null;
  let listenersAttached = false;

  let electionTimer = null;
  let heartbeatTimer = null;
  let leaseWatchTimer = null;
  let reconnectTimer = null;
  let hideTimer = null;
  let supersededCount = 0;
  let errorCount = 0;

  const isVisible = () => !getDoc()?.hidden;

  const clearElectionTimer = () => {
    if (electionTimer !== null) {
      clearTimer(electionTimer);
      electionTimer = null;
    }
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer !== null) {
      clearLoop(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const clearLeaseWatchTimer = () => {
    if (leaseWatchTimer !== null) {
      clearTimer(leaseWatchTimer);
      leaseWatchTimer = null;
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearHideTimer = () => {
    if (hideTimer !== null) {
      clearTimer(hideTimer);
      hideTimer = null;
    }
  };

  const postBus = (msg) => {
    if (!channel || activeUserId === null) return;
    try {
      channel.postMessage({
        v: 1,
        userId: activeUserId,
        tabId,
        ...msg,
      });
    } catch {
      // Channel closed during teardown.
    }
  };

  const closeEventSource = () => {
    if (!eventSource) return;
    const es = eventSource;
    eventSource = null;
    try {
      es.close?.();
    } catch {
      // Ignore already-closed EventSource.
    }
  };

  const dispatchToSubscribers = (eventName, payload) => {
    for (const sub of [...subscribers]) {
      if (sub.userId !== activeUserId) continue;
      try {
        sub.onEvent?.(eventName, payload);
      } catch {
        // Isolate subscriber exceptions so sibling listeners still receive updates.
      }
      if (eventName === 'summary' || typeof payload?.totalUnread === 'number') {
        try {
          sub.onSummary?.(payload);
        } catch {
          // Isolate subscriber exceptions.
        }
      }
    }
  };

  const dispatchWake = (reason) => {
    for (const sub of [...subscribers]) {
      if (sub.userId !== activeUserId) continue;
      try {
        sub.onWake?.({ reason, userId: activeUserId, role });
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  };

  const scheduleSupersededReconnect = () => {
    clearReconnectTimer();
    if (!subscribers.size || activeUserId === null || role !== 'leader') return;
    if (!isVisible()) return;
    const step = Math.min(supersededCount - 1, 2);
    const expBase = Math.min(timing.supersededMaxMs, timing.supersededBaseMs * 2 ** Math.max(0, step));
    const jitter = Math.floor(Math.max(0, Math.min(0.999999, getRandom())) * timing.supersededJitterMs);
    const delay = Math.min(timing.supersededMaxMs, expBase + jitter);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (subscribers.size && role === 'leader' && isVisible() && !eventSource) {
        openEventSource();
      }
    }, delay);
  };

  const scheduleErrorReconnect = () => {
    clearReconnectTimer();
    if (!subscribers.size || activeUserId === null || role !== 'leader') return;
    if (!isVisible()) return;
    const delay = Math.min(timing.errorMaxMs, timing.errorReconnectMs * 2 ** Math.min(Math.max(0, errorCount - 1), 3));
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (subscribers.size && role === 'leader' && isVisible() && !eventSource) {
        openEventSource();
      }
    }, delay);
  };

  const openEventSource = () => {
    if (!subscribers.size || activeUserId === null || role !== 'leader') return;
    if (!isVisible() || eventSource) return;
    const ESCtor = getEventSourceCtor();
    if (typeof ESCtor !== 'function') return;

    clearReconnectTimer();
    let es;
    try {
      es = new ESCtor(streamUrl);
    } catch {
      errorCount += 1;
      scheduleErrorReconnect();
      return;
    }
    eventSource = es;

    es.addEventListener?.('connected', () => {
      if (eventSource !== es) return;
      supersededCount = 0;
      errorCount = 0;
    });

    for (const eventName of ['notification', 'chat', 'summary']) {
      es.addEventListener?.(eventName, (evt) => {
        if (eventSource !== es) return;
        supersededCount = 0;
        errorCount = 0;
        const payload = parseEventPayload(evt?.data);
        dispatchToSubscribers(eventName, payload);
        if (!directMode) {
          postBus({ type: 'sse-event', eventName, payload });
        }
      });
    }

    es.addEventListener?.('superseded', () => {
      if (eventSource !== es) return;
      closeEventSource();
      supersededCount += 1;
      scheduleSupersededReconnect();
    });

    es.onerror = () => {
      if (eventSource !== es) return;
      closeEventSource();
      errorCount += 1;
      scheduleErrorReconnect();
    };
  };

  const armLeaseWatch = () => {
    clearLeaseWatchTimer();
    if (directMode || role !== 'follower' || !subscribers.size) return;
    const remaining = currentLeader ? Math.max(20, currentLeader.expiresAt - getNow()) : timing.leaseMs;
    leaseWatchTimer = setTimer(() => {
      leaseWatchTimer = null;
      if (!subscribers.size || role !== 'follower') return;
      if (!currentLeader || getNow() >= currentLeader.expiresAt) {
        currentLeader = null;
        if (isVisible()) {
          startElection(true);
        }
      } else {
        armLeaseWatch();
      }
    }, remaining);
  };

  const becomeFollower = (leaderInfo) => {
    clearElectionTimer();
    clearHeartbeatTimer();
    clearReconnectTimer();
    closeEventSource();
    role = 'follower';
    currentLeader = leaderInfo
      ? {
          tabId: leaderInfo.tabId,
          visible: Boolean(leaderInfo.visible),
          expiresAt: getNow() + (Number(leaderInfo.leaseMs) || timing.leaseMs),
        }
      : null;
    armLeaseWatch();
  };

  const becomeLeader = () => {
    clearElectionTimer();
    clearLeaseWatchTimer();
    role = 'leader';
    currentLeader = { tabId, visible: isVisible(), expiresAt: Infinity };
    if (!directMode) {
      clearHeartbeatTimer();
      heartbeatTimer = setLoop(() => {
        if (role !== 'leader' || !subscribers.size) {
          clearHeartbeatTimer();
          return;
        }
        postBus({ type: 'leader-heartbeat', visible: isVisible(), leaseMs: timing.leaseMs });
      }, timing.heartbeatMs);
    }
    if (isVisible()) {
      openEventSource();
    }
    if (!directMode && role === 'leader') {
      postBus({ type: 'leader-heartbeat', visible: isVisible(), leaseMs: timing.leaseMs });
    }
  };

  const resignLeadership = ({ broadcast = true } = {}) => {
    const wasLeader = role === 'leader';
    clearElectionTimer();
    clearHeartbeatTimer();
    clearReconnectTimer();
    closeEventSource();
    if (subscribers.size) {
      role = 'follower';
      currentLeader = null;
      armLeaseWatch();
    } else {
      role = 'idle';
      currentLeader = null;
      clearLeaseWatchTimer();
    }
    if (wasLeader && broadcast && !directMode) {
      postBus({ type: 'leader-resign' });
    }
  };

  const startElection = (skipProbe = false) => {
    if (!subscribers.size || activeUserId === null) return;
    if (directMode) {
      becomeLeader();
      return;
    }
    clearElectionTimer();
    role = 'follower';
    const delay = isVisible() ? timing.electionDelayMs : timing.electionDelayMs * 2;
    electionTimer = setTimer(() => {
      electionTimer = null;
      if (!subscribers.size || role === 'leader') return;
      const leaderValid = currentLeader && getNow() < currentLeader.expiresAt;
      if (!leaderValid) {
        if (isVisible()) {
          becomeLeader();
        } else {
          armLeaseWatch();
        }
      }
    }, delay);
    if (!skipProbe) {
      postBus({ type: 'leader-probe', visible: isVisible() });
    }
  };

  const handleBusMessage = (event) => {
    const msg = event?.data;
    if (!msg || msg.v !== 1 || msg.tabId === tabId) return;
    if (activeUserId === null || String(msg.userId) !== activeUserId) return;
    if (!subscribers.size) return;

    if (msg.type === 'leader-probe') {
      if (role === 'leader') {
        if (!isVisible() && msg.visible) {
          resignLeadership({ broadcast: true });
        } else {
          postBus({ type: 'leader-heartbeat', visible: isVisible(), leaseMs: timing.leaseMs });
        }
      }
      return;
    }

    if (msg.type === 'leader-heartbeat') {
      const incoming = { tabId: msg.tabId, visible: Boolean(msg.visible), leaseMs: msg.leaseMs };
      if (role === 'leader') {
        if (outranks(incoming, { tabId, visible: isVisible() })) {
          becomeFollower(incoming);
        } else {
          postBus({ type: 'leader-heartbeat', visible: isVisible(), leaseMs: timing.leaseMs });
        }
      } else {
        becomeFollower(incoming);
      }
      return;
    }

    if (msg.type === 'leader-resign') {
      if (role === 'follower' && (!currentLeader || currentLeader.tabId === msg.tabId)) {
        currentLeader = null;
        clearLeaseWatchTimer();
        if (isVisible() && electionTimer === null) {
          startElection(false);
        }
      }
      return;
    }

    if (msg.type === 'sse-event') {
      if (role !== 'leader') {
        dispatchToSubscribers(msg.eventName, parseEventPayload(msg.payload));
      }
    }
  };

  const wakeAndRecover = (reason) => {
    if (!subscribers.size || activeUserId === null || !isVisible()) return;
    clearHideTimer();
    const hadSuperseded = supersededCount > 0;
    const wasDisconnected = role === 'leader' && !eventSource;
    supersededCount = 0;
    errorCount = 0;
    clearReconnectTimer();

    if (directMode) {
      if (role !== 'leader') becomeLeader();
      else if (!eventSource) openEventSource();
    } else if (role === 'leader') {
      postBus({ type: 'leader-heartbeat', visible: true, leaseMs: timing.leaseMs });
      if (!eventSource) openEventSource();
    } else {
      const leaderValid = currentLeader && getNow() < currentLeader.expiresAt;
      if (!leaderValid || !currentLeader.visible) {
        startElection(false);
      }
    }

    if (reason === 'visibilitychange' || reason === 'pageshow' || hadSuperseded || wasDisconnected) {
      dispatchWake(reason);
    }
  };

  const onVisibilityChange = () => {
    if (!subscribers.size) return;
    if (!isVisible()) {
      clearHideTimer();
      hideTimer = setTimer(() => {
        hideTimer = null;
        if (!isVisible() && role === 'leader') {
          if (directMode) {
            clearReconnectTimer();
            closeEventSource();
          } else {
            resignLeadership({ broadcast: true });
          }
        }
      }, timing.hideResignMs);
    } else {
      wakeAndRecover('visibilitychange');
    }
  };

  const onWindowFocus = () => {
    if (!subscribers.size || !isVisible()) return;
    wakeAndRecover('focus');
  };

  const onPageHide = () => {
    if (role === 'leader') {
      resignLeadership({ broadcast: true });
    }
  };

  const onPageShow = (evt) => {
    if (evt?.persisted) {
      wakeAndRecover('pageshow');
    }
  };

  const attachLifecycleListeners = () => {
    if (listenersAttached) return;
    listenersAttached = true;
    const doc = getDoc();
    const win = getWin();
    doc?.addEventListener?.('visibilitychange', onVisibilityChange);
    win?.addEventListener?.('focus', onWindowFocus);
    win?.addEventListener?.('beforeunload', onPageHide);
    win?.addEventListener?.('pagehide', onPageHide);
    win?.addEventListener?.('pageshow', onPageShow);
  };

  const detachLifecycleListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    const doc = getDoc();
    const win = getWin();
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('focus', onWindowFocus);
    win?.removeEventListener?.('beforeunload', onPageHide);
    win?.removeEventListener?.('pagehide', onPageHide);
    win?.removeEventListener?.('pageshow', onPageShow);
  };

  const teardownTransport = ({ broadcastResign = true } = {}) => {
    clearHideTimer();
    clearElectionTimer();
    clearHeartbeatTimer();
    clearLeaseWatchTimer();
    clearReconnectTimer();
    const wasLeader = role === 'leader';
    role = 'idle';
    currentLeader = null;
    supersededCount = 0;
    errorCount = 0;
    closeEventSource();
    if (wasLeader && broadcastResign && !directMode) {
      postBus({ type: 'leader-resign' });
    }
    if (channel) {
      try {
        channel.removeEventListener?.('message', handleBusMessage);
        if (channel.onmessage === handleBusMessage) channel.onmessage = null;
        channel.close?.();
      } catch {
        // Ignore close errors on teardown.
      }
      channel = null;
    }
  };

  const startTransport = (uid, forceDirect) => {
    teardownTransport({ broadcastResign: false });
    activeUserId = uid;
    const BCCtor = getBroadcastChannelCtor();
    const android = isAndroidApp(getWin(), getNav());
    directMode = Boolean(forceDirect || android || typeof BCCtor !== 'function');

    attachLifecycleListeners();

    if (!directMode) {
      try {
        channel = new BCCtor(NOTIFY_BUS_CHANNEL);
        if (typeof channel.addEventListener === 'function') {
          channel.addEventListener('message', handleBusMessage);
        } else {
          channel.onmessage = handleBusMessage;
        }
      } catch {
        channel = null;
        directMode = true;
      }
    }

    if (directMode) {
      becomeLeader();
    } else {
      startElection(false);
    }
  };

  const subscribe = ({ userId, onEvent = null, onSummary = null, onWake = null, forceDirect = false } = {}) => {
    if (userId === null || userId === undefined || String(userId).trim() === '') {
      return () => {};
    }
    const uid = String(userId);
    const sub = { userId: uid, onEvent, onSummary, onWake, forceDirect: Boolean(forceDirect) };
    const needStart =
      subscribers.size === 0 ||
      activeUserId !== uid ||
      (sub.forceDirect && !directMode);

    subscribers.add(sub);
    if (needStart) {
      startTransport(uid, sub.forceDirect);
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      subscribers.delete(sub);
      if (subscribers.size === 0) {
        teardownTransport({ broadcastResign: true });
        detachLifecycleListeners();
        activeUserId = null;
      }
    };
  };

  const reset = () => {
    subscribers.clear();
    teardownTransport({ broadcastResign: false });
    detachLifecycleListeners();
    activeUserId = null;
    directMode = false;
  };

  const getState = () => ({
    tabId,
    userId: activeUserId,
    role,
    directMode,
    subscriberCount: subscribers.size,
    hasEventSource: Boolean(eventSource),
    supersededCount,
    errorCount,
    leaderTabId: currentLeader?.tabId ?? null,
  });

  return {
    subscribe,
    reset,
    getState,
  };
}

const defaultClient = createNotifyClient();

/**
 * Subscribe to the page-level singleton notification stream for userId.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeNotifications(options) {
  return defaultClient.subscribe(options);
}

/**
 * Reset the module-level singleton notification client (intended for unit tests).
 */
export function resetNotifyStreamForTests() {
  defaultClient.reset();
}
