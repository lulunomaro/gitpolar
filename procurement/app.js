import { categories, itemCategory } from './categories.js';
import {
  buildDisciplineItem, defaultRequestTitle, disciplines, formatItemMetaSummary, implicitSubmitGuard,
  mechanicalProcesses, mechanicalTolerances, mechanicalVendors,
  renderDisciplineForm, renderDisciplineHeader, resolveEditTarget, workflowBanner
} from './disciplines.js';
import {
  hydrateStepThumbnails, inferPartClues, renderBatchItemsDigest, renderBatchProgressCell,
  renderBatchThumb, renderItemProgressCell, renderItemSummaryBlock, renderRequestTrackerBanner, renderVisualThumb
} from './progress.js';
import {
  MAX_IMAGES_PER_SLOT, buildInspectorImageEntries, extractClipboardImages, prepareImageUploadFile,
  renderImageUploader, renderInlinePhotoStage, renderSideImageGallery
} from './images.js';
import { canManageLogistics, parseSmsClientPreview, renderCainiaoMcpPage, renderChiefCainiaoPanel, renderChiefCainiaoRestrictedPanel, renderQrSessionWidget, renderRequestLogisticsPanel } from './logistics.js';
import { renderProgressOverviewPage } from './flow-board.js';
import { createQuoteView, quoteLabel } from './quotes.js';
import { createWorkbench } from './workbench.js';
import { mountCainiaoManagers, mountChiefEditors, mountTeamLeaders } from './leader-editor.js';
import { cartStorageKey, mountProcurementTabs, procurementIcon as icon, readStoredCart } from './navigation.js';
import { formatStepDimensions } from '../ui/step-dimensions.js';
const base = '/api/procurement';
const $ = (selector, parent = document) => parent.querySelector(selector);
const view = $('#view');
const dialog = $('#preview-dialog');
const navigation = mountProcurementTabs($('#tabs'));
const labels = { draft: '草稿', submitted: '待组长审批', approved: '待采购审批', rejected: '已退回', ordered: '待入库', received: '待入库', stocked: '已入库' };
const roles = { member: '组员', lead: '审核组长', storekeeper: '库管' };
const colors = { submitted: 'amber', approved: 'green', rejected: 'red', ordered: 'blue', received: 'blue', stocked: 'green' };
const actionLabels = { create: '创建草稿', update: '修改申请', submit: '提交组长审批', withdraw: '主动撤回修改', approve: '组长审批通过', reject: '退回修改', chiefApprove: '采购审批通过', chiefReject: '采购退回', orderReject: '未下单退回', item_return: '单件退回', order: '登记下单', receive: '确认到货', parcel_add: '登记订单包裹', parcel_update: '更新物流与取件码', parcel_remove: '移除包裹', stockItem: '拍照入库', stock: '整单已入库', trash: '撤销移入回收站', superseded: '被新单顶掉', restore: '从回收站恢复' };
const formatter = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const enc = value => encodeURIComponent(String(value));
const money = cents => formatter.format(Number(cents || 0) / 100);
const time = value => value && Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : '—';
const selected = (a, b) => String(a) === String(b) ? ' selected' : '';
const option = (value, text, current) => `<option value="${esc(value)}"${selected(value, current)}>${esc(text)}</option>`;
const categoryOptions = current => categories.map(name => option(name, name, current)).join('');
const badge = (text, color = '') => `<span class="badge ${color}">${esc(text)}</span>`;
const stateBadge = state => badge(labels[state] || state, colors[state] || '');
const btnLink = (hash, text, glyph, primary = false) => `<a class="btn${primary ? ' primary' : ''}" href="${esc(hash)}">${glyph ? icon(glyph) : ''}${esc(text)}</a>`;
const cartLink = () => btnLink('#cart', '查看本次采购单', 'cart');
const refreshButton = '<button type="button" class="btn" data-do="reload">' + icon('refresh') + '刷新</button>';
const additions = () => btnLink('#submit', '继续添加物料', 'plus', true) + btnLink('#import', '批量导入 BOM', 'upload');
const title = (heading, subtitle, right = '') => `<div class="heading"><div><h1>${esc(heading)}</h1>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>${right ? `<div class="actions">${right}</div>` : ''}</div>`;
const panel = (heading, glyph, body, right = '') => `<section class="panel"><div class="panel-head"><h2>${icon(glyph)}${esc(heading)}</h2>${right}</div>${body}</section>`;
const bodyPanel = (heading, glyph, body, right) => panel(heading, glyph, `<div class="panel-body">${body}</div>`, right);
const empty = (glyph, heading, description, actions = '') => `<div class="empty">${icon(glyph)}<h2>${esc(heading)}</h2><p>${esc(description)}</p>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
const loading = message => `<div class="loading" role="status">${esc(message)}</div>`;
const table = (headers, rows) => `<div class="table-wrap"><table><thead><tr>${headers.map(x => `<th scope="col">${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const errBox = error => `<p class="inline-error" role="alert">${esc(error.message || error)}</p>`;
const fileUrl = id => `${base}/files/${enc(id)}`;
const reqUrl = id => `/requests/${enc(id)}`;
const reqHash = id => `#request/${enc(id)}`;
const inputs = form => Object.fromEntries(new FormData(form));
const toKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
function safeUrl(value, relative = false) {
  try {
    if (!value) return '';
    const url = relative ? new URL(value, location.origin) : new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
function cents(value) {
  if (!value) return 0;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('预算单价请用人民币元，最多保留两位小数。');
  const [whole, fraction = ''] = value.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(result)) throw new Error('预算单价过大。');
  return result;
}
const priceInput = value => value == null || value === 0 ? '' : (value / 100).toFixed(2);
const field = (label, control, full = false, hint = '') => `<label class="field${full ? ' full' : ''}"><span>${esc(label)}</span>${control}${hint ? `<small>${esc(hint)}</small>` : ''}</label>`;
const pair = (name, value) => `<dt>${esc(name)}</dt><dd>${esc(value || '—')}</dd>`;
const abortError = error => error?.name === 'AbortError';
let meta, baskets, storageKey, request, machine, liveViewer, detailViewer, detailPreviewAbort, modal, itemModal, lightbox, controller, workbenchUI;
let serial = 0, saving = false, cartMemoryOnly = false, detailSelectedIndex = 0;
let detailPhotos = [], detailPhotoIndex = 0;
let editingParcelId = '', detailMcpCandidates = null, lastMcpLoginResult = null, activeQrSession = null, qrPollTimer = null;
let activeDiscipline = 'mechanical', activeMode = 'machining', hasSavedDiscipline = false, gerberState = null, gerberSeq = 0;
let itemImageState = { targetKey: '', images: [] }, imageUploadSeq = 0, lastImageScope = '';
const defaultModeFor = disc => disc === 'mechanical' ? 'machining' : disc === 'hardware' ? 'pcb' : 'simple';
try {
  const savedDisc = localStorage.getItem('gitpolar.procurement.discipline');
  if (disciplines.some(d => d.id === savedDisc)) {
    activeDiscipline = savedDisc;
    activeMode = defaultModeFor(savedDisc);
    hasSavedDiscipline = true;
  }
} catch { /* 隐私模式下沿用默认专业。 */ }
function canSubmitAnyTeam() {
  return Boolean(meta?.user?.superAdmin || projectManager() || meta?.myRoles?.some(row => row.role === 'lead'));
}
function ownTeams() {
  if (!meta) return [];
  const ids = meta.myRoles.filter(row => !meta.rosterEnabled || ['member', 'lead'].includes(row.role)).map(row => row.teamId);
  return meta.teams.filter(team => ids.includes(team.id));
}
function allowedDisciplineIds() {
  if (!meta || canSubmitAnyTeam()) return disciplines.map(d => d.id);
  const mine = ownTeams();
  if (!mine.length || mine.some(t => !disciplines.some(d => d.teamName === t.name))) {
    return disciplines.map(d => d.id);
  }
  return disciplines.filter(d => mine.some(t => t.name === d.teamName)).map(d => d.id);
}
function enforceAllowedDiscipline() {
  const allowed = allowedDisciplineIds();
  if (allowed.length && !allowed.includes(activeDiscipline)) {
    activeDiscipline = allowed[0];
    activeMode = defaultModeFor(activeDiscipline);
  }
}
function syncDisciplineTeam() {
  if (!meta || !baskets) return;
  const draft = cart();
  if (draft.requestId || draft.items.length) return;
  const targetTeamName = disciplines.find(d => d.id === activeDiscipline)?.teamName;
  if (!targetTeamName) return;
  const match = applicantTeams().find(t => t.name === targetTeamName);
  if (match && draft.teamId !== match.id) {
    draft.teamId = match.id;
    remember();
  }
}
function setDiscipline(disc, mode) {
  const allowed = allowedDisciplineIds();
  const nextDisc = disciplines.some(d => d.id === disc) ? disc : 'mechanical';
  if (allowed.length && !allowed.includes(nextDisc)) {
    notify('组员只能发起本组采购；跨组采购请由组长或管理员发起。', true);
    return;
  }
  activeDiscipline = nextDisc;
  activeMode = mode || defaultModeFor(activeDiscipline);
  hasSavedDiscipline = true;
  gerberSeq++;
  gerberState = null;
  imageUploadSeq++;
  resetItemImages('', []);
  try { localStorage.setItem('gitpolar.procurement.discipline', activeDiscipline); } catch {}
  syncDisciplineTeam();
}
const filters = { q: '', state: '', mine: false };
const progressFilters = { stage: '', teamId: '', q: '', mine: false, hideStocked: false, viewMode: 'requests' };
const trashFilters = { q: '', type: '', mine: false };
const progressExpandedIds = new Set();
let stockQuery = '', stockKind = '';
function notify(message, error = false) {
  const box = $('#notice');
  box.hidden = false;
  box.classList.toggle('error', error);
  box.innerHTML = `<span>${esc(message)}</span><button type="button" data-do="dismiss" aria-label="关闭提示">${icon('close')}</button>`;
  if (error) box.scrollIntoView({ block: 'nearest' });
}
async function fetchChecked(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options });
  if (response.ok) return response;
  const payload = await response.json().catch(() => null);
  const message = payload?.error?.message || payload?.error || payload?.message || response.statusText;
  const error = new Error(`HTTP ${response.status} · ${message || '请求失败'}`);
  error.status = response.status;
  throw error;
}
async function api(path, { method = 'GET', data, signal } = {}) {
  const response = await fetchChecked(base + path, { method, signal,
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }) });
  return response.status === 204 ? {} : response.json();
}
function projectManager() { return Boolean(meta?.projectManager); }
function hasRole(role) {
  return projectManager() || meta.myRoles.some(row => row.role === role);
}
function leadsTeam(teamId) {
  return meta.myRoles.some(row=>row.role==='lead' && row.teamId===teamId);
}
function applicantTeams() {
  if (canSubmitAnyTeam()) return meta.teams;
  return ownTeams();
}
function teamField(current, editable = true) {
  const teams = applicantTeams();
  const anyTeam = canSubmitAnyTeam();
  const mine = ownTeams();
  const fallbackId = teams.length === 1 ? teams[0].id : (mine.length === 1 && teams.some(t => t.id === mine[0].id) ? mine[0].id : '');
  const id = teams.some(team => team.id === current) ? current : fallbackId;
  const leads = teamId => meta.leads.filter(row => row.teamId === teamId).map(row => row.name).join('、') || '待管理员指定';
  if (!editable || teams.length <= 1) {
    const team = editable ? teams[0] : meta.teams.find(team => team.id === current);
    return '<div class="field full"><span>所属组 / 审核组长</span><strong>' +
      esc(team ? team.name + ' · ' + leads(team.id) : '待匹配所属组') + '</strong>' +
      (team ? '' : '<small>' + esc(meta.membership?.notice || '可先保存草稿，匹配本人所属组后提交。') + '</small>') + '</div>' +
      (editable ? `<input type="hidden" name="teamId" value="${esc(id)}">` : '');
  }
  return field(anyTeam ? '目标采购车组 / 审核组长' : '所属组 / 审核组长',
    '<select name="teamId">' + option('', anyTeam ? '选择目标采购车组' : '选择本人所属组', id) +
    teams.map(team => option(team.id,team.name + ' · ' + leads(team.id),id)).join('') + '</select>', true);
}
const freshCart = () => ({title:'', teamId:'', notes:'', images:[], supersedesRequestId:'', supersedesTitle:'', supersedesUpdatedAt:'', items:[]});
const cart = () => {
  const c = baskets.drafts[baskets.active];
  if (c && !Array.isArray(c.images)) c.images = [];
  return c;
};
function remember() {
  navigation.setCartCount(cart().items.length);
  try {
    const cleanDrafts = Object.fromEntries(Object.entries(baskets.drafts).map(([k, d]) => [
      k,
      { ...d, images: (d.images || []).filter(img => img?.id && !img.uploading).map(({ id, name, size, mimeType }) => ({ id, name, size, mimeType })) },
    ]));
    sessionStorage.setItem(storageKey, JSON.stringify({ ...baskets, drafts: cleanDrafts }));
  }
  catch { cartMemoryOnly = true; }
}
function loadCart() {
  storageKey = cartStorageKey(meta);
  baskets = readStoredCart(storageKey) || { active: 'local', drafts: { local: freshCart() } };
  remember();
}
function upsertLine(item, key) {
  const items = cart().items;
  if (key) {
    const i = items.findIndex(it => it._key === key);
    if (i < 0) throw new Error('购物车中的原条目已移除。');
    items[i] = { ...items[i], ...item, _key: key };
  } else items.push({ ...item, _key: toKey() });
  remember();
}
function sendLine(it) {
  const output = {};
  for (const key of ['id', 'kind', 'discipline', 'vendor', 'category', 'name', 'spec', 'note', 'quantity', 'unit', 'unitPriceCents', 'url', 'material', 'process', 'fileId', 'drawingFileId', 'archiveFileId', 'threads', 'plainHoles', 'meta']) {
    if (it[key] != null && it[key] !== '') output[key] = it[key];
  }
  const imgIds = Array.isArray(it.images)
    ? it.images.filter(img => img?.id).map(img => img.id)
    : (Array.isArray(it.imageFileIds) ? it.imageFileIds.filter(Boolean) : []);
  output.imageFileIds = imgIds;
  return output;
}
function revokePreviewUrls(list) {
  for (const img of (list || [])) {
    if (img?.previewUrl) { try { URL.revokeObjectURL(img.previewUrl); } catch {} }
  }
}
function resetItemImages(targetKey = '', initial = []) {
  revokePreviewUrls(itemImageState.images);
  itemImageState = {
    targetKey: targetKey || '',
    images: (initial || []).filter(img => img?.id).map(({ id, name, size, mimeType }) => ({ id, name: name || '参考图片', size, mimeType })),
  };
}
function activeItemImageList() {
  if ($('#machine-form') && machine) {
    if (!Array.isArray(machine.images)) machine.images = [];
    return machine.images;
  }
  return itemImageState.images;
}
function refreshImageSlot(scope) {
  const slotId = scope === 'request' ? '#request-images-slot' : '#item-images-slot';
  const slot = $(slotId);
  if (!slot) return;
  const hadFocus = slot.contains(document.activeElement);
  const images = scope === 'request' ? (cart()?.images || []) : activeItemImageList();
  slot.innerHTML = renderImageUploader({
    scope,
    images,
    compact: scope === 'request',
    esc,
    icon,
    fileUrl,
  });
  if (hadFocus) {
    lastImageScope = scope;
    slot.querySelector('[data-image-dropzone]')?.focus?.({ preventScroll: true });
  }
}
function flow(state) {
  const steps = [['draft','组员提交采购'], ['submitted','组长审批'], ['approved','采购审批'], ['ordered','待入库 · 拍照入库']];
  if (state === 'received') state = 'ordered';
  const active = state === 'stocked' ? steps.length : steps.findIndex(([s]) => s === state);
  return `<ol class="flow" aria-label="采购流程">${steps.map(([, name], i) => `<li${i === active ? ' aria-current="step"' : ''} class="${i < active ? 'done' : ''}">${i < active ? icon('check') : ''}${name}</li>`).join('')}</ol>`;
}
function route() {
  const [name, arg, extra] = location.hash.slice(1).split('?')[0].split('/');
  if (extra !== undefined) return { name: 'unknown' };
  try { return { name: name || 'submit', key: arg ? decodeURIComponent(arg) : '' }; }
  catch { return { name: 'unknown' }; }
}
function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }
function stopQrPolling() {
  if (qrPollTimer) {
    clearTimeout(qrPollTimer);
    qrPollTimer = null;
  }
}

function updateQrSlotInPlace() {
  const slot = $('#cainiao-qr-slot');
  if (!slot) return;
  slot.innerHTML = activeQrSession ? renderQrSessionWidget(activeQrSession, { esc, icon }) : '';
}

function startQrPolling() {
  stopQrPolling();
  const pollOnce = async () => {
    qrPollTimer = null;
    if (!['permissions', 'members', 'cainiao'].includes(route().name)) return;
    try {
      const res = await api('/mcp/qr-session');
      if (res.status === 'authenticated') {
        activeQrSession = null;
        updateQrSlotInPlace();
        notify(res.message || '扫码登录成功！正在自动全量同步菜鸟包裹与快递信息…');
        try {
          const syncRes = await api('/mcp/sync', { method: 'POST', data: {} });
          if (syncRes.warnings?.length && !syncRes.freshSyncedCount && !syncRes.visibleCount) {
            notify(`扫码已保存，但抓取提示：${syncRes.warnings[0]}`, true);
          } else {
            notify(`扫码授权成功！已全量同步包裹并自动匹配采购快递 ${syncRes.visibleCount ?? syncRes.matchedParcels} 件（无站内发起记录的包裹已自动隐藏）。`);
          }
        } catch (syncErr) {
          notify(`扫码授权已保存，自动同步提示：${syncErr.message}`, true);
        }
        await render();
        return;
      }
      if (res.active) {
        activeQrSession = res;
        updateQrSlotInPlace();
        qrPollTimer = setTimeout(pollOnce, 2500);
        return;
      }
      activeQrSession = res.status === 'expired' ? res : null;
      updateQrSlotInPlace();
    } catch {
      qrPollTimer = setTimeout(pollOnce, 4000);
    }
  };
  qrPollTimer = setTimeout(pollOnce, 2500);
}

function stopViews() {
  stopQrPolling();
  workbenchUI?.dispose();
  controller?.abort();
  detailPreviewAbort?.abort();
  detailPreviewAbort = null;
  detailViewer?.dispose();
  detailViewer = null;
  liveViewer?.dispose();
  liveViewer = null;
  if (dialog.open) closePreview();
}
function authGate() {
  stopViews();
  imageUploadSeq++;
  lastImageScope = '';
  resetItemImages('');
  meta = null; machine = null; baskets = null; request = null;
  $('#tabs').hidden = $('#admin-link').hidden = $('#identity').hidden = true;
  const loginUrl='/login/?returnTo='+encodeURIComponent(location.pathname+location.search+location.hash);
  view.innerHTML = `<section class="gate">${icon('lock')}<h1>使用飞书登录采购工作区</h1><p>点击生成二维码，用飞书扫码确认后自动进入。</p><div class="actions">${btnLink(loginUrl,'飞书扫码登录',null,true)}</div></section>`;
  view.setAttribute('aria-busy', 'false');
}
async function boot() {
  const turn = ++serial;
  stopViews();
  view.setAttribute('aria-busy', 'true');
  view.innerHTML = loading('正在验证登录状态…');
  try {
    const nextSession = await (await fetchChecked('/api/session')).json();
    if (turn !== serial) return;
    if (!nextSession.user) { authGate(); return; }
    const nextMeta = await api('/meta');
    if (turn !== serial) return;
    if (meta && (meta.user.id !== nextMeta.user.id || meta.user.username !== nextMeta.user.username)) {
      imageUploadSeq++;
      lastImageScope = '';
      resetItemImages('');
      machine = null;
      request = null;
      cartMemoryOnly = false;
      Object.assign(filters, { q: '', state: '', mine: false });
      stockQuery = stockKind = remoteQuery = '';
      remotePages = [''];
      $('#notice').hidden = true;
    }
    meta = nextMeta;
    loadCart();
    if (!hasSavedDiscipline) {
      const mine = ownTeams();
      if (mine.length === 1) {
        const matchedDisc = disciplines.find(d => d.teamName === mine[0].name);
        if (matchedDisc) {
          activeDiscipline = matchedDisc.id;
          activeMode = defaultModeFor(matchedDisc.id);
        }
      }
    }
    enforceAllowedDiscipline();
    syncDisciplineTeam();
    $('#identity').hidden = false;
    $('#admin-link').hidden = !projectManager();
    navigation.update(meta);
    const name = meta.user.name || meta.user.username;
    $('#username').textContent = name;
    $('#avatar').textContent = Array.from(name)[0]?.toUpperCase() || 'U';
    $('#identity').title = `${name} · ${meta.user.superAdmin ? '超级管理员' : projectManager() ? '网站管理员' : meta.procurementChief && meta.cainiaoManager ? '采购负责人 · 菜鸟驿站负责人' : meta.procurementChief ? '采购负责人' : meta.cainiaoManager ? '菜鸟驿站负责人' : hasRole('lead') ? '组长' : '成员'}`;
    await render();
  } catch (error) {
    if (turn !== serial) return;
    if (error.status === 401) { authGate(); return; }
    meta = null;
    $('#tabs').hidden = $('#admin-link').hidden = $('#identity').hidden = true;
    showFailure(error, 'boot');
  }
}
function showFailure(error, retry = 'reload') {
  view.innerHTML = `<div class="panel">${empty('alert', '页面加载失败', error.message, `<button class="btn" data-do="${retry}">${icon('refresh')}重新加载</button>`)}</div>`;
  view.setAttribute('aria-busy', 'false');
}
async function render() {
  if (!meta) return;
  const turn = ++serial;
  stopViews();
  controller = new AbortController();
  const signal = controller.signal;
  const { name, key } = route();
  const tab = ({
    material: 'submit', standard: 'submit', machining: 'submit', import: 'submit', cart: 'submit', 'batch-part': 'submit',
    quote: 'requests', reports: 'requests', request: 'requests', cainiao: 'requests', members: 'permissions', inventory: 'warehouse'
  })[name] || name;
  const label = navigation.select(tab);
  document.title = `${name === 'request' ? '申请详情' : name === 'cainiao' ? '菜鸟驿站同步' : name === 'inventory' ? '库存查询' : label || '采购工作区'} · gitpolar`;
  if (name !== 'request') { editingParcelId = ''; detailMcpCandidates = null; }
  request = null;
  view.setAttribute('aria-busy', 'true');
  try {
    if (name === 'requests') await requestsPage(signal);
    else if (name === 'trash') await trashPage(signal);
    else if (name === 'progress') await progressPage(signal);
    else if (name === 'cainiao') await cainiaoPage(signal);
    else if (name === 'inbox') await inboxPage(signal);
    else if (name === 'reports') await reportsPage(signal);
    else if (name === 'request' && key) await detailPage(key, signal);
    else if (name === 'inventory') await inventoryPage(signal);
    else if (name === 'permissions' || name === 'members') await permissionsPage(signal);
    else if (name === 'cart') cartPage();
    else if (name === 'import') workbenchUI.importPage();
    else if (name === 'quote' && key) await quoteUI.page(key, signal);
    else if (name === 'batch-part' && key) {
      const item = workbenchUI.stageItem(key);
      if (!item) throw new Error('待提交清单中找不到此零件。');
      await machiningPage(item, signal);
    }
    else if (['submit', 'material', 'standard', 'machining'].includes(name)) {
      const item = key ? cart().items.find(it => it._key === key) : null;
      if (key && !item) throw new Error('当前采购单中找不到此条目。');
      const allowed = allowedDisciplineIds();
      if (name === 'machining' && allowed.includes('mechanical')) {
        activeDiscipline = 'mechanical';
        activeMode = 'machining';
        syncDisciplineTeam();
        await machiningPage(item, signal);
      } else if (item) {
        const target = resolveEditTarget(item);
        activeDiscipline = allowed.includes(target.discipline) ? target.discipline : (allowed[0] || target.discipline);
        activeMode = activeDiscipline === target.discipline ? target.mode : defaultModeFor(activeDiscipline);
        if (gerberState?.targetKey !== (item._key || '')) { gerberSeq++; gerberState = null; }
        if (itemImageState.targetKey !== (item._key || '')) { imageUploadSeq++; resetItemImages(item._key || '', item.images || []); }
        if (activeDiscipline === 'mechanical' && activeMode === 'machining') await machiningPage(item, signal);
        else submitPage(item);
      } else {
        if (gerberState?.targetKey) { gerberSeq++; gerberState = null; }
        if (itemImageState.targetKey) { imageUploadSeq++; resetItemImages('', []); }
        if (activeMode === 'batch') activeMode = defaultModeFor(activeDiscipline);
        if (name === 'standard' && allowed.includes('mechanical')) { activeDiscipline = 'mechanical'; activeMode = 'standard'; }
        else if (name === 'material' && activeDiscipline === 'mechanical' && activeMode === 'machining') activeMode = 'standard';
        enforceAllowedDiscipline();
        syncDisciplineTeam();
        if (name === 'submit' && activeDiscipline === 'mechanical' && activeMode === 'machining') await machiningPage(null, signal);
        else submitPage(null);
      }
    } else view.innerHTML = empty('list', '找不到此页面', '可以从发起采购或工作台继续。', btnLink('#submit', '发起采购', 'plus', true) + btnLink('#requests', '采购工作台', 'list'));
  } catch (error) {
    if (turn !== serial || abortError(error)) return;
    if (error.status === 401) { authGate(); return; }
    showFailure(error);
  } finally { if (turn === serial) view.setAttribute('aria-busy', 'false'); }
}
function searchBox(value, label) {
  return `<label class="search-box">${icon('search')}<input name="q" type="search" maxlength="200" value="${esc(value)}" aria-label="${esc(label)}" placeholder="${esc(label)}"></label>`;
}
async function requestsPage(signal) { await workbenchUI.requestsPage(signal); }

async function trashPage(signal) {
  view.innerHTML = loading('正在读取采购单回收站…');
  const qs = new URLSearchParams();
  if (trashFilters.q) qs.set('q', trashFilters.q);
  if (trashFilters.type) qs.set('type', trashFilters.type);
  if (trashFilters.mine) qs.set('mine', '1');
  const data = await api('/trash' + (qs.size ? '?' + qs : ''), { signal });
  if (signal.aborted) return;
  navigation.setTrashCount(data.count);
  const rows = data.requests || [];
  const retention = data.retentionDays || 30;
  const filterBar = `<form id="trash-filter-form" class="panel panel-body pc-flow-filter-bar">
    <label class="search-box pc-flow-search">${icon('search')}<input name="q" type="search" maxlength="200" value="${esc(trashFilters.q)}" placeholder="搜索回收站中的采购单标题、物料名、提交人或撤销原因…"></label>
    <select name="type" aria-label="移入类型">
      ${option('', '全部类型', trashFilters.type)}
      ${option('withdraw', '已撤销', trashFilters.type)}
      ${option('superseded', '已被顶掉', trashFilters.type)}
    </select>
    <label class="pc-flow-check"><input type="checkbox" name="mine" value="1"${trashFilters.mine ? ' checked' : ''}>仅看我提交的</label>
    <button class="btn compact" type="submit">筛选</button>
    ${(trashFilters.q || trashFilters.type || trashFilters.mine) ? '<button type="button" class="btn compact" data-do="reset-trash-filters">重置</button>' : ''}
  </form>`;
  const listHtml = rows.length
    ? panel(`回收站采购单（${rows.length}）`, 'trash', table(
        ['采购单与包含物料', '移入原因 / 原状态', '提交人 / 移入时间', '30 天自动清理', '操作'],
        rows.map(row => {
          const isSuperseded = row.trashType === 'superseded';
          const typeBadge = isSuperseded ? badge('已被顶掉', 'purple') : badge('已撤销', 'amber');
          const origBadge = badge(`原状态：${labels[row.state] || row.state}`);
          const days = Number(row.remainingDays ?? 0);
          const expiryTone = days <= 3 ? 'red' : days <= 7 ? 'amber' : '';
          const expiryLabel = days > 0 ? `剩余 ${days} 天清理` : '即将自动清理';
          const canManage = canManageTrashRow(row);
          const replacedLink = row.supersededById
            ? `<div class="subline">替代新单：<a href="${esc(reqHash(row.supersededById))}">${esc(row.supersededByTitle || '查看新采购单')} ›</a></div>`
            : '';
          return `<tr>
            <td><div class="pc-visual-cell">${renderBatchThumb(row, { esc })}<div class="pc-item-rich">
              <div class="pc-item-head"><a class="item-name" href="${esc(reqHash(row.id))}">${esc(row.title)}</a><span class="subline">${esc(row.itemCount)} 项 · ${row.totalCents ? money(row.totalCents) : '待核价'}</span></div>
              ${renderBatchItemsDigest(row, { esc })}
            </div></div></td>
            <td>
              <div class="pc-item-tags">${typeBadge}${origBadge}</div>
              ${row.trashReason ? `<div class="subline">${esc(row.trashReason)}</div>` : ''}
              ${replacedLink}
            </td>
            <td>
              <div><strong>${esc(row.applicantName)}</strong> · ${esc(row.teamName)}</div>
              <div class="subline">移入人：${esc(row.trashedByName || '—')}</div>
              <div class="subline">${esc(time(row.trashedAt))}</div>
            </td>
            <td>
              <div>${badge(expiryLabel, expiryTone)}</div>
              <div class="subline">到期：${esc(time(row.expiresAt))}</div>
            </td>
            <td><div class="buttons">
              <a class="btn compact" href="${esc(reqHash(row.id))}">查看</a>
              ${canManage ? `<button type="button" class="btn compact primary" data-do="restore-trash-row" data-id="${esc(row.id)}" data-title="${esc(row.title)}">恢复订单</button>` : ''}
              ${canManage ? `<button type="button" class="btn compact danger" data-do="purge-trash-row" data-id="${esc(row.id)}" data-title="${esc(row.title)}">彻底删除</button>` : ''}
            </div></td>
          </tr>`;
        })
      ))
    : `<div class="panel">${empty('trash', '回收站为空', '撤销的采购单或被新单顶掉的旧采购单会保留在这里，30 天内可随时恢复，也可手动彻底删除。', btnLink('#requests', '返回采购工作台', 'list', true) + btnLink('#submit', '发起新采购', 'plus'))}</div>`;
  view.innerHTML = title(
    '采购单回收站',
    `已撤销或被新采购单顶掉的订单会在此保留 ${retention} 天，到期后系统自动彻底清理；期间可随时恢复或手动删除。`,
    btnLink('#requests', '返回采购工作台', 'back') + refreshButton
  ) + `<div class="stack">${filterBar}${listHtml}</div>`;
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
}

async function progressPage(signal) {
  view.innerHTML = loading('正在读取全队采购总流程与菜鸟驿站物流进度…');
  const qs = new URLSearchParams();
  if (progressFilters.stage) qs.set('stage', progressFilters.stage);
  if (progressFilters.teamId) qs.set('teamId', progressFilters.teamId);
  if (progressFilters.q) qs.set('q', progressFilters.q);
  if (progressFilters.mine) qs.set('mine', '1');
  if (progressFilters.hideStocked) qs.set('hideStocked', '1');
  const overview = await api('/progress-overview' + (qs.size ? '?' + qs : ''), { signal });
  if (signal.aborted) return;
  view.innerHTML = renderProgressOverviewPage({
    overview,
    meta,
    filters: progressFilters,
    expandedIds: progressExpandedIds,
    esc,
    icon,
    money,
    time,
    badge,
    option,
    reqHash,
    refreshButton,
  });
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
}

function requestTable(rows) {
  return table(['批次截图与包含物料（点击整行查看详情）', '所属组 / 申请人', '明细与预算', '整批进度追踪 / 入库情况', '更新时间'], rows.map(row =>
    `<tr class="pc-clickable-row" data-row-href="${esc(reqHash(row.id))}" tabindex="0">
      <td><div class="pc-visual-cell">${renderBatchThumb(row, { esc })}<div class="pc-item-rich"><a class="item-name" href="${reqHash(row.id)}">${esc(row.title)}</a>${renderBatchItemsDigest(row, { esc })}</div></div></td>
      <td><div><strong>${esc(row.applicantName)}</strong></div><div class="subline">${esc(row.teamName)}</div></td>
      <td class="num"><div><strong>${esc(row.itemCount)} 项</strong></div><div class="subline">${row.totalCents ? money(row.totalCents) : '待核价'}</div></td>
      <td>${renderBatchProgressCell(row, { esc })}</td>
      <td class="num">${esc(time(row.updatedAt))}</td>
    </tr>`));
}
async function inboxPage(signal) {
  const {requests, arrivedRequests = []} = await api('/inbox',{signal});
  if (signal.aborted) return;
  navigation.setPendingCount(requests.length);
  const leadRows = requests.filter(r => r.state === 'submitted');
  const chiefRows = requests.filter(r => r.state === 'approved');
  const sections = [];
  if (leadRows.length) sections.push(panel(`待我组长审批（初审） · ${leadRows.length}`, 'team', requestTable(leadRows), '<span class="muted">通过后自动转交采购总负责人</span>'));
  if (chiefRows.length) sections.push(panel(`待我采购审批（二审） · ${chiefRows.length}`, 'check', requestTable(chiefRows), '<span class="muted">通过后整单自动进入「入库管理 → 待入库」</span>'));
  if (arrivedRequests.length) sections.push(panel(`包裹已到菜鸟驿站 · 待领件拍照入库 · ${arrivedRequests.length}`, 'truck', requestTable(arrivedRequests), btnLink('/warehouse/#pending', '去入库管理拍照入库', 'stock')));
  const cainiaoMcpBtn = meta.cainiaoManager ? btnLink('#permissions', '菜鸟驿站同步', 'truck') : '';
  view.innerHTML = title('我的待办', '组长初审 → 采购审批 → 菜鸟驿站订单追踪与取件码提示 → 拍照入库。', cainiaoMcpBtn + refreshButton) +
    (sections.length ? `<div class="stack">${sections.join('')}</div>` : empty('check', '当前没有待处理的审批或到货包裹', '组员提交本组采购、组长初审通过或菜鸟包裹到站后会自动出现在这里。', btnLink('#progress', '查看采购流程进度', 'truck', true) + btnLink('#requests', '查看全部采购单', 'list')));
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
}

async function cainiaoPage(signal) {
  view.innerHTML = loading('正在读取已匹配采购快递与菜鸟同步状态…');
  const canSeeMcpStatus = Boolean(meta?.cainiaoManager || meta?.procurementChief || projectManager());
  const [status, pkgRes] = await Promise.all([
    canSeeMcpStatus ? api('/mcp/status', { signal }).catch(() => null) : Promise.resolve(null),
    api('/mcp/packages', { signal }),
  ]);
  if (signal.aborted) return;
  if (status?.activeQrSession?.active) activeQrSession = status.activeQrSession;
  view.innerHTML = renderCainiaoMcpPage({
    status,
    packages: pkgRes.packages || [],
    meta,
    loginResult: lastMcpLoginResult,
    qrSession: activeQrSession,
    esc,
    icon,
    time,
  });
  if (meta?.cainiaoManager && activeQrSession?.active) startQrPolling();
}
async function reportsPage(signal) {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const reportView = params.get('view') === 'requests' ? 'requests' : 'items';
  const apiParams = new URLSearchParams(params);
  apiParams.delete('view');
  const {requests, items = []} = await api('/reports?' + apiParams,{signal});
  if (signal.aborted) return;
  const teams = projectManager() || meta.procurementChief ? meta.teams : meta.teams.filter(t=>leadsTeam(t.id));
  const controls = '<form id="report-filter" class="panel-body actions">' +
    (reportView === 'requests' ? '<input type="hidden" name="view" value="requests">' : '') +
    field('所属组','<select name="teamId">' + option('','全部可见车组') + teams.map(t=>option(t.id,t.name,params.get('teamId'))).join('') + '</select>') +
    field('采购类别','<select name="category">' + option('','全部类别') + categoryOptions(params.get('category')) + '</select>') +
    field('状态','<select name="state">' + option('','全部状态') + meta.states.filter(s=>s!=='draft').map(s=>option(s,labels[s],params.get('state'))).join('') + '</select>') +
    field('起始日期','<input type="date" name="from" value="'+esc(params.get('from'))+'">') +
    field('结束日期','<input type="date" name="to" value="'+esc(params.get('to'))+'">') +
    '<button class="btn">筛选</button></form>';
  const downloads = ['xlsx','docx'].map(format=>{
    const query = new URLSearchParams(apiParams); query.set('format',format);
    return btnLink(base+'/reports/export?'+query,format==='xlsx'?'导出 Excel (.xlsx)':'导出 Word (.docx)','file');
  }).join('');
  const itemsHash = (() => { const q = new URLSearchParams(apiParams); return '#reports' + (q.size ? '?' + q : ''); })();
  const reqsHash = (() => { const q = new URLSearchParams(apiParams); q.set('view', 'requests'); return '#reports?' + q; })();
  const modeSwitch = `<div class="pc-view-switch">
    <a class="btn compact${reportView === 'items' ? ' primary' : ''}" href="${esc(itemsHash)}">物料明细总表（${items.length}）</a>
    <a class="btn compact${reportView === 'requests' ? ' primary' : ''}" href="${esc(reqsHash)}">按申请批次（${requests.length}）</a>
  </div>`;
  const reportItemsTable = rows => table(
    ['所属组 / 申请人', '采购批次 / 状态', '物料与规格', '单件备注', '数量 / 预算', '入库情况'],
    rows.map(row => {
      const inbound = row.receivedAt
        ? `${badge('已入库', 'green')}<div class="subline">${esc(row.receivedBy || '—')} · ${esc(time(row.receivedAt))}${row.stockLocation ? ' · ' + esc(row.stockLocation) : ''}</div>`
        : ['ordered', 'received'].includes(row.state) ? badge('待入库', 'blue') : badge('未入库');
      const totalCents = Number(row.quantity || 0) * Number(row.unitPriceCents || 0);
      return `<tr class="pc-clickable-row" data-row-href="${esc(reqHash(row.requestId))}" tabindex="0">
        <td><div><strong>${esc(row.teamName)}</strong></div><div class="subline">${esc(row.applicantName)} · ${esc(time(row.createdAt))}</div></td>
        <td><div><a href="${esc(reqHash(row.requestId))}"><strong>${esc(row.title)}</strong></a></div><div class="subline">${stateBadge(row.state)}</div></td>
        <td>
          <div class="pc-item-head"><strong>${esc(row.name)}</strong>${badge(row.category)}${row.vendor ? badge(row.vendor, 'blue') : ''}</div>
          ${row.spec ? `<div class="pc-item-spec">${esc(row.spec.slice(0, 140))}${row.spec.length > 140 ? '…' : ''}</div>` : ''}
        </td>
        <td class="pc-note-cell">${row.note ? `<div class="pc-note-text" title="${esc(row.note)}">${esc(row.note)}</div>` : '<span class="muted">—</span>'}</td>
        <td class="num"><div><strong>${esc(row.quantity)} ${esc(row.unit)}</strong></div><div class="subline">${row.unitPriceCents ? `${money(row.unitPriceCents)} · 计 ${money(totalCents)}` : '待核价'}</div></td>
        <td>${inbound}</td>
      </tr>`;
    })
  );
  const totalBudget = requests.reduce((n, r) => n + r.totalCents, 0);
  const content = reportView === 'items'
    ? (items.length ? reportItemsTable(items) : empty('list','没有符合条件的物料明细','可更改类别、状态或日期。'))
    : (requests.length ? requestTable(requests) : empty('list','没有符合条件的申请','可更改类别、状态或日期。'));
  view.innerHTML = `<div class="breadcrumb"><a href="#requests">${icon('back')} 返回采购工作台</a></div>` +
    title('采购汇总与导出','按所属组、类别、状态和日期查看物料明细总表（含单件备注）并导出 Excel / Word 采购表。',downloads) +
    panel('筛选','search',controls) + panel(`${requests.length} 张申请 · ${items.length} 条物料 · 已填预算 ${money(totalBudget)}`,'list', content, modeSwitch);
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
}

function supersedeControlHtml(draft, editing) {
  if (editing) return '';
  if (draft.supersedesRequestId) {
    return `<div class="field full"><div class="info pc-supersede-banner"><span>提交或保存后，将自动顶掉原采购单「<strong>${esc(draft.supersedesTitle || draft.supersedesRequestId)}</strong>」并将其移入回收站（30 天内可恢复）。</span><button type="button" class="text-btn" data-do="clear-supersede">取消顶掉</button></div><input type="hidden" name="supersedesRequestId" value="${esc(draft.supersedesRequestId)}"></div>`;
  }
  const revocable = meta?.revocableRequests || [];
  if (!revocable.length) return '';
  return field('顶掉已有采购单（选填）',
    `<select name="supersedesRequestId">${option('', '不顶掉（作为全新采购单）', draft.supersedesRequestId)}${revocable.map(r => option(r.id, `${r.title}（${labels[r.state] || r.state} · ${r.itemCount}项）`, draft.supersedesRequestId)).join('')}</select>`,
    true, '如本次下单是为了替代之前提交的旧单，可选中旧单；新单生成后旧单自动进入回收站。');
}

function inlineSubmissionPanel(compact = false) {
  const draft = cart(), editing = draft.requestId != null;
  const count = draft.items.length, total = draft.items.reduce((sum, it) => sum + (it.unitPriceCents || 0) * it.quantity, 0);
  const listHtml = count
    ? `<div class="pc-draft-items">${draft.items.map((it, i) => {
        const summary = formatItemMetaSummary(it);
        const editHref = it.kind === 'machining' ? `#machining/${enc(it._key)}` : `#submit/${enc(it._key)}`;
        const imgs = (it.images || []).filter(img => img?.id);
        const imgStrip = imgs.length
          ? `<div class="pc-draft-thumbs">${imgs.slice(0, 4).map((img, imgIdx) => `<button type="button" class="pc-mini-thumb-btn" data-do="view-cart-item-image" data-index="${i}" data-img-index="${imgIdx}" title="${esc(img.name || '查看大图')}"><img src="${esc(fileUrl(img.id))}" alt="${esc(img.name || '附图')}" loading="lazy"></button>`).join('')}${imgs.length > 4 ? `<span class="badge">+${imgs.length - 4}</span>` : ''}</div>`
          : '';
        return `<div class="pc-draft-row">
          <div class="pc-draft-main">
            <div class="pc-draft-name"><strong>${esc(it.name)}</strong> ${badge(itemCategory(it))} <span class="num">${esc(it.quantity)} ${esc(it.unit)}</span></div>
            ${summary ? `<div class="subline">${esc(summary)}</div>` : ''}
            ${it.spec && !summary ? `<div class="subline">${esc(it.spec.slice(0, 120))}</div>` : ''}
            ${it.note ? `<div class="subline pc-note-inline"><strong>单件备注：</strong>${esc(it.note)}</div>` : ''}
            <div class="subline">${it.fileId ? `<a class="badge blue pc-badge-link" href="${esc(fileUrl(it.fileId))}" download>下载 STEP</a>` : ''}${it.drawingFileId ? `<a class="badge blue pc-badge-link" href="${esc(fileUrl(it.drawingFileId))}" download>下载 DWG</a>` : ''}${it.archiveFileId ? `<a class="badge green pc-badge-link" href="${esc(fileUrl(it.archiveFileId))}" download>Gerber.zip</a>` : ''}${imgs.length ? badge(`附图 ${imgs.length} 张`, 'purple') : ''}${it.threads?.length ? badge(`${it.threads.length} 处攻丝`, 'green') : ''}${it.unitPriceCents ? `<span>单价 ${money(it.unitPriceCents)}</span>` : '<span>待核价</span>'}</div>
            ${imgStrip}
          </div>
          <div class="buttons">
            <a class="text-btn" href="${editHref}">修改</a>
            <button type="button" class="text-btn" data-do="remove-line" data-index="${i}">移除</button>
          </div>
        </div>`;
      }).join('')}</div>`
    : `<div class="pc-draft-empty"><p class="muted">左侧填好物料点「加入本次采购单」后会出现在这里，不同专业/类别可混装在同一单一次提交。</p></div>`;
  const requestImagesSlot = `<div class="field full" id="request-images-slot">${renderImageUploader({
    scope: 'request',
    compact: true,
    images: draft.images || [],
    esc,
    icon,
    fileUrl,
  })}</div>`;
  const form = `<form id="cart-form" class="pc-submit-box">${implicitSubmitGuard}<div class="fields">
    ${supersedeControlHtml(draft, editing)}
    ${field('采购单标题', `<input name="title" value="${esc(draft.title)}" maxlength="200" required placeholder="${esc(defaultRequestTitle(activeDiscipline))}">`, true)}
    ${teamField(draft.teamId, !editing || draft.applicantId === meta.user.id || meta.user.superAdmin || projectManager())}
    ${field(draft.revisionOf ? '本次修复说明' : '申请备注（选填）', `<textarea name="notes" rows="2" maxlength="4000" placeholder="${draft.revisionOf ? '写明本次修正的位置或参数' : '用途说明、期望到货时间等'}">${esc(draft.notes)}</textarea>`, true)}
    ${requestImagesSlot}
    </div>
    <div class="mark-section"><div class="metric"><span>已填预算小计（${count} 项）</span><strong>${money(total)}</strong></div></div>
    <div class="form-foot">
      ${editing || draft.supersedesRequestId ? '<button type="button" class="text-btn" data-do="local-cart">退出当前单</button>' : ''}
      <button type="submit" class="btn" name="intent" value="save"${count ? '' : ' disabled'}>${editing ? '保存修改' : '存为草稿'}</button>
      <button type="submit" class="btn primary" name="intent" value="submit"${count ? '' : ' disabled'}>${icon('check')}${draft.supersedesRequestId ? '提交并顶掉原单' : '提交组长审批'}</button>
    </div></form>`;
  return panel(editing ? `正在修改申请单（${count} 项）` : draft.supersedesRequestId ? `重提顶掉原单（${count} 项）` : `本次采购单（${count} 项）`, 'cart',
    `<div class="panel-body stack">${listHtml}${form}</div>`,
    count && !compact ? `<a class="btn compact" href="#cart">展开清单视图</a>` : '');
}

function submitPage(item) {
  const discTitle = disciplines.find(d => d.id === activeDiscipline)?.title || '发起采购';
  const modeTitle = activeDiscipline === 'hardware' ? (activeMode === 'pcb' ? ' · PCB 打样 / SMT' : ' · 电子元器件')
    : activeDiscipline === 'mechanical' ? ' · 机械标准件 / 型材耗材' : '';
  const formHtml = renderDisciplineForm({
    discipline: activeDiscipline, mode: activeMode, item, gerberState,
    itemImages: itemImageState.images, fileUrl,
    esc, icon, field, option, priceInput, categories
  });
  view.innerHTML = workflowBanner({ meta, canSubmitAny: canSubmitAnyTeam(), ownTeams: ownTeams(), esc, icon }) +
    renderDisciplineHeader({ activeDiscipline, activeMode, allowedIds: allowedDisciplineIds(), esc, icon }) +
    `<div class="layout pc-submit-layout">
      <div class="stack">${bodyPanel((item ? '修改条目 · ' : '') + discTitle + modeTitle, 'plus', formHtml)}</div>
      <div class="stack pc-sticky-cart" id="inline-cart-host">${inlineSubmissionPanel()}</div>
    </div>`;
}

function saveDisciplineForm(form) {
  const key = form.dataset.key || '';
  const original = key ? cart().items.find(it => it._key === key) : null;
  const line = buildDisciplineItem({ form, inputs, safeUrl, cents, original, gerberState, itemImages: itemImageState.images });
  if (!cart().title) cart().title = defaultRequestTitle(line.discipline || activeDiscipline);
  upsertLine(line, key);
  gerberState = null;
  imageUploadSeq++;
  resetItemImages('', []);
  notify(key ? `已更新「${line.name}」。` : `「${line.name}」已加入右侧采购单，可继续添加或直接点右侧「提交组长审批」。`);
  if (key) go('#submit');
  else submitPage(null);
}

const materials = ['铝合金 6061', '铝合金 7075', '碳纤维板', 'FR-4 玻纤板', '不锈钢 304', '45 号钢', '光敏树脂', '尼龙 PA12', 'POM 赛钢', 'PLA / PETG', '黄铜 / 紫铜'];
const surfaces = ['按图纸', '本色', '去毛刺倒角', '阳极氧化（黑）', '阳极氧化（银/红/蓝）', '喷砂阳极氧化', '发黑', '镀锌', '喷粉'];
const threadTypes = ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'M10', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16'];
const maxFileSize = 64 * 1024 * 1024;
const stem = name => name.replace(/\.[^.]+$/, '').normalize('NFC').toLowerCase();
const faceKey = face => `${face.meshIndex}/${face.faceIndex}`;
const faceLabel = face => `网格 ${face.meshIndex + 1} · 面 ${face.faceIndex + 1}`;
function itemHoleMarks(item) {
  return [...(item.threads || []), ...(item.plainHoles || []).map(face => ({ ...face, kind:'plain' }))];
}
function detailSpecs(spec = '') {
  const notes = new Map(), rest = [];
  let surface = '', tolerance = '';
  for (const line of String(spec || '').split('\n')) {
    const match = /^孔备注\[网格 (\d+) · 面 (\d+)\]：(.*)$/.exec(line);
    if (match) notes.set(`${Number(match[1]) - 1}/${Number(match[2]) - 1}`, match[3]);
    else if (line.startsWith('表面处理：') && !surface) surface = line.slice(5);
    else if (line.startsWith('公差要求：') && !tolerance) tolerance = line.slice(5);
    else rest.push(line);
  }
  return { notes, surface, tolerance, spec: rest.join('\n').trim() };
}
function startMachine(item) {
  const it = item || {}, specs = detailSpecs(it.spec);
  return { key: it._key || '', unit:it.unit || '件', basket: baskets.active, step: null, drawing: null, fileId: it.fileId, drawingFileId: it.drawingFileId,
    stepName: it._stepName || '', drawingName: it._drawingName || '', marks: itemHoleMarks(it).map(mark => ({ ...mark })), notes: specs.notes,
    images: (it.images || []).filter(img => img?.id).map(({ id, name, size, mimeType }) => ({ id, name: name || '参考图片', size, mimeType })),
    values: { category:item ? itemCategory(it) : 'CNC', vendor: it.vendor || '', name: it.name || '', spec: specs.spec, note: it.note || '', quantity: it.quantity ?? 1, price: priceInput(it.unitPriceCents),
      material: it.material || '', process: it.process || '', surface: it.meta?.surface || specs.surface, tolerance: it.meta?.tolerance || specs.tolerance }, picked: null, ready: false, skipPreview: Boolean(it.fileId && it._reviewFileId === it.fileId && !itemHoleMarks(it).length) };
}
function viewerPanel(id, initial) {
  const checkedLegend = id === 'model' ? '<span class="swatch checked"></span>已勾选　' : '';
  return `<section class="panel"><div class="panel-head"><h2>${icon('cube')}STEP 模型</h2><span class="muted"><span class="swatch"></span>已标注　${checkedLegend}<span class="swatch picked"></span>当前面</span></div>
    <div class="viewer-stage"><div id="${id}-canvas" class="canvas-host"></div><div id="${id}-status" class="stage-status" role="status">${icon('cube')}<span>${esc(initial)}</span></div></div>
    <div class="viewer-tools" data-viewer="${id}">
      <button class="btn compact" type="button" data-tool="rotate" aria-pressed="true">旋转</button><button class="btn compact" type="button" data-tool="pan" aria-pressed="false">平移</button>
      <button class="btn compact" type="button" data-tool="in" aria-label="放大模型">＋</button><button class="btn compact" type="button" data-tool="out" aria-label="缩小模型">−</button>
      <button class="btn compact" type="button" data-tool="fit">${icon('fit')}适应窗口</button><small>拖动旋转，滚轮缩放</small></div>
    <p id="${id}-meta" class="viewer-meta">模型单位：毫米</p></section>`;
}
function statusText(id, message, error = false) {
  const box = $(`#${id}-status`);
  if (!box) return;
  box.hidden = !message;
  if (message) box.innerHTML = `${icon(error ? 'alert' : 'cube')}<span>${esc(message)}</span>`;
}
function showDimensions(id, info) {
  $(`#${id}-meta`).textContent = `${formatStepDimensions(info.dimensions)}　·　${info.meshCount} 个网格　·　${info.faceCount} 个可标注面`;
}
async function viewerFactory() {
  if (!window.GitpolarProcurementViewer) await import('/procurement-viewer.js');
  if (!window.GitpolarProcurementViewer?.create) throw new Error('请检查 NAS 是否已安装采购预览资源。');
  return window.GitpolarProcurementViewer;
}
function viewerError(error) {
  return /webgl/i.test(error.message) ? '当前浏览器无法启动 WebGL。请启用硬件加速后重新打开模型。' : error.message;
}
function suggest(name, list, value, placeholder) {
  return `<input name="${name}" list="choices-${name}" maxlength="120" value="${esc(value)}" placeholder="${esc(placeholder)}"><datalist id="choices-${name}">${list.map(text => option(text, text)).join('')}</datalist>`;
}
function markList(list, notes, editable) {
  if (!list?.length) return '<p class="muted">还没有孔位标注。</p>';
  return `<ul class="marks">${list.map((face, i) => `<li><div><div class="mark-title"><button type="button" class="text-btn" data-do="${editable ? 'mark-focus' : 'preview-focus'}" data-index="${i}">${esc(faceLabel(face))}</button>${badge(face.kind === 'plain' ? '不攻丝' : face.thread, 'green')}<span>${esc(face.kind === 'plain' ? '' : face.depthMode === 'supplier' ? '攻丝' : face.through ? '贯穿攻丝' : `深 ${face.depthMm} mm`)}</span></div>${notes.get(faceKey(face)) ? `<div class="subline">${esc(notes.get(faceKey(face)))}</div>` : ''}</div>${editable ? `<button type="button" class="text-btn" data-do="mark-remove" data-index="${i}" aria-label="移除${esc(faceLabel(face))}标注">移除</button>` : ''}</li>`).join('')}</ul>`;
}
function reconcileHoleMarks(m, viewer, replacements = []) {
  const changed = new Set(replacements.map(viewer.holeKey));
  const groups = new Map(), notesByHole = new Map();
  for (const mark of m.marks) {
    const note = m.notes.get(faceKey(mark));
    if (!note) continue;
    const key = viewer.holeKey(mark);
    if (!notesByHole.has(key)) notesByHole.set(key, new Set());
    notesByHole.get(key).add(note);
  }
  for (const mark of [...m.marks.filter(mark => !changed.has(viewer.holeKey(mark))), ...replacements]) {
    const key = viewer.holeKey(mark);
    if (!groups.has(key)) groups.set(key, new Map());
    const choices = groups.get(key);
    const spec = JSON.stringify([mark.kind, mark.thread, mark.depthMode, mark.through, mark.depthMm]);
    if (!choices.has(spec)) choices.set(spec, mark);
  }
  const next = Array.from(groups.values()).flatMap(choices => [...choices.values()]);
  if (next.length > 200) throw Error('每个加工件最多可保存 200 处孔位标注。');
  m.conflicts = [];
  for (const [key, choices] of groups) {
    if (choices.size > 1) m.conflicts.push(m.holeLabels.get(key));
    else if (notesByHole.has(key)) m.notes.set(faceKey(choices.values().next().value), [...notesByHole.get(key)].join(' / '));
  }
  m.marks = next;
}
function marksPanel() {
  const m = machine, face = m.picked;
  const prior = face && m.marks.find(mark => liveViewer?.holeKey(mark) === liveViewer?.holeKey(face));
  const plain = !prior || prior.kind === 'plain';
  const value = plain ? 'plain' : prior?.thread || 'plain', custom = !plain && !threadTypes.includes(value);
  return `<div class="panel-head"><h2>${icon('tag')}孔位标注 <span class="counter">${m.marks.length}</span></h2></div><div class="panel-body">
    ${m.conflicts?.length ? `<p class="inline-error" role="alert">孔 ${m.conflicts.join('、')} 的旧标注不一致，请点对应孔位重新选择。</p>` : ''}
    <p class="muted">点孔位选择不攻丝或螺纹规格。攻丝深度由铨洲识别。</p>
    ${face ? `<form id="mark-form" class="mark-section"><div class="mark-title"><strong>${esc(faceLabel(face))}</strong>${badge('当前选中', 'amber')}</div><div class="fields mark-section">
      ${field('孔类型', `<select name="threadType">${option('plain','不攻丝',value)}${threadTypes.map(t => option(t, t, value)).join('')}${option('custom', '自定义规格', custom ? 'custom' : value)}</select>`)}
      <label class="field" id="thread-custom"${custom ? '' : ' hidden'}><span>自定义螺纹</span><input name="custom" maxlength="64" placeholder="例如：M10 × 1.25" value="${esc(custom ? value : '')}"${custom ? ' required' : ' disabled'}></label>
      ${field('孔备注（选填）', `<input name="note" maxlength="160" value="${esc(m.notes.get(faceKey(face)))}" placeholder="例如：从此侧攻丝">`, true)}
    </div><div class="form-foot"><button type="button" class="btn" data-do="mark-cancel">取消选中</button><button class="btn primary">${prior ? '更新标注' : '保存标注'}</button></div></form>` : ''}
    <div class="mark-section">${markList(m.marks, m.notes, true)}</div></div>`;
}
function selectMark(face, focus = false) {
  if (face && !machine.values.category) { notify('请先选择零件类别，再点选攻丝位置。'); return; }
  if (face && machine.skipPreview) { machine.skipPreview=false; $('#machine-no-taps').checked=false; }
  machine.picked = face;
  liveViewer?.selectFace(face, { focus });
  $('#marks-panel').innerHTML = marksPanel();
  machine.refreshHoles?.();
  refreshBatchControls();
}
function saveMark(form) {
  const m = machine, f = inputs(form);
  if (!m.picked || !m.ready) throw new Error('请先在 STEP 模型上点选孔壁。');
  const thread = (f.threadType === 'custom' ? f.custom : f.threadType).trim();
  if (!thread) throw new Error('请填写螺纹规格。');
  const { meshIndex, faceIndex, point } = m.picked;
  const annotation = f.threadType === 'plain' ? {meshIndex, faceIndex, point, kind:'plain'} : {meshIndex, faceIndex, point, thread, depthMode:'supplier'};
  reconcileHoleMarks(m, liveViewer, [annotation]);
  const key = faceKey(annotation);
  if (f.note.trim()) m.notes.set(key, f.note.trim()); else m.notes.delete(key);
  m.skipPreview=false; $('#machine-no-taps').checked=false; $('#machine-no-taps').disabled=true;
  liveViewer.setAnnotations(m.marks);
  selectMark(null);
}
function batchEditing() { return route().name === 'batch-part'; }
function batchButtons(m) {
  const {next} = workbenchUI.reviewPosition(m.key);
  return `<div class="buttons">${next ? '<button type="submit" class="btn" name="review" value="back">保存并返回清单</button>' : ''}<button type="submit" class="btn primary" id="machine-add" name="review" value="next">${next ? '保存并标注下一件' : '保存并返回清单'}</button></div>`;
}
function refreshBatchControls() {
  if (!machine || !batchEditing() || !$('#machine-form')) return;
  const m = machine, skip = $('#machine-no-taps');
  if (m.marks.length || m.picked) m.skipPreview = false;
  if (skip) { skip.checked = Boolean(m.skipPreview); skip.disabled = Boolean(m.picked || m.marks.length); }
  const valid = !m.conflicts?.length && (m.fileId || m.step) && !m.picked && !m.editingCallout && (m.ready && m.marks.length || m.skipPreview) && (!Object.hasOwn(m.values,'category') || m.values.category);
  for (const button of $('#machine-form').querySelectorAll('[name="review"]')) button.disabled = !valid;
}
function attachHolePicker(m, factory, viewer, holes) {
  const host = $('#machine-candidates');
  if (!host) return;
  function applyMarks(marks) {
    if (Object.hasOwn(m.values, 'category') && !m.values.category) throw Error('请先选择零件类别。');
    if (m.picked) throw Error('请先保存或取消当前手动选中的孔。');
    reconcileHoleMarks(m, viewer, marks);
    m.skipPreview = false;
    const skip = $('#machine-no-taps'); if (skip) {skip.checked=false; skip.disabled=true;}
    viewer.setAnnotations(m.marks);
    selectMark(null);
  }
  viewer.setCalloutEditor({
    save: applyMarks,
    remove(faces) {
      const dropKeys = new Set((faces || []).map(face => viewer.holeKey(face)));
      for (const mark of m.marks) {
        if (dropKeys.has(viewer.holeKey(mark))) m.notes.delete(faceKey(mark));
      }
      m.marks = m.marks.filter(mark => !dropKeys.has(viewer.holeKey(mark)));
      const skip = $('#machine-no-taps');
      if (skip) skip.disabled = Boolean(m.marks.length);
      viewer.setAnnotations(m.marks);
      selectMark(null);
    },
    onEditing(open, face) {
      m.editingCallout = open;
      viewer.selectFace(open ? face : m.picked);
      if (machine === m) refreshBatchControls();
    }
  });
  m.refreshHoles = factory.mountHolePicker(host, holes, viewer, () => m.marks, marks => {
    if (m.editingCallout) throw Error('请先应用或关闭模型上的孔位编辑。');
    applyMarks(marks);
  });
}
function machineForm(m) {
  const v = m.values;
  return `<form id="machine-form">${implicitSubmitGuard}<div class="fields">
    ${field('加工件名称', `<input name="name" value="${esc(v.name)}" maxlength="120" required>`, true)}
    ${field('加工厂商 / 渠道（选填）', suggest('vendor', mechanicalVendors, v.vendor, '如 铨洲 / 嘉立创CNC / 嘉立创3D打印'))}
    ${field('加工工艺细分（选填）', suggest('process', mechanicalProcesses, v.process, '如 CNC三轴 / 碳板切割 / 钣金折弯'))}
    ${field('材料', suggest('material', materials, v.material, '如 铝合金 6061 / 碳纤维板 / 光敏树脂'))}
    ${field('表面处理', suggest('surface', surfaces, v.surface, '如 本色 / 阳极氧化黑 / 喷砂'))}
    ${field('公差与粗糙度（选填）', suggest('tolerance', mechanicalTolerances, v.tolerance, '如 GB/T 1804-m / ±0.05mm / 按图纸'), true)}
    ${field('数量（' + m.unit + '）', `<input name="quantity" type="number" min="1" max="1000000" step="1" value="${esc(v.quantity)}" required>`)}
    ${field('预算单价（元）', `<input name="price" type="text" inputmode="decimal" pattern="[0-9]+(\\.[0-9]{1,2})?" value="${esc(v.price)}" placeholder="可留空待询价">`)}
    ${field('其他加工要求（选填）', `<textarea name="spec" rows="2" maxlength="1200" placeholder="填写沉头孔、配作、热处理、检验或包装要求">${esc(v.spec)}</textarea>`, true)}
    ${field('单件备注（选填）', `<textarea name="note" rows="2" maxlength="1000" placeholder="例如：此件优先加工 / 送到几号工位 / 与哪件配作">${esc(v.note)}</textarea>`, true)}
    <div class="field full" id="item-images-slot">${renderImageUploader({ scope: 'item', images: m.images || [], esc, icon, fileUrl })}</div>
    </div><div class="form-foot"><small>STEP 原件与孔位标注自动存入机械盘。</small>${batchEditing() ? batchButtons(m) : `<button type="submit" class="btn primary" id="machine-add" disabled>${icon('plus')}${m.key ? '保存加工件修改' : '加入本次采购单'}</button>`}</div></form>`;
}
function fileNames(m) {
  return `<div class="subline">${icon('file')}${esc(m.stepName || (m.fileId ? '已保存 STEP' : '尚未选择 STEP'))}</div><div class="subline">${icon('file')}${esc(m.drawingName || (m.drawingFileId ? '已附 DWG' : '无配套 DWG'))}${m.drawing || m.drawingFileId ? '<button class="text-btn" type="button" data-do="remove-dwg">移除 DWG</button>' : ''}</div>`;
}
async function machiningPage(item, signal) {
  if (!machine || machine.key !== (item?._key || '') || machine.basket !== baskets.active) machine = startMachine(item);
  const m = machine;
  m.ready = false;
  m.refreshHoles = null;
  const attachments = `<div class="fields">${field('导入 STEP 或同名 STEP + DWG', '<input id="pick-step" type="file" accept=".step,.stp,.dwg" multiple>', true, '每个文件最大 64 MiB，可同时选择一个模型和一张同名图纸。')}${field('补充配套 DWG（选填）', '<input id="pick-drawing" type="file" accept=".dwg">', true)}</div><div id="file-names" class="mark-section">${fileNames(m)}</div>`;
  const hasStep=Boolean(m.step || m.fileId), available=Boolean(hasStep || m.drawing || m.drawingFileId), editingBatch=route().name==='batch-part';
  const processes=['CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '其他'];
  const typeField=field('加工类别', `<select name="category" form="machine-form" required ${available?'':'disabled'}>${option('','选择类别',m.values.category)}${processes.map(p=>option(p,p,m.values.category)).join('')}</select>`,true);
  const skip=`<label class="check-row"><input id="machine-no-taps" type="checkbox" ${m.skipPreview || (!hasStep && available)?'checked':''} ${hasStep&&!m.marks.length?'':'disabled'}> 此件无需攻丝</label>`;
  const position = batchEditing() && workbenchUI.reviewPosition(m.key);
  const topChrome = editingBatch
    ? title(`逐件标注 ${position.index} / ${position.total} · ${m.values.name}`, '勾选需要攻丝的孔，确认数量后保存。', btnLink('#import','返回待提交清单','back'))
    : workflowBanner({ meta, canSubmitAny: canSubmitAnyTeam(), ownTeams: ownTeams(), esc, icon }) + renderDisciplineHeader({ activeDiscipline: 'mechanical', activeMode: 'machining', allowedIds: allowedDisciplineIds(), esc, icon });
  view.innerHTML = topChrome +
    `<div class="layout machine-layout"><div class="stack">${editingBatch ? viewerPanel('model','正在载入本件 STEP…') + bodyPanel('选择类别','part',typeField) + '<details class="panel pc-review-source"><summary>更换 STEP 或配套图纸</summary><div class="panel-body">'+attachments+'</div></details>' : bodyPanel('第一步：导入 STEP / DWG 图纸','upload',attachments, `<button type="button" class="btn compact primary" data-do="choose-step">${icon('upload')}选择 STEP / DWG</button>`) + bodyPanel('第二步：选择加工类别','part',typeField) + viewerPanel('model','导入模型后可旋转、缩放和点选孔壁。')}</div><div class="stack">${bodyPanel('第三步：候选孔自动识别','tag','<div id="machine-candidates"><p class="muted">载入 STEP 后可按孔径勾选螺纹。</p></div>')}<section id="marks-panel" class="panel">${marksPanel()}</section>${bodyPanel('第四步：厂商、材质、工艺与公差','part',skip+machineForm(m))}</div></div>` +
    (editingBatch ? '' : `<div class="pc-machine-cart" id="inline-cart-host">${inlineSubmissionPanel(true)}</div>`);
  updateMachineButton();
  if (!m.step && !m.fileId) return;
  await loadMachine(m, signal);
}
function updateMachineButton() {
  if (!machine || !$('#machine-add')) return;
  const hasStep = Boolean(machine.step || machine.fileId);
  const hasDrawingOnly = !hasStep && Boolean(machine.drawing || machine.drawingFileId);
  $('#machine-add').disabled=!(machine.values.category && (hasDrawingOnly || (hasStep && (machine.ready || machine.skipPreview))));
  refreshBatchControls();
}
async function loadMachine(m, signal) {
  try {
    statusText('model', '正在解析 STEP 几何…');
    let bytes;
    if (m.step) bytes = await m.step.arrayBuffer();
    else {
      const response = await fetchChecked(fileUrl(m.fileId), { signal });
      if (!m.stepName) {
        const match = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('content-disposition') || '');
        if (match) { try { m.stepName = decodeURIComponent(match[1]); } catch { /* Optional filename. */ } }
      }
      bytes = await response.arrayBuffer();
    }
    const factory = await viewerFactory();
    if (signal.aborted) return;
    const viewer = liveViewer = factory.create($('#model-canvas'), { onPick: selectMark, onUnavailable: message => notify(message, true) });
    const info = await viewer.load(bytes, {findHoles:true});
    if (signal.aborted || liveViewer !== viewer) return;
    statusText('model', '');
    showDimensions('model', info);
    m.holeLabels = new Map((info.holes || []).map((hole,i) => [viewer.holeKey(hole.faces[0]), i+1]));
    reconcileHoleMarks(m, viewer);
    if (batchEditing() && m.conflicts.length) workbenchUI.reopenReview(m.key);
    $('#marks-panel').innerHTML = marksPanel();
    viewer.setAnnotations(m.marks);
    viewer.selectFace(m.picked);
    m.ready = true;
    attachHolePicker(m, factory, viewer, info.holes || []);
    updateMachineButton();
    $('#file-names').innerHTML = fileNames(m);
  } catch (error) {
    if (abortError(error) || signal.aborted) return;
    if (error.status === 401) { authGate(); return; }
    statusText('model', viewerError(error), true);
  }
}
function takeFiles(list, drawingOnly) {
  const files = Array.from(list || []);
  if (!files.length) return;
  const steps = files.filter(f => /\.st(e)?p$/i.test(f.name));
  const drawings = files.filter(f => /\.dwg$/i.test(f.name));
  if (files.some(f => f.size > maxFileSize || !f.size)) throw new Error('每个文件必须有内容，且不能超过 64 MiB。');
  if (steps.length + drawings.length !== files.length || steps.length > 1 || drawings.length > 1 || (drawingOnly && steps.length)) throw new Error('一次可导入一个 STEP 和一张同名 DWG。');
  const step = steps[0], drawing = drawings[0], m = machine;
  const modelName = step?.name || m.stepName;
  if (!step && !m.step && !m.fileId) throw new Error('请先选 STEP 或同时选择 STEP 和同名 DWG。');
  if (drawing && modelName && stem(modelName) !== stem(drawing.name)) throw new Error('请选与 STEP 主文件名一致的 DWG。');
  if (step) {
    const oldStem = m.stepName.replace(/\.[^.]+$/, '');
    const newStem = step.name.replace(/\.[^.]+$/, '');
    if (!m.values.name || m.values.name === oldStem) m.values.name = newStem;
    if (!m.values.material) {
      const clues = inferPartClues({ name: newStem });
      if (clues[0]) m.values.material = clues[0];
    }
    if (!m.values.category || m.values.category === '其他') {
      if (/碳板|碳纤/i.test(newStem)) m.values.category = '碳纤维';
      else if (/玻纤|FR-?4/i.test(newStem)) m.values.category = '玻璃纤维';
      else if (/打印/i.test(newStem)) m.values.category = '3D打印';
      else if (!m.values.category) m.values.category = 'CNC';
    }
    m.step = step; m.stepName = step.name; m.fileId = null; m.picked = null; m.marks = []; m.conflicts = []; m.holeLabels = null; m.notes.clear(); m.ready = false; m.skipPreview=false;
    if (!m.drawingName || stem(m.drawingName) !== stem(step.name)) { m.drawing = null; m.drawingName = ''; m.drawingFileId = null; }
  }
  if (drawing) { m.drawing = drawing; m.drawingName = drawing.name; m.drawingFileId = null; }
  if (step) render(); else $('#file-names').innerHTML = fileNames(m);
}
async function uploadFileMeta(blob, name, kind = '') {
  const qs = `?name=${enc(name)}${kind ? `&kind=${enc(kind)}` : ''}`;
  const response = await fetchChecked(`${base}/files${qs}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
  const { file: saved } = await response.json();
  return saved;
}
async function upload(file, kind = '') {
  const saved = await uploadFileMeta(file, file.name, kind);
  return saved.id;
}
async function uploadImagesToScope(scope, rawFiles, fromPaste = false) {
  const incoming = Array.from(rawFiles || []).filter(Boolean);
  const capturedUserId = meta?.user?.id ?? null;
  if (!incoming.length || capturedUserId == null) return;
  let targetList;
  let targetDraft = null;
  if (scope === 'request') {
    targetDraft = cart();
    if (!targetDraft) return;
    if (!Array.isArray(targetDraft.images)) targetDraft.images = [];
    targetList = targetDraft.images;
  } else {
    targetList = activeItemImageList();
  }
  const remaining = MAX_IMAGES_PER_SLOT - targetList.length;
  if (remaining <= 0) {
    notify(`最多上传 ${MAX_IMAGES_PER_SLOT} 张图片，请先移除不需要的图片。`, true);
    return;
  }
  const batch = incoming.slice(0, remaining);
  if (incoming.length > remaining) {
    notify(`超出单栏上限（${MAX_IMAGES_PER_SLOT} 张），仅上传前 ${remaining} 张图片。`, true);
  }
  lastImageScope = scope;
  const capturedSeq = imageUploadSeq;
  const capturedMachine = scope === 'item' && $('#machine-form') ? machine : null;
  const userChanged = () => (meta?.user?.id ?? null) !== capturedUserId;
  const isItemStale = () => scope === 'item' && (capturedMachine ? machine !== capturedMachine : imageUploadSeq !== capturedSeq);
  const isVisibleTarget = () => !userChanged() && (scope === 'request'
    ? cart()?.images === targetList
    : activeItemImageList() === targetList && !isItemStale());
  const removePlaceholder = localId => {
    const idx = targetList.findIndex(x => x._localId === localId);
    if (idx >= 0) {
      const [removed] = targetList.splice(idx, 1);
      if (removed?.previewUrl) { try { URL.revokeObjectURL(removed.previewUrl); } catch {} }
    }
  };
  // Synchronously reserve slots before any async decode/conversion so concurrent pastes cannot exceed 10.
  const reservations = batch.map(file => {
    const localId = toKey();
    const placeholder = { _localId: localId, name: file?.name || '图片准备中…', uploading: true, previewUrl: '' };
    targetList.push(placeholder);
    return { file, localId, placeholder };
  });
  if (isVisibleTarget()) refreshImageSlot(scope);
  const prepared = [];
  for (let i = 0; i < reservations.length; i++) {
    const { file, localId, placeholder } = reservations[i];
    if (userChanged() || isItemStale()) {
      removePlaceholder(localId);
      continue;
    }
    try {
      const item = await prepareImageUploadFile(file, i);
      if (userChanged() || isItemStale()) {
        removePlaceholder(localId);
        continue;
      }
      const previewUrl = URL.createObjectURL(item.blob);
      placeholder.name = item.name;
      placeholder.previewUrl = previewUrl;
      prepared.push({ ...item, localId, previewUrl });
    } catch (error) {
      removePlaceholder(localId);
      if (!userChanged()) notify(error.message || '图片格式不受支持。', true);
    }
  }
  if (isVisibleTarget()) refreshImageSlot(scope);
  if (!prepared.length) return;
  let cursor = 0, succeeded = 0, lastError = null;
  const worker = async () => {
    while (cursor < prepared.length) {
      const job = prepared[cursor++];
      if (userChanged() || isItemStale()) {
        removePlaceholder(job.localId);
        try { URL.revokeObjectURL(job.previewUrl); } catch {}
        continue;
      }
      try {
        const saved = await uploadFileMeta(job.blob, job.name, 'image');
        try { URL.revokeObjectURL(job.previewUrl); } catch {}
        if (userChanged() || isItemStale()) {
          removePlaceholder(job.localId);
          continue;
        }
        const idx = targetList.findIndex(x => x._localId === job.localId);
        if (idx >= 0) {
          targetList[idx] = { id: saved.id, name: saved.name, size: saved.size, mimeType: saved.mimeType };
          succeeded++;
        }
        if (scope === 'request' && !userChanged()) remember();
        if (isVisibleTarget()) refreshImageSlot(scope);
      } catch (error) {
        try { URL.revokeObjectURL(job.previewUrl); } catch {}
        removePlaceholder(job.localId);
        if (scope === 'request' && !userChanged()) remember();
        if (isVisibleTarget()) refreshImageSlot(scope);
        if (!userChanged()) lastError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, prepared.length) }, worker));
  if (userChanged()) return;
  if (succeeded > 0) {
    const label = scope === 'request' ? '采购单附图' : '参考图片';
    notify(`${fromPaste ? '已粘贴并上传' : '已上传'} ${succeeded} 张${label}。`);
  }
  if (lastError) notify(lastError.message || '部分图片上传失败。', true);
}
async function saveMachine(form, advance) {
  const m = machine, f = inputs(form);
  if (m.conflicts?.length) throw Error('请先确认同一孔位的不同标注。');
  if (m.editingCallout) throw Error('请先应用或关闭模型上的孔位编辑。');
  if ((m.images || []).some(img => img.uploading)) throw new Error('参考图片正在上传，请稍候。');
  const hasStep = Boolean(m.step || m.fileId), hasDrawing = Boolean(m.drawing || m.drawingFileId);
  if (batchEditing() && hasStep && !m.marks.length && !m.skipPreview) throw Error('请标注螺纹孔，或确认此件无需攻丝。');
  if (!hasStep && !hasDrawing) throw new Error('请先导入 STEP 模型或 DWG 图纸。');
  if (!f.category) throw new Error('请选择加工类别。');
  if (hasStep && !m.ready && !m.skipPreview) throw new Error('请等待预览，或确认此件无需攻丝。');
  if (m.picked) throw new Error('请先保存当前螺纹标注，或点“取消选中”。');
  if (!f.name.trim()) throw new Error('请填写加工件名称。');
  const surface = (f.surface || '').trim(), tolerance = (f.tolerance || '').trim();
  const spec = [f.spec.trim(), surface ? `表面处理：${surface}` : '', tolerance ? `公差要求：${tolerance}` : '', ...m.marks.map(t => {
    const note = m.notes.get(faceKey(t));
    return note ? `孔备注[${faceLabel(t)}]：${note}` : '';
  })].filter(Boolean).join('\n');
  const amount = cents(f.price.trim());
  if (m.step && !m.fileId) m.fileId = await upload(m.step);
  if (m.drawing && !m.drawingFileId) m.drawingFileId = await upload(m.drawing);
  const images = (m.images || []).filter(img => img?.id).map(({ id, name, size, mimeType }) => ({ id, name: name || '参考图片', size, mimeType }));
  const line = { kind: 'machining', discipline: 'mechanical', vendor: (f.vendor || '').trim(), category:f.category, name: f.name.trim(), quantity: Number(f.quantity), unit: m.unit, unitPriceCents: amount, spec, note: (f.note || '').trim(),
    material: f.material.trim(), process: (f.process || m.values.process || '').trim(), fileId: m.fileId, drawingFileId: m.drawingFileId,
    images, imageFileIds: images.map(img => img.id),
    threads: m.marks.filter(mark => mark.kind !== 'plain'),
    plainHoles: m.marks.filter(mark => mark.kind === 'plain').map(({meshIndex, faceIndex, point}) => ({meshIndex, faceIndex, point})),
    meta: { ...(surface ? { surface } : {}), ...(tolerance ? { tolerance } : {}) },
    _stepName: m.stepName, _drawingName: m.drawingName };
  if (route().name==='batch-part') {
    machine=null; workbenchUI.saveReview(m.key,line,advance); return;
  }
  const wasEdit = Boolean(m.key);
  if (!cart().title) cart().title = defaultRequestTitle('mechanical');
  upsertLine(line,m.key);
  machine = null;
  notify(wasEdit ? `已更新加工件「${line.name}」。` : `加工件「${line.name}」已加入下方采购单，可继续导入下一件或直接点下方「提交组长审批」。`);
  if (wasEdit) go('#submit');
  else await render();
  $('#inline-cart-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function lineTable(items, context, parentReq = null, activeIndex = -1) {
  const showProgress = context === 'request';
  const headers = showProgress
    ? ['截图与物料规格（点击品名看单件详情）', '单件备注', '数量 / 单价', '进度追踪 / 入库情况', '操作']
    : ['截图与物料规格', '单件备注', '数量', '预算单价', '操作'];
  return table(headers, items.map((it, i) => {
    const machining = it.kind === 'machining', link = safeUrl(it.url);
    const returned = Boolean(it.returnReason || it.quoteState === 'returned');
    const canReturn = showProgress && canReturnSingleItem(it, parentReq);
    const actions = [];
    if (showProgress) {
      actions.push(`<button type="button" class="btn compact${canReturn ? ' primary' : ''}" data-do="item-detail" data-index="${i}">${icon('part')}${canReturn ? '详情 / 退回' : '单件详情'}</button>`);
    }
    if (machining || it.fileId || it.drawingFileId) {
      if (it.fileId) {
        actions.push(
          `<button type="button" class="btn compact" data-do="preview" data-source="${context}" data-index="${i}">${icon('cube')}${showProgress ? '弹窗大图' : '3D 预览'}</button>`,
          `<a class="btn compact" href="${esc(fileUrl(it.fileId))}" download>下载 STEP</a>`
        );
      }
      if (it.drawingFileId) actions.push(`<a class="btn compact" href="${esc(fileUrl(it.drawingFileId))}" download>下载 DWG</a>`);
    }
    if (it.archiveFileId) actions.push(`<a class="btn compact" href="${esc(fileUrl(it.archiveFileId))}" download>${icon('file')}Gerber (.zip)</a>`);
    if (link) actions.push(`<a class="btn compact" href="${esc(link)}" target="_blank" rel="noopener noreferrer">链接 ${icon('link')}</a>`);
    if (it.quoteId && canQuote()) actions.push(btnLink('#quote/'+enc(it.quoteId),'报价回执','file'));
    if (it.revisionId) actions.push(btnLink(reqHash(it.revisionId),'查看修复 · '+(labels[it.revisionState] || it.revisionState || ''),'clock'));
    if (it.returnRevisionId) actions.push(btnLink(reqHash(it.returnRevisionId),'查看修订单 · '+(labels[it.returnRevisionState] || it.returnRevisionState || ''),'clock'));
    const hasItemImages = Array.isArray(it.images) && it.images.some(img => img?.id);
    if (!showProgress && hasItemImages) {
      actions.push(`<button type="button" class="btn compact" data-do="view-cart-item-image" data-index="${i}" data-img-index="0">${icon('image')}查看附图</button>`);
    }
    if (context === 'cart') {
      const editHref = machining ? `#machining/${enc(it._key)}` : `#submit/${enc(it._key)}`;
      actions.push(`<a class="btn compact" href="${editHref}">修改</a>`, `<button type="button" class="text-btn" data-do="remove-line" data-index="${i}">移除</button>`);
    }
    const thumb = renderVisualThumb(it, {
      esc,
      parentReq,
      actionAttr: !showProgress && it.fileId
        ? `data-do="preview" data-source="${context}" data-index="${i}"`
        : (!showProgress && hasItemImages ? `data-do="view-cart-item-image" data-index="${i}" data-img-index="0"` : ''),
    });
    const titleHtml = showProgress
      ? `<button type="button" class="pc-row-title-btn" data-do="item-detail" data-index="${i}" title="点进查看货品详细信息与单件退回">${esc(it.name)}</button>`
      : it.fileId
        ? `<button type="button" class="pc-row-title-btn" data-do="preview" data-source="${context}" data-index="${i}">${esc(it.name)}</button>`
        : `<span class="item-name">${esc(it.name)}</span>`;
    const summaryBlock = renderItemSummaryBlock(it, { esc, badge, titleHtml, parentReq });
    const firstCol = `<div class="pc-visual-cell">${thumb}${summaryBlock}</div>`;
    const noteCell = `<td class="pc-note-cell">${it.note ? `<div class="pc-note-text" title="${esc(it.note)}">${esc(it.note)}</div>` : '<span class="muted">—</span>'}</td>`;
    if (showProgress) {
      return `<tr class="pc-clickable-row${i === activeIndex ? ' pc-current' : ''}${returned ? ' pc-row-returned' : ''}" data-detail-row="${i}" tabindex="0">
        <td>${firstCol}</td>
        ${noteCell}
        <td class="num"><div><strong>${esc(it.quantity)} ${esc(it.unit)}</strong></div><div class="subline">${it.unitPriceCents ? money(it.unitPriceCents) : '待核价'}</div></td>
        <td>${renderItemProgressCell(it, parentReq, { esc })}</td>
        <td><div class="buttons">${actions.join('')}</div></td>
      </tr>`;
    }
    return `<tr class="${it.fileId ? 'pc-clickable-row' : ''}"${it.fileId ? ` data-cart-row="${i}" tabindex="0"` : ''}><td>${firstCol}</td>${noteCell}<td class="num">${esc(it.quantity)} ${esc(it.unit)}</td><td class="num">${it.unitPriceCents ? money(it.unitPriceCents) : '待核价'}</td><td><div class="buttons">${actions.join('')}</div></td></tr>`;
  }));
}
function cartPage() {
  const draft = cart(), editing = draft.requestId != null;
  const count = draft.items.length, total = draft.items.reduce((sum, it) => sum + (it.unitPriceCents || 0) * it.quantity, 0);
  const requestImagesSlot = `<div class="field full" id="request-images-slot">${renderImageUploader({
    scope: 'request',
    compact: true,
    images: draft.images || [],
    esc,
    icon,
    fileUrl,
  })}</div>`;
  const form = `<form id="cart-form">${implicitSubmitGuard}<div class="fields">
    ${supersedeControlHtml(draft, editing)}
    ${field('申请标题', `<input name="title" value="${esc(draft.title)}" maxlength="200" required placeholder="${esc(defaultRequestTitle(activeDiscipline))}">`, true)}
    ${teamField(draft.teamId,!editing || draft.applicantId === meta.user.id || meta.user.superAdmin || projectManager())}
    ${field(draft.revisionOf?'本次修复说明':'申请说明（选填）', `<textarea name="notes" maxlength="4000" placeholder="${draft.revisionOf?'写明本次修正的位置或参数':'用途、期望到货日期等'}">${esc(draft.notes)}</textarea>`, true)}
    ${requestImagesSlot}
    </div><div class="mark-section"><div class="metric"><span>已填预算小计</span><strong>${money(total)}</strong></div>${draft.items.some(it => !it.unitPriceCents) ? '<small>含待核价条目，最终金额以采购订单为准。</small>' : ''}</div>
    <div class="form-foot"><button type="submit" class="btn" name="intent" value="save"${count ? '' : ' disabled'}>${editing ? '保存修改' : '保存草稿'}</button><button type="submit" class="btn primary" name="intent" value="submit"${count ? '' : ' disabled'}>${icon('check')}${draft.supersedesRequestId ? '提交并顶掉原单' : '提交组长审批'}</button></div></form>`;
  const subtitle = editing ? '正在修改已有申请，保存后可再次提交组长审批。' : draft.supersedesRequestId ? `正在修改并准备顶掉原采购单「${draft.supersedesTitle || draft.supersedesRequestId}」，提交后原单自动移入回收站。` : '不同专业和类别的物料可一起提交给本组组长。';
  view.innerHTML = title(editing ? '编辑申请单' : draft.supersedesRequestId ? '重提顶掉原单' : '本次采购单清单', subtitle, additions()) + `<div class="layout"><div class="stack">${panel(`采购条目（${count}）`, 'cart', count ? lineTable(draft.items, 'cart') : empty('cart', '采购单为空', '前往「发起采购」按专业添加物料，或从表格批量导入。', btnLink('#submit', '去发起采购', 'plus', true)))} ${editing || draft.supersedesRequestId ? '<div><button class="text-btn" data-do="local-cart">退出当前单，返回新采购单</button></div>' : ''}</div>${bodyPanel('提交审批信息', 'file', form)}</div><p class="subline">${cartMemoryOnly ? '当前浏览器仅能临时保存未提交清单，请在关闭前存为草稿或提交。' : '待提交清单保存在当前标签页；点「存为草稿」或「提交组长审批」后永久保存到 NAS。'}</p>`;
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
}
async function saveCart(form, submit) {
  const current = cart(), key = baskets.active;
  if (!current.items.length) throw new Error('请先加入一个采购条目。');
  if ((current.images || []).some(img => img.uploading)) throw new Error('采购单附图正在上传，请稍候。');
  const f = inputs(form);
  const imageFileIds = (current.images || []).filter(img => img?.id).map(img => img.id);
  const payload = { title: f.title.trim(), notes: f.notes.trim(), items: current.items.map(sendLine), imageFileIds };
  if (!payload.title) throw new Error('请填写申请标题。');
  if (Object.hasOwn(f,'teamId')) payload.teamId = f.teamId;
  const supersedesId = current.requestId == null ? (current.supersedesRequestId || (f.supersedesRequestId || '').trim()) : '';
  const atomicSupersedeSubmit = Boolean(current.requestId == null && supersedesId && submit);
  if (supersedesId) {
    payload.supersedesRequestId = supersedesId;
    if (current.supersedesUpdatedAt) payload.supersedesUpdatedAt = current.supersedesUpdatedAt;
    if (atomicSupersedeSubmit) payload.submitImmediately = true;
  }
  const saved = current.requestId == null
    ? await api('/requests', { method: 'POST', data: payload })
    : await api(reqUrl(current.requestId), { method: 'PATCH', data: payload });
  // The draft now exists on the NAS. On a failed submit, retry its action, never recreate the cart.
  const id = saved.request.id;
  if (key === 'local') baskets.drafts.local = freshCart(); else delete baskets.drafts[key];
  baskets.active = 'local';
  machine = null;
  syncDisciplineTeam();
  remember();
  if (submit && !atomicSupersedeSubmit) {
    try { await api(`${reqUrl(id)}/actions`, { method: 'POST', data: { action: 'submit' } }); }
    catch (error) {
      notify(`草稿已保存，提交审核失败。${error.message}`, true);
      meta = await api('/meta').catch(() => meta); navigation.update(meta);
      go(reqHash(id));
      return;
    }
  }
  meta = await api('/meta').catch(() => meta); navigation.update(meta);
  notify(supersedesId
    ? (submit ? '新申请已提交，原采购单已顶掉并移入回收站（30 天内可恢复）。' : '新草稿已保存，原采购单已顶掉并移入回收站（30 天内可恢复）。')
    : (submit ? '申请已提交，等待本组组长审核。' : '申请已保存。'));
  go(reqHash(id));
}
function editRequest() {
  const key = `request-${request.id}`;
  if (!baskets.drafts[key]) {
    const editableItems = request.items.filter(it => it.quoteState !== 'returned' && !it.returnReason);
    baskets.drafts[key] = { requestId: request.id, revisionOf:request.revisionOf, title: request.title, notes: request.notes || '', teamId:request.teamId, applicantId:request.applicantId,
      images: (request.images || []).map(img => ({ id: img.id, name: img.name, size: img.size, mimeType: img.mimeType })),
      supersedesRequestId: '', supersedesTitle: '',
      items: editableItems.map(it => ({ ...sendLine(it), images: (it.images || []).map(img => ({ id: img.id, name: img.name, size: img.size, mimeType: img.mimeType })), archiveFileName: it.archiveFileName || '', _key: toKey(), _stepName: it.fileName || '', _drawingName: it.drawingFileName || '' })) };
  }
  baskets.active = key;
  machine = null;
  remember();
  go('#cart');
}
function canWithdrawRow(row) {
  if (!meta || !row || row.trashedAt) return false;
  if (!['submitted', 'approved'].includes(row.state)) return false;
  if (Number(row.activeItemCount ?? row.items?.length ?? 0) <= 0) return false;
  if (Number(row.quotePendingCount || 0) > 0) return false;
  return String(row.applicantId) === String(meta.user.id);
}
async function withdrawRequestAction(targetRow, button, { openEditor = true, note = '', skipConfirm = false } = {}) {
  if (!targetRow) return;
  const titleText = targetRow.title || '该采购单';
  if (!skipConfirm && !window.confirm(`确认主动撤回采购单「${titleText}」${openEditor ? '并重新修改' : '为草稿'}？\n\n撤回后将立即从审批队列移出并转为草稿，修改完成后可重新提交组长审批。`)) {
    return;
  }
  await write(button, async () => {
    const payload = { action: 'withdraw', ...(note ? { note } : {}) };
    const res = await api(`${reqUrl(targetRow.id)}/actions`, { method: 'POST', data: payload });
    const key = `request-${targetRow.id}`;
    delete baskets.drafts[key];
    if (baskets.active === key) baskets.active = 'local';
    remember();
    meta = await api('/meta'); navigation.update(meta);
    if (openEditor && res?.request) {
      request = res.request;
      editRequest();
      notify(`已主动撤回「${titleText}」为草稿，可直接修改并重新提交组长审批。`);
      return;
    }
    notify(`已主动撤回「${titleText}」为草稿，稍后可随时点击「编辑申请」修改重提。`);
    await render();
  });
}
function canTrashRow(row) {
  if (!meta || !row || row.trashedAt) return false;
  if (row.state === 'stocked' || row.state === 'received' || Number(row.stockedItemCount || 0) > 0) return false;
  const owner = String(row.applicantId) === String(meta.user.id);
  const lead = leadsTeam(row.teamId);
  const chief = Boolean(meta.procurementChief);
  const admin = Boolean(meta.user.superAdmin || projectManager());
  if (row.state === 'ordered') {
    return isUnplacedOrder(row) && (chief || lead || admin);
  }
  if (row.state === 'approved') {
    if (Number(row.quotePendingCount || 0) > 0) return false;
    return owner || lead || chief || admin;
  }
  if (row.state === 'draft') return owner || lead || admin;
  return owner || lead || chief || admin;
}
function canManageTrashRow(row) {
  if (!meta || !row || !row.trashedAt) return false;
  return String(row.applicantId) === String(meta.user.id) ||
    leadsTeam(row.teamId) ||
    Boolean(meta.procurementChief) ||
    Boolean(meta.user.superAdmin || projectManager());
}
async function supersedeRequest(targetRow) {
  const row = targetRow?.items ? targetRow : (await api(reqUrl(targetRow.id))).request;
  const key = `supersede-${row.id}`;
  const activeItems = (row.items || []).filter(it => it.quoteState !== 'returned' && !it.returnReason);
  baskets.drafts[key] = {
    title: row.title,
    teamId: row.teamId,
    notes: row.notes || '',
    images: (row.images || []).map(img => ({ id: img.id, name: img.name, size: img.size, mimeType: img.mimeType })),
    supersedesRequestId: row.id,
    supersedesTitle: row.title,
    supersedesUpdatedAt: row.updatedAt || '',
    items: activeItems.map(it => ({
      ...sendLine(it),
      id: undefined,
      images: (it.images || []).map(img => ({ id: img.id, name: img.name, size: img.size, mimeType: img.mimeType })),
      archiveFileName: it.archiveFileName || '',
      _key: toKey(),
      _stepName: it.fileName || '',
      _drawingName: it.drawingFileName || '',
    })),
  };
  baskets.active = key;
  machine = null;
  remember();
  notify(`已载入原采购单「${row.title}」内容，修改后提交将自动顶掉原单并移入回收站。`);
  go('#cart');
}
async function trashRequestAction(targetRow, button) {
  if (!targetRow) return;
  const reason = window.prompt(`确认撤销采购单「${targetRow.title}」并移入回收站？\n（回收站将保留 ${meta?.trashRetentionDays || 30} 天，期间可随时恢复）\n\n可填写撤销原因（选填）：`, '');
  if (reason === null) return;
  await write(button, async () => {
    await api(`${reqUrl(targetRow.id)}/trash`, { method: 'POST', data: { reason: reason.trim() } });
    delete baskets.drafts[`request-${targetRow.id}`];
    if (baskets.active === `request-${targetRow.id}`) baskets.active = 'local';
    remember();
    meta = await api('/meta'); navigation.update(meta);
    notify(`采购单「${targetRow.title}」已撤销并移入回收站（30 天内可恢复）。`);
    if (route().name === 'request') go('#trash');
    else await render();
  });
}
async function restoreRequestAction(id, titleText, button) {
  await write(button, async () => {
    const res = await api(`${reqUrl(id)}/restore`, { method: 'POST', data: {} });
    meta = await api('/meta'); navigation.update(meta);
    notify(res?.restoredAsDraft
      ? `已将「${titleText || '采购单'}」恢复为草稿（因替代新单仍在进行中，为避免重复审批已转为草稿，请核对后再决定是否提交）。`
      : `已从回收站恢复采购单「${titleText || '采购单'}」。`);
    await render();
  });
}
async function purgeRequestAction(id, titleText, button) {
  if (!window.confirm(`确认彻底删除采购单「${titleText || id}」？\n\n删除后不可恢复，该单未被引用的附件图片与模型也会一并清理。`)) return;
  await write(button, async () => {
    await api(`/trash/${enc(id)}`, { method: 'DELETE' });
    meta = await api('/meta'); navigation.update(meta);
    notify(`已彻底删除采购单「${titleText || '采购单'}」。`);
    if (route().name === 'request') go('#trash');
    else await render();
  });
}
function mayEdit(row) {
  return !row?.trashedAt && (projectManager() || leadsTeam(row.teamId) || row.applicantId === meta.user.id) && ['draft','rejected'].includes(row.state);
}
function canReturnOrderRole(row) {
  return Boolean(meta.procurementChief || leadsTeam(row.teamId) || meta.user.superAdmin || projectManager());
}
function isUnplacedOrder(row) {
  if (!row || row.trashedAt || row.state !== 'ordered') return false;
  if (Number(row.stockedItemCount || 0) > 0) return false;
  if (Array.isArray(row.parcels) && row.parcels.length > 0) return false;
  if (Number(row.logistics?.parcelCount || 0) > 0) return false;
  if (row.orderReference || row.trackingNumber) return false;
  return !row.logistics?.stage || row.logistics.stage === 'unplaced';
}
function actionsFor(row) {
  if (!row || row.trashedAt) return [];
  const owner = String(row.applicantId) === String(meta.user.id);
  if ((owner || leadsTeam(row.teamId) || meta.user.superAdmin) && mayEdit(row)) return ['submit'];
  if (row.state === 'submitted' && ((row.reviewerIds || []).includes(meta.user.id) || (!owner && meta.user.superAdmin))) return row.activeItemCount === 0 ? [] : ['approve','reject'];
  if (row.state === 'approved' && (meta.procurementChief || meta.user.superAdmin)) return row.activeItemCount===0 || row.quotePendingCount ? [] : row.items?.some(it=>it.quoteId)?['chiefApprove']:['chiefApprove','chiefReject'];
  if (isUnplacedOrder(row) && canReturnOrderRole(row)) return ['orderReject'];
  return [];
}
function actionForm(actions, row = request) {
  if (!actions.length) {
    if (row?.state === 'ordered' && Number(row?.stockedItemCount || 0) === 0 && canReturnOrderRole(row)) {
      return bodyPanel('未下单退回说明', 'alert', '<p class="muted">本单已关联订单或快递包裹。若厂家不接单或已取消订单需退回给发起人，请先在「订单发货与菜鸟驿站物流」中移除已取消的包裹，回到「未下单」状态后即可退回。</p>');
    }
    return '';
  }
  const names = {submit:'提交组长审批',approve:'组长审批通过（转交采购）',reject:'退回组员修改',chiefApprove:'采购审批通过（转入待入库）',chiefReject:'退回修改',orderReject:'从未下单退回给申请人'};
  const onlyOrderReject = actions.length === 1 && actions[0] === 'orderReject';
  let fields = '';
  if (actions.includes('chiefApprove')) {
    fields += field('采购单号 / 订单号（选填）', '<input name="orderReference" maxlength="120">', true);
    fields += field('供应商（选填）', '<input name="supplier" maxlength="120">', true);
    fields += field('物流单号（选填）', '<input name="trackingNumber" maxlength="120">', true);
  }
  if (onlyOrderReject) {
    fields += `<p class="muted">厂家不给做、缺货或工艺受限时，本组组长或采购负责人可将当前「未下单」采购退回给发起人（${esc(row?.applicantName || '申请人')}）修改或更换方案。</p>`;
  }
  fields += field(onlyOrderReject ? '退回原因（必填）' : '审批 / 操作备注', `<textarea name="note" maxlength="1000"${onlyOrderReject ? ' required' : ''} placeholder="${onlyOrderReject ? '请写明退回原因，例如：厂家反馈不给做 / 超加工极限 / 缺货停产，请调整后重提' : '审批意见、退回修改原因等'}"></textarea>`, true);
  return bodyPanel(onlyOrderReject ? '未下单退回' : '审批处理', onlyOrderReject ? 'back' : 'check', `<form id="action-form" class="action-form" data-request-id="${esc(row?.id || '')}"><div class="fields">${fields}</div><div class="actions">${actions.map(a => `<button class="btn ${['reject','chiefReject','orderReject'].includes(a) ? 'danger' : 'primary'}" name="action" value="${a}">${names[a]}</button>`).join('')}</div></form>`);
}
const eventNames = {quote_prepare:'创建铨洲送报批次',quote_result:'记录零件报价',quote_cancel:'撤销送报',quote_return:'采购退回零件', ...labels, ...actionLabels, created: '创建草稿', updated: '修改申请', edit: '修改申请', resubmit: '重新提交' };
async function selectDetailItem(index, userInitiated = false) {
  if (!request?.items?.length) return;
  const item = request.items[index] || request.items[0];
  detailSelectedIndex = request.items.indexOf(item);
  for (const tr of view.querySelectorAll('tr[data-detail-row]')) {
    tr.classList.toggle('pc-current', Number(tr.dataset.detailRow) === detailSelectedIndex);
  }
  const host = $('#detail-preview-panel');
  if (!host) return;
  detailPreviewAbort?.abort();
  detailViewer?.dispose();
  detailViewer = null;
  const own = detailPreviewAbort = new AbortController();
  const marks = itemHoleMarks(item);
  const entries = buildInspectorImageEntries({ item, parentReq: request, fileUrl });
  detailPhotos = entries;
  detailPhotoIndex = 0;
  const headRight = item.fileId
    ? `<div class="buttons"><button type="button" class="btn compact" data-do="detail-fit">${icon('fit')}适应窗口</button><button type="button" class="btn compact" data-do="preview" data-source="request" data-index="${detailSelectedIndex}">${icon('cube')}弹窗大图</button></div>`
    : '';
  const canReturn = canReturnSingleItem(item, request);
  const dlBtns = [
    `<button type="button" class="btn compact${canReturn ? ' primary' : ''}" data-do="item-detail" data-index="${detailSelectedIndex}">${icon('part')}${canReturn ? '单件详情 / 单独退回' : '查看单件完整详情'}</button>`,
    item.fileId ? `<a class="btn compact" href="${esc(fileUrl(item.fileId))}" download>下载 STEP</a>` : '',
    item.drawingFileId ? `<a class="btn compact" href="${esc(fileUrl(item.drawingFileId))}" download>下载 DWG</a>` : '',
    item.archiveFileId ? `<a class="btn compact" href="${esc(fileUrl(item.archiveFileId))}" download>Gerber (.zip)</a>` : '',
    safeUrl(item.url) ? `<a class="btn compact" href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">商品链接</a>` : '',
  ].filter(Boolean).join('');
  const noteBlock = item.note
    ? `<div class="pc-note-callout"><strong>单件备注</strong><p class="preserve">${esc(item.note)}</p></div>`
    : '';
  const companionGallery = item.fileId && entries.length
    ? renderSideImageGallery(entries, { esc, icon, title: '上传图片 / 附图', zoomAttr: 'data-detail-img-zoom' })
    : '';
  const headingTitle = item.fileId ? '右侧 3D 预览' : entries.length ? '右侧图片预览' : '右侧物料预览';
  const headingIcon = item.fileId ? 'cube' : entries.length ? 'image' : 'part';
  host.innerHTML = `<div class="panel-head"><h2>${icon(headingIcon)}${headingTitle}</h2>${headRight}</div>
    <div class="panel-body stack pc-side-preview-body">
      <div><strong>${esc(item.name)}</strong> <span class="muted">· ${esc(item.quantity)} ${esc(item.unit)}</span></div>
      <div id="detail-inline-stage" class="pc-inline-preview"></div>
      ${dlBtns ? `<div class="buttons">${dlBtns}</div>` : ''}
      ${noteBlock}
      ${companionGallery}
    </div>`;
  if (userInitiated && window.innerWidth <= 980) {
    host.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  const stageEl = $('#detail-inline-stage');
  if (!item.fileId) {
    if (entries.length) {
      stageEl.innerHTML = renderInlinePhotoStage(entries, 0, { esc, icon, targetAttr: 'data-detail-img' });
    } else {
      stageEl.innerHTML = `<div class="pc-preview-message">${renderVisualThumb(item, { esc, parentReq: request })}<span>${item.drawingFileId ? '已附 DWG 二维图纸，可点击下方「下载 DWG」查看。' : '此物料无 STEP 三维模型或上传图片。'}</span></div>`;
    }
    return;
  }
  stageEl.innerHTML = `<div class="pc-inline-canvas"></div><div class="pc-preview-loading" role="status">正在读取 STEP…</div>`;
  const caption = stageEl.querySelector('.pc-preview-loading');
  try {
    const [response, factory] = await Promise.all([fetchChecked(fileUrl(item.fileId), { signal: own.signal }), viewerFactory()]);
    const bytes = await response.arrayBuffer();
    if (own !== detailPreviewAbort || own.signal.aborted) return;
    const viewer = detailViewer = factory.create(stageEl.querySelector('.pc-inline-canvas'), {});
    const info = await viewer.load(bytes, { findHoles: true });
    if (own !== detailPreviewAbort || own.signal.aborted) { viewer.dispose(); if (detailViewer === viewer) detailViewer = null; return; }
    viewer.setAnnotations(marks);
    caption.className = 'viewer-meta';
    caption.textContent = `${formatStepDimensions(info.dimensions)}${marks.length ? ` · 已标 ${marks.length} 处孔位` : ''}`;
  } catch (error) {
    detailViewer?.dispose();
    detailViewer = null;
    if (!abortError(error) && own === detailPreviewAbort) {
      stageEl.innerHTML = `<div class="pc-preview-message">${esc(viewerError(error))}</div>`;
    }
  }
}

async function detailPage(id, signal) {
  view.innerHTML = loading('正在读取申请详情…');
  const result = await api(`${reqUrl(id)}?includeTrashed=1`, { signal });
  if (signal.aborted) return;
  const row = request = result.request;
  const firstVisual = row.items.findIndex(it => it.fileId || it.images?.length);
  detailSelectedIndex = firstVisual >= 0 ? firstVisual : 0;
  const timeline = row.events.length ? `<ol class="timeline">${row.events.map(event => `<li>${icon('clock')}<div><strong>${esc(eventNames[event.action] || event.action)}</strong> · ${esc(event.actorName)} ${event.adminOverride ? badge('代办') : ''}<div class="subline">${esc(time(event.createdAt))}</div>${event.note ? `<p class="preserve">${esc(event.note)}</p>` : ''}</div></li>`).join('')}</ol>` : '<p class="muted">暂无操作记录。</p>';
  const allChiefNames = row.chiefName || (meta.chiefs?.length ? meta.chiefs.map(c => c.name).join('、') : meta.chief?.name) || '待管理员指定';
  const data = `<dl class="data-pairs">${pair('申请人', row.applicantName)}${pair('所属组',row.teamName || '待匹配')}${pair('审核组长',row.leads?.join('、') || '待管理员指定')}${pair('采购总负责人', allChiefNames)}${row.stockActors?.length ? pair('入库人', row.stockActors.join('、')) : ''}${pair('创建时间', time(row.createdAt))}${pair('已填预算', money(row.totalCents))}${row.orderReference ? pair('订单号', row.orderReference) : ''}${row.supplier ? pair('供应商', row.supplier) : ''}${row.trackingNumber ? pair('物流单号', row.trackingNumber) : ''}</dl>`;
  const canEdit = mayEdit(row), actions = actionsFor(row), canWithdraw = canWithdrawRow(row), canTrash = canTrashRow(row), canManageTrash = canManageTrashRow(row);
  const withdrawBox = canWithdraw
    ? bodyPanel(
        '主动撤回与修改',
        'back',
        `<form id="withdraw-form" class="action-form" data-request-id="${esc(row.id)}" data-title="${esc(row.title)}">
          <p class="muted">当前处于「${esc(labels[row.state] || row.state)}」阶段，采购尚未确认购买。可随时主动撤回为草稿，修改物料、数量、单件备注或附件后重新提交组长审批。</p>
          <div class="fields">${field('撤回说明（选填）', '<textarea name="note" rows="2" maxlength="2000" placeholder="例如：补充漏填物料 / 调整规格或数量 / 修改单件备注"></textarea>', true)}</div>
          <div class="actions">
            <button type="submit" class="btn primary" name="after" value="edit">${icon('back')}撤回并重新修改</button>
            <button type="submit" class="btn" name="after" value="draft">仅撤回为草稿</button>
          </div>
        </form>`
      )
    : (!row.trashedAt && row.state === 'approved' && String(row.applicantId) === String(meta.user.id) && Number(row.quotePendingCount || 0) > 0
      ? bodyPanel('暂不可主动撤回', 'alert', `<p class="muted">本单当前有 ${esc(row.quotePendingCount)} 件零件正在铨洲报价核对中；如需撤回修改，请先联系采购负责人撤销送报。</p>`)
      : '');
  const origin=row.revisionOf;
  const returnOrigin = row.returnedFrom;
  const itemRepair = returnOrigin
    ? bodyPanel(
        '单件退回说明',
        'alert',
        `<div class="stack"><div class="subline">退回人：<strong>${esc(returnOrigin.actorName || '审批人')}</strong>${returnOrigin.createdAt ? ` · ${esc(time(returnOrigin.createdAt))}` : ''}${returnOrigin.sourceState ? ` · 退回阶段：${esc(labels[returnOrigin.sourceState] || returnOrigin.sourceState)}` : ''}</div><p class="preserve">${esc(returnOrigin.reason)}</p><div class="buttons">${btnLink(reqHash(returnOrigin.requestId), `查看原采购单「${returnOrigin.requestTitle || '原申请'}」`, 'back')}</div></div>`
      )
    : '';
  const repair=origin ? bodyPanel('退回问题与修复','alert',`<p class="preserve">${esc(origin.reason)}</p><div class="buttons">${btnLink(reqHash(origin.requestId),'查看原申请','back')}<a class="btn compact" href="${fileUrl(origin.fileId)}" download>下载退回 STEP</a></div>` + (row.revisions||[]).map((rev,i)=>`<p><b>第 ${i+1} 次送审</b> · ${esc(time(rev.createdAt))}</p><p class="preserve">${esc(rev.note)}</p><a class="btn compact" href="${fileUrl(rev.fileId)}" download>下载送审 STEP</a> · ${esc(rev.snapshot.category || rev.snapshot.process)} · ${rev.snapshot.quantity} 件 · ${rev.snapshot.threads.length} 处攻丝`).join('')) : '';
  const warehouseBox = !row.trashedAt && ['ordered','received'].includes(row.state)
    ? bodyPanel('待拍照入库', 'stock', `<div class="stack"><p class="muted">采购已审批通过，到货后请前往入库管理逐项拍照确认入库。</p><div class="actions">${btnLink('/warehouse/#pending', '去入库管理拍照入库', 'stock', true)}</div></div>`)
    : !row.trashedAt && row.state === 'stocked'
      ? bodyPanel('已完成入库', 'check', `<div class="stack"><p class="muted">本单全部物料均已拍照验收并入库。</p><div class="actions">${btnLink('/warehouse/#received', '查看入库照片与凭证', 'stock')}</div></div>`)
      : '';

  const logisticsBox = row.trashedAt ? '' : renderRequestLogisticsPanel(row, meta, {
    esc, icon, time, editingParcelId, mcpCandidates: detailMcpCandidates,
  });

  const trashBanner = row.trashedAt
    ? `<section class="panel pc-trash-banner" role="region" aria-label="回收站状态">
        <div class="pc-trash-banner-main">
          <div class="pc-track-Headline">
            ${row.trashType === 'superseded' ? badge('回收站 · 已被顶掉', 'purple') : badge('回收站 · 已撤销', 'amber')}
            ${badge(`原状态：${labels[row.state] || row.state}`)}
            <strong>${row.remainingDays > 0 ? `剩余 ${row.remainingDays} 天后自动彻底清理` : '即将到期自动彻底清理'}</strong>
          </div>
          <div class="subline">
            移入人：${esc(row.trashedByName || '—')} · 移入时间：${esc(time(row.trashedAt))} · 到期清理：${esc(time(row.expiresAt))}
            ${row.trashReason ? ` · 原因：${esc(row.trashReason)}` : ''}
            ${row.supersededById ? ` · <a href="${esc(reqHash(row.supersededById))}">查看顶掉它的新采购单「${esc(row.supersededByTitle || '点击查看')}」 ›</a>` : ''}
          </div>
        </div>
        ${canManageTrash ? `<div class="buttons">
          <button type="button" class="btn primary" data-do="restore-request">${icon('refresh')}恢复此采购单</button>
          <button type="button" class="btn danger" data-do="purge-request">${icon('trash')}彻底删除</button>
        </div>` : ''}
      </section>`
    : '';

  const reqImagesPanel = row.images?.length
    ? bodyPanel(`采购单附图（${row.images.length}）`, 'image', `<div class="pc-detail-req-gallery">${row.images.map((img, i) => `<div class="pc-side-gallery-item">
        <button type="button" class="pc-side-gallery-thumb" data-do="view-req-image" data-index="${i}" title="查看大图：${esc(img.name)}">
          <img src="${esc(fileUrl(img.id))}" alt="${esc(img.name)}" loading="lazy">
        </button>
        <div class="pc-side-gallery-foot">
          <span class="pc-img-name" title="${esc(img.name)}">${esc(img.name)}</span>
          <a class="text-btn" href="${esc(fileUrl(img.id))}?download=1" download>下载</a>
        </div>
      </div>`).join('')}</div>`)
    : '';

  const headerActions = [
    row.trashedAt ? badge('回收站中', 'amber') : (row.activeItemCount===0?badge('全部零件已退回','amber'):stateBadge(row.state)),
    canEdit ? '<button type="button" class="btn" data-do="edit-request">编辑申请</button>' : '',
    canWithdraw ? `<button type="button" class="btn primary" data-do="withdraw-request">${icon('back')}撤回并修改</button>` : '',
    canTrash ? `<button type="button" class="btn" data-do="supersede-request">${icon('refresh')}修改重提（顶掉此单）</button>` : '',
    canTrash ? `<button type="button" class="btn danger" data-do="trash-request">${icon('trash')}撤销进回收站</button>` : '',
    refreshButton,
  ].filter(Boolean).join('');

  const backLink = row.trashedAt
    ? `<a href="#trash">${icon('back')} 返回回收站</a> · <a href="#requests">采购工作台</a>`
    : `<a href="#requests">${icon('back')} 返回采购工作台</a>`;

  view.innerHTML = `<div class="breadcrumb">${backLink}</div>` + title(row.title, '', headerActions) + trashBanner + (row.trashedAt ? '' : renderRequestTrackerBanner(row, meta, { esc, icon })) + `<div class="layout pc-detail-layout"><div class="stack">${repair}${itemRepair}${logisticsBox}${panel(`申请条目（${row.items.length}）`, 'list', lineTable(row.items, 'request', row, detailSelectedIndex))}${reqImagesPanel}${row.notes ? bodyPanel('申请说明', 'file', `<p class="preserve">${esc(row.notes)}</p>`) : ''}${bodyPanel('操作记录', 'clock', timeline)}</div><aside class="stack pc-detail-side">${row.items.length ? '<section class="panel" id="detail-preview-panel"></section>' : ''}${bodyPanel('申请信息', 'file', data)}${actionForm(actions)}${withdrawBox}${warehouseBox}</aside></div>`;
  hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
  if (row.items.length) selectDetailItem(detailSelectedIndex, false);
}
async function applyAction(form, action) {
  if (!request || (form.dataset.requestId && form.dataset.requestId !== request.id)) {
    throw new Error('当前展示的申请已切换，请确认后再提交审批。');
  }
  if (!action || !actionsFor(request).includes(action)) throw new Error('当前账号或申请状态不支持此操作，请刷新申请单。');
  const f = inputs(form);
  if (['reject','chiefReject','orderReject'].includes(action) && !f.note.trim()) throw new Error('请填写退回原因，便于申请人修改。');
  const data = { action };
  for (const key of ['note', 'supplier', 'orderReference', 'trackingNumber', 'location']) if (f[key]?.trim()) data[key] = f[key].trim();
  const id = request.id;
  await api(`${reqUrl(id)}/actions`, { method: 'POST', data });
  delete baskets.drafts[`request-${id}`];
  if (baskets.active === `request-${id}`) baskets.active = 'local';
  remember();
  notify(action === 'chiefApprove' ? '采购审批通过，物料已进入待入库。' : action === 'approve' ? '审核已通过，已转交采购总负责人。' : action === 'orderReject' ? '已从未下单退回给申请人修改。' : `已完成${actionLabels[action]}。`);
  meta = await api('/meta'); navigation.update(meta);
  await render();
}
function disposeModal() {
  if (modal) {
    modal.controller.abort();
    modal.viewer?.dispose();
    modal = null;
  }
  if (itemModal) {
    itemModal.controller.abort();
    itemModal.viewer?.dispose();
    itemModal = null;
  }
  lightbox = null;
  dialog.classList.remove('pc-cad-modal', 'pc-image-modal', 'pc-item-detail-modal');
  $('#preview-content').replaceChildren();
}
function closePreview() {
  if (dialog.open) dialog.close();
  disposeModal();
}
const disciplineTitleMap = Object.fromEntries(disciplines.map(d => [d.id, d.title]));
const metaLabels = [
  ['subCategory', '细分类别'],
  ['surface', '表面处理'],
  ['tolerance', '公差与粗糙度'],
  ['layers', '板子层数'],
  ['thicknessMm', '板厚'],
  ['copperOz', '外层铜厚'],
  ['solderMask', '阻焊颜色'],
  ['finish', '焊盘工艺'],
  ['boardSizeMm', '单片外形尺寸'],
  ['smt', 'SMT / 钢网'],
  ['package', '封装'],
  ['lcscCode', '立创商城编号'],
  ['brand', '品牌 / 原厂'],
  ['designator', '位号'],
  ['notesSpec', '补充规格说明'],
];
function canReturnSingleItem(item, row = request) {
  if (!meta || !row || !item || row.trashedAt) return false;
  if (item.returnReason || item.quoteState === 'returned') return false;
  if (row.itemReceipts?.[item.id] || item.receiptId) return false;
  if (['pending', 'issue'].includes(item.quoteState)) return false;
  const owner = String(row.applicantId) === String(meta.user.id);
  if (row.state === 'submitted') {
    return Boolean((row.reviewerIds || []).includes(meta.user.id) || (!owner && meta.user.superAdmin));
  }
  if (row.state === 'approved') {
    return Boolean(meta.procurementChief || meta.user.superAdmin);
  }
  if (row.state === 'ordered') {
    return isUnplacedOrder(row) && canReturnOrderRole(row);
  }
  return false;
}
function renderItemDetailMetaPairs(item, row) {
  const m = item.meta && typeof item.meta === 'object' ? item.meta : {};
  const subtotal = Number(item.quantity || 0) * Number(item.unitPriceCents || 0);
  const pairs = [
    pair('物料名称', item.name),
    pair('采购专业', disciplineTitleMap[item.discipline] || row.teamName || '—'),
    pair('采购类别', itemCategory(item)),
    pair('数量', `${item.quantity} ${item.unit || ''}`),
    pair('预算单价', item.unitPriceCents ? money(item.unitPriceCents) : '待核价'),
    ...(item.unitPriceCents ? [pair('预算小计', money(subtotal))] : []),
    ...(item.vendor ? [pair('厂商 / 渠道', item.vendor)] : []),
    ...(item.material ? [pair('材料', item.material)] : []),
    ...(item.process ? [pair('加工工艺', item.process)] : []),
  ];
  for (const [k, label] of metaLabels) {
    if (m[k]) pairs.push(pair(label, m[k]));
  }
  const receipt = row.itemReceipts?.[item.id];
  pairs.push(
    pair('申请人', row.applicantName),
    pair('所属车组', row.teamName || '待匹配'),
    pair('所属采购单', row.title),
    pair('创建时间', time(row.createdAt)),
  );
  if (receipt) {
    pairs.push(
      pair('入库人', receipt.receivedBy || '—'),
      pair('入库时间', time(receipt.receivedAt)),
      ...(receipt.stockLocation ? [pair('入库库位', receipt.stockLocation)] : []),
    );
  }
  return `<dl class="data-pairs">${pairs.join('')}</dl>`;
}
async function openItemDetail(index, sourceRow = request) {
  const row = sourceRow || request;
  const items = row?.items || [];
  if (!items.length) return;
  const idx = Math.max(0, Math.min(Number(index) || 0, items.length - 1));
  const item = items[idx];
  if (!item) return;
  if (route().name === 'request' && row === request) {
    selectDetailItem(idx, false).catch(() => {});
  }
  if (dialog.open) closePreview();
  const photos = buildInspectorImageEntries({ item, parentReq: row, fileUrl });
  const ctx = itemModal = {
    request: row,
    item,
    index: idx,
    photos,
    photoIndex: 0,
    viewer: null,
    controller: new AbortController(),
  };
  const signal = ctx.controller.signal;
  dialog.classList.add('pc-item-detail-modal');
  const canReturn = canReturnSingleItem(item, row);
  const returned = Boolean(item.returnReason || item.quoteState === 'returned');
  const itemReceipt = row.itemReceipts?.[item.id];
  const marks = itemHoleMarks(item);
  const parsedSpec = item.kind === 'machining' ? detailSpecs(item.spec) : { notes: new Map(), spec: String(item.spec || '').trim() };
  const cleanSpec = parsedSpec.spec;
  const statusPill = returned
    ? badge('已单独退回', 'red')
    : itemReceipt
      ? badge('已拍照入库', 'green')
      : stateBadge(row.state);
  const navBtns = items.length > 1
    ? `<button type="button" class="btn compact" data-do="item-detail-prev" ${idx <= 0 ? 'disabled' : ''}>‹ 上一件</button><span class="counter">${idx + 1} / ${items.length}</span><button type="button" class="btn compact" data-do="item-detail-next" ${idx >= items.length - 1 ? 'disabled' : ''}>下一件 ›</button>`
    : '';
  const links = [
    item.fileId ? `<a class="btn compact" href="${esc(fileUrl(item.fileId))}" download>下载 STEP</a>` : '',
    item.drawingFileId ? `<a class="btn compact" href="${esc(fileUrl(item.drawingFileId))}" download>下载 DWG</a>` : '',
    item.archiveFileId ? `<a class="btn compact" href="${esc(fileUrl(item.archiveFileId))}" download>${icon('file')}Gerber (.zip)</a>` : '',
    safeUrl(item.url) ? `<a class="btn compact" href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">打开商品链接 ${icon('link')}</a>` : '',
    item.quoteId && canQuote() ? btnLink('#quote/' + enc(item.quoteId), '报价回执', 'file') : '',
    item.revisionId ? btnLink(reqHash(item.revisionId), '查看修复 · ' + (labels[item.revisionState] || ''), 'clock') : '',
    item.returnRevisionId ? btnLink(reqHash(item.returnRevisionId), '查看修订单 · ' + (labels[item.returnRevisionState] || ''), 'clock') : '',
    itemReceipt?.hasPhoto !== false && itemReceipt?.receiptId ? `<a class="btn compact" href="/api/warehouse/receipts/${enc(itemReceipt.receiptId)}/photo" target="_blank" rel="noopener">查看入库照片</a>` : '',
    route().name !== 'request' ? `<a class="btn compact" href="${esc(reqHash(row.id))}" data-do="close-preview">进入完整采购单</a>` : '',
  ].filter(Boolean).join('');

  const visualPane = item.fileId
    ? `<div class="stack pc-item-detail-visual">
        ${viewerPanel('preview', '正在读取原始 STEP…')}
        ${bodyPanel('孔位与加工标注', 'tag', `<p id="preview-pick" class="muted">点击三维模型孔壁或标注可定位查看。</p>${markList(marks, parsedSpec.notes, false)}`)}
        ${photos.length ? renderSideImageGallery(photos, { esc, icon, title: '上传图片 / 附图', zoomAttr: 'data-item-modal-img-zoom' }) : ''}
      </div>`
    : photos.length
      ? `<div class="stack pc-item-detail-visual">
          ${bodyPanel(`参考图片 / 附图（${photos.length}）`, 'image', `<div id="item-modal-photo-stage" class="pc-inline-preview pc-item-modal-photo">${renderInlinePhotoStage(photos, 0, { esc, icon, targetAttr: 'data-item-modal-img' })}</div>`)}
        </div>`
      : `<div class="stack pc-item-detail-visual">
          ${bodyPanel('货品外观 / 图纸', 'part', `<div class="pc-preview-message">${renderVisualThumb(item, { esc, parentReq: row })}<span>${item.drawingFileId ? '已附 DWG 二维图纸，可点击右侧「下载 DWG」查看。' : item.archiveFileId ? '已附 Gerber 制板压缩包，可点击右侧下载。' : '此货品无 STEP 三维模型或上传图片。'}</span></div>`)}
        </div>`;

  const noteCard = item.note
    ? `<div class="pc-note-callout"><strong>单件备注</strong><p class="preserve">${esc(item.note)}</p></div>`
    : '';

  const stageHint = row.state === 'submitted'
    ? '当前处于「待组长审批」阶段'
    : row.state === 'approved'
      ? '当前处于「待采购审批」阶段'
      : '当前处于「未下单」阶段';
  let returnSection = '';
  if (canReturn) {
    returnSection = bodyPanel(
      '单独退回此货品',
      'back',
      `<form id="item-return-form" class="action-form pc-item-return-card" data-request-id="${esc(row.id)}" data-item-id="${esc(item.id)}" data-item-name="${esc(item.name)}">
        <p class="muted">${esc(stageHint)}。仅将此件退回给申请人（<strong>${esc(row.applicantName)}</strong>）生成独立修订单修改重提；本采购单内其余未退回货品不受影响、可继续审批采购。若本单全部货品均被单独退回，原单将自动移入回收站并由修订单替代。</p>
        <div class="fields">${field('单独退回原因（必填）', '<textarea name="reason" rows="3" maxlength="2000" required placeholder="例如：规格型号不对 / 数量需修改 / 缺少图纸或链接 / 厂家不接单，请修改后重新提交"></textarea>', true)}</div>
        <p class="inline-error" id="item-detail-error" role="alert" hidden></p>
        <div class="actions"><button class="btn danger" type="submit">${icon('back')}单独退回此货品</button></div>
      </form>`
    );
  } else if (returned) {
    const revId = item.returnRevisionId || item.revisionId;
    const revState = item.returnRevisionState || item.revisionState;
    const reasonText = item.returnReason || item.quoteReason || '该货品已退回。';
    const whoLine = item.returnActorName
      ? `<div class="subline">退回人：<strong>${esc(item.returnActorName)}</strong>${item.returnCreatedAt ? ` · ${esc(time(item.returnCreatedAt))}` : ''}${item.returnSourceState ? ` · 阶段：${esc(labels[item.returnSourceState] || item.returnSourceState)}` : ''}</div>`
      : '';
    returnSection = bodyPanel(
      '已单独退回记录',
      'alert',
      `<div class="stack">${whoLine}<p class="preserve">${esc(reasonText)}</p>${revId ? `<div class="buttons">${btnLink(reqHash(revId), '前往修订单 · ' + (labels[revState] || revState || '查看'), 'clock')}</div>` : ''}</div>`
    );
  } else if (['pending', 'issue'].includes(item.quoteState) && canQuote()) {
    returnSection = bodyPanel('铨洲报价核对中', 'file', `<div class="stack"><p class="muted">该零件当前正在铨洲报价批次中，请在报价回执页按零件退回或撤销送报。</p><div class="buttons">${btnLink('#quote/' + enc(item.quoteId), '打开报价回执', 'file')}</div></div>`);
  } else if (row.state === 'ordered' && !isUnplacedOrder(row) && canReturnOrderRole(row) && !itemReceipt) {
    returnSection = bodyPanel('单件退回说明', 'alert', '<p class="muted">本采购单已关联订单或快递包裹，无法直接退回。若厂家取消订单，请先在详情页移除关联包裹恢复「未下单」状态后再单独退回。</p>');
  }

  const infoPane = `<div class="stack pc-item-detail-info">
    ${noteCard}
    ${bodyPanel('货品详细信息', 'part', `<div class="stack">${renderItemDetailMetaPairs(item, row)}${cleanSpec ? `<div><div class="subline">完整规格 / 加工要求</div><p class="preserve pc-spec">${esc(cleanSpec)}</p></div>` : ''}${!item.note ? '<div class="subline">单件备注：—</div>' : ''}${links ? `<div class="buttons">${links}</div>` : ''}</div>`)}
    ${bodyPanel('当前状态与进度', 'clock', renderItemProgressCell(item, row, { esc }))}
    ${returnSection}
  </div>`;

  $('#preview-content').innerHTML = `<div class="dialog-head">
      <div class="pc-item-head"><h2 id="preview-title">单件详情 · ${esc(item.name)}</h2>${statusPill}</div>
      <div class="actions">${navBtns}<button type="button" class="btn compact" data-do="close-preview" aria-label="关闭详情">${icon('close')}</button></div>
    </div>
    <div class="dialog-body pc-item-detail-grid">${visualPane}${infoPane}</div>`;
  dialog.showModal();

  if (item.fileId) {
    try {
      const [response, factory] = await Promise.all([fetchChecked(fileUrl(item.fileId), { signal }), viewerFactory()]);
      const buffer = await response.arrayBuffer();
      if (signal.aborted || itemModal !== ctx) return;
      const viewer = ctx.viewer = factory.create($('#preview-canvas'), {
        onPick: pickPreview,
        onUnavailable: message => { const p = $('#preview-pick'); if (p) p.textContent = message; },
      });
      const info = await viewer.load(buffer, { findHoles: true });
      if (signal.aborted || itemModal !== ctx) { viewer.dispose(); if (ctx.viewer === viewer) ctx.viewer = null; return; }
      viewer.setAnnotations(marks);
      showDimensions('preview', info);
      statusText('preview', '');
    } catch (error) {
      if (abortError(error) || signal.aborted || itemModal !== ctx) return;
      statusText('preview', viewerError(error), true);
    }
  }
}
function renderLightboxContent() {
  if (!lightbox || !lightbox.images.length) return;
  const total = lightbox.images.length;
  const idx = ((lightbox.index % total) + total) % total;
  lightbox.index = idx;
  const cur = lightbox.images[idx];
  const nav = total > 1
    ? `<button type="button" class="btn compact" data-do="lightbox-prev" aria-label="上一张">‹ 上一张</button><span class="counter">${idx + 1} / ${total}</span><button type="button" class="btn compact" data-do="lightbox-next" aria-label="下一张">下一张 ›</button>`
    : '';
  const backBtn = lightbox.returnTo
    ? '<button type="button" class="btn compact" data-do="lightbox-return">‹ 返回单件详情</button>'
    : '';
  const thumbs = total > 1
    ? `<div class="pc-lightbox-thumbs">${lightbox.images.map((img, i) => `<button type="button" class="pc-inline-strip-btn${i === idx ? ' active' : ''}" data-do="lightbox-jump" data-index="${i}" title="${esc(img.name || '')}"><img src="${esc(img.url)}" alt="${esc(img.name || '')}"></button>`).join('')}</div>`
    : '';
  $('#preview-content').innerHTML = `<div class="dialog-head">
      <h2 id="preview-title">${esc(lightbox.title ? `${lightbox.title} · ` : '')}${esc(cur.name || '图片预览')}</h2>
      <div class="actions">
        ${backBtn}
        ${nav}
        ${cur.downloadUrl ? `<a class="btn compact" href="${esc(cur.downloadUrl)}" download>下载原图</a>` : ''}
        <button type="button" class="btn compact" data-do="close-preview" aria-label="关闭预览">${icon('close')}</button>
      </div>
    </div>
    <div class="dialog-body pc-lightbox-body">
      <div class="pc-lightbox-stage"><img src="${esc(cur.url)}" alt="${esc(cur.name || '图片预览')}"></div>
      ${thumbs}
    </div>`;
}
function openImagePreview(images, startIndex = 0, titleText = '', returnTo = null) {
  const list = (images || []).filter(img => img?.url);
  if (!list.length) return;
  if (dialog.open) closePreview();
  dialog.classList.remove('pc-cad-modal', 'pc-item-detail-modal');
  dialog.classList.add('pc-image-modal');
  lightbox = { images: list, index: Math.max(0, Math.min(startIndex, list.length - 1)), title: titleText, returnTo };
  renderLightboxContent();
  dialog.showModal();
}
function pickPreview(face, focus = false) {
  const activeModal = modal || itemModal;
  if (!activeModal) return;
  activeModal.viewer?.selectFace(face, { focus });
  const mark = itemHoleMarks(activeModal.item).find(t => activeModal.viewer.holeKey(t) === activeModal.viewer.holeKey(face));
  const target = $('#preview-pick');
  if (target) target.textContent = `${faceLabel(face)} · ${mark?.kind === 'plain' ? '不攻丝' : mark ? `${mark.thread} · ${mark.depthMode === 'supplier' ? '攻丝' : mark.through ? '贯穿攻丝' : `深 ${mark.depthMm} mm`}` : '此面无孔位标注'}`;
}
async function openPreview(item) {
  if (!item?.fileId) throw new Error('此条目没有 STEP 附件。');
  if (dialog.open) closePreview();
  const ctx = modal = { item, controller: new AbortController(), viewer: null };
  const signal = ctx.controller.signal;
  dialog.classList.add('pc-cad-modal');
  $('#preview-content').innerHTML = `<div class="dialog-head"><h2 id="preview-title">3D 模型预览 · ${esc(item.name)}</h2><div class="actions"><a class="btn compact" href="${esc(fileUrl(item.fileId))}" download>下载 STEP</a>${item.drawingFileId ? `<a class="btn compact" href="${esc(fileUrl(item.drawingFileId))}" download>下载 DWG</a>` : ''}<button class="btn compact" data-do="close-preview" aria-label="关闭预览">${icon('close')}</button></div></div><div class="dialog-body pc-cad-modal-body">${viewerPanel('preview', '正在读取原始 STEP…')}${bodyPanel('孔位与加工标注', 'tag', `<p id="preview-pick" class="muted">点击三维模型孔壁或标注可定位查看。</p>${markList(itemHoleMarks(item), detailSpecs(item.spec).notes, false)}`)}</div>`;
  dialog.showModal();
  try {
    const [response, factory] = await Promise.all([fetchChecked(fileUrl(item.fileId), { signal }), viewerFactory()]);
    const buffer = await response.arrayBuffer();
    if (signal.aborted) return;
    const viewer = ctx.viewer = factory.create($('#preview-canvas'), { onPick: pickPreview, onUnavailable: message => { $('#preview-pick').textContent = message; } });
    const marks = itemHoleMarks(item);
    const info = await viewer.load(buffer, {findHoles:true});
    if (signal.aborted) return;
    viewer.setAnnotations(marks);
    showDimensions('preview', info);
    statusText('preview', '');
  } catch (error) {
    if (abortError(error) || signal.aborted) return;
    statusText('preview', viewerError(error), true);
  }
}
function viewerTool(button) {
  const toolbar = button.closest('[data-viewer]');
  const viewer = toolbar.dataset.viewer === 'model' ? liveViewer : (modal?.viewer || itemModal?.viewer);
  if (!viewer) return;
  switch (button.dataset.tool) {
    case 'fit': viewer.fit(); break;
    case 'in': viewer.zoom(1.25); break;
    case 'out': viewer.zoom(0.8); break;
    default:
      viewer.setMode(button.dataset.tool);
      for (const btn of toolbar.querySelectorAll('[aria-pressed]')) btn.setAttribute('aria-pressed', String(btn === button));
  }
}

let remoteQuery = '', remotePages = [''], nextRemotePage = '';
const syncNames = { pending: '待同步', synced: '已同步', failed: '同步失败' };
function stockRows(items, remote = false) {
  if (!items.length) return empty('stock', '没有符合条件的库存', remote ? '可以调整关键词再查询。' : '完成入库后，物料数量和库位会显示在这里。');
  const headers = ['物料名称', '规格', '库存数量', '库位'];
  if (!remote) headers.push('更新时间');
  return table(headers, items.map(it => `<tr><td class="item-name">${esc(it.name)}${remote ? '' : '<div>' + badge(it.category) + '</div>'}</td><td class="preserve">${esc(it.spec || '—')}</td><td class="num">${esc(it.quantity)} ${esc(it.unit)}</td><td>${esc(it.location || '—')}</td>${remote ? '' : `<td class="num">${esc(time(it.updatedAt))}</td>`}</tr>`));
}
function receiptRows(receipts) {
  if (!receipts.length) return empty('clock', '暂无入库流水', '入库后可在此查看入库人和飞书同步状态。');
  return table(['物料 / 申请单', '数量', '库位', '入库人', '时间', '飞书流水'], receipts.map(receipt => `<tr><td><a class="item-name" href="${esc(reqHash(receipt.requestId))}">${esc(receipt.itemName)}</a><div>${badge(receipt.category)}${receipt.teamName ? ' ' + badge(receipt.teamName, 'blue') : ''}</div></td><td>${esc(receipt.quantity)} ${esc(receipt.unit || '')}</td><td>${esc(receipt.location || '—')}</td><td><strong>${esc(receipt.actorName || '—')}</strong></td><td class="num">${esc(time(receipt.createdAt))}</td><td>${badge(syncNames[receipt.feishuStatus] || receipt.feishuStatus || '未知', ({ synced: 'green', failed: 'red', pending: 'amber' })[receipt.feishuStatus])}</td></tr>`));
}
function syncPanel(status) {
  const sync = hasRole('storekeeper') && status.baseConfigured ? '<button type="button" class="btn compact" data-do="sync-feishu">同步入库流水</button>' : '';
  const counts = `<div class="subline">待同步 ${esc(status.pending)} 条 · 已同步 ${esc(status.synced)} 条 · 失败 ${esc(status.failed)} 条</div>`;
  const statusLabel = status.baseConfigured ? badge('流水表已配置', 'green') : badge('流水表未配置', 'amber');
  return bodyPanel('飞书入库流水', 'refresh', `<div class="actions">${statusLabel}${sync}</div>${!status.baseConfigured ? `<p class="subline">${status.configured ? '已配置飞书应用，还需配置入库流水表。' : '在 NAS 配置飞书应用和入库流水表后可同步。'}</p>` : ''}${counts}${status.lastError ? `<p class="subline">最近错误 · ${esc(status.lastError)}</p>` : ''}`);
}
async function inventoryPage(signal) {
  const remote = route().key === 'feishu';
  view.innerHTML = title('物料库存', '按物料名称、规格、车组或入库人查询数量、库位与流水。') + `<div class="stack"><div class="actions">${remote ? btnLink('#inventory', '本地库存', 'stock') : badge('本地库存', 'blue')}${remote ? badge('飞书现有库存', 'blue') : btnLink('#inventory/feishu', '飞书现有库存', 'layers')}</div><section class="panel"><form class="toolbar" id="inventory-filter">${searchBox(remote ? remoteQuery : stockQuery, remote ? '搜索名称或规格' : '搜索名称、规格、车组或入库人')}${remote ? '' : `<select name="category" aria-label="采购类别">${option('', '全部类别', stockKind)}${categoryOptions(stockKind)}</select>`}<button class="btn">查询</button></form><div id="stock-results">${loading('正在读取库存…')}</div></section><div id="stock-extra" class="stack"></div><div id="sync-status">${loading('正在读取飞书配置状态…')}</div></div>`;
  async function drawSync() {
    try {
      const status = await api('/feishu/status', { signal });
      if (!signal.aborted) $('#sync-status').innerHTML = syncPanel(status);
      return status;
    } catch (error) {
      if (!signal.aborted) $('#sync-status').innerHTML = errBox(error);
      if (error.status === 401) throw error;
      return null;
    }
  }
  async function drawLocal() {
    const { items, receipts } = await api(`/inventory?q=${enc(stockQuery)}&category=${enc(stockKind)}`, { signal });
    if (signal.aborted) return;
    $('#stock-results').innerHTML = stockRows(items);
    $('#stock-extra').innerHTML = panel('入库流水', 'clock', receiptRows(receipts));
  }
  if (!remote) { await Promise.all([drawLocal(), drawSync()]); return; }
  nextRemotePage = '';
  const status = await drawSync();
  if (signal.aborted) return;
  if (status && status.inventoryConfigured === false) {
    $('#stock-results').innerHTML = empty('layers', '飞书库存表尚未配置', '请由项管在 NAS 配置现有仓库表及其字段映射。');
    return;
  }
  const query = new URLSearchParams({ q: remoteQuery });
  const token = remotePages.at(-1);
  if (token) query.set('pageToken', token);
  try {
    const data = await api(`/feishu/inventory?${query}`, { signal });
    if (signal.aborted) return;
    nextRemotePage = data.hasMore ? data.nextPageToken || '' : '';
    $('#stock-results').innerHTML = stockRows(data.items, true);
    $('#stock-extra').innerHTML = `<div class="buttons"><button type="button" class="btn" data-do="remote-prev"${remotePages.length === 1 ? ' disabled' : ''}>上一页</button><span class="muted">第 ${remotePages.length} 页</span><button type="button" class="btn" data-do="remote-next"${nextRemotePage ? '' : ' disabled'}>下一页</button></div>`;
  } catch (error) {
    if (signal.aborted) return;
    if (error.status === 401) throw error;
    $('#stock-results').innerHTML = empty('alert', '无法读取飞书现有库存', error.message, '<button class="btn" data-do="reload">重试</button>');
  }
}
async function syncFeishu() {
  const result = await api('/feishu/sync', { method: 'POST', data: {} });
  notify(`入库流水同步完成。已同步 ${result.synced} 条，失败 ${result.failed} 条，待同步 ${result.pending} 条。`, result.failed > 0);
  await render();
}
function memberLabel(user) {
  const status = user.directoryPending == null ? '站点账号' : user.directoryPending ? '待首次登录' : '';
  const parts = [user.name || user.username, user.departments, user.clubOffice, user.role === 'admin' ? '网站管理员' : '', status, '账号 ' + user.id];
  return parts.filter(Boolean).join(' · ');
}

async function permissionsPage(signal) {
  const initialTeam = $('#leader-form select[name=teamId]')?.value || '';
  view.innerHTML = loading('正在读取负责人设置与菜鸟驿站登录状态…');
  const current = await api('/meta', { signal });
  if (signal.aborted) return;
  meta = current;
  $('#admin-link').hidden = !projectManager();
  navigation.update(meta);
  if (!meta.manageDuties && !meta.cainiaoManager && !meta.procurementChief) {
    view.innerHTML = empty('lock', '需要管理员或菜鸟驿站负责人权限', '车组负责人、全队采购负责人与菜鸟驿站负责人仅由管理员设置；菜鸟驿站扫码登录仅向已任命的菜鸟驿站负责人开放。', btnLink('#progress', '查看采购流程进度', 'truck', true));
    return;
  }

  let cainiaoBelowChief = '';
  if (meta.cainiaoManager) {
    const mcpStatus = await api('/mcp/status', { signal });
    if (signal.aborted) return;
    if (mcpStatus.activeQrSession?.active) activeQrSession = mcpStatus.activeQrSession;
    cainiaoBelowChief = renderChiefCainiaoPanel({
      status: mcpStatus,
      qrSession: activeQrSession,
      managerName: meta.user.name || meta.user.username || '',
      esc,
      icon,
      time,
    });
  } else {
    activeQrSession = null;
    const mcpStatus = (projectManager() || meta.procurementChief) ? await api('/mcp/status', { signal }).catch(() => null) : null;
    if (signal.aborted) return;
    cainiaoBelowChief = renderChiefCainiaoRestrictedPanel({
      status: mcpStatus,
      cainiaoManagers: meta.cainiaoManagers || [],
      esc,
      icon,
      time,
    });
  }

  const allChiefNames = (meta.chiefs || []).map(c => c.name).join('、') || '暂未指定';
  const allCainiaoNames = (meta.cainiaoManagers || []).map(c => c.name).join('、') || '暂未指定';

  if (!meta.manageDuties) {
    if (meta.cainiaoManager) {
      const cainiaoReadOnly = `<p class="muted">当前菜鸟驿站负责人：<strong>${esc(allCainiaoNames)}</strong>；全队采购负责人：<strong>${esc(allChiefNames)}</strong>（职责任命仅管理员可修改）。你作为菜鸟驿站负责人，可在正下方扫码登录菜鸟驿站 / 淘宝 / 京东账号并自动同步采购订单与取件码。</p>`;
      view.innerHTML = title('菜鸟驿站账号与订单同步', '菜鸟驿站负责人独立于采购负责人，扫码登录后自动全量同步并匹配站内采购快递。') +
        '<div class="stack">' +
          bodyPanel('菜鸟驿站负责人', 'truck', cainiaoReadOnly, '<span class="badge">仅管理员可修改任命</span>') +
          cainiaoBelowChief +
        '</div>';
      if (activeQrSession?.active) startQrPolling();
      return;
    }
    const chiefReadOnly = `<p class="muted">当前全队采购负责人：<strong>${esc(allChiefNames)}</strong>；当前菜鸟驿站负责人：<strong>${esc(allCainiaoNames)}</strong>。两项职责已独立分开：采购负责人负责全队采购二审、送铨洲报价与汇总导出；菜鸟驿站扫码登录与快递同步由菜鸟驿站负责人独立操作。</p>`;
    view.innerHTML = title('负责人与菜鸟驿站状态', '全队采购负责人与菜鸟驿站负责人职责名单（只读）。') +
      '<div class="stack">' +
        bodyPanel('职责分工说明', 'lock', chiefReadOnly, '<span class="badge">仅管理员可修改任命</span>') +
        cainiaoBelowChief +
      '</div>';
    return;
  }

  const teamForm = `<form id="team-form"><div class="fields">
    ${field('车组名称', '<input name="name" maxlength="100" placeholder="例如：步兵车组" required>', true)}
    </div><div class="form-foot"><button class="btn">创建车组</button></div></form>`;
  view.innerHTML = title('负责人设置', '管理员可分别独立设置车组负责人、全队采购负责人与菜鸟驿站负责人（均支持多人）；菜鸟驿站与采购负责人互不绑定。', projectManager() ? btnLink('/admin/', '账号管理', 'team') : '') +
    '<div class="stack">' +
      panel('车组负责人', 'team', '<div id="team-leaders"></div>') +
      panel('全队采购负责人', 'lock', '<div id="chief-leaders"></div>', '<span class="muted">负责采购二审、送铨洲报价与汇总导出 · 支持多人</span>') +
      panel('菜鸟驿站负责人', 'truck', '<div id="cainiao-leaders"></div>', '<span class="muted">独立负责菜鸟 / 淘宝 / 京东扫码登录与快递同步 · 支持多人</span>') +
      (meta.rosterEnabled ? '' : bodyPanel('创建车组', 'plus', teamForm)) +
      cainiaoBelowChief +
    '</div>';

  mountTeamLeaders($('#team-leaders'), {
    meta, initialTeam, memberLabel,
    onSave:(button,data,editing) => write(button,async () => {
      await api('/assignments',{method:editing ? 'PATCH' : 'PUT',data});
      notify(editing ? '车组负责人已变更。' : '车组负责人已添加。'); await render();
    }),
    onRemove:(button,lead) => write(button,async () => {
      const {removed} = await api('/assignments',{method:'DELETE',data:{teamId:lead.teamId,userId:lead.userId,role:'lead'}});
      notify(removed ? '这条车组负责人任命已删除。' : '这条任命已不存在。'); await render();
    })
  });

  mountChiefEditors($('#chief-leaders'), {
    meta, memberLabel,
    onSave:(button,data,editing) => write(button,async () => {
      await api('/chiefs',{method:editing ? 'PATCH' : 'POST',data});
      notify(editing ? '全队采购负责人已变更。' : '已添加全队采购负责人。'); await render();
    }),
    onRemove:(button,chief) => write(button,async () => {
      const {removed} = await api('/chiefs',{method:'DELETE',data:{userId:chief.userId}});
      notify(removed ? `已移除${chief.name}的采购负责人职责。` : '该任命已不存在。'); await render();
    })
  });

  mountCainiaoManagers($('#cainiao-leaders'), {
    meta, memberLabel,
    onSave:(button,data,editing) => write(button,async () => {
      await api('/cainiao-managers',{method:editing ? 'PATCH' : 'POST',data});
      notify(editing ? '菜鸟驿站负责人已变更。' : '已添加菜鸟驿站负责人。'); await render();
    }),
    onRemove:(button,mgr) => write(button,async () => {
      const {removed} = await api('/cainiao-managers',{method:'DELETE',data:{userId:mgr.userId}});
      notify(removed ? `已移除${mgr.name}的菜鸟驿站负责人职责。` : '该任命已不存在。'); await render();
    })
  });

  if (route().name === 'members') $('#leader-form select[name=teamId]').focus({preventScroll:true});
  if (meta.cainiaoManager && activeQrSession?.active) startQrPolling();
}
async function write(button, handler) {
  if (saving) return;
  saving = true;
  const previous = button ? [...button.childNodes] : [];
  if (button) { button.disabled = true; button.textContent = '正在保存…'; }
  view.inert = true;
  $('#tabs').inert = true;
  try { await handler(); }
  catch (error) {
    if (error.status === 401) authGate();
    notify(error.message || '未能完成操作。', true);
  } finally {
    saving = false;
    view.inert = false;
    $('#tabs').inert = false;
    if (button?.isConnected) { button.disabled = false; button.replaceChildren(...previous); }
  }
}
function showInput(form, selector, control, show) {
  $(selector, form).hidden = !show;
  const input = form.elements.namedItem(control);
  input.disabled = !show;
  input.required = show;
}
function saveFormTyping(element) {
  const form = element.form;
  if (form?.id === 'cart-form' && ['title', 'notes', 'teamId', 'supersedesRequestId'].includes(element.name)) {
    cart()[element.name] = element.value;
    if (element.name === 'supersedesRequestId') {
      const match = (meta?.revocableRequests || []).find(r => r.id === element.value);
      cart().supersedesTitle = match?.title || '';
      cart().supersedesUpdatedAt = match?.updatedAt || '';
    }
    remember();
  }
  if (form?.id === 'machine-form' && Object.hasOwn(machine.values, element.name)) machine.values[element.name] = element.value;
}
async function uploadGerber(chosen) {
  if (!chosen) return;
  if (!/\.zip$/i.test(chosen.name)) throw new Error('PCB 制板文件请选择 .zip 格式的 Gerber 压缩包。');
  if (!chosen.size || chosen.size > maxFileSize) throw new Error('Gerber 压缩包须为 1 字节～64 MiB。');
  const seq = ++gerberSeq;
  const targetKey = $('#discipline-form')?.dataset.key || '';
  gerberState = { targetKey, fileId: null, name: chosen.name, uploading: true, removed: false };
  const statusEl = $('#gerber-file-status');
  if (statusEl) statusEl.innerHTML = `${icon('file')}<span>正在上传 ${esc(chosen.name)}…</span>`;
  try {
    const id = await upload(chosen, 'gerber');
    if (seq !== gerberSeq) return;
    gerberState = { targetKey, fileId: id, name: chosen.name, uploading: false, removed: false };
    if ($('#gerber-file-status') && ($('#discipline-form')?.dataset.key || '') === targetKey) {
      $('#gerber-file-status').innerHTML = `${icon('file')}<span>${esc(chosen.name)}</span><button type="button" class="text-btn" data-do="remove-gerber">移除附件</button>`;
    }
    notify(`Gerber 压缩包「${chosen.name}」已上传至机械盘。`);
  } catch (error) {
    if (seq !== gerberSeq) return;
    gerberState = null;
    if ($('#gerber-file-status') && ($('#discipline-form')?.dataset.key || '') === targetKey) {
      $('#gerber-file-status').innerHTML = `${icon('alert')}<span>上传失败，请重新选择有效的 .zip 文件</span>`;
    }
    throw error;
  }
}

view.addEventListener('input', event => {
  const el = event.target;
  saveFormTyping(el);
  if (el.form?.dataset.parcelForm && ['pickupCode', 'pickupStation', 'carrier', 'trackingNumber'].includes(el.name)) {
    el.dataset.smsAutofill = el.value.trim() ? 'manual' : '';
    return;
  }
  if (el.name === 'smsText' && el.form?.dataset.parcelForm) {
    const parsed = parseSmsClientPreview(el.value) || { pickupCode: '', pickupStation: '', carrier: '', trackingNumber: '', stage: '' };
    const f = el.form.elements;
    for (const key of ['pickupCode', 'pickupStation', 'carrier', 'trackingNumber']) {
      const ctrl = f[key];
      if (!ctrl) continue;
      if (!ctrl.value || ctrl.dataset.smsAutofill === 'auto') {
        ctrl.value = parsed[key] || '';
        ctrl.dataset.smsAutofill = ctrl.value ? 'auto' : '';
      }
    }
    if (f.stage && f.stage.dataset.smsAutofill !== 'manual') {
      if (parsed.stage) {
        f.stage.value = parsed.stage;
        f.stage.dataset.smsAutofill = 'auto';
      } else if (f.stage.dataset.smsAutofill === 'auto') {
        f.stage.value = 'ordered';
        f.stage.dataset.smsAutofill = '';
      }
    }
  }
});
view.addEventListener('change', async event => {
  const el = event.target;
  try {
    saveFormTyping(el);
    if (el.form?.dataset.parcelForm && el.name === 'stage') {
      el.dataset.smsAutofill = 'manual';
      return;
    }
    if (el.form?.id === 'progress-filter-form' && (el.tagName === 'SELECT' || el.type === 'checkbox')) {
      const f = inputs(el.form);
      progressFilters.q = (f.q || '').trim();
      progressFilters.teamId = f.teamId || '';
      progressFilters.mine = Boolean(f.mine);
      progressFilters.hideStocked = Boolean(f.hideStocked);
      await render();
      return;
    }
    if (el.form?.id === 'trash-filter-form' && (el.tagName === 'SELECT' || el.type === 'checkbox')) {
      const f = inputs(el.form);
      trashFilters.q = (f.q || '').trim();
      trashFilters.type = f.type || '';
      trashFilters.mine = Boolean(f.mine);
      await render();
      return;
    }
    if (el.dataset.imageInput) {
      const scope = el.dataset.imageInput;
      const chosen = Array.from(el.files || []);
      el.value = '';
      await uploadImagesToScope(scope, chosen, false);
      return;
    }
    if (el.dataset.parcelQuickStage && request) {
      const parcelId = el.dataset.parcelQuickStage;
      const nextStage = el.value;
      await write(null, async () => {
        await api(`${reqUrl(request.id)}/parcels/${enc(parcelId)}`, { method: 'PATCH', data: { stage: nextStage } });
        notify(nextStage === 'arrived' ? '已标记到货；如有驿站取件码可点「编辑/填取件码」补充。' : '已更新包裹发货状态。');
        await render();
      });
      return;
    }
    if (el.id==='machine-no-taps') { machine.skipPreview=el.checked; if(el.checked)selectMark(null); updateMachineButton(); }
    if (el.name==='category' && el.form?.id==='machine-form') updateMachineButton();
    if (el.id === 'pick-step' || el.id === 'pick-drawing') { takeFiles(el.files, el.id === 'pick-drawing'); el.value = ''; }
    if (el.id === 'pick-gerber') { const chosen = el.files[0]; el.value = ''; await uploadGerber(chosen); }
    if (el.form?.id === 'mark-form') {
      if (el.name === 'threadType') {
        const type = el.form.elements.threadType.value;
        showInput(el.form, '#thread-custom', 'custom', type === 'custom');
      }
    }
  } catch (error) { if (el.type === 'file') el.value = ''; notify(error.message, true); }
});
view.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target, button = event.submitter, intent = button?.value;
  if (button?.hasAttribute('data-implicit-submit')) return;
  try {
    if (form.dataset.parcelForm) {
      const parcelId = form.dataset.parcelForm;
      const reqId = form.dataset.requestId;
      const f = inputs(form);
      const itemIds = [...form.querySelectorAll('input[name="parcelItemId"]:checked')].map(n => n.value);
      const payload = {
        smsText: (f.smsText || '').trim(),
        stage: f.stage,
        pickupCode: (f.pickupCode || '').trim(),
        pickupStation: (f.pickupStation || '').trim(),
        carrier: (f.carrier || '').trim(),
        trackingNumber: (f.trackingNumber || '').trim(),
        orderReference: (f.orderReference || '').trim(),
        title: (f.title || '').trim(),
        supplier: (f.supplier || '').trim(),
        itemIds,
      };
      await write(button, async () => {
        if (parcelId === 'new') {
          await api(`${reqUrl(reqId)}/parcels`, { method: 'POST', data: payload });
          notify('已新增订单包裹并更新总流程。');
        } else {
          await api(`${reqUrl(reqId)}/parcels/${enc(parcelId)}`, { method: 'PATCH', data: payload });
          editingParcelId = '';
          notify('已更新包裹物流与取件码。');
        }
        await render();
      });
      return;
    }
    if (form.dataset.bindPkg) {
      const mcpPackageId = form.dataset.bindPkg;
      const reqId = inputs(form).requestId;
      if (!reqId) throw new Error('请选择要绑定的采购单。');
      await write(button, async () => {
        await api(`${reqUrl(reqId)}/parcels`, { method: 'POST', data: { mcpPackageId } });
        notify('已将该菜鸟包裹关联到目标采购单。');
        go(reqHash(reqId));
      });
      return;
    }
    if (form.id === 'mcp-sms-ingest-form') {
      const sms = inputs(form).smsText.trim();
      await write(button, async () => {
        const { parsed } = await api('/mcp/parse-sms', { method: 'POST', data: { text: sms } });
        const res = await api('/mcp/ingest', {
          method: 'POST',
          data: {
            packages: [{
              source: 'cainiao',
              title: parsed.pickupStation ? `${parsed.carrier || '菜鸟'}包裹（${parsed.pickupStation}）` : '菜鸟驿站短信包裹',
              carrier: parsed.carrier,
              trackingNumber: parsed.trackingNumber,
              pickupCode: parsed.pickupCode,
              pickupStation: parsed.pickupStation,
              stage: parsed.stage || 'arrived',
              lastEvent: sms,
            }],
          },
        });
        notify(`已解析取件码${parsed.pickupCode ? ' ' + parsed.pickupCode : ''}，自动更新匹配采购包裹 ${res.matchedParcels} 个。`);
        await render();
      });
      return;
    }
    switch (form.getAttribute('id')) {
      case 'report-filter': {
        const params = new URLSearchParams();
        for (const [key,value] of new FormData(form)) if (value) params.set(key,value);
        go('#reports' + (params.size?'?'+params:'')); return;
      }
      case 'request-filter': {
        const f = inputs(form);
        Object.assign(filters, { q: f.q.trim(), state: f.state, mine: Boolean(f.mine) });
        await render(); return;
      }
      case 'progress-filter-form': {
        const f = inputs(form);
        progressFilters.q = (f.q || '').trim();
        progressFilters.teamId = f.teamId || '';
        progressFilters.mine = Boolean(f.mine);
        progressFilters.hideStocked = Boolean(f.hideStocked);
        await render(); return;
      }
      case 'trash-filter-form': {
        const f = inputs(form);
        trashFilters.q = (f.q || '').trim();
        trashFilters.type = f.type || '';
        trashFilters.mine = Boolean(f.mine);
        await render(); return;
      }
      case 'inventory-filter': {
        const q = inputs(form).q.trim();
        if (route().key === 'feishu') { remoteQuery = q; remotePages = ['']; } else { stockQuery = q; stockKind = inputs(form).category || ''; }
        await render(); return;
      }
      case 'mark-form': saveMark(form); return;
      case 'discipline-form':
        if (intent !== 'stay') return;
        saveDisciplineForm(form);
        return;
      case 'machine-form':
        if (batchEditing()) {
          if (intent !== 'back' && intent !== 'next') return;
          await write(button, () => saveMachine(form, intent === 'next'));
        } else {
          if (button?.id !== 'machine-add') return;
          await write(button, () => saveMachine(form, false));
        }
        return;
      case 'cart-form':
        if (intent !== 'save' && intent !== 'submit') return;
        await write(button, () => saveCart(form, intent === 'submit'));
        return;
      case 'action-form': await write(button, () => applyAction(form, intent)); return;
      case 'withdraw-form': {
        const reqId = form.dataset.requestId;
        const targetRow = (request && request.id === reqId) ? request : { id: reqId, title: form.dataset.title || '' };
        const note = (inputs(form).note || '').trim();
        await withdrawRequestAction(targetRow, button, { openEditor: intent !== 'draft', note, skipConfirm: true });
        return;
      }
      case 'team-form': await write(button, async () => {
        await api('/teams', { method: 'POST', data: inputs(form) });
        notify('小组已创建。'); await render();
      }); return;
      case 'chief-form': await write(button, async () => {
        const {userId} = inputs(form);
        await api('/chief', {method:'PUT',data:{userId:userId ? Number(userId) : null,previousUserId:meta.chief?.userId ?? null}});
        notify('采购总负责人已更新。'); await render();
      }); return;
    }
  } catch (error) { notify(error.message, true); }
});
document.addEventListener('click', async event => {
  if (event.target.closest('button[data-implicit-submit]')) { event.preventDefault(); return; }
  const copyBtn = event.target.closest('button[data-copy-code]');
  if (copyBtn) {
    event.preventDefault();
    const code = copyBtn.dataset.copyCode || '';
    if (code) {
      try { await navigator.clipboard.writeText(code); notify(`已复制取件码：${code}`); }
      catch { notify(`取件码：${code}`); }
    }
    return;
  }
  const flowStageBtn = event.target.closest('button[data-flow-stage]');
  if (flowStageBtn) {
    const nextStage = flowStageBtn.dataset.flowStage || '';
    progressFilters.stage = progressFilters.stage === nextStage && nextStage !== '' ? '' : nextStage;
    await render();
    return;
  }
  const flowModeBtn = event.target.closest('button[data-flow-mode]');
  if (flowModeBtn) {
    progressFilters.viewMode = flowModeBtn.dataset.flowMode || 'requests';
    await render();
    return;
  }
  const flowToggleBtn = event.target.closest('button[data-flow-toggle-items]');
  if (flowToggleBtn) {
    const reqId = flowToggleBtn.dataset.flowToggleItems;
    if (progressExpandedIds.has(reqId)) progressExpandedIds.delete(reqId);
    else progressExpandedIds.add(reqId);
    await render();
    return;
  }
  const discBtn = event.target.closest('button[data-disc],button[data-disc-mode]');
  if (discBtn) {
    if (discBtn.dataset.disc) setDiscipline(discBtn.dataset.disc);
    else setDiscipline(activeDiscipline, discBtn.dataset.discMode);
    if (activeMode === 'batch') { go('#import'); return; }
    if (activeDiscipline === 'mechanical' && activeMode === 'machining') { go('#machining'); return; }
    go('#submit');
    return;
  }
  const itemModalImgPick = event.target.closest('[data-item-modal-img-pick]');
  if (itemModalImgPick && itemModal?.photos?.length) {
    itemModal.photoIndex = Number(itemModalImgPick.dataset.itemModalImgPick) || 0;
    const stageEl = $('#item-modal-photo-stage');
    if (stageEl) stageEl.innerHTML = renderInlinePhotoStage(itemModal.photos, itemModal.photoIndex, { esc, icon, targetAttr: 'data-item-modal-img' });
    return;
  }
  const itemModalImgZoom = event.target.closest('[data-item-modal-img-zoom]');
  if (itemModalImgZoom && itemModal?.photos?.length) {
    const idx = Number(itemModalImgZoom.dataset.itemModalImgZoom) || 0;
    const { request: modalReq, index: modalIdx, item: modalItem, photos: modalPhotos } = itemModal;
    openImagePreview(modalPhotos, idx, modalItem?.name || modalReq?.title || '参考图片', { request: modalReq, index: modalIdx });
    return;
  }
  const detailImgPick = event.target.closest('[data-detail-img-pick]');
  if (detailImgPick && detailPhotos.length) {
    detailPhotoIndex = Number(detailImgPick.dataset.detailImgPick) || 0;
    const stageEl = $('#detail-inline-stage');
    if (stageEl) stageEl.innerHTML = renderInlinePhotoStage(detailPhotos, detailPhotoIndex, { esc, icon, targetAttr: 'data-detail-img' });
    return;
  }
  const detailImgZoom = event.target.closest('[data-detail-img-zoom]');
  if (detailImgZoom && detailPhotos.length) {
    const idx = Number(detailImgZoom.dataset.detailImgZoom) || 0;
    const item = request?.items?.[detailSelectedIndex];
    openImagePreview(detailPhotos, idx, item?.name || request?.title || '参考图片');
    return;
  }
  const el = event.target.closest('button[data-do],button[data-tool]');
  if (!el) {
    if (event.target.closest('a[href],button,input,select,textarea,label')) return;
    const detailRow = event.target.closest('tr[data-detail-row]');
    if (detailRow) { selectDetailItem(Number(detailRow.dataset.detailRow), true); return; }
    const cartRow = event.target.closest('tr[data-cart-row]');
    if (cartRow) { openPreview(cart().items[Number(cartRow.dataset.cartRow)]).catch(error => notify(error.message, true)); return; }
    const hrefRow = event.target.closest('tr[data-row-href]');
    if (hrefRow) { go(hrefRow.dataset.rowHref); return; }
    return;
  }
  try {
    if (el.dataset.tool) { viewerTool(el); return; }
    const index = Number(el.dataset.index);
    switch (el.dataset.do) {
      case 'detail-fit': detailViewer?.fit(); return;
      case 'pick-images': {
        const scope = el.dataset.scope || 'item';
        const input = view.querySelector(`input[data-image-input="${CSS.escape(scope)}"]`);
        input?.click();
        return;
      }
      case 'remove-upload-image': {
        const scope = el.dataset.scope || 'item';
        const list = scope === 'request' ? (cart()?.images || []) : activeItemImageList();
        const [removed] = list.splice(index, 1);
        if (removed?.previewUrl) { try { URL.revokeObjectURL(removed.previewUrl); } catch {} }
        if (scope === 'request') remember();
        refreshImageSlot(scope);
        return;
      }
      case 'view-upload-image': {
        const scope = el.dataset.scope || 'item';
        const list = scope === 'request' ? (cart()?.images || []) : activeItemImageList();
        const ready = list.filter(img => img?.id && !img.uploading).map(img => ({
          id: img.id,
          name: img.name || '参考图片',
          url: fileUrl(img.id),
          downloadUrl: `${fileUrl(img.id)}?download=1`,
        }));
        const target = list[index];
        const targetIdx = Math.max(0, ready.findIndex(x => x.id === target?.id));
        if (ready.length) openImagePreview(ready, targetIdx, scope === 'request' ? '采购单附图' : '物料参考图片');
        return;
      }
      case 'view-cart-item-image': {
        const item = cart().items[index];
        const imgs = (item?.images || []).filter(img => img?.id).map(img => ({
          id: img.id,
          name: img.name || '参考图片',
          url: fileUrl(img.id),
          downloadUrl: `${fileUrl(img.id)}?download=1`,
        }));
        if (imgs.length) openImagePreview(imgs, Number(el.dataset.imgIndex || 0), item.name || '物料参考图片');
        return;
      }
      case 'view-req-image': {
        const imgs = (request?.images || []).filter(img => img?.id).map(img => ({
          id: img.id,
          name: img.name || '采购单附图',
          url: fileUrl(img.id),
          downloadUrl: `${fileUrl(img.id)}?download=1`,
        }));
        if (imgs.length) openImagePreview(imgs, index || 0, request?.title || '采购单附图');
        return;
      }
      case 'lightbox-prev': if (lightbox) { lightbox.index--; renderLightboxContent(); } return;
      case 'lightbox-next': if (lightbox) { lightbox.index++; renderLightboxContent(); } return;
      case 'lightbox-jump': if (lightbox) { lightbox.index = index || 0; renderLightboxContent(); } return;
      case 'lightbox-return': if (lightbox?.returnTo) { const back = lightbox.returnTo; await openItemDetail(back.index, back.request); } return;
      case 'clear-supersede': {
        const draft = cart();
        draft.supersedesRequestId = '';
        draft.supersedesTitle = '';
        draft.supersedesUpdatedAt = '';
        remember();
        if (route().name === 'cart') cartPage();
        else {
          const host = $('#inline-cart-host');
          if (host) host.innerHTML = inlineSubmissionPanel(route().name === 'machining' || (route().name === 'submit' && activeDiscipline === 'mechanical' && activeMode === 'machining'));
        }
        return;
      }
      case 'withdraw-request': if (request) await withdrawRequestAction(request, el, { openEditor: true }); return;
      case 'withdraw-flow-row': await withdrawRequestAction({ id: el.dataset.id, title: el.dataset.title || '' }, el, { openEditor: true }); return;
      case 'trash-request': await trashRequestAction(request, el); return;
      case 'supersede-request': if (request) await supersedeRequest(request); return;
      case 'restore-request': if (request) await restoreRequestAction(request.id, request.title, el); return;
      case 'purge-request': if (request) await purgeRequestAction(request.id, request.title, el); return;
      case 'restore-trash-row': await restoreRequestAction(el.dataset.id, el.dataset.title, el); return;
      case 'purge-trash-row': await purgeRequestAction(el.dataset.id, el.dataset.title, el); return;
      case 'reset-trash-filters': Object.assign(trashFilters, { q: '', type: '', mine: false }); await render(); return;
      case 'remove-chief': {
        const previousUserId = Number(el.dataset.user);
        if (meta.chief?.userId !== previousUserId || !window.confirm(`删除${meta.chief.name}的全队采购总负责人职责？`)) return;
        await write(el,async () => {
          await api('/chief',{method:'PUT',data:{userId:null,previousUserId}});
          notify('采购总负责人职责已删除。'); await render();
        }); return;
      }
      case 'dismiss': $('#notice').hidden = true; return;
      case 'boot': await boot(); return;
      case 'reload': await render(); return;
      case 'reset-filters': Object.assign(filters, { q: '', state: '', mine: false }); await render(); return;
      case 'reset-progress-filters': Object.assign(progressFilters, { stage: '', teamId: '', q: '', mine: false, hideStocked: false }); await render(); return;
      case 'remove-line': {
        cart().items.splice(index, 1);
        remember();
        const host = $('#inline-cart-host');
        if (host) host.innerHTML = inlineSubmissionPanel(route().name === 'machining' || (route().name === 'submit' && activeDiscipline === 'mechanical' && activeMode === 'machining'));
        else cartPage();
        return;
      }
      case 'remove-gerber': {
        gerberSeq++;
        const key = $('#discipline-form')?.dataset.key || '';
        gerberState = { targetKey: key, fileId: null, name: '', uploading: false, removed: true };
        if ($('#gerber-file-status')) $('#gerber-file-status').innerHTML = `${icon('file')}<span>尚未上传 Gerber (.zip)</span>`;
        return;
      }
      case 'choose-step': $('#pick-step').click(); return;
      case 'remove-dwg': machine.drawing = null; machine.drawingName = ''; machine.drawingFileId = null; $('#file-names').innerHTML = fileNames(machine); return;
      case 'mark-cancel': selectMark(null); return;
      case 'mark-focus': selectMark(machine.marks[index], true); return;
      case 'mark-remove': {
        const [removed] = machine.marks.splice(index, 1);
        machine.notes.delete(faceKey(removed)); $('#machine-no-taps').disabled=Boolean(machine.marks.length);
        if (liveViewer && machine.holeLabels) reconcileHoleMarks(machine, liveViewer);
        liveViewer?.setAnnotations(machine.marks); selectMark(null); return;
      }
      case 'item-detail': await openItemDetail(index, request); return;
      case 'item-detail-prev': if (itemModal && itemModal.index > 0) await openItemDetail(itemModal.index - 1, itemModal.request); return;
      case 'item-detail-next': if (itemModal && itemModal.index < (itemModal.request?.items?.length || 0) - 1) await openItemDetail(itemModal.index + 1, itemModal.request); return;
      case 'preview': await openPreview((el.dataset.source === 'cart' ? cart() : request).items[index]); return;
      case 'preview-focus': {
        const activeModal = modal || itemModal;
        if (activeModal) pickPreview(itemHoleMarks(activeModal.item)[index], true);
        return;
      }
      case 'close-preview': closePreview(); return;
      case 'edit-request': editRequest(); return;
      case 'local-cart': baskets.active = 'local'; machine = null; syncDisciplineTeam(); remember(); if (route().name === 'cart') cartPage(); else await render(); return;
      case 'sync-feishu': await write(el, syncFeishu); return;
      case 'mcp-sync':
      case 'mcp-sync-inline':
        await write(el, async () => {
          const res = await api('/mcp/sync', { method: 'POST', data: {} });
          if (res.warnings?.length && !res.freshSyncedCount && !res.visibleCount) {
            notify(res.warnings[0], true);
          } else {
            notify(`已全量同步菜鸟包裹，自动关联采购快递 ${res.visibleCount ?? res.matchedParcels} 件（无站内发起记录的包裹已自动隐藏）。`);
          }
          await render();
        });
        return;
      case 'qr-login-start':
      case 'mcp-login':
        await write(el, async () => {
          stopQrPolling();
          const provider = el.dataset.provider || 'cainiao';
          const res = await api('/mcp/qr-session', { method: 'POST', data: { provider } });
          if (res.status === 'authenticated') {
            activeQrSession = null;
            notify(res.message || '检测到有效登录态，正在自动全量同步包裹…');
            const syncRes = await api('/mcp/sync', { method: 'POST', data: {} });
            notify(`已全量同步并关联采购快递 ${syncRes.visibleCount ?? syncRes.matchedParcels} 件（无站内发起记录的包裹已自动隐藏）。`);
            await render();
            return;
          }
          activeQrSession = res;
          lastMcpLoginResult = res;
          notify(res.message || '已生成扫码二维码，请使用手机淘宝或菜鸟 App 扫码确认。');
          updateQrSlotInPlace();
          $('#cainiao-qr-slot')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          startQrPolling();
        });
        return;
      case 'qr-login-cancel':
        stopQrPolling();
        activeQrSession = null;
        updateQrSlotInPlace();
        api('/mcp/qr-session', { method: 'DELETE' }).catch(() => {});
        return;
      case 'mcp-pick-open':
        await write(el, async () => {
          const res = await api('/mcp/packages');
          detailMcpCandidates = res.packages || [];
          await render();
        });
        return;
      case 'mcp-pick-close':
        detailMcpCandidates = null;
        await render();
        return;
      case 'mcp-bind-pkg':
        if (!request) return;
        await write(el, async () => {
          await api(`${reqUrl(request.id)}/parcels`, { method: 'POST', data: { mcpPackageId: el.dataset.pkgId } });
          detailMcpCandidates = null;
          notify('已将菜鸟包裹绑定到本采购单。');
          await render();
        });
        return;
      case 'parcel-edit':
        editingParcelId = el.dataset.parcelId || '';
        await render();
        return;
      case 'parcel-cancel-edit':
        editingParcelId = '';
        await render();
        return;
      case 'parcel-delete':
        if (!request || !el.dataset.parcelId || !window.confirm('确认从本采购单移除这条快递包裹记录？')) return;
        await write(el, async () => {
          await api(`${reqUrl(request.id)}/parcels/${enc(el.dataset.parcelId)}`, { method: 'DELETE' });
          if (editingParcelId === el.dataset.parcelId) editingParcelId = '';
          notify('已移除包裹记录。');
          await render();
        });
        return;
      case 'remote-next': if (nextRemotePage) { remotePages.push(nextRemotePage); await render(); } return;
      case 'remote-prev': if (remotePages.length > 1) { remotePages.pop(); await render(); } return;
    }
  } catch (error) { notify(error.message, true); }
});
dialog.addEventListener('submit', async event => {
  const form = event.target;
  if (form?.id !== 'item-return-form') return;
  event.preventDefault();
  const button = event.submitter;
  const errEl = $('#item-detail-error', form);
  const showErr = msg => {
    if (errEl) { errEl.textContent = msg; errEl.hidden = !msg; }
    else notify(msg, true);
  };
  showErr('');
  const reqId = form.dataset.requestId;
  const itemId = form.dataset.itemId;
  const itemName = form.dataset.itemName || '该货品';
  const reason = (inputs(form).reason || '').trim();
  if (!reqId || !itemId) { showErr('货品信息已失效，请关闭弹窗刷新页面后重试。'); return; }
  if (!reason) { showErr('请填写单独退回原因。'); return; }
  if (saving) return;
  saving = true;
  const prevNodes = button ? [...button.childNodes] : [];
  if (button) { button.disabled = true; button.textContent = '正在退回…'; }
  form.inert = true;
  try {
    const res = await api(`${reqUrl(reqId)}/actions`, { method: 'POST', data: { action: 'returnItem', itemId, reason } });
    closePreview();
    delete baskets.drafts[`request-${reqId}`];
    if (baskets.active === `request-${reqId}`) baskets.active = 'local';
    remember();
    meta = await api('/meta'); navigation.update(meta);
    notify(res?.itemReturn?.parentSuperseded
      ? `已将最后一件「${itemName}」单独退回；原采购单无剩余有效货品，已自动移入回收站并生成修订单。`
      : `已将「${itemName}」单独退回给申请人修订，本单内其余货品可继续审批采购。`);
    await render();
  } catch (error) {
    if (error.status === 401) { closePreview(); authGate(); return; }
    showErr(error.message || '单独退回失败，请稍后重试。');
    notify(error.message || '单独退回失败，请稍后重试。', true);
  } finally {
    saving = false;
    form.inert = false;
    if (button?.isConnected) { button.disabled = false; button.replaceChildren(...prevNodes); }
  }
});
dialog.addEventListener('close', () => { if (!dialog.open) disposeModal(); });
dialog.addEventListener('click', event => { if (event.target === dialog) closePreview(); });
view.addEventListener('focusin', event => {
  const scope = event.target?.closest?.('[data-image-scope]')?.dataset.imageScope;
  if (scope) lastImageScope = scope;
});
view.addEventListener('pointerdown', event => {
  const scope = event.target?.closest?.('[data-image-scope]')?.dataset.imageScope;
  if (scope) lastImageScope = scope;
});
document.addEventListener('paste', event => {
  if (!meta || saving || dialog.open) return;
  const r = route().name;
  if (!['submit', 'material', 'standard', 'machining', 'cart', 'batch-part'].includes(r)) return;
  const files = extractClipboardImages(event.clipboardData, event.target);
  if (!files.length) return;
  event.preventDefault();
  let scope = event.target?.closest?.('[data-image-scope]')?.dataset.imageScope || '';
  if (!scope) {
    if (event.target?.closest?.('#cart-form') || r === 'cart') scope = 'request';
    else if (lastImageScope === 'request' && $('#request-images-slot')) scope = 'request';
    else if (lastImageScope === 'item' && $('#item-images-slot')) scope = 'item';
    else if ($('#item-images-slot')) scope = 'item';
    else if ($('#request-images-slot')) scope = 'request';
  }
  if (!scope) return;
  uploadImagesToScope(scope, files, true).catch(error => notify(error.message || '粘贴上传失败。', true));
});
view.addEventListener('dragover', event => {
  const dz = event.target.closest('[data-image-dropzone]');
  if (!dz) return;
  event.preventDefault();
  dz.classList.add('dragging');
});
view.addEventListener('dragleave', event => {
  const dz = event.target.closest('[data-image-dropzone]');
  if (!dz) return;
  if (!dz.contains(event.relatedTarget)) dz.classList.remove('dragging');
});
view.addEventListener('drop', event => {
  const dz = event.target.closest('[data-image-dropzone]');
  if (!dz) return;
  event.preventDefault();
  dz.classList.remove('dragging');
  const scope = dz.dataset.imageScope || 'item';
  uploadImagesToScope(scope, event.dataTransfer?.files || [], false).catch(error => notify(error.message || '拖拽上传失败。', true));
});
document.addEventListener('keydown', event => {
  if (dialog.open && lightbox) {
    if (event.key === 'ArrowLeft') { event.preventDefault(); lightbox.index--; renderLightboxContent(); return; }
    if (event.key === 'ArrowRight') { event.preventDefault(); lightbox.index++; renderLightboxContent(); return; }
  }
  if (event.key !== 'Enter' || event.target.matches('a,button,input,select,textarea')) return;
  const detailRow = event.target.closest('tr[data-detail-row]');
  if (detailRow) { event.preventDefault(); selectDetailItem(Number(detailRow.dataset.detailRow), true); return; }
  const cartRow = event.target.closest('tr[data-cart-row]');
  if (cartRow) { event.preventDefault(); openPreview(cart().items[Number(cartRow.dataset.cartRow)]).catch(error => notify(error.message, true)); return; }
  const hrefRow = event.target.closest('tr[data-row-href]');
  if (hrefRow) { event.preventDefault(); go(hrefRow.dataset.rowHref); }
});
$('.skip').addEventListener('click', event => { event.preventDefault(); $('#main').focus(); });
window.addEventListener('hashchange', () => { if (meta) render(); else boot(); });
window.addEventListener('pageshow', event => { if (event.persisted) boot(); });
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || saving) return;
  if (view.querySelector('img[data-step-thumb]')) {
    hydrateStepThumbnails(view, { fetchChecked, viewerFactory, fileUrl });
  }
  const turn = serial;
  try {
    const current = await (await fetchChecked('/api/session')).json();
    if (turn === serial && (current.user?.id ?? null) !== (meta?.user?.id ?? null)) await boot();
    else if (turn === serial && meta) {
      const latest = await api('/meta');
      if (turn !== serial) return;
      meta = latest; navigation.update(meta);
      if (['inbox','reports'].includes(route().name)) await render();
    }
  } catch { /* The current form stays available if session revalidation is offline. */ }
});
const canQuote=()=>Boolean(meta?.procurementChief || meta?.user?.superAdmin);
const quoteUI=createQuoteView({api,fetchChecked,view,esc,btnLink,notify,go,fileUrl,refreshMeta:async()=>{meta=await api('/meta');navigation.update(meta);}});
const defaultTeamId = () => {
  const targetName = disciplines.find(d => d.id === activeDiscipline)?.teamName;
  const matched = targetName && applicantTeams().find(t => t.name === targetName);
  return matched?.id || cart()?.teamId || '';
};
const canUseMachining = () => allowedDisciplineIds().includes('mechanical');
workbenchUI = createWorkbench({quoteUI,canQuote,api,fetchChecked,icon,money,time,notify,cart,remember,toKey,sendLine,itemHoleMarks,go,render,viewerFactory,openPreview,openItemDetail,canReturnSingleItem,openImagePreview,canWithdrawRow,canTrashRow,setTrashCount:count=>navigation.setTrashCount(count),fileUrl,stateBadge,actionsFor,actionForm,teamField,defaultTeamId,canUseMachining,meta:()=>meta,request:()=>request,setRequest:value=>{request=value;}});
boot();
