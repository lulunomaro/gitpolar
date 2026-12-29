/**
 * Unified async cache and shared view helpers for GitHub preset modules.
 */

export function translateLabel(value, win = globalThis.window) {
  const fn = win?.GitpolarLabel;
  return typeof fn === 'function' ? fn(value) : value;
}

export function panel(body, extra = '') {
  return `<section class="gh-box ${extra}">${body}</section>`;
}

export function empty(c, title, description = '', symbol = 'repo') {
  return `<div class="gh-empty">${c.icon(symbol, 28)}<h2>${c.escape(title)}</h2>${description ? `<p>${c.escape(description)}</p>` : ''}</div>`;
}

export function canTeam(c) {
  return !c.session?.user?.personalOnly;
}

export function recentRepos(c) {
  return [...c.repos].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export function profileHref(c, tab = '', username = c.session?.user?.username || 'polar-lab') {
  return '#/users/' + encodeURIComponent(username) + (tab ? '/' + tab : '');
}

export function pullHref(c, p) {
  return p.album
    ? `/albums/?repo=${encodeURIComponent(p.repo)}&pull=${p.number}#/pulls`
    : c.repoHref(p.repo, 'pulls') + '/' + p.number;
}

export function getHashQuery(loc = globalThis.location) {
  return new URLSearchParams((loc?.hash || '').split('?')[1]);
}

export function createGithubCache(env = {}) {
  const getLoc = () => (env.location !== undefined ? env.location : globalThis.location);
  const buckets = new Map([
    ['profile', new Map()],
    ['request', new Map()],
    ['autoApproval', new Map()],
    ['token', new Map()],
    ['mcpToken', new Map()],
    ['notifSettings', new Map()],
  ]);

  let currentContext = null;
  let lastCreatedToken = null;
  let lastCreatedMcpToken = null;
  let selectedMcpTokenId = '';
  let mcpConfigTab = 'json';
  let feed = 'all';
  const hiddenMcpTokenIds = new Set();

  const bucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };

  return {
    get current() {
      return currentContext;
    },
    set current(c) {
      currentContext = c;
    },
    get lastCreatedToken() {
      return lastCreatedToken;
    },
    set lastCreatedToken(value) {
      lastCreatedToken = value;
    },
    get lastCreatedMcpToken() {
      return lastCreatedMcpToken;
    },
    set lastCreatedMcpToken(value) {
      lastCreatedMcpToken = value;
    },
    get selectedMcpTokenId() {
      return selectedMcpTokenId;
    },
    set selectedMcpTokenId(value) {
      selectedMcpTokenId = String(value || '');
    },
    get hiddenMcpTokenIds() {
      return hiddenMcpTokenIds;
    },
    get mcpConfigTab() {
      return mcpConfigTab;
    },
    set mcpConfigTab(value) {
      mcpConfigTab = value;
    },
    get feed() {
      return feed;
    },
    set feed(value) {
      feed = value;
    },

    get(namespace, key) {
      return bucket(namespace).get(key);
    },

    set(namespace, key, value) {
      bucket(namespace).set(key, value);
    },

    clear(namespace) {
      bucket(namespace).clear();
    },

    load(c, namespace, key, url, force = false) {
      const map = bucket(namespace);
      if (force) map.delete(key);
      if (!map.has(key)) {
        const entry = { loading: true };
        map.set(key, entry);
        c.api(url)
          .then((data) => {
            if (map.get(key) !== entry) return;
            map.set(key, { data });
            const loc = getLoc();
            if (currentContext && (!loc || loc.hash === currentContext.hash)) {
              currentContext.rerender();
            }
          })
          .catch((e) => {
            if (map.get(key) !== entry) return;
            map.set(key, { error: e.message });
            const loc = getLoc();
            if (currentContext && (!loc || loc.hash === currentContext.hash)) {
              currentContext.rerender();
            }
          });
      }
      return map.get(key);
    },

    invalidateAll() {
      for (const map of buckets.values()) {
        map.clear();
      }
      lastCreatedToken = null;
      lastCreatedMcpToken = null;
    },
  };
}

export function getAlbumPulls(c, cache) {
  if (!c.onServer || !canTeam(c)) return [];
  const albums = c.repos.filter((r) => r.kind === 'album');
  return [
    ...(c.codePulls || []),
    ...albums.flatMap((repo) => {
      const result = cache.load(c, 'request', repo.name, 'repos/' + repo.name + '/album/pulls');
      return (result.data?.pulls || []).map((p) => ({ ...p, album: true, repo: repo.name }));
    }),
  ];
}
