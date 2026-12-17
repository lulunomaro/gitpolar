import {
  isDialogBackdropClick,
  markDialogOpened,
  shellIcon as icon,
  trackDialogBackdropPointer,
} from '/ui/navigation.js';

const app = document.querySelector('#dev-issue-app');
const formDialog = document.querySelector('#di-form-dialog');
const confirmDialog = document.querySelector('#di-confirm-dialog');
const lightboxDialog = document.querySelector('#di-lightbox');
trackDialogBackdropPointer(confirmDialog);
trackDialogBackdropPointer(lightboxDialog);
const toastEl = document.querySelector('#di-toast');

const VIEW_MODE_KEY = 'gitpolar:dev-issues:view:v1';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_SLOT_IMAGES = {
  problem: 12,
  solution: 8,
  comment: 6,
};

const GROUP_ICONS = {
  all: 'table',
  机械组: 'gear',
  硬件组: 'code-square',
  电控组: 'terminal',
  算法组: 'copilot',
  宣运组: 'book',
  跨组通用: 'globe',
};

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));

// Deterministic account image matching ui/shell.js
function renderAvatar(username, avatarsMap, sizeClass = '') {
  const name = String(username || 'polar-lab');
  const cls = sizeClass ? `di-avatar ${sizeClass}` : 'di-avatar';
  if (avatarsMap && Object.hasOwn(avatarsMap, name) && avatarsMap[name] != null && avatarsMap[name] !== '') {
    return `<span class="${cls}"><img alt="" src="/api/profiles/${encodeURIComponent(name)}/avatar?v=${encodeURIComponent(avatarsMap[name])}"></span>`;
  }
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const color = ['#a05bc7', '#218b7c', '#d08940', '#587bd1', '#ce6b85'][hash % 5];
  let cells = '';
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((hash >>> ((y * 3 + x) % 25)) & 1) {
        cells += `<rect x="${x * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
        if (x < 2) cells += `<rect x="${(4 - x) * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
      }
    }
  }
  return `<span class="${cls}" aria-hidden="true"><svg viewBox="0 0 40 40"><rect width="40" height="40" fill="#f0edf3"/><g fill="${color}">${cells}</g></svg></span>`;
}

function shanghaiNowLocalInput() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}`;
}

function formatIsoTime(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function renderInline(text) {
  let out = '';
  const pattern = /(`[^`\n]+`|https?:\/\/[^\s<>"')]+)/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      out += `<code>${esc(token.slice(1, -1))}</code>`;
    } else {
      const clean = token.replace(/[.,;:!?。，；：！？]+$/, '');
      const trail = token.slice(clean.length);
      out += `<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>${esc(trail)}`;
    }
    last = m.index + token.length;
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

function renderRichBody(raw, emptyHint = '未填写详细内容。') {
  const source = String(raw || '').trim();
  if (!source) return `<div class="di-richtext muted-placeholder"><p>${esc(emptyHint)}</p></div>`;
  const blocks = source.split(/```/);
  let html = '';
  for (let i = 0; i < blocks.length; i++) {
    const part = blocks[i];
    if (i % 2 === 1) {
      const code = part.replace(/^[^\n]*\n/, '');
      html += `<pre><code>${esc(code)}</code></pre>`;
      continue;
    }
    const paragraphs = part.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const lines = para.split('\n');
      if (lines.every((line) => /^[-*]\s+/.test(line.trim()))) {
        html += `<ul>${lines.map((line) => `<li>${renderInline(line.trim().replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
      } else {
        html += `<p>${lines.map(renderInline).join('<br>')}</p>`;
      }
    }
  }
  return `<div class="di-richtext">${html}</div>`;
}

let toastTimer = null;
function toast(message, isError = false) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.toggle('is-error', Boolean(isError));
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3400);
}

async function api(path, options = {}) {
  const res = await fetch('/api/dev-issues' + path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    ...(options.data !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.data) }
      : {}),
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(payload?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Unified Primer Confirm Dialog (replaces browser window.confirm)
// ---------------------------------------------------------------------------
let confirmActionFn = null;
function openConfirmDialog({ title, message, confirmLabel = '确认', danger = false, onConfirm }) {
  if (!confirmDialog) return;
  confirmActionFn = onConfirm;
  confirmDialog.innerHTML = `
    <div class="di-dialog-shell">
      <header class="di-dialog-head">
        <h2 id="di-confirm-title">${esc(title)}</h2>
        <button type="button" class="di-btn icon-only" data-confirm-cancel aria-label="关闭">${icon('x')}</button>
      </header>
      <div class="di-dialog-body">
        <p>${esc(message)}</p>
      </div>
      <footer class="di-dialog-foot">
        <button type="button" class="di-btn" data-confirm-cancel>取消</button>
        <button type="button" class="di-btn ${danger ? 'danger' : 'primary'}" data-confirm-ok>${esc(confirmLabel)}</button>
      </footer>
    </div>
  `;
  markDialogOpened(confirmDialog);
}

confirmDialog?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-confirm-cancel]')) {
    confirmDialog.close();
    return;
  }
  const okBtn = e.target.closest('[data-confirm-ok]');
  if (okBtn && confirmActionFn) {
    okBtn.disabled = true;
    const fn = confirmActionFn;
    try {
      await fn();
      confirmDialog.close();
    } catch (error) {
      toast(error.message || '操作失败', true);
      okBtn.disabled = false;
    }
    return;
  }
  if (isDialogBackdropClick(confirmDialog, e)) {
    confirmDialog.close();
  }
});

confirmDialog?.addEventListener('close', () => {
  confirmActionFn = null;
});

// ---------------------------------------------------------------------------
// Image Upload Helpers (Click + Drag & Drop + Clipboard Paste + BMP -> PNG)
// ---------------------------------------------------------------------------
function isSupportedImageFile(file) {
  if (!file) return false;
  const mime = String(file.type || '').toLowerCase();
  if (mime === 'image/svg+xml') return false;
  if (mime.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(file.name || ''));
}

async function convertBmpToPngIfNeeded(file) {
  const mime = String(file.type || '').toLowerCase();
  const rawName = String(file.name || '').trim();
  if (mime !== 'image/bmp' && !/\.bmp$/i.test(rawName)) {
    return {
      blob: file,
      name: rawName || `截图_${Date.now()}.png`,
    };
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('无法转换 BMP 截图。'))), 'image/png');
    });
    return {
      blob: pngBlob,
      name: (rawName.replace(/\.bmp$/i, '') || `截图_${Date.now()}`) + '.png',
    };
  } finally {
    bitmap.close?.();
  }
}

async function uploadImageFile(file) {
  if (!isSupportedImageFile(file)) {
    throw new Error(`「${file?.name || '文件'}」不是支持的 PNG / JPG / WebP / GIF / BMP 图片。`);
  }
  if (!file.size || file.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片「${file.name || '截图'}」大小须在 1 字节～20 MiB 之间。`);
  }
  const { blob, name } = await convertBmpToPngIfNeeded(file);
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`转换后的图片「${name}」超过 20 MiB 上限。`);
  }
  const fd = new FormData();
  fd.append('file', blob, name);
  const res = await fetch('/api/dev-issues/images', {
    method: 'POST',
    credentials: 'same-origin',
    body: fd,
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  if (!res.ok) {
    throw new Error(payload?.error || `截图上传失败（HTTP ${res.status}）`);
  }
  return payload.image;
}

function extractClipboardImages(clipboardData) {
  if (!clipboardData) return [];
  const files = [];
  if (clipboardData.items?.length) {
    for (const item of clipboardData.items) {
      if (item.kind !== 'file') continue;
      const f = item.getAsFile?.();
      if (f && isSupportedImageFile(f)) files.push(f);
    }
  }
  if (!files.length && clipboardData.files?.length) {
    for (const f of clipboardData.files) {
      if (isSupportedImageFile(f)) files.push(f);
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
function readSavedViewMode() {
  try {
    const v = localStorage.getItem(VIEW_MODE_KEY);
    if (v === 'table' || v === 'cards') return v;
  } catch {}
  return 'cards';
}

const state = {
  route: 'list', // 'list' | 'detail'
  detailNumber: 0,
  group: 'all',
  lastGroupTab: 'all',
  status: 'all', // 'all' | 'unresolved' | 'resolved'
  type: '',
  mine: false,
  author: '',
  from: '',
  to: '',
  q: '',
  sort: 'occurred_desc',
  viewMode: readSavedViewMode(), // 'cards' | 'table'

  hub: null,
  detail: null,

  uploads: {
    problem: [],
    solution: [],
    comment: [],
  },
  modalMode: '', // '' | 'create' | 'edit' | 'resolve'
  modalTarget: null,
  modalSubmitting: false,

  lightboxItems: [],
  lightboxIndex: 0,
};

let abortCtrl = null;
let localSeq = 0;

function revokeSlotObjectUrls(slot) {
  for (const item of state.uploads[slot] || []) {
    if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(item.previewUrl); } catch {}
    }
  }
  state.uploads[slot] = [];
}

function activeAvatars() {
  return {
    ...(state.hub?.avatars || {}),
    ...(state.detail?.avatars || {}),
  };
}

// ---------------------------------------------------------------------------
// URL Hash Parsing & Sync
// ---------------------------------------------------------------------------
function parseLocationHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const issueMatch = /^issue\/([1-9]\d*)(?:\?.*)?$/.exec(raw);
  if (issueMatch) {
    state.route = 'detail';
    state.detailNumber = Number(issueMatch[1]);
    return;
  }
  state.route = 'list';
  state.detailNumber = 0;
  const qIndex = raw.indexOf('?');
  const qs = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const params = new URLSearchParams(qs);
  state.group = params.get('group') || 'all';
  const st = params.get('status') || 'all';
  state.status = ['all', 'unresolved', 'resolved'].includes(st) ? st : 'all';
  state.type = params.get('type') || '';
  state.mine = params.get('mine') === '1';
  state.author = params.get('author') || '';
  state.from = params.get('from') || '';
  state.to = params.get('to') || '';
  state.q = params.get('q') || '';
  const sort = params.get('sort') || 'occurred_desc';
  state.sort = ['occurred_desc', 'occurred_asc', 'updated_desc', 'unresolved_first'].includes(sort)
    ? sort
    : 'occurred_desc';
  const vm = params.get('view');
  if (vm === 'table' || vm === 'cards') {
    state.viewMode = vm;
  }
}

function buildListHash(overrides = {}) {
  const merged = {
    group: state.group,
    status: state.status,
    type: state.type,
    mine: state.mine,
    author: state.author,
    from: state.from,
    to: state.to,
    q: state.q,
    sort: state.sort,
    viewMode: state.viewMode,
    ...overrides,
  };
  const params = new URLSearchParams();
  if (merged.group && merged.group !== 'all') params.set('group', merged.group);
  if (merged.status && merged.status !== 'all') params.set('status', merged.status);
  if (merged.type) params.set('type', merged.type);
  if (merged.mine) params.set('mine', '1');
  if (merged.author) params.set('author', merged.author);
  if (merged.from) params.set('from', merged.from);
  if (merged.to) params.set('to', merged.to);
  if (merged.q) params.set('q', merged.q);
  if (merged.sort && merged.sort !== 'occurred_desc') params.set('sort', merged.sort);
  if (merged.viewMode === 'table') params.set('view', 'table');
  const qs = params.toString();
  return qs ? `#list?${qs}` : '#list';
}

function buildApiFilterParams() {
  const params = new URLSearchParams();
  if (state.group && state.group !== 'all') params.set('group', state.group);
  if (state.status && state.status !== 'all') params.set('status', state.status);
  if (state.type) params.set('type', state.type);
  if (state.mine) params.set('mine', '1');
  if (state.author) params.set('author', state.author);
  if (state.from) params.set('from', state.from);
  if (state.to) params.set('to', state.to);
  if (state.q) params.set('q', state.q);
  if (state.sort) params.set('sort', state.sort);
  return params;
}

function navigateList(overrides = {}) {
  const targetHash = buildListHash(overrides);
  if (location.hash === targetHash) {
    void loadRoute();
  } else {
    location.hash = targetHash;
  }
}

function renderLoginGate() {
  const returnTo = encodeURIComponent(location.pathname + location.search + location.hash);
  app.innerHTML = `
    <section class="di-gate">
      ${icon('light-bulb')}
      <h1>登录 gitpolar 开发问题汇总</h1>
      <p class="di-hint">登录后即可按组别查阅和记录开发过程中遇到的问题与解决方案。</p>
      <a class="di-btn primary" href="/login/?returnTo=${returnTo}">前往登录</a>
    </section>
  `;
}

// ---------------------------------------------------------------------------
// Lightbox Viewer
// ---------------------------------------------------------------------------
function openLightbox(images, startIndex = 0) {
  const valid = (images || []).filter((img) => img && (img.url || img.previewUrl));
  if (!valid.length || !lightboxDialog) return;
  state.lightboxItems = valid;
  state.lightboxIndex = Math.max(0, Math.min(valid.length - 1, Number(startIndex) || 0));
  renderLightbox();
  markDialogOpened(lightboxDialog);
}

function renderLightbox() {
  const items = state.lightboxItems;
  if (!items.length || !lightboxDialog) return;
  const idx = state.lightboxIndex;
  const current = items[idx];
  const src = current.url || current.previewUrl;
  const label = current.name || `截图 ${idx + 1}`;
  lightboxDialog.innerHTML = `
    <div class="di-lb-shell">
      <header class="di-lb-head">
        <span><strong>${esc(label)}</strong> · ${idx + 1} / ${items.length}</span>
        <div class="di-head-actions">
          ${current.url ? `<a class="di-lb-btn" href="${esc(current.url)}" target="_blank" rel="noopener noreferrer">${icon('link-external')}新窗口原图</a>` : ''}
          <button type="button" class="di-lb-btn" data-lb-close>${icon('x')}关闭</button>
        </div>
      </header>
      <div class="di-lb-stage">
        <img src="${esc(src)}" alt="${esc(label)}">
      </div>
      <footer class="di-lb-foot">
        <button type="button" class="di-lb-btn" data-lb-nav="-1"${idx <= 0 ? ' disabled' : ''}>${icon('arrow-left')}上一张</button>
        <span>支持键盘 ← / → 切换，Esc 关闭</span>
        <button type="button" class="di-lb-btn" data-lb-nav="1"${idx >= items.length - 1 ? ' disabled' : ''}>下一张${icon('arrow-right')}</button>
      </footer>
    </div>
  `;
}

lightboxDialog?.addEventListener('click', (e) => {
  if (e.target.closest('[data-lb-close]')) {
    lightboxDialog.close();
    return;
  }
  const navBtn = e.target.closest('[data-lb-nav]');
  if (navBtn) {
    const delta = Number(navBtn.dataset.lbNav);
    const next = state.lightboxIndex + delta;
    if (next >= 0 && next < state.lightboxItems.length) {
      state.lightboxIndex = next;
      renderLightbox();
    }
    return;
  }
  if (isDialogBackdropClick(lightboxDialog, e)) {
    lightboxDialog.close();
  }
});

window.addEventListener('keydown', (e) => {
  if (!lightboxDialog?.open) return;
  if (e.key === 'ArrowLeft' && state.lightboxIndex > 0) {
    e.preventDefault();
    state.lightboxIndex--;
    renderLightbox();
  } else if (e.key === 'ArrowRight' && state.lightboxIndex < state.lightboxItems.length - 1) {
    e.preventDefault();
    state.lightboxIndex++;
    renderLightbox();
  }
});

// ---------------------------------------------------------------------------
// Reusable Uploader Component
// ---------------------------------------------------------------------------
function renderUploaderHtml(slot, heading, hintText) {
  const list = state.uploads[slot] || [];
  const max = MAX_SLOT_IMAGES[slot] || 8;
  const readyCount = list.filter((it) => !it.uploading).length;
  return `
    <div class="di-uploader" data-uploader-slot="${esc(slot)}" tabindex="0">
      <div class="di-uploader-bar">
        <div class="di-uploader-info">
          ${icon('image')}
          <span><strong>${esc(heading)}</strong> · ${esc(hintText)}（${readyCount}/${max}）</span>
        </div>
        <div class="di-head-actions">
          <button type="button" class="di-btn compact" data-pick-slot="${esc(slot)}"${list.length >= max ? ' disabled' : ''}>
            ${icon('upload')}选择截图
          </button>
          <input type="file" data-file-input="${esc(slot)}" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp" multiple hidden>
        </div>
      </div>
      ${list.length ? `
        <div class="di-upload-grid">
          ${list.map((img, idx) => {
            const src = img.previewUrl || img.url || '';
            const label = img.name || `截图 ${idx + 1}`;
            return `
              <div class="di-upload-card${img.uploading ? ' is-uploading' : ''}">
                <button type="button" class="di-upload-preview" data-preview-slot="${esc(slot)}" data-preview-index="${idx}" title="点击放大预览 ${esc(label)}"${img.uploading ? ' disabled' : ''}>
                  ${src ? `<img src="${esc(src)}" alt="${esc(label)}">` : ''}
                  ${img.uploading ? '<span class="di-upload-status">上传中…</span>' : ''}
                </button>
                <div class="di-upload-foot">
                  <span class="di-upload-name" title="${esc(label)}">${esc(label)}</span>
                  <button type="button" class="di-link-btn danger" data-remove-slot="${esc(slot)}" data-remove-key="${esc(img.localKey)}">移除</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

function refreshUploaderContainer(slot) {
  const labels = {
    problem: ['问题截图', '支持点击选择、拖拽图片或 Ctrl+V 直接粘贴截图'],
    solution: ['解决 / 修复对比截图（选填）', '可附修复后的波形、装配或验证截图'],
    comment: ['排查附图（选填）', '支持点击选择、拖拽或 Ctrl+V 直接粘贴截图'],
  };
  const [heading, hintText] = labels[slot] || labels.problem;
  const root = slot === 'comment' ? app : formDialog;
  const host = root?.querySelector(`[data-uploader-host="${slot}"]`);
  if (host) {
    host.innerHTML = renderUploaderHtml(slot, heading, hintText);
  }
}

async function enqueueSlotFiles(slot, files) {
  const max = MAX_SLOT_IMAGES[slot] || 8;
  const list = state.uploads[slot];
  const incoming = Array.from(files || []).filter(Boolean);
  if (!incoming.length) return;
  const remaining = max - list.length;
  if (remaining <= 0) {
    toast(`该区域最多只能上传 ${max} 张截图。`, true);
    return;
  }
  const selected = incoming.slice(0, remaining);
  if (incoming.length > remaining) {
    toast(`已达到上限，仅添加前 ${remaining} 张截图。`, true);
  }

  const tasks = selected.map(async (file) => {
    const localKey = `local-${++localSeq}`;
    const previewUrl = URL.createObjectURL(file);
    const entry = {
      localKey,
      id: '',
      name: file.name || '截图.png',
      previewUrl,
      url: '',
      uploading: true,
    };
    list.push(entry);
    refreshUploaderContainer(slot);
    try {
      const uploaded = await uploadImageFile(file);
      entry.id = uploaded.id;
      entry.name = uploaded.name || entry.name;
      entry.url = uploaded.url;
      entry.uploading = false;
      refreshUploaderContainer(slot);
    } catch (error) {
      const idx = list.findIndex((x) => x.localKey === localKey);
      if (idx >= 0) list.splice(idx, 1);
      try { URL.revokeObjectURL(previewUrl); } catch {}
      refreshUploaderContainer(slot);
      toast(error.message || '截图上传失败', true);
    }
  });
  await Promise.all(tasks);
}

function removeSlotImage(slot, localKey) {
  const list = state.uploads[slot];
  const idx = list.findIndex((x) => x.localKey === localKey);
  if (idx < 0) return;
  const [removed] = list.splice(idx, 1);
  if (removed?.previewUrl && removed.previewUrl.startsWith('blob:')) {
    try { URL.revokeObjectURL(removed.previewUrl); } catch {}
  }
  refreshUploaderContainer(slot);
}

// ---------------------------------------------------------------------------
// Persistent Workspace Shell & UnderlineNav Group Tabs
// ---------------------------------------------------------------------------
function ensureListShell(hub) {
  const exportQuery = buildApiFilterParams().toString();
  const exportHref = `/api/dev-issues/export.csv${exportQuery ? '?' + exportQuery : ''}`;
  const actionsHtml = `
    <a class="di-btn" href="${esc(exportHref)}" download>${icon('download')}导出 CSV</a>
    <button type="button" class="di-btn primary" data-open-create>${icon('plus')}记录开发问题</button>
  `;

  const tabDefs = [
    {
      kind: 'all',
      label: '全部组别',
      iconName: GROUP_ICONS.all,
      total: hub.globalCounts.total,
      unresolved: hub.globalCounts.unresolved,
    },
    ...hub.groupStats.map((g) => ({
      kind: g.name,
      label: g.name,
      iconName: GROUP_ICONS[g.name] || 'people',
      total: g.total,
      unresolved: g.unresolved,
    })),
  ];
  const tabsSig = tabDefs.map((t) => t.kind).join('|');

  let shell = app.querySelector('[data-di-shell]');
  if (!shell || shell.dataset.tabsSig !== tabsSig) {
    app.innerHTML = `
      <div class="di-shell" data-di-shell data-tabs-sig="${esc(tabsSig)}">
        <header class="di-page-head">
          <div class="di-page-title-wrap">
            <h1>${icon('light-bulb')}开发问题汇总</h1>
          </div>
          <div class="di-page-actions" id="di-shell-actions">${actionsHtml}</div>
        </header>
        <nav class="di-nav-tabs" role="tablist" aria-label="按组别查看开发问题汇总">
          ${tabDefs.map((t) => `
            <button type="button" role="tab" class="di-nav-tab" data-select-group="${esc(t.kind)}" data-kind="${esc(t.kind)}" aria-selected="${String(state.group === t.kind)}">
              ${icon(t.iconName)}<span>${esc(t.label)}</span><span class="di-nav-counter${t.unresolved > 0 ? ' is-alert' : ''}" data-group-counter="${esc(t.kind)}">${t.total}</span>
            </button>
          `).join('')}
        </nav>
        <div class="di-stage" id="dev-issue-stage"></div>
      </div>
    `;
    shell = app.querySelector('[data-di-shell]');
  } else {
    const actionsEl = shell.querySelector('#di-shell-actions');
    if (actionsEl) actionsEl.innerHTML = actionsHtml;
    const byKind = new Map(tabDefs.map((t) => [t.kind, t]));
    for (const btn of shell.querySelectorAll('.di-nav-tab')) {
      const k = btn.dataset.kind;
      btn.setAttribute('aria-selected', String(k === state.group));
      const def = byKind.get(k);
      const badge = btn.querySelector('[data-group-counter]');
      if (badge && def) {
        badge.textContent = String(def.total);
        badge.className = `di-nav-counter${def.unresolved > 0 ? ' is-alert' : ''}`;
      }
    }
  }

  return {
    stage: shell.querySelector('#dev-issue-stage'),
    tabOrder: tabDefs.map((t) => t.kind),
  };
}

function animateStageTransition(stage, tabOrder) {
  if (!stage) return;
  const prevIdx = tabOrder.indexOf(state.lastGroupTab);
  const nextIdx = tabOrder.indexOf(state.group);
  state.lastGroupTab = state.group;
  stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
  void stage.offsetWidth;
  if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
    stage.classList.add(nextIdx > prevIdx ? 'is-enter-right' : 'is-enter-left');
  }
}

// ---------------------------------------------------------------------------
// Primer Two-Column List View Rendering
// ---------------------------------------------------------------------------
function renderReferenceChips(item, limit = 3) {
  const chips = [];
  for (const ref of (item.references || []).slice(0, limit)) {
    if (ref.url) {
      const external = !ref.url.startsWith('/');
      chips.push(`
        <a class="di-ref-chip" href="${esc(ref.url)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''} title="${esc(ref.title)} (${esc(ref.url)})">
          ${icon('link')}${esc(ref.title)}
        </a>
      `);
    } else {
      chips.push(`<span class="di-ref-chip plain" title="${esc(ref.title)}">${icon('book')}${esc(ref.title)}</span>`);
    }
  }
  const extraCount = Math.max(0, (item.references?.length || 0) - limit) + (item.referenceNote?.trim() ? 1 : 0);
  if (extraCount > 0 && !chips.length) {
    chips.push(`<span class="di-ref-chip plain">${icon('book')}含参考资料备注</span>`);
  } else if (extraCount > 0) {
    chips.push(`<span class="di-ref-chip plain">+${extraCount} 项资料</span>`);
  }
  return chips.length ? `<div class="di-ref-chips">${chips.join('')}</div>` : '';
}

function renderListRow(item, avatars) {
  const imgs = item.problemImages || [];
  const previewImgs = imgs.slice(0, 4);
  const restImgs = imgs.length - previewImgs.length;
  return `
    <li class="di-row" data-issue-card="${item.number}">
      <span class="di-state-dot ${item.resolved ? 'resolved' : 'unresolved'}" title="${item.resolved ? '已解决' : '未解决'}">
        ${icon(item.resolved ? 'check-circle' : 'issue-opened')}
      </span>
      <div class="di-row-body">
        <div class="di-row-title-line">
          ${state.group === 'all' ? `<span class="di-badge group" data-group="${esc(item.groupName)}">${esc(item.groupName)}</span>` : ''}
          <span class="di-badge type">${esc(item.problemType)}</span>
          <a class="di-row-link" href="#issue/${item.number}">${esc(item.title)}</a>
        </div>

        ${item.problemDetail ? `<p class="di-row-desc">${esc(item.problemDetail)}</p>` : ''}

        ${previewImgs.length ? `
          <div class="di-thumb-strip" aria-label="问题截图预览">
            ${previewImgs.map((img, idx) => `
              <button type="button" class="di-thumb-btn" data-open-issue-lb="${item.number}" data-lb-slot="problem" data-lb-index="${idx}" title="点击查看问题截图：${esc(img.name)}">
                <img src="${esc(img.url)}" alt="${esc(img.name)}" loading="lazy">
              </button>
            `).join('')}
            ${restImgs > 0 ? `<a class="di-thumb-more" href="#issue/${item.number}">+${restImgs} 张</a>` : ''}
          </div>
        ` : ''}

        ${item.resolved || item.solution ? `
          <div class="di-row-solution${item.resolved ? '' : ' pending'}">
            <strong>${item.resolved ? '怎么解决的：' : '排查进展：'}</strong>${esc(item.solution || '详见解决验证截图')}
          </div>
        ` : ''}

        ${renderReferenceChips(item, 3)}

        <div class="di-row-meta">
          <span class="di-num">#${item.number}</span>
          <span>·</span>
          <span class="di-user-inline">${renderAvatar(item.author, avatars)}${esc(item.authorName)}</span>
          <span>遇到于 ${esc(item.occurredAt)}</span>
          ${item.resolved && item.resolvedByName ? `<span>· ${esc(item.resolvedByName)} 确认解决</span>` : ''}
          ${!item.resolved && item.canResolve ? `<span>· <button type="button" class="di-link-btn" data-quick-resolve="${item.number}">填写解决方案</button></span>` : ''}
          ${item.canEdit ? `<span>· <button type="button" class="di-link-btn" data-edit-issue="${item.number}">编辑</button></span>` : ''}
        </div>
      </div>
      <div class="di-row-aside">
        <span class="di-badge ${item.resolved ? 'resolved' : 'unresolved'}">${item.resolved ? '已解决' : '未解决'}</span>
        ${item.commentCount > 0 ? `<a class="di-row-comments" href="#issue/${item.number}" title="${item.commentCount} 条讨论">${icon('comment')}<span>${item.commentCount}</span></a>` : ''}
      </div>
    </li>
  `;
}

function renderSummaryTable(items, avatars) {
  return `
    <div class="di-table-wrap">
      <table class="di-table">
        <thead>
          <tr>
            <th>编号</th>
            <th>组别</th>
            <th>遇到时间</th>
            <th>什么类型</th>
            <th>什么问题</th>
            <th>问题截图</th>
            <th>有没有解决</th>
            <th>怎么解决的</th>
            <th>参考资料</th>
            <th>记录人</th>
          </tr>
        </thead>
        <tbody>
          ${items.map((item) => {
            const imgs = item.problemImages || [];
            return `
              <tr>
                <td><a class="di-num" href="#issue/${item.number}">#${item.number}</a></td>
                <td><span class="di-badge group" data-group="${esc(item.groupName)}">${esc(item.groupName)}</span></td>
                <td class="di-num">${esc(item.occurredAt)}</td>
                <td><span class="di-badge type">${esc(item.problemType)}</span></td>
                <td class="di-td-problem">
                  <a class="di-td-problem-title" href="#issue/${item.number}">${esc(item.title)}</a>
                  ${item.problemDetail ? `<span class="di-td-problem-sub">${esc(item.problemDetail)}</span>` : ''}
                </td>
                <td>
                  ${imgs.length ? `
                    <div class="di-table-thumbs">
                      ${imgs.slice(0, 2).map((img, idx) => `
                        <button type="button" class="di-table-thumb" data-open-issue-lb="${item.number}" data-lb-slot="problem" data-lb-index="${idx}" title="${esc(img.name)}">
                          <img src="${esc(img.url)}" alt="${esc(img.name)}" loading="lazy">
                        </button>
                      `).join('')}
                      ${imgs.length > 2 ? `<a class="di-num" href="#issue/${item.number}">+${imgs.length - 2}</a>` : ''}
                    </div>
                  ` : '<span class="di-hint">无</span>'}
                </td>
                <td>
                  <span class="di-badge ${item.resolved ? 'resolved' : 'unresolved'}">${item.resolved ? '已解决' : '未解决'}</span>
                  ${!item.resolved && item.canResolve ? `<div><button type="button" class="di-link-btn" data-quick-resolve="${item.number}">填写方案</button></div>` : ''}
                </td>
                <td class="di-td-solution">
                  ${item.solution
                    ? `<div class="di-td-solution-clamp">${esc(item.solution)}</div>`
                    : `<span class="di-hint">${item.resolved ? '见解决截图' : '待排查'}</span>`}
                </td>
                <td>
                  <div class="di-td-refs">
                    ${(item.references || []).slice(0, 2).map((ref) => (
                      ref.url
                        ? `<a class="di-ref-chip" href="${esc(ref.url)}"${ref.url.startsWith('/') ? '' : ' target="_blank" rel="noopener noreferrer"'} title="${esc(ref.title)}">${icon('link')}${esc(ref.title)}</a>`
                        : `<span class="di-ref-chip plain" title="${esc(ref.title)}">${esc(ref.title)}</span>`
                    )).join('')}
                    ${(item.references?.length || 0) > 2 ? `<a class="di-hint" href="#issue/${item.number}">共 ${item.references.length} 条</a>` : ''}
                    ${!(item.references?.length) && item.referenceNote?.trim() ? `<span class="di-hint" title="${esc(item.referenceNote)}">${esc(item.referenceNote.slice(0, 32))}</span>` : ''}
                    ${!(item.references?.length) && !item.referenceNote?.trim() ? '<span class="di-hint">—</span>' : ''}
                  </div>
                </td>
                <td>
                  <span class="di-user-inline">${renderAvatar(item.author, avatars)}${esc(item.authorName)}</span>
                  ${item.commentCount > 0 ? `<div><a class="di-hint" href="#issue/${item.number}">${item.commentCount} 条评论</a></div>` : ''}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function buildSidebarTypeEntries(hub) {
  const countMap = new Map(hub.typeStats.map((t) => [t.type, t.count]));
  if (state.group !== 'all') {
    for (const preset of getPresetsForGroup(state.group)) {
      if (!countMap.has(preset)) countMap.set(preset, 0);
    }
  }
  if (state.type && !countMap.has(state.type)) {
    countMap.set(state.type, 0);
  }
  return [...countMap.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type, 'zh-CN'));
}

function renderListView(animateGroupSwitch = false) {
  const hub = state.hub;
  if (!hub) return;

  const { stage, tabOrder } = ensureListShell(hub);
  if (animateGroupSwitch) {
    animateStageTransition(stage, tabOrder);
  } else {
    state.lastGroupTab = state.group;
  }

  const avatars = activeAvatars();
  const gCounts = hub.globalCounts;
  const sCounts = hub.scopedCounts;
  const activeGroupStat = state.group === 'all'
    ? gCounts
    : (hub.groupStats.find((g) => g.name === state.group) || sCounts);
  const ratePct = activeGroupStat.total > 0
    ? `${Math.round((activeGroupStat.resolved / activeGroupStat.total) * 100)}%`
    : '—';

  const hasActiveFilters =
    state.status !== 'all' ||
    Boolean(state.type) ||
    state.mine ||
    Boolean(state.author) ||
    Boolean(state.from) ||
    Boolean(state.to) ||
    Boolean(state.q);

  const typeEntries = buildSidebarTypeEntries(hub);
  const sidebarTitle = state.group === 'all' ? '全队汇总概览' : `${state.group}概览`;

  const sidebarHtml = `
    <aside class="di-sidebar">
      <section class="di-nav-card">
        <div class="di-nav-title">
          <span>${esc(sidebarTitle)}</span>
          ${state.group !== 'all' ? `<span class="di-badge group" data-group="${esc(state.group)}">${esc(state.group)}</span>` : ''}
        </div>
        <div class="di-kpi-grid">
          <button type="button" class="di-kpi-cell" data-select-status="all" title="查看全部">
            <strong>${activeGroupStat.total}</strong>
            <span>总问题</span>
          </button>
          <button type="button" class="di-kpi-cell is-wait" data-select-status="unresolved" title="筛选未解决问题">
            <strong>${activeGroupStat.unresolved}</strong>
            <span>未解决</span>
          </button>
          <button type="button" class="di-kpi-cell is-done" data-select-status="resolved" title="筛选已解决问题">
            <strong>${activeGroupStat.resolved}</strong>
            <span>已解决</span>
          </button>
          <div class="di-kpi-cell is-rate is-static">
            <strong>${ratePct}</strong>
            <span>解决率</span>
          </div>
        </div>
      </section>

      <section class="di-nav-card">
        <div class="di-nav-title"><span>视图筛选</span></div>
        <div class="di-nav-list">
          <button type="button" class="di-nav-item${!state.mine && state.status === 'all' ? ' active' : ''}" data-rail-view="all" data-kind="view:all"${!state.mine && state.status === 'all' ? ' aria-current="page"' : ''}>
            <span class="di-nav-label">${icon('list-unordered')}<span>全部问题</span></span>
            <span class="di-count">${sCounts.total}</span>
          </button>
          <button type="button" class="di-nav-item${!state.mine && state.status === 'unresolved' ? ' active' : ''}" data-rail-view="unresolved" data-kind="view:unresolved"${!state.mine && state.status === 'unresolved' ? ' aria-current="page"' : ''}>
            <span class="di-nav-label">${icon('issue-opened')}<span>待解决攻关</span></span>
            <span class="di-count">${sCounts.unresolved}</span>
          </button>
          <button type="button" class="di-nav-item${!state.mine && state.status === 'resolved' ? ' active' : ''}" data-rail-view="resolved" data-kind="view:resolved"${!state.mine && state.status === 'resolved' ? ' aria-current="page"' : ''}>
            <span class="di-nav-label">${icon('check-circle')}<span>已解决经验库</span></span>
            <span class="di-count">${sCounts.resolved}</span>
          </button>
          <button type="button" class="di-nav-item${state.mine ? ' active' : ''}" data-rail-view="mine" data-kind="view:mine"${state.mine ? ' aria-current="page"' : ''}>
            <span class="di-nav-label">${icon('person')}<span>我记录的</span></span>
            <span class="di-count">${gCounts.mineTotal}</span>
          </button>
        </div>
      </section>

      <section class="di-nav-card">
        <div class="di-nav-title">
          <span>按问题类型筛选</span>
          <span>${typeEntries.length} 类</span>
        </div>
        <div class="di-nav-list">
          <button type="button" class="di-nav-item${!state.type ? ' active' : ''}" data-chip-type="" data-kind="type:all"${!state.type ? ' aria-current="page"' : ''}>
            <span class="di-nav-label">${icon('tag')}<span>全部类型</span></span>
            <span class="di-count">${sCounts.total}</span>
          </button>
          ${typeEntries.map((t) => `
            <button type="button" class="di-nav-item${state.type === t.type ? ' active' : ''}" data-chip-type="${esc(t.type)}" data-kind="type:${esc(t.type)}"${state.type === t.type ? ' aria-current="page"' : ''} title="${esc(t.type)}">
              <span class="di-nav-label">${icon('tag')}<span>${esc(t.type)}</span></span>
              <span class="di-count">${t.count}</span>
            </button>
          `).join('')}
        </div>
      </section>
    </aside>
  `;

  const listBodyHtml = hub.items.length === 0
    ? `
      <div class="di-empty">
        ${icon('light-bulb')}
        <strong>${hasActiveFilters || state.group !== 'all' ? '当前筛选下暂无开发问题记录' : '暂无开发问题记录'}</strong>
        <p>${hasActiveFilters
          ? '可尝试清空筛选条件、切换组别，或直接记录新遇到的开发问题。'
          : '全队成员均可在此按组别记录开发过程中遇到的问题、上传或粘贴问题截图，并沉淀解决方案与参考资料。'}</p>
        <div class="di-head-actions">
          ${hasActiveFilters ? '<button type="button" class="di-btn" data-reset-filters>清空筛选</button>' : ''}
          <button type="button" class="di-btn primary" data-open-create>${icon('plus')}记录开发问题</button>
        </div>
      </div>
    `
    : (state.viewMode === 'table'
      ? renderSummaryTable(hub.items, avatars)
      : `<ul class="di-list">${hub.items.map((it) => renderListRow(it, avatars)).join('')}</ul>`
    );

  stage.innerHTML = `
    <div class="di-layout">
      ${sidebarHtml}
      <section class="di-content">
        <div class="di-toolbar">
          <form class="di-search-form" id="di-search-form">
            <span class="di-search-icon">${icon('search')}</span>
            <input type="search" name="q" value="${esc(state.q)}" placeholder="搜索问题、类型、解决方案、参考资料或记录人…" aria-label="搜索开发问题">
          </form>

          <select class="di-select" id="di-filter-author" aria-label="按记录人筛选">
            <option value="">全部记录人</option>
            ${hub.authors.map((a) => `
              <option value="${esc(a.username)}"${state.author === a.username ? ' selected' : ''}>${esc(a.name)}</option>
            `).join('')}
          </select>

          <div class="di-date-range">
            <input type="date" class="di-date-input" id="di-filter-from" value="${esc(state.from)}" aria-label="起始日期" title="遇到日期（起）">
            <span>~</span>
            <input type="date" class="di-date-input" id="di-filter-to" value="${esc(state.to)}" aria-label="截止日期" title="遇到日期（止）">
          </div>

          <select class="di-select" id="di-filter-sort" aria-label="排序方式">
            <option value="occurred_desc"${state.sort === 'occurred_desc' ? ' selected' : ''}>遇到时间最新</option>
            <option value="unresolved_first"${state.sort === 'unresolved_first' ? ' selected' : ''}>未解决优先</option>
            <option value="updated_desc"${state.sort === 'updated_desc' ? ' selected' : ''}>最近更新</option>
            <option value="occurred_asc"${state.sort === 'occurred_asc' ? ' selected' : ''}>遇到时间最早</option>
          </select>

          <div class="di-segmented" role="group" aria-label="切换展示视图">
            <button type="button" data-set-view="cards" aria-pressed="${String(state.viewMode === 'cards')}">
              ${icon('list-unordered')}列表
            </button>
            <button type="button" data-set-view="table" aria-pressed="${String(state.viewMode === 'table')}">
              ${icon('table')}总表
            </button>
          </div>
        </div>

        <section class="di-box">
          <header class="di-box-head">
            <div class="di-state-tabs" role="tablist" aria-label="按解决状态筛选">
              <button type="button" role="tab" class="di-state-tab${state.status === 'unresolved' ? ' active' : ''}" data-select-status="unresolved" aria-selected="${String(state.status === 'unresolved')}">
                ${icon('issue-opened')}未解决 <span class="di-count">${sCounts.unresolved}</span>
              </button>
              <button type="button" role="tab" class="di-state-tab${state.status === 'resolved' ? ' active' : ''}" data-select-status="resolved" aria-selected="${String(state.status === 'resolved')}">
                ${icon('check-circle')}已解决 <span class="di-count">${sCounts.resolved}</span>
              </button>
              <button type="button" role="tab" class="di-state-tab${state.status === 'all' ? ' active' : ''}" data-select-status="all" aria-selected="${String(state.status === 'all')}">
                全部 <span class="di-count">${sCounts.total}</span>
              </button>
            </div>
            <div class="di-head-actions">
              ${hasActiveFilters ? `<button type="button" class="di-btn compact" data-reset-filters>${icon('x')}清空筛选</button>` : ''}
              <button type="button" class="di-btn compact" data-refresh-list>${icon('sync')}刷新</button>
              ${hub.items.length ? `<button type="button" class="di-btn compact primary" data-open-create>${icon('plus')}记录问题</button>` : ''}
            </div>
          </header>
          ${listBodyHtml}
        </section>
      </section>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Primer Two-Column Detail View Rendering (matches /issues/ detail layout)
// ---------------------------------------------------------------------------
function renderTimelineItem(c, avatars) {
  if (c.event !== 'comment') {
    const verbMap = {
      resolved: '将该开发问题标记为「已解决」',
      reopened: '将该开发问题重新标记为「未解决」',
      edited: '编辑更新了问题记录内容',
      adopted: `采纳了 ${c.body || '队友'} 的排查方案并标记为「已解决」`,
    };
    return `
      <div class="di-event-row">
        ${icon(c.event === 'resolved' || c.event === 'adopted' ? 'check-circle' : c.event === 'reopened' ? 'issue-opened' : 'pencil')}
        ${renderAvatar(c.author, avatars)}
        <span><strong>${esc(c.authorName)}</strong> ${esc(verbMap[c.event] || c.event)} · ${esc(formatIsoTime(c.createdAt))}</span>
      </div>
    `;
  }
  return `
    <article class="di-card" data-comment-id="${c.id}">
      <header class="di-card-head">
        <span class="di-user-inline">
          ${renderAvatar(c.author, avatars, 'md')}
          <strong>${esc(c.authorName)}</strong>
          <span class="di-hint">@${esc(c.author)} · ${esc(formatIsoTime(c.createdAt))}</span>
        </span>
        <div class="di-head-actions">
          ${c.canAdopt ? `<button type="button" class="di-btn compact blue" data-adopt-comment="${c.id}">${icon('check')}采纳为解决方案</button>` : ''}
          ${c.canDelete ? `<button type="button" class="di-btn compact danger" data-delete-comment="${c.id}">删除</button>` : ''}
        </div>
      </header>
      <div class="di-card-body">
        ${c.body ? renderRichBody(c.body) : ''}
        ${c.images?.length ? `
          <div class="di-gallery">
            ${c.images.map((img, idx) => `
              <div class="di-gallery-item">
                <button type="button" class="di-gallery-btn" data-open-comment-lb="${c.id}" data-lb-index="${idx}" title="${esc(img.name)}">
                  <img src="${esc(img.url)}" alt="${esc(img.name)}" loading="lazy">
                </button>
                <div class="di-gallery-caption">${esc(img.name)}</div>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    </article>
  `;
}

function renderDetailView() {
  const issue = state.detail;
  if (!issue) return;

  const avatars = activeAvatars();
  const hasRefs = (issue.references?.length || 0) > 0 || Boolean(issue.referenceNote?.trim());

  const sidePanelHtml = `
    <aside class="di-side-panel">
      <section class="di-side-box">
        <h3>问题档案信息</h3>
        <div class="di-side-kv">
          <div>
            <span>所属组别</span>
            <span class="di-badge group" data-group="${esc(issue.groupName)}">${esc(issue.groupName)}</span>
          </div>
          <div>
            <span>当前状态</span>
            <span class="di-badge ${issue.resolved ? 'resolved' : 'unresolved'}">${issue.resolved ? '已解决' : '未解决'}</span>
          </div>
          <div>
            <span>遇到时间</span>
            <strong>${esc(issue.occurredAt)}</strong>
          </div>
          <div>
            <span>问题类型</span>
            <strong>${esc(issue.problemType)}</strong>
          </div>
          <div>
            <span>记录人</span>
            <span class="di-user-inline">${renderAvatar(issue.author, avatars)}<strong>${esc(issue.authorName)}</strong></span>
          </div>
          <div>
            <span>问题截图</span>
            <strong>${issue.problemImages.length} 张</strong>
          </div>
          ${issue.resolved && issue.resolvedByName ? `
            <div>
              <span>解决确认</span>
              <span class="di-user-inline">${renderAvatar(issue.resolvedBy, avatars)}<strong>${esc(issue.resolvedByName)}</strong></span>
            </div>
          ` : ''}
          ${issue.resolved && issue.resolvedAt ? `
            <div>
              <span>解决时间</span>
              <strong>${esc(formatIsoTime(issue.resolvedAt))}</strong>
            </div>
          ` : ''}
          <div>
            <span>最近更新</span>
            <span>${esc(formatIsoTime(issue.updatedAt))}</span>
          </div>
        </div>
        ${(issue.canResolve || issue.canEdit || issue.canDelete) ? `
          <div class="di-side-actions">
            ${!issue.resolved && issue.canResolve ? `
              <button type="button" class="di-btn primary" data-quick-resolve="${issue.number}">
                ${icon('check-circle')}填写解决方案并标记已解决
              </button>
            ` : ''}
            ${issue.canEdit ? `
              <button type="button" class="di-btn" data-edit-issue="${issue.number}">
                ${icon('pencil')}编辑全部字段
              </button>
            ` : ''}
            ${issue.resolved && issue.canResolve ? `
              <button type="button" class="di-btn" data-reopen-issue="${issue.number}">
                ${icon('issue-opened')}重新标为未解决
              </button>
            ` : ''}
            ${issue.canDelete ? `
              <button type="button" class="di-btn danger" data-delete-issue="${issue.number}">
                ${icon('trash')}删除此记录
              </button>
            ` : ''}
          </div>
        ` : ''}
      </section>

      <section class="di-side-box">
        <h3>参考资料（${issue.references?.length || 0}）</h3>
        ${issue.references?.length ? `
          <div class="di-td-refs">
            ${issue.references.map((ref) => (
              ref.url
                ? `<a class="di-ref-chip" href="${esc(ref.url)}"${ref.url.startsWith('/') ? '' : ' target="_blank" rel="noopener noreferrer"'} title="${esc(ref.title)}">${icon('link')}${esc(ref.title)}</a>`
                : `<span class="di-ref-chip plain" title="${esc(ref.title)}">${icon('book')}${esc(ref.title)}</span>`
            )).join('')}
          </div>
        ` : `<span class="di-hint">${issue.referenceNote?.trim() ? '详见正文参考资料备注' : '暂未添加参考资料'}</span>`}
      </section>
    </aside>
  `;

  app.innerHTML = `
    <nav class="di-breadcrumb" aria-label="面包屑导航">
      <a href="${esc(buildListHash())}">${icon('arrow-left')}返回开发问题汇总</a>
      <span>/</span>
      <span class="di-badge group" data-group="${esc(issue.groupName)}">${esc(issue.groupName)}</span>
      <span class="di-badge type">${esc(issue.problemType)}</span>
    </nav>

    <header class="di-detail-head">
      <div class="di-detail-top">
        <h1 class="di-detail-title">${esc(issue.title)}<span class="di-detail-num">#${issue.number}</span></h1>
        <div class="di-head-actions">
          ${!issue.resolved && issue.canResolve ? `
            <button type="button" class="di-btn primary" data-quick-resolve="${issue.number}">
              ${icon('check-circle')}填写解决方案
            </button>
          ` : ''}
          ${issue.canEdit ? `
            <button type="button" class="di-btn" data-edit-issue="${issue.number}">
              ${icon('pencil')}编辑
            </button>
          ` : ''}
        </div>
      </div>
      <div class="di-detail-meta">
        <span class="di-badge ${issue.resolved ? 'state-resolved' : 'state-unresolved'}">
          ${icon(issue.resolved ? 'check-circle' : 'issue-opened')}
          ${issue.resolved ? '已解决' : '未解决'}
        </span>
        <span class="di-user-inline">${renderAvatar(issue.author, avatars)}${esc(issue.authorName)}</span>
        <span>遇到于 ${esc(issue.occurredAt)} · 记录于 ${esc(formatIsoTime(issue.createdAt))} · ${issue.commentCount} 条讨论</span>
      </div>
    </header>

    <div class="di-detail-grid">
      <div class="di-thread">
        <section class="di-card" aria-labelledby="sec-problem-heading">
          <header class="di-card-head">
            <span class="di-card-head-title" id="sec-problem-heading">
              ${renderAvatar(issue.author, avatars, 'md')}
              <span>${esc(issue.authorName)} · 什么问题（现象与复现详情）</span>
            </span>
            <span>遇到时间：${esc(issue.occurredAt)}</span>
          </header>
          <div class="di-card-body">
            ${renderRichBody(issue.problemDetail, '记录人未填写补充文字描述，请结合标题与问题截图查看。')}
            ${issue.problemImages.length ? `
              <div class="di-field">
                <span class="di-label"><span>问题截图（${issue.problemImages.length} 张，点击放大查看原图）</span></span>
                <div class="di-gallery">
                  ${issue.problemImages.map((img, idx) => `
                    <div class="di-gallery-item">
                      <button type="button" class="di-gallery-btn" data-open-detail-lb="problem" data-lb-index="${idx}" title="点击放大查看 ${esc(img.name)}">
                        <img src="${esc(img.url)}" alt="${esc(img.name)}">
                      </button>
                      <div class="di-gallery-caption" title="${esc(img.name)}">${esc(img.name)}</div>
                    </div>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        </section>

        <section class="di-card${issue.resolved ? ' is-resolved' : ''}" aria-labelledby="sec-solution-heading">
          <header class="di-card-head">
            <span class="di-card-head-title" id="sec-solution-heading">
              ${icon(issue.resolved ? 'check-circle' : 'clock')}
              <span>${issue.resolved ? '怎么解决的（已验证根因与解决步骤）' : '解决状态：尚未解决（排查中）'}</span>
            </span>
            ${!issue.resolved && issue.canResolve ? `
              <button type="button" class="di-btn compact primary" data-quick-resolve="${issue.number}">填写解决方案</button>
            ` : (issue.resolved && issue.resolvedByName ? `<span>由 ${esc(issue.resolvedByName)} 确认解决</span>` : '')}
          </header>
          <div class="di-card-body">
            ${issue.solution
              ? renderRichBody(issue.solution)
              : renderRichBody('', issue.resolved ? '已解决（详见下方解决验证截图）。' : '暂未定位最终解决方案，欢迎在下方评论区补充排查线索或解决方案。')}
            ${issue.solutionImages.length ? `
              <div class="di-field">
                <span class="di-label"><span>解决 / 修复验证截图（${issue.solutionImages.length} 张）</span></span>
                <div class="di-gallery">
                  ${issue.solutionImages.map((img, idx) => `
                    <div class="di-gallery-item">
                      <button type="button" class="di-gallery-btn" data-open-detail-lb="solution" data-lb-index="${idx}" title="点击放大查看 ${esc(img.name)}">
                        <img src="${esc(img.url)}" alt="${esc(img.name)}">
                      </button>
                      <div class="di-gallery-caption" title="${esc(img.name)}">${esc(img.name)}</div>
                    </div>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        </section>

        <section class="di-card" aria-labelledby="sec-ref-heading">
          <header class="di-card-head">
            <span class="di-card-head-title" id="sec-ref-heading">${icon('book')}<span>参考资料</span></span>
            ${issue.canEdit ? `<button type="button" class="di-link-btn" data-edit-issue="${issue.number}">编辑参考资料</button>` : ''}
          </header>
          <div class="di-card-body">
            ${!hasRefs ? `<div class="di-richtext muted-placeholder"><p>暂无参考资料记录。</p></div>` : ''}
            ${issue.references?.length ? `
              <ul class="di-ref-list">
                ${issue.references.map((ref) => {
                  const external = ref.url && !ref.url.startsWith('/');
                  return `
                    <li class="di-ref-item">
                      <div class="di-ref-item-main">
                        <span class="di-ref-item-title">
                          ${icon(ref.url ? 'link' : 'book')}
                          ${ref.url
                            ? `<a href="${esc(ref.url)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${esc(ref.title)}</a>`
                            : esc(ref.title)}
                        </span>
                        ${ref.url ? `<span class="di-ref-item-url">${esc(ref.url)}</span>` : ''}
                      </div>
                      ${ref.url ? `
                        <a class="di-btn compact" href="${esc(ref.url)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>
                          打开${external ? icon('link-external') : ''}
                        </a>
                      ` : ''}
                    </li>
                  `;
                }).join('')}
              </ul>
            ` : ''}
            ${issue.referenceNote?.trim() ? renderRichBody(issue.referenceNote) : ''}
          </div>
        </section>

        ${(issue.comments || []).map((c) => renderTimelineItem(c, avatars)).join('')}

        <section class="di-card">
          <header class="di-card-head">
            <span class="di-card-head-title">${icon('comment')}<span>参与排查讨论 / 补充解决方案</span></span>
            <span class="di-hint">支持 @用户名 提醒队友，支持 Ctrl+V 粘贴截图</span>
          </header>
          <div class="di-card-body">
            <form class="di-form" id="di-comment-form">
              <textarea class="di-textarea" id="di-comment-body" name="body" maxlength="6000" placeholder="写下你的排查思路、遇到过的类似原因或参考资料链接…"></textarea>
              <div data-uploader-host="comment">
                ${renderUploaderHtml('comment', '排查附图（选填）', '支持点击选择、拖拽或 Ctrl+V 直接粘贴截图')}
              </div>
              <div class="di-form-foot">
                <button type="submit" class="di-btn primary" id="di-comment-submit">${icon('paper-airplane')}发表评论</button>
              </div>
            </form>
          </div>
        </section>
      </div>

      ${sidePanelHtml}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Create / Edit / Quick-Resolve Modal Form
// ---------------------------------------------------------------------------
function renderRefRowHtml(title = '', url = '') {
  return `
    <div class="di-ref-row" data-ref-row>
      <input class="di-input" type="text" data-ref-title maxlength="240" value="${esc(title)}" placeholder="资料名称 / 手册章节（如：RM0440 第44节 FDCAN）">
      <input class="di-input" type="text" data-ref-url maxlength="2048" value="${esc(url)}" placeholder="链接 https://… 或站内 /…（选填）">
      <button type="button" class="di-btn compact" data-remove-ref-row title="移除此条">移除</button>
    </div>
  `;
}

function getPresetsForGroup(groupName) {
  const presets = state.hub?.typePresets?.[groupName];
  if (Array.isArray(presets) && presets.length) return presets;
  return ['功能异常 / Bug', '联调接口问题', '硬件 / 设备故障', '环境与工具配置', '其他'];
}

function setFormError(form, message) {
  const errEl = form?.querySelector('#di-form-error');
  if (!errEl) return;
  errEl.textContent = message || '';
  errEl.hidden = !message;
}

function openIssueModal(mode, existing = null) {
  if (!formDialog || !state.hub) return;
  state.modalMode = mode;
  state.modalTarget = existing;
  state.modalSubmitting = false;

  revokeSlotObjectUrls('problem');
  revokeSlotObjectUrls('solution');

  if (existing) {
    state.uploads.problem = (existing.problemImages || []).map((img) => ({
      localKey: `saved-${++localSeq}`,
      id: img.id,
      name: img.name,
      previewUrl: '',
      url: img.url,
      uploading: false,
    }));
    state.uploads.solution = (existing.solutionImages || []).map((img) => ({
      localKey: `saved-${++localSeq}`,
      id: img.id,
      name: img.name,
      previewUrl: '',
      url: img.url,
      uploading: false,
    }));
  }

  const groups = state.hub.groups || ['机械组', '硬件组', '电控组', '算法组', '宣运组', '跨组通用'];
  const defaultGroup = existing?.groupName
    || (state.group !== 'all' && groups.includes(state.group) ? state.group : state.hub.user?.defaultGroup)
    || groups[0];

  const occurredInput = existing?.occurredAt
    ? existing.occurredAt.replace(' ', 'T').slice(0, 16)
    : shanghaiNowLocalInput();
  const currentType = existing?.problemType || '';
  const resolved = mode === 'resolve' ? true : Boolean(existing?.resolved);
  const refs = existing?.references?.length ? existing.references : [{ title: '', url: '' }];

  if (mode === 'resolve' && existing) {
    formDialog.innerHTML = `
      <form class="di-dialog-shell" id="di-modal-form" novalidate>
        <header class="di-dialog-head">
          <h2 id="di-form-title">${icon('check-circle')}填写解决方案 · #${existing.number}</h2>
          <button type="button" class="di-btn icon-only" data-close-modal aria-label="关闭">${icon('x')}</button>
        </header>
        <div class="di-dialog-body">
          <div class="di-field">
            <div class="di-label"><span>问题标题</span></div>
            <div class="di-row-title-line">
              <span class="di-badge group" data-group="${esc(existing.groupName)}">${esc(existing.groupName)}</span>
              <span class="di-badge type">${esc(existing.problemType)}</span>
              <strong>${esc(existing.title)}</strong>
            </div>
          </div>

          <div class="di-field">
            <label class="di-label" for="di-f-solution">
              <span>怎么解决的（根因分析与解决步骤）<span class="di-req">*</span></span>
              <span class="di-hint">支持 \`\`\` 代码块与多段说明</span>
            </label>
            <textarea class="di-textarea" id="di-f-solution" name="solution" rows="5" maxlength="12000" placeholder="请写明导致该问题的根本原因、最终采取的修改/焊接/调参/配置步骤…" required>${esc(existing.solution || '')}</textarea>
          </div>

          <div class="di-field" data-uploader-host="solution">
            ${renderUploaderHtml('solution', '解决 / 修复对比截图（选填）', '可附修复后的波形、装配或验证截图')}
          </div>

          <div class="di-field">
            <div class="di-label">
              <span>参考资料（选填）</span>
              <button type="button" class="di-btn compact" data-add-ref-row>${icon('plus')}添加条目</button>
            </div>
            <div class="di-ref-builder" id="di-ref-rows">
              ${refs.map((r) => renderRefRowHtml(r.title, r.url)).join('')}
            </div>
            <textarea class="di-textarea" name="referenceNote" rows="2" maxlength="4000" placeholder="参考资料补充备注（如数据手册页码、命令说明等，选填）">${esc(existing.referenceNote || '')}</textarea>
          </div>

          <p class="di-error" id="di-form-error" role="alert" hidden></p>
        </div>
        <footer class="di-dialog-foot">
          <button type="button" class="di-btn" data-close-modal>取消</button>
          <button type="submit" class="di-btn primary" id="di-modal-submit">${icon('check')}保存并标记为已解决</button>
        </footer>
      </form>
    `;
    if (!formDialog.open) formDialog.showModal();
    formDialog.querySelector('#di-f-solution')?.focus();
    return;
  }

  const presets = getPresetsForGroup(defaultGroup);
  formDialog.innerHTML = `
    <form class="di-dialog-shell" id="di-modal-form" novalidate>
      <header class="di-dialog-head">
        <h2 id="di-form-title">${icon(mode === 'edit' ? 'pencil' : 'plus')}${mode === 'edit' ? `编辑开发问题 #${existing.number}` : '记录开发问题'}</h2>
        <button type="button" class="di-btn icon-only" data-close-modal aria-label="关闭">${icon('x')}</button>
      </header>
      <div class="di-dialog-body">
        <div class="di-field">
          <span class="di-label"><span>所属组别<span class="di-req">*</span></span><span class="di-hint">全员均可向任意组别记录遇到的开发问题</span></span>
          <div class="di-chip-picker" id="di-group-radios">
            ${groups.map((g) => `
              <label class="di-radio-chip">
                <input type="radio" name="groupName" value="${esc(g)}"${g === defaultGroup ? ' checked' : ''}>
                <span>${esc(g)}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <div class="di-field-row">
          <div class="di-field">
            <label class="di-label" for="di-f-occurred">
              <span>遇到时间<span class="di-req">*</span></span>
              <span class="di-hint">问题发生时间</span>
            </label>
            <input class="di-input" id="di-f-occurred" type="datetime-local" name="occurredAt" value="${esc(occurredInput)}" required>
          </div>

          <div class="di-field">
            <label class="di-label" for="di-f-type">
              <span>什么类型<span class="di-req">*</span></span>
              <span class="di-hint">可点选下方标签或自定义输入</span>
            </label>
            <input class="di-input" id="di-f-type" type="text" name="problemType" maxlength="60" value="${esc(currentType)}" placeholder="例如：CAN通信异常 / 结构干涉 / PCB虚焊" required>
          </div>
        </div>

        <div class="di-field">
          <div class="di-preset-pills" id="di-type-presets" aria-label="常见问题类型快捷选择">
            ${presets.map((p) => `
              <button type="button" class="di-preset-pill${currentType === p ? ' active' : ''}" data-pick-preset="${esc(p)}">${esc(p)}</button>
            `).join('')}
          </div>
        </div>

        <div class="di-field">
          <label class="di-label" for="di-f-title">
            <span>什么问题（标题概括）<span class="di-req">*</span></span>
            <span class="di-hint">简明概括模块与异常现象</span>
          </label>
          <input class="di-input" id="di-f-title" type="text" name="title" maxlength="180" value="${esc(existing?.title || '')}" placeholder="例如：达妙 DM-J4310 电机 MIT 模式使能瞬间偶发剧烈抖动" required>
        </div>

        <div class="di-field">
          <label class="di-label" for="di-f-detail">
            <span>问题现象、报错信息与排查背景</span>
            <span class="di-hint">支持 \`\`\` 代码块粘贴报错日志</span>
          </label>
          <textarea class="di-textarea" id="di-f-detail" name="problemDetail" rows="4" maxlength="12000" placeholder="描述复现条件、软硬件环境、具体异常现象、报错输出或示波器/上位机观测结果…">${esc(existing?.problemDetail || '')}</textarea>
        </div>

        <div class="di-field" data-uploader-host="problem">
          ${renderUploaderHtml('problem', '问题截图', '支持点击选择、拖拽图片或 Ctrl+V 直接粘贴截图')}
        </div>

        <div class="di-field">
          <span class="di-label"><span>有没有解决<span class="di-req">*</span></span></span>
          <div class="di-resolve-cards">
            <label class="di-resolve-option opt-unresolved">
              <input type="radio" name="resolvedState" value="0"${!resolved ? ' checked' : ''}>
              <div class="di-resolve-box">
                <strong>${icon('issue-opened')}未解决（待排查 / 求助）</strong>
                <small>先记录问题现场与截图，后续随时补充方案</small>
              </div>
            </label>
            <label class="di-resolve-option opt-resolved">
              <input type="radio" name="resolvedState" value="1"${resolved ? ' checked' : ''}>
              <div class="di-resolve-box">
                <strong>${icon('check-circle')}已解决（沉淀排查经验）</strong>
                <small>已找到根因与解决办法，归档供全队检索</small>
              </div>
            </label>
          </div>
        </div>

        <div class="di-field">
          <label class="di-label" for="di-f-solution">
            <span id="di-solution-label-text">${resolved ? '怎么解决的（根因与解决步骤）' : '已尝试的排查过程 / 临时方案（选填）'}${resolved ? '<span class="di-req">*</span>' : ''}</span>
            <span class="di-hint">写清原因与具体改法</span>
          </label>
          <textarea class="di-textarea" id="di-f-solution" name="solution" rows="4" maxlength="12000" placeholder="${resolved ? '请说明问题根本原因以及最终如何解决的…' : '可先记录已排除的怀疑点或临时规避方法，解决后再来更新…'}">${esc(existing?.solution || '')}</textarea>
        </div>

        <div class="di-field" data-uploader-host="solution">
          ${renderUploaderHtml('solution', '解决 / 修复对比截图（选填）', '可附修复后的波形、装配或验证截图')}
        </div>

        <div class="di-field">
          <div class="di-label">
            <span>参考资料（文档链接 / 数据手册 / 博客帖子 / 仓库路径）</span>
            <button type="button" class="di-btn compact" data-add-ref-row>${icon('plus')}添加条目</button>
          </div>
          <div class="di-ref-builder" id="di-ref-rows">
            ${refs.map((r) => renderRefRowHtml(r.title, r.url)).join('')}
          </div>
          <textarea class="di-textarea" name="referenceNote" rows="2" maxlength="4000" placeholder="参考资料补充说明（如手册页码、关键寄存器章节、参考文章摘要等，选填）">${esc(existing?.referenceNote || '')}</textarea>
        </div>

        <p class="di-error" id="di-form-error" role="alert" hidden></p>
      </div>

      <footer class="di-dialog-foot">
        <button type="button" class="di-btn" data-close-modal>取消</button>
        <button type="submit" class="di-btn primary" id="di-modal-submit">
          ${icon(mode === 'edit' ? 'check' : 'plus')}${mode === 'edit' ? '保存修改' : '提交记录'}
        </button>
      </footer>
    </form>
  `;

  if (!formDialog.open) formDialog.showModal();
  formDialog.querySelector('#di-f-title')?.focus();
}

function collectReferencesFromForm(container) {
  const rows = container.querySelectorAll('[data-ref-row]');
  const list = [];
  for (const row of rows) {
    const title = (row.querySelector('[data-ref-title]')?.value || '').trim();
    const url = (row.querySelector('[data-ref-url]')?.value || '').trim();
    if (!title && !url) continue;
    list.push({ title, url });
  }
  return list;
}

formDialog?.addEventListener('close', () => {
  revokeSlotObjectUrls('problem');
  revokeSlotObjectUrls('solution');
  state.modalMode = '';
  state.modalTarget = null;
  state.modalSubmitting = false;
});

formDialog?.addEventListener('change', (e) => {
  if (e.target.name === 'groupName') {
    const presetsWrap = formDialog.querySelector('#di-type-presets');
    const typeInput = formDialog.querySelector('#di-f-type');
    if (presetsWrap) {
      const presets = getPresetsForGroup(e.target.value);
      const cur = (typeInput?.value || '').trim();
      presetsWrap.innerHTML = presets.map((p) => `
        <button type="button" class="di-preset-pill${cur === p ? ' active' : ''}" data-pick-preset="${esc(p)}">${esc(p)}</button>
      `).join('');
    }
    return;
  }
  if (e.target.name === 'resolvedState') {
    const isResolved = e.target.value === '1';
    const labelSpan = formDialog.querySelector('#di-solution-label-text');
    const textarea = formDialog.querySelector('#di-f-solution');
    if (labelSpan) {
      labelSpan.innerHTML = isResolved
        ? '怎么解决的（根因与解决步骤）<span class="di-req">*</span>'
        : '已尝试的排查过程 / 临时方案（选填）';
    }
    if (textarea) {
      textarea.placeholder = isResolved
        ? '请说明问题根本原因以及最终如何解决的…'
        : '可先记录已排除的怀疑点或临时规避方法，解决后再来更新…';
    }
    return;
  }
  const fileInput = e.target.closest('[data-file-input]');
  if (fileInput) {
    const slot = fileInput.dataset.fileInput;
    void enqueueSlotFiles(slot, fileInput.files);
    fileInput.value = '';
  }
});

formDialog?.addEventListener('input', (e) => {
  if (e.target.id === 'di-f-type') {
    const cur = e.target.value.trim();
    for (const pill of formDialog.querySelectorAll('[data-pick-preset]')) {
      pill.classList.toggle('active', pill.dataset.pickPreset === cur);
    }
  }
});

formDialog?.addEventListener('click', (e) => {
  if (e.target.closest('[data-close-modal]')) {
    formDialog.close();
    return;
  }
  const presetBtn = e.target.closest('[data-pick-preset]');
  if (presetBtn) {
    const input = formDialog.querySelector('#di-f-type');
    if (input) {
      input.value = presetBtn.dataset.pickPreset;
      for (const pill of formDialog.querySelectorAll('[data-pick-preset]')) {
        pill.classList.toggle('active', pill === presetBtn);
      }
    }
    return;
  }
  const pickBtn = e.target.closest('[data-pick-slot]');
  if (pickBtn) {
    const slot = pickBtn.dataset.pickSlot;
    formDialog.querySelector(`[data-file-input="${slot}"]`)?.click();
    return;
  }
  const removeImgBtn = e.target.closest('[data-remove-slot]');
  if (removeImgBtn) {
    removeSlotImage(removeImgBtn.dataset.removeSlot, removeImgBtn.dataset.removeKey);
    return;
  }
  const previewBtn = e.target.closest('[data-preview-slot]');
  if (previewBtn) {
    const slot = previewBtn.dataset.previewSlot;
    const idx = Number(previewBtn.dataset.previewIndex) || 0;
    openLightbox(state.uploads[slot], idx);
    return;
  }
  if (e.target.closest('[data-add-ref-row]')) {
    const wrap = formDialog.querySelector('#di-ref-rows');
    if (wrap) {
      if (wrap.querySelectorAll('[data-ref-row]').length >= 20) {
        toast('最多可添加 20 条参考资料。', true);
        return;
      }
      wrap.insertAdjacentHTML('beforeend', renderRefRowHtml('', ''));
    }
    return;
  }
  const removeRefBtn = e.target.closest('[data-remove-ref-row]');
  if (removeRefBtn) {
    const wrap = formDialog.querySelector('#di-ref-rows');
    const row = removeRefBtn.closest('[data-ref-row]');
    if (wrap && row) {
      if (wrap.querySelectorAll('[data-ref-row]').length <= 1) {
        for (const inp of row.querySelectorAll('input')) inp.value = '';
      } else {
        row.remove();
      }
    }
  }
});

formDialog?.addEventListener('dragover', (e) => {
  const uploader = e.target.closest('[data-uploader-slot]');
  if (!uploader) return;
  e.preventDefault();
  uploader.classList.add('is-dragover');
});
formDialog?.addEventListener('dragleave', (e) => {
  const uploader = e.target.closest('[data-uploader-slot]');
  if (uploader && !uploader.contains(e.relatedTarget)) {
    uploader.classList.remove('is-dragover');
  }
});
formDialog?.addEventListener('drop', (e) => {
  const uploader = e.target.closest('[data-uploader-slot]');
  if (!uploader) return;
  e.preventDefault();
  uploader.classList.remove('is-dragover');
  const slot = uploader.dataset.uploaderSlot;
  if (e.dataTransfer?.files?.length) {
    void enqueueSlotFiles(slot, e.dataTransfer.files);
  }
});
formDialog?.addEventListener('paste', (e) => {
  const imgs = extractClipboardImages(e.clipboardData);
  if (!imgs.length) return;
  e.preventDefault();
  const inSolution = Boolean(
    e.target.closest?.('[data-uploader-slot="solution"]') ||
    e.target.id === 'di-f-solution' ||
    state.modalMode === 'resolve'
  );
  const targetSlot = inSolution ? 'solution' : 'problem';
  void enqueueSlotFiles(targetSlot, imgs);
});

formDialog?.addEventListener('submit', async (e) => {
  const form = e.target.closest('#di-modal-form');
  if (!form || state.modalSubmitting) return;
  e.preventDefault();
  const submitBtn = form.querySelector('#di-modal-submit');
  setFormError(form, '');

  if (
    state.uploads.problem.some((x) => x.uploading) ||
    state.uploads.solution.some((x) => x.uploading)
  ) {
    setFormError(form, '截图仍在上传中，请稍候片刻再提交。');
    return;
  }

  const references = collectReferencesFromForm(form);
  const referenceNote = (form.elements.referenceNote?.value || '').trim();
  const solution = (form.elements.solution?.value || '').trim();
  const solutionImageIds = state.uploads.solution.map((x) => x.id).filter(Boolean);

  if (state.modalMode === 'resolve' && state.modalTarget) {
    if (!solution && !solutionImageIds.length) {
      setFormError(form, '请填写「怎么解决的」或上传解决截图。');
      form.querySelector('#di-f-solution')?.focus();
      return;
    }
    state.modalSubmitting = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await api(`/${state.modalTarget.number}/actions`, {
        method: 'POST',
        data: {
          action: 'toggle_resolved',
          resolved: true,
          solution,
          solutionImageIds,
          references,
          referenceNote,
        },
      });
      formDialog.close();
      toast('已保存解决方案并标记为已解决。');
      if (state.route === 'detail' && state.detailNumber === res.issue.number) {
        state.detail = res.issue;
        renderDetailView();
      } else {
        await loadRoute();
      }
    } catch (error) {
      setFormError(form, error.message);
    } finally {
      state.modalSubmitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
    return;
  }

  const fd = new FormData(form);
  const groupName = String(fd.get('groupName') || '').trim();
  const occurredAt = String(fd.get('occurredAt') || '').trim();
  const problemType = String(fd.get('problemType') || '').trim();
  const title = String(fd.get('title') || '').trim();
  const problemDetail = String(fd.get('problemDetail') || '').trim();
  const resolved = fd.get('resolvedState') === '1';
  const problemImageIds = state.uploads.problem.map((x) => x.id).filter(Boolean);

  if (!groupName) {
    setFormError(form, '请选择所属组别。');
    return;
  }
  if (!problemType) {
    setFormError(form, '请填写或点选「什么类型」。');
    form.querySelector('#di-f-type')?.focus();
    return;
  }
  if (!title) {
    setFormError(form, '请填写「什么问题（标题概括）」。');
    form.querySelector('#di-f-title')?.focus();
    return;
  }
  if (resolved && !solution && !solutionImageIds.length) {
    setFormError(form, '标记为已解决时，请填写「怎么解决的」或上传解决截图。');
    form.querySelector('#di-f-solution')?.focus();
    return;
  }

  const payload = {
    groupName,
    occurredAt,
    problemType,
    title,
    problemDetail,
    problemImageIds,
    resolved,
    solution,
    solutionImageIds,
    references,
    referenceNote,
  };

  state.modalSubmitting = true;
  if (submitBtn) submitBtn.disabled = true;
  try {
    if (state.modalMode === 'edit' && state.modalTarget) {
      payload.expectedUpdatedAt = state.modalTarget.updatedAt;
      const res = await api(`/${state.modalTarget.number}`, {
        method: 'PATCH',
        data: payload,
      });
      formDialog.close();
      toast(`开发问题 #${res.issue.number} 已更新。`);
      if (state.route === 'detail' && state.detailNumber === res.issue.number) {
        state.detail = res.issue;
        renderDetailView();
      } else {
        await loadRoute();
      }
    } else {
      const res = await api('', {
        method: 'POST',
        data: payload,
      });
      formDialog.close();
      toast(`已记录开发问题 #${res.issue.number}。`);
      location.hash = `#issue/${res.issue.number}`;
    }
  } catch (error) {
    setFormError(form, error.message);
  } finally {
    state.modalSubmitting = false;
    if (submitBtn) submitBtn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Main Page Event Delegation
// ---------------------------------------------------------------------------
app?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-open-create]')) {
    openIssueModal('create');
    return;
  }

  if (e.target.closest('[data-refresh-list]')) {
    await loadRoute();
    toast('列表已刷新');
    return;
  }

  const groupBtn = e.target.closest('[data-select-group]');
  if (groupBtn) {
    const nextGroup = groupBtn.dataset.selectGroup;
    navigateList({ group: nextGroup, type: '' });
    return;
  }

  const railViewBtn = e.target.closest('[data-rail-view]');
  if (railViewBtn) {
    const kind = railViewBtn.dataset.railView;
    if (kind === 'mine') {
      navigateList({ mine: true, status: 'all' });
    } else {
      navigateList({ mine: false, status: kind });
    }
    return;
  }

  const statusBtn = e.target.closest('[data-select-status]');
  if (statusBtn) {
    navigateList({ status: statusBtn.dataset.selectStatus });
    return;
  }

  if (e.target.closest('[data-reset-filters]')) {
    navigateList({
      status: 'all',
      type: '',
      mine: false,
      author: '',
      from: '',
      to: '',
      q: '',
    });
    return;
  }

  const viewBtn = e.target.closest('[data-set-view]');
  if (viewBtn) {
    const vm = viewBtn.dataset.setView === 'table' ? 'table' : 'cards';
    state.viewMode = vm;
    try { localStorage.setItem(VIEW_MODE_KEY, vm); } catch {}
    const nextHash = buildListHash({ viewMode: vm });
    history.replaceState(null, '', nextHash);
    renderListView(false);
    return;
  }

  const chipBtn = e.target.closest('[data-chip-type]');
  if (chipBtn) {
    const picked = chipBtn.dataset.chipType || '';
    navigateList({ type: picked && state.type === picked ? '' : picked });
    return;
  }

  // Lightbox triggers
  const listLbBtn = e.target.closest('[data-open-issue-lb]');
  if (listLbBtn) {
    const num = Number(listLbBtn.dataset.openIssueLb);
    const idx = Number(listLbBtn.dataset.lbIndex) || 0;
    const item = state.hub?.items?.find((it) => it.number === num);
    if (item?.problemImages?.length) {
      openLightbox(item.problemImages, idx);
    }
    return;
  }

  const detailLbBtn = e.target.closest('[data-open-detail-lb]');
  if (detailLbBtn && state.detail) {
    const slot = detailLbBtn.dataset.openDetailLb;
    const idx = Number(detailLbBtn.dataset.lbIndex) || 0;
    const imgs = slot === 'solution' ? state.detail.solutionImages : state.detail.problemImages;
    openLightbox(imgs, idx);
    return;
  }

  const commentLbBtn = e.target.closest('[data-open-comment-lb]');
  if (commentLbBtn && state.detail) {
    const cid = Number(commentLbBtn.dataset.openCommentLb);
    const idx = Number(commentLbBtn.dataset.lbIndex) || 0;
    const comment = state.detail.comments?.find((c) => c.id === cid);
    if (comment?.images?.length) openLightbox(comment.images, idx);
    return;
  }

  // Comment uploader buttons in detail view
  if (e.target.closest('[data-pick-slot="comment"]')) {
    app.querySelector('[data-file-input="comment"]')?.click();
    return;
  }
  const removeCommentImg = e.target.closest('[data-remove-slot="comment"]');
  if (removeCommentImg) {
    removeSlotImage('comment', removeCommentImg.dataset.removeKey);
    return;
  }
  const previewCommentImg = e.target.closest('[data-preview-slot="comment"]');
  if (previewCommentImg) {
    openLightbox(state.uploads.comment, Number(previewCommentImg.dataset.previewIndex) || 0);
    return;
  }

  // Edit / Quick-resolve / Reopen / Delete / Adopt / Delete comment
  const editBtn = e.target.closest('[data-edit-issue]');
  if (editBtn) {
    const num = Number(editBtn.dataset.editIssue);
    try {
      const target = (state.detail?.number === num ? state.detail : null) || (await api(`/${num}`)).issue;
      if (!state.hub) state.hub = await api('?limit=1');
      openIssueModal('edit', target);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const quickResolveBtn = e.target.closest('[data-quick-resolve]');
  if (quickResolveBtn) {
    const num = Number(quickResolveBtn.dataset.quickResolve);
    try {
      const target = (state.detail?.number === num ? state.detail : null) || (await api(`/${num}`)).issue;
      if (!state.hub) state.hub = await api('?limit=1');
      openIssueModal('resolve', target);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const reopenBtn = e.target.closest('[data-reopen-issue]');
  if (reopenBtn) {
    const num = Number(reopenBtn.dataset.reopenIssue);
    openConfirmDialog({
      title: '重新标记为未解决',
      message: `确定将开发问题 #${num} 重新标记为「未解决」吗？（原有解决方案文字会保留以便继续补充排查）`,
      confirmLabel: '确认标记为未解决',
      onConfirm: async () => {
        const res = await api(`/${num}/actions`, {
          method: 'POST',
          data: { action: 'toggle_resolved', resolved: false },
        });
        state.detail = res.issue;
        renderDetailView();
        toast('已重新标记为未解决。');
      },
    });
    return;
  }

  const delIssueBtn = e.target.closest('[data-delete-issue]');
  if (delIssueBtn) {
    const num = Number(delIssueBtn.dataset.deleteIssue);
    openConfirmDialog({
      title: `删除开发问题 #${num}`,
      message: `确定永久删除开发问题 #${num} 及其全部截图记录吗？此操作不可撤销。`,
      confirmLabel: '永久删除',
      danger: true,
      onConfirm: async () => {
        await api(`/${num}`, { method: 'DELETE' });
        toast(`已删除开发问题 #${num}。`);
        location.hash = buildListHash();
      },
    });
    return;
  }

  const adoptBtn = e.target.closest('[data-adopt-comment]');
  if (adoptBtn && state.detail) {
    const commentId = Number(adoptBtn.dataset.adoptComment);
    const hasExistingSolution = Boolean(state.detail.solution?.trim());
    const mode = hasExistingSolution ? 'append' : 'replace';
    adoptBtn.disabled = true;
    try {
      const res = await api(`/${state.detail.number}/actions`, {
        method: 'POST',
        data: { action: 'adopt_comment', commentId, mode },
      });
      state.detail = res.issue;
      renderDetailView();
      toast('已采纳该评论至「怎么解决的」并标记为已解决。');
    } catch (error) {
      toast(error.message, true);
      adoptBtn.disabled = false;
    }
    return;
  }

  const delCommentBtn = e.target.closest('[data-delete-comment]');
  if (delCommentBtn && state.detail) {
    const commentId = Number(delCommentBtn.dataset.deleteComment);
    openConfirmDialog({
      title: '删除评论',
      message: '确定删除这条排查评论吗？',
      confirmLabel: '删除评论',
      danger: true,
      onConfirm: async () => {
        const res = await api(`/${state.detail.number}/actions`, {
          method: 'POST',
          data: { action: 'delete_comment', commentId },
        });
        state.detail = res.issue;
        renderDetailView();
        toast('评论已删除。');
      },
    });
  }
});

app?.addEventListener('change', (e) => {
  if (e.target.id === 'di-filter-author') {
    navigateList({ author: e.target.value });
  } else if (e.target.id === 'di-filter-from') {
    navigateList({ from: e.target.value });
  } else if (e.target.id === 'di-filter-to') {
    navigateList({ to: e.target.value });
  } else if (e.target.id === 'di-filter-sort') {
    navigateList({ sort: e.target.value });
  } else if (e.target.matches('[data-file-input="comment"]')) {
    void enqueueSlotFiles('comment', e.target.files);
    e.target.value = '';
  }
});

app?.addEventListener('search', (e) => {
  if (e.target.name === 'q' && e.target.closest('#di-search-form')) {
    const q = e.target.value.trim();
    if (q !== state.q) navigateList({ q });
  }
});

app?.addEventListener('submit', async (e) => {
  if (e.target.id === 'di-search-form') {
    e.preventDefault();
    const q = (e.target.elements.q?.value || '').trim();
    navigateList({ q });
    return;
  }
  if (e.target.id === 'di-comment-form' && state.detail) {
    e.preventDefault();
    if (state.uploads.comment.some((x) => x.uploading)) {
      toast('评论截图正在上传中，请稍候…', true);
      return;
    }
    const textarea = e.target.querySelector('#di-comment-body');
    const submitBtn = e.target.querySelector('#di-comment-submit');
    const commentBody = (textarea?.value || '').trim();
    const imageIds = state.uploads.comment.map((x) => x.id).filter(Boolean);
    if (!commentBody && !imageIds.length) {
      toast('请填写评论内容或附加排查截图。', true);
      textarea?.focus();
      return;
    }
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await api(`/${state.detail.number}/actions`, {
        method: 'POST',
        data: { action: 'comment', body: commentBody, imageIds },
      });
      revokeSlotObjectUrls('comment');
      state.detail = res.issue;
      renderDetailView();
      toast('评论已发布。');
    } catch (error) {
      toast(error.message, true);
      if (submitBtn) submitBtn.disabled = false;
    }
  }
});

// Drag & drop + paste screenshots in detail comment form
app?.addEventListener('dragover', (e) => {
  const uploader = e.target.closest('[data-uploader-slot="comment"]');
  if (!uploader) return;
  e.preventDefault();
  uploader.classList.add('is-dragover');
});
app?.addEventListener('dragleave', (e) => {
  const uploader = e.target.closest('[data-uploader-slot="comment"]');
  if (uploader && !uploader.contains(e.relatedTarget)) uploader.classList.remove('is-dragover');
});
app?.addEventListener('drop', (e) => {
  const uploader = e.target.closest('[data-uploader-slot="comment"]');
  if (!uploader) return;
  e.preventDefault();
  uploader.classList.remove('is-dragover');
  if (e.dataTransfer?.files?.length) {
    void enqueueSlotFiles('comment', e.dataTransfer.files);
  }
});
app?.addEventListener('paste', (e) => {
  if (formDialog?.open || state.route !== 'detail') return;
  if (!e.target.closest('#di-comment-form')) return;
  const imgs = extractClipboardImages(e.clipboardData);
  if (!imgs.length) return;
  e.preventDefault();
  void enqueueSlotFiles('comment', imgs);
});

// ---------------------------------------------------------------------------
// Data Loading & Lifecycle
// ---------------------------------------------------------------------------
async function loadRoute() {
  const prevGroup = state.group;
  const prevRoute = state.route;
  parseLocationHash();
  abortCtrl?.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;

  try {
    if (state.route === 'detail' && state.detailNumber > 0) {
      revokeSlotObjectUrls('comment');
      const [detailRes, hubRes] = await Promise.all([
        api(`/${state.detailNumber}`, { signal: ctrl.signal }),
        state.hub ? Promise.resolve(state.hub) : api('?limit=1', { signal: ctrl.signal }),
      ]);
      if (ctrl.signal.aborted) return;
      state.hub = hubRes;
      state.detail = detailRes.issue;
      document.title = `#${state.detail.number} ${state.detail.title} · 开发问题汇总 · gitpolar`;
      renderDetailView();
      return;
    }

    const qs = buildApiFilterParams().toString();
    const hub = await api(qs ? `?${qs}` : '', { signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    state.hub = hub;
    state.detail = null;
    document.title = `${state.group === 'all' ? '开发问题汇总' : `${state.group} · 开发问题汇总`} · gitpolar`;
    renderListView(prevRoute === 'list' && prevGroup !== state.group);
  } catch (error) {
    if (ctrl.signal.aborted) return;
    if (error.status === 401) {
      renderLoginGate();
      return;
    }
    if (error.status === 400 && state.group !== 'all') {
      state.group = 'all';
      location.hash = buildListHash({ group: 'all' });
      return;
    }
    app.innerHTML = `
      <div class="di-empty">
        ${icon('info')}
        <strong>加载开发问题汇总失败</strong>
        <p>${esc(error.message)}</p>
        <div class="di-head-actions">
          <a class="di-btn" href="#list">返回汇总首页</a>
          <button type="button" class="di-btn primary" id="di-retry-btn">重试</button>
        </div>
      </div>
    `;
    app.querySelector('#di-retry-btn')?.addEventListener('click', () => void loadRoute());
  }
}

window.addEventListener('hashchange', () => void loadRoute());
void loadRoute();
