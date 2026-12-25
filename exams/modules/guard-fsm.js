/**
 * Deterministic finite state machine for written-exam anti-switch enforcement.
 * Consolidates all legacy guard flags, timers, and DOM listeners under ui/core/lifecycle.js.
 *
 * State transition graph:
 *   IDLE -> SETTLING -> ARMED -> GRACE -> REPORTING -> TERMINATED
 *                         ^        |         |
 *                         |________|         +--> SETTLING (warning, re-arm)
 *                      (focus recovered)     +--> IDLE (needsFullscreenGate / error)
 *   ANY STATE --disarm()--> IDLE (all timers & listeners strictly disposed)
 */

import { createScope } from '../../ui/core/lifecycle.js';

export const GUARD_STATES = Object.freeze({
  IDLE: 'IDLE',
  SETTLING: 'SETTLING',
  ARMED: 'ARMED',
  GRACE: 'GRACE',
  REPORTING: 'REPORTING',
  TERMINATED: 'TERMINATED',
});

function resolveNumeric(valOrFn, fallback) {
  const raw = typeof valOrFn === 'function' ? valOrFn() : valOrFn;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createAntiSwitchGuard({
  env = {},
  settleMs = 450,
  graceMs = 0,
  blurDebounceMs = 150,
  maxViolations = 1,
  requireFullscreen = true,
  focusModeClass = 'exam-focus-mode',
  canArm = () => true,
  onViolation = async () => ({ terminated: true }),
  onPageLeave = () => {},
  onBlockedShortcut = () => {},
  onStateChange = () => {},
  onGraceRecovered = () => {},
  onError = () => {},
  now = () => Date.now(),
  setTimeoutFn = globalThis.setTimeout.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
  setIntervalFn = globalThis.setInterval.bind(globalThis),
  clearIntervalFn = globalThis.clearInterval.bind(globalThis),
} = {}) {
  const getWindow = () => (Object.hasOwn(env, 'window') ? env.window : globalThis.window);
  const getDocument = () => (Object.hasOwn(env, 'document') ? env.document : globalThis.document);

  let currentState = GUARD_STATES.IDLE;
  let epoch = 0;
  let violationCount = 0;
  let assetDownloadGraceUntil = 0;
  let pendingViolation = null;
  let activeSettleMs = settleMs;
  let activeGraceMs = graceMs;
  let activeMaxViolations = maxViolations;
  let listenerScope = null;
  let timerScope = null;
  let cancelBlurTimer = null;
  let cancelGraceTimer = null;
  let cancelSettleTimer = null;

  const makeScope = () => createScope({
    doc: getDocument(),
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    onError,
  });

  const transition = (nextState, meta = {}) => {
    if (currentState === nextState) return;
    const prevState = currentState;
    currentState = nextState;
    onStateChange({ from: prevState, to: nextState, ...meta });
  };

  const setFocusMode = (enabled) => {
    const doc = getDocument();
    if (!focusModeClass || !doc?.body?.classList) return;
    if (enabled) doc.body.classList.add(focusModeClass);
    else doc.body.classList.remove(focusModeClass);
  };

  const clearTimers = () => {
    cancelSettleTimer = null;
    cancelBlurTimer = null;
    cancelGraceTimer = null;
    pendingViolation = null;
    if (timerScope) {
      timerScope.dispose();
      timerScope = null;
    }
  };

  const detachListeners = () => {
    if (listenerScope) {
      listenerScope.dispose();
      listenerScope = null;
    }
  };

  const ensureTimerScope = () => {
    if (!timerScope || timerScope.disposed) {
      timerScope = makeScope();
    }
    return timerScope;
  };

  const isDocFocused = () => {
    const doc = getDocument();
    if (!doc) return true;
    return typeof doc.hasFocus === 'function' ? Boolean(doc.hasFocus()) : true;
  };

  const isFullscreenActive = () => {
    const doc = getDocument();
    if (!requireFullscreen) return true;
    return Boolean(doc?.fullscreenElement);
  };

  const isStillOut = () => {
    const doc = getDocument();
    if (!doc) return false;
    return Boolean(doc.hidden) || !isDocFocused() || !isFullscreenActive();
  };

  const isInDownloadGrace = () => now() < assetDownloadGraceUntil;

  const tryRecoverFromGrace = () => {
    if (currentState !== GUARD_STATES.GRACE) return false;
    if (isStillOut()) return false;
    const recovered = pendingViolation;
    if (cancelGraceTimer) {
      const cancel = cancelGraceTimer;
      cancelGraceTimer = null;
      cancel();
    }
    if (cancelBlurTimer) {
      const cancel = cancelBlurTimer;
      cancelBlurTimer = null;
      cancel();
    }
    pendingViolation = null;
    transition(GUARD_STATES.ARMED, { recovered: true, reason: recovered?.reason });
    onGraceRecovered({ reason: recovered?.reason, detail: recovered?.detail });
    return true;
  };

  const reportViolation = async (reason, detail) => {
    if (currentState !== GUARD_STATES.ARMED && currentState !== GUARD_STATES.GRACE) {
      return { ignored: true, state: currentState };
    }
    const opEpoch = epoch;
    clearTimers();
    detachListeners();
    setFocusMode(false);
    transition(GUARD_STATES.REPORTING, { reason, detail });

    try {
      const res = await onViolation({ reason, detail, violationCount });
      if (opEpoch !== epoch || currentState !== GUARD_STATES.REPORTING) {
        return { ignored: true, stale: true };
      }

      const maxLimit = resolveNumeric(activeMaxViolations, 1);
      const nextCount = Number.isFinite(Number(res?.violationCount))
        ? Number(res.violationCount)
        : (res?.ignored ? violationCount : violationCount + 1);
      violationCount = nextCount;

      const reachedLimit = maxLimit > 0 && violationCount >= maxLimit;
      if (res?.terminated || (!res?.ignored && reachedLimit)) {
        clearTimers();
        detachListeners();
        setFocusMode(false);
        transition(GUARD_STATES.TERMINATED, { reason, detail, violationCount });
        return { terminated: true, violationCount, result: res };
      }

      if (res?.needsFullscreenGate || res?.rearm === false) {
        clearTimers();
        detachListeners();
        setFocusMode(false);
        transition(GUARD_STATES.IDLE, { reason, detail, violationCount, needsFullscreenGate: Boolean(res?.needsFullscreenGate) });
        return { terminated: false, violationCount, result: res };
      }

      // Warning recorded but candidate remains eligible to continue -> re-arm via SETTLING.
      armInternal({
        settleMs: res?.rearmSettleMs ?? activeSettleMs,
        graceMs: activeGraceMs,
        maxViolations: activeMaxViolations,
        fromReporting: true,
      });
      return { terminated: false, violationCount, result: res };
    } catch (err) {
      if (opEpoch !== epoch || currentState !== GUARD_STATES.REPORTING) {
        return { ignored: true, stale: true };
      }
      clearTimers();
      detachListeners();
      setFocusMode(false);
      transition(GUARD_STATES.IDLE, { reason, detail, error: err });
      onError(err, { reason, detail });
      return { error: err };
    }
  };

  const scheduleViolation = (reason, detail) => {
    if (currentState !== GUARD_STATES.ARMED && currentState !== GUARD_STATES.GRACE) return;
    if (reason === 'window_blur' && isInDownloadGrace()) return;

    const effectiveGraceMs = resolveNumeric(activeGraceMs, 0);
    if (effectiveGraceMs <= 0) {
      void reportViolation(reason, detail);
      return;
    }

    if (currentState === GUARD_STATES.GRACE) {
      // Already in grace countdown; keep the active grace timer running (idempotent, never extends deadline).
      return;
    }

    pendingViolation = { reason, detail };
    transition(GUARD_STATES.GRACE, { reason, detail, graceMs: effectiveGraceMs });
    const scope = ensureTimerScope();
    const opEpoch = epoch;
    cancelGraceTimer = scope.setTimeout(() => {
      cancelGraceTimer = null;
      if (opEpoch !== epoch || currentState !== GUARD_STATES.GRACE) return;
      if (reason === 'window_blur' && isInDownloadGrace()) {
        pendingViolation = null;
        transition(GUARD_STATES.ARMED, { recovered: true, reason: 'download_grace' });
        return;
      }
      if (!isStillOut()) {
        const recovered = pendingViolation;
        pendingViolation = null;
        transition(GUARD_STATES.ARMED, { recovered: true, reason: recovered?.reason });
        onGraceRecovered({ reason: recovered?.reason, detail: recovered?.detail });
        return;
      }
      void reportViolation(reason, detail);
    }, effectiveGraceMs);
  };

  const onVisibilityChange = () => {
    const doc = getDocument();
    if (!doc) return;
    if (currentState === GUARD_STATES.GRACE) {
      if (!doc.hidden) tryRecoverFromGrace();
      return;
    }
    if (currentState === GUARD_STATES.ARMED && doc.hidden) {
      scheduleViolation('tab_hidden', '浏览器页面进入后台或切换了标签页');
    }
  };

  const onWindowBlur = () => {
    if (currentState !== GUARD_STATES.ARMED) return;
    if (isInDownloadGrace()) return;
    if (cancelBlurTimer) {
      cancelBlurTimer();
      cancelBlurTimer = null;
    }
    const debounce = resolveNumeric(blurDebounceMs, 150);
    if (debounce <= 0) {
      if (currentState === GUARD_STATES.ARMED && !isInDownloadGrace() && !isDocFocused()) {
        scheduleViolation('window_blur', '浏览器窗口失去焦点或切换到其他软件');
      }
      return;
    }
    const scope = ensureTimerScope();
    const opEpoch = epoch;
    cancelBlurTimer = scope.setTimeout(() => {
      cancelBlurTimer = null;
      if (opEpoch !== epoch || currentState !== GUARD_STATES.ARMED) return;
      if (isInDownloadGrace()) return;
      if (!isDocFocused()) {
        scheduleViolation('window_blur', '浏览器窗口失去焦点或切换到其他软件');
      }
    }, debounce);
  };

  const onWindowFocus = () => {
    if (cancelBlurTimer) {
      cancelBlurTimer();
      cancelBlurTimer = null;
    }
    if (currentState === GUARD_STATES.GRACE) {
      tryRecoverFromGrace();
    }
  };

  const onFullscreenChange = () => {
    const doc = getDocument();
    if (!doc) return;
    if (currentState === GUARD_STATES.GRACE) {
      if (isFullscreenActive()) tryRecoverFromGrace();
      return;
    }
    if (currentState === GUARD_STATES.ARMED && !isFullscreenActive()) {
      scheduleViolation('fullscreen_exit', '考场页面退出了全屏模式');
    }
  };

  const onPageHide = () => {
    if (currentState !== GUARD_STATES.ARMED && currentState !== GUARD_STATES.GRACE) return;
    clearTimers();
    detachListeners();
    setFocusMode(false);
    transition(GUARD_STATES.REPORTING, { reason: 'page_leave', detail: '浏览器触发 page_leave' });
    onPageLeave({ reason: 'page_leave', detail: '浏览器触发 page_leave' });
  };

  const onContextMenu = (e) => {
    if (currentState === GUARD_STATES.ARMED || currentState === GUARD_STATES.GRACE) {
      e?.preventDefault?.();
    }
  };

  const onKeyDownGuard = (e) => {
    if (currentState !== GUARD_STATES.ARMED && currentState !== GUARD_STATES.GRACE) return;
    const key = String(e?.key || '').toLowerCase();
    const blocked = key === 'f12'
      || ((e?.ctrlKey || e?.metaKey) && e?.shiftKey && ['i', 'j', 'c'].includes(key))
      || ((e?.ctrlKey || e?.metaKey) && key === 'u');
    if (blocked) {
      e?.preventDefault?.();
      onBlockedShortcut(e);
    }
  };

  const attachListeners = () => {
    if (listenerScope && !listenerScope.disposed) return;
    const doc = getDocument();
    const win = getWindow();
    listenerScope = makeScope();
    if (doc) {
      listenerScope.on(doc, 'visibilitychange', onVisibilityChange);
      listenerScope.on(doc, 'fullscreenchange', onFullscreenChange);
      listenerScope.on(doc, 'contextmenu', onContextMenu);
      listenerScope.on(doc, 'keydown', onKeyDownGuard, true);
    }
    if (win) {
      listenerScope.on(win, 'blur', onWindowBlur);
      listenerScope.on(win, 'focus', onWindowFocus);
      listenerScope.on(win, 'pagehide', onPageHide);
    }
  };

  const armInternal = ({
    settleMs: nextSettleMs = settleMs,
    graceMs: nextGraceMs = graceMs,
    maxViolations: nextMaxViolations = maxViolations,
    fromReporting = false,
  } = {}) => {
    if (currentState === GUARD_STATES.TERMINATED) return false;
    if (currentState === GUARD_STATES.REPORTING && !fromReporting) return false;

    epoch += 1;
    const opEpoch = epoch;
    activeSettleMs = nextSettleMs;
    activeGraceMs = nextGraceMs;
    activeMaxViolations = nextMaxViolations;

    clearTimers();
    attachListeners();
    setFocusMode(true);
    transition(GUARD_STATES.SETTLING, { settleMs: resolveNumeric(nextSettleMs, 450) });

    const effectiveSettleMs = resolveNumeric(nextSettleMs, 450);
    if (effectiveSettleMs <= 0) {
      if (canArm()) {
        transition(GUARD_STATES.ARMED);
        return true;
      }
      clearTimers();
      detachListeners();
      setFocusMode(false);
      transition(GUARD_STATES.IDLE, { abortedArm: true });
      return false;
    }

    const scope = ensureTimerScope();
    cancelSettleTimer = scope.setTimeout(() => {
      cancelSettleTimer = null;
      if (opEpoch !== epoch || currentState !== GUARD_STATES.SETTLING) return;
      if (canArm()) {
        transition(GUARD_STATES.ARMED);
      } else {
        clearTimers();
        detachListeners();
        setFocusMode(false);
        transition(GUARD_STATES.IDLE, { abortedArm: true });
      }
    }, effectiveSettleMs);
    return true;
  };

  const disarm = () => {
    epoch += 1;
    assetDownloadGraceUntil = 0;
    violationCount = 0;
    clearTimers();
    detachListeners();
    setFocusMode(false);
    transition(GUARD_STATES.IDLE, { disarmed: true });
  };

  const markAssetDownloadGrace = (durationMs = 2500) => {
    if (currentState !== GUARD_STATES.ARMED && currentState !== GUARD_STATES.GRACE) return false;
    const ms = resolveNumeric(durationMs, 2500);
    assetDownloadGraceUntil = Math.max(assetDownloadGraceUntil, now() + ms);
    return true;
  };

  return {
    get state() {
      return currentState;
    },
    getState: () => currentState,
    get isArmed() {
      return currentState === GUARD_STATES.ARMED || currentState === GUARD_STATES.GRACE;
    },
    get isActive() {
      return currentState !== GUARD_STATES.IDLE && currentState !== GUARD_STATES.TERMINATED;
    },
    get violationCount() {
      return violationCount;
    },
    getViolationCount: () => violationCount,
    getAssetDownloadGraceUntil: () => assetDownloadGraceUntil,
    getListenerCount: () => (listenerScope && !listenerScope.disposed ? listenerScope.size : 0),
    getTimerCount: () => (timerScope && !timerScope.disposed ? timerScope.size : 0),
    arm(opts = {}) {
      return armInternal(opts);
    },
    disarm,
    dispose: disarm,
    markAssetDownloadGrace,
    triggerViolation(reason, detail) {
      return reportViolation(reason, detail);
    },
  };
}
