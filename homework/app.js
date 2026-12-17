import { shellIcon as icon } from '/ui/navigation.js';

const app = document.querySelector('#homework-app');
const modalRoot = document.querySelector('#hw-modal-root');
const toastEl = document.querySelector('#hw-toast');

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[ch]));

const TRASH_ICON_SVG = '<svg class="gp-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M11 1.75V3h2.25a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1 0-1.5H5V1.75C5 .784 5.784 0 6.75 0h2.5C10.216 0 11 .784 11 1.75ZM4.496 6.675l.66 6.6a.25.25 0 0 0 .249.225h5.19a.25.25 0 0 0 .249-.225l.66-6.6a.75.75 0 0 1 1.492.149l-.66 6.6A1.748 1.748 0 0 1 10.595 15h-5.19a1.748 1.748 0 0 1-1.741-1.575l-.66-6.6a.75.75 0 1 1 1.492-.15ZM6.5 1.75V3h3V1.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25Z"></path></svg>';

const SHELL_TAB_ORDER = {
  list: 0,
  publish: 1,
  approval: 2,
  grading: 3,
  stats: 4,
};

const FILE_CATEGORY_META = {
  image: { label: '图片', tone: 'green' },
  video: { label: '视频', tone: 'purple' },
  cad: { label: 'SW / CAD', tone: 'blue' },
  c: { label: 'C / C++', tone: 'blue' },
  python: { label: 'Python', tone: 'amber' },
  hardware: { label: '硬件 EDA', tone: 'purple' },
  doc: { label: '文档', tone: '' },
  archive: { label: '压缩包', tone: '' },
  other: { label: '文件', tone: '' },
};

const HW_STATUS_META = {
  draft: { label: '草稿', tone: 'amber' },
  published: { label: '进行中', tone: 'green' },
  closed: { label: '已关闭', tone: 'muted' },
};

const REVIEW_STATUS_META = {
  none: { label: '草稿中', tone: 'muted' },
  pending_approval: { label: '待组长审批', tone: 'amber' },
  approved: { label: '审批通过', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
};

const GRADING_MODE_META = {
  by_question: { label: '按提交项分配', tone: 'purple' },
  by_submission: { label: '按份分配', tone: 'blue' },
  mixed: { label: '混合指定', tone: 'green' },
};

const PRIORITY_LABELS = {
  urgent: '紧急',
  high: '高优先级',
  medium: '普通',
  low: '低优先级',
};

const EVENT_TYPE_LABELS = {
  started: '开始提交作业',
  file_uploaded: '上传作业文件',
  file_deleted: '删除作业文件',
  submitted: '提交作业',
  withdrawn: '撤回修改',
  review_approved: '组长审批通过',
  review_rejected: '组长驳回重做',
  grading_assigned: '下发批改任务',
  item_graded: '保存批改评分',
  graded: '完成整份批改',
};

const state = {
  session: null,
  view: 'list', // 'list' | 'work' | 'publish' | 'approval' | 'grading' | 'stats' | 'grade' | 'gradingTask'
  navSeq: 0,
  lastShellTab: 'list',
  stageDir: 'fade',
  shellPermissions: null,

  // 1. 作业大厅
  trackFilter: 'all',
  statusFilter: 'all', // 'all' | 'todo' | 'submitted' | 'rejected' | 'graded'
  lobby: null,

  // 1B. 提交工作台
  work: null,
  currentQId: '',
  drafts: {},
  saveStatus: '',
  uploadProgress: null,

  // 2. 发布管理
  publishCenter: null,
  publishGroupFilter: 'all',
  publishDetail: null, // { homework, homeworkAssets, questions }

  // 3. 审批中心
  approvalCenter: null,
  approvalGroupFilter: 'all',
  approvalData: null, // { homework, submissions, expectedMembers, missingMembers, scoreDistribution }

  // 4. 批改中心
  gradingCenter: null,
  gradingGroupFilter: 'all',
  gradingData: null, // { homework, submissionsData, assignmentsData }
  gradingTask: null,
  gradingTaskId: '',
  gradingDrafts: {},
  gradingGroupBy: 'question',
  grade: null,
  gradeReturnTo: 'stats',

  // 5. 统计汇总
  statsCenter: null,
  statsGroupFilter: null,
  statsData: null,
  statsMemberFilter: 'all', // 'all' | 'submitted' | 'graded' | 'pending_grade' | 'pending_approval' | 'rejected' | 'missing'
  statsSort: 'score_desc',
  statsQuery: '',
};

let toastTimer = null;
let toastHideTimer = null;
let modalCloseTimer = null;
let modalSessionToken = 0;
const saveTimers = new Map();

// ---------------------------------------------------------------------------
// Core Helpers
// ---------------------------------------------------------------------------
function toast(message, durationMs = 3400) {
  if (!toastEl) return;
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  toastEl.textContent = message;
  toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add('is-visible'));
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('is-visible');
    toastHideTimer = setTimeout(() => {
      if (!toastEl.classList.contains('is-visible')) toastEl.hidden = true;
    }, 200);
  }, durationMs);
}

function formatDateTime(iso) {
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

function splitIsoToShanghaiDateTime(iso) {
  if (!iso) return { date: '', time: '23:59' };
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { date: '', time: '23:59' };
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

function defaultDueDateYmd(daysAhead = 7) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + daysAhead * 86400_000));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatDueBadge(hw) {
  if (!hw?.dueAt) return { label: '不限截止时间', tone: '' };
  const dueMs = Date.parse(hw.dueAt);
  if (!Number.isFinite(dueMs)) return { label: '不限截止时间', tone: '' };
  const diff = dueMs - Date.now();
  const formatted = formatDateTime(hw.dueAt);
  if (diff <= 0) {
    return {
      label: hw.allowLate ? `已截止（${formatted} · 允许补交）` : `已截止（${formatted}）`,
      tone: hw.allowLate ? 'amber' : 'red',
    };
  }
  const hours = Math.floor(diff / 3600_000);
  const days = Math.floor(hours / 24);
  if (days >= 2) return { label: `截止 ${formatted}（剩 ${days} 天）`, tone: 'blue' };
  if (hours >= 1) return { label: `即将截止：${formatted}（剩 ${hours} 小时）`, tone: 'amber' };
  const mins = Math.max(1, Math.floor(diff / 60_000));
  return { label: `即将截止（剩 ${mins} 分钟）`, tone: 'red' };
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

async function api(path, { method = 'GET', data } = {}) {
  const res = await fetch('/api/homework' + path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: data !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: data !== undefined ? JSON.stringify(data) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!res.ok) {
    const err = new Error(parsed?.error || `请求失败（${res.status}）`);
    err.status = res.status;
    err.data = parsed;
    throw err;
  }
  return parsed;
}

function uploadWithProgress(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data?.error || `上传失败（${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error('网络错误，上传失败。'));
    xhr.send(formData);
  });
}

function formatAllowedFormatsSummary(config) {
  const preset = config?.preset || 'all';
  const exts = Array.isArray(config?.allowedExtensions) ? config.allowedExtensions : [];
  if (!exts.length || preset === 'any') {
    return '不限格式（图片、视频、SW / CAD、C / C++、Python、文档、压缩包等均可提交，拦截可执行程序）';
  }
  if (preset === 'all' && exts.length >= 25) {
    return '图片（PNG/JPG/WebP 等）、视频（MP4/MOV/WebM 等）、SW / CAD（.sldprt/.sldasm/.slddrw/.step/.stl）、C / C++（.c/.h/.cpp）、Python（.py/.ipynb）、硬件 EDA、文档与压缩包等';
  }
  return `${exts.slice(0, 14).join(' ')}${exts.length > 14 ? ` 等共 ${exts.length} 种格式` : ''}`;
}

function renderSubmissionFilesHtml(files, { canDelete = false, emptyText = '暂未上传文件。' } = {}) {
  if (!files?.length) {
    return `<p class="hw-muted">${esc(emptyText)}</p>`;
  }
  return `
    <div class="hw-file-grid">
      ${files.map((f) => {
        const cat = FILE_CATEGORY_META[f.category] || FILE_CATEGORY_META.other;
        const canPreviewImage = f.previewKind === 'image' && f.previewUrl;
        const canPreviewVideo = f.previewKind === 'video' && f.previewUrl;
        const canPreviewText = f.previewKind === 'text' && f.previewUrl;
        return `
          <div class="hw-file-card">
            <div class="hw-file-card-head">
              <div class="hw-file-card-title">
                <span class="hw-badge${cat.tone ? ` tone-${cat.tone}` : ''}">${esc(cat.label)}</span>
                <strong title="${esc(f.name)}">${esc(f.name)}</strong>
                <span class="hw-muted">${formatBytes(f.sizeBytes)}${f.createdAt ? ` · ${formatDateTime(f.createdAt)}` : ''}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;flex-shrink:0">
                ${canPreviewImage ? `<button type="button" class="hw-btn hw-btn-sm" data-preview-img="${esc(f.previewUrl)}" data-preview-name="${esc(f.name)}">查看大图</button>` : ''}
                ${canPreviewText ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-preview-text="${esc(f.previewUrl)}" data-preview-name="${esc(f.name)}">在线预览</button>` : ''}
                <a class="hw-btn hw-btn-sm" href="${esc(f.url)}" download>${icon('download')}下载</a>
                ${canDelete ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-sub-file="${esc(f.id)}">删除</button>` : ''}
              </div>
            </div>
            ${canPreviewImage ? `
              <div class="hw-file-media">
                <img class="hw-file-thumb" src="${esc(f.previewUrl)}" alt="${esc(f.name)}" loading="lazy" data-preview-img="${esc(f.previewUrl)}" data-preview-name="${esc(f.name)}">
              </div>
            ` : ''}
            ${canPreviewVideo ? `
              <div class="hw-file-media">
                <video class="hw-file-video" src="${esc(f.previewUrl)}" controls preload="metadata"></video>
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function bindFilePreviewEvents(root) {
  if (!root) return;
  root.querySelectorAll('[data-preview-img]').forEach((el) => {
    el.onclick = () => {
      const url = el.dataset.previewImg;
      const name = el.dataset.previewName || '图片预览';
      openModal({
        title: name,
        wide: true,
        allowBackdropClose: true,
        bodyHtml: `<div class="hw-img-modal-wrap"><img src="${esc(url)}" alt="${esc(name)}"></div>`,
        footerHtml: `<a class="hw-btn hw-btn-primary" href="${esc(url.replace(/\?inline=1$/, ''))}" download>${icon('download')}下载原图</a><button type="button" class="hw-btn" data-modal-cancel>关闭</button>`,
        onMount(mRoot) {
          mRoot.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
        },
      });
    };
  });
  root.querySelectorAll('[data-preview-text]').forEach((btn) => {
    btn.onclick = async () => {
      const url = btn.dataset.previewText;
      const name = btn.dataset.previewName || '源码预览';
      btn.disabled = true;
      try {
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || `预览失败（${res.status}）`);
        const dlUrl = url.replace(/\?preview=text$/, '');
        openModal({
          title: `${name}（${formatBytes(data.sizeBytes)}）`,
          wide: true,
          allowBackdropClose: true,
          bodyHtml: `
            ${data.truncated ? '<div class="hw-banner tone-amber" style="margin-bottom:8px"><span>文件较大，仅展示前 128 KiB 内容，完整内容请下载查看。</span></div>' : ''}
            <pre class="hw-pre hw-code-preview">${esc(data.text || '')}</pre>
          `,
          footerHtml: `<a class="hw-btn hw-btn-primary" href="${esc(dlUrl)}" download>${icon('download')}下载完整文件</a><button type="button" class="hw-btn" data-modal-cancel>关闭</button>`,
          onMount(mRoot) {
            mRoot.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
          },
        });
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });
}

function clearSaveTimers() {
  for (const t of saveTimers.values()) clearTimeout(t);
  saveTimers.clear();
}

function cloneData(value, fallback = {}) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

let modalEscHandler = null;
function closeModal() {
  const token = ++modalSessionToken;
  clearTimeout(modalCloseTimer);
  if (modalEscHandler) {
    document.removeEventListener('keydown', modalEscHandler);
    modalEscHandler = null;
  }
  modalRoot.onpointerdown = null;
  modalRoot.onclick = null;
  modalRoot.classList.remove('is-open');
  modalCloseTimer = setTimeout(() => {
    if (token !== modalSessionToken) return;
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  }, 170);
}

function openModal({ title, bodyHtml, footerHtml, onMount, allowBackdropClose = false, wide = false }) {
  ++modalSessionToken;
  clearTimeout(modalCloseTimer);
  if (modalEscHandler) {
    document.removeEventListener('keydown', modalEscHandler);
    modalEscHandler = null;
  }
  const openedAt = Date.now();
  let backdropPointerDown = false;
  modalRoot.innerHTML = `
    <div class="hw-modal-box${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
      <div class="hw-modal-head">
        <strong>${esc(title)}</strong>
        <button type="button" class="hw-btn hw-btn-sm" data-modal-close>关闭</button>
      </div>
      <div class="hw-modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="hw-modal-foot">${footerHtml}</div>` : ''}
    </div>
  `;
  modalRoot.hidden = false;
  modalRoot.classList.remove('is-open');
  requestAnimationFrame(() => modalRoot.classList.add('is-open'));
  modalRoot.querySelector('[data-modal-close]')?.addEventListener('click', closeModal);
  modalRoot.onpointerdown = (e) => {
    backdropPointerDown = e.target === modalRoot;
  };
  modalRoot.onclick = (e) => {
    const canCloseBackdrop = allowBackdropClose
      && backdropPointerDown
      && e.detail > 0
      && e.target === modalRoot
      && (Date.now() - openedAt) > 260;
    backdropPointerDown = false;
    if (canCloseBackdrop) closeModal();
  };
  if (allowBackdropClose) {
    modalEscHandler = (e) => {
      if (e.key === 'Escape' && !modalRoot.hidden) {
        e.preventDefault();
        closeModal();
      }
    };
    document.addEventListener('keydown', modalEscHandler);
  }
  onMount?.(modalRoot);
}

function openConfirmModal({ title, messageHtml, confirmText = '确认', confirmClass = 'hw-btn-primary', onConfirm }) {
  openModal({
    title,
    bodyHtml: `<div>${messageHtml}</div>`,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn ${confirmClass}" data-modal-ok>${esc(confirmText)}</button>
    `,
    allowBackdropClose: false,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      const okBtn = root.querySelector('[data-modal-ok]');
      okBtn?.addEventListener('click', async () => {
        okBtn.disabled = true;
        try {
          await onConfirm();
          closeModal();
        } catch (err) {
          toast(err.message || '操作失败');
          okBtn.disabled = false;
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Persistent 5-Tab Workspace Shell (作业 / 发布 / 审批 / 批改 / 统计)
// ---------------------------------------------------------------------------
function computeStageDir(nextTab) {
  const prev = SHELL_TAB_ORDER[state.lastShellTab];
  const next = SHELL_TAB_ORDER[nextTab];
  state.lastShellTab = nextTab;
  if (prev === undefined || next === undefined || prev === next) return 'fade';
  return next > prev ? 'from-right' : 'from-left';
}

function renderStageSkeleton(kind = 'cards') {
  if (kind === 'cards') {
    return `
      <div class="hw-skeleton-box" style="height:40px;margin-bottom:14px"></div>
      <div class="hw-skeleton-grid">
        <div class="hw-skeleton-box" style="height:210px"></div>
        <div class="hw-skeleton-box" style="height:210px"></div>
      </div>
    `;
  }
  return `
    <div class="hw-skeleton-box" style="height:48px;margin-bottom:14px"></div>
    <div class="hw-skeleton-kpis">
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
    </div>
    <div class="hw-skeleton-box" style="height:230px"></div>
  `;
}

function setStageContent(stage, html, animate = true, dir = state.stageDir) {
  if (!stage) return;
  if (animate) {
    stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
    stage.innerHTML = html;
    void stage.offsetWidth;
    const cls = dir === 'from-right' ? 'is-enter-right' : (dir === 'from-left' ? 'is-enter-left' : 'is-enter-fade');
    stage.classList.add(cls);
  } else {
    stage.innerHTML = html;
  }
}

function mountWorkspaceShell(activeTab, permissions, actionsHtml = '') {
  if (permissions) state.shellPermissions = permissions;
  const perms = permissions || state.shellPermissions || {};
  const canAccessPublish = Boolean(perms.canAccessPublish ?? perms.canManageAny);
  const canAccessApproval = Boolean(perms.canAccessApproval ?? perms.canManageAny);
  const canAccessGrading = Boolean(perms.canAccessGrading);
  const canAccessStats = Boolean(perms.canAccessStats ?? perms.canManageAny);
  const showTabs = canAccessPublish || canAccessApproval || canAccessGrading || canAccessStats;
  const approvalPending = Number(perms.approvalPendingCount || 0);
  const gradingPending = Number(perms.gradingPendingCount || 0);

  const tabDefs = [{ kind: 'list', label: '作业', iconName: 'book', count: 0, tone: '' }];
  if (canAccessPublish) {
    tabDefs.push({ kind: 'publish', label: '发布', iconName: 'pencil', count: 0, tone: '' });
  }
  if (canAccessApproval) {
    tabDefs.push({
      kind: 'approval',
      label: '审批',
      iconName: 'shield-check',
      count: approvalPending,
      tone: approvalPending > 0 ? 'is-alert' : '',
    });
  }
  if (canAccessGrading) {
    tabDefs.push({
      kind: 'grading',
      label: '批改',
      iconName: 'tasklist',
      count: gradingPending,
      tone: gradingPending > 0 ? 'is-accent' : '',
    });
  }
  if (canAccessStats) {
    tabDefs.push({ kind: 'stats', label: '统计', iconName: 'graph', count: 0, tone: '' });
  }
  const tabsSignature = showTabs ? tabDefs.map((t) => t.kind).join(',') : 'none';

  let shell = app.querySelector('[data-hw-shell]');
  if (!shell || shell.dataset.tabsSig !== tabsSignature) {
    app.innerHTML = `
      <div class="hw-shell" data-hw-shell data-tabs-sig="${esc(tabsSignature)}">
        <header class="hw-page-head${showTabs ? '' : ' no-tabs'}">
          <div class="hw-page-title-wrap">
            <h1>${icon('pencil')}作业中心</h1>
          </div>
          <div class="hw-page-actions" id="hw-shell-actions">${actionsHtml}</div>
        </header>
        ${showTabs ? `
          <nav class="hw-nav-tabs" role="tablist" aria-label="作业功能分区">
            ${tabDefs.map((t) => `
              <button type="button" role="tab" class="hw-nav-tab" data-kind="${esc(t.kind)}" aria-selected="${String(activeTab === t.kind)}">
                ${icon(t.iconName)}<span>${esc(t.label)}</span>${t.count > 0 ? `<span class="hw-nav-counter ${t.tone}" data-tab-counter="${esc(t.kind)}">${t.count}</span>` : `<span class="hw-nav-counter" data-tab-counter="${esc(t.kind)}" hidden>0</span>`}
              </button>
            `).join('')}
          </nav>
        ` : ''}
        <div class="hw-stage" id="homework-stage"></div>
      </div>
    `;
    shell = app.querySelector('[data-hw-shell]');
    shell.querySelectorAll('.hw-nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.kind;
        if (target === 'list' && state.view !== 'list') runSafeNav(() => openLobby(), 'list');
        else if (target === 'publish' && state.view !== 'publish') runSafeNav(() => openPublish(), 'publish');
        else if (target === 'approval' && state.view !== 'approval') runSafeNav(() => openApproval(), 'approval');
        else if (target === 'grading' && state.view !== 'grading') runSafeNav(() => openGrading(), 'grading');
        else if (target === 'stats' && state.view !== 'stats') runSafeNav(() => openStats(), 'stats');
      });
    });
  } else {
    const actionsEl = shell.querySelector('#hw-shell-actions');
    if (actionsEl) actionsEl.innerHTML = actionsHtml;
    const tabsByKind = new Map(tabDefs.map((t) => [t.kind, t]));
    shell.querySelectorAll('.hw-nav-tab').forEach((btn) => {
      const k = btn.dataset.kind;
      btn.setAttribute('aria-selected', String(k === activeTab));
      const def = tabsByKind.get(k);
      const badge = btn.querySelector('[data-tab-counter]');
      if (badge && def) {
        if (def.count > 0) {
          badge.hidden = false;
          badge.textContent = String(def.count);
          badge.className = `hw-nav-counter ${def.tone}`;
        } else {
          badge.hidden = true;
        }
      }
    });
  }
  return shell.querySelector('#homework-stage');
}

function resolveGroupList(tracks = [], items = []) {
  const counts = new Map();
  for (const item of items) {
    const k = item.track || 'all';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return tracks.map((t) => ({
    ...t,
    count: t.id === 'all' ? items.length : (counts.get(t.id) || 0),
  }));
}

const TRACK_TO_TEAM_NAME = {
  mechanical: '机械组',
  embedded: '电控组',
  algorithm: '算法组',
  hardware: '硬件组',
  media: '宣运组',
};
const TEAM_NAME_TO_TRACK = Object.fromEntries(
  Object.entries(TRACK_TO_TEAM_NAME).map(([k, v]) => [v, k]),
);

function findTeamIdForTrack(track, teams = []) {
  const wantName = TRACK_TO_TEAM_NAME[track];
  if (!wantName) return '';
  return teams.find((t) => t.name === wantName)?.id || '';
}

function findTrackForTeamId(teamId, teams = []) {
  if (!teamId) return 'all';
  const team = teams.find((t) => t.id === teamId);
  return (team && TEAM_NAME_TO_TRACK[team.name]) || 'all';
}

function getGroupLabel(tracks = [], groupKey = 'all') {
  if (!groupKey || groupKey === 'all') return '全部';
  return tracks.find((t) => t.id === groupKey)?.label || groupKey;
}

function shouldShowGroupBar(permissions, groupTabs = []) {
  if (permissions?.canManageAll) return true;
  const nonAllWithItems = groupTabs.filter((t) => t.id !== 'all' && t.count > 0).length;
  const ledCount = Array.isArray(permissions?.ledTeamIds) ? permissions.ledTeamIds.length : 0;
  return nonAllWithItems > 1 || ledCount > 1;
}

function bindTrackTeamSync(form, teams = [], { syncScope = false, onChange = null } = {}) {
  if (!form) return;
  const trackSel = form.querySelector('[name="track"]');
  const teamSel = form.querySelector('[name="teamId"]');
  const modeSel = form.querySelector('[name="targetMode"]');
  if (!trackSel || !teamSel) return;

  trackSel.addEventListener('change', () => {
    if (trackSel.value === 'all') {
      if ([...teamSel.options].some((o) => o.value === '')) teamSel.value = '';
      if (modeSel && modeSel.value === 'group') modeSel.value = 'all';
      else if (syncScope && modeSel && modeSel.value !== 'selected') modeSel.value = 'all';
      onChange?.();
      return;
    }
    const matchId = findTeamIdForTrack(trackSel.value, teams);
    if (matchId && [...teamSel.options].some((o) => o.value === matchId)) {
      teamSel.value = matchId;
      if (syncScope && modeSel && modeSel.value !== 'selected') modeSel.value = 'group';
    }
    onChange?.();
  });

  teamSel.addEventListener('change', () => {
    if (!teamSel.value) {
      if ([...trackSel.options].some((o) => o.value === 'all')) trackSel.value = 'all';
      if (modeSel && modeSel.value === 'group') modeSel.value = 'all';
      onChange?.();
      return;
    }
    const matchedTrack = findTrackForTeamId(teamSel.value, teams);
    if (matchedTrack !== 'all' && [...trackSel.options].some((o) => o.value === matchedTrack)) {
      trackSel.value = matchedTrack;
    }
    if (syncScope && modeSel && modeSel.value === 'all') modeSel.value = 'group';
    onChange?.();
  });
}

function renderTargetPickerBoxHtml() {
  return `
    <div class="hw-target-picker" data-target-picker-box hidden>
      <div class="hw-target-picker-head">
        <div class="hw-target-picker-title">
          <strong>${icon('people')}指定接收组员</strong>
          <span class="hw-badge tone-blue" data-tp-count>已选 0 人</span>
        </div>
        <div class="hw-target-picker-tools">
          <input type="search" class="hw-input hw-tp-search" data-tp-search placeholder="搜索姓名 / 用户名…">
          <button type="button" class="hw-btn hw-btn-sm" data-tp-select-members>全选组员</button>
          <button type="button" class="hw-btn hw-btn-sm" data-tp-select-all hidden>全选含组长</button>
          <button type="button" class="hw-btn hw-btn-sm" data-tp-clear>清空</button>
        </div>
      </div>
      <div class="hw-target-picker-grid" data-tp-grid></div>
      <div data-tp-hint></div>
    </div>
  `;
}

function mountTargetMemberPicker(form, { members = [], teams = [], initialSelectedIds = [] } = {}) {
  const box = form?.querySelector('[data-target-picker-box]');
  const modeSel = form?.querySelector('[name="targetMode"]');
  const teamSel = form?.querySelector('[name="teamId"]');
  const grid = box?.querySelector('[data-tp-grid]');
  const countBadge = box?.querySelector('[data-tp-count]');
  const hintEl = box?.querySelector('[data-tp-hint]');
  const searchInput = box?.querySelector('[data-tp-search]');
  const selectMembersBtn = box?.querySelector('[data-tp-select-members]');
  const selectAllBtn = box?.querySelector('[data-tp-select-all]');
  const clearBtn = box?.querySelector('[data-tp-clear]');

  const selectedIds = new Set(
    (initialSelectedIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  let searchQuery = '';

  const getCurrentTeamId = () => String(teamSel?.value || '').trim();
  const getCurrentMode = () => String(modeSel?.value || (getCurrentTeamId() ? 'group' : 'all'));

  const isLeaderInScope = (m, teamId) => (
    teamId
      ? (Array.isArray(m.ledTeamIds) && m.ledTeamIds.includes(teamId))
      : Boolean(m.isSuperAdmin)
  );

  const getCandidates = () => {
    const teamId = getCurrentTeamId();
    const list = teamId
      ? members.filter((m) => Array.isArray(m.teamIds) && m.teamIds.includes(teamId))
      : members.slice();
    list.sort((a, b) => (
      Number(isLeaderInScope(a, teamId)) - Number(isLeaderInScope(b, teamId))
      || a.name.localeCompare(b.name, 'zh-CN')
      || a.id - b.id
    ));
    return list;
  };

  const syncGroupOptionState = () => {
    if (!modeSel) return;
    const teamId = getCurrentTeamId();
    const groupOpt = [...modeSel.options].find((o) => o.value === 'group');
    if (groupOpt) {
      groupOpt.disabled = !teamId;
      if (!teamId && modeSel.value === 'group') modeSel.value = 'all';
    }
  };

  const updateSummary = (candidates) => {
    const teamId = getCurrentTeamId();
    const chosen = candidates.filter((m) => selectedIds.has(m.id));
    if (countBadge) {
      countBadge.textContent = `已选 ${chosen.length} / ${candidates.length} 人`;
      countBadge.className = `hw-badge ${chosen.length > 0 ? 'tone-blue' : 'tone-amber'}`;
    }
    if (hintEl) {
      if (!candidates.length) {
        hintEl.innerHTML = `<span class="hw-tp-warn">${teamId ? '当前组织分组暂无可选成员，请先在组织架构添加成员，或切换为其他分组 / 全队通用。' : '当前暂无可选成员。'}</span>`;
      } else if (!chosen.length) {
        hintEl.innerHTML = '<span class="hw-tp-warn">请至少勾选 1 位组员；未勾选的成员不会看到本次作业，也不会收到站内或飞书通知。</span>';
      } else {
        const preview = chosen.slice(0, 6).map((m) => m.name).join('、') + (chosen.length > 6 ? ` 等 ${chosen.length} 人` : '');
        hintEl.innerHTML = `<span class="hw-muted">已选：<strong>${esc(preview)}</strong> — 仅已选成员可在「作业」页查看并提交本次作业，发布通知与飞书提醒也仅发送给已选成员。</span>`;
      }
    }
  };

  const render = () => {
    if (!box || !grid) return;
    syncGroupOptionState();
    const mode = getCurrentMode();
    box.hidden = mode !== 'selected';
    if (mode !== 'selected') return;

    const teamId = getCurrentTeamId();
    const candidates = getCandidates();
    const candidateIdSet = new Set(candidates.map((m) => m.id));
    for (const id of [...selectedIds]) {
      if (!candidateIdSet.has(id)) selectedIds.delete(id);
    }

    const hasLeaders = candidates.some((m) => isLeaderInScope(m, teamId));
    if (selectAllBtn) selectAllBtn.hidden = !hasLeaders;

    const q = searchQuery.trim().toLowerCase();
    const visible = q
      ? candidates.filter((m) => `${m.name} ${m.username} ${(m.groupNames || []).join(' ')}`.toLowerCase().includes(q))
      : candidates;

    if (!visible.length) {
      grid.innerHTML = `<div class="hw-muted" style="grid-column:1 / -1;padding:10px 4px">${candidates.length ? '没有匹配搜索条件的成员。' : '当前组别暂无可选成员。'}</div>`;
    } else {
      grid.innerHTML = visible.map((m) => {
        const checked = selectedIds.has(m.id);
        const leaderFlag = isLeaderInScope(m, teamId);
        const extraTag = leaderFlag
          ? `<span class="hw-badge tone-amber">${teamId ? '组长' : '管理员'}</span>`
          : (!teamId && m.groupNames?.length ? `<span class="hw-badge">${esc(m.groupNames[0])}</span>` : '');
        return `
          <label class="hw-member-chip${checked ? ' is-selected' : ''}" data-tp-chip="${m.id}">
            <input type="checkbox" data-tp-user="${m.id}" ${checked ? 'checked' : ''}>
            <span class="hw-member-chip-main">
              <span class="hw-member-chip-name">${esc(m.name)}</span>
              <span class="hw-member-chip-sub">@${esc(m.username)}</span>
            </span>
            ${extraTag}
          </label>
        `;
      }).join('');
      grid.querySelectorAll('[data-tp-user]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const uid = Number(cb.dataset.tpUser);
          if (cb.checked) selectedIds.add(uid);
          else selectedIds.delete(uid);
          cb.closest('.hw-member-chip')?.classList.toggle('is-selected', cb.checked);
          updateSummary(candidates);
        });
      });
    }
    updateSummary(candidates);
  };

  modeSel?.addEventListener('change', render);
  searchInput?.addEventListener('input', () => {
    searchQuery = searchInput.value || '';
    render();
  });
  selectMembersBtn?.addEventListener('click', () => {
    const teamId = getCurrentTeamId();
    const candidates = getCandidates();
    const nonLeaders = candidates.filter((m) => !isLeaderInScope(m, teamId));
    const list = nonLeaders.length ? nonLeaders : candidates;
    for (const m of list) selectedIds.add(m.id);
    render();
  });
  selectAllBtn?.addEventListener('click', () => {
    for (const m of getCandidates()) selectedIds.add(m.id);
    render();
  });
  clearBtn?.addEventListener('click', () => {
    selectedIds.clear();
    render();
  });

  render();

  const getValue = () => {
    syncGroupOptionState();
    const teamId = getCurrentTeamId();
    const mode = getCurrentMode();
    const candidates = getCandidates();
    const candidateIdSet = new Set(candidates.map((m) => m.id));
    if (mode === 'selected') {
      const validSelected = candidates.filter((m) => selectedIds.has(m.id));
      return {
        targetMode: 'selected',
        scope: teamId ? 'team_only' : 'all',
        targetUserIds: validSelected.map((m) => m.id),
        selectedMembers: validSelected,
        candidateCount: candidates.length,
      };
    }
    for (const id of [...selectedIds]) {
      if (!candidateIdSet.has(id)) selectedIds.delete(id);
    }
    if (mode === 'group' && teamId) {
      return {
        targetMode: 'group',
        scope: 'team_only',
        targetUserIds: [],
        selectedMembers: [],
        candidateCount: candidates.length,
      };
    }
    return {
      targetMode: 'all',
      scope: 'all',
      targetUserIds: [],
      selectedMembers: [],
      candidateCount: candidates.length,
    };
  };

  return {
    refresh: render,
    getValue,
    validate() {
      const v = getValue();
      if (v.targetMode === 'selected' && !v.targetUserIds.length) {
        toast('请至少勾选一位接收作业的组员。');
        return false;
      }
      return true;
    },
    describeAudience() {
      const v = getValue();
      const teamId = getCurrentTeamId();
      const teamName = teams.find((t) => t.id === teamId)?.name || '本组';
      if (v.targetMode === 'selected') {
        const names = v.selectedMembers.slice(0, 6).map((m) => m.name).join('、')
          + (v.selectedMembers.length > 6 ? ` 等 ${v.selectedMembers.length} 人` : '');
        return `自定义指定 ${v.selectedMembers.length} 位组员（${names}）`;
      }
      if (v.targetMode === 'group') {
        return `${teamName}全部成员`;
      }
      return '全队所有成员';
    },
  };
}

function getManagedTrackOptions(tracks, teams, permissions) {
  if (permissions?.canManageAll) return { tracks, teams };
  const ledSet = new Set(permissions?.ledTeamIds || []);
  const allowedTeams = teams.filter((t) => ledSet.has(t.id));
  const allowedTrackIds = new Set(allowedTeams.map((t) => TEAM_NAME_TO_TRACK[t.name]).filter(Boolean));
  const allowedTracks = tracks.filter((t) => allowedTrackIds.has(t.id));
  return {
    tracks: allowedTracks.length ? allowedTracks : tracks.filter((t) => t.id !== 'all'),
    teams: allowedTeams,
  };
}

function runSafeNav(fn, fallbackTab = '') {
  Promise.resolve()
    .then(() => fn())
    .catch((err) => {
      toast(err?.message || '页面切换异常，请重试');
      if (fallbackTab) {
        app.querySelectorAll('.hw-nav-tab').forEach((btn) => {
          btn.setAttribute('aria-selected', String(btn.dataset.kind === state.view));
        });
      }
    });
}

// ---------------------------------------------------------------------------
// Route Loaders
// ---------------------------------------------------------------------------
async function openLobby() {
  const seq = ++state.navSeq;
  clearSaveTimers();
  state.stageDir = computeStageDir('list');
  state.view = 'list';
  if (location.hash !== '#/list' && location.hash !== '') {
    history.replaceState(null, '', '#/list');
  }
  if (state.shellPermissions) {
    const stage = mountWorkspaceShell('list', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('cards'), false);
  }
  try {
    const data = await api('');
    if (seq !== state.navSeq) return;
    state.lobby = data;
    renderLobby(true);
  } catch (err) {
    if (seq !== state.navSeq) return;
    app.innerHTML = `<div class="hw-empty"><p>${esc(err.message)}</p></div>`;
  }
}

async function openWork(homeworkId) {
  const seq = ++state.navSeq;
  clearSaveTimers();
  state.view = 'work';
  const targetHash = `#/work/${encodeURIComponent(homeworkId)}`;
  if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
  app.innerHTML = `<p class="hw-loading" role="status">正在进入作业提交页…</p>`;
  try {
    const data = await api(`/${encodeURIComponent(homeworkId)}/start`, { method: 'POST', data: {} });
    if (seq !== state.navSeq) return;
    applyWorkPayload(data);
    renderWork();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

function applyWorkPayload(data) {
  state.work = data;
  state.drafts = {};
  state.saveStatus = '';
  for (const q of data.questions || []) {
    const rec = data.answers?.[q.id];
    if (rec?.answer) state.drafts[q.id] = cloneData(rec.answer, {});
  }
  if (!state.currentQId || !(data.questions || []).some((q) => q.id === state.currentQId)) {
    state.currentQId = data.questions?.[0]?.id || '';
  }
}

async function openPublish(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = ++state.navSeq;
  const prevView = state.view;
  clearSaveTimers();
  state.stageDir = computeStageDir('publish');
  state.view = 'publish';
  if (groupKey !== null) state.publishGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/publish/${encodeURIComponent(selectedHomeworkId)}` : '#/publish';
  if (location.hash !== initialHash) history.replaceState(null, '', initialHash);

  if (state.shellPermissions && prevView !== 'publish') {
    const stage = mountWorkspaceShell('publish', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/publish-center');
    if (seq !== state.navSeq) return;
    state.publishCenter = center;
    const managed = center.managedHomeworks || [];
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.publishGroupFilter !== 'all' && target.track !== state.publishGroupFilter) {
        state.publishGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.publishGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.publishGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered[0]?.id || '');
    const finalHash = pickId ? `#/publish/${encodeURIComponent(pickId)}` : '#/publish';
    if (location.hash !== finalHash) history.replaceState(null, '', finalHash);
    if (pickId) {
      const detail = await api(`/${encodeURIComponent(pickId)}`);
      if (seq !== state.navSeq) return;
      state.publishDetail = detail;
    } else {
      state.publishDetail = null;
    }
    renderPublish(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

async function openApproval(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = ++state.navSeq;
  const prevView = state.view;
  clearSaveTimers();
  state.stageDir = computeStageDir('approval');
  state.view = 'approval';
  if (groupKey !== null) state.approvalGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/approval/${encodeURIComponent(selectedHomeworkId)}` : '#/approval';
  if (location.hash !== initialHash) history.replaceState(null, '', initialHash);

  if (state.shellPermissions && prevView !== 'approval') {
    const stage = mountWorkspaceShell('approval', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/approval-center');
    if (seq !== state.navSeq) return;
    state.approvalCenter = center;
    const managed = center.managedHomeworks || [];
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.approvalGroupFilter !== 'all' && target.track !== state.approvalGroupFilter) {
        state.approvalGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.approvalGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.approvalGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered.find((h) => Number(h.stats?.pendingApproval || 0) > 0)?.id || filtered[0]?.id || '');
    const finalHash = pickId ? `#/approval/${encodeURIComponent(pickId)}` : '#/approval';
    if (location.hash !== finalHash) history.replaceState(null, '', finalHash);
    if (pickId) {
      const data = await api(`/${encodeURIComponent(pickId)}/submissions`);
      if (seq !== state.navSeq) return;
      state.approvalData = data;
    } else {
      state.approvalData = null;
    }
    renderApproval(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

async function openGrading(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = ++state.navSeq;
  const prevView = state.view;
  clearSaveTimers();
  state.stageDir = computeStageDir('grading');
  state.view = 'grading';
  if (groupKey !== null) state.gradingGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/grading/${encodeURIComponent(selectedHomeworkId)}` : '#/grading';
  if (location.hash !== initialHash) history.replaceState(null, '', initialHash);

  if (state.shellPermissions && prevView !== 'grading') {
    const stage = mountWorkspaceShell('grading', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/grading-center');
    if (seq !== state.navSeq) return;
    state.gradingCenter = center;
    if (center.roleMode === 'manager') {
      const managed = center.managedHomeworks || [];
      if (selectedHomeworkId) {
        const target = managed.find((h) => h.id === selectedHomeworkId);
        if (target && state.gradingGroupFilter !== 'all' && target.track !== state.gradingGroupFilter) {
          state.gradingGroupFilter = target.track || 'all';
        }
      }
      const filtered = state.gradingGroupFilter === 'all'
        ? managed
        : managed.filter((h) => h.track === state.gradingGroupFilter);
      const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
        ? selectedHomeworkId
        : (filtered.find((h) => Number(h.stats?.ungradedApproved || 0) > 0)?.id || filtered[0]?.id || '');
      const finalHash = pickId ? `#/grading/${encodeURIComponent(pickId)}` : '#/grading';
      if (location.hash !== finalHash) history.replaceState(null, '', finalHash);
      if (pickId) {
        const [submissionsData, assignmentsData] = await Promise.all([
          api(`/${encodeURIComponent(pickId)}/submissions`),
          api(`/${encodeURIComponent(pickId)}/grading-assignments`),
        ]);
        if (seq !== state.navSeq) return;
        state.gradingData = { homework: submissionsData.homework, submissionsData, assignmentsData };
      } else {
        state.gradingData = null;
      }
    } else {
      state.gradingData = null;
    }
    renderGrading(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

async function openStats(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = ++state.navSeq;
  const prevView = state.view;
  clearSaveTimers();
  state.stageDir = computeStageDir('stats');
  state.view = 'stats';
  if (groupKey !== null) state.statsGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/stats/${encodeURIComponent(selectedHomeworkId)}` : '#/stats';
  if (location.hash !== initialHash) history.replaceState(null, '', initialHash);

  if (state.shellPermissions && prevView !== 'stats') {
    const stage = mountWorkspaceShell('stats', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/stats-center');
    if (seq !== state.navSeq) return;
    state.statsCenter = center;
    const managed = center.managedHomeworks || [];
    if (state.statsGroupFilter === null) {
      if (!center.permissions?.canManageAll && managed.length) {
        state.statsGroupFilter = managed[0].track || 'all';
      } else {
        state.statsGroupFilter = 'all';
      }
    }
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.statsGroupFilter !== 'all' && target.track !== state.statsGroupFilter) {
        state.statsGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.statsGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.statsGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered[0]?.id || '');
    const finalHash = pickId ? `#/stats/${encodeURIComponent(pickId)}` : '#/stats';
    if (location.hash !== finalHash) history.replaceState(null, '', finalHash);
    if (pickId) {
      const data = await api(`/${encodeURIComponent(pickId)}/submissions`);
      if (seq !== state.navSeq) return;
      state.statsData = data;
    } else {
      state.statsData = null;
    }
    renderStats(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

async function openGrade(homeworkId, submissionId, returnTo = 'stats') {
  const seq = ++state.navSeq;
  clearSaveTimers();
  state.view = 'grade';
  state.gradeReturnTo = returnTo;
  const targetHash = `#/grade/${encodeURIComponent(homeworkId)}/${encodeURIComponent(submissionId)}`;
  if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
  app.innerHTML = `<p class="hw-loading" role="status">正在加载作业详情与批改面板…</p>`;
  try {
    const data = await api(`/${encodeURIComponent(homeworkId)}/submissions/${encodeURIComponent(submissionId)}/detail`);
    if (seq !== state.navSeq) return;
    state.grade = data;
    renderGrade();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openStats(homeworkId);
  }
}

async function openGradingTask(assignmentId) {
  const seq = ++state.navSeq;
  clearSaveTimers();
  state.view = 'gradingTask';
  state.gradingTaskId = assignmentId;
  const targetHash = `#/grading-task/${encodeURIComponent(assignmentId)}`;
  if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
  app.innerHTML = `<p class="hw-loading" role="status">正在加载作业批改工作台…</p>`;
  try {
    const data = await api(`/grading-tasks/${encodeURIComponent(assignmentId)}`);
    if (seq !== state.navSeq) return;
    state.gradingTask = data;
    state.gradingDrafts = {};
    for (const item of data.items || []) {
      state.gradingDrafts[`${item.submissionId}::${item.questionId}`] = {
        score: item.manualScore !== null && item.manualScore !== undefined ? String(item.manualScore) : '',
        note: item.graderNote || '',
      };
    }
    renderGradingTask();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openGrading();
  }
}

// ---------------------------------------------------------------------------
// View 1: 作业 (Lobby)
// ---------------------------------------------------------------------------
function renderLobby(animate = true) {
  const data = state.lobby;
  if (!data) return;
  const allItems = data.homeworks || [];
  const trackTabs = resolveGroupList(data.tracks || [], allItems);
  const canCreate = Boolean(data.permissions?.canCreate);

  const filtered = allItems.filter((hw) => {
    if (state.trackFilter !== 'all' && hw.track !== state.trackFilter) return false;
    const sub = hw.mySubmission;
    if (state.statusFilter === 'todo') return !sub || sub.status === 'draft';
    if (state.statusFilter === 'submitted') return sub?.status === 'submitted' && sub.reviewStatus !== 'rejected' && sub.gradingStatus !== 'graded';
    if (state.statusFilter === 'rejected') return sub?.reviewStatus === 'rejected';
    if (state.statusFilter === 'graded') return sub?.gradingStatus === 'graded';
    return true;
  });

  const actionsHtml = canCreate
    ? `<button type="button" class="hw-btn hw-btn-primary" data-quick-create>${icon('plus')}发布作业</button>`
    : '';
  const stage = mountWorkspaceShell('list', data.permissions, actionsHtml);

  const stageHtml = `
    <div class="hw-filter-row">
      <div class="hw-filter-bar" role="group" aria-label="按组别筛选作业">
        ${trackTabs.map((t) => `
          <button type="button" class="hw-pill" data-track-filter="${esc(t.id)}" aria-pressed="${String(state.trackFilter === t.id)}">
            <span>${esc(t.label)}</span>
            ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
          </button>
        `).join('')}
      </div>
      <div class="hw-filter-bar" role="group" aria-label="按完成状态筛选">
        ${[
          ['all', '全部'],
          ['todo', '待完成'],
          ['submitted', '已提交'],
          ['rejected', '需修改'],
          ['graded', '已批改'],
        ].map(([k, label]) => `
          <button type="button" class="hw-pill" data-status-filter="${k}" aria-pressed="${String(state.statusFilter === k)}">${label}</button>
        `).join('')}
      </div>
    </div>

    ${filtered.length ? `
      <section class="hw-grid">
        ${filtered.map((hw) => {
          const stMeta = HW_STATUS_META[hw.status] || { label: hw.status, tone: 'muted' };
          const dueMeta = formatDueBadge(hw);
          const sub = hw.mySubmission;
          let statusBlock = '<span class="hw-muted">尚未提交文件</span>';
          let primaryBtn = hw.status === 'published'
            ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">${icon('upload')}去提交作业</button>`
            : `<span class="hw-muted">已关闭</span>`;

          if (sub) {
            if (sub.status === 'draft') {
              statusBlock = `<span class="hw-badge tone-amber">草稿保存中</span><span class="hw-muted">更新于 ${formatDateTime(sub.updatedAt)}</span>`;
              primaryBtn = hw.status === 'published'
                ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">继续提交</button>`
                : `<button type="button" class="hw-btn" data-open-work="${esc(hw.id)}">查看草稿</button>`;
            } else if (sub.reviewStatus === 'rejected') {
              statusBlock = `<span class="hw-badge tone-red">已驳回需修改</span><span class="hw-muted">${esc(sub.reviewNote || '请按组长意见修改后重交')}</span>`;
              primaryBtn = hw.status === 'published' && hw.allowResubmit
                ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">修改并重交</button>`
                : `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看提交</button>`;
            } else if (sub.gradingStatus === 'graded') {
              statusBlock = `
                <span class="hw-badge tone-green">已批改</span>
                ${sub.totalScore !== null ? `<strong style="color:var(--hw-green)">${sub.totalScore} / ${hw.totalPoints} 分</strong>` : '<span class="hw-muted">已完成批改</span>'}
                ${sub.graderComment ? `<span class="hw-muted">评语：${esc(sub.graderComment.slice(0, 42))}</span>` : ''}
              `;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看批改反馈</button>`;
            } else if (sub.reviewStatus === 'approved') {
              statusBlock = `<span class="hw-badge tone-blue">已审批 · 待批改</span><span class="hw-muted">${sub.isLate ? '逾期补交 · ' : ''}提交于 ${formatDateTime(sub.submittedAt)}</span>`;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看提交</button>`;
            } else {
              statusBlock = `<span class="hw-badge tone-amber">已提交 · 待审批</span><span class="hw-muted">${sub.isLate ? '逾期补交 · ' : ''}第 ${sub.revision} 次提交</span>`;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看 / 修改</button>`;
            }
          }

          return `
            <article class="hw-card">
              <div class="hw-card-head">
                <div>
                  <div class="hw-card-title">${esc(hw.title)}</div>
                  <div class="hw-muted">布置人：${esc(hw.creatorName)} · ${hw.questionCount} 项 · 满分 ${hw.totalPoints} 分</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
                  <span class="hw-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
                </div>
              </div>
              ${hw.description ? `<p class="hw-card-desc">${esc(hw.description)}</p>` : ''}
              <div class="hw-card-meta">
                <span class="hw-badge${dueMeta.tone ? ` tone-${dueMeta.tone}` : ''}">${icon('clock')}${esc(dueMeta.label)}</span>
                ${hw.targetMode === 'selected'
                  ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">${hw.canManage ? `指定 ${hw.targetCount} 人` : '指定作业'}</span>`
                  : (hw.scope === 'team_only' ? '<span class="hw-badge">仅限本组</span>' : '')}
                ${hw.assetCount > 0 ? `<span class="hw-badge tone-blue">${hw.assetCount} 份参考资料</span>` : ''}
              </div>
              <div class="hw-card-status">${statusBlock}</div>
              ${hw.canManage && hw.stats ? `
                <div class="hw-muted" style="font-size:12px">
                  提交 ${hw.stats.submittedCount}/${hw.stats.expectedCount} (${hw.stats.submitRate}%) · 待审 <strong style="color:var(--hw-amber)">${hw.stats.pendingApproval}</strong> · 待批 ${hw.stats.ungradedApproved} · 已批 ${hw.stats.graded}
                </div>
              ` : ''}
              <div class="hw-card-actions">
                ${primaryBtn}
                ${hw.canManage ? `
                  <button type="button" class="hw-btn hw-btn-sm" data-goto-publish="${esc(hw.id)}">${icon('pencil')}编辑</button>
                  <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-hw="${esc(hw.id)}">${TRASH_ICON_SVG}删除</button>
                ` : ''}
              </div>
            </article>
          `;
        }).join('')}
      </section>
    ` : `
      <div class="hw-empty">
        <p><strong>当前筛选下暂无作业</strong></p>
        <p class="hw-muted">${canCreate ? '你可以点击上方「发布作业」为本组布置新作业。' : '组长发布作业后会显示在此处。'}</p>
        ${canCreate ? `<button type="button" class="hw-btn hw-btn-primary" data-quick-create>${icon('plus')}发布新作业</button>` : ''}
      </div>
    `}
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelectorAll('[data-quick-create]').forEach((b) => {
    b.onclick = () => showCreateHomeworkModal(data, { preferredTrack: state.trackFilter });
  });
  stage.querySelectorAll('[data-track-filter]').forEach((b) => {
    b.onclick = () => { state.trackFilter = b.dataset.trackFilter; renderLobby(false); };
  });
  stage.querySelectorAll('[data-status-filter]').forEach((b) => {
    b.onclick = () => { state.statusFilter = b.dataset.statusFilter; renderLobby(false); };
  });
  stage.querySelectorAll('[data-open-work]').forEach((b) => {
    b.onclick = () => openWork(b.dataset.openWork);
  });
  stage.querySelectorAll('[data-goto-publish]').forEach((b) => {
    b.onclick = () => openPublish(b.dataset.gotoPublish);
  });
  stage.querySelectorAll('[data-del-hw]').forEach((b) => {
    const hw = allItems.find((h) => h.id === b.dataset.delHw);
    b.onclick = () => hw && confirmDeleteHomework(hw, () => openLobby());
  });
}

// ---------------------------------------------------------------------------
// View 1B: 作业文件提交与反馈工作台
// ---------------------------------------------------------------------------
function isWorkQuestionAnswered(q) {
  const ans = state.drafts[q.id];
  const files = state.work?.filesByQuestion?.[q.id] || [];
  return files.length > 0 || Boolean(ans?.text?.trim());
}

function scheduleSaveAnswer(questionId, answerObj) {
  state.drafts[questionId] = answerObj;
  if (!state.work?.submission?.canEdit) return;
  const subId = state.work.submission.id;
  clearTimeout(saveTimers.get(questionId));
  state.saveStatus = '正在保存说明…';
  const indicator = app.querySelector('#hw-save-status');
  if (indicator) indicator.textContent = state.saveStatus;
  saveTimers.set(questionId, setTimeout(async () => {
    try {
      await api(`/submissions/${encodeURIComponent(subId)}/answers/${encodeURIComponent(questionId)}`, {
        method: 'PUT',
        data: { answer: answerObj },
      });
      state.saveStatus = '说明已自动保存';
      const ind = app.querySelector('#hw-save-status');
      if (ind) ind.textContent = state.saveStatus;
      updateWorkNavAnsweredState();
    } catch (err) {
      state.saveStatus = `保存失败：${err.message}`;
      const ind = app.querySelector('#hw-save-status');
      if (ind) ind.textContent = state.saveStatus;
    }
  }, 450));
}

function updateWorkNavAnsweredState() {
  for (const q of state.work?.questions || []) {
    const btn = app.querySelector(`[data-work-q="${q.id}"]`);
    if (btn) btn.classList.toggle('is-answered', isWorkQuestionAnswered(q));
  }
}

function renderWork() {
  const data = state.work;
  if (!data) return;
  const { homework: hw, homeworkAssets = [], submission: sub, questions = [], answers = {}, filesByQuestion = {} } = data;
  const canEdit = Boolean(sub.canEdit);
  const dueMeta = formatDueBadge(hw);
  const currentQ = questions.find((q) => q.id === state.currentQId) || questions[0] || null;
  if (currentQ) state.currentQId = currentQ.id;
  const qIndex = currentQ ? questions.findIndex((q) => q.id === currentQ.id) : 0;
  const answeredCount = questions.filter(isWorkQuestionAnswered).length;

  let bannerHtml = '';
  if (sub.reviewStatus === 'rejected') {
    bannerHtml = `
      <div class="hw-banner tone-red">
        <div>
          <strong>作业已被组长驳回：</strong>${esc(sub.reviewNote || '请检查要求并补充文件后重新提交。')}
          ${sub.reviewApproverName ? `<span class="hw-muted">（${esc(sub.reviewApproverName)} · ${formatDateTime(sub.reviewApprovedAt)}）</span>` : ''}
        </div>
      </div>
    `;
  } else if (sub.gradingStatus === 'graded' && sub.revealScore) {
    bannerHtml = `
      <div class="hw-banner tone-green">
        <div>
          <strong>批改已完成！</strong>
          总分 <strong style="font-size:17px">${sub.totalScore} / ${hw.totalPoints}</strong>
          ${sub.graderComment ? `<div style="margin-top:4px"><strong>总评：</strong>${esc(sub.graderComment)}</div>` : ''}
        </div>
      </div>
    `;
  } else if (sub.status === 'submitted' && sub.reviewStatus === 'pending_approval') {
    bannerHtml = `
      <div class="hw-banner tone-amber">
        <span><strong>已提交（第 ${sub.revision} 次）：</strong>提交于 ${formatDateTime(sub.submittedAt)}${sub.isLate ? '（逾期补交）' : ''}，当前等待组长审批。</span>
        ${sub.canWithdraw ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-withdraw-btn">撤回修改</button>` : ''}
      </div>
    `;
  } else if (sub.status === 'submitted' && sub.reviewStatus === 'approved') {
    bannerHtml = `
      <div class="hw-banner tone-blue">
        <span><strong>组长已审批通过：</strong>提交于 ${formatDateTime(sub.submittedAt)}，正在等待批改评分。</span>
      </div>
    `;
  }

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-back-lobby">${icon('arrow-left')}返回作业</button>
        <h1>${esc(hw.title)}</h1>
        <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
        <span class="hw-badge${dueMeta.tone ? ` tone-${dueMeta.tone}` : ''}">${icon('clock')}${esc(dueMeta.label)}</span>
      </div>
      <div class="hw-page-actions">
        <span class="hw-muted" id="hw-save-status">${esc(state.saveStatus)}</span>
        ${canEdit ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-submit-btn">${icon('check')}${sub.reviewStatus === 'rejected' ? '重新提交作业' : '提交作业'}</button>` : ''}
      </div>
    </div>

    ${bannerHtml}

    ${hw.description || homeworkAssets.length ? `
      <div class="hw-panel">
        <div class="hw-panel-head"><strong>${icon('info')}作业说明与参考资料</strong><span class="hw-muted">共 ${questions.length} 个提交项 · 满分 ${hw.totalPoints} 分 · 已上传 ${sub.totalFileCount || 0} 个文件</span></div>
        <div class="hw-panel-body">
          ${hw.description ? `<div style="white-space:pre-wrap;line-height:1.6">${esc(hw.description)}</div>` : ''}
          ${homeworkAssets.length ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <span class="hw-muted">参考资料：</span>
              ${homeworkAssets.map((a) => `<a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>`).join('')}
            </div>
          ` : ''}
        </div>
      </div>
    ` : ''}

    ${currentQ ? `
      <div class="hw-work-layout${questions.length <= 1 ? ' single-col' : ''}">
        ${questions.length > 1 ? `
          <aside class="hw-work-sidebar">
            <div class="hw-panel" style="margin-bottom:0">
              <div class="hw-panel-head"><strong>提交项导航</strong><span class="hw-muted">${answeredCount}/${questions.length}</span></div>
              <div class="hw-panel-body">
                <div class="hw-q-nav-grid">
                  ${questions.map((q, i) => `
                    <button type="button" class="hw-q-nav-btn${isWorkQuestionAnswered(q) ? ' is-answered' : ''}${q.id === currentQ.id ? ' is-current' : ''}" data-work-q="${esc(q.id)}">${i + 1}</button>
                  `).join('')}
                </div>
              </div>
            </div>
          </aside>
        ` : ''}
        <section class="hw-panel" style="margin-bottom:0">
          ${renderWorkQuestionHtml(currentQ, qIndex, questions.length, canEdit, answers[currentQ.id], filesByQuestion[currentQ.id] || [], sub.revealScore)}
        </section>
      </div>
    ` : `<div class="hw-empty"><p>该作业暂未配置文件提交项。</p></div>`}
  `;

  app.querySelector('#hw-back-lobby')?.addEventListener('click', () => openLobby());
  app.querySelector('#hw-withdraw-btn')?.addEventListener('click', async () => {
    try {
      const updated = await api(`/submissions/${encodeURIComponent(sub.id)}/withdraw`, { method: 'POST', data: {} });
      applyWorkPayload(updated);
      toast('已撤回为草稿状态，修改文件后请重新提交');
      renderWork();
    } catch (err) {
      toast(err.message);
    }
  });
  app.querySelector('#hw-submit-btn')?.addEventListener('click', () => {
    const missing = questions.filter((q) => q.required && !isWorkQuestionAnswered(q));
    const totalUploaded = questions.reduce((acc, q) => acc + (filesByQuestion[q.id]?.length || 0), 0);
    const isPast = hw.dueAt && Date.now() > Date.parse(hw.dueAt);
    openConfirmModal({
      title: sub.reviewStatus === 'rejected' ? '确认重新提交作业？' : '确认提交作业？',
      messageHtml: `
        <p>共 ${questions.length} 个交付项，已上传 <strong>${totalUploaded}</strong> 个文件（完成 ${questions.filter(isWorkQuestionAnswered).length}/${questions.length} 项）。</p>
        ${missing.length ? `<p style="color:var(--hw-amber);margin-top:6px">提示：还有 ${missing.length} 项必交内容尚未上传文件或填写说明（${missing.map((q) => esc(q.title)).join('、')}），仍可继续提交。</p>` : ''}
        ${isPast ? `<p style="color:var(--hw-amber);margin-top:6px">当前已超过截止时间，本次提交将标记为「逾期补交」。</p>` : ''}
        <p class="hw-muted" style="margin-top:6px">提交后将通知组长审批，审批通过后进入批改评分。</p>
      `,
      confirmText: '确认提交',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        clearSaveTimers();
        const updated = await api(`/submissions/${encodeURIComponent(sub.id)}/submit`, {
          method: 'POST',
          data: { drafts: state.drafts },
        });
        applyWorkPayload(updated);
        toast(updated?.submission?.reviewStatus === 'approved' ? '作业已提交，并已自动审批通过！' : '作业已提交！等待组长审批');
        renderWork();
      },
    });
  });

  app.querySelectorAll('[data-work-q]').forEach((btn) => {
    btn.onclick = () => {
      state.currentQId = btn.dataset.workQ;
      renderWork();
    };
  });
  if (currentQ) bindWorkQuestionEvents(currentQ, questions, qIndex, canEdit);
}

function renderWorkQuestionHtml(q, idx, total, canEdit, savedRec, qFiles, revealScore) {
  const ans = state.drafts[q.id] || savedRec?.answer || {};
  const disabledAttr = canEdit ? '' : 'disabled';
  const allowedExts = Array.isArray(q.config?.allowedExtensions) ? q.config.allowedExtensions : [];
  const maxFiles = q.config?.maxFiles || 10;
  const acceptAttr = allowedExts.length ? ` accept="${esc(allowedExts.join(','))}"` : '';

  const body = `
    ${canEdit ? `
      <div class="hw-dropzone" id="hw-file-dropzone">
        <p style="margin-bottom:6px"><strong>拖拽文件到此处，或点击选择多个文件上传</strong></p>
        <p class="hw-muted" style="margin-bottom:10px;line-height:1.55">
          最多 ${maxFiles} 个文件，不限文件大小<br>
          支持格式：${esc(formatAllowedFormatsSummary(q.config))}
        </p>
        <label class="hw-btn hw-btn-primary">
          ${icon('upload')}选择文件上传
          <input type="file" id="hw-file-input" multiple${acceptAttr} hidden>
        </label>
        <div id="hw-upload-progress" class="hw-muted" style="margin-top:8px"></div>
      </div>
    ` : ''}
    <div id="hw-file-list">
      ${renderSubmissionFilesHtml(qFiles, { canDelete: canEdit, emptyText: '暂未上传文件。' })}
    </div>
    <div class="hw-field">
      <label>提交说明 / 备注${q.config?.requireNote ? '（必填）' : '（选填）'}</label>
      <textarea class="hw-textarea" id="hw-file-note" placeholder="可补充文件清单、编译/运行环境、模型版本、实测现象或遇到的问题…" ${disabledAttr}>${esc(ans.text || '')}</textarea>
    </div>
  `;

  let feedbackHtml = '';
  if (revealScore && savedRec) {
    const shownScore = savedRec.manualScore ?? 0;
    feedbackHtml += `
      <div class="hw-banner tone-blue" style="margin-bottom:0">
        <div>
          <strong>本项得分：${shownScore} / ${q.points} 分</strong>
          ${savedRec.graderNote ? `<div style="margin-top:4px"><strong>批改评语：</strong>${esc(savedRec.graderNote)}</div>` : ''}
        </div>
      </div>
    `;
  }

  return `
    <div class="hw-panel-head">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${total > 1 ? `<span class="hw-badge">#${idx + 1} / ${total}</span>` : ''}
        <span class="hw-badge tone-blue">文件提交</span>
        <span class="hw-badge tone-purple">${q.points} 分</span>
        <strong>${esc(q.title)}</strong>
      </div>
      ${total > 1 ? `
        <div style="display:flex;gap:6px">
          <button type="button" class="hw-btn hw-btn-sm" id="hw-prev-q" ${idx === 0 ? 'disabled' : ''}>上一项</button>
          <button type="button" class="hw-btn hw-btn-sm" id="hw-next-q" ${idx === total - 1 ? 'disabled' : ''}>下一项</button>
        </div>
      ` : ''}
    </div>
    <div class="hw-panel-body">
      ${q.prompt ? `<div style="white-space:pre-wrap;line-height:1.65">${esc(q.prompt)}</div>` : ''}
      ${q.assets?.length ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <span class="hw-muted">参考附件：</span>
          ${q.assets.map((a) => `<a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>`).join('')}
        </div>
      ` : ''}
      ${body}
      ${feedbackHtml}
    </div>
  `;
}

function bindWorkQuestionEvents(q, questions, idx, canEdit) {
  const subId = state.work.submission.id;
  app.querySelector('#hw-prev-q')?.addEventListener('click', () => {
    if (idx > 0) { state.currentQId = questions[idx - 1].id; renderWork(); }
  });
  app.querySelector('#hw-next-q')?.addEventListener('click', () => {
    if (idx < questions.length - 1) { state.currentQId = questions[idx + 1].id; renderWork(); }
  });

  bindFilePreviewEvents(app);

  const note = app.querySelector('#hw-file-note');
  if (note && canEdit) note.oninput = () => scheduleSaveAnswer(q.id, { text: note.value });
  const uploadFiles = async (fileList) => {
    const prog = app.querySelector('#hw-upload-progress');
    for (const file of Array.from(fileList || [])) {
      const fd = new FormData();
      fd.append('questionId', q.id);
      fd.append('file', file);
      try {
        if (prog) prog.textContent = `正在上传 ${file.name}…`;
        const res = await uploadWithProgress(`/api/homework/submissions/${encodeURIComponent(subId)}/files`, fd, (pct) => {
          if (prog) prog.textContent = `正在上传 ${file.name} (${pct}%)…`;
        });
        if (!state.work.filesByQuestion[q.id]) state.work.filesByQuestion[q.id] = [];
        state.work.filesByQuestion[q.id].push(res.file);
        state.work.submission.totalFileCount = (state.work.submission.totalFileCount || 0) + 1;
        toast(`已上传 ${file.name}`);
      } catch (err) {
        toast(err.message);
      }
    }
    renderWork();
  };
  const fileInput = app.querySelector('#hw-file-input');
  if (fileInput) fileInput.onchange = () => void uploadFiles(fileInput.files);
  const dz = app.querySelector('#hw-file-dropzone');
  if (dz) {
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('is-dragover'); };
    dz.ondragleave = () => dz.classList.remove('is-dragover');
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('is-dragover'); void uploadFiles(e.dataTransfer?.files); };
  }
  app.querySelectorAll('[data-del-sub-file]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/submissions/${encodeURIComponent(subId)}/files/${encodeURIComponent(btn.dataset.delSubFile)}`, { method: 'DELETE' });
        state.work.filesByQuestion[q.id] = (state.work.filesByQuestion[q.id] || []).filter((f) => f.id !== btn.dataset.delSubFile);
        state.work.submission.totalFileCount = Math.max(0, (state.work.submission.totalFileCount || 0) - 1);
        toast('已删除文件');
        renderWork();
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });
}

// ---------------------------------------------------------------------------
// View 2: 发布 (Homework Authoring & Publishing — Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function renderPublish(animate = true) {
  const center = state.publishCenter;
  if (!center) return openPublish();
  const managed = center.managedHomeworks || [];
  const activeGroup = state.publishGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const detail = state.publishDetail && filteredManaged.some((h) => h.id === state.publishDetail.homework?.id)
    ? state.publishDetail
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选管理的作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-pub-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" data-open-import>${icon('upload')}导入 JSON</button>
    ${detail?.homework ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-export-json">${icon('download')}导出 JSON</button>` : ''}
    <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" data-open-create>${icon('plus')}新建作业</button>
  `;
  const stage = mountWorkspaceShell('publish', center.permissions, actionsHtml);

  if (!managed.length || !filteredManaged.length || !detail?.homework) {
    const emptyTitle = activeGroup === 'all' ? '暂无已创建的作业' : `${groupLabel}暂无已创建的作业`;
    const emptyDesc = activeGroup === 'all'
      ? '组长和管理员可按组别新建作业、上传任务书资料、配置截止时间与文件交付项，保存草稿或一键发布给本组成员。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。你可以直接为${groupLabel}新建作业，或切换上方组别查看其他组。`;
    const createBtnLabel = activeGroup === 'all' ? '新建第一份作业' : `新建${groupLabel}作业`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <button type="button" class="hw-btn hw-btn-primary" data-open-create>${icon('plus')}${esc(createBtnLabel)}</button>
          <button type="button" class="hw-btn" data-open-import>${icon('upload')}JSON 导入作业</button>
        </div>
      </div>
    `, animate);
    app.querySelectorAll('[data-open-create]').forEach((b) => {
      b.onclick = () => showCreateHomeworkModal(center, { preferredTrack: activeGroup });
    });
    app.querySelectorAll('[data-open-import]').forEach((b) => { b.onclick = () => showImportHomeworkModal(center); });
    stage.querySelectorAll('[data-pub-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.pubGroup !== activeGroup) void openPublish('', { groupKey: b.dataset.pubGroup, animate: false });
      };
    });
    return;
  }

  const { homework: hw, homeworkAssets = [], questions = [] } = detail;
  const stMeta = HW_STATUS_META[hw.status] || { label: hw.status, tone: 'muted' };
  const dueParts = splitIsoToShanghaiDateTime(hw.dueAt);
  const { tracks: editableTracks, teams: editableTeams } = getManagedTrackOptions(center.tracks || [], center.teams || [], center.permissions);
  const assignableMembers = center.assignableMembers || detail.assignableMembers || state.lobby?.assignableMembers || [];
  const currentTargetMode = hw.targetMode === 'selected'
    ? 'selected'
    : (hw.scope === 'team_only' && hw.teamId ? 'group' : 'all');
  const audienceBadgeHtml = hw.targetMode === 'selected'
    ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">指定 ${hw.targetCount} 位组员</span>`
    : (hw.scope === 'team_only' ? '<span class="hw-badge">本组全员</span>' : '<span class="hw-badge">全队通用</span>');
  const fn = hw.feishuNotify || null;
  let feishuBadgeHtml = '';
  if (hw.status !== 'draft' && fn) {
    if (!fn.configured) {
      feishuBadgeHtml = '<span class="hw-badge">飞书通知未配置（仅站内）</span>';
    } else if (fn.total > 0) {
      const parts = [`已发 ${fn.sent}`];
      if (fn.pending + fn.sending > 0) parts.push(`待发 ${fn.pending + fn.sending}`);
      if (fn.failed > 0) parts.push(`失败 ${fn.failed}`);
      const tone = fn.failed > 0 ? 'red' : (fn.pending + fn.sending > 0 ? 'amber' : 'green');
      feishuBadgeHtml = `<span class="hw-badge tone-${tone}" title="${esc(fn.lastError || '')}">飞书通知：${parts.join(' · ')}</span>`;
    }
  }

  const stageHtml = `
    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要编辑或发布的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const sm = HW_STATUS_META[h.status] || { label: h.status, tone: 'muted' };
        return `
          <button type="button" class="hw-selector-btn" data-switch-pub="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            <span class="hw-badge tone-${sm.tone}">${esc(sm.label)}</span>
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('sliders')}作业配置与发布控制</strong>
          <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
          <span class="hw-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
          ${audienceBadgeHtml}
          <span class="hw-badge">共 ${questions.length} 项 · 满分 ${hw.totalPoints} 分</span>
          ${feishuBadgeHtml}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="hw-btn hw-btn-sm" id="hw-save-meta">保存配置</button>
          ${hw.status === 'draft' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-btn-publish">${icon('play')}发布作业</button>` : ''}
          ${hw.status === 'published' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-blue" id="hw-btn-remind">${icon('bell')}飞书提醒未交</button>` : ''}
          ${fn && fn.failed > 0 ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-btn-feishu-retry">重试飞书通知 (${fn.failed})</button>` : ''}
          ${hw.status === 'published' ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-btn-close">关闭提交</button>` : ''}
          ${hw.status === 'closed' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-btn-reopen">重新开放</button>` : ''}
          <button type="button" class="hw-btn hw-btn-sm" id="hw-btn-dup">复制副本</button>
          <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" id="hw-btn-del">${TRASH_ICON_SVG}删除</button>
        </div>
      </div>
      <form class="hw-panel-body" id="hw-meta-form">
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>作业名称</label>
            <input class="hw-input" name="title" value="${esc(hw.title)}" required maxlength="160">
          </div>
          <div class="hw-field">
            <label>所属组别</label>
            <select class="hw-select" name="track">
              ${editableTracks.map((t) => `<option value="${esc(t.id)}" ${hw.track === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>绑定组织分组</label>
            <select class="hw-select" name="teamId">
              ${center.permissions?.canManageAll ? '<option value="">全队通用（不限定组）</option>' : ''}
              ${editableTeams.map((t) => `<option value="${esc(t.id)}" ${hw.teamId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>发放对象</label>
            <select class="hw-select" name="targetMode">
              <option value="group" ${currentTargetMode === 'group' ? 'selected' : ''}>本组全部成员</option>
              <option value="selected" ${currentTargetMode === 'selected' ? 'selected' : ''}>自定义指定组员</option>
              <option value="all" ${currentTargetMode === 'all' ? 'selected' : ''}>全队所有成员</option>
            </select>
          </div>
          <div class="hw-field">
            <label>截止日期（留空表示不限时）</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(dueParts.date)}">
          </div>
          <div class="hw-field">
            <label>截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="${esc(dueParts.time)}">
          </div>
        </div>
        ${renderTargetPickerBoxHtml()}
        <div class="hw-field">
          <label>作业要求与说明</label>
          <textarea class="hw-textarea" name="description" style="min-height:84px" placeholder="说明本次作业目标、交付规范、验收标准等…">${esc(hw.description)}</textarea>
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center">
          <label class="hw-check"><input type="checkbox" name="allowLate" ${hw.allowLate ? 'checked' : ''}>允许逾期补交（标记为逾期）</label>
          <label class="hw-check"><input type="checkbox" name="allowResubmit" ${hw.allowResubmit ? 'checked' : ''}>允许审批前撤回 / 驳回后修改重交</label>
          <label class="hw-check"><input type="checkbox" name="showScoreAfterGrade" ${hw.showScoreAfterGrade ? 'checked' : ''}>批改完成后向提交者公开分数与评语</label>
        </div>

        <div style="border-top:1px solid var(--hw-line-soft);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <strong class="hw-ref-heading">${icon('file')}<span>作业参考资料附件（任务书 / 模板工程 / 图纸）</span></strong>
            <label class="hw-btn hw-btn-sm">
              ${icon('upload')}上传参考资料
              <input type="file" id="hw-asset-input" hidden>
            </label>
          </div>
          ${homeworkAssets.length ? `
            <div class="hw-file-list">
              ${homeworkAssets.map((a) => `
                <div class="hw-file-row">
                  <span><strong>${esc(a.name)}</strong> <span class="hw-muted">(${formatBytes(a.sizeBytes)})</span></span>
                  <div style="display:flex;gap:6px">
                    <a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>下载</a>
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-hw-asset="${esc(a.id)}">删除</button>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<span class="hw-muted">暂无作业级参考资料，可上传 PDF 任务书、参考模型或示例文件。</span>'}
        </div>
      </form>
    </div>

    <div class="hw-panel">
      <div class="hw-panel-head">
        <div>
          <strong>文件交付项配置（${questions.length} 项 / 共 ${hw.totalPoints} 分）</strong>
          <div class="hw-muted">支持提交图片、视频、SolidWorks / CAD、C / C++、Python、文档与压缩包等各类文件，可拆分为多个独立评分交付项</div>
        </div>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-add-question">${icon('plus')}添加文件交付项</button>
      </div>
      <div class="hw-panel-body">
        ${questions.length ? `
          <div class="hw-q-list">
            ${questions.map((q, idx) => `
              <div class="hw-q-item">
                <div class="hw-q-item-head">
                  <div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                      <span class="hw-badge">#${idx + 1}</span>
                      <span class="hw-badge tone-blue">文件提交</span>
                      <span class="hw-badge tone-purple">${q.points} 分</span>
                      ${q.required ? '<span class="hw-badge">必交</span>' : '<span class="hw-badge">选交</span>'}
                      <span class="hw-badge">最多 ${q.config?.maxFiles || 10} 个文件 · 不限大小</span>
                    </div>
                    <strong>${esc(q.title)}</strong>
                  </div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <button type="button" class="hw-btn hw-btn-sm" data-move-q="${esc(q.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="hw-btn hw-btn-sm" data-move-q="${esc(q.id)}" data-dir="1" ${idx === questions.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="hw-btn hw-btn-sm" data-edit-q="${esc(q.id)}">编辑</button>
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-q="${esc(q.id)}">删除</button>
                  </div>
                </div>
                <div class="hw-muted" style="font-size:12px">允许格式：${esc(formatAllowedFormatsSummary(q.config))}</div>
                ${q.prompt ? `<div class="hw-muted" style="white-space:pre-wrap;max-height:72px;overflow:hidden">${esc(q.prompt)}</div>` : ''}
                ${q.assets?.length ? `<div class="hw-muted" style="font-size:12px">参考附件：${q.assets.map((a) => esc(a.name)).join('、')}</div>` : ''}
              </div>
            `).join('')}
          </div>
        ` : '<p class="hw-muted">尚未配置文件交付项，点击右上角「添加文件交付项」后即可发布。</p>'}
      </div>
    </div>
  `;

  setStageContent(stage, stageHtml, animate);

  app.querySelectorAll('[data-open-create]').forEach((b) => {
    b.onclick = () => showCreateHomeworkModal(center, { preferredTrack: activeGroup });
  });
  app.querySelectorAll('[data-open-import]').forEach((b) => { b.onclick = () => showImportHomeworkModal(center); });
  stage.querySelectorAll('[data-pub-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.pubGroup !== activeGroup) void openPublish('', { groupKey: b.dataset.pubGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-pub]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchPub !== hw.id) void openPublish(b.dataset.switchPub, { animate: false }); };
  });
  const metaForm = stage.querySelector('#hw-meta-form');
  const targetPicker = mountTargetMemberPicker(metaForm, {
    members: assignableMembers,
    teams: editableTeams,
    initialSelectedIds: hw.targetUserIds || [],
  });
  bindTrackTeamSync(metaForm, editableTeams, { syncScope: false, onChange: () => targetPicker.refresh() });

  app.querySelector('#hw-export-json')?.addEventListener('click', async () => {
    try {
      const exported = await api(`/${encodeURIComponent(hw.id)}/export`);
      const text = JSON.stringify(exported, null, 2);
      openModal({
        title: `导出作业 JSON · ${hw.title}`,
        allowBackdropClose: true,
        bodyHtml: `<textarea class="hw-textarea code-font" style="min-height:360px" readonly>${esc(text)}</textarea>`,
        footerHtml: `<button type="button" class="hw-btn hw-btn-primary" id="hw-copy-json">复制 JSON</button>`,
        onMount(root) {
          root.querySelector('#hw-copy-json')?.addEventListener('click', async () => {
            await navigator.clipboard?.writeText(text).catch(() => {});
            toast('已复制作业 JSON');
          });
        },
      });
    } catch (err) { toast(err.message); }
  });

  const collectMeta = () => {
    const form = stage.querySelector('#hw-meta-form');
    if (!form || !form.reportValidity()) return null;
    if (!targetPicker.validate()) return null;
    const fd = new FormData(form);
    const targetVal = targetPicker.getValue();
    return {
      title: String(fd.get('title') || '').trim(),
      track: String(fd.get('track') || 'all'),
      teamId: String(fd.get('teamId') || ''),
      scope: targetVal.scope,
      targetMode: targetVal.targetMode,
      targetUserIds: targetVal.targetUserIds,
      dueDate: String(fd.get('dueDate') || '').trim(),
      dueTime: String(fd.get('dueTime') || '23:59').trim(),
      description: String(fd.get('description') || ''),
      allowLate: form.querySelector('[name="allowLate"]').checked,
      allowResubmit: form.querySelector('[name="allowResubmit"]').checked,
      showScoreAfterGrade: form.querySelector('[name="showScoreAfterGrade"]').checked,
    };
  };

  stage.querySelector('#hw-save-meta')?.addEventListener('click', async (e) => {
    const payload = collectMeta();
    if (!payload) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const saved = await api(`/${encodeURIComponent(hw.id)}`, { method: 'PATCH', data: payload });
      toast(saved.addedNotifyCount > 0 ? `作业配置已保存，已通知新增的 ${saved.addedNotifyCount} 位成员` : '作业配置已保存');
      await openPublish(hw.id);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });

  stage.querySelector('#hw-btn-publish')?.addEventListener('click', async () => {
    const payload = collectMeta();
    if (!payload) return;
    if (!questions.length) { toast('请先添加至少一个文件交付项再发布。'); return; }
    const audienceSummary = targetPicker.describeAudience();
    const notifyLabel = payload.targetMode === 'selected'
      ? `同时向已选 ${payload.targetUserIds.length} 位组员发送「新作业发布」通知（站内 + 飞书）`
      : '同时向接收成员发送「新作业发布」通知（站内 + 飞书）';
    openConfirmModal({
      title: `发布作业「${payload.title}」？`,
      messageHtml: `
        <p style="margin-bottom:8px">接收对象：<strong>${esc(audienceSummary)}</strong></p>
        <p style="margin-bottom:10px" class="hw-muted">发布后仅接收对象可在「作业」大厅看到并提交本次作业。</p>
        <label class="hw-check"><input type="checkbox" id="hw-pub-notify" checked>${esc(notifyLabel)}</label>
      `,
      confirmText: '确认发布',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const notifyMembers = Boolean(modalRoot.querySelector('#hw-pub-notify')?.checked);
        await api(`/${encodeURIComponent(hw.id)}`, { method: 'PATCH', data: payload });
        await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'published', notifyMembers } });
        toast(notifyMembers ? `作业「${payload.title}」已发布，已触发站内与飞书通知！` : `作业「${payload.title}」已发布！`);
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-remind')?.addEventListener('click', () => {
    const missingCnt = Number(hw.stats?.missingCount ?? 0);
    const scopeHint = hw.targetMode === 'selected' ? '指定接收名单中' : '本组';
    openConfirmModal({
      title: `向未提交成员发送飞书提醒？`,
      messageHtml: `<p>将向${scopeHint}尚未提交「<strong>${esc(hw.title)}</strong>」的成员${missingCnt > 0 ? `（当前约 ${missingCnt} 人）` : ''}发送飞书卡片提醒与站内通知，已提交的成员不会被重复打扰。</p>`,
      confirmText: '发送提醒',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const res = await api(`/${encodeURIComponent(hw.id)}/feishu-remind`, { method: 'POST', data: {} });
        if (!res.missingCount) {
          toast('应交成员均已提交，无需发送提醒。');
        } else if (res.feishuNotify?.configured) {
          toast(`已向 ${res.missingCount} 位未提交成员发送站内与飞书提醒！`);
        } else {
          toast(`已向 ${res.missingCount} 位未提交成员发送站内提醒（服务器暂未配置飞书机器人凭据）。`);
        }
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-feishu-retry')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api(`/${encodeURIComponent(hw.id)}/feishu-retry`, { method: 'POST', data: {} });
      toast(`重试完成：已发 ${res.feishuNotify?.sent ?? 0}，失败 ${res.feishuNotify?.failed ?? 0}`);
      await openPublish(hw.id);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });

  stage.querySelector('#hw-btn-close')?.addEventListener('click', () => {
    openConfirmModal({
      title: `关闭作业「${hw.title}」？`,
      messageHtml: '<p>关闭后成员将无法新提交或修改草稿，已提交的作业仍可继续审批、批改与统计。</p>',
      confirmText: '确认关闭',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'closed' } });
        toast('作业已关闭');
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-reopen')?.addEventListener('click', async () => {
    try {
      await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'published', notifyMembers: false } });
      toast('作业已重新开放');
      await openPublish(hw.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelector('#hw-btn-dup')?.addEventListener('click', async () => {
    try {
      const res = await api(`/${encodeURIComponent(hw.id)}/duplicate`, { method: 'POST', data: {} });
      toast(`已复制草稿：${res.homework.title}`);
      await openPublish(res.homework.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelector('#hw-btn-del')?.addEventListener('click', () => {
    confirmDeleteHomework(hw, () => openPublish('', { groupKey: activeGroup }));
  });

  stage.querySelector('#hw-asset-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      await uploadWithProgress(`/api/homework/${encodeURIComponent(hw.id)}/assets`, fd);
      toast(`已上传参考资料 ${file.name}`);
      await openPublish(hw.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelectorAll('[data-del-hw-asset]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`/${encodeURIComponent(hw.id)}/assets/${encodeURIComponent(b.dataset.delHwAsset)}`, { method: 'DELETE' });
        toast('已删除参考资料');
        await openPublish(hw.id);
      } catch (err) { toast(err.message); }
    };
  });

  stage.querySelector('#hw-add-question')?.addEventListener('click', () => showQuestionEditorModal(hw, null));
  stage.querySelectorAll('[data-edit-q]').forEach((b) => {
    const q = questions.find((x) => x.id === b.dataset.editQ);
    b.onclick = () => q && showQuestionEditorModal(hw, q);
  });
  stage.querySelectorAll('[data-del-q]').forEach((b) => {
    const q = questions.find((x) => x.id === b.dataset.delQ);
    b.onclick = () => q && openConfirmModal({
      title: `删除文件交付项「${q.title}」？`,
      messageHtml: '<p>删除后该交付项及对应参考附件将移除，并同步清理未完成的批改项。</p>',
      confirmText: '确认删除',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
        toast('交付项已删除');
        await openPublish(hw.id);
      },
    });
  });
  stage.querySelectorAll('[data-move-q]').forEach((b) => {
    b.onclick = async () => {
      const qid = b.dataset.moveQ;
      const dir = Number(b.dataset.dir);
      const ids = questions.map((q) => q.id);
      const idx = ids.indexOf(qid);
      const next = idx + dir;
      if (next < 0 || next >= ids.length) return;
      [ids[idx], ids[next]] = [ids[next], ids[idx]];
      await api(`/${encodeURIComponent(hw.id)}/questions/reorder`, { method: 'POST', data: { questionIds: ids } });
      await openPublish(hw.id);
    };
  });
}

function confirmDeleteHomework(hw, onDeleted) {
  openConfirmModal({
    title: `删除作业「${hw.title}」？`,
    messageHtml: '<p>删除后将清除该作业的全部交付项、提交记录、附件以及关联的批改任务单，且不可恢复。</p>',
    confirmText: '确认删除',
    confirmClass: 'hw-btn-danger',
    async onConfirm() {
      await api(`/${encodeURIComponent(hw.id)}`, { method: 'DELETE' });
      toast(`已删除作业「${hw.title}」`);
      await onDeleted?.();
    },
  });
}

function showCreateHomeworkModal(ctx, { preferredTrack = '' } = {}) {
  const { tracks, teams } = getManagedTrackOptions(ctx.tracks || [], ctx.teams || [], ctx.permissions || {});
  const presets = ctx.filePresets || state.publishCenter?.filePresets || state.lobby?.filePresets || {};
  const assignableMembers = ctx.assignableMembers || state.publishCenter?.assignableMembers || state.lobby?.assignableMembers || [];
  const presetEntries = Object.entries(presets);
  const concreteTracks = tracks.filter((t) => t.id !== 'all');
  const requestedTrack = preferredTrack && preferredTrack !== 'all' && tracks.some((t) => t.id === preferredTrack)
    ? preferredTrack
    : '';
  const defaultTrack = requestedTrack || concreteTracks[0]?.id || tracks[0]?.id || 'embedded';
  const defaultTeam = defaultTrack === 'all'
    ? ''
    : (findTeamIdForTrack(defaultTrack, teams) || teams[0]?.id || '');
  const defaultTargetMode = defaultTeam ? 'group' : 'all';
  const defaultDue = defaultDueDateYmd(7);

  openModal({
    title: '新建 / 发布作业',
    bodyHtml: `
      <form id="hw-create-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-field">
          <label>作业名称</label>
          <input class="hw-input" name="title" required maxlength="160" placeholder="例如：第 1 周结构建模 / 电控源码与实测视频作业">
        </div>
        <div class="hw-form-grid">
          <div class="hw-field">
            <label>所属组别</label>
            <select class="hw-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}" ${t.id === defaultTrack ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>绑定组织分组</label>
            <select class="hw-select" name="teamId">
              ${ctx.permissions?.canManageAll ? '<option value="">全队通用（不限定组）</option>' : ''}
              ${teams.map((t) => `<option value="${esc(t.id)}" ${t.id === defaultTeam ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>发放对象</label>
            <select class="hw-select" name="targetMode">
              <option value="group" ${defaultTargetMode === 'group' ? 'selected' : ''}>本组全部成员</option>
              <option value="selected">自定义指定组员</option>
              <option value="all" ${defaultTargetMode === 'all' ? 'selected' : ''}>全队所有成员</option>
            </select>
          </div>
          <div class="hw-field">
            <label>允许提交文件格式</label>
            <select class="hw-select" name="filePreset">
              ${presetEntries.length
                ? presetEntries.map(([k, p]) => `<option value="${esc(k)}" ${k === 'all' ? 'selected' : ''}>${esc(p.label)}</option>`).join('')
                : '<option value="all" selected>全部常用文件（图片 / 视频 / SW / C / Python / 硬件 / 文档 / 压缩包）</option><option value="any">不限文件格式</option>'}
            </select>
          </div>
          <div class="hw-field">
            <label>截止日期（选填）</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(defaultDue)}">
          </div>
          <div class="hw-field">
            <label>截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="23:59">
          </div>
        </div>
        ${renderTargetPickerBoxHtml()}
        <div class="hw-field">
          <label>作业要求与说明</label>
          <textarea class="hw-textarea" name="description" placeholder="说明本次作业目标、需提交的文件（如图片、演示视频、SolidWorks 模型、.c / .py 源码等）与验收标准…"></textarea>
        </div>
        <div style="display:flex;gap:16px;flex-wrap:wrap">
          <label class="hw-check"><input type="checkbox" name="allowLate" checked>允许逾期补交</label>
          <label class="hw-check"><input type="checkbox" name="publishNow">创建后立即发布并通知接收成员（站内 + 飞书）</label>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-create-submit">创建作业</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      const createForm = root.querySelector('#hw-create-form');
      const targetPicker = mountTargetMemberPicker(createForm, {
        members: assignableMembers,
        teams,
        initialSelectedIds: [],
      });
      bindTrackTeamSync(createForm, teams, { syncScope: true, onChange: () => targetPicker.refresh() });
      root.querySelector('#hw-create-submit')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-create-form');
        if (!form.reportValidity()) return;
        if (!targetPicker.validate()) return;
        const fd = new FormData(form);
        const targetVal = targetPicker.getValue();
        const publishNow = form.querySelector('[name="publishNow"]').checked;
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api('', {
            method: 'POST',
            data: {
              title: String(fd.get('title') || '').trim(),
              track: String(fd.get('track') || 'all'),
              teamId: String(fd.get('teamId') || ''),
              scope: targetVal.scope,
              targetMode: targetVal.targetMode,
              targetUserIds: targetVal.targetUserIds,
              filePreset: String(fd.get('filePreset') || 'all'),
              dueDate: String(fd.get('dueDate') || '').trim(),
              dueTime: String(fd.get('dueTime') || '23:59').trim(),
              description: String(fd.get('description') || ''),
              allowLate: form.querySelector('[name="allowLate"]').checked,
              status: publishNow ? 'published' : 'draft',
              notifyMembers: publishNow,
            },
          });
          closeModal();
          toast(publishNow ? `作业「${res.homework.title}」已发布！` : `已创建草稿「${res.homework.title}」`);
          await openPublish(res.homework.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function showImportHomeworkModal(ctx) {
  const sampleJson = JSON.stringify({
    title: '电控组第 1 周基础训练作业',
    description: '请提交工程源码文件与实测演示视频/截图。',
    track: 'embedded',
    scope: 'team_only',
    allowLate: true,
    questions: [
      {
        type: 'file_upload',
        title: 'C / Python 源码与工程文件',
        prompt: '请上传 .c / .h / .py 源码文件或完整工程压缩包。',
        points: 60,
        config: { preset: 'all', maxFiles: 10, gradingRubric: '代码结构规范 30 分，功能完整 30 分。' },
      },
      {
        type: 'file_upload',
        title: '实测图片与演示视频',
        prompt: '请上传示波器截图与实物运行演示视频（MP4/MOV）。',
        points: 40,
        config: { preset: 'media', maxFiles: 5, gradingRubric: '实测现象清晰、验收通过 40 分。' },
      },
    ],
  }, null, 2);

  openModal({
    title: 'JSON 导入作业',
    wide: true,
    bodyHtml: `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="hw-muted">粘贴完整作业 JSON，导入后默认保存为草稿，可在「发布」页继续调整并发布。</span>
        <button type="button" class="hw-btn hw-btn-sm" id="hw-fill-sample">填入示例模板</button>
      </div>
      <textarea class="hw-textarea code-font" id="hw-import-json" style="min-height:320px" placeholder="粘贴作业 JSON…"></textarea>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-import-ok">确认导入</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#hw-fill-sample')?.addEventListener('click', () => {
        root.querySelector('#hw-import-json').value = sampleJson;
      });
      root.querySelector('#hw-import-ok')?.addEventListener('click', async (e) => {
        const raw = root.querySelector('#hw-import-json').value.trim();
        let parsed;
        try { parsed = JSON.parse(raw); } catch { toast('JSON 格式无效，请检查语法。'); return; }
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api('/import', { method: 'POST', data: parsed });
          closeModal();
          toast(`已导入作业：${res.homework.title}`);
          await openPublish(res.homework.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function showQuestionEditorModal(hw, existingQ) {
  const presets = state.publishCenter?.filePresets || state.lobby?.filePresets || {};
  const cfg = existingQ?.config || {};
  const presetKey = presets[cfg.preset] ? cfg.preset : 'all';
  const presetExts = Array.isArray(presets[presetKey]?.extensions) ? presets[presetKey].extensions : [];
  const cfgExts = Array.isArray(cfg.allowedExtensions) ? cfg.allowedExtensions : [];
  const isCustomExts = existingQ
    && cfgExts.length > 0
    && (cfgExts.length !== presetExts.length || cfgExts.some((e, i) => e !== presetExts[i]));

  openModal({
    title: existingQ ? `编辑文件交付项 · ${existingQ.title}` : '添加文件交付项',
    wide: true,
    bodyHtml: `
      <form id="hw-q-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>交付项名称</label>
            <input class="hw-input" name="title" required maxlength="200" value="${esc(existingQ?.title || '')}" placeholder="例如：SolidWorks 装配体模型 / C 与 Python 源码 / 演示视频与截图">
          </div>
          <div class="hw-field">
            <label>分值</label>
            <input class="hw-input" type="number" name="points" min="0" max="1000" step="0.5" value="${existingQ?.points ?? 100}">
          </div>
        </div>
        <div class="hw-field">
          <label>提交要求与详细说明</label>
          <textarea class="hw-textarea" name="prompt" style="min-height:88px" placeholder="说明需提交哪些文件（如图片、视频、SW 工程图、.c / .py 源码等）、命名规范及验收要点…">${esc(existingQ?.prompt || '')}</textarea>
        </div>
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>允许文件格式预设</label>
            <select class="hw-select" name="preset">
              ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}" ${presetKey === k ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field"><label>最多文件数</label><input class="hw-input" type="number" name="maxFiles" min="1" max="20" value="${cfg.maxFiles || 10}"></div>
        </div>
        <div class="hw-field">
          <label>自定义允许扩展名（选填，留空则自动使用上方预设；空格或逗号分隔，如 .png .mp4 .sldprt .sldasm .c .h .py）</label>
          <input class="hw-input" name="allowedExtensions" value="${esc(isCustomExts ? cfgExts.join(' ') : '')}" placeholder="留空使用所选预设">
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap">
          <label class="hw-check"><input type="checkbox" name="required" ${existingQ?.required !== false ? 'checked' : ''}>必交项</label>
          <label class="hw-check"><input type="checkbox" name="requireNote" ${cfg.requireNote ? 'checked' : ''}>要求填写提交说明 / 备注</label>
        </div>
        <div class="hw-field">
          <label>评分标准（供批改人参考）</label>
          <textarea class="hw-textarea" name="gradingRubric" style="min-height:64px">${esc(cfg.gradingRubric || '')}</textarea>
        </div>
        ${existingQ ? `
          <div style="border-top:1px solid var(--hw-line-soft);padding-top:10px;display:flex;flex-direction:column;gap:6px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:12.5px">本交付项参考附件</strong>
              <label class="hw-btn hw-btn-sm">${icon('upload')}上传附件<input type="file" id="hw-q-asset-input" hidden></label>
            </div>
            <div id="hw-q-asset-list">
              ${(existingQ.assets || []).length ? existingQ.assets.map((a) => `
                <div class="hw-file-row"><span>${esc(a.name)} (${formatBytes(a.sizeBytes)})</span><button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-q-asset="${esc(a.id)}">删除</button></div>
              `).join('') : '<span class="hw-muted">暂无附件</span>'}
            </div>
          </div>
        ` : ''}
      </form>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-q-save">保存交付项</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      if (existingQ) {
        root.querySelector('#hw-q-asset-input')?.addEventListener('change', async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const fd = new FormData();
          fd.append('file', file);
          try {
            await uploadWithProgress(`/api/homework/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}/assets`, fd);
            toast(`已上传附件 ${file.name}`);
            closeModal();
            await openPublish(hw.id);
          } catch (err) { toast(err.message); }
        });
        root.querySelectorAll('[data-del-q-asset]').forEach((b) => {
          b.onclick = async () => {
            await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}/assets/${encodeURIComponent(b.dataset.delQAsset)}`, { method: 'DELETE' });
            toast('已删除参考附件');
            closeModal();
            await openPublish(hw.id);
          };
        });
      }
      root.querySelector('#hw-q-save')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-q-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        const customExtStr = String(fd.get('allowedExtensions') || '').trim();
        const config = {
          preset: String(fd.get('preset') || 'all'),
          allowedExtensions: customExtStr || undefined,
          maxFiles: Number(fd.get('maxFiles') || 10),
          requireNote: Boolean(form.querySelector('[name="requireNote"]')?.checked),
          gradingRubric: String(fd.get('gradingRubric') || ''),
        };

        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const payload = {
            type: 'file_upload',
            title: String(fd.get('title') || '').trim(),
            prompt: String(fd.get('prompt') || ''),
            points: Number(fd.get('points') || 0),
            required: Boolean(form.querySelector('[name="required"]')?.checked),
            config,
          };
          if (existingQ) {
            await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}`, { method: 'PATCH', data: payload });
            toast('交付项已更新');
          } else {
            await api(`/${encodeURIComponent(hw.id)}/questions`, { method: 'POST', data: payload });
            toast('已添加文件交付项');
          }
          closeModal();
          await openPublish(hw.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// View 3: 审批 (Submission Approval — Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function renderApproval(animate = true) {
  const center = state.approvalCenter;
  if (!center) return openApproval();
  const managed = center.managedHomeworks || [];
  const activeGroup = state.approvalGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const data = state.approvalData && filteredManaged.some((h) => h.id === state.approvalData.homework?.id)
    ? state.approvalData
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选审批作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-app-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredManaged.length || !data) {
    const stage = mountWorkspaceShell('approval', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-approval-refresh">${icon('sync')}刷新</button>`);
    const emptyTitle = activeGroup === 'all' ? '暂无可审批的已发布作业' : `${groupLabel}暂无可审批的已发布作业`;
    const emptyDesc = activeGroup === 'all'
      ? '请先在「发布」页创建并发布作业，成员提交后将在此处进入审批流程。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。可前往「发布」为${groupLabel}发布作业，或切换上方组别查看其他组。`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-goto-publish">前往发布作业</button>
      </div>
    `, animate);
    app.querySelector('#hw-approval-refresh')?.addEventListener('click', () => openApproval('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-goto-publish')?.addEventListener('click', () => openPublish('', { groupKey: activeGroup }));
    stage.querySelectorAll('[data-app-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.appGroup !== activeGroup) void openApproval('', { groupKey: b.dataset.appGroup, animate: false });
      };
    });
    return;
  }

  const { homework: hw, submissions = [] } = data;
  const submitted = submissions.filter((s) => s.status === 'submitted');
  const pendingSubs = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none');
  const approvedCount = submitted.filter((s) => s.reviewStatus === 'approved').length;
  const rejectedCount = submitted.filter((s) => s.reviewStatus === 'rejected').length;
  const lateCount = submitted.filter((s) => s.isLate).length;

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-approval-refresh">${icon('sync')}刷新</button>
    ${pendingSubs.length > 0 ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-approve-all">${icon('check')}一键审批全部待审 (${pendingSubs.length})</button>` : ''}
  `;
  const stage = mountWorkspaceShell('approval', center.permissions, actionsHtml);

  const stageHtml = `
    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要审批的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const pend = Number(h.stats?.pendingApproval || 0);
        return `
          <button type="button" class="hw-selector-btn" data-switch-app="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            ${pend > 0 ? `<span class="hw-badge tone-amber">待审 ${pend}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-blue"><span class="hw-muted">已提交人数</span><strong>${submitted.length}</strong></div>
      <div class="hw-kpi tone-amber"><span class="hw-muted">待组长审批</span><strong>${pendingSubs.length}</strong></div>
      <div class="hw-kpi tone-green"><span class="hw-muted">已审批通过</span><strong>${approvedCount}</strong></div>
      <div class="hw-kpi tone-red"><span class="hw-muted">已驳回待重交</span><strong>${rejectedCount}</strong></div>
      <div class="hw-kpi"><span class="hw-muted">逾期补交</span><strong>${lateCount}</strong></div>
    </div>

    ${approvedCount > 0 ? `
      <div class="hw-banner tone-green">
        <span><strong>审批进度：</strong>本作业已有 <strong>${approvedCount}</strong> 份提交审批通过${pendingSubs.length ? `（另有 ${pendingSubs.length} 份待审）` : ''}，可前往「批改」下发作业批改任务给组员。</span>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-goto-grading">${icon('tasklist')}前往批改派发任务 →</button>
      </div>
    ` : `
      <div class="hw-banner tone-blue">
        <span><strong>审批说明：</strong>成员提交作业后自动进入待审批状态。组长核验提交完整性无误后点击「审批通过」，即可进入「批改」下发批改任务；若附件缺失或格式不符可「驳回重做」。</span>
      </div>
    `}

    <div class="hw-table-wrap">
      <table class="hw-table">
        <thead>
          <tr>
            <th>提交成员</th>
            <th>提交时间与时效</th>
            <th>提交文件</th>
            <th>审批状态</th>
            <th>审批操作</th>
          </tr>
        </thead>
        <tbody>
          ${submitted.length ? submitted.map((s) => {
            const revMeta = REVIEW_STATUS_META[s.reviewStatus] || REVIEW_STATUS_META.pending_approval;
            return `
              <tr>
                <td>
                  <strong>${esc(s.student.name)}</strong>
                  <div class="hw-muted" style="font-size:12px">@${esc(s.student.username)}${s.revision > 1 ? ` · 第 ${s.revision} 次重交` : ''}</div>
                </td>
                <td>
                  <div>${formatDateTime(s.submittedAt)}</div>
                  <div style="margin-top:3px">${s.isLate ? '<span class="hw-badge tone-amber">逾期补交</span>' : '<span class="hw-badge tone-green">按时提交</span>'}</div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                    <span class="hw-badge tone-blue">${s.fileCount} 个文件</span>
                  </div>
                </td>
                <td>
                  <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
                    <span class="hw-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
                    ${s.reviewApproverName ? `<span class="hw-muted" style="font-size:11.5px">${esc(s.reviewApproverName)}${s.reviewNote ? `：${esc(s.reviewNote)}` : ''}</span>` : ''}
                  </div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    ${s.reviewStatus !== 'approved' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" data-approve-sub="${esc(s.id)}" data-stu="${esc(s.student.name)}">审批通过</button>` : ''}
                    ${s.reviewStatus !== 'rejected' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-reject-sub="${esc(s.id)}" data-stu="${esc(s.student.name)}">驳回重做</button>` : ''}
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-inspect-sub="${esc(s.id)}">查看详情</button>
                    <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
                  </div>
                </td>
              </tr>
            `;
          }).join('') : '<tr><td colspan="5" style="text-align:center;padding:34px" class="hw-muted">暂无已提交的作业。</td></tr>'}
        </tbody>
      </table>
    </div>
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelector('#hw-approval-refresh')?.addEventListener('click', () => openApproval(hw.id));
  stage.querySelector('#hw-goto-grading')?.addEventListener('click', () => openGrading(hw.id));
  stage.querySelectorAll('[data-app-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.appGroup !== activeGroup) void openApproval('', { groupKey: b.dataset.appGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-app]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchApp !== hw.id) void openApproval(b.dataset.switchApp, { animate: false }); };
  });

  app.querySelector('#hw-approve-all')?.addEventListener('click', () => {
    openConfirmModal({
      title: `一键审批全部 ${pendingSubs.length} 份待审作业？`,
      messageHtml: `
        <p style="margin-bottom:8px">审批通过后即可在「批改」页下发批改任务给组员。</p>
        <div class="hw-field"><label>审批备注（选填）</label><input class="hw-input" id="hw-batch-note" placeholder="例如：提交材料完整，准予批改"></div>
      `,
      confirmText: '全部审批通过',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const note = modalRoot.querySelector('#hw-batch-note')?.value || '';
        const res = await api(`/${encodeURIComponent(hw.id)}/submissions/approve-batch`, {
          method: 'POST',
          data: { submissionIds: pendingSubs.map((s) => s.id), note },
        });
        toast(`已批量审批通过 ${res.approvedCount} 份作业`);
        await openApproval(hw.id);
      },
    });
  });

  stage.querySelectorAll('[data-approve-sub]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(b.dataset.approveSub)}/approve`, {
          method: 'POST',
          data: { decision: 'approved' },
        });
        toast(`已审批通过「${b.dataset.stu}」的作业`);
        await openApproval(hw.id);
      } catch (err) {
        toast(err.message);
        b.disabled = false;
      }
    };
  });

  stage.querySelectorAll('[data-reject-sub]').forEach((b) => {
    b.onclick = () => openConfirmModal({
      title: `驳回「${b.dataset.stu}」的作业？`,
      messageHtml: `
        <p style="margin-bottom:8px">驳回后将发送通知提醒该成员修改重交，并自动移除未完成的批改任务项。</p>
        <div class="hw-field"><label>驳回原因（建议填写，方便成员修改）</label><input class="hw-input" id="hw-reject-note" placeholder="例如：缺少工程截图或原理图文件，请补充后重交"></div>
      `,
      confirmText: '确认驳回',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        const note = modalRoot.querySelector('#hw-reject-note')?.value || '';
        await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(b.dataset.rejectSub)}/approve`, {
          method: 'POST',
          data: { decision: 'rejected', note },
        });
        toast(`已驳回「${b.dataset.stu}」的作业`);
        await openApproval(hw.id);
      },
    });
  });

  stage.querySelectorAll('[data-inspect-sub]').forEach((b) => {
    b.onclick = () => openGrade(hw.id, b.dataset.inspectSub, 'approval');
  });
}

// ---------------------------------------------------------------------------
// View 4: 批改 (Grading Center — Managers dispatch & grade; Graders see own tasks)
// ---------------------------------------------------------------------------
function renderMyGradingTasksSection(tasks, title = '分配给我的作业批改任务') {
  if (!tasks?.length) return '';
  return `
    <section class="hw-panel">
      <div class="hw-panel-head">
        <strong>${icon('tasklist')}${esc(title)}（${tasks.length}）</strong>
        <a class="hw-btn hw-btn-sm" href="/tasks/">前往任务中心查看</a>
      </div>
      <div class="hw-panel-body">
        <div class="hw-grid">
          ${tasks.map((t) => {
            const pct = t.totalCount > 0 ? Math.round((t.completedCount / t.totalCount) * 100) : 0;
            const mMeta = GRADING_MODE_META[t.mode] || { label: t.modeLabel, tone: 'muted' };
            return `
              <article class="hw-card">
                <div class="hw-card-head">
                  <div>
                    <div class="hw-card-title">${esc(t.title)}</div>
                    <div class="hw-muted">作业：${esc(t.homeworkTitle)} · 派发人：${esc(t.assignedByName)}</div>
                  </div>
                  <span class="hw-badge tone-${t.status === 'completed' ? 'green' : 'amber'}">${t.status === 'completed' ? '已完成' : '待批改'}</span>
                </div>
                <div class="hw-card-meta">
                  ${t.trackLabel ? `<span class="hw-badge tone-purple">${esc(t.trackLabel)}</span>` : ''}
                  <span class="hw-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                  <span class="hw-badge">${t.submissionCount} 份 · ${t.questionCount} 个交付项 · ${t.totalCount} 项</span>
                  ${t.dueDate ? `<span class="hw-badge">DDL ${esc(t.dueDate)} ${esc(t.dueTime)}</span>` : ''}
                </div>
                ${t.note ? `<div class="hw-muted">组长备注：${esc(t.note)}</div>` : ''}
                <div>
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                    <span>批改进度</span>
                    <strong>${t.completedCount} / ${t.totalCount} (${pct}%)</strong>
                  </div>
                  <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
                </div>
                <div class="hw-card-actions">
                  <button type="button" class="hw-btn hw-btn-primary" data-open-gtask="${esc(t.id)}">${t.status === 'completed' ? '查看 / 复核评分' : '进入批改工作台'}</button>
                  ${t.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(t.taskUrl)}">任务 #${t.taskNumber}</a>` : ''}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      </div>
    </section>
  `;
}

function renderGrading(animate = true) {
  const center = state.gradingCenter;
  if (!center) return openGrading();
  const myTasks = center.myGradingTasks || [];

  // Grader-only view for regular members unlocked by leader dispatch
  if (center.roleMode !== 'manager') {
    const openCount = myTasks.filter((t) => t.status === 'open').length;
    const perms = {
      canAccessPublish: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessStats: false,
      gradingPendingCount: openCount,
    };
    const stage = mountWorkspaceShell('grading', perms, `<button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>`);
    setStageContent(stage, myTasks.length
      ? renderMyGradingTasksSection(myTasks)
      : '<div class="hw-empty"><p>当前暂无待处理的作业批改任务。</p></div>', animate);
    app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => openGrading());
    stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => openGradingTask(b.dataset.openGtask); });
    return;
  }

  const managed = center.managedHomeworks || [];
  const activeGroup = state.gradingGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const data = state.gradingData && filteredManaged.some((h) => h.id === state.gradingData.homework?.id)
    ? state.gradingData
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选批改作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-gr-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredManaged.length || !data) {
    const stage = mountWorkspaceShell('grading', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>`);
    const emptyTitle = activeGroup === 'all' ? '暂无可管理的作业批改记录' : `${groupLabel}暂无可管理的作业批改记录`;
    const emptyDesc = activeGroup === 'all'
      ? '发布作业并在「审批」通过成员提交后，可在此灵活下发批改任务给本组成员。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。可前往「发布」为${groupLabel}发布作业，或切换上方组别查看其他组。`;
    setStageContent(stage, `
      ${renderMyGradingTasksSection(myTasks)}
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-goto-publish">前往发布作业</button>
      </div>
    `, animate);
    app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => openGrading('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-goto-publish')?.addEventListener('click', () => openPublish('', { groupKey: activeGroup }));
    stage.querySelectorAll('[data-gr-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.grGroup !== activeGroup) void openGrading('', { groupKey: b.dataset.grGroup, animate: false });
      };
    });
    stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => openGradingTask(b.dataset.openGtask); });
    return;
  }

  const { homework: hw, submissionsData, assignmentsData } = data;
  const submitted = (submissionsData.submissions || []).filter((s) => s.status === 'submitted');
  const pendingApprovalCount = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none').length;
  const approvedSubs = submitted.filter((s) => s.reviewStatus === 'approved');
  const gradedCount = approvedSubs.filter((s) => s.gradingStatus === 'graded').length;
  const assignments = assignmentsData?.assignments || [];
  const totalAssignedItems = assignments.reduce((acc, a) => acc + Number(a.totalCount || 0), 0);
  const completedAssignedItems = assignments.reduce((acc, a) => acc + Number(a.completedCount || 0), 0);

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>
    <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-dispatch-btn">${icon('people')}下发批改任务${approvedSubs.length ? ` (${approvedSubs.length} 份已审)` : ''}</button>
  `;
  const stage = mountWorkspaceShell('grading', center.permissions, actionsHtml);

  const stageHtml = `
    ${renderMyGradingTasksSection(myTasks)}

    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要管理批改的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const ungraded = Number(h.stats?.ungradedApproved || 0);
        return `
          <button type="button" class="hw-selector-btn" data-switch-gr="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            ${ungraded > 0 ? `<span class="hw-badge tone-blue">待批 ${ungraded}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-green"><span class="hw-muted">已审批可批改</span><strong>${approvedSubs.length}</strong></div>
      <div class="hw-kpi tone-purple"><span class="hw-muted">已下发批改任务</span><strong>${assignments.length}</strong></div>
      <div class="hw-kpi tone-blue"><span class="hw-muted">任务批改项进度</span><strong>${completedAssignedItems} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${totalAssignedItems}</span></strong></div>
      <button type="button" class="hw-kpi tone-green is-clickable" id="hw-kpi-stats">
        <span class="hw-muted">已完成批改（查看统计 →）</span>
        <strong>${gradedCount} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${approvedSubs.length}</span></strong>
      </button>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="hw-kpi tone-amber is-clickable" id="hw-kpi-approval">
          <span class="hw-muted">待审批（需先审批 →）</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="hw-kpi"><span class="hw-muted">待批改份数</span><strong>${approvedSubs.length - gradedCount}</strong></div>`}
    </div>

    ${approvedSubs.length === 0 ? `
      <div class="hw-banner tone-amber">
        <span><strong>当前暂无已审批作业：</strong>请先在「审批」页通过成员提交${pendingApprovalCount ? `（当前有 ${pendingApprovalCount} 份待审）` : ''}，随后即可在此下发作业批改任务。</span>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-jump-approval">${icon('shield-check')}前往审批 →</button>
      </div>
    ` : ''}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}已下发的作业批改任务（${assignments.length}）</strong>
          <span class="hw-muted">支持按份 / 按提交项 / 混合精确指定，派发后自动同步至组员「任务」与「通知」</span>
        </div>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-dispatch-btn-2">${icon('plus')}下发批改任务</button>
      </div>
      <div class="hw-panel-body">
        ${assignments.length ? `
          <div class="hw-table-wrap">
            <table class="hw-table">
              <thead>
                <tr>
                  <th>批改任务</th>
                  <th>批改人</th>
                  <th>分配方式与范围</th>
                  <th>进度 / DDL</th>
                  <th>关联任务</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${assignments.map((asgn) => {
                  const mMeta = GRADING_MODE_META[asgn.mode] || { label: asgn.modeLabel, tone: 'muted' };
                  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;
                  const stuSummary = asgn.studentNames.slice(0, 4).join('、') + (asgn.studentNames.length > 4 ? ` 等${asgn.studentNames.length}人` : '');
                  const qSummary = asgn.questionTitles.slice(0, 3).join('、') + (asgn.questionTitles.length > 3 ? ` 等${asgn.questionTitles.length}项` : '');
                  return `
                    <tr>
                      <td><strong>${esc(asgn.title)}</strong>${asgn.note ? `<div class="hw-muted" style="font-size:12px">备注：${esc(asgn.note)}</div>` : ''}</td>
                      <td><strong>${esc(asgn.assigneeName)}</strong><div class="hw-muted" style="font-size:11.5px">派发人：${esc(asgn.assignedByName)}</div></td>
                      <td>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:3px">
                          <span class="hw-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                          <span class="hw-badge">${asgn.submissionCount} 份 · ${asgn.questionCount} 个交付项 · ${asgn.totalCount} 项</span>
                        </div>
                        <div class="hw-muted" style="font-size:12px">成员：${esc(stuSummary)}</div>
                        <div class="hw-muted" style="font-size:12px">交付项：${esc(qSummary)}</div>
                      </td>
                      <td style="min-width:140px">
                        <div style="font-size:12px;margin-bottom:4px"><strong>${asgn.completedCount} / ${asgn.totalCount}</strong> (${pct}%)</div>
                        <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
                        ${asgn.dueDate ? `<div class="hw-muted" style="font-size:11px;margin-top:4px">DDL：${esc(asgn.dueDate)} ${esc(asgn.dueTime || '')}</div>` : ''}
                      </td>
                      <td>${asgn.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(asgn.taskUrl)}">任务 #${asgn.taskNumber}</a>` : '<span class="hw-muted">—</span>'}</td>
                      <td><span class="hw-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '批改中'}</span></td>
                      <td>
                        <div style="display:flex;gap:6px;flex-wrap:wrap">
                          <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-open-gtask="${esc(asgn.id)}">查看工作台</button>
                          <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-cancel-assign="${esc(asgn.id)}" data-assign-title="${esc(asgn.title)}">撤回</button>
                        </div>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : '<p class="hw-muted">尚未下发作业批改任务。点击「下发批改任务」即可指派本组成员按份、按交付项或混合批改。</p>'}
      </div>
    </section>

    ${approvedSubs.length ? `
      <section class="hw-panel">
        <div class="hw-panel-head">
          <strong>已审批提交列表（组长可直接批改或复核）</strong>
          <span class="hw-muted">满分 ${hw.totalPoints} 分</span>
        </div>
        <div class="hw-panel-body" style="padding:0">
          <div class="hw-table-wrap" style="border:0;border-radius:0">
            <table class="hw-table">
              <thead><tr><th>成员</th><th>提交时间</th><th>文件数</th><th>总分</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                ${approvedSubs.map((s) => `
                  <tr>
                    <td><strong>${esc(s.student.name)}</strong> <span class="hw-muted">@${esc(s.student.username)}</span></td>
                    <td>${formatDateTime(s.submittedAt)} ${s.isLate ? '<span class="hw-badge tone-amber">逾期</span>' : ''}</td>
                    <td><span class="hw-badge tone-blue">${s.fileCount} 个文件</span></td>
                    <td><strong>${s.totalScore}</strong> / ${hw.totalPoints}</td>
                    <td><span class="hw-badge tone-${s.gradingStatus === 'graded' ? 'green' : 'amber'}">${s.gradingStatus === 'graded' ? '已批改' : '待批改'}</span></td>
                    <td>
                      <div style="display:flex;gap:6px">
                        <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-direct-grade="${esc(s.id)}">直接批改</button>
                        <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
                      </div>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    ` : ''}
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => openGrading(hw.id));
  const openDispatch = () => showDispatchGradingModal(hw, assignmentsData);
  app.querySelector('#hw-dispatch-btn')?.addEventListener('click', openDispatch);
  stage.querySelector('#hw-dispatch-btn-2')?.addEventListener('click', openDispatch);
  stage.querySelector('#hw-kpi-stats')?.addEventListener('click', () => openStats(hw.id));
  stage.querySelector('#hw-kpi-approval')?.addEventListener('click', () => openApproval(hw.id));
  stage.querySelector('#hw-jump-approval')?.addEventListener('click', () => openApproval(hw.id));
  stage.querySelectorAll('[data-gr-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.grGroup !== activeGroup) void openGrading('', { groupKey: b.dataset.grGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-gr]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchGr !== hw.id) void openGrading(b.dataset.switchGr, { animate: false }); };
  });
  stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => openGradingTask(b.dataset.openGtask); });
  stage.querySelectorAll('[data-direct-grade]').forEach((b) => { b.onclick = () => openGrade(hw.id, b.dataset.directGrade, 'grading'); });
  stage.querySelectorAll('[data-cancel-assign]').forEach((b) => {
    b.onclick = () => openConfirmModal({
      title: '撤回作业批改任务？',
      messageHtml: `<p>确认撤回「<strong>${esc(b.dataset.assignTitle)}</strong>」？关联的「任务」单将同步移除并通知对应成员（已保存的得分保留）。</p>`,
      confirmText: '确认撤回',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/grading-assignments/${encodeURIComponent(b.dataset.cancelAssign)}`, { method: 'DELETE' });
        toast('已撤回作业批改任务');
        await openGrading(hw.id);
      },
    });
  });
}

function showDispatchGradingModal(hw, data) {
  const approvedSubs = data?.approvedSubmissions || [];
  const questions = data?.questions || [];
  const graders = data?.eligibleGraders || [];
  const pairAssignees = data?.pairAssignees || {};

  if (!approvedSubs.length) {
    toast('当前暂无已审批通过的作业，请先在「审批」页审批通过后再下发批改任务。');
    return;
  }
  if (!graders.length) {
    toast('当前没有可指派的本组成员。');
    return;
  }

  let mode = 'by_submission';
  const selectedQIds = new Set(questions.filter((q) => q.isManualDefault).map((q) => q.id));
  if (!selectedQIds.size && questions[0]) selectedQIds.add(questions[0].id);
  const selectedSubIds = new Set(approvedSubs.map((s) => s.id));
  const selectedPairs = new Set();

  openModal({
    title: `下发作业批改任务 · ${hw.title}`,
    wide: true,
    bodyHtml: `
      <form id="hw-dispatch-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-form-grid">
          <div class="hw-field">
            <label>指派批改人（本组成员）</label>
            <select class="hw-select" name="assigneeId" id="hw-disp-assignee">
              ${graders.map((g) => `<option value="${g.id}">${esc(g.name)} (@${esc(g.username)})${g.isLeader ? ' · 组长' : ''}${g.groupNames?.length ? ` · ${esc(g.groupNames.join('/'))}` : ''}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>分配方式</label>
            <select class="hw-select" name="mode" id="hw-disp-mode">
              <option value="by_submission" selected>按份分配（指定某成员改指定几份作业）</option>
              <option value="by_question">按提交项分配（指定某成员改指定几个交付项）</option>
              <option value="mixed">混合精确指定（矩阵逐格勾选「成员 × 交付项」）</option>
            </select>
          </div>
          <div class="hw-field">
            <label>优先级</label>
            <select class="hw-select" name="priority">
              <option value="medium" selected>普通</option>
              <option value="high">高优先级</option>
              <option value="urgent">紧急</option>
              <option value="low">低优先级</option>
            </select>
          </div>
          <div class="hw-field">
            <label>批改截止日期 (DDL)</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(defaultDueDateYmd(3))}">
          </div>
          <div class="hw-field">
            <label>批改截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="23:59">
          </div>
          <div class="hw-field">
            <label>自定义任务标题（选填）</label>
            <input class="hw-input" name="title" maxlength="160" placeholder="留空自动生成">
          </div>
        </div>
        <div class="hw-field">
          <label>批改备注与评分提醒（选填）</label>
          <input class="hw-input" name="note" maxlength="500" placeholder="例如：重点检查原理图规范与代码注释完整性">
        </div>
        <div id="hw-disp-scope-host"></div>
      </form>
    `,
    footerHtml: `
      <span class="hw-muted" id="hw-disp-summary" style="margin-right:auto"></span>
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-disp-submit">${icon('check')}确认下发任务</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      const assigneeSel = root.querySelector('#hw-disp-assignee');
      const modeSel = root.querySelector('#hw-disp-mode');
      const scopeHost = root.querySelector('#hw-disp-scope-host');
      const summaryEl = root.querySelector('#hw-disp-summary');

      const syncMatrixFromSets = () => {
        selectedPairs.clear();
        const aid = Number(assigneeSel.value);
        const assigneeObj = graders.find((g) => g.id === aid);
        const allowSelf = Boolean(assigneeObj?.isLeader);
        for (const s of approvedSubs) {
          if (!selectedSubIds.has(s.id)) continue;
          if (!allowSelf && s.userId === aid) continue;
          for (const q of questions) {
            if (!selectedQIds.has(q.id)) continue;
            const key = `${s.id}:${q.id}`;
            if ((pairAssignees[key] || []).length > 0) continue;
            selectedPairs.add(key);
          }
        }
      };

      const renderScope = () => {
        const aid = Number(assigneeSel.value);
        const assigneeObj = graders.find((g) => g.id === aid);
        const allowSelf = Boolean(assigneeObj?.isLeader);

        if (mode === 'by_submission') {
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:10px">
              <div>
                <strong style="font-size:13px">选择要批改的作业份数（已审批 ${approvedSubs.length} 份）</strong>
                <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                  ${approvedSubs.map((s) => {
                    const isSelf = !allowSelf && s.userId === aid;
                    if (isSelf) selectedSubIds.delete(s.id);
                    return `
                      <label class="hw-check" style="padding:5px 10px;border:1px solid var(--hw-line);border-radius:6px;${isSelf ? 'opacity:0.45' : ''}">
                        <input type="checkbox" data-disp-sub="${esc(s.id)}" ${selectedSubIds.has(s.id) && !isSelf ? 'checked' : ''} ${isSelf ? 'disabled' : ''}>
                        <span>${esc(s.student.name)}${isSelf ? '（本人不可自评）' : ''}</span>
                      </label>
                    `;
                  }).join('')}
                </div>
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-sub]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedSubIds.add(cb.dataset.dispSub);
              else selectedSubIds.delete(cb.dataset.dispSub);
              updateSummary();
            };
          });
        } else if (mode === 'by_question') {
          const eligibleSubs = approvedSubs.filter((s) => allowSelf || s.userId !== aid);
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:8px">
              <strong style="font-size:13px">选择要批改的文件交付项（覆盖 ${eligibleSubs.length} 份已审批作业${eligibleSubs.length < approvedSubs.length ? '，已自动排除批改人本人提交' : ''}）</strong>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                ${questions.map((q, i) => `
                  <label class="hw-check" style="padding:5px 10px;border:1px solid var(--hw-line);border-radius:6px">
                    <input type="checkbox" data-disp-q="${esc(q.id)}" ${selectedQIds.has(q.id) ? 'checked' : ''}>
                    <span>#${i + 1} ${esc(q.title)} (${q.points}分)</span>
                  </label>
                `).join('')}
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-q]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedQIds.add(cb.dataset.dispQ);
              else selectedQIds.delete(cb.dataset.dispQ);
              updateSummary();
            };
          });
        } else {
          syncMatrixFromSets();
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:8px">
              <strong style="font-size:13px">精确勾选「成员 × 交付项」批改项（已分配项或本人提交自动置灰防冲突）</strong>
              <div class="hw-matrix-wrap">
                <table class="hw-matrix-table">
                  <thead>
                    <tr>
                      <th>成员 \\ 交付项</th>
                      ${questions.map((q, i) => `<th>#${i + 1} ${esc(q.title.slice(0, 12))}</th>`).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${approvedSubs.map((s) => `
                      <tr>
                        <td><strong>${esc(s.student.name)}</strong></td>
                        ${questions.map((q) => {
                          const key = `${s.id}:${q.id}`;
                          const existing = pairAssignees[key] || [];
                          const isSelf = !allowSelf && s.userId === aid;
                          const disabled = existing.length > 0 || isSelf;
                          return `
                            <td>
                              ${existing.length
                                ? `<span class="hw-muted" title="已指派给 ${esc(existing.map((e) => e.assigneeName).join('、'))}">${esc(existing[0].assigneeName)}</span>`
                                : (isSelf
                                  ? '<span class="hw-muted">本人</span>'
                                  : `<input type="checkbox" data-disp-pair="${esc(key)}" ${selectedPairs.has(key) ? 'checked' : ''}>`)}
                            </td>
                          `;
                        }).join('')}
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-pair]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedPairs.add(cb.dataset.dispPair);
              else selectedPairs.delete(cb.dataset.dispPair);
              updateSummary();
            };
          });
        }
        updateSummary();
      };

      const updateSummary = () => {
        if (mode === 'by_submission') {
          summaryEl.textContent = `已选 ${selectedSubIds.size} 份作业，派发后将自动同步到「任务」与「通知」`;
        } else if (mode === 'by_question') {
          summaryEl.textContent = `已选 ${selectedQIds.size} 个交付项 × ${approvedSubs.length} 份已审批作业`;
        } else {
          summaryEl.textContent = `已精确勾选 ${selectedPairs.size} 个批改项`;
        }
      };

      modeSel.onchange = () => { mode = modeSel.value; renderScope(); };
      assigneeSel.onchange = () => renderScope();
      renderScope();

      root.querySelector('#hw-disp-submit')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-dispatch-form');
        const fd = new FormData(form);
        const payload = {
          assigneeId: Number(fd.get('assigneeId')),
          mode,
          title: String(fd.get('title') || '').trim(),
          note: String(fd.get('note') || '').trim(),
          priority: String(fd.get('priority') || 'medium'),
          dueDate: String(fd.get('dueDate') || '').trim(),
          dueTime: String(fd.get('dueTime') || '23:59').trim(),
        };
        if (mode === 'by_submission') {
          payload.submissionIds = [...selectedSubIds];
        } else if (mode === 'by_question') {
          payload.questionIds = [...selectedQIds];
          const aid = Number(fd.get('assigneeId'));
          const assigneeObj = graders.find((g) => g.id === aid);
          if (!assigneeObj?.isLeader) {
            payload.submissionIds = approvedSubs.filter((s) => s.userId !== aid).map((s) => s.id);
          }
        } else {
          payload.pairs = [...selectedPairs].map((k) => {
            const [submissionId, questionId] = k.split(':');
            return { submissionId, questionId };
          });
        }
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api(`/${encodeURIComponent(hw.id)}/grading-assignments`, { method: 'POST', data: payload });
          closeModal();
          toast(`已下发作业批改任务给 ${res.assignment.assigneeName}（关联任务 #${res.assignment.taskNumber}）`, 4200);
          await openGrading(hw.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// View 4B: Independent Grading Task Workbench (#/grading-task/:id)
// ---------------------------------------------------------------------------
function renderAnswerPreviewHtml(q, ans, files) {
  const parts = [];
  parts.push(renderSubmissionFilesHtml(files, { canDelete: false, emptyText: '（未上传文件）' }));
  if (ans?.text) {
    parts.push(`
      <div style="margin-top:8px">
        <div class="hw-muted" style="font-size:12px;margin-bottom:4px">成员提交说明：</div>
        <pre class="hw-pre">${esc(ans.text)}</pre>
      </div>
    `);
  }
  return parts.join('');
}

function renderGradingTask() {
  const data = state.gradingTask;
  if (!data) return;
  const { assignment: asgn, homework: hw, items = [], canGrade } = data;
  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;

  const grouped = new Map();
  for (const it of items) {
    const key = state.gradingGroupBy === 'question' ? it.questionId : it.submissionId;
    const label = state.gradingGroupBy === 'question'
      ? `${it.question.title}（满分 ${it.question.points} 分）`
      : `${it.student.name} (@${it.student.username})${it.isLate ? ' · 逾期' : ''}`;
    if (!grouped.has(key)) grouped.set(key, { label, items: [] });
    grouped.get(key).items.push(it);
  }

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-gt-back">${icon('arrow-left')}返回批改中心</button>
        <h1>${esc(asgn.title)}</h1>
        <span class="hw-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '批改中'}</span>
      </div>
      <div class="hw-page-actions">
        <div class="hw-filter-bar">
          <button type="button" class="hw-pill" data-gt-group="question" aria-pressed="${String(state.gradingGroupBy === 'question')}">按交付项分组</button>
          <button type="button" class="hw-pill" data-gt-group="submission" aria-pressed="${String(state.gradingGroupBy === 'submission')}">按成员分组</button>
        </div>
        ${canGrade ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-gt-save-all">${icon('check')}一键保存全部评分</button>` : ''}
      </div>
    </div>

    <div class="hw-banner tone-blue">
      <div>
        <strong>作业：</strong>${esc(hw.title)} · <strong>派发人：</strong>${esc(asgn.assignedByName)} · <strong>批改进度：</strong>${asgn.completedCount}/${asgn.totalCount} (${pct}%)
        ${asgn.note ? `<div style="margin-top:4px"><strong>组长备注：</strong>${esc(asgn.note)}</div>` : ''}
      </div>
      ${asgn.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(asgn.taskUrl)}">关联任务 #${asgn.taskNumber}</a>` : ''}
    </div>

    ${[...grouped.values()].map((bucket) => `
      <div style="margin-bottom:20px">
        <h3 style="font-size:15px;margin-bottom:10px">${esc(bucket.label)}</h3>
        ${bucket.items.map((it) => {
          const dk = `${it.submissionId}::${it.questionId}`;
          const draft = state.gradingDrafts[dk] || { score: '', note: '' };
          return `
            <div class="hw-grade-card">
              <div class="hw-grade-card-head">
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  <strong>${esc(it.student.name)}</strong>
                  <span class="hw-muted">@${esc(it.student.username)}</span>
                  <span class="hw-badge tone-blue">${esc(it.question.title)}</span>
                  <span class="hw-badge tone-purple">满分 ${it.question.points} 分</span>
                  ${it.itemGradedAt ? '<span class="hw-badge tone-green">已评分</span>' : '<span class="hw-badge tone-amber">待评分</span>'}
                </div>
                <span class="hw-muted">提交于 ${formatDateTime(it.submittedAt)}</span>
              </div>
              <div class="hw-grade-card-body">
                ${it.question.config?.gradingRubric ? `<div class="hw-muted"><strong>评分标准：</strong>${esc(it.question.config.gradingRubric)}</div>` : ''}
                ${renderAnswerPreviewHtml(it.question, it.answer, it.files)}
                <div class="hw-grade-controls">
                  <div class="hw-field" style="width:140px">
                    <label>得分（0 ~ ${it.question.points}）</label>
                    <input class="hw-input" type="number" min="0" max="${it.question.points}" step="0.5" data-gt-score="${esc(dk)}" value="${esc(draft.score)}" ${canGrade ? '' : 'disabled'}>
                  </div>
                  <div class="hw-field" style="flex:1;min-width:220px">
                    <label>评语（选填）</label>
                    <input class="hw-input" data-gt-note="${esc(dk)}" value="${esc(draft.note)}" placeholder="给提交者的改进建议或扣分说明…" ${canGrade ? '' : 'disabled'}>
                  </div>
                  ${canGrade ? `<button type="button" class="hw-btn hw-btn-primary" data-gt-save-one="${esc(dk)}">保存本项</button>` : ''}
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `).join('')}
  `;

  bindFilePreviewEvents(app);
  app.querySelector('#hw-gt-back')?.addEventListener('click', () => openGrading(hw.id));
  app.querySelectorAll('[data-gt-group]').forEach((b) => {
    b.onclick = () => { state.gradingGroupBy = b.dataset.gtGroup; renderGradingTask(); };
  });
  app.querySelectorAll('[data-gt-score]').forEach((inp) => {
    inp.oninput = () => {
      if (!state.gradingDrafts[inp.dataset.gtScore]) state.gradingDrafts[inp.dataset.gtScore] = { score: '', note: '' };
      state.gradingDrafts[inp.dataset.gtScore].score = inp.value;
    };
  });
  app.querySelectorAll('[data-gt-note]').forEach((inp) => {
    inp.oninput = () => {
      if (!state.gradingDrafts[inp.dataset.gtNote]) state.gradingDrafts[inp.dataset.gtNote] = { score: '', note: '' };
      state.gradingDrafts[inp.dataset.gtNote].note = inp.value;
    };
  });

  const saveItems = async (keys) => {
    const payloadItems = keys.map((k) => {
      const [submissionId, questionId] = k.split('::');
      const d = state.gradingDrafts[k] || { score: '', note: '' };
      return { submissionId, questionId, score: d.score === '' ? null : Number(d.score), note: d.note };
    });
    try {
      const updated = await api(`/grading-tasks/${encodeURIComponent(asgn.id)}/grade`, {
        method: 'PUT',
        data: { items: payloadItems },
      });
      state.gradingTask = updated;
      for (const item of updated.items || []) {
        state.gradingDrafts[`${item.submissionId}::${item.questionId}`] = {
          score: item.manualScore !== null && item.manualScore !== undefined ? String(item.manualScore) : '',
          note: item.graderNote || '',
        };
      }
      toast(updated.assignment.status === 'completed' ? '全部批改项已完成！任务已自动结单' : '评分已保存');
      renderGradingTask();
    } catch (err) { toast(err.message); }
  };

  app.querySelectorAll('[data-gt-save-one]').forEach((b) => {
    b.onclick = () => void saveItems([b.dataset.gtSaveOne]);
  });
  app.querySelector('#hw-gt-save-all')?.addEventListener('click', () => {
    const keys = items.map((it) => `${it.submissionId}::${it.questionId}`);
    void saveItems(keys);
  });
}

// ---------------------------------------------------------------------------
// View 4C: Full Submission Grade / Inspect Page (#/grade/:hwId/:subId)
// ---------------------------------------------------------------------------
function renderGrade() {
  const data = state.grade;
  if (!data) return;
  const { homework: hw, submission: sub, questions = [], answers = {}, filesByQuestion = {}, events = [] } = data;
  const canGradeNow = sub.status === 'submitted' && sub.reviewStatus === 'approved';

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-grade-back">${icon('arrow-left')}返回</button>
        <h1>${esc(sub.student.name)} · ${esc(hw.title)}</h1>
        <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
        <span class="hw-badge tone-${(REVIEW_STATUS_META[sub.reviewStatus] || REVIEW_STATUS_META.none).tone}">${esc(sub.reviewStatusLabel)}</span>
      </div>
      <div class="hw-page-actions">
        <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(sub.id)}/files.zip" download>${icon('download')}下载附件 ZIP</a>
        ${canGradeNow ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-grade-save">${icon('check')}保存评分并标记已批改</button>` : ''}
      </div>
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi"><span class="hw-muted">提交时间</span><strong style="font-size:15px">${formatDateTime(sub.submittedAt)}</strong></div>
      <div class="hw-kpi"><span class="hw-muted">上传文件数</span><strong>${sub.totalFileCount ?? 0}</strong></div>
      <div class="hw-kpi tone-blue"><span class="hw-muted">当前总分（满分 ${hw.totalPoints}）</span><strong>${sub.totalScore ?? 0}</strong></div>
    </div>

    ${!canGradeNow ? `<div class="hw-banner tone-amber"><span>当前提交尚未审批通过（${esc(sub.reviewStatusLabel)}），请先在「审批」页通过后再保存批改得分。</span></div>` : ''}

    <form id="hw-full-grade-form">
      ${questions.map((q, idx) => {
        const rec = answers[q.id];
        const curScore = rec?.manualScore !== null && rec?.manualScore !== undefined ? rec.manualScore : '';
        return `
          <div class="hw-grade-card">
            <div class="hw-grade-card-head">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="hw-badge">#${idx + 1}</span>
                <span class="hw-badge tone-blue">文件提交</span>
                <strong>${esc(q.title)}</strong>
                <span class="hw-badge tone-purple">满分 ${q.points}</span>
              </div>
              <span class="hw-muted">${(filesByQuestion[q.id] || []).length} 个文件</span>
            </div>
            <div class="hw-grade-card-body">
              ${q.prompt ? `<div class="hw-muted" style="white-space:pre-wrap">${esc(q.prompt)}</div>` : ''}
              ${renderAnswerPreviewHtml(q, rec?.answer, filesByQuestion[q.id] || [])}
              <div class="hw-grade-controls">
                <div class="hw-field" style="width:150px">
                  <label>得分 (0 ~ ${q.points})</label>
                  <input class="hw-input" type="number" min="0" max="${q.points}" step="0.5" data-fg-score="${esc(q.id)}" value="${esc(curScore)}" placeholder="输入得分" ${canGradeNow ? '' : 'disabled'}>
                </div>
                <div class="hw-field" style="flex:1;min-width:220px">
                  <label>本项评语</label>
                  <input class="hw-input" data-fg-note="${esc(q.id)}" value="${esc(rec?.graderNote || '')}" ${canGradeNow ? '' : 'disabled'}>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join('')}

      <div class="hw-panel">
        <div class="hw-panel-head"><strong>整体批改总评</strong></div>
        <div class="hw-panel-body">
          <textarea class="hw-textarea" id="hw-fg-comment" placeholder="填写本次作业综合评价与建议…" ${canGradeNow ? '' : 'disabled'}>${esc(sub.graderComment || '')}</textarea>
        </div>
      </div>
    </form>

    ${events.length ? `
      <div class="hw-panel">
        <div class="hw-panel-head"><strong>操作时间线（${events.length}）</strong></div>
        <div class="hw-panel-body">
          ${events.map((ev) => `<div class="hw-muted">${formatDateTime(ev.createdAt)} · <strong>${esc(EVENT_TYPE_LABELS[ev.eventType] || ev.eventType)}</strong> · ${esc(ev.detail)}</div>`).join('')}
        </div>
      </div>
    ` : ''}
  `;

  bindFilePreviewEvents(app);
  app.querySelector('#hw-grade-back')?.addEventListener('click', () => {
    if (state.gradeReturnTo === 'approval') void openApproval(hw.id);
    else if (state.gradeReturnTo === 'grading') void openGrading(hw.id);
    else void openStats(hw.id);
  });

  app.querySelector('#hw-grade-save')?.addEventListener('click', async (e) => {
    const scores = {};
    const notes = {};
    app.querySelectorAll('[data-fg-score]').forEach((inp) => {
      if (inp.value !== '') scores[inp.dataset.fgScore] = Number(inp.value);
    });
    app.querySelectorAll('[data-fg-note]').forEach((inp) => {
      notes[inp.dataset.fgNote] = inp.value;
    });
    const graderComment = app.querySelector('#hw-fg-comment')?.value || '';
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const updated = await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(sub.id)}/grade`, {
        method: 'PUT',
        data: { scores, notes, graderComment, markGraded: true },
      });
      state.grade = updated;
      toast('评分已保存并标记为已批改');
      renderGrade();
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// View 5: 统计 (Group & Homework Statistics — Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function renderStats(animate = true) {
  const center = state.statsCenter;
  if (!center) return openStats();
  const managed = center.managedHomeworks || [];
  const tracks = center.tracks || [];
  const activeGroup = state.statsGroupFilter || 'all';
  const groupTabs = resolveGroupList(tracks, managed);
  const filteredHomeworks = activeGroup === 'all' ? managed : managed.filter((h) => h.track === activeGroup);
  const data = state.statsData && filteredHomeworks.some((h) => h.id === state.statsData.homework?.id)
    ? state.statsData
    : null;
  const groupLabel = getGroupLabel(tracks, activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);

  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:14px" role="group" aria-label="按组别统计筛选">
      <span class="hw-selector-label">作业组别</span>
      ${groupTabs.map((g) => `
        <button type="button" class="hw-pill" data-stats-group="${esc(g.id)}" aria-pressed="${String(activeGroup === g.id)}">
          <span>${esc(g.label)}</span>
          ${g.count > 0 ? `<span class="hw-pill-count">${g.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredHomeworks.length || !data) {
    const stage = mountWorkspaceShell('stats', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-stats-refresh">${icon('sync')}刷新</button>`);
    const emptyTitle = activeGroup === 'all' ? '当前暂无可统计的已发布作业' : `${groupLabel}暂无可统计的已发布作业`;
    const emptyDesc = activeGroup === 'all'
      ? '发布作业后，此处将按组别汇总提交率、未提交名单、逾期情况、分数分布与成绩排名。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。发布${groupLabel}作业后将在此汇总提交率与成绩分布。`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-stats-goto-pub">前往发布作业</button>
      </div>
    `, animate);
    stage.querySelectorAll('[data-stats-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.statsGroup !== activeGroup) void openStats('', { groupKey: b.dataset.statsGroup, animate: false });
      };
    });
    app.querySelector('#hw-stats-refresh')?.addEventListener('click', () => openStats('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-stats-goto-pub')?.addEventListener('click', () => openPublish('', { groupKey: activeGroup }));
    return;
  }

  const { homework: hw, submissions = [], missingMembers = [], scoreDistribution = [] } = data;
  const stats = hw.stats || {};
  const submitted = submissions.filter((s) => s.status === 'submitted');
  const approvedSubs = submitted.filter((s) => s.reviewStatus === 'approved');
  const gradedSubs = approvedSubs.filter((s) => s.gradingStatus === 'graded');
  const pendingGradeSubs = approvedSubs.filter((s) => s.gradingStatus !== 'graded');
  const pendingAppSubs = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none');
  const rejectedSubs = submitted.filter((s) => s.reviewStatus === 'rejected');

  // Dense ranking among approved submissions
  const rankById = new Map();
  const ranked = [...approvedSubs].sort((a, b) => Number(b.totalScore || 0) - Number(a.totalScore || 0) || String(a.submittedAt || '').localeCompare(String(b.submittedAt || '')));
  let curRank = 0;
  let prevScore = null;
  ranked.forEach((s, i) => {
    const sc = Number(s.totalScore || 0);
    if (prevScore === null || sc < prevScore) { curRank = i + 1; prevScore = sc; }
    rankById.set(s.id, curRank);
  });

  // Unified rows: submitted + missing
  const allMemberRows = [
    ...submitted.map((s) => ({ kind: 'submitted', sub: s, student: s.student })),
    ...missingMembers.map((m) => ({ kind: 'missing', sub: null, student: m, hasDraft: m.hasDraft })),
  ];

  const buildMemberTableRows = () => {
    const q = state.statsQuery.trim().toLowerCase();
    let rows = allMemberRows.filter((r) => {
      if (q) {
        const hay = `${r.student.name} ${r.student.username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const f = state.statsMemberFilter;
      if (f === 'submitted') return r.kind === 'submitted';
      if (f === 'graded') return r.kind === 'submitted' && r.sub.gradingStatus === 'graded';
      if (f === 'pending_grade') return r.kind === 'submitted' && r.sub.reviewStatus === 'approved' && r.sub.gradingStatus !== 'graded';
      if (f === 'pending_approval') return r.kind === 'submitted' && (r.sub.reviewStatus === 'pending_approval' || r.sub.reviewStatus === 'none');
      if (f === 'rejected') return r.kind === 'submitted' && r.sub.reviewStatus === 'rejected';
      if (f === 'missing') return r.kind === 'missing';
      return true;
    });

    rows.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'submitted' ? -1 : 1;
      if (a.kind === 'missing') return a.student.name.localeCompare(b.student.name, 'zh-CN');
      if (state.statsSort === 'score_desc') return Number(b.sub.totalScore || 0) - Number(a.sub.totalScore || 0);
      if (state.statsSort === 'submitted_desc') return String(b.sub.submittedAt || '').localeCompare(String(a.sub.submittedAt || ''));
      return a.student.name.localeCompare(b.student.name, 'zh-CN');
    });

    if (!rows.length) {
      return '<tr><td colspan="7" style="text-align:center;padding:34px" class="hw-muted">当前筛选条件下没有匹配记录。</td></tr>';
    }
    return rows.map((r) => {
      if (r.kind === 'missing') {
        return `
          <tr style="opacity:0.78">
            <td><span class="hw-muted">—</span></td>
            <td><strong>${esc(r.student.name)}</strong><div class="hw-muted" style="font-size:12px">@${esc(r.student.username)}</div></td>
            <td><span class="hw-badge tone-red">${r.hasDraft ? '仅保存草稿' : '未提交'}</span></td>
            <td class="hw-muted">—</td>
            <td class="hw-muted">—</td>
            <td><span class="hw-badge">未提交</span></td>
            <td class="hw-muted">—</td>
          </tr>
        `;
      }
      const s = r.sub;
      const rank = rankById.get(s.id);
      const rankCls = rank === 1 ? ' is-top1' : (rank === 2 ? ' is-top2' : (rank === 3 ? ' is-top3' : ''));
      const pct = hw.totalPoints > 0 ? Math.min(100, Math.round((Number(s.totalScore || 0) / hw.totalPoints) * 100)) : 0;
      const revMeta = REVIEW_STATUS_META[s.reviewStatus] || REVIEW_STATUS_META.pending_approval;
      return `
        <tr>
          <td>${rank ? `<span class="hw-rank-pill${rankCls}">#${rank}</span>` : '<span class="hw-muted">—</span>'}</td>
          <td>
            <strong>${esc(s.student.name)}</strong>
            <div class="hw-muted" style="font-size:12px">@${esc(s.student.username)}${s.revision > 1 ? ` · 第 ${s.revision} 次` : ''}</div>
          </td>
          <td>
            <div>${formatDateTime(s.submittedAt)}</div>
            ${s.isLate ? '<span class="hw-badge tone-amber">逾期</span>' : '<span class="hw-badge tone-green">按时</span>'}
          </td>
          <td><span class="hw-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span></td>
          <td style="min-width:150px">
            <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px">
              <strong>${s.totalScore}</strong>
              <span class="hw-muted">/ ${hw.totalPoints} (${pct}%)</span>
            </div>
            <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
          </td>
          <td><span class="hw-badge tone-${s.gradingStatus === 'graded' ? 'green' : 'amber'}">${s.gradingStatus === 'graded' ? '已批改' : '待批改'}</span></td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-stats-grade="${esc(s.id)}">批改 / 复核</button>
              <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  };

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-stats-refresh">${icon('sync')}刷新</button>
    <a class="hw-btn hw-btn-sm hw-btn-primary" href="/api/homework/${encodeURIComponent(hw.id)}/stats.csv" download>${icon('download')}导出统计 CSV</a>
    <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions.zip" download>${icon('download')}全员附件 ZIP</a>
  `;
  const stage = mountWorkspaceShell('stats', center.permissions, actionsHtml);
  const distTotal = Math.max(1, approvedSubs.length);

  const stageHtml = `
    ${groupBarHtml}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <strong>${icon('table')}组别作业统计总览（${filteredHomeworks.length} 份作业，点击行切换详情）</strong>
      </div>
      <div class="hw-panel-body" style="padding:0">
        <div class="hw-table-wrap" style="border:0;border-radius:0">
          <table class="hw-table">
            <thead>
              <tr><th>作业名称</th><th>组别</th><th>截止时间</th><th>提交率（已交/应交）</th><th>逾期</th><th>待审</th><th>已批</th><th>平均分</th></tr>
            </thead>
            <tbody>
              ${filteredHomeworks.map((item) => {
                const st = item.stats || {};
                const selected = item.id === hw.id;
                return `
                  <tr class="${selected ? 'is-selected' : ''}" data-pick-stats-hw="${esc(item.id)}" style="cursor:pointer">
                    <td><strong>${esc(item.title)}</strong></td>
                    <td><span class="hw-badge tone-purple">${esc(item.trackLabel)}</span></td>
                    <td class="hw-muted">${item.dueAt ? formatDateTime(item.dueAt) : '不限时'}</td>
                    <td style="min-width:150px">
                      <div style="font-size:12px;margin-bottom:3px"><strong>${st.submittedCount ?? 0} / ${st.expectedCount ?? 0}</strong> (${st.submitRate ?? 0}%)</div>
                      <div class="hw-progress-bar"><div class="hw-progress-fill tone-blue" style="width:${Math.min(100, st.submitRate ?? 0)}%"></div></div>
                    </td>
                    <td>${st.late ?? 0}</td>
                    <td>${st.pendingApproval > 0 ? `<strong style="color:var(--hw-amber)">${st.pendingApproval}</strong>` : 0}</td>
                    <td>${st.graded ?? 0} / ${st.approved ?? 0}</td>
                    <td><strong>${st.avgScore ?? '—'}</strong> <span class="hw-muted">/ ${item.totalPoints}</span></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-blue">
        <span class="hw-muted">提交率（已交 / 应交）</span>
        <strong>${stats.submitRate ?? 0}% <span class="hw-muted" style="font-size:13px;font-weight:500">(${stats.submittedCount ?? 0}/${stats.expectedCount ?? 0})</span></strong>
      </div>
      <div class="hw-kpi ${missingMembers.length > 0 ? 'tone-red' : 'tone-green'}">
        <span class="hw-muted">按时 / 逾期 / 未交</span>
        <strong>${stats.onTime ?? 0} / ${stats.late ?? 0} / ${missingMembers.length}</strong>
      </div>
      <div class="hw-kpi tone-green">
        <span class="hw-muted">已完成批改 / 已审批</span>
        <strong>${gradedSubs.length} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${approvedSubs.length}</span></strong>
      </div>
      <div class="hw-kpi tone-purple">
        <span class="hw-muted">平均分（满分 ${hw.totalPoints}）</span>
        <strong>${stats.avgScore ?? '—'}${stats.passRate !== null && stats.passRate !== undefined ? ` <span class="hw-muted" style="font-size:12px;font-weight:500">及格率 ${stats.passRate}%</span>` : ''}</strong>
      </div>
      <div class="hw-kpi">
        <span class="hw-muted">最高分 / 最低分</span>
        <strong>${stats.maxScore ?? '—'} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${stats.minScore ?? '—'}</span></strong>
      </div>
    </div>

    ${approvedSubs.length > 0 ? `
      <section class="hw-panel">
        <div class="hw-panel-head"><strong>成绩分布（已审批 ${approvedSubs.length} 份）</strong></div>
        <div class="hw-panel-body">
          <div class="hw-dist-grid">
            ${scoreDistribution.map((b) => {
              const p = Math.round((b.count / distTotal) * 100);
              return `
                <div class="hw-dist-item">
                  <div class="hw-dist-head"><span>${esc(b.label)}</span><strong>${b.count} 人 (${p}%)</strong></div>
                  <div class="hw-progress-bar"><div class="hw-progress-fill tone-blue" style="width:${p}%"></div></div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </section>
    ` : ''}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('graph')}成员提交与成绩明细 · ${esc(hw.title)}</strong>
          ${hw.targetMode === 'selected' ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">指定 ${hw.targetCount} 人</span>` : ''}
        </div>
        <div class="hw-stats-toolbar">
          <div class="hw-filter-bar">
            ${[
              ['all', `全部 (${allMemberRows.length})`],
              ['submitted', `已提交 (${submitted.length})`],
              ['graded', `已批改 (${gradedSubs.length})`],
              ['pending_grade', `待批改 (${pendingGradeSubs.length})`],
              ['pending_approval', `待审批 (${pendingAppSubs.length})`],
              ['rejected', `已驳回 (${rejectedSubs.length})`],
              ['missing', `未提交 (${missingMembers.length})`],
            ].map(([k, label]) => `
              <button type="button" class="hw-pill" data-stats-filter="${k}" aria-pressed="${String(state.statsMemberFilter === k)}">${label}</button>
            `).join('')}
          </div>
          <select class="hw-select" id="hw-stats-sort" style="width:auto">
            <option value="score_desc" ${state.statsSort === 'score_desc' ? 'selected' : ''}>按总分从高到低</option>
            <option value="submitted_desc" ${state.statsSort === 'submitted_desc' ? 'selected' : ''}>按提交时间</option>
            <option value="name_asc" ${state.statsSort === 'name_asc' ? 'selected' : ''}>按姓名排序</option>
          </select>
          <input type="search" class="hw-input hw-stats-search" id="hw-stats-search" value="${esc(state.statsQuery)}" placeholder="搜索姓名 / 用户名…">
        </div>
      </div>
      <div class="hw-panel-body" style="padding:0">
        <div class="hw-table-wrap" style="border:0;border-radius:0">
          <table class="hw-table">
            <thead>
              <tr><th>排名</th><th>成员</th><th>提交情况</th><th>审批状态</th><th>总分 / 得分率</th><th>批改状态</th><th>操作</th></tr>
            </thead>
            <tbody id="hw-stats-tbody">${buildMemberTableRows()}</tbody>
          </table>
        </div>
      </div>
    </section>
  `;

  setStageContent(stage, stageHtml, animate);
  const bindRowBtns = () => {
    stage.querySelectorAll('[data-stats-grade]').forEach((b) => {
      b.onclick = () => openGrade(hw.id, b.dataset.statsGrade, 'stats');
    });
  };
  const refreshRows = () => {
    const tbody = stage.querySelector('#hw-stats-tbody');
    if (tbody) { tbody.innerHTML = buildMemberTableRows(); bindRowBtns(); }
  };
  bindRowBtns();

  app.querySelector('#hw-stats-refresh')?.addEventListener('click', () => openStats(hw.id, { groupKey: activeGroup, animate: false }));
  stage.querySelectorAll('[data-stats-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.statsGroup !== activeGroup) void openStats('', { groupKey: b.dataset.statsGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-pick-stats-hw]').forEach((tr) => {
    tr.onclick = () => { if (tr.dataset.pickStatsHw !== hw.id) void openStats(tr.dataset.pickStatsHw, { groupKey: activeGroup, animate: false }); };
  });
  stage.querySelectorAll('[data-stats-filter]').forEach((b) => {
    b.onclick = () => {
      state.statsMemberFilter = b.dataset.statsFilter;
      stage.querySelectorAll('[data-stats-filter]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.statsFilter === state.statsMemberFilter)));
      refreshRows();
    };
  });
  stage.querySelector('#hw-stats-sort')?.addEventListener('change', (e) => { state.statsSort = e.target.value; refreshRows(); });
  stage.querySelector('#hw-stats-search')?.addEventListener('input', (e) => { state.statsQuery = e.target.value; refreshRows(); });
}

// ---------------------------------------------------------------------------
// Hash Router & Bootstrap
// ---------------------------------------------------------------------------
async function routeFromHash() {
  const hash = location.hash || '#/list';
  let m;
  if ((m = hash.match(/^#\/work\/([a-f0-9-]+)$/))) {
    await openWork(decodeURIComponent(m[1]));
  } else if ((m = hash.match(/^#\/publish(?:\/([a-f0-9-]+))?$/))) {
    await openPublish(m[1] ? decodeURIComponent(m[1]) : '');
  } else if ((m = hash.match(/^#\/approval(?:\/([a-f0-9-]+))?$/))) {
    await openApproval(m[1] ? decodeURIComponent(m[1]) : '');
  } else if ((m = hash.match(/^#\/grading-task\/([a-f0-9-]+)$/))) {
    await openGradingTask(decodeURIComponent(m[1]));
  } else if ((m = hash.match(/^#\/grading(?:\/([a-f0-9-]+))?$/))) {
    await openGrading(m[1] ? decodeURIComponent(m[1]) : '');
  } else if ((m = hash.match(/^#\/stats(?:\/([a-f0-9-]+))?$/))) {
    await openStats(m[1] ? decodeURIComponent(m[1]) : '');
  } else if ((m = hash.match(/^#\/grade\/([a-f0-9-]+)\/([a-f0-9-]+)$/))) {
    await openGrade(decodeURIComponent(m[1]), decodeURIComponent(m[2]), 'stats');
  } else {
    await openLobby();
  }
}

async function bootstrap() {
  try {
    const res = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`会话服务暂时不可用（HTTP ${res.status}），请稍后刷新重试`);
    state.session = await res.json();
    if (!state.session?.user) {
      const loginHref = '/login/?returnTo=' + encodeURIComponent(location.pathname + location.search + location.hash);
      app.innerHTML = `
        <div class="hw-empty">
          <p><strong>请先登录 gitpolar</strong></p>
          <p class="hw-muted">登录后即可按组别查看作业、提交成果或开展审批与批改工作。</p>
          <a class="hw-btn hw-btn-primary" href="${esc(loginHref)}">前往登录</a>
        </div>
      `;
      return;
    }
    window.addEventListener('hashchange', () => void routeFromHash());
    await routeFromHash();
  } catch (err) {
    app.innerHTML = `<div class="hw-empty"><p>初始化失败：${esc(err.message)}</p></div>`;
  }
}

void bootstrap();
