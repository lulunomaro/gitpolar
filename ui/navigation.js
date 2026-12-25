import { icons } from './icons.js';
import {
  STORAGE_KEYS,
  clearSessionCache,
  readCachedSession as readCoreCachedSession,
  readCachedUnread as readCoreCachedUnread,
  writeCachedSession as writeCoreCachedSession,
  writeCachedUnread as writeCoreCachedUnread,
} from './core/storage.js';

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
  clearSessionCache({ broadcast });
}

export function writeCachedSession(session) {
  if (!session?.user || session.user.id == null || !session.user.username) {
    clearSessionCache({ broadcast: true });
    return;
  }
  const visibleLinks = Array.isArray(session.visibleLinks)
    ? session.visibleLinks
    : workspaceLinks.map(([href]) => href).filter((href) => allowedLink(href, session));
  writeCoreCachedSession(session, { visibleLinks });
}

export function readCachedSession() {
  return readCoreCachedSession();
}

export function readCachedUnread(userId) {
  return readCoreCachedUnread(userId);
}

export function writeCachedUnread(userId, total) {
  writeCoreCachedUnread(userId, total);
}

export function writeNavTransition(record) {
  try {
    sessionStorage.setItem(STORAGE_KEYS.NAV_TRANSITION, JSON.stringify(record));
  } catch {}
}

export function readNavTransition() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.NAV_TRANSITION);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > NAV_TRANSITION_MAX_AGE) {
      sessionStorage.removeItem(STORAGE_KEYS.NAV_TRANSITION);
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
    sessionStorage.removeItem(STORAGE_KEYS.NAV_TRANSITION);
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
