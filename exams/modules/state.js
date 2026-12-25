import { esc } from '../../ui/core/escape.js';
import { cloneData, createModalController } from '../../ui/core/modal.js';
import { shellIcon as icon } from '../../ui/navigation.js';

export { esc, cloneData, icon };

export const QUESTION_TYPE_LABELS = {
  single_choice: '单选题',
  multiple_choice: '多选题',
  true_false: '判断题',
  fill_blank: '填空题',
  short_answer: '简答题',
  code: '在线编程题',
  file_upload: '实机文件题',
};

export const ATTEMPT_STATUS_META = {
  written: { label: '笔试进行中（禁切屏）', tone: 'amber' },
  practical: { label: '实机进行中（可切屏）', tone: 'green' },
  submitted: { label: '已交卷', tone: 'blue' },
  terminated_violation: { label: '切屏强制交卷', tone: 'red' },
};

export const EXAM_STATUS_META = {
  draft: { label: '草稿', tone: 'amber' },
  published: { label: '已发布', tone: 'green' },
  archived: { label: '已归档', tone: 'muted' },
};

export const REVIEW_STATUS_META = {
  none: { label: '未交卷', tone: 'muted' },
  pending_approval: { label: '待组长审批', tone: 'amber' },
  approved: { label: '已审批', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
};

export const GRADING_MODE_META = {
  by_question: { label: '按题分配', tone: 'purple' },
  by_attempt: { label: '按卷分配', tone: 'blue' },
  mixed: { label: '混合指定', tone: 'green' },
};

export const PRIORITY_LABELS = {
  urgent: '紧急',
  high: '高优先级',
  medium: '普通',
  low: '低优先级',
};

export const VERDICT_META = {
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

export const EVENT_TYPE_LABELS = {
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

export const TEAM_NAME_TO_TRACK = {
  电控组: 'embedded',
  机械组: 'mechanical',
  算法组: 'algorithm',
  硬件组: 'hardware',
  宣运组: 'media',
};

export const DEFAULT_SCORE_TRACKS = [
  { id: 'all', label: '全部' },
  { id: 'embedded', label: '电控组' },
  { id: 'mechanical', label: '机械组' },
  { id: 'algorithm', label: '算法组' },
  { id: 'hardware', label: '硬件组' },
  { id: 'media', label: '宣运组' },
];

export const state = {
  session: null,
  view: 'lobby', // 'lobby' | 'brief' | 'room' | 'builder' | 'approval' | 'grading' | 'scores' | 'grade' | 'gradingTask'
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
  authorCenter: null, // { papers, teams, tracks, filePresets, permissions, selectedPaperId }
  builder: null, // { paper, questions }
  builderFormDirty: false,
  navSeq: 0,
  lastShellTab: 'publish', // 'publish' | 'author' | 'approval' | 'grading' | 'scores'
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

let clockOffsetMs = 0;
let toastTimer = null;
let toastHideTimer = null;
let modalController = null;
let modalSessionToken = 0;

let scaffoldTools = {
  parseScaffold: () => {
    throw new Error('Scaffold tools have not been registered.');
  },
  extractDisplayAndRanges: () => {
    throw new Error('Scaffold tools have not been registered.');
  },
  isScaffoldCodeAnswered: () => {
    throw new Error('Scaffold tools have not been registered.');
  },
};

export function setScaffoldTools(tools) {
  if (!tools || typeof tools !== 'object') return;
  scaffoldTools = {
    parseScaffold: tools.parseScaffold || scaffoldTools.parseScaffold,
    extractDisplayAndRanges: tools.extractDisplayAndRanges || scaffoldTools.extractDisplayAndRanges,
    isScaffoldCodeAnswered: tools.isScaffoldCodeAnswered || scaffoldTools.isScaffoldCodeAnswered,
  };
}

export function getScaffoldTools() {
  return scaffoldTools;
}

export const nav = {
  render: () => {},
  openLobby: async () => {},
  openBrief: async () => {},
  startAndEnterExam: async () => {},
  openAttempt: async () => {},
  openBuilder: async () => {},
  openApproval: async () => {},
  openGrading: async () => {},
  openScores: async () => {},
  openGrade: async () => {},
  openGradingTask: async () => {},
  showPublishFromPaperModal: async () => {},
  showEditExamEntryWindowModal: () => {},
};

export function registerNavHandlers(handlers) {
  if (handlers && typeof handlers === 'object') {
    Object.assign(nav, handlers);
  }
}

export function getAppEl() {
  return typeof document !== 'undefined' ? document.querySelector('#exam-app') : null;
}

export function getModalRootEl() {
  return typeof document !== 'undefined' ? document.querySelector('#exam-modal-root') : null;
}

export function getToastEl() {
  return typeof document !== 'undefined' ? document.querySelector('#exam-toast') : null;
}

export function getClockOffsetMs() {
  return clockOffsetMs;
}

export function setClockOffsetMs(offsetMs) {
  clockOffsetMs = Number.isFinite(offsetMs) ? offsetMs : 0;
}

export function syncClockOffset(serverNowIso) {
  if (!serverNowIso) return;
  const parsed = Date.parse(serverNowIso);
  if (Number.isFinite(parsed)) {
    clockOffsetMs = parsed - Date.now();
  }
}

export function currentServerNowMs() {
  return Date.now() + clockOffsetMs;
}

export function toast(message, durationMs = 3400) {
  const toastEl = getToastEl();
  if (!toastEl) return;
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => toastEl.classList.add('is-visible'));
  } else {
    toastEl.classList.add('is-visible');
  }
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('is-visible');
    toastHideTimer = setTimeout(() => {
      if (!toastEl.classList.contains('is-visible')) toastEl.hidden = true;
    }, 200);
  }, durationMs);
}

export function getModalController() {
  if (!modalController) {
    modalController = createModalController({
      overlaySelector: '#exam-modal-root',
      openClass: 'is-open',
      guardMs: 260,
      closeDelayMs: 180,
      boxClass: 'exam-modal-box',
      headClass: 'exam-modal-head',
      bodyClass: 'exam-modal-body',
      footClass: 'exam-modal-foot',
      closeBtnClass: 'exam-btn exam-btn-sm',
      closeLabel: '关闭',
    });
  }
  return modalController;
}

export function getModalSessionToken() {
  return modalSessionToken;
}

export function isModalOpen() {
  const ctrl = getModalController();
  if (ctrl.isOpen()) return true;
  const root = getModalRootEl();
  return Boolean(root && !root.hidden);
}

export function closeModal() {
  modalSessionToken += 1;
  return getModalController().close();
}

export function openModal({
  title,
  bodyHtml,
  footerHtml,
  onMount,
  onClose,
  allowBackdropClose = false,
  wide = false,
}) {
  modalSessionToken += 1;
  const ctrl = getModalController();
  return ctrl.open({
    title,
    bodyHtml,
    footerHtml,
    onMount,
    allowBackdropClose,
    allowEscapeClose: allowBackdropClose,
    wide,
    onClose(info) {
      modalSessionToken += 1;
      onClose?.(info);
    },
  });
}

export function openConfirmModal({
  title,
  messageHtml,
  confirmText = '确认',
  confirmClass = 'exam-btn-primary',
  onConfirm,
}) {
  modalSessionToken += 1;
  const ctrl = getModalController();
  return ctrl.confirm({
    title,
    messageHtml,
    confirmText,
    cancelText: '取消',
    cancelClass: 'exam-btn',
    confirmClass: `exam-btn ${confirmClass}`,
    onConfirm,
    onError(err) {
      toast(err?.message || '操作失败');
    },
  });
}

export async function api(path, { method = 'GET', data, keepalive = false } = {}) {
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
    second: '2-digit',
    hour12: false,
  });
}

export function formatMinuteDateTime(iso) {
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

export function formatEntryWindowRange(startIso, endIso) {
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

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatDurationClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function defaultDueDateYmd(daysAhead = 3) {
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
