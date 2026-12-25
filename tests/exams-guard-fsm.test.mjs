import test from 'node:test';
import assert from 'node:assert/strict';

import { createAntiSwitchGuard, GUARD_STATES } from '../exams/modules/guard-fsm.js';

function createFakeClock(startMs = 10_000) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, ms = 0) => {
    const id = nextId++;
    const delay = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
    timers.set(id, { id, fn, due: currentMs + delay, interval: null });
    return id;
  };

  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };

  const setIntervalFn = (fn, ms = 0) => {
    const id = nextId++;
    const delay = Number.isFinite(Number(ms)) ? Math.max(1, Number(ms)) : 1;
    timers.set(id, { id, fn, due: currentMs + delay, interval: delay });
    return id;
  };

  const clearIntervalFn = (id) => {
    timers.delete(id);
  };

  const advance = (ms) => {
    const target = currentMs + Math.max(0, ms);
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.due <= target && (!earliest || t.due < earliest.due || (t.due === earliest.due && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      currentMs = earliest.due;
      if (earliest.interval !== null) {
        earliest.due = currentMs + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
    }
    currentMs = target;
  };

  return {
    now: () => currentMs,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advance,
    pendingCount: () => timers.size,
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(event);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
    totalListenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

function createMockEnv({ hidden = false, focused = true, fullscreenElement = { tagName: 'HTML' } } = {}) {
  const classes = new Set();
  const winTarget = createEventTarget();
  const docTarget = createEventTarget();

  const win = {
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
    dispatch: winTarget.dispatch,
    listenerCount: winTarget.listenerCount,
    totalListenerCount: winTarget.totalListenerCount,
  };

  const doc = {
    hidden,
    fullscreenElement,
    _focused: focused,
    hasFocus() {
      return this._focused;
    },
    body: {
      classList: {
        add(cls) { classes.add(cls); },
        remove(cls) { classes.delete(cls); },
        contains(cls) { return classes.has(cls); },
      },
    },
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
    dispatch: docTarget.dispatch,
    listenerCount: docTarget.listenerCount,
    totalListenerCount: docTarget.totalListenerCount,
  };

  return {
    win,
    doc,
    totalListeners: () => win.totalListenerCount() + doc.totalListenerCount(),
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test('guard-fsm: IDLE -> SETTLING -> ARMED ignores blur/visibility/fullscreen/pagehide/shortcuts during SETTLING', () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  const transitions = [];
  let violationCalls = 0;
  let pageLeaveCalls = 0;
  let blockedShortcuts = 0;

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 450,
    graceMs: 0,
    onViolation: async () => {
      violationCalls += 1;
      return { terminated: true };
    },
    onPageLeave: () => { pageLeaveCalls += 1; },
    onBlockedShortcut: () => { blockedShortcuts += 1; },
    onStateChange: (ev) => transitions.push(`${ev.from}->${ev.to}`),
    ...clock,
  });

  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(guard.isArmed, false);
  assert.equal(env.totalListeners(), 0);
  assert.equal(env.doc.body.classList.contains('exam-focus-mode'), false);

  assert.equal(guard.arm(), true);
  assert.equal(guard.state, GUARD_STATES.SETTLING);
  assert.equal(guard.isArmed, false);
  assert.equal(guard.isActive, true);
  assert.equal(env.doc.body.classList.contains('exam-focus-mode'), true);
  assert.equal(env.totalListeners(), 7);

  // During SETTLING (t + 200ms), all switch events & shortcuts must be ignored.
  clock.advance(200);
  env.doc._focused = false;
  env.win.dispatch('blur');
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  env.doc.fullscreenElement = null;
  env.doc.dispatch('fullscreenchange');
  env.win.dispatch('pagehide');

  let ctxPrevented = false;
  env.doc.dispatch('contextmenu', { preventDefault() { ctxPrevented = true; } });
  let keyPrevented = false;
  env.doc.dispatch('keydown', { key: 'F12', preventDefault() { keyPrevented = true; } });

  clock.advance(200); // t = 400ms, still inside 450ms settle window
  assert.equal(guard.state, GUARD_STATES.SETTLING);
  assert.equal(violationCalls, 0);
  assert.equal(pageLeaveCalls, 0);
  assert.equal(blockedShortcuts, 0);
  assert.equal(ctxPrevented, false);
  assert.equal(keyPrevented, false);

  // Restore focus/fullscreen before settle finishes, then cross 450ms -> ARMED.
  env.doc._focused = true;
  env.doc.hidden = false;
  env.doc.fullscreenElement = { tagName: 'HTML' };
  clock.advance(50);

  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(guard.isArmed, true);
  assert.deepEqual(transitions, ['IDLE->SETTLING', 'SETTLING->ARMED']);

  // Now contextmenu & DevTools shortcuts are blocked in ARMED.
  env.doc.dispatch('contextmenu', { preventDefault() { ctxPrevented = true; } });
  assert.equal(ctxPrevented, true);

  for (const keyEvt of [
    { key: 'F12' },
    { key: 'I', ctrlKey: true, shiftKey: true },
    { key: 'j', metaKey: true, shiftKey: true },
    { key: 'c', ctrlKey: true, shiftKey: true },
    { key: 'u', ctrlKey: true },
  ]) {
    let prevented = false;
    env.doc.dispatch('keydown', { ...keyEvt, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, `expected ${JSON.stringify(keyEvt)} to be blocked`);
  }
  assert.equal(blockedShortcuts, 5);

  let normalPrevented = false;
  env.doc.dispatch('keydown', { key: 'c', ctrlKey: true, shiftKey: false, preventDefault() { normalPrevented = true; } });
  assert.equal(normalPrevented, false);
  assert.equal(blockedShortcuts, 5);

  guard.disarm();
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
});

test('guard-fsm: aborts SETTLING back to IDLE with zero leaks if canArm() becomes false', () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  let eligible = true;

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 300,
    canArm: () => eligible,
    ...clock,
  });

  guard.arm();
  assert.equal(guard.state, GUARD_STATES.SETTLING);
  assert.equal(env.totalListeners(), 7);

  eligible = false;
  clock.advance(300);

  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(env.doc.body.classList.contains('exam-focus-mode'), false);
});

test('guard-fsm: assetDownloadGraceUntil exempts download-bar window blur and transient <150ms blur', async () => {
  const clock = createFakeClock(50_000);
  const env = createMockEnv();
  const reported = [];

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 100,
    graceMs: 0,
    blurDebounceMs: 150,
    maxViolations: 1,
    onViolation: async (payload) => {
      reported.push(payload);
      return { terminated: true, violationCount: 1 };
    },
    ...clock,
  });

  guard.arm();
  clock.advance(100);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  // 1. Transient blur (<150ms) where focus returns before debounce fires -> ignored.
  env.doc._focused = false;
  env.win.dispatch('blur');
  clock.advance(100);
  env.doc._focused = true;
  env.win.dispatch('focus');
  clock.advance(200);
  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(reported.length, 0);

  // 2. Legitimate exam asset download triggers 2500ms blur grace -> blur inside window ignored.
  assert.equal(guard.markAssetDownloadGrace(2500), true);
  assert.equal(guard.getAssetDownloadGraceUntil(), clock.now() + 2500);

  clock.advance(100);
  env.doc._focused = false;
  env.win.dispatch('blur');
  clock.advance(300);
  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(reported.length, 0);

  // 3. Download grace started mid-debounce still exempts blur.
  clock.advance(2500); // past original download grace
  env.doc._focused = false;
  env.win.dispatch('blur');
  clock.advance(80);
  guard.markAssetDownloadGrace(1000);
  clock.advance(100);
  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(reported.length, 0);

  // 4. After download grace expires, sustained blur >=150ms triggers violation -> TERMINATED.
  clock.advance(1000);
  env.doc._focused = false;
  env.win.dispatch('blur');
  clock.advance(150);
  await flushMicrotasks();

  assert.equal(reported.length, 1);
  assert.equal(reported[0].reason, 'window_blur');
  assert.equal(guard.state, GUARD_STATES.TERMINATED);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
});

test('guard-fsm: GRACE window cancels violation when focus/visibility/fullscreen recovers in time', async () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  const recoveredEvents = [];
  let violations = 0;

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 100,
    graceMs: 2000,
    blurDebounceMs: 150,
    onViolation: async () => {
      violations += 1;
      return { terminated: true };
    },
    onGraceRecovered: (ev) => recoveredEvents.push(ev),
    ...clock,
  });

  guard.arm();
  clock.advance(100);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  // Case A: tab hidden -> GRACE -> returns visible before 2000ms -> back to ARMED.
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  assert.equal(guard.state, GUARD_STATES.GRACE);
  assert.equal(clock.pendingCount(), 1);

  clock.advance(900);
  env.doc.hidden = false;
  env.doc.dispatch('visibilitychange');
  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0].reason, 'tab_hidden');

  clock.advance(3000);
  assert.equal(violations, 0);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  // Case B: fullscreen exit -> GRACE -> re-enters fullscreen before 2000ms -> back to ARMED.
  env.doc.fullscreenElement = null;
  env.doc.dispatch('fullscreenchange');
  assert.equal(guard.state, GUARD_STATES.GRACE);

  clock.advance(1500);
  env.doc.fullscreenElement = { tagName: 'HTML' };
  env.doc.dispatch('fullscreenchange');
  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(recoveredEvents.length, 2);
  assert.equal(recoveredEvents[1].reason, 'fullscreen_exit');

  // Case C: window blur -> 150ms debounce -> GRACE -> passive focus restore without focus event -> timer checks isStillOut() -> ARMED.
  env.doc._focused = false;
  env.win.dispatch('blur');
  clock.advance(150);
  assert.equal(guard.state, GUARD_STATES.GRACE);

  clock.advance(1000);
  env.doc._focused = true; // no 'focus' event dispatched
  clock.advance(1000);
  await flushMicrotasks();

  assert.equal(guard.state, GUARD_STATES.ARMED);
  assert.equal(violations, 0);
  assert.equal(recoveredEvents.length, 3);
  assert.equal(recoveredEvents[2].reason, 'window_blur');

  guard.disarm();
});

test('guard-fsm: GRACE timeout -> REPORTING idempotency under concurrent switches -> re-arm -> TERMINATED at maxViolations', async () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  const transitions = [];
  const calls = [];
  let deferred = null;

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 300,
    graceMs: 1000,
    blurDebounceMs: 150,
    maxViolations: 2,
    onViolation: (payload) => {
      calls.push(payload);
      deferred = createDeferred();
      return deferred.promise;
    },
    onStateChange: (ev) => transitions.push(`${ev.from}->${ev.to}`),
    ...clock,
  });

  guard.arm();
  clock.advance(300);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  // Violation #1: tab_hidden starts 1000ms grace; concurrent blur/fullscreen during GRACE must NOT extend or duplicate.
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  assert.equal(guard.state, GUARD_STATES.GRACE);

  clock.advance(600);
  env.doc._focused = false;
  env.win.dispatch('blur');
  env.doc.fullscreenElement = null;
  env.doc.dispatch('fullscreenchange');
  assert.equal(guard.state, GUARD_STATES.GRACE);
  assert.equal(calls.length, 0);

  // Exact 400ms later (total 1000ms since tab_hidden) -> REPORTING!
  clock.advance(400);
  assert.equal(guard.state, GUARD_STATES.REPORTING);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reason, 'tab_hidden');
  assert.equal(env.totalListeners(), 0);

  // While REPORTING is in-flight, repeated events & direct triggerViolation MUST be strictly idempotent.
  env.doc.dispatch('visibilitychange');
  env.win.dispatch('blur');
  env.doc.dispatch('fullscreenchange');
  env.win.dispatch('pagehide');
  const dupRes = await guard.triggerViolation('window_blur', 'concurrent');
  assert.equal(dupRes.ignored, true);
  assert.equal(calls.length, 1);

  // Resolve violation #1 as non-terminal warning -> re-arms via SETTLING -> ARMED.
  env.doc.hidden = false;
  env.doc._focused = true;
  env.doc.fullscreenElement = { tagName: 'HTML' };
  deferred.resolve({ terminated: false, violationCount: 1 });
  await flushMicrotasks();

  assert.equal(guard.violationCount, 1);
  assert.equal(guard.state, GUARD_STATES.SETTLING);
  assert.equal(env.totalListeners(), 7);

  clock.advance(300);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  // Violation #2 reaches maxViolations=2 -> TERMINATED!
  env.doc.fullscreenElement = null;
  env.doc.dispatch('fullscreenchange');
  assert.equal(guard.state, GUARD_STATES.GRACE);
  clock.advance(1000);
  assert.equal(guard.state, GUARD_STATES.REPORTING);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].reason, 'fullscreen_exit');

  deferred.resolve({ terminated: false, violationCount: 2 });
  await flushMicrotasks();

  assert.equal(guard.state, GUARD_STATES.TERMINATED);
  assert.equal(guard.violationCount, 2);
  assert.equal(guard.isArmed, false);
  assert.equal(guard.isActive, false);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(env.doc.body.classList.contains('exam-focus-mode'), false);

  // In TERMINATED state, arm() refuses until disarm(), and stray events do nothing.
  assert.equal(guard.arm(), false);
  assert.equal(guard.state, GUARD_STATES.TERMINATED);
  const afterTerm = await guard.triggerViolation('tab_hidden', 'late');
  assert.equal(afterTerm.ignored, true);
  assert.equal(calls.length, 2);

  assert.deepEqual(transitions, [
    'IDLE->SETTLING',
    'SETTLING->ARMED',
    'ARMED->GRACE',
    'GRACE->REPORTING',
    'REPORTING->SETTLING',
    'SETTLING->ARMED',
    'ARMED->GRACE',
    'GRACE->REPORTING',
    'REPORTING->TERMINATED',
  ]);
});

test('guard-fsm: warning with needsFullscreenGate pauses in IDLE until explicit re-arm', async () => {
  const clock = createFakeClock();
  const env = createMockEnv();

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 100,
    graceMs: 0,
    maxViolations: 3,
    onViolation: async () => ({ terminated: false, violationCount: 1, needsFullscreenGate: true }),
    ...clock,
  });

  guard.arm();
  clock.advance(100);
  env.doc.fullscreenElement = null;
  env.doc.dispatch('fullscreenchange');
  await flushMicrotasks();

  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(guard.violationCount, 1);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);

  // User clicks fullscreen re-entry gate -> re-arms cleanly.
  env.doc.fullscreenElement = { tagName: 'HTML' };
  assert.equal(guard.arm(), true);
  clock.advance(100);
  assert.equal(guard.state, GUARD_STATES.ARMED);
  guard.disarm();
});

test('guard-fsm: pagehide fires onPageLeave once while ARMED and detaches listeners', () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  const leaves = [];

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 100,
    onPageLeave: (ev) => leaves.push(ev),
    ...clock,
  });

  guard.arm();
  clock.advance(100);
  assert.equal(guard.state, GUARD_STATES.ARMED);

  env.win.dispatch('pagehide');
  env.win.dispatch('pagehide'); // second dispatch ignored (listeners already removed)
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0].reason, 'page_leave');
  assert.equal(guard.state, GUARD_STATES.REPORTING);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
});

test('guard-fsm: disarm() from SETTLING, GRACE, REPORTING, and TERMINATED leaves zero timers/listeners and cancels stale promises', async () => {
  const clock = createFakeClock();
  const env = createMockEnv();
  let violationCalls = 0;
  let deferred = null;

  const guard = createAntiSwitchGuard({
    env: { window: env.win, document: env.doc },
    settleMs: 400,
    graceMs: 1000,
    maxViolations: 2,
    onViolation: () => {
      violationCalls += 1;
      deferred = createDeferred();
      return deferred.promise;
    },
    ...clock,
  });

  // 1. disarm() during SETTLING
  guard.arm();
  assert.equal(guard.state, GUARD_STATES.SETTLING);
  guard.disarm();
  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
  clock.advance(1000);
  assert.equal(guard.state, GUARD_STATES.IDLE);

  // 2. disarm() during GRACE
  guard.arm();
  clock.advance(400);
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  assert.equal(guard.state, GUARD_STATES.GRACE);
  guard.disarm();
  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
  clock.advance(2000);
  assert.equal(violationCalls, 0);

  // 3. disarm() during REPORTING invalidates late-resolving in-flight promise (epoch guard)
  env.doc.hidden = false;
  guard.arm();
  clock.advance(400);
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  clock.advance(1000);
  assert.equal(guard.state, GUARD_STATES.REPORTING);
  assert.equal(violationCalls, 1);

  guard.disarm();
  assert.equal(guard.state, GUARD_STATES.IDLE);
  deferred.resolve({ terminated: true, violationCount: 2 });
  await flushMicrotasks();
  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);

  // 4. disarm() from TERMINATED resets cleanly so a fresh exam attempt can arm
  env.doc.hidden = false;
  guard.arm();
  clock.advance(400);
  env.doc.hidden = true;
  env.doc.dispatch('visibilitychange');
  clock.advance(1000);
  deferred.resolve({ terminated: true, violationCount: 2 });
  await flushMicrotasks();
  assert.equal(guard.state, GUARD_STATES.TERMINATED);

  guard.disarm();
  assert.equal(guard.state, GUARD_STATES.IDLE);
  assert.equal(guard.violationCount, 0);
  env.doc.hidden = false;
  assert.equal(guard.arm(), true);
  clock.advance(400);
  assert.equal(guard.state, GUARD_STATES.ARMED);
  guard.disarm();
  assert.equal(env.totalListeners(), 0);
  assert.equal(clock.pendingCount(), 0);
});
