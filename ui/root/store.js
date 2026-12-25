/**
 * Explicit state store and pure helpers for the root Gitpolar workspace shell.
 * Consolidates previously scattered top-level mutable globals and routes all
 * local preferences through ../core/storage.js (auto-migrating branchline:* keys).
 */

import { avatarKey as buildAvatarKey, avatarMarkup, esc } from '../core/escape.js';
import { readPref, writePref } from '../core/storage.js';
import { icons } from '../icons.js';

export const GITPOLAR_LOGO = './assets/gitpolar-logo.png';

export const REPO_TABS = Object.freeze({
  code: ['代码', 'code'],
  graph: ['提交图', 'git-branch'],
  issues: ['问题', 'issue-opened'],
  pulls: ['合并请求', 'git-pull-request'],
  actions: ['自动化', 'play'],
  projects: ['项目', 'project'],
  wiki: ['知识库', 'book'],
  security: ['安全', 'shield'],
  insights: ['统计', 'graph'],
  settings: ['设置', 'gear'],
});

export const ROOT_PAGES = Object.freeze([
  ['home', '工作台', 'home'],
  ['repos', '代码仓库', 'repo'],
  ['issues', '问题', 'issue-opened'],
  ['pulls', '合并请求', 'git-pull-request'],
]);

export const REPO_NAME_PATTERN = /^[\p{Script=Han}a-z0-9][\p{Script=Han}a-z0-9_\-]{0,47}$/u;
export const REPO_NAME_HINT =
  '仓库名可用汉字、小写字母、数字、短横线和下划线，最多 48 个字符，须以汉字、字母或数字开头。';

export const CAD_LABELS = Object.freeze({
  assembly: '装配体',
  part: '零件',
  drawing: '工程图',
  library: '库特征',
  template: '模板',
  exchange: '交换格式文件',
});

export const CAD_EXTENSIONS = Object.freeze({
  sldasm: 'assembly',
  sldprt: 'part',
  slddrw: 'drawing',
  sldlfp: 'library',
  slddrt: 'template',
  prtdot: 'template',
  asmdot: 'template',
  drwdot: 'template',
  step: 'exchange',
  stp: 'exchange',
  x_t: 'exchange',
  x_b: 'exchange',
  stl: 'exchange',
  '3mf': 'exchange',
});

export function icon(name, size = 16, extra = '') {
  const [height, width, path] = icons[name] ?? icons.info;
  return `<svg class="icon ${extra}" width="${(size * width) / height}" height="${size}" viewBox="0 0 ${width} ${height}" aria-hidden="true">${path}</svg>`;
}

export function labelFor(value, win = globalThis.window) {
  const fn = win?.GitpolarLabel;
  return typeof fn === 'function' ? fn(value) : value;
}

export function relativeTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value || '刚刚';
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000));
  return minutes < 1
    ? '刚刚'
    : minutes < 60
      ? `${minutes} 分钟前`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)} 小时前`
        : `${Math.floor(minutes / 1440)} 天前`;
}

export function formatBytes(bytes) {
  return bytes >= 1024 ** 3
    ? (bytes / 1024 ** 3).toFixed(2) + ' GiB'
    : bytes >= 1024 ** 2
      ? (bytes / 1024 ** 2).toFixed(2) + ' MiB'
      : bytes >= 1024
        ? (bytes / 1024).toFixed(1) + ' KiB'
        : bytes + ' B';
}

export function cadKind(path) {
  const ext = String(path ?? '').split('.').at(-1)?.toLowerCase() || '';
  return CAD_EXTENSIONS[ext];
}

export function localRepo({ name, description }) {
  return {
    name,
    description,
    language: 'Markdown',
    tone: 'blue',
    updated: '刚刚',
    commit: { author: 'local', message: '初始提交' },
    files: [{ path: 'README.md', text: `# ${name}\n\n${description}`, note: '初始提交' }],
    branches: {},
  };
}

export function parseRoute(hash = globalThis.location?.hash || '') {
  const [path = '/', query] = String(hash).slice(1).split('?');
  try {
    return {
      parts: path.split('/').filter(Boolean).map(decodeURIComponent),
      query: new URLSearchParams(query),
    };
  } catch {
    return { parts: ['missing'], query: new URLSearchParams() };
  }
}

export function readPrefArray(key, fallback = [], options) {
  const value = readPref(key, fallback, options);
  return Array.isArray(value) ? value : fallback;
}

export function writePrefValue(key, value, options) {
  return writePref(key, value, options);
}

export function createRootStore({
  onServer = typeof location !== 'undefined' ? location.protocol !== 'file:' : true,
  demoData = null,
  api = null,
  storageOptions = undefined,
} = {}) {
  const demo = demoData || { repos: [], tickets: [], activity: [] };
  const demoRepos = Array.isArray(demo.repos) ? demo.repos : [];
  const demoTickets = Array.isArray(demo.tickets) ? demo.tickets : [];
  const demoActivity = Array.isArray(demo.activity) ? demo.activity : [];

  const localRepos = readPrefArray('repos', [], storageOptions).filter(
    (r) => typeof r?.name === 'string' && REPO_NAME_PATTERN.test(r.name) && typeof r?.description === 'string',
  );
  const repos = onServer ? [] : [...localRepos.map(localRepo), ...demoRepos];
  const localTickets = readPrefArray('tickets', [], storageOptions).filter(
    (t) =>
      t?.kind === 'issues' &&
      typeof t.title === 'string' &&
      typeof t.body === 'string' &&
      Number.isSafeInteger(t.id) &&
      repos.some((r) => r.name === t.repo),
  );
  const tickets = onServer ? [] : [...localTickets, ...demoTickets];
  const activity = onServer ? [] : [...demoActivity];

  const store = {
    onServer,
    api,
    storageOptions,
    localRepos,
    repos,
    localTickets,
    tickets,
    activity,
    starred: readPrefArray('starred', [], storageOptions),
    pinned: onServer ? [] : readPrefArray('pinned', ['rover-sim', 'telemetry-kit'], storageOptions),
    watched: readPrefArray('watched', [], storageOptions),
    theme: readPref('theme', 'dark', storageOptions) === 'light' ? 'light' : 'dark',
    ticketState: 'open',
    feedKind: 'all',
    session: null,
    catalogReady: false,
    codePulls: [],
    repoGroups: [],
    selectableRepoGroups: [],
    currentUserGroups: [],
    repoGroupEnforced: false,
    activePageKey: '',
    workbench: null,
    uploadingFiles: false,
    backendError: '',
    browseCache: new Map(),

    namespaceLabel() {
      return esc(this.session?.namespace || 'polar-lab');
    },

    canContribute() {
      return (
        !this.onServer ||
        Boolean(
          this.session?.user &&
            !this.session.user.personalOnly &&
            (this.session.user.role !== 'reader' || this.session.user.contributor === true),
        )
      );
    },

    isRepoGroupAdmin() {
      return (
        !this.onServer ||
        Boolean(this.session?.user && !this.session.user.personalOnly && this.session.user.role === 'admin')
      );
    },

    canManageRepo(repo) {
      return (
        !this.onServer ||
        Boolean(
          this.session?.user &&
            !this.session.user.personalOnly &&
            (this.session.user.role === 'admin' ||
              (this.session.user.role !== 'reader' && repo.creator_id === this.session.user.id)),
        )
      );
    },

    canWriteRepo(repo) {
      return (
        this.canContribute() &&
        (!this.onServer || this.session.user.role !== 'reader' || repo.creator_id === this.session.user.id)
      );
    },

    canOpenAdmin() {
      return Boolean(
        this.session?.capabilities?.adminConsole ??
          (this.session?.user?.role === 'admin' && !this.session.user.personalOnly),
      );
    },

    canManageAutoApproval() {
      return Boolean(this.session?.capabilities?.autoApproval && !this.session?.user?.personalOnly);
    },

    allRepoGroups() {
      return [...new Set([...this.repoGroups, ...this.repos.map((r) => r.group).filter(Boolean)])];
    },

    repoHref(name, tab = 'code', branch, path = '') {
      const base = `#/repos/${encodeURIComponent(name)}`;
      if (tab !== 'code') return `${base}/${tab}`;
      const defaultBranch = this.onServer
        ? this.repos.find((repo) => repo.name === name)?.defaultBranch || 'main'
        : 'main';
      const resolvedBranch = branch || defaultBranch;
      const query = new URLSearchParams();
      if (resolvedBranch !== defaultBranch) query.set('branch', resolvedBranch);
      if (path) query.set('path', path);
      return query.size ? `${base}?${query}` : base;
    },

    ticketHref(t) {
      return `${this.repoHref(t.repo, t.kind)}/${t.id}`;
    },

    rawUrl(repo, ref, path) {
      return '/api/repos/' + repo.name + '/raw?' + new URLSearchParams({ ref, path, download: '1' });
    },

    archiveUrl(repo, ref) {
      return '/api/repos/' + repo.name + '/archive?' + new URLSearchParams({ ref });
    },

    filesFor(repo, branch = 'main') {
      if (this.onServer) {
        return repo.live?.file ? [repo.live.file] : (repo.live?.entries || []).filter((e) => e.type === 'blob');
      }
      const extras = readPrefArray(`files:${repo.name}`, [], this.storageOptions).filter(
        (f) => typeof f?.path === 'string' && typeof f?.text === 'string' && f.branch === branch,
      );
      return [
        ...new Map(
          [...repo.files, ...(repo.branches[branch]?.files ?? []), ...extras].map((f) => [f.path, f]),
        ).values(),
      ];
    },

    workbenchRepos() {
      return this.onServer ? this.repos.filter((repo) => repo.creator_id === this.session?.user?.id) : this.repos;
    },

    avatar(name, extra = '') {
      const className = extra ? `avatar ${extra}` : 'avatar';
      return avatarMarkup(name, this.session?.avatars, className);
    },

    avatarKey(name) {
      return buildAvatarKey(name, this.session?.avatars);
    },

    applyLocalRepoDetails() {
      this.repos.forEach((repo) => {
        const details = readPref(`details:${repo.name}`, null, this.storageOptions);
        if (typeof details?.description === 'string') repo.description = details.description;
      });
    },

    resetForUserChange() {
      this.catalogReady = false;
      this.activePageKey = '';
      this.repoGroups = [];
      this.selectableRepoGroups = [];
      this.currentUserGroups = [];
      this.repoGroupEnforced = false;
      this.workbench = null;
      this.repos.length = 0;
      this.tickets.length = 0;
      this.activity.length = 0;
      this.codePulls = [];
      this.browseCache.clear();
    },

    clearCatalogData() {
      this.repos.length = 0;
      this.tickets.length = 0;
      this.activity.length = 0;
      this.codePulls = [];
      this.repoGroups = [];
      this.selectableRepoGroups = [];
      this.currentUserGroups = [];
      this.repoGroupEnforced = false;
    },
  };

  return store;
}
