/* Root workspace shell ESM entrypoint (integrates GitHub preset, collaboration views, and workspace tabs including standrobot串口). */

import defaultCollab from './ui/collaboration.js';
import { esc } from './ui/core/escape.js';
import defaultGithubApp from './ui/github-app.js';
import { mountGuide } from './ui/guide.js';
import { createRootDialogs } from './ui/root/dialogs.js';
import { bindRootEvents } from './ui/root/events.js';
import { createLiveSync } from './ui/root/live-sync.js';
import {
  applyTheme,
  empty,
  footer,
  hydrateShell,
  renderNav,
  starButton,
  updateAccount,
} from './ui/root/nav.js';
import { createRepositoryNavigation } from './ui/root/repo-tree.js';
import {
  createRepoFilterController,
  ensureBrowse,
  repoPage,
} from './ui/root/repo-views.js';
import {
  REPO_NAME_HINT,
  REPO_NAME_PATTERN,
  REPO_TABS,
  createRootStore,
  icon,
  parseRoute,
  relativeTime,
} from './ui/root/store.js';
import {
  dashboard,
  personalDashboard,
  personalFiles,
  ticketDetail,
  ticketPage,
} from './ui/root/tickets-views.js';

const view = document.querySelector('#view');
const dialog = document.querySelector('#dialog');
const rail = document.querySelector('#navigation');
const menu = document.querySelector('#menu-toggle');
const toast = document.querySelector('#toast');

const store = createRootStore({
  onServer: location.protocol !== 'file:',
  demoData: window.branchlineDemo,
  api: window.GitpolarAPI,
});
const githubApp = defaultGithubApp || window.GitpolarGithub;
const collab = defaultCollab || window.GitpolarCollab;
const isGithub = () => Boolean(githubApp?.isGithub());
const repoFilters = createRepoFilterController(store);

let liveSync = null;
let repositoryNavigation = null;
let sessionReady = null;

const dialogs = createRootDialogs({
  store,
  dialog,
  rail,
  menu,
  toast,
  getRefreshLive: () => liveSync.refreshLive,
  getRender: () => render,
  getRepositoryNavigation: () => repositoryNavigation,
  githubApp,
});

repositoryNavigation = createRepositoryNavigation({
  store,
  dialog,
  openDialog: dialogs.openDialog,
  notify: dialogs.notify,
  refreshLive: (opts) => liveSync.refreshLive(opts),
  isGithub,
});

liveSync = createLiveSync({
  store,
  onRender: () => render(),
  onAccountUpdate: () => updateAccount(store),
  onCadLocksRefresh: () => dialogs.refreshCadLocks(),
  onInvalidateExternal: () => {
    githubApp?.invalidate();
    collab?.invalidate();
  },
  onNotify: dialogs.notify,
});

function githubContext() {
  return {
    canContribute: () => store.canContribute(),
    canWriteRepo: (r) => store.canWriteRepo(r),
    repoNamePattern: REPO_NAME_PATTERN,
    repoNameHint: REPO_NAME_HINT,
    repos: store.repos,
    tickets: store.tickets,
    codePulls: store.codePulls,
    refresh: (opts) => liveSync.refreshLive({ force: true, ...(opts || {}) }),
    session: store.session,
    workbench: store.workbench,
    activity: store.activity,
    pinned: store.pinned,
    api: store.api,
    onServer: store.onServer,
    avatar: (name, extra) => store.avatar(name, extra),
    icon,
    escape: esc,
    repoHref: (name, tab, branch, path) => store.repoHref(name, tab, branch, path),
    starButton: (r, small) => starButton(store, r, small),
    personalFiles: () => personalFiles(store),
    openDialog: dialogs.openDialog,
    notify: dialogs.notify,
    hash: location.hash,
    rerender: render,
    relativeTime,
    copyText: dialogs.copyText,
  };
}

function render() {
  repositoryNavigation.dispose();
  window.GitpolarComparison?.dispose();
  window.GitpolarGraph?.dispose();
  window.GitpolarPreview?.dispose();

  const { parts, query } = parseRoute();
  const defaultPage = store.session?.capabilities?.personalWorkbench && !location.hash ? 'workbench' : 'home';
  const [page = defaultPage, name, tab = 'code', id] = parts;
  const pageKey = `${page}:${name || ''}:${query.toString()}`;
  const savedRepoFilters =
    page === 'repos' && !name && store.activePageKey === pageKey && document.querySelector('#group-filter')
      ? {
          group: document.querySelector('#group-filter')?.value || '',
          q: document.querySelector('#repo-filter')?.value || '',
          language: document.querySelector('#language-filter')?.value || '',
        }
      : null;

  const repo = page === 'repos' ? store.repos.find((r) => r.name === name) : null;
  view.className = `view${page === 'home' ? ' is-home' : repo ? ' is-repo' : ''}`;
  renderNav(store, { repo, tab: tab === 'compare' ? 'code' : tab, page, githubApp, getGithubContext: githubContext });

  if (store.onServer && !store.session?.user) {
    store.activePageKey = '';
    view.className = 'view';
    view.innerHTML = dialogs.liveWelcome();
    return;
  }
  if (store.onServer && store.session?.user && !store.catalogReady) {
    view.innerHTML = store.backendError
      ? empty('无法加载工作区', store.backendError)
      : '<div class="empty" role="status">正在加载工作区…</div>';
    return;
  }

  store.activePageKey = pageKey;
  if (store.onServer && store.session.capabilities?.personalWorkbench && (page === 'workbench' || (page === 'home' && store.session.user.personalOnly))) {
    view.className = 'view is-home';
    view.innerHTML = personalDashboard(store);
    document.title = '个人工作台 · gitpolar';
    return;
  }

  const context = githubContext();
  if (store.onServer && page === 'notifications') { location.replace('/notifications/'); return; }
  if (githubApp && (page === 'settings' || page === 'profile' || page === 'users' || page === 'files' || (isGithub() && (page === 'home' || page === 'pulls')))) {
    view.className = 'view gh-view' + (page === 'settings' ? ' is-settings' : '');
    if (page === 'profile' && name === 'auto-approval') { location.replace('#/settings/auto-approval'); return; }
    if (page === 'settings' && name === 'profile') { location.replace('#/profile/edit'); return; }
    if (page === 'settings') view.innerHTML = githubApp.settings(context, name || 'appearance');
    else if (page === 'profile' || page === 'users') view.innerHTML = githubApp.profilePage(context, page === 'users' ? name : undefined, page === 'users' ? parts[2] || 'overview' : name || 'overview');
    else if (page === 'files') view.innerHTML = githubApp.files(context);
    else if (page === 'pulls') view.innerHTML = githubApp.pullPage(context);
    else view.innerHTML = githubApp.dashboard(context);
    document.title = (page === 'home' ? '工作台' : page === 'settings' ? '设置' : page === 'pulls' ? '合并请求' : page === 'files' ? '个人文件' : '个人资料') + ' · gitpolar';
    return;
  }
  if (store.session?.user?.personalOnly) { view.className = 'view is-home'; view.innerHTML = dashboard(store); document.title = '个人工作台 · gitpolar'; return; }
  if (store.onServer && repo && tab === 'graph') { window.GitpolarGraph?.mount(view, repo, query); document.title = '提交图 · ' + repo.name + ' · gitpolar'; return; }
  if (store.onServer && repo && tab === 'compare') { window.GitpolarComparison?.mount(view, repo, query); document.title = '版本比较 · ' + repo.name + ' · gitpolar'; return; }
  if (store.onServer && repo && tab === 'code' && !ensureBrowse(store, repo, query, () => liveSync.requestRender({ immediate: false }))) return;

  const viewDeps = { repositoryNavigation, githubApp, collab, getGithubContext: githubContext, isGithub, renderTicketPage: ticketPage, renderTicketDetail: ticketDetail };
  if (repo && (REPO_TABS[tab] || (store.onServer && ['forks', 'branches', 'packages'].includes(tab)))) {
    const ticket = id && store.tickets.find((t) => t.repo === name && t.kind === tab && String(t.id) === id);
    view.innerHTML = repoPage(store, repo, tab, query, ticket, id, viewDeps) + footer(store);
  } else if (page === 'home') view.innerHTML = dashboard(store);
  else if (page === 'repos' && !name) view.innerHTML = repoFilters.repoIndex() + footer(store);
  else if (page === 'issues' || page === 'pulls') view.innerHTML = ticketPage(store, page, '', viewDeps) + footer(store);
  else view.innerHTML = empty('页面未找到', '');

  if (page === 'repos' && !name) {
    const gp = document.querySelector('#group-picker');
    const lp = document.querySelector('#language-picker');
    const rf = document.querySelector('#repo-filter');
    const nextGroup = savedRepoFilters ? savedRepoFilters.group : query.get('group') || '';
    const nextQ = savedRepoFilters ? savedRepoFilters.q : query.get('q') || '';
    const nextLanguage = savedRepoFilters ? savedRepoFilters.language : query.get('language') || '';
    let shouldFilter = false;
    if (gp && nextGroup && repoFilters.syncRepoFilterUI(gp, nextGroup)) shouldFilter = true;
    if (rf && nextQ) { rf.value = nextQ; shouldFilter = true; }
    if (lp && nextLanguage && repoFilters.syncRepoFilterUI(lp, nextLanguage)) shouldFilter = true;
    if (shouldFilter) repoFilters.filterRepos(false);
  }
  if (store.onServer && repo && tab === 'code') repositoryNavigation.mount(repo);
  window.GitpolarPreview?.mount(document.querySelector('[data-cad-viewer]'));
  const tabTitle = REPO_TABS[tab]?.[0] || { branches: '分支', forks: '派生仓库', packages: '软件包' }[tab];
  document.title = repo ? `${tab === 'code' || !tabTitle ? '' : tabTitle + ' · '}${store.namespaceLabel()}/${repo.name} · gitpolar` : 'gitpolar';
}

bindRootEvents({ store, view, dialog, rail, dialogs, repoFilters, liveSync, render, getSessionReady: () => sessionReady });
dialogs.bindBackdropGuards();

window.addEventListener('gitpolar:appearance', () => { applyTheme(store, isGithub); render(); });
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  dialogs.setMenu(false);
  store.ticketState = 'open';
  store.activePageKey = '';
  render();
  window.scrollTo(0, 0);
  view.focus({ preventScroll: true });
});

async function loadSession() {
  if (store.onServer) return liveSync.refreshLive({ force: true, reason: 'init' });
  if (location.protocol === 'file:') return;
  try {
    const response = await fetch('./api/session', { cache: 'no-store' });
    if (!response.ok) return;
    store.session = await response.json();
    if (store.session.user) {
      document.querySelector('#account-avatar').innerHTML = store.avatar(store.session.user.login, 'large');
      document.querySelector('.account-trigger').setAttribute('aria-label', `GitHub 账号 ${store.session.user.login}`);
    }
  } catch { store.session = null; }
}

store.applyLocalRepoDetails();
hydrateShell(store);
applyTheme(store, isGithub);
mountGuide(document.querySelectorAll('.top-actions .search-button, .rail-search'), () => store.session?.user, icon);
if (!store.onServer) render();
else view.innerHTML = '<div class="empty" role="status">正在连接 gitpolar…</div>';

sessionReady = loadSession();
const currentUrl = new URL(location.href);
const authResult = currentUrl.searchParams.get('auth');
if (['cancelled', 'failed', 'not-allowed', 'identity-conflict'].includes(authResult)) {
  dialogs.notify(
    authResult === 'not-allowed'
      ? '此账号尚未获准加入，请联系项管配置 GitHub / 飞书允许名单。'
      : authResult === 'identity-conflict'
        ? '此第三方身份已绑定其他账号，请联系项管。'
        : authResult === 'cancelled'
          ? '第三方登录已取消。'
          : '第三方登录失败，请检查服务端应用配置后重试。',
  );
  currentUrl.searchParams.delete('auth');
  history.replaceState(null, '', currentUrl);
}
