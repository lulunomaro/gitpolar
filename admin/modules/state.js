import { clearSessionCache } from '../../ui/core/storage.js';
import { esc, icon, roles, accessLabels, statuses } from './format.js';

export { roles, accessLabels, statuses };

export const $ = (selector, root = globalThis.document) => (root ? root.querySelector(selector) : null);
export const getPage = () => $('#page');
export const getModal = () => $('#modal');
export const getModalContent = () => $('#modal-content');

export const sections = new Map([
  ['overview', { title: '实例概览', description: '', endpoint: 'overview' }],
  ['app-sync', { title: 'App 待同步功能', description: '', endpoint: 'app-sync' }],
  ['repositories', { title: '仓库', description: '', endpoint: 'repositories' }],
  ['duties', { title: '职务管理', description: '', endpoint: 'duties' }],
  ['users', { title: '用户', description: '', endpoint: 'users' }],
  ['bit-learners', { title: '北理学习队员', description: '', endpoint: 'bit-learners' }],
  ['agency-accounts', { title: '公司代理账号', description: '', endpoint: 'agency-accounts' }],
  ['mcp-tokens', { title: 'AI / MCP 令牌管理', description: '', endpoint: 'mcp-tokens' }],
  ['super-admins', { title: '超级管理员', description: '', endpoint: 'super-admins' }],
  ['locks', { title: '文件锁', description: '', endpoint: 'locks' }],
  ['deployment', { title: '部署与诊断', description: '', endpoint: 'overview' }],
]);

export const state = {
  session: null,
  strictFeishu: false,
  section: null,
  data: null,
  request: null,
  dialog: null,
  saving: false,
  toastTimer: null,
  dutyTeamId: '',
  dutyMemberQuery: '',
  dutyUnassignedQuery: '',
  learnerQuery: '',
  appSyncStatusFilter: 'unsynced',
};

export const filters = Object.fromEntries(
  ['repositories', 'users', 'locks'].map((key) => [key, { query: '', value: '' }]),
);

let dialogCloser = null;

export function setDialogCloser(fn) {
  dialogCloser = typeof fn === 'function' ? fn : null;
}

export const isSelf = (user) =>
  user?.id != null && state.session?.user?.id != null && String(user.id) === String(state.session.user.id);

export function isFullAdminSession(session = state.session) {
  return Boolean(session?.user && session.user.role === 'admin' && !session.user.personalOnly);
}

export function canUseAdminConsole(session = state.session) {
  return Boolean(session?.user && (session.capabilities?.adminConsole ?? isFullAdminSession(session)));
}

export function selectedSection() {
  if (!isFullAdminSession(state.session)) return 'duties';
  const raw = (globalThis.location?.hash || '').replace(/^#\/?/, '');
  const name = raw === 'procurement-mcp-tokens' ? 'mcp-tokens' : raw;
  return sections.has(name) ? name : 'overview';
}

export function clearAdminSession() {
  clearSessionCache({ broadcast: true });
  try {
    if (typeof CustomEvent === 'function' && typeof globalThis.window?.dispatchEvent === 'function') {
      globalThis.window.dispatchEvent(new CustomEvent('gitpolar:session-cleared'));
    }
  } catch {
    // Ignore same-tab shell dispatch errors in headless test contexts.
  }
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  const options = {
    method,
    signal,
    mode: 'same-origin',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const error = new Error(typeof payload?.error === 'string' ? payload.error : `服务器返回 HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

export function errorMessage(error) {
  if (error instanceof TypeError) return '无法连接到服务器，请检查网络后重试。';
  if (/APP_ORIGIN|request origin/i.test(error.message)) return '当前访问地址与 APP_ORIGIN 不一致。请使用 NAS 配置的地址重新访问。';
  if (/last admin|at least one admin|final admin/i.test(error.message)) return '工作空间需要保留至少一位管理员。';
  if (error.message === 'Lock not found.') return '此文件锁已解除，刷新列表即可看到最新记录。';
  if (/username is already in use/i.test(error.message)) return '此用户名已被使用。';
  return error.message;
}

export function toast(message) {
  clearTimeout(state.toastTimer);
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4800);
}

export function setAccount(user) {
  const accountEl = $('#account');
  if (accountEl) accountEl.hidden = !user;
  const display = user?.name || user?.username || '';
  const nameEl = $('#account-name');
  if (nameEl) nameEl.textContent = display;
  const avatarEl = $('#account-avatar');
  if (avatarEl) avatarEl.textContent = display.slice(0, 1).toUpperCase();
}

export function closeMobileNav() {
  $('#mobile-nav')?.setAttribute('aria-expanded', 'false');
  $('#section-nav')?.classList.remove('open');
}

export function gate(kind, note) {
  const messages = {
    signIn: state.strictFeishu
      ? ['shield', '使用飞书登录 gitpolar', '', '飞书扫码登录']
      : ['shield', '请登录 gitpolar', '', '前往主站登录'],
    setup: ['server', '初始化 gitpolar', '', '前往主站初始化'],
    denied: ['shield', '需要管理员权限', '', '返回主站'],
    offline: ['warning', '无法连接管理后台', '', '重试'],
  };
  const [symbol, title, fallback, button] = messages[kind];
  state.request?.abort();
  state.request = null;
  state.section = null;
  state.data = null;
  if (getModal()?.open) {
    if (dialogCloser) dialogCloser();
    else getModal().close();
  }
  state.dutyMemberQuery = '';
  state.dutyUnassignedQuery = '';
  for (const filter of Object.values(filters)) {
    filter.query = '';
    filter.value = '';
  }
  getPage()?.replaceChildren();
  const wsName = $('#workspace-name');
  if (wsName) wsName.textContent = '';
  const ws = $('#workspace');
  if (ws) ws.hidden = true;
  const gateEl = $('#gate');
  if (gateEl) gateEl.hidden = false;
  const announceEl = $('#announce');
  if (announceEl) announceEl.textContent = '';
  const toastEl = $('#toast');
  if (toastEl) toastEl.hidden = true;
  setAccount(kind === 'denied' ? state.session?.user : null);
  const gateText = note || fallback;
  const gatePanel = $('#gate-panel');
  if (gatePanel) {
    gatePanel.innerHTML = `<div class="gate-symbol">${icon(symbol)}</div><h1 tabindex="-1">${title}</h1>${gateText ? `<p>${esc(gateText)}</p>` : ''}
    ${kind === 'offline' ? `<button type="button" class="button" id="retry-session">${icon('refresh')}${button}</button>` : `<a class="button primary" href="${kind === 'signIn' || kind === 'setup' ? '/login/?returnTo=%2Fadmin%2F' : '/'}">${button}${icon('arrow-right')}</a>`}`;
  }
  if (globalThis.document) {
    globalThis.document.title = `${title} · gitpolar`;
  }
  $('#gate-panel h1')?.focus({ preventScroll: true });
}

export function handleAccess(error) {
  if (error.status === 401) {
    state.session = null;
    clearAdminSession();
    gate('signIn', '当前登录已失效。请重新登录后返回管理后台。');
    return true;
  }
  if (error.status === 403 && !/origin/i.test(error.message)) {
    if (state.session) state.session = null;
    gate('denied');
    return true;
  }
  return false;
}
