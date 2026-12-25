const $ = (selector, root = document) => root.querySelector(selector);
function clearShellSessionCache() {
  try { sessionStorage.removeItem('gitpolar:shell-session:v1'); sessionStorage.removeItem('gitpolar:notify-unread:v1'); } catch {}
  try { localStorage.setItem('gitpolar:session-uid:v1', ''); } catch {}
  try { if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('gitpolar:session-cleared')); } catch {}
}
const page = $('#page');
const modal = $('#modal');
const modalContent = $('#modal-content');
const sections = new Map([
  ['overview', {title: '实例概览', description: '', endpoint: 'overview'}],
  ['app-sync', {title: 'App 待同步功能', description: '', endpoint: 'app-sync'}],
  ['repositories', {title: '仓库', description: '', endpoint: 'repositories'}],
  ['duties', {title: '职务管理', description: '', endpoint: 'duties'}],
  ['users', {title: '用户', description: '', endpoint: 'users'}],
  ['bit-learners', {title: '北理学习队员', description: '', endpoint: 'bit-learners'}],
  ['agency-accounts', {title: '公司代理账号', description: '', endpoint: 'agency-accounts'}],
  ['mcp-tokens', {title: 'AI / MCP 令牌管理', description: '', endpoint: 'mcp-tokens'}],
  ['super-admins', {title: '超级管理员', description: '', endpoint: 'super-admins'}],
  ['locks', {title: '文件锁', description: '', endpoint: 'locks'}],
  ['deployment', {title: '部署与诊断', description: '', endpoint: 'overview'}],
]);
const roles = new Map([['admin', '管理员'], ['writer', '全局可写'], ['reader', '指定团队只读']]);
const accessLabels = new Map([['admin','管理员'], ['writer','全局可写'], ['contributor','可贡献'],
  ['pendingContributor','登录后可贡献'], ['readOnly','指定团队只读'], ['teamReader','团队只读（待匹配通讯录）'],
  ['personal','个人工作区'], ['unlinked','未绑定账号']]);
const statuses = new Map([['ready', '就绪'], ['creating', '创建中'], ['error', '异常']]);
const state = {session: null, strictFeishu: false, section: null, data: null, request: null, dialog: null, saving: false, toastTimer: null, dutyTeamId: '', dutyMemberQuery: '', dutyUnassignedQuery: '', learnerQuery: '', appSyncStatusFilter: 'unsynced'};
const filters = Object.fromEntries(['repositories', 'users', 'locks'].map(key => [key, {query: '', value: ''}]));
const escapeMap = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => escapeMap[c]);
const icon = (name, size = 16) => `<svg class="icon" width="${size}" height="${size}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;
const repoHref = name => `/#/repos/${encodeURIComponent(name)}`;
const byId = (rows, id) => rows.find(item => String(item.id) === String(id));
const isSelf = user => String(user.id) === String(state.session?.user?.id);
const integer = new Intl.NumberFormat('zh-CN');
const decimal = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 1});
const dateFormat = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false});
const count = n => Number.isFinite(n) ? integer.format(n) : '—';

function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  const unit = n < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${decimal.format(n / 1024 ** unit)} ${units[unit]}`;
}

function time(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '—';
  return `<time datetime="${date.toISOString()}">${dateFormat.format(date)}</time>`;
}

function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const hours = Math.floor(seconds / 3600);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  if (hours) return `${hours} 小时 ${Math.floor(seconds / 60) % 60} 分钟`;
  return seconds < 60 ? '不足 1 分钟' : `${Math.floor(seconds / 60)} 分钟`;
}

function label(text, tone = '') {
  return `<span class="badge ${tone}">${escape(text)}</span>`;
}

function accessBadge(access) {
  return label(accessLabels.get(access) || '未识别', {admin:'purple',writer:'blue',contributor:'green',pendingContributor:'amber'}[access] || '');
}

function statusBadge(status) {
  return label(statuses.get(status) || status || '未知', {ready: 'green', creating: 'amber', error: 'red'}[status] || '');
}

function accountName(value) {
  return typeof value === 'object' && value ? value.username || value.name : value;
}

async function api(path, {method = 'GET', body, signal} = {}) {
  const options = {method, signal, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', headers: {Accept: 'application/json'}};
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

function errorMessage(error) {
  if (error instanceof TypeError) return '无法连接到服务器，请检查网络后重试。';
  if (/APP_ORIGIN|request origin/i.test(error.message)) return '当前访问地址与 APP_ORIGIN 不一致。请使用 NAS 配置的地址重新访问。';
  if (/last admin|at least one admin|final admin/i.test(error.message)) return '工作空间需要保留至少一位管理员。';
  if (error.message === 'Lock not found.') return '此文件锁已解除，刷新列表即可看到最新记录。';
  if (/username is already in use/i.test(error.message)) return '此用户名已被使用。';
  return error.message;
}

function toast(message) {
  clearTimeout(state.toastTimer);
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  state.toastTimer = setTimeout(() => { el.hidden = true; }, 4800);
}

function isFullAdminSession(session = state.session) {
  return Boolean(session?.user && session.user.role === 'admin' && !session.user.personalOnly);
}

function canUseAdminConsole(session = state.session) {
  return Boolean(session?.user && (session.capabilities?.adminConsole ?? isFullAdminSession(session)));
}

function setAccount(user) {
  $('#account').hidden = !user;
  const display = user?.name || user?.username || '';
  $('#account-name').textContent = display;
  $('#account-avatar').textContent = display.slice(0, 1).toUpperCase();
}

function gate(kind, note) {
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
  if (modal.open) closeDialog();
  state.dutyMemberQuery = '';
  state.dutyUnassignedQuery = '';
  for (const filter of Object.values(filters)) { filter.query = ''; filter.value = ''; }
  page.replaceChildren();
  $('#workspace-name').textContent = '';
  $('#workspace').hidden = true;
  $('#gate').hidden = false;
  $('#announce').textContent = '';
  $('#toast').hidden = true;
  setAccount(kind === 'denied' ? state.session?.user : null);
  const gateText = note || fallback;
  $('#gate-panel').innerHTML = `<div class="gate-symbol">${icon(symbol)}</div><h1 tabindex="-1">${title}</h1>${gateText ? `<p>${escape(gateText)}</p>` : ''}
    ${kind === 'offline' ? `<button type="button" class="button" id="retry-session">${icon('refresh')}${button}</button>` : `<a class="button primary" href="${kind==='signIn'||kind==='setup'?'/login/?returnTo=%2Fadmin%2F':'/'}">${button}${icon('arrow-right')}</a>`}`;
  document.title = `${title} · gitpolar`;
  $('#gate-panel h1').focus({preventScroll: true});
  $('#retry-session')?.addEventListener('click', start);
}

function handleAccess(error) {
  if (error.status === 401) {
    state.session = null;
    clearShellSessionCache();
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

async function start() {
  const retry = $('#retry-session');
  if (retry) retry.disabled = true;
  try {
    const session = await api('/api/session');
    state.session = session;
    state.strictFeishu = session.authProvider === 'feishu';
    if (!session.user) { gate(session.setupRequired && !state.strictFeishu ? 'setup' : 'signIn'); return; }
    if (!canUseAdminConsole(session)) { gate('denied'); return; }
    const fullAdmin = isFullAdminSession(session);
    setAccount(session.user);
    for (const sec of ['overview', 'app-sync', 'repositories', 'users', 'locks', 'deployment']) {
      const el = $(`[data-section="${sec}"]`);
      if (el) el.hidden = !fullAdmin;
    }
    $('[data-section="super-admins"]').hidden = !fullAdmin || !session.user.superAdmin;
    $('[data-section="bit-learners"]').hidden = !session.user.superAdmin;
    $('[data-section="agency-accounts"]').hidden = !session.user.superAdmin;
    $('[data-section="mcp-tokens"]').hidden = !session.user.superAdmin;
    const sysGroup = $('[data-section="deployment"]')?.closest('.nav-group');
    if (sysGroup) sysGroup.hidden = !fullAdmin;
    $('#workspace-name').textContent = session.namespace;
    $('#gate').hidden = true;
    $('#workspace').hidden = false;
    await loadSection();
  } catch (error) {
    state.session = null;
    if (!handleAccess(error)) gate('offline', errorMessage(error));
  }
}

function closeMobileNav() {
  $('#mobile-nav').setAttribute('aria-expanded', 'false');
  $('#section-nav').classList.remove('open');
}

function selectedSection() {
  if (!isFullAdminSession(state.session)) return 'duties';
  const raw = location.hash.replace(/^#\/?/, '');
  const name = raw === 'procurement-mcp-tokens' ? 'mcp-tokens' : raw;
  return sections.has(name) ? name : 'overview';
}

function statePanel(symbol, title, detail = '', action = '') {
  return `<div class="state-panel"><span class="state-icon">${icon(symbol)}</span><h2>${escape(title)}</h2>${detail ? `<p>${escape(detail)}</p>` : ''}${action}</div>`;
}

async function loadSection({refresh = false, focus = false} = {}) {
  if (!canUseAdminConsole(state.session)) return;
  const key = selectedSection();
  const section = sections.get(key);
  state.request?.abort();
  const controller = new AbortController();
  state.request = controller;
  state.section = key;
  state.data = null;
  if (modal.open && !state.saving) closeDialog();
  closeMobileNav();
  for (const link of document.querySelectorAll('[data-section]')) {
    if (link.dataset.section === key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('#page-title').textContent = section.title;
  $('#page-description').textContent = '';
  $('#page-description').hidden = true;
  $('#mobile-section').textContent = section.title;
  $('#new-user').hidden = key !== 'users' || state.strictFeishu || !isFullAdminSession(state.session);
  $('#new-user').disabled = true;
  $('#batch-bit-learners').hidden = key !== 'bit-learners' || !state.session?.user?.superAdmin;
  $('#batch-bit-learners').disabled = true;
  $('#new-bit-learner').hidden = key !== 'bit-learners' || !state.session?.user?.superAdmin;
  $('#new-bit-learner').disabled = true;
  $('#new-agency').hidden = key !== 'agency-accounts' || !state.session?.user?.superAdmin;
  $('#new-agency').disabled = true;
  $('#new-mcp-token').hidden = key !== 'mcp-tokens' || !state.session?.user?.superAdmin;
  $('#new-mcp-token').disabled = true;
  $('#new-user-mcp-token').hidden = key !== 'mcp-tokens' || !state.session?.user?.superAdmin;
  $('#new-user-mcp-token').disabled = true;
  $('#new-app-sync-token').hidden = key !== 'app-sync' || !isFullAdminSession(state.session);
  $('#new-app-sync-token').disabled = true;
  $('#new-app-sync-feature').hidden = key !== 'app-sync' || !isFullAdminSession(state.session);
  $('#new-app-sync-feature').disabled = true;
  $('#refresh').disabled = true;
  $('#refresh').classList.add('refreshing');
  document.title = `${section.title} · 管理后台 · gitpolar`;
  page.setAttribute('aria-busy', 'true');
  page.innerHTML = `<div class="loading"><span class="spinner" aria-hidden="true"></span>正在读取${section.title}…</div>`;
  if (focus) $('#page-title').focus({preventScroll: true});
  try {
    const params = refresh && ['overview', 'repositories', 'app-sync'].includes(section.endpoint) ? '?refresh=1' : '';
    const running = key === 'deployment' ? api('/api/runtime', {signal: controller.signal})
      .then(value => value, error => ({unavailable: true, legacy: error.status === 404})) : null;
    const data = await api(`/api/admin/${section.endpoint}${params}`, {signal: controller.signal});
    if (running) data.runtime = await running;
    if (state.request !== controller) return;
    if (state.strictFeishu && section.endpoint === 'overview') {
      data.diagnostics = data.diagnostics.filter(item => !/github (?:oauth|login)|本地登录|local login/i.test(item.title));
    }
    state.data = data;
    if (key === 'overview') renderOverview(data);
    else if (key === 'app-sync') renderAppSync(data);
    else if (key === 'deployment') renderDeployment(data);
    else if (key === 'super-admins') renderSuperAdmins(data);
    else if (key === 'duties') renderDuties(data);
    else if (key === 'bit-learners') renderBitLearners(data);
    else if (key === 'agency-accounts') renderAgencyAccounts(data);
    else if (key === 'mcp-tokens') renderMcpTokensPage(data);
    else renderList(key, data);
    $('#new-user').disabled = $('#new-user').hidden;
    $('#batch-bit-learners').disabled = $('#batch-bit-learners').hidden;
    $('#new-bit-learner').disabled = $('#new-bit-learner').hidden;
    $('#new-agency').disabled = $('#new-agency').hidden;
    $('#new-mcp-token').disabled = $('#new-mcp-token').hidden;
    $('#new-user-mcp-token').disabled = $('#new-user-mcp-token').hidden;
    $('#new-app-sync-token').disabled = $('#new-app-sync-token').hidden;
    $('#new-app-sync-feature').disabled = $('#new-app-sync-feature').hidden;
    $('#announce').textContent = `${section.title}已${refresh ? '刷新' : '加载'}。`;
  } catch (error) {
    if (state.request !== controller || controller.signal.aborted || handleAccess(error)) return;
    state.data = null;
    page.innerHTML = statePanel('warning', '读取失败', errorMessage(error), '<button type="button" class="button" data-action="retry">重新加载</button>');
    $('#announce').textContent = `${section.title}读取失败。`;
  } finally {
    if (state.request === controller) {
      page.setAttribute('aria-busy', 'false');
      $('#refresh').disabled = false;
      $('#refresh').classList.remove('refreshing');
    }
  }
}

function panelHeader(symbol, title, action = '') {
  return `<div class="panel-heading"><h2>${icon(symbol)}${title}</h2>${action}</div>`;
}

function detailRows(items) {
  // Values passed here are already escaped text or locally constructed markup.
  return `<dl class="detail-list">${items.map(([name, value]) => `<div><dt>${escape(name)}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

function metric(tile) {
  const {symbol, name, value, note, target} = tile;
  const contents = `<span class="metric-name">${icon(symbol)}${name}</span><strong>${count(value)}</strong><span class="metric-note">${escape(note)}</span>`;
  return target ? `<a class="metric" href="#${target}">${contents}<span class="metric-arrow">${icon('chevron-right')}</span></a>` : `<div class="metric">${contents}</div>`;
}

function barSegments(entries, minShare = 0) {
  const active = entries.filter(([, value]) => Number.isFinite(value) && value > 0);
  const total = active.reduce((sum, [, value]) => sum + value, 0);
  if (total <= 0) return '';
  const floor = active.length > 1 ? minShare : 0;
  const weighted = active.map(([key, value]) => [key, Math.max(floor, value / total * 100)]);
  const scale = weighted.reduce((sum, [, width]) => sum + width, 0);
  let start = 0;
  return weighted.map(([key, width]) => {
    const length = width / scale * 100;
    const rect = `<rect class="seg-${key}" x="${start}" y="0" width="${length}" height="1"/>`;
    start += length;
    return rect;
  }).join('');
}

function mediaBreakdownText(tier, emptyText) {
  if (!tier || !(tier.totalBytes > 0)) return emptyText;
  const primary = [
    ['LFS', tier.lfsBytes], ['预览', tier.previewBytes],
    ['Git', tier.gitBytes], ['SQLite', tier.databaseBytes],
  ].filter(([, value]) => Number.isFinite(value) && value > 0)
   .sort((a, b) => b[1] - a[1]);
  if (Number.isFinite(tier.otherBytes) && tier.otherBytes > 0) primary.push(['其他', tier.otherBytes]);
  return primary.map(([name, value]) => `${name} ${bytes(value)}`).join(' · ');
}

function volumeTitle(v) {
  const labels = Array.isArray(v.labels) ? v.labels : [];
  const base = labels.length <= 3 ? labels.join('、')
    : ['顺序大文件存储', '机械盘顺序存储'].includes(labels[0]) ? `${labels[0]}（${labels.slice(1, 3).join('、')}等 ${labels.length - 1} 项）`
    : `${labels.slice(0, 3).join('、')}等 ${labels.length} 项`;
  const medium = v.medium === 'ssd' ? 'SSD' : v.medium === 'hdd' ? 'HDD' : '';
  const meta = [medium, v.model].filter(Boolean).join(' · ');
  return `<span>${escape(base)}${meta ? ` <small class="volume-meta">${escape(meta)}</small>` : ''}</span>`;
}

function volumeCapacityText(v) {
  const site = Number.isFinite(v.siteBytes) ? `本站 <strong>${bytes(v.siteBytes)}</strong>` : '';
  const cap = Number.isFinite(v.availableBytes) && Number.isFinite(v.totalBytes)
    ? `可用 <strong>${bytes(v.availableBytes)}</strong> / ${bytes(v.totalBytes)}`
    : site ? '容量未知' : '无法读取容量';
  return site ? `${site} · ${cap}` : cap;
}

function storageMediaSection(storage) {
  if (!storage.media && !Number.isFinite(storage.ssdBytes) && !Number.isFinite(storage.hddBytes)) return '';
  const ssdBytes = Number.isFinite(storage.ssdBytes) ? storage.ssdBytes : 0;
  const hddBytes = Number.isFinite(storage.hddBytes) ? storage.hddBytes : 0;
  const unknownBytes = Number.isFinite(storage.unknownMediumBytes) ? storage.unknownMediumBytes : 0;
  const unidentifiedOnly = ssdBytes === 0 && hddBytes === 0 && unknownBytes > 0;
  const modeLabel = unidentifiedOnly ? '介质类型未识别'
    : unknownBytes > 0 ? '含未识别介质'
    : ssdBytes > 0 && hddBytes > 0 ? '固态 + 机械分层'
    : ssdBytes > 0 ? '仅固态硬盘'
    : hddBytes > 0 ? '仅机械硬盘' : '暂无数据';
  const segments = unidentifiedOnly ? barSegments([['other', unknownBytes]])
    : barSegments([['ssd', ssdBytes], ['hdd', hddBytes], ...(unknownBytes > 0 ? [['other', unknownBytes]] : [])], 1.4);
  const cards = [
    ['ssd', '固态硬盘 (SSD)', unidentifiedOnly ? null : ssdBytes,
      unidentifiedOnly ? '当前环境未暴露物理盘介质' : mediaBreakdownText(storage.media?.ssd, '未占用固态盘')],
    ['hdd', '机械硬盘 (HDD)', unidentifiedOnly ? null : hddBytes,
      unidentifiedOnly ? '当前环境未暴露物理盘介质' : mediaBreakdownText(storage.media?.hdd, '未占用机械盘')],
    ...(unknownBytes > 0
      ? [['other', '未识别介质', unknownBytes, unidentifiedOnly ? '未检测到物理盘旋转属性' : '虚拟卷或网络挂载目录']] : []),
  ];
  return `<div class="storage-media">
    <div class="storage-subhead"><span>当前网站磁盘占用</span><span class="subtle">${escape(modeLabel)}</span></div>
    <svg class="usage-bar media-bar" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">${segments}</svg>
    <div class="storage-media-grid">${cards.map(([key, name, value, detail]) => `<div class="storage-media-card">
      <div class="storage-media-top"><span><i class="swatch seg-${key}" aria-hidden="true"></i>${escape(name)}</span><strong>${value === null ? '—' : bytes(value)}</strong></div>
      <small class="media-breakdown">${escape(detail)}</small>
    </div>`).join('')}</div>
  </div>`;
}

function storagePanel(storage) {
  const parts = [
    ['git', 'Git 仓库', storage.gitBytes], ['lfs', 'LFS 对象', storage.lfsBytes],
    ...(storage.previewBytes > 0 ? [['preview', '预览缓存', storage.previewBytes]] : []),
    ['sqlite', 'SQLite', storage.databaseBytes], ['other', '其他文件', storage.otherBytes],
  ];
  const segments = barSegments(parts.map(([key, , value]) => [key, value]));
  const warnings = storage.warnings || [];
  const volumeRows = Array.isArray(storage.volumes) && storage.volumes.length
    ? storage.volumes.map(v => `<div class="volume-line" title="${escape([...(v.labels || []), ...(v.paths || [])].join(' · '))}">${volumeTitle(v)}<span>${volumeCapacityText(v)}</span></div>`).join('')
    : storage.disk && Number.isFinite(storage.disk.availableBytes) && Number.isFinite(storage.disk.totalBytes)
      ? `<div class="volume-line"><span>数据目录所在卷</span><span>可用 <strong>${bytes(storage.disk.availableBytes)}</strong> / ${bytes(storage.disk.totalBytes)}</span></div>`
      : '<p class="volume-line subtle">无法读取卷容量。</p>';
  return `<section class="panel">${panelHeader('storage', '存储用量')}
    <div class="storage-body"><div class="storage-total"><span>数据目录占用</span><strong>${bytes(storage.totalBytes)}</strong></div>
      <svg class="usage-bar" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">${segments}</svg>
      <ul class="storage-legend">${parts.map(([key, name, value]) => `<li><span><i class="swatch seg-${key}" aria-hidden="true"></i>${name}</span><strong>${bytes(value)}</strong></li>`).join('')}</ul>
      ${storageMediaSection(storage)}
      ${volumeRows}
      ${warnings.length ? `<div class="notice warning">${icon('warning')}<div><strong>存储扫描提示</strong><ul>${warnings.map(text => `<li>${escape(text)}</li>`).join('')}</ul></div></div>` : ''}
    </div><div class="panel-foot">最近扫描 ${time(storage.scannedAt)}</div></section>`;
}

function renderOverview({service, counts, storage, deployment, diagnostics}) {
  const metrics = [
    {symbol: 'repo', name: '仓库', value: counts.repositories, note: `${count(counts.readyRepositories)} 个就绪 · ${count(counts.errorRepositories)} 个异常`, target: 'repositories'},
    {symbol: 'people', name: '用户', value: counts.users, note: `${count(counts.contributors)} 位普通成员可贡献 · ${count(counts.pendingContributors)} 位登录后可贡献`, target: 'users'},
    {symbol: 'terminal', name: 'App 待同步', value: counts.unsyncedAppFeatures ?? 0, note: `${count(counts.pendingAppFeatures ?? 0)} 项未同步 · ${count(counts.inProgressAppFeatures ?? 0)} 项同步中`, target: 'app-sync'},
    {symbol: 'lock', name: '文件锁', value: counts.locks, note: `${count(counts.activeSessions)} 个会话 · ${count(counts.tokens)} 个令牌`, target: 'locks'},
  ];
  const flagged = diagnostics.filter(item => item.status === 'warning');
  const checkSummary = flagged.length ? `${flagged.length} 项需关注` : `${diagnostics.length} 项通过`;
  const firstWarning = flagged[0];
  page.innerHTML = `<div class="metrics">${metrics.map(metric).join('')}</div>
    <section class="panel">
      ${panelHeader('people','团队权限分布')}
      ${detailRows([
        ['管理员', count(counts.admins) + (counts.pendingAdmins ? '（含 ' + count(counts.pendingAdmins) + ' 位待首次登录）' : '')],
        ['全局可写',count(counts.writers)], ['普通成员可贡献',count(counts.contributors)], ['登录后可贡献',count(counts.pendingContributors)],
        ['指定团队只读',count(counts.readers)], ...(counts.teamReaders ? [['团队只读（待匹配通讯录）',count(counts.teamReaders)]] : []),
        ['个人工作区',count(counts.personalOnly)], ['未绑定账号',count(counts.unlinked)]])}</section>
    <div class="overview-columns">${storagePanel(storage)}
    <section class="panel">${panelHeader('server', '服务状态')}
      ${detailRows([['服务', `<strong>${escape(service.name)}</strong> <code>${escape(service.version)}</code>`], ['运行时间', duration(service.uptimeSeconds)], ['Git', `<code>${escape(deployment.gitVersion || '未检测到')}</code>`], ['Git LFS', `<code>${escape(deployment.gitLfsVersion || '未检测到')}</code>`]])}
      <div class="check-summary"><span class="check-symbol ${firstWarning ? 'warn' : ''}">${icon(firstWarning ? 'warning' : diagnostics.length ? 'check-circle' : 'info')}</span><div><strong>${diagnostics.length ? checkSummary : '暂无检查结果'}</strong>${firstWarning ? `<small>${escape(diagnosticText(firstWarning.title))}</small>` : ''}</div><a class="text-link" href="#deployment">查看诊断${icon('chevron-right')}</a></div>
    </section></div>`;
}
// Translate known service messages and preserve diagnostic details from other versions.
const diagnosticLabels = new Map([
  ['Repository creation', '仓库创建'], ['Storage scan', '存储扫描'],
  ['Git is unavailable.', '未检测到 Git。'], ['Install git-lfs in the NAS container.', '请在 NAS 容器内安装 Git LFS。'],
  ['GitHub login is configured.', '已配置 GitHub 登录。'],
  ['GitHub login is not configured; local accounts are available.', '可使用本地账号登录，GitHub 登录尚未配置。'],
  ['No failed repository creation records.', '仓库创建记录正常。'],
  ['Storage usage is partial; see storage warnings.', '用量统计存在缺项，可在实例概览查看扫描提示。'],
  ['Git, LFS and SQLite usage scanned.', '已扫描 Git、LFS 和 SQLite 文件。'],
]);
function diagnosticText(text) {
  const failures = /^(\d+) repository creation record\(s\) need inspection\.$/.exec(text);
  return failures ? failures[1] + ' 条仓库创建记录需要检查。' : diagnosticLabels.get(text) || text;
}

function renderDeployment({deployment: config, diagnostics, service, runtime: backendRuntime}) {
  const setting = value => `<code>${escape(value ?? '—')}</code>`;
  const settings = [
    ['服务地址 · APP_ORIGIN', setting(config.origin)], ['工作空间 · WORKSPACE_NAME', setting(config.namespace)],
    ['数据目录', setting(config.dataRoot)], ['仓库目录', setting(config.repositoryRoot)],
    ['LFS 目录', setting(config.lfsRoot)], ['SQLite 路径', setting(config.databasePath)],
    ['单个 LFS 对象上限', bytes(config.maxLfsBytes)], ['单次预览大小上限', bytes(config.maxPreviewBytes)],
    ...(state.strictFeishu ? [['登录方式', '仅限飞书']] : [
      ['GitHub 登录', label(config.githubConfigured ? '已配置' : '未配置', config.githubConfigured ? 'green' : '')],
      ['GitHub 回调地址', setting(config.githubCallbackUrl)],
    ]),
    ...(typeof config.feishuConfigured === 'boolean' ? [['飞书登录', label(config.feishuConfigured ? '已配置' : '未配置', config.feishuConfigured ? 'green' : '')]] : []),
    ...(config.feishuCallbackUrl ? [['飞书回调地址', setting(config.feishuCallbackUrl)]] : []),
  ];
  const runtime = [['服务版本', setting(`${service.name} ${service.version}`)], ['Node.js', setting(service.nodeVersion)],
    ['系统平台', setting(service.platform)], ['运行时间', duration(service.uptimeSeconds)],
    ['Git', setting(config.gitVersion || '未检测到')], ['Git LFS', setting(config.gitLfsVersion || '未检测到')],
    ['运行构建', setting(backendRuntime?.build)], ['后端启动时间', backendRuntime?.startedAt ? time(backendRuntime.startedAt) : '未确认'],
    ['代码更新', label(backendRuntime?.unavailable ? '运行版本未确认' : backendRuntime?.updateAvailable ? '需要重启后端' : '已加载当前代码', backendRuntime?.unavailable || backendRuntime?.updateAvailable ? 'amber' : 'green')]];
  const runtimeWarning = backendRuntime?.legacy || backendRuntime?.updateAvailable;
  const runtimeCheck = runtimeWarning
    ? {status: 'warning', title: '后端需要重启', detail: '页面或后端源码已有更新，当前进程尚未加载。请在 NAS 重建容器；本机部署请停止旧进程后重新启动。'}
    : backendRuntime?.unavailable ? {status: 'warning', title: '运行版本未确认', detail: '暂时无法读取后端运行版本，请刷新诊断。'} : null;
  const checks = [...diagnostics, ...(runtimeCheck ? [runtimeCheck] : [])].map(item => `<li class="diagnostic"><span class="check-symbol ${item.status === 'warning' ? 'warn' : ''}">${icon(item.status === 'warning' ? 'warning' : 'check-circle')}</span>
    <div><strong>${escape(diagnosticText(item.title))}</strong><p>${escape(diagnosticText(item.detail))}</p></div>${label(item.status === 'warning' ? '需关注' : '通过', item.status === 'warning' ? 'amber' : 'green')}</li>`).join('');
  page.innerHTML = `<div class="deploy-grid">
    <section class="panel">${panelHeader('gear', '生效配置')}${detailRows(settings)}</section>
    <div class="stack"><section class="panel">${panelHeader('server', '运行环境')}${detailRows(runtime)}</section>
    <section class="panel">${panelHeader('check-circle', '服务诊断')}${checks ? `<ul class="diagnostics">${checks}</ul>` : '<p class="panel-message">暂无诊断结果。</p>'}</section></div></div>
    <section class="panel runbook">${panelHeader('terminal', 'NAS 配置与备份')}
    <div class="runbook-grid"><div><h3>应用配置更改</h3>${commandLine('docker compose up -d --build gitpolar')}</div>
    <div><h3>备份数据目录</h3>${commandLine('docker compose stop gitpolar')}${commandLine('docker compose start gitpolar')}</div></div></section>`;
}

function commandLine(command) {
  return `<div class="code-line"><code>${escape(command)}</code><button type="button" class="icon-button" data-action="copy" title="复制命令" aria-label="复制命令 ${escape(command)}">${icon('copy')}</button></div>`;
}

const lists = {
  repositories: {title: '仓库列表', unit: '个仓库', symbol: 'repo', search: '搜索仓库名称、描述或创建者', filter: '仓库状态', options: statuses,
    columns: ['仓库', '状态', '分支', '存储用量', '文件锁', '操作'], empty: '还没有仓库', hint: '',
    matches: (row, value) => !value || row.status === value, terms: row => [row.name, row.description, accountName(row.creator)], row: repositoryRow},
  users: {title: '工作空间成员', unit: '位用户', symbol: 'people', search: '搜索姓名、账号或职务', filter: '团队权限', options: accessLabels,
    columns: ['用户', '职务', '团队权限', '登录方式', '有效会话 / 令牌', '操作'], empty: '暂无用户', hint: '',
    matches: (row, value) => !value || row.access === value, terms: row => [row.username, row.name, memberDuties(row)], row: userRow},
  locks: {title: '当前文件锁', unit: '个文件锁', symbol: 'lock', search: '搜索文件路径、仓库或持有人',
    columns: ['文件路径', '仓库', '持有人', '锁定时间', '操作'], empty: '当前没有文件锁', hint: '',
    matches: () => true, terms: row => [row.path, row.repositoryName, row.ownerName], row: lockRow},
};

function cell(labelText, contents, className = '') {
  return `<td data-label="${escape(labelText)}" class="${className}">${contents}</td>`;
}

function rowAction(action, id, caption, accessibleName, danger = false) {
  return `<button class="button small${danger ? ' quiet-danger' : ''}" type="button" data-action="${action}" data-id="${escape(id)}" aria-label="${escape(accessibleName)}">${caption}</button>`;
}

function renderSuperAdmins({superAdmins, members}) {
  const available = members.some(m => !superAdmins.some(a => a.userId === m.id));
  const add = `<button type="button" class="button primary" data-action="add-super-admin"${available ? '' : ' disabled'}>${icon('plus')}添加超级管理员</button>`;
  const rows = superAdmins.map(a => {
    const member = `<strong>${escape(a.name)}</strong><small class="metadata">账号 ${escape(a.userId)}</small>`;
    const action = a.permanent ? label('长期维护账号', 'purple') : superAdmins.length === 1 ? '至少保留一人' :
      rowAction('remove-super-admin', a.userId, '移除', `移除 ${a.name} 的超级管理员权限`, true);
    return `<tr>${cell('成员',member,'lead-cell')}${cell('操作',action,'action-cell')}</tr>`;
  }).join('');
  page.innerHTML = `<section class="panel">${panelHeader('shield','已授权成员',add)}<div class="table-wrap">
    <table class="records" aria-label="超级管理员名单"><thead><tr><th scope="col">成员</th><th scope="col">操作</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function superCandidateLabel(user) {
  return [user.name || user.username, user.departments, user.directoryPending ? '待首次登录' : '', '账号 ' + user.id].filter(Boolean).join(' · ');
}

function renderAdminCombo({ id = '', listId, name = 'member', values = [], placeholder = '选择成员', required = true, inDialog = false }) {
  const opts = values
    .map((v, i) => `<div id="${escape(listId)}-opt-${i}" class="admin-combo-option" role="option" aria-selected="false" data-admin-combo-option="${escape(v)}">${escape(v)}</div>`)
    .join('');
  return `<div class="admin-combo${inDialog ? ' in-dialog' : ''}" data-admin-combo>` +
    `<input ${id ? `id="${escape(id)}" ` : ''}name="${escape(name)}" type="text" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${escape(listId)}" placeholder="${escape(placeholder)}"${required ? ' required' : ''} data-admin-combo-input>` +
    `<span class="admin-combo-arrow" data-admin-combo-arrow aria-hidden="true"></span>` +
    `<div id="${escape(listId)}" class="admin-combo-list${inDialog ? ' in-dialog' : ''}" role="listbox" data-admin-combo-list hidden>${opts}</div>` +
    `</div>`;
}

function installAdminCombos(root = document) {
  let openCombo = null;
  let activeIndex = -1;
  let interactingCombo = null;
  const deferFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => Promise.resolve().then(fn);

  const getParts = combo => {
    if (!combo?.isConnected) return null;
    const input = combo.querySelector('[data-admin-combo-input]');
    const list = combo.querySelector('[data-admin-combo-list]');
    return input && list ? { input, list } : null;
  };
  const visibleOptions = list => [...list.querySelectorAll('[data-admin-combo-option]')].filter(el => !el.hidden);

  function closeCombo(combo = openCombo) {
    if (!combo) return;
    const parts = getParts(combo);
    if (parts) {
      parts.list.hidden = true;
      for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) {
        opt.hidden = false;
        opt.setAttribute('aria-selected', 'false');
      }
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
    }
    combo.classList.remove('is-open');
    if (openCombo === combo) {
      openCombo = null;
      activeIndex = -1;
    }
  }

  function setActive(combo, nextIdx, scroll = false) {
    const parts = getParts(combo);
    if (!parts) return;
    const opts = visibleOptions(parts.list);
    for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) opt.setAttribute('aria-selected', 'false');
    if (nextIdx < 0 || nextIdx >= opts.length) {
      activeIndex = -1;
      parts.input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = nextIdx;
    const target = opts[nextIdx];
    target.setAttribute('aria-selected', 'true');
    if (target.id) parts.input.setAttribute('aria-activedescendant', target.id);
    if (scroll) target.scrollIntoView?.({ block: 'nearest' });
  }

  function openComboMenu(combo, { filterByInput = false } = {}) {
    const parts = getParts(combo);
    if (!parts || parts.input.disabled || parts.input.readOnly) return;
    if (openCombo && openCombo !== combo) closeCombo(openCombo);
    const raw = parts.input.value.trim();
    const q = filterByInput ? raw.toLocaleLowerCase() : '';
    let visibleCount = 0;
    for (const opt of parts.list.querySelectorAll('[data-admin-combo-option]')) {
      const val = opt.dataset.adminComboOption || '';
      const match = !q || val.toLocaleLowerCase().includes(q);
      opt.hidden = !match;
      opt.setAttribute('aria-selected', 'false');
      if (match) visibleCount++;
    }
    if (!visibleCount) {
      parts.list.hidden = true;
      combo.classList.remove('is-open');
      parts.input.setAttribute('aria-expanded', 'false');
      parts.input.removeAttribute('aria-activedescendant');
      if (openCombo === combo) openCombo = null;
      activeIndex = -1;
      return;
    }
    openCombo = combo;
    activeIndex = -1;
    parts.input.removeAttribute('aria-activedescendant');
    parts.list.hidden = false;
    combo.classList.add('is-open');
    parts.input.setAttribute('aria-expanded', 'true');
  }

  function chooseOption(combo, value) {
    const parts = getParts(combo);
    if (!parts) return;
    const changed = parts.input.value !== value;
    parts.input.value = value;
    closeCombo(combo);
    parts.input.focus({ preventScroll: true });
    if (changed) {
      parts.input.dispatchEvent(new Event('input', { bubbles: true }));
      parts.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  root.addEventListener('pointerdown', event => {
    const inCombo = event.target?.closest?.('[data-admin-combo]');
    if (openCombo && (!openCombo.isConnected || inCombo !== openCombo)) closeCombo(openCombo);
    interactingCombo = event.target?.closest?.('[data-admin-combo-list], [data-admin-combo-arrow]') ? inCombo : null;
  }, true);
  const clearInteracting = () => { interactingCombo = null; };
  root.addEventListener('pointerup', clearInteracting, true);
  root.addEventListener('pointercancel', clearInteracting, true);

  root.addEventListener('mousedown', event => {
    if (event.target?.closest?.('[data-admin-combo-option], [data-admin-combo-arrow]')) event.preventDefault();
  }, true);

  root.addEventListener('focusin', event => {
    const combo = event.target?.closest?.('[data-admin-combo]');
    if (openCombo && combo !== openCombo) closeCombo(openCombo);
    if (event.target?.matches?.('[data-admin-combo-input]') && combo) openComboMenu(combo, { filterByInput: false });
  });

  root.addEventListener('focusout', event => {
    if (!event.target?.matches?.('[data-admin-combo-input]')) return;
    const combo = event.target.closest('[data-admin-combo]');
    if (!combo) return;
    deferFrame(() => {
      if (openCombo !== combo || interactingCombo === combo) return;
      if (!combo.isConnected || !combo.contains(root.activeElement)) closeCombo(combo);
    });
  });

  root.addEventListener('click', event => {
    const opt = event.target?.closest?.('[data-admin-combo-option]');
    if (opt) {
      event.preventDefault();
      event.stopPropagation();
      const combo = opt.closest('[data-admin-combo]');
      if (combo) chooseOption(combo, opt.dataset.adminComboOption || '');
      return;
    }
    const arrow = event.target?.closest?.('[data-admin-combo-arrow]');
    if (arrow) {
      event.preventDefault();
      event.stopPropagation();
      const combo = arrow.closest('[data-admin-combo]');
      const parts = getParts(combo);
      if (!parts || parts.input.disabled || parts.input.readOnly) return;
      if (!parts.list.hidden) closeCombo(combo);
      else {
        parts.input.focus({ preventScroll: true });
        openComboMenu(combo, { filterByInput: false });
      }
      return;
    }
    const input = event.target?.closest?.('[data-admin-combo-input]');
    if (input) {
      const combo = input.closest('[data-admin-combo]');
      const parts = getParts(combo);
      if (parts?.list.hidden) openComboMenu(combo, { filterByInput: false });
    }
  }, true);

  root.addEventListener('input', event => {
    if (!event.target?.matches?.('[data-admin-combo-input]')) return;
    const combo = event.target.closest('[data-admin-combo]');
    if (combo) openComboMenu(combo, { filterByInput: true });
  });

  root.addEventListener('keydown', event => {
    if (!event.target?.matches?.('[data-admin-combo-input]')) return;
    if (event.isComposing || event.keyCode === 229) return;
    const combo = event.target.closest('[data-admin-combo]');
    const parts = getParts(combo);
    if (!parts) return;
    if (event.key === 'Escape' && !parts.list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeCombo(combo);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (parts.list.hidden) openComboMenu(combo, { filterByInput: false });
      const opts = visibleOptions(parts.list);
      if (!opts.length) return;
      const nextIdx = activeIndex < 0
        ? (event.key === 'ArrowDown' ? 0 : opts.length - 1)
        : (event.key === 'ArrowDown' ? (activeIndex + 1) % opts.length : (activeIndex - 1 + opts.length) % opts.length);
      setActive(combo, nextIdx, true);
      return;
    }
    if (event.key === 'Enter' && !parts.list.hidden && activeIndex >= 0) {
      const opts = visibleOptions(parts.list);
      if (opts[activeIndex]) {
        event.preventDefault();
        chooseOption(combo, opts[activeIndex].dataset.adminComboOption || '');
      }
    }
  }, true);
}

function showAddSuperAdmin() {
  const {members, superAdmins} = state.data;
  const candidates = members.filter(m => !superAdmins.some(a => a.userId === m.id));
  const values = candidates.map(superCandidateLabel);
  openDialog('add-super-admin', null, '添加超级管理员',
    `<div class="field"><label for="super-member">选择成员</label>${renderAdminCombo({ id: 'super-member', listId: 'super-candidates', name: 'member', values, placeholder: '搜索姓名、部门或账号编号', required: true, inDialog: true })}</div>`,
    '确认添加', {focus:'#super-member'});
}

function repositoryRow(row) {
  const name = row.status === 'ready' ? `<a class="repo-link" href="${escape(repoHref(row.name))}">${escape(row.name)}</a>` : `<strong>${escape(row.name)}</strong>`;
  return `<tr>${cell('仓库', `<div class="item-name">${icon('repo')}<div>${name}${row.description ? `<p class="row-description">${escape(row.description)}</p>` : ''}</div></div>`, 'lead-cell')}
    ${cell('状态', statusBadge(row.status))}
    ${cell('分支', `<strong>${count(row.branchCount)}</strong>${row.defaultBranch ? `<small class="metadata mono">${escape(row.defaultBranch)}</small>` : ''}`)}
    ${cell('存储用量', `<span class="nowrap">Git ${bytes(row.gitBytes)}</span><small class="metadata nowrap">LFS ${bytes(row.lfsBytes)}</small>`)}
    ${cell('文件锁', count(row.locks))}${cell('操作', rowAction('repository', row.id, '详情', `查看 ${row.name} 的仓库详情`), 'action-cell')}</tr>`;
}

function dutyCandidateLabel(user) {
  return [user.name || user.username, user.departments, '账号 ' + user.id].filter(Boolean).join(' · ');
}

function resolveDutyCandidate(candidates, rawValue) {
  const q = String(rawValue || '').trim();
  if (!q) return null;
  const exactLabel = candidates.find(m => dutyCandidateLabel(m) === q);
  if (exactLabel) return exactLabel;
  const idMatch = /(?:^|·\s*)账号\s*(\d+)\s*$/.exec(q);
  if (idMatch) {
    const byNum = candidates.find(m => m.id === Number(idMatch[1]));
    if (byNum) return byNum;
  }
  const lower = q.toLowerCase();
  const byUsername = candidates.find(m => m.username.toLowerCase() === lower);
  if (byUsername) return byUsername;
  const byName = candidates.filter(m => (m.name || '').trim() === q);
  if (byName.length === 1) return byName[0];
  return null;
}

function renderDutyMemberChips(team) {
  const q = state.dutyMemberQuery.trim().toLowerCase();
  const filtered = q
    ? team.members.filter(m => [m.name, m.username, m.departments].some(v => String(v || '').toLowerCase().includes(q)))
    : team.members;
  if (!filtered.length) {
    return `<p class="duty-empty">${q ? '没有匹配的组员' : '暂无组员'}</p>`;
  }
  return `<div class="duty-chip-wrap">${filtered.map(m => `<span class="duty-chip">
    <strong>${escape(m.name)}</strong>
    ${m.isLeader
      ? label('组长', 'blue')
      : (team.canManageMembers ? `<button type="button" class="duty-chip-remove" data-duty-op="remove_member" data-team-id="${escape(team.id)}" data-user-id="${m.userId}" aria-label="移出 ${escape(m.name)}">${icon('x', 12)}</button>` : '')}
  </span>`).join('')}</div>`;
}

function canAssignDutyFromUnassigned(data) {
  return Boolean(data.canManageAll || (data.teams || []).some(t => t.canManageMembers || t.canManageLeaders));
}

function dutyMemberIdentity(user) {
  return [
    user.username && user.username !== user.name ? `@${user.username}` : '',
    user.directoryPending ? '待首次登录' : '',
    `账号 ${user.userId}`,
  ].filter(Boolean).join(' · ');
}

function renderDutyUnassignedChips(data) {
  const list = data.unassigned || [];
  const q = state.dutyUnassignedQuery.trim().toLowerCase();
  const filtered = q
    ? list.filter(u => [u.name, u.username, u.departments, String(u.userId)].some(v => String(v || '').toLowerCase().includes(q)))
    : list;
  if (!filtered.length) {
    return `<p class="duty-empty">${q ? '没有匹配的未分配成员' : '全部成员均已分配职务'}</p>`;
  }
  const canAssign = canAssignDutyFromUnassigned(data);
  return `<div class="duty-chip-wrap">${filtered.map(u => {
    const tip = dutyMemberIdentity(u);
    return `<span class="duty-chip" title="${escape(tip)}">
      <strong>${escape(u.name)}</strong>
      ${u.directoryPending ? label('待登录') : ''}
      ${canAssign ? `<button type="button" class="duty-chip-add" data-action="assign-unassigned-duty" data-user-id="${u.userId}" title="为 ${escape(u.name)}（${escape(tip)}）分配职务" aria-label="为 ${escape(u.name)}（${escape(tip)}）分配职务">${icon('plus', 12)}</button>` : ''}
    </span>`;
  }).join('')}</div>`;
}

function focusDutyUnassignedAfterAssign() {
  const target = (state.dutyUnassignedQuery.trim() && $('#duty-unassigned-query'))
    || $('#duty-unassigned-box .duty-chip-add')
    || $('#duty-unassigned-title')
    || $('#page-title');
  target?.focus({preventScroll: true});
}

function renderDuties(data) {
  const teams = data.teams || [];
  if (!teams.some(t => t.id === state.dutyTeamId)) {
    state.dutyTeamId = teams[0]?.id || '';
  }
  const curTeam = teams.find(t => t.id === state.dutyTeamId) || null;
  const candidates = data.candidates || [];
  const unassigned = data.unassigned || [];
  if (curTeam && !curTeam.members.length) state.dutyMemberQuery = '';
  if (!unassigned.length) state.dutyUnassignedQuery = '';

  const createTeamAction = data.canManageAll && !data.rosterEnabled
    ? `<button type="button" class="button small" data-action="add-duty-team">${icon('plus')}新建组别</button>`
    : '';

  const teamTabs = teams.length
    ? `<div class="duty-team-tabs" role="tablist" aria-label="组别切换">${teams.map(t => `<button type="button" role="tab" class="duty-team-tab" data-action="select-duty-team" data-team-id="${escape(t.id)}" aria-selected="${t.id === state.dutyTeamId ? 'true' : 'false'}">${escape(t.name)}<span class="quantity">${count(t.members.length)}</span></button>`).join('')}</div>`
    : '<p class="panel-message">暂无组别</p>';

  let teamDetail = '';
  if (curTeam) {
    const leaderSet = new Set(curTeam.leaders.map(l => l.userId));
    const memberSet = new Set(curTeam.members.map(m => m.userId));
    const leaderValues = candidates.filter(c => !leaderSet.has(c.id)).map(dutyCandidateLabel);
    const memberValues = candidates.filter(c => !memberSet.has(c.id)).map(dutyCandidateLabel);

    const leaderChips = curTeam.leaders.length
      ? `<div class="duty-chip-wrap">${curTeam.leaders.map(l => `<span class="duty-chip">
          <strong>${escape(l.name)}</strong>
          ${curTeam.canManageLeaders ? `<button type="button" class="duty-chip-remove" data-duty-op="remove_leader" data-team-id="${escape(curTeam.id)}" data-user-id="${l.userId}" aria-label="移除组长 ${escape(l.name)}">${icon('x', 12)}</button>` : ''}
        </span>`).join('')}</div>`
      : '<p class="duty-empty">未指定</p>';

    const leaderForm = curTeam.canManageLeaders
      ? `<form class="duty-inline-form" data-duty-form="add_leader" data-team-id="${escape(curTeam.id)}" autocomplete="off">
          ${renderAdminCombo({ listId: 'duty-leader-options', values: leaderValues, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">指定组长</button>
        </form>`
      : '';

    const memberForm = curTeam.canManageMembers
      ? `<form class="duty-inline-form" data-duty-form="add_member" data-team-id="${escape(curTeam.id)}" autocomplete="off">
          ${renderAdminCombo({ listId: 'duty-member-options', values: memberValues, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">指定组员</button>
        </form>`
      : '';

    teamDetail = `<div class="duty-team-body">
      <div class="duty-block">
        <div class="duty-block-head"><h3>组长</h3>${leaderForm}</div>
        ${leaderChips}
      </div>
      <div class="duty-block">
        <div class="duty-block-head">
          <h3>组员 <span class="quantity">${count(curTeam.members.length)}</span></h3>
          <div class="duty-block-tools">
            ${memberForm}
            ${curTeam.members.length > 6 || state.dutyMemberQuery.trim() ? `<label class="search-field">${icon('search')}<input id="duty-member-query" type="search" value="${escape(state.dutyMemberQuery)}" placeholder="搜索组员" autocomplete="off"></label>` : ''}
          </div>
        </div>
        <div id="duty-member-box">${renderDutyMemberChips(curTeam)}</div>
      </div>
    </div>`;
  }

  const renderOfficeCard = (title, items, opAdd, opRemove, listId, buttonText) => {
    const assigned = new Set(items.map(i => i.userId));
    const vals = candidates.filter(c => !assigned.has(c.id)).map(dutyCandidateLabel);
    const chips = items.length
      ? `<div class="duty-chip-wrap">${items.map(i => `<span class="duty-chip">
          <strong>${escape(i.name)}</strong>
          ${data.canManageAll ? `<button type="button" class="duty-chip-remove" data-duty-op="${opRemove}" data-user-id="${i.userId}" aria-label="移除 ${escape(i.name)}">${icon('x', 12)}</button>` : ''}
        </span>`).join('')}</div>`
      : '<p class="duty-empty">未指定</p>';
    const addForm = data.canManageAll
      ? `<form class="duty-inline-form" data-duty-form="${opAdd}" autocomplete="off">
          ${renderAdminCombo({ listId, values: vals, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">${escape(buttonText)}</button>
        </form>`
      : '';
    return `<section class="panel">
      ${panelHeader('person', title, addForm)}
      <div class="duty-office-body">${chips}</div>
    </section>`;
  };

  const officeGrid = data.isLeaderOnly ? '' : `<div class="duty-office-grid">
    ${renderOfficeCard('采购', data.buyers || [], 'add_buyer', 'remove_buyer', 'duty-buyer-options', '指定采购')}
    ${renderOfficeCard('CNC', data.cncManagers || [], 'add_cnc', 'remove_cnc', 'duty-cnc-options', '指定 CNC')}
    ${renderOfficeCard('项管', data.projectManagers || [], 'add_pm', 'remove_pm', 'duty-pm-options', '指定项管')}
  </div>`;

  const unassignedSearch = unassigned.length > 6 || state.dutyUnassignedQuery.trim()
    ? `<label class="search-field">${icon('search')}<span class="sr-only">搜索未分配成员</span><input id="duty-unassigned-query" type="search" value="${escape(state.dutyUnassignedQuery)}" placeholder="搜索未分配成员" autocomplete="off"></label>`
    : '';
  const unassignedPanel = `<section class="panel" aria-labelledby="duty-unassigned-title">
    <div class="panel-heading">
      <h2 id="duty-unassigned-title" tabindex="-1">${icon('people')}未分配职务 <span class="quantity">${count(unassigned.length)}</span></h2>
      ${unassignedSearch}
    </div>
    <div class="duty-office-body" id="duty-unassigned-box">${renderDutyUnassignedChips(data)}</div>
  </section>`;

  page.innerHTML = `<div class="stack">
    <section class="panel">
      ${panelHeader('people', data.isLeaderOnly ? '本组组员' : '组长与组员', createTeamAction)}
      ${teamTabs}
      ${teamDetail}
    </section>
    ${officeGrid}
    ${unassignedPanel}
  </div>`;
}

async function applyDutyMutation(payload, successMsg, triggerControl = null) {
  if (state.saving) return;
  const reqToken = state.request;
  state.saving = true;
  if (triggerControl) triggerControl.disabled = true;
  try {
    const updated = await api('/api/admin/duties', {method: 'POST', body: payload});
    if (state.section !== 'duties') return;
    if (payload.teamId) state.dutyTeamId = payload.teamId;
    if (updated.team?.id) state.dutyTeamId = updated.team.id;
    if (state.request !== reqToken) {
      toast(successMsg);
      await loadSection({refresh: true});
      return;
    }
    state.data = updated;
    renderDuties(updated);
    toast(successMsg);
  } catch (error) {
    if (error.status === 401) {
      handleAccess(error);
    } else if ((error.status === 403 && !/origin/i.test(error.message)) || error.status === 409) {
      toast(errorMessage(error));
      if (state.section === 'duties') await loadSection({refresh: true});
    } else if (!handleAccess(error)) {
      toast(errorMessage(error));
    }
  } finally {
    state.saving = false;
    if (triggerControl?.isConnected) triggerControl.disabled = false;
  }
}

function showAddDutyTeam() {
  openDialog('add-duty-team', null, '新建组别',
    `<label class="field" for="new-team-name">组别名称<input id="new-team-name" name="teamName" type="text" maxlength="100" required autocomplete="off"></label>`,
    '创建', {focus: '#new-team-name'});
}

function syncAssignDutyFields() {
  if (state.dialog?.kind !== 'assign-duty') return;
  const actionEl = $('#assign-duty-action', modalContent) || $('input[name="dutyAction"]', modalContent);
  const teamField = $('#assign-duty-team-field', modalContent);
  const teamSelect = $('#assign-duty-team', modalContent);
  if (!actionEl || !teamField || !teamSelect) return;
  const op = actionEl.value;
  const needsTeam = op === 'add_member' || op === 'add_leader';
  teamField.hidden = !needsTeam;
  teamSelect.disabled = !needsTeam;
  if (!needsTeam) return;
  const teams = (state.data?.teams || []).filter(t => op === 'add_leader' ? t.canManageLeaders : t.canManageMembers);
  const prev = teamSelect.value;
  teamSelect.innerHTML = teams.map(t => `<option value="${escape(t.id)}">${escape(t.name)}</option>`).join('');
  if (teams.some(t => t.id === prev)) teamSelect.value = prev;
  else if (teams.some(t => t.id === state.dutyTeamId)) teamSelect.value = state.dutyTeamId;
  else if (teams[0]) teamSelect.value = teams[0].id;
}

function showAssignUnassignedDuty(userId) {
  if (state.saving || state.section !== 'duties' || !state.data) return;
  const member = (state.data.unassigned || []).find(u => u.userId === userId);
  if (!member) return;
  const teams = state.data.teams || [];
  const memberTeams = teams.filter(t => t.canManageMembers);
  const leaderTeams = teams.filter(t => t.canManageLeaders);
  const actions = [];
  if (memberTeams.length) actions.push(['add_member', '组员']);
  if (leaderTeams.length) actions.push(['add_leader', '组长']);
  if (state.data.canManageAll) {
    actions.push(['add_buyer', '采购']);
    actions.push(['add_cnc', 'CNC']);
    actions.push(['add_pm', '项管']);
  }
  if (!actions.length) return;
  const identity = dutyMemberIdentity(member);
  const intro = actions.length > 1
    ? `<p class="dialog-intro">${escape(identity)}</p>`
    : `<p class="dialog-intro">${escape(identity)} · 将分配为本组组员</p>`;
  const actionControl = actions.length > 1
    ? `<label class="field" for="assign-duty-action">职务类型<select id="assign-duty-action" name="dutyAction">${actions.map(([val, text]) => `<option value="${val}">${escape(text)}</option>`).join('')}</select></label>`
    : `<input type="hidden" name="dutyAction" value="${actions[0][0]}">`;
  const teamControl = memberTeams.length || leaderTeams.length
    ? `<label class="field" for="assign-duty-team" id="assign-duty-team-field">所属组别<select id="assign-duty-team" name="teamId"></select></label>`
    : '';
  openDialog('assign-duty', {id: member.userId, userId: member.userId, name: member.name},
    `分配职务 · ${member.name}`, `${intro}${actionControl}${teamControl}`, '确认分配',
    {focus: actions.length > 1 ? '#assign-duty-action' : '#assign-duty-team'});
  syncAssignDutyFields();
}

function memberDuties(member) {
  return [
    member.clubOffice,
    member.projectManagerDuty && member.clubOffice !== '项管' && '项管',
    member.teamLeadership,
    member.procurementChief && '采购',
    member.cncManager && 'CNC',
    member.cainiaoManager && '菜鸟驿站负责人',
  ].filter(Boolean).join(' · ');
}

function userRow(row) {
  const feishu = row.directoryPending ? '通讯录预建 · 待首次登录' : row.feishuVerified ? '飞书已验证' : '';
  const methods = state.strictFeishu ? feishu || '未绑定飞书' : [row.localLogin && '本地密码', row.githubConnected && 'GitHub', feishu].filter(Boolean).join(' · ');
  return `<tr>${cell('用户', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${escape(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${escape(row.username)}</strong> ${isSelf(row) ? label('你') : ''}${row.name ? `<small class="metadata">${escape(row.name)}</small>` : ''}</div></div>`, 'lead-cell')}
    ${cell('职务', escape(memberDuties(row) || '—'))}${cell('团队权限', accessBadge(row.access))}${cell('登录方式', escape(methods || '—') + (row.directoryRemoved ? '<small class="metadata">已移出通讯录</small>' : ''))}
    ${cell('有效会话 / 令牌', `<span class="nowrap">${count(row.activeSessions)} 会话</span><small class="metadata nowrap">${count(row.tokens)} 令牌</small>`)}
    ${cell('操作', rowAction('user', row.id, '管理', `管理用户 ${row.username}`), 'action-cell')}</tr>`;
}

function lockRow(row) {
  return `<tr>${cell('文件路径', `<div class="item-name">${icon('lock')}<code class="file-path" dir="auto">${escape(row.path)}</code></div>`, 'lead-cell')}
    ${cell('仓库', `<a href="${escape(repoHref(row.repositoryName))}">${escape(row.repositoryName)}</a>`)}
    ${cell('持有人', escape(row.ownerName))}${cell('锁定时间', time(row.lockedAt))}
    ${cell('操作', rowAction('unlock', row.id, '强制解锁', `强制解锁 ${row.path}`, true), 'action-cell')}</tr>`;
}

function renderList(key, data) {
  const list = lists[key];
  const {query, value} = filters[key];
  const options = list.options ? [...list.options].map(([id, text]) => `<option value="${id}"${value === id ? ' selected' : ''}>${escape(text)}</option>`).join('') : '';
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="list-title"><div class="list-toolbar">
      <h2 id="list-title">${icon(list.symbol)}${list.title}<span class="quantity" id="row-count"></span></h2>
      <div class="filter-fields"><label class="search-field">${icon('search')}<span class="sr-only">${list.search}</span><input id="list-query" type="search" value="${escape(query)}" placeholder="${list.search}" autocomplete="off"></label>
      ${list.options ? `<label class="select-field"><span class="sr-only">${list.filter}</span><select id="list-filter"><option value="">全部${list.filter.slice(-2)}</option>${options}</select></label>` : ''}</div></div>
    <div id="list-body"></div>
    ${key === 'repositories' ? `<div class="panel-foot">最近扫描 ${time(data.scannedAt)}</div>` : ''}</section>`;
  updateRows();
}

function updateRows() {
  const key = state.section;
  const list = lists[key];
  const rows = state.data[key];
  const filter = filters[key];
  const query = filter.query.trim().toLowerCase();
  const matches = rows.filter(item => list.matches(item, filter.value) && (!query || list.terms(item).some(term => String(term || '').toLowerCase().includes(query))));
  const num = $('#row-count');
  num.textContent = matches.length === rows.length ? count(rows.length) : `${count(matches.length)} / ${count(rows.length)}`;
  num.setAttribute('aria-label', `显示 ${count(matches.length)} ${list.unit}，共 ${count(rows.length)} ${list.unit}`);
  const body = $('#list-body');
  if (!rows.length) {
    body.innerHTML = statePanel(list.symbol, list.empty, '');
    return;
  }
  if (!matches.length) {
    body.innerHTML = statePanel('search', '没有匹配结果', '', '<button class="button" type="button" data-action="clear-filter">清除筛选</button>');
    return;
  }
  body.innerHTML = `<div class="table-wrap"><table role="table" aria-labelledby="list-title" class="records ${key}"><thead><tr>${list.columns.map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${matches.map(list.row).join('')}</tbody></table></div>`;
}

function bitLearnerRow(row) {
  const status = row.enabled ? label('启用', 'green') : label('已停用', 'red');
  const toggle = row.enabled
    ? rowAction('learner-toggle', row.userId, '停用', `停用学习队员 ${row.username}`, true)
    : rowAction('learner-toggle', row.userId, '启用', `启用学习队员 ${row.username}`);
  const teamBadges = row.teams?.length
    ? `<div class="mcp-badges">${row.teams.map(t => label(t.name, 'blue')).join('')}</div>`
    : '<span class="metadata">未分配车组</span>';
  const meta = [row.name || '', row.studentNo ? `学号 ${row.studentNo}` : ''].filter(Boolean).join(' · ') || '—';
  return `<tr>${cell('账号', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${escape(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${escape(row.username)}</strong><small class="metadata">${escape(meta)}</small></div></div>`, 'lead-cell')}
    ${cell('所属车组', teamBadges)}
    ${cell('备注', escape(row.note || '—'))}
    ${cell('状态', status)}
    ${cell('最近登录', time(row.lastLoginAt))}
    ${cell('操作', `${rowAction('learner-edit', row.userId, '编辑', `编辑学习队员 ${row.username}`)} ${rowAction('learner-password', row.userId, '重置密码', `重置学习队员 ${row.username} 的密码`)} ${toggle}`, 'action-cell')}</tr>`;
}

function filteredBitLearners(rows) {
  const q = state.learnerQuery.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(r => [r.username, r.name, r.studentNo, r.note, ...(r.teams || []).map(t => t.name)].some(v => String(v || '').toLowerCase().includes(q)));
}

function renderBitLearnerRows(rows) {
  const filtered = filteredBitLearners(rows);
  if (!rows.length) {
    return `<tr><td colspan="6"><div class="state-panel"><h2>暂无北理学习队员账号</h2><p>点击右上角「新建学习队员」或「批量配发」创建账号。</p></div></td></tr>`;
  }
  if (!filtered.length) {
    return `<tr><td colspan="6"><div class="state-panel"><h2>没有匹配结果</h2><p>请更换关键词搜索。</p></div></td></tr>`;
  }
  return filtered.map(bitLearnerRow).join('');
}

function renderBitLearners(data) {
  const rows = data.accounts || [];
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="learner-list-title"><div class="list-toolbar">
      <div>
        <h2 id="learner-list-title">${icon('person')}北理学习队员<span class="quantity" id="learner-count">${count(rows.length)}</span></h2>
        <p class="input-hint">北理学习队员使用账号密码从登录页「北理学习队员登录」进入，拥有与正式队员一致的代码仓库/LFS/任务/作业/考试/文档/采购权限（按所属车组自动匹配作业与考试），严格隔离管理后台。</p>
      </div>
      <label class="search-field">${icon('search')}<input id="learner-query" type="search" value="${escape(state.learnerQuery)}" placeholder="搜索账号、姓名、学号或车组" autocomplete="off"></label>
    </div><div class="table-wrap"><table class="records" aria-label="北理学习队员列表"><thead><tr><th>账号</th><th>所属车组</th><th>备注</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead><tbody id="learner-tbody">${renderBitLearnerRows(rows)}</tbody></table></div></section>`;
}

function bitLearnerTeamsCheckboxes(selectedTeams = [], heading = '所属车组 / 学习方向') {
  const chosen = new Set(selectedTeams);
  const teams = state.data?.teams || [];
  if (!teams.length) return '';
  return `<div class="field">${escape(heading)}<span class="optional">（可多选，用于自动匹配对应车组的作业、考试与采购）</span><div class="mcp-team-grid">${teams.map(team => `<label class="mcp-team-chip">
    <input type="checkbox" name="teamIds" value="${escape(team.id)}"${chosen.has(team.id) ? ' checked' : ''}>${escape(team.name)}
  </label>`).join('')}</div></div>`;
}

function bitLearnerPasswordInput(id = 'learner-password') {
  return `<label class="field" for="${id}">密码<input id="${id}" name="password" type="password" minlength="8" maxlength="1024" autocomplete="new-password" required></label>`;
}

function showCreateBitLearner() {
  const password = generatedAgencyPassword().slice(0, 12);
  openDialog('learner-create', null, '新建北理学习队员账号', `<label class="field" for="learner-username">账号名<input id="learner-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{2,47}" placeholder="例如 bit_2026001"></label>
    <label class="field" for="learner-name">姓名 / 显示名称<input id="learner-name" name="name" type="text" maxlength="100" autocomplete="off" placeholder="例如 张三"></label>
    <label class="field" for="learner-student-no">学号<span class="optional">（选填）</span><input id="learner-student-no" name="studentNo" type="text" maxlength="64" autocomplete="off"></label>
    ${bitLearnerTeamsCheckboxes([])}
    <label class="field" for="learner-note">备注<span class="optional">（选填）</span><input id="learner-note" name="note" type="text" maxlength="200" autocomplete="off" placeholder="例如 2026级秋招学习队员"></label>
    ${bitLearnerPasswordInput()}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`, '创建学习队员', {focus: '#learner-username'});
  $('#learner-password').value = password;
}

function showBatchBitLearners() {
  openDialog('learner-batch', null, '批量配发北理学习队员账号', `<p class="dialog-intro">每行一条，用英文逗号、中文逗号或 Tab 分隔：<code>账号,姓名,学号,车组,密码</code>（密码留空将自动生成 12 位强密码；车组可填中文如<code>机械组</code>/<code>电控组</code>，多组用<code>/</code>或<code>、</code>分隔）。</p>
    ${bitLearnerTeamsCheckboxes([], '默认所属车组（当某行未填写车组时使用）')}
    <label class="field" for="learner-batch-text">名单内容<textarea id="learner-batch-text" class="batch-textarea" name="lines" required placeholder="bit_2026001,张三,1120260001,机械组&#10;bit_2026002,李四,1120260002,电控组/算法组,BitPass2026!"></textarea></label>`, '开始批量配发', {focus: '#learner-batch-text'});
}

function parseBatchBitLearnerLines(rawText, defaultTeams) {
  const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const entries = [];
  for (const line of lines) {
    if (/^(账号|username)[,，\t]/i.test(line)) continue;
    const parts = line.split(/[,，\t]/).map(p => p.trim());
    const username = parts[0] || '';
    const name = parts[1] || '';
    const studentNo = parts[2] || '';
    const teamRaw = parts[3] || '';
    const password = parts[4] || '';
    const teamIds = teamRaw ? teamRaw.split(/[\/、|;；]+/).map(s => s.trim()).filter(Boolean) : [...defaultTeams];
    entries.push({ username, name, studentNo, teamIds, ...(password ? { password } : {}) });
  }
  return entries;
}

function showEditBitLearner(account) {
  openDialog('learner-edit', account, `编辑学习队员 ${account.username}`, `<label class="field" for="learner-edit-name">姓名 / 显示名称<input id="learner-edit-name" name="name" type="text" maxlength="100" value="${escape(account.name || '')}"></label>
    <label class="field" for="learner-edit-student-no">学号<input id="learner-edit-student-no" name="studentNo" type="text" maxlength="64" value="${escape(account.studentNo || '')}"></label>
    ${bitLearnerTeamsCheckboxes(account.teamIds || [])}
    <label class="field" for="learner-edit-note">备注<input id="learner-edit-note" name="note" type="text" maxlength="200" value="${escape(account.note || '')}"></label>`, '保存修改', {focus: '#learner-edit-name'});
}

function showBitLearnerPassword(account) {
  openDialog('learner-password', account, `重置 ${account.username} 的密码`, `${bitLearnerPasswordInput('learner-reset-password')}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`, '确认重置密码', {danger: true, focus: '#learner-reset-password'});
  $('#learner-reset-password').value = generatedAgencyPassword().slice(0, 12);
}

function showBitLearnerToggle(account) {
  const action = account.enabled ? '停用' : '启用';
  openDialog('learner-toggle', account, `${action} ${account.username}？`, notice(account.enabled ? '停用后，该学习队员的浏览器会话与 Git 访问令牌将立即失效。' : '启用后，该学习队员可以重新使用账号密码登录。'), `确认${action}`, {danger: account.enabled, focus: '#dialog-cancel'});
}

function showBitLearnerCreated(account, password) {
  const teamsText = account.teams?.length ? account.teams.map(t => t.name).join('、') : '未分配';
  openDialog('learner-created', account, '北理学习队员账号已创建', `${notice('请将下面的账号和初始密码安全地发给学习队员。关闭后页面不会再次显示初始密码。', true)}${detailRows([
    ['账号名', `<code>${escape(account.username)}</code>`], ['姓名', escape(account.name || '—')], ['学号', escape(account.studentNo || '—')], ['所属车组', escape(teamsText)],
  ])}<div class="clone-block"><h3>初始密码</h3><div class="code-line"><code>${escape(password)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制初始密码">${icon('copy')}</button></div></div>`);
}

function showBitLearnerBatchResult(result) {
  const created = result.created || [];
  const errors = result.errors || [];
  const tsv = ['账号\t姓名\t学号\t所属车组\t初始密码', ...created.map(c => [
    c.account.username,
    c.account.name || '',
    c.account.studentNo || '',
    (c.account.teams || []).map(t => t.name).join('/'),
    c.plaintextPassword,
  ].join('\t'))].join('\n');
  const errHtml = errors.length
    ? `<div class="clone-block"><h3>失败条目（${count(errors.length)}）</h3><ul class="batch-result-list">${errors.map(e => `<li class="is-error">第 ${e.index + 1} 行 ${escape(e.username || '(空)')}：${escape(e.error)}</li>`).join('')}</ul></div>`
    : '';
  const okHtml = created.length
    ? `<div class="clone-block"><h3>已创建账号清单（可直接复制到表格，关闭后不再显示明文密码）</h3><div class="code-line"><code class="batch-result-code">${escape(tsv)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制全部账号与初始密码">${icon('copy')}</button></div></div>`
    : '';
  openDialog('learner-batch-result', null, `批量配发完成：成功 ${created.length} 个，失败 ${errors.length} 个`, `${notice('请立即复制保存本次批量生成的初始密码清单，关闭后无法再次查看明文密码。', true)}${okHtml}${errHtml}`);
}

function agencyAccountRow(row) {
  const status = row.enabled ? label('启用', 'green') : label('已停用', 'red');
  const toggle = row.enabled
    ? rowAction('agency-toggle', row.userId, '停用', `停用代理账号 ${row.username}`, true)
    : rowAction('agency-toggle', row.userId, '启用', `启用代理账号 ${row.username}`);
  return `<tr>${cell('账号', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${escape(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${escape(row.username)}</strong><small class="metadata">${escape(row.name || '—')}</small></div></div>`, 'lead-cell')}
    ${cell('公司名称', escape(row.company || '—'))}${cell('状态', status)}${cell('最近登录', time(row.lastLoginAt))}
    ${cell('操作', `${rowAction('agency-password', row.userId, '重置密码', `重置代理账号 ${row.username} 的密码`)} ${toggle}`, 'action-cell')}</tr>`;
}

function renderAgencyAccounts(data) {
  const rows = data.accounts || [];
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="agency-list-title"><div class="list-toolbar">
      <h2 id="agency-list-title">${icon('people')}公司代理账号<span class="quantity">${count(rows.length)}</span></h2>
      <p class="input-hint">代理账号仅能进入采购工作区，停用或重置密码会立即撤销现有会话。</p>
    </div><div class="table-wrap"><table class="records" aria-label="公司代理账号列表"><thead><tr><th>账号</th><th>公司名称</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead><tbody>${rows.length ? rows.map(agencyAccountRow).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>暂无公司代理账号</h2><p>可使用右上角按钮新建。</p></div></td></tr>`}</tbody></table></div></section>`;
}

function generatedAgencyPassword() {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%^&*_-'];
  const chars = [...sets.map(set => set[Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * set.length)])];
  const all = sets.join('');
  while (chars.length < 16) chars.push(all[Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function agencyPasswordInput(id = 'agency-password') {
  return `<label class="field" for="${id}">密码<input id="${id}" name="password" type="password" minlength="10" maxlength="1024" autocomplete="new-password" required></label>`;
}

function showCreateAgency() {
  const password = generatedAgencyPassword();
  openDialog('agency-create', null, '新建代理账号', `<label class="field" for="agency-username">账号名<input id="agency-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{2,47}"></label>
    <label class="field" for="agency-name">显示名称<input id="agency-name" name="name" type="text" maxlength="100" autocomplete="off"></label>
    <label class="field" for="agency-company">公司名称<input id="agency-company" name="company" type="text" maxlength="200" autocomplete="organization"></label>
    ${agencyPasswordInput()}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`, '创建代理账号', {focus: '#agency-username'});
  $('#agency-password').value = password;
}

function showAgencyPassword(account) {
  openDialog('agency-password', account, `重置 ${account.username} 的密码`, `${agencyPasswordInput('agency-reset-password')}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`, '确认重置密码', {danger: true, focus: '#agency-reset-password'});
  $('#agency-reset-password').value = generatedAgencyPassword();
}

function showAgencyToggle(account) {
  const action = account.enabled ? '停用' : '启用';
  openDialog('agency-toggle', account, `${action} ${account.username}？`, notice(account.enabled ? '停用后，该账号已有的浏览器会话会立即失效。' : '启用后，该账号可以重新使用已配发的密码登录采购工作区。'), `确认${action}`, {danger: account.enabled, focus: '#dialog-cancel'});
}

function showAgencyCreated(account, password) {
  openDialog('agency-created', account, '代理账号已创建', `${notice('请将下面的账号和初始密码安全地配发给代理方。关闭后页面不会再次显示初始密码。', true)}${detailRows([
    ['账号名', `<code>${escape(account.username)}</code>`], ['显示名称', escape(account.name || '—')], ['公司名称', escape(account.company || '—')],
  ])}<div class="clone-block"><h3>初始密码</h3><div class="code-line"><code>${escape(password)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制初始密码">${icon('copy')}</button></div></div>`);
}

function procurementMcpData() {
  return state.data?.procurementMcp || state.data || {};
}

function workspaceMcpData() {
  return state.data?.workspaceMcp || {};
}

function mcpScopeLabel(id) {
  const found = (procurementMcpData().scopes || []).find(s => s.id === id);
  return found ? found.label : id;
}

function mcpTeamLabel(id) {
  const found = (procurementMcpData().teams || []).find(t => t.id === id);
  return found ? found.name : id;
}

function userMcpScopeSummary(scopes = [], allScopes = []) {
  const hasSerialTx = scopes.includes('serial:write');
  const scopeMap = new Map(allScopes.map(s => [s.id, s]));
  const groups = [...new Set(scopes.map(id => scopeMap.get(id)?.group || id.split(':')[0]))];
  const groupBadges = groups.slice(0, 5).map(g => label(g)).join('') + (groups.length > 5 ? label(`+${groups.length - 5}`) : '');
  const serialBadge = scopes.some(s => s.startsWith('serial:'))
    ? (hasSerialTx ? label('已允许串口发送', 'amber') : label('串口只读', 'blue'))
    : '';
  return `<div class="mcp-badges">${label(`共 ${scopes.length} 项权限`, 'purple')}${serialBadge}${groupBadges}</div>`;
}

function userMcpAccountTone(kind) {
  if (kind === 'admin') return 'purple';
  if (kind === 'agency' || kind === 'bit-learner') return 'blue';
  if (kind === 'inactive') return 'red';
  return '';
}

function userMcpTokenRow(row, allScopes) {
  const status = !row.enabled
    ? label('已停用', 'red')
    : row.expired
      ? label('已过期', 'red')
      : !row.accountActive
        ? label('绑定账号不可用', 'red')
        : label('生效中', 'green');
  const boundTag = label(row.accountLabel || '团队成员', userMcpAccountTone(row.accountKind));
  const toggle = row.enabled
    ? rowAction('user-mcp-toggle', row.id, '停用', `停用全功能 MCP 令牌 ${row.name}`, true)
    : rowAction('user-mcp-toggle', row.id, '启用', `启用全功能 MCP 令牌 ${row.name}`);
  return `<tr>${cell('令牌', `<div class="item-name"><div><strong>${escape(row.name)}</strong><small class="metadata"><code>${escape(row.tokenPrefix)}</code>${row.expiresAt ? ` · 到期 ${time(row.expiresAt)}` : ' · 长期有效'}</small></div></div>`, 'lead-cell')}
    ${cell('绑定成员', `<div><strong>${escape(row.userDisplayName)}</strong> <small class="metadata">@${escape(row.username)}</small><div>${boundTag}</div></div>`)}
    ${cell('授权业务范围', userMcpScopeSummary(row.scopes || [], allScopes))}
    ${cell('状态 / 最近调用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ' · ' + escape(row.lastUsedIp) : ''}` : '尚未调用'}</small>`)}
    ${cell('操作', `${rowAction('user-mcp-edit', row.id, '权限', `编辑全功能 MCP 令牌 ${row.name}`)} ${toggle} ${rowAction('user-mcp-delete', row.id, '吊销', `吊销全功能 MCP 令牌 ${row.name}`, true)}`, 'action-cell')}</tr>`;
}

function procurementMcpTokenRow(row) {
  const status = !row.enabled ? label('已停用', 'red') : row.expired ? label('已过期', 'red') : (row.isAgency && !row.agencyEnabled ? label('绑定代理已停用', 'red') : label('有效', 'green'));
  const boundTag = row.isAgency ? label(`公司代理${row.company ? ' · ' + row.company : ''}`, 'blue') : label('团队成员');
  const scopeBadges = `<div class="mcp-badges">${(row.scopes || []).map(id => label(mcpScopeLabel(id))).join('')}</div>`;
  const teamText = row.teamIds?.length ? row.teamIds.map(mcpTeamLabel).join('、') : '按账号原范围';
  const toggle = row.enabled
    ? rowAction('mcp-toggle', row.id, '停用', `停用专项采购令牌 ${row.name}`, true)
    : rowAction('mcp-toggle', row.id, '启用', `启用专项采购令牌 ${row.name}`);
  return `<tr>${cell('令牌', `<div class="item-name"><div><strong>${escape(row.name)}</strong><small class="metadata"><code>${escape(row.tokenPrefix)}</code>${row.expiresAt ? ` · 到期 ${time(row.expiresAt)}` : ' · 长期有效'}</small></div></div>`, 'lead-cell')}
    ${cell('绑定账号', `<div><strong>${escape(row.userDisplayName)}</strong> <small class="metadata">@${escape(row.username)}</small><div>${boundTag}</div></div>`)}
    ${cell('授权范围', `${scopeBadges}<small class="metadata">车组：${escape(teamText)}</small>`)}
    ${cell('状态 / 最近使用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ' · ' + escape(row.lastUsedIp) : ''}` : '未使用'}</small>`)}
    ${cell('操作', `${rowAction('mcp-edit', row.id, '权限', `编辑专项采购令牌 ${row.name}`)} ${toggle} ${rowAction('mcp-delete', row.id, '吊销', `吊销专项采购令牌 ${row.name}`, true)}`, 'action-cell')}</tr>`;
}

function renderMcpTokensPage(data) {
  const ws = data.workspaceMcp || {};
  const wsRows = ws.tokens || [];
  const wsAudit = ws.recentAudit || [];
  const wsScopes = ws.scopes || [];
  const wsEndpoint = ws.endpointUrl || `${location.origin}/mcp`;

  const proc = data.procurementMcp || {};
  const procRows = proc.tokens || [];
  const procAudit = proc.recentAudit || [];
  const procEndpoint = proc.endpointUrl || `${location.origin}/mcp/procurement`;

  page.innerHTML = `<div class="stack">
    <div class="mcp-self-banner">
      <div>
        <strong>全员自助入口已开启：主站「设置 → AI / MCP 接入」（<code>/#/settings/mcp</code>）</strong>
        <p>所有已注册成员均可自己在个人设置中签发全功能 MCP 令牌并一键复制 Cursor / Claude / Antigravity / Codex 配置；超管也可在下方统一查看、代签发或紧急吊销全站令牌。</p>
      </div>
      <a class="button" href="/#/settings/mcp">打开个人 AI / MCP 接入设置${icon('arrow-right')}</a>
    </div>

    <section class="panel list-panel" aria-labelledby="ws-mcp-list-title">
      <div class="list-toolbar">
        <div>
          <h2 id="ws-mcp-list-title">${icon('server')}全站全功能工作区 MCP 令牌<span class="quantity">${count(wsRows.length)}</span></h2>
          <p class="input-hint">全功能个人隔离令牌（<code>gpu_mcp_</code>）：覆盖发任务、发消息/群聊/接龙、发采购、发考试、发作业、Issue、协作文档、业务仓库、个人文件区与读/发串口。严格受「绑定成员实时职务权限 ∩ 令牌勾选 Scopes」约束，<strong>物理隔离改网站 UI/源码、站点管理后台与远程烧录</strong>。</p>
          <div class="code-line"><code>${escape(wsEndpoint)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制全功能 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="全站全功能 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定成员</th><th>授权业务范围</th><th>状态 / 最近调用</th><th>操作</th></tr></thead><tbody>${wsRows.length ? wsRows.map(r => userMcpTokenRow(r, wsScopes)).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>暂无全功能工作区 MCP 令牌</h2><p>成员可在主站「设置 → AI / MCP 接入」自助生成，或点击右上角「签发全功能 MCP 令牌」代为签发。</p></div></td></tr>`}</tbody></table></div>
    </section>

    <section class="panel list-panel" aria-labelledby="ws-mcp-audit-title">
      <div class="list-toolbar"><h2 id="ws-mcp-audit-title">${icon('shield')}全功能 MCP 最近调用审计<span class="quantity">${count(wsAudit.length)}</span></h2></div>
      <div class="table-wrap"><table class="records" aria-label="全功能 MCP 调用审计"><thead><tr><th>时间</th><th>令牌</th><th>绑定成员</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${wsAudit.length ? wsAudit.map(item => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${escape(item.tokenName)}</strong> <small class="metadata"><code>${escape(item.tokenPrefix)}</code></small>`)}
        ${cell('绑定成员', `${escape(item.userDisplayName)}${item.username ? ` <small class="metadata">@${escape(item.username)}</small>` : ''}`)}
        ${cell('方法 / 工具', `<code>${escape(item.toolName || item.method)}</code><small class="metadata">${escape(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '权限拦截' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${escape(item.ip || '—')}</code>`)}
      </tr>`).join('') : `<tr><td colspan="6"><div class="state-panel"><p>尚无全功能 MCP 调用记录。</p></div></td></tr>`}</tbody></table></div>
    </section>

    <details class="panel list-panel mcp-legacy-details"${procRows.length ? ' open' : ''}>
      <summary><span>${icon('server')}历史兼容：专项采购 MCP 令牌（<code>gpp_mcp_</code> · 仅限限定车组白名单采购场景）<span class="quantity">${count(procRows.length)}</span></span><span class="subtle">展开 / 收起</span></summary>
      <div class="list-toolbar">
        <div>
          <p class="input-hint">旧版专项采购端点 <code>${escape(procEndpoint)}</code>：仅供需要额外叠加「车组白名单」限制的外部采购脚本兼容使用；日常全员（含公司代理）推荐直接使用上方全功能 MCP 令牌。</p>
          <div class="code-line"><code>${escape(procEndpoint)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制专项采购 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="专项采购 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定账号</th><th>授权范围</th><th>状态 / 最近使用</th><th>操作</th></tr></thead><tbody>${procRows.length ? procRows.map(procurementMcpTokenRow).join('') : `<tr><td colspan="5"><div class="state-panel"><p>当前无旧版专项采购 MCP 令牌。</p></div></td></tr>`}</tbody></table></div>
      ${procAudit.length ? `<div class="table-wrap"><table class="records" aria-label="专项采购 MCP 审计"><thead><tr><th>时间</th><th>令牌</th><th>绑定账号</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${procAudit.map(item => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${escape(item.tokenName)}</strong> <small class="metadata"><code>${escape(item.tokenPrefix)}</code></small>`)}
        ${cell('绑定账号', escape(item.userDisplayName || `账号 ${item.userId}`))}
        ${cell('方法 / 工具', `<code>${escape(item.toolName || item.method)}</code><small class="metadata">${escape(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '已拒绝' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${escape(item.ip || '—')}</code>`)}
      </tr>`).join('')}</tbody></table></div>` : ''}
    </details>
  </div>`;
}

function userMcpScopesCheckboxes(selectedScopes = null, allowedScopeIds = null) {
  const allScopes = workspaceMcpData().scopes || [];
  const allowedSet = allowedScopeIds ? new Set(allowedScopeIds) : null;
  const visibleScopes = allowedSet ? allScopes.filter(s => allowedSet.has(s.id)) : allScopes;
  const chosen = selectedScopes
    ? new Set(selectedScopes)
    : new Set(visibleScopes.filter(s => s.defaultOn).map(s => s.id));
  const groups = [];
  const byGroup = new Map();
  for (const sc of visibleScopes) {
    const g = sc.group || '业务权限';
    if (!byGroup.has(g)) { const arr = []; byGroup.set(g, arr); groups.push([g, arr]); }
    byGroup.get(g).push(sc);
  }
  return `<div class="field" id="user-mcp-scopes-box"><div>授权业务范围（串口发送默认关闭）</div>
    <div class="mcp-preset-bar">
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="recommended">推荐默认（串口只读）</button>
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="readonly">仅只读</button>
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="all">全选</button>
    </div>
    ${groups.map(([groupTitle, list]) => `<div class="mcp-scope-group-title">${escape(groupTitle)}</div><div class="mcp-check-grid">${list.map(scope => `<label class="mcp-check-item">
      <input type="checkbox" name="scopes" value="${escape(scope.id)}" data-default-on="${scope.defaultOn ? '1' : '0'}" data-readonly="${scope.id.endsWith(':read') ? '1' : '0'}"${chosen.has(scope.id) ? ' checked' : ''}>
      <span><strong>${escape(scope.label)}</strong> <code>${escape(scope.id)}</code><small>${escape(scope.description)}</small></span>
    </label>`).join('')}</div>`).join('')}
  </div>`;
}

function syncAdminUserMcpScopesForSelectedUser() {
  const selectEl = $('#user-mcp-bind-user', modalContent);
  const boxEl = $('#user-mcp-scopes-box', modalContent);
  if (!selectEl || !boxEl) return;
  const users = workspaceMcpData().users || [];
  const chosenUser = users.find(u => String(u.id) === String(selectEl.value));
  const temp = document.createElement('div');
  temp.innerHTML = userMcpScopesCheckboxes(chosenUser?.defaultScopeIds || null, chosenUser?.allowedScopeIds || null);
  if (temp.firstElementChild) boxEl.replaceWith(temp.firstElementChild);
}

function applyAdminUserMcpPreset(preset) {
  for (const input of modalContent.querySelectorAll('#user-mcp-scopes-box input[name="scopes"]')) {
    if (preset === 'all') input.checked = true;
    else if (preset === 'readonly') input.checked = input.dataset.readonly === '1';
    else input.checked = input.dataset.defaultOn === '1';
  }
}

function showCreateUserMcpToken() {
  const users = workspaceMcpData().users || [];
  const firstUser = users[0] || null;
  const options = users.map(u => `<option value="${u.id}">${escape(u.name)} (@${escape(u.username)}) [${escape(u.accountLabel)}]</option>`).join('');
  openDialog('user-mcp-create', null, '签发全功能工作区 MCP 令牌', `<label class="field" for="user-mcp-name">令牌名称<input id="user-mcp-name" name="name" type="text" required maxlength="100" placeholder="例如：Cursor / Claude / Antigravity 助手"></label>
    <label class="field" for="user-mcp-bind-user">绑定账号<select id="user-mcp-bind-user" name="userId" required>${options}</select><span class="input-hint">实际权限取「勾选 Scopes ∩ 绑定成员实时网页职务权限」交集；物理隔离改网站代码、管理后台与远程固件烧录。</span></label>
    ${userMcpScopesCheckboxes(firstUser?.defaultScopeIds || null, firstUser?.allowedScopeIds || null)}
    <label class="field" for="user-mcp-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="user-mcp-days" name="expiresInDays" type="number" min="1" max="3650" value="90"></label>`, '签发全功能令牌', {focus: '#user-mcp-name'});
}

function showEditUserMcpToken(row) {
  const users = workspaceMcpData().users || [];
  const targetUser = users.find(u => String(u.id) === String(row.userId));
  openDialog('user-mcp-edit', row, `编辑全功能 MCP 令牌：${row.name}`, `<p class="dialog-intro">绑定成员：<strong>${escape(row.userDisplayName)}</strong> (@${escape(row.username)})</p>
    <label class="field" for="user-mcp-edit-name">令牌名称<input id="user-mcp-edit-name" name="name" type="text" required maxlength="100" value="${escape(row.name)}"></label>
    ${userMcpScopesCheckboxes(row.scopes || [], targetUser?.allowedScopeIds || null)}`, '保存权限', {focus: '#user-mcp-edit-name'});
}

function showToggleUserMcpToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog('user-mcp-toggle', row, `${action}全功能 MCP 令牌「${row.name}」？`, notice(row.enabled ? '停用后使用该令牌的所有 AI 客户端调用 /mcp 将立即返回 401。' : '启用后该令牌将恢复在绑定成员权限交集内调用 /mcp。'), `确认${action}`, {danger: row.enabled, focus: '#dialog-cancel'});
}

function showDeleteUserMcpToken(row) {
  openDialog('user-mcp-delete', row, `吊销并删除全功能 MCP 令牌「${row.name}」？`, notice('吊销后不可恢复，对应成员的 AI 客户端将立即断开。', true), '确认吊销', {danger: true, focus: '#dialog-cancel'});
}

function showUserMcpTokenCreated(result) {
  const record = result.tokenRecord;
  const endpoint = result.mcpUrl || `${location.origin}/mcp`;
  const configSnippet = JSON.stringify({
    mcpServers: {
      gitpolar: {
        url: endpoint,
        headers: { Authorization: `Bearer ${result.plaintextToken}` },
      },
    },
  }, null, 2);
  openDialog('user-mcp-created', record, '全功能工作区 MCP 令牌已签发', `${notice('明文令牌仅显示这一次，请立即复制保存；关闭后无法再次查看明文。', true)}
    ${detailRows([['令牌名称', escape(record.name)], ['绑定成员', `${escape(record.userDisplayName)} (@${escape(record.username)})`], ['已授权范围数', `${count((record.scopes || []).length)} 项`]])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${escape(result.plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>MCP 客户端配置（Cursor / Antigravity / Claude Desktop 通用）</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${escape(configSnippet)}</pre></div>`);
}

function mcpScopesCheckboxes(selectedScopes = ['procurement:read']) {
  const chosen = new Set(selectedScopes);
  return `<div class="field">授权范围（最小权限原则）<div class="mcp-check-grid">${(procurementMcpData().scopes || []).map(scope => `<label class="mcp-check-item">
    <input type="checkbox" name="scopes" value="${escape(scope.id)}"${chosen.has(scope.id) ? ' checked' : ''}>
    <span><strong>${escape(scope.label)}</strong> <code>${escape(scope.id)}</code><small>${escape(scope.description)}</small></span>
  </label>`).join('')}</div></div>`;
}

function mcpTeamsCheckboxes(selectedTeams = []) {
  const chosen = new Set(selectedTeams);
  const teams = procurementMcpData().teams || [];
  if (!teams.length) return '';
  return `<div class="field">限定车组白名单<span class="optional">（留空表示按绑定账号原有范围）</span><div class="mcp-team-grid">${teams.map(team => `<label class="mcp-team-chip">
    <input type="checkbox" name="teamIds" value="${escape(team.id)}"${chosen.has(team.id) ? ' checked' : ''}>${escape(team.name)}
  </label>`).join('')}</div></div>`;
}

function showCreateMcpToken() {
  const users = procurementMcpData().users || [];
  const options = users.map(u => `<option value="${u.id}">${escape(u.name)} (@${escape(u.username)})${u.isAgency ? ` [公司代理${u.company ? '·' + u.company : ''}${u.enabled ? '' : '·已停用'}]` : ' [团队成员]'}</option>`).join('');
  openDialog('mcp-create', null, '新建专项采购 MCP 令牌（兼容）', `<label class="field" for="mcp-name">令牌名称<input id="mcp-name" name="name" type="text" required maxlength="100" placeholder="例如：外部限定车组采购脚本"></label>
    <label class="field" for="mcp-user">绑定账号<select id="mcp-user" name="userId" required>${options}</select><span class="input-hint">专项采购令牌（<code>gpp_mcp_</code>）仅用于需要强制限定「车组白名单」的采购场景；全功能助手请改用「签发全功能 MCP 令牌」。</span></label>
    ${mcpScopesCheckboxes(['procurement:read'])}
    ${mcpTeamsCheckboxes([])}
    <label class="field" for="mcp-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="mcp-days" name="expiresInDays" type="number" min="1" max="3650" placeholder="例如 90"></label>`, '签发专项令牌', {focus: '#mcp-name'});
}

function showEditMcpToken(row) {
  openDialog('mcp-edit', row, `编辑 MCP 令牌：${row.name}`, `<label class="field" for="mcp-edit-name">令牌名称<input id="mcp-edit-name" name="name" type="text" required maxlength="100" value="${escape(row.name)}"></label>
    ${mcpScopesCheckboxes(row.scopes || [])}
    ${mcpTeamsCheckboxes(row.teamIds || [])}`, '保存权限', {focus: '#mcp-edit-name'});
}

function showToggleMcpToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog('mcp-toggle', row, `${action} MCP 令牌「${row.name}」？`, notice(row.enabled ? '停用后使用该令牌的所有 MCP 请求会立即返回 401。' : '启用后该令牌将恢复在授权范围内调用采购 MCP。'), `确认${action}`, {danger: row.enabled, focus: '#dialog-cancel'});
}

function showDeleteMcpToken(row) {
  openDialog('mcp-delete', row, `吊销并删除 MCP 令牌「${row.name}」？`, notice('吊销后不可恢复，现有客户端将立即失效。', true), '确认吊销', {danger: true, focus: '#dialog-cancel'});
}

function showMcpTokenCreated(result) {
  const record = result.tokenRecord;
  const endpoint = result.mcpUrl || `${location.origin}/mcp/procurement`;
  const configSnippet = JSON.stringify({
    mcpServers: {
      'gitpolar-procurement': {
        url: endpoint,
        headers: { Authorization: `Bearer ${result.plaintextToken}` },
      },
    },
  }, null, 2);
  openDialog('mcp-created', record, '采购 MCP 令牌已签发', `${notice('明文令牌仅显示这一次，请妥善保存；关闭后无法再次查看。', true)}
    ${detailRows([['令牌名称', escape(record.name)], ['绑定账号', `${escape(record.userDisplayName)} (@${escape(record.username)})`], ['授权范围', escape((record.scopes || []).join(', '))]])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${escape(result.plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>MCP 客户端配置示例</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${escape(configSnippet)}</pre></div>`);
}

// ---------------------------------------------------------------------------
// Admin-Only App Unsynced Features & Cross-Developer AI MCP (/mcp/dev-sync)
// ---------------------------------------------------------------------------
const appSyncPriorityMeta = {
  high: ['高优先级', 'red'],
  medium: ['普通', 'blue'],
  low: ['低优先级', ''],
};

function appSyncStatusBadge(status) {
  if (status === 'pending_app') return label('未同步至 App', 'amber');
  if (status === 'in_progress') return label('App 同步开发中', 'blue');
  if (status === 'synced') return label('已同步至 App', 'green');
  return label(status || '未知');
}

function appSyncPriorityBadge(priority) {
  const [text, tone] = appSyncPriorityMeta[priority] || [priority || '普通', ''];
  return label(text, tone);
}

function appSyncScopeLabel(scopeId) {
  const found = (state.data?.mcp?.scopes || []).find(s => s.id === scopeId);
  return found ? found.label : scopeId;
}

function buildAppSyncAiPrompt(feature) {
  const lines = [
    `请同步实现 Gitpolar 待同步 App 功能 #${feature.id}：「${feature.title}」（模块：${feature.moduleLabel}）`,
    `1. 背景说明：${feature.summary || '见契约说明'}`,
    feature.apiContract ? `2. 后端 API 契约：\n${feature.apiContract}` : '',
    feature.webFiles?.length ? `3. 参考前后端文件：${feature.webFiles.join('、')}` : '',
    feature.appSyncChecklist?.length ? `4. App 适配清单：\n${feature.appSyncChecklist.map((item, i) => `   ${i + 1}) ${item}`).join('\n')}` : '',
    '5. 开始修改前若已接入 gitpolar-dev-sync MCP 请先调用 dev_sync_claim_feature 认领，验证通过后调用 dev_sync_complete_feature 并同步更新 config/app-sync-backlog.json。',
  ].filter(Boolean);
  return lines.join('\n');
}

function appSyncFeatureRow(feature) {
  const sourceLabel = feature.inRepoBacklog
    ? label('Git 契约清单', 'purple')
    : feature.source === 'mcp'
      ? label('AI MCP 登记', 'blue')
      : label('后台登记');
  const progressMeta = feature.status === 'synced'
    ? `已同步${feature.syncedAppVersion ? ` v${escape(feature.syncedAppVersion)}` : ''}${feature.syncedBy ? ` · ${escape(feature.syncedBy)}` : ''}${feature.syncedAt ? ` · ${time(feature.syncedAt)}` : ''}`
    : feature.status === 'in_progress'
      ? `认领开发：<strong>${escape(feature.claimedBy || '进行中')}</strong>${feature.claimedAt ? ` · ${time(feature.claimedAt)}` : ''}`
      : `登记：${escape(feature.addedBy || 'repo')} · 更新于 ${time(feature.updatedAt)}`;
  const quickToggle = feature.status === 'synced'
    ? rowAction('app-sync-reopen', feature.id, '重开待同步', `将 ${feature.title} 重新标记为未同步`)
    : rowAction('app-sync-complete', feature.id, '标记已同步', `将 ${feature.title} 标记为已同步至 App`);
  const delBtn = !feature.inRepoBacklog
    ? ' ' + rowAction('app-sync-delete', feature.id, '删除', `删除待同步记录 ${feature.title}`, true)
    : '';
  return `<tr>
    ${cell('未同步功能', `<div class="item-name"><div><strong>${escape(feature.title)}</strong> <small class="metadata"><code>${escape(feature.id)}</code></small><p class="appsync-summary">${escape(feature.summary || '')}</p>${feature.webFiles?.length ? `<small class="metadata">参考源码：${feature.webFiles.map(f => `<code>${escape(f)}</code>`).join(' ')}</small>` : ''}</div></div>`, 'lead-cell')}
    ${cell('模块 / 来源', `<div class="mcp-badges">${label(feature.moduleLabel || feature.module, 'blue')} ${appSyncPriorityBadge(feature.priority)} ${sourceLabel}</div>${feature.targetAppVersion ? `<small class="metadata">目标 App：<code>v${escape(feature.targetAppVersion)}</code></small>` : ''}`)}
    ${cell('同步状态', `${appSyncStatusBadge(feature.status)}<small class="metadata">${progressMeta}</small>${feature.syncNote ? `<small class="metadata">备注：${escape(feature.syncNote)}</small>` : ''}`)}
    ${cell('操作', `${rowAction('app-sync-detail', feature.id, '契约与 AI 指令', `查看 ${feature.title} 的 API 契约与 AI 指令`)} ${rowAction('app-sync-edit', feature.id, '编辑', `编辑 ${feature.title}`)} ${quickToggle}${delBtn}`, 'action-cell')}
  </tr>`;
}

function appSyncTokenRow(row) {
  const status = !row.enabled ? label('已停用', 'red') : row.expired ? label('已过期', 'red') : label('有效', 'green');
  const scopeBadges = `<div class="mcp-badges">${(row.scopes || []).map(id => label(appSyncScopeLabel(id))).join('')}</div>`;
  const toggle = row.enabled
    ? rowAction('app-sync-token-toggle', row.id, '停用', `停用研发同步令牌 ${row.name}`, true)
    : rowAction('app-sync-token-toggle', row.id, '启用', `启用研发同步令牌 ${row.name}`);
  return `<tr>
    ${cell('令牌', `<div class="item-name"><div><strong>${escape(row.name)}</strong><small class="metadata"><code>${escape(row.tokenPrefix)}</code>${row.expiresAt ? ` · 到期 ${time(row.expiresAt)}` : ' · 长期有效'}</small></div></div>`, 'lead-cell')}
    ${cell('绑定开发者', `<div><strong>${escape(row.userDisplayName)}</strong> <small class="metadata">@${escape(row.username)}</small></div>`)}
    ${cell('授权范围', scopeBadges)}
    ${cell('状态 / 最近使用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ' · ' + escape(row.lastUsedIp) : ''}` : '未使用'}</small>`)}
    ${cell('操作', `${toggle} ${rowAction('app-sync-token-delete', row.id, '吊销', `吊销研发同步令牌 ${row.name}`, true)}`, 'action-cell')}
  </tr>`;
}

function renderAppSync(data) {
  const summary = data.summary || {};
  const allFeatures = data.features || [];
  const filterMode = state.appSyncStatusFilter || 'unsynced';
  const filtered = allFeatures.filter(item => {
    if (filterMode === 'unsynced') return item.status !== 'synced';
    if (filterMode === 'synced') return item.status === 'synced';
    return true;
  });
  const mcp = data.mcp || {};
  const tokens = mcp.tokens || [];
  const audit = mcp.recentAudit || [];
  const endpointUrl = mcp.endpointUrl || `${location.origin}/mcp/dev-sync`;
  const metrics = [
    {symbol: 'warning', name: '未同步至 App', value: summary.pendingCount ?? 0, note: '等待开发者 AI 认领同步'},
    {symbol: 'terminal', name: 'App 同步开发中', value: summary.inProgressCount ?? 0, note: '已由开发者 AI 认领锁定'},
    {symbol: 'check-circle', name: '已同步至 App', value: summary.syncedCount ?? 0, note: summary.currentAndroidVersion ? `当前线上 APK：v${summary.currentAndroidVersion}` : '尚无 APK 版本信息'},
  ];

  page.innerHTML = `<div class="stack">
    <div class="metrics">${metrics.map(metric).join('')}</div>
    <section class="panel list-panel" aria-labelledby="appsync-list-title">
      <div class="list-toolbar">
        <div>
          <h2 id="appsync-list-title">${icon('terminal')}网页端已上线 · App 待同步功能清单<span class="quantity">${count(filtered.length)}</span></h2>
          <p class="input-hint">本页面<strong>仅对站点管理员可见</strong>。清单由仓库 <code>config/app-sync-backlog.json</code> 与线上研发同步 MCP（<code>/mcp/dev-sync</code>）自动汇聚，脱离任何个人电脑本机 <code>.md</code>。</p>
        </div>
        <div class="appsync-filter-tabs" role="tablist" aria-label="按同步状态筛选">
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="unsynced" aria-selected="${String(filterMode === 'unsynced')}">未同步 / 开发中 <span class="quantity">${count(summary.unsyncedCount ?? 0)}</span></button>
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="all" aria-selected="${String(filterMode === 'all')}">全部 <span class="quantity">${count(summary.totalCount ?? allFeatures.length)}</span></button>
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="synced" aria-selected="${String(filterMode === 'synced')}">已同步 <span class="quantity">${count(summary.syncedCount ?? 0)}</span></button>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="App 待同步功能列表"><thead><tr><th>未同步功能</th><th>模块 / 来源</th><th>同步状态</th><th>操作</th></tr></thead><tbody>${filtered.length ? filtered.map(appSyncFeatureRow).join('') : `<tr><td colspan="4"><div class="state-panel"><h2>${filterMode === 'unsynced' ? '当前没有未同步至 App 的功能' : '暂无记录'}</h2><p>${filterMode === 'unsynced' ? '所有网页端功能均已与 App 同步。' : '点击右上角「登记未同步功能」可手动补充待同步项。'}</p></div></td></tr>`}</tbody></table></div>
    </section>

    <section class="panel list-panel" aria-labelledby="appsync-mcp-title">
      <div class="list-toolbar">
        <div>
          <h2 id="appsync-mcp-title">${icon('server')}跨开发者 AI 远程协同端点（<code>/mcp/dev-sync</code>）<span class="quantity">${count(tokens.length)}</span></h2>
          <p class="input-hint">配合仓库根目录已提交的 <code>AGENTS.md</code> / <code>CLAUDE.md</code> / <code>.cursor/rules/app-sync.mdc</code>：为团队每位开发者的 AI 客户端（Codex / Claude Code / Cursor / Antigravity）签发一枚专用令牌（<code>gpd_mcp_</code>）后，任何开发者的 AI 都会自动查询未同步项、认领防撞车并按 API 契约主动补齐 App 功能。</p>
          <div class="code-line"><code>${escape(endpointUrl)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制研发同步 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="研发同步 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定开发者</th><th>授权范围</th><th>状态 / 最近使用</th><th>操作</th></tr></thead><tbody>${tokens.length ? tokens.map(appSyncTokenRow).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>尚未签发研发同步 MCP 令牌</h2><p>点击右上角「签发研发 MCP 令牌」即可为不同开发者的 AI 生成专属接入配置；未配置令牌的开发者 AI 也会通过仓库内 <code>AGENTS.md</code> 自动读取 <code>config/app-sync-backlog.json</code>。</p></div></td></tr>`}</tbody></table></div>
    </section>

    ${audit.length ? `<section class="panel list-panel" aria-labelledby="appsync-audit-title">
      <div class="list-toolbar"><h2 id="appsync-audit-title">${icon('shield')}最近 AI 协同调用记录<span class="quantity">${count(audit.length)}</span></h2></div>
      <div class="table-wrap"><table class="records" aria-label="研发同步 MCP 调用审计"><thead><tr><th>时间</th><th>令牌</th><th>开发者</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${audit.map(item => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${escape(item.tokenName)}</strong> <small class="metadata"><code>${escape(item.tokenPrefix)}</code></small>`)}
        ${cell('开发者', escape(item.userDisplayName || `账号 ${item.userId}`))}
        ${cell('方法 / 工具', `<code>${escape(item.toolName || item.method)}</code><small class="metadata">${escape(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '已拒绝' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${escape(item.ip || '—')}</code>`)}
      </tr>`).join('')}</tbody></table></div>
    </section>` : ''}
  </div>`;
}

function showAppSyncFeatureDetail(feature) {
  const promptText = buildAppSyncAiPrompt(feature);
  const checklistHtml = feature.appSyncChecklist?.length
    ? `<ul class="appsync-checklist">${feature.appSyncChecklist.map(item => `<li>${escape(item)}</li>`).join('')}</ul>`
    : '<span class="subtle">未填写具体检查项</span>';
  const filesHtml = feature.webFiles?.length
    ? feature.webFiles.map(f => `<code>${escape(f)}</code>`).join(' ')
    : '—';
  openDialog('app-sync-view', feature, `${feature.title} (#${feature.id})`, `
    ${detailRows([
      ['同步状态', appSyncStatusBadge(feature.status)],
      ['模块 / 优先级', `${label(feature.moduleLabel || feature.module, 'blue')} ${appSyncPriorityBadge(feature.priority)}`],
      ['目标 / 已同步版本', `目标 <code>${escape(feature.targetAppVersion ? 'v' + feature.targetAppVersion : '待定')}</code> · 已同步 <code>${escape(feature.syncedAppVersion ? 'v' + feature.syncedAppVersion : '尚未同步')}</code>`],
      ['参考网页端与后端源码', filesHtml],
      ['App 端同步检查项', checklistHtml],
    ])}
    ${feature.apiContract ? `<div class="clone-block"><h3>后端 API 与字段契约</h3><pre class="mcp-code-pre">${escape(feature.apiContract)}</pre></div>` : ''}
    <div class="clone-block"><h3>一键复制给任意开发者 AI 的执行指令</h3><div class="code-line"><code class="appsync-prompt-code">${escape(promptText)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制 AI 同步指令">${icon('copy')}</button></div></div>
  `);
}

function appSyncFeatureFormFields(feature = null) {
  const isEdit = Boolean(feature);
  return `
    ${isEdit ? '' : `<label class="field" for="as-id">功能标识 ID<span class="optional">（选填，小写字母/数字/连字符，如 exam-entry-window）</span><input id="as-id" name="id" type="text" maxlength="80" pattern="[a-z0-9][a-z0-9._\\-]{1,79}" placeholder="留空将自动生成"></label>`}
    <label class="field" for="as-title">功能名称<input id="as-title" name="title" type="text" required maxlength="160" value="${escape(feature?.title || '')}" placeholder="例如：发布考试准入时间段与硬截止强制收卷"></label>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-module">模块标识<input id="as-module" name="module" type="text" maxlength="64" value="${escape(feature?.module || 'exams')}" placeholder="如 exams / procurement"></label>
      <label class="field" for="as-module-label">模块中文名称<input id="as-module-label" name="moduleLabel" type="text" maxlength="64" value="${escape(feature?.moduleLabel || '在线考试')}" placeholder="如 在线考试"></label>
    </div>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-status">同步状态<select id="as-status" name="status">
        <option value="pending_app"${(!feature || feature.status === 'pending_app') ? ' selected' : ''}>未同步至 App</option>
        <option value="in_progress"${feature?.status === 'in_progress' ? ' selected' : ''}>App 同步开发中</option>
        <option value="synced"${feature?.status === 'synced' ? ' selected' : ''}>已同步至 App</option>
      </select></label>
      <label class="field" for="as-priority">优先级<select id="as-priority" name="priority">
        <option value="high"${feature?.priority === 'high' ? ' selected' : ''}>高优先级</option>
        <option value="medium"${(!feature || feature.priority === 'medium') ? ' selected' : ''}>普通</option>
        <option value="low"${feature?.priority === 'low' ? ' selected' : ''}>低优先级</option>
      </select></label>
    </div>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-target-ver">计划同步 App 版本<span class="optional">（选填）</span><input id="as-target-ver" name="targetAppVersion" type="text" maxlength="40" value="${escape(feature?.targetAppVersion || '')}" placeholder="如 1.0.7"></label>
      ${isEdit ? `<label class="field" for="as-claimed-by">认领人 / 备注版本<span class="optional">（选填）</span><input id="as-claimed-by" name="claimedBy" type="text" maxlength="80" value="${escape(feature?.claimedBy || '')}" placeholder="认领开发者或 AI"></label>` : `<label class="field" for="as-web-note">网页端上线备注<span class="optional">（选填）</span><input id="as-web-note" name="webVersionNote" type="text" maxlength="240" value="" placeholder="如 Web 已上线"></label>`}
    </div>
    <label class="field" for="as-summary">未同步说明与当前隔离边界<textarea id="as-summary" name="summary" class="batch-textarea appsync-textarea-md" maxlength="4000" placeholder="说明网页端改了什么、当前对 App 做了什么临时屏蔽或哪些端尚未对接">${escape(feature?.summary || '')}</textarea></label>
    <label class="field" for="as-contract">后端 API 与字段契约<span class="optional">（供其他开发者的 AI 直接对照实现）</span><textarea id="as-contract" name="apiContract" class="batch-textarea appsync-textarea-lg" maxlength="12000" placeholder="列出接口路径、请求体参数、返回字段及状态码规则">${escape(feature?.apiContract || '')}</textarea></label>
    <label class="field" for="as-files">参考前后端文件路径<span class="optional">（每行一个相对路径）</span><textarea id="as-files" name="webFiles" class="batch-textarea appsync-textarea-sm" placeholder="backend/exams.mjs&#10;exams/app.js">${escape((feature?.webFiles || []).join('\n'))}</textarea></label>
    <label class="field" for="as-checklist">App 端适配检查清单<span class="optional">（每行一项）</span><textarea id="as-checklist" name="appSyncChecklist" class="batch-textarea appsync-textarea-md" placeholder="适配移动端布局&#10;移除 GitpolarAndroid UA 临时限制">${escape((feature?.appSyncChecklist || []).join('\n'))}</textarea></label>
  `;
}

function showCreateAppSyncFeature() {
  openDialog('app-sync-create', null, '登记网页端未同步至 App 的功能', appSyncFeatureFormFields(null), '保存登记', {focus: '#as-title'});
}

function showEditAppSyncFeature(feature) {
  openDialog('app-sync-edit', feature, `编辑待同步功能 · ${feature.title}`, appSyncFeatureFormFields(feature), '保存更改', {focus: '#as-title'});
}

function showCompleteAppSyncFeature(feature) {
  openDialog('app-sync-complete', feature, `标记「${feature.title}」已同步至 App`, `
    <label class="field" for="as-synced-ver">已包含该功能的 App 版本号<span class="optional">（选填）</span><input id="as-synced-ver" name="syncedAppVersion" type="text" maxlength="40" value="${escape(feature.syncedAppVersion || feature.targetAppVersion || state.data?.summary?.currentAndroidVersion || '')}" placeholder="如 1.0.7"></label>
    <label class="field" for="as-sync-note">同步说明<span class="optional">（选填）</span><input id="as-sync-note" name="syncNote" type="text" maxlength="1000" value="${escape(feature.syncNote || '')}" placeholder="如 已完成 Android WebView 适配并移除 UA 屏蔽"></label>
  `, '确认已同步', {focus: '#as-synced-ver'});
}

function showReopenAppSyncFeature(feature) {
  openDialog('app-sync-reopen', feature, `重新将「${feature.title}」标记为未同步？`, notice('确认后该功能将重新回到待同步队列，管理后台与跨开发者 AI 均会收到待同步提示。'), '确认重开', {focus: '#dialog-cancel'});
}

function showDeleteAppSyncFeature(feature) {
  openDialog('app-sync-delete', feature, `删除待同步记录「${feature.title}」？`, notice('删除后不可恢复。', true), '确认删除', {danger: true, focus: '#dialog-cancel'});
}

function showCreateAppSyncToken() {
  const users = state.data?.mcp?.users || [];
  const scopes = state.data?.mcp?.scopes || [];
  const options = users.map(u => `<option value="${u.id}">${escape(u.name)} (@${escape(u.username)}) [${u.role === 'admin' ? '管理员' : '团队成员'}]</option>`).join('');
  const scopeChecks = `<div class="field">授权范围<div class="mcp-check-grid">${scopes.map(scope => `<label class="mcp-check-item">
    <input type="checkbox" name="scopes" value="${escape(scope.id)}" checked>
    <span><strong>${escape(scope.label)}</strong> <code>${escape(scope.id)}</code><small>${escape(scope.description)}</small></span>
  </label>`).join('')}</div></div>`;
  openDialog('app-sync-token-create', null, '签发跨开发者 AI 研发同步令牌', `
    <label class="field" for="as-token-name">令牌名称<input id="as-token-name" name="name" type="text" required maxlength="100" placeholder="例如：队友小鹿 Claude Code / Codex"></label>
    <label class="field" for="as-token-user">绑定团队开发者账号<select id="as-token-user" name="userId" required>${options}</select><span class="input-hint">专用令牌前缀为 <code>gpd_mcp_</code>，物理隔离，仅可访问 <code>/mcp/dev-sync</code>，绝不可用于 Git 仓库读写或管理后台。</span></label>
    ${scopeChecks}
    <label class="field" for="as-token-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="as-token-days" name="expiresInDays" type="number" min="1" max="3650" placeholder="例如 180"></label>
  `, '签发令牌', {focus: '#as-token-name'});
}

function showToggleAppSyncToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog('app-sync-token-toggle', row, `${action}研发同步令牌「${row.name}」？`, notice(row.enabled ? '停用后使用该令牌的 AI 客户端调用 /mcp/dev-sync 将立即返回 401。' : '启用后该令牌可继续调用 /mcp/dev-sync。'), `确认${action}`, {danger: row.enabled, focus: '#dialog-cancel'});
}

function showDeleteAppSyncToken(row) {
  openDialog('app-sync-token-delete', row, `吊销研发同步令牌「${row.name}」？`, notice('吊销后不可恢复，对应开发者的 AI 客户端需重新配置新令牌。', true), '确认吊销', {danger: true, focus: '#dialog-cancel'});
}

function showAppSyncTokenCreated(result) {
  const record = result.tokenRecord;
  const endpoint = result.mcpUrl || `${location.origin}/mcp/dev-sync`;
  const configSnippet = JSON.stringify({
    mcpServers: {
      'gitpolar-dev-sync': {
        url: endpoint,
        headers: { Authorization: `Bearer ${result.plaintextToken}` },
      },
    },
  }, null, 2);
  openDialog('app-sync-token-created', record, '研发同步 MCP 令牌已签发', `${notice('明文令牌仅显示这一次，请发给对应开发者填入其 AI 客户端（Codex / Claude Code / Cursor / Antigravity）的 MCP 配置中。', true)}
    ${detailRows([['令牌名称', escape(record.name)], ['绑定开发者', `${escape(record.userDisplayName)} (@${escape(record.username)})`], ['授权范围', escape((record.scopes || []).join(', '))]])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${escape(result.plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>AI 客户端 MCP 配置（Codex / Claude Code / Cursor / Antigravity 通用）</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${escape(configSnippet)}</pre></div>`);
}
let modalClearTimer = null;
function openDialog(kind, record, title, body, saveLabel = '', {danger = false, focus = ''} = {}) {
  clearTimeout(modalClearTimer);
  const opener = modal.open ? state.dialog?.opener : document.activeElement;
  state.dialog = {kind, record, opener};
  const cancel = saveLabel ? '取消' : '关闭';
  modalContent.innerHTML = `<form id="action-form" autocomplete="off">
    <div class="dialog-heading"><h2 id="modal-title" tabindex="-1">${escape(title)}</h2><button type="button" class="icon-button" data-dialog="close" aria-label="关闭对话框">${icon('x')}</button></div>
    <div class="dialog-body">${body}<p class="form-error" id="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions"><button type="button" id="dialog-cancel" class="button" data-dialog="close">${cancel}</button>
    ${saveLabel ? `<button type="submit" class="button ${danger ? 'danger' : 'primary'}" id="dialog-submit">${saveLabel}</button>` : ''}</div></form>`;
  if (!modal.open) modal.showModal();
  $(focus || '#modal-title', modalContent)?.focus({preventScroll: true});
}

function closeDialog() {
  const opener = state.dialog?.opener;
  state.dialog = null;
  modal.close();
  clearTimeout(modalClearTimer);
  modalClearTimer = setTimeout(() => { if (!modal.open) modalContent.replaceChildren(); }, 240);
  if (opener?.isConnected) opener.focus({preventScroll: true});
}

function notice(text, warning = false) {
  return `<div class="notice${warning ? ' warning' : ''}">${icon(warning ? 'warning' : 'info')}<p>${escape(text)}</p></div>`;
}

function showRepository(repo) {
  const fields = [['状态', statusBadge(repo.status)], ['仓库标识', `<code>${escape(repo.id)}</code>`],
    ['创建者', escape(accountName(repo.creator) || '—')], ['创建时间', time(repo.createdAt)],
    ['默认分支 / 分支数', `<code>${escape(repo.defaultBranch || '—')}</code> / ${count(repo.branchCount)}`],
    ['Git 仓库', bytes(repo.gitBytes)], ['LFS 对象', `${bytes(repo.lfsBytes)} · ${count(repo.lfsObjects)} 个对象`],
    ['未完成的 LFS 对象', count(repo.incompleteLfsObjects)], ['文件锁', count(repo.locks)]];
  const clone = repo.cloneUrl ? `<div class="clone-block"><h3>克隆地址</h3><div class="code-line"><code>${escape(repo.cloneUrl)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制克隆地址">${icon('copy')}</button></div></div>` : '';
  openDialog('repository', repo, repo.name, `${repo.description ? `<p class="dialog-intro">${escape(repo.description)}</p>` : ''}
    ${repo.error ? notice(repo.error, true) : ''}${detailRows(fields)}${clone}
    ${repo.status === 'ready' ? `<a class="text-link" href="${escape(repoHref(repo.name))}">在主站查看仓库${icon('arrow-right')}</a>` : ''}`);
}

function passwordInput(id, title) {
  return `<label class="field" for="${id}">${title}<input id="${id}" name="password" type="password" minlength="10" maxlength="1024" autocomplete="new-password" required></label>`;
}

function editRole(user) {
  return state.strictFeishu && user.role === 'reader' && !user.explicitReadOnly ? 'directory' : user.role;
}

function roleInput(value, lastAdmin = false) {
  const managed = state.data?.manualSuperAdmins;
  const options = [...roles].filter(([id])=>!managed || id!=='admin' || value==='admin');
  if (state.strictFeishu) options.push(['directory','按飞书通讯录确定']);
  const hint = managed ? '<a href="#super-admins">超级管理员</a>' : lastAdmin ? '至少保留一位管理员。' : '';
  return `<label class="field" for="edit-role">工作空间角色<select id="edit-role" name="role"${hint ? ' aria-describedby="role-hint"' : ''}${(lastAdmin || managed && value==='admin') ? ' disabled' : ''}>
    ${options.map(([id, name]) => `<option value="${id}"${id === value ? ' selected' : ''}>${escape(managed && id==='admin' ? '超级管理员' : name)}</option>`).join('')}</select></label>
    ${hint ? `<p class="input-hint" id="role-hint">${hint}</p>` : ''}`;
}

function nameInput(name = '') {
  return `<label class="field" for="display-name">显示名称 <span class="optional">（选填）</span><input id="display-name" name="name" type="text" maxlength="100" value="${escape(name)}" autocomplete="off"></label>`;
}

function showCreateUser() {
  if (state.strictFeishu) return;
  openDialog('create', null, '添加用户', `<label class="field" for="new-username">用户名<input id="new-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{0,47}"></label>
    ${nameInput()}${passwordInput('new-password', '初始密码')}${roleInput('writer')}`, '创建用户', {focus: '#new-username'});
}

function showUser(user) {
  const activeAdmins = state.data.users.filter(member => member.access === 'admin' && (!state.strictFeishu || member.feishuVerified));
  const lastAdmin = activeAdmins.length === 1 && activeAdmins[0].id === user.id;
  openDialog('edit', user, `管理用户 ${user.username}`, `<p class="dialog-intro">创建于 ${time(user.createdAt)} · ${count(user.activeSessions)} 个有效会话 · ${count(user.tokens)} 个访问令牌</p>
    ${nameInput(user.name)}<label class="field" for="club-office">社团职务<select id="club-office" name="clubOffice">
    ${['','社长','副社长','项管'].map(value=>`<option value="${value}"${value === user.clubOffice ? ' selected' : ''}>${value || '无'}</option>`).join('')}</select></label>${roleInput(editRole(user), lastAdmin)}
    <div class="credential-tools"><h3>账号凭据</h3><div>${state.strictFeishu ? '' : '<button type="button" class="button small" data-dialog="password">重置密码</button>'}
    <button type="button" class="button small quiet-danger" data-dialog="credentials">撤销全部凭据</button></div></div>`, '保存更改', {focus: '#display-name'});
  updateEditButton();
}

function updateEditButton() {
  if (state.dialog?.kind !== 'edit' || state.saving) return;
  const record = state.dialog.record;
  $('#dialog-submit').disabled = $('#display-name').value.trim() === (record.name || '') && $('#edit-role').value === editRole(record) && $('#club-office').value === (record.clubOffice || '');
}

function showPassword(user) {
  if (state.strictFeishu) return;
  openDialog('password', user, `重置 ${user.username} 的密码`, `${passwordInput('reset-password', '新密码')}`, '确认重置并撤销凭据', {danger: true, focus: '#reset-password'});
}

function showRevoke(user) {
  openDialog('credentials', user, `撤销 ${user.username} 的全部凭据？`, `
    ${detailRows([['用户名', escape(user.username)], ['有效会话', count(user.activeSessions)], ['访问令牌', count(user.tokens)]])}
    ${isSelf(user) ? notice('确认后本次登录也将结束。', true) : ''}`, '确认撤销凭据', {danger: true, focus: '#dialog-cancel'});
}

function showUnlock(lock) {
  openDialog('unlock', lock, '强制解除文件锁？', `
    ${detailRows([['仓库', escape(lock.repositoryName)], ['文件', `<code dir="auto">${escape(lock.path)}</code>`], ['持有人', escape(lock.ownerName)], ['锁定时间', time(lock.lockedAt)]])}`, '确认强制解锁', {danger: true, focus: '#dialog-cancel'});
}

function execAdminClipboardCopy(value) {
  const prev = document.activeElement;
  const host = modal.open ? modal : (document.body || document.documentElement);
  const ta = document.createElement('textarea');
  ta.className = 'gp-clipboard-sink';
  ta.value = String(value ?? '');
  ta.setAttribute('readonly', '');
  ta.setAttribute('aria-hidden', 'true');
  ta.tabIndex = -1;
  host.appendChild(ta);
  let ok = false;
  try {
    ta.focus({preventScroll: true});
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    ok = Boolean(document.execCommand && document.execCommand('copy'));
  } catch {
    ok = false;
  } finally {
    ta.remove();
    if (prev && typeof prev.focus === 'function') {
      try { prev.focus({preventScroll: true}); } catch {}
    }
  }
  return ok;
}

async function writeAdminClipboard(text) {
  const str = String(text ?? '');
  if (window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      return execAdminClipboardCopy(str);
    }
  }
  return execAdminClipboardCopy(str);
}

function showAdminCopyFeedback(anchorEl, message) {
  if (modal.open && anchorEl) {
    let feedback = $('.copy-feedback', modal);
    if (!feedback) {
      feedback = document.createElement('p');
      feedback.className = 'copy-feedback';
      feedback.setAttribute('role', 'status');
      anchorEl.after(feedback);
    }
    feedback.textContent = message;
  } else {
    toast(message);
  }
}

async function copyLine(button) {
  const line = button.closest('.code-line');
  const code = line?.querySelector('code');
  if (!code) return;
  const copied = await writeAdminClipboard(code.textContent);
  let message;
  if (copied) {
    message = '已复制到剪贴板。';
  } else {
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    message = '已选中文本，请按 Ctrl+C 复制。';
  }
  showAdminCopyFeedback(line, message);
}

async function copyPreBlock(button) {
  const block = button.closest('.clone-block');
  const pre = block?.querySelector('pre');
  if (!pre) return;
  const copied = await writeAdminClipboard(pre.textContent);
  if (copied) {
    const oldHtml = button.innerHTML;
    button.innerHTML = `${icon('check-circle')}已复制`;
    setTimeout(() => { if (button.isConnected) button.innerHTML = oldHtml; }, 1600);
  }
  showAdminCopyFeedback(pre, copied ? '客户端配置已复制到剪贴板。' : '复制受限，请手动选中复制。');
}

async function submitDialog(event) {
  event.preventDefault();
  const dialog = state.dialog;
  const submit = $('#dialog-submit');
  if (!dialog || !submit || submit.disabled || state.saving) return;
  const {kind, record} = dialog;
  if (state.strictFeishu && (kind === 'create' || kind === 'password')) return;
  const values = new FormData(event.target);
  const id = record ? encodeURIComponent(record.id) : '';
  const target = `/api/admin/users/${id}`;
  let path, options, success;
  switch (kind) {
    case 'add-super-admin': {
      const selected = state.data.members.find(m => superCandidateLabel(m) === values.get('member'));
      if (!selected || state.data.superAdmins.some(a => a.userId === selected.id)) {
        $('#form-error').textContent = '请从搜索结果中选择一位成员。';
        $('#form-error').hidden = false;
        $('#super-member').focus(); return;
      }
      path = '/api/admin/super-admins'; options = {method:'PUT',body:{userId:selected.id}};
      success = '已添加超级管理员。'; break;
    }
    case 'add-duty-team': {
      const teamName = (values.get('teamName') || '').trim();
      if (!teamName) return;
      path = '/api/admin/duties'; options = {method: 'POST', body: {action: 'create_team', name: teamName}};
      success = '已创建组别。'; break;
    }
    case 'assign-duty': {
      const op = String(values.get('dutyAction') || '').trim();
      if (!['add_member', 'add_leader', 'add_buyer', 'add_cnc', 'add_pm'].includes(op)) return;
      const body = {action: op, userId: record.userId, expectUnassigned: true};
      if (op === 'add_member' || op === 'add_leader') {
        const teamId = String(values.get('teamId') || '').trim();
        if (!teamId) {
          $('#form-error').textContent = '请选择目标组别。';
          $('#form-error').hidden = false;
          $('#assign-duty-team')?.focus();
          return;
        }
        body.teamId = teamId;
      }
      const msgMap = {
        add_leader: `已指定 ${record.name} 为组长`,
        add_member: `已将 ${record.name} 加入组员名单`,
        add_buyer: `已指定 ${record.name} 为采购`,
        add_cnc: `已指定 ${record.name} 为 CNC 负责人`,
        add_pm: `已指定 ${record.name} 为项管`,
      };
      path = '/api/admin/duties';
      options = {method: 'POST', body};
      success = msgMap[op] || '已分配职务';
      break;
    }
    case 'remove-super-admin':
      path = '/api/admin/super-admins'; options = {method:'DELETE',body:{userId:record.id}};
      success = '已移除超级管理员权限。'; break;
    case 'create':
      path = '/api/admin/users';
      options = {method: 'POST', body: {username: values.get('username').trim(), name: values.get('name').trim(), password: values.get('password'), role: values.get('role')}};
      success = '已创建用户。'; break;
    case 'edit': {
      const patch = {};
      const name = values.get('name').trim();
      const role = values.get('role') || editRole(record);
      if (name !== (record.name || '')) patch.name = name;
      if (role !== editRole(record)) {
        patch.role = role === 'directory' ? 'reader' : role;
        if (role === 'directory') patch.directoryContribution = true;
      }
      if (values.get('clubOffice') !== (record.clubOffice || '')) patch.clubOffice = values.get('clubOffice');
      if (!Object.keys(patch).length) return;
      path = target; options = {method: 'PATCH', body: patch}; success = '已保存用户信息。'; break;
    }
    case 'password':
      path = `${target}/password`; options = {method: 'POST', body: {password: values.get('password')}}; success = '已重置密码并撤销该用户的全部凭据。'; break;
    case 'credentials':
      path = `${target}/credentials`; options = {method: 'DELETE'}; success = '已撤销该用户的全部会话和访问令牌。'; break;
    case 'unlock':
      path = `/api/admin/locks/${id}`; options = {method: 'DELETE'}; success = '已解除文件锁。'; break;
    case 'logout':
      path = '/api/logout'; options = {method: 'POST'}; success = '已退出登录。'; break;
    case 'agency-create':
      path = '/api/admin/agency-accounts';
      options = {method: 'POST', body: {username: values.get('username').trim(), name: values.get('name').trim(), company: values.get('company').trim(), password: values.get('password')}};
      success = '已创建公司代理账号。'; break;
    case 'agency-password':
      path = `/api/admin/agency-accounts/${encodeURIComponent(record.userId)}/password`;
      options = {method: 'POST', body: {password: values.get('password')}};
      success = '已重置代理账号密码并撤销现有会话。'; break;
    case 'agency-toggle':
      path = `/api/admin/agency-accounts/${encodeURIComponent(record.userId)}`;
      options = {method: 'PATCH', body: {enabled: !record.enabled}};
      success = record.enabled ? '已停用公司代理账号。' : '已启用公司代理账号。'; break;
    case 'learner-create':
      path = '/api/admin/bit-learners';
      options = {method: 'POST', body: {
        username: String(values.get('username') || '').trim(),
        name: String(values.get('name') || '').trim(),
        studentNo: String(values.get('studentNo') || '').trim(),
        note: String(values.get('note') || '').trim(),
        teamIds: values.getAll('teamIds'),
        password: String(values.get('password') || ''),
      }};
      success = '已创建北理学习队员账号。'; break;
    case 'learner-batch': {
      const entries = parseBatchBitLearnerLines(values.get('lines'), values.getAll('teamIds'));
      if (!entries.length) {
        $('#form-error').textContent = '请至少填写一行有效的学习队员名单。';
        $('#form-error').hidden = false;
        $('#learner-batch-text')?.focus();
        return;
      }
      path = '/api/admin/bit-learners/batch';
      options = {method: 'POST', body: {entries}};
      success = '已完成批量配发。'; break;
    }
    case 'learner-edit':
      path = `/api/admin/bit-learners/${encodeURIComponent(record.userId)}`;
      options = {method: 'PATCH', body: {
        name: String(values.get('name') || '').trim(),
        studentNo: String(values.get('studentNo') || '').trim(),
        note: String(values.get('note') || '').trim(),
        teamIds: values.getAll('teamIds'),
      }};
      success = '已保存学习队员信息与车组归属。'; break;
    case 'learner-password':
      path = `/api/admin/bit-learners/${encodeURIComponent(record.userId)}/password`;
      options = {method: 'POST', body: {password: String(values.get('password') || '')}};
      success = '已重置学习队员密码并撤销现有凭据。'; break;
    case 'learner-toggle':
      path = `/api/admin/bit-learners/${encodeURIComponent(record.userId)}`;
      options = {method: 'PATCH', body: {enabled: !record.enabled}};
      success = record.enabled ? '已停用学习队员账号。' : '已启用学习队员账号。'; break;
    case 'user-mcp-create': {
      const scopes = values.getAll('scopes');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = { userId: Number(values.get('userId')), name: String(values.get('name') || '').trim(), scopes };
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      path = '/api/admin/user-mcp-tokens';
      options = {method: 'POST', body: payload};
      success = '已签发全功能工作区 MCP 令牌。'; break;
    }
    case 'user-mcp-edit':
      path = `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {name: String(values.get('name') || '').trim(), scopes: values.getAll('scopes')}};
      success = '已更新全功能 MCP 令牌权限。'; break;
    case 'user-mcp-toggle':
      path = `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {enabled: !record.enabled}};
      success = record.enabled ? '已停用全功能 MCP 令牌。' : '已启用全功能 MCP 令牌。'; break;
    case 'user-mcp-delete':
      path = `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'DELETE'};
      success = '已吊销全功能 MCP 令牌。'; break;
    case 'mcp-create': {
      const scopes = values.getAll('scopes');
      const teamIds = values.getAll('teamIds');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = { userId: Number(values.get('userId')), name: String(values.get('name') || '').trim(), scopes, teamIds };
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      path = '/api/admin/procurement-mcp-tokens';
      options = {method: 'POST', body: payload};
      success = '已签发采购 MCP 令牌。'; break;
    }
    case 'mcp-edit': {
      path = `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {name: String(values.get('name') || '').trim(), scopes: values.getAll('scopes'), teamIds: values.getAll('teamIds')}};
      success = '已更新采购 MCP 令牌权限。'; break;
    }
    case 'mcp-toggle':
      path = `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {enabled: !record.enabled}};
      success = record.enabled ? '已停用采购 MCP 令牌。' : '已启用采购 MCP 令牌。'; break;
    case 'mcp-delete':
      path = `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'DELETE'};
      success = '已吊销采购 MCP 令牌。'; break;
    case 'app-sync-create': {
      const payload = {
        title: String(values.get('title') || '').trim(),
        module: String(values.get('module') || 'general').trim(),
        moduleLabel: String(values.get('moduleLabel') || '').trim(),
        status: String(values.get('status') || 'pending_app').trim(),
        priority: String(values.get('priority') || 'medium').trim(),
        targetAppVersion: String(values.get('targetAppVersion') || '').trim(),
        webVersionNote: String(values.get('webVersionNote') || '').trim(),
        summary: String(values.get('summary') || '').trim(),
        apiContract: String(values.get('apiContract') || '').trim(),
        webFiles: String(values.get('webFiles') || ''),
        appSyncChecklist: String(values.get('appSyncChecklist') || ''),
      };
      const rawId = String(values.get('id') || '').trim();
      if (rawId) payload.id = rawId;
      path = '/api/admin/app-sync/features';
      options = {method: 'POST', body: payload};
      success = '已登记 App 待同步功能。'; break;
    }
    case 'app-sync-edit':
      path = `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {
        title: String(values.get('title') || '').trim(),
        module: String(values.get('module') || 'general').trim(),
        moduleLabel: String(values.get('moduleLabel') || '').trim(),
        status: String(values.get('status') || record.status).trim(),
        priority: String(values.get('priority') || record.priority).trim(),
        targetAppVersion: String(values.get('targetAppVersion') || '').trim(),
        claimedBy: String(values.get('claimedBy') || '').trim(),
        summary: String(values.get('summary') || '').trim(),
        apiContract: String(values.get('apiContract') || '').trim(),
        webFiles: String(values.get('webFiles') || ''),
        appSyncChecklist: String(values.get('appSyncChecklist') || ''),
      }};
      success = '已保存待同步功能契约与状态。'; break;
    case 'app-sync-complete':
      path = `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {
        status: 'synced',
        syncedAppVersion: String(values.get('syncedAppVersion') || '').trim(),
        syncNote: String(values.get('syncNote') || '').trim(),
      }};
      success = '已标记为同步至 App。'; break;
    case 'app-sync-reopen':
      path = `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {status: 'pending_app'}};
      success = '已重新标记为未同步至 App。'; break;
    case 'app-sync-delete':
      path = `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`;
      options = {method: 'DELETE'};
      success = '已删除待同步记录。'; break;
    case 'app-sync-token-create': {
      const scopes = values.getAll('scopes');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = {userId: Number(values.get('userId')), name: String(values.get('name') || '').trim(), scopes};
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      path = '/api/admin/app-sync/tokens';
      options = {method: 'POST', body: payload};
      success = '已签发研发同步 MCP 令牌。'; break;
    }
    case 'app-sync-token-toggle':
      path = `/api/admin/app-sync/tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'PATCH', body: {enabled: !record.enabled}};
      success = record.enabled ? '已停用研发同步 MCP 令牌。' : '已启用研发同步 MCP 令牌。'; break;
    case 'app-sync-token-delete':
      path = `/api/admin/app-sync/tokens/${encodeURIComponent(record.id)}`;
      options = {method: 'DELETE'};
      success = '已吊销研发同步 MCP 令牌。'; break;
    default: return;
  }
  const reqToken = state.request;
  state.saving = true;
  const originalLabel = submit.textContent;
  const activeControls = [...modalContent.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled')];
  for (const control of activeControls) control.disabled = true;
  $('#form-error').hidden = true;
  event.target.setAttribute('aria-busy', 'true');
  submit.textContent = '正在处理…';
  try {
    const result = await api(path, options);
    const self = record && isSelf(record);
    const editedSection = state.section;
    const createdAgencyPassword = (kind === 'agency-create' || kind === 'learner-create') ? String(values.get('password') || '') : '';
    closeDialog();
    if (kind === 'assign-duty') {
      if (state.section === 'duties') {
        if (options.body.teamId) state.dutyTeamId = options.body.teamId;
        if (state.request !== reqToken) {
          toast(success);
          await loadSection({refresh: true});
          if (state.section === 'duties') focusDutyUnassignedAfterAssign();
          return;
        }
        state.data = result;
        renderDuties(result);
        toast(success);
        focusDutyUnassignedAfterAssign();
      }
      return;
    }
    if (kind === 'logout' || (self && ['password', 'credentials'].includes(kind))) {
      state.session = null;
      clearShellSessionCache();
      gate('signIn', kind === 'logout' ? success : kind === 'password' ? '密码已重置。请使用新密码重新登录。' : '你的会话和访问令牌已撤销，请重新登录。');
      return;
    }
    if (self && (kind === 'edit' || kind === 'remove-super-admin')) {
      await start();
      if (!canUseAdminConsole(state.session)) return;
    } else {
      await loadSection({refresh: true});
    }
    if (kind === 'agency-create' && result.account) showAgencyCreated(result.account, createdAgencyPassword);
    if (kind === 'learner-create' && result.account) showBitLearnerCreated(result.account, createdAgencyPassword);
    if (kind === 'learner-batch') showBitLearnerBatchResult(result);
    if (kind === 'user-mcp-create' && result.plaintextToken) showUserMcpTokenCreated(result);
    if (kind === 'mcp-create' && result.plaintextToken) showMcpTokenCreated(result);
    if (kind === 'app-sync-token-create' && result.plaintextToken) showAppSyncTokenCreated(result);
    if ($('#workspace').hidden) return;
    toast(success);
    if (state.section === editedSection) {
      const tableAction = ['edit', 'password', 'credentials'].includes(kind) ? 'user' : '';
      const rowButton = tableAction && [...page.querySelectorAll('[data-action="user"]')].find(button => button.dataset.id === String(record.id));
      (rowButton || (kind === 'create' ? $('#new-user') : $('#page-title'))).focus({preventScroll: true});
    }
  } catch (error) {
    if (kind === 'assign-duty') {
      if (error.status === 401) { handleAccess(error); return; }
      if (state.dialog !== dialog) return;
      if ((error.status === 403 && !/origin/i.test(error.message)) || error.status === 409) {
        closeDialog();
        toast(errorMessage(error));
        if (state.section === 'duties') await loadSection({refresh: true});
        return;
      }
    } else if (handleAccess(error) || state.dialog !== dialog) return;
    const fieldError = $('#form-error');
    fieldError.textContent = errorMessage(error);
    fieldError.hidden = false;
    for (const control of activeControls) control.disabled = false;
    event.target.setAttribute('aria-busy', 'false');
    submit.textContent = originalLabel;
    submit.focus();
  } finally {
    state.saving = false;
  }
}

modalContent.addEventListener('submit', submitDialog);
modalContent.addEventListener('input', updateEditButton);
modalContent.addEventListener('change', event => {
  updateEditButton();
  if (event.target.id === 'assign-duty-action') syncAssignDutyFields();
  if (event.target.id === 'user-mcp-bind-user') syncAdminUserMcpScopesForSelectedUser();
});
modalContent.addEventListener('click', event => {
  const button = event.target.closest('[data-dialog]');
  if (!button || state.saving) return;
  switch (button.dataset.dialog) {
    case 'close': closeDialog(); break;
    case 'password': showPassword(state.dialog.record); break;
    case 'credentials': showRevoke(state.dialog.record); break;
    case 'copy': copyLine(button); break;
    case 'copy-pre': copyPreBlock(button); break;
    case 'user-mcp-preset': applyAdminUserMcpPreset(button.dataset.preset || 'recommended'); break;
    case 'generate-agency-password': {
      const input = modalContent.querySelector('input[name="password"]');
      if (input) { input.value = generatedAgencyPassword(); input.focus(); }
      break;
    }
  }
});
modal.addEventListener('cancel', event => { event.preventDefault(); if (!state.saving) closeDialog(); });

page.addEventListener('input', event => {
  if (event.target.id === 'list-query') { filters[state.section].query = event.target.value; updateRows(); }
  if (event.target.id === 'learner-query' && state.section === 'bit-learners' && state.data) {
    state.learnerQuery = event.target.value;
    const tbody = $('#learner-tbody');
    if (tbody) tbody.innerHTML = renderBitLearnerRows(state.data.accounts || []);
  }
  if (event.target.id === 'duty-member-query' && state.section === 'duties' && state.data) {
    state.dutyMemberQuery = event.target.value;
    const curTeam = (state.data.teams || []).find(t => t.id === state.dutyTeamId);
    const box = $('#duty-member-box');
    if (curTeam && box) box.innerHTML = renderDutyMemberChips(curTeam);
  }
  if (event.target.id === 'duty-unassigned-query' && state.section === 'duties' && state.data) {
    state.dutyUnassignedQuery = event.target.value;
    const box = $('#duty-unassigned-box');
    if (box) box.innerHTML = renderDutyUnassignedChips(state.data);
  }
});
page.addEventListener('change', event => {
  if (event.target.id === 'list-filter') { filters[state.section].value = event.target.value; updateRows(); }
});
page.addEventListener('submit', event => {
  const dutyForm = event.target.closest('[data-duty-form]');
  if (!dutyForm || state.section !== 'duties' || !state.data) return;
  event.preventDefault();
  const op = dutyForm.dataset.dutyForm;
  const inputEl = dutyForm.elements.member;
  const candidate = resolveDutyCandidate(state.data.candidates || [], inputEl?.value);
  if (!candidate) {
    toast('请从下拉名单中选择成员。');
    inputEl?.focus();
    return;
  }
  const payload = {action: op, userId: candidate.id};
  if (dutyForm.dataset.teamId) payload.teamId = dutyForm.dataset.teamId;
  const msgMap = {
    add_leader: `已指定 ${candidate.name} 为组长`,
    add_member: `已将 ${candidate.name} 加入本组`,
    add_buyer: `已指定 ${candidate.name} 为采购`,
    add_cnc: `已指定 ${candidate.name} 为 CNC 负责人`,
    add_pm: `已指定 ${candidate.name} 为项管`,
  };
  applyDutyMutation(payload, msgMap[op] || '已保存', dutyForm.querySelector('button[type="submit"]'));
});
page.addEventListener('click', event => {
  const dutyBtn = event.target.closest('[data-duty-op]');
  if (dutyBtn && state.section === 'duties' && state.data) {
    const op = dutyBtn.dataset.dutyOp;
    const userId = Number(dutyBtn.dataset.userId);
    const payload = {action: op, userId};
    if (dutyBtn.dataset.teamId) payload.teamId = dutyBtn.dataset.teamId;
    const msgMap = {
      remove_leader: '已移除组长',
      remove_member: '已移除组员',
      remove_buyer: '已移除采购职务',
      remove_cnc: '已移除 CNC 职务',
      remove_pm: '已移除项管职务',
    };
    applyDutyMutation(payload, msgMap[op] || '已更新', dutyBtn);
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const {action, id} = button.dataset;
  switch (action) {
    case 'retry': loadSection({refresh: true, focus: true}); break;
    case 'select-duty-team':
      state.dutyTeamId = button.dataset.teamId || '';
      state.dutyMemberQuery = '';
      renderDuties(state.data);
      break;
    case 'add-duty-team': showAddDutyTeam(); break;
    case 'assign-unassigned-duty': showAssignUnassignedDuty(Number(button.dataset.userId)); break;
    case 'repository': showRepository(byId(state.data.repositories, id)); break;
    case 'user': showUser(byId(state.data.users, id)); break;
    case 'add-super-admin': showAddSuperAdmin(); break;
    case 'remove-super-admin': {
      const member = state.data.superAdmins.find(a => String(a.userId) === id);
      if (!member || member.permanent) return;
      openDialog('remove-super-admin', {id:member.userId}, '移除超级管理员权限？',
        notice(`确认移除 ${member.name}（账号 ${member.userId}）的全站管理权限？`), '确认移除',
        {danger:true,focus:'#dialog-cancel'}); break;
    }
    case 'unlock': showUnlock(byId(state.data.locks, id)); break;
    case 'copy': copyLine(button); break;
    case 'copy-pre': copyPreBlock(button); break;
    case 'agency-password': {
      const account = (state.data.accounts || []).find(row => String(row.userId) === id);
      if (account) showAgencyPassword(account);
      break;
    }
    case 'agency-toggle': {
      const account = (state.data.accounts || []).find(row => String(row.userId) === id);
      if (account) showAgencyToggle(account);
      break;
    }
    case 'learner-edit': {
      const account = (state.data.accounts || []).find(row => String(row.userId) === id);
      if (account) showEditBitLearner(account);
      break;
    }
    case 'learner-password': {
      const account = (state.data.accounts || []).find(row => String(row.userId) === id);
      if (account) showBitLearnerPassword(account);
      break;
    }
    case 'learner-toggle': {
      const account = (state.data.accounts || []).find(row => String(row.userId) === id);
      if (account) showBitLearnerToggle(account);
      break;
    }
    case 'user-mcp-edit': {
      const tokenRow = (workspaceMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showEditUserMcpToken(tokenRow);
      break;
    }
    case 'user-mcp-toggle': {
      const tokenRow = (workspaceMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showToggleUserMcpToken(tokenRow);
      break;
    }
    case 'user-mcp-delete': {
      const tokenRow = (workspaceMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showDeleteUserMcpToken(tokenRow);
      break;
    }
    case 'mcp-edit': {
      const tokenRow = (procurementMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showEditMcpToken(tokenRow);
      break;
    }
    case 'mcp-toggle': {
      const tokenRow = (procurementMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showToggleMcpToken(tokenRow);
      break;
    }
    case 'mcp-delete': {
      const tokenRow = (procurementMcpData().tokens || []).find(row => row.id === id);
      if (tokenRow) showDeleteMcpToken(tokenRow);
      break;
    }
    case 'app-sync-filter':
      state.appSyncStatusFilter = button.dataset.filter || 'unsynced';
      if (state.section === 'app-sync' && state.data) renderAppSync(state.data);
      break;
    case 'app-sync-detail': {
      const feat = (state.data?.features || []).find(row => row.id === id);
      if (feat) showAppSyncFeatureDetail(feat);
      break;
    }
    case 'app-sync-edit': {
      const feat = (state.data?.features || []).find(row => row.id === id);
      if (feat) showEditAppSyncFeature(feat);
      break;
    }
    case 'app-sync-complete': {
      const feat = (state.data?.features || []).find(row => row.id === id);
      if (feat) showCompleteAppSyncFeature(feat);
      break;
    }
    case 'app-sync-reopen': {
      const feat = (state.data?.features || []).find(row => row.id === id);
      if (feat) showReopenAppSyncFeature(feat);
      break;
    }
    case 'app-sync-delete': {
      const feat = (state.data?.features || []).find(row => row.id === id);
      if (feat) showDeleteAppSyncFeature(feat);
      break;
    }
    case 'app-sync-token-toggle': {
      const tokenRow = (state.data?.mcp?.tokens || []).find(row => row.id === id);
      if (tokenRow) showToggleAppSyncToken(tokenRow);
      break;
    }
    case 'app-sync-token-delete': {
      const tokenRow = (state.data?.mcp?.tokens || []).find(row => row.id === id);
      if (tokenRow) showDeleteAppSyncToken(tokenRow);
      break;
    }
    case 'clear-filter': {
      const filter = filters[state.section];
      filter.query = ''; filter.value = '';
      renderList(state.section, state.data);
      $('#list-query').focus(); break;
    }
  }
});

$('#refresh').addEventListener('click', () => loadSection({refresh: true}));
$('#new-user').addEventListener('click', showCreateUser);
$('#batch-bit-learners').addEventListener('click', showBatchBitLearners);
$('#new-bit-learner').addEventListener('click', showCreateBitLearner);
$('#new-agency').addEventListener('click', showCreateAgency);
$('#new-mcp-token').addEventListener('click', showCreateMcpToken);
$('#new-user-mcp-token').addEventListener('click', showCreateUserMcpToken);
$('#new-app-sync-token').addEventListener('click', showCreateAppSyncToken);
$('#new-app-sync-feature').addEventListener('click', showCreateAppSyncFeature);
$('#logout').addEventListener('click', () => openDialog('logout', null, '退出 gitpolar？', '', '退出登录', {focus: '#dialog-cancel'}));
$('#mobile-nav').addEventListener('click', event => {
  const open = event.currentTarget.getAttribute('aria-expanded') !== 'true';
  event.currentTarget.setAttribute('aria-expanded', String(open));
  $('#section-nav').classList.toggle('open', open);
});
$('#section-nav').addEventListener('click', event => {
  if (event.target.closest('[aria-current="page"]')) { closeMobileNav(); $('#page-title').focus({preventScroll: true}); }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !modal.open && $('#section-nav').classList.contains('open')) {
    closeMobileNav(); $('#mobile-nav').focus();
  }
});
$('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  ($('#workspace').hidden ? $('#gate-panel h1') : $('#content')).focus();
});
window.addEventListener('hashchange', () => loadSection({focus: true}));
window.addEventListener('pageshow', event => { if (event.persisted) start(); });
installAdminCombos(document);
start();
