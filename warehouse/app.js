import { icons } from '/ui/icons.js';
import { cartStorageKey, mountProcurementTabs, readStoredCart } from '/procurement/navigation.js';

const $ = selector => document.querySelector(selector);
const dialog = $('#entry');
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
document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon,node.closest('h1') ? 22 : 16); });
load();
