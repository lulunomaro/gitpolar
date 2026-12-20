import { icons } from '/ui/icons.js';
import { cartStorageKey, mountProcurementTabs, readStoredCart } from '/procurement/navigation.js';

const $ = selector => document.querySelector(selector);
const dialog = $('#entry');
const aiDialog = $('#ai-entry');
const form = $('#receive');
const navigation = mountProcurementTabs($('#tabs'), true);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = (name, size = 16) => {
  const [height,width,path] = icons[name];
  return `<svg class="gp-icon" width="${size}" height="${size}" viewBox="0 0 ${width} ${height}" aria-hidden="true" fill="currentColor">${path}</svg>`;
};
const photoUrl = id => '/api/warehouse/receipts/' + encodeURIComponent(id) + '/photo';
const dateFormat = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Shanghai'});
function time(value) { return dateFormat.format(new Date(value)); }

let records, selected, file, previewUrl, picking = 0, loading = 0, saving = false, activeActor = '';
let aiMode = 'auto', aiBusy = false, aiJobs = [], aiSelected = new Set(), aiSelectedJobId = '', aiPollTimer = null, aiUploading = 0;
const aiAutoSelectedJobIds = new Set();
let aiLastLocation = '', aiRenderedDetailKey = '';
const receivedView = () => location.hash === '#received';
const feedback = message => { $('#feedback').textContent = message; $('#feedback').hidden = !message; };
const photoError = message => { $('#photo-error').textContent = message; $('#photo-error').hidden = !message; };

function clearPhoto() {
  picking++;
  file = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  $('#preview').removeAttribute('src');
  $('#preview').hidden = true;
  $('#placeholder').hidden = false;
  $('#submit').disabled = true;
}

function leadFilterTarget() {
  const ids = records?.leadTeamIds || [];
  return ids.length === 1 ? ids[0] : (ids.length > 1 ? '__lead__' : '');
}

function syncTeamControls() {
  if (!records) return;
  const select = $('#team-filter');
  const toggle = $('#lead-team-toggle');
  const teams = records.teams || [];
  const leadSet = new Set(records.leadTeamIds || []);
  const previous = select.value;
  const options = ['<option value="">全部车组</option>'];
  if (leadSet.size > 1) options.push('<option value="__lead__">我负责的全部车组</option>');
  for (const team of teams) {
    options.push(`<option value="${escape(team.id)}">${escape(team.name)}${leadSet.has(team.id) ? '（本组）' : ''}</option>`);
  }
  select.innerHTML = options.join('');
  if (previous && ((previous === '__lead__' && leadSet.size > 1) || teams.some(t => t.id === previous))) {
    select.value = previous;
  } else {
    select.value = '';
  }
  const target = leadFilterTarget();
  toggle.hidden = !target;
  if (target) {
    const singleTeam = leadSet.size === 1 ? teams.find(t => t.id === target) : null;
    toggle.textContent = singleTeam ? `只看${singleTeam.name}` : '只看本组';
    toggle.setAttribute('aria-pressed', String(select.value === target));
  }
}

function matchesTeam(row) {
  const chosen = $('#team-filter').value;
  if (!chosen) return true;
  if (chosen === '__lead__') return (records?.leadTeamIds || []).includes(row.teamId);
  return row.teamId === chosen;
}

function actorKeyOf(row) {
  return row.actorId != null ? `id:${row.actorId}` : `name:${encodeURIComponent(row.actorName || '')}`;
}

function showRows() {
  if (!records) return;
  const received = receivedView(), key = received ? 'received' : 'pending';
  updateAiEntry();
  const target = leadFilterTarget();
  if (target) $('#lead-team-toggle').setAttribute('aria-pressed', String($('#team-filter').value === target));
  const pendingByTeam = records.pending.filter(matchesTeam);
  const receivedByTeam = records.received.filter(matchesTeam);
  const q = $('#query').value.trim().toLocaleLowerCase();
  const baseRows = (received ? receivedByTeam : pendingByTeam).filter(row => {
    const pickupText = (row.logistics?.pickups || []).map(p => `${p.pickupCode || ''} ${p.pickupStation || ''}`).join(' ');
    const kindText = row.requestKind === 'cnc' ? 'cnc 加工' : '';
    return [row.name,row.spec,row.note,row.requestNotes,row.category,row.teamName,row.applicantName,row.requestTitle,row.actorName,row.location,row.logistics?.stageLabel,row.logistics?.trackingNumber,pickupText,kindText]
      .some(value => value?.toLocaleLowerCase().includes(q));
  });
  for (const link of document.querySelectorAll('[data-view]')) {
    if (link.dataset.view === key) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  }
  $('#pending-count').textContent = pendingByTeam.length;
  $('#received-count').textContent = receivedByTeam.length;
  $('#inventory').hidden = !records.canSeeInventory;
  const chosenTeam = $('#team-filter').value;
  const teamLabel = chosenTeam === '__lead__'
    ? '我负责的车组 · '
    : (chosenTeam ? ((records.teams || []).find(t => t.id === chosenTeam)?.name || '') + ' · ' : '');
  $('#list-title').textContent = teamLabel + (received ? '入库记录' : '待入库物料');

  const summaryEl = $('#actor-summary');
  if (received && baseRows.length) {
    const actorGroups = new Map();
    for (const row of baseRows) {
      const aKey = actorKeyOf(row);
      const label = row.actorName || '历史未记录';
      const entry = actorGroups.get(aKey) || { label, actorId: row.actorId, count: 0 };
      entry.count++;
      actorGroups.set(aKey, entry);
    }
    const nameFreq = new Map();
    for (const entry of actorGroups.values()) nameFreq.set(entry.label, (nameFreq.get(entry.label) || 0) + 1);
    if (activeActor && !actorGroups.has(activeActor)) activeActor = '';
    const chips = [...actorGroups.entries()].map(([aKey, entry]) => {
      const text = nameFreq.get(entry.label) > 1 && entry.actorId != null ? `${entry.label} (#${entry.actorId})` : entry.label;
      return `<button type="button" class="actor-chip" data-actor="${escape(aKey)}" aria-pressed="${activeActor === aKey}">${escape(text)} <span class="count">${entry.count}</span></button>`;
    }).join('');
    summaryEl.innerHTML = `<span class="summary-label">入库人汇总：</span><div class="actor-chips">${chips}${activeActor ? '<button type="button" class="actor-clear" data-clear-actor="1">显示全部</button>' : ''}</div>`;
    summaryEl.hidden = false;
  } else {
    activeActor = '';
    summaryEl.hidden = true;
    summaryEl.innerHTML = '';
  }

  const rows = received && activeActor
    ? baseRows.filter(row => actorKeyOf(row) === activeActor)
    : baseRows;
  if (!rows.length) {
    const filtered = Boolean(q || chosenTeam || activeActor);
    const title = filtered ? '没有匹配的物料' : received ? '暂无入库记录' : '暂无待入库物料';
    $('#rows').innerHTML = `<div class="empty">${icon(received ? 'check-circle' : 'inbox',26)}<strong>${title}</strong></div>`;
    return;
  }
  $('#rows').innerHTML = rows.map(row => {
    const thumb = !received && row.hasThumb ? `<img class="thumb cad" src="/api/warehouse/pending/${encodeURIComponent(row.id)}/thumb" alt="" loading="lazy">` :
      received && row.hasPhoto ? `<img class="thumb" src="${photoUrl(row.id)}" alt="" loading="lazy">` : `<span class="mark">${icon(received ? 'check' : 'inbox')}</span>`;
    const isCnc = row.requestKind === 'cnc';
    const cncTag = isCnc ? '<span class="cnc-badge">CNC 加工</span>' : '';
    const teamTag = row.teamName ? `<span class="team-badge">${escape(row.teamName)}</span>` : '';
    const log = !received && !isCnc ? row.logistics : null;
    const stageBadge = !received && isCnc
      ? '<span class="wh-stage" data-stage="arrived">加工完成 · 待入库</span>'
      : (log?.stageLabel ? `<span class="wh-stage" data-stage="${escape(log.stage)}">${escape(log.stageLabel)}</span>` : '');
    const pickupTags = (log?.pickups || []).filter(p => p.pickupCode || p.pickupStation).map(p =>
      `<span class="wh-pickup">${p.pickupCode ? `取件码 <b>${escape(p.pickupCode)}</b>` : '已到货'}${p.pickupStation ? ` · ${escape(p.pickupStation)}` : ''}</span>`
    ).join('');
    const detail = [row.spec,row.fileDimensions && formatDimensions(row.fileDimensions),row.note ? '单件备注：' + row.note : '',row.requestNotes ? '申请备注：' + row.requestNotes : '',row.applicantName ? '申请：' + row.applicantName : '',row.requestTitle].filter(Boolean).join(' · ');
    const trace = received
      ? `<small class="inbound-trace"><strong class="actor-name">入库人：${escape(row.actorName || '历史未记录')}</strong> · ${escape(time(row.receivedAt))}</small>`
      : (pickupTags ? `<div class="wh-pickup-row">${pickupTags}</div>` : (log?.trackingNumber ? `<small>${escape([log.carrier, log.trackingNumber].filter(Boolean).join(' '))}</small>` : ''));
    return `<article class="row" data-id="${escape(row.id)}">${thumb}<div><div class="row-title"><button type="button" class="item-link">${escape(row.name)}</button>${cncTag}<span class="category">${escape(row.category)}</span>${teamTag}${stageBadge}</div><small>${escape(detail)}</small>${trace}</div><div class="row-end"><strong>${escape(row.quantity)} ${escape(row.unit)}</strong><small>${escape(received ? (row.location || '未填库位') : '登记入库 ›')}</small></div></article>`;
  }).join('');
}

async function responseError(response) {
  return (await response.json().catch(() => ({}))).error || `请求失败（${response.status}）`;
}

async function load() {
  const turn = ++loading;
  $('#refresh').disabled = true;
  try {
    const response = await fetch('/api/warehouse',{cache:'no-store'});
    if (turn !== loading) return;
    if (response.status === 401) {
      if (dialog.open) dialog.close();
      if (aiDialog.open) aiDialog.close();
      records = null;
      $('#workspace').hidden = $('#inventory').hidden = $('#tabs').hidden = true;
      $('#loading').hidden = false;
      $('#loading').innerHTML = `请先登录后使用入库管理。 <a href="/login/?returnTo=${encodeURIComponent(location.pathname+location.hash)}">登录 gitpolar</a>`;
      return;
    }
    if (!response.ok) throw new Error(await responseError(response));
    const data = await response.json();
    if (turn !== loading) return;
    records = data;
    syncTeamControls();
    const cart = readStoredCart(cartStorageKey(data.procurement));
    const activeDraft = cart ? cart.drafts[cart.active] : null;
    const procCount = activeDraft?.requestKind === 'cnc' ? (cart.drafts.local?.items?.length || 0) : (activeDraft?.items?.length || 0);
    const cncCount = activeDraft?.requestKind === 'cnc' ? (activeDraft?.items?.length || 0) : (cart?.drafts?.cnc?.items?.length || 0);
    navigation.setCartCount(procCount);
    navigation.setCncCartCount(cncCount);
    navigation.update(data.procurement);
    navigation.select('warehouse');
    $('#loading').hidden = true;
    $('#workspace').hidden = false;
    showRows();
    updateAiEntry();
  } catch (error) {
    if (turn !== loading) return;
    feedback(error.message);
    $('#loading').hidden = Boolean(records);
    if (!records) $('#loading').innerHTML = '<button type="button" id="retry">重新加载</button>';
  } finally { if (turn === loading) $('#refresh').disabled = false; }
}

function formatDimensions(value) {
  const nums = String(value || '').split(',').map(Number);
  return nums.length === 3 && nums.every(Number.isFinite) ? nums.map(n => n.toFixed(1)).join(' × ') + ' mm' : '尺寸未记录';
}

function aiError(message = '') { $('#ai-error').textContent = message; $('#ai-error').hidden = !message; }
const aiCurrentJob = () => aiJobs.find(job => job.id === aiSelectedJobId) || aiJobs[0];
const aiPendingIds = () => new Set((records?.pending || []).filter(matchesTeam).map(row => row.id));
function aiCountText(counts) {
  return `共 ${counts.total || 0} 张 · 识别中 ${counts.processing || 0} · 排队 ${counts.queued || 0} · 待确认 ${counts.ready || 0} · 失败 ${counts.failed || 0} · 已入库 ${counts.submitted || 0}`;
}
function updateAiEntry() {
  const counts = records?.aiQueueCounts || records?.aiRecognize?.queueCounts || {};
  const pending = (counts.queued || 0) + (counts.processing || 0) + (counts.ready || 0) + (counts.failed || 0);
  $('#ai-entry-open').textContent = pending ? `AI 拍照快录 · 待处理 ${pending}` : 'AI 拍照快录';
  $('#ai-entry-open').hidden = receivedView() || !records?.aiRecognize?.enabled;
}
function scheduleAiPoll() {
  clearTimeout(aiPollTimer);
  if (!aiDialog.open || !aiJobs.some(job => ['queued','processing'].includes(job.state))) return;
  aiPollTimer = setTimeout(() => { refreshAiJobs(); },2500);
}
async function refreshAiJobs() {
  if (!records) return;
  const previousSubmitted = aiJobs.reduce((sum,job) => sum + (job.submittedCount || 0), 0);
  try {
    const response = await fetch('/api/warehouse/ai-jobs',{cache:'no-store'});
    if (!response.ok) throw new Error(await responseError(response));
    const data = await response.json();
    aiJobs = data.jobs || [];
    records.aiQueueCounts = data.counts;
    records.aiRecognize.queueCounts = data.counts;
    const nextSubmitted = aiJobs.reduce((sum,job) => sum + (job.submittedCount || 0), 0);
    if (nextSubmitted > previousSubmitted) await load();
    updateAiEntry(); renderAiQueue(); scheduleAiPoll();
  } catch (error) { aiError(error.message); }
}
async function imageToJpeg(chosen) {
  const url = URL.createObjectURL(chosen);
  try {
    const image = new Image(); image.src = url; await image.decode();
    const scale = Math.min(1,1600 / Math.max(image.naturalWidth,image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1,Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1,Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0,0,canvas.width,canvas.height); context.drawImage(image,0,0,canvas.width,canvas.height);
    return await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',.9));
  } finally { URL.revokeObjectURL(url); }
}
async function uploadAiPhoto(chosen) {
  try {
    const jpeg = await imageToJpeg(chosen); if (!jpeg) throw new Error('无法读取图片，请重拍或选择有效照片。');
    const autoReceive = $('#ai-auto-receive')?.checked !== false ? '1' : '0';
    const defaultLoc = ($('#ai-default-location')?.value || aiLastLocation || '').trim();
    const params = new URLSearchParams({mode:aiMode,teamId:$('#team-filter').value,filename:chosen.name || '',autoReceive,location:defaultLoc});
    const response = await fetch('/api/warehouse/ai-jobs?'+params,{method:'POST',body:jpeg});
    if (!response.ok) throw new Error(await responseError(response));
    const data = await response.json();
    if (!aiJobs.some(job => job.id === data.job.id)) aiJobs.push(data.job);
    aiSelectedJobId = aiSelectedJobId || data.job.id; renderAiQueue();
  } catch (error) { aiError(error.message); }
}
async function prepareAiPhotos(chosen) {
  const files = [...(chosen || [])].filter(file => file && (file.type?.startsWith('image/') || (!file.type && /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(file.name || ''))));
  if (!files.length) return;
  aiUploading += files.length; $('#ai-progress').hidden = false;
  let cursor = 0, done = 0;
  const worker = async () => { while (cursor < files.length) { const file = files[cursor++]; await uploadAiPhoto(file); aiUploading--; done++; $('#ai-progress').textContent = `已上传 ${done} / ${files.length} 张，后台识别继续进行…`; } };
  await Promise.all(Array.from({length:Math.min(3,files.length)},worker));
  aiUploading = 0; $('#ai-progress').hidden = true; refreshAiJobs();
}
function aiAlreadyRow(item) {
  const thumb = item.hasPhoto && item.receiptId
    ? `<img class="ai-thumb" src="${photoUrl(item.receiptId)}" alt="入库凭证" loading="lazy">`
    : '<span class="ai-thumb ai-thumb-empty">已入库</span>';
  const detail = [item.spec, `数量 ${item.quantity} ${item.unit}`, item.location ? `库位 ${item.location}` : '未填库位'].filter(Boolean);
  const trace = [
    item.actorName ? `入库人：${item.actorName}` : '',
    item.receivedAt ? time(item.receivedAt) : '',
    item.teamName, item.applicantName, item.requestTitle,
  ].filter(Boolean);
  return `<div class="ai-match ai-match-received">${thumb}<span class="ai-match-main"><strong>${escape(item.name)} <span class="ai-received-tag">已入库</span></strong><small>${escape(detail.join(' · '))}</small><small>${escape(trace.join(' · '))}</small><small>${escape(item.reason || '')}</small></span><b class="ai-confidence">${Math.round(Number(item.confidence || 0)*100)}%</b></div>`;
}
function aiRow(item, checked) {
  const row = records.pending.find(candidate => candidate.id === item.itemId); if (!row) return '';
  const thumb = row.hasThumb ? `<img class="ai-thumb" src="/api/warehouse/pending/${encodeURIComponent(row.id)}/thumb" alt="" loading="lazy">` : '<span class="ai-thumb ai-thumb-empty">物料</span>';
  const quantity = [row.spec,row.lcscCode,row.fileDimensions && formatDimensions(row.fileDimensions),`待入库 ${row.quantity} ${row.unit}`,item.observedCount && `目测 ${item.observedCount} 件`].filter(Boolean);
  return `<label class="ai-match"><input type="checkbox" data-ai-item="${escape(row.id)}" ${checked ? 'checked' : ''}>${thumb}<span class="ai-match-main"><strong>${escape(row.name)}</strong><small>${escape(quantity.join(' · '))}</small><small>${escape([row.teamName,row.applicantName,row.requestTitle,item.matchedRef,item.positionHint,item.reason].filter(Boolean).join(' · '))}</small></span><b class="ai-confidence">${item.confidence == null ? '补选' : Math.round(Number(item.confidence)*100)+'%'}</b></label>`;
}
function renderAiDetail() {
  const job = aiCurrentJob();
  if (!job) { $('#ai-detail').innerHTML = '<p class="muted">上传照片后，识别结果会按顺序出现在这里。</p>'; aiRenderedDetailKey = ''; return; }
  const previousSearch = $('#ai-search')?.value || '';
  const previousLocation = $('#ai-location')?.value || aiLastLocation;
  const result = job.result || {}; const ids = aiPendingIds();
  if (job.state === 'queued' || job.state === 'processing') {
    $('#ai-detail').innerHTML = `<div class="ai-preview-wrap"><img class="ai-large-preview" data-ai-zoom src="/api/warehouse/ai-jobs/${encodeURIComponent(job.id)}/photo" alt="现场照片"><span class="ai-preview-hint">点击放大</span></div><p class="ai-state-text">${job.state === 'queued' ? `正在后台队列排队（第 ${job.queuePosition || '前'} 位）` : `正在使用 ${escape(records.aiRecognize.modelLabel)} 深度识别中…`}<br>你可以继续拍照或先核对其他已完成照片。</p><button type="button" data-ai-remove="${escape(job.id)}">取消/移除这张</button>`;
    aiRenderedDetailKey = aiDetailKey(job);
    return;
  }
  const filtered = (result.matches || []).filter(item => ids.has(item.itemId));
  if (job.state === 'failed') {
    $('#ai-detail').innerHTML = `<div class="ai-preview-wrap"><img class="ai-large-preview" data-ai-zoom src="/api/warehouse/ai-jobs/${encodeURIComponent(job.id)}/photo" alt="现场照片"><span class="ai-preview-hint">点击放大</span></div><p class="ai-error-text">${escape(job.error || '识别失败')}</p><button type="button" data-ai-retry="${escape(job.id)}">重试识别</button><div class="ai-selection-head"><strong>手动补选入库</strong></div><div class="ai-matches">${filtered.map(item => aiRow(item,aiSelected.has(item.itemId))).join('')}</div><label class="field">搜索待入库项<input id="ai-search" type="search" placeholder="搜索名称、规格、车组或申请人"></label><div id="ai-manual" class="ai-manual"></div><label class="field">库位（选填）<input id="ai-location" maxlength="160" placeholder="例如 A 架 03 层"></label><button type="button" class="primary" id="ai-submit-job" ${aiSelected.size ? '' : 'disabled'}>手动入库（已选 ${aiSelected.size} 项）</button>`;
    $('#ai-search').value = previousSearch;
    $('#ai-location').value = previousLocation;
    renderAiManual();
    aiRenderedDetailKey = aiDetailKey(job);
    return;
  }
  if (job.state === 'submitted') { $('#ai-detail').innerHTML = `<p>${escape(job.autoNote || `已入库 ${job.submittedCount || 0} 项`)}，库位 ${escape(job.location || '未填写')}。</p><button type="button" data-ai-remove="${escape(job.id)}">清理这张</button>`; aiRenderedDetailKey = aiDetailKey(job); return; }
  if (job.state === 'ready' && !aiAutoSelectedJobIds.has(job.id)) {
    aiSelected = new Set((result.matches || []).filter(item => item.autoSelect && ids.has(item.itemId)).map(item => item.itemId));
    aiAutoSelectedJobIds.add(job.id);
  }
  aiSelected = new Set([...aiSelected].filter(id => ids.has(id)));
  const extracted = result.extracted || {};
  const alreadyReceived = result.alreadyReceived || [];
  const autoNoteHtml = job.autoNote ? `<p class="ai-state-text">${escape(job.autoNote)}</p>` : '';
  const alreadyHtml = alreadyReceived.length
    ? `<section class="ai-already-box" aria-label="检测到已入库记录"><div class="ai-already-head"><strong>检测到已入库（${alreadyReceived.length} 项）</strong><span>以下物料此前已登记入库，不会重复入库；如系不同批次或新到货，可在下方补选待入库项。</span></div><div class="ai-matches">${alreadyReceived.map(aiAlreadyRow).join('')}</div></section>`
    : '';
  const emptyPendingHint = alreadyReceived.length
    ? '<p class="muted">当前照片主要命中已入库记录，待入库清单无额外匹配；如需补选其他项请在下方搜索。</p>'
    : '<p class="muted">暂未找到可靠匹配，请手动搜索补选。</p>';
  $('#ai-detail').innerHTML = `${autoNoteHtml}<div class="ai-overview"><div class="ai-preview-wrap"><img class="ai-large-preview" data-ai-zoom src="/api/warehouse/ai-jobs/${encodeURIComponent(job.id)}/photo" alt="现场照片"><span class="ai-preview-hint">点击放大</span></div><div><span class="ai-scene">${escape(result.sceneLabel || '待确认场景')}</span><p>${escape(result.summary || '')}</p><div class="ai-chips">${[...(extracted.trackingNumbers || []),...(extracted.specs || []),...(extracted.keywords || [])].slice(0,18).map(value => `<span>${escape(value)}</span>`).join('')}</div><p class="ai-cad-note">${result.referenceCount ? escape(result.usedCadCollage ? `已比对 ${result.cadRefCount} 件待入库零件 3D 图` : `已比对 ${result.referenceCount} 张采购参考图`) : ''}</p></div></div>${alreadyHtml}<div class="ai-selection-head"><strong>匹配待入库清单</strong><div><button type="button" id="ai-select-high">全选高置信度</button><button type="button" id="ai-clear">清空选择</button><button type="button" data-ai-retry="${escape(job.id)}">按当前模式重识</button></div></div><div class="ai-matches">${filtered.map(item => aiRow(item,aiSelected.has(item.itemId))).join('') || emptyPendingHint}</div><label class="field">手动搜索补选其他待入库项<input id="ai-search" type="search" placeholder="搜索名称、规格、车组或申请人"></label><div id="ai-manual" class="ai-manual"></div><label class="field">库位（选填）<input id="ai-location" maxlength="160" placeholder="例如 A 架 03 层"></label><button type="button" class="primary" id="ai-submit-job" ${aiSelected.size ? '' : 'disabled'} ${aiBusy ? 'disabled' : ''}>确认一键入库（已选 ${aiSelected.size} 项）</button>`;
  $('#ai-search').value = previousSearch;
  $('#ai-location').value = previousLocation;
  renderAiManual();
  aiRenderedDetailKey = aiDetailKey(job);
}
function aiDetailKey(job) {
  return job ? `${job.id}:${job.state}:${job.updatedAt}:${job.queuePosition || ''}:${$('#team-filter').value}:${records?.pending?.length || 0}:${records?.received?.length || 0}` : '';
}
function renderAiManual() {
  const input = $('#ai-search'); if (!input) return;
  const q = input.value.trim().toLocaleLowerCase(); const job = aiCurrentJob(); const already = new Set((job?.result?.matches || []).map(item => item.itemId));
  const manual = !q ? [] : records.pending.filter(row => matchesTeam(row) && !already.has(row.id) && [row.name,row.spec,row.lcscCode,row.teamName,row.applicantName,row.requestTitle,row.fileDimensions].some(value => String(value || '').toLocaleLowerCase().includes(q)));
  $('#ai-manual').innerHTML = manual.map(row => aiRow({itemId:row.id},aiSelected.has(row.id))).join('') || '<small class="muted">没有其他匹配项</small>';
}
function renderAiQueue() {
  const counts = records?.aiQueueCounts || {total:aiJobs.length}; $('#ai-queue-summary').textContent = aiCountText(counts);
  const ready = aiJobs.filter(job => job.state === 'ready');
  const autoReadyCount = ready.reduce((sum,job) => sum + ((job.result?.matches || []).filter(item => item.autoSelect).length), 0);
  const autoAllBtn = $('#ai-auto-receive-all');
  if (autoAllBtn) { autoAllBtn.hidden = !autoReadyCount; autoAllBtn.textContent = `一键入库高置信度（${autoReadyCount}项）`; }
  $('#ai-next').hidden = !ready.length; $('#ai-next').textContent = `下一张待确认（${ready.length}）`;
  const positions = {}; let position = 0; for (const job of aiJobs.filter(row => row.state === 'queued')) positions[job.id] = ++position;
  const thumbs = $('#ai-thumbs'); const scrollLeft = thumbs.scrollLeft;
  const ids = aiPendingIds();
  thumbs.innerHTML = aiJobs.map((job,index) => {
    job.queuePosition = positions[job.id];
    const pendingMatches = (job.result?.matches || []).filter(item => ids.has(item.itemId)).length;
    const dupCount = (job.result?.alreadyReceived || []).length;
    const dupOnly = job.state === 'ready' && !pendingMatches && dupCount > 0;
    const label = job.state === 'queued' ? `排队 #${positions[job.id] || ''}`
      : job.state === 'processing' ? '识别中…'
      : dupOnly ? `已入库 · ${dupCount}项`
      : job.state === 'ready' ? `待确认 · ${pendingMatches}项${dupCount ? `/已入${dupCount}` : ''}`
      : job.state === 'failed' ? '失败'
      : (job.autoReceivedCount ? `自动入库 · ${job.autoReceivedCount}项` : '已入库');
    const image = job.state === 'submitted' ? '<span class="ai-thumb-submitted">已入库</span>' : `<img src="/api/warehouse/ai-jobs/${encodeURIComponent(job.id)}/photo" alt="">`;
    return `<button type="button" class="ai-thumb-card state-${escape(job.state)}${dupOnly ? ' state-already-received' : ''} ${job.id === aiSelectedJobId ? 'selected' : ''}" data-ai-job="${escape(job.id)}">${image}<span>#${index+1} ${escape(job.filename || '照片')}</span><b>${label}</b><i data-ai-remove="${escape(job.id)}">×</i></button>`;
  }).join('');
  thumbs.scrollLeft = scrollLeft;
  const job = aiCurrentJob();
  if (aiRenderedDetailKey !== aiDetailKey(job)) renderAiDetail();
}
function openAiDialog() { if (!records?.aiRecognize?.enabled) return; aiMode = 'auto'; document.querySelectorAll('[data-ai-mode]').forEach(button => button.setAttribute('aria-pressed',String(button.dataset.aiMode === aiMode))); aiDialog.showModal(); refreshAiJobs(); }
async function retryAiJob(id) { const response = await fetch(`/api/warehouse/ai-jobs/${encodeURIComponent(id)}/retry?mode=${encodeURIComponent(aiMode)}`,{method:'POST'}); if (!response.ok) throw new Error(await responseError(response)); await refreshAiJobs(); }
async function submitAiJob() {
  if (aiBusy) return;
  const job = aiCurrentJob(); if (!job || !aiSelected.size || aiSelected.size > 50) return;
  aiBusy = true;
  const button = $('#ai-submit-job'); if (button) button.disabled = true;
  try {
    const location = $('#ai-location')?.value.trim() || ''; aiLastLocation = location;
    const params = new URLSearchParams({itemIds:[...aiSelected].join(','),location});
    const response = await fetch(`/api/warehouse/ai-jobs/${encodeURIComponent(job.id)}/submit?${params}`,{method:'POST'}); const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || `入库失败（${response.status}）`);
    feedback(data.received?.length ? `已入库 ${data.received.length} 项${data.skipped?.length ? `，跳过 ${data.skipped.length} 项` : ''}。` : `所选物料均已跳过，照片已保留，请核对后重试。`); aiSelected.clear(); await load(); await refreshAiJobs(); const next = aiJobs.find(row => row.state === 'ready'); if (next) aiSelectedJobId = next.id; renderAiQueue();
  } finally {
    aiBusy = false;
    const current = $('#ai-submit-job'); if (current) current.disabled = !aiSelected.size;
  }
}

function openItem(id) {
  const received = receivedView();
  const row = (received ? records.received : records.pending).find(item => item.id === id);
  if (!row) return;
  selected = row;
  clearPhoto(); form.reset(); photoError('');
  const isCnc = row.requestKind === 'cnc';
  $('#dialog-title').textContent = received ? '入库凭证' : (isCnc ? 'CNC 零件入库' : '物料入库');
  $('#material-name').textContent = row.name;
  const pickupHint = isCnc
    ? (!received ? ' · CNC 加工完成待入库' : '')
    : (!received && row.logistics?.pickups?.length
      ? ' · ' + row.logistics.pickups.map(p => [p.pickupCode ? `取件码 ${p.pickupCode}` : '已到站', p.pickupStation].filter(Boolean).join(' ')).join(' / ')
      : (!received && row.logistics?.stageLabel ? ` · 物流：${row.logistics.stageLabel}` : ''));
  $('#material-detail').textContent = [row.spec,!received && row.note ? '单件备注：' + row.note : '',!received && row.requestNotes ? '申请备注：' + row.requestNotes : '',row.quantity + ' ' + row.unit,row.teamName,row.applicantName ? '申请：' + row.applicantName : '',row.requestTitle].filter(Boolean).join(' · ') + pickupHint;
  form.hidden = received;
  $('#record').hidden = !received;
  if (received) {
    const fields = [
      ...(isCnc ? [['申请类型', 'CNC 加工单']] : []),
      ['入库人',row.actorName || '历史未记录'],
      ['入库时间',time(row.receivedAt)],
      ['库位',row.location || '未填写'],
      ...(row.note ? [['单件备注', row.note]] : []),
      ...(row.requestNotes ? [['申请备注', row.requestNotes]] : []),
      ['所属车组',row.teamName || '未分组'],
      ['申请人',row.applicantName || '—'],
      [isCnc ? 'CNC 加工单' : '采购申请单',row.requestTitle || '—'],
    ];
    $('#record-fields').innerHTML = fields.map(([k,v]) => `<dt>${k}</dt><dd>${escape(v)}</dd>`).join('');
    const showRequestLink = Boolean(row.requestId && row.canOpenRequest !== false);
    $('#record-link-wrap').hidden = !showRequestLink;
    if (showRequestLink) $('#record-request-link').href = '/procurement/#request/' + encodeURIComponent(row.requestId);
    $('#proof').hidden = !row.hasPhoto;
    $('#no-photo').hidden = Boolean(row.hasPhoto);
    if (row.hasPhoto) $('#proof').src = photoUrl(row.id); else $('#proof').removeAttribute('src');
  }
  if (!dialog.open) dialog.showModal();
}

async function pickPhoto(chosen) {
  if (!chosen || !selected) return;
  clearPhoto(); photoError('');
  const version = picking, url = URL.createObjectURL(chosen);
  try {
    const decoded = new Image();
    decoded.src = url;
    await decoded.decode();
    let upload = chosen;
    // 手机大图及浏览器能解码的其他格式先缩到适合上传的尺寸。
    if (chosen.size > 2*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(chosen.type)) {
      const scale = Math.min(1,2400 / Math.max(decoded.naturalWidth,decoded.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1,Math.round(decoded.naturalWidth*scale));
      canvas.height = Math.max(1,Math.round(decoded.naturalHeight*scale));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff'; context.fillRect(0,0,canvas.width,canvas.height);
      context.drawImage(decoded,0,0,canvas.width,canvas.height);
      upload = await new Promise(done => canvas.toBlob(done,'image/jpeg',.9));
      if (!upload) throw new Error();
    }
    if (version !== picking) return;
    file = upload; previewUrl = url;
    $('#preview').src = url; $('#preview').hidden = false; $('#placeholder').hidden = true;
    $('#submit').disabled = false;
  } catch {
    if (version === picking) photoError('无法读取所选照片，请拍照或选择 JPEG、PNG、WebP 图片。');
  } finally { if (previewUrl !== url) URL.revokeObjectURL(url); }
}

form.addEventListener('submit',async event => {
  event.preventDefault();
  if (saving || !selected || !file) return;
  saving = true; $('#submit').disabled = true; $('#close').disabled = true;
  $('#take').disabled = $('#select').disabled = true;
  const name = selected.name;
  try {
    const params = new URLSearchParams({location:form.elements.location.value.trim()});
    const response = await fetch(`/api/warehouse/pending/${encodeURIComponent(selected.id)}/receive?${params}`,{method:'POST',body:file});
    if (!response.ok) {
      const message = await responseError(response);
      if (response.status === 401 || response.status === 409 || response.status === 404) {
        dialog.close(); feedback(message); await load(); return;
      }
      throw new Error(message);
    }
    dialog.close();
    $('#query').value = ''; location.hash = 'received';
    feedback(`${name} 已入库。`); await load();
  } catch (error) { photoError(error.message); }
  finally {
    saving = false; $('#submit').disabled = !file; $('#close').disabled = false;
    $('#take').disabled = $('#select').disabled = false;
  }
});

dialog.addEventListener('close',() => { clearPhoto(); selected = null; });
dialog.addEventListener('cancel',event => { if (saving) event.preventDefault(); });
$('#close').onclick = () => dialog.close();
$('#rows').onclick = event => { const row = event.target.closest('[data-id]'); if (row) openItem(row.dataset.id); };
$('#take').onclick = () => $('#camera-file').click();
$('#select').onclick = () => $('#upload-file').click();
for (const field of form.querySelectorAll('input[type=file]')) field.onchange = () => {
  const chosen = field.files[0]; field.value = ''; pickPhoto(chosen);
};
$('#query').oninput = showRows;
$('#team-filter').onchange = () => { activeActor = ''; showRows(); };
$('#lead-team-toggle').onclick = () => {
  const target = leadFilterTarget();
  if (!target) return;
  $('#team-filter').value = $('#team-filter').value === target ? '' : target;
  activeActor = '';
  showRows();
};
$('#actor-summary').onclick = event => {
  const chip = event.target.closest('[data-actor]');
  if (chip) {
    activeActor = activeActor === chip.dataset.actor ? '' : chip.dataset.actor;
    showRows();
    return;
  }
  if (event.target.closest('[data-clear-actor]')) {
    activeActor = '';
    showRows();
  }
};
$('#refresh').onclick = () => { feedback(''); load(); };
$('#loading').onclick = event => { if (event.target.id === 'retry') { feedback(''); load(); } };
window.addEventListener('hashchange',showRows);
window.addEventListener('pageshow',event => { if (event.persisted) load(); });
$('#ai-entry-open').addEventListener('click',openAiDialog);
$('#ai-close').onclick = () => aiDialog.close();
$('#ai-take').onclick = () => $('#ai-camera-file').click(); $('#ai-select').onclick = () => $('#ai-upload-file').click();
for (const field of [$('#ai-camera-file'), $('#ai-upload-file')]) field.onchange = () => { const chosen = [...field.files]; field.value = ''; prepareAiPhotos(chosen); };
document.querySelectorAll('[data-ai-mode]').forEach(button => button.onclick = () => { aiMode = button.dataset.aiMode; document.querySelectorAll('[data-ai-mode]').forEach(node => node.setAttribute('aria-pressed',String(node.dataset.aiMode === aiMode))); });
$('#ai-drop').ondragover = event => { event.preventDefault(); $('#ai-drop').classList.add('dragging'); }; $('#ai-drop').ondragleave = () => $('#ai-drop').classList.remove('dragging'); $('#ai-drop').ondrop = event => { event.preventDefault(); $('#ai-drop').classList.remove('dragging'); prepareAiPhotos([...event.dataTransfer.files]); };
document.addEventListener('paste',event => { if (!aiDialog.open) return; const images = [...(event.clipboardData?.items || [])].filter(item => item.type.startsWith('image/')).map(item => item.getAsFile()); if (images.length) prepareAiPhotos(images); });
$('#ai-thumbs').onclick = event => { const card = event.target.closest('[data-ai-job]'); if (card) { aiSelectedJobId = card.dataset.aiJob; aiSelected.clear(); renderAiQueue(); } };
$('#ai-auto-receive-all')?.addEventListener('click', async () => {
  const btn = $('#ai-auto-receive-all'); if (btn) btn.disabled = true;
  try {
    const response = await fetch('/api/warehouse/ai-jobs/auto-receive-ready',{method:'POST'});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `自动入库失败（${response.status}）`);
    feedback(`已自动入库 ${data.receivedTotal || 0} 项（完成 ${data.submittedJobs || 0} 张照片）。`);
    aiSelected.clear(); aiRenderedDetailKey = ''; await load(); await refreshAiJobs();
  } catch (error) { aiError(error.message); }
  finally { if (btn) btn.disabled = false; }
});
$('#ai-default-location')?.addEventListener('input', event => { aiLastLocation = event.target.value; });
$('#ai-next').onclick = () => {
  const current = aiJobs.findIndex(job => job.id === aiSelectedJobId);
  for (let step = 1; step <= aiJobs.length; step++) {
    const next = aiJobs[(current + step + aiJobs.length) % aiJobs.length];
    if (next?.state === 'ready') { aiSelectedJobId = next.id; aiSelected.clear(); renderAiQueue(); break; }
  }
};
aiDialog.addEventListener('click',async event => { const retry = event.target.closest('[data-ai-retry]'); if (retry) { try { await retryAiJob(retry.dataset.aiRetry); } catch (error) { aiError(error.message); } return; } if (event.target.closest('#ai-select-high')) { const job = aiCurrentJob(); const ids = aiPendingIds(); aiSelected = new Set((job?.result?.matches || []).filter(item => (item.autoSelect || Number(item.confidence) >= 0.8) && ids.has(item.itemId)).map(item => item.itemId)); aiError(aiSelected.size ? '' : '当前照片没有置信度 ≥ 80% 的待入库匹配项。'); renderAiDetail(); return; } if (event.target.closest('#ai-clear')) { aiSelected.clear(); renderAiDetail(); return; } if (event.target.closest('#ai-submit-job')) { try { await submitAiJob(); } catch (error) { aiError(error.message + ' 请刷新并核对已入库项。'); } } });
aiDialog.addEventListener('change',event => { const input = event.target.closest('[data-ai-item]'); if (!input) return; if (input.checked) aiSelected.add(input.dataset.aiItem); else aiSelected.delete(input.dataset.aiItem); renderAiDetail(); });
aiDialog.addEventListener('click',async event => {
  const remove = event.target.closest('[data-ai-remove]');
  if (!remove) return;
  event.preventDefault(); event.stopPropagation();
  const id = remove.dataset.aiRemove;
  const response = await fetch(`/api/warehouse/ai-jobs/${encodeURIComponent(id)}`,{method:'DELETE'});
  if (!response.ok) { aiError(await responseError(response)); return; }
  const data = await response.json().catch(() => ({}));
  if (data.counts) { records.aiQueueCounts = data.counts; records.aiRecognize.queueCounts = data.counts; updateAiEntry(); }
  aiJobs = aiJobs.filter(job => job.id !== id);
  if (aiSelectedJobId === id) aiSelectedJobId = aiJobs[0]?.id || '';
  aiSelected.clear(); aiRenderedDetailKey = ''; renderAiQueue();
});
const lightbox = $('#ai-lightbox');
const lightboxImg = $('#ai-lightbox-img');
const lightboxStage = lightbox?.querySelector('.ai-lightbox-stage');
function openLightbox(src, alt = '高清预览') {
  if (!lightbox || !src) return;
  lightboxImg.src = src; lightboxImg.alt = alt;
  lightboxStage?.classList.remove('zoomed');
  if (!lightbox.open) lightbox.showModal();
}
$('#ai-lightbox-close')?.addEventListener('click', () => lightbox?.close());
$('#ai-lightbox-zoom')?.addEventListener('click', () => lightboxStage?.classList.toggle('zoomed'));
lightboxImg?.addEventListener('click', () => lightboxStage?.classList.toggle('zoomed'));
lightbox?.addEventListener('click', event => { if (event.target === lightbox || event.target === lightboxStage) lightbox.close(); });
aiDialog.addEventListener('click', event => {
  const zoomImg = event.target.closest('img[data-ai-zoom], img.ai-thumb');
  if (!zoomImg) return;
  event.preventDefault(); event.stopPropagation();
  openLightbox(zoomImg.currentSrc || zoomImg.src, zoomImg.alt || '高清预览');
});
aiDialog.addEventListener('input',event => { if (event.target.id === 'ai-search') renderAiManual(); if (event.target.id === 'ai-location') aiLastLocation = event.target.value; });
aiDialog.addEventListener('close',() => { clearTimeout(aiPollTimer); aiPollTimer = null; });
document.addEventListener('visibilitychange',() => { if (!document.hidden && aiDialog.open) refreshAiJobs(); });
document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon,node.closest('h1') ? 22 : 16); });
load();
