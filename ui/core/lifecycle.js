/**
 * Deterministic lifecycle scope manager for timers, DOM listeners, AbortControllers,
 * and visibility-aware exponential-backoff polling with manual trigger() support.
 */

export function createScope({
  doc = globalThis.document,
  setIntervalFn = globalThis.setInterval.bind(globalThis),
  clearIntervalFn = globalThis.clearInterval.bind(globalThis),
  setTimeoutFn = globalThis.setTimeout.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
  onError = null,
} = {}) {
  const cleanups = new Set();
  let disposed = false;

  const invokeCleanup = (fn) => {
    try {
      fn();
    } catch (err) {
      if (typeof onError === 'function') {
        onError(err);
      }
    }
  };

  const track = (fn) => {
    if (typeof fn !== 'function') {
      throw new TypeError('Lifecycle cleanup must be a function');
    }
    if (disposed) {
      invokeCleanup(fn);
      return () => {};
    }
    cleanups.add(fn);
    return () => {
      if (!cleanups.delete(fn)) return;
      invokeCleanup(fn);
    };
  };

  return {
    get disposed() {
      return disposed;
    },

    get size() {
      return cleanups.size;
    },

    add(cleanup) {
      return track(cleanup);
    },

    on(target, event, handler, options) {
      if (disposed || !target || typeof target.addEventListener !== 'function') {
        return () => {};
      }
      target.addEventListener(event, handler, options);
      return track(() => {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(event, handler, options);
        }
      });
    },

    setInterval(fn, ms) {
      if (typeof fn !== 'function') {
        throw new TypeError('setInterval callback must be a function');
      }
      if (disposed) return () => {};
      const id = setIntervalFn(fn, ms);
      return track(() => clearIntervalFn(id));
    },

    setTimeout(fn, ms) {
      if (typeof fn !== 'function') {
        throw new TypeError('setTimeout callback must be a function');
      }
      if (disposed) return () => {};
      let active = true;
      let id = null;
      const cleanup = () => {
        if (!active) return;
        active = false;
        clearTimeoutFn(id);
      };
      const cancel = track(cleanup);
      id = setTimeoutFn(() => {
        if (!active || disposed) return;
        active = false;
        cleanups.delete(cleanup);
        fn();
      }, ms);
      return cancel;
    },

    /**
     * Visibility-aware polling with exponential backoff on consecutive failures and
     * manual trigger() support. Returned handle is both callable (stop) and exposes
     * .trigger(), .stop(), and .failures.
     */
    poll(
      asyncFn,
      {
        intervalMs,
        maxBackoffMs = 30_000,
        pauseWhenHidden = true,
        immediate = false,
        onError: pollOnError = null,
      } = {},
    ) {
      if (typeof asyncFn !== 'function') {
        throw new TypeError('poll callback must be a function');
      }
      const baseMs = Number(intervalMs);
      if (!Number.isFinite(baseMs) || baseMs < 0) {
        throw new RangeError('poll requires a non-negative finite intervalMs');
      }
      const capMs = Math.max(baseMs, Number.isFinite(maxBackoffMs) ? maxBackoffMs : 30_000);

      let stopped = disposed;
      let timer = null;
      let failures = 0;
      let pausedWhileHidden = false;
      let inFlight = null;
      let pendingManual = false;

      const clearPendingTimer = () => {
        if (timer !== null) {
          clearTimeoutFn(timer);
          timer = null;
        }
      };

      const computeDelay = () => {
        if (failures === 0) return baseMs;
        return Math.min(capMs, baseMs * 2 ** Math.min(failures, 10));
      };

      const scheduleNext = () => {
        if (stopped || disposed) return;
        clearPendingTimer();
        timer = setTimeoutFn(() => {
          timer = null;
          if (stopped || disposed) return;
          if (pauseWhenHidden && doc?.hidden) {
            pausedWhileHidden = true;
            scheduleNext();
            return;
          }
          void startRun(false);
        }, computeDelay());
      };

      const startRun = (manual) => {
        const runPromise = (async () => {
          if (stopped || disposed) return;
          if (!manual && pauseWhenHidden && doc?.hidden) {
            pausedWhileHidden = true;
            scheduleNext();
            return;
          }
          pausedWhileHidden = false;
          clearPendingTimer();
          try {
            await asyncFn({ failures, manual });
            failures = 0;
          } catch (err) {
            failures += 1;
            if (typeof pollOnError === 'function') {
              pollOnError(err, { failures });
            } else if (typeof onError === 'function') {
              onError(err);
            }
          }
        })();

        inFlight = runPromise;
        return runPromise.finally(() => {
          if (inFlight === runPromise) {
            inFlight = null;
          }
          if (!stopped && !disposed) {
            if (pendingManual) {
              pendingManual = false;
              void startRun(true);
            } else if (timer === null) {
              scheduleNext();
            }
          }
        });
      };

      const onVisibilityChange = () => {
        if (stopped || disposed || !pauseWhenHidden || doc?.hidden) return;
        if (pausedWhileHidden && !inFlight) {
          pausedWhileHidden = false;
          clearPendingTimer();
          void startRun(false);
        }
      };

      if (!stopped && pauseWhenHidden && doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibilityChange);
      }

      const stopCleanup = () => {
        if (stopped) return;
        stopped = true;
        pendingManual = false;
        clearPendingTimer();
        if (pauseWhenHidden && doc && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('visibilitychange', onVisibilityChange);
        }
      };

      const stop = track(stopCleanup);

      if (!stopped) {
        if (immediate) {
          void startRun(false);
        } else {
          scheduleNext();
        }
      }

      const trigger = () => {
        if (stopped || disposed) return Promise.resolve();
        if (inFlight) {
          pendingManual = true;
          return inFlight.then(() => inFlight || undefined);
        }
        return startRun(true);
      };

      const handle = () => stop();
      handle.stop = stop;
      handle.trigger = trigger;
      Object.defineProperty(handle, 'failures', {
        enumerable: true,
        get: () => failures,
      });
      Object.defineProperty(handle, 'active', {
        enumerable: true,
        get: () => !stopped && !disposed,
      });
      return handle;
    },

    abortController() {
      const controller = new AbortController();
      if (disposed) {
        controller.abort();
        return controller;
      }
      track(() => controller.abort());
      return controller;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      const pending = [...cleanups];
      cleanups.clear();
      for (const cleanup of pending) {
        invokeCleanup(cleanup);
      }
    },
  };
}
