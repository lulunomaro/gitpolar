import { esc } from '../../ui/core/escape.js';
import { createModalController, cloneData } from '../../ui/core/modal.js';
import { createScope } from '../../ui/core/lifecycle.js';
import { icons } from '../../ui/icons.js';

export { esc, cloneData };

export function icon(name) {
  const [height, width, path] = icons[name] || icons.info;
  return `<svg class="gp-icon" width="16" height="16" viewBox="0 0 ${width} ${height}" aria-hidden="true">${path}</svg>`;
}

export const SHELL_TAB_ORDER = {
  list: 0,
  publish: 1,
  approval: 2,
  grading: 3,
  stats: 4,
};

export const FILE_CATEGORY_META = {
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

export const HW_STATUS_META = {
  draft: { label: '草稿', tone: 'amber' },
  published: { label: '进行中', tone: 'green' },
  closed: { label: '已关闭', tone: 'muted' },
};

export const REVIEW_STATUS_META = {
  none: { label: '草稿中', tone: 'muted' },
  pending_approval: { label: '待组长审批', tone: 'amber' },
  approved: { label: '审批通过', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
};

export const GRADING_MODE_META = {
  by_question: { label: '按提交项分配', tone: 'purple' },
  by_submission: { label: '按份分配', tone: 'blue' },
  mixed: { label: '混合指定', tone: 'green' },
};

export const PRIORITY_LABELS = {
  urgent: '紧急',
  high: '高优先级',
  medium: '普通',
  low: '低优先级',
};

export const EVENT_TYPE_LABELS = {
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

export const state = {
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

export const nav = {
  openLobby: async () => {},
  openWork: async () => {},
  openPublish: async () => {},
  openApproval: async () => {},
  openGrading: async () => {},
  openStats: async () => {},
  openGrade: async () => {},
  openGradingTask: async () => {},
  showCreateHomeworkModal: () => {},
  confirmDeleteHomework: () => {},
  clearSaveTimers: () => {},
};

export function registerNav(handlers) {
  Object.assign(nav, handlers);
}

export function beginRoute() {
  nav.clearSaveTimers?.();
  return ++state.navSeq;
}

export function getAppRoot(doc = globalThis.document) {
  return doc?.querySelector?.('#homework-app') || null;
}

export function getModalRoot(doc = globalThis.document) {
  return doc?.querySelector?.('#hw-modal-root') || null;
}

export function getToastRoot(doc = globalThis.document) {
  return doc?.querySelector?.('#hw-toast') || null;
}

export function syncHash(targetHash, { allowEmpty = false } = {}) {
  const loc = globalThis.location;
  const hist = globalThis.history;
  if (!loc || !hist || typeof hist.replaceState !== 'function') return;
  if (allowEmpty && loc.hash === '') return;
  if (loc.hash !== targetHash) {
    hist.replaceState(null, '', targetHash);
  }
}

const toastScope = createScope();
let cancelToastShow = () => {};
let cancelToastHide = () => {};

export function toast(message, durationMs = 3400) {
  const toastEl = getToastRoot();
  if (!toastEl) return;
  cancelToastShow();
  cancelToastHide();
  toastEl.textContent = message;
  toastEl.hidden = false;
  const raf = typeof globalThis.requestAnimationFrame === 'function'
    ? globalThis.requestAnimationFrame
    : (fn) => toastScope.setTimeout(fn, 0);
  raf(() => toastEl.classList?.add?.('is-visible'));
  cancelToastShow = toastScope.setTimeout(() => {
    toastEl.classList?.remove?.('is-visible');
    cancelToastHide = toastScope.setTimeout(() => {
      if (!toastEl.classList?.contains?.('is-visible')) toastEl.hidden = true;
    }, 200);
  }, durationMs);
}

export const modal = createModalController({
  overlaySelector: '#hw-modal-root',
  closeSelector: '[data-modal-close]',
  openClass: 'is-open',
  guardMs: 260,
  closeDelayMs: 170,
  boxClass: 'hw-modal-box',
  headClass: 'hw-modal-head',
  bodyClass: 'hw-modal-body',
  footClass: 'hw-modal-foot',
  closeBtnClass: 'hw-btn hw-btn-sm',
  closeLabel: '关闭',
});

export function openModal(options) {
  return modal.open(options);
}

export function closeModal(options) {
  return modal.close(options);
}

export function openConfirmModal({
  title,
  messageHtml,
  confirmText = '确认',
  confirmClass = 'hw-btn-primary',
  onConfirm,
}) {
  const normalizedConfirmClass = confirmClass
    ? (confirmClass === 'hw-btn' || confirmClass.startsWith('hw-btn ') ? confirmClass : `hw-btn ${confirmClass}`)
    : 'hw-btn hw-btn-primary';
  return modal.confirm({
    title,
    messageHtml,
    confirmText,
    cancelText: '取消',
    cancelClass: 'hw-btn',
    confirmClass: normalizedConfirmClass,
    onConfirm,
    onError: (err) => toast(err?.message || '操作失败'),
  });
}

export function formatDateTime(iso) {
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

export function splitIsoToShanghaiDateTime(iso) {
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

export function defaultDueDateYmd(daysAhead = 7) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + daysAhead * 86400_000));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function formatDueBadge(hw) {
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

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export async function api(path, { method = 'GET', data } = {}) {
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

export function uploadWithProgress(url, formData, onProgress) {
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

export function formatAllowedFormatsSummary(config) {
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

export function renderSubmissionFilesHtml(files, { canDelete = false, emptyText = '暂未上传文件。' } = {}) {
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

export function bindFilePreviewEvents(root) {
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
          mRoot.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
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
            mRoot.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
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
