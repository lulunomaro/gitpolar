import './motion.js';
import { notifyAndroidLogout } from './core/android-bridge.js';
import { avatarKey, avatarMarkup, esc } from './core/escape.js';
import { applyNotificationDot, subscribeNotifications } from './core/notify-stream.js';
import {
  STORAGE_KEYS,
  clearSessionCache,
  readCachedSession,
  readCachedUnread,
  writeCachedSession,
} from './core/storage.js';
import {
  allowedLink,
  isDialogBackdropClick,
  markDialogOpened,
  readNavTransition,
  renderWorkspaceTabs,
  selectTabLink,
  shellIcon as icon,
  trackDialogBackdropPointer,
  workspaceHrefForUrl,
  workspaceLinks,
} from './navigation.js';
import { mountGuide } from './guide.js';
const page = document.body.dataset.uiPage;
const appearance = window.GitpolarAppearance;
let session;
const links = [
  ['/#/workbench', 'home', '工作台'],
  ['/#/profile', 'person', '我的个人资料'],
  ['/#/profile/stars', 'star', '我的收藏'],
  ['/issues/', 'issue-opened', 'Issue'],
  ['/tasks/', 'tasklist', '任务'],
  ['/#/pulls', 'git-pull-request', '合并请求'],
  ['/notifications/','inbox','通知'],
  // 包含仓库、采购、standrobot串口 等工作区导航项（统一从 workspaceLinks 同步）
  ...workspaceLinks.filter(([href]) => !['/issues/', '/tasks/', '/notifications/'].includes(href)),
];
const go = (href, symbol, title) => `<a href="${href === '/#/workbench' && !session?.capabilities?.personalWorkbench ? '/#/' : href}">${icon(symbol)}<span>${esc(title)}</span></a>`;
const allowed = href => allowedLink(href, session);

// 首帧同步从 sessionStorage 恢复根页顶栏导航、头像与面包屑，避免跨文档视图过渡快照闪烁。
if (page === 'root' && location.protocol !== 'file:') {
  const cached = readCachedSession();
  if (cached?.user) {
    const pendingNav = readNavTransition();
    const workspaceNav = document.querySelector('.gp-workspace-tabs');
    renderWorkspaceTabs(workspaceNav, workspaceHrefForUrl(location.href), cached, {
      scrollLeft: pendingNav?.scrollLeft,
    });
    const user = cached.user;
    const canContribute = Boolean(!user.personalOnly && (user.role !== 'reader' || user.contributor === true));
    const createTrigger = document.querySelector('.create-trigger');
    if (createTrigger) createTrigger.hidden = !canContribute;
    document.body.classList.toggle('personal-only', Boolean(user.personalOnly));
    const accountAvatar = document.querySelector('#account-avatar');
    if (accountAvatar) {
      const nextKey = avatarKey(user.username || user.login || 'polar-lab', cached.avatars);
      if (accountAvatar.dataset.avatarKey !== nextKey) {
        accountAvatar.innerHTML = avatarMarkup(user.username || user.login || 'polar-lab', cached.avatars, 'avatar large');
        accountAvatar.dataset.avatarKey = nextKey;
      }
    }
    const accountTrigger = document.querySelector('.account-trigger');
    if (accountTrigger) {
      accountTrigger.setAttribute('aria-label', `gitpolar 账号 ${user.name || user.username || user.login}`);
    }
    const crumb = document.querySelector('#crumb');
    if (crumb && !crumb.childNodes.length) {
      const rawHash = (location.hash || '').slice(1).split('?')[0];
      let parts = [];
      try { parts = rawHash.split('/').filter(Boolean).map(decodeURIComponent); } catch {}
      const section = parts[0] || (cached.capabilities?.personalWorkbench && !location.hash ? 'workbench' : 'home');
      if (section === 'repos' && parts[1]) {
        crumb.innerHTML = `<a class="owner-crumb" href="#/repos">${esc(cached.namespace || 'polar-lab')}</a><span class="slash" aria-hidden="true">/</span><span>${esc(parts[1])}</span>`;
      } else {
        const labels = {
          home: '工作台',
          workbench: '工作台',
          repos: '代码仓库',
          issues: '问题',
          pulls: '合并请求',
          profile: '个人资料',
          users: parts[1] || '个人资料',
          settings: '设置',
          files: '个人文件',
        };
        crumb.innerHTML = `<span>${esc(labels[section] || '工作台')}</span>`;
      }
    }
    const cachedUnread = readCachedUnread(user.id);
    if (cachedUnread != null) {
      applyNotificationDot(cachedUnread, { userId: user.id, persist: false });
    }
  }
}

if (page !== 'root' && page !== 'login') {
  session = readCachedSession();
  const pendingNav = readNavTransition();
  const shell = document.createElement('header');
  shell.className = 'gp-global';
  const repo = new URLSearchParams(location.search).get('repo');
  const currentHref = '/' + page + '/';
  const label = page === 'app' ? 'Android App' : (workspaceLinks.find(([href]) => href === currentHref)?.[2] || '工作台');
  const initialUser = session?.user?.username || 'polar-lab';
  shell.innerHTML = `<div class="gp-top"><button class="gp-icon-button" type="button" data-shell-open="navigation" aria-label="打开导航菜单" aria-expanded="false" aria-controls="gp-navigation">${icon('three-bars')}</button><a class="gp-brand" href="/#/" aria-label="gitpolar 首页"><img src="/assets/gitpolar-logo.png" width="32" height="32" alt=""><span>gitpolar</span></a><span class="gp-context">${repo ? esc(repo) : label}</span><form class="gp-search" action="/" method="get"><label>${icon('search')}<input name="q" placeholder="按 / 搜索" aria-label="搜索工作区"></label></form><a class="gp-icon-button gp-team-shortcut" href="/tasks/" title="任务" aria-label="任务">${icon('tasklist')}</a><a class="gp-icon-button gp-team-shortcut" href="/issues/" title="Issue" aria-label="Issue">${icon('issue-opened')}</a><a class="gp-icon-button gp-team-shortcut" href="/#/pulls" title="合并请求" aria-label="合并请求">${icon('git-pull-request')}</a><a class="gp-icon-button gp-team-shortcut" href="/notifications/" title="通知" aria-label="通知">${icon('inbox')}<span class="notification-dot" hidden></span></a><button class="gp-account" type="button" data-shell-open="account" aria-label="打开用户菜单" aria-expanded="false" aria-controls="gp-account">${avatarMarkup(initialUser, session?.avatars, 'gp-mini-avatar')}</button></div><nav class="gp-tabs gp-workspace-tabs" aria-label="工作区导航" hidden></nav>`;
  document.body.prepend(shell);
  const workspaceNav = shell.querySelector('.gp-workspace-tabs');
  const accountButton = shell.querySelector('.gp-account');
  accountButton.dataset.avatarKey = avatarKey(initialUser, session?.avatars);
  if (page === 'albums' && repo) {
    const repository = '/#/repos/' + encodeURIComponent(repo);
    const album = esc(location.pathname + location.search);
    const albumNav = document.createElement('nav');
    albumNav.className = 'gp-tabs gp-album-tabs';
    albumNav.setAttribute('aria-label', '相册仓库导航');
    albumNav.innerHTML = `<a href="${repository}">${icon('code')}代码</a><a href="${repository}/graph">${icon('git-branch')}提交图</a><a href="${album}">${icon('book')}相册</a><a href="${album}#/pulls">${icon('git-pull-request')}相册投稿</a>`;
    const selectAlbumTab = () => {
      const active = location.hash === '#/pulls' ? albumNav.lastElementChild : albumNav.children[2];
      selectTabLink(albumNav, active);
    };
    shell.append(albumNav);
    selectAlbumTab();
    addEventListener('hashchange', selectAlbumTab);
  }
  mountGuide(document.querySelectorAll('.gp-top .gp-search, .top-middle .search'), () => session?.user, icon);
  const navigation = document.createElement('dialog');
  navigation.id = 'gp-navigation';
  navigation.className = 'gp-drawer';
  navigation.setAttribute('aria-label', '全站导航');
  const account = document.createElement('dialog');
  account.id = 'gp-account';
  account.className = 'gp-drawer gp-account-drawer';
  account.setAttribute('aria-label', '用户菜单');
  document.body.append(navigation, account);
  let lastNavMarkup = '';
  let lastAccountMarkup = '';
  function drawMenus(options = {}) {
    const user = session?.user;
    const close = `<button class="gp-icon-button" type="button" data-shell-close aria-label="关闭菜单">${icon('x')}</button>`;
    const navMarkup = `<header><a class="gp-brand" href="/#/"><img src="/assets/gitpolar-logo.png" width="32" height="32" alt=""><span>gitpolar</span></a>${close}</header><nav>${links.filter(([href]) => allowed(href)).map((l) => go(...l)).join('')}</nav><hr><nav>${allowed('/#/settings') ? go('/#/settings','gear','设置') : ''}</nav><footer>© 2026 gitpolar</footer>`;
    if (navMarkup !== lastNavMarkup) {
      navigation.innerHTML = navMarkup;
      lastNavMarkup = navMarkup;
    }
    const accountMarkup = `<header><span class="gp-account-identity">${avatarMarkup(user?.username || 'polar-lab', session?.avatars, 'gp-mini-avatar')}<span><strong>${esc(user?.name || user?.username || 'gitpolar')}</strong><small>${user ? '@' + esc(user.username) : '飞书登录'}</small></span></span>${close}</header><nav>${[
      ['/#/profile','person','我的个人资料'],
      ['/app/','download','下载 Android App'],
      ['/#/profile/repositories','repo','我的仓库'],
      ['/#/profile/stars','star','我的收藏'],
      ['/#/files','file','我的文件'],
    ].filter(([href]) => allowed(href)).map((l) => go(...l)).join('')}</nav>${allowed('/admin/') ? `<hr><nav>${go('/admin/','gear','管理后台')}</nav>` : ''}<hr><nav>${user ? `<button type="button" data-shell-logout>${icon('sign-out')}退出登录</button>` : go('/login/','person','使用飞书登录')}</nav><p class="gp-shell-error" role="status"></p>`;
    if (accountMarkup !== lastAccountMarkup) {
      account.innerHTML = accountMarkup;
      lastAccountMarkup = accountMarkup;
    }
    renderWorkspaceTabs(workspaceNav, currentHref, session, options);
    const albumNav = shell.querySelector('.gp-album-tabs');
    if (albumNav) albumNav.hidden = !allowed('/albums/');
    for (const a of shell.querySelectorAll('.gp-team-shortcut')) a.hidden = !user || !allowed(a.getAttribute('href'));
    const nextAvatarName = user?.username || 'polar-lab';
    const nextAvatarKey = avatarKey(nextAvatarName, session?.avatars);
    if (accountButton.dataset.avatarKey !== nextAvatarKey) {
      accountButton.innerHTML = avatarMarkup(nextAvatarName, session?.avatars, 'gp-mini-avatar');
      accountButton.dataset.avatarKey = nextAvatarKey;
    }
  }
  drawMenus({ scrollLeft: pendingNav?.scrollLeft });
  for (const trigger of shell.querySelectorAll('[data-shell-open]')) {
    const target = trigger.dataset.shellOpen === 'account' ? account : navigation;
    trackDialogBackdropPointer(target);
    trigger.onclick = () => { markDialogOpened(target); trigger.setAttribute('aria-expanded','true'); };
    target.addEventListener('close', () => trigger.setAttribute('aria-expanded','false'));
    target.addEventListener('click', (e) => {
      if (e.target.closest('[data-shell-close],a') || isDialogBackdropClick(target, e)) target.close();
    });
  }
  let unsubscribeNotify = () => {};
  const stopNotifySubscription = () => {
    unsubscribeNotify();
    unsubscribeNotify = () => {};
  };
  account.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-shell-logout]');
    if (!button) return;
    button.disabled = true;
    try {
      const response = await fetch('/auth/logout', {method:'POST',credentials:'same-origin'});
      if (!response.ok) throw Error('无法退出，请重试。');
      stopNotifySubscription();
      notifyAndroidLogout();
      clearSessionCache();
      location.assign('/login/');
    } catch (error) { account.querySelector('[role=status]').textContent = error.message; button.disabled = false; }
  });
  const initialUnread = readCachedUnread(session?.user?.id);
  if (initialUnread != null) {
    applyNotificationDot(initialUnread, { userId: session?.user?.id, persist: false });
  }
  async function pullNotificationSummary(userId) {
    if (!userId) {
      applyNotificationDot(0, { persist: false });
      return;
    }
    try {
      const response = await fetch('/api/notifications/summary', { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) return;
      const summary = await response.json();
      if (String(session?.user?.id) === String(userId)) {
        applyNotificationDot(summary, { userId });
      }
    } catch {
      applyNotificationDot(0, { persist: false });
    }
  }
  function bindNotifySubscription(currentSession) {
    stopNotifySubscription();
    const uid = currentSession?.user?.id;
    if (!uid || page === 'notifications') return;
    unsubscribeNotify = subscribeNotifications({
      userId: uid,
      onEvent(eventName, payload) {
        if (eventName === 'chat' && payload?.action === 'read_receipt') return;
        if (typeof payload?.totalUnread === 'number') {
          applyNotificationDot(payload, { userId: uid });
        } else {
          void pullNotificationSummary(uid);
        }
      },
      onWake() {
        void pullNotificationSummary(uid);
      },
    });
  }
  function resetShellSession({ broadcast = false } = {}) {
    stopNotifySubscription();
    clearSessionCache({ broadcast });
    session = null;
    drawMenus();
    applyNotificationDot(0, { persist: false });
  }
  addEventListener('gitpolar:notifications-summary', (e) => {
    applyNotificationDot(e.detail, { userId: session?.user?.id });
  });
  addEventListener('gitpolar:session-cleared', () => resetShellSession({ broadcast: true }));
  if (typeof BroadcastChannel === 'function') {
    try {
      const sessionBus = new BroadcastChannel(STORAGE_KEYS.SESSION_CHANNEL);
      sessionBus.addEventListener('message', (e) => {
        if (e.data?.type === 'session-cleared') resetShellSession({ broadcast: false });
      });
    } catch {}
  }
  function syncSessionFromServer() {
    return fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
      .then((r) => {
        if (!r.ok) {
          if (r.status === 401) resetShellSession({ broadcast: true });
          return null;
        }
        return r.json();
      })
      .then((data) => {
        if (!data) return null;
        if (data.user) {
          const visibleLinks = workspaceLinks
            .map(([href]) => href)
            .filter((href) => allowedLink(href, data));
          writeCachedSession(data, { visibleLinks });
        } else {
          resetShellSession({ broadcast: true });
          return data;
        }
        session = data;
        drawMenus();
        if (page !== 'notifications') {
          void pullNotificationSummary(data.user.id);
          bindNotifySubscription(data);
        }
        return data;
      })
      .catch(() => null);
  }
  addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEYS.SESSION_UID) return;
    if (!e.newValue) {
      resetShellSession({ broadcast: false });
      return;
    }
    if (!session?.user || String(session.user.id) !== e.newValue) {
      stopNotifySubscription();
      void syncSessionFromServer();
    }
  });
  const sessionReady = syncSessionFromServer();
  shell.querySelector('.gp-search').onsubmit = async (e) => {
    e.preventDefault();
    const q = e.target.elements.q.value.trim();
    if (!session || session.cached) await sessionReady;
    if (session?.user?.personalOnly) {
      location.assign(q ? '/issues/#list?q=' + encodeURIComponent(q) : '/issues/');
      return;
    }
    location.assign(q ? '/#/repos?q=' + encodeURIComponent(q) : '/#/repos');
  };
  addEventListener('keydown', (e) => {
    if (!e.defaultPrevented && appearance.current.preset === 'github' && e.key === '/' && !e.target.closest('input,textarea,select,[contenteditable=true]') && !document.querySelector('dialog[open]')) {
      e.preventDefault(); shell.querySelector('.gp-search input').focus();
    }
  });
}
// Settings remain reachable when the saved workspace preset is selected.
if (page !== 'root') {
  const picker = document.createElement('details');
  picker.className = 'gp-preset-switch gp-menu';
  picker.innerHTML = `<summary aria-label="切换界面预设">${icon('gear')}<span>界面</span></summary><nav><strong>界面预设</strong><button data-preset="workspace">原版工作区</button><button data-preset="github">GitHub</button><a href="/#/settings/appearance">显示设置</a><p role="status"></p></nav>`;
  document.body.append(picker);
  for (const button of picker.querySelectorAll('button'))
    button.onclick = async () => {
      const selected = button.dataset.preset;
      try {
        await appearance.save({ preset: selected, colorMode: selected === 'workspace' ? 'dark' : 'light' });
        picker.open = false;
      } catch (e) {
        picker.querySelector('p').textContent = e.message;
      }
    };
}
addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('.gp-menu[open]')) if (!d.contains(e.target)) d.open = false;
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') for (const d of document.querySelectorAll('.gp-menu')) d.open = false;
});
