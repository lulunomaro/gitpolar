import { shellIcon as icon } from '/ui/navigation.js';
import {
  extractDisplayAndRanges,
  isScaffoldCodeAnswered,
  parseScaffold,
} from '/exams/scaffold.js';

const app = document.querySelector('#exam-app');
const modalRoot = document.querySelector('#exam-modal-root');
const toastEl = document.querySelector('#exam-toast');

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[ch]));

const TRASH_ICON_SVG = '<svg class="gp-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M11 1.75V3h2.25a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1 0-1.5H5V1.75C5 .784 5.784 0 6.75 0h2.5C10.216 0 11 .784 11 1.75ZM4.496 6.675l.66 6.6a.25.25 0 0 0 .249.225h5.19a.25.25 0 0 0 .249-.225l.66-6.6a.75.75 0 0 1 1.492.149l-.66 6.6A1.748 1.748 0 0 1 10.595 15h-5.19a1.748 1.748 0 0 1-1.741-1.575l-.66-6.6a.75.75 0 1 1 1.492-.15ZM6.5 1.75V3h3V1.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25Z"></path></svg>';

const IS_GITPOLAR_ANDROID_APP = Boolean(
  (typeof navigator !== 'undefined' && /GitpolarAndroid\//i.test(navigator.userAgent || ''))
  || (typeof window !== 'undefined' && typeof window.GitpolarAndroid === 'object' && window.GitpolarAndroid !== null),
);

const QUESTION_TYPE_LABELS = {
  single_choice: '单选题',
  multiple_choice: '多选题',
  true_false: '判断题',
  fill_blank: '填空题',
  short_answer: '简答题',
  code: '在线编程题',
  file_upload: '实机文件题',
};

const ATTEMPT_STATUS_META = {
  written: { label: '笔试进行中（禁切屏）', tone: 'amber' },
  practical: { label: '实机进行中（可切屏）', tone: 'green' },
  submitted: { label: '已交卷', tone: 'blue' },
  terminated_violation: { label: '切屏强制交卷', tone: 'red' },
};

const EXAM_STATUS_META = {
  draft: { label: '草稿', tone: 'amber' },
  published: { label: '已发布', tone: 'green' },
  archived: { label: '已归档', tone: 'muted' },
};

const REVIEW_STATUS_META = {
  none: { label: '未交卷', tone: 'muted' },
  pending_approval: { label: '待组长审批', tone: 'amber' },
  approved: { label: '已审批', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
};

const GRADING_MODE_META = {
  by_question: { label: '按题分配', tone: 'purple' },
  by_attempt: { label: '按卷分配', tone: 'blue' },
  mixed: { label: '混合指定', tone: 'green' },
};

const PRIORITY_LABELS = {
  urgent: '紧急',
  high: '高优先级',
  medium: '普通',
  low: '低优先级',
};

const VERDICT_META = {
  AC: { label: '全部通过 (AC)', tone: 'green' },
  OK: { label: '运行成功', tone: 'green' },
  WA: { label: '答案错误 (WA)', tone: 'red' },
  CE: { label: '编译错误 (CE)', tone: 'red' },
  TLE: { label: '运行超时 (TLE)', tone: 'amber' },
  MLE: { label: '内存超限 (MLE)', tone: 'amber' },
  RE: { label: '运行错误 (RE)', tone: 'red' },
  OLE: { label: '输出超限 (OLE)', tone: 'amber' },
  INVALID: { label: '代码校验未通过', tone: 'red' },
  BUSY: { label: '评测排队繁忙', tone: 'amber' },
  UNAVAILABLE: { label: '环境未就绪', tone: 'amber' },
};

const EVENT_TYPE_LABELS = {
  started: '开始考试',
  code_compile: '代码编译检查',
  code_run: '代码自测运行',
  code_judge: '代码测试点评测',
  violation_tab_hidden: '违纪：切标签页/最小化',
  violation_window_blur: '违纪：切换窗口/失焦',
  violation_fullscreen_exit: '违纪：退出全屏',
  violation_page_leave: '违纪：关闭或刷新笔试页',
  violation_other: '违纪：离开考场',
  written_frozen: '笔试答案已冻结',
  practical_entered: '进入实机阶段（解除切屏限制）',
  file_uploaded: '上传实机文件',
  file_deleted: '删除实机文件',
  submitted: '确认最终交卷',
  auto_written_timeout: '笔试超时自动冻结',
  auto_submitted_timeout: '考试超时自动交卷',
  auto_submitted_hard_deadline: '准入截止时刻强制收卷',
  graded: '完成阅卷评分',
  reset: '管理员重置重考',
  review_approved: '组长审批通过',
  review_rejected: '组长驳回考卷',
  grading_assigned: '下发阅卷任务',
  item_graded: '保存阅卷评分',
};

const state = {
  session: null,
  view: 'lobby', // 'lobby' | 'brief' | 'room' | 'builder' | 'proctor' | 'grade' | 'gradingTask'
  trackFilter: 'all',
  lobby: null,
  briefExam: null,
  room: null, // hydrateAttemptPayload
  lastAttemptId: '',
  roomTab: 'written', // 'written' | 'practical'
  currentQId: '',
  drafts: {}, // questionId -> answer object
  codeBuffers: {}, // questionId -> { c?: string, python?: string }
  codeStdin: {}, // questionId -> string
  lastCompileResult: {}, // questionId -> compileCode result
  lastRunResult: {}, // questionId -> runCode result
  lastCodeAction: {}, // questionId -> 'compile' | 'run' | 'judge'
  codeRunning: false,
  codeRunningKey: '',
  saveStatus: '',
  uploadProgress: null, // { name, pct }
  needsFullscreenGate: false,
  authorCenter: null, // { managedExams, teams, tracks, filePresets, permissions, selectedExamId }
  builder: null, // { exam, questions }
  navSeq: 0,
  lastShellTab: 'publish', // 'publish' | 'approval' | 'grading'
  stageDir: 'fade', // 'fade' | 'from-right' | 'from-left'
  shellPermissions: null,
  approvalCenter: null, // { managedExams, permissions, selectedExamId }
  approvalData: null, // { exam, attempts, showHistory }
  gradingCenter: null, // { roleMode, managedExams, myGradingTasks, permissions, selectedExamId }
  gradingData: null, // { exam, attempts, assignmentsData }
  scoresCenter: null, // { managedExams, teams, tracks, permissions, selectedExamId }
  scoresData: null, // { exam, attempts }
  scoresGroupFilter: null, // null (auto: leader->own group, admin->'all') | 'all' | trackId | 'team:<id>'
  scoresFilter: 'all', // 'all' | 'graded' | 'pending'
  scoresSort: 'score_desc', // 'score_desc' | 'submitted_desc' | 'name_asc'
  scoresQuery: '',
  grade: null, // manager hydrateAttemptPayload
  gradeReturnTo: 'scores', // 'approval' | 'grading' | 'scores'
  gradingTask: null, // hydrateGradingTaskWorkspace
  gradingTaskId: '',
  gradingDrafts: {}, // `${attemptId}::${questionId}` -> { score: string, note: string }
  gradingGroupBy: 'question', // 'question' | 'attempt'
};

let monacoModPromise = null;
let activeEditor = null;
let toastTimer = null;
let toastHideTimer = null;
let modalCloseTimer = null;
let modalSessionToken = 0;
let clockOffsetMs = 0;
let countdownTimer = null;
let heartbeatTimer = null;
let briefGateTimer = null;
let saveTimers = new Map();

// Anti-switch guard runtime
let guardArmed = false;
let guardSettleTimer = null;
let guardGraceTimer = null;
let violationInFlight = false;
let guardListenersAttached = false;
let assetDownloadGraceUntil = 0;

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
    second: '2-digit',
    hour12: false,
  });
}

function formatMinuteDateTime(iso) {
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

function formatEntryWindowRange(startIso, endIso) {
  if (!startIso || !endIso) return '不限准入时间';
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '不限准入时间';
  const startDay = new Date(startMs).toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const endDay = new Date(endMs).toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const startHm = new Date(startMs).toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const endHm = new Date(endMs).toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return startDay === endDay
    ? `${startDay} ${startHm} – ${endHm}`
    : `${startDay} ${startHm} – ${endDay} ${endHm}`;
}

function currentServerNowMs() {
  return Date.now() + clockOffsetMs;
}

function resolveExamEntryState(exam, nowMs = currentServerNowMs()) {
  if (!exam?.hasEntryWindow || !exam.entryStartAt || !exam.entryEndAt) return 'unlimited';
  const startMs = Date.parse(exam.entryStartAt);
  const endMs = Date.parse(exam.entryEndAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'unlimited';
  if (nowMs < startMs) return 'upcoming';
  if (nowMs >= endMs) return 'closed';
  return 'open';
}

function toLocalDatetimeInputValue(msOrIso) {
  const ms = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function suggestedEntrySpanMinutes(meta) {
  const written = Math.max(1, Number(meta?.writtenDurationMin) || 60);
  const practical = meta?.hasPractical ? Math.max(0, Number(meta?.practicalDurationMin) || 90) : 0;
  return written + practical + 30;
}

function defaultEntryWindowLocalPair(meta) {
  const tenMin = 10 * 60_000;
  const startMs = Math.ceil((currentServerNowMs() + 2 * 60_000) / tenMin) * tenMin;
  const endMs = startMs + suggestedEntrySpanMinutes(meta) * 60_000;
  return {
    startLocal: toLocalDatetimeInputValue(startMs),
    endLocal: toLocalDatetimeInputValue(endMs),
  };
}

function renderEntryWindowFieldsHtml({ prefix, unlimited = false, startLocal = '', endLocal = '' }) {
  if (IS_GITPOLAR_ANDROID_APP) {
    return `
      <div class="exam-entry-app-note" data-entry-app-gated="1">
        <strong>App 端暂未同步准入时间发布</strong>
        <span>当前在 Gitpolar Android 客户端内发布考试默认按「不限准入时间」处理；如需限定具体日期与准入/硬截止收卷时间段，请在电脑浏览器网页端操作。</span>
      </div>
    `;
  }
  return `
    <div class="exam-entry-window-box" id="${esc(prefix)}-box">
      <div class="exam-entry-window-head">
        <div>
          <strong>准入与强制收卷时间段</strong>
          <div class="exam-muted" style="font-size:12px">选择具体日期与起止时刻；到达结束时刻后将对所有未交卷考生强制收卷</div>
        </div>
        <label class="exam-check">
          <input type="checkbox" id="${esc(prefix)}-unlimited" name="unlimitedEntryTime" ${unlimited ? 'checked' : ''}>
          <span>不限准入时间</span>
        </label>
      </div>
      <div class="exam-entry-window-inputs" id="${esc(prefix)}-inputs" ${unlimited ? 'hidden' : ''}>
        <div class="exam-field">
          <label for="${esc(prefix)}-start">准入开始时间（最早可开考）</label>
          <input type="datetime-local" class="exam-input" id="${esc(prefix)}-start" name="entryStartLocal" value="${esc(startLocal)}" ${unlimited ? 'disabled' : 'required'}>
        </div>
        <div class="exam-field">
          <label for="${esc(prefix)}-end">准入结束时间（入场截止 & 硬截止交卷）</label>
          <input type="datetime-local" class="exam-input" id="${esc(prefix)}-end" name="entryEndLocal" value="${esc(endLocal)}" ${unlimited ? 'disabled' : 'required'}>
        </div>
      </div>
    </div>
  `;
}

function bindEntryWindowFields(root, { prefix, getSpanMinutes }) {
  if (IS_GITPOLAR_ANDROID_APP) return { updateSuggestedSpan() {} };
  const unlimEl = root.querySelector(`#${prefix}-unlimited`);
  const inputsWrap = root.querySelector(`#${prefix}-inputs`);
  const startEl = root.querySelector(`#${prefix}-start`);
  const endEl = root.querySelector(`#${prefix}-end`);
  let endManuallyEdited = false;

  const syncUnlimited = () => {
    const unlim = Boolean(unlimEl?.checked);
    if (inputsWrap) inputsWrap.hidden = unlim;
    if (startEl) {
      startEl.disabled = unlim;
      startEl.required = !unlim;
    }
    if (endEl) {
      endEl.disabled = unlim;
      endEl.required = !unlim;
    }
  };
  unlimEl?.addEventListener('change', syncUnlimited);
  endEl?.addEventListener('input', () => { endManuallyEdited = true; });
  startEl?.addEventListener('change', () => {
    const sMs = Date.parse(startEl.value);
    const eMs = Date.parse(endEl?.value || '');
    if (!Number.isFinite(sMs)) return;
    if (!endManuallyEdited || !Number.isFinite(eMs) || eMs <= sMs) {
      const spanMin = Math.max(15, Number(getSpanMinutes?.()) || 120);
      if (endEl) endEl.value = toLocalDatetimeInputValue(sMs + spanMin * 60_000);
    }
  });
  syncUnlimited();
  return {
    updateSuggestedSpan() {
      if (endManuallyEdited || !startEl || !endEl) return;
      const sMs = Date.parse(startEl.value);
      if (!Number.isFinite(sMs)) return;
      const spanMin = Math.max(15, Number(getSpanMinutes?.()) || 120);
      endEl.value = toLocalDatetimeInputValue(sMs + spanMin * 60_000);
    },
  };
}

function collectEntryWindowPayload(root, prefix) {
  if (IS_GITPOLAR_ANDROID_APP) {
    return { ok: true, data: { unlimitedEntryTime: true, entryStartAt: null, entryEndAt: null } };
  }
  const unlimEl = root.querySelector(`#${prefix}-unlimited`);
  if (unlimEl?.checked) {
    return { ok: true, data: { unlimitedEntryTime: true, entryStartAt: null, entryEndAt: null } };
  }
  const startVal = String(root.querySelector(`#${prefix}-start`)?.value || '').trim();
  const endVal = String(root.querySelector(`#${prefix}-end`)?.value || '').trim();
  if (!startVal || !endVal) {
    toast('请选择准入开始与结束时间，或勾选「不限准入时间」');
    return { ok: false };
  }
  const startMs = Date.parse(startVal);
  const endMs = Date.parse(endVal);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    toast('准入时间格式无效，请重新选择');
    return { ok: false };
  }
  if (endMs <= startMs) {
    toast('准入结束时间必须晚于准入开始时间');
    root.querySelector(`#${prefix}-end`)?.focus();
    return { ok: false };
  }
  if (endMs - startMs < 60_000) {
    toast('准入时间段至少需要 1 分钟');
    return { ok: false };
  }
  return {
    ok: true,
    data: {
      unlimitedEntryTime: false,
      entryStartAt: new Date(startMs).toISOString(),
      entryEndAt: new Date(endMs).toISOString(),
    },
  };
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatDurationClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

async function api(path, { method = 'GET', data, keepalive = false } = {}) {
  const res = await fetch('/api/exams' + path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    keepalive,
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

function loadMonacoModule() {
  monacoModPromise ??= import('/exams/editor.js').catch((err) => {
    monacoModPromise = null;
    throw err;
  });
  return monacoModPromise;
}

function disposeActiveEditor() {
  if (activeEditor) {
    try {
      activeEditor.dispose();
    } catch {}
    activeEditor = null;
  }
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
  }, 180);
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
    <div class="exam-modal-box${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
      <div class="exam-modal-head">
        <strong>${esc(title)}</strong>
        <button type="button" class="exam-btn exam-btn-sm" data-modal-close>关闭</button>
      </div>
      <div class="exam-modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="exam-modal-foot">${footerHtml}</div>` : ''}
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

function openConfirmModal({ title, messageHtml, confirmText = '确认', confirmClass = 'exam-btn-primary', onConfirm }) {
  openModal({
    title,
    bodyHtml: `<div>${messageHtml}</div>`,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn ${confirmClass}" data-modal-ok>${esc(confirmText)}</button>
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
// Anti-Switch Guard (Active ONLY during Written Phase!)
// ---------------------------------------------------------------------------
function collectSectionDrafts(section) {
  if (!state.room) return {};
  const questions = section === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
  const out = {};
  for (const q of questions || []) {
    if (state.drafts[q.id] !== undefined) {
      out[q.id] = state.drafts[q.id];
    }
  }
  return out;
}

function sendBeaconViolation(reason) {
  if (!guardArmed || violationInFlight || state.room?.attempt?.status !== 'written') return;
  const attemptId = state.room.attempt.id;
  // Keep beacon/keepalive body tiny (< 64 KiB Fetch keepalive limit) so termination never gets dropped.
  const tinyPayload = JSON.stringify({
    reason,
    detail: `浏览器触发 ${reason}`,
  });
  const url = `/api/exams/attempts/${encodeURIComponent(attemptId)}/violation`;
  let sent = false;
  try {
    sent = Boolean(navigator.sendBeacon?.(url, new Blob([tinyPayload], { type: 'text/plain' })));
  } catch {
    sent = false;
  }
  if (!sent) {
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: tinyPayload,
    }).catch(() => {});
  }
}

async function triggerViolation(reason, detail) {
  if (!guardArmed || violationInFlight || state.room?.attempt?.status !== 'written') return;
  violationInFlight = true;
  clearTimeout(guardGraceTimer);
  const attemptId = state.room.attempt.id;
  const drafts = collectSectionDrafts('written');
  disarmWrittenGuard();

  try {
    // Use normal POST (no 64 KiB keepalive cap) so large written drafts save cleanly before termination.
    const res = await api(`/attempts/${encodeURIComponent(attemptId)}/violation`, {
      method: 'POST',
      data: { reason, detail, drafts },
    });
    if (res.terminated && res.payload) {
      document.exitFullscreen?.().catch(() => {});
      applyRoomPayload(res.payload);
      render();
      toast('检测到切屏或退出全屏，笔试已强制结束并自动交卷。', 6000);
    } else if (!res.ignored && !res.terminated) {
      toast(`警告：已记录第 ${res.violationCount} 次切屏（达到 ${state.room.exam.maxViolations} 次将立即强制交卷）`, 5000);
      state.room.attempt.violationCount = res.violationCount;
      state.needsFullscreenGate = !document.fullscreenElement;
      render();
      if (!state.needsFullscreenGate) armWrittenGuard();
    }
  } catch (err) {
    // Fallback tiny keepalive violation signal if the full request failed.
    await fetch(`/api/exams/attempts/${encodeURIComponent(attemptId)}/violation`, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, detail }),
    }).catch(() => {});
    toast(err.message || '切屏上报失败');
    await openAttempt(attemptId);
  } finally {
    violationInFlight = false;
  }
}

function scheduleViolation(reason, detail) {
  if (!guardArmed || violationInFlight || state.room?.attempt?.status !== 'written') return;
  const graceMs = Number(state.room?.exam?.graceMs || 0);
  if (graceMs <= 0) {
    void triggerViolation(reason, detail);
    return;
  }
  clearTimeout(guardGraceTimer);
  guardGraceTimer = setTimeout(() => {
    const stillOut = document.hidden || !document.hasFocus() || !document.fullscreenElement;
    if (stillOut && guardArmed && !violationInFlight) {
      void triggerViolation(reason, detail);
    }
  }, graceMs);
}

function onVisibilityChange() {
  if (guardArmed && document.hidden) {
    scheduleViolation('tab_hidden', '浏览器页面进入后台或切换了标签页');
  }
}

function onWindowBlur() {
  if (!guardArmed) return;
  if (Date.now() < assetDownloadGraceUntil) return;
  // Delay briefly to avoid transient internal focus handoff (e.g. Edge Mini Menu / Windows IME popup).
  setTimeout(() => {
    if (guardArmed && Date.now() >= assetDownloadGraceUntil && !document.hasFocus()) {
      scheduleViolation('window_blur', '浏览器窗口失去焦点或切换到其他软件');
    }
  }, 150);
}

function onFullscreenChange() {
  if (guardArmed && !document.fullscreenElement) {
    scheduleViolation('fullscreen_exit', '考场页面退出了全屏模式');
  }
}

function onPageHide() {
  if (guardArmed) {
    sendBeaconViolation('page_leave');
  }
}

function onContextMenu(e) {
  if (guardArmed) e.preventDefault();
}

function onKeyDownGuard(e) {
  if (!guardArmed) return;
  const key = String(e.key || '').toLowerCase();
  if (key === 'f12' || ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c'].includes(key)) || ((e.ctrlKey || e.metaKey) && key === 'u')) {
    e.preventDefault();
    toast('笔试阶段禁止打开开发者工具或查看源码。');
  }
}

function ensureGuardListeners() {
  if (guardListenersAttached) return;
  guardListenersAttached = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('contextmenu', onContextMenu);
  document.addEventListener('keydown', onKeyDownGuard, true);
}

function armWrittenGuard(settleMs = 450) {
  ensureGuardListeners();
  clearTimeout(guardSettleTimer);
  clearTimeout(guardGraceTimer);
  guardArmed = false;
  document.body.classList.add('exam-focus-mode');
  guardSettleTimer = setTimeout(() => {
    if (state.view === 'room' && state.room?.attempt?.status === 'written' && !state.needsFullscreenGate) {
      guardArmed = true;
    }
  }, settleMs);
}

function disarmWrittenGuard() {
  guardArmed = false;
  clearTimeout(guardSettleTimer);
  clearTimeout(guardGraceTimer);
  document.body.classList.remove('exam-focus-mode');
}

function stopRoomTimers() {
  clearInterval(countdownTimer);
  clearInterval(heartbeatTimer);
  clearInterval(briefGateTimer);
  countdownTimer = null;
  heartbeatTimer = null;
  briefGateTimer = null;
  for (const t of saveTimers.values()) clearTimeout(t);
  saveTimers.clear();
}

// ---------------------------------------------------------------------------
// Room state hydration & timers
// ---------------------------------------------------------------------------
function applyRoomPayload(payload) {
  const switchedAttempt = state.lastAttemptId !== payload.attempt.id;
  if (switchedAttempt) {
    state.lastAttemptId = payload.attempt.id;
    state.drafts = {};
    state.codeBuffers = {};
    state.codeStdin = {};
    state.lastCompileResult = {};
    state.lastRunResult = {};
    state.lastCodeAction = {};
    state.saveStatus = '';
  }
  state.room = payload;
  clockOffsetMs = Date.parse(payload.serverNow) - Date.now();
  const isEnded = ['submitted', 'terminated_violation'].includes(payload.attempt.status);
  const prevDrafts = switchedAttempt ? {} : state.drafts;
  state.drafts = {};
  for (const [qid, a] of Object.entries(payload.answers || {})) {
    state.drafts[qid] = cloneData(a.answer || {}, {});
  }
  const allQs = [...(payload.writtenQuestions || []), ...(payload.practicalQuestions || [])];
  for (const q of allQs) {
    if (!state.drafts[q.id] && prevDrafts[q.id] && !isEnded) {
      state.drafts[q.id] = prevDrafts[q.id];
    }
    if (q.type === 'code') {
      const langs = q.config?.allowedLanguages || ['c', 'python'];
      const cur = state.drafts[q.id];
      if (cur && typeof cur.code === 'string') {
        const lang = cur.language && langs.includes(cur.language) ? cur.language : langs[0];
        const template = q.config?.starterCode?.[lang] || '';
        const qFrozen = isEnded || (q.section === 'written' && payload.attempt.writtenFrozen);
        const extracted = extractDisplayAndRanges(template, cur.code, { allowLegacyFallback: qFrozen });
        state.drafts[q.id] = { language: lang, code: extracted.text };
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [lang]: extracted.text };
      }
      if (state.codeStdin[q.id] === undefined) {
        state.codeStdin[q.id] = q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
      }
    }
  }
  if (payload.attempt.status === 'practical') {
    state.roomTab = payload.practicalQuestions?.length ? 'practical' : 'written';
  } else if (payload.attempt.status === 'written') {
    state.roomTab = 'written';
  } else {
    if (!['written', 'practical'].includes(state.roomTab)) state.roomTab = 'written';
    if (state.roomTab === 'practical' && !payload.practicalQuestions?.length) state.roomTab = 'written';
  }
  const activeList = state.roomTab === 'practical' ? payload.practicalQuestions : payload.writtenQuestions;
  if (!activeList?.some((q) => q.id === state.currentQId)) {
    state.currentQId = activeList?.[0]?.id || payload.writtenQuestions?.[0]?.id || payload.practicalQuestions?.[0]?.id || '';
  }
}

function startRoomTimers() {
  stopRoomTimers();
  const attempt = state.room?.attempt;
  if (!attempt || !['written', 'practical'].includes(attempt.status)) return;

  const updateClock = () => {
    const el = document.querySelector('#exam-countdown');
    if (!el || !state.room) return;
    const deadlineIso = state.room.attempt.status === 'written'
      ? state.room.attempt.writtenDeadlineAt
      : state.room.attempt.practicalDeadlineAt;
    if (!deadlineIso) {
      el.textContent = '--:--';
      return;
    }
    const serverNowMs = Date.now() + clockOffsetMs;
    const remainMs = Date.parse(deadlineIso) - serverNowMs;
    el.textContent = formatDurationClock(remainMs);
    el.classList.toggle('warn', remainMs <= 5 * 60_000 && remainMs > 60_000);
    el.classList.toggle('danger', remainMs <= 60_000);
    if (remainMs <= 0) {
      stopRoomTimers();
      disarmWrittenGuard();
      void openAttempt(state.room.attempt.id);
    }
  };
  updateClock();
  countdownTimer = setInterval(updateClock, 1000);

  heartbeatTimer = setInterval(async () => {
    if (state.view !== 'room' || !state.room) return;
    try {
      const hb = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/heartbeat`, { method: 'POST', data: {} });
      clockOffsetMs = Date.parse(hb.serverNow) - Date.now();
      if (hb.writtenDeadlineAt !== undefined) state.room.attempt.writtenDeadlineAt = hb.writtenDeadlineAt;
      if (hb.practicalDeadlineAt !== undefined) state.room.attempt.practicalDeadlineAt = hb.practicalDeadlineAt;
      if (hb.hardDeadlineAt !== undefined && state.room.exam) {
        state.room.exam.entryEndAt = hb.hardDeadlineAt;
        state.room.exam.hasEntryWindow = Boolean(state.room.exam.entryStartAt && hb.hardDeadlineAt);
      }
      if (hb.status !== state.room.attempt.status) {
        disarmWrittenGuard();
        await openAttempt(state.room.attempt.id);
      }
    } catch {
      // Ignore transient heartbeat errors.
    }
  }, 20_000);
}

function scheduleSaveAnswer(questionId, answerObj) {
  state.drafts[questionId] = answerObj;
  const statusEl = document.querySelector('#exam-save-status');
  if (statusEl) statusEl.textContent = '正在保存…';
  clearTimeout(saveTimers.get(questionId));
  saveTimers.set(questionId, setTimeout(async () => {
    saveTimers.delete(questionId);
    if (!state.room) return;
    try {
      await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/answers/${encodeURIComponent(questionId)}`, {
        method: 'PUT',
        data: { answer: answerObj },
      });
      const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      state.saveStatus = `已自动保存 ${stamp}`;
      const el = document.querySelector('#exam-save-status');
      if (el) el.textContent = state.saveStatus;
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (err.status === 409) {
        toast(err.message);
        await openAttempt(state.room.attempt.id);
      } else {
        toast('自动保存失败：' + err.message);
      }
    }
  }, 600));
}

function isQuestionAnswered(q) {
  const ans = state.drafts[q.id];
  if (q.type === 'file_upload') {
    const files = (state.room?.files || []).filter((f) => f.questionId === q.id);
    return files.length > 0;
  }
  if (!ans) return false;
  if (q.type === 'single_choice') return Boolean(ans.selected);
  if (q.type === 'multiple_choice') return Array.isArray(ans.selected) && ans.selected.length > 0;
  if (q.type === 'true_false') return ans.selected === true || ans.selected === false;
  if (q.type === 'fill_blank') return Array.isArray(ans.blanks) && ans.blanks.some((v) => String(v || '').trim().length > 0);
  if (q.type === 'short_answer') return Boolean(String(ans.text || '').trim());
  if (q.type === 'code') {
    const langs = q.config?.allowedLanguages || ['c', 'python'];
    const curLang = langs.includes(ans.language) ? ans.language : langs[0];
    const template = q.config?.starterCode?.[curLang] || '';
    return isScaffoldCodeAnswered(template, ans.code || '');
  }
  return false;
}

function updateNavButtonsAnsweredState() {
  if (!state.room) return;
  const list = state.roomTab === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
  for (const q of list || []) {
    const btn = document.querySelector(`[data-q-jump="${q.id}"]`);
    if (btn) btn.classList.toggle('answered', isQuestionAnswered(q));
  }
}

// ---------------------------------------------------------------------------
// Persistent Workspace Shell & Motion Helpers (Publish / Author / Approval / Grading / Scores)
// ---------------------------------------------------------------------------
const SHELL_TAB_ORDER = { publish: 0, author: 1, approval: 2, grading: 3, scores: 4 };

function clearDeletedExamCaches(examId) {
  if (state.lobby?.exams) {
    state.lobby.exams = state.lobby.exams.filter((e) => e.id !== examId);
  }
  if (state.authorCenter?.papers) {
    for (const p of state.authorCenter.papers) {
      if (Array.isArray(p.publishedExams) && p.publishedExams.some((ex) => ex.id === examId)) {
        p.publishedExams = p.publishedExams.filter((ex) => ex.id !== examId);
        p.publishedCount = p.publishedExams.length;
      }
    }
  }
  if (state.builder?.paper?.publishedExams?.some((ex) => ex.id === examId)) {
    state.builder.paper.publishedExams = state.builder.paper.publishedExams.filter((ex) => ex.id !== examId);
    state.builder.paper.publishedCount = state.builder.paper.publishedExams.length;
  }
  if (state.approvalCenter?.managedExams) {
    state.approvalCenter.managedExams = state.approvalCenter.managedExams.filter((e) => e.id !== examId);
    if (state.approvalCenter.selectedExamId === examId) state.approvalCenter.selectedExamId = '';
  }
  if (state.approvalData?.exam?.id === examId) state.approvalData = null;
  if (state.gradingCenter?.managedExams) {
    state.gradingCenter.managedExams = state.gradingCenter.managedExams.filter((e) => e.id !== examId);
    if (state.gradingCenter.selectedExamId === examId) state.gradingCenter.selectedExamId = '';
  }
  if (state.gradingData?.exam?.id === examId) state.gradingData = null;
  if (state.scoresCenter?.managedExams) {
    state.scoresCenter.managedExams = state.scoresCenter.managedExams.filter((e) => e.id !== examId);
    if (state.scoresCenter.selectedExamId === examId) state.scoresCenter.selectedExamId = '';
  }
  if (state.scoresData?.exam?.id === examId) state.scoresData = null;
}

function clearDeletedPaperCaches(paperId) {
  if (state.authorCenter?.papers) {
    state.authorCenter.papers = state.authorCenter.papers.filter((p) => p.id !== paperId);
    if (state.authorCenter.selectedPaperId === paperId) state.authorCenter.selectedPaperId = '';
  }
  if (state.builder?.paper?.id === paperId) state.builder = null;
  if (state.lobby?.exams) {
    for (const ex of state.lobby.exams) {
      if (ex.paperId === paperId) {
        ex.paperId = '';
        ex.hasSourcePaper = false;
      }
    }
  }
}

function confirmDeleteExam(exam, onDeleted) {
  const totalCandidates = Number(exam?.stats?.total || 0);
  openConfirmModal({
    title: `删除考试「${exam.title}」？`,
    messageHtml: `
      <p style="margin-bottom:8px">此操作将永久删除该场已发布考试的考生作答记录、上传的实机文件及关联的阅卷任务，且<strong>不可恢复</strong>。</p>
      ${exam.hasSourcePaper
        ? `<div class="exam-handoff-banner" style="margin-bottom:${totalCandidates > 0 ? '8px' : '0'}"><span><strong>试卷已独立隔离：</strong>删除本场考试不会影响「编写试题」中的源试卷与题目，你随时可以重新发布。</span></div>`
        : `<p class="exam-muted" style="margin-bottom:${totalCandidates > 0 ? '8px' : '0'}">提示：本场考试未关联试卷库中的源试卷，如需保留题目模板，可先取消并点击卡片上的「存为试卷」。</p>`}
      ${totalCandidates > 0 ? `<div class="exam-handoff-banner tone-amber" style="margin-bottom:0"><span><strong>注意：</strong>当前已有 <strong>${totalCandidates}</strong> 名考生参加过本场考试，删除后成绩与答卷将同步清空。</span></div>` : ''}
    `,
    confirmText: '确认删除考试',
    confirmClass: 'exam-btn-danger',
    async onConfirm() {
      await api(`/${encodeURIComponent(exam.id)}`, { method: 'DELETE' });
      clearDeletedExamCaches(exam.id);
      toast(exam.hasSourcePaper ? `已删除考试「${exam.title}」（源试卷保留在「编写试题」中）` : `已删除考试「${exam.title}」`);
      await onDeleted?.();
    },
  });
}

function confirmDeletePaper(paper, onDeleted) {
  const publishedCount = Number(paper?.publishedCount || 0);
  openConfirmModal({
    title: `删除试卷「${paper.title}」？`,
    messageHtml: `
      <p style="margin-bottom:8px">此操作将永久删除试卷库中的该份试卷模板及全部题目、参考附件，且<strong>不可恢复</strong>。</p>
      ${publishedCount > 0
        ? `<div class="exam-handoff-banner" style="margin-bottom:0"><span><strong>已发布考试不受影响：</strong>此前由本试卷发布到「考试发布」的 <strong>${publishedCount}</strong> 场考试持有独立试题快照，考生答卷、审批与成绩均会完整保留。</span></div>`
        : ''}
    `,
    confirmText: '确认删除试卷',
    confirmClass: 'exam-btn-danger',
    async onConfirm() {
      await api(`/papers/${encodeURIComponent(paper.id)}`, { method: 'DELETE' });
      clearDeletedPaperCaches(paper.id);
      toast(`已删除试卷「${paper.title}」`);
      await onDeleted?.();
    },
  });
}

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
      <div class="exam-skeleton-box" style="height:44px;margin-bottom:16px"></div>
      <div class="exam-skeleton-grid">
        <div class="exam-skeleton-box" style="height:220px"></div>
        <div class="exam-skeleton-box" style="height:220px"></div>
      </div>
    `;
  }
  return `
    <div class="exam-skeleton-box" style="height:52px;margin-bottom:16px"></div>
    <div class="exam-skeleton-kpis">
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
    </div>
    <div class="exam-skeleton-box" style="height:240px"></div>
  `;
}

function setStageContent(stage, html, animate = true, dir = state.stageDir) {
  if (!stage) return;
  stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
  stage.innerHTML = html;
  if (animate) {
    void stage.offsetWidth;
    const cls = dir === 'from-right' ? 'is-enter-right' : (dir === 'from-left' ? 'is-enter-left' : 'is-enter-fade');
    stage.classList.add(cls);
    stage.addEventListener('animationend', (ev) => {
      if (ev.target === stage) {
        stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
      }
    }, { once: true });
  }
}

function runSafeNav(promiseFactory, activeTab = 'publish') {
  Promise.resolve().then(promiseFactory).catch((err) => {
    const msg = err?.message || '页面加载异常，请重试';
    toast(msg, 4500);
    const stage = app.querySelector('#exam-stage');
    if (stage && stage.querySelector('.exam-skeleton-box')) {
      setStageContent(stage, `
        <div class="exam-empty">
          <p><strong>加载失败</strong></p>
          <p class="exam-muted">${esc(msg)}</p>
          <button type="button" class="exam-btn exam-btn-primary" data-exam-nav-retry>重新加载</button>
        </div>
      `, false);
      stage.querySelector('[data-exam-nav-retry]')?.addEventListener('click', () => {
        if (activeTab === 'author') runSafeNav(() => openBuilder(), 'author');
        else if (activeTab === 'approval') runSafeNav(() => openApproval(), 'approval');
        else if (activeTab === 'grading') runSafeNav(() => openGrading(), 'grading');
        else if (activeTab === 'scores') runSafeNav(() => openScores(), 'scores');
        else runSafeNav(() => openLobby(), 'publish');
      });
    }
  });
}

function mountWorkspaceShell(activeTab, permissions, actionsHtml = '') {
  if (permissions) state.shellPermissions = permissions;
  const perms = permissions || state.shellPermissions || {};
  const canAccessAuthor = Boolean(perms.canAccessAuthor ?? perms.canManageAny);
  const canAccessApproval = Boolean(perms.canAccessApproval);
  const canAccessGrading = Boolean(perms.canAccessGrading);
  const canAccessScores = Boolean(perms.canAccessScores ?? perms.canManageAny);
  const showTabs = canAccessAuthor || canAccessApproval || canAccessGrading || canAccessScores;
  const approvalPending = Number(perms.approvalPendingCount ?? perms.pendingApprovalTotal ?? 0);
  const gradingPending = Number(perms.gradingPendingCount ?? perms.openGradingTasksCount ?? 0);

  const tabDefs = [{ kind: 'publish', label: '考试发布', iconName: 'book', count: 0, tone: '' }];
  if (canAccessAuthor) {
    tabDefs.push({
      kind: 'author',
      label: '编写试题',
      iconName: 'pencil',
      count: 0,
      tone: '',
    });
  }
  if (canAccessApproval) {
    tabDefs.push({
      kind: 'approval',
      label: '考卷审批',
      iconName: 'shield-check',
      count: approvalPending,
      tone: approvalPending > 0 ? 'is-alert' : '',
    });
  }
  if (canAccessGrading) {
    tabDefs.push({
      kind: 'grading',
      label: '阅卷中心',
      iconName: 'tasklist',
      count: gradingPending,
      tone: gradingPending > 0 ? 'is-accent' : '',
    });
  }
  if (canAccessScores) {
    tabDefs.push({
      kind: 'scores',
      label: '成绩汇总',
      iconName: 'graph',
      count: 0,
      tone: '',
    });
  }
  const tabsSignature = showTabs ? tabDefs.map((t) => t.kind).join(',') : 'none';

  let shell = app.querySelector('[data-exam-shell]');
  if (!shell || shell.dataset.tabsSig !== tabsSignature) {
    app.innerHTML = `
      <div class="exam-shell" data-exam-shell data-tabs-sig="${esc(tabsSignature)}">
        <header class="exam-page-head${showTabs ? '' : ' no-tabs'}">
          <div class="exam-page-title-wrap">
            <h1>${icon('shield-check')}在线考试</h1>
          </div>
          <div class="exam-page-actions" id="exam-shell-actions">${actionsHtml}</div>
        </header>
        ${showTabs ? `
          <nav class="exam-nav-tabs" role="tablist" aria-label="在线考试功能分区">
            ${tabDefs.map((t) => `
              <button type="button" role="tab" class="exam-nav-tab" data-kind="${esc(t.kind)}" aria-selected="${String(activeTab === t.kind)}">
                ${icon(t.iconName)}<span>${esc(t.label)}</span>${t.count > 0 ? `<span class="exam-nav-counter ${t.tone}" data-tab-counter="${esc(t.kind)}">${t.count}</span>` : `<span class="exam-nav-counter" data-tab-counter="${esc(t.kind)}" hidden>0</span>`}
              </button>
            `).join('')}
          </nav>
        ` : ''}
        <div class="exam-stage" id="exam-stage"></div>
      </div>
    `;
    shell = app.querySelector('[data-exam-shell]');
    shell.querySelectorAll('.exam-nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.kind;
        if (target === 'publish' && state.view !== 'lobby') runSafeNav(() => openLobby(), 'publish');
        else if (target === 'author' && state.view !== 'builder') runSafeNav(() => openBuilder(), 'author');
        else if (target === 'approval' && state.view !== 'approval') runSafeNav(() => openApproval(), 'approval');
        else if (target === 'grading' && state.view !== 'grading') runSafeNav(() => openGrading(), 'grading');
        else if (target === 'scores' && state.view !== 'scores') runSafeNav(() => openScores(), 'scores');
      });
    });
  } else {
    // Keep .exam-nav-tabs mounted in place so /ui/motion.js glides the orange underline cleanly!
    const actionsEl = shell.querySelector('#exam-shell-actions');
    if (actionsEl) actionsEl.innerHTML = actionsHtml;
    const tabsByKind = new Map(tabDefs.map((t) => [t.kind, t]));
    shell.querySelectorAll('.exam-nav-tab').forEach((btn) => {
      const k = btn.dataset.kind;
      btn.setAttribute('aria-selected', String(k === activeTab));
      const def = tabsByKind.get(k);
      const badge = btn.querySelector('[data-tab-counter]');
      if (badge && def) {
        if (def.count > 0) {
          badge.hidden = false;
          badge.textContent = String(def.count);
          badge.className = `exam-nav-counter ${def.tone}`;
        } else {
          badge.hidden = true;
        }
      }
    });
  }

  return shell.querySelector('#exam-stage');
}

// ---------------------------------------------------------------------------
// Navigation / Route Loader
// ---------------------------------------------------------------------------
async function openLobby() {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.stageDir = computeStageDir('publish');
  state.view = 'lobby';
  state.room = null;
  state.needsFullscreenGate = false;
  if (location.hash && location.hash !== '#/lobby') {
    history.replaceState(null, '', '#/lobby');
  }
  const hadCache = Boolean(state.lobby);
  if (hadCache) {
    renderLobby(true);
  } else if (state.shellPermissions) {
    const stage = mountWorkspaceShell('publish', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('cards'), true);
  } else {
    app.innerHTML = renderStageSkeleton('cards');
  }
  const fresh = await api('');
  if (seq !== state.navSeq) return;
  if (fresh.serverNow) clockOffsetMs = Date.parse(fresh.serverNow) - Date.now();
  state.lobby = fresh;
  state.shellPermissions = fresh.permissions;
  renderLobby(!hadCache);
}

async function openBrief(examId) {
  ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'brief';
  history.replaceState(null, '', `#/exam/${encodeURIComponent(examId)}`);
  app.innerHTML = '<p class="exam-loading" role="status">正在加载考前须知…</p>';
  const res = await api(`/${encodeURIComponent(examId)}`);
  if (res.serverNow) clockOffsetMs = Date.parse(res.serverNow) - Date.now();
  state.briefExam = res.exam;
  if (res.exam.myAttempt && ['practical', 'submitted', 'terminated_violation'].includes(res.exam.myAttempt.status)) {
    if (IS_GITPOLAR_ANDROID_APP && res.exam.hasEntryWindow && res.exam.myAttempt.status === 'practical') {
      render();
      return;
    }
    return openAttempt(res.exam.myAttempt.id);
  }
  render();
}

async function startAndEnterExam(examId) {
  ++state.navSeq;
  let fsOk = true;
  let enteredFsHere = false;
  const hasWritten = (state.briefExam?.writtenCount ?? 1) > 0;
  if (hasWritten && !document.fullscreenElement && document.documentElement.requestFullscreen) {
    try {
      await document.documentElement.requestFullscreen();
      enteredFsHere = true;
    } catch {
      fsOk = false;
    }
  }
  let payload;
  try {
    payload = await api(`/${encodeURIComponent(examId)}/start`, { method: 'POST', data: {} });
  } catch (err) {
    if (enteredFsHere && document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    throw err;
  }
  state.view = 'room';
  history.replaceState(null, '', `#/attempt/${encodeURIComponent(payload.attempt.id)}`);
  applyRoomPayload(payload);
  state.needsFullscreenGate = payload.attempt.status === 'written' && !fsOk && !document.fullscreenElement;
  render();
  startRoomTimers();
  if (payload.attempt.status === 'written' && !state.needsFullscreenGate) {
    armWrittenGuard(500);
  } else {
    disarmWrittenGuard();
  }
}

async function openAttempt(attemptId) {
  ++state.navSeq;
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'room';
  history.replaceState(null, '', `#/attempt/${encodeURIComponent(attemptId)}`);
  app.innerHTML = '<p class="exam-loading" role="status">正在载入考卷…</p>';
  const payload = await api(`/attempts/${encodeURIComponent(attemptId)}`);
  applyRoomPayload(payload);
  state.needsFullscreenGate = payload.attempt.status === 'written' && !document.fullscreenElement;
  render();
  startRoomTimers();
  if (payload.attempt.status === 'written' && !state.needsFullscreenGate) {
    armWrittenGuard(500);
  } else {
    disarmWrittenGuard();
  }
}

function builderRenderSignature(center, builder) {
  try {
    return JSON.stringify({
      selectedPaperId: center?.selectedPaperId || '',
      papers: (center?.papers || []).map((p) => [p.id, p.title, p.updatedAt, p.writtenCount, p.practicalCount, p.publishedCount]),
      paper: builder?.paper || null,
      questions: builder?.questions || [],
    });
  } catch {
    return '';
  }
}

async function openBuilder(selectedPaperId = '', { legacyExamFallback = false, forceRender = false } = {}) {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'builder';
  const prevSelectedId = state.authorCenter?.selectedPaperId || state.builder?.paper?.id || '';
  state.stageDir = switchingTab ? computeStageDir('author') : 'fade';
  state.view = 'builder';
  const targetHash = selectedPaperId ? `#/paper/${encodeURIComponent(selectedPaperId)}` : '#/author';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const hasCachedAuthorPerm = Boolean(state.shellPermissions?.canAccessAuthor ?? state.shellPermissions?.canManageAny);
  const canPaintCached = Boolean(
    hasCachedAuthorPerm
    && state.authorCenter
    && (!selectedPaperId || state.builder?.paper?.id === selectedPaperId),
  );
  let paintedCachedSig = '';
  if (switchingTab) {
    if (canPaintCached) {
      state.builderFormDirty = false;
      renderBuilder(true);
      paintedCachedSig = builderRenderSignature(state.authorCenter, state.builder);
    } else if (hasCachedAuthorPerm) {
      const stage = mountWorkspaceShell('author', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/author-center');
    if (seq !== state.navSeq) return;
    state.authorCenter = center;
    state.shellPermissions = center.permissions;
    const papers = center.papers || [];
    let chosenId = selectedPaperId;
    if (chosenId && !papers.some((p) => p.id === chosenId)) {
      let check = null;
      try {
        check = await api(`/papers/${encodeURIComponent(chosenId)}`);
      } catch (paperErr) {
        if (seq !== state.navSeq) return;
        if (legacyExamFallback && paperErr.status === 404) {
          // Support legacy #/manage/:examId deep links by resolving the published exam's source paper.
          const legacyExam = await api(`/${encodeURIComponent(chosenId)}?manage=1`).catch(() => null);
          if (seq !== state.navSeq) return;
          if (legacyExam?.exam?.hasSourcePaper && legacyExam.exam.paperId) {
            return openBuilder(legacyExam.exam.paperId);
          }
          if (legacyExam?.exam?.canManage) {
            const stage = mountWorkspaceShell('author', center.permissions, '');
            setStageContent(stage, `
              <div class="exam-empty">
                <p><strong>考试「${esc(legacyExam.exam.title)}」尚未关联试卷库模板</strong></p>
                <p class="exam-muted">已发布考试与「编写试题」试卷库已独立隔离。你可以将本场考试的试题快照另存为新试卷进行编辑，或返回「考试发布」大厅。</p>
                <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
                  <button type="button" class="exam-btn exam-btn-primary" id="legacy-save-as-paper">另存为试卷并编辑</button>
                  <button type="button" class="exam-btn" id="legacy-back-lobby">返回「考试发布」</button>
                </div>
              </div>
            `, true);
            stage.querySelector('#legacy-back-lobby')?.addEventListener('click', () => openLobby());
            stage.querySelector('#legacy-save-as-paper')?.addEventListener('click', async (ev) => {
              const b = ev.currentTarget;
              b.disabled = true;
              try {
                const res = await api(`/${encodeURIComponent(legacyExam.exam.id)}/save-as-paper`, { method: 'POST', data: {} });
                toast(`已保存为试卷「${res.paper.title}」`);
                await openBuilder(res.paper.id);
              } catch (saveErr) {
                toast(saveErr.message);
                b.disabled = false;
              }
            });
            return;
          }
        }
        if (paperErr.status === 404) {
          toast('原试卷不存在或已被删除，已切换至试卷库。');
          chosenId = '';
        } else {
          throw paperErr;
        }
      }
      if (seq !== state.navSeq) return;
      if (check) {
        if (!check?.paper?.canManage || !Array.isArray(check?.questions)) {
          const err = new Error('只有管理员或本组组长可以编辑该试卷。');
          err.status = 403;
          throw err;
        }
        state.authorCenter.selectedPaperId = chosenId;
        state.builder = check;
      }
    }
    if (!chosenId || !state.builder || state.authorCenter.selectedPaperId !== chosenId) {
      if (!chosenId) {
        chosenId = (prevSelectedId && papers.some((p) => p.id === prevSelectedId))
          ? prevSelectedId
          : (papers[0]?.id || '');
      }
      state.authorCenter.selectedPaperId = chosenId;
      if (chosenId) {
        const data = await api(`/papers/${encodeURIComponent(chosenId)}`);
        if (seq !== state.navSeq) return;
        if (!data?.paper?.canManage || !Array.isArray(data?.questions)) {
          const err = new Error('只有管理员或本组组长可以编辑该试卷。');
          err.status = 403;
          throw err;
        }
        state.builder = data;
        if (selectedPaperId && selectedPaperId !== chosenId) {
          history.replaceState(null, '', `#/paper/${encodeURIComponent(chosenId)}`);
        }
      } else {
        if (location.hash !== '#/author') history.replaceState(null, '', '#/author');
        state.builder = null;
      }
    }
    const switchedPaper = !switchingTab && Boolean(selectedPaperId && prevSelectedId && selectedPaperId !== prevSelectedId);
    if (canPaintCached && switchingTab && !forceRender) {
      const freshSig = builderRenderSignature(state.authorCenter, state.builder);
      const userBusyInBuilder = !modalRoot.hidden || Boolean(state.builderFormDirty);
      if (freshSig === paintedCachedSig || userBusyInBuilder) {
        const shell = app.querySelector('[data-exam-shell]');
        if (shell && center.permissions) {
          const ap = Number(center.permissions.approvalPendingCount ?? center.permissions.pendingApprovalTotal ?? 0);
          const gp = Number(center.permissions.gradingPendingCount ?? center.permissions.openGradingTasksCount ?? 0);
          const apBadge = shell.querySelector('[data-tab-counter="approval"]');
          if (apBadge) {
            apBadge.hidden = !(ap > 0);
            if (ap > 0) { apBadge.textContent = String(ap); apBadge.className = 'exam-nav-counter is-alert'; }
          }
          const gpBadge = shell.querySelector('[data-tab-counter="grading"]');
          if (gpBadge) {
            gpBadge.hidden = !(gp > 0);
            if (gp > 0) { gpBadge.textContent = String(gp); gpBadge.className = 'exam-nav-counter is-accent'; }
          }
        }
        return;
      }
    }
    renderBuilder(!canPaintCached || switchedPaper);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      state.authorCenter = null;
      state.builder = null;
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权进入编写试题</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员或本组组长可以编写与编辑试卷。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => runSafeNav(() => openLobby(), 'publish'));
      return;
    }
    if (canPaintCached && switchingTab) {
      toast(err.message || '刷新试卷数据失败，当前显示本地缓存内容');
      return;
    }
    throw err;
  }
}

async function openApproval(selectedExamId = '', showHistory = false) {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'approval';
  const prevSelectedId = state.approvalCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('approval') : 'fade';
  state.view = 'approval';
  const targetHash = selectedExamId ? `#/approval/${encodeURIComponent(selectedExamId)}` : '#/approval';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.approvalCenter
    && (!selectedExamId || state.approvalData?.exam?.id === selectedExamId)
    && (!state.approvalData || state.approvalData.showHistory === showHistory),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderApproval(true);
    } else if (state.shellPermissions?.canAccessApproval) {
      const stage = mountWorkspaceShell('approval', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/approval-center');
    if (seq !== state.navSeq) return;
    state.approvalCenter = center;
    state.shellPermissions = center.permissions;
    if (center.managedExams.length > 0) {
      let chosenId = selectedExamId || prevSelectedId || '';
      if (chosenId && !center.managedExams.some((e) => e.id === chosenId)) {
        toast('你无权审批该场考试，已切换至你负责的考试。');
        chosenId = '';
      }
      if (!chosenId) {
        const withPending = center.managedExams.find((e) => Number(e.stats?.pendingApproval || 0) > 0);
        chosenId = (withPending || center.managedExams[0]).id;
      }
      state.approvalCenter.selectedExamId = chosenId;
      const data = await api(`/${encodeURIComponent(chosenId)}/attempts${showHistory ? '?history=1' : ''}`);
      if (seq !== state.navSeq) return;
      state.approvalData = { ...data, showHistory };
    } else {
      if (selectedExamId) history.replaceState(null, '', '#/approval');
      state.approvalData = null;
    }
    const switchedExam = !switchingTab && Boolean(selectedExamId && prevSelectedId && selectedExamId !== prevSelectedId);
    renderApproval(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问考卷审批</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员和组长才能进入考卷审批。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => openLobby());
      return;
    }
    throw err;
  }
}

async function openGrading(selectedExamId = '') {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'grading';
  const prevSelectedId = state.gradingCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('grading') : 'fade';
  state.view = 'grading';
  const targetHash = selectedExamId ? `#/grading/${encodeURIComponent(selectedExamId)}` : '#/grading';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.gradingCenter
    && (!selectedExamId || state.gradingData?.exam?.id === selectedExamId),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderGrading(true);
    } else if (state.shellPermissions?.canAccessGrading) {
      const stage = mountWorkspaceShell('grading', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/grading-center');
    if (seq !== state.navSeq) return;
    state.gradingCenter = center;
    const openCount = (center.myGradingTasks || []).filter((t) => t.status === 'open').length;
    state.shellPermissions = center.permissions || {
      canAccessAuthor: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessScores: false,
      approvalPendingCount: 0,
      gradingPendingCount: openCount,
    };
    if (center.roleMode === 'manager' && center.managedExams.length > 0) {
      let chosenId = selectedExamId || prevSelectedId || '';
      if (chosenId && !center.managedExams.some((e) => e.id === chosenId)) {
        toast('你无权管理该场考试的阅卷，已切换至你负责的考试。');
        chosenId = '';
      }
      if (!chosenId) {
        const withUngraded = center.managedExams.find((e) => Number(e.stats?.ungradedApproved || 0) > 0 || Number(e.stats?.approved || 0) > 0);
        chosenId = (withUngraded || center.managedExams[0]).id;
      }
      state.gradingCenter.selectedExamId = chosenId;
      const [attemptsData, assignmentsData] = await Promise.all([
        api(`/${encodeURIComponent(chosenId)}/attempts`),
        api(`/${encodeURIComponent(chosenId)}/grading-assignments`),
      ]);
      if (seq !== state.navSeq) return;
      state.gradingData = { ...attemptsData, assignmentsData };
    } else {
      if (selectedExamId) history.replaceState(null, '', '#/grading');
      state.gradingData = null;
    }
    const switchedExam = !switchingTab && Boolean(selectedExamId && prevSelectedId && selectedExamId !== prevSelectedId);
    renderGrading(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问阅卷中心</strong></p>
          <p class="exam-muted">${esc(err.message || '在组长下发阅卷任务前，只有管理员和组长才能进入阅卷中心。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => openLobby());
      return;
    }
    throw err;
  }
}

const TEAM_NAME_TO_TRACK = {
  电控组: 'embedded',
  机械组: 'mechanical',
  算法组: 'algorithm',
  硬件组: 'hardware',
  宣运组: 'media',
};

const DEFAULT_SCORE_TRACKS = [
  { id: 'all', label: '全部' },
  { id: 'embedded', label: '电控组' },
  { id: 'mechanical', label: '机械组' },
  { id: 'algorithm', label: '算法组' },
  { id: 'hardware', label: '硬件组' },
  { id: 'media', label: '宣运组' },
];

function resolveTeamGroupKey(teamId, teams = [], tracks = []) {
  if (!teamId) return '';
  const trackList = tracks?.length ? tracks : DEFAULT_SCORE_TRACKS;
  const team = teams.find((t) => t.id === teamId);
  if (team) {
    if (TEAM_NAME_TO_TRACK[team.name]) return TEAM_NAME_TO_TRACK[team.name];
    if (trackList.some((t) => t.id === team.id && t.id !== 'all')) return team.id;
    return `team:${team.id}`;
  }
  if (trackList.some((t) => t.id === teamId && t.id !== 'all')) return teamId;
  return `team:${teamId}`;
}

function resolveExamGroup(exam, teams = [], tracks = []) {
  if (!exam) return { key: 'all', label: '全部' };
  const trackList = tracks?.length ? tracks : DEFAULT_SCORE_TRACKS;
  if (exam.teamId) {
    const team = teams.find((t) => t.id === exam.teamId);
    if (team) {
      const mapped = TEAM_NAME_TO_TRACK[team.name];
      if (mapped) return { key: mapped, label: team.name };
      if (trackList.some((t) => t.id === team.id && t.id !== 'all')) return { key: team.id, label: team.name };
      return { key: `team:${team.id}`, label: team.name };
    }
    if (trackList.some((t) => t.id === exam.teamId && t.id !== 'all')) {
      const found = trackList.find((t) => t.id === exam.teamId);
      return { key: found.id, label: found.label };
    }
  }
  if (exam.track && exam.track !== 'all') {
    const preset = trackList.find((t) => t.id === exam.track);
    return { key: exam.track, label: preset?.label || exam.trackLabel || exam.track };
  }
  return { key: 'all', label: '全队 / 综合' };
}

function buildScoresGroupTabs(center) {
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  const teams = center?.teams || [];
  const exams = center?.managedExams || [];
  const ledKeys = new Set(
    (center?.permissions?.ledTeamIds || [])
      .map((tid) => resolveTeamGroupKey(tid, teams, tracks))
      .filter(Boolean),
  );
  const countByKey = new Map();
  for (const ex of exams) {
    const { key } = resolveExamGroup(ex, teams, tracks);
    countByKey.set(key, (countByKey.get(key) || 0) + 1);
  }
  const tabs = tracks.map((t) => ({
    key: t.id,
    label: t.label,
    count: t.id === 'all' ? exams.length : (countByKey.get(t.id) || 0),
    isLed: t.id !== 'all' && ledKeys.has(t.id),
  }));
  const seen = new Set(tabs.map((t) => t.key));
  for (const ex of exams) {
    const g = resolveExamGroup(ex, teams, tracks);
    if (!seen.has(g.key)) {
      seen.add(g.key);
      tabs.push({
        key: g.key,
        label: g.label,
        count: countByKey.get(g.key) || 0,
        isLed: ledKeys.has(g.key),
      });
    }
  }
  for (const tid of center?.permissions?.ledTeamIds || []) {
    const key = resolveTeamGroupKey(tid, teams, tracks);
    if (key && !seen.has(key)) {
      seen.add(key);
      const team = teams.find((t) => t.id === tid);
      tabs.push({
        key,
        label: team?.name || tid,
        count: countByKey.get(key) || 0,
        isLed: true,
      });
    }
  }
  return tabs;
}

function filterScoresExamsByGroup(center, groupKey) {
  const exams = center?.managedExams || [];
  if (!groupKey || groupKey === 'all') return exams;
  const teams = center?.teams || [];
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  return exams.filter((ex) => resolveExamGroup(ex, teams, tracks).key === groupKey);
}

function resolveActiveScoresGroup(center, requestedExamId = '') {
  const tabs = buildScoresGroupTabs(center);
  const validKeys = new Set(tabs.map((t) => t.key));
  const teams = center?.teams || [];
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;

  if (requestedExamId) {
    const target = (center?.managedExams || []).find((e) => e.id === requestedExamId);
    if (target) {
      const targetKey = resolveExamGroup(target, teams, tracks).key;
      if (state.scoresGroupFilter && validKeys.has(state.scoresGroupFilter)) {
        if (state.scoresGroupFilter === 'all' || state.scoresGroupFilter === targetKey) {
          return state.scoresGroupFilter;
        }
      }
      return validKeys.has(targetKey) ? targetKey : 'all';
    }
  }

  if (state.scoresGroupFilter && validKeys.has(state.scoresGroupFilter)) {
    return state.scoresGroupFilter;
  }

  // Group leaders default to their own led group; full-site admins default to 'all'.
  if (!center?.permissions?.canManageAll) {
    const ledKeys = (center?.permissions?.ledTeamIds || [])
      .map((tid) => resolveTeamGroupKey(tid, teams, tracks))
      .filter((k) => k && validKeys.has(k));
    if (ledKeys.length) {
      const withExams = ledKeys.find((k) => filterScoresExamsByGroup(center, k).length > 0);
      return withExams || ledKeys[0];
    }
  }
  return 'all';
}

async function openScores(selectedExamId = '', { groupKey = null } = {}) {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  if (groupKey !== null) {
    state.scoresGroupFilter = groupKey;
  }
  const switchingTab = state.view !== 'scores';
  const prevSelectedId = state.scoresCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('scores') : 'fade';
  state.view = 'scores';
  const targetHash = selectedExamId ? `#/scores/${encodeURIComponent(selectedExamId)}` : '#/scores';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.scoresCenter
    && (!selectedExamId || state.scoresData?.exam?.id === selectedExamId),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderScores(true);
    } else if (state.shellPermissions?.canAccessScores ?? state.shellPermissions?.canManageAny) {
      const stage = mountWorkspaceShell('scores', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/scores-center');
    if (seq !== state.navSeq) return;
    state.scoresCenter = center;
    state.shellPermissions = center.permissions;
    const explicitMissing = Boolean(selectedExamId && !center.managedExams.some((e) => e.id === selectedExamId));
    if (explicitMissing) {
      toast('你无权查看该场考试的成绩汇总，已切换至你负责的考试。');
    }
    const effectiveSelected = explicitMissing ? '' : selectedExamId;
    state.scoresGroupFilter = resolveActiveScoresGroup(center, effectiveSelected);
    const filteredExams = filterScoresExamsByGroup(center, state.scoresGroupFilter);

    if (filteredExams.length > 0) {
      let chosenId = effectiveSelected || prevSelectedId || '';
      if (chosenId && !filteredExams.some((e) => e.id === chosenId)) {
        chosenId = '';
      }
      if (!chosenId) {
        const withApproved = filteredExams.find((e) => Number(e.stats?.approved || 0) > 0);
        chosenId = (withApproved || filteredExams[0]).id;
      }
      state.scoresCenter.selectedExamId = chosenId;
      const nextHash = `#/scores/${encodeURIComponent(chosenId)}`;
      if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
      const attemptsData = await api(`/${encodeURIComponent(chosenId)}/attempts`);
      if (seq !== state.navSeq) return;
      state.scoresData = attemptsData;
    } else {
      state.scoresCenter.selectedExamId = '';
      if (location.hash !== '#/scores') history.replaceState(null, '', '#/scores');
      state.scoresData = null;
    }
    const switchedExam = !switchingTab && Boolean(effectiveSelected && prevSelectedId && effectiveSelected !== prevSelectedId);
    renderScores(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问成绩汇总</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员和组长才能进入成绩汇总。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => openLobby());
      return;
    }
    throw err;
  }
}

async function openGrade(examId, attemptId, returnTo = 'scores') {
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'grade';
  state.gradeReturnTo = returnTo;
  history.replaceState(null, '', `#/grade/${encodeURIComponent(examId)}/${encodeURIComponent(attemptId)}`);
  app.innerHTML = '<p class="exam-loading" role="status">正在载入考生答卷详情…</p>';
  try {
    const data = await api(`/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}/detail`);
    if (seq !== state.navSeq) return;
    state.grade = data;
    render();
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问考生答卷详情</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员或本组组长可以查看整卷详情。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => openLobby());
      return;
    }
    throw err;
  }
}

async function openGradingTask(assignmentId) {
  ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'gradingTask';
  history.replaceState(null, '', `#/grading-task/${encodeURIComponent(assignmentId)}`);
  app.innerHTML = '<p class="exam-loading" role="status">正在载入在线阅卷工作台…</p>';
  try {
    const data = await api(`/grading-tasks/${encodeURIComponent(assignmentId)}`);
    if (state.gradingTaskId !== assignmentId) {
      state.gradingTaskId = assignmentId;
      state.gradingDrafts = {};
    }
    state.gradingTask = data;
    state.gradingGroupBy = data.assignment?.mode === 'by_attempt' ? 'attempt' : 'question';
    render();
  } catch (err) {
    if (err.status === 403 || err.status === 410 || err.status === 404) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无法进入该阅卷工作台</strong></p>
          <p class="exam-muted">${esc(err.message || '该阅卷任务不存在、已被撤回或未分配给你。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => openLobby());
      return;
    }
    throw err;
  }
}

function renderMyGradingTasksSection(myGradingTasks, { title = '分配给我的阅卷任务' } = {}) {
  if (!myGradingTasks?.length) return '';
  const openCount = myGradingTasks.filter((t) => t.status === 'open').length;
  return `
    <section class="exam-my-grading-box">
      <div class="exam-my-grading-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}${esc(title)}</strong>
          ${openCount > 0
            ? `<span class="exam-badge tone-amber">${openCount} 项待完成</span>`
            : `<span class="exam-badge tone-green">全部已完成</span>`}
        </div>
        <a class="exam-btn exam-btn-sm" href="/tasks/">前往任务中心查看全部</a>
      </div>
      <div class="exam-my-grading-list">
        ${myGradingTasks.map((t, idx) => {
          const mMeta = GRADING_MODE_META[t.mode] || { label: t.modeLabel || t.mode, tone: 'muted' };
          const pct = t.totalCount > 0 ? Math.round((t.completedCount / t.totalCount) * 100) : 0;
          return `
            <article class="exam-grading-task-card exam-stagger-item" style="--ex-idx:${idx}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
                <strong style="font-size:14px;line-height:1.38">${esc(t.title)}</strong>
                <span class="exam-badge tone-${t.status === 'completed' ? 'green' : 'amber'}">${t.status === 'completed' ? '已完成' : '待阅卷'}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                <span class="exam-badge">${t.attemptCount} 份卷 · ${t.questionCount} 道题</span>
                ${t.taskNumber ? `<a class="exam-badge tone-blue" href="${esc(t.taskUrl)}">任务 #${t.taskNumber}</a>` : ''}
              </div>
              <div class="exam-muted" style="font-size:12px">
                派发人：${esc(t.assignedByName)} · 进度：<strong>${t.completedCount} / ${t.totalCount}</strong> 项${t.dueDate ? ` · DDL：${esc(t.dueDate)} ${esc(t.dueTime || '')}` : ''}
              </div>
              <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:2px">
                <button type="button" class="exam-btn exam-btn-sm ${t.status === 'completed' ? '' : 'exam-btn-blue'}" data-open-grading-task="${esc(t.id)}">${t.status === 'completed' ? '查看 / 复核评分' : '进入阅卷工作台 →'}</button>
              </div>
            </article>
          `;
        }).join('')}
      </div>
    </section>
  `;
}

// ---------------------------------------------------------------------------
// View 1: Lobby (考试发布页)
// ---------------------------------------------------------------------------
function renderLobby(animate = true) {
  const data = state.lobby;
  if (!data) return;
  const runner = data.runner;
  const tracks = data.tracks || [];
  const exams = (data.exams || []).filter((e) => state.trackFilter === 'all' || e.track === state.trackFilter);
  const canCreate = Boolean(data.permissions?.canCreate);

  const cReady = Boolean(runner?.languages?.c?.available);
  const pyReady = Boolean(runner?.languages?.python?.available);

  const actionsHtml = canCreate ? `
    <button type="button" class="exam-btn exam-btn-primary" data-open-publish-exam>${icon('plus')}发布考试</button>
  ` : '';

  const stage = mountWorkspaceShell('publish', data.permissions, actionsHtml);
  const stageHtml = `
    <div class="exam-runtime-strip">
      <div class="exam-runtime-items">
        <strong>编译评测环境</strong>
        <span class="exam-badge ${cReady ? 'tone-green' : 'tone-red'}">${cReady ? `${icon('check')}C 语言就绪` : `${icon('x')}未检测到 gcc`}</span>
        <span class="exam-badge ${pyReady ? 'tone-green' : 'tone-red'}">${pyReady ? `${icon('check')}Python 3 就绪` : `${icon('x')}未检测到 Python`}</span>
        ${runner?.isolation ? `<span class="exam-badge">沙箱：${esc(runner.isolation)}</span>` : ''}
      </div>
      <span class="exam-muted">实机提交支持 .c / .h / .py / .sldprt / .sldasm / .slddrw / .step / .epro / .pdf / .zip 等</span>
    </div>

    <div class="exam-filter-bar" role="group" aria-label="按组别筛选">
      ${tracks.map((t) => `
        <button type="button" class="exam-pill" data-track-filter="${esc(t.id)}" aria-pressed="${String(state.trackFilter === t.id)}">${esc(t.label)}</button>
      `).join('')}
    </div>

    ${exams.length ? `
      <section class="exam-grid">
        ${exams.map((exam, idx) => {
          const stMeta = EXAM_STATUS_META[exam.status] || { label: exam.status, tone: 'muted' };
          const att = exam.myAttempt;
          const attMeta = att ? (ATTEMPT_STATUS_META[att.status] || { label: att.status, tone: 'muted' }) : null;
          const entryState = resolveExamEntryState(exam);
          const appRestricted = IS_GITPOLAR_ANDROID_APP && exam.hasEntryWindow;
          let entryBadgeHtml = '<span class="exam-badge">不限准入时间</span>';
          if (exam.hasEntryWindow) {
            const stateTag = entryState === 'upcoming'
              ? '<span class="exam-badge tone-amber">未到准入时间</span>'
              : entryState === 'closed'
                ? '<span class="exam-badge tone-red">准入已截止</span>'
                : '<span class="exam-badge tone-green">准入开放中</span>';
            entryBadgeHtml = `${stateTag}<span class="exam-badge tone-blue" title="到达结束时刻将立即强制交卷">准入：${esc(formatEntryWindowRange(exam.entryStartAt, exam.entryEndAt))}</span>`;
          }
          let primaryBtn = '';
          if (appRestricted && (!att || ['written', 'practical'].includes(att.status))) {
            primaryBtn = `<button type="button" class="exam-btn" disabled title="App 端暂未同步准入时间考场，请前往电脑浏览器网页端参加">请前往网页端参加（App 暂未同步）</button>`;
          } else if (!att && exam.canTake) {
            if (entryState === 'closed') {
              primaryBtn = `<button type="button" class="exam-btn" disabled>准入时间已结束</button>`;
            } else if (entryState === 'upcoming') {
              primaryBtn = `<button type="button" class="exam-btn" data-enter-exam="${esc(exam.id)}">查看须知（未到准入时间）</button>`;
            } else {
              primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-enter-exam="${esc(exam.id)}">${icon('play')}进入考场</button>`;
            }
          } else if (att?.status === 'written') {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-resume-attempt="${esc(att.id)}">继续笔试</button>`;
          } else if (att?.status === 'practical') {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-resume-attempt="${esc(att.id)}">继续实机提交</button>`;
          } else if (att) {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-blue" data-resume-attempt="${esc(att.id)}">查看答卷</button>`;
          }
          return `
            <article class="exam-card exam-stagger-item" style="--ex-idx:${idx}">
              <div class="exam-card-head">
                <div>
                  <div class="exam-card-title">${esc(exam.title)}</div>
                  <div class="exam-muted">出题人：${esc(exam.creatorName)} · 共 ${exam.totalPoints} 分</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="exam-badge tone-purple">${esc(exam.trackLabel)}</span>
                  ${exam.canManage ? `<span class="exam-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>` : ''}
                </div>
              </div>
              ${exam.description ? `<p class="exam-card-desc">${esc(exam.description)}</p>` : ''}
              <div class="exam-card-meta">
                <span class="exam-badge tone-amber">笔试 ${exam.writtenCount} 题 / ${exam.writtenDurationMin} 分钟（切屏交卷）</span>
                ${exam.hasPractical ? `<span class="exam-badge tone-green">实机 ${exam.practicalCount} 题 / ${exam.practicalDurationMin} 分钟（可切屏）</span>` : '<span class="exam-badge">纯笔试</span>'}
                ${exam.scope === 'team_only' ? '<span class="exam-badge">仅限本组</span>' : ''}
              </div>
              <div class="exam-card-meta">
                ${entryBadgeHtml}
              </div>
              <div class="exam-card-status">
                ${att ? `
                  <span class="exam-badge tone-${attMeta.tone}">${esc(attMeta.label)}</span>
                  <span class="exam-muted">${att.status === 'written' ? '笔试作答中' : att.status === 'practical' ? '实机阶段进行中' : '答卷已封存（成绩不向考生展示）'}</span>
                ` : `<span class="exam-muted">${exam.hasEntryWindow ? (entryState === 'upcoming' ? `将于 ${esc(formatMinuteDateTime(exam.entryStartAt))} 开放入场` : entryState === 'closed' ? '本场准入与考试已截止' : `准入截止 ${esc(formatMinuteDateTime(exam.entryEndAt))}（到点强制收卷）`) : '尚未参加本场考试'}</span>`}
              </div>
              ${exam.canManage && exam.stats ? `
                <div class="exam-muted" style="font-size:12px">
                  参考 ${exam.stats.total} 人 · 已交卷 ${exam.stats.submitted + exam.stats.violated} · 待审批 <strong style="color:var(--ex-amber)">${exam.stats.pendingApproval || 0}</strong> · 已审批 ${exam.stats.approved || 0} · 待阅卷 ${exam.stats.ungraded}
                </div>
              ` : ''}
              <div class="exam-card-actions">
                ${primaryBtn}
                ${exam.canManage ? `
                  ${!IS_GITPOLAR_ANDROID_APP ? `<button type="button" class="exam-btn exam-btn-sm" data-edit-entry-window="${esc(exam.id)}">准入时间</button>` : ''}
                  ${exam.hasSourcePaper
                    ? `<button type="button" class="exam-btn exam-btn-sm" data-open-paper="${esc(exam.paperId)}">${icon('pencil')}编辑源试卷</button>`
                    : `<button type="button" class="exam-btn exam-btn-sm" data-save-as-paper="${esc(exam.id)}">${icon('download')}存为试卷</button>`}
                  <button type="button" class="exam-btn exam-btn-sm exam-btn-danger exam-card-delete-btn" data-delete-exam="${esc(exam.id)}">${TRASH_ICON_SVG}删除考试</button>
                ` : ''}
              </div>
            </article>
          `;
        }).join('')}
      </section>
    ` : `
      <div class="exam-empty">
        <p>当前筛选下暂无已发布的考试。</p>
        ${canCreate ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
            <button type="button" class="exam-btn exam-btn-primary" data-open-publish-exam>${icon('plus')}从试卷库发布考试</button>
            <button type="button" class="exam-btn" data-go-author>${icon('pencil')}去「编写试题」出题</button>
          </div>
        ` : ''}
      </div>
    `}
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelectorAll('[data-open-publish-exam]').forEach((btn) => {
    btn.onclick = () => showPublishFromPaperModal();
  });
  stage.querySelectorAll('[data-go-author]').forEach((btn) => {
    btn.onclick = () => openBuilder();
  });
  stage.querySelectorAll('[data-track-filter]').forEach((btn) => {
    btn.onclick = () => {
      if (state.trackFilter === btn.dataset.trackFilter) return;
      state.trackFilter = btn.dataset.trackFilter;
      state.stageDir = 'fade';
      renderLobby(true);
    };
  });
  stage.querySelectorAll('[data-enter-exam]').forEach((btn) => {
    btn.onclick = () => openBrief(btn.dataset.enterExam);
  });
  stage.querySelectorAll('[data-resume-attempt]').forEach((btn) => {
    btn.onclick = () => openAttempt(btn.dataset.resumeAttempt);
  });
  stage.querySelectorAll('[data-open-paper]').forEach((btn) => {
    btn.onclick = () => openBuilder(btn.dataset.openPaper);
  });
  stage.querySelectorAll('[data-save-as-paper]').forEach((btn) => {
    btn.onclick = async () => {
      const targetId = btn.dataset.saveAsPaper;
      btn.disabled = true;
      try {
        const res = await api(`/${encodeURIComponent(targetId)}/save-as-paper`, { method: 'POST', data: {} });
        toast(`已将试题快照保存到「编写试题」：${res.paper.title}`);
        await openBuilder(res.paper.id);
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });
  stage.querySelectorAll('[data-delete-exam]').forEach((btn) => {
    btn.onclick = () => {
      const target = exams.find((item) => item.id === btn.dataset.deleteExam);
      if (target) confirmDeleteExam(target, () => openLobby());
    };
  });
  stage.querySelectorAll('[data-edit-entry-window]').forEach((btn) => {
    btn.onclick = () => {
      const target = exams.find((item) => item.id === btn.dataset.editEntryWindow);
      if (target) showEditExamEntryWindowModal(target);
    };
  });
}

// ---------------------------------------------------------------------------
// View 2: Pre-Exam Briefing
// ---------------------------------------------------------------------------
function renderBrief() {
  if (briefGateTimer) { clearInterval(briefGateTimer); briefGateTimer = null; }
  const exam = state.briefExam;
  if (!exam) return openLobby();
  const hasAttempt = Boolean(exam.myAttempt);
  const appRestricted = IS_GITPOLAR_ANDROID_APP && exam.hasEntryWindow;
  const defaultStartLabel = `${icon('play')}${exam.writtenCount > 0 ? '进入全屏并开始笔试' : '直接开始实机考试'}`;

  const computeStartBtnState = () => {
    if (appRestricted) {
      return { disabled: true, html: '请前往电脑网页端参加（App 暂未同步准入时间）' };
    }
    if (hasAttempt) {
      return { disabled: false, html: defaultStartLabel };
    }
    const entryState = resolveExamEntryState(exam);
    if (entryState === 'upcoming') {
      const remainMs = Math.max(0, Date.parse(exam.entryStartAt) - currentServerNowMs());
      return {
        disabled: true,
        html: `未到准入时间（距开放 ${formatDurationClock(remainMs)}）`,
      };
    }
    if (entryState === 'closed') {
      return { disabled: true, html: '准入时间已结束，无法开始考试' };
    }
    return { disabled: false, html: defaultStartLabel };
  };
  const initialBtn = computeStartBtnState();

  app.innerHTML = `
    <div class="exam-brief-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <button type="button" class="exam-btn exam-btn-sm" data-back-lobby>${icon('arrow-left')}返回考试大厅</button>
        <span class="exam-badge tone-purple">${esc(exam.trackLabel)}</span>
      </div>
      <div>
        <h1 style="font-size:24px;margin-bottom:6px">${esc(exam.title)}</h1>
        ${exam.description ? `<p class="exam-muted" style="white-space:pre-wrap">${esc(exam.description)}</p>` : ''}
      </div>

      ${exam.hasEntryWindow ? `
        <div class="exam-handoff-banner ${resolveExamEntryState(exam) === 'open' ? 'tone-green' : 'tone-amber'}" style="margin-bottom:0">
          <div>
            <strong>准入与强制收卷时间段：${esc(formatEntryWindowRange(exam.entryStartAt, exam.entryEndAt))}</strong>
            <div class="exam-muted" style="margin-top:3px">考生仅可在该时间段内点击「开始考试」入场；到达 <strong>${esc(formatMinuteDateTime(exam.entryEndAt))}</strong> 时，系统将对所有未交卷考生（含笔试与实机阶段）执行硬截止强制收卷。</div>
          </div>
        </div>
      ` : ''}

      <div class="exam-brief-stages">
        <div class="exam-stage-box">
          <strong>第一阶段：笔试部分（严格防切屏）</strong>
          <div class="exam-muted">共 ${exam.writtenCount} 题 · ${exam.writtenPoints} 分 · 限时 ${exam.writtenDurationMin} 分钟</div>
          <p class="exam-muted">需在全屏模式下完成；包含选择/判断/填空/简答以及 C / Python 在线编程题，支持页内编译运行与测试点评测。</p>
        </div>
        ${exam.hasPractical ? `
          <div class="exam-stage-box">
            <strong>第二阶段：实机部分（允许切屏 · 笔试已冻结）</strong>
            <div class="exam-muted">共 ${exam.practicalCount} 题 · ${exam.practicalPoints} 分 · 限时 ${exam.practicalDurationMin} 分钟</div>
            <p class="exam-muted">确认提交笔试后，笔试题目永久冻结不可修改；随后自动解除切屏监控并退出全屏，可切换至 SolidWorks / Keil / 嘉立创 EDA / 本地 IDE 完成后上传文件并最终交卷。</p>
          </div>
        ` : ''}
      </div>

      <div class="exam-rules-box">
        <strong>考场纪律与防切屏说明（请务必仔细阅读）</strong>
        <ul>
          <li>点击下方开始按钮后将自动进入<strong>全屏考试模式</strong>，开考前请先关闭聊天弹窗、系统通知与勿扰外软件。</li>
          <li><strong>笔试阶段禁止任何切屏行为</strong>：切换标签页、Alt+Tab 切换应用、窗口失焦、退出全屏（Esc / F11）或刷新关闭页面，达到 <strong>${exam.maxViolations} 次</strong>将<strong>立即强制结束整场考试并自动交卷</strong>（无法进入实机阶段）。</li>
          ${exam.hasPractical ? '<li><strong>笔试完成后</strong>请点击页面右上角「完成笔试，进入实机」：笔试答卷将被服务端冻结，随后即可正常切屏完成实机并上传 .c / .py / .sldprt 等文件，全部完成后再点击「确认最终交卷」。</li>' : ''}
          ${exam.hasEntryWindow ? `<li><strong>准入与硬截止时间约束</strong>：本场考试将于 <strong>${esc(formatMinuteDateTime(exam.entryEndAt))}</strong> 统一强制收卷，若剩余窗口不足单阶段标称时长，倒计时自动以该硬截止时刻为准。</li>` : ''}
        </ul>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap">
        <button type="button" class="exam-btn" data-back-lobby>暂不开始</button>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-start-now" ${initialBtn.disabled ? 'disabled' : ''}>
          ${initialBtn.html}
        </button>
      </div>
    </div>
  `;

  app.querySelectorAll('[data-back-lobby]').forEach((btn) => {
    btn.onclick = () => openLobby();
  });
  app.querySelectorAll('[data-exam-asset]').forEach((link) => {
    link.addEventListener('click', () => {
      if (guardArmed) {
        // Briefly absorb browser download bar/prompt focus blip on legitimate exam asset download.
        assetDownloadGraceUntil = Date.now() + 2500;
      }
    });
  });
  const startBtn = app.querySelector('#exam-start-now');
  let starting = false;
  if (exam.hasEntryWindow && !appRestricted && !hasAttempt && startBtn) {
    briefGateTimer = setInterval(() => {
      if (state.view !== 'brief' || starting || !startBtn.isConnected) {
        clearInterval(briefGateTimer);
        briefGateTimer = null;
        return;
      }
      const next = computeStartBtnState();
      startBtn.disabled = next.disabled;
      startBtn.innerHTML = next.html;
    }, 1000);
  }
  startBtn?.addEventListener('click', async (e) => {
    if (starting) return;
    starting = true;
    e.currentTarget.disabled = true;
    try {
      await startAndEnterExam(exam.id);
    } catch (err) {
      starting = false;
      toast(err.message || '无法开始考试');
      const next = computeStartBtnState();
      e.currentTarget.disabled = next.disabled;
      e.currentTarget.innerHTML = next.html;
    }
  });
}

// ---------------------------------------------------------------------------
// View 3: Exam Room (Written / Practical / Submitted / Terminated)
// ---------------------------------------------------------------------------
function renderRoom() {
  disposeActiveEditor();
  const room = state.room;
  if (!room) return openLobby();
  const { exam, attempt, writtenQuestions, practicalQuestions, answers, files } = room;
  const status = attempt.status;
  const isWritten = status === 'written';
  const isPractical = status === 'practical';
  const isEnded = status === 'submitted' || status === 'terminated_violation';

  const activeList = state.roomTab === 'practical' ? practicalQuestions : writtenQuestions;
  const currentQ = activeList.find((q) => q.id === state.currentQId) || activeList[0] || null;
  if (currentQ) state.currentQId = currentQ.id;

  const isCurrentFrozen = Boolean(
    isEnded
    || (currentQ?.section === 'written' && (attempt.writtenFrozen || !isWritten))
    || (currentQ?.section === 'practical' && !isPractical),
  );

  const barClass = isWritten ? 'phase-written' : isPractical ? 'phase-practical' : status === 'terminated_violation' ? 'phase-violated' : 'phase-submitted';

  const writtenStepCls = isWritten ? 'active-written' : 'done';
  const practicalStepCls = isPractical ? 'active-practical' : (status === 'submitted' ? 'done' : '');
  const endStepCls = isEnded ? (status === 'terminated_violation' ? 'active-written' : 'done') : '';

  let bannerHtml = '';
  if (isWritten) {
    bannerHtml = `
      <div class="exam-phase-banner tone-amber">
        <span><strong class="exam-inline-icon-label">${icon('lock')}笔试防切屏监控已开启</strong>：严禁切标签页、切换窗口或退出全屏，否则将立即结束考试并强制交卷。</span>
        <span>违纪上限：${attempt.violationCount} / ${exam.maxViolations}</span>
      </div>
    `;
  } else if (isPractical) {
    bannerHtml = `
      <div class="exam-phase-banner tone-green">
        <span><strong>✅ 当前已进入实机阶段（考试尚未交卷）</strong>：笔试题目已永久冻结；现在<strong>允许切屏</strong>使用 SolidWorks / Keil / 嘉立创 EDA / 本地编译器，完成后请上传成品文件或提交代码，最后点击「确认最终交卷」。</span>
        <span>笔试冻结于 ${formatDateTime(attempt.writtenSubmittedAt)}</span>
      </div>
    `;
  } else if (status === 'terminated_violation') {
    const revMeta = REVIEW_STATUS_META[attempt.reviewStatus || 'pending_approval'] || REVIEW_STATUS_META.pending_approval;
    bannerHtml = `
      <div class="exam-phase-banner tone-red">
        <span><strong>⛔ 考试已因切屏违纪强制结束并自动交卷</strong>（触发原因：${esc(attempt.terminatedReason || '离开笔试考场')} · 时间：${formatDateTime(attempt.submittedAt)}）</span>
        <span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span>答卷已封存，成绩与排名仅管理员与组长可见</span>
        </span>
      </div>
    `;
  } else {
    const revMeta = REVIEW_STATUS_META[attempt.reviewStatus || 'pending_approval'] || REVIEW_STATUS_META.pending_approval;
    bannerHtml = `
      <div class="exam-phase-banner tone-blue">
        <span><strong>🎉 本场考试已完成交卷</strong>（交卷时间：${formatDateTime(attempt.submittedAt)}）</span>
        <span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span>答卷已封存，成绩与排名仅管理员与组长可见</span>
        </span>
      </div>
    `;
  }

  let primaryActionBtn = '';
  if (isWritten) {
    primaryActionBtn = exam.hasPractical
      ? `<button type="button" class="exam-btn exam-btn-primary" id="exam-finish-written">完成笔试，进入实机 →</button>`
      : `<button type="button" class="exam-btn exam-btn-primary" id="exam-final-submit">提交笔试并交卷</button>`;
  } else if (isPractical) {
    primaryActionBtn = `<button type="button" class="exam-btn exam-btn-primary" id="exam-final-submit">确认最终交卷</button>`;
  } else {
    primaryActionBtn = `<button type="button" class="exam-btn" data-back-lobby>${icon('arrow-left')}返回考试大厅</button>`;
  }

  const qIndex = currentQ ? activeList.findIndex((q) => q.id === currentQ.id) : -1;
  const isCodeSplit = currentQ?.type === 'code';
  app.classList.toggle('exam-main-wide', isCodeSplit);

  const navSectionTabsHtml = (isPractical || isEnded) && exam.hasPractical
    ? `
      <div class="exam-section-tabs" role="tablist">
        <button type="button" role="tab" data-room-tab="practical" data-kind="practical" aria-selected="${String(state.roomTab === 'practical')}">实机题 (${practicalQuestions.length})</button>
        <button type="button" role="tab" data-room-tab="written" data-kind="written" aria-selected="${String(state.roomTab === 'written')}">已冻结笔试 (${writtenQuestions.length})</button>
      </div>
    `
    : `<div style="font-weight:600;font-size:13px">${state.roomTab === 'practical' ? '实机题目' : '笔试题目'} (${activeList.length} 题)</div>`;

  const qNumButtonsHtml = activeList.map((q, idx) => `
    <button type="button" class="exam-q-num ${isQuestionAnswered(q) ? 'answered' : ''} ${q.id === currentQ?.id ? 'current' : ''}" data-q-jump="${esc(q.id)}" title="${esc(q.title)}">
      ${idx + 1}
    </button>
  `).join('');

  const roomBodyHtml = isCodeSplit
    ? `
      <div class="exam-code-nav-strip">
        <div class="exam-code-nav-left">
          ${navSectionTabsHtml}
          <div class="exam-q-strip">${qNumButtonsHtml}</div>
        </div>
        <div class="exam-muted" style="font-size:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span>${state.roomTab === 'practical' ? '实机阶段' : '笔试阶段'}${isCurrentFrozen ? ' · 🔒 只读已冻结' : ''}</span>
          ${isPractical ? `<span>已上传文件 <strong>${files.length}</strong> 个</span>` : ''}
        </div>
      </div>
      <div id="exam-question-stage">
        ${renderCodeSplitWorkspace(currentQ, qIndex, activeList.length, isCurrentFrozen, answers[currentQ.id])}
      </div>
    `
    : `
      <div class="exam-room-layout">
        <aside class="exam-nav-panel">
          ${navSectionTabsHtml}
          <div class="exam-q-grid">${qNumButtonsHtml}</div>
          <div class="exam-muted" style="font-size:12px;display:flex;flex-direction:column;gap:4px">
            <div>当前板块：${state.roomTab === 'practical' ? '实机阶段' : '笔试阶段'}${isCurrentFrozen ? ' · 🔒 只读已冻结' : ''}</div>
            ${isPractical ? `<div>已上传实机文件：<strong>${files.length}</strong> 个</div>` : ''}
            ${isWritten && exam.hasPractical ? `<div>实机题目（${room.practicalQuestionCount} 题）将在冻结笔试后解锁</div>` : ''}
          </div>
        </aside>

        <section class="exam-question-card" id="exam-question-stage">
          ${currentQ ? renderQuestionWorkspace(currentQ, qIndex, activeList.length, isCurrentFrozen, answers[currentQ.id], files.filter((f) => f.questionId === currentQ.id)) : '<p class="exam-muted">当前阶段暂无题目。</p>'}
        </section>
      </div>
    `;

  app.innerHTML = `
    <div class="exam-room-bar ${barClass}">
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <strong>${esc(exam.title)}</strong>
        <div class="exam-stepper">
          <span class="exam-step ${writtenStepCls}">1. 笔试${attempt.writtenFrozen ? '（已冻结）' : '（禁切屏）'}</span>
          ${exam.hasPractical ? `<span class="exam-step ${practicalStepCls}">2. 实机（可切屏）</span>` : ''}
          <span class="exam-step ${endStepCls}">${exam.hasPractical ? '3' : '2'}. ${status === 'terminated_violation' ? '违纪终卷' : '已交卷'}</span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span class="exam-muted" id="exam-save-status">${esc(state.saveStatus)}</span>
        ${!isEnded && exam.hasEntryWindow && exam.entryEndAt ? `<span class="exam-badge tone-red" title="到达准入结束时刻将立即强制自动交卷">硬截止 ${esc(formatMinuteDateTime(exam.entryEndAt))}</span>` : ''}
        ${!isEnded ? `<span class="exam-timer" id="exam-countdown" title="本阶段剩余时间">--:--</span>` : ''}
        ${primaryActionBtn}
      </div>
    </div>

    ${bannerHtml}

    ${roomBodyHtml}

    ${state.needsFullscreenGate && isWritten ? `
      <div class="exam-gate-overlay">
        <div class="exam-gate-card">
          <h2>进入全屏继续笔试</h2>
          <p class="exam-muted">当前处于笔试防切屏阶段，点击下方按钮进入全屏模式后恢复答题。</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-enter-fs-gate">进入全屏并开启监控</button>
        </div>
      </div>
    ` : ''}
  `;

  bindRoomEvents(currentQ, activeList, qIndex, isCurrentFrozen);
}

function buildQuestionFeedbackHtml(q) {
  let feedbackHtml = '';
  if (q.config?.correctAnswer !== undefined || q.config?.correctAnswers || q.config?.referenceAnswer || q.config?.explanation) {
    const refText = q.config.correctAnswer !== undefined
      ? String(q.config.correctAnswer === true ? '正确' : q.config.correctAnswer === false ? '错误' : q.config.correctAnswer)
      : (Array.isArray(q.config.correctAnswers) ? q.config.correctAnswers.join(', ') : (q.config.referenceAnswer || ''));
    feedbackHtml += `
      <div class="exam-stage-box">
        ${refText ? `<div><strong>参考答案：</strong><div style="white-space:pre-wrap;margin-top:4px">${esc(refText)}</div></div>` : ''}
        ${q.config.explanation ? `<div class="exam-muted">解析：${esc(q.config.explanation)}</div>` : ''}
      </div>
    `;
  }
  return feedbackHtml;
}

function renderCodeSplitWorkspace(q, idx, total, frozen, savedRecord) {
  const ans = state.drafts[q.id] || {};
  const langs = q.config?.allowedLanguages || ['c', 'python'];
  const curLang = langs.includes(ans.language) ? ans.language : langs[0];
  const curTemplate = q.config?.starterCode?.[curLang] || '';
  const scaffoldInfo = parseScaffold(curTemplate);
  const stdinVal = state.codeStdin[q.id] ?? q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
  const compileOut = state.lastCompileResult[q.id] || null;
  const runOut = state.lastRunResult[q.id] || null;
  const judgeOut = savedRecord?.codeResult || null;
  const lastAction = state.lastCodeAction[q.id] || (judgeOut ? 'judge' : (runOut ? 'run' : (compileOut ? 'compile' : '')));
  const publicCases = Array.isArray(q.config?.publicTestCases) ? q.config.publicTestCases : [];
  const hasSample = Boolean(q.config?.sampleInput || q.config?.sampleOutput || publicCases.length);
  const sampleInput = q.config?.sampleInput ?? publicCases[0]?.input ?? '';
  const sampleOutput = q.config?.sampleOutput ?? publicCases[0]?.expectedOutput ?? '';
  const extraPublicCases = publicCases.filter((tc, i) => !(i === 0 && tc.input === sampleInput && tc.expectedOutput === sampleOutput));
  const outputMetaHtml = renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction);
  const langLabel = (l) => (l === 'c' ? 'C 代码' : 'Python 代码');

  return `
    <div class="exam-code-split">
      <section class="exam-code-left" aria-label="题目描述与示例">
        <div class="exam-code-left-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="exam-badge tone-blue">第 ${idx + 1} / ${total} 题</span>
            <span class="exam-badge">在线编程题</span>
            <span class="exam-badge tone-purple">${q.points} 分</span>
            ${frozen ? `<span class="exam-badge tone-amber">${icon('lock')}已冻结只读</span>` : ''}
          </div>
          <h2 class="exam-q-title">${esc(q.title)}</h2>
          <div class="exam-code-meta-strip">
            <span>时限 ${q.config?.timeLimitMs || 2000} ms</span>
            <span>内存 ${q.config?.memoryLimitMb || 256} MiB</span>
            ${q.config?.totalTestCaseCount ? `<span>测试点 ${q.config.totalTestCaseCount} 个${q.config.hiddenTestCaseCount ? `（含 ${q.config.hiddenTestCaseCount} 隐藏）` : ''}</span>` : ''}
          </div>
        </div>

        <div class="exam-scaffold-callout" id="exam-scaffold-callout" ${scaffoldInfo.hasLocks ? '' : 'hidden'}>
          <strong class="exam-inline-icon-label">${icon('lock')}框架补全模式（共 ${scaffoldInfo.slotCount} 处可编辑空隙）</strong>
          <span>右侧灰色区域为出题人冻结代码框架，不可修改；请仅在高亮空隙处填写代码，行内空隙按 <code>Tab</code> 可快速跳至下一空隙。</span>
        </div>

        ${q.prompt ? `<div class="exam-q-prompt">${esc(q.prompt)}</div>` : ''}

        ${q.assets?.length ? `
          <div class="exam-assets-list">
            <strong style="font-size:12px">题目参考素材：</strong>
            ${q.assets.map((a) => `
              <a class="exam-btn exam-btn-sm" href="${esc(a.url)}" data-exam-asset="${esc(a.name)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>
            `).join('')}
          </div>
        ` : ''}

        ${hasSample ? `
          <div class="exam-sample-section">
            <div class="exam-sample-section-head">
              <strong>输入 / 输出示例</strong>
              ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" data-fill-sample-input="${esc(sampleInput)}">填入右侧输入</button>` : ''}
            </div>
            <div class="exam-sample-pair">
              <div class="exam-sample-box">
                <div class="exam-muted" style="font-size:12px;margin-bottom:4px">示例输入</div>
                <pre class="exam-pre">${esc(sampleInput || '(无输入)')}</pre>
              </div>
              <div class="exam-sample-box">
                <div class="exam-muted" style="font-size:12px;margin-bottom:4px">示例输出</div>
                <pre class="exam-pre">${esc(sampleOutput || '(无输出)')}</pre>
              </div>
            </div>
            ${extraPublicCases.map((tc, i) => `
              <div class="exam-sample-extra">
                <div class="exam-sample-section-head">
                  <span class="exam-muted" style="font-weight:600">${esc(tc.label || `公开样例 ${i + 2}`)}</span>
                  ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" data-fill-sample-input="${esc(tc.input || '')}">填入此样例</button>` : ''}
                </div>
                <div class="exam-sample-pair">
                  <div class="exam-sample-box">
                    <div class="exam-muted" style="font-size:12px;margin-bottom:4px">输入</div>
                    <pre class="exam-pre">${esc(tc.input || '(无输入)')}</pre>
                  </div>
                  <div class="exam-sample-box">
                    <div class="exam-muted" style="font-size:12px;margin-bottom:4px">输出</div>
                    <pre class="exam-pre">${esc(tc.expectedOutput || '(无输出)')}</pre>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${buildQuestionFeedbackHtml(q, savedRecord)}
      </section>

      <section class="exam-code-right" aria-label="在线代码编辑器与输入输出">
        <div class="exam-ide-bar">
          <div class="exam-ide-bar-left">
            ${langs.length === 1 ? `
              <span class="exam-lang-pill-static">${esc(langLabel(curLang))}</span>
            ` : `
              <div class="exam-lang-group" role="group" aria-label="编程语言">
                ${langs.map((l) => `
                  <button type="button" class="exam-lang-btn" data-code-lang="${esc(l)}" aria-pressed="${String(curLang === l)}" ${frozen ? 'disabled' : ''}>
                    ${esc(langLabel(l))}
                  </button>
                `).join('')}
              </div>
            `}
            <span class="exam-badge tone-amber" id="exam-scaffold-badge" ${scaffoldInfo.hasLocks ? '' : 'hidden'}>🔒 冻结框架 · ${scaffoldInfo.slotCount} 空</span>
          </div>

          <div class="exam-ide-bar-right">
            ${!frozen ? (() => {
              const busyHere = state.codeRunningKey === `${state.room?.attempt?.id || ''}:${q.id}`;
              return `
                <button type="button" class="exam-btn exam-btn-sm" id="exam-code-compile" title="仅编译/语法检查 (Ctrl+Shift+B)" ${busyHere ? 'disabled' : ''}>编译</button>
                <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-code-run" title="编译并使用左下输入运行 (Ctrl+Enter)" ${busyHere ? 'disabled' : ''}>${icon('play')}运行</button>
                ${q.config?.totalTestCaseCount ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-judge" title="运行全部公开及隐藏测试点并计分" ${busyHere ? 'disabled' : ''}>${icon('check-circle')}提交评测</button>` : ''}
                <button type="button" class="exam-btn exam-btn-sm" id="exam-code-reset" title="重置为初始框架/模板">重置</button>
                <span class="exam-ide-sep" aria-hidden="true"></span>
              `;
            })() : ''}
            <button type="button" class="exam-btn exam-btn-sm" id="exam-prev-q" ${idx <= 0 ? 'disabled' : ''}>${icon('arrow-left')}上一题</button>
            <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-next-q" ${idx >= total - 1 ? 'disabled' : ''}>下一题${icon('arrow-right')}</button>
          </div>
        </div>

        <div id="exam-monaco-host" class="exam-monaco-host exam-monaco-split"></div>

        <div class="exam-ide-io exam-ide-io-split">
          <div class="exam-io-panel exam-io-in">
            <div class="exam-io-head">
              <strong>输入 <span class="exam-muted" style="font-weight:400">(stdin)</span></strong>
              ${!frozen ? `
                <div style="display:flex;gap:4px">
                  ${hasSample ? `<button type="button" class="exam-btn exam-btn-xs" id="exam-fill-sample">填入样例</button>` : ''}
                  <button type="button" class="exam-btn exam-btn-xs" id="exam-clear-stdin">清空</button>
                </div>
              ` : ''}
            </div>
            <textarea id="exam-code-stdin" class="exam-textarea code-font exam-stdin-area" ${frozen ? 'disabled' : ''} placeholder="在此输入程序测试数据（点击上方「运行」时将喂入标准输入）…">${esc(stdinVal)}</textarea>
          </div>

          <div class="exam-io-panel exam-io-out">
            <div class="exam-io-head">
              <strong>输出</strong>
              <div id="exam-code-output-meta" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">${outputMetaHtml}</div>
            </div>
            <div id="exam-code-output-box" class="exam-output-scroll">
              ${renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction)}
            </div>
          </div>
        </div>
      </section>
    </div>
  `;
}

function renderQuestionWorkspace(q, idx, total, frozen, savedRecord, qFiles) {
  const ans = state.drafts[q.id] || {};
  const typeLabel = QUESTION_TYPE_LABELS[q.type] || q.type;

  let bodyHtml = '';

  if (q.type === 'single_choice') {
    const options = q.config?.options || [];
    bodyHtml = `
      <div class="exam-options">
        ${options.map((opt) => {
          const checked = String(ans.selected || '') === String(opt.id);
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="radio" name="q_${esc(q.id)}" value="${esc(opt.id)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span><strong>${esc(opt.id)}.</strong> ${esc(opt.text)}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'multiple_choice') {
    const options = q.config?.options || [];
    const selectedSet = new Set(Array.isArray(ans.selected) ? ans.selected : []);
    bodyHtml = `
      <div class="exam-options">
        ${options.map((opt) => {
          const checked = selectedSet.has(opt.id);
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="checkbox" data-multi-opt value="${esc(opt.id)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span><strong>${esc(opt.id)}.</strong> ${esc(opt.text)}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'true_false') {
    bodyHtml = `
      <div class="exam-options">
        ${[[true, '正确（对）'], [false, '错误（错）']].map(([val, label]) => {
          const checked = ans.selected === val;
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="radio" name="tf_${esc(q.id)}" value="${String(val)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span>${label}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'fill_blank') {
    const blanks = q.config?.blanks || [{ label: '空 1' }];
    const vals = Array.isArray(ans.blanks) ? ans.blanks : [];
    bodyHtml = `
      <div class="exam-blanks">
        ${blanks.map((b, i) => `
          <div class="exam-blank-row">
            <label for="blank_${i}">${esc(b.label || `空 ${i + 1}`)}</label>
            <input id="blank_${i}" class="exam-input" data-blank-idx="${i}" value="${esc(vals[i] ?? '')}" ${frozen ? 'disabled' : ''} placeholder="请输入答案…">
          </div>
        `).join('')}
      </div>
    `;
  } else if (q.type === 'short_answer') {
    bodyHtml = `
      <textarea id="exam-short-answer" class="exam-textarea" ${frozen ? 'disabled' : ''} placeholder="${esc(q.config?.placeholder || '请在此作答…')}">${esc(ans.text || '')}</textarea>
    `;
  } else if (q.type === 'code') {
    const langs = q.config?.allowedLanguages || ['c', 'python'];
    const curLang = langs.includes(ans.language) ? ans.language : langs[0];
    const stdinVal = state.codeStdin[q.id] ?? q.config?.sampleInput ?? '';
    const runOut = state.lastRunResult[q.id] || null;
    const judgeOut = savedRecord?.codeResult || null;
    const publicCases = q.config?.publicTestCases || [];

    bodyHtml = `
      ${(q.config?.sampleInput || q.config?.sampleOutput) ? `
        <div class="exam-split" style="gap:10px">
          <div>
            <div class="exam-muted" style="margin-bottom:4px">样例输入</div>
            <pre class="exam-pre">${esc(q.config.sampleInput || '(空)')}</pre>
          </div>
          <div>
            <div class="exam-muted" style="margin-bottom:4px">样例输出</div>
            <pre class="exam-pre">${esc(q.config.sampleOutput || '(空)')}</pre>
          </div>
        </div>
      ` : ''}

      <div class="exam-ide">
        <div class="exam-ide-bar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <div class="exam-lang-group" role="group" aria-label="编程语言">
              ${langs.map((l) => `
                <button type="button" class="exam-lang-btn" data-code-lang="${esc(l)}" aria-pressed="${String(curLang === l)}" ${frozen ? 'disabled' : ''}>
                  ${l === 'c' ? 'C 语言 (gcc)' : 'Python 3'}
                </button>
              `).join('')}
            </div>
            <span class="exam-muted">时限 ${q.config?.timeLimitMs || 2000} ms · 内存 ${q.config?.memoryLimitMb || 256} MiB</span>
            ${q.config?.totalTestCaseCount ? `<span class="exam-badge">测试点 ${q.config.totalTestCaseCount} 个（含 ${q.config.hiddenTestCaseCount || 0} 个隐藏点）</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-reset">重置模板</button>` : ''}
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-run" ${state.codeRunning ? 'disabled' : ''}>${icon('play')}自测运行 (Ctrl+Enter)</button>` : ''}
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-code-judge" ${state.codeRunning ? 'disabled' : ''}>${icon('check-circle')}提交测试点评测</button>` : ''}
          </div>
        </div>
        <div id="exam-monaco-host" class="exam-monaco-host"></div>
        <div class="exam-ide-io">
          <div class="exam-io-panel">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:13px">自测输入 (stdin)</strong>
              ${publicCases.length && !frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-fill-sample">填入样例</button>` : ''}
            </div>
            <textarea id="exam-code-stdin" class="exam-textarea code-font" style="min-height:110px" ${frozen ? 'disabled' : ''} placeholder="输入自定义测试数据…">${esc(stdinVal)}</textarea>
          </div>
          <div class="exam-io-panel" id="exam-code-output-box">
            ${renderCodeOutputPanel(runOut, judgeOut)}
          </div>
        </div>
      </div>
    `;
  } else if (q.type === 'file_upload') {
    const allowedExt = q.config?.allowedExtensions || [];
    const maxFiles = q.config?.maxFiles || 10;
    const maxFileMb = q.config?.maxFileMb || 100;
    bodyHtml = `
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
        <span class="exam-muted">允许提交格式：</span>
        ${allowedExt.map((ext) => `<span class="exam-badge">${esc(ext)}</span>`).join('')}
        <span class="exam-muted">（单文件 ≤ ${maxFileMb} MiB，本题最多 ${maxFiles} 个文件）</span>
      </div>

      ${!frozen ? `
        <div class="exam-dropzone" id="exam-dropzone">
          <div><strong>将 SolidWorks / C / Python / 嘉立创 EDA / ZIP 等实机文件拖到此处</strong></div>
          <div class="exam-muted">或点击下方按钮选择多个文件上传（实机阶段允许自由切屏）</div>
          <input type="file" id="exam-file-input" multiple accept="${esc(allowedExt.join(','))}" hidden>
          <button type="button" class="exam-btn exam-btn-blue" id="exam-file-pick">${icon('upload')}选择实机文件上传</button>
          ${state.uploadProgress ? `
            <div style="width:100%;max-width:420px">
              <div class="exam-muted" style="margin-bottom:4px">正在上传 ${esc(state.uploadProgress.name)} (${state.uploadProgress.pct}%)…</div>
              <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${state.uploadProgress.pct}%"></div></div>
            </div>
          ` : ''}
        </div>
      ` : ''}

      <div class="exam-file-list">
        ${qFiles.length ? qFiles.map((f) => `
          <div class="exam-file-row">
            <div class="exam-file-info">
              <div class="exam-file-name">${icon('file')} ${esc(f.originalName)}</div>
              <div class="exam-muted" style="font-size:12px">${formatBytes(f.sizeBytes)} · SHA-256: ${esc((f.sha256 || '').slice(0, 12))} · 上传于 ${formatDateTime(f.createdAt)}</div>
            </div>
            <div style="display:flex;gap:6px">
              <a class="exam-btn exam-btn-sm" href="${esc(f.url)}" download>${icon('download')}下载</a>
              ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-del-file="${esc(f.id)}">删除</button>` : ''}
            </div>
          </div>
        `).join('') : `<p class="exam-muted">暂未上传本题实机文件。</p>`}
      </div>

      <div class="exam-field">
        <label for="exam-file-note">实机补充说明（选填：例如主要思路、SolidWorks 版本、编译说明、测试现象）</label>
        <textarea id="exam-file-note" class="exam-textarea" style="min-height:90px" ${frozen ? 'disabled' : ''} placeholder="填写补充说明…">${esc(ans.note || '')}</textarea>
      </div>
    `;
  }

  // Show reference answer after graded if allowed (scores & grader notes are never shown to candidates)
  let feedbackHtml = '';
  if (q.config?.correctAnswer !== undefined || q.config?.correctAnswers || q.config?.referenceAnswer || q.config?.explanation) {
    const refText = q.config.correctAnswer !== undefined
      ? String(q.config.correctAnswer === true ? '正确' : q.config.correctAnswer === false ? '错误' : q.config.correctAnswer)
      : (Array.isArray(q.config.correctAnswers) ? q.config.correctAnswers.join(', ') : (q.config.referenceAnswer || ''));
    feedbackHtml += `
      <div class="exam-stage-box">
        ${refText ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(refText)}</span></div>` : ''}
        ${q.config.explanation ? `<div class="exam-muted">解析：${esc(q.config.explanation)}</div>` : ''}
      </div>
    `;
  }

  return `
    <div class="exam-q-head">
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px">
          <span class="exam-badge tone-blue">第 ${idx + 1} / ${total} 题</span>
          <span class="exam-badge">${esc(typeLabel)}</span>
          <span class="exam-badge tone-purple">${q.points} 分</span>
          ${frozen ? '<span class="exam-badge tone-amber">🔒 已冻结只读</span>' : ''}
        </div>
        <h2 class="exam-q-title">${esc(q.title)}</h2>
      </div>
      <div class="exam-q-head-actions">
        <button type="button" class="exam-btn exam-btn-sm" id="exam-prev-q" ${idx <= 0 ? 'disabled' : ''}>${icon('arrow-left')}上一题</button>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-next-q" ${idx >= total - 1 ? 'disabled' : ''}>下一题${icon('arrow-right')}</button>
      </div>
    </div>

    ${q.prompt ? `<div class="exam-q-prompt">${esc(q.prompt)}</div>` : ''}

    ${q.assets?.length ? `
      <div class="exam-assets-list">
        <strong style="font-size:12px">题目参考素材：</strong>
        ${q.assets.map((a) => `
          <a class="exam-btn exam-btn-sm" href="${esc(a.url)}" data-exam-asset="${esc(a.name)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>
        `).join('')}
      </div>
    ` : ''}

    ${bodyHtml}
    ${feedbackHtml}
  `;
}

function renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction) {
  const active = lastAction === 'compile' ? compileOut : (lastAction === 'run' ? runOut : (lastAction === 'judge' ? judgeOut : (judgeOut || runOut || compileOut)));
  if (!active) return '';
  if (active === compileOut && lastAction === 'compile') {
    const ok = Boolean(active.compiled);
    const tone = ok ? 'green' : (active.status === 'CE' || active.status === 'INVALID' ? 'red' : 'amber');
    const label = ok ? (active.language === 'python' ? '语法检查通过' : '编译通过') : (VERDICT_META[active.status]?.label || '编译失败');
    return `
      <span class="exam-badge tone-${tone}">${esc(label)}</span>
      ${active.compileDurationMs ? `<span class="exam-muted">${active.compileDurationMs} ms</span>` : ''}
    `;
  }
  const v = VERDICT_META[active.status] || { label: active.status, tone: 'muted' };
  const ms = active.durationMs || active.compileDurationMs || 0;
  return `
    <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
    ${active.totalCount !== undefined ? `<span class="exam-badge">通过 ${active.passedCount}/${active.totalCount}</span>` : ''}
    ${ms ? `<span class="exam-muted">${ms} ms</span>` : ''}
  `;
}

function renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction = '') {
  const renderCompileBlock = (res) => {
    const ok = Boolean(res.compiled);
    const tone = ok ? 'green' : (res.status === 'CE' || res.status === 'INVALID' ? 'red' : 'amber');
    const label = ok
      ? (res.language === 'python' ? '语法检查通过' : '编译通过')
      : (VERDICT_META[res.status]?.label || '编译失败');
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>${res.language === 'python' ? '语法检查结果' : '编译结果'}</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${tone}">${esc(label)}</span>
            ${res.compileDurationMs ? `<span class="exam-muted">${res.compileDurationMs} ms</span>` : ''}
          </div>
        </div>
        ${res.compileOutput
          ? `<pre class="exam-pre">${esc(res.compileOutput)}</pre>`
          : `<div class="exam-muted" style="color:var(--ex-green)">${res.language === 'python' ? '✓ 未发现语法错误，可点击「运行」测试输出。' : '✓ 编译成功，无错误或警告，可点击「运行」查看输出。'}</div>`}
      </div>
    `;
  };

  const renderRunBlock = (res) => {
    const v = VERDICT_META[res.status] || { label: res.status, tone: 'muted' };
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>运行结果</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
            ${res.durationMs ? `<span class="exam-muted">${res.durationMs} ms</span>` : ''}
          </div>
        </div>
        ${res.compileOutput ? `<div><div class="exam-muted" style="font-size:12px">编译信息</div><pre class="exam-pre">${esc(res.compileOutput)}</pre></div>` : ''}
        ${res.compiled ? `
          <div><div class="exam-muted" style="font-size:12px">标准输出 (stdout)</div><pre class="exam-pre">${esc(res.stdout || '(无输出)')}</pre></div>
          ${res.stderr ? `<div><div class="exam-muted" style="font-size:12px">标准错误 (stderr)</div><pre class="exam-pre">${esc(res.stderr)}</pre></div>` : ''}
        ` : ''}
      </div>
    `;
  };

  const renderJudgeBlock = (res) => {
    const v = VERDICT_META[res.status] || { label: res.status, tone: 'muted' };
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>测试点评测</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
            ${res.totalCount !== undefined ? `<span class="exam-badge">通过 ${res.passedCount}/${res.totalCount}</span>` : ''}
          </div>
        </div>
        ${res.compileOutput && !res.compiled ? `<pre class="exam-pre">${esc(res.compileOutput)}</pre>` : ''}
        ${Array.isArray(res.cases) && res.cases.length ? `
          <div class="exam-cases-list">
            ${res.cases.map((c) => {
              const cv = VERDICT_META[c.status] || { label: c.status, tone: 'muted' };
              return `
                <div class="exam-case-row">
                  <div class="exam-case-head">
                    <span><strong>${esc(c.label || c.id)}</strong>${c.hidden ? '（隐藏测试点）' : ''}</span>
                    <span><span class="exam-badge tone-${cv.tone}">${esc(c.status)}</span> <span class="exam-muted">${c.durationMs || 0} ms</span></span>
                  </div>
                  ${!c.hidden && c.status !== 'AC' ? `
                    <div class="exam-muted">期望输出：<code>${esc(c.expectedOutput ?? '')}</code> · 实际输出：<code>${esc(c.stdout ?? '')}</code>${c.stderr ? ` · stderr: ${esc(c.stderr)}` : ''}</div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;
  };

  const parts = [];
  if (lastAction === 'compile' && compileOut) {
    parts.push(renderCompileBlock(compileOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  } else if (lastAction === 'run' && runOut) {
    parts.push(renderRunBlock(runOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  } else if (lastAction === 'judge' && judgeOut) {
    parts.push(renderJudgeBlock(judgeOut));
    if (runOut) parts.push(renderRunBlock(runOut));
  } else {
    if (runOut) parts.push(renderRunBlock(runOut));
    if (compileOut && !runOut) parts.push(renderCompileBlock(compileOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  }

  if (!parts.length) {
    return `<div class="exam-muted" style="padding:10px 0">点击上方「编译」检查语法，点击「运行」配合左下角输入查看运行输出，点击「提交评测」运行全部测试点并计分。</div>`;
  }
  return parts.join('');
}

function bindRoomEvents(currentQ, activeList, qIndex, frozen) {
  app.querySelectorAll('[data-back-lobby]').forEach((btn) => {
    btn.onclick = () => openLobby();
  });
  app.querySelectorAll('[data-exam-asset]').forEach((link) => {
    link.addEventListener('click', () => {
      if (guardArmed) {
        // Briefly absorb browser download bar/prompt focus blip on legitimate exam asset download.
        assetDownloadGraceUntil = Date.now() + 2500;
      }
    });
  });
  app.querySelector('#exam-enter-fs-gate')?.addEventListener('click', async () => {
    try {
      await document.documentElement.requestFullscreen?.();
    } catch {
      toast('浏览器阻止了全屏请求，请允许全屏后重试。');
      return;
    }
    state.needsFullscreenGate = false;
    render();
    armWrittenGuard(450);
  });

  app.querySelectorAll('[data-room-tab]').forEach((btn) => {
    btn.onclick = () => {
      state.roomTab = btn.dataset.roomTab;
      const list = state.roomTab === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
      state.currentQId = list[0]?.id || '';
      render();
    };
  });
  app.querySelectorAll('[data-q-jump]').forEach((btn) => {
    btn.onclick = () => {
      state.currentQId = btn.dataset.qJump;
      render();
    };
  });
  app.querySelector('#exam-prev-q')?.addEventListener('click', () => {
    if (qIndex > 0) {
      state.currentQId = activeList[qIndex - 1].id;
      render();
    }
  });
  app.querySelector('#exam-next-q')?.addEventListener('click', () => {
    if (qIndex >= 0 && qIndex < activeList.length - 1) {
      state.currentQId = activeList[qIndex + 1].id;
      render();
    }
  });

  // Finish Written -> Enter Practical (in-DOM modal ONLY — never native confirm!)
  app.querySelector('#exam-finish-written')?.addEventListener('click', () => {
    const writtenQs = state.room.writtenQuestions || [];
    const unanswered = writtenQs
      .map((q, i) => (isQuestionAnswered(q) ? null : i + 1))
      .filter(Boolean);
    openConfirmModal({
      title: '确认完成笔试并进入实机阶段？',
      confirmText: '确认冻结笔试，进入实机',
      messageHtml: `
        <p style="margin-bottom:10px">你已完成笔试 <strong>${writtenQs.length - unanswered.length} / ${writtenQs.length}</strong> 题${unanswered.length ? `（未作答题号：<strong>第 ${unanswered.join('、')} 题</strong>）` : ''}。</p>
        <div class="exam-rules-box">
          <ul>
            <li>确认后，<strong>笔试所有题目答案与代码将立即永久冻结</strong>，不可再修改。</li>
            <li>考试<strong>尚未交卷</strong>：系统将自动退出全屏并<strong>解除切屏限制</strong>，进入第二阶段「实机部分」。</li>
            <li>实机阶段限时 <strong>${state.room.exam.practicalDurationMin} 分钟</strong>，允许切换 SolidWorks / Keil / 嘉立创 EDA / 本地编译器，完成后上传文件并最终交卷。</li>
          </ul>
        </div>
      `,
      async onConfirm() {
        const payload = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/finish-written`, {
          method: 'POST',
          data: { drafts: collectSectionDrafts('written') },
        });
        // Disarm guard ONLY after server confirms written phase is frozen and transitioned.
        disarmWrittenGuard();
        document.exitFullscreen?.().catch(() => {});
        applyRoomPayload(payload);
        render();
        startRoomTimers();
        toast('笔试已冻结！已进入实机阶段，当前允许切屏使用本地软件。', 4500);
      },
    });
  });

  // Final Submit (in-DOM modal ONLY!)
  app.querySelector('#exam-final-submit')?.addEventListener('click', () => {
    const isPractical = state.room.attempt.status === 'practical';
    const sectionQs = isPractical ? state.room.practicalQuestions : state.room.writtenQuestions;
    const unanswered = sectionQs
      .map((q, i) => (isQuestionAnswered(q) ? null : i + 1))
      .filter(Boolean);
    const fileCount = (state.room.files || []).length;
    openConfirmModal({
      title: '确认最终交卷？',
      confirmText: '确认交卷',
      confirmClass: 'exam-btn-primary',
      messageHtml: `
        <p style="margin-bottom:8px">当前${isPractical ? '实机' : '笔试'}已完成 <strong>${sectionQs.length - unanswered.length} / ${sectionQs.length}</strong> 题${isPractical ? `，已上传实机文件 <strong>${fileCount}</strong> 个` : ''}。</p>
        ${unanswered.length ? `<p class="exam-muted" style="color:var(--ex-amber);margin-bottom:8px">提醒：第 ${unanswered.join('、')} 题尚未填写或上传内容。</p>` : ''}
        <p class="exam-muted">最终交卷后整场考试将锁定只读，答卷自动提交给组长审批与阅卷（成绩与排名仅管理员与组长可见）。</p>
      `,
      async onConfirm() {
        const section = isPractical ? 'practical' : 'written';
        const payload = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/submit`, {
          method: 'POST',
          data: { drafts: collectSectionDrafts(section) },
        });
        disarmWrittenGuard();
        document.exitFullscreen?.().catch(() => {});
        stopRoomTimers();
        applyRoomPayload(payload);
        render();
        toast('交卷成功！');
      },
    });
  });

  if (!currentQ) return;

  // Bind question-type specific controls
  if (!frozen) {
    if (currentQ.type === 'single_choice') {
      app.querySelectorAll(`input[name="q_${CSS.escape(currentQ.id)}"]`).forEach((input) => {
        input.onchange = () => {
          app.querySelectorAll('.exam-option').forEach((el) => el.classList.remove('selected'));
          input.closest('.exam-option')?.classList.add('selected');
          scheduleSaveAnswer(currentQ.id, { selected: input.value });
        };
      });
    } else if (currentQ.type === 'multiple_choice') {
      app.querySelectorAll('[data-multi-opt]').forEach((input) => {
        input.onchange = () => {
          input.closest('.exam-option')?.classList.toggle('selected', input.checked);
          const selected = [...app.querySelectorAll('[data-multi-opt]:checked')].map((el) => el.value);
          scheduleSaveAnswer(currentQ.id, { selected });
        };
      });
    } else if (currentQ.type === 'true_false') {
      app.querySelectorAll(`input[name="tf_${CSS.escape(currentQ.id)}"]`).forEach((input) => {
        input.onchange = () => {
          app.querySelectorAll('.exam-option').forEach((el) => el.classList.remove('selected'));
          input.closest('.exam-option')?.classList.add('selected');
          scheduleSaveAnswer(currentQ.id, { selected: input.value === 'true' });
        };
      });
    } else if (currentQ.type === 'fill_blank') {
      const inputs = [...app.querySelectorAll('[data-blank-idx]')];
      for (const input of inputs) {
        input.oninput = () => {
          const blanks = inputs.map((el) => el.value);
          scheduleSaveAnswer(currentQ.id, { blanks });
        };
      }
    } else if (currentQ.type === 'short_answer') {
      const ta = app.querySelector('#exam-short-answer');
      if (ta) {
        ta.oninput = () => scheduleSaveAnswer(currentQ.id, { text: ta.value });
      }
    } else if (currentQ.type === 'file_upload') {
      const noteEl = app.querySelector('#exam-file-note');
      if (noteEl) {
        noteEl.oninput = () => scheduleSaveAnswer(currentQ.id, { note: noteEl.value });
      }
      const fileInput = app.querySelector('#exam-file-input');
      const dropzone = app.querySelector('#exam-dropzone');
      app.querySelector('#exam-file-pick')?.addEventListener('click', () => fileInput?.click());
      if (fileInput) {
        fileInput.onchange = async () => {
          const selected = [...(fileInput.files || [])];
          fileInput.value = '';
          if (selected.length) await uploadPracticalFiles(currentQ.id, selected);
        };
      }
      if (dropzone) {
        dropzone.ondragover = (e) => {
          e.preventDefault();
          dropzone.classList.add('dragover');
        };
        dropzone.ondragleave = () => dropzone.classList.remove('dragover');
        dropzone.ondrop = async (e) => {
          e.preventDefault();
          dropzone.classList.remove('dragover');
          const dropped = [...(e.dataTransfer?.files || [])];
          if (dropped.length) await uploadPracticalFiles(currentQ.id, dropped);
        };
      }
      app.querySelectorAll('[data-del-file]').forEach((btn) => {
        btn.onclick = () => {
          const fileId = btn.dataset.delFile;
          openConfirmModal({
            title: '删除已上传文件？',
            messageHtml: '<p>删除后可重新上传新文件。</p>',
            confirmText: '确认删除',
            confirmClass: 'exam-btn-danger',
            async onConfirm() {
              await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
              state.room.files = state.room.files.filter((f) => f.id !== fileId);
              render();
              toast('文件已删除');
            },
          });
        };
      });
    }
  }

  // Mount Monaco Editor for code question (even in frozen/readOnly mode!)
  if (currentQ.type === 'code') {
    mountCodeEditorForQuestion(currentQ, frozen);
  }
}

async function mountCodeEditorForQuestion(q, frozen) {
  const host = document.querySelector('#exam-monaco-host');
  if (!host) return;
  const attemptId = state.room?.attempt?.id || '';
  const runKey = `${attemptId}:${q.id}`;
  const ans = state.drafts[q.id];
  const langs = q.config?.allowedLanguages || ['c', 'python'];
  let curLang = ans?.language && langs.includes(ans.language) ? ans.language : langs[0];
  let curTemplate = q.config?.starterCode?.[curLang] || '';
  const savedCode = typeof ans?.code === 'string' ? ans.code : undefined;
  const initialExtracted = extractDisplayAndRanges(curTemplate, savedCode, { allowLegacyFallback: frozen });
  const initialCode = initialExtracted.text;

  const isStillActiveHere = () => (
    state.view === 'room'
    && state.room?.attempt?.id === attemptId
    && state.currentQId === q.id
    && document.body.contains(host)
  );

  const setActionButtonsDisabled = (flag) => {
    if (!isStillActiveHere()) return;
    for (const sel of ['#exam-code-compile', '#exam-code-run', '#exam-code-judge']) {
      const btn = document.querySelector(sel);
      if (btn) btn.disabled = flag;
    }
  };

  const refreshOutputPanel = () => {
    if (!isStillActiveHere()) return;
    const compileOut = state.lastCompileResult[q.id] || null;
    const runOut = state.lastRunResult[q.id] || null;
    const judgeOut = state.room.answers[q.id]?.codeResult || null;
    const lastAction = state.lastCodeAction[q.id] || '';
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction);
    if (outBox) outBox.innerHTML = renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction);
  };

  const clearStaleJudgeLocally = () => {
    if (state.room?.answers?.[q.id]?.codeResult) {
      state.room.answers[q.id] = { ...state.room.answers[q.id], codeResult: null, autoScore: null };
    }
  };

  const syncScaffoldBadges = (templateStr) => {
    const info = parseScaffold(templateStr);
    const badge = document.querySelector('#exam-scaffold-badge');
    if (badge) {
      badge.hidden = !info.hasLocks;
      badge.textContent = `🔒 冻结框架 · ${info.slotCount} 空`;
    }
    const callout = document.querySelector('#exam-scaffold-callout');
    if (callout) {
      callout.hidden = !info.hasLocks;
      const strong = callout.querySelector('strong');
      if (strong) strong.textContent = `🔒 框架补全模式（共 ${info.slotCount} 处可编辑空隙）`;
    }
  };

  const runCompileOnly = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const code = activeEditor ? activeEditor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">正在编译…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并检查语法…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/compile`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      state.lastCompileResult[q.id] = res.result;
      state.lastCodeAction[q.id] = 'compile';
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '编译失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  const runSelfTest = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const code = activeEditor ? activeEditor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    const stdin = document.querySelector('#exam-code-stdin')?.value ?? '';
    state.codeStdin[q.id] = stdin;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">运行中…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并运行代码…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/run`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code, stdin },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      state.lastRunResult[q.id] = res.result;
      state.lastCodeAction[q.id] = 'run';
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '运行失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  const runJudge = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const code = activeEditor ? activeEditor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">评测中…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并运行全部测试点…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/judge`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      // Only attach judge result if candidate hasn't switched code/language since submitting
      const curDraft = state.drafts[q.id];
      if (!curDraft || (curDraft.language === reqLang && curDraft.code === code)) {
        state.room.answers[q.id] = {
          ...(state.room.answers[q.id] || { questionId: q.id, section: q.section }),
          answer: { language: reqLang, code },
          codeResult: res.result,
          autoScore: res.autoScore,
        };
        state.lastCodeAction[q.id] = 'judge';
        refreshOutputPanel();
        updateNavButtonsAnsweredState();
      }
      toast(`评测完成：${res.result.status}${res.result.totalCount ? `（通过 ${res.result.passedCount}/${res.result.totalCount}）` : ''}`);
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '评测失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  try {
    const mod = await loadMonacoModule();
    if (!isStillActiveHere()) return;
    disposeActiveEditor();
    activeEditor = mod.createExamCodeEditor(host, {
      language: curLang,
      value: savedCode,
      scaffoldTemplate: curTemplate,
      readOnly: frozen,
      onChange(nextCode) {
        if (frozen) return;
        clearStaleJudgeLocally();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: nextCode };
        scheduleSaveAnswer(q.id, { language: curLang, code: nextCode });
      },
      onCompile() {
        void runCompileOnly();
      },
      onRun() {
        void runSelfTest();
      },
      onLockedEditAttempt(msg) {
        toast(msg || '灰色区域为出题人冻结代码框架，请仅在高亮空隙内编写代码。', 2600);
      },
    });
    if (!frozen && !state.needsFullscreenGate && initialExtracted.hasLocks) {
      activeEditor.focusFirstSlot();
    }
  } catch (err) {
    if (!isStillActiveHere()) return;
    host.innerHTML = `<textarea id="exam-code-fallback" class="exam-textarea code-font" style="height:100%" ${frozen ? 'disabled' : ''}>${esc(initialCode)}</textarea>`;
    const fb = host.querySelector('#exam-code-fallback');
    if (fb && !frozen) {
      fb.oninput = () => {
        clearStaleJudgeLocally();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: fb.value };
        scheduleSaveAnswer(q.id, { language: curLang, code: fb.value });
      };
    }
    activeEditor = {
      getValue: () => fb?.value ?? '',
      setValue: (next) => { if (fb) fb.value = String(next ?? ''); },
      setScaffold: (tmpl, val) => {
        const ex = extractDisplayAndRanges(tmpl, val, { allowLegacyFallback: frozen });
        if (fb) fb.value = ex.text;
      },
      focusFirstSlot: () => fb?.focus(),
      dispose: () => {},
    };
    toast('Monaco 加载异常，已降级为纯文本代码框：' + err.message);
  }

  document.querySelector('#exam-code-stdin')?.addEventListener('input', (e) => {
    state.codeStdin[q.id] = e.target.value;
  });
  const setStdinText = (val) => {
    state.codeStdin[q.id] = val;
    const el = document.querySelector('#exam-code-stdin');
    if (el) el.value = val;
  };
  document.querySelector('#exam-fill-sample')?.addEventListener('click', () => {
    const sample = q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
    setStdinText(sample);
  });
  document.querySelector('#exam-clear-stdin')?.addEventListener('click', () => {
    setStdinText('');
  });
  document.querySelectorAll('[data-fill-sample-input]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setStdinText(btn.dataset.fillSampleInput || '');
      toast('已将示例输入填入右侧输入框', 1800);
    });
  });
  document.querySelector('#exam-code-compile')?.addEventListener('click', runCompileOnly);
  document.querySelector('#exam-code-run')?.addEventListener('click', runSelfTest);
  document.querySelector('#exam-code-judge')?.addEventListener('click', runJudge);
  document.querySelector('#exam-code-reset')?.addEventListener('click', () => {
    const info = parseScaffold(curTemplate);
    openConfirmModal({
      title: info.hasLocks ? '重置可编辑空隙？' : '重置当前代码？',
      messageHtml: info.hasLocks
        ? '<p>将清空你在框架空隙中填写的内容，恢复本题初始锁定框架。</p>'
        : '<p>将恢复本题默认初始代码，当前编辑内容会被覆盖。</p>',
      confirmText: '确认重置',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        const cleanInitial = info.initialCode;
        clearStaleJudgeLocally();
        delete state.lastCompileResult[q.id];
        delete state.lastRunResult[q.id];
        delete state.lastCodeAction[q.id];
        activeEditor?.setScaffold(curTemplate, cleanInitial, curLang);
        activeEditor?.focusFirstSlot();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: cleanInitial };
        scheduleSaveAnswer(q.id, { language: curLang, code: cleanInitial });
        refreshOutputPanel();
        updateNavButtonsAnsweredState();
      },
    });
  });

  document.querySelectorAll('[data-code-lang]').forEach((btn) => {
    btn.onclick = () => {
      if (frozen) return;
      const nextLang = btn.dataset.codeLang;
      if (nextLang === curLang) return;
      const curText = activeEditor ? activeEditor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
      const prevTemplate = q.config?.starterCode?.[curLang] || '';
      if (state.drafts[q.id] !== undefined || curText !== parseScaffold(prevTemplate).initialCode) {
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: curText };
      }
      curLang = nextLang;
      curTemplate = q.config?.starterCode?.[nextLang] || '';
      const rawNext = state.codeBuffers[q.id]?.[nextLang];
      const nextExtracted = extractDisplayAndRanges(curTemplate, typeof rawNext === 'string' ? rawNext : undefined, { allowLegacyFallback: false });
      document.querySelectorAll('[data-code-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.codeLang === nextLang)));
      syncScaffoldBadges(curTemplate);
      delete state.lastCompileResult[q.id];
      delete state.lastRunResult[q.id];
      delete state.lastCodeAction[q.id];
      activeEditor?.setScaffold(curTemplate, typeof rawNext === 'string' ? rawNext : undefined, nextLang);
      if (typeof rawNext === 'string') {
        clearStaleJudgeLocally();
        scheduleSaveAnswer(q.id, { language: nextLang, code: nextExtracted.text });
      }
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    };
  });
}

function uploadSingleFileWithProgress(attemptId, questionId, file, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('questionId', questionId);
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/exams/attempts/${encodeURIComponent(attemptId)}/files`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `上传失败（${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error('网络异常，上传中断。'));
    xhr.send(form);
  });
}

async function uploadPracticalFiles(questionId, fileList) {
  const attemptId = state.room.attempt.id;
  for (const file of fileList) {
    state.uploadProgress = { name: file.name, pct: 0 };
    render();
    try {
      const res = await uploadSingleFileWithProgress(attemptId, questionId, file, (pct) => {
        state.uploadProgress = { name: file.name, pct };
        const fill = document.querySelector('.exam-progress-fill');
        if (fill) fill.style.width = `${pct}%`;
      });
      state.room.files.push(res.file);
      toast(`已上传：${file.name}`);
    } catch (err) {
      toast(`${file.name} 上传失败：${err.message}`, 5000);
    }
  }
  state.uploadProgress = null;
  render();
}

// ---------------------------------------------------------------------------
// View 4: Question Authoring & Paper Library (编写试题 — STRICTLY Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function renderBuilder(animate = true) {
  const center = state.authorCenter;
  const papers = center?.papers || [];
  const b = state.builder;
  const perms = center?.permissions || state.shellPermissions;

  if (!papers.length || !b?.paper) {
    const actionsHtml = `
      <button type="button" class="exam-btn exam-btn-sm" data-open-import>${icon('upload')}JSON 导入试卷</button>
      <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-open-create>${icon('plus')}新建试卷</button>
    `;
    const stage = mountWorkspaceShell('author', perms, actionsHtml);
    setStageContent(stage, `
      <div class="exam-empty">
        <p><strong>暂无可编写的试卷</strong></p>
        <p class="exam-muted">试卷库与「考试发布」完全独立。先新建一份试卷或导入 JSON 试卷，即可在此添加笔试题、C/Python 编程题与实机文件题，随时发布为一场或多场考试。</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <button type="button" class="exam-btn exam-btn-primary" data-open-create>${icon('plus')}新建第一份试卷</button>
          <button type="button" class="exam-btn" data-open-import>${icon('upload')}JSON 导入试卷</button>
        </div>
      </div>
    `, animate);
    app.querySelectorAll('[data-open-create]').forEach((btn) => { btn.onclick = () => showCreatePaperModal(); });
    app.querySelectorAll('[data-open-import]').forEach((btn) => { btn.onclick = () => showImportPaperModal(); });
    return;
  }

  const { paper, questions } = b;
  const writtenQs = questions.filter((q) => q.section === 'written');
  const practicalQs = questions.filter((q) => q.section === 'practical');
  const tracks = center?.tracks || state.lobby?.tracks || [];
  const teams = center?.teams || state.lobby?.teams || [];
  const publishedExams = Array.isArray(paper.publishedExams) ? paper.publishedExams : [];

  const renderSectionPanel = (section, label, desc, list) => `
    <div class="exam-panel">
      <div class="exam-panel-head">
        <div>
          <strong>${label}</strong>
          <div class="exam-muted">${desc} · 共 ${list.length} 题 / ${list.reduce((s, q) => s + q.points, 0)} 分</div>
        </div>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-add-question="${section}">${icon('plus')}添加题目</button>
      </div>
      <div class="exam-panel-body">
        ${list.length ? `
          <div class="exam-builder-q-list">
            ${list.map((q, idx) => `
              <div class="exam-builder-q exam-stagger-item" style="--ex-idx:${idx}">
                <div class="exam-builder-q-head">
                  <div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                      <span class="exam-badge">#${idx + 1}</span>
                      <span class="exam-badge tone-blue">${esc(QUESTION_TYPE_LABELS[q.type] || q.type)}</span>
                      <span class="exam-badge tone-purple">${q.points} 分</span>
                      ${q.type === 'code' ? `<span class="exam-badge">测试点 ${(q.config?.testCases || []).length}</span>` : ''}
                      ${q.type === 'code' ? (() => {
                        const cInfo = parseScaffold(q.config?.starterCode?.c || '');
                        const pyInfo = parseScaffold(q.config?.starterCode?.python || '');
                        const slots = cInfo.slotCount + pyInfo.slotCount;
                        return slots > 0 ? `<span class="exam-badge tone-amber">🔒 冻结框架 · ${slots} 空</span>` : '';
                      })() : ''}
                      ${q.type === 'file_upload' ? (() => {
                        const rawExts = q.config?.allowedExtensions;
                        const extList = Array.isArray(rawExts)
                          ? rawExts
                          : (typeof rawExts === 'string' ? rawExts.split(/[\s,，;；]+/).filter(Boolean) : []);
                        return `<span class="exam-badge">${esc(extList.slice(0, 4).join(' '))}…</span>`;
                      })() : ''}
                    </div>
                    <strong>${esc(q.title)}</strong>
                  </div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <button type="button" class="exam-btn exam-btn-sm" data-move-q="${esc(q.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="exam-btn exam-btn-sm" data-move-q="${esc(q.id)}" data-dir="1" ${idx === list.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="exam-btn exam-btn-sm" data-edit-q="${esc(q.id)}">编辑</button>
                    <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-del-q="${esc(q.id)}">删除</button>
                  </div>
                </div>
                ${q.prompt ? `<div class="exam-muted" style="white-space:pre-wrap;max-height:70px;overflow:hidden">${esc(q.prompt)}</div>` : ''}
                ${q.assets?.length ? `<div class="exam-muted" style="font-size:12px">参考附件：${q.assets.map((a) => esc(a.name)).join('、')}</div>` : ''}
              </div>
            `).join('')}
          </div>
        ` : `<p class="exam-muted">暂未添加题目，点击右上角「添加题目」或通过 JSON 导入。</p>`}
      </div>
    </div>
  `;

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" data-open-import>${icon('upload')}导入 JSON</button>
    <button type="button" class="exam-btn exam-btn-sm" id="exam-export-json">${icon('download')}导出 JSON</button>
    <button type="button" class="exam-btn exam-btn-sm" id="exam-save-draft">保存试卷</button>
    <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-open-create>${icon('plus')}新建试卷</button>
  `;

  const stage = mountWorkspaceShell('author', perms, actionsHtml);
  const stageHtml = `
    <div class="exam-selector-bar" role="group" aria-label="选择要编写试题的试卷">
      <span class="exam-selector-label">选择试卷</span>
      ${papers.map((p) => {
        const selected = p.id === paper.id;
        const qTotal = Number(p.writtenCount || 0) + Number(p.practicalCount || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-author-paper="${esc(p.id)}" aria-pressed="${String(selected)}">
            <span>${esc(p.title)}</span>
            <span class="exam-badge tone-purple">${esc(p.trackLabel)}</span>
            <span class="exam-badge">${qTotal} 题</span>
            ${p.publishedCount > 0 ? `<span class="exam-badge tone-green">已发 ${p.publishedCount} 场</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-panel" style="margin-bottom:20px">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('sliders')}试卷基础与防切屏配置</strong>
          <span class="exam-badge tone-purple">${esc(paper.trackLabel)}</span>
          <span class="exam-badge">共 ${questions.length} 题 · 满分 ${paper.totalPoints} 分</span>
          ${publishedExams.length > 0
            ? `<span class="exam-badge tone-green">已发布 ${publishedExams.length} 场考试</span>`
            : `<span class="exam-badge">未发布考试</span>`}
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" id="exam-delete-exam">${TRASH_ICON_SVG}删除试卷</button>
          <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-save-meta">发布考试</button>
        </div>
      </div>
      <form class="exam-panel-body" id="exam-meta-form">
        <div class="exam-form-grid">
          <div class="exam-field" style="grid-column:span 2">
            <label>试卷名称</label>
            <input class="exam-input" name="title" value="${esc(paper.title)}" required maxlength="160">
          </div>
          <div class="exam-field">
            <label>考核方向 / 组别</label>
            <select class="exam-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}" ${paper.track === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>绑定组织分组（选填）</label>
            <select class="exam-select" name="teamId">
              <option value="">不限定组织分组</option>
              ${teams.map((t) => `<option value="${esc(t.id)}" ${paper.teamId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>参考范围</label>
            <select class="exam-select" name="scope">
              <option value="all" ${paper.scope === 'all' ? 'selected' : ''}>全队/招新已登录成员均可参加</option>
              <option value="team_only" ${paper.scope === 'team_only' ? 'selected' : ''}>仅限所绑分组内成员</option>
            </select>
          </div>
          <div class="exam-field">
            <label>笔试限时（分钟）</label>
            <input class="exam-input" type="number" name="writtenDurationMin" min="1" max="480" value="${paper.writtenDurationMin}">
          </div>
          <div class="exam-field">
            <label>实机限时（分钟）</label>
            <input class="exam-input" type="number" name="practicalDurationMin" min="1" max="720" value="${paper.practicalDurationMin || 90}">
          </div>
          <div class="exam-field">
            <label>笔试切屏上限（1 = 切屏即结束交卷）</label>
            <input class="exam-input" type="number" name="maxViolations" min="1" max="10" value="${paper.maxViolations}">
          </div>
        </div>
        <div class="exam-field">
          <label>试卷简介与注意事项</label>
          <textarea class="exam-textarea" name="description" style="min-height:76px">${esc(paper.description)}</textarea>
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center">
          <label class="exam-check"><input type="checkbox" name="hasPractical" ${paper.hasPractical ? 'checked' : ''}>开启第二阶段「实机部分」（冻结笔试并开放切屏与文件提交）</label>
          <label class="exam-check"><input type="checkbox" name="showAnswerAfterGrade" ${paper.showAnswerAfterGrade ? 'checked' : ''}>阅卷完成后向考生公开参考答案与解析</label>
          <span class="exam-muted" style="font-size:12px">🔒 成绩与排名仅管理员与本组组长可见，不会向参考人展示</span>
        </div>
        ${publishedExams.length > 0 ? `
          <div class="exam-handoff-banner" style="margin-top:4px;margin-bottom:0">
            <span>已基于本试卷发布 <strong>${publishedExams.length}</strong> 场独立考试（${publishedExams.slice(0, 3).map((ex) => `「${esc(ex.title)}」`).join('、')}${publishedExams.length > 3 ? ' 等' : ''}）。修改或删除本试卷不会影响已发布考试，删除已发布考试也不会影响本试卷。</span>
            <button type="button" class="exam-btn exam-btn-sm" id="paper-goto-lobby">前往「考试发布」查看 →</button>
          </div>
        ` : ''}
      </form>
    </div>

    <div class="exam-split">
      ${renderSectionPanel('written', '第一阶段：笔试题目（禁切屏）', '支持单选/多选/判断/填空/简答/在线编程(C&Python)', writtenQs)}
      ${renderSectionPanel('practical', '第二阶段：实机题目（允许切屏）', '支持实机文件交付(.c/.py/.sldprt/.epro/.zip等)、在线编程与简答', practicalQs)}
    </div>
  `;
  setStageContent(stage, stageHtml, animate);
  state.builderFormDirty = false;
  const metaFormEl = stage.querySelector('#exam-meta-form');
  if (metaFormEl) {
    metaFormEl.addEventListener('input', () => { state.builderFormDirty = true; });
    metaFormEl.addEventListener('change', () => { state.builderFormDirty = true; });
  }

  app.querySelector('[data-open-create]')?.addEventListener('click', () => showCreatePaperModal());
  app.querySelector('[data-open-import]')?.addEventListener('click', () => showImportPaperModal());
  stage.querySelector('#paper-goto-lobby')?.addEventListener('click', () => runSafeNav(() => openLobby(), 'publish'));

  stage.querySelectorAll('[data-switch-author-paper]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchAuthorPaper !== paper.id) {
        runSafeNav(() => openBuilder(btn.dataset.switchAuthorPaper, { forceRender: true }), 'author');
      }
    };
  });

  app.querySelector('#exam-export-json')?.addEventListener('click', async () => {
    try {
      const exported = await api(`/papers/${encodeURIComponent(paper.id)}/export`);
      const text = JSON.stringify(exported, null, 2);
      openModal({
        title: `导出试卷 JSON · ${paper.title}`,
        allowBackdropClose: true,
        bodyHtml: `<textarea class="exam-textarea code-font" style="min-height:360px" readonly>${esc(text)}</textarea>`,
        footerHtml: `<button type="button" class="exam-btn exam-btn-primary" id="exam-copy-export">复制 JSON</button>`,
        onMount(root) {
          root.querySelector('#exam-copy-export')?.addEventListener('click', async () => {
            await navigator.clipboard?.writeText(text).catch(() => {});
            toast('已复制试卷 JSON');
          });
        },
      });
    } catch (err) {
      toast(err.message);
    }
  });

  const collectMetaPayload = () => {
    const form = stage.querySelector('#exam-meta-form');
    if (!form || !form.reportValidity()) return null;
    const fd = new FormData(form);
    return {
      title: fd.get('title'),
      track: fd.get('track'),
      teamId: fd.get('teamId'),
      scope: fd.get('scope'),
      description: fd.get('description'),
      writtenDurationMin: Number(fd.get('writtenDurationMin')),
      practicalDurationMin: Number(fd.get('practicalDurationMin')),
      maxViolations: Number(fd.get('maxViolations')),
      hasPractical: form.querySelector('[name="hasPractical"]').checked,
      showScoreAfterSubmit: false,
      showAnswerAfterGrade: form.querySelector('[name="showAnswerAfterGrade"]').checked,
    };
  };

  app.querySelector('#exam-save-draft')?.addEventListener('click', async (e) => {
    const payload = collectMetaPayload();
    if (!payload) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api(`/papers/${encodeURIComponent(paper.id)}`, { method: 'PATCH', data: payload });
      toast('试卷配置已保存');
      await openBuilder(paper.id);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  stage.querySelector('#exam-save-meta')?.addEventListener('click', () => {
    const payload = collectMetaPayload();
    if (!payload) return;
    if (!questions.length) {
      toast('请至少添加一道题目后再发布考试。');
      return;
    }
    if (!payload.hasPractical && writtenQs.length === 0) {
      toast('已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
      return;
    }
    showPublishPaperConfirmModal(paper, payload, questions.length);
  });

  stage.querySelector('#exam-delete-exam')?.addEventListener('click', () => {
    confirmDeletePaper(paper, () => openBuilder());
  });

  stage.querySelectorAll('[data-add-question]').forEach((btn) => {
    btn.onclick = () => showQuestionEditorModal(paper, btn.dataset.addQuestion, null);
  });
  stage.querySelectorAll('[data-edit-q]').forEach((btn) => {
    const q = questions.find((item) => item.id === btn.dataset.editQ);
    btn.onclick = () => q && showQuestionEditorModal(paper, q.section, q);
  });
  stage.querySelectorAll('[data-del-q]').forEach((btn) => {
    const q = questions.find((item) => item.id === btn.dataset.delQ);
    btn.onclick = () => q && openConfirmModal({
      title: `删除题目「${q.title}」？`,
      messageHtml: '<p>删除后该题目及其附件将从试卷库移除（不影响已发布的考试场次）。</p>',
      confirmText: '确认删除',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/papers/${encodeURIComponent(paper.id)}/questions/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
        toast('题目已删除');
        await openBuilder(paper.id);
      },
    });
  });
  stage.querySelectorAll('[data-move-q]').forEach((btn) => {
    btn.onclick = async () => {
      const qid = btn.dataset.moveQ;
      const dir = Number(btn.dataset.dir);
      const target = questions.find((q) => q.id === qid);
      if (!target) return;
      const list = questions.filter((q) => q.section === target.section).map((q) => q.id);
      const idx = list.indexOf(qid);
      const nextIdx = idx + dir;
      if (nextIdx < 0 || nextIdx >= list.length) return;
      [list[idx], list[nextIdx]] = [list[nextIdx], list[idx]];
      await api(`/papers/${encodeURIComponent(paper.id)}/questions/reorder`, {
        method: 'POST',
        data: { section: target.section, questionIds: list },
      });
      await openBuilder(paper.id);
    };
  });
}

function showPublishPaperConfirmModal(paper, paperMeta, questionCount) {
  const tracks = state.authorCenter?.tracks || state.lobby?.tracks || [];
  const trackLabel = tracks.find((t) => t.id === paperMeta.track)?.label || paper.trackLabel || '全部';
  const defaultWin = defaultEntryWindowLocalPair(paperMeta);
  openModal({
    title: '发布为一场独立考试',
    bodyHtml: `
      <form id="paper-publish-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>考试场次名称（可保留默认或按批次/补考自定义）</label>
          <input class="exam-input" name="examTitle" value="${esc(paperMeta.title)}" required maxlength="160">
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <span class="exam-badge tone-purple">${esc(trackLabel)}</span>
          <span class="exam-badge">共 ${questionCount} 题 · 满分 ${paper.totalPoints} 分</span>
          <span class="exam-badge tone-amber">笔试 ${paperMeta.writtenDurationMin} 分钟</span>
          ${paperMeta.hasPractical ? `<span class="exam-badge tone-green">实机 ${paperMeta.practicalDurationMin} 分钟</span>` : '<span class="exam-badge">纯笔试</span>'}
        </div>
        ${renderEntryWindowFieldsHtml({
          prefix: 'paper-pub-entry',
          unlimited: false,
          startLocal: defaultWin.startLocal,
          endLocal: defaultWin.endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>将先保存当前试卷配置，再<strong>复制一份独立试题快照</strong>发布到「考试发布」供考生参加。后续删除该场考试<strong>不会删除「编写试题」中的源试卷</strong>，修改源试卷也不会影响已发布场次。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="paper-publish-confirm">${icon('play')}确认发布考试</button>
    `,
    onMount(root) {
      bindEntryWindowFields(root, {
        prefix: 'paper-pub-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(paperMeta),
      });
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#paper-publish-confirm')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#paper-publish-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'paper-pub-entry');
        if (!entryCheck.ok) return;
        const examTitle = String(new FormData(form).get('examTitle') || '').trim();
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api(`/papers/${encodeURIComponent(paper.id)}/publish`, {
            method: 'POST',
            data: {
              savePaperFirst: true,
              paperMeta,
              examTitle,
              ...entryCheck.data,
            },
          });
          state.lobby = null;
          state.authorCenter = null;
          closeModal();
          toast(`考试「${res.exam.title}」已发布！（源试卷仍保留在「编写试题」中）`, 4200);
          await openLobby();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

async function showPublishFromPaperModal() {
  openModal({
    title: '从试卷库发布考试',
    bodyHtml: '<p class="exam-loading" role="status">正在加载试卷库…</p>',
    footerHtml: '<button type="button" class="exam-btn" data-modal-cancel>取消</button>',
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
    },
  });
  const loadToken = modalSessionToken;
  let papers = [];
  try {
    const res = await api('/papers');
    if (loadToken !== modalSessionToken) return;
    papers = res.papers || [];
  } catch (err) {
    if (loadToken !== modalSessionToken) return;
    closeModal();
    toast(err.message);
    return;
  }

  if (!papers.length) {
    openModal({
      title: '从试卷库发布考试',
      bodyHtml: `
        <div class="exam-empty" style="padding:20px 8px">
          <p><strong>试卷库中暂无可用试卷</strong></p>
          <p class="exam-muted">请先前往「编写试题」创建或导入一份试卷，完成后即可随时从这里发布一场或多场考试。</p>
        </div>
      `,
      footerHtml: `
        <button type="button" class="exam-btn" data-modal-cancel>关闭</button>
        <button type="button" class="exam-btn exam-btn-primary" id="publish-go-author">${icon('pencil')}前往「编写试题」</button>
      `,
      onMount(root) {
        root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
        root.querySelector('#publish-go-author')?.addEventListener('click', () => {
          closeModal();
          void openBuilder();
        });
      },
    });
    return;
  }

  const isPublishable = (p) => {
    const w = Number(p.writtenCount || 0);
    const pr = Number(p.practicalCount || 0);
    return p.hasPractical ? (w + pr) > 0 : w > 0;
  };
  const firstPublishable = papers.find(isPublishable) || papers[0];
  const defaultWin = defaultEntryWindowLocalPair(firstPublishable);
  openModal({
    title: '从试卷库发布考试',
    bodyHtml: `
      <form id="lobby-publish-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>选择试卷模板</label>
          <select class="exam-select" name="paperId" id="lobby-publish-paper-select">
            ${papers.map((p) => {
              const qCnt = Number(p.writtenCount || 0) + Number(p.practicalCount || 0);
              return `<option value="${esc(p.id)}" ${p.id === firstPublishable.id ? 'selected' : ''}>${esc(p.title)}（${esc(p.trackLabel)} · ${qCnt} 题 / ${p.totalPoints} 分${p.publishedCount > 0 ? ` · 已发 ${p.publishedCount} 场` : ''}）</option>`;
            }).join('')}
          </select>
        </div>
        <div class="exam-field">
          <label>本场考试名称</label>
          <input class="exam-input" name="title" id="lobby-publish-title-input" value="${esc(firstPublishable.title)}" required maxlength="160">
        </div>
        <div id="lobby-publish-paper-preview" style="display:flex;gap:6px;flex-wrap:wrap"></div>
        ${renderEntryWindowFieldsHtml({
          prefix: 'lobby-pub-entry',
          unlimited: false,
          startLocal: defaultWin.startLocal,
          endLocal: defaultWin.endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>发布时将复制该试卷的<strong>独立试题快照</strong>；后续删除本场考试不会影响试卷库里的原卷，同一份试卷也可以重复发布多场。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn" id="lobby-publish-edit-paper">${icon('pencil')}去编写试题</button>
      <button type="button" class="exam-btn exam-btn-primary" id="lobby-publish-submit">${icon('play')}确认发布考试</button>
    `,
    onMount(root) {
      const sel = root.querySelector('#lobby-publish-paper-select');
      const titleInput = root.querySelector('#lobby-publish-title-input');
      const preview = root.querySelector('#lobby-publish-paper-preview');
      const submitBtn = root.querySelector('#lobby-publish-submit');
      let publishing = false;
      const getChosenPaper = () => papers.find((p) => p.id === sel.value) || papers[0];
      const entryCtrl = bindEntryWindowFields(root, {
        prefix: 'lobby-pub-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(getChosenPaper()),
      });

      const syncPreview = (syncTitle = false) => {
        const chosen = getChosenPaper();
        if (!chosen) return;
        if (syncTitle && !publishing) {
          titleInput.value = chosen.title;
          entryCtrl.updateSuggestedSpan();
        }
        const canPub = isPublishable(chosen);
        const qCnt = Number(chosen.writtenCount || 0) + Number(chosen.practicalCount || 0);
        preview.innerHTML = `
          <span class="exam-badge tone-purple">${esc(chosen.trackLabel)}</span>
          <span class="exam-badge tone-amber">笔试 ${chosen.writtenCount} 题 / ${chosen.writtenDurationMin} 分钟</span>
          ${chosen.hasPractical ? `<span class="exam-badge tone-green">实机 ${chosen.practicalCount} 题 / ${chosen.practicalDurationMin} 分钟</span>` : '<span class="exam-badge">纯笔试</span>'}
          <span class="exam-badge">满分 ${chosen.totalPoints} 分</span>
          ${!canPub ? `<span class="exam-badge tone-red">${qCnt === 0 ? '该试卷暂无题目，请先添加题目' : '纯笔试模式下需至少包含 1 道笔试题'}</span>` : ''}
        `;
        submitBtn.disabled = publishing || !canPub;
      };
      syncPreview(false);
      sel.onchange = () => syncPreview(true);

      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#lobby-publish-edit-paper')?.addEventListener('click', () => {
        const pid = sel.value;
        closeModal();
        void openBuilder(pid);
      });
      submitBtn.addEventListener('click', async () => {
        if (publishing) return;
        const form = root.querySelector('#lobby-publish-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'lobby-pub-entry');
        if (!entryCheck.ok) return;
        const pid = sel.value;
        const title = titleInput.value.trim();
        publishing = true;
        sel.disabled = true;
        titleInput.disabled = true;
        submitBtn.disabled = true;
        try {
          const res = await api(`/papers/${encodeURIComponent(pid)}/publish`, {
            method: 'POST',
            data: { title, ...entryCheck.data },
          });
          state.lobby = null;
          state.authorCenter = null;
          closeModal();
          toast(`已发布考试「${res.exam.title}」`, 4000);
          await openLobby();
        } catch (err) {
          toast(err.message);
          publishing = false;
          sel.disabled = false;
          titleInput.disabled = false;
          syncPreview(false);
        }
      });
    },
  });
}

function showEditExamEntryWindowModal(exam) {
  if (IS_GITPOLAR_ANDROID_APP) {
    toast('App 端暂未同步准入时间配置，请使用电脑浏览器操作');
    return;
  }
  const hasWin = Boolean(exam.hasEntryWindow && exam.entryStartAt && exam.entryEndAt);
  const fallbackWin = defaultEntryWindowLocalPair(exam);
  const startLocal = hasWin ? toLocalDatetimeInputValue(exam.entryStartAt) : fallbackWin.startLocal;
  const endLocal = hasWin ? toLocalDatetimeInputValue(exam.entryEndAt) : fallbackWin.endLocal;
  openModal({
    title: `设置准入时间 · ${exam.title}`,
    bodyHtml: `
      <form id="exam-edit-entry-form" style="display:flex;flex-direction:column;gap:12px">
        ${renderEntryWindowFieldsHtml({
          prefix: 'edit-exam-entry',
          unlimited: !hasWin,
          startLocal,
          endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>保存后立即生效：未入场考生须在准入时段内点击「开始考试」；正在作答的考生若超过新的准入结束时间将被立即强制自动交卷。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-edit-entry-save">保存准入时间</button>
    `,
    onMount(root) {
      bindEntryWindowFields(root, {
        prefix: 'edit-exam-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(exam),
      });
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-edit-entry-save')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#exam-edit-entry-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'edit-exam-entry');
        if (!entryCheck.ok) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/${encodeURIComponent(exam.id)}`, {
            method: 'PATCH',
            data: entryCheck.data,
          });
          state.lobby = null;
          closeModal();
          toast(entryCheck.data.unlimitedEntryTime ? '已更新为「不限准入时间」' : '已更新考试准入与强制收卷时间段');
          await openLobby();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function showCreatePaperModal() {
  const tracks = state.authorCenter?.tracks || state.lobby?.tracks || [];
  const teams = state.authorCenter?.teams || state.lobby?.teams || [];
  openModal({
    title: '新建试卷',
    bodyHtml: `
      <form id="exam-create-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>试卷名称</label>
          <input class="exam-input" name="title" required maxlength="160" placeholder="例如：2027 赛季电控组招新试卷">
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>考核方向</label>
            <select class="exam-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>绑定分组（可选）</label>
            <select class="exam-select" name="teamId">
              <option value="">自动匹配 / 全队</option>
              ${teams.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>笔试限时（分钟）</label>
            <input class="exam-input" type="number" name="writtenDurationMin" min="1" max="480" value="45">
          </div>
          <div class="exam-field">
            <label>实机限时（分钟）</label>
            <input class="exam-input" type="number" name="practicalDurationMin" min="1" max="720" value="90">
          </div>
        </div>
        <div class="exam-field">
          <label>试卷说明</label>
          <textarea class="exam-textarea" name="description" style="min-height:80px" placeholder="简述笔试范围、实机要求与提交文件规范…"></textarea>
        </div>
        <label class="exam-check"><input type="checkbox" name="hasPractical" checked>包含实机阶段（笔试完成后冻结笔试并解除切屏，支持提交 .c / .py / .sldprt 等文件）</label>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-create-submit">创建并开始编题</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-create-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const form = root.querySelector('#exam-create-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        btn.disabled = true;
        try {
          const res = await api('/papers', {
            method: 'POST',
            data: {
              title: fd.get('title'),
              track: fd.get('track'),
              teamId: fd.get('teamId'),
              description: fd.get('description'),
              writtenDurationMin: Number(fd.get('writtenDurationMin')),
              practicalDurationMin: Number(fd.get('practicalDurationMin')),
              hasPractical: form.querySelector('[name="hasPractical"]').checked,
              maxViolations: 1,
            },
          });
          closeModal();
          toast('试卷已创建到试卷库，可以开始添加笔试与实机题目');
          await openBuilder(res.paper.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function showImportPaperModal() {
  const sampleJson = JSON.stringify({
    title: '电控组能力测试（示例）',
    description: '第一阶段为闭卷防切屏笔试（含 C 语言在线编程）；完成后冻结笔试进入实机阶段，允许切屏并提交工程文件。',
    track: 'embedded',
    status: 'draft',
    writtenDurationMin: 45,
    hasPractical: true,
    practicalDurationMin: 90,
    maxViolations: 1,
    questions: [
      {
        section: 'written',
        type: 'single_choice',
        title: 'STM32 CAN 总线标准帧 ID 位宽',
        prompt: '在标准 CAN 2.0A 协议中，标准数据帧的仲裁场标识符（ID）长度是多少位？',
        points: 10,
        config: {
          options: [
            { id: 'A', text: '8 位' },
            { id: 'B', text: '11 位' },
            { id: 'C', text: '16 位' },
            { id: 'D', text: '29 位' },
          ],
          correctAnswer: 'B',
          explanation: 'CAN 2.0A 标准帧 ID 为 11 位，CAN 2.0B 扩展帧 ID 为 29 位。',
        },
      },
      {
        section: 'written',
        type: 'code',
        title: 'C 语言：限幅滤波函数实现',
        prompt: '读入三个整数 x, lo, hi（保证 lo <= hi），输出将 x 限幅到 [lo, hi] 区间后的结果。',
        points: 30,
        config: {
          allowedLanguages: ['c', 'python'],
          timeLimitMs: 2000,
          testCases: [
            { label: '样例1', input: '120 -100 100\n', expectedOutput: '100\n', score: 10, hidden: false },
            { label: '隐藏下限', input: '-250 -100 100\n', expectedOutput: '-100\n', score: 10, hidden: true },
            { label: '隐藏区间内', input: '35 -100 100\n', expectedOutput: '35\n', score: 10, hidden: true },
          ],
        },
      },
      {
        section: 'practical',
        type: 'file_upload',
        title: '实机交付：提交本地工程或源码文件',
        prompt: '请在本地完成电机控制程序并上传 .c / .h / .py 或工程压缩包 .zip。',
        points: 60,
        config: {
          preset: 'embedded',
          maxFiles: 10,
          maxFileMb: 100,
        },
      },
    ],
  }, null, 2);

  openModal({
    title: 'JSON 一键导入整套试卷',
    bodyHtml: `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="exam-muted">粘贴符合结构的试卷 JSON，一键创建含笔试、编程测试点与实机文件题的完整考试。</span>
        <button type="button" class="exam-btn exam-btn-sm" id="exam-fill-json-sample">填入示例模板</button>
      </div>
      <textarea id="exam-import-json-input" class="exam-textarea code-font" style="min-height:340px" placeholder="粘贴试卷 JSON…"></textarea>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-import-submit">导入并编辑</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-fill-json-sample')?.addEventListener('click', () => {
        root.querySelector('#exam-import-json-input').value = sampleJson;
      });
      root.querySelector('#exam-import-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        let parsed;
        try {
          parsed = JSON.parse(root.querySelector('#exam-import-json-input').value);
        } catch {
          toast('JSON 格式有误，请检查括号与逗号。');
          return;
        }
        btn.disabled = true;
        try {
          const res = await api('/papers/import', { method: 'POST', data: parsed });
          closeModal();
          toast(`成功导入试卷「${res.paper.title}」（共 ${res.questions.length} 题），编辑确认后可随时发布考试`);
          await openBuilder(res.paper.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function showQuestionEditorModal(exam, section, existingQ) {
  const presets = state.authorCenter?.filePresets || state.lobby?.filePresets || {};
  const availableTypes = section === 'written'
    ? ['single_choice', 'multiple_choice', 'true_false', 'fill_blank', 'short_answer', 'code']
    : ['file_upload', 'code', 'short_answer'];
  if (existingQ?.type && QUESTION_TYPE_LABELS[existingQ.type] && !availableTypes.includes(existingQ.type)) {
    availableTypes.push(existingQ.type);
  }
  let curType = existingQ?.type || availableTypes[0];
  let cfg = cloneData(existingQ?.config || {}, {});

  const renderConfigFields = (type) => {
    if (type === 'single_choice' || type === 'multiple_choice') {
      const opts = Array.isArray(cfg.options) && cfg.options.length ? cfg.options : [
        { id: 'A', text: '' }, { id: 'B', text: '' }, { id: 'C', text: '' }, { id: 'D', text: '' },
      ];
      const ansVal = type === 'single_choice'
        ? String(cfg.correctAnswer || 'A')
        : (Array.isArray(cfg.correctAnswers) ? cfg.correctAnswers.join(',') : 'A,B');
      return `
        <div class="exam-field">
          <label>选项列表（每行一项，按 A / B / C / D 顺序）</label>
          <textarea class="exam-textarea" name="optionsLines" style="min-height:110px" placeholder="选项 A 内容&#10;选项 B 内容&#10;选项 C 内容&#10;选项 D 内容">${esc(opts.map((o) => o.text).join('\n'))}</textarea>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>${type === 'single_choice' ? '正确答案（例如 B）' : '正确答案（逗号分隔，例如 A,C）'}</label>
            <input class="exam-input" name="correctChoice" value="${esc(ansVal)}">
          </div>
          ${type === 'multiple_choice' ? `<label class="exam-check" style="align-self:end"><input type="checkbox" name="partialCredit" ${cfg.partialCredit ? 'checked' : ''}>漏选得一半分</label>` : ''}
        </div>
        <div class="exam-field"><label>题目解析（选填）</label><input class="exam-input" name="explanation" value="${esc(cfg.explanation || '')}"></div>
      `;
    }
    if (type === 'true_false') {
      return `
        <div class="exam-field">
          <label>正确答案</label>
          <select class="exam-select" name="tfCorrect">
            <option value="true" ${cfg.correctAnswer !== false ? 'selected' : ''}>正确（对）</option>
            <option value="false" ${cfg.correctAnswer === false ? 'selected' : ''}>错误（错）</option>
          </select>
        </div>
        <div class="exam-field"><label>题目解析（选填）</label><input class="exam-input" name="explanation" value="${esc(cfg.explanation || '')}"></div>
      `;
    }
    if (type === 'fill_blank') {
      const blanks = Array.isArray(cfg.blanks) && cfg.blanks.length ? cfg.blanks : [{ label: '空 1', answers: [''] }];
      const lines = blanks.map((b) => (b.answers || []).join(' | ')).join('\n');
      return `
        <div class="exam-field">
          <label>填空参考答案（每行代表一个空；同一空多个可接受答案用 | 分隔）</label>
          <textarea class="exam-textarea" name="blanksLines" style="min-height:90px" placeholder="例如：&#10;115200&#10;SPI | I2C">${esc(lines)}</textarea>
        </div>
        <label class="exam-check"><input type="checkbox" name="caseSensitive" ${cfg.caseSensitive ? 'checked' : ''}>区分大小写</label>
      `;
    }
    if (type === 'short_answer') {
      return `
        <div class="exam-field"><label>参考答案（仅阅卷人可见，或在公布答案后展示）</label><textarea class="exam-textarea" name="referenceAnswer" style="min-height:85px">${esc(cfg.referenceAnswer || '')}</textarea></div>
        <div class="exam-field"><label>评分要点 / 细则</label><input class="exam-input" name="gradingRubric" value="${esc(cfg.gradingRubric || '')}"></div>
      `;
    }
    if (type === 'code') {
      const langs = new Set(cfg.allowedLanguages || ['c', 'python']);
      const casesJson = JSON.stringify(cfg.testCases || [
        { label: '样例 1', input: '1 2\n', expectedOutput: '3\n', score: 10, hidden: false },
      ], null, 2);
      const starterCVal = typeof cfg.starterCode?.c === 'string' ? cfg.starterCode.c : '';
      const starterPyVal = typeof cfg.starterCode?.python === 'string' ? cfg.starterCode.python : '';
      const cParsed = parseScaffold(starterCVal);
      const pyParsed = parseScaffold(starterPyVal);
      return `
        <div style="display:flex;gap:16px;flex-wrap:wrap">
          <label class="exam-check"><input type="checkbox" name="langC" ${langs.has('c') ? 'checked' : ''}>允许 C 语言 (gcc)</label>
          <label class="exam-check"><input type="checkbox" name="langPy" ${langs.has('python') ? 'checked' : ''}>允许 Python 3</label>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field"><label>时间限制 (ms)</label><input class="exam-input" type="number" name="timeLimitMs" min="200" max="10000" value="${cfg.timeLimitMs || 2000}"></div>
          <div class="exam-field"><label>内存限制 (MiB)</label><input class="exam-input" type="number" name="memoryLimitMb" min="64" max="1024" value="${cfg.memoryLimitMb || 256}"></div>
        </div>
        <div class="exam-scaffold-tip">
          <strong>冻结框架语法（选填，留空则考生自由编写）：</strong>
          在模板中插入 <code>/*[[*//*]]*/</code> 作为行内可填空隙，或使用 <code>// === EDIT START ===</code> 与 <code>// === EDIT END ===</code>（Python 用 <code># === EDIT START ===</code>）框出多行可编辑区；标记之外的全部框架代码将对考生<strong>只读冻结</strong>且服务端强校验。
        </div>
        <div class="exam-field">
          <div class="exam-scaffold-label-row">
            <label>C 语言代码框架 / 模板</label>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${cParsed.hasLocks ? 'tone-amber' : ''}" id="exam-scaffold-stat-c">${cParsed.hasLocks ? `🔒 已冻结框架 · ${cParsed.slotCount} 处空隙` : '自由编写模式'}</span>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterC" data-slot-kind="inline">+ 插入行内空隙</button>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterC" data-slot-kind="block-c">+ 插入多行编辑区</button>
            </div>
          </div>
          <textarea class="exam-textarea code-font" name="starterC" style="min-height:130px" placeholder="留空表示空白编辑器；填入完整框架并用 /*[[*//*]]*/ 标记可填空隙…">${esc(starterCVal)}</textarea>
        </div>
        <div class="exam-field">
          <div class="exam-scaffold-label-row">
            <label>Python 代码框架 / 模板</label>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${pyParsed.hasLocks ? 'tone-amber' : ''}" id="exam-scaffold-stat-py">${pyParsed.hasLocks ? `🔒 已冻结框架 · ${pyParsed.slotCount} 处空隙` : '自由编写模式'}</span>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterPy" data-slot-kind="inline">+ 插入行内空隙</button>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterPy" data-slot-kind="block-py">+ 插入多行编辑区</button>
            </div>
          </div>
          <textarea class="exam-textarea code-font" name="starterPy" style="min-height:95px" placeholder="留空表示空白编辑器；可使用 # === EDIT START === / # === EDIT END === 框出可编辑区…">${esc(starterPyVal)}</textarea>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>示例输入（选填，留空默认取第 1 个公开测试点）</label>
            <textarea class="exam-textarea code-font" name="sampleInput" style="min-height:70px">${esc(cfg.sampleInput ?? '')}</textarea>
          </div>
          <div class="exam-field">
            <label>示例输出（选填，留空默认取第 1 个公开测试点）</label>
            <textarea class="exam-textarea code-font" name="sampleOutput" style="min-height:70px">${esc(cfg.sampleOutput ?? '')}</textarea>
          </div>
        </div>
        <div class="exam-field">
          <label>测试用例 JSON 数组（hidden: true 表示隐藏测试点，不向考生暴露数据）</label>
          <textarea class="exam-textarea code-font" name="testCasesJson" style="min-height:140px">${esc(casesJson)}</textarea>
        </div>
        <div class="exam-field">
          <label>参考答案（选填，仅阅卷人可见或在公布答案后展示）</label>
          <textarea class="exam-textarea code-font" name="codeReferenceAnswer" style="min-height:90px">${esc(cfg.referenceAnswer || '')}</textarea>
        </div>
        <div class="exam-field">
          <label>评分要点 / 细则（选填，仅阅卷人可见）</label>
          <input class="exam-input" name="codeGradingRubric" value="${esc(cfg.gradingRubric || '')}">
        </div>
      `;
    }
    if (type === 'file_upload') {
      const presetKey = cfg.preset || (presets[exam.track] ? exam.track : 'all');
      const rawAllowed = cfg.allowedExtensions;
      const extList = Array.isArray(rawAllowed)
        ? rawAllowed
        : (typeof rawAllowed === 'string' && rawAllowed.trim()
          ? rawAllowed.split(/[\s,，;；]+/).filter(Boolean)
          : (presets[presetKey]?.extensions || []));
      const extStr = extList.join(', ');
      return `
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>文件类型预设（可一键切换全队各组格式）</label>
            <select class="exam-select" name="filePreset" id="exam-q-file-preset">
              ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}" ${presetKey === k ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field"><label>最多文件数</label><input class="exam-input" type="number" name="maxFiles" min="1" max="20" value="${cfg.maxFiles || 10}"></div>
          <div class="exam-field"><label>单文件上限 (MiB)</label><input class="exam-input" type="number" name="maxFileMb" min="1" max="100" value="${cfg.maxFileMb || 100}"></div>
        </div>
        <div class="exam-field">
          <label>允许的扩展名（逗号或空格分隔）</label>
          <input class="exam-input" name="allowedExtensions" id="exam-q-allowed-ext" value="${esc(extStr)}">
        </div>
        <div class="exam-field"><label>评分细则（仅阅卷人可见）</label><textarea class="exam-textarea" name="gradingRubric" style="min-height:70px">${esc(cfg.gradingRubric || '')}</textarea></div>
      `;
    }
    return '';
  };

  openModal({
    title: `${existingQ ? '编辑' : '添加'}${section === 'practical' ? '实机' : '笔试'}题目`,
    bodyHtml: `
      <form id="exam-q-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>题型</label>
            <select class="exam-select" name="type" id="exam-q-type-select">
              ${availableTypes.map((t) => `<option value="${t}" ${curType === t ? 'selected' : ''}>${QUESTION_TYPE_LABELS[t]}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>分值</label>
            <input class="exam-input" type="number" name="points" min="0" max="1000" step="0.5" value="${existingQ?.points ?? 10}">
          </div>
        </div>
        <div class="exam-field">
          <label>题目标题</label>
          <input class="exam-input" name="title" required maxlength="200" value="${esc(existingQ?.title || '')}" placeholder="例如：实现增量式 PID 控制器">
        </div>
        <div class="exam-field">
          <label>题干描述（支持换行，清晰描述输入输出格式或实机交付要求）</label>
          <textarea class="exam-textarea" name="prompt" style="min-height:110px">${esc(existingQ?.prompt || '')}</textarea>
        </div>
        <div id="exam-q-cfg-host" style="display:flex;flex-direction:column;gap:12px">${renderConfigFields(curType)}</div>
        ${existingQ ? `
          <div class="exam-field" style="border-top:1px solid var(--ex-line-soft);padding-top:12px">
            <label>题目参考附件（例如：机械三视图 PDF、电控工程模板 ZIP）</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <input type="file" id="exam-q-asset-input">
              <button type="button" class="exam-btn exam-btn-sm" id="exam-q-asset-upload">上传参考附件</button>
            </div>
            <div id="exam-q-assets-wrap" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
              ${(existingQ.assets || []).map((a) => `
                <span class="exam-badge">${esc(a.name)} <button type="button" data-del-asset="${esc(a.id)}" style="border:0;background:none;cursor:pointer;color:var(--ex-red)">×</button></span>
              `).join('')}
            </div>
          </div>
        ` : '<span class="exam-muted">提示：保存题目后即可为其上传题目参考素材附件（如三视图图纸、框架压缩包）。</span>'}
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-q-save">保存题目</button>
    `,
    onMount(root) {
      const bindPresetSync = () => {
        const presetSel = root.querySelector('#exam-q-file-preset');
        const extInput = root.querySelector('#exam-q-allowed-ext');
        if (presetSel && extInput) {
          presetSel.onchange = () => {
            const p = presets[presetSel.value];
            if (p) extInput.value = p.extensions.join(', ');
          };
        }
        const updateScaffoldBadge = (fieldName, badgeId) => {
          const ta = root.querySelector(`[name="${fieldName}"]`);
          const badge = root.querySelector(`#${badgeId}`);
          if (!ta || !badge) return;
          const info = parseScaffold(ta.value);
          badge.classList.toggle('tone-amber', info.hasLocks);
          badge.textContent = info.hasLocks ? `🔒 已冻结框架 · ${info.slotCount} 处空隙` : '自由编写模式';
        };
        root.querySelector('[name="starterC"]')?.addEventListener('input', () => updateScaffoldBadge('starterC', 'exam-scaffold-stat-c'));
        root.querySelector('[name="starterPy"]')?.addEventListener('input', () => updateScaffoldBadge('starterPy', 'exam-scaffold-stat-py'));
        root.querySelectorAll('[data-insert-slot]').forEach((btn) => {
          btn.onclick = () => {
            const targetName = btn.dataset.insertSlot;
            const kind = btn.dataset.slotKind;
            const ta = root.querySelector(`[name="${targetName}"]`);
            if (!ta) return;
            const start = ta.selectionStart ?? ta.value.length;
            const end = ta.selectionEnd ?? ta.value.length;
            const selected = ta.value.slice(start, end);
            let snippet = `/*[[*/${selected}/*]]*/`;
            let caret = start + 6 + selected.length;
            if (kind === 'block-c' || kind === 'block-py') {
              const prefix = kind === 'block-py' ? '#' : '//';
              const needLeadNl = start > 0 && ta.value[start - 1] !== '\n';
              const needTrailNl = end < ta.value.length && ta.value[end] !== '\n';
              const body = `${prefix} === EDIT START ===\n${selected}\n${prefix} === EDIT END ===`;
              snippet = `${needLeadNl ? '\n' : ''}${body}${needTrailNl ? '\n' : ''}`;
              caret = start + (needLeadNl ? 1 : 0) + `${prefix} === EDIT START ===\n`.length + selected.length;
            }
            ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
            ta.focus();
            ta.setSelectionRange(caret, caret);
            updateScaffoldBadge(targetName, targetName === 'starterC' ? 'exam-scaffold-stat-c' : 'exam-scaffold-stat-py');
          };
        });
      };
      bindPresetSync();

      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-q-type-select')?.addEventListener('change', (e) => {
        curType = e.target.value;
        cfg = {};
        root.querySelector('#exam-q-cfg-host').innerHTML = renderConfigFields(curType);
        bindPresetSync();
      });

      if (existingQ) {
        let currentAssets = Array.isArray(existingQ.assets) ? [...existingQ.assets] : [];
        const renderModalAssets = () => {
          const wrap = root.querySelector('#exam-q-assets-wrap');
          if (!wrap) return;
          wrap.innerHTML = currentAssets.map((a) => `
            <span class="exam-badge">${esc(a.name)} <button type="button" data-del-asset="${esc(a.id)}" style="border:0;background:none;cursor:pointer;color:var(--ex-red)">×</button></span>
          `).join('');
          wrap.querySelectorAll('[data-del-asset]').forEach((delBtn) => {
            delBtn.onclick = async () => {
              const aid = delBtn.dataset.delAsset;
              delBtn.disabled = true;
              try {
                await api(`/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}/assets/${encodeURIComponent(aid)}`, { method: 'DELETE' });
                currentAssets = currentAssets.filter((a) => a.id !== aid);
                existingQ.assets = [...currentAssets];
                renderModalAssets();
                renderBuilder(false);
                toast('附件已删除');
              } catch (err) {
                toast(err.message);
                delBtn.disabled = false;
              }
            };
          });
        };
        renderModalAssets();

        root.querySelector('#exam-q-asset-upload')?.addEventListener('click', async (ev) => {
          const uploadBtn = ev.currentTarget;
          const fileInput = root.querySelector('#exam-q-asset-input');
          const file = fileInput?.files?.[0];
          if (!file) return toast('请先选择文件');
          uploadBtn.disabled = true;
          try {
            const fd = new FormData();
            fd.append('file', file, file.name);
            const res = await fetch(`/api/exams/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}/assets`, {
              method: 'POST',
              credentials: 'same-origin',
              body: fd,
            });
            const data = await res.json();
            if (!res.ok) return toast(data.error || '上传失败');
            if (data.asset) {
              currentAssets.push(data.asset);
              existingQ.assets = [...currentAssets];
            }
            if (fileInput) fileInput.value = '';
            renderModalAssets();
            renderBuilder(false);
            toast('附件已上传');
          } catch (err) {
            toast(err.message || '上传失败');
          } finally {
            uploadBtn.disabled = false;
          }
        });
      }

      root.querySelector('#exam-q-save')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const form = root.querySelector('#exam-q-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        const type = fd.get('type');
        let nextConfig = {};
        if (type === 'single_choice' || type === 'multiple_choice') {
          const lines = String(fd.get('optionsLines') || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const prevOpts = Array.isArray(cfg.options) ? cfg.options : [];
          const options = lines.map((text, i) => ({ id: String(prevOpts[i]?.id || String.fromCharCode(65 + i)).trim(), text }));
          const preserveCaseChoice = options.some((o) => o.id !== o.id.toUpperCase());
          if (type === 'single_choice') {
            const rawAns = String(fd.get('correctChoice') || options[0]?.id || 'A').trim();
            nextConfig = { options, correctAnswer: preserveCaseChoice ? rawAns : rawAns.toUpperCase(), explanation: fd.get('explanation') || '' };
          } else {
            nextConfig = {
              options,
              correctAnswers: String(fd.get('correctChoice') || '').split(/[\s,，]+/).map((s) => (preserveCaseChoice ? s.trim() : s.trim().toUpperCase())).filter(Boolean),
              partialCredit: Boolean(form.querySelector('[name="partialCredit"]')?.checked),
              explanation: fd.get('explanation') || '',
            };
          }
        } else if (type === 'true_false') {
          nextConfig = { correctAnswer: fd.get('tfCorrect') === 'true', explanation: fd.get('explanation') || '' };
        } else if (type === 'fill_blank') {
          const lines = String(fd.get('blanksLines') || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          nextConfig = {
            blanks: lines.map((line, i) => ({ label: `空 ${i + 1}`, answers: line.split('|').map((v) => v.trim()).filter(Boolean) })),
            caseSensitive: Boolean(form.querySelector('[name="caseSensitive"]')?.checked),
          };
        } else if (type === 'short_answer') {
          nextConfig = { referenceAnswer: fd.get('referenceAnswer') || '', gradingRubric: fd.get('gradingRubric') || '' };
        } else if (type === 'code') {
          const allowedLanguages = [];
          if (form.querySelector('[name="langC"]')?.checked) allowedLanguages.push('c');
          if (form.querySelector('[name="langPy"]')?.checked) allowedLanguages.push('python');
          if (!allowedLanguages.length) return toast('请至少勾选一种允许的编程语言。');
          let testCases = [];
          try {
            testCases = JSON.parse(String(fd.get('testCasesJson') || '[]'));
            if (!Array.isArray(testCases)) throw new Error();
          } catch {
            return toast('测试用例 JSON 格式错误，必须是数组。');
          }
          const sampleInputRaw = String(fd.get('sampleInput') ?? '');
          const sampleOutputRaw = String(fd.get('sampleOutput') ?? '');
          nextConfig = {
            allowedLanguages,
            timeLimitMs: Number(fd.get('timeLimitMs') || 2000),
            memoryLimitMb: Number(fd.get('memoryLimitMb') || 256),
            starterCode: { c: String(fd.get('starterC') ?? ''), python: String(fd.get('starterPy') ?? '') },
            ...(sampleInputRaw ? { sampleInput: sampleInputRaw } : {}),
            ...(sampleOutputRaw ? { sampleOutput: sampleOutputRaw } : {}),
            referenceAnswer: String(fd.get('codeReferenceAnswer') ?? cfg.referenceAnswer ?? ''),
            gradingRubric: String(fd.get('codeGradingRubric') ?? cfg.gradingRubric ?? ''),
            testCases,
          };
        } else if (type === 'file_upload') {
          nextConfig = {
            preset: fd.get('filePreset') || 'all',
            allowedExtensions: String(fd.get('allowedExtensions') || ''),
            maxFiles: Number(fd.get('maxFiles') || 10),
            maxFileMb: Number(fd.get('maxFileMb') || 100),
            gradingRubric: fd.get('gradingRubric') || '',
          };
        }

        btn.disabled = true;
        try {
          const payload = {
            section,
            type,
            title: fd.get('title'),
            prompt: fd.get('prompt'),
            points: Number(fd.get('points')),
            config: nextConfig,
          };
          if (existingQ) {
            await api(`/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}`, { method: 'PATCH', data: payload });
          } else {
            await api(`/papers/${encodeURIComponent(exam.id)}/questions`, { method: 'POST', data: payload });
          }
          closeModal();
          toast('题目已保存');
          await openBuilder(exam.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// View 5A: Exam Approval Center (考卷审批 — STRICTLY Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function defaultDueDateYmd(daysAhead = 3) {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function renderApproval(animate = true) {
  const center = state.approvalCenter;
  if (!center) return openApproval();

  const managedExams = center.managedExams || [];
  const data = state.approvalData;

  if (!managedExams.length || !data) {
    const stage = mountWorkspaceShell('approval', center.permissions, '');
    setStageContent(stage, `
      <div class="exam-empty">
        <p><strong>暂无可审批的考试</strong></p>
        <p class="exam-muted">你负责的分组目前还没有已创建的考试。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页创建考试</button>
      </div>
    `, animate);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => openLobby());
    return;
  }

  const { exam, attempts, showHistory } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const count = (fn) => activeOnly.filter(fn).length;
  const pendingApprovalAttempts = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status) && (a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none'));
  const pendingApprovalCount = pendingApprovalAttempts.length;
  const approvedCount = count((a) => ['submitted', 'terminated_violation'].includes(a.status) && a.reviewStatus === 'approved');
  const inProgressCount = count((a) => a.status === 'written' || a.status === 'practical');

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-approval-refresh">${icon('sync')}刷新</button>
    ${pendingApprovalCount > 0 ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-approve-all">${icon('check')}一键审批全部待审 (${pendingApprovalCount})</button>` : ''}
    ${exam.hasSourcePaper ? `<button type="button" class="exam-btn exam-btn-sm" data-open-paper="${esc(exam.paperId)}">${icon('pencil')}编辑源试卷</button>` : ''}
  `;

  const stage = mountWorkspaceShell('approval', center.permissions, actionsHtml);
  const stageHtml = `
    <div class="exam-selector-bar" role="group" aria-label="选择要审批的考试">
      <span class="exam-selector-label">选择考试</span>
      ${managedExams.map((ex) => {
        const selected = ex.id === exam.id;
        const pend = Number(ex.stats?.pendingApproval || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-approval-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
            <span>${esc(ex.title)}</span>
            <span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>
            ${pend > 0 ? `<span class="exam-badge tone-amber">待审 ${pend}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-kpi-row">
      <div class="exam-kpi"><span class="exam-muted">当前参考人数</span><strong>${activeOnly.length}</strong></div>
      <div class="exam-kpi"><span class="exam-muted">考试进行中（笔试 / 实机）</span><strong>${inProgressCount} <span class="exam-muted" style="font-size:12px;font-weight:400">(${count((a) => a.status === 'written')} / ${count((a) => a.status === 'practical')})</span></strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">已交卷（含切屏）</span><strong>${count((a) => ['submitted', 'terminated_violation'].includes(a.status))}</strong></div>
      <div class="exam-kpi tone-amber"><span class="exam-muted">待组长审批</span><strong>${pendingApprovalCount}</strong></div>
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批通过</span><strong>${approvedCount}</strong></div>
    </div>

    ${approvedCount > 0 ? `
      <div class="exam-handoff-banner tone-green">
        <span><strong>审批进度：</strong>本场考试已有 <strong>${approvedCount}</strong> 份考卷审批通过${pendingApprovalCount > 0 ? `（另有 ${pendingApprovalCount} 份待审）` : ''}，可前往「阅卷中心」下发阅卷任务给组员。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-goto-grading">${icon('tasklist')}前往阅卷中心派发任务 →</button>
      </div>
    ` : `
      <div class="exam-handoff-banner tone-blue">
        <span><strong>考卷审批说明：</strong>考生交卷后进入待审批状态，组长核验违纪记录与实机附件无异常后点击<strong>「审批通过」</strong>，即可在「阅卷中心」分配给组员改卷。</span>
      </div>
    `}

    <div style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <label class="exam-check"><input type="checkbox" id="exam-show-history" ${showHistory ? 'checked' : ''}>显示已重置的历史作答记录</label>
      <span class="exam-muted">本卷满分 ${exam.totalPoints} 分</span>
    </div>

    <div class="exam-table-wrap">
      <table class="exam-table">
        <thead>
          <tr>
            <th>考生</th>
            <th>考试状态</th>
            <th>违纪与实机附件</th>
            <th>客观自动分</th>
            <th>审批状态</th>
            <th>审批与监考操作</th>
          </tr>
        </thead>
        <tbody>
          ${attempts.length ? attempts.map((a) => {
            const meta = ATTEMPT_STATUS_META[a.status] || { label: a.status, tone: 'muted' };
            const isTerminal = ['submitted', 'terminated_violation'].includes(a.status);
            const revKey = isTerminal ? (a.reviewStatus || 'pending_approval') : 'none';
            const revMeta = REVIEW_STATUS_META[revKey] || REVIEW_STATUS_META.none;
            return `
              <tr style="${a.isActive ? '' : 'opacity:0.58'}">
                <td>
                  <strong>${esc(a.candidate.name)}</strong>
                  <div class="exam-muted" style="font-size:12px">@${esc(a.candidate.username)}${a.attemptNumber > 1 ? ` · 第 ${a.attemptNumber} 次` : ''}${!a.isActive ? '（已重置）' : ''}</div>
                </td>
                <td>
                  <span class="exam-badge tone-${meta.tone}">${esc(meta.label)}</span>
                  <div class="exam-muted" style="font-size:11px;margin-top:3px">${a.submittedAt ? `交卷 ${formatDateTime(a.submittedAt)}` : (a.writtenSubmittedAt ? `笔试冻结 ${formatDateTime(a.writtenSubmittedAt)}` : '')}</div>
                </td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
                    ${a.violationCount > 0 ? `<span class="exam-badge tone-red">违纪 ${a.violationCount} 次</span>` : '<span class="exam-muted">无违纪</span>'}
                    ${a.fileCount > 0 ? `<span class="exam-badge tone-blue">${a.fileCount} 附件</span>` : ''}
                  </div>
                  ${a.terminatedReason ? `<div class="exam-muted" style="font-size:11px;margin-top:2px">${esc(a.terminatedReason)}</div>` : ''}
                </td>
                <td style="font-variant-numeric:tabular-nums"><strong>${a.autoScore}</strong> <span class="exam-muted">/ ${exam.totalPoints}</span></td>
                <td>
                  <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">
                    <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
                    ${a.reviewApproverName ? `<span class="exam-muted" style="font-size:11px">${esc(a.reviewApproverName)}${a.reviewNote ? `：${esc(a.reviewNote)}` : ''}</span>` : ''}
                  </div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    ${a.isActive && isTerminal && revKey !== 'approved' ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-approve-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">审批通过</button>` : ''}
                    ${a.isActive && isTerminal && revKey !== 'rejected' ? `<button type="button" class="exam-btn exam-btn-sm" data-reject-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">驳回</button>` : ''}
                    <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-inspect-attempt="${esc(a.id)}">查看答卷</button>
                    <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(a.id)}/files.zip" download>ZIP</a>
                    ${a.isActive ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-reset-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">重置重考</button>` : ''}
                  </div>
                </td>
              </tr>
            `;
          }).join('') : '<tr><td colspan="6" style="text-align:center;padding:36px" class="exam-muted">暂无考生参加本场考试。</td></tr>'}
        </tbody>
      </table>
    </div>
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelector('#exam-approval-refresh')?.addEventListener('click', () => openApproval(exam.id, showHistory));
  app.querySelector('[data-open-paper]')?.addEventListener('click', (e) => openBuilder(e.currentTarget.dataset.openPaper));
  stage.querySelector('#exam-goto-grading')?.addEventListener('click', () => openGrading(exam.id));
  stage.querySelectorAll('[data-switch-approval-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchApprovalExam !== exam.id) {
        void openApproval(btn.dataset.switchApprovalExam, false);
      }
    };
  });
  stage.querySelector('#exam-show-history')?.addEventListener('change', (e) => openApproval(exam.id, e.target.checked));

  app.querySelector('#exam-approve-all')?.addEventListener('click', () => {
    openConfirmModal({
      title: `一键审批全部 ${pendingApprovalCount} 份待审考卷？`,
      messageHtml: `
        <p style="margin-bottom:8px">审批通过后，这 <strong>${pendingApprovalCount}</strong> 份已交卷的考卷即可在「阅卷中心」下发阅卷任务。</p>
        <div class="exam-field">
          <label>审批备注（选填）</label>
          <input class="exam-input" id="exam-batch-approve-note" placeholder="例如：考场纪律核验正常，准予阅卷">
        </div>
      `,
      confirmText: '全部审批通过',
      confirmClass: 'exam-btn-primary',
      async onConfirm() {
        const note = modalRoot.querySelector('#exam-batch-approve-note')?.value || '';
        const res = await api(`/${encodeURIComponent(exam.id)}/attempts/approve-batch`, {
          method: 'POST',
          data: { attemptIds: pendingApprovalAttempts.map((a) => a.id), note },
        });
        toast(`已批量审批通过 ${res.approvedCount} 份考卷！现在可前往「阅卷中心」派发阅卷任务。`);
        await openApproval(exam.id, showHistory);
      },
    });
  });

  stage.querySelectorAll('[data-approve-attempt]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.approveAttempt)}/approve`, {
          method: 'POST',
          data: { decision: 'approved' },
        });
        toast(`已审批通过「${btn.dataset.candidateName}」的考卷`);
        await openApproval(exam.id, showHistory);
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });

  stage.querySelectorAll('[data-reject-attempt]').forEach((btn) => {
    btn.onclick = () => {
      openConfirmModal({
        title: `驳回考生「${btn.dataset.candidateName}」的考卷？`,
        messageHtml: `
          <p style="margin-bottom:8px">驳回后该考卷将无法下发阅卷任务（若已包含在未完成的阅卷任务中将自动移出）；如需让该考生重考，可随后点击「重置重考」。</p>
          <div class="exam-field">
            <label>驳回原因（选填）</label>
            <input class="exam-input" id="exam-reject-note" placeholder="例如：疑似违纪待核实 / 文件提交损坏需重考">
          </div>
        `,
        confirmText: '确认驳回',
        confirmClass: 'exam-btn-danger',
        async onConfirm() {
          const note = modalRoot.querySelector('#exam-reject-note')?.value || '';
          await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.rejectAttempt)}/approve`, {
            method: 'POST',
            data: { decision: 'rejected', note },
          });
          toast(`已驳回「${btn.dataset.candidateName}」的考卷`);
          await openApproval(exam.id, showHistory);
        },
      });
    };
  });

  stage.querySelectorAll('[data-inspect-attempt]').forEach((btn) => {
    btn.onclick = () => openGrade(exam.id, btn.dataset.inspectAttempt, 'approval');
  });
  stage.querySelectorAll('[data-reset-attempt]').forEach((btn) => {
    btn.onclick = () => openConfirmModal({
      title: `重置考生「${btn.dataset.candidateName}」的考卷？`,
      messageHtml: '<p>原考卷将归档保留在历史记录中，该考生可以立即重新开始本场考试（适用于误触切屏或设备故障）。</p>',
      confirmText: '确认重置',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.resetAttempt)}/reset`, { method: 'POST', data: {} });
        toast('已重置，该考生现在可以重新开考');
        await openApproval(exam.id, showHistory);
      },
    });
  });
}

// ---------------------------------------------------------------------------
// View 5B: Grading Center (阅卷中心 — Admin/Leaders manage & dispatch; Graders see own tasks ONLY)
// ---------------------------------------------------------------------------
function renderGrading(animate = true) {
  const center = state.gradingCenter;
  if (!center) return openGrading();

  const myTasks = center.myGradingTasks || [];

  // Regular member who unlocked this tab ONLY via leader-dispatched grading tasks:
  // strictly show ONLY their own assigned grading tasks (never any approval or dispatch controls!).
  if (center.roleMode !== 'manager') {
    const openCount = myTasks.filter((t) => t.status === 'open').length;
    const graderPerms = {
      canAccessAuthor: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessScores: false,
      approvalPendingCount: 0,
      gradingPendingCount: openCount,
    };
    const actionsHtml = `
      <button type="button" class="exam-btn exam-btn-sm" id="exam-grading-refresh">${icon('sync')}刷新</button>
      <a class="exam-btn exam-btn-sm" href="/tasks/">前往任务中心</a>
    `;
    const stage = mountWorkspaceShell('grading', graderPerms, actionsHtml);
    setStageContent(stage, myTasks.length
      ? renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })
      : `<div class="exam-empty"><p>当前暂无待处理的阅卷任务。</p></div>`, animate);
    app.querySelector('#exam-grading-refresh')?.addEventListener('click', () => openGrading());
    stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
      btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
    });
    return;
  }

  const managedExams = center.managedExams || [];
  const data = state.gradingData;

  if (!managedExams.length || !data) {
    const stage = mountWorkspaceShell('grading', center.permissions, '');
    setStageContent(stage, `
      ${renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })}
      <div class="exam-empty">
        <p><strong>暂无可管理的阅卷记录</strong></p>
        <p class="exam-muted">创建考试并在「考卷审批」通过考生答卷后，可在此派发阅卷任务并汇总成绩。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页</button>
      </div>
    `, animate);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => openLobby());
    stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
      btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
    });
    return;
  }

  const { exam, attempts, assignmentsData } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const terminalOnly = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status));
  const pendingApprovalCount = terminalOnly.filter((a) => a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none').length;
  const approvedAttempts = terminalOnly.filter((a) => a.reviewStatus === 'approved');
  const gradedCount = approvedAttempts.filter((a) => a.gradingStatus === 'graded').length;
  const ungradedApprovedCount = approvedAttempts.filter((a) => a.gradingStatus === 'pending').length;
  const assignments = assignmentsData?.assignments || [];
  const totalAssignedItems = assignments.reduce((acc, a) => acc + Number(a.totalCount || 0), 0);
  const completedAssignedItems = assignments.reduce((acc, a) => acc + Number(a.completedCount || 0), 0);

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-grading-refresh">${icon('sync')}刷新</button>
    <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-dispatch-grading">${icon('people')}下发阅卷任务${approvedAttempts.length > 0 ? ` (${approvedAttempts.length} 份已审)` : ''}</button>
  `;

  const stage = mountWorkspaceShell('grading', center.permissions, actionsHtml);
  const stageHtml = `
    ${renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })}

    <div class="exam-selector-bar" role="group" aria-label="选择要阅卷管理的考试">
      <span class="exam-selector-label">选择考试</span>
      ${managedExams.map((ex) => {
        const selected = ex.id === exam.id;
        const ungraded = Number(ex.stats?.ungradedApproved || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-grading-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
            <span>${esc(ex.title)}</span>
            <span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>
            ${ungraded > 0 ? `<span class="exam-badge tone-blue">待阅 ${ungraded}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-kpi-row">
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批可阅卷</span><strong>${approvedAttempts.length}</strong></div>
      <div class="exam-kpi tone-purple"><span class="exam-muted">已下发阅卷任务</span><strong>${assignments.length}</strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">任务批改项进度</span><strong>${completedAssignedItems} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${totalAssignedItems}</span></strong></div>
      <button type="button" class="exam-kpi tone-green is-clickable" id="exam-kpi-goto-scores" title="前往成绩汇总查看排名与导出">
        <span class="exam-muted">已完成评卷（查看成绩 →）</span>
        <strong>${gradedCount} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${approvedAttempts.length}</span></strong>
      </button>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="exam-kpi tone-amber is-clickable" id="exam-kpi-goto-approval" title="点击前往考卷审批">
          <span class="exam-muted">待审批（需先审批 →）</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="exam-kpi"><span class="exam-muted">待阅已审考卷</span><strong>${ungradedApprovedCount}</strong></div>`}
    </div>

    ${approvedAttempts.length === 0 ? `
      <div class="exam-handoff-banner tone-amber">
        <span><strong>当前暂无已审批考卷：</strong>需先由组长在「考卷审批」页核验并通过考卷${pendingApprovalCount > 0 ? `（当前有 ${pendingApprovalCount} 份待审批）` : ''}，之后即可在此灵活下发阅卷任务给组员。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-goto-approval-from-grading">${icon('shield-check')}前往考卷审批 →</button>
      </div>
    ` : `
      <div class="exam-handoff-banner tone-blue">
        <span><strong>阅卷进度提示：</strong>全部评卷结果与排名汇总已独立收口至「成绩汇总」页，可随时查看总分排名、逐份复核或导出 CSV / ZIP。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-goto-scores-from-grading">${icon('graph')}前往成绩汇总 →</button>
      </div>
    `}

    <section class="exam-panel">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}已下发的阅卷任务（${assignments.length}）</strong>
          <span class="exam-muted">支持按题 / 按卷 / 混合精确指定，派发后自动进入组员「任务」与「通知」</span>
        </div>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-dispatch-grading-2">${icon('plus')}下发新阅卷任务</button>
      </div>
      <div class="exam-panel-body">
        ${assignments.length ? `
          <div class="exam-table-wrap">
            <table class="exam-table">
              <thead>
                <tr>
                  <th>阅卷任务</th>
                  <th>阅卷人</th>
                  <th>分配方式与范围</th>
                  <th>进度 / DDL</th>
                  <th>关联任务</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${assignments.map((asgn) => {
                  const mMeta = GRADING_MODE_META[asgn.mode] || { label: asgn.modeLabel || asgn.mode, tone: 'muted' };
                  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;
                  const candSummary = asgn.candidateNames.slice(0, 4).join('、') + (asgn.candidateNames.length > 4 ? ` 等${asgn.candidateNames.length}人` : '');
                  const qSummary = asgn.questionTitles.slice(0, 3).join('、') + (asgn.questionTitles.length > 3 ? ` 等${asgn.questionTitles.length}题` : '');
                  return `
                    <tr>
                      <td>
                        <strong>${esc(asgn.title)}</strong>
                        ${asgn.note ? `<div class="exam-muted" style="font-size:12px">备注：${esc(asgn.note)}</div>` : ''}
                      </td>
                      <td>
                        <strong>${esc(asgn.assigneeName)}</strong>
                        <div class="exam-muted" style="font-size:11px">派发人：${esc(asgn.assignedByName)}</div>
                      </td>
                      <td>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:3px">
                          <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                          <span class="exam-badge">${asgn.attemptCount} 份卷 · ${asgn.questionCount} 道题 · ${asgn.totalCount} 项</span>
                        </div>
                        <div class="exam-muted" style="font-size:12px">考生：${esc(candSummary)}</div>
                        <div class="exam-muted" style="font-size:12px">题目：${esc(qSummary)}</div>
                      </td>
                      <td style="min-width:150px">
                        <div style="font-size:12px;margin-bottom:4px;font-variant-numeric:tabular-nums"><strong>${asgn.completedCount} / ${asgn.totalCount}</strong> (${pct}%)</div>
                        <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
                        ${asgn.dueDate ? `<div class="exam-muted" style="font-size:11px;margin-top:4px">DDL：${esc(asgn.dueDate)} ${esc(asgn.dueTime || '')}</div>` : ''}
                      </td>
                      <td>
                        ${asgn.taskNumber ? `<a class="exam-btn exam-btn-sm" href="${esc(asgn.taskUrl)}">任务 #${asgn.taskNumber}</a>` : '<span class="exam-muted">—</span>'}
                      </td>
                      <td>
                        <span class="exam-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '阅卷中'}</span>
                      </td>
                      <td>
                        <div style="display:flex;gap:6px;flex-wrap:wrap">
                          <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-open-grading-task="${esc(asgn.id)}">查看工作台</button>
                          <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-cancel-assign="${esc(asgn.id)}" data-assign-title="${esc(asgn.title)}">撤回</button>
                        </div>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<p class="exam-muted">尚未下发阅卷任务。点击右上角「下发阅卷任务」即可指定组员按题、按卷或混合批改。</p>`}
      </div>
    </section>
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelector('#exam-grading-refresh')?.addEventListener('click', () => openGrading(exam.id));
  const openDispatch = () => showDispatchGradingModal(exam, assignmentsData);
  app.querySelector('#exam-dispatch-grading')?.addEventListener('click', openDispatch);
  stage.querySelector('#exam-dispatch-grading-2')?.addEventListener('click', openDispatch);
  stage.querySelector('#exam-kpi-goto-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-goto-approval-from-grading')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-kpi-goto-scores')?.addEventListener('click', () => openScores(exam.id));
  stage.querySelector('#exam-goto-scores-from-grading')?.addEventListener('click', () => openScores(exam.id));
  stage.querySelectorAll('[data-switch-grading-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchGradingExam !== exam.id) {
        void openGrading(btn.dataset.switchGradingExam);
      }
    };
  });
  stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
    btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
  });
  stage.querySelectorAll('[data-cancel-assign]').forEach((btn) => {
    btn.onclick = () => openConfirmModal({
      title: `撤回阅卷任务？`,
      messageHtml: `<p>确认撤回「<strong>${esc(btn.dataset.assignTitle)}</strong>」？关联的「任务」记录将被移除并通知对应组员（已保存的题目得分会保留）。</p>`,
      confirmText: '确认撤回',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(exam.id)}/grading-assignments/${encodeURIComponent(btn.dataset.cancelAssign)}`, { method: 'DELETE' });
        toast('已撤回该阅卷任务');
        await openGrading(exam.id);
      },
    });
  });
}

// ---------------------------------------------------------------------------
// View 5C: Scores Summary Center (成绩汇总 — STRICTLY Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
function renderScores(animate = true) {
  const center = state.scoresCenter;
  if (!center) return openScores();

  const managedExams = center.managedExams || [];
  const teams = center.teams || [];
  const tracks = center.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  const groupTabs = buildScoresGroupTabs(center);
  const activeGroup = state.scoresGroupFilter || resolveActiveScoresGroup(center);
  const activeGroupMeta = groupTabs.find((g) => g.key === activeGroup) || { key: 'all', label: '全部', count: managedExams.length };
  const filteredExams = filterScoresExamsByGroup(center, activeGroup);
  const data = state.scoresData;

  const groupBarHtml = `
    <div class="exam-scores-group-bar" role="group" aria-label="按考试组别分组筛选">
      <span class="exam-selector-label">考试组别</span>
      <div class="exam-scores-group-pills">
        ${groupTabs.map((g) => `
          <button type="button" class="exam-pill" data-scores-group="${esc(g.key)}" aria-pressed="${String(activeGroup === g.key)}">
            <span>${esc(g.label)}</span>
            ${g.count > 0 ? `<span class="exam-pill-count">${g.count}</span>` : ''}
            ${g.isLed && !center.permissions?.canManageAll ? `<span class="exam-pill-led">本组</span>` : ''}
          </button>
        `).join('')}
      </div>
    </div>
  `;

  const bindGroupBarEvents = (stage) => {
    stage.querySelectorAll('[data-scores-group]').forEach((btn) => {
      btn.onclick = () => {
        const nextGroup = btn.dataset.scoresGroup;
        if (nextGroup === activeGroup) return;
        state.scoresGroupFilter = nextGroup;
        const nextFiltered = filterScoresExamsByGroup(center, nextGroup);
        if (!nextFiltered.length) {
          state.scoresCenter.selectedExamId = '';
          state.scoresData = null;
          if (location.hash !== '#/scores') history.replaceState(null, '', '#/scores');
          renderScores(false);
          return;
        }
        if (state.scoresData?.exam?.id && nextFiltered.some((e) => e.id === state.scoresData.exam.id)) {
          state.scoresCenter.selectedExamId = state.scoresData.exam.id;
          renderScores(false);
          return;
        }
        const best = nextFiltered.find((e) => Number(e.stats?.approved || 0) > 0) || nextFiltered[0];
        void openScores(best.id, { groupKey: nextGroup });
      };
    });
  };

  if (!managedExams.length) {
    const stage = mountWorkspaceShell('scores', center.permissions, '');
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="exam-empty">
        <p><strong>暂无可汇总成绩的考试</strong></p>
        <p class="exam-muted">发布考试并在「考卷审批」通过考生答卷后，可在此按组别查看总分排名、复核评卷并导出成绩表。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页</button>
      </div>
    `, animate);
    bindGroupBarEvents(stage);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => openLobby());
    return;
  }

  if (!filteredExams.length || !data || !filteredExams.some((e) => e.id === data.exam?.id)) {
    const stage = mountWorkspaceShell('scores', center.permissions, `<button type="button" class="exam-btn exam-btn-sm" id="exam-scores-refresh">${icon('sync')}刷新</button>`);
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="exam-empty">
        <p><strong>「${esc(activeGroupMeta.label)}」暂无可汇总成绩的考试</strong></p>
        <p class="exam-muted">${center.permissions?.canManageAll ? '当前组别下尚未发布考试，可切换其他组别或查看全部组别成绩。' : '当前仅展示你负责组别的考试成绩，可切换至你负责的组别或查看全部。'}</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-scores-show-all">查看全部可管理考试 (${managedExams.length})</button>
      </div>
    `, animate);
    bindGroupBarEvents(stage);
    app.querySelector('#exam-scores-refresh')?.addEventListener('click', () => openScores('', { groupKey: activeGroup }));
    stage.querySelector('#exam-scores-show-all')?.addEventListener('click', () => {
      const best = managedExams.find((e) => Number(e.stats?.approved || 0) > 0) || managedExams[0];
      void openScores(best?.id || '', { groupKey: 'all' });
    });
    return;
  }

  const { exam, attempts } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const terminalOnly = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status));
  const pendingApprovalCount = terminalOnly.filter((a) => a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none').length;
  const approvedAttempts = terminalOnly.filter((a) => a.reviewStatus === 'approved');
  const gradedAttempts = approvedAttempts.filter((a) => a.gradingStatus === 'graded');
  const ungradedApprovedCount = approvedAttempts.length - gradedAttempts.length;

  const scoresList = approvedAttempts.map((a) => Number(a.totalScore || 0));
  const avgScore = scoresList.length ? (scoresList.reduce((s, v) => s + v, 0) / scoresList.length).toFixed(1) : '—';
  const maxScore = scoresList.length ? Math.max(...scoresList) : '—';
  const minScore = scoresList.length ? Math.min(...scoresList) : '—';

  // Build grouped exam selector buckets in canonical tab order
  const bucketMap = new Map();
  for (const ex of filteredExams) {
    const g = resolveExamGroup(ex, teams, tracks);
    if (!bucketMap.has(g.key)) bucketMap.set(g.key, { key: g.key, label: g.label, exams: [] });
    bucketMap.get(g.key).exams.push(ex);
  }
  const tabOrder = new Map(groupTabs.map((t, i) => [t.key, i]));
  const groupedBuckets = [...bucketMap.values()].sort((a, b) => (
    (tabOrder.get(a.key) ?? 999) - (tabOrder.get(b.key) ?? 999)
  ));

  const renderExamSelectorButton = (ex, showGroupBadge) => {
    const selected = ex.id === exam.id;
    const appCnt = Number(ex.stats?.approved || 0);
    const ungraded = Number(ex.stats?.ungradedApproved || 0);
    const doneCnt = Math.max(0, appCnt - ungraded);
    return `
      <button type="button" class="exam-selector-btn" data-switch-scores-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
        <span>${esc(ex.title)}</span>
        ${showGroupBadge ? `<span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>` : ''}
        ${appCnt > 0 ? `<span class="exam-badge tone-green">已评 ${doneCnt}/${appCnt}</span>` : ''}
      </button>
    `;
  };

  const examSelectorHtml = activeGroup === 'all' && groupedBuckets.length > 1
    ? `
      <div class="exam-selector-groups" role="group" aria-label="按组别选择要查看成绩汇总的考试">
        ${groupedBuckets.map((bucket) => `
          <div class="exam-selector-group-row">
            <span class="exam-selector-group-tag">${esc(bucket.label)}<em>${bucket.exams.length}</em></span>
            <div class="exam-selector-group-items">
              ${bucket.exams.map((ex) => renderExamSelectorButton(ex, false)).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `
    : `
      <div class="exam-selector-bar" role="group" aria-label="选择要查看成绩汇总的考试">
        <span class="exam-selector-label">${activeGroup === 'all' ? '选择考试' : `${esc(activeGroupMeta.label)}考试`}</span>
        ${filteredExams.map((ex) => renderExamSelectorButton(ex, activeGroup === 'all')).join('')}
      </div>
    `;

  // Compute dense rank by totalScore desc among all approved attempts
  const rankById = new Map();
  const sortedForRank = [...approvedAttempts].sort((a, b) => (
    Number(b.totalScore || 0) - Number(a.totalScore || 0)
    || Number(b.autoScore || 0) - Number(a.autoScore || 0)
    || String(a.submittedAt || '').localeCompare(String(b.submittedAt || ''))
  ));
  let curRank = 0;
  let prevScore = null;
  sortedForRank.forEach((a, idx) => {
    const sc = Number(a.totalScore || 0);
    if (prevScore === null || sc < prevScore) {
      curRank = idx + 1;
      prevScore = sc;
    }
    rankById.set(a.id, curRank);
  });

  const buildRowsHtml = () => {
    const q = state.scoresQuery.trim().toLowerCase();
    let list = approvedAttempts.filter((a) => {
      if (state.scoresFilter === 'graded' && a.gradingStatus !== 'graded') return false;
      if (state.scoresFilter === 'pending' && a.gradingStatus === 'graded') return false;
      if (q) {
        const hay = `${a.candidate.name} ${a.candidate.username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (state.scoresSort === 'score_desc') {
      list.sort((a, b) => (
        Number(b.totalScore || 0) - Number(a.totalScore || 0)
        || Number(b.autoScore || 0) - Number(a.autoScore || 0)
        || String(a.submittedAt || '').localeCompare(String(b.submittedAt || ''))
      ));
    } else if (state.scoresSort === 'submitted_desc') {
      list.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
    } else if (state.scoresSort === 'name_asc') {
      list.sort((a, b) => String(a.candidate.name || '').localeCompare(String(b.candidate.name || ''), 'zh-CN'));
    }
    if (!list.length) {
      return `<tr><td colspan="7" style="text-align:center;padding:34px" class="exam-muted">${approvedAttempts.length ? '当前筛选条件下没有匹配的考生。' : '暂无已审批通过的考卷。'}</td></tr>`;
    }
    return list.map((a) => {
      const rank = rankById.get(a.id) || '—';
      const pct = exam.totalPoints > 0 ? Math.min(100, Math.max(0, Math.round((Number(a.totalScore || 0) / exam.totalPoints) * 100))) : 0;
      const rankCls = rank === 1 ? ' is-top1' : (rank === 2 ? ' is-top2' : (rank === 3 ? ' is-top3' : ''));
      return `
        <tr>
          <td><span class="exam-rank-pill${rankCls}">#${rank}</span></td>
          <td>
            <strong>${esc(a.candidate.name)}</strong>
            <div class="exam-muted" style="font-size:12px">@${esc(a.candidate.username)}${a.attemptNumber > 1 ? ` · 第 ${a.attemptNumber} 次` : ''}</div>
          </td>
          <td style="font-variant-numeric:tabular-nums">${a.autoScore}</td>
          <td style="font-variant-numeric:tabular-nums">${a.manualScore}</td>
          <td style="min-width:155px">
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:4px;font-variant-numeric:tabular-nums">
              <strong style="font-size:14px">${a.totalScore}</strong>
              <span class="exam-muted" style="font-size:11.5px">/ ${exam.totalPoints} (${pct}%)</span>
            </div>
            <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
          </td>
          <td>
            <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
              <span class="exam-badge ${a.gradingStatus === 'graded' ? 'tone-green' : 'tone-amber'}">${a.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
              ${a.reviewApproverName ? `<span class="exam-muted" style="font-size:11px">审批：${esc(a.reviewApproverName)}</span>` : ''}
            </div>
          </td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-grade-attempt="${esc(a.id)}">整卷评卷</button>
              <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(a.id)}/files.zip" download>实机 ZIP</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  };

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-scores-refresh">${icon('sync')}刷新</button>
    <a class="exam-btn exam-btn-sm exam-btn-primary" href="/api/exams/${encodeURIComponent(exam.id)}/grades.csv" download>${icon('download')}导出成绩 CSV</a>
    <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/submissions.zip" download>${icon('download')}全员实机 ZIP</a>
  `;

  const stage = mountWorkspaceShell('scores', center.permissions, actionsHtml);
  const stageHtml = `
    ${groupBarHtml}
    ${examSelectorHtml}

    <div class="exam-kpi-row">
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批考卷</span><strong>${approvedAttempts.length}</strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">已完成评卷</span><strong>${gradedAttempts.length} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${approvedAttempts.length}</span></strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">平均总分（满分 ${exam.totalPoints}）</span><strong>${avgScore}</strong></div>
      <div class="exam-kpi tone-purple"><span class="exam-muted">最高分 / 最低分</span><strong>${maxScore} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${minScore}</span></strong></div>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="exam-kpi tone-amber is-clickable" id="exam-scores-goto-approval" title="前往考卷审批">
          <span class="exam-muted">尚有待审批考卷 →</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="exam-kpi ${ungradedApprovedCount > 0 ? 'tone-amber' : 'tone-green'}"><span class="exam-muted">待完成评卷</span><strong>${ungradedApprovedCount}</strong></div>`}
    </div>

    ${approvedAttempts.length === 0 ? `
      <div class="exam-handoff-banner tone-amber">
        <span><strong>当前暂无可统计成绩：</strong>需先在「考卷审批」通过考卷${pendingApprovalCount > 0 ? `（当前有 ${pendingApprovalCount} 份待审）` : ''}，再在「阅卷中心」下发或完成评分。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-scores-jump-approval">${icon('shield-check')}前往考卷审批 →</button>
      </div>
    ` : ''}

    <section class="exam-panel">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('graph')}成绩汇总与排名（${approvedAttempts.length}）</strong>
          <span class="exam-muted">满分 ${exam.totalPoints} 分 · 仅统计已审批通过的考卷，组长可直接点击「整卷评卷」复核打分</span>
        </div>
        <div class="exam-scores-toolbar">
          <div class="exam-scores-pills" role="group" aria-label="按阅卷状态筛选">
            <button type="button" class="exam-pill" data-scores-filter="all" aria-pressed="${String(state.scoresFilter === 'all')}">全部 (${approvedAttempts.length})</button>
            <button type="button" class="exam-pill" data-scores-filter="graded" aria-pressed="${String(state.scoresFilter === 'graded')}">已阅卷 (${gradedAttempts.length})</button>
            <button type="button" class="exam-pill" data-scores-filter="pending" aria-pressed="${String(state.scoresFilter === 'pending')}">待阅卷 (${ungradedApprovedCount})</button>
          </div>
          <select class="exam-select exam-scores-sort" id="exam-scores-sort" aria-label="排序方式">
            <option value="score_desc" ${state.scoresSort === 'score_desc' ? 'selected' : ''}>按总分从高到低</option>
            <option value="submitted_desc" ${state.scoresSort === 'submitted_desc' ? 'selected' : ''}>按交卷时间</option>
            <option value="name_asc" ${state.scoresSort === 'name_asc' ? 'selected' : ''}>按姓名排序</option>
          </select>
          <input type="search" class="exam-input exam-scores-search" id="exam-scores-search" value="${esc(state.scoresQuery)}" placeholder="搜索考生姓名 / 用户名…">
        </div>
      </div>
      <div class="exam-panel-body" style="padding:0">
        <div class="exam-table-wrap" style="border:0;border-radius:0;box-shadow:none">
          <table class="exam-table">
            <thead>
              <tr>
                <th>排名</th>
                <th>考生</th>
                <th>客观分</th>
                <th>主观分</th>
                <th>总分 / 得分率</th>
                <th>阅卷状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="exam-scores-tbody">
              ${buildRowsHtml()}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
  setStageContent(stage, stageHtml, animate);

  const bindRowButtons = () => {
    stage.querySelectorAll('[data-grade-attempt]').forEach((btn) => {
      btn.onclick = () => openGrade(exam.id, btn.dataset.gradeAttempt, 'scores');
    });
  };
  const refreshRowsOnly = () => {
    const tbody = stage.querySelector('#exam-scores-tbody');
    if (tbody) {
      tbody.innerHTML = buildRowsHtml();
      bindRowButtons();
    }
  };
  bindRowButtons();
  bindGroupBarEvents(stage);

  app.querySelector('#exam-scores-refresh')?.addEventListener('click', () => openScores(exam.id, { groupKey: activeGroup }));
  stage.querySelector('#exam-scores-goto-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-scores-jump-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelectorAll('[data-switch-scores-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchScoresExam !== exam.id) {
        void openScores(btn.dataset.switchScoresExam, { groupKey: activeGroup });
      }
    };
  });
  stage.querySelectorAll('[data-scores-filter]').forEach((btn) => {
    btn.onclick = () => {
      state.scoresFilter = btn.dataset.scoresFilter;
      stage.querySelectorAll('[data-scores-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.scoresFilter === state.scoresFilter)));
      refreshRowsOnly();
    };
  });
  stage.querySelector('#exam-scores-sort')?.addEventListener('change', (e) => {
    state.scoresSort = e.target.value;
    refreshRowsOnly();
  });
  stage.querySelector('#exam-scores-search')?.addEventListener('input', (e) => {
    state.scoresQuery = e.target.value;
    refreshRowsOnly();
  });
}

function showDispatchGradingModal(exam, data) {
  const approvedAttempts = data?.approvedAttempts || [];
  const questions = data?.questions || [];
  const eligibleGraders = data?.eligibleGraders || [];
  const pairAssignees = data?.pairAssignees || {};

  if (!approvedAttempts.length) {
    toast('当前没有已审批通过的考卷，请先对已交卷考卷点击「审批通过」或「一键审批」。', 4500);
    return;
  }
  if (!eligibleGraders.length) {
    toast('当前没有可指派的组员账号。', 4000);
    return;
  }
  if (!questions.length) {
    toast('本场考试暂无题目。', 4000);
    return;
  }

  const inTeamGraders = eligibleGraders.filter((g) => g.inExamTeam);
  const otherGraders = eligibleGraders.filter((g) => !g.inExamTeam);
  const manualDefaultIds = questions.filter((q) => q.isManualDefault).map((q) => q.id);
  const defaultQSet = new Set(manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id));

  let mode = 'by_question'; // 'by_question' | 'by_attempt' | 'mixed'
  let mixedView = 'cross'; // 'cross' | 'matrix'
  let matrixInitialized = false;
  let matrixDirty = false;
  let byAttemptIncludeAuto = false;
  const selectedQIds = new Set(defaultQSet);
  const selectedAttemptIds = new Set(approvedAttempts.map((a) => a.id));
  const selectedMatrixPairs = new Set();
  for (const a of approvedAttempts) {
    for (const qid of defaultQSet) {
      if (!(pairAssignees[`${a.id}:${qid}`]?.length)) {
        selectedMatrixPairs.add(`${a.id}:${qid}`);
      }
    }
  }

  const graderOptionHtml = (g) => {
    const tags = [];
    if (g.isLeader) tags.push('组长');
    if (g.groupNames?.length) tags.push(g.groupNames.join('/'));
    return `<option value="${g.id}">${esc(g.name)} (@${esc(g.username)})${tags.length ? ` · ${esc(tags.join(' · '))}` : ''}</option>`;
  };

  openModal({
    title: `下发阅卷任务 · ${exam.title}`,
    wide: true,
    allowBackdropClose: false,
    bodyHtml: `
      <div class="exam-form-grid">
        <div class="exam-field">
          <label for="dg-assignee">指定阅卷组员 *</label>
          <select id="dg-assignee" class="exam-select">
            ${inTeamGraders.length ? `<optgroup label="本组成员（优先）">${inTeamGraders.map(graderOptionHtml).join('')}</optgroup>` : ''}
            ${otherGraders.length ? `<optgroup label="其他团队成员">${otherGraders.map(graderOptionHtml).join('')}</optgroup>` : ''}
          </select>
        </div>
        <div class="exam-field">
          <label for="dg-priority">任务优先级</label>
          <select id="dg-priority" class="exam-select">
            <option value="high">高优先级</option>
            <option value="medium" selected>普通</option>
            <option value="urgent">紧急</option>
            <option value="low">低优先级</option>
          </select>
        </div>
        <div class="exam-field">
          <label for="dg-due-date">截止日期 DDL</label>
          <div style="display:flex;gap:6px">
            <input id="dg-due-date" class="exam-input" type="date" value="${defaultDueDateYmd(3)}">
            <input id="dg-due-time" class="exam-input" type="time" value="23:59" style="width:110px">
          </div>
        </div>
      </div>

      <div class="exam-field">
        <label>选择分配方式</label>
        <div class="exam-mode-tabs" role="tablist">
          <button type="button" class="exam-mode-tab" data-dg-mode="by_question" data-kind="by_question" aria-selected="true">
            <strong>① 按题分配（改指定几道题）</strong>
            <span>该组员批改所选题目的全部 ${approvedAttempts.length} 份已审考卷</span>
          </button>
          <button type="button" class="exam-mode-tab" data-dg-mode="by_attempt" data-kind="by_attempt" aria-selected="false">
            <strong>② 按卷分配（改指定几份卷）</strong>
            <span>该组员批改所选考生的整份主观/实机题</span>
          </button>
          <button type="button" class="exam-mode-tab" data-dg-mode="mixed" data-kind="mixed" aria-selected="false">
            <strong>③ 混合精确指定（几人 × 几题）</strong>
            <span>支持交叉选择或逐格勾选任意 (考生, 题目)</span>
          </button>
        </div>
      </div>

      <div id="dg-selector-host"></div>

      <div class="exam-form-grid">
        <div class="exam-field">
          <label for="dg-title">任务标题（留空则自动生成）</label>
          <input id="dg-title" class="exam-input" placeholder="例如：[阅卷] 电控招新第 1、3 题批改">
        </div>
        <div class="exam-field">
          <label for="dg-note">组长备注 / 评分标准补充（选填）</label>
          <input id="dg-note" class="exam-input" placeholder="例如：重点检查指针越界与位操作逻辑，按步骤给分">
        </div>
      </div>

      <div id="dg-summary-host"></div>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="dg-submit">确认下发阅卷任务（同步写入任务与通知）</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      const assigneeSel = root.querySelector('#dg-assignee');
      const selectorHost = root.querySelector('#dg-selector-host');
      const summaryHost = root.querySelector('#dg-summary-host');
      const submitBtn = root.querySelector('#dg-submit');

      const getSelectedAssigneeId = () => Number(assigneeSel?.value || 0);

      const computeResolved = () => {
        const assigneeId = getSelectedAssigneeId();
        let pairs = [];
        if (mode === 'by_question') {
          for (const a of approvedAttempts) {
            for (const q of questions) {
              if (selectedQIds.has(q.id)) pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        } else if (mode === 'by_attempt') {
          const targetQs = byAttemptIncludeAuto || !manualDefaultIds.length
            ? questions
            : questions.filter((q) => q.isManualDefault);
          for (const a of approvedAttempts) {
            if (!selectedAttemptIds.has(a.id)) continue;
            for (const q of targetQs) {
              pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        } else if (mixedView === 'matrix') {
          for (const a of approvedAttempts) {
            for (const q of questions) {
              if (selectedMatrixPairs.has(`${a.id}:${q.id}`)) {
                pairs.push({ attemptId: a.id, questionId: q.id });
              }
            }
          }
        } else {
          for (const a of approvedAttempts) {
            if (!selectedAttemptIds.has(a.id)) continue;
            for (const q of questions) {
              if (selectedQIds.has(q.id)) pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        }
        const aIds = [...new Set(pairs.map((p) => p.attemptId))];
        const qIds = [...new Set(pairs.map((p) => p.questionId))];
        const selfIncluded = approvedAttempts.some((a) => a.userId === assigneeId && aIds.includes(a.id));
        const conflictCount = pairs.filter((p) => (pairAssignees[`${p.attemptId}:${p.questionId}`]?.length || 0) > 0).length;
        return { pairs, aIds, qIds, selfIncluded, conflictCount, assigneeId };
      };

      const renderSummary = () => {
        const { pairs, aIds, qIds, selfIncluded, conflictCount } = computeResolved();
        submitBtn.disabled = pairs.length === 0 || conflictCount > 0;
        summaryHost.innerHTML = `
          <div class="exam-dispatch-summary">
            <span>预计派发：<strong>${aIds.length}</strong> 份考卷 · <strong>${qIds.length}</strong> 道题目 · 共 <strong>${pairs.length}</strong> 个评分项</span>
            <span class="exam-muted">下发后将自动进入该组员的「任务中心」与「消息通知」</span>
          </div>
          ${conflictCount > 0 ? `<div class="exam-phase-banner tone-red" style="margin:8px 0 0"><span>有 <strong>${conflictCount}</strong> 项「考卷 × 题目」此前已分配给他人阅卷（为避免多人覆盖分数，请先撤回原任务，或在「混合精确指定 → 逐格精确矩阵勾选」中点击「仅勾尚未派发格」）。</span></div>` : ''}
          ${selfIncluded ? `<div class="exam-phase-banner tone-amber" style="margin:8px 0 0"><span>提醒：当前选中范围包含该阅卷人本人参加的考卷。若该成员不是本场考试组长/管理员，系统会阻止自评，请改用「混合精确指定」取消勾选其本人考卷或更换阅卷人。</span></div>` : ''}
        `;
      };

      const renderQuestionListHtml = () => `
        <div class="exam-pick-box">
          <div class="exam-pick-head">
            <strong>选择题目（已选 ${selectedQIds.size} / ${questions.length}）</strong>
            <div style="display:flex;gap:4px;flex-wrap:wrap">
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="manual">仅主观/实机题</button>
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="all">全选</button>
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="none">清空</button>
            </div>
          </div>
          <div class="exam-pick-list">
            ${questions.map((q, i) => `
              <label class="exam-pick-item">
                <input type="checkbox" data-dg-q="${esc(q.id)}" ${selectedQIds.has(q.id) ? 'checked' : ''}>
                <div style="display:flex;flex-direction:column;gap:2px">
                  <div>
                    <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
                    <strong>${i + 1}. ${esc(q.title)}</strong>
                    <span class="exam-muted">(${q.points}分${q.isAutoGraded ? ' · 自动判分' : ' · 需人工阅卷'})</span>
                  </div>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      `;

      const renderAttemptListHtml = () => {
        const assigneeId = getSelectedAssigneeId();
        return `
          <div class="exam-pick-box">
            <div class="exam-pick-head">
              <strong>选择已审批考卷（已选 ${selectedAttemptIds.size} / ${approvedAttempts.length}）</strong>
              <div style="display:flex;gap:4px;flex-wrap:wrap">
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="all">全选</button>
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="pending">仅待阅卷</button>
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="none">清空</button>
              </div>
            </div>
            <div class="exam-pick-list">
              ${approvedAttempts.map((a) => {
                const isSelf = a.userId === assigneeId;
                return `
                  <label class="exam-pick-item${isSelf ? ' is-self' : ''}">
                    <input type="checkbox" data-dg-a="${esc(a.id)}" ${selectedAttemptIds.has(a.id) ? 'checked' : ''}>
                    <div style="display:flex;flex-direction:column;gap:2px">
                      <div>
                        <strong>${esc(a.candidate.name)}</strong> <span class="exam-muted">@${esc(a.candidate.username)}</span>
                        ${isSelf ? '<span class="exam-badge tone-amber">阅卷人本人</span>' : ''}
                        <span class="exam-badge ${a.gradingStatus === 'graded' ? 'tone-green' : 'tone-amber'}">${a.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
                      </div>
                      <div class="exam-muted" style="font-size:11px">当前得分：${a.autoScore} + ${a.manualScore} = ${a.totalScore}</div>
                    </div>
                  </label>
                `;
              }).join('')}
            </div>
          </div>
        `;
      };

      const renderSelector = () => {
        if (mode === 'by_question') {
          selectorHost.innerHTML = `
            ${renderQuestionListHtml()}
            <div class="exam-muted" style="margin-top:8px;font-size:12px">
              将应用于当前全部 <strong>${approvedAttempts.length}</strong> 份已审批考卷：${esc(approvedAttempts.slice(0, 10).map((a) => a.candidate.name).join('、'))}${approvedAttempts.length > 10 ? ` 等 ${approvedAttempts.length} 人` : ''}
            </div>
          `;
        } else if (mode === 'by_attempt') {
          selectorHost.innerHTML = `
            ${renderAttemptListHtml()}
            <div style="margin-top:10px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
              <label class="exam-check">
                <input type="checkbox" id="dg-include-auto" ${byAttemptIncludeAuto ? 'checked' : ''}>
                包含客观/自动判分题（默认仅批改主观题与实机题：共 ${manualDefaultIds.length || questions.length} 题；勾选后批改全部 ${questions.length} 题）
              </label>
            </div>
          `;
        } else {
          selectorHost.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
              <div style="display:flex;gap:6px">
                <button type="button" class="exam-pill" data-mixed-view="cross" aria-pressed="${String(mixedView === 'cross')}">批量交叉选择（选人 × 选题）</button>
                <button type="button" class="exam-pill" data-mixed-view="matrix" aria-pressed="${String(mixedView === 'matrix')}">逐格精确矩阵勾选</button>
              </div>
              ${mixedView === 'matrix' ? `
                <div style="display:flex;gap:4px;flex-wrap:wrap">
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="sync-cross">用交叉选择覆盖矩阵</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="manual">勾选全部主观/实机格</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="unassigned">仅勾尚未派发格</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="none">清空矩阵</button>
                </div>
              ` : ''}
            </div>
            ${mixedView === 'cross' ? `
              <div class="exam-dispatch-dual">
                ${renderAttemptListHtml()}
                ${renderQuestionListHtml()}
              </div>
            ` : `
              <div class="exam-matrix-wrap">
                <table class="exam-matrix-table">
                  <thead>
                    <tr>
                      <th>考生 \\ 题目（点击行/列标题可整行/整列切换）</th>
                      ${questions.map((q, qi) => `
                        <th style="cursor:pointer;min-width:92px" data-matrix-col="${esc(q.id)}" title="${esc(q.title)}">
                          <div>Q${qi + 1} (${q.points}分)</div>
                          <div class="exam-muted" style="font-size:10px;font-weight:400;max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(q.title)}</div>
                        </th>
                      `).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${approvedAttempts.map((a) => `
                      <tr>
                        <td style="cursor:pointer" data-matrix-row="${esc(a.id)}">
                          <strong>${esc(a.candidate.name)}</strong>
                          <div class="exam-muted" style="font-size:10px">@${esc(a.candidate.username)}</div>
                        </td>
                        ${questions.map((q) => {
                          const key = `${a.id}:${q.id}`;
                          const checked = selectedMatrixPairs.has(key);
                          const existing = pairAssignees[key] || [];
                          const hintTitle = existing.length ? `已派发给：${existing.map((e) => `${e.assigneeName}${e.graded ? '(已评)' : ''}`).join('、')}` : '';
                          return `
                            <td class="exam-matrix-cell${checked ? ' checked' : ''}${existing.length ? ' assigned-hint' : ''}" data-matrix-cell="${esc(key)}" title="${esc(hintTitle)}">
                              <input type="checkbox" ${checked ? 'checked' : ''} tabindex="-1">
                              ${existing.length ? `<div class="exam-muted" style="font-size:10px">${esc(existing[0].assigneeName.slice(0, 3))}</div>` : ''}
                            </td>
                          `;
                        }).join('')}
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
              <div class="exam-muted" style="font-size:11px;margin-top:6px">提示：单元格底部带紫色横线表示该「考生 × 题目」此前已派发过（鼠标悬停可看已指派人）。</div>
            `}
          `;
        }

        // Bind dynamic selector events
        selectorHost.querySelectorAll('[data-dg-q]').forEach((cb) => {
          cb.onchange = () => {
            if (cb.checked) selectedQIds.add(cb.dataset.dgQ);
            else selectedQIds.delete(cb.dataset.dgQ);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-dg-a]').forEach((cb) => {
          cb.onchange = () => {
            if (cb.checked) selectedAttemptIds.add(cb.dataset.dgA);
            else selectedAttemptIds.delete(cb.dataset.dgA);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-q-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.qPreset;
            selectedQIds.clear();
            if (p === 'manual') (manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id)).forEach((id) => selectedQIds.add(id));
            else if (p === 'all') questions.forEach((q) => selectedQIds.add(q.id));
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-a-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.aPreset;
            selectedAttemptIds.clear();
            if (p === 'all') approvedAttempts.forEach((a) => selectedAttemptIds.add(a.id));
            else if (p === 'pending') approvedAttempts.filter((a) => a.gradingStatus !== 'graded').forEach((a) => selectedAttemptIds.add(a.id));
            renderSelector();
          };
        });
        selectorHost.querySelector('#dg-include-auto')?.addEventListener('change', (e) => {
          byAttemptIncludeAuto = e.target.checked;
          renderSummary();
        });
        selectorHost.querySelectorAll('[data-mixed-view]').forEach((btn) => {
          btn.onclick = () => {
            const nextView = btn.dataset.mixedView;
            // Only seed matrix from cross-selection on the FIRST visit when matrix hasn't been manually edited.
            if (nextView === 'matrix' && !matrixInitialized && !matrixDirty) {
              selectedMatrixPairs.clear();
              for (const aid of selectedAttemptIds) {
                for (const qid of selectedQIds) selectedMatrixPairs.add(`${aid}:${qid}`);
              }
              matrixInitialized = true;
            }
            mixedView = nextView;
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-m-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.mPreset;
            matrixInitialized = true;
            matrixDirty = true;
            selectedMatrixPairs.clear();
            if (p === 'sync-cross') {
              for (const aid of selectedAttemptIds) for (const qid of selectedQIds) selectedMatrixPairs.add(`${aid}:${qid}`);
            } else if (p === 'manual') {
              const qList = manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id);
              for (const a of approvedAttempts) for (const qid of qList) selectedMatrixPairs.add(`${a.id}:${qid}`);
            } else if (p === 'unassigned') {
              const qList = manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id);
              for (const a of approvedAttempts) {
                for (const qid of qList) {
                  const key = `${a.id}:${qid}`;
                  if (!(pairAssignees[key]?.length)) selectedMatrixPairs.add(key);
                }
              }
            }
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-cell]').forEach((cell) => {
          cell.onclick = (e) => {
            e.preventDefault();
            matrixInitialized = true;
            matrixDirty = true;
            const key = cell.dataset.matrixCell;
            if (selectedMatrixPairs.has(key)) selectedMatrixPairs.delete(key);
            else selectedMatrixPairs.add(key);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-row]').forEach((td) => {
          td.onclick = () => {
            matrixInitialized = true;
            matrixDirty = true;
            const aid = td.dataset.matrixRow;
            const allChecked = questions.every((q) => selectedMatrixPairs.has(`${aid}:${q.id}`));
            for (const q of questions) {
              const key = `${aid}:${q.id}`;
              if (allChecked) selectedMatrixPairs.delete(key);
              else selectedMatrixPairs.add(key);
            }
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-col]').forEach((th) => {
          th.onclick = () => {
            matrixInitialized = true;
            matrixDirty = true;
            const qid = th.dataset.matrixCol;
            const allChecked = approvedAttempts.every((a) => selectedMatrixPairs.has(`${a.id}:${qid}`));
            for (const a of approvedAttempts) {
              const key = `${a.id}:${qid}`;
              if (allChecked) selectedMatrixPairs.delete(key);
              else selectedMatrixPairs.add(key);
            }
            renderSelector();
          };
        });

        renderSummary();
      };

      root.querySelectorAll('[data-dg-mode]').forEach((tab) => {
        tab.onclick = () => {
          mode = tab.dataset.dgMode;
          root.querySelectorAll('[data-dg-mode]').forEach((b) => b.setAttribute('aria-selected', String(b === tab)));
          renderSelector();
        };
      });
      assigneeSel?.addEventListener('change', () => renderSelector());

      submitBtn?.addEventListener('click', async () => {
        const resolved = computeResolved();
        if (!resolved.pairs.length) return toast('请至少选择一项要分配的阅卷内容。');
        submitBtn.disabled = true;
        try {
          const payload = {
            assigneeId: resolved.assigneeId,
            mode,
            priority: root.querySelector('#dg-priority')?.value || 'medium',
            dueDate: root.querySelector('#dg-due-date')?.value || '',
            dueTime: root.querySelector('#dg-due-time')?.value || '23:59',
            title: root.querySelector('#dg-title')?.value || '',
            note: root.querySelector('#dg-note')?.value || '',
          };
          if (mode === 'by_question') {
            payload.questionIds = [...selectedQIds];
            payload.attemptIds = approvedAttempts.map((a) => a.id);
          } else if (mode === 'by_attempt') {
            payload.attemptIds = [...selectedAttemptIds];
            payload.includeAutoGraded = byAttemptIncludeAuto;
          } else if (mixedView === 'matrix') {
            payload.pairs = resolved.pairs;
          } else {
            payload.attemptIds = [...selectedAttemptIds];
            payload.questionIds = [...selectedQIds];
          }

          const res = await api(`/${encodeURIComponent(exam.id)}/grading-assignments`, {
            method: 'POST',
            data: payload,
          });
          closeModal();
          toast(`阅卷任务已下发给 ${res.assignment.assigneeName}（已创建任务 #${res.assignment.taskNumber} 并发送通知）！`, 4800);
          await openGrading(exam.id);
        } catch (err) {
          toast(err.message || '下发失败');
          submitBtn.disabled = false;
        }
      });

      renderSelector();
    },
  });
}

function renderAnswerPreviewHtml(q, ans, codeResult, qFiles) {
  let ansPreview = '<span class="exam-muted">（未作答）</span>';
  if (q.type === 'single_choice') ansPreview = ans?.selected ? `<strong>选择：${esc(ans.selected)}</strong>` : ansPreview;
  else if (q.type === 'multiple_choice') ansPreview = Array.isArray(ans?.selected) && ans.selected.length ? `<strong>选择：${esc(ans.selected.join(', '))}</strong>` : ansPreview;
  else if (q.type === 'true_false') ansPreview = (ans?.selected === true || ans?.selected === false) ? `<strong>${ans.selected ? '正确（对）' : '错误（错）'}</strong>` : ansPreview;
  else if (q.type === 'fill_blank') ansPreview = Array.isArray(ans?.blanks) ? ans.blanks.map((v, i) => `空${i + 1}: <code>${esc(v || '')}</code>`).join(' · ') : ansPreview;
  else if (q.type === 'short_answer') ansPreview = ans?.text ? `<pre class="exam-pre">${esc(ans.text)}</pre>` : ansPreview;
  else if (q.type === 'code') {
    ansPreview = `
      <div class="exam-muted" style="margin-bottom:4px">语言：${esc(ans?.language || '—')}</div>
      <pre class="exam-pre">${esc(ans?.code || '（未编写代码）')}</pre>
      ${codeResult ? `<div style="margin-top:8px">${renderCodeOutputPanel(null, null, codeResult, 'judge')}</div>` : ''}
    `;
  } else if (q.type === 'file_upload') {
    ansPreview = `
      <div class="exam-file-list">
        ${qFiles?.length ? qFiles.map((f) => `
          <div class="exam-file-row">
            <span><strong>${esc(f.originalName)}</strong> <span class="exam-muted">(${formatBytes(f.sizeBytes)})</span></span>
            <a class="exam-btn exam-btn-sm" href="${esc(f.url)}" download>${icon('download')}下载文件</a>
          </div>
        `).join('') : '<span class="exam-muted">未上传文件</span>'}
      </div>
      ${ans?.note ? `<div style="margin-top:8px"><span class="exam-muted">考生补充说明：</span><pre class="exam-pre">${esc(ans.note)}</pre></div>` : ''}
    `;
  }
  return ansPreview;
}

// ---------------------------------------------------------------------------
// View 6: Single Candidate Grading Detail (Manager Direct View)
// ---------------------------------------------------------------------------
function renderGrade() {
  const g = state.grade;
  if (!g) return openLobby();
  const { exam, attempt, writtenQuestions, practicalQuestions, answers, files, events } = g;
  const allQs = [...writtenQuestions, ...practicalQuestions];
  const stMeta = ATTEMPT_STATUS_META[attempt.status] || { label: attempt.status, tone: 'muted' };
  const isTerminal = ['submitted', 'terminated_violation'].includes(attempt.status);
  const revKey = isTerminal ? (attempt.reviewStatus || 'pending_approval') : 'none';
  const revMeta = REVIEW_STATUS_META[revKey] || REVIEW_STATUS_META.none;
  const canEditScores = isTerminal && attempt.isActive !== false && revKey === 'approved' && state.gradeReturnTo !== 'approval';
  const isInspectOnly = !canEditScores;

  app.innerHTML = `
    <header class="exam-head">
      <div class="exam-head-title">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" class="exam-btn exam-btn-sm" id="exam-back-proctor">${icon('arrow-left')}${state.gradeReturnTo === 'approval' ? '返回考卷审批' : (state.gradeReturnTo === 'scores' ? '返回成绩汇总' : '返回阅卷中心')}</button>
          <span class="exam-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span class="exam-badge">${attempt.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
        </div>
        <h1>${isInspectOnly ? '核查答卷' : '整卷评卷'}：${esc(attempt.candidate.name)} (@${esc(attempt.candidate.username)})</h1>
        <p class="exam-muted">${esc(exam.title)} · 客观分 ${attempt.autoScore} + 主观分 ${attempt.manualScore} = <strong>${attempt.totalScore}</strong> / ${exam.totalPoints}</p>
      </div>
      <div class="exam-head-actions">
        <a class="exam-btn" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/files.zip" download>${icon('download')}下载全部代码与附件 (ZIP)</a>
        ${isInspectOnly ? `
          ${isTerminal && revKey !== 'approved' ? `<button type="button" class="exam-btn exam-btn-primary" id="exam-detail-approve">${icon('check')}审批通过</button>` : ''}
          ${isTerminal && revKey !== 'rejected' ? `<button type="button" class="exam-btn" id="exam-detail-reject">驳回考卷</button>` : ''}
          ${isTerminal && revKey === 'approved' ? `<button type="button" class="exam-btn exam-btn-blue" id="exam-detail-enter-grade">${icon('tasklist')}前往评卷模式 →</button>` : ''}
        ` : `<button type="button" class="exam-btn exam-btn-primary" id="exam-save-grade">保存阅卷结果</button>`}
      </div>
    </header>

    ${isInspectOnly ? `
      <div class="exam-handoff-banner ${revKey === 'approved' ? 'tone-green' : 'tone-amber'}">
        <span>${revKey === 'approved'
          ? '<strong>当前为考卷审批核查视图（只读）：</strong>该考卷已审批通过，如需评分请点击右上角「前往评卷模式」或返回「阅卷中心」下发任务。'
          : '<strong>先审批、后阅卷：</strong>当前考卷尚未审批通过，暂不开放评分输入。请核验违纪时间线与答题/附件情况后，点击右上角「审批通过」或「驳回考卷」。'}</span>
      </div>
    ` : ''}

    <div class="exam-panel" style="margin-bottom:18px">
      <div class="exam-panel-head"><strong>监考与审批时间线（共 ${events.length} 条）</strong><span class="exam-muted">违纪次数：${attempt.violationCount} ${attempt.terminatedReason ? `· ${esc(attempt.terminatedReason)}` : ''}</span></div>
      <div class="exam-panel-body">
        <div class="exam-timeline">
          ${events.map((ev) => `
            <div class="exam-timeline-row ${ev.eventType.startsWith('violation_') ? 'violation' : ''}">
              <span class="exam-muted" style="white-space:nowrap">${formatDateTime(ev.createdAt)}</span>
              <strong>${esc(EVENT_TYPE_LABELS[ev.eventType] || ev.eventType)}</strong>
              <span>${esc(ev.detail)}</span>
            </div>
          `).join('') || '<span class="exam-muted">暂无记录</span>'}
        </div>
      </div>
    </div>

    <form id="exam-grade-form" style="display:flex;flex-direction:column;gap:14px">
      ${allQs.map((q, idx) => {
        const rec = answers[q.id];
        const ans = rec?.answer || {};
        const qFiles = files.filter((f) => f.questionId === q.id);
        const ansPreview = renderAnswerPreviewHtml(q, ans, rec?.codeResult || null, qFiles);
        const manualVal = rec?.manualScore !== null && rec?.manualScore !== undefined ? rec.manualScore : '';
        return `
          <div class="exam-panel">
            <div class="exam-panel-head">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
                <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
                <strong>${idx + 1}. ${esc(q.title)}</strong>
              </div>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                ${rec?.graderName ? `<span class="exam-badge tone-blue">评分人：${esc(rec.graderName)}</span>` : ''}
                <span class="exam-badge tone-purple">满分 ${q.points} · 自动分 ${rec?.autoScore ?? 0}${manualVal !== '' ? ` · 人工分 ${manualVal}` : ''}</span>
              </div>
            </div>
            <div class="exam-panel-body">
              ${ansPreview}
              ${(q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
                <div class="exam-stage-box" style="font-size:12px">
                  ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
                  ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
                  ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
                  ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
                </div>
              ` : ''}
              ${canEditScores ? `
                <div class="exam-form-grid">
                  <div class="exam-field">
                    <label>人工打分（留空则沿用自动分 ${rec?.autoScore ?? 0}，范围 0–${q.points}）</label>
                    <input class="exam-input" type="number" step="0.5" min="0" max="${q.points}" data-score-q="${esc(q.id)}" value="${esc(manualVal)}" placeholder="留空沿用自动分">
                  </div>
                  <div class="exam-field" style="grid-column:span 2">
                    <label>单题评语（选填）</label>
                    <input class="exam-input" data-note-q="${esc(q.id)}" value="${esc(rec?.graderNote || '')}" placeholder="填写本题扣分原因或点评…">
                  </div>
                </div>
              ` : (rec?.graderNote ? `<div class="exam-muted" style="font-size:12px">评语：${esc(rec.graderNote)}</div>` : '')}
            </div>
          </div>
        `;
      }).join('')}

      ${canEditScores ? `
        <div class="exam-panel">
          <div class="exam-panel-head"><strong>整卷总评</strong></div>
          <div class="exam-panel-body">
            <textarea id="exam-grader-comment" class="exam-textarea" style="min-height:80px" placeholder="填写对考生的总体评价与建议…">${esc(attempt.graderComment || '')}</textarea>
            <div style="display:flex;justify-content:flex-end">
              <button type="button" class="exam-btn exam-btn-primary" id="exam-save-grade-bottom">保存阅卷结果并标记已阅卷</button>
            </div>
          </div>
        </div>
      ` : ''}
    </form>
  `;

  app.querySelector('#exam-back-proctor')?.addEventListener('click', () => (
    state.gradeReturnTo === 'approval'
      ? openApproval(exam.id)
      : (state.gradeReturnTo === 'scores' ? openScores(exam.id) : openGrading(exam.id))
  ));
  app.querySelector('#exam-detail-enter-grade')?.addEventListener('click', () => {
    state.gradeReturnTo = 'grading';
    renderGrade();
  });
  app.querySelector('#exam-detail-approve')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const actionSeq = state.navSeq;
    btn.disabled = true;
    try {
      await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/approve`, {
        method: 'POST',
        data: { decision: 'approved' },
      });
      if (actionSeq !== state.navSeq) return;
      toast(`已审批通过「${attempt.candidate.name}」的考卷`);
      await openGrade(exam.id, attempt.id, state.gradeReturnTo);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });
  app.querySelector('#exam-detail-reject')?.addEventListener('click', () => {
    const actionSeq = state.navSeq;
    openConfirmModal({
      title: `驳回考生「${attempt.candidate.name}」的考卷？`,
      messageHtml: `
        <p style="margin-bottom:8px">驳回后该考卷将无法阅卷或下发任务。</p>
        <div class="exam-field">
          <label>驳回原因（选填）</label>
          <input class="exam-input" id="exam-detail-reject-note" placeholder="填写驳回原因…">
        </div>
      `,
      confirmText: '确认驳回',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        const note = modalRoot.querySelector('#exam-detail-reject-note')?.value || '';
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/approve`, {
          method: 'POST',
          data: { decision: 'rejected', note },
        });
        if (actionSeq !== state.navSeq) return;
        toast(`已驳回「${attempt.candidate.name}」的考卷`);
        await openGrade(exam.id, attempt.id, state.gradeReturnTo);
      },
    });
  });

  const saveGrade = async () => {
    const saveSeq = state.navSeq;
    const scores = {};
    const notes = {};
    app.querySelectorAll('[data-score-q]').forEach((input) => {
      const val = input.value.trim();
      scores[input.dataset.scoreQ] = val === '' ? null : Number(val);
    });
    app.querySelectorAll('[data-note-q]').forEach((input) => {
      notes[input.dataset.noteQ] = input.value.trim();
    });
    const graderComment = app.querySelector('#exam-grader-comment')?.value || '';
    try {
      const updated = await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/grade`, {
        method: 'PUT',
        data: { scores, notes, graderComment, markGraded: true },
      });
      if (saveSeq !== state.navSeq) return;
      state.grade = updated;
      render();
      toast('阅卷成绩已保存！');
    } catch (err) {
      if (saveSeq !== state.navSeq) return;
      toast(err.message);
    }
  };
  app.querySelector('#exam-save-grade')?.addEventListener('click', saveGrade);
  app.querySelector('#exam-save-grade-bottom')?.addEventListener('click', saveGrade);
}

// ---------------------------------------------------------------------------
// View 7: Assigned Grader Workspace (#/grading-task/:assignmentId)
// ---------------------------------------------------------------------------
function renderGradingTask() {
  const data = state.gradingTask;
  if (!data) return openLobby();
  const { assignment, exam, attempts, questions, items } = data;
  const attemptMap = new Map(attempts.map((a) => [a.id, a]));
  const questionMap = new Map(questions.map((q) => [q.id, q]));
  const mMeta = GRADING_MODE_META[assignment.mode] || { label: assignment.modeLabel || assignment.mode, tone: 'muted' };
  const pct = assignment.totalCount > 0 ? Math.round((assignment.completedCount / assignment.totalCount) * 100) : 0;
  const isDone = assignment.status === 'completed';

  const renderItemCard = (it, groupMode) => {
    const att = attemptMap.get(it.attemptId);
    const q = questionMap.get(it.questionId);
    if (!att || !q) return '';
    const itemKey = `${it.attemptId}::${it.questionId}`;
    const draft = state.gradingDrafts[itemKey];
    const manualVal = draft?.score !== undefined
      ? draft.score
      : (it.manualScore !== null && it.manualScore !== undefined ? String(it.manualScore) : '');
    const noteVal = draft?.note !== undefined ? draft.note : (it.graderNote || '');
    const ansPreview = renderAnswerPreviewHtml(q, it.answer, it.codeResult, it.files);
    return `
      <div class="exam-panel exam-grader-item${it.gradedAt ? ' is-graded' : ''}" data-gt-item="${esc(itemKey)}">
        <div class="exam-panel-head">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            ${groupMode === 'question' ? `
              <strong>考生：${esc(att.candidate.name)}</strong>
              <span class="exam-muted">@${esc(att.candidate.username)}</span>
            ` : `
              <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
              <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
              <strong>${esc(q.title)}</strong>
            `}
            ${att.violationCount > 0 ? `<span class="exam-badge tone-red">违纪 ${att.violationCount} 次</span>` : ''}
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <span class="exam-badge tone-purple">满分 ${q.points}${it.autoScore ? ` · 自动分 ${it.autoScore}` : ''}</span>
            <span class="exam-badge ${it.gradedAt ? 'tone-green' : 'tone-amber'}">${it.gradedAt ? `${icon('check')}已评分` : '待评分'}</span>
          </div>
        </div>
        <div class="exam-panel-body">
          ${groupMode === 'attempt' && q.prompt ? `<div class="exam-q-prompt" style="font-size:13px">${esc(q.prompt)}</div>` : ''}
          ${groupMode === 'attempt' && q.assets?.length ? `
            <div class="exam-assets-list">
              <strong style="font-size:12px">题目参考素材：</strong>
              ${q.assets.map((a) => `<a class="exam-btn exam-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)}</a>`).join('')}
            </div>
          ` : ''}
          ${ansPreview}
          ${groupMode === 'attempt' && (q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
            <div class="exam-stage-box" style="font-size:12px">
              ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
              ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
              ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
              ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
            </div>
          ` : ''}
          <div class="exam-form-grid" style="align-items:end">
            <div class="exam-field">
              <label>得分（范围 0 – ${q.points}）</label>
              <div style="display:flex;gap:6px">
                <input class="exam-input" type="number" step="0.5" min="0" max="${q.points}" data-gt-score="${esc(itemKey)}" value="${esc(manualVal)}" placeholder="请输入 0–${q.points}">
                <button type="button" class="exam-btn exam-btn-sm" data-gt-quick="${esc(itemKey)}" data-quick-val="${q.points}">满分</button>
                <button type="button" class="exam-btn exam-btn-sm" data-gt-quick="${esc(itemKey)}" data-quick-val="0">0分</button>
              </div>
            </div>
            <div class="exam-field">
              <label>评语 / 扣分说明（选填）</label>
              <input class="exam-input" data-gt-note="${esc(itemKey)}" value="${esc(noteVal)}" placeholder="填写本题评语…">
            </div>
            <div class="exam-field" style="align-items:flex-end">
              <button type="button" class="exam-btn exam-btn-blue" data-gt-save-one="${esc(itemKey)}">保存此项</button>
            </div>
          </div>
        </div>
      </div>
    `;
  };

  let groupsHtml = '';
  if (state.gradingGroupBy === 'question') {
    groupsHtml = questions.map((q, qi) => {
      const qItems = items.filter((it) => it.questionId === q.id);
      const qDone = qItems.filter((it) => it.gradedAt).length;
      return `
        <section class="exam-grader-group">
          <div class="exam-grader-group-head">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
              <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
              <strong>题目 ${qi + 1}：${esc(q.title)}（满分 ${q.points} 分）</strong>
            </div>
            <span class="exam-badge ${qDone === qItems.length ? 'tone-green' : 'tone-amber'}">本题进度：${qDone} / ${qItems.length}</span>
          </div>
          ${q.prompt ? `<div class="exam-stage-box" style="font-size:13px"><strong>题干：</strong><div style="white-space:pre-wrap">${esc(q.prompt)}</div></div>` : ''}
          ${q.assets?.length ? `
            <div class="exam-assets-list">
              <strong style="font-size:12px">题目参考素材：</strong>
              ${q.assets.map((a) => `<a class="exam-btn exam-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)}</a>`).join('')}
            </div>
          ` : ''}
          ${(q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
            <div class="exam-stage-box" style="font-size:12px">
              ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
              ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
              ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
              ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
            </div>
          ` : ''}
          ${qItems.map((it) => renderItemCard(it, 'question')).join('')}
        </section>
      `;
    }).join('');
  } else {
    groupsHtml = attempts.map((att) => {
      const aItems = items.filter((it) => it.attemptId === att.id);
      const aDone = aItems.filter((it) => it.gradedAt).length;
      return `
        <section class="exam-grader-group">
          <div class="exam-grader-group-head">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <strong>考生：${esc(att.candidate.name)}</strong>
              <span class="exam-muted">@${esc(att.candidate.username)}</span>
              <span class="exam-badge">${aItems.length} 道待评题目</span>
            </div>
            <span class="exam-badge ${aDone === aItems.length ? 'tone-green' : 'tone-amber'}">本卷进度：${aDone} / ${aItems.length}</span>
          </div>
          ${aItems.map((it) => renderItemCard(it, 'attempt')).join('')}
        </section>
      `;
    }).join('');
  }

  app.innerHTML = `
    <header class="exam-head">
      <div class="exam-head-title">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" class="exam-btn exam-btn-sm" data-back-grading="${esc(assignment.canManage ? exam.id : '')}">${icon('arrow-left')}返回阅卷中心</button>
          <button type="button" class="exam-btn exam-btn-sm" data-back-lobby>考试发布</button>
          <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
          <span class="exam-badge tone-${isDone ? 'green' : 'amber'}">${isDone ? '已完成' : '待阅卷'}</span>
          ${assignment.taskNumber ? `<a class="exam-badge tone-blue" href="${esc(assignment.taskUrl)}">关联任务 #${assignment.taskNumber}</a>` : ''}
        </div>
        <h1>${esc(assignment.title)}</h1>
        <p class="exam-muted">考核：${esc(exam.title)} · 阅卷人：${esc(assignment.assigneeName)} · 派发人：${esc(assignment.assignedByName)} · 进度：<strong>${assignment.completedCount} / ${assignment.totalCount}</strong> (${pct}%)${assignment.dueDate ? ` · DDL：${esc(assignment.dueDate)} ${esc(assignment.dueTime || '')}` : ''}</p>
      </div>
      <div class="exam-head-actions">
        <button type="button" class="exam-pill" data-gt-group="question" aria-pressed="${String(state.gradingGroupBy === 'question')}">按题目逐份批改</button>
        <button type="button" class="exam-pill" data-gt-group="attempt" aria-pressed="${String(state.gradingGroupBy === 'attempt')}">按考生逐题批改</button>
        <button type="button" class="exam-btn exam-btn-primary" id="gt-save-all">保存全部已填评分</button>
      </div>
    </header>

    <div style="margin-bottom:14px">
      <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
    </div>

    ${isDone ? `
      <div class="exam-phase-banner tone-green">
        <span><strong>🎉 本阅卷任务全部 ${assignment.totalCount} 项评分已完成！</strong>关联任务${assignment.taskNumber ? ` #${assignment.taskNumber}` : ''} 已自动标记完成并通知组长（${esc(assignment.assignedByName)}）。如需微调分数仍可修改保存。</span>
      </div>
    ` : ''}

    ${assignment.note ? `
      <div class="exam-phase-banner tone-blue">
        <span><strong>组长备注：</strong>${esc(assignment.note)}</span>
      </div>
    ` : ''}

    ${groupsHtml || '<div class="exam-empty"><p>当前阅卷任务没有待评分项。</p></div>'}

    ${items.length ? `
      <div style="display:flex;justify-content:flex-end;margin-top:14px">
        <button type="button" class="exam-btn exam-btn-primary" id="gt-save-all-bottom">保存全部已填评分</button>
      </div>
    ` : ''}
  `;

  app.querySelector('[data-back-lobby]')?.addEventListener('click', () => openLobby());
  app.querySelector('[data-back-grading]')?.addEventListener('click', (e) => openGrading(e.currentTarget.dataset.backGrading || ''));
  app.querySelectorAll('[data-gt-group]').forEach((btn) => {
    btn.onclick = () => {
      state.gradingGroupBy = btn.dataset.gtGroup;
      render();
    };
  });

  const syncItemDraft = (key) => {
    const scoreEl = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`);
    const noteEl = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`);
    state.gradingDrafts[key] = {
      score: scoreEl ? scoreEl.value : '',
      note: noteEl ? noteEl.value : '',
    };
  };

  app.querySelectorAll('[data-gt-score]').forEach((input) => {
    input.addEventListener('input', () => syncItemDraft(input.dataset.gtScore));
  });
  app.querySelectorAll('[data-gt-note]').forEach((input) => {
    input.addEventListener('input', () => syncItemDraft(input.dataset.gtNote));
  });

  app.querySelectorAll('[data-gt-quick]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.gtQuick;
      const input = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`);
      if (input) {
        input.value = btn.dataset.quickVal;
        syncItemDraft(key);
      }
    };
  });

  const submitGradingItems = async (payloadItems) => {
    if (!payloadItems.length) return toast('请先输入分数后再保存。');
    const prevDone = state.gradingTask?.assignment?.status === 'completed';
    const nextData = await api(`/grading-tasks/${encodeURIComponent(assignment.id)}/grade`, {
      method: 'PUT',
      data: { items: payloadItems },
    });
    for (const saved of payloadItems) {
      delete state.gradingDrafts[`${saved.attemptId}::${saved.questionId}`];
    }
    state.gradingTask = nextData;
    render();
    if (!prevDone && nextData.assignment?.status === 'completed') {
      toast('全部评分已完成！关联任务已自动结单并通知组长。', 4800);
    } else {
      toast(`已保存 ${payloadItems.length} 项评分（进度 ${nextData.assignment.completedCount}/${nextData.assignment.totalCount}）`);
    }
  };

  app.querySelectorAll('[data-gt-save-one]').forEach((btn) => {
    btn.onclick = async () => {
      const key = btn.dataset.gtSaveOne;
      const [attemptId, questionId] = key.split('::');
      const scoreStr = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      const graderNote = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      if (scoreStr === '') return toast('请输入本题得分后再保存。');
      btn.disabled = true;
      try {
        await submitGradingItems([{ attemptId, questionId, manualScore: Number(scoreStr), graderNote }]);
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });

  const saveAll = async (e) => {
    const btn = e.currentTarget;
    const batch = [];
    for (const it of items) {
      const key = `${it.attemptId}::${it.questionId}`;
      const scoreStr = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      const graderNote = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      if (scoreStr !== '') {
        batch.push({ attemptId: it.attemptId, questionId: it.questionId, manualScore: Number(scoreStr), graderNote });
      }
    }
    if (!batch.length) return toast('请先至少填写一项得分。');
    if (btn) btn.disabled = true;
    try {
      await submitGradingItems(batch);
    } catch (err) {
      toast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  app.querySelector('#gt-save-all')?.addEventListener('click', saveAll);
  app.querySelector('#gt-save-all-bottom')?.addEventListener('click', saveAll);
}

// ---------------------------------------------------------------------------
// Main Render & Bootstrap
// ---------------------------------------------------------------------------
function render() {
  if (state.view !== 'room') {
    app.classList.remove('exam-main-wide');
  }
  if (state.view === 'lobby') renderLobby(false);
  else if (state.view === 'builder') renderBuilder(false);
  else if (state.view === 'approval') renderApproval(false);
  else if (state.view === 'grading') renderGrading(false);
  else if (state.view === 'scores') renderScores(false);
  else if (state.view === 'brief') renderBrief();
  else if (state.view === 'room') renderRoom();
  else if (state.view === 'grade') renderGrade();
  else if (state.view === 'gradingTask') renderGradingTask();
}

async function routeFromHash() {
  const hash = location.hash || '#/lobby';
  if (hash === '#/author') return openBuilder();
  const paperMatch = hash.match(/^#\/paper\/([a-f0-9-]+)$/);
  if (paperMatch) return openBuilder(paperMatch[1]);
  const manageMatch = hash.match(/^#\/manage\/([a-f0-9-]+)$/);
  if (manageMatch) return openBuilder(manageMatch[1], { legacyExamFallback: true });
  if (hash === '#/approval') return openApproval();
  const approvalMatch = hash.match(/^#\/approval\/([a-f0-9-]+)$/);
  if (approvalMatch) return openApproval(approvalMatch[1]);
  if (hash === '#/grading' || hash === '#/review') return openGrading();
  const gradingMatch = hash.match(/^#\/grading\/([a-f0-9-]+)$/);
  if (gradingMatch) return openGrading(gradingMatch[1]);
  if (hash === '#/scores') return openScores();
  const scoresMatch = hash.match(/^#\/scores\/([a-f0-9-]+)$/);
  if (scoresMatch) return openScores(scoresMatch[1]);
  const proctorMatch = hash.match(/^#\/proctor\/([a-f0-9-]+)$/);
  if (proctorMatch) return openApproval(proctorMatch[1]);
  const examMatch = hash.match(/^#\/exam\/([a-f0-9-]+)$/);
  if (examMatch) return openBrief(examMatch[1]);
  const attemptMatch = hash.match(/^#\/attempt\/([a-f0-9-]+)$/);
  if (attemptMatch) return openAttempt(attemptMatch[1]);
  const gradeMatch = hash.match(/^#\/grade\/([a-f0-9-]+)\/([a-f0-9-]+)$/);
  if (gradeMatch) return openGrade(gradeMatch[1], gradeMatch[2]);
  const gradingTaskMatch = hash.match(/^#\/grading-task\/([a-f0-9-]+)$/);
  if (gradingTaskMatch) return openGradingTask(gradingTaskMatch[1]);
  return openLobby();
}

async function bootstrap() {
  try {
    const sessRes = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!sessRes.ok) throw new Error(`会话服务暂时不可用（HTTP ${sessRes.status}），请稍后刷新重试`);
    const session = await sessRes.json();
    state.session = session;
    if (!session?.user) {
      location.replace('/login/?returnTo=' + encodeURIComponent(location.pathname + location.search + location.hash));
      return;
    }
    await routeFromHash();
  } catch (err) {
    app.innerHTML = `
      <div class="exam-empty">
        <p><strong>无法加载在线考试系统</strong></p>
        <p class="exam-muted">${esc(err?.message || '网络波动，请稍后重试')}</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-bootstrap-retry">重新加载</button>
      </div>
    `;
    app.querySelector('#exam-bootstrap-retry')?.addEventListener('click', () => {
      app.innerHTML = '<p class="exam-loading" role="status">正在重新加载在线考试系统…</p>';
      void bootstrap();
    });
  }
}

window.addEventListener('hashchange', () => {
  if (guardArmed) return;
  runSafeNav(() => routeFromHash());
});

void bootstrap();
