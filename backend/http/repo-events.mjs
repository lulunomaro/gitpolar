/**
 * Set-backed repository event hub with an EventEmitter-compatible surface.
 * Eliminates MaxListenersExceededWarning and O(N) listener removal across
 * high-fanout SSE subscriptions while remaining 100% compatible with
 * startAlbumAI(events) and api(..., changed, events).
 */
export function createRepoEvents() {
  const channels = new Map();
  const onceWrappers = new WeakMap();

  function getChannel(event, create = false) {
    let set = channels.get(event);
    if (!set && create) {
      set = new Set();
      channels.set(event, set);
    }
    return set;
  }

  const events = {
    on(event, listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('listener must be a function');
      }
      getChannel(event, true).add(listener);
      return events;
    },

    addListener(event, listener) {
      return events.on(event, listener);
    },

    once(event, listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('listener must be a function');
      }
      const wrapper = (...args) => {
        events.off(event, wrapper);
        listener(...args);
      };
      onceWrappers.set(listener, wrapper);
      return events.on(event, wrapper);
    },

    off(event, listener) {
      const set = getChannel(event, false);
      if (!set) return events;
      if (!set.delete(listener)) {
        const wrapper = onceWrappers.get(listener);
        if (wrapper) {
          set.delete(wrapper);
          onceWrappers.delete(listener);
        }
      }
      if (set.size === 0) channels.delete(event);
      return events;
    },

    removeListener(event, listener) {
      return events.off(event, listener);
    },

    emit(event, ...args) {
      const set = getChannel(event, false);
      if (!set || set.size === 0) return false;
      for (const listener of [...set]) {
        try {
          listener(...args);
        } catch (err) {
          console.error(`[repo-events] listener error on "${String(event)}":`, err?.message || err);
        }
      }
      return true;
    },

    removeAllListeners(event) {
      if (event === undefined) {
        channels.clear();
      } else {
        channels.delete(event);
      }
      return events;
    },

    listenerCount(event) {
      return getChannel(event, false)?.size || 0;
    },

    setMaxListeners() {
      return events;
    },
  };

  const changed = name => events.emit('repository', name);

  return { events, changed };
}
