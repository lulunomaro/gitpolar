import { icons } from './icons.js';

const SESSION_CACHE_KEY = 'gitpolar:shell-session:v1';
const SESSION_UID_KEY = 'gitpolar:session-uid:v1';
const NOTIFY_CACHE_KEY = 'gitpolar:notify-unread:v1';
const NAV_TRANSITION_KEY = 'gitpolar:nav-transition:v1';
const SESSION_CACHE_MAX_AGE = 30 * 60 * 1000;
const NAV_TRANSITION_MAX_AGE = 2500;

export const workspaceLinks = [
  ['/#/repos', 'repo', '仓库'],
  ['/issues/', 'issue-opened', 'Issue'],
  ['/tasks/', 'tasklist', '任务'],
  ['/exams/', 'shield-check', '在线考试'],
  ['/homework/', 'pencil', '作业'],
  ['/dev-issues/', 'light-bulb', '开发问题汇总'],
  ['/collab-docs/', 'book', '协作文档'],
  ['/notifications/', 'inbox', '通知'],
  ['/albums/', 'book', '相册'],
  ['/procurement/', 'project', '采购'],
  ['/warehouse/', 'inbox', '入库管理'],
  ['/firmware/', 'terminal', '上位机'],
  ['/serial/', 'graph', 'standrobot串口'],
  ['/links/', 'globe', '网址导航'],
  ['/#/files', 'file', '个人文件'],
  ['/admin/', 'gear', '管理后台'],
];

export function shellIcon(name) {
  const [height, width, path] = icons[name] || icons.info;
  return `<svg class="gp-icon" width="16" height="16" viewBox="0 0 ${width} ${height}" aria-hidden="true">${path}</svg>`;
}

export function allowedLink(href, session) {
  if (href === '/admin/') return Boolean(session?.capabilities?.adminConsole ?? (session?.user?.role === 'admin' && !session.user.personalOnly));
  if (session?.user?.agency) return href === '/procurement/' || href === '/#/settings' || href.startsWith('/#/settings/');
  if (!session?.user?.personalOnly) return true;
  if (['/procurement/', '/warehouse/'].includes(href)) return session.capabilities?.procurement;
  return ['/#/workbench', '/#/profile', '/#/profile/repositories', '/#/profile/stars', '/#/profile/edit', '/#/settings', '/#/files', '/app/', '/links/', '/issues/', '/tasks/', '/exams/', '/homework/', '/dev-issues/', '/collab-docs/', '/notifications/'].includes(href) || href.startsWith('/#/settings/');
}

export function isExcludedTransitionUrl(input) {
  if (!input) return true;
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input), location.href);
  } catch {
    return true;
  }
  if (url.origin !== location.origin) return true;
  return /^\/(?:login|auth)(?:\/|$)/.test(url.pathname || '/');
}

export function workspaceHrefForUrl(input) {
  if (!input) return null;
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input), location.href);
  } catch {
    return null;
  }
  if (url.origin !== location.origin) return null;
  let pathname = url.pathname || '/';
  if (pathname === '/index.html') pathname = '/';
  if (pathname === '/') {
    const hashPath = (url.hash || '').replace(/^#/, '').split('?')[0];
    const [section = ''] = hashPath.split('/').filter(Boolean);
    if (section === 'repos') return '/#/repos';
    if (section === 'files') return '/#/files';
    return null;
  }
  const normalized = pathname.endsWith('/') ? pathname : `${pathname}/`;
  return workspaceLinks.some(([href]) => href === normalized) ? normalized : null;
}

export function workspaceIndexForUrl(input) {
  const href = workspaceHrefForUrl(input);
  return href ? workspaceLinks.findIndex(([item]) => item === href) : -1;
}

export function workspaceDirection(fromUrl, toUrl) {
  const fromIndex = workspaceIndexForUrl(fromUrl);
  const toIndex = workspaceIndexForUrl(toUrl);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return 'fade';
  return toIndex > fromIndex ? 'forward' : 'back';
}

export function clearCachedSession({ broadcast = true } = {}) {
  try {
    sessionStorage.removeItem(SESSION_CACHE_KEY);
    sessionStorage.removeItem(NOTIFY_CACHE_KEY);
  } catch {}
  if (broadcast) {
    try {
      localStorage.setItem(SESSION_UID_KEY, '');
    } catch {}
  }
}

export function writeCachedSession(session) {
  if (!session?.user || session.user.id == null || !session.user.username) {
    clearCachedSession();
    return;
  }
  const user = session.user;
  const username = String(user.username);
  const avatarVersion =
    session.avatars && Object.hasOwn(session.avatars, username) ? session.avatars[username] : null;
  const payload = {
    v: 1,
    ts: Date.now(),
    namespace: String(session.namespace || 'polar-lab'),
    user: {
      id: user.id,
      username,
      login: String(user.login || username),
      name: String(user.name || username),
      role: String(user.role || 'reader'),
      personalOnly: Boolean(user.personalOnly),
      contributor: Boolean(user.contributor),
      agency: Boolean(user.agency),
      company: String(user.company || ''),
      bitLearner: Boolean(user.bitLearner),
    },
    avatarVersion,
    capabilities: {
      adminConsole: Boolean(session.capabilities?.adminConsole),
      autoApproval: Boolean(session.capabilities?.autoApproval),
      procurement: Boolean(session.capabilities?.procurement),
      personalWorkbench: Boolean(session.capabilities?.personalWorkbench),
    },
    visibleLinks: workspaceLinks.map(([href]) => href).filter((href) => allowedLink(href, session)),
  };
  try {
    sessionStorage.setItem(SESSION_CACHE_KEY, JSON.stringify(payload));
  } catch {}
  try {
    localStorage.setItem(SESSION_UID_KEY, String(user.id));
  } catch {}
}

export function readCachedSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !parsed.user?.username || parsed.user.id == null) return null;
    if (!Number.isFinite(parsed.ts) || Date.now() - parsed.ts > SESSION_CACHE_MAX_AGE) {
      sessionStorage.removeItem(SESSION_CACHE_KEY);
      return null;
    }
    try {
      const activeUid = localStorage.getItem(SESSION_UID_KEY);
      if (activeUid !== null && activeUid !== String(parsed.user.id)) {
        sessionStorage.removeItem(SESSION_CACHE_KEY);
        sessionStorage.removeItem(NOTIFY_CACHE_KEY);
        return null;
      }
    } catch {}
    const avatars = parsed.avatarVersion != null ? { [parsed.user.username]: parsed.avatarVersion } : {};
    return {
      cached: true,
      namespace: parsed.namespace || 'polar-lab',
      user: parsed.user,
      avatars,
      capabilities: parsed.capabilities || {},
      visibleLinks: Array.isArray(parsed.visibleLinks) ? parsed.visibleLinks : null,
    };
  } catch {
    return null;
  }
}

export function readCachedUnread(userId) {
  if (userId == null) return null;
  try {
    const raw = sessionStorage.getItem(NOTIFY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || String(parsed.uid) !== String(userId) || !Number.isFinite(parsed.total)) return null;
    if (!Number.isFinite(parsed.ts) || Date.now() - parsed.ts > SESSION_CACHE_MAX_AGE) return null;
    return parsed.total;
  } catch {
    return null;
  }
}

export function writeCachedUnread(userId, total) {
  if (userId == null) return;
  try {
    sessionStorage.setItem(NOTIFY_CACHE_KEY, JSON.stringify({ uid: String(userId), total: Math.max(0, Number(total) || 0), ts: Date.now() }));
  } catch {}
}

export function writeNavTransition(record) {
  try {
    sessionStorage.setItem(NAV_TRANSITION_KEY, JSON.stringify(record));
  } catch {}
}

export function readNavTransition() {
  try {
    const raw = sessionStorage.getItem(NAV_TRANSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > NAV_TRANSITION_MAX_AGE) {
      sessionStorage.removeItem(NAV_TRANSITION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function consumeNavTransition() {
  const record = readNavTransition();
  clearNavTransition();
  return record;
}

export function clearNavTransition() {
  try {
    sessionStorage.removeItem(NAV_TRANSITION_KEY);
  } catch {}
}

// 进入标签或窗口变窄时只滚动导航，正文与键盘焦点保持在原处。
function revealTab(nav, link) {
  if (!link || !nav.clientWidth || nav.scrollWidth <= nav.clientWidth) return;
  const row = nav.getBoundingClientRect(), tab = link.getBoundingClientRect();
  if (tab.left < row.left) nav.scrollLeft += tab.left - row.left;
  else if (tab.right > row.right) nav.scrollLeft += tab.right - row.right;
}
const tabResize = typeof ResizeObserver === 'function'
  ? new ResizeObserver(entries => {
      for (const {target} of entries) revealTab(target, target.querySelector('a[aria-current="page"]'));
    })
  : null;

function syncWorkspaceIndicator(nav, link) {
  if (!nav.classList.contains('gp-workspace-tabs')) return;
  let indicator = nav.querySelector('.gp-tab-indicator');
  if (!link) {
    indicator?.remove();
    return;
  }
  if (!indicator) {
    indicator = document.createElement('span');
    indicator.className = 'gp-tab-indicator';
    indicator.setAttribute('aria-hidden', 'true');
  }
  if (indicator.parentElement !== link) link.append(indicator);
}

export function selectTabLink(nav, link) {
  const target = link || null;
  const previous = nav.querySelector('a[aria-current="page"]');
  if (previous === target) {
    syncWorkspaceIndicator(nav, target);
    if (target) revealTab(nav, target);
    return;
  }
  previous?.removeAttribute('aria-current');
  if (target) {
    target.setAttribute('aria-current', 'page');
    syncWorkspaceIndicator(nav, target);
    tabResize?.observe(nav);
    revealTab(nav, target);
  } else {
    syncWorkspaceIndicator(nav, null);
  }
}

export function renderWorkspaceTabs(nav, currentHref, session, options = {}) {
  if (!nav) return;
  nav.hidden = !session;
  if (nav.hidden) return;
  if (!nav.firstElementChild) {
    nav.innerHTML = workspaceLinks.map(([href, symbol, title]) =>
      `<a href="${href}">${shellIcon(symbol)}${title}</a>`).join('');
  }
  const cachedAllowed = session.cached && Array.isArray(session.visibleLinks)
    ? new Set(session.visibleLinks)
    : null;
  for (const link of nav.children) {
    const href = link.getAttribute('href');
    link.hidden = cachedAllowed ? !cachedAllowed.has(href) : !allowedLink(href, session);
  }
  if (typeof options.scrollLeft === 'number' && Number.isFinite(options.scrollLeft) && options.scrollLeft >= 0) {
    nav.scrollLeft = options.scrollLeft;
  }
  selectTabLink(nav, Array.from(nav.children).find(link => !link.hidden && link.getAttribute('href') === currentHref));
}

// 严格区分真实背景遮罩点击与键盘合成点击（detail === 0 / 坐标 0,0）、弹窗内拖拽选字越界释放及快速双击穿透。
const dialogBackdropTrackers = new WeakMap();

export function trackDialogBackdropPointer(dialog) {
  if (!dialog || typeof dialog.addEventListener !== 'function') return null;
  let tracker = dialogBackdropTrackers.get(dialog);
  if (tracker) return tracker;
  tracker = { pointerDownOutside: false, openedAt: 0 };
  dialog.addEventListener('pointerdown', event => {
    if (event.target !== dialog) {
      tracker.pointerDownOutside = false;
      return;
    }
    const r = dialog.getBoundingClientRect();
    const outRect = (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    );
    const vw = typeof window === 'object' ? window.innerWidth : 0;
    const vh = typeof window === 'object' ? window.innerHeight : 0;
    const fullViewportDialog = vw > 0 && vh > 0 && r.width >= (vw - 4) && r.height >= (vh - 4);
    tracker.pointerDownOutside = outRect || fullViewportDialog;
  }, true);
  dialogBackdropTrackers.set(dialog, tracker);
  return tracker;
}

export function markDialogOpened(dialog) {
  if (!dialog) return;
  const tracker = trackDialogBackdropPointer(dialog);
  if (tracker) {
    tracker.openedAt = Date.now();
    tracker.pointerDownOutside = false;
  }
  if (!dialog.open && typeof dialog.showModal === 'function') {
    dialog.showModal();
  }
}

export function isDialogBackdropClick(dialog, event) {
  if (!dialog || !event || event.target !== dialog) return false;
  if (!(event.detail > 0)) return false;
  const tracker = dialogBackdropTrackers.get(dialog);
  if (tracker) {
    const downOk = tracker.pointerDownOutside;
    tracker.pointerDownOutside = false;
    if (!downOk) return false;
    if (tracker.openedAt && (Date.now() - tracker.openedAt) < 260) return false;
  }
  const r = dialog.getBoundingClientRect();
  const vw = typeof window === 'object' ? window.innerWidth : 0;
  const vh = typeof window === 'object' ? window.innerHeight : 0;
  if (vw > 0 && vh > 0 && r.width >= (vw - 4) && r.height >= (vh - 4)) {
    return true;
  }
  return (
    event.clientX < r.left ||
    event.clientX > r.right ||
    event.clientY < r.top ||
    event.clientY > r.bottom
  );
}
