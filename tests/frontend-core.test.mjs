import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { esc, escAttr, safeHttpUrl, avatarKey, avatarMarkup } from '../ui/core/escape.js';
import {
  STORAGE_KEYS,
  readPref,
  writePref,
  removePref,
  readCachedSession,
  writeCachedSession,
  clearSessionCache,
  readCachedUnread,
  writeCachedUnread,
} from '../ui/core/storage.js';
import { writeClipboardText, copyWithFeedback } from '../ui/core/clipboard.js';
import { createScope } from '../ui/core/lifecycle.js';
import {
  NOTIFY_BUS_CHANNEL,
  subscribeNotifications,
  applyNotificationDot,
  resetNotifyStreamForTests,
  createNotifyClient,
} from '../ui/core/notify-stream.js';
import {
  isAndroidApp,
  getAndroidBridgeInfo,
  setAndroidDockEnabled,
  setAndroidBgPushEnabled,
  openAndroidNotificationSettings,
  openAndroidBatteryOrKeepAliveSettings,
  triggerAndroidUpdateCheck,
  sendAndroidTestNotification,
  notifyAndroidLogout,
} from '../ui/core/android-bridge.js';
import { createModalController, cloneData } from '../ui/core/modal.js';
import { createGithubCache } from '../ui/github/cache.js';
import { renderSettingsPage, handleSettingsAction } from '../ui/github/settings.js';
import { staticAssets } from '../backend/http/static-manifest.mjs';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createMemoryStorage({ throwOnSet = false, throwOnGet = false } = {}) {
  const map = new Map();
  return {
    _map: map,
    getItem(key) {
      if (throwOnGet) throw new Error('SecurityError');
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (throwOnSet) throw new Error('QuotaExceededError');
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
  };
}

function createEmitter() {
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
  };
}

function createBroadcastBus() {
  const channelsByName = new Map();
  const posted = [];
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.closed = false;
      this.onmessage = null;
      this._emitter = createEmitter();
      if (!channelsByName.has(name)) channelsByName.set(name, new Set());
      channelsByName.get(name).add(this);
    }
    addEventListener(type, fn) {
      this._emitter.addEventListener(type, fn);
    }
    removeEventListener(type, fn) {
      this._emitter.removeEventListener(type, fn);
    }
    postMessage(data) {
      if (this.closed) throw new Error('Channel closed');
      const clone = cloneData(data);
      posted.push({ name: this.name, data: clone });
      const peers = channelsByName.get(this.name) || new Set();
      for (const peer of [...peers]) {
        if (peer === this || peer.closed) continue;
        const evt = { data: cloneData(clone) };
        peer.onmessage?.(evt);
        peer._emitter.dispatch('message', evt);
      }
    }
    close() {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }
  return { MockBroadcastChannel, posted };
}

function createMockEventSourceFactory() {
  const instances = [];
  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.onerror = null;
      this._emitter = createEmitter();
      instances.push(this);
    }
    addEventListener(type, fn) {
      this._emitter.addEventListener(type, fn);
    }
    removeEventListener(type, fn) {
      this._emitter.removeEventListener(type, fn);
    }
    emit(type, data) {
      if (this.closed) return;
      const payload = typeof data === 'string' ? data : JSON.stringify(data ?? {});
      this._emitter.dispatch(type, { type, data: payload });
    }
    triggerError() {
      this.onerror?.(new Event('error'));
    }
    close() {
      this.closed = true;
    }
  }
  return {
    MockEventSource,
    instances,
    activeCount: () => instances.filter((es) => !es.closed).length,
  };
}

// ---------------------------------------------------------------------------
// 1. ui/core/escape.js
// ---------------------------------------------------------------------------
test('escape.js: esc, escAttr, safeHttpUrl, avatarKey, and avatarMarkup', () => {
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(0), '0');
  assert.equal(esc(false), 'false');
  assert.equal(escAttr, esc);
  assert.equal(
    esc(`<img src="x" onerror='alert(1)'> & "test"`),
    '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; &quot;test&quot;',
  );

  // safeHttpUrl
  assert.equal(safeHttpUrl('https://work.polarbearplan.cn/issues/?q=1'), 'https://work.polarbearplan.cn/issues/?q=1');
  assert.equal(safeHttpUrl('http://10.24.4.208:4317/serial/'), 'http://10.24.4.208:4317/serial/');
  assert.equal(safeHttpUrl('/notifications/?tab=all'), '/notifications/?tab=all');
  assert.equal(safeHttpUrl('#/repos/demo'), '#/repos/demo');
  assert.equal(safeHttpUrl('/notifications/', { allowRelative: false }), '');
  assert.equal(safeHttpUrl('#/repos', { allowRelative: false }), '');
  assert.equal(safeHttpUrl('//evil.example/phish'), '');
  assert.equal(safeHttpUrl('/\\evil.example/phish'), '');
  assert.equal(safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(safeHttpUrl('  JaVaScRiPt:alert(1) '), '');
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeHttpUrl('file:///etc/passwd'), '');
  assert.equal(safeHttpUrl('/ok\r\nSet-Cookie: evil=1'), '');
  assert.equal(safeHttpUrl(null), '');
  assert.equal(safeHttpUrl(undefined), '');

  // avatarKey & avatarMarkup
  assert.equal(avatarKey('alice', { alice: 'v3' }), 'alice:v:v3');
  assert.equal(avatarKey('alice', { alice: null }), 'alice:svg');
  assert.equal(avatarKey(null, {}), 'polar-lab:svg');
  assert.equal(avatarKey(undefined, null), 'polar-lab:svg');

  const customHtml = avatarMarkup('alice/bob', { 'alice/bob': 'v 2' }, 'avatar" onclick="x');
  assert.match(customHtml, /^<span class="avatar&quot; onclick=&quot;x"><img alt="" src="\/api\/profiles\/alice%2Fbob\/avatar\?v=v%202"><\/span>$/);
  assert.equal(/\sstyle\s*=/i.test(customHtml), false);

  const svgNull = avatarMarkup(null, null);
  const svgDefault = avatarMarkup('polar-lab', {});
  assert.equal(svgNull, svgDefault);
  assert.match(svgNull, /^<span class="avatar" aria-hidden="true"><svg viewBox="0 0 40 40">/);
  assert.equal(/\sstyle\s*=/i.test(svgNull), false);
});

// ---------------------------------------------------------------------------
// 2. ui/core/storage.js
// ---------------------------------------------------------------------------
test('storage.js: branchline:* pref migration, session cache lifecycle, and BroadcastChannel logout', () => {
  assert.equal(STORAGE_KEYS.SESSION_CACHE, 'gitpolar:shell-session:v1');
  assert.equal(STORAGE_KEYS.SESSION_UID, 'gitpolar:session-uid:v1');
  assert.equal(STORAGE_KEYS.NOTIFY_UNREAD, 'gitpolar:notify-unread:v1');
  assert.equal(STORAGE_KEYS.PREF_PREFIX, 'gitpolar:pref:v1:');

  const local = createMemoryStorage();
  const sessionA = createMemoryStorage();
  const sessionB = createMemoryStorage();
  const { MockBroadcastChannel, posted } = createBroadcastBus();

  // Legacy branchline:* migration on readPref
  local.setItem('branchline:pinned:7', JSON.stringify(['rover-sim', 'arm-ctrl']));
  const migrated = readPref('pinned:7', [], { storage: local });
  assert.deepEqual(migrated, ['rover-sim', 'arm-ctrl']);
  assert.equal(local.getItem('branchline:pinned:7'), null);
  assert.equal(local.getItem('gitpolar:pref:v1:pinned:7'), JSON.stringify(['rover-sim', 'arm-ctrl']));

  // Falsy values preserved
  assert.equal(writePref('flag', false, { storage: local }), true);
  assert.equal(readPref('flag', true, { storage: local }), false);
  assert.equal(writePref('zero', 0, { storage: local }), true);
  assert.equal(readPref('zero', 9, { storage: local }), 0);

  // Quota error preserves legacy key rather than deleting it
  const quotaStore = createMemoryStorage({ throwOnSet: true });
  quotaStore._map.set('branchline:keepme', JSON.stringify('ok'));
  assert.equal(readPref('keepme', 'fallback', { storage: quotaStore }), 'ok');
  assert.equal(quotaStore.getItem('branchline:keepme'), JSON.stringify('ok'));

  // Corrupt JSON falls back safely
  local.setItem('gitpolar:pref:v1:broken', '{not-json');
  assert.deepEqual(readPref('broken', { ok: true }, { storage: local }), { ok: true });

  // removePref clears both current and legacy
  local.setItem('branchline:theme', JSON.stringify('dark'));
  writePref('theme', 'light', { storage: local });
  assert.equal(local.getItem('branchline:theme'), null);
  removePref('theme', { storage: local });
  assert.equal(readPref('theme', 'dark', { storage: local }), 'dark');

  // Session caching (full session object + bare user object) & cross-tab invalidation
  const now = 1_700_000_000_000;
  writeCachedSession(
    {
      namespace: 'polar-lab',
      user: { id: 42, username: 'alice', name: 'Alice', role: 'admin', personalOnly: false },
      avatars: { alice: 'v5' },
      capabilities: { adminConsole: true, procurement: true },
      visibleLinks: ['/#/repos', '/admin/'],
    },
    { sessionStorage: sessionA, localStorage: local, now },
  );
  // Mirror into Tab B sessionStorage before logout
  sessionB.setItem(STORAGE_KEYS.SESSION_CACHE, sessionA.getItem(STORAGE_KEYS.SESSION_CACHE));

  const readA = readCachedSession({ sessionStorage: sessionA, localStorage: local, now: now + 5000 });
  assert.equal(readA?.user?.username, 'alice');
  assert.equal(readA?.avatars?.alice, 'v5');
  assert.deepEqual(readA?.visibleLinks, ['/#/repos', '/admin/']);
  assert.equal(local.getItem(STORAGE_KEYS.SESSION_UID), '42');

  // Unread cache
  assert.equal(writeCachedUnread(42, 7, { sessionStorage: sessionA, now }), true);
  assert.equal(readCachedUnread(42, { sessionStorage: sessionA, now: now + 1000 }), 7);
  assert.equal(readCachedUnread(99, { sessionStorage: sessionA, now: now + 1000 }), null);
  assert.equal(writeCachedUnread(42, -5, { sessionStorage: sessionA, now }), true);
  assert.equal(readCachedUnread(42, { sessionStorage: sessionA, now }), 0);

  // clearSessionCache uses removeItem (not '') and broadcasts session-cleared
  clearSessionCache({
    broadcast: true,
    sessionStorage: sessionA,
    localStorage: local,
    BroadcastChannel: MockBroadcastChannel,
  });
  assert.equal(sessionA.getItem(STORAGE_KEYS.SESSION_CACHE), null);
  assert.equal(sessionA.getItem(STORAGE_KEYS.NOTIFY_UNREAD), null);
  assert.equal(local._map.has(STORAGE_KEYS.SESSION_UID), false);
  assert.equal(local.getItem(STORAGE_KEYS.SESSION_UID), null);
  assert.ok(posted.some((m) => m.name === STORAGE_KEYS.SESSION_CHANNEL && m.data.type === 'session-cleared'));

  // Tab B with stale sessionStorage sees SESSION_UID === null and invalidates cleanly!
  assert.equal(readCachedSession({ sessionStorage: sessionB, localStorage: local, now: now + 6000 }), null);
  assert.equal(sessionB.getItem(STORAGE_KEYS.SESSION_CACHE), null);

  // Bare user object & privacy mode (localStorage throws)
  const throwingLocal = createMemoryStorage({ throwOnGet: true, throwOnSet: true });
  writeCachedSession(
    { id: 7, username: 'bob', name: 'Bob', role: 'writer' },
    { sessionStorage: sessionA, localStorage: throwingLocal, now },
  );
  const readPrivacy = readCachedSession({ sessionStorage: sessionA, localStorage: throwingLocal, now: now + 1000 });
  assert.equal(readPrivacy?.user?.username, 'bob');
  // Expired after 30 min
  assert.equal(readCachedSession({ sessionStorage: sessionA, localStorage: throwingLocal, now: now + 31 * 60 * 1000 }), null);
});

// ---------------------------------------------------------------------------
// 3. ui/core/clipboard.js
// ---------------------------------------------------------------------------
test('clipboard.js: secure Clipboard API, dialog[open] CSP-safe fallback, and button feedback', async () => {
  // 1. Secure context uses navigator.clipboard.writeText directly
  let written = null;
  const okSecure = await writeClipboardText('token-123', {
    win: { isSecureContext: true },
    nav: {
      clipboard: {
        async writeText(val) {
          written = val;
        },
      },
    },
    doc: {
      createElement() {
        throw new Error('Should not create textarea when Clipboard API succeeds');
      },
    },
  });
  assert.equal(okSecure, true);
  assert.equal(written, 'token-123');

  // 2. Non-secure LAN HTTP falls back to dialog[open] .gp-clipboard-sink without touching .style
  let prevFocusOpts = null;
  const prevFocused = {
    focus(opts) {
      prevFocusOpts = opts;
    },
  };
  let appendedTo = null;
  let removed = false;
  let copiedText = '';
  let styleTouched = false;
  const createdAttrs = new Map();
  const dialogHost = {
    appendChild(node) {
      appendedTo = 'dialog';
      this._child = node;
    },
  };
  const mockDoc = {
    activeElement: prevFocused,
    body: {
      appendChild() {
        appendedTo = 'body';
      },
    },
    querySelector(sel) {
      return sel === 'dialog[open]' ? dialogHost : null;
    },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      const node = {
        className: '',
        value: '',
        tabIndex: 0,
        setAttribute(k, v) {
          if (k.toLowerCase() === 'style') styleTouched = true;
          createdAttrs.set(k, v);
        },
        focus() {},
        select() {},
        setSelectionRange() {},
        remove() {
          removed = true;
        },
      };
      Object.defineProperty(node, 'style', {
        get() {
          styleTouched = true;
          return {};
        },
      });
      return node;
    },
    execCommand(cmd) {
      assert.equal(cmd, 'copy');
      copiedText = dialogHost._child?.value || '';
      return true;
    },
  };

  const okFallback = await writeClipboardText('http://10.24.4.208:4317/repo.git', {
    win: { isSecureContext: false },
    nav: {},
    doc: mockDoc,
  });
  assert.equal(okFallback, true);
  assert.equal(appendedTo, 'dialog');
  assert.equal(dialogHost._child.className, 'gp-clipboard-sink');
  assert.equal(createdAttrs.get('readonly'), '');
  assert.equal(createdAttrs.get('aria-hidden'), 'true');
  assert.equal(dialogHost._child.tabIndex, -1);
  assert.equal(styleTouched, false);
  assert.equal(copiedText, 'http://10.24.4.208:4317/repo.git');
  assert.equal(removed, true);
  assert.deepEqual(prevFocusOpts, { preventScroll: true });

  // 3. copyWithFeedback handles rapid clicks and restores true original HTML
  const classes = new Set();
  const buttonEl = {
    isConnected: true,
    innerHTML: '<span>复制</span>',
    textContent: '复制',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    },
  };
  let callbackResult = null;
  await copyWithFeedback('abc', {
    buttonEl,
    doneHtml: '<i>✓</i>已复制',
    durationMs: 30,
    onResult: (ok) => {
      callbackResult = ok;
    },
    win: { isSecureContext: true },
    nav: { clipboard: { async writeText() {} } },
  });
  assert.equal(callbackResult, true);
  assert.equal(buttonEl.innerHTML, '<i>✓</i>已复制');
  assert.equal(classes.has('is-copied'), true);

  // Second rapid click before timeout must still restore original HTML, not "已复制"
  await copyWithFeedback('def', {
    buttonEl,
    doneHtml: '<i>✓</i>已复制',
    durationMs: 30,
    win: { isSecureContext: true },
    nav: { clipboard: { async writeText() {} } },
  });
  await pause(55);
  assert.equal(buttonEl.innerHTML, '<span>复制</span>');
  assert.equal(classes.has('is-copied'), false);

  // 4. Failure selects fallbackSelectEl
  let selectedFallback = false;
  const fallbackInput = {
    value: 'secret-token',
    focus() {},
    select() {
      selectedFallback = true;
    },
    setSelectionRange() {},
  };
  const failed = await copyWithFeedback('secret-token', {
    fallbackSelectEl: fallbackInput,
    win: { isSecureContext: false },
    nav: {},
    doc: { createElement: () => ({}), body: null, documentElement: null },
  });
  assert.equal(failed, false);
  assert.equal(selectedFallback, true);
});

// ---------------------------------------------------------------------------
// 4. ui/core/lifecycle.js
// ---------------------------------------------------------------------------
test('lifecycle.js: scope cleanup, AbortController, exponential backoff poll, hidden pause, and trigger()', async () => {
  const errors = [];
  const docEmitter = createEmitter();
  const mockDoc = {
    hidden: false,
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener,
  };

  const scope = createScope({ doc: mockDoc, onError: (err) => errors.push(err) });
  let cleaned = 0;
  scope.add(() => {
    throw new Error('boom');
  });
  scope.add(() => {
    cleaned += 1;
  });

  const target = createEmitter();
  let clicks = 0;
  scope.on(target, 'click', () => {
    clicks += 1;
  });
  target.dispatch('click');
  assert.equal(clicks, 1);

  const ctrl = scope.abortController();
  assert.equal(ctrl.signal.aborted, false);

  let timeoutFired = 0;
  scope.setTimeout(() => {
    timeoutFired += 1;
  }, 15);
  await pause(30);
  assert.equal(timeoutFired, 1);

  // Test poll backoff with deterministic fake timers
  const scheduledDelays = [];
  const pendingTimers = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    scheduledDelays.push(ms);
    pendingTimers.set(id, fn);
    return id;
  };
  const fakeClearTimeout = (id) => {
    pendingTimers.delete(id);
  };
  const runNextTimer = async () => {
    const first = pendingTimers.entries().next().value;
    assert.ok(first, 'expected scheduled timer');
    const [id, fn] = first;
    pendingTimers.delete(id);
    fn();
    await Promise.resolve();
    await Promise.resolve();
  };

  const pollScope = createScope({
    doc: mockDoc,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
  });
  let mode = 'fail';
  let runs = 0;
  const poller = pollScope.poll(
    async () => {
      runs += 1;
      if (mode === 'fail') throw new Error('offline');
    },
    { intervalMs: 100, maxBackoffMs: 350, pauseWhenHidden: true },
  );

  // Initial delay = 100ms
  assert.deepEqual(scheduledDelays, [100]);
  await runNextTimer(); // fail #1 -> next 200ms
  assert.equal(poller.failures, 1);
  assert.deepEqual(scheduledDelays, [100, 200]);

  await runNextTimer(); // fail #2 -> next 350ms (capped from 400)
  assert.equal(poller.failures, 2);
  assert.deepEqual(scheduledDelays, [100, 200, 350]);

  // Manual trigger() succeeds immediately and resets backoff to 100ms
  mode = 'ok';
  await poller.trigger();
  assert.equal(poller.failures, 0);
  assert.equal(runs, 3);
  assert.equal(scheduledDelays.at(-1), 100);

  // Hidden document pauses polling without calling asyncFn
  mockDoc.hidden = true;
  await runNextTimer();
  assert.equal(runs, 3);

  // Becoming visible resumes immediately because a tick was paused while hidden
  mockDoc.hidden = false;
  docEmitter.dispatch('visibilitychange');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(runs, 4);

  pollScope.dispose();
  assert.equal(pendingTimers.size, 0);
  assert.equal(docEmitter.listenerCount('visibilitychange'), 0);

  // Dispose main scope: all cleanups run despite throwing cleanup
  scope.dispose();
  assert.equal(scope.disposed, true);
  assert.equal(cleaned, 1);
  assert.equal(errors.length, 1);
  assert.equal(ctrl.signal.aborted, true);
  target.dispatch('click');
  assert.equal(clicks, 1);
  assert.equal(scope.abortController().signal.aborted, true);
});

// ---------------------------------------------------------------------------
// 5. ui/core/notify-stream.js
// ---------------------------------------------------------------------------
test('notify-stream.js: page singleton ref-counting, multi-tab Leader election/fanout/takeover, and superseded recovery', async () => {
  // Part A: Page-level ref-counted singleton via subscribeNotifications + resetNotifyStreamForTests
  const prevES = globalThis.EventSource;
  const prevBC = globalThis.BroadcastChannel;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNav = globalThis.navigator;

  try {
    const esFactory = createMockEventSourceFactory();
    const docEmitter = createEmitter();
    const winEmitter = createEmitter();
    globalThis.EventSource = esFactory.MockEventSource;
    globalThis.BroadcastChannel = undefined; // direct mode for immediate singleton check
    globalThis.document = {
      hidden: false,
      addEventListener: docEmitter.addEventListener,
      removeEventListener: docEmitter.removeEventListener,
    };
    globalThis.window = {
      addEventListener: winEmitter.addEventListener,
      removeEventListener: winEmitter.removeEventListener,
    };
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0' }, configurable: true });

    resetNotifyStreamForTests();
    const seen1 = [];
    const seen2 = [];
    const unsub1 = subscribeNotifications({
      userId: 10,
      onEvent: (name, payload) => seen1.push([name, payload]),
    });
    const unsub2 = subscribeNotifications({
      userId: 10,
      onEvent: (name, payload) => seen2.push([name, payload]),
    });
    assert.equal(esFactory.instances.length, 1);
    assert.equal(esFactory.activeCount(), 1);

    esFactory.instances[0].emit('notification', { id: 1, totalUnread: 3 });
    assert.equal(seen1.length, 1);
    assert.equal(seen2.length, 1);

    unsub1();
    assert.equal(esFactory.activeCount(), 1);
    unsub2();
    assert.equal(esFactory.activeCount(), 0);
  } finally {
    resetNotifyStreamForTests();
    globalThis.EventSource = prevES;
    globalThis.BroadcastChannel = prevBC;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevNav !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
    }
  }

  // Part B: Multi-tab BroadcastChannel Leader election, fanout, resign takeover & hidden handoff
  const bus = createBroadcastBus();
  const esFactory = createMockEventSourceFactory();
  const makeTabEnv = (tabId, timingOverrides = {}) => {
    const docEmitter = createEmitter();
    const winEmitter = createEmitter();
    const doc = {
      hidden: false,
      addEventListener: docEmitter.addEventListener,
      removeEventListener: docEmitter.removeEventListener,
      dispatch: docEmitter.dispatch,
    };
    const win = {
      addEventListener: winEmitter.addEventListener,
      removeEventListener: winEmitter.removeEventListener,
      dispatch: winEmitter.dispatch,
    };
    return {
      tabId,
      doc,
      win,
      nav: { userAgent: 'Mozilla/5.0' },
      EventSource: esFactory.MockEventSource,
      BroadcastChannel: bus.MockBroadcastChannel,
      timing: {
        leaseMs: 400,
        heartbeatMs: 120,
        electionDelayMs: 20,
        hideResignMs: 30,
        supersededBaseMs: 40,
        supersededJitterMs: 10,
        supersededMaxMs: 120,
        errorReconnectMs: 25,
        ...timingOverrides,
      },
      random: () => 0.2,
    };
  };

  const envA = makeTabEnv('tab-a');
  const envB = makeTabEnv('tab-b');
  const tabA = createNotifyClient(envA);
  const tabB = createNotifyClient(envB);

  const eventsA = [];
  const eventsB = [];
  const summariesB = [];
  const wakesA = [];

  const unsubA = tabA.subscribe({
    userId: 55,
    onEvent: (name, payload) => eventsA.push([name, payload]),
    onWake: (info) => wakesA.push(info),
  });
  await pause(45);
  assert.equal(tabA.getState().role, 'leader');
  assert.equal(esFactory.activeCount(), 1);

  // Tab B joins -> sees Tab A's leader-heartbeat, stays Follower, 0 extra EventSource!
  const unsubB = tabB.subscribe({
    userId: 55,
    onEvent: (name, payload) => eventsB.push([name, payload]),
    onSummary: (summary) => summariesB.push(summary),
  });
  await pause(45);
  assert.equal(tabB.getState().role, 'follower');
  assert.equal(esFactory.activeCount(), 1);
  assert.equal(esFactory.instances.length, 1);

  // Leader receives SSE -> fans out to Follower over gitpolar:notify-bus:v1
  esFactory.instances[0].emit('summary', { totalUnread: 9 });
  assert.deepEqual(eventsA, [['summary', { totalUnread: 9 }]]);
  assert.deepEqual(eventsB, [['summary', { totalUnread: 9 }]]);
  assert.deepEqual(summariesB, [{ totalUnread: 9 }]);
  assert.ok(bus.posted.some((m) => m.name === NOTIFY_BUS_CHANNEL && m.data.type === 'sse-event'));

  // Leader hides -> after hideResignMs resigns -> Follower Tab B takes over!
  envA.doc.hidden = true;
  envA.doc.dispatch('visibilitychange');
  await pause(80);
  assert.equal(tabA.getState().role, 'follower');
  assert.equal(tabB.getState().role, 'leader');
  assert.equal(esFactory.activeCount(), 1);
  assert.equal(esFactory.instances.length, 2);

  // Leader Tab B closes (unsubscribes) while Tab A becomes visible -> Tab A resumes as Leader
  envA.doc.hidden = false;
  envA.doc.dispatch('visibilitychange');
  unsubB();
  await pause(60);
  assert.equal(tabA.getState().role, 'leader');
  assert.equal(esFactory.activeCount(), 1);
  assert.ok(wakesA.some((w) => w.reason === 'visibilitychange'));

  // Part C: Superseded backoff recovery & immediate focus wake
  const activeEs = esFactory.instances.at(-1);
  const countBeforeSuperseded = esFactory.instances.length;
  activeEs.emit('superseded', {});
  // Trailing onerror on closed socket must be ignored
  activeEs.triggerError();
  assert.equal(esFactory.activeCount(), 0);
  assert.equal(tabA.getState().supersededCount, 1);

  // Automatically reconnects after superseded backoff (40ms + jitter 2ms)
  await pause(65);
  assert.equal(esFactory.instances.length, countBeforeSuperseded + 1);
  assert.equal(esFactory.activeCount(), 1);

  // Verify default 45s + jitter backoff math & immediate wake on window focus
  const capturedTimers = [];
  const envC = makeTabEnv('tab-c', {
    supersededBaseMs: 45_000,
    supersededJitterMs: 10_000,
    supersededMaxMs: 120_000,
  });
  envC.BroadcastChannel = null; // direct mode
  envC.random = () => 0.5;
  envC.setTimeoutFn = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    capturedTimers.push(entry);
    return entry;
  };
  envC.clearTimeoutFn = (entry) => {
    if (entry) entry.cleared = true;
  };

  const wakesC = [];
  const tabC = createNotifyClient(envC);
  const unsubC = tabC.subscribe({ userId: 88, onWake: (info) => wakesC.push(info) });
  assert.equal(tabC.getState().directMode, true);
  assert.equal(tabC.getState().hasEventSource, true);

  esFactory.instances.at(-1).emit('superseded', {});
  assert.equal(tabC.getState().hasEventSource, false);
  assert.equal(capturedTimers.at(-1).ms, 50_000); // 45_000 + 0.5 * 10_000

  // Window focus wakes immediately, clears 50s timer, reopens EventSource, triggers onWake
  envC.win.dispatch('focus');
  assert.equal(capturedTimers.at(-1).cleared, true);
  assert.equal(tabC.getState().hasEventSource, true);
  assert.equal(tabC.getState().supersededCount, 0);
  assert.ok(wakesC.some((w) => w.reason === 'focus'));

  unsubA();
  unsubC();
  tabA.reset();
  tabB.reset();
  tabC.reset();

  // Part D: Android WebView forces direct mode even when BroadcastChannel exists
  const envAndroid = makeTabEnv('tab-android');
  envAndroid.win.GitpolarAndroid = { getInfo: () => JSON.stringify({ versionCode: 8 }) };
  const tabAndroid = createNotifyClient(envAndroid);
  const unsubAndroid = tabAndroid.subscribe({ userId: 99 });
  assert.equal(tabAndroid.getState().directMode, true);
  assert.equal(tabAndroid.getState().role, 'leader');
  assert.equal(tabAndroid.getState().hasEventSource, true);
  unsubAndroid();
  tabAndroid.reset();

  // Part E: applyNotificationDot updates DOM & persists unread cache
  const sessStore = createMemoryStorage();
  const dot = { hidden: true };
  const linkAttrs = new Map();
  const link = {
    title: '',
    setAttribute(k, v) {
      linkAttrs.set(k, v);
    },
  };
  const fakeDoc = {
    querySelectorAll(sel) {
      if (sel === '.notification-dot') return [dot];
      if (sel.includes('notifications')) return [link];
      return [];
    },
  };
  const total = applyNotificationDot(
    { totalUnread: 120 },
    { userId: 55, persist: true, doc: fakeDoc, storageOptions: { sessionStorage: sessStore } },
  );
  assert.equal(total, 120);
  assert.equal(dot.hidden, false);
  assert.equal(link.title, '通知（99+ 条未读）');
  assert.equal(linkAttrs.get('aria-label'), '通知（99+ 条未读）');
  assert.equal(readCachedUnread(55, { sessionStorage: sessStore }), 120);

  applyNotificationDot({ totalUnread: 0 }, { userId: 55, persist: false, doc: fakeDoc });
  assert.equal(dot.hidden, true);
  assert.equal(link.title, '通知');
});

// ---------------------------------------------------------------------------
// 6. ui/core/android-bridge.js
// ---------------------------------------------------------------------------
test('android-bridge.js: capability matrix across modern, v1.0.5, legacy, and plain web', () => {
  // 1. Plain web browser
  assert.equal(isAndroidApp({}, { userAgent: 'Mozilla/5.0 Chrome/130' }), false);
  assert.equal(getAndroidBridgeInfo({}, { userAgent: 'Mozilla/5.0 Chrome/130' }), null);
  assert.equal(setAndroidDockEnabled(false, {}), false);
  assert.equal(setAndroidBgPushEnabled(true, {}), false);
  assert.equal(openAndroidNotificationSettings({}), false);
  assert.equal(openAndroidBatteryOrKeepAliveSettings({}), false);
  assert.equal(triggerAndroidUpdateCheck({}), false);
  assert.equal(sendAndroidTestNotification({}), false);
  assert.equal(notifyAndroidLogout({}), false);

  // 2. Modern Android bridge (v1.0.6+ / versionCode 7)
  const calls = [];
  const modernWin = {
    GitpolarAndroid: {
      getInfo: () =>
        JSON.stringify({
          versionName: '1.0.8',
          versionCode: 9,
          dockEnabled: true,
          bgPushEnabled: true,
          notificationsEnabled: true,
          batteryUnrestricted: false,
          pushStatus: 'SSE 已连接',
        }),
      setDockEnabled: (v) => calls.push(['dock', v]),
      setBgPushEnabled: (v) => calls.push(['push', v]),
      openNotificationSettings: () => calls.push(['notif']),
      openBatterySettings: () => calls.push(['battery']),
      openKeepAliveSettings: () => calls.push(['keepalive']),
      checkUpdate: () => calls.push(['update']),
      sendTestNotification: () => calls.push(['test']),
      onLogout: () => calls.push(['logout']),
    },
  };
  assert.equal(isAndroidApp(modernWin, {}), true);
  const modernInfo = getAndroidBridgeInfo(modernWin, {});
  assert.equal(modernInfo.legacyBridge, false);
  assert.equal(modernInfo.versionCode, 9);
  assert.deepEqual(modernInfo.capabilities, {
    dockToggle: true,
    bgPush: true,
    testNotify: true,
    notifySettings: true,
    batterySettings: true,
    keepAliveSettings: true,
    checkUpdate: true,
  });
  assert.equal(setAndroidDockEnabled(false, modernWin), true);
  assert.equal(setAndroidBgPushEnabled(true, modernWin), true);
  assert.equal(openAndroidNotificationSettings(modernWin), true);
  assert.equal(openAndroidBatteryOrKeepAliveSettings(modernWin), true);
  assert.equal(triggerAndroidUpdateCheck(modernWin), true);
  assert.equal(sendAndroidTestNotification(modernWin), true);
  assert.equal(notifyAndroidLogout(modernWin), true);
  assert.deepEqual(calls, [
    ['dock', false],
    ['push', true],
    ['notif'],
    ['battery'],
    ['update'],
    ['test'],
    ['logout'],
  ]);

  // 3. v1.0.5 bridge (versionCode 6): dockToggle true, batterySettings false -> falls back to keepAliveSettings
  const v6Calls = [];
  const v6Win = {
    GitpolarAndroid: {
      getInfo: () => JSON.stringify({ versionName: '1.0.5', versionCode: 6 }),
      setDockEnabled: (v) => v6Calls.push(['dock', v]),
      openBatterySettings: () => v6Calls.push(['battery']),
      openKeepAliveSettings: () => v6Calls.push(['keepalive']),
    },
  };
  const v6Info = getAndroidBridgeInfo(v6Win, {});
  assert.equal(v6Info.capabilities.dockToggle, true);
  assert.equal(v6Info.capabilities.batterySettings, false);
  assert.equal(v6Info.capabilities.keepAliveSettings, true);
  assert.equal(openAndroidBatteryOrKeepAliveSettings(v6Win), true);
  assert.deepEqual(v6Calls, [['keepalive']]);

  // 4. Older bridge (versionCode 5): dockToggle disabled even if method exists
  const v5Win = {
    GitpolarAndroid: {
      getInfo: () => JSON.stringify({ versionName: '1.0.4', versionCode: 5 }),
      setDockEnabled: () => {
        throw new Error('must not be called');
      },
    },
  };
  assert.equal(getAndroidBridgeInfo(v5Win, {}).capabilities.dockToggle, false);
  assert.equal(setAndroidDockEnabled(false, v5Win), false);

  // 5. Legacy bridge (UA-only / malformed getInfo) without relying on UA version regex
  const legacyWin = { GitpolarAndroid: { checkUpdate: () => {} } };
  const legacyInfo = getAndroidBridgeInfo(legacyWin, { userAgent: 'Mozilla/5.0 GitpolarAndroid/1.0.2 beta' });
  assert.equal(legacyInfo.legacyBridge, true);
  assert.equal(legacyInfo.versionName, '1.0.x');
  assert.equal(legacyInfo.versionCode, 0);
  assert.equal(legacyInfo.capabilities.dockToggle, false);
  assert.equal(legacyInfo.capabilities.checkUpdate, true);
  assert.equal(isAndroidApp({}, { userAgent: 'GitpolarAndroid/1.0.1' }), true);
});

// ---------------------------------------------------------------------------
// 7. ui/core/modal.js
// ---------------------------------------------------------------------------
test('modal.js: cloneData, 260ms Edge guard, allowBackdropClose default false, Escape, and focus restore', async () => {
  // cloneData without structuredClone
  const orig = { a: 1, nested: [1, { x: 'hi' }] };
  const copy = cloneData(orig);
  copy.nested[1].x = 'changed';
  assert.equal(orig.nested[1].x, 'hi');
  assert.equal(cloneData(null), null);
  assert.deepEqual(cloneData(undefined, { fallback: true }), { fallback: true });
  assert.equal(cloneData(0), 0);
  assert.equal(cloneData(false), false);
  const circular = {};
  circular.self = circular;
  assert.deepEqual(cloneData(circular, []), []);

  // Mock modal DOM + controllable clock
  let currentNow = 1000;
  const docEmitter = createEmitter();
  const rootEmitter = createEmitter();
  const closeBtnEmitter = createEmitter();
  const classes = new Set();
  let restoredFocusCount = 0;
  let dialogFocusedCount = 0;

  const triggerBtn = {
    isConnected: true,
    focus() {
      restoredFocusCount += 1;
    },
  };
  const closeBtn = {
    addEventListener: closeBtnEmitter.addEventListener,
    removeEventListener: closeBtnEmitter.removeEventListener,
    closest(sel) {
      return sel === '[data-modal-close]' ? this : null;
    },
  };
  const dialogBox = {
    focus() {
      dialogFocusedCount += 1;
    },
  };
  const overlay = {
    hidden: true,
    innerHTML: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      has: (c) => classes.has(c),
    },
    addEventListener: rootEmitter.addEventListener,
    removeEventListener: rootEmitter.removeEventListener,
    querySelector(sel) {
      if (sel === '[data-modal-close]') return closeBtn;
      if (sel === '[role="dialog"]') return dialogBox;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-modal-close]') return [closeBtn];
      return [];
    },
  };
  const mockDoc = {
    activeElement: triggerBtn,
    querySelector(sel) {
      return sel === '#test-modal' ? overlay : null;
    },
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener,
  };

  const closeReasons = [];
  const modal = createModalController({
    overlaySelector: '#test-modal',
    openClass: 'is-open',
    guardMs: 260,
    closeDelayMs: 25,
    doc: mockDoc,
    raf: (fn) => fn(),
    now: () => currentNow,
  });

  // 1. Default allowBackdropClose = false protects against backdrop click and Escape
  modal.open({
    title: '重要确认 <x>',
    bodyHtml: '<p>正文</p>',
    onClose: ({ reason }) => closeReasons.push(reason),
  });
  assert.equal(modal.isOpen(), true);
  assert.equal(overlay.hidden, false);
  assert.equal(classes.has('is-open'), true);
  assert.equal(overlay.innerHTML.includes('重要确认 &lt;x&gt;'), true);
  assert.equal(/\sstyle\s*=/i.test(overlay.innerHTML), false);
  assert.equal(dialogFocusedCount, 1);

  currentNow = 2000;
  rootEmitter.dispatch('pointerdown', { target: overlay });
  rootEmitter.dispatch('click', { target: overlay, detail: 1 });
  docEmitter.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(modal.isOpen(), true);

  // Close button closes and restores focus to triggerBtn
  closeBtnEmitter.dispatch('click', { target: closeBtn });
  assert.equal(modal.isOpen(), false);
  assert.equal(restoredFocusCount, 1);
  assert.equal(closeReasons.at(-1), 'close-button');

  // Reopen before closeDelayMs expires cancels stale hide timer
  currentNow = 3000;
  modal.open({ title: '允许遮罩关闭', bodyHtml: '<p>内容</p>', allowBackdropClose: true });
  await pause(40);
  assert.equal(overlay.hidden, false);
  assert.equal(modal.isOpen(), true);

  // 2. Keyboard synthetic click (detail === 0) MUST NOT close
  currentNow = 3500;
  rootEmitter.dispatch('pointerdown', { target: overlay });
  rootEmitter.dispatch('click', { target: overlay, detail: 0 });
  assert.equal(modal.isOpen(), true);

  // 3. Inside-out drag (pointerdown inside dialog, click on overlay) MUST NOT close
  rootEmitter.dispatch('pointerdown', { target: dialogBox });
  rootEmitter.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), true);

  // 4. < 260ms Edge double-click pass-through MUST NOT close
  currentNow = 3260; // openedAt=3000, delta=260 (not > 260)
  rootEmitter.dispatch('pointerdown', { target: overlay });
  rootEmitter.dispatch('click', { target: overlay, detail: 2 });
  assert.equal(modal.isOpen(), true);

  // 5. Genuine backdrop click after > 260ms closes cleanly
  currentNow = 3261;
  rootEmitter.dispatch('pointerdown', { target: overlay });
  rootEmitter.dispatch('click', { target: overlay, detail: 1 });
  assert.equal(modal.isOpen(), false);
  await pause(40);
  assert.equal(overlay.hidden, true);
  assert.equal(overlay.innerHTML, '');

  // 6. Escape closes when allowBackdropClose = true
  currentNow = 4000;
  let prevented = false;
  modal.open({ title: 'ESC 测试', allowBackdropClose: true });
  docEmitter.dispatch('keydown', {
    key: 'Escape',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(modal.isOpen(), false);

  modal.dispose();
  assert.equal(docEmitter.listenerCount('keydown'), 0);

  // 7. Static-selector mode (titleSelector/bodySelector/footerSelector) & confirm() async error/success
  const titleEl = { textContent: '' };
  const bodyEl = { innerHTML: '' };
  const footerEl = { innerHTML: '', hidden: true };
  const okEmitter = createEmitter();
  const cancelEmitter = createEmitter();
  const okBtn = {
    disabled: false,
    addEventListener: okEmitter.addEventListener,
    removeEventListener: okEmitter.removeEventListener,
  };
  const cancelBtn = {
    addEventListener: cancelEmitter.addEventListener,
    removeEventListener: cancelEmitter.removeEventListener,
  };
  const staticOverlay = {
    hidden: true,
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === '.m-title') return titleEl;
      if (sel === '.m-body') return bodyEl;
      if (sel === '.m-foot') return footerEl;
      if (sel === '[data-modal-ok]') return okBtn;
      if (sel === '[data-modal-cancel]') return cancelBtn;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const staticModal = createModalController({
    overlayEl: staticOverlay,
    titleSelector: '.m-title',
    bodySelector: '.m-body',
    footerSelector: '.m-foot',
    closeDelayMs: 0,
    doc: mockDoc,
    raf: (fn) => fn(),
  });
  let confirmAttempt = 0;
  const confirmErrors = [];
  staticModal.confirm({
    title: '删除确认',
    messageHtml: '<p>确定删除？</p>',
    confirmText: '确认删除',
    onConfirm: async () => {
      confirmAttempt += 1;
      if (confirmAttempt === 1) throw new Error('network failed');
    },
    onError: (err) => confirmErrors.push(err.message),
  });
  assert.equal(titleEl.textContent, '删除确认');
  assert.equal(bodyEl.innerHTML, '<div><p>确定删除？</p></div>');
  assert.equal(footerEl.hidden, false);
  assert.equal(staticModal.isOpen(), true);

  // First click fails -> modal stays open, okBtn re-enabled, onError called
  okEmitter.dispatch('click');
  await pause(10);
  assert.deepEqual(confirmErrors, ['network failed']);
  assert.equal(okBtn.disabled, false);
  assert.equal(staticModal.isOpen(), true);

  // Second click succeeds -> modal closes cleanly
  okEmitter.dispatch('click');
  await pause(10);
  assert.equal(staticModal.isOpen(), false);
  assert.equal(staticOverlay.hidden, true);
  staticModal.dispose();
});

// ---------------------------------------------------------------------------
// 8. Static Manifest & Strict CSP / Edge Compatibility Audit
// ---------------------------------------------------------------------------
test('static-manifest & source audit: all 7 /ui/core/*.js registered with zero inline style= or structuredClone', async () => {
  const coreFiles = [
    'escape.js',
    'storage.js',
    'clipboard.js',
    'lifecycle.js',
    'notify-stream.js',
    'android-bridge.js',
    'modal.js',
  ];

  // Original 162 static assets + 7 ui/core/*.js + modularized Wave 3/4 subdirectories
  assert.ok(staticAssets.size >= 169, `expected >= 169 static assets, got ${staticAssets.size}`);
  // Spot-check original assets and modularized subdirectories remain intact
  for (const legacyPath of [
    '/',
    '/app.js',
    '/ui/navigation.js',
    '/ui/shell.js',
    '/ui/github.css',
    '/ui/root/store.js',
    '/ui/github/settings.js',
    '/serial/offline.html',
    '/serial/modules/encoding.js',
    '/exams/modules/guard-fsm.js',
    '/homework/modules/state.js',
    '/admin/admin.js',
    '/admin/modules/view-storage.js',
    '/tasks/modules/view-gantt.js',
  ]) {
    assert.ok(staticAssets.has(legacyPath), `existing asset missing: ${legacyPath}`);
  }

  for (const file of coreFiles) {
    const urlPath = `/ui/core/${file}`;
    const entry = staticAssets.get(urlPath);
    assert.ok(entry, `missing static manifest entry for ${urlPath}`);
    assert.equal(entry[0], `ui/core/${file}`);
    assert.equal(entry[1], 'text/javascript; charset=utf-8');

    const absPath = join(ROOT_DIR, 'ui', 'core', file);
    await access(absPath);
    const source = await readFile(absPath, 'utf8');

    // Strict CSP: zero inline style= or HTML on*= attributes and zero .style. / setAttribute('style' mutations
    assert.equal(/\sstyle\s*=/i.test(source), false, `${urlPath} must not contain inline style=`);
    assert.equal(/<[a-z][a-z0-9-]*\b[^>]*\son[a-z]+\s*=/i.test(source), false, `${urlPath} must not contain inline HTML event attributes`);
    assert.equal(/\.style\./.test(source), false, `${urlPath} must not mutate element.style.*`);
    assert.equal(/setAttribute\s*\(\s*['"]style['"]/i.test(source), false, `${urlPath} must not call setAttribute('style', ...)`);

    // Edge 159 compatibility: zero structuredClone
    assert.equal(/\bstructuredClone\b/.test(source), false, `${urlPath} must not reference structuredClone`);
  }

  for (const extraRel of [
    'ui/github/cache.js',
    'ui/github/settings.js',
    'ui/github-app.js',
    'admin/modules/view-integrations.js',
  ]) {
    const src = await readFile(join(ROOT_DIR, ...extraRel.split('/')), 'utf8');
    assert.equal(/\sstyle\s*=/i.test(src), false, `${extraRel} must not contain inline style=`);
    assert.equal(/\bstructuredClone\b/.test(src), false, `${extraRel} must not reference structuredClone`);
  }
});

// ---------------------------------------------------------------------------
// 9. Repeatable MCP Token View & Copy in Settings UI (/#/settings/mcp)
// ---------------------------------------------------------------------------
test('settings.js: MCP tokens remain repeatedly viewable, prefill client config after refresh, and copy repeatedly', async () => {
  const savedPlainA = 'gpu_mcp_repeatable_alpha_token_1234567890';
  const savedPlainB = 'gpu_mcp_repeatable_beta_token_0987654321';
  const cache = createGithubCache({ location: { origin: 'http://10.24.4.208:4317', hash: '#/settings/mcp' } });
  const toasts = [];
  let rerenders = 0;
  const patchedCalls = [];

  const ctx = {
    onServer: true,
    hash: '#/settings/mcp',
    session: { user: { id: 7, username: 'cambridge', name: '胡剑桥' } },
    escape: esc,
    icon: (name) => `<svg data-i="${name}"></svg>`,
    relativeTime: (iso) => iso,
    notify: (msg) => toasts.push(msg),
    rerender: () => {
      rerenders += 1;
    },
    async api(path, opts) {
      patchedCalls.push([path, opts]);
      return {
        plaintextToken: 'gpu_mcp_regenerated_legacy_token_999',
        tokenRecord: { id: 'deadbeef00003333', plaintextToken: 'gpu_mcp_regenerated_legacy_token_999' },
      };
    },
  };

  // Simulate post-refresh state: lastCreatedMcpToken is null, tokens loaded from GET /api/me/mcp-tokens
  cache.set('mcpToken', '7', {
    data: {
      endpointUrl: 'http://10.24.4.208:4317/mcp',
      tokenPrefix: 'gpu_mcp_',
      scopes: [
        { id: 'tasks:read', group: '任务与协作', label: '任务只读', defaultOn: true, description: 'desc' },
        { id: 'serial:write', group: '硬件串口', label: '串口发送', defaultOn: false, optionalHighRisk: true, description: 'tx' },
      ],
      tokens: [
        {
          id: 'deadbeef00001111',
          tokenPrefix: 'gpu_mcp_repeat…',
          plaintextToken: savedPlainA,
          name: '主力电脑 Antigravity',
          scopes: ['tasks:read'],
          enabled: true,
          expired: false,
          expiresAt: null,
          createdAt: '2026-12-28T00:00:00.000Z',
        },
        {
          id: 'deadbeef00002222',
          tokenPrefix: 'gpu_mcp_repeat…',
          plaintextToken: savedPlainB,
          name: '工位 NUC Claude',
          scopes: ['tasks:read'],
          enabled: true,
          expired: false,
          expiresAt: null,
          createdAt: '2026-12-28T00:01:00.000Z',
        },
        {
          id: 'deadbeef00003333',
          tokenPrefix: 'gpu_mcp_legacy…',
          plaintextToken: '',
          name: '旧版未存明文令牌',
          scopes: ['tasks:read'],
          enabled: true,
          expired: false,
          expiresAt: null,
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      recentAudit: [],
    },
  });

  const env = {
    window: {
      isSecureContext: true,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
    location: { origin: 'http://10.24.4.208:4317', hash: '#/settings/mcp' },
    navigator: {
      clipboard: {
        written: [],
        async writeText(text) {
          this.written.push(text);
        },
      },
    },
    document: {
      snippetBox: { textContent: '' },
      pickerBox: { value: '' },
      querySelector(sel) {
        if (sel === '#gh-mcp-snippet') return this.snippetBox;
        if (sel === '#gh-mcp-snippet-token') return this.pickerBox;
        return null;
      },
    },
  };

  const html = renderSettingsPage(ctx, cache, 'mcp', env);
  assert.equal(html.includes('仅显示一次'), false, 'must not show one-time warning');
  assert.equal(html.includes('无法再次查看明文'), false, 'must not claim plaintext cannot be viewed again');
  assert.equal(html.includes(savedPlainA), true, 'saved token A must be directly viewable in rendered HTML');
  assert.equal(html.includes(savedPlainB), true, 'saved token B must be directly viewable in rendered HTML');
  assert.equal(html.includes(`Bearer ${savedPlainA}`), true, 'client config snippet must auto-prefill active saved token');
  assert.equal(html.includes('gh-mcp-snippet-token'), true, 'token selector shown when multiple viewable tokens exist');
  assert.equal(html.includes('重新生成明文'), true, 'legacy token without plaintext offers one-click regenerate');

  // Repeatedly copy token B and its Codex TOML config
  cache.mcpConfigTab = 'codex';
  const btnCopyToken = { dataset: { tokenId: 'deadbeef00002222' }, innerHTML: '复制令牌' };
  await handleSettingsAction('mcp-copy-row-token', btnCopyToken, ctx, cache, env);
  assert.equal(env.navigator.clipboard.written.at(-1), savedPlainB);

  const btnCopyCfg = { dataset: { tokenId: 'deadbeef00002222' }, innerHTML: '复制配置' };
  await handleSettingsAction('mcp-copy-row-config', btnCopyCfg, ctx, cache, env);
  assert.match(env.navigator.clipboard.written.at(-1), /\[mcp_servers\.gitpolar\]/);
  assert.equal(env.navigator.clipboard.written.at(-1).includes(`Bearer ${savedPlainB}`), true);
  assert.equal(env.document.snippetBox.textContent.includes(`Bearer ${savedPlainB}`), true);

  // Toggle hide/reveal on token A
  await handleSettingsAction('mcp-toggle-reveal', { dataset: { tokenId: 'deadbeef00001111' } }, ctx, cache, env);
  const maskedHtml = renderSettingsPage(ctx, cache, 'mcp', env);
  assert.equal(maskedHtml.includes('type="password"'), true);
  await handleSettingsAction('mcp-toggle-reveal', { dataset: { tokenId: 'deadbeef00001111' } }, ctx, cache, env);
  const unmaskedHtml = renderSettingsPage(ctx, cache, 'mcp', env);
  assert.equal(unmaskedHtml.includes('type="password"'), false);

  // Regenerate legacy token without plaintext
  await handleSettingsAction('mcp-regenerate-token', { dataset: { tokenId: 'deadbeef00003333' } }, ctx, cache, env);
  assert.equal(patchedCalls.length, 1);
  assert.equal(patchedCalls[0][0], 'me/mcp-tokens/deadbeef00003333');
  assert.deepEqual(patchedCalls[0][1], { method: 'PATCH', body: { regenerateToken: true } });
  assert.equal(cache.lastCreatedMcpToken, 'gpu_mcp_regenerated_legacy_token_999');
  assert.ok(rerenders >= 3);
  assert.ok(toasts.length >= 3);
});
