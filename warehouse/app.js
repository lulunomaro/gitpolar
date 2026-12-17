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
let aiFile = null, aiPreviewUrl = null, aiMode = 'auto', aiResult = null, aiSelected = new Set(), aiBusy = false;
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
    const thumb = received && row.hasPhoto ? `<img class="thumb" src="${photoUrl(row.id)}" alt="" loading="lazy">` : `<span class="mark">${icon(received ? 'check' : 'inbox')}</span>`;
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
    const detail = [row.spec,row.note ? '单件备注：' + row.note : '',row.requestNotes ? '申请备注：' + row.requestNotes : '',row.applicantName ? '申请：' + row.applicantName : '',row.requestTitle].filter(Boolean).join(' · ');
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
    $('#ai-entry-open').hidden = !data.aiRecognize?.enabled;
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

function clearAiPhoto() {
  aiFile = null;
  if (aiPreviewUrl) URL.revokeObjectURL(aiPreviewUrl);
  aiPreviewUrl = null;
  $('#ai-preview').removeAttribute('src');
  $('#ai-progress').hidden = true;
  $('#ai-result').hidden = true;
  $('#ai-error').hidden = true;
  aiResult = null;
  aiSelected = new Set();
  renderAiSelection();
}

async function prepareAiPhoto(chosen) {
  if (!chosen) return;
  $('#ai-error').hidden = true;
  try {
    const url = URL.createObjectURL(chosen);
    const image = new Image(); image.src = url; await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const upload = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .88));
    URL.revokeObjectURL(url);
    if (!upload) throw new Error('无法压缩照片。');
    aiFile = upload; aiPreviewUrl = URL.createObjectURL(upload); $('#ai-preview').src = aiPreviewUrl; $('#ai-preview').hidden = false;
    await recognizeAi();
  } catch (error) { $('#ai-error').textContent = error.message || '无法读取照片。'; $('#ai-error').hidden = false; }
}

async function recognizeAi() {
  if (!aiFile || aiBusy) return;
  aiBusy = true; $('#ai-progress').textContent = `正在使用 ${records.aiRecognize.modelLabel} 识别，请稍候…`; $('#ai-progress').hidden = false; $('#ai-result').hidden = true;
  try {
    const teamId = $('#team-filter').value && $('#team-filter').value !== '__lead__' ? $('#team-filter').value : '';
    const response = await fetch(`/api/warehouse/ai-recognize?mode=${encodeURIComponent(aiMode)}&teamId=${encodeURIComponent(teamId)}`, {method:'POST', body:aiFile});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `识别失败（${response.status}）`);
    aiResult = data; aiSelected = new Set((data.matches || []).filter(item => item.autoSelect).map(item => item.itemId)); renderAiResult();
  } catch (error) { $('#ai-error').textContent = error.message; $('#ai-error').hidden = false; }
  finally { aiBusy = false; $('#ai-progress').hidden = true; }
}

function aiRow(item, checked) {
  const row = records.pending.find(candidate => candidate.id === item.itemId);
  if (!row) return '';
  const thumb = row.hasThumb ? `<img class="ai-thumb" src="/api/warehouse/pending/${encodeURIComponent(row.id)}/thumb" alt="" loading="lazy">` : '<span class="ai-thumb ai-thumb-empty">CAD</span>';
  const confidence = Math.round(Number(item.confidence || 0) * 100);
  return `<label class="ai-match"><input type="checkbox" data-ai-item="${escape(row.id)}" ${checked ? 'checked' : ''}><span>${thumb}</span><span class="ai-match-main"><strong>${escape(row.name)}</strong><small>${escape(formatDimensions(row.fileDimensions))} · 待入库 ${escape(row.quantity)} ${escape(row.unit)} · 目测 ${escape(item.observedCount || 0)} 件</small><small>${escape([row.teamName,row.applicantName,row.requestTitle].filter(Boolean).join(' · '))}</small><small>${escape(item.matchedRef ? `${item.matchedRef} · ` : '')}${escape(item.reason || '模型匹配')}</small></span><b class="ai-confidence">${confidence}%</b></label>`;
}

function renderAiSelection() {
  if (!aiResult) { $('#ai-matches').innerHTML = ''; $('#ai-submit').textContent = '确认一键入库（已选 0 项）'; return; }
  $('#ai-matches').innerHTML = (aiResult.matches || []).map(item => aiRow(item, aiSelected.has(item.itemId))).join('') || '<p class="empty">暂未找到可靠匹配，请用下方搜索补选。</p>';
  const q = $('#ai-search').value.trim().toLocaleLowerCase();
  const already = new Set((aiResult.matches || []).map(item => item.itemId));
  const manual = records.pending.filter(row => !already.has(row.id) && [row.name,row.spec,row.teamName,row.applicantName,row.requestTitle].some(value => String(value || '').toLocaleLowerCase().includes(q))).slice(0, 30);
  $('#ai-manual').innerHTML = manual.map(row => `<label class="ai-manual-row"><input type="checkbox" data-ai-item="${escape(row.id)}" ${aiSelected.has(row.id) ? 'checked' : ''}><span>${escape(row.name)} · ${escape(row.spec || '')}</span><small>${escape(row.teamName || '')}</small></label>`).join('') || '<small class="muted">没有其他匹配项</small>';
  $('#ai-submit').disabled = aiBusy || aiSelected.size === 0;
  $('#ai-submit').textContent = `确认一键入库（已选 ${aiSelected.size} 项）`;
}

function renderAiResult() {
  const result = aiResult; $('#ai-result').hidden = false; $('#ai-scene').textContent = result.sceneLabel || '待确认场景'; $('#ai-summary').textContent = result.summary || '';
  const extracted = result.extracted || {};
  $('#ai-chips').innerHTML = [...(extracted.trackingNumbers || []), ...(extracted.specs || []), ...(extracted.keywords || [])].slice(0, 18).map(value => `<span>${escape(value)}</span>`).join('');
  $('#ai-cad-note').hidden = !result.usedCadCollage; $('#ai-cad-note').textContent = result.usedCadCollage ? `已比对 ${result.cadRefCount} 件待入库碳板 3D 图` : '';
  const detected = result.detectedItems || [];
  $('#ai-detected').hidden = !detected.length; $('#ai-detected').innerHTML = detected.map(item => `<span>${escape([item.position, item.observedCount ? `目测 ${item.observedCount} 件` : '', item.shapeNote, item.matchedRef].filter(Boolean).join(' · '))}</span>`).join('');
  renderAiSelection();
}

function openAiDialog() {
  if (!records?.aiRecognize?.enabled) return;
  clearAiPhoto(); aiMode = 'auto'; document.querySelectorAll('[data-ai-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.aiMode === aiMode))); aiDialog.showModal();
}

async function submitAiBatch(continueAfter = false) {
  if (!aiFile || !aiSelected.size || aiBusy) return;
  aiBusy = true; $('#ai-submit').disabled = $('#ai-continue').disabled = true; $('#ai-progress').textContent = '正在写入入库事务…'; $('#ai-progress').hidden = false;
  try {
    const params = new URLSearchParams({itemIds:[...aiSelected].join(','), location:$('#ai-location').value.trim()});
    const response = await fetch(`/api/warehouse/pending/batch-receive?${params}`, {method:'POST', body:aiFile});
    const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || `批量入库失败（${response.status}）`);
    const count = data.received?.length || 0; const skipped = data.skipped?.length || 0; feedback(`已入库 ${count} 项${skipped ? `，跳过 ${skipped} 项` : ''}。`); await load();
    if (continueAfter) { clearAiPhoto(); $('#ai-location').value = ''; } else aiDialog.close();
  } catch (error) { $('#ai-error').textContent = error.message; $('#ai-error').hidden = false; }
  finally { aiBusy = false; $('#ai-submit').disabled = aiSelected.size === 0; $('#ai-continue').disabled = false; $('#ai-progress').hidden = true; }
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
for (const field of document.querySelectorAll('input[type=file]')) field.onchange = () => {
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
$('#ai-entry-open').onclick = openAiDialog;
$('#ai-close').onclick = () => aiDialog.close(); $('#ai-cancel').onclick = () => aiDialog.close();
$('#ai-take').onclick = () => $('#ai-camera-file').click(); $('#ai-select').onclick = () => $('#ai-upload-file').click();
for (const field of [$('#ai-camera-file'), $('#ai-upload-file')]) field.onchange = () => { const chosen = field.files[0]; field.value = ''; prepareAiPhoto(chosen); };
document.querySelectorAll('[data-ai-mode]').forEach(button => button.onclick = () => { aiMode = button.dataset.aiMode; document.querySelectorAll('[data-ai-mode]').forEach(node => node.setAttribute('aria-pressed', String(node === button))); if (aiFile) recognizeAi(); });
$('#ai-drop').ondragover = event => { event.preventDefault(); $('#ai-drop').classList.add('dragging'); }; $('#ai-drop').ondragleave = () => $('#ai-drop').classList.remove('dragging'); $('#ai-drop').ondrop = event => { event.preventDefault(); $('#ai-drop').classList.remove('dragging'); prepareAiPhoto(event.dataTransfer.files[0]); };
document.addEventListener('paste', event => { if (!aiDialog.open) return; const image = [...(event.clipboardData?.items || [])].find(item => item.type.startsWith('image/')); if (image) prepareAiPhoto(image.getAsFile()); });
$('#ai-matches').onclick = $('#ai-manual').onclick = event => { const input = event.target.closest('[data-ai-item]'); if (!input) return; if (input.checked) aiSelected.add(input.dataset.aiItem); else aiSelected.delete(input.dataset.aiItem); renderAiSelection(); };
$('#ai-select-high').onclick = () => { aiSelected = new Set((aiResult?.matches || []).filter(item => item.autoSelect).map(item => item.itemId)); renderAiSelection(); }; $('#ai-clear').onclick = () => { aiSelected.clear(); renderAiSelection(); }; $('#ai-search').oninput = renderAiSelection;
$('#ai-submit').onclick = () => submitAiBatch(false); $('#ai-continue').onclick = () => submitAiBatch(true);
aiDialog.addEventListener('close', () => { if (!aiBusy) clearAiPhoto(); }); aiDialog.addEventListener('cancel', event => { if (aiBusy) event.preventDefault(); });
document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon,node.closest('h1') ? 22 : 16); });
load();
