import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { db, ensureColumn, getAccountAccess, listAccountAccess, now } from './store.mjs';
import { authenticate, body, contentDisposition, fail, json, requireOrigin } from './auth.mjs';
import { authProvider, examFilesRoot } from './config.mjs';
import {
  ensureOrgDutiesInitialized,
  getOrgUserGroupNames,
  getOrgUserTeamIds,
  isFullSiteAdmin,
  leadsOrgTeam,
  sortTeamRows,
  userLedOrgTeamIds,
} from './org-duties.mjs';
import { createNotification } from './notifications.mjs';
import {
  cancelExamGradingTaskInsideTx,
  createExamGradingTaskInsideTx,
  syncExamGradingTaskInsideTx,
} from './tasks.mjs';
import { compileCode, getPublicRunnerCapabilities, judgeCode, normalizeLanguage, runCode } from './exam-runner.mjs';
import { isScaffoldCodeAnswered, parseScaffold, validateAgainstScaffold } from './exam-scaffold.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveExamAutoApprover,
} from './auto-approval.mjs';

ensureOrgDutiesInitialized();

export const MAX_EXAM_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_ATTEMPT_TOTAL_FILE_BYTES = 300 * 1024 * 1024;
export const MAX_ATTEMPT_FILE_COUNT = 30;
export const MAX_QUESTION_ASSET_BYTES = 50 * 1024 * 1024;
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;

export const TRACK_PRESETS = [
  { id: 'all', label: '全部', description: '面向全队或跨组综合考核' },
  { id: 'embedded', label: '电控组', description: 'C 语言在线编译运行、嵌入式笔试与源码/工程实机提交' },
  { id: 'mechanical', label: '机械组', description: '机械基础笔试 + SolidWorks / STEP / 工程图实机交付' },
  { id: 'algorithm', label: '算法组', description: '算法笔试 + C / Python 在线编程与代码/报告提交' },
  { id: 'hardware', label: '硬件组', description: '模电数电笔试 + 嘉立创 EDA / 原理图 / PCB / Gerber 提交' },
  { id: 'media', label: '宣运组', description: '基础笔试 + 设计稿/文档/媒体成品提交' },
];

export const FILE_PRESETS = {
  mechanical: {
    label: '机械 SolidWorks / CAD 预设',
    extensions: ['.sldprt', '.sldasm', '.slddrw', '.step', '.stp', '.iges', '.igs', '.stl', '.dwg', '.dxf', '.pdf', '.png', '.jpg', '.jpeg', '.zip', '.7z'],
  },
  embedded: {
    label: '电控 C / Python / STM32 预设',
    extensions: ['.c', '.h', '.cpp', '.hpp', '.py', '.ioc', '.uvprojx', '.uvoptx', '.hex', '.bin', '.txt', '.md', '.pdf', '.zip', '.7z'],
  },
  algorithm: {
    label: '算法 Python / C / 报告预设',
    extensions: ['.py', '.c', '.h', '.cpp', '.hpp', '.ipynb', '.txt', '.md', '.csv', '.json', '.pdf', '.png', '.jpg', '.jpeg', '.zip', '.7z', '.gz', '.tar'],
  },
  hardware: {
    label: '硬件 嘉立创 EDA / PCB 预设',
    extensions: ['.epro', '.eprj', '.json', '.schdoc', '.pcbdoc', '.sch', '.pcb', '.gbr', '.drl', '.csv', '.xlsx', '.pdf', '.png', '.jpg', '.jpeg', '.zip', '.7z'],
  },
  media: {
    label: '宣运 / 通用文档媒体预设',
    extensions: ['.pdf', '.docx', '.pptx', '.xlsx', '.md', '.txt', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.psd', '.ai', '.mp4', '.zip', '.7z'],
  },
};
FILE_PRESETS.all = {
  label: '全队常用工程文件预设',
  extensions: [...new Set(Object.values(FILE_PRESETS).flatMap((p) => p.extensions))],
};

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.vbs', '.vbe', '.ps1', '.dll', '.sys',
]);

const QUESTION_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'code',
  'file_upload',
]);

const VIOLATION_REASON_LABELS = {
  tab_hidden: '切换浏览器标签页或最小化窗口',
  window_blur: '切换应用程序或窗口失去焦点',
  fullscreen_exit: '退出考试全屏模式',
  page_leave: '关闭或刷新笔试页面',
  other: '检测到离开笔试考场行为',
};

db.exec(`
  CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    team_id TEXT NOT NULL DEFAULT '',
    track TEXT NOT NULL DEFAULT 'all',
    scope TEXT NOT NULL DEFAULT 'all' CHECK(scope IN ('all','team_only')),
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','archived')),
    written_duration_min INTEGER NOT NULL DEFAULT 60,
    has_practical INTEGER NOT NULL DEFAULT 1 CHECK(has_practical IN (0,1)),
    practical_duration_min INTEGER NOT NULL DEFAULT 90,
    max_violations INTEGER NOT NULL DEFAULT 1,
    grace_ms INTEGER NOT NULL DEFAULT 0,
    show_score_after_submit INTEGER NOT NULL DEFAULT 1 CHECK(show_score_after_submit IN (0,1)),
    show_answer_after_grade INTEGER NOT NULL DEFAULT 0 CHECK(show_answer_after_grade IN (0,1)),
    allowed_languages_json TEXT NOT NULL DEFAULT '["c","python"]',
    entry_start_at TEXT,
    entry_end_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exams_status_updated ON exams(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS exams_track ON exams(track, status);

  CREATE TABLE IF NOT EXISTS exam_questions (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    section TEXT NOT NULL CHECK(section IN ('written','practical')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL CHECK(type IN ('single_choice','multiple_choice','true_false','fill_blank','short_answer','code','file_upload')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    points REAL NOT NULL DEFAULT 10,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_questions_order ON exam_questions(exam_id, section, sort_order, created_at);

  CREATE TABLE IF NOT EXISTS exam_question_assets (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES exam_questions(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    uploaded_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_question_assets_q ON exam_question_assets(question_id, created_at);

  CREATE TABLE IF NOT EXISTS exam_attempts (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
    status TEXT NOT NULL CHECK(status IN ('written','practical','submitted','terminated_violation')),
    started_at TEXT NOT NULL,
    written_deadline_at TEXT,
    written_submitted_at TEXT,
    written_frozen INTEGER NOT NULL DEFAULT 0 CHECK(written_frozen IN (0,1)),
    practical_started_at TEXT,
    practical_deadline_at TEXT,
    submitted_at TEXT,
    terminated_reason TEXT NOT NULL DEFAULT '',
    violation_count INTEGER NOT NULL DEFAULT 0,
    last_heartbeat_at TEXT NOT NULL,
    auto_score REAL NOT NULL DEFAULT 0,
    manual_score REAL NOT NULL DEFAULT 0,
    total_score REAL NOT NULL DEFAULT 0,
    grading_status TEXT NOT NULL DEFAULT 'pending' CHECK(grading_status IN ('pending','graded')),
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    graded_at TEXT,
    grader_comment TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS exam_attempts_active_uid
    ON exam_attempts(exam_id, user_id)
    WHERE is_active = 1;
  CREATE INDEX IF NOT EXISTS exam_attempts_exam_status ON exam_attempts(exam_id, is_active, updated_at DESC);
  CREATE INDEX IF NOT EXISTS exam_attempts_user ON exam_attempts(user_id, is_active);

  CREATE TABLE IF NOT EXISTS exam_answers (
    attempt_id TEXT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES exam_questions(id) ON DELETE CASCADE,
    section TEXT NOT NULL CHECK(section IN ('written','practical')),
    answer_json TEXT NOT NULL DEFAULT '{}',
    code_result_json TEXT,
    auto_score REAL NOT NULL DEFAULT 0,
    manual_score REAL,
    grader_note TEXT NOT NULL DEFAULT '',
    frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen IN (0,1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY(attempt_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS exam_answers_attempt ON exam_answers(attempt_id, section);

  CREATE TABLE IF NOT EXISTS exam_submission_files (
    id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES exam_questions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    original_name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_submission_files_attempt ON exam_submission_files(attempt_id, question_id, created_at);

  CREATE TABLE IF NOT EXISTS exam_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id TEXT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    phase TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_events_attempt ON exam_events(attempt_id, id ASC);

  CREATE TABLE IF NOT EXISTS exam_grading_assignments (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assigned_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('by_question','by_attempt','mixed')),
    title TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'medium',
    due_date TEXT NOT NULL DEFAULT '',
    due_time TEXT NOT NULL DEFAULT '23:59',
    task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    task_number INTEGER,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed','cancelled')),
    created_at TEXT NOT NULL,
    completed_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_grading_assign_exam ON exam_grading_assignments(exam_id, status, created_at DESC);
  CREATE INDEX IF NOT EXISTS exam_grading_assign_user ON exam_grading_assignments(assignee_id, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS exam_grading_assignment_items (
    assignment_id TEXT NOT NULL REFERENCES exam_grading_assignments(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES exam_questions(id) ON DELETE CASCADE,
    graded_at TEXT,
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY(assignment_id, attempt_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS exam_grading_items_attempt ON exam_grading_assignment_items(attempt_id, question_id);

  CREATE TABLE IF NOT EXISTS exam_papers (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    team_id TEXT NOT NULL DEFAULT '',
    track TEXT NOT NULL DEFAULT 'all',
    scope TEXT NOT NULL DEFAULT 'all' CHECK(scope IN ('all','team_only')),
    written_duration_min INTEGER NOT NULL DEFAULT 60,
    has_practical INTEGER NOT NULL DEFAULT 1 CHECK(has_practical IN (0,1)),
    practical_duration_min INTEGER NOT NULL DEFAULT 90,
    max_violations INTEGER NOT NULL DEFAULT 1,
    grace_ms INTEGER NOT NULL DEFAULT 0,
    show_score_after_submit INTEGER NOT NULL DEFAULT 1 CHECK(show_score_after_submit IN (0,1)),
    show_answer_after_grade INTEGER NOT NULL DEFAULT 0 CHECK(show_answer_after_grade IN (0,1)),
    allowed_languages_json TEXT NOT NULL DEFAULT '["c","python"]',
    entry_start_at TEXT,
    entry_end_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_papers_updated ON exam_papers(updated_at DESC);
  CREATE INDEX IF NOT EXISTS exam_papers_track ON exam_papers(track);

  CREATE TABLE IF NOT EXISTS exam_paper_questions (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL REFERENCES exam_papers(id) ON DELETE CASCADE,
    section TEXT NOT NULL CHECK(section IN ('written','practical')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL CHECK(type IN ('single_choice','multiple_choice','true_false','fill_blank','short_answer','code','file_upload')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    points REAL NOT NULL DEFAULT 10,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_paper_questions_order ON exam_paper_questions(paper_id, section, sort_order, created_at);

  CREATE TABLE IF NOT EXISTS exam_paper_assets (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL REFERENCES exam_papers(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES exam_paper_questions(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    uploaded_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_paper_assets_q ON exam_paper_assets(question_id, created_at);
`);

ensureColumn('exams', 'paper_id', "TEXT NOT NULL DEFAULT ''");
ensureColumn('exams', 'entry_start_at', 'TEXT');
ensureColumn('exams', 'entry_end_at', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS exams_paper ON exams(paper_id)');
ensureColumn('exam_attempts', 'review_status', "TEXT NOT NULL DEFAULT 'none' CHECK(review_status IN ('none','pending_approval','approved','rejected'))");
ensureColumn('exam_attempts', 'review_approved_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
ensureColumn('exam_attempts', 'review_approved_at', 'TEXT');
ensureColumn('exam_attempts', 'review_note', "TEXT NOT NULL DEFAULT ''");
ensureColumn('exam_answers', 'graded_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
ensureColumn('exam_answers', 'graded_at', 'TEXT');
db.exec(`
  UPDATE exam_attempts
  SET review_status = 'pending_approval'
  WHERE status IN ('submitted', 'terminated_violation') AND review_status = 'none' AND is_active = 1
`);

function runTx(work) {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch {} }
    throw error;
  }
}

function parseJson(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function roundScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function addMinutesIso(baseIso, minutes) {
  const baseMs = Date.parse(baseIso) || Date.now();
  return new Date(baseMs + Math.max(1, Number(minutes) || 1) * 60_000).toISOString();
}

function isGitpolarAndroidRequest(req) {
  const ua = String(req?.headers?.['user-agent'] || '');
  return /GitpolarAndroid\//i.test(ua);
}

function capDeadlineIso(stageDeadlineIso, hardDeadlineIso) {
  if (!stageDeadlineIso) return hardDeadlineIso || null;
  if (!hardDeadlineIso) return stageDeadlineIso;
  const stageMs = Date.parse(stageDeadlineIso);
  const hardMs = Date.parse(hardDeadlineIso);
  if (!Number.isFinite(stageMs)) return hardDeadlineIso;
  if (!Number.isFinite(hardMs)) return stageDeadlineIso;
  return hardMs < stageMs ? new Date(hardMs).toISOString() : stageDeadlineIso;
}

function computeExamEntryState(examRow, nowMs = Date.now()) {
  const startIso = examRow?.entry_start_at || null;
  const endIso = examRow?.entry_end_at || null;
  if (!startIso || !endIso) return 'unlimited';
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'unlimited';
  if (nowMs < startMs) return 'upcoming';
  if (nowMs >= endMs) return 'closed';
  return 'open';
}

function normalizeExamEntryWindow(input = {}, existing = null) {
  if (
    input.unlimitedEntryTime === true
    || (input.entryStartAt === null && input.entryEndAt === null)
    || (input.entryStartAt === '' && input.entryEndAt === '')
  ) {
    return { entryStartAt: null, entryEndAt: null };
  }
  const hasStartKey = input.entryStartAt !== undefined;
  const hasEndKey = input.entryEndAt !== undefined;
  if (hasStartKey || hasEndKey || input.unlimitedEntryTime === false) {
    const rawStart = hasStartKey ? input.entryStartAt : existing?.entry_start_at;
    const rawEnd = hasEndKey ? input.entryEndAt : existing?.entry_end_at;
    if (!rawStart || !rawEnd) {
      fail(400, '请同时选择准入开始时间与准入结束时间，或勾选「不限准入时间」。');
    }
    const startMs = Date.parse(String(rawStart).trim());
    const endMs = Date.parse(String(rawEnd).trim());
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      fail(400, '准入时间格式无效，请重新选择具体日期与时间。');
    }
    if (endMs <= startMs) {
      fail(400, '准入结束时间必须晚于准入开始时间。');
    }
    if (endMs - startMs < 60_000) {
      fail(400, '准入时间段至少需要 1 分钟。');
    }
    if (endMs - startMs > 366 * 24 * 60 * 60_000) {
      fail(400, '准入时间段跨度不能超过 366 天。');
    }
    return {
      entryStartAt: new Date(startMs).toISOString(),
      entryEndAt: new Date(endMs).toISOString(),
    };
  }
  const existingStart = existing?.entry_start_at || null;
  const existingEnd = existing?.entry_end_at || null;
  return (existingStart && existingEnd)
    ? { entryStartAt: existingStart, entryEndAt: existingEnd }
    : { entryStartAt: null, entryEndAt: null };
}

function displayNameOf(userId) {
  const acc = getAccountAccess(userId)?.user;
  if (!acc) return `用户#${userId}`;
  return (acc.name || acc.username || `用户#${userId}`).trim();
}

function userSummaryMap(userIds) {
  const ids = [...new Set(userIds.filter((id) => Number.isFinite(Number(id))))];
  const out = new Map();
  for (const id of ids) {
    const acc = getAccountAccess(id)?.user;
    if (acc) {
      out.set(id, {
        id: acc.id,
        username: acc.username,
        name: (acc.name || acc.username).trim(),
      });
    }
  }
  return out;
}

function listCanonicalTeams() {
  const rows = db.prepare("SELECT id, name FROM pc_teams WHERE id <> '' AND name <> ''").all();
  return sortTeamRows(rows);
}

function trackLabelFor(track, teamId) {
  if (teamId) {
    const row = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId);
    if (row?.name) return row.name;
  }
  const preset = TRACK_PRESETS.find((t) => t.id === track);
  return preset ? preset.label : '全部';
}

function defaultTeamForTrack(track) {
  const map = {
    mechanical: '机械组',
    embedded: '电控组',
    algorithm: '算法组',
    hardware: '硬件组',
    media: '宣运组',
  };
  const name = map[track];
  if (!name) return '';
  const row = db.prepare('SELECT id FROM pc_teams WHERE name=?').get(name);
  return row?.id || '';
}

function canManageAllExams(user) {
  return Boolean(user && !user.personalOnly && isFullSiteAdmin(user));
}

function canCreateExam(user) {
  if (!user || user.personalOnly) return false;
  if (canManageAllExams(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

function canManageExam(user, exam) {
  if (!user || user.personalOnly || !exam) return false;
  if (canManageAllExams(user)) return true;
  // Authorize strictly by current leadership duty so former leaders lose management rights.
  // Unbound exams (no team_id and track 'all') are strictly full-site-admin only.
  const boundTeamId = exam.team_id || defaultTeamForTrack(exam.track);
  if (!boundTeamId) return false;
  return leadsOrgTeam(user.id, boundTeamId);
}

function hasNonCancelledGradingAssignment(userId, examId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM exam_grading_assignments
    WHERE assignee_id = ? AND exam_id = ? AND status <> 'cancelled'
    LIMIT 1
  `).get(userId, examId));
}

function canTakeExam(user, exam) {
  if (!user || !exam) return false;
  if (canManageExam(user, exam)) return true;
  if (exam.status !== 'published') return false;
  if (hasNonCancelledGradingAssignment(user.id, exam.id)) return false;
  if (exam.scope === 'all') return true;
  if (!exam.team_id) return false;
  const userTeams = getOrgUserTeamIds(user.id);
  return userTeams.includes(exam.team_id);
}

function requireExamUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录 gitpolar 后再进入在线考试系统。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

async function readFlexibleJson(req, max = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) fail(413, '请求内容过大。');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    fail(400, '请求内容不是有效的 JSON。');
  }
}

// ---------------------------------------------------------------------------
// File upload streaming & sanitization
// ---------------------------------------------------------------------------
function sanitizeFileName(name) {
  const base = String(name || 'file')
    .replace(/[\r\n\0/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = base || 'file';
  return safe.length > 180 ? safe.slice(0, 180) : safe;
}

function normalizeExtensionList(raw, fallbackPreset = 'all') {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(/[\s,，;；]+/);
  } else {
    list = FILE_PRESETS[fallbackPreset]?.extensions || FILE_PRESETS.all.extensions;
  }
  const normalized = [];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase().replace(/^\*/, '');
    if (!clean) continue;
    const withDot = clean.startsWith('.') ? clean : `.${clean}`;
    if (!/^\.[a-z0-9][a-z0-9._-]{0,20}$/.test(withDot)) continue;
    if (BLOCKED_EXTENSIONS.has(withDot)) continue;
    if (!normalized.includes(withDot)) normalized.push(withDot);
  }
  return normalized.length ? normalized : FILE_PRESETS.all.extensions;
}

function extractFileExt(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  return extname(lower);
}

function isAllowedUploadExt(filename, allowedExtensions) {
  const lower = String(filename || '').toLowerCase();
  const singleExt = extname(lower);
  if (BLOCKED_EXTENSIONS.has(singleExt)) return false;
  if (!allowedExtensions || !allowedExtensions.length) return true;
  return allowedExtensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

function extractMultipartBoundary(contentType) {
  if (!/^multipart\/form-data\s*;/i.test(contentType || '')) {
    fail(415, '请使用文件表单上传文件。');
  }
  const m = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
    fail(400, '上传表单缺少有效的分隔边界。');
  }
  return boundary;
}

function parseContentDisposition(headerBlock) {
  const lines = headerBlock.split(/\r\n/);
  const cdLine = lines.find((l) => /^content-disposition\s*:/i.test(l));
  const ctLine = lines.find((l) => /^content-type\s*:/i.test(l));
  const contentType = ctLine ? ctLine.replace(/^content-type\s*:\s*/i, '').trim() : 'application/octet-stream';
  if (!cdLine) return { name: '', filename: null, contentType };
  const nameMatch = /;\s*name="([^"]*)"/i.exec(cdLine) || /;\s*name=([^;\s]+)/i.exec(cdLine);
  const name = nameMatch ? nameMatch[1] : '';
  let filename = null;
  const starMatch = /;\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(cdLine);
  if (starMatch) {
    try {
      filename = decodeURIComponent(starMatch[1].trim());
    } catch {
      filename = starMatch[1].trim();
    }
  } else {
    const fileMatch = /;\s*filename="((?:\\.|[^"\\])*)"/i.exec(cdLine) || /;\s*filename=([^;\s]+)/i.exec(cdLine);
    if (fileMatch) {
      filename = fileMatch[1].replace(/\\(.)/g, '$1').replace(/%22/gi, '"');
    }
  }
  return { name, filename, contentType };
}

async function writeAllToHandle(handle, slice) {
  let offset = 0;
  while (offset < slice.length) {
    const { bytesWritten } = await handle.write(slice, offset, slice.length - offset);
    offset += bytesWritten;
  }
}

async function parseMultipartUploadToFile(req, tmpPath, { maxFileBytes = MAX_EXAM_FILE_BYTES, allowedFields = new Set(['questionId']) } = {}) {
  const boundary = extractMultipartBoundary(req.headers['content-type'] || '');
  const maxRequestBytes = maxFileBytes + 256 * 1024;
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxRequestBytes) {
    fail(413, `上传文件过大（单文件上限 ${Math.round(maxFileBytes / 1024 / 1024)} MiB）。`);
  }
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    fail(429, '当前上传请求较多，请稍后重试。');
  }

  activeUploads++;
  const dashBoundary = Buffer.from('--' + boundary);
  const crlfDashBoundary = Buffer.from('\r\n--' + boundary);
  const keepTail = crlfDashBoundary.length - 1;
  const headerSep = Buffer.from('\r\n\r\n');
  const MAX_HEADER_BYTES = 16 * 1024;
  const MAX_FIELD_BYTES = 64 * 1024;

  let state = 'preamble';
  let buf = Buffer.alloc(0);
  let totalRead = 0;
  let partCount = 0;
  let currentFieldName = '';
  let fieldChunks = [];
  let fieldBytes = 0;
  const fields = {};

  let fileHandle = null;
  let hasFile = false;
  let fileName = '';
  let fileMime = 'application/octet-stream';
  let fileSize = 0;
  const sha = createHash('sha256');

  const appendFileSlice = async (slice) => {
    if (!slice.length) return;
    fileSize += slice.length;
    if (fileSize > maxFileBytes) {
      fail(413, `文件大小不能超过 ${Math.round(maxFileBytes / 1024 / 1024)} MiB。`);
    }
    sha.update(slice);
    await writeAllToHandle(fileHandle, slice);
  };

  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      totalRead += chunk.length;
      if (totalRead > maxRequestBytes) {
        req.resume();
        fail(413, `上传文件过大（单文件上限 ${Math.round(maxFileBytes / 1024 / 1024)} MiB）。`);
      }
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      let progress = true;
      while (progress && state !== 'done') {
        progress = false;
        if (state === 'preamble') {
          const idx = buf.indexOf(dashBoundary);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单格式不完整。');
            break;
          }
          buf = buf.subarray(idx + dashBoundary.length);
          state = 'after-boundary';
          progress = true;
        } else if (state === 'after-boundary') {
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            state = 'done';
            buf = Buffer.alloc(0);
            break;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
            state = 'headers';
            progress = true;
          } else {
            fail(400, '上传表单边界格式无效。');
          }
        } else if (state === 'headers') {
          const sepIdx = buf.indexOf(headerSep);
          if (sepIdx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单头信息过长。');
            break;
          }
          const headerText = buf.subarray(0, sepIdx).toString('utf8');
          buf = buf.subarray(sepIdx + 4);
          partCount++;
          if (partCount > 16) fail(400, '上传表单字段过多。');
          const { name, filename, contentType } = parseContentDisposition(headerText);
          if (filename !== null && name === 'file') {
            if (hasFile) fail(400, '每次请求仅支持上传一个文件。');
            hasFile = true;
            fileName = sanitizeFileName(filename);
            fileMime = contentType || 'application/octet-stream';
            fileHandle = await open(tmpPath, 'w', 0o640);
            state = 'file-body';
          } else if (allowedFields.has(name)) {
            currentFieldName = name;
            fieldChunks = [];
            fieldBytes = 0;
            state = 'field-body';
          } else {
            currentFieldName = '';
            fieldChunks = [];
            fieldBytes = 0;
            state = 'field-body';
          }
          progress = true;
        } else if (state === 'file-body') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            await appendFileSlice(buf.subarray(0, idx));
            await fileHandle.close();
            fileHandle = null;
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeLen = buf.length - keepTail;
            await appendFileSlice(buf.subarray(0, safeLen));
            buf = buf.subarray(safeLen);
          }
        } else if (state === 'field-body') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            const slice = buf.subarray(0, idx);
            if (currentFieldName) {
              fieldBytes += slice.length;
              if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
              fieldChunks.push(Buffer.from(slice));
              fields[currentFieldName] = Buffer.concat(fieldChunks).toString('utf8');
            }
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeLen = buf.length - keepTail;
            if (currentFieldName) {
              fieldBytes += safeLen;
              if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
              fieldChunks.push(Buffer.from(buf.subarray(0, safeLen)));
            }
            buf = buf.subarray(safeLen);
          }
        }
      }
    }
    if (state !== 'done' || !hasFile) {
      fail(400, '请选择要上传的文件。');
    }
    if (fileSize <= 0) {
      fail(400, '不能上传空文件。');
    }
    return {
      fields,
      fileName,
      mimeType: fileMime,
      sizeBytes: fileSize,
      sha256: sha.digest('hex'),
    };
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    activeUploads = Math.max(0, activeUploads - 1);
  }
}

async function streamStoredFile(req, res, fullPath, originalName) {
  let handle;
  try {
    handle = await open(fullPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '文件已不存在。');
    throw error;
  }
  try {
    const info = await handle.stat();
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition('attachment', originalName, 'attachment'),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Question normalization, sanitization & auto-grading
// ---------------------------------------------------------------------------
function normalizeQuestionConfig(type, rawConfig = {}, fallbackTrack = 'all') {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (type === 'single_choice') {
    const rawOpts = Array.isArray(cfg.options) ? cfg.options : [];
    const options = rawOpts.map((opt, idx) => {
      if (typeof opt === 'string') {
        return { id: String.fromCharCode(65 + idx), text: opt.trim() };
      }
      const id = String(opt?.id || String.fromCharCode(65 + idx)).trim().toUpperCase();
      return { id: id || String.fromCharCode(65 + idx), text: String(opt?.text ?? '').trim() };
    }).filter((o) => o.text || rawOpts.length <= 2);
    const finalOptions = options.length >= 2 ? options : [
      { id: 'A', text: '选项 A' },
      { id: 'B', text: '选项 B' },
    ];
    const correctAnswer = String(cfg.correctAnswer ?? cfg.answer ?? finalOptions[0].id).trim().toUpperCase();
    return {
      options: finalOptions,
      correctAnswer,
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'multiple_choice') {
    const rawOpts = Array.isArray(cfg.options) ? cfg.options : [];
    const options = rawOpts.map((opt, idx) => {
      if (typeof opt === 'string') {
        return { id: String.fromCharCode(65 + idx), text: opt.trim() };
      }
      const id = String(opt?.id || String.fromCharCode(65 + idx)).trim().toUpperCase();
      return { id: id || String.fromCharCode(65 + idx), text: String(opt?.text ?? '').trim() };
    }).filter((o) => o.text || rawOpts.length <= 2);
    const finalOptions = options.length >= 2 ? options : [
      { id: 'A', text: '选项 A' },
      { id: 'B', text: '选项 B' },
    ];
    const rawCorrect = Array.isArray(cfg.correctAnswers)
      ? cfg.correctAnswers
      : (Array.isArray(cfg.answers) ? cfg.answers : String(cfg.correctAnswer || '').split(/[\s,，]+/));
    const correctAnswers = [...new Set(rawCorrect.map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    return {
      options: finalOptions,
      correctAnswers,
      partialCredit: Boolean(cfg.partialCredit),
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'true_false') {
    const raw = cfg.correctAnswer ?? cfg.answer;
    const correctAnswer = raw === true || String(raw).trim().toLowerCase() === 'true' || raw === '对' || raw === '正确';
    return {
      correctAnswer,
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'fill_blank') {
    let blanks = [];
    if (Array.isArray(cfg.blanks) && cfg.blanks.length) {
      blanks = cfg.blanks.map((b, idx) => {
        if (typeof b === 'string') {
          return { label: `空 ${idx + 1}`, answers: [b.trim()].filter(Boolean) };
        }
        const answers = Array.isArray(b?.answers)
          ? b.answers.map((a) => String(a ?? '').trim()).filter(Boolean)
          : [String(b?.answer ?? '').trim()].filter(Boolean);
        return {
          label: String(b?.label || `空 ${idx + 1}`).trim(),
          answers,
        };
      });
    } else {
      const singleAnswers = Array.isArray(cfg.answers)
        ? cfg.answers.map((a) => String(a ?? '').trim()).filter(Boolean)
        : [String(cfg.correctAnswer ?? cfg.answer ?? '').trim()].filter(Boolean);
      blanks = [{ label: '空 1', answers: singleAnswers }];
    }
    return {
      blanks,
      caseSensitive: Boolean(cfg.caseSensitive),
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'short_answer') {
    return {
      placeholder: String(cfg.placeholder || '请在此填写你的作答内容…').trim(),
      referenceAnswer: String(cfg.referenceAnswer || cfg.answer || '').trim(),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  if (type === 'code') {
    const rawLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length
      ? cfg.allowedLanguages
      : ['c', 'python'];
    const allowedLanguages = [...new Set(rawLangs.map(normalizeLanguage).filter(Boolean))];
    if (!allowedLanguages.length) allowedLanguages.push('c');
    const starterCode = {
      c: typeof cfg.starterCode?.c === 'string' ? cfg.starterCode.c : '',
      python: typeof cfg.starterCode?.python === 'string' ? cfg.starterCode.python : '',
    };
    const rawCases = Array.isArray(cfg.testCases) ? cfg.testCases : [];
    const testCases = rawCases.map((tc, idx) => ({
      id: String(tc?.id || `tc-${idx + 1}`).trim(),
      label: String(tc?.label || `测试点 ${idx + 1}`).trim(),
      input: String(tc?.input ?? ''),
      expectedOutput: String(tc?.expectedOutput ?? tc?.output ?? ''),
      score: Number.isFinite(Number(tc?.score)) ? Math.max(0, Number(tc.score)) : 0,
      hidden: Boolean(tc?.hidden),
    }));
    const timeLimitMs = Math.min(10000, Math.max(200, Number(cfg.timeLimitMs) || 2000));
    const memoryLimitMb = Math.min(1024, Math.max(64, Number(cfg.memoryLimitMb) || 256));
    return {
      allowedLanguages,
      starterCode,
      timeLimitMs,
      memoryLimitMb,
      testCases,
      sampleInput: String(cfg.sampleInput ?? testCases.find((t) => !t.hidden)?.input ?? ''),
      sampleOutput: String(cfg.sampleOutput ?? testCases.find((t) => !t.hidden)?.expectedOutput ?? ''),
      referenceAnswer: String(cfg.referenceAnswer || '').trim(),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  if (type === 'file_upload') {
    const preset = FILE_PRESETS[cfg.preset] ? cfg.preset : (FILE_PRESETS[fallbackTrack] ? fallbackTrack : 'all');
    const allowedExtensions = normalizeExtensionList(cfg.allowedExtensions, preset);
    return {
      preset,
      allowedExtensions,
      maxFiles: Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10)),
      maxFileMb: Math.min(100, Math.max(1, Number(cfg.maxFileMb) || 100)),
      requireNote: Boolean(cfg.requireNote),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  fail(400, `不支持的题型：${type}`);
}

function hydrateQuestion(row, { managerMode = false, revealSolutions = false, graderMode = false, assets = [], assetUrlPrefix = '' } = {}) {
  const config = parseJson(row.config_json, {});
  const showSolutions = Boolean(revealSolutions || graderMode);
  const ownerId = row.exam_id ?? row.paper_id ?? '';
  const urlPrefix = assetUrlPrefix || `/api/exams/${encodeURIComponent(ownerId)}/assets`;
  const base = {
    id: row.id,
    ...(row.paper_id !== undefined ? { paperId: row.paper_id } : { examId: row.exam_id }),
    section: row.section,
    sortOrder: row.sort_order,
    type: row.type,
    title: row.title,
    prompt: row.prompt,
    points: roundScore(row.points),
    assets: assets.map((a) => ({
      id: a.id,
      name: a.original_name,
      sizeBytes: a.size_bytes,
      ext: a.ext,
      url: `${urlPrefix}/${encodeURIComponent(a.id)}`,
      createdAt: a.created_at,
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (managerMode) {
    return { ...base, config };
  }
  // Candidate / grader projection: NEVER leak hidden testCases inputs/outputs.
  if (row.type === 'single_choice') {
    return {
      ...base,
      config: {
        options: Array.isArray(config.options) ? config.options : [],
        ...(showSolutions ? { correctAnswer: config.correctAnswer, explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'multiple_choice') {
    return {
      ...base,
      config: {
        options: Array.isArray(config.options) ? config.options : [],
        partialCredit: Boolean(config.partialCredit),
        ...(showSolutions ? { correctAnswers: config.correctAnswers || [], explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'true_false') {
    return {
      ...base,
      config: showSolutions ? { correctAnswer: Boolean(config.correctAnswer), explanation: config.explanation || '' } : {},
    };
  }
  if (row.type === 'fill_blank') {
    const blanks = Array.isArray(config.blanks) ? config.blanks : [{ label: '空 1', answers: [] }];
    return {
      ...base,
      config: {
        blanks: blanks.map((b, idx) => ({
          label: b.label || `空 ${idx + 1}`,
          ...(showSolutions ? { answers: b.answers || [] } : {}),
        })),
        caseSensitive: Boolean(config.caseSensitive),
        ...(showSolutions ? { explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'short_answer') {
    return {
      ...base,
      config: {
        placeholder: config.placeholder || '请在此填写你的作答内容…',
        ...(showSolutions ? { referenceAnswer: config.referenceAnswer || '' } : {}),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  if (row.type === 'code') {
    const allCases = Array.isArray(config.testCases) ? config.testCases : [];
    const publicCases = allCases.filter((tc) => !tc.hidden).map((tc) => ({
      id: tc.id,
      label: tc.label,
      input: tc.input,
      expectedOutput: tc.expectedOutput,
      ...(graderMode ? { score: tc.score } : {}),
    }));
    return {
      ...base,
      config: {
        allowedLanguages: config.allowedLanguages || ['c', 'python'],
        starterCode: config.starterCode || {},
        timeLimitMs: config.timeLimitMs || 2000,
        memoryLimitMb: config.memoryLimitMb || 256,
        sampleInput: config.sampleInput ?? '',
        sampleOutput: config.sampleOutput ?? '',
        publicTestCases: publicCases,
        totalTestCaseCount: allCases.length,
        hiddenTestCaseCount: allCases.length - publicCases.length,
        ...(showSolutions ? { referenceAnswer: config.referenceAnswer || '' } : {}),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  if (row.type === 'file_upload') {
    return {
      ...base,
      config: {
        preset: config.preset || 'all',
        allowedExtensions: config.allowedExtensions || FILE_PRESETS.all.extensions,
        maxFiles: config.maxFiles || 10,
        maxFileMb: config.maxFileMb || 100,
        requireNote: Boolean(config.requireNote),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  return { ...base, config: {} };
}

function sanitizeCodeResultForCandidate(result) {
  if (!result || typeof result !== 'object') return null;
  if (!Array.isArray(result.cases)) return result;
  return {
    ...result,
    cases: result.cases.map((c) => {
      if (c.hidden) {
        return {
          id: c.id,
          label: c.label || '隐藏测试点',
          hidden: true,
          status: c.status,
          passed: Boolean(c.passed),
          durationMs: c.durationMs,
        };
      }
      const { score: _omitScore, ...publicCase } = c;
      return publicCase;
    }),
  };
}

function validateCodeScaffold(cfg, language, code, { allowEmpty = false } = {}) {
  const codeStr = String(code ?? '');
  if (Buffer.byteLength(codeStr, 'utf8') > 128 * 1024) {
    return { valid: false, hasLocks: false, error: '代码体积超过上限（最大 128 KiB）。' };
  }
  const template = typeof cfg?.starterCode?.[language] === 'string' ? cfg.starterCode[language] : '';
  if (!template) return { valid: true, hasLocks: false };
  const parsed = parseScaffold(template);
  if (!parsed.hasLocks) return { valid: true, hasLocks: false };
  if (allowEmpty && !codeStr) return { valid: true, hasLocks: true };
  return validateAgainstScaffold(parsed, codeStr);
}

function computeCodeSubmissionHash(language, code, cfg) {
  return createHash('sha256')
    .update(String(language || ''))
    .update('\0')
    .update(String(code || ''))
    .update('\0')
    .update(JSON.stringify({
      starterTemplate: typeof cfg?.starterCode?.[language] === 'string' ? cfg.starterCode[language] : '',
      testCases: Array.isArray(cfg?.testCases) ? cfg.testCases : [],
      timeLimitMs: cfg?.timeLimitMs || 2000,
      memoryLimitMb: cfg?.memoryLimitMb || 256,
    }))
    .digest('hex');
}

function computeCodeScore(question, judgeResult) {
  if (!judgeResult || !judgeResult.ok || !judgeResult.compiled) return 0;
  const cases = Array.isArray(judgeResult.cases) ? judgeResult.cases : [];
  if (!cases.length) return 0;
  const points = roundScore(question.points);
  const weightSum = cases.reduce((acc, c) => acc + (Number(c.score) > 0 ? Number(c.score) : 0), 0);
  if (weightSum > 0) {
    const earned = cases.reduce((acc, c) => acc + (c.status === 'AC' ? (Number(c.score) || 0) : 0), 0);
    return roundScore(Math.min(points, (earned / weightSum) * points));
  }
  const passed = cases.filter((c) => c.status === 'AC').length;
  return roundScore((passed / cases.length) * points);
}

function gradeObjectiveQuestion(questionRow, answerObj, existingCodeResult) {
  const config = parseJson(questionRow.config_json, {});
  const points = roundScore(questionRow.points);
  const ans = answerObj && typeof answerObj === 'object' ? answerObj : {};

  if (questionRow.type === 'single_choice') {
    const selected = String(ans.selected ?? '').trim().toUpperCase();
    const expected = String(config.correctAnswer ?? '').trim().toUpperCase();
    return selected && selected === expected ? points : 0;
  }
  if (questionRow.type === 'multiple_choice') {
    const selected = [...new Set((Array.isArray(ans.selected) ? ans.selected : []).map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    const expected = [...new Set((Array.isArray(config.correctAnswers) ? config.correctAnswers : []).map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    if (!selected.length || !expected.length) return 0;
    if (selected.length === expected.length && selected.every((v, i) => v === expected[i])) {
      return points;
    }
    if (config.partialCredit && selected.every((v) => expected.includes(v))) {
      return roundScore(points * 0.5);
    }
    return 0;
  }
  if (questionRow.type === 'true_false') {
    if (ans.selected !== true && ans.selected !== false) return 0;
    return ans.selected === Boolean(config.correctAnswer) ? points : 0;
  }
  if (questionRow.type === 'fill_blank') {
    const blanks = Array.isArray(config.blanks) ? config.blanks : [];
    const values = Array.isArray(ans.blanks) ? ans.blanks : [];
    if (!blanks.length) return 0;
    const caseSensitive = Boolean(config.caseSensitive);
    let matched = 0;
    for (let i = 0; i < blanks.length; i++) {
      const rawVal = String(values[i] ?? '').trim();
      const val = caseSensitive ? rawVal : rawVal.toLowerCase();
      const accepted = (Array.isArray(blanks[i].answers) ? blanks[i].answers : []).map((a) => {
        const s = String(a ?? '').trim();
        return caseSensitive ? s : s.toLowerCase();
      }).filter(Boolean);
      if (val && accepted.includes(val)) matched++;
    }
    return roundScore((matched / blanks.length) * points);
  }
  if (questionRow.type === 'code') {
    const code = typeof ans.code === 'string' ? ans.code : '';
    const lang = normalizeLanguage(ans.language || config.allowedLanguages?.[0] || 'c');
    if (!code.trim() || !lang || !existingCodeResult) return 0;
    const template = typeof config.starterCode?.[lang] === 'string' ? config.starterCode[lang] : '';
    if (!isScaffoldCodeAnswered(template, code)) return 0;
    if (!validateCodeScaffold(config, lang, code).valid) return 0;
    const expectedHash = computeCodeSubmissionHash(lang, code, config);
    if (existingCodeResult.codeHash !== expectedHash) return 0;
    return computeCodeScore(questionRow, existingCodeResult);
  }
  return 0;
}

function isAutoGradedQuestion(questionRow) {
  if (['single_choice', 'multiple_choice', 'true_false', 'fill_blank'].includes(questionRow.type)) {
    return true;
  }
  if (questionRow.type === 'code') {
    const cfg = parseJson(questionRow.config_json, {});
    return Array.isArray(cfg.testCases) && cfg.testCases.length > 0;
  }
  return false;
}

function logExamEvent(attemptId, examId, userId, phase, eventType, detail = '') {
  db.prepare(`
    INSERT INTO exam_events(attempt_id, exam_id, user_id, phase, event_type, detail, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `).run(attemptId, examId, userId, phase, eventType, String(detail || '').slice(0, 500), now());
}

// Re-validates active flag, stage, freeze state and deadline atomically inside a write transaction.
function assertAttemptWritableInsideTx(attemptId, examRow, requiredSection) {
  const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptId);
  if (!cur || !cur.is_active) {
    fail(409, '该场考卷已被重置或已失效，请刷新页面重新进入。');
  }
  const nowMs = Date.now();
  if (examRow?.entry_end_at && nowMs >= Date.parse(examRow.entry_end_at)) {
    fail(409, '本场考试准入截止时间已到，系统已自动强制收卷。');
  }
  if (cur.status === 'written' && cur.written_deadline_at && nowMs > Date.parse(cur.written_deadline_at)) {
    fail(409, '笔试时间已截止，请刷新页面查看最新状态。');
  }
  if (cur.status === 'practical' && cur.practical_deadline_at && nowMs > Date.parse(cur.practical_deadline_at)) {
    fail(409, '实机时间已截止，考试将自动交卷。');
  }
  if (['submitted', 'terminated_violation'].includes(cur.status)) {
    fail(409, '考试已结束，无法继续修改。');
  }
  if (requiredSection === 'written' && (cur.written_frozen || cur.status !== 'written')) {
    fail(409, '笔试部分已冻结，无法修改笔试答案。');
  }
  if (requiredSection === 'practical' && cur.status !== 'practical') {
    fail(409, '请先完成笔试并进入实机阶段后再操作实机题目。');
  }
  return cur;
}

function upsertAnswerInsideTx(attemptId, questionRow, payload, at) {
  const nextJson = JSON.stringify(payload ?? {});
  const existing = db.prepare('SELECT answer_json, code_result_json, frozen FROM exam_answers WHERE attempt_id=? AND question_id=?').get(attemptId, questionRow.id);
  if (existing?.frozen) return false;

  let keepCodeResult = existing?.code_result_json || null;
  let resetAuto = false;
  if (questionRow.type === 'code') {
    const cfg = parseJson(questionRow.config_json, {});
    const code = typeof payload?.code === 'string' ? payload.code : '';
    const lang = normalizeLanguage(payload?.language || cfg.allowedLanguages?.[0] || 'c');
    const existingResult = keepCodeResult ? parseJson(keepCodeResult, null) : null;
    const expectedHash = code.trim() && lang ? computeCodeSubmissionHash(lang, code, cfg) : '';
    if (!expectedHash || existingResult?.codeHash !== expectedHash) {
      keepCodeResult = null;
      resetAuto = true;
    }
  }

  if (existing) {
    db.prepare(`
      UPDATE exam_answers
      SET answer_json=?, code_result_json=?, auto_score=CASE WHEN ? THEN 0 ELSE auto_score END, updated_at=?
      WHERE attempt_id=? AND question_id=? AND frozen=0
    `).run(nextJson, keepCodeResult, Number(resetAuto), at, attemptId, questionRow.id);
  } else {
    db.prepare(`
      INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, code_result_json, auto_score, updated_at)
      VALUES(?, ?, ?, ?, ?, 0, ?)
    `).run(attemptId, questionRow.id, questionRow.section, nextJson, keepCodeResult, at);
  }
  return true;
}

function saveDraftMapInsideTx(attempt, examId, drafts, allowedSection) {
  if (!drafts || typeof drafts !== 'object') return;
  const at = now();
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examId);
  const byId = new Map(questions.map((q) => [q.id, q]));
  for (const [qid, payload] of Object.entries(drafts)) {
    const q = byId.get(qid);
    if (!q) continue;
    if (allowedSection && q.section !== allowedSection) continue;
    if (q.section === 'written' && attempt.written_frozen) continue;
    if (q.type === 'code' && payload && typeof payload === 'object') {
      const cfg = parseJson(q.config_json, {});
      const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
      const lang = normalizeLanguage(payload.language || allowedLangs[0] || 'c');
      const code = typeof payload.code === 'string' ? payload.code : '';
      if (!lang || !allowedLangs.includes(lang)) continue;
      if (code && !validateCodeScaffold(cfg, lang, code, { allowEmpty: true }).valid) continue;
    }
    upsertAnswerInsideTx(attempt.id, q, payload, at);
  }
}

function recalculateAttemptScoresInsideTx(attemptId, examId, { markAutoOnlyGraded = false } = {}) {
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examId);
  const answers = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attemptId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const updateAuto = db.prepare('UPDATE exam_answers SET auto_score=? WHERE attempt_id=? AND question_id=?');

  let autoTotal = 0;
  let manualTotal = 0;
  let hasManualQuestions = false;

  for (const q of questions) {
    const aRow = ansMap.get(q.id);
    const ansObj = aRow ? parseJson(aRow.answer_json, {}) : {};
    const codeResult = aRow?.code_result_json ? parseJson(aRow.code_result_json, null) : null;
    const isAuto = isAutoGradedQuestion(q);
    if (!isAuto) hasManualQuestions = true;

    let autoScore = 0;
    if (isAuto) {
      autoScore = gradeObjectiveQuestion(q, ansObj, codeResult);
      if (aRow) {
        updateAuto.run(autoScore, attemptId, q.id);
      }
    }
    if (aRow && aRow.manual_score !== null && aRow.manual_score !== undefined) {
      manualTotal += Number(aRow.manual_score) || 0;
    } else if (isAuto) {
      autoTotal += autoScore;
    }
  }

  autoTotal = roundScore(autoTotal);
  manualTotal = roundScore(manualTotal);
  const total = roundScore(autoTotal + manualTotal);

  const attempt = db.prepare('SELECT grading_status FROM exam_attempts WHERE id=?').get(attemptId);
  const nextGradingStatus = attempt?.grading_status === 'graded'
    ? 'graded'
    : (markAutoOnlyGraded && !hasManualQuestions ? 'graded' : 'pending');

  db.prepare(`
    UPDATE exam_attempts
    SET auto_score=?, manual_score=?, total_score=?, grading_status=?, updated_at=?
    WHERE id=?
  `).run(autoTotal, manualTotal, total, nextGradingStatus, now(), attemptId);

  return { autoScore: autoTotal, manualScore: manualTotal, totalScore: total, gradingStatus: nextGradingStatus };
}

async function autoJudgeFrozenCodeQuestions(attemptId, examId, sectionFilter) {
  const questions = db.prepare(`
    SELECT * FROM exam_questions
    WHERE exam_id=? AND type='code' ${sectionFilter ? 'AND section=?' : ''}
  `).all(...(sectionFilter ? [examId, sectionFilter] : [examId]));

  let updatedAny = false;
  for (const q of questions) {
    const cfg = parseJson(q.config_json, {});
    if (!Array.isArray(cfg.testCases) || !cfg.testCases.length) continue;
    const aRow = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=? AND question_id=?').get(attemptId, q.id);
    if (!aRow) continue;
    const ans = parseJson(aRow.answer_json, {});
    const code = typeof ans.code === 'string' ? ans.code : '';
    const lang = normalizeLanguage(ans.language || cfg.allowedLanguages?.[0] || 'c');
    const template = typeof cfg.starterCode?.[lang] === 'string' ? cfg.starterCode[lang] : '';
    if (!code.trim() || !lang || !isScaffoldCodeAnswered(template, code)) {
      if (aRow.code_result_json || Number(aRow.auto_score) !== 0) {
        db.prepare('UPDATE exam_answers SET code_result_json=NULL, auto_score=0, updated_at=? WHERE attempt_id=? AND question_id=?')
          .run(now(), attemptId, q.id);
        updatedAny = true;
      }
      continue;
    }
    const existing = aRow.code_result_json ? parseJson(aRow.code_result_json, null) : null;
    const codeHash = computeCodeSubmissionHash(lang, code, cfg);
    const isTransientExisting = ['BUSY', 'UNAVAILABLE'].includes(existing?.status);
    if (existing?.codeHash === codeHash && !isTransientExisting) continue;

    const scaffoldCheck = validateCodeScaffold(cfg, lang, code);
    if (!scaffoldCheck.valid) {
      const invalidPayload = {
        ok: false,
        language: lang,
        status: 'INVALID',
        compiled: false,
        compileOutput: scaffoldCheck.error,
        compileDurationMs: 0,
        passedCount: 0,
        totalCount: cfg.testCases.length,
        cases: [],
        codeHash,
        judgedAt: now(),
      };
      db.prepare(`
        UPDATE exam_answers
        SET code_result_json=?, auto_score=0, updated_at=?
        WHERE attempt_id=? AND question_id=? AND answer_json=?
      `).run(JSON.stringify(invalidPayload), now(), attemptId, q.id, aRow.answer_json);
      updatedAny = true;
      continue;
    }

    const judged = await judgeCode({
      language: lang,
      code,
      testCases: cfg.testCases,
      timeLimitMs: cfg.timeLimitMs,
      memoryLimitMb: cfg.memoryLimitMb,
    });
    const isTransient = !judged.ok && ['BUSY', 'UNAVAILABLE'].includes(judged.status);
    const payload = { ...judged, codeHash: isTransient ? null : codeHash, judgedAt: now() };
    const autoScore = computeCodeScore(q, judged);
    // Only write if the frozen snapshot has not changed since we started judging.
    db.prepare(`
      UPDATE exam_answers
      SET code_result_json=?, auto_score=?, updated_at=?
      WHERE attempt_id=? AND question_id=? AND answer_json=?
    `).run(JSON.stringify(payload), autoScore, now(), attemptId, q.id, aRow.answer_json);
    updatedAny = true;
  }
  return updatedAny;
}

function reconcileAttemptDeadlines(attempt, exam) {
  if (!attempt || !exam || !attempt.is_active) return attempt;
  const nowMs = Date.now();
  const hardEndMs = exam.entry_end_at ? Date.parse(exam.entry_end_at) : NaN;
  if (
    ['written', 'practical'].includes(attempt.status)
    && Number.isFinite(hardEndMs)
    && nowMs >= hardEndMs
  ) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || !['written', 'practical'].includes(fresh.status)) return fresh;
      const at = now();
      const hardEndIso = new Date(hardEndMs).toISOString();
      const prevPhase = fresh.status;
      db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
      db.prepare(`
        UPDATE exam_attempts
        SET status='submitted',
            review_status='pending_approval',
            written_frozen=1,
            written_submitted_at=COALESCE(written_submitted_at, ?),
            submitted_at=?,
            updated_at=?
        WHERE id=?
      `).run(hardEndIso, hardEndIso, at, fresh.id);
      logExamEvent(fresh.id, exam.id, fresh.user_id, prevPhase, 'auto_submitted_hard_deadline', '到达考试准入窗口结束时刻，系统已强制自动交卷');
      recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
      notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '到达准入截止时刻强制自动交卷', at);
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  if (attempt.status === 'written' && attempt.written_deadline_at && nowMs > Date.parse(attempt.written_deadline_at)) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || fresh.status !== 'written') return fresh;
      const at = now();
      db.prepare("UPDATE exam_answers SET frozen=1 WHERE attempt_id=? AND section='written'").run(fresh.id);
      if (exam.has_practical) {
        // Extend practical deadline deterministically from written_deadline_at so refresh timing never shifts deadlines.
        const practicalStart = fresh.written_deadline_at;
        const practicalDeadline = capDeadlineIso(addMinutesIso(practicalStart, exam.practical_duration_min), exam.entry_end_at);
        if (nowMs > Date.parse(practicalDeadline)) {
          db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
          db.prepare(`
            UPDATE exam_attempts
            SET status='submitted', review_status='pending_approval', written_frozen=1, written_submitted_at=?,
                practical_started_at=?, practical_deadline_at=?, submitted_at=?, updated_at=?
            WHERE id=?
          `).run(practicalStart, practicalStart, practicalDeadline, practicalDeadline, at, fresh.id);
          logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_submitted_timeout', '笔试与实机总时长均已截止，系统已自动交卷');
          recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
          notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '笔试与实机总时长截止自动交卷', at);
        } else {
          db.prepare(`
            UPDATE exam_attempts
            SET status='practical', written_frozen=1, written_submitted_at=?,
                practical_started_at=?, practical_deadline_at=?, updated_at=?
            WHERE id=?
          `).run(practicalStart, practicalStart, practicalDeadline, at, fresh.id);
          logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_written_timeout', '笔试时间到，已自动冻结笔试并进入实机阶段');
          recalculateAttemptScoresInsideTx(fresh.id, exam.id);
        }
      } else {
        db.prepare(`
          UPDATE exam_attempts
          SET status='submitted', review_status='pending_approval', written_frozen=1, written_submitted_at=?, submitted_at=?, updated_at=?
          WHERE id=?
        `).run(fresh.written_deadline_at, fresh.written_deadline_at, at, fresh.id);
        logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_submitted_timeout', '笔试时间到，已自动交卷');
        recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
        notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '笔试时间截止自动交卷', at);
      }
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  if (attempt.status === 'practical' && attempt.practical_deadline_at && nowMs > Date.parse(attempt.practical_deadline_at)) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || fresh.status !== 'practical') return fresh;
      const at = now();
      db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
      db.prepare(`
        UPDATE exam_attempts
        SET status='submitted', review_status='pending_approval', written_frozen=1, submitted_at=?, updated_at=?
        WHERE id=?
      `).run(fresh.practical_deadline_at, at, fresh.id);
      logExamEvent(fresh.id, exam.id, fresh.user_id, 'practical', 'auto_submitted_timeout', '实机时间到，系统已自动最终交卷');
      recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
      notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '实机时间截止自动交卷', at);
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  return attempt;
}

// Periodically sweep overdue active attempts so leaders receive pending-approval notifications promptly even if nobody visits.
function sweepExpiredActiveAttempts() {
  try {
    const nowIso = now();
    const rows = db.prepare(`
      SELECT a.*
      FROM exam_attempts a
      JOIN exams e ON e.id = a.exam_id
      WHERE a.is_active = 1 AND (
        (a.status IN ('written', 'practical') AND e.entry_end_at IS NOT NULL AND e.entry_end_at <= ?)
        OR (a.status = 'written' AND a.written_deadline_at IS NOT NULL AND a.written_deadline_at < ?)
        OR (a.status = 'practical' AND a.practical_deadline_at IS NOT NULL AND a.practical_deadline_at < ?)
      )
      LIMIT 50
    `).all(nowIso, nowIso, nowIso);
    if (!rows.length) return;
    const examCache = new Map();
    for (const a of rows) {
      let exam = examCache.get(a.exam_id);
      if (!exam) {
        exam = db.prepare('SELECT * FROM exams WHERE id=?').get(a.exam_id);
        if (exam) examCache.set(a.exam_id, exam);
      }
      if (exam) reconcileAttemptDeadlines(a, exam);
    }
  } catch {
    // Ignore transient sweep errors (e.g. during shutdown)
  }
}
const deadlineSweepTimer = setInterval(sweepExpiredActiveAttempts, 30_000);
deadlineSweepTimer.unref?.();

async function reconcileAndJudgeAttempt(attempt, exam) {
  const reconciled = reconcileAttemptDeadlines(attempt, exam);
  if (!reconciled) return reconciled;
  const sectionsToJudge = [];
  if (reconciled.written_frozen) sectionsToJudge.push('written');
  if (['submitted', 'terminated_violation'].includes(reconciled.status) && reconciled.practical_started_at) {
    sectionsToJudge.push('practical');
  }
  let judgedAny = false;
  for (const sec of sectionsToJudge) {
    if (await autoJudgeFrozenCodeQuestions(reconciled.id, exam.id, sec)) {
      judgedAny = true;
    }
  }
  if (judgedAny) {
    runTx(() => {
      recalculateAttemptScoresInsideTx(reconciled.id, exam.id, {
        markAutoOnlyGraded: ['submitted', 'terminated_violation'].includes(reconciled.status),
      });
    });
    return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
  }
  return reconciled;
}

// ---------------------------------------------------------------------------
// Post-exam Leader Approval & Flexible Grading Task Dispatch Helpers
// ---------------------------------------------------------------------------
const GRADING_MODE_LABELS = {
  by_question: '按题分配',
  by_attempt: '按卷分配',
  mixed: '混合精确指定',
};

const REVIEW_STATUS_LABELS = {
  none: '考试进行中',
  pending_approval: '待组长审批',
  approved: '已审批',
  rejected: '已驳回',
};

function isReachableGraderAccount(acc) {
  if (!acc?.user?.id || acc.user.personalOnly) return false;
  if (authProvider !== 'feishu') return true;
  if (acc.directoryRemoved && !acc.user.superAdmin && !acc.feishuBound) return false;
  return Boolean(acc.feishuTeam || acc.directoryEligible || acc.directoryPending || acc.user.superAdmin);
}

function getExamApprovalRecipientIds(examRow) {
  const ids = new Set();
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  if (boundTeamId) {
    const leadRows = db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId);
    for (const r of leadRows) {
      const acc = getAccountAccess(r.user_id);
      if (isReachableGraderAccount(acc)) ids.add(acc.user.id);
    }
  }
  if (examRow.created_by) {
    const creatorAcc = getAccountAccess(examRow.created_by);
    if (isReachableGraderAccount(creatorAcc) && canManageExam(creatorAcc.user, examRow)) {
      ids.add(creatorAcc.user.id);
    }
  }
  if (!ids.size) {
    for (const acc of listAccountAccess()) {
      if (isReachableGraderAccount(acc) && canManageAllExams(acc.user)) {
        ids.add(acc.user.id);
      }
    }
  }
  return [...ids];
}

function notifyExamPendingApprovalInsideTx(examRow, attemptId, candidateId, reasonNote = '', at = now()) {
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  const autoApprover = resolveExamAutoApprover({ teamId: boundTeamId });
  if (autoApprover?.user?.id && canManageExam(autoApprover.user, examRow)) {
    const cur = db.prepare('SELECT id, status, review_status FROM exam_attempts WHERE id=?').get(attemptId);
    if (cur && (cur.review_status === 'pending_approval' || cur.review_status === 'none')) {
      const autoNote = formatAutoApprovalNote(autoApprover.note, '已按个人自动审批规则通过该考卷');
      db.prepare(`
        UPDATE exam_attempts
        SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
        WHERE id=?
      `).run(autoApprover.user.id, at, autoNote, at, cur.id);
      logExamEvent(
        cur.id,
        examRow.id,
        autoApprover.user.id,
        cur.status,
        'review_approved',
        `${displayNameOf(autoApprover.user.id)} 自动审批通过了该考卷：${autoNote}`,
      );
      return;
    }
  }
  const recipients = getExamApprovalRecipientIds(examRow);
  if (!recipients.length) return;
  const candidateName = displayNameOf(candidateId);
  const detail = reasonNote ? `（${reasonNote}）` : '';
  createNotification({
    recipients,
    category: 'task',
    eventType: 'exam_pending_approval',
    title: `待审批考卷：${candidateName} 已完成《${examRow.title}》`,
    body: `考生 ${candidateName} 已交卷${detail}，请组长前往考卷审批页核验考卷，审批通过后再前往阅卷中心下发任务。`,
    linkUrl: `/exams/#/approval/${encodeURIComponent(examRow.id)}`,
    actor: candidateId,
    excludeActor: false,
    meta: { examId: examRow.id, attemptId },
    at,
  });
}

function validateManualScore(rawScore, questionRow) {
  if (rawScore === null || rawScore === undefined || String(rawScore).trim() === '') {
    return null;
  }
  const num = Number(rawScore);
  const maxPts = Math.max(0, Number(questionRow.points) || 0);
  if (!Number.isFinite(num) || num < 0 || num > maxPts) {
    fail(400, `题目「${questionRow.title}」的得分必须在 0 到 ${roundScore(maxPts)} 之间。`);
  }
  return roundScore(num);
}

function listEligibleGradersForExam(user, examRow) {
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  const fullAccess = canManageAllExams(user);
  const ledTeamSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableGraderAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    if (!fullAccess) {
      // Strictly scope non-admin leaders to members of THIS exam's bound team (never cross-assign another team they also lead).
      const allowedForExamTeam = boundTeamId
        ? (teamIds.includes(boundTeamId) || (u.id === user.id && leadsOrgTeam(user.id, boundTeamId)))
        : (teamIds.some((tid) => ledTeamSet.has(tid)) || u.id === user.id);
      if (!allowedForExamTeam) continue;
    }
    const inExamTeam = Boolean(boundTeamId && teamIds.includes(boundTeamId));
    const groupNames = getOrgUserGroupNames(u.id);
    const isLeader = boundTeamId ? leadsOrgTeam(u.id, boundTeamId) : userLedOrgTeamIds(u.id).length > 0;
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      role: u.role,
      teamIds,
      groupNames,
      inExamTeam,
      isLeader,
    });
  }
  out.sort((a, b) => (
    Number(b.inExamTeam) - Number(a.inExamTeam)
    || Number(a.isLeader) - Number(b.isLeader)
    || a.name.localeCompare(b.name, 'zh-CN')
    || a.id - b.id
  ));
  return out;
}

function hasAssignedGradingItem(userId, attemptId, questionId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    WHERE a.assignee_id = ?
      AND a.status <> 'cancelled'
      AND atp.is_active = 1
      AND atp.review_status = 'approved'
      AND atp.status IN ('submitted', 'terminated_violation')
      AND i.attempt_id = ?
      AND i.question_id = ?
    LIMIT 1
  `).get(userId, attemptId, questionId));
}

function hasAssignedGradingQuestion(userId, examId, questionId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    WHERE a.assignee_id = ?
      AND a.exam_id = ?
      AND a.status <> 'cancelled'
      AND atp.is_active = 1
      AND atp.review_status = 'approved'
      AND atp.status IN ('submitted', 'terminated_violation')
      AND i.question_id = ?
    LIMIT 1
  `).get(userId, examId, questionId));
}

function cancelExamTasksInsideTx(examId) {
  const rows = db.prepare('SELECT id, task_id FROM exam_grading_assignments WHERE exam_id=?').all(examId);
  for (const r of rows) {
    if (r.task_id) cancelExamGradingTaskInsideTx({ taskId: r.task_id });
    db.prepare("UPDATE user_notifications SET link_url='/exams/' WHERE link_url=?").run(`/exams/#/grading-task/${encodeURIComponent(r.id)}`);
  }
  const enc = encodeURIComponent(examId);
  db.prepare("UPDATE user_notifications SET link_url='/exams/' WHERE link_url IN (?, ?, ?)").run(
    `/exams/#/proctor/${enc}`,
    `/exams/#/approval/${enc}`,
    `/exams/#/grading/${enc}`,
  );
}

function finalizeAssignmentCompletionInsideTx(assignmentRow, examRow, actorId, totalItems, at = now()) {
  const wasCompleted = assignmentRow.status === 'completed';
  db.prepare("UPDATE exam_grading_assignments SET status='completed', completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?")
    .run(at, at, assignmentRow.id);
  syncExamGradingTaskInsideTx({ taskId: assignmentRow.task_id, actorId, completed: true, at });
  if (!wasCompleted) {
    const actorName = displayNameOf(actorId);
    createNotification({
      recipients: [assignmentRow.assigned_by],
      category: 'task',
      eventType: 'exam_grading_completed',
      title: `阅卷任务已完成：${assignmentRow.title}`,
      body: `${actorName} 已完成《${examRow.title}》的阅卷任务（共 ${totalItems} 项），关联任务已自动结单。`,
      linkUrl: `/exams/#/grading/${encodeURIComponent(examRow.id)}`,
      actor: actorId,
      excludeActor: false,
      meta: { examId: examRow.id, assignmentId: assignmentRow.id, taskNumber: assignmentRow.task_number },
      at,
    });
  }
}

function reconcileOpenAssignmentsAfterPruneInsideTx(assignmentIds, examRow, actorId, cancelReason, at = now()) {
  for (const aid of assignmentIds) {
    const a = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(aid);
    if (!a || a.status !== 'open') continue;
    const stats = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
      FROM exam_grading_assignment_items WHERE assignment_id=?
    `).get(aid);
    const total = Number(stats?.total || 0);
    const remaining = Number(stats?.remaining || 0);
    if (total === 0) {
      db.prepare("UPDATE exam_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, aid);
      cancelExamGradingTaskInsideTx({ taskId: a.task_id });
      createNotification({
        recipients: [a.assignee_id],
        category: 'task',
        eventType: 'exam_grading_cancelled',
        title: `阅卷任务已自动撤回：${a.title}`,
        body: `${cancelReason}，关联阅卷任务已取消。`,
        linkUrl: '/exams/',
        actor: actorId,
        excludeActor: false,
        meta: { examId: examRow.id, assignmentId: aid },
        at,
      });
    } else if (remaining === 0) {
      finalizeAssignmentCompletionInsideTx(a, examRow, actorId, total, at);
    }
  }
}

function pruneOpenAssignmentsForAttemptInsideTx(attemptId, examRow, actorId, reasonText, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.attempt_id = ?
  `).all(attemptId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM exam_grading_assignment_items WHERE assignment_id=? AND attempt_id=?');
  for (const aid of affected) delStmt.run(aid, attemptId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, examRow, actorId, reasonText, at);
}

function pruneOpenAssignmentsForQuestionInsideTx(questionId, examRow, actorId, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.question_id = ?
  `).all(questionId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM exam_grading_assignment_items WHERE assignment_id=? AND question_id=?');
  for (const aid of affected) delStmt.run(aid, questionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, examRow, actorId, '原分配题目已被删除', at);
}

function syncAttemptGradingCompletionInsideTx(attemptId, examRow, actorId, at = now()) {
  const curAttempt = db.prepare('SELECT status, is_active FROM exam_attempts WHERE id=?').get(attemptId);
  if (!curAttempt || !curAttempt.is_active) return;
  const isTerminal = ['submitted', 'terminated_violation'].includes(curAttempt.status);
  recalculateAttemptScoresInsideTx(attemptId, examRow.id);
  if (!isTerminal) return;
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
  const answers = db.prepare('SELECT question_id, manual_score FROM exam_answers WHERE attempt_id=?').all(attemptId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const manualQuestions = questions.filter((q) => !isAutoGradedQuestion(q));
  const allManualScored = manualQuestions.every((q) => {
    const a = ansMap.get(q.id);
    return Boolean(a && a.manual_score !== null && a.manual_score !== undefined);
  });
  const ungradedOpenItems = Number(db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE i.attempt_id = ? AND a.status <> 'cancelled' AND i.graded_at IS NULL
  `).get(attemptId)?.cnt || 0);

  if (allManualScored && ungradedOpenItems === 0) {
    db.prepare(`
      UPDATE exam_attempts
      SET grading_status='graded', graded_by=?, graded_at=?, updated_at=?
      WHERE id=?
    `).run(actorId, at, at, attemptId);
  } else {
    db.prepare(`
      UPDATE exam_attempts
      SET grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
      WHERE id=? AND grading_status='graded'
    `).run(at, attemptId);
  }
}

function hydrateGradingAssignmentSummary(row) {
  const items = db.prepare(`
    SELECT i.attempt_id, i.question_id, i.graded_at,
           atp.user_id AS candidate_id,
           q.title AS question_title, q.section AS question_section, q.sort_order AS question_sort
    FROM exam_grading_assignment_items i
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    JOIN exam_questions q ON q.id = i.question_id
    WHERE i.assignment_id = ?
    ORDER BY q.section DESC, q.sort_order ASC, atp.started_at ASC
  `).all(row.id);

  const attemptIds = [];
  const attemptSet = new Set();
  const questionIds = [];
  const questionSet = new Set();
  const candidateNames = [];
  const questionTitles = [];
  let completedCount = 0;

  for (const it of items) {
    if (it.graded_at) completedCount++;
    if (!attemptSet.has(it.attempt_id)) {
      attemptSet.add(it.attempt_id);
      attemptIds.push(it.attempt_id);
      candidateNames.push(displayNameOf(it.candidate_id));
    }
    if (!questionSet.has(it.question_id)) {
      questionSet.add(it.question_id);
      questionIds.push(it.question_id);
      questionTitles.push(it.question_title);
    }
  }

  return {
    id: row.id,
    examId: row.exam_id,
    examTitle: row.exam_title || '',
    trackLabel: row.exam_track ? trackLabelFor(row.exam_track, row.exam_team_id || '') : '',
    assigneeId: row.assignee_id,
    assigneeName: displayNameOf(row.assignee_id),
    assignedBy: row.assigned_by,
    assignedByName: displayNameOf(row.assigned_by),
    mode: row.mode,
    modeLabel: GRADING_MODE_LABELS[row.mode] || row.mode,
    title: row.title,
    note: row.note || '',
    priority: row.priority || 'medium',
    dueDate: row.due_date || '',
    dueTime: row.due_time || '23:59',
    taskId: row.task_id || null,
    taskNumber: row.task_number || null,
    taskUrl: row.task_number ? `/tasks/#task/${row.task_number}` : '',
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
    totalCount: items.length,
    completedCount,
    attemptCount: attemptIds.length,
    questionCount: questionIds.length,
    attemptIds,
    questionIds,
    candidateNames,
    questionTitles,
    linkUrl: `/exams/#/grading-task/${encodeURIComponent(row.id)}`,
  };
}

function listMyGradingTasks(user) {
  if (!user?.id) return [];
  const rows = db.prepare(`
    SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
    FROM exam_grading_assignments a
    JOIN exams e ON e.id = a.exam_id
    WHERE a.assignee_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, COALESCE(NULLIF(a.due_date, ''), '9999-12-31') ASC, a.created_at DESC
  `).all(user.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

function listExamGradingAssignments(examRow) {
  const rows = db.prepare(`
    SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
    FROM exam_grading_assignments a
    JOIN exams e ON e.id = a.exam_id
    WHERE a.exam_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, a.created_at DESC
  `).all(examRow.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

function hydrateGradingTaskWorkspace(assignmentRow, examRow, viewer) {
  const isManager = canManageExam(viewer, examRow);
  const summary = hydrateGradingAssignmentSummary({
    ...assignmentRow,
    exam_title: examRow.title,
    exam_track: examRow.track,
    exam_team_id: examRow.team_id,
  });

  // For non-manager graders, strictly filter to currently active & approved terminal attempts
  // so rejected or reset attempts can NEVER be read even from completed assignments.
  const itemRows = isManager
    ? db.prepare(`
        SELECT i.attempt_id, i.question_id, i.graded_at, i.graded_by
        FROM exam_grading_assignment_items i
        WHERE i.assignment_id = ?
      `).all(assignmentRow.id)
    : db.prepare(`
        SELECT i.attempt_id, i.question_id, i.graded_at, i.graded_by
        FROM exam_grading_assignment_items i
        JOIN exam_attempts atp ON atp.id = i.attempt_id
        WHERE i.assignment_id = ?
          AND atp.is_active = 1
          AND atp.review_status = 'approved'
          AND atp.status IN ('submitted', 'terminated_violation')
      `).all(assignmentRow.id);

  const attemptIdSet = new Set(itemRows.map((r) => r.attempt_id));
  const questionIdSet = new Set(itemRows.map((r) => r.question_id));

  const attemptRows = attemptIdSet.size
    ? db.prepare(`SELECT * FROM exam_attempts WHERE exam_id=? AND id IN (${[...attemptIdSet].map(() => '?').join(',')}) ORDER BY started_at ASC`)
      .all(examRow.id, ...attemptIdSet)
    : [];
  const userMap = userSummaryMap(attemptRows.map((a) => a.user_id));

  const attempts = attemptRows.map((a) => ({
    id: a.id,
    userId: a.user_id,
    candidate: userMap.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
    attemptNumber: a.attempt_number,
    status: a.status,
    submittedAt: a.submitted_at,
    violationCount: a.violation_count,
    terminatedReason: a.terminated_reason,
    reviewStatus: a.review_status,
    gradingStatus: a.grading_status,
  }));

  const qRows = questionIdSet.size
    ? db.prepare(`SELECT * FROM exam_questions WHERE exam_id=? AND id IN (${[...questionIdSet].map(() => '?').join(',')}) ORDER BY section DESC, sort_order ASC, created_at ASC`)
      .all(examRow.id, ...questionIdSet)
    : [];
  const assetRows = questionIdSet.size
    ? db.prepare(`SELECT * FROM exam_question_assets WHERE exam_id=? AND question_id IN (${[...questionIdSet].map(() => '?').join(',')}) ORDER BY created_at ASC`)
      .all(examRow.id, ...questionIdSet)
    : [];
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }
  const questions = qRows.map((q) => hydrateQuestion(q, {
    managerMode: isManager,
    graderMode: !isManager,
    assets: assetsByQ.get(q.id) || [],
  }));

  // Load ONLY answers and submission files belonging to exact assigned (attempt_id, question_id) pairs.
  const ansStmt = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=? AND question_id=?');
  const filesStmt = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? AND question_id=? ORDER BY created_at ASC');

  const qOrderMap = new Map(qRows.map((q, idx) => [q.id, idx]));
  const aOrderMap = new Map(attemptRows.map((a, idx) => [a.id, idx]));
  const sortedItemRows = [...itemRows].sort((x, y) => (
    (qOrderMap.get(x.question_id) ?? 9999) - (qOrderMap.get(y.question_id) ?? 9999)
    || (aOrderMap.get(x.attempt_id) ?? 9999) - (aOrderMap.get(y.attempt_id) ?? 9999)
  ));

  const items = sortedItemRows.map((it) => {
    const ansRow = ansStmt.get(it.attempt_id, it.question_id);
    const fileRows = filesStmt.all(it.attempt_id, it.question_id);
    const rawCodeRes = ansRow?.code_result_json ? parseJson(ansRow.code_result_json, null) : null;
    return {
      attemptId: it.attempt_id,
      questionId: it.question_id,
      gradedAt: it.graded_at || null,
      gradedBy: it.graded_by || null,
      gradedByName: it.graded_by ? displayNameOf(it.graded_by) : '',
      answer: ansRow ? parseJson(ansRow.answer_json, {}) : {},
      codeResult: isManager ? rawCodeRes : sanitizeCodeResultForCandidate(rawCodeRes),
      autoScore: ansRow ? roundScore(ansRow.auto_score) : 0,
      manualScore: ansRow && ansRow.manual_score !== null && ansRow.manual_score !== undefined ? roundScore(ansRow.manual_score) : null,
      graderNote: ansRow?.grader_note || '',
      answerGradedByName: ansRow?.graded_by ? displayNameOf(ansRow.graded_by) : '',
      answerGradedAt: ansRow?.graded_at || null,
      files: fileRows.map((f) => ({
        id: f.id,
        attemptId: f.attempt_id,
        questionId: f.question_id,
        originalName: f.original_name,
        ext: f.ext,
        sizeBytes: f.size_bytes,
        sha256: f.sha256,
        url: `/api/exams/files/${encodeURIComponent(f.id)}`,
        createdAt: f.created_at,
      })),
    };
  });

  return {
    assignment: {
      ...summary,
      isAssignee: assignmentRow.assignee_id === viewer.id,
      canManage: isManager,
    },
    exam: {
      id: examRow.id,
      title: examRow.title,
      trackLabel: trackLabelFor(examRow.track, examRow.team_id),
      hasPractical: Boolean(examRow.has_practical),
    },
    attempts,
    questions,
    items,
  };
}

function hydrateExamSummary(examRow, user, attemptRow = null) {
  const counts = db.prepare(`
    SELECT section, COUNT(*) AS count, COALESCE(SUM(points), 0) AS points
    FROM exam_questions WHERE exam_id=? GROUP BY section
  `).all(examRow.id);
  const writtenStat = counts.find((c) => c.section === 'written') || { count: 0, points: 0 };
  const practicalStat = counts.find((c) => c.section === 'practical') || { count: 0, points: 0 };
  const attemptStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='written' THEN 1 ELSE 0 END) AS in_written,
      SUM(CASE WHEN status='practical' THEN 1 ELSE 0 END) AS in_practical,
      SUM(CASE WHEN status='submitted' THEN 1 ELSE 0 END) AS submitted,
      SUM(CASE WHEN status='terminated_violation' THEN 1 ELSE 0 END) AS violated,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='pending_approval' THEN 1 ELSE 0 END) AS pending_approval,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='approved' THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND grading_status='pending' THEN 1 ELSE 0 END) AS ungraded,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='approved' AND grading_status='pending' THEN 1 ELSE 0 END) AS ungraded_approved
    FROM exam_attempts WHERE exam_id=? AND is_active=1
  `).get(examRow.id);
  const gradingTaskStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) AS open_count
    FROM exam_grading_assignments WHERE exam_id=? AND status <> 'cancelled'
  `).get(examRow.id);

  const canManage = canManageExam(user, examRow);
  const activeAttempt = attemptRow ? reconcileAttemptDeadlines(attemptRow, examRow) : null;
  let sourcePaperId = '';
  let hasSourcePaper = false;
  if (canManage && examRow.paper_id) {
    const srcPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(examRow.paper_id);
    if (srcPaper && canManageExam(user, srcPaper)) {
      sourcePaperId = srcPaper.id;
      hasSourcePaper = true;
    }
  }

  return {
    id: examRow.id,
    title: examRow.title,
    description: examRow.description,
    teamId: examRow.team_id,
    track: examRow.track,
    trackLabel: trackLabelFor(examRow.track, examRow.team_id),
    scope: examRow.scope,
    status: examRow.status,
    ...(canManage ? { paperId: sourcePaperId, hasSourcePaper } : {}),
    writtenDurationMin: examRow.written_duration_min,
    hasPractical: Boolean(examRow.has_practical),
    practicalDurationMin: examRow.practical_duration_min,
    maxViolations: examRow.max_violations,
    graceMs: examRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(examRow.show_answer_after_grade),
    allowedLanguages: parseJson(examRow.allowed_languages_json, ['c', 'python']),
    hasEntryWindow: Boolean(examRow.entry_start_at && examRow.entry_end_at),
    entryStartAt: examRow.entry_start_at || null,
    entryEndAt: examRow.entry_end_at || null,
    entryState: computeExamEntryState(examRow),
    writtenCount: Number(writtenStat.count || 0),
    writtenPoints: roundScore(writtenStat.points),
    practicalCount: Number(practicalStat.count || 0),
    practicalPoints: roundScore(practicalStat.points),
    totalPoints: roundScore(Number(writtenStat.points || 0) + Number(practicalStat.points || 0)),
    createdBy: examRow.created_by,
    creatorName: displayNameOf(examRow.created_by),
    createdAt: examRow.created_at,
    updatedAt: examRow.updated_at,
    canManage,
    canTake: canTakeExam(user, examRow),
    stats: canManage ? {
      total: Number(attemptStats?.total || 0),
      inWritten: Number(attemptStats?.in_written || 0),
      inPractical: Number(attemptStats?.in_practical || 0),
      submitted: Number(attemptStats?.submitted || 0),
      violated: Number(attemptStats?.violated || 0),
      pendingApproval: Number(attemptStats?.pending_approval || 0),
      approved: Number(attemptStats?.approved || 0),
      rejected: Number(attemptStats?.rejected || 0),
      ungraded: Number(attemptStats?.ungraded || 0),
      ungradedApproved: Number(attemptStats?.ungraded_approved || 0),
      gradingTasksTotal: Number(gradingTaskStats?.total || 0),
      gradingTasksOpen: Number(gradingTaskStats?.open_count || 0),
    } : undefined,
    myAttempt: activeAttempt ? {
      id: activeAttempt.id,
      status: activeAttempt.status,
      reviewStatus: activeAttempt.review_status || 'none',
      writtenFrozen: Boolean(activeAttempt.written_frozen),
      startedAt: activeAttempt.started_at,
      writtenDeadlineAt: activeAttempt.written_deadline_at ? capDeadlineIso(activeAttempt.written_deadline_at, examRow.entry_end_at) : null,
      writtenSubmittedAt: activeAttempt.written_submitted_at,
      practicalStartedAt: activeAttempt.practical_started_at,
      practicalDeadlineAt: activeAttempt.practical_deadline_at ? capDeadlineIso(activeAttempt.practical_deadline_at, examRow.entry_end_at) : null,
      hardDeadlineAt: examRow.entry_end_at || null,
      submittedAt: activeAttempt.submitted_at,
      violationCount: activeAttempt.violation_count,
      terminatedReason: activeAttempt.terminated_reason,
      gradingStatus: activeAttempt.grading_status,
      // Candidates must never see numeric scores or rankings; managers view them in Scores Summary.
      autoScore: null,
      manualScore: null,
      totalScore: null,
    } : null,
  };
}

function hydrateAttemptPayload(attemptRow, examRow, viewer, { managerMode = false } = {}) {
  const attempt = reconcileAttemptDeadlines(attemptRow, examRow);
  const revealSolutions = Boolean(
    !managerMode
    && ['submitted', 'terminated_violation'].includes(attempt.status)
    && examRow.show_answer_after_grade
    && attempt.grading_status === 'graded',
  );
  // Strict privacy rule: candidates NEVER see numeric scores or grader comments; ONLY authorized managers in managerMode do.
  const showScores = Boolean(managerMode);

  const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
  const assetRows = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(examRow.id);
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }

  const writtenQuestions = qRows
    .filter((q) => q.section === 'written')
    .map((q) => hydrateQuestion(q, { managerMode, revealSolutions, assets: assetsByQ.get(q.id) || [] }));

  // Gate practical questions strictly on practical_started_at so written-terminated candidates never see them.
  const canViewPractical = Boolean(managerMode || attempt.practical_started_at);
  const practicalQuestions = canViewPractical
    ? qRows
      .filter((q) => q.section === 'practical')
      .map((q) => hydrateQuestion(q, { managerMode, revealSolutions, assets: assetsByQ.get(q.id) || [] }))
    : [];

  const answerRows = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attempt.id);
  const answers = {};
  for (const a of answerRows) {
    const rawCodeRes = a.code_result_json ? parseJson(a.code_result_json, null) : null;
    answers[a.question_id] = {
      questionId: a.question_id,
      section: a.section,
      answer: parseJson(a.answer_json, {}),
      codeResult: managerMode ? rawCodeRes : sanitizeCodeResultForCandidate(rawCodeRes),
      autoScore: showScores ? roundScore(a.auto_score) : null,
      manualScore: showScores && a.manual_score !== null ? roundScore(a.manual_score) : null,
      graderNote: managerMode ? a.grader_note : '',
      gradedBy: managerMode ? (a.graded_by || null) : null,
      graderName: managerMode && a.graded_by ? displayNameOf(a.graded_by) : '',
      gradedAt: managerMode ? (a.graded_at || null) : null,
      frozen: Boolean(a.frozen || (a.section === 'written' && attempt.written_frozen) || ['submitted', 'terminated_violation'].includes(attempt.status)),
      updatedAt: a.updated_at,
    };
  }

  const fileRows = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? ORDER BY created_at ASC').all(attempt.id);
  const files = fileRows.map((f) => ({
    id: f.id,
    attemptId: f.attempt_id,
    questionId: f.question_id,
    originalName: f.original_name,
    ext: f.ext,
    sizeBytes: f.size_bytes,
    sha256: f.sha256,
    url: `/api/exams/files/${encodeURIComponent(f.id)}`,
    createdAt: f.created_at,
  }));

  const events = managerMode
    ? db.prepare('SELECT id, phase, event_type AS eventType, detail, created_at AS createdAt FROM exam_events WHERE attempt_id=? ORDER BY id ASC').all(attempt.id)
    : db.prepare("SELECT id, phase, event_type AS eventType, detail, created_at AS createdAt FROM exam_events WHERE attempt_id=? AND event_type LIKE 'violation_%' ORDER BY id ASC").all(attempt.id);

  const candidateMap = userSummaryMap([attempt.user_id]);
  const candidate = candidateMap.get(attempt.user_id) || { id: attempt.user_id, username: `user${attempt.user_id}`, name: displayNameOf(attempt.user_id) };

  return {
    serverNow: now(),
    exam: hydrateExamSummary(examRow, viewer, attempt),
    attempt: {
      id: attempt.id,
      examId: attempt.exam_id,
      userId: attempt.user_id,
      candidate,
      attemptNumber: attempt.attempt_number,
      isActive: Boolean(attempt.is_active),
      status: attempt.status,
      reviewStatus: attempt.review_status || 'none',
      reviewStatusLabel: REVIEW_STATUS_LABELS[attempt.review_status || 'none'] || '',
      reviewApprovedBy: managerMode ? (attempt.review_approved_by || null) : null,
      reviewApproverName: managerMode && attempt.review_approved_by ? displayNameOf(attempt.review_approved_by) : '',
      reviewApprovedAt: attempt.review_approved_at || null,
      reviewNote: managerMode ? (attempt.review_note || '') : '',
      startedAt: attempt.started_at,
      writtenDeadlineAt: attempt.written_deadline_at ? capDeadlineIso(attempt.written_deadline_at, examRow.entry_end_at) : null,
      writtenSubmittedAt: attempt.written_submitted_at,
      writtenFrozen: Boolean(attempt.written_frozen),
      practicalStartedAt: attempt.practical_started_at,
      practicalDeadlineAt: attempt.practical_deadline_at ? capDeadlineIso(attempt.practical_deadline_at, examRow.entry_end_at) : null,
      hardDeadlineAt: examRow.entry_end_at || null,
      submittedAt: attempt.submitted_at,
      terminatedReason: attempt.terminated_reason,
      violationCount: attempt.violation_count,
      lastHeartbeatAt: attempt.last_heartbeat_at,
      gradingStatus: attempt.grading_status,
      gradedBy: managerMode ? attempt.graded_by : null,
      graderName: managerMode && attempt.graded_by ? displayNameOf(attempt.graded_by) : '',
      gradedAt: managerMode ? attempt.graded_at : null,
      graderComment: managerMode ? attempt.grader_comment : '',
      autoScore: showScores ? roundScore(attempt.auto_score) : null,
      manualScore: showScores ? roundScore(attempt.manual_score) : null,
      totalScore: showScores ? roundScore(attempt.total_score) : null,
    },
    writtenQuestions,
    practicalQuestions,
    practicalQuestionCount: qRows.filter((q) => q.section === 'practical').length,
    answers,
    files,
    events,
  };
}

// ---------------------------------------------------------------------------
// Exam creation / mutation helpers
// ---------------------------------------------------------------------------
function validateExamMetaInput(input, user, existing = null) {
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title || title.length > 160) fail(400, '请输入 1–160 字的考试名称。');
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 4000);
  const track = TRACK_PRESETS.some((t) => t.id === input.track)
    ? input.track
    : (existing?.track || 'all');

  let teamId = input.teamId !== undefined ? String(input.teamId || '').trim() : (existing?.team_id ?? '');
  if (teamId) {
    const teamRow = db.prepare("SELECT id FROM pc_teams WHERE id=? AND id<>''").get(teamId);
    if (!teamRow) fail(400, '所选分组不存在。');
  } else if (!existing && track !== 'all') {
    teamId = defaultTeamForTrack(track);
  }

  if (!canManageAllExams(user)) {
    const led = userLedOrgTeamIds(user.id);
    if (!led.length) fail(403, '只有管理员或各组组长可以创建和管理考试。');
    if (teamId && !led.includes(teamId)) fail(403, '组长只能创建或管理自己负责分组的考试。');
    if (!teamId) teamId = led[0];
  }

  const scope = input.scope === 'team_only' ? 'team_only' : (input.scope === 'all' ? 'all' : (existing?.scope || 'all'));
  if (scope === 'team_only' && !teamId) {
    fail(400, '选择「仅限所绑分组内成员」时必须绑定有效的组织分组。');
  }

  const status = ['draft', 'published', 'archived'].includes(input.status)
    ? input.status
    : (existing?.status || 'draft');
  const writtenDurationMin = Math.min(480, Math.max(1, Math.round(Number(input.writtenDurationMin ?? existing?.written_duration_min ?? 60))));
  const hasPractical = input.hasPractical !== undefined ? Boolean(input.hasPractical) : Boolean(existing ? existing.has_practical : true);
  const practicalDurationMin = hasPractical
    ? Math.min(720, Math.max(1, Math.round(Number(input.practicalDurationMin ?? existing?.practical_duration_min ?? 90))))
    : 0;
  const maxViolations = Math.min(10, Math.max(1, Math.round(Number(input.maxViolations ?? existing?.max_violations ?? 1))));
  const graceMs = Math.min(10000, Math.max(0, Math.round(Number(input.graceMs ?? existing?.grace_ms ?? 0))));
  // Candidate scores are strictly hidden system-wide (managers view scores in Scores Summary).
  const showScoreAfterSubmit = false;
  const showAnswerAfterGrade = input.showAnswerAfterGrade !== undefined
    ? Boolean(input.showAnswerAfterGrade)
    : Boolean(existing ? existing.show_answer_after_grade : false);
  const rawLangs = Array.isArray(input.allowedLanguages)
    ? input.allowedLanguages
    : parseJson(existing?.allowed_languages_json, ['c', 'python']);
  const allowedLanguages = [...new Set(rawLangs.map(normalizeLanguage).filter(Boolean))];
  if (!allowedLanguages.length) allowedLanguages.push('c', 'python');
  const { entryStartAt, entryEndAt } = normalizeExamEntryWindow(input, existing);

  return {
    title,
    description,
    teamId,
    track,
    scope,
    status,
    writtenDurationMin,
    hasPractical: Number(hasPractical),
    practicalDurationMin,
    maxViolations,
    graceMs,
    showScoreAfterSubmit: Number(showScoreAfterSubmit),
    showAnswerAfterGrade: Number(showAnswerAfterGrade),
    allowedLanguagesJson: JSON.stringify(allowedLanguages),
    entryStartAt,
    entryEndAt,
  };
}

function insertQuestionInsideTx(examId, examTrack, qInput, fallbackSortOrder) {
  const section = qInput.section === 'practical' ? 'practical' : 'written';
  const type = String(qInput.type || '').trim();
  if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
  if (section === 'written' && type === 'file_upload') {
    fail(400, '文件提交题仅支持放在实机阶段（笔试阶段禁止切屏）。');
  }
  const title = String(qInput.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
  const prompt = String(qInput.prompt ?? '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(qInput.points ?? 10))));
  const sortOrder = Number.isFinite(Number(qInput.sortOrder)) ? Math.round(Number(qInput.sortOrder)) : fallbackSortOrder;
  const config = normalizeQuestionConfig(type, qInput.config, examTrack);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO exam_questions(id, exam_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, examId, section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM exam_questions WHERE id=?').get(id);
}

function createExamWithOptionalQuestions(user, input) {
  const meta = validateExamMetaInput(input, user, null);
  const examId = randomUUID();
  const at = now();
  runTx(() => {
    db.prepare(`
      INSERT INTO exams(
        id, title, description, team_id, track, scope, status,
        written_duration_min, has_practical, practical_duration_min,
        max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
        allowed_languages_json, entry_start_at, entry_end_at, created_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      examId, meta.title, meta.description, meta.teamId, meta.track, meta.scope, meta.status,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, meta.entryStartAt, meta.entryEndAt, user.id, at, at,
    );
    const questions = Array.isArray(input.questions) ? input.questions : [];
    let writtenOrder = 1;
    let practicalOrder = 1;
    for (const q of questions) {
      const order = q?.section === 'practical' ? practicalOrder++ : writtenOrder++;
      insertQuestionInsideTx(examId, meta.track, q, order);
    }
  });
  return db.prepare('SELECT * FROM exams WHERE id=?').get(examId);
}

// ---------------------------------------------------------------------------
// Paper library helpers (decoupled from published exam sessions)
// ---------------------------------------------------------------------------
function hydratePaperSummary(paperRow, user) {
  const counts = db.prepare(`
    SELECT section, COUNT(*) AS count, COALESCE(SUM(points), 0) AS points
    FROM exam_paper_questions WHERE paper_id=? GROUP BY section
  `).all(paperRow.id);
  const writtenStat = counts.find((c) => c.section === 'written') || { count: 0, points: 0 };
  const practicalStat = counts.find((c) => c.section === 'practical') || { count: 0, points: 0 };
  const linkedRows = db.prepare('SELECT * FROM exams WHERE paper_id=? ORDER BY created_at DESC').all(paperRow.id);
  const publishedExams = linkedRows
    .filter((ex) => canManageExam(user, ex))
    .map((ex) => ({
      id: ex.id,
      title: ex.title,
      status: ex.status,
      entryStartAt: ex.entry_start_at || null,
      entryEndAt: ex.entry_end_at || null,
      createdAt: ex.created_at,
    }));

  return {
    id: paperRow.id,
    title: paperRow.title,
    description: paperRow.description,
    teamId: paperRow.team_id,
    track: paperRow.track,
    trackLabel: trackLabelFor(paperRow.track, paperRow.team_id),
    scope: paperRow.scope,
    writtenDurationMin: paperRow.written_duration_min,
    hasPractical: Boolean(paperRow.has_practical),
    practicalDurationMin: paperRow.practical_duration_min,
    maxViolations: paperRow.max_violations,
    graceMs: paperRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(paperRow.show_answer_after_grade),
    allowedLanguages: parseJson(paperRow.allowed_languages_json, ['c', 'python']),
    writtenCount: Number(writtenStat.count || 0),
    writtenPoints: roundScore(writtenStat.points),
    practicalCount: Number(practicalStat.count || 0),
    practicalPoints: roundScore(practicalStat.points),
    totalPoints: roundScore(Number(writtenStat.points || 0) + Number(practicalStat.points || 0)),
    publishedCount: publishedExams.length,
    publishedExams,
    createdBy: paperRow.created_by,
    creatorName: displayNameOf(paperRow.created_by),
    createdAt: paperRow.created_at,
    updatedAt: paperRow.updated_at,
    canManage: true,
  };
}

function hydratePaperQuestions(paperId) {
  const qRows = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(paperId);
  const assetRows = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(paperId);
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }
  const assetUrlPrefix = `/api/exams/papers/${encodeURIComponent(paperId)}/assets`;
  return qRows.map((q) => hydrateQuestion(q, {
    managerMode: true,
    assets: assetsByQ.get(q.id) || [],
    assetUrlPrefix,
  }));
}

function insertPaperQuestionInsideTx(paperId, paperTrack, qInput, fallbackSortOrder) {
  const section = qInput.section === 'practical' ? 'practical' : 'written';
  const type = String(qInput.type || '').trim();
  if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
  if (section === 'written' && type === 'file_upload') {
    fail(400, '文件提交题仅支持放在实机阶段（笔试阶段禁止切屏）。');
  }
  const title = String(qInput.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
  const prompt = String(qInput.prompt ?? '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(qInput.points ?? 10))));
  const sortOrder = Number.isFinite(Number(qInput.sortOrder)) ? Math.round(Number(qInput.sortOrder)) : fallbackSortOrder;
  const config = normalizeQuestionConfig(type, qInput.config, paperTrack);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO exam_paper_questions(id, paper_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, paperId, section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM exam_paper_questions WHERE id=?').get(id);
}

function createPaperWithOptionalQuestions(user, input) {
  const meta = validateExamMetaInput({ ...input, status: 'draft' }, user, null);
  const paperId = randomUUID();
  const at = now();
  runTx(() => {
    db.prepare(`
      INSERT INTO exam_papers(
        id, title, description, team_id, track, scope,
        written_duration_min, has_practical, practical_duration_min,
        max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
        allowed_languages_json, created_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      paperId, meta.title, meta.description, meta.teamId, meta.track, meta.scope,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, user.id, at, at,
    );
    const questions = Array.isArray(input.questions) ? input.questions : [];
    let writtenOrder = 1;
    let practicalOrder = 1;
    for (const q of questions) {
      const order = q?.section === 'practical' ? practicalOrder++ : writtenOrder++;
      insertPaperQuestionInsideTx(paperId, meta.track, q, order);
    }
  });
  return db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
}

function assertPaperManageableInsideTx(user, paperId) {
  const latestPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
  if (!latestPaper) fail(404, '找不到该试卷。');
  if (!canManageExam(user, latestPaper)) {
    fail(403, '试卷归属或组长权限已变更，无权操作该试卷。');
  }
  return latestPaper;
}

async function publishExamFromPaper(user, paperRow, input = {}) {
  const savePaperFirst = Boolean(input.savePaperFirst);
  // Pre-validate user input (including admission window) before copying attachment files on disk.
  normalizeExamEntryWindow(input, null);
  const prePaperMeta = savePaperFirst
    ? validateExamMetaInput({ ...(input.paperMeta || input), status: 'draft' }, user, paperRow)
    : null;
  const preQuestions = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(paperRow.id);
  const preHasPractical = prePaperMeta
    ? Boolean(prePaperMeta.hasPractical)
    : (input.hasPractical !== undefined && !savePaperFirst ? Boolean(input.hasPractical) : Boolean(paperRow.has_practical));
  const preWrittenCount = preQuestions.filter((q) => q.section === 'written').length;
  if (!preQuestions.length || (!preHasPractical && preWrittenCount === 0)) {
    fail(400, !preQuestions.length
      ? '该试卷尚未添加任何题目，请先添加题目后再发布考试。'
      : '已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
  }

  const preAssets = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(paperRow.id);
  const newExamId = randomUUID();
  const assetDir = join(examFilesRoot, 'assets', newExamId);
  const copiedAssetMap = new Map();
  let committed = false;

  try {
    if (preAssets.length) {
      await mkdir(assetDir, { recursive: true });
      for (const a of preAssets) {
        const newAssetId = randomUUID();
        const storageName = `assets/${newExamId}/${newAssetId}.bin`;
        const srcPath = join(examFilesRoot, a.storage_name);
        const dstPath = join(examFilesRoot, storageName);
        try {
          await copyFile(srcPath, dstPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            fail(409, `题目参考附件「${a.original_name}」在磁盘上缺失，请重新上传后再发布。`);
          }
          throw err;
        }
        copiedAssetMap.set(a.id, { newAssetId, storageName });
      }
    }

    const { createdExam, updatedPaper, usedAssetIds } = runTx(() => {
      const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
      const paperMeta = savePaperFirst
        ? validateExamMetaInput({ ...(input.paperMeta || input), status: 'draft' }, user, latestPaper)
        : null;
      const baseRow = paperMeta
        ? {
            ...latestPaper,
            title: paperMeta.title,
            description: paperMeta.description,
            team_id: paperMeta.teamId,
            track: paperMeta.track,
            scope: paperMeta.scope,
            written_duration_min: paperMeta.writtenDurationMin,
            has_practical: paperMeta.hasPractical,
            practical_duration_min: paperMeta.practicalDurationMin,
            max_violations: paperMeta.maxViolations,
            grace_ms: paperMeta.graceMs,
            show_score_after_submit: paperMeta.showScoreAfterSubmit,
            show_answer_after_grade: paperMeta.showAnswerAfterGrade,
            allowed_languages_json: paperMeta.allowedLanguagesJson,
          }
        : latestPaper;

      const examTitleOverride = input.examTitle !== undefined
        ? String(input.examTitle || '').trim()
        : (input.title !== undefined && !savePaperFirst ? String(input.title || '').trim() : '');
      const examMeta = validateExamMetaInput({
        ...(savePaperFirst ? {
          unlimitedEntryTime: input.unlimitedEntryTime,
          entryStartAt: input.entryStartAt,
          entryEndAt: input.entryEndAt,
        } : input),
        title: examTitleOverride || baseRow.title,
        status: 'published',
      }, user, baseRow);

      const txQuestions = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(latestPaper.id);
      const txWrittenCount = txQuestions.filter((q) => q.section === 'written').length;
      if (!txQuestions.length) {
        fail(400, '该试卷尚未添加任何题目，请先添加题目后再发布考试。');
      }
      if (!examMeta.hasPractical && txWrittenCount === 0) {
        fail(400, '已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
      }

      const txAssets = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(latestPaper.id);
      for (const a of txAssets) {
        if (!copiedAssetMap.has(a.id)) {
          fail(409, '试卷参考附件正在变更，请重新点击发布。');
        }
      }
      const at = now();
      if (paperMeta) {
        db.prepare(`
          UPDATE exam_papers SET
            title=?, description=?, team_id=?, track=?, scope=?,
            written_duration_min=?, has_practical=?, practical_duration_min=?,
            max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
            allowed_languages_json=?, updated_at=?
          WHERE id=?
        `).run(
          paperMeta.title, paperMeta.description, paperMeta.teamId, paperMeta.track, paperMeta.scope,
          paperMeta.writtenDurationMin, paperMeta.hasPractical, paperMeta.practicalDurationMin,
          paperMeta.maxViolations, paperMeta.graceMs, paperMeta.showScoreAfterSubmit, paperMeta.showAnswerAfterGrade,
          paperMeta.allowedLanguagesJson, at, latestPaper.id,
        );
      }

      db.prepare(`
        INSERT INTO exams(
          id, paper_id, title, description, team_id, track, scope, status,
          written_duration_min, has_practical, practical_duration_min,
          max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
          allowed_languages_json, entry_start_at, entry_end_at, created_by, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        newExamId, latestPaper.id, examMeta.title, examMeta.description, examMeta.teamId, examMeta.track, examMeta.scope, 'published',
        examMeta.writtenDurationMin, examMeta.hasPractical, examMeta.practicalDurationMin,
        examMeta.maxViolations, examMeta.graceMs, examMeta.showScoreAfterSubmit, examMeta.showAnswerAfterGrade,
        examMeta.allowedLanguagesJson, examMeta.entryStartAt, examMeta.entryEndAt, user.id, at, at,
      );

      const qIdMap = new Map();
      const insQ = db.prepare(`
        INSERT INTO exam_questions(id, exam_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const q of txQuestions) {
        const newQId = randomUUID();
        qIdMap.set(q.id, newQId);
        insQ.run(newQId, newExamId, q.section, q.sort_order, q.type, q.title, q.prompt, q.points, q.config_json, at, at);
      }

      const insA = db.prepare(`
        INSERT INTO exam_question_assets(id, exam_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const usedIds = new Set();
      for (const a of txAssets) {
        const mappedQId = qIdMap.get(a.question_id);
        const copied = copiedAssetMap.get(a.id);
        if (!mappedQId || !copied) continue;
        usedIds.add(a.id);
        insA.run(
          copied.newAssetId, newExamId, mappedQId, a.original_name, a.ext,
          a.mime_type, a.size_bytes, a.sha256, copied.storageName, user.id, at,
        );
      }

      return {
        createdExam: db.prepare('SELECT * FROM exams WHERE id=?').get(newExamId),
        updatedPaper: db.prepare('SELECT * FROM exam_papers WHERE id=?').get(latestPaper.id),
        usedAssetIds: usedIds,
      };
    });
    committed = true;

    // Clean up any pre-copied files whose source asset was concurrently removed before commit.
    for (const [srcAssetId, copied] of copiedAssetMap.entries()) {
      if (!usedAssetIds.has(srcAssetId)) {
        await rm(join(examFilesRoot, copied.storageName), { force: true }).catch(() => {});
      }
    }

    return {
      exam: hydrateExamSummary(createdExam, user),
      paper: hydratePaperSummary(updatedPaper, user),
    };
  } catch (error) {
    if (!committed && copiedAssetMap.size) {
      await rm(assetDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

async function saveExamAsPaper(user, examRow, input = {}) {
  const preAssets = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(examRow.id);
  const newPaperId = randomUUID();
  const assetDir = join(examFilesRoot, 'paper-assets', newPaperId);
  const copiedAssetMap = new Map();
  let committed = false;

  try {
    if (preAssets.length) {
      await mkdir(assetDir, { recursive: true });
      for (const a of preAssets) {
        const newAssetId = randomUUID();
        const storageName = `paper-assets/${newPaperId}/${newAssetId}.bin`;
        const srcPath = join(examFilesRoot, a.storage_name);
        const dstPath = join(examFilesRoot, storageName);
        try {
          await copyFile(srcPath, dstPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            fail(409, `题目参考附件「${a.original_name}」在磁盘上缺失，无法保存为试卷。`);
          }
          throw err;
        }
        copiedAssetMap.set(a.id, { newAssetId, storageName });
      }
    }

    const { createdPaper, usedAssetIds } = runTx(() => {
      const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
      if (!latestExam) fail(404, '找不到该考试。');
      if (!canManageExam(user, latestExam)) fail(403, '无权将该考试保存为试卷。');
      const paperTitle = String(input.title ?? latestExam.title ?? '').trim() || latestExam.title;
      const meta = validateExamMetaInput({ ...input, title: paperTitle, status: 'draft' }, user, latestExam);
      const txQuestions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(latestExam.id);
      const txAssets = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(latestExam.id);
      for (const a of txAssets) {
        if (!copiedAssetMap.has(a.id)) fail(409, '考试参考附件正在变更，请重试。');
      }
      const at = now();
      db.prepare(`
        INSERT INTO exam_papers(
          id, title, description, team_id, track, scope,
          written_duration_min, has_practical, practical_duration_min,
          max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
          allowed_languages_json, created_by, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        newPaperId, meta.title, meta.description, meta.teamId, meta.track, meta.scope,
        meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
        meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
        meta.allowedLanguagesJson, user.id, at, at,
      );

      const qIdMap = new Map();
      const insQ = db.prepare(`
        INSERT INTO exam_paper_questions(id, paper_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const q of txQuestions) {
        const newQId = randomUUID();
        qIdMap.set(q.id, newQId);
        insQ.run(newQId, newPaperId, q.section, q.sort_order, q.type, q.title, q.prompt, q.points, q.config_json, at, at);
      }

      const insA = db.prepare(`
        INSERT INTO exam_paper_assets(id, paper_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const usedIds = new Set();
      for (const a of txAssets) {
        const mappedQId = qIdMap.get(a.question_id);
        const copied = copiedAssetMap.get(a.id);
        if (!mappedQId || !copied) continue;
        usedIds.add(a.id);
        insA.run(
          copied.newAssetId, newPaperId, mappedQId, a.original_name, a.ext,
          a.mime_type, a.size_bytes, a.sha256, copied.storageName, user.id, at,
        );
      }

      const hasLiveSource = Boolean(
        latestExam.paper_id && db.prepare('SELECT 1 FROM exam_papers WHERE id=?').get(latestExam.paper_id),
      );
      if (!hasLiveSource) {
        db.prepare('UPDATE exams SET paper_id=? WHERE id=?').run(newPaperId, latestExam.id);
      }
      return {
        createdPaper: db.prepare('SELECT * FROM exam_papers WHERE id=?').get(newPaperId),
        usedAssetIds: usedIds,
      };
    });
    committed = true;

    for (const [srcAssetId, copied] of copiedAssetMap.entries()) {
      if (!usedAssetIds.has(srcAssetId)) {
        await rm(join(examFilesRoot, copied.storageName), { force: true }).catch(() => {});
      }
    }

    return hydratePaperSummary(createdPaper, user);
  } catch (error) {
    if (!committed && copiedAssetMap.size) {
      await rm(assetDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Export helpers (ZIP & CSV)
// ---------------------------------------------------------------------------
function csvEscape(value) {
  let text = String(value ?? '');
  if (/^[=+@\t\r-]/.test(text)) text = "'" + text;
  return `"${text.replaceAll('"', '""')}"`;
}

function safeZipSegment(text) {
  return String(text || 'item')
    .replace(/[\\/:*?"<>|\r\n\0]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 80) || 'item';
}

async function streamAttemptZip(res, examRow, attempts) {
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC').all(examRow.id);
  const qMap = new Map(questions.map((q) => [q.id, q]));
  const users = userSummaryMap(attempts.map((a) => a.user_id));

  // Verify every referenced file exists BEFORE sending ZIP headers.
  const entriesToAdd = [];
  const missingNames = [];
  const buffersToAdd = [];

  for (const attempt of attempts) {
    const u = users.get(attempt.user_id) || { username: `user${attempt.user_id}`, name: displayNameOf(attempt.user_id) };
    const prefix = attempts.length === 1
      ? ''
      : `${safeZipSegment(`${u.name}_${u.username}`)}/`;

    const answers = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attempt.id);
    const files = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? ORDER BY created_at ASC').all(attempt.id);

    const summaryLines = [
      `考试名称：${examRow.title}`,
      `考生：${u.name} (@${u.username})`,
      `状态：${attempt.status}${attempt.terminated_reason ? `（${attempt.terminated_reason}）` : ''}`,
      `开考时间：${attempt.started_at}`,
      `笔试冻结时间：${attempt.written_submitted_at || '—'}`,
      `交卷时间：${attempt.submitted_at || '—'}`,
      `违纪次数：${attempt.violation_count}`,
      `客观分：${roundScore(attempt.auto_score)} | 主观分：${roundScore(attempt.manual_score)} | 总分：${roundScore(attempt.total_score)}`,
      '',
      '--- 答题记录 ---',
    ];

    for (const a of answers) {
      const q = qMap.get(a.question_id);
      if (!q) continue;
      const ans = parseJson(a.answer_json, {});
      summaryLines.push(`\n[${q.section === 'practical' ? '实机' : '笔试'}] ${q.title} (${q.points}分)`);
      if (q.type === 'code' && typeof ans.code === 'string' && ans.code.trim()) {
        const ext = normalizeLanguage(ans.language) === 'python' ? 'py' : 'c';
        const codeFileName = `${prefix}code/${safeZipSegment(`${q.section}_${q.sort_order}_${q.title}`)}.${ext}`;
        buffersToAdd.push({ name: codeFileName, buffer: Buffer.from(ans.code, 'utf8') });
        summaryLines.push(`代码文件已导出：${codeFileName}（语言：${ans.language || 'c'}，自动分：${roundScore(a.auto_score)}）`);
      } else {
        summaryLines.push(`作答：${JSON.stringify(ans)}`);
      }
      if (a.grader_note) summaryLines.push(`评语：${a.grader_note}`);
    }

    buffersToAdd.push({ name: `${prefix}summary.txt`, buffer: Buffer.from(summaryLines.join('\n') + '\n', 'utf8') });

    const usedNames = new Set();
    for (const f of files) {
      const fullPath = join(examFilesRoot, f.storage_name);
      let info;
      try {
        info = await stat(fullPath);
      } catch {
        missingNames.push(`${u.name}/${f.original_name}`);
        continue;
      }
      const q = qMap.get(f.question_id);
      const qFolder = q ? safeZipSegment(`Q${q.sort_order}_${q.title}`) : 'files';
      let entryName = `${prefix}files/${qFolder}/${sanitizeFileName(f.original_name)}`;
      if (usedNames.has(entryName)) {
        entryName = `${prefix}files/${qFolder}/${f.id.slice(0, 8)}_${sanitizeFileName(f.original_name)}`;
      }
      usedNames.add(entryName);
      entriesToAdd.push({ fullPath, entryName, size: info.size });
    }
  }

  if (missingNames.length) {
    fail(409, `无法导出完整实机包，以下提交文件已从磁盘缺失：${missingNames.slice(0, 5).join('、')}${missingNames.length > 5 ? ' 等' : ''}`);
  }
  if (res.destroyed) return;

  const zip = new ZipFile();
  const activeStreams = new Set();
  zip.outputStream.on('error', () => {});
  const abort = () => {
    for (const s of activeStreams) s.destroy();
    zip.outputStream.destroy();
  };
  res.once('close', abort);
  zip.outputStream.on('error', () => {});
  zip.on('error', (error) => zip.outputStream.destroy(error));

  try {
    const zipName = `${safeZipSegment(examRow.title)}_${attempts.length === 1 ? 'submission' : 'all_submissions'}.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition('attachment', zipName, 'exam-submissions.zip'),
    });

    for (const item of buffersToAdd) {
      zip.addBuffer(item.buffer, item.name);
    }
    for (const entry of entriesToAdd) {
      zip.addReadStreamLazy(entry.entryName, { size: entry.size }, (callback) => {
        if (res.destroyed) return callback(new Error('下载已取消。'));
        const stream = createReadStream(entry.fullPath);
        activeStreams.add(stream);
        stream.once('close', () => activeStreams.delete(stream));
        stream.once('error', (error) => zip.outputStream.destroy(error));
        callback(null, stream);
      });
    }

    const done = pipeline(zip.outputStream, res);
    zip.end();
    await done;
  } finally {
    res.off('close', abort);
    abort();
  }
}

// ---------------------------------------------------------------------------
// Main Router: /api/exams/*
// ---------------------------------------------------------------------------
export async function examsApi(req, res, pathname, params) {
  const method = req.method;
  const mutate = !['GET', 'HEAD'].includes(method);
  const user = requireExamUser(req, mutate);

  // 1. Runtime capabilities (sanitized — never leaks internal URLs or binary paths)
  if (pathname === '/api/exams/runtime' && method === 'GET') {
    return json(res, {
      runner: getPublicRunnerCapabilities(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      limits: {
        maxFileBytes: MAX_EXAM_FILE_BYTES,
        maxAttemptTotalFileBytes: MAX_ATTEMPT_TOTAL_FILE_BYTES,
        maxAttemptFileCount: MAX_ATTEMPT_FILE_COUNT,
        maxQuestionAssetBytes: MAX_QUESTION_ASSET_BYTES,
      },
    });
  }

  // 2. List exams / Create exam
  if (pathname === '/api/exams') {
    if (method === 'GET') {
      const trackFilter = params.get('track') || '';
      const statusFilter = params.get('status') || '';
      const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
      const myAttempts = db.prepare('SELECT * FROM exam_attempts WHERE user_id=? AND is_active=1').all(user.id);
      const attemptByExam = new Map(myAttempts.map((a) => [a.exam_id, a]));
      const myGradingTasks = listMyGradingTasks(user);
      const canManageAny = canCreateExam(user);

      const visible = [];
      let pendingApprovalTotal = 0;
      let ungradedApprovedTotal = 0;
      for (const exam of allExams) {
        const manage = canManageExam(user, exam);
        if (!manage && !canTakeExam(user, exam)) continue;
        const summary = hydrateExamSummary(exam, user, attemptByExam.get(exam.id) || null);
        if (manage && summary.stats) {
          pendingApprovalTotal += Number(summary.stats.pendingApproval || 0);
          ungradedApprovedTotal += Number(summary.stats.ungradedApproved || 0);
        }
        if (trackFilter && trackFilter !== 'all' && exam.track !== trackFilter) continue;
        if (statusFilter && exam.status !== statusFilter) continue;
        visible.push(summary);
      }

      const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
      const approvalPendingCount = canManageAny ? pendingApprovalTotal : 0;
      const gradingPendingCount = (canManageAny ? ungradedApprovedTotal : 0) + openGradingTasksCount;
      return json(res, {
        serverNow: now(),
        exams: visible,
        myGradingTasks,
        teams: listCanonicalTeams(),
        tracks: TRACK_PRESETS,
        filePresets: FILE_PRESETS,
        runner: getPublicRunnerCapabilities(),
        permissions: {
          canCreate: canManageAny,
          canManageAll: canManageAllExams(user),
          canManageAny,
          canAccessAuthor: canManageAny,
          canAccessApproval: canManageAny,
          canAccessGrading: canManageAny || myGradingTasks.length > 0,
          canAccessScores: canManageAny,
          canAccessReview: canManageAny || myGradingTasks.length > 0,
          hasAssignedGradingTasks: myGradingTasks.length > 0,
          pendingApprovalTotal: approvalPendingCount,
          ungradedApprovedTotal: canManageAny ? ungradedApprovedTotal : 0,
          openGradingTasksCount,
          approvalPendingCount,
          gradingPendingCount,
          reviewPendingCount: approvalPendingCount + openGradingTasksCount,
          ledTeamIds: userLedOrgTeamIds(user.id),
        },
      });
    }
    if (method === 'POST') {
      if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以创建考试。');
      const input = await body(req, 4 * 1024 * 1024);
      if (isGitpolarAndroidRequest(req) && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
        fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
      }
      const created = createExamWithOptionalQuestions(user, input);
      return json(res, { exam: hydrateExamSummary(created, user) }, 201);
    }
  }

  // 2a. Question Authoring Center (STRICT gate: ONLY Admin & Group Leaders — independent Paper Library!)
  if (pathname === '/api/exams/author-center' && method === 'GET') {
    const canManageAny = canCreateExam(user);
    if (!canManageAny) {
      fail(403, '只有管理员和组长才能进入编写试题。');
    }
    const papers = [];
    const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
    for (const paper of allPapers) {
      if (!canManageExam(user, paper)) continue;
      papers.push(hydratePaperSummary(paper, user));
    }
    let pendingApprovalTotal = 0;
    let ungradedApprovedTotal = 0;
    const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
    for (const exam of allExams) {
      if (!canManageExam(user, exam)) continue;
      const summary = hydrateExamSummary(exam, user, null);
      pendingApprovalTotal += Number(summary.stats?.pendingApproval || 0);
      ungradedApprovedTotal += Number(summary.stats?.ungradedApproved || 0);
    }
    const myGradingTasks = listMyGradingTasks(user);
    const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
    return json(res, {
      papers,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      permissions: {
        canCreate: true,
        canManageAll: canManageAllExams(user),
        canManageAny: true,
        canAccessAuthor: true,
        canAccessApproval: true,
        canAccessGrading: true,
        canAccessScores: true,
        canAccessReview: true,
        hasAssignedGradingTasks: myGradingTasks.length > 0,
        pendingApprovalTotal,
        ungradedApprovedTotal,
        openGradingTasksCount,
        approvalPendingCount: pendingApprovalTotal,
        gradingPendingCount: ungradedApprovedTotal + openGradingTasksCount,
        reviewPendingCount: pendingApprovalTotal + openGradingTasksCount,
        ledTeamIds: userLedOrgTeamIds(user.id),
      },
    });
  }

  // 2a-1. Paper Library CRUD & Publishing: /api/exams/papers[...]
  if (pathname === '/api/exams/papers') {
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
    if (method === 'GET') {
      const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
      const papers = allPapers.filter((p) => canManageExam(user, p)).map((p) => hydratePaperSummary(p, user));
      return json(res, { papers, teams: listCanonicalTeams(), tracks: TRACK_PRESETS, filePresets: FILE_PRESETS });
    }
    if (method === 'POST') {
      const input = await body(req, 4 * 1024 * 1024);
      const created = createPaperWithOptionalQuestions(user, input);
      return json(res, { paper: hydratePaperSummary(created, user) }, 201);
    }
  }

  if (pathname === '/api/exams/papers/import' && method === 'POST') {
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
    const input = await body(req, 4 * 1024 * 1024);
    const created = createPaperWithOptionalQuestions(user, input);
    return json(res, {
      paper: hydratePaperSummary(created, user),
      questions: hydratePaperQuestions(created.id),
    }, 201);
  }

  const paperMatch = pathname.match(/^\/api\/exams\/papers\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (paperMatch) {
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以访问试卷库。');
    const paperId = paperMatch[1];
    const sub = paperMatch[2] || '';
    const paperRow = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
    if (!paperRow) fail(404, '找不到该试卷。');
    if (!canManageExam(user, paperRow)) fail(403, '只有管理员或本组组长可以管理该试卷。');

    if (!sub && method === 'GET') {
      return json(res, {
        paper: hydratePaperSummary(paperRow, user),
        questions: hydratePaperQuestions(paperRow.id),
      });
    }

    if (!sub && method === 'PATCH') {
      const input = await body(req);
      const meta = validateExamMetaInput({ ...input, status: 'draft' }, user, paperRow);
      const at = now();
      const updated = runTx(() => {
        const latestPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperRow.id);
        if (!latestPaper) fail(404, '找不到该试卷。');
        if (!canManageExam(user, latestPaper)) fail(403, '试卷归属或组长权限已变更，无权修改该试卷。');
        db.prepare(`
          UPDATE exam_papers SET
            title=?, description=?, team_id=?, track=?, scope=?,
            written_duration_min=?, has_practical=?, practical_duration_min=?,
            max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
            allowed_languages_json=?, updated_at=?
          WHERE id=?
        `).run(
          meta.title, meta.description, meta.teamId, meta.track, meta.scope,
          meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
          meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
          meta.allowedLanguagesJson, at, latestPaper.id,
        );
        return db.prepare('SELECT * FROM exam_papers WHERE id=?').get(latestPaper.id);
      });
      return json(res, { paper: hydratePaperSummary(updated, user) });
    }

    if (!sub && method === 'DELETE') {
      const assetPaths = runTx(() => {
        const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
        const pList = db.prepare('SELECT storage_name FROM exam_paper_assets WHERE paper_id=?').all(latestPaper.id).map((r) => r.storage_name);
        db.prepare('DELETE FROM exam_papers WHERE id=?').run(latestPaper.id);
        return pList;
      });
      await rm(join(examFilesRoot, 'paper-assets', paperRow.id), { recursive: true, force: true }).catch(() => {});
      for (const storageName of assetPaths) {
        await rm(join(examFilesRoot, storageName), { force: true }).catch(() => {});
      }
      return json(res, { ok: true });
    }

    if (sub === 'export' && method === 'GET') {
      const qRows = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(paperRow.id);
      return json(res, {
        title: paperRow.title,
        description: paperRow.description,
        track: paperRow.track,
        teamId: paperRow.team_id,
        scope: paperRow.scope,
        writtenDurationMin: paperRow.written_duration_min,
        hasPractical: Boolean(paperRow.has_practical),
        practicalDurationMin: paperRow.practical_duration_min,
        maxViolations: paperRow.max_violations,
        graceMs: paperRow.grace_ms,
        showScoreAfterSubmit: false,
        showAnswerAfterGrade: Boolean(paperRow.show_answer_after_grade),
        allowedLanguages: parseJson(paperRow.allowed_languages_json, ['c', 'python']),
        questions: qRows.map((q) => ({
          section: q.section,
          sortOrder: q.sort_order,
          type: q.type,
          title: q.title,
          prompt: q.prompt,
          points: roundScore(q.points),
          config: parseJson(q.config_json, {}),
        })),
      });
    }

    if (sub === 'publish' && method === 'POST') {
      const input = await body(req);
      if (isGitpolarAndroidRequest(req) && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
        fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
      }
      const published = await publishExamFromPaper(user, paperRow, input);
      return json(res, published, 201);
    }

    const paperAssetGetMatch = sub.match(/^assets\/([a-f0-9-]+)$/);
    if (paperAssetGetMatch && (method === 'GET' || method === 'HEAD')) {
      const assetRow = db.prepare('SELECT * FROM exam_paper_assets WHERE id=? AND paper_id=?').get(paperAssetGetMatch[1], paperRow.id);
      if (!assetRow) fail(404, '找不到题目参考附件。');
      return streamStoredFile(req, res, join(examFilesRoot, assetRow.storage_name), assetRow.original_name);
    }

    if (sub === 'questions' && method === 'POST') {
      const input = await body(req, 1024 * 1024);
      const section = input.section === 'practical' ? 'practical' : 'written';
      const inserted = runTx(() => {
        const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
        const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM exam_paper_questions WHERE paper_id=? AND section=?').get(latestPaper.id, section).m;
        const q = insertPaperQuestionInsideTx(latestPaper.id, latestPaper.track, input, Number(maxOrder) + 1);
        db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(now(), latestPaper.id);
        return q;
      });
      return json(res, {
        question: hydrateQuestion(inserted, {
          managerMode: true,
          assetUrlPrefix: `/api/exams/papers/${encodeURIComponent(paperRow.id)}/assets`,
        }),
      }, 201);
    }

    if (sub === 'questions/reorder' && method === 'POST') {
      const input = await body(req);
      const section = input.section === 'practical' ? 'practical' : 'written';
      const ids = Array.isArray(input.questionIds) ? input.questionIds : [];
      runTx(() => {
        const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
        const stmt = db.prepare('UPDATE exam_paper_questions SET sort_order=?, updated_at=? WHERE id=? AND paper_id=? AND section=?');
        const at = now();
        ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, latestPaper.id, section));
        db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(at, latestPaper.id);
      });
      return json(res, { ok: true });
    }

    const pAssetUploadMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets$/);
    if (pAssetUploadMatch && method === 'POST') {
      const q = db.prepare('SELECT * FROM exam_paper_questions WHERE id=? AND paper_id=?').get(pAssetUploadMatch[1], paperRow.id);
      if (!q) fail(404, '找不到该题目。');
      await mkdir(join(examFilesRoot, 'paper-assets', paperRow.id), { recursive: true });
      const assetId = randomUUID();
      const tmpPath = join(examFilesRoot, 'paper-assets', paperRow.id, `.tmp-${assetId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        maxFileBytes: MAX_QUESTION_ASSET_BYTES,
        allowedFields: new Set(),
      });
      const ext = extractFileExt(parsed.fileName);
      if (BLOCKED_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(400, '不允许上传可执行程序作为题目附件，请打包为 ZIP。');
      }
      const storageName = `paper-assets/${paperRow.id}/${assetId}.bin`;
      const finalPath = join(examFilesRoot, storageName);
      let committed = false;
      try {
        await rename(tmpPath, finalPath);
        const at = now();
        runTx(() => {
          const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
          const latestQ = db.prepare('SELECT id FROM exam_paper_questions WHERE id=? AND paper_id=?').get(q.id, latestPaper.id);
          if (!latestQ) fail(404, '找不到该题目。');
          db.prepare(`
            INSERT INTO exam_paper_assets(id, paper_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(assetId, latestPaper.id, latestQ.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, user.id, at);
          db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(at, latestPaper.id);
        });
        committed = true;
        return json(res, {
          asset: {
            id: assetId,
            name: parsed.fileName,
            sizeBytes: parsed.sizeBytes,
            ext,
            url: `/api/exams/papers/${encodeURIComponent(paperRow.id)}/assets/${encodeURIComponent(assetId)}`,
            createdAt: at,
          },
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        if (!committed) {
          await rm(finalPath, { force: true }).catch(() => {});
        }
        throw error;
      }
    }

    const pAssetDelMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets\/([a-f0-9-]+)$/);
    if (pAssetDelMatch && method === 'DELETE') {
      const deletedStorage = runTx(() => {
        const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
        const assetRow = db.prepare('SELECT * FROM exam_paper_assets WHERE id=? AND question_id=? AND paper_id=?')
          .get(pAssetDelMatch[2], pAssetDelMatch[1], latestPaper.id);
        if (!assetRow) fail(404, '找不到该附件。');
        db.prepare('DELETE FROM exam_paper_assets WHERE id=?').run(assetRow.id);
        db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(now(), latestPaper.id);
        return assetRow.storage_name;
      });
      await rm(join(examFilesRoot, deletedStorage), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    const pqItemMatch = sub.match(/^questions\/([a-f0-9-]+)$/);
    if (pqItemMatch) {
      const existingQ = db.prepare('SELECT * FROM exam_paper_questions WHERE id=? AND paper_id=?').get(pqItemMatch[1], paperRow.id);
      if (!existingQ) fail(404, '找不到该题目。');
      if (method === 'PATCH') {
        const input = await body(req, 1024 * 1024);
        const { updatedQ, assets } = runTx(() => {
          const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
          const curQ = db.prepare('SELECT * FROM exam_paper_questions WHERE id=? AND paper_id=?').get(existingQ.id, latestPaper.id);
          if (!curQ) fail(404, '找不到该题目。');
          const section = input.section !== undefined ? (input.section === 'practical' ? 'practical' : 'written') : curQ.section;
          const type = input.type !== undefined ? String(input.type).trim() : curQ.type;
          if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
          if (section === 'written' && type === 'file_upload') fail(400, '文件提交题仅支持放在实机阶段。');
          const title = String(input.title ?? curQ.title).trim();
          if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
          const prompt = String(input.prompt ?? curQ.prompt).trim().slice(0, 20000);
          const points = roundScore(Math.min(1000, Math.max(0, Number(input.points ?? curQ.points))));
          const sortOrder = input.sortOrder !== undefined ? Math.round(Number(input.sortOrder)) : curQ.sort_order;
          const config = input.config !== undefined
            ? normalizeQuestionConfig(type, input.config, latestPaper.track)
            : parseJson(curQ.config_json, {});
          const at = now();
          db.prepare(`
            UPDATE exam_paper_questions
            SET section=?, sort_order=?, type=?, title=?, prompt=?, points=?, config_json=?, updated_at=?
            WHERE id=?
          `).run(section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, curQ.id);
          db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(at, latestPaper.id);
          return {
            updatedQ: db.prepare('SELECT * FROM exam_paper_questions WHERE id=?').get(curQ.id),
            assets: db.prepare('SELECT * FROM exam_paper_assets WHERE question_id=? ORDER BY created_at ASC').all(curQ.id),
          };
        });
        return json(res, {
          question: hydrateQuestion(updatedQ, {
            managerMode: true,
            assets,
            assetUrlPrefix: `/api/exams/papers/${encodeURIComponent(paperRow.id)}/assets`,
          }),
        });
      }
      if (method === 'DELETE') {
        const assets = runTx(() => {
          const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
          const curQ = db.prepare('SELECT id FROM exam_paper_questions WHERE id=? AND paper_id=?').get(existingQ.id, latestPaper.id);
          if (!curQ) fail(404, '找不到该题目。');
          const list = db.prepare('SELECT storage_name FROM exam_paper_assets WHERE question_id=?').all(curQ.id);
          db.prepare('DELETE FROM exam_paper_questions WHERE id=?').run(curQ.id);
          db.prepare('UPDATE exam_papers SET updated_at=? WHERE id=?').run(now(), latestPaper.id);
          return list;
        });
        for (const f of assets) {
          await rm(join(examFilesRoot, f.storage_name), { force: true }).catch(() => {});
        }
        return json(res, { ok: true });
      }
    }

    fail(404, '找不到请求的试卷接口。');
  }

  // 2b. Approval Center (STRICT gate: ONLY Admin & Group Leaders — NEVER regular members even after grading dispatch!)
  if (pathname === '/api/exams/approval-center' && method === 'GET') {
    const canManageAny = canCreateExam(user);
    if (!canManageAny) {
      fail(403, '只有管理员和组长才能进入考卷审批。');
    }
    const managedExams = [];
    let pendingApprovalTotal = 0;
    let ungradedApprovedTotal = 0;
    const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
    for (const exam of allExams) {
      if (!canManageExam(user, exam)) continue;
      const summary = hydrateExamSummary(exam, user, null);
      pendingApprovalTotal += Number(summary.stats?.pendingApproval || 0);
      ungradedApprovedTotal += Number(summary.stats?.ungradedApproved || 0);
      managedExams.push(summary);
    }
    const myGradingTasks = listMyGradingTasks(user);
    const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
    return json(res, {
      managedExams,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: {
        canCreate: true,
        canManageAll: canManageAllExams(user),
        canManageAny: true,
        canAccessAuthor: true,
        canAccessApproval: true,
        canAccessGrading: true,
        canAccessScores: true,
        canAccessReview: true,
        hasAssignedGradingTasks: myGradingTasks.length > 0,
        pendingApprovalTotal,
        ungradedApprovedTotal,
        openGradingTasksCount,
        approvalPendingCount: pendingApprovalTotal,
        gradingPendingCount: ungradedApprovedTotal + openGradingTasksCount,
        reviewPendingCount: pendingApprovalTotal + openGradingTasksCount,
        ledTeamIds: userLedOrgTeamIds(user.id),
      },
    });
  }

  // 2c. Grading Center (& legacy /review-center alias) (STRICT gate: Admin/Leader OR Grader with dispatched tasks!)
  if ((pathname === '/api/exams/grading-center' || pathname === '/api/exams/review-center') && method === 'GET') {
    const canManageAny = canCreateExam(user);
    const myGradingTasks = listMyGradingTasks(user);
    if (!canManageAny && myGradingTasks.length === 0) {
      fail(403, '在组长下发阅卷任务前，只有管理员和组长才能进入阅卷中心。');
    }
    const managedExams = [];
    let pendingApprovalTotal = 0;
    let ungradedApprovedTotal = 0;
    if (canManageAny) {
      const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
      for (const exam of allExams) {
        if (!canManageExam(user, exam)) continue;
        const summary = hydrateExamSummary(exam, user, null);
        pendingApprovalTotal += Number(summary.stats?.pendingApproval || 0);
        ungradedApprovedTotal += Number(summary.stats?.ungradedApproved || 0);
        managedExams.push(summary);
      }
    }
    const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
    if (!canManageAny) {
      return json(res, {
        roleMode: 'grader',
        managedExams: [],
        myGradingTasks,
      });
    }
    return json(res, {
      roleMode: 'manager',
      managedExams,
      myGradingTasks,
      permissions: {
        canCreate: true,
        canManageAll: canManageAllExams(user),
        canManageAny: true,
        canAccessAuthor: true,
        canAccessApproval: true,
        canAccessGrading: true,
        canAccessScores: true,
        canAccessReview: true,
        hasAssignedGradingTasks: myGradingTasks.length > 0,
        pendingApprovalTotal,
        ungradedApprovedTotal,
        openGradingTasksCount,
        approvalPendingCount: pendingApprovalTotal,
        gradingPendingCount: ungradedApprovedTotal + openGradingTasksCount,
        reviewPendingCount: pendingApprovalTotal + openGradingTasksCount,
        ledTeamIds: userLedOrgTeamIds(user.id),
      },
    });
  }

  // 2d. Scores Summary Center (STRICT gate: ONLY Admin & Group Leaders!)
  if (pathname === '/api/exams/scores-center' && method === 'GET') {
    const canManageAny = canCreateExam(user);
    if (!canManageAny) {
      fail(403, '只有管理员和组长才能进入成绩汇总。');
    }
    const managedExams = [];
    let pendingApprovalTotal = 0;
    let ungradedApprovedTotal = 0;
    const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
    for (const exam of allExams) {
      if (!canManageExam(user, exam)) continue;
      const summary = hydrateExamSummary(exam, user, null);
      pendingApprovalTotal += Number(summary.stats?.pendingApproval || 0);
      ungradedApprovedTotal += Number(summary.stats?.ungradedApproved || 0);
      managedExams.push(summary);
    }
    const myGradingTasks = listMyGradingTasks(user);
    const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
    return json(res, {
      managedExams,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: {
        canCreate: true,
        canManageAll: canManageAllExams(user),
        canManageAny: true,
        canAccessAuthor: true,
        canAccessApproval: true,
        canAccessGrading: true,
        canAccessScores: true,
        canAccessReview: true,
        hasAssignedGradingTasks: myGradingTasks.length > 0,
        pendingApprovalTotal,
        ungradedApprovedTotal,
        openGradingTasksCount,
        approvalPendingCount: pendingApprovalTotal,
        gradingPendingCount: ungradedApprovedTotal + openGradingTasksCount,
        reviewPendingCount: pendingApprovalTotal + openGradingTasksCount,
        ledTeamIds: userLedOrgTeamIds(user.id),
      },
    });
  }

  // 3. Import exam JSON
  if (pathname === '/api/exams/import' && method === 'POST') {
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
    const input = await body(req, 4 * 1024 * 1024);
    const created = createExamWithOptionalQuestions(user, input);
    const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC').all(created.id);
    return json(res, {
      exam: hydrateExamSummary(created, user),
      questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true })),
    }, 201);
  }

  // 4. Download uploaded submission file: /api/exams/files/:fileId
  const fileDownloadMatch = pathname.match(/^\/api\/exams\/files\/([a-f0-9-]+)$/);
  if (fileDownloadMatch && (method === 'GET' || method === 'HEAD')) {
    const fileRow = db.prepare('SELECT * FROM exam_submission_files WHERE id=?').get(fileDownloadMatch[1]);
    if (!fileRow) fail(404, '找不到该提交文件。');
    const attempt = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fileRow.attempt_id);
    const exam = attempt && db.prepare('SELECT * FROM exams WHERE id=?').get(attempt.exam_id);
    if (!attempt || !exam) fail(404, '找不到所属考试记录。');
    if (
      attempt.user_id !== user.id
      && !canManageExam(user, exam)
      && !hasAssignedGradingItem(user.id, attempt.id, fileRow.question_id)
    ) {
      fail(403, '无权下载该考生的提交文件。');
    }
    return streamStoredFile(req, res, join(examFilesRoot, fileRow.storage_name), fileRow.original_name);
  }

  // 4b. Assigned Grader Task endpoints: /api/exams/grading-tasks[/:assignmentId[/grade]]
  if (pathname === '/api/exams/grading-tasks' && method === 'GET') {
    return json(res, { tasks: listMyGradingTasks(user) });
  }

  const gradingTaskMatch = pathname.match(/^\/api\/exams\/grading-tasks\/([a-f0-9-]+)(?:\/(grade))?$/);
  if (gradingTaskMatch) {
    const [, assignmentId, subAction] = gradingTaskMatch;
    const assignmentRow = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(assignmentId);
    if (!assignmentRow) fail(404, '找不到该阅卷任务。');
    const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(assignmentRow.exam_id);
    if (!examRow) fail(404, '找不到所属考试。');
    const isAssignee = assignmentRow.assignee_id === user.id;
    const isManager = canManageExam(user, examRow);
    if (!isAssignee && !isManager) fail(403, '无权访问他人的阅卷任务。');
    if (assignmentRow.status === 'cancelled' && !isManager) {
      fail(410, '该阅卷任务已被组长撤回。');
    }

    if (!subAction && method === 'GET') {
      const attemptIds = db.prepare('SELECT DISTINCT attempt_id FROM exam_grading_assignment_items WHERE assignment_id=?')
        .all(assignmentRow.id)
        .map((r) => r.attempt_id);
      for (const aid of attemptIds) {
        const aRow = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(aid);
        if (aRow) await reconcileAndJudgeAttempt(aRow, examRow);
      }
      const freshAssignment = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(assignmentRow.id);
      const freshExam = db.prepare('SELECT * FROM exams WHERE id=?').get(assignmentRow.exam_id);
      if (!freshAssignment || !freshExam) fail(404, '找不到该阅卷任务或所属考试。');
      const freshIsManager = canManageExam(user, freshExam);
      const freshIsAssignee = freshAssignment.assignee_id === user.id;
      if (!freshIsAssignee && !freshIsManager) fail(403, '无权访问他人的阅卷任务。');
      if (freshAssignment.status === 'cancelled' && !freshIsManager) {
        fail(410, '该阅卷任务已被组长撤回。');
      }
      return json(res, hydrateGradingTaskWorkspace(freshAssignment, freshExam, user));
    }

    if (subAction === 'grade' && method === 'PUT') {
      if (assignmentRow.status === 'cancelled') fail(409, '该阅卷任务已被撤回，无法继续提交评分。');
      const input = await body(req, 1024 * 1024);
      const rawItems = Array.isArray(input.items) ? input.items : [];
      if (!rawItems.length) fail(400, '请提供至少一项评分内容。');

      const updatedAssignment = runTx(() => {
        const curAssign = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(assignmentRow.id);
        if (!curAssign || curAssign.status === 'cancelled') {
          fail(409, '该阅卷任务已被撤回，请刷新页面。');
        }
        const assignedRows = db.prepare('SELECT attempt_id, question_id FROM exam_grading_assignment_items WHERE assignment_id=?')
          .all(curAssign.id);
        const allowedKeys = new Set(assignedRows.map((r) => `${r.attempt_id}:${r.question_id}`));
        const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
        const qMap = new Map(qRows.map((q) => [q.id, q]));
        const at = now();

        const upsertAnswer = db.prepare(`
          INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, manual_score, grader_note, graded_by, graded_at, frozen, updated_at)
          VALUES(?, ?, ?, '{}', ?, ?, ?, ?, 1, ?)
          ON CONFLICT(attempt_id, question_id) DO UPDATE SET
            manual_score = excluded.manual_score,
            grader_note = excluded.grader_note,
            graded_by = excluded.graded_by,
            graded_at = excluded.graded_at,
            updated_at = excluded.updated_at
        `);
        const markItem = db.prepare(`
          UPDATE exam_grading_assignment_items
          SET graded_at=?, graded_by=?
          WHERE assignment_id=? AND attempt_id=? AND question_id=?
        `);

        const touchedAttempts = new Set();
        for (const it of rawItems) {
          const aid = String(it?.attemptId || '').trim();
          const qid = String(it?.questionId || '').trim();
          if (!allowedKeys.has(`${aid}:${qid}`)) {
            fail(403, '存在未分配给你的考卷或题目，无权评分。');
          }
          const attemptCur = db.prepare('SELECT * FROM exam_attempts WHERE id=? AND exam_id=?').get(aid, examRow.id);
          if (!attemptCur || !attemptCur.is_active || !['submitted', 'terminated_violation'].includes(attemptCur.status)) {
            fail(409, '目标考卷已重置或尚未交卷，无法评分。');
          }
          if (attemptCur.review_status !== 'approved') {
            fail(409, '目标考卷当前未处于已审批状态，无法保存评分。');
          }
          if (attemptCur.user_id === user.id && !canManageExam(user, examRow)) {
            fail(403, '当前账号已不具备管理权限，禁止批改本人考卷。');
          }
          const q = qMap.get(qid);
          if (!q) fail(404, '找不到对应题目。');

          const scoreVal = validateManualScore(it.manualScore, q);
          const noteVal = String(it.graderNote ?? '').trim().slice(0, 1000);
          const itemGradedAt = scoreVal !== null ? at : null;
          const itemGradedBy = scoreVal !== null ? user.id : null;

          upsertAnswer.run(aid, q.id, q.section, scoreVal, noteVal, itemGradedBy, itemGradedAt, at);
          markItem.run(itemGradedAt, itemGradedBy, curAssign.id, aid, q.id);
          touchedAttempts.add(aid);
        }

        const graderName = displayNameOf(user.id);
        for (const aid of touchedAttempts) {
          syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
          const aRow = db.prepare('SELECT status FROM exam_attempts WHERE id=?').get(aid);
          logExamEvent(aid, examRow.id, user.id, aRow?.status || 'submitted', 'item_graded', `${graderName} 在阅卷任务中保存了评分`);
        }

        const progress = db.prepare(`
          SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
          FROM exam_grading_assignment_items WHERE assignment_id=?
        `).get(curAssign.id);
        const total = Number(progress?.total || 0);
        const remaining = Number(progress?.remaining || 0);

        if (total > 0 && remaining === 0) {
          finalizeAssignmentCompletionInsideTx(curAssign, examRow, user.id, total, at);
        } else if (curAssign.status === 'completed' && remaining > 0) {
          db.prepare("UPDATE exam_grading_assignments SET status='open', completed_at=NULL, updated_at=? WHERE id=?")
            .run(at, curAssign.id);
          syncExamGradingTaskInsideTx({ taskId: curAssign.task_id, actorId: user.id, completed: false, at });
        } else {
          db.prepare('UPDATE exam_grading_assignments SET updated_at=? WHERE id=?').run(at, curAssign.id);
        }

        return db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(curAssign.id);
      });

      return json(res, hydrateGradingTaskWorkspace(updatedAssignment, examRow, user));
    }
  }

  // 5. Attempt endpoints: /api/exams/attempts/:attemptId/...
  const attemptMatch = pathname.match(/^\/api\/exams\/attempts\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (attemptMatch) {
    const attemptId = attemptMatch[1];
    const sub = attemptMatch[2] || '';
    const attemptRow = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptId);
    if (!attemptRow) fail(404, '找不到该场考试记录。');
    const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(attemptRow.exam_id);
    if (!examRow) fail(404, '找不到所属考试。');
    const isOwner = attemptRow.user_id === user.id;
    const isManager = canManageExam(user, examRow);
    if (!isOwner && !isManager) fail(403, '无权访问他人考试记录。');

    if (!sub && method === 'GET') {
      const managerMode = isManager && params.get('manage') === '1';
      const fresh = await reconcileAndJudgeAttempt(attemptRow, examRow);
      return json(res, hydrateAttemptPayload(fresh, examRow, user, { managerMode }));
    }

    // Mutating candidate endpoints strictly require owner
    if (!isOwner) fail(403, '只能操作本人正在进行的考卷。');

    // Heartbeat
    if (sub === 'heartbeat' && method === 'POST') {
      const fresh = await reconcileAndJudgeAttempt(attemptRow, examRow);
      if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
      const at = now();
      db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, fresh.id);
      return json(res, {
        ok: true,
        status: fresh.status,
        writtenFrozen: Boolean(fresh.written_frozen),
        serverNow: at,
        writtenDeadlineAt: fresh.written_deadline_at ? capDeadlineIso(fresh.written_deadline_at, examRow.entry_end_at) : null,
        practicalDeadlineAt: fresh.practical_deadline_at ? capDeadlineIso(fresh.practical_deadline_at, examRow.entry_end_at) : null,
        hardDeadlineAt: examRow.entry_end_at || null,
      });
    }

    // Save single answer: PUT /api/exams/attempts/:id/answers/:questionId
    const ansMatch = sub.match(/^answers\/([a-f0-9-]+)$/);
    if (ansMatch && method === 'PUT') {
      const questionId = ansMatch[1];
      const question = db.prepare('SELECT * FROM exam_questions WHERE id=? AND exam_id=?').get(questionId, examRow.id);
      if (!question) fail(404, '找不到该题目。');
      const input = await body(req, 512 * 1024);
      const answerPayload = input.answer && typeof input.answer === 'object' ? input.answer : {};
      if (question.type === 'code') {
        const cfg = parseJson(question.config_json, {});
        const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
        const lang = normalizeLanguage(answerPayload.language || allowedLangs[0] || 'c');
        if (!lang || !allowedLangs.includes(lang)) {
          fail(400, `本题仅允许使用：${allowedLangs.join(' / ').toUpperCase()}`);
        }
        const code = typeof answerPayload.code === 'string' ? answerPayload.code : '';
        const scaffoldCheck = validateCodeScaffold(cfg, lang, code, { allowEmpty: true });
        if (!scaffoldCheck.valid) fail(400, scaffoldCheck.error);
      }
      const savedAt = runTx(() => {
        const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, question.section);
        const at = now();
        const written = upsertAnswerInsideTx(cur.id, question, answerPayload, at);
        if (!written) fail(409, '该题已冻结，无法修改。');
        db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
        return at;
      });
      return json(res, { ok: true, savedAt });
    }

    // Code compile / run (self-test) / judge (test cases)
    if ((sub === 'code/compile' || sub === 'code/run' || sub === 'code/judge') && method === 'POST') {
      const input = await body(req, 512 * 1024);
      const questionId = String(input.questionId || '').trim();
      const question = db.prepare("SELECT * FROM exam_questions WHERE id=? AND exam_id=? AND type='code'").get(questionId, examRow.id);
      if (!question) fail(404, '找不到该编程题。');
      const cfg = parseJson(question.config_json, {});
      const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
      const lang = normalizeLanguage(input.language);
      if (!lang || !allowedLangs.includes(lang)) {
        fail(400, `本题仅允许使用：${allowedLangs.join(' / ').toUpperCase()}`);
      }
      const code = typeof input.code === 'string' ? input.code : '';
      const scaffoldCheck = validateCodeScaffold(cfg, lang, code);
      if (!scaffoldCheck.valid) {
        fail(400, scaffoldCheck.error);
      }
      const phaseSnapshot = runTx(() => {
        const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, question.section);
        const at = now();
        upsertAnswerInsideTx(cur.id, question, { language: lang, code }, at);
        db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
        return cur.status;
      });

      if (sub === 'code/compile') {
        const result = await compileCode({ language: lang, code });
        logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_compile', `${question.title} (${lang}) -> ${result.status}`);
        return json(res, { result });
      }

      if (sub === 'code/run') {
        const result = await runCode({
          language: lang,
          code,
          stdin: typeof input.stdin === 'string' ? input.stdin : '',
          timeLimitMs: cfg.timeLimitMs,
          memoryLimitMb: cfg.memoryLimitMb,
        });
        logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_run', `${question.title} (${lang}) -> ${result.status}`);
        return json(res, { result });
      }

      const testCases = Array.isArray(cfg.testCases) ? cfg.testCases : [];
      const codeHash = computeCodeSubmissionHash(lang, code, cfg);
      if (!testCases.length) {
        const result = await runCode({
          language: lang,
          code,
          stdin: cfg.sampleInput || '',
          timeLimitMs: cfg.timeLimitMs,
          memoryLimitMb: cfg.memoryLimitMb,
        });
        const stored = { ...result, codeHash, judgedAt: now(), noTestCases: true };
        runTx(() => {
          const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptRow.id);
          if (cur?.is_active && !['submitted', 'terminated_violation'].includes(cur.status) && !(question.section === 'written' && cur.written_frozen)) {
            db.prepare('UPDATE exam_answers SET code_result_json=?, updated_at=? WHERE attempt_id=? AND question_id=? AND frozen=0 AND answer_json=?')
              .run(JSON.stringify(stored), now(), cur.id, question.id, JSON.stringify({ language: lang, code }));
          }
        });
        return json(res, { result: sanitizeCodeResultForCandidate(stored), autoScore: null });
      }

      const template = typeof cfg.starterCode?.[lang] === 'string' ? cfg.starterCode[lang] : '';
      const judged = await judgeCode({
        language: lang,
        code,
        testCases,
        timeLimitMs: cfg.timeLimitMs,
        memoryLimitMb: cfg.memoryLimitMb,
      });
      const isTransient = !judged.ok && ['BUSY', 'UNAVAILABLE'].includes(judged.status);
      const stored = { ...judged, codeHash: isTransient ? null : codeHash, judgedAt: now() };
      const autoScore = isScaffoldCodeAnswered(template, code) ? computeCodeScore(question, judged) : 0;
      runTx(() => {
        const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptRow.id);
        if (cur?.is_active && !['submitted', 'terminated_violation'].includes(cur.status) && !(question.section === 'written' && cur.written_frozen)) {
          db.prepare('UPDATE exam_answers SET code_result_json=?, auto_score=?, updated_at=? WHERE attempt_id=? AND question_id=? AND frozen=0 AND answer_json=?')
            .run(JSON.stringify(stored), autoScore, now(), cur.id, question.id, JSON.stringify({ language: lang, code }));
        }
      });
      logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_judge', `${question.title} (${lang}) -> ${judged.status} (${judged.passedCount}/${judged.totalCount})`);
      return json(res, {
        result: sanitizeCodeResultForCandidate(stored),
        autoScore: null,
      });
    }

    // Violation report (anti-switch during Written phase -> freeze FIRST, then auto-judge, then finalize!)
    if (sub === 'violation' && method === 'POST') {
      const input = await readFlexibleJson(req, 1024 * 1024);
      const reasonKey = Object.hasOwn(VIOLATION_REASON_LABELS, input.reason) ? input.reason : 'other';
      const reasonLabel = VIOLATION_REASON_LABELS[reasonKey];
      const detailText = String(input.detail || reasonLabel).slice(0, 300);

      const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
      if (!fresh.is_active) fail(409, '该场考卷已失效或已被重置。');
      if (fresh.status !== 'written') {
        return json(res, { ok: true, ignored: true, terminated: false, status: fresh.status });
      }

      const outcome = runTx(() => {
        const current = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
        if (!current || !current.is_active || current.status !== 'written') {
          return { ignored: true, terminated: false, status: current?.status || fresh.status };
        }
        saveDraftMapInsideTx(current, examRow.id, input.drafts, 'written');
        const nextCount = Number(current.violation_count || 0) + 1;
        const at = now();
        logExamEvent(current.id, examRow.id, user.id, 'written', `violation_${reasonKey}`, detailText);

        if (nextCount >= Math.max(1, Number(examRow.max_violations) || 1)) {
          db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(current.id);
          db.prepare(`
            UPDATE exam_attempts
            SET status='terminated_violation',
                review_status='pending_approval',
                written_frozen=1,
                written_submitted_at=COALESCE(written_submitted_at, ?),
                submitted_at=?,
                violation_count=?,
                terminated_reason=?,
                last_heartbeat_at=?,
                updated_at=?
            WHERE id=?
          `).run(at, at, nextCount, reasonLabel, at, at, current.id);
          recalculateAttemptScoresInsideTx(current.id, examRow.id, { markAutoOnlyGraded: true });
          notifyExamPendingApprovalInsideTx(examRow, current.id, user.id, `切屏强制交卷：${reasonLabel}`, at);
          return { ignored: false, terminated: true, status: 'terminated_violation', violationCount: nextCount, terminatedReason: reasonLabel };
        }

        db.prepare('UPDATE exam_attempts SET violation_count=?, last_heartbeat_at=?, updated_at=? WHERE id=?')
          .run(nextCount, at, at, current.id);
        return { ignored: false, terminated: false, status: 'written', violationCount: nextCount, terminatedReason: '' };
      });

      if (outcome.terminated) {
        // Judge any saved-but-unjudged written code questions from the frozen snapshot!
        await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, 'written');
        runTx(() => {
          recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: true });
        });
      }

      const updated = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
      return json(res, {
        ok: true,
        ...outcome,
        payload: outcome.terminated ? hydrateAttemptPayload(updated, examRow, user) : undefined,
      });
    }

    // Finish Written -> Freeze FIRST atomically -> Judge frozen written code -> Enter Practical (or Submit)
    if (sub === 'finish-written' && method === 'POST') {
      const input = await body(req, 1024 * 1024);
      const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
      if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
      if (fresh.status === 'practical') {
        const judged = await reconcileAndJudgeAttempt(fresh, examRow);
        return json(res, hydrateAttemptPayload(judged, examRow, user));
      }
      if (fresh.status !== 'written') {
        fail(409, '当前考卷不在笔试阶段。');
      }

      runTx(() => {
        const cur = assertAttemptWritableInsideTx(fresh.id, examRow, 'written');
        saveDraftMapInsideTx(cur, examRow.id, input.drafts, 'written');
        const at = now();
        db.prepare("UPDATE exam_answers SET frozen=1 WHERE attempt_id=? AND section='written'").run(cur.id);
        logExamEvent(cur.id, examRow.id, user.id, 'written', 'written_frozen', '考生提交笔试部分，笔试答案已永久冻结');

        if (examRow.has_practical) {
          const practicalDeadline = capDeadlineIso(addMinutesIso(at, examRow.practical_duration_min), examRow.entry_end_at);
          db.prepare(`
            UPDATE exam_attempts
            SET status='practical',
                written_frozen=1,
                written_submitted_at=?,
                practical_started_at=?,
                practical_deadline_at=?,
                last_heartbeat_at=?,
                updated_at=?
            WHERE id=?
          `).run(at, at, practicalDeadline, at, at, cur.id);
          logExamEvent(cur.id, examRow.id, user.id, 'practical', 'practical_entered', '进入实机阶段，已解除切屏限制');
        } else {
          db.prepare(`
            UPDATE exam_attempts
            SET status='submitted',
                review_status='pending_approval',
                written_frozen=1,
                written_submitted_at=?,
                submitted_at=?,
                last_heartbeat_at=?,
                updated_at=?
            WHERE id=?
          `).run(at, at, at, at, cur.id);
          logExamEvent(cur.id, examRow.id, user.id, 'written', 'submitted', '考生完成笔试并交卷');
          notifyExamPendingApprovalInsideTx(examRow, cur.id, user.id, '已完成笔试并交卷', at);
        }
        recalculateAttemptScoresInsideTx(cur.id, examRow.id, { markAutoOnlyGraded: !examRow.has_practical });
      });

      // Judge any saved-but-unjudged written code questions from the now-immutable frozen snapshot.
      await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, 'written');
      const finalRow = runTx(() => {
        recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: !examRow.has_practical });
        return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
      });
      return json(res, hydrateAttemptPayload(finalRow, examRow, user));
    }

    // Upload practical submission file: POST /api/exams/attempts/:id/files
    if (sub === 'files' && method === 'POST') {
      const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
      if (!fresh.is_active) fail(409, '该场考卷已被重置或失效，请刷新页面。');
      if (fresh.status !== 'practical') {
        fail(409, fresh.status === 'written'
          ? '笔试阶段禁止上传实机文件，请先完成笔试并进入实机阶段。'
          : '考试已交卷，无法继续上传文件。');
      }
      await mkdir(join(examFilesRoot, fresh.id), { recursive: true });
      const fileId = randomUUID();
      const tmpPath = join(examFilesRoot, fresh.id, `.tmp-${fileId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        maxFileBytes: MAX_EXAM_FILE_BYTES,
        allowedFields: new Set(['questionId']),
      });

      const questionId = String(parsed.fields.questionId || '').trim();
      const question = db.prepare("SELECT * FROM exam_questions WHERE id=? AND exam_id=? AND section='practical'").get(questionId, examRow.id);
      if (!question) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(404, '找不到对应的实机题目。');
      }
      const cfg = parseJson(question.config_json, {});
      const allowedExt = question.type === 'file_upload'
        ? (cfg.allowedExtensions || FILE_PRESETS.all.extensions)
        : FILE_PRESETS.embedded.extensions;
      const maxFilesForQ = question.type === 'file_upload' ? (Number(cfg.maxFiles) || 10) : 5;
      const maxFileBytesForQ = question.type === 'file_upload'
        ? Math.min(MAX_EXAM_FILE_BYTES, (Number(cfg.maxFileMb) || 100) * 1024 * 1024)
        : MAX_EXAM_FILE_BYTES;

      if (parsed.sizeBytes > maxFileBytesForQ) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(413, `单文件不能超过 ${Math.round(maxFileBytesForQ / 1024 / 1024)} MiB。`);
      }
      if (!isAllowedUploadExt(parsed.fileName, allowedExt)) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(400, `不支持该文件格式（${extractFileExt(parsed.fileName) || '无扩展名'}）。本题允许格式：${allowedExt.join(' ')}`);
      }

      const storageName = `${fresh.id}/${fileId}.bin`;
      const finalPath = join(examFilesRoot, storageName);
      const ext = extractFileExt(parsed.fileName);

      try {
        await rename(tmpPath, finalPath);
        const record = runTx(() => {
          const cur = assertAttemptWritableInsideTx(fresh.id, examRow, 'practical');
          const totals = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM exam_submission_files WHERE attempt_id=?').get(cur.id);
          if (Number(totals.cnt) >= MAX_ATTEMPT_FILE_COUNT) {
            fail(400, `单场考试最多上传 ${MAX_ATTEMPT_FILE_COUNT} 个实机文件。`);
          }
          if (Number(totals.bytes) + parsed.sizeBytes > MAX_ATTEMPT_TOTAL_FILE_BYTES) {
            fail(413, `实机文件总大小不能超过 ${Math.round(MAX_ATTEMPT_TOTAL_FILE_BYTES / 1024 / 1024)} MiB。`);
          }
          const qCnt = db.prepare('SELECT COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id=? AND question_id=?').get(cur.id, question.id).cnt;
          if (Number(qCnt) >= maxFilesForQ) {
            fail(400, `本题最多上传 ${maxFilesForQ} 个文件，请先删除旧文件后再重传。`);
          }
          const at = now();
          db.prepare(`
            INSERT INTO exam_submission_files(id, attempt_id, question_id, user_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(fileId, cur.id, question.id, user.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, at);
          db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
          logExamEvent(cur.id, examRow.id, user.id, 'practical', 'file_uploaded', `${question.title}: ${parsed.fileName} (${parsed.sizeBytes} B)`);
          return db.prepare('SELECT * FROM exam_submission_files WHERE id=?').get(fileId);
        });

        return json(res, {
          file: {
            id: record.id,
            attemptId: record.attempt_id,
            questionId: record.question_id,
            originalName: record.original_name,
            ext: record.ext,
            sizeBytes: record.size_bytes,
            sha256: record.sha256,
            url: `/api/exams/files/${encodeURIComponent(record.id)}`,
            createdAt: record.created_at,
          },
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        await rm(finalPath, { force: true }).catch(() => {});
        throw error;
      }
    }

    // Delete uploaded practical file: DELETE /api/exams/attempts/:id/files/:fileId
    const delFileMatch = sub.match(/^files\/([a-f0-9-]+)$/);
    if (delFileMatch && method === 'DELETE') {
      const deletedRow = runTx(() => {
        const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, 'practical');
        const fileRow = db.prepare('SELECT * FROM exam_submission_files WHERE id=? AND attempt_id=?').get(delFileMatch[1], cur.id);
        if (!fileRow) fail(404, '找不到该文件。');
        db.prepare('DELETE FROM exam_submission_files WHERE id=? AND attempt_id=?').run(fileRow.id, cur.id);
        logExamEvent(cur.id, examRow.id, user.id, 'practical', 'file_deleted', fileRow.original_name);
        return fileRow;
      });
      await rm(join(examFilesRoot, deletedRow.storage_name), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    // Final Submit Exam: POST /api/exams/attempts/:id/submit
    if (sub === 'submit' && method === 'POST') {
      const input = await body(req, 1024 * 1024);
      const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
      if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
      if (['submitted', 'terminated_violation'].includes(fresh.status)) {
        const judged = await reconcileAndJudgeAttempt(fresh, examRow);
        return json(res, hydrateAttemptPayload(judged, examRow, user));
      }
      if (fresh.status === 'written' && examRow.has_practical) {
        fail(409, '本场考试包含实机阶段，请先点击「完成笔试，进入实机」。');
      }

      const activeSection = fresh.status === 'practical' ? 'practical' : 'written';
      runTx(() => {
        const cur = assertAttemptWritableInsideTx(fresh.id, examRow, activeSection);
        saveDraftMapInsideTx(cur, examRow.id, input.drafts, activeSection);
        const at = now();
        db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(cur.id);
        db.prepare(`
          UPDATE exam_attempts
          SET status='submitted',
              review_status='pending_approval',
              written_frozen=1,
              written_submitted_at=COALESCE(written_submitted_at, ?),
              submitted_at=?,
              last_heartbeat_at=?,
              updated_at=?
          WHERE id=?
        `).run(at, at, at, at, cur.id);
        logExamEvent(cur.id, examRow.id, user.id, cur.status, 'submitted', '考生确认最终交卷');
        recalculateAttemptScoresInsideTx(cur.id, examRow.id, { markAutoOnlyGraded: true });
        notifyExamPendingApprovalInsideTx(examRow, cur.id, user.id, '已完成全部考核并交卷', at);
      });

      // Judge any frozen unjudged code questions atomically after locking.
      await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, activeSection);
      const finalized = runTx(() => {
        recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: true });
        return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
      });
      return json(res, hydrateAttemptPayload(finalized, examRow, user));
    }
  }

  // 6. Exam-scoped routes: /api/exams/:examId/...
  const examMatch = pathname.match(/^\/api\/exams\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (examMatch) {
    const examId = examMatch[1];
    const sub = examMatch[2] || '';
    const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(examId);
    if (!examRow) fail(404, '找不到该考试。');
    const isManager = canManageExam(user, examRow);

    if (!sub && method === 'GET') {
      const wantsManage = params.get('manage') === '1';
      if (wantsManage && !isManager) fail(403, '只有管理员或本组组长可以编辑该试卷。');
      const manage = wantsManage && isManager;
      if (!manage && !canTakeExam(user, examRow)) fail(403, '当前账号无权查看该考试。');
      const myAttempt = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1').get(examRow.id, user.id);
      const summary = hydrateExamSummary(examRow, user, myAttempt || null);
      if (!manage) {
        return json(res, { serverNow: now(), exam: summary });
      }
      const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
      const assetRows = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(examRow.id);
      const assetsByQ = new Map();
      for (const a of assetRows) {
        if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
        assetsByQ.get(a.question_id).push(a);
      }
      return json(res, {
        serverNow: now(),
        exam: summary,
        questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true, assets: assetsByQ.get(q.id) || [] })),
      });
    }

    if (!sub && method === 'PATCH') {
      if (!isManager) fail(403, '无权修改该考试设置。');
      const input = await body(req);
      if (
        isGitpolarAndroidRequest(req)
        && (input?.entryStartAt !== undefined || input?.entryEndAt !== undefined || input?.unlimitedEntryTime !== undefined)
      ) {
        fail(403, 'App 端暂未同步准入时间配置，请前往电脑网页端操作。');
      }
      const meta = validateExamMetaInput(input, user, examRow);
      const updated = runTx(() => {
        const at = now();
        db.prepare(`
          UPDATE exams SET
            title=?, description=?, team_id=?, track=?, scope=?, status=?,
            written_duration_min=?, has_practical=?, practical_duration_min=?,
            max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
            allowed_languages_json=?, entry_start_at=?, entry_end_at=?, updated_at=?
          WHERE id=?
        `).run(
          meta.title, meta.description, meta.teamId, meta.track, meta.scope, meta.status,
          meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
          meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
          meta.allowedLanguagesJson, meta.entryStartAt, meta.entryEndAt, at, examRow.id,
        );
        const activeAttempts = db.prepare(`
          SELECT * FROM exam_attempts
          WHERE exam_id=? AND is_active=1 AND status IN ('written', 'practical')
        `).all(examRow.id);
        for (const att of activeAttempts) {
          if (att.status === 'written' && att.started_at) {
            const nextWrittenDeadline = capDeadlineIso(addMinutesIso(att.started_at, meta.writtenDurationMin), meta.entryEndAt);
            db.prepare('UPDATE exam_attempts SET written_deadline_at=?, updated_at=? WHERE id=?')
              .run(nextWrittenDeadline, at, att.id);
          } else if (att.status === 'practical' && att.practical_started_at) {
            const nextPracticalDeadline = capDeadlineIso(addMinutesIso(att.practical_started_at, meta.practicalDurationMin), meta.entryEndAt);
            db.prepare('UPDATE exam_attempts SET practical_deadline_at=?, updated_at=? WHERE id=?')
              .run(nextPracticalDeadline, at, att.id);
          }
        }
        return db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
      });
      const activeAfterPatch = db.prepare(`
        SELECT * FROM exam_attempts
        WHERE exam_id=? AND is_active=1 AND status IN ('written', 'practical')
      `).all(updated.id);
      for (const att of activeAfterPatch) {
        reconcileAttemptDeadlines(att, updated);
      }
      return json(res, { exam: hydrateExamSummary(updated, user) });
    }

    if (!sub && method === 'DELETE') {
      if (!isManager) fail(403, '无权删除该考试。');
      const { attemptIds, assetPaths } = runTx(() => {
        const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
        if (!latestExam) fail(404, '找不到该考试。');
        if (!canManageExam(user, latestExam)) {
          fail(403, '考试归属或组长权限已变更，无权删除该考试。');
        }
        const aIds = db.prepare('SELECT id FROM exam_attempts WHERE exam_id=?').all(examRow.id).map((r) => r.id);
        const pList = db.prepare('SELECT storage_name FROM exam_question_assets WHERE exam_id=?').all(examRow.id).map((r) => r.storage_name);
        cancelExamTasksInsideTx(examRow.id);
        db.prepare('DELETE FROM exams WHERE id=?').run(examRow.id);
        return { attemptIds: aIds, assetPaths: pList };
      });
      for (const aid of attemptIds) {
        await rm(join(examFilesRoot, aid), { recursive: true, force: true }).catch(() => {});
      }
      for (const storageName of assetPaths) {
        await rm(join(examFilesRoot, storageName), { force: true }).catch(() => {});
      }
      await rm(join(examFilesRoot, 'assets', examRow.id), { recursive: true, force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    if (sub === 'save-as-paper' && method === 'POST') {
      if (!isManager) fail(403, '无权将该考试保存为试卷。');
      const input = await body(req);
      const paper = await saveExamAsPaper(user, examRow, input);
      return json(res, { paper }, 201);
    }

    if (sub === 'export' && method === 'GET') {
      if (!isManager) fail(403, '无权导出该试卷。');
      const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
      return json(res, {
        title: examRow.title,
        description: examRow.description,
        track: examRow.track,
        teamId: examRow.team_id,
        scope: examRow.scope,
        writtenDurationMin: examRow.written_duration_min,
        hasPractical: Boolean(examRow.has_practical),
        practicalDurationMin: examRow.practical_duration_min,
        maxViolations: examRow.max_violations,
        graceMs: examRow.grace_ms,
        showScoreAfterSubmit: false,
        showAnswerAfterGrade: Boolean(examRow.show_answer_after_grade),
        allowedLanguages: parseJson(examRow.allowed_languages_json, ['c', 'python']),
        entryStartAt: examRow.entry_start_at || null,
        entryEndAt: examRow.entry_end_at || null,
        questions: qRows.map((q) => ({
          section: q.section,
          sortOrder: q.sort_order,
          type: q.type,
          title: q.title,
          prompt: q.prompt,
          points: roundScore(q.points),
          config: parseJson(q.config_json, {}),
        })),
      });
    }

    if (sub === 'start' && method === 'POST') {
      if (!isManager && hasNonCancelledGradingAssignment(user.id, examRow.id)) {
        fail(403, '你已被指派为本场考试的阅卷人，无法再作为考生参加本场考试。');
      }
      if (!canTakeExam(user, examRow)) fail(403, '当前考试未发布或未对你的分组开放。');
      const hasEntryWindow = Boolean(examRow.entry_start_at && examRow.entry_end_at);
      if (hasEntryWindow && isGitpolarAndroidRequest(req)) {
        fail(403, '本场考试启用了准入时间控制，App 端暂未同步该功能，请使用电脑浏览器访问网页端参加考试。');
      }
      const existing = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1').get(examRow.id, user.id);
      if (existing) {
        const fresh = await reconcileAndJudgeAttempt(existing, examRow);
        return json(res, hydrateAttemptPayload(fresh, examRow, user));
      }
      const preEntryState = computeExamEntryState(examRow);
      if (preEntryState === 'upcoming') {
        fail(403, '尚未到达本场考试准入时间，请在准入时间段内点击开始考试。');
      }
      if (preEntryState === 'closed') {
        fail(403, '本场考试准入时间已结束，无法开始考试。');
      }
      const qCounts = db.prepare('SELECT section, COUNT(*) AS cnt FROM exam_questions WHERE exam_id=? GROUP BY section').all(examRow.id);
      const writtenCount = Number(qCounts.find((r) => r.section === 'written')?.cnt || 0);
      const practicalCount = Number(qCounts.find((r) => r.section === 'practical')?.cnt || 0);
      if (writtenCount === 0 && (practicalCount === 0 || !examRow.has_practical)) {
        fail(409, '该试卷暂无可作答题目，暂时无法开考。');
      }

      const created = runTx(() => {
        const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
        if (!latestExam) fail(404, '找不到该考试。');
        const again = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1').get(latestExam.id, user.id);
        if (again) return again;
        const at = now();
        const txEntryState = computeExamEntryState(latestExam, Date.parse(at));
        if (txEntryState === 'upcoming') {
          fail(403, '尚未到达本场考试准入时间，请在准入时间段内点击开始考试。');
        }
        if (txEntryState === 'closed') {
          fail(403, '本场考试准入时间已结束，无法开始考试。');
        }
        const maxNum = db.prepare('SELECT COALESCE(MAX(attempt_number), 0) AS n FROM exam_attempts WHERE exam_id=? AND user_id=?').get(latestExam.id, user.id).n;
        const id = randomUUID();
        const startInPractical = writtenCount === 0 && Boolean(latestExam.has_practical);
        const status = startInPractical ? 'practical' : 'written';
        const writtenDeadline = startInPractical ? null : capDeadlineIso(addMinutesIso(at, latestExam.written_duration_min), latestExam.entry_end_at);
        const practicalDeadline = startInPractical ? capDeadlineIso(addMinutesIso(at, latestExam.practical_duration_min), latestExam.entry_end_at) : null;
        db.prepare(`
          INSERT INTO exam_attempts(
            id, exam_id, user_id, attempt_number, is_active, status,
            started_at, written_deadline_at, written_frozen,
            practical_started_at, practical_deadline_at, last_heartbeat_at, updated_at
          ) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, latestExam.id, user.id, Number(maxNum) + 1, status,
          at, writtenDeadline, Number(startInPractical),
          startInPractical ? at : null, practicalDeadline, at, at,
        );
        logExamEvent(id, latestExam.id, user.id, status, 'started', startInPractical ? '直接开始实机考试' : '进入全屏并开始笔试');
        return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(id);
      });
      const latestExamAfterTx = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id) || examRow;
      return json(res, hydrateAttemptPayload(created, latestExamAfterTx, user), 201);
    }

    // Download question reference asset: GET /api/exams/:examId/assets/:assetId
    const assetGetMatch = sub.match(/^assets\/([a-f0-9-]+)$/);
    if (assetGetMatch && (method === 'GET' || method === 'HEAD')) {
      const assetRow = db.prepare('SELECT * FROM exam_question_assets WHERE id=? AND exam_id=?').get(assetGetMatch[1], examRow.id);
      if (!assetRow) fail(404, '找不到题目参考附件。');
      const isAssignedGrader = !isManager && hasAssignedGradingQuestion(user.id, examRow.id, assetRow.question_id);
      if (!isManager && !isAssignedGrader) {
        const myAttempt = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1').get(examRow.id, user.id);
        const q = db.prepare('SELECT section FROM exam_questions WHERE id=?').get(assetRow.question_id);
        if (!myAttempt || !q) fail(403, '请先开考后再下载题目素材。');
        const reconciled = reconcileAttemptDeadlines(myAttempt, examRow);
        if (q.section === 'practical' && !reconciled.practical_started_at) {
          fail(403, '请完成笔试进入实机阶段后再下载实机素材。');
        }
      }
      return streamStoredFile(req, res, join(examFilesRoot, assetRow.storage_name), assetRow.original_name);
    }

    // Question management (manager only)
    if (sub === 'questions' && method === 'POST') {
      if (!isManager) fail(403, '无权编辑该考试题目。');
      const input = await body(req, 1024 * 1024);
      const section = input.section === 'practical' ? 'practical' : 'written';
      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM exam_questions WHERE exam_id=? AND section=?').get(examRow.id, section).m;
      const inserted = runTx(() => {
        const q = insertQuestionInsideTx(examRow.id, examRow.track, input, Number(maxOrder) + 1);
        db.prepare('UPDATE exams SET updated_at=? WHERE id=?').run(now(), examRow.id);
        return q;
      });
      return json(res, { question: hydrateQuestion(inserted, { managerMode: true }) }, 201);
    }

    if (sub === 'questions/reorder' && method === 'POST') {
      if (!isManager) fail(403, '无权调整题目顺序。');
      const input = await body(req);
      const section = input.section === 'practical' ? 'practical' : 'written';
      const ids = Array.isArray(input.questionIds) ? input.questionIds : [];
      runTx(() => {
        const stmt = db.prepare('UPDATE exam_questions SET sort_order=?, updated_at=? WHERE id=? AND exam_id=? AND section=?');
        const at = now();
        ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, examRow.id, section));
        db.prepare('UPDATE exams SET updated_at=? WHERE id=?').run(at, examRow.id);
      });
      return json(res, { ok: true });
    }

    const qAssetUploadMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets$/);
    if (qAssetUploadMatch && method === 'POST') {
      if (!isManager) fail(403, '无权上传题目参考附件。');
      const q = db.prepare('SELECT * FROM exam_questions WHERE id=? AND exam_id=?').get(qAssetUploadMatch[1], examRow.id);
      if (!q) fail(404, '找不到该题目。');
      await mkdir(join(examFilesRoot, 'assets', examRow.id), { recursive: true });
      const assetId = randomUUID();
      const tmpPath = join(examFilesRoot, 'assets', examRow.id, `.tmp-${assetId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        maxFileBytes: MAX_QUESTION_ASSET_BYTES,
        allowedFields: new Set(),
      });
      const ext = extractFileExt(parsed.fileName);
      if (BLOCKED_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(400, '不允许上传可执行程序作为题目附件，请打包为 ZIP。');
      }
      const storageName = `assets/${examRow.id}/${assetId}.bin`;
      const finalPath = join(examFilesRoot, storageName);
      try {
        await rename(tmpPath, finalPath);
        const at = now();
        db.prepare(`
          INSERT INTO exam_question_assets(id, exam_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(assetId, examRow.id, q.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, user.id, at);
        return json(res, {
          asset: {
            id: assetId,
            name: parsed.fileName,
            sizeBytes: parsed.sizeBytes,
            ext,
            url: `/api/exams/${encodeURIComponent(examRow.id)}/assets/${encodeURIComponent(assetId)}`,
            createdAt: at,
          },
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        await rm(finalPath, { force: true }).catch(() => {});
        throw error;
      }
    }

    const qAssetDelMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets\/([a-f0-9-]+)$/);
    if (qAssetDelMatch && method === 'DELETE') {
      if (!isManager) fail(403, '无权删除题目参考附件。');
      const assetRow = db.prepare('SELECT * FROM exam_question_assets WHERE id=? AND question_id=? AND exam_id=?')
        .get(qAssetDelMatch[2], qAssetDelMatch[1], examRow.id);
      if (!assetRow) fail(404, '找不到该附件。');
      db.prepare('DELETE FROM exam_question_assets WHERE id=?').run(assetRow.id);
      await rm(join(examFilesRoot, assetRow.storage_name), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    const qItemMatch = sub.match(/^questions\/([a-f0-9-]+)$/);
    if (qItemMatch) {
      if (!isManager) fail(403, '无权编辑该考试题目。');
      const existingQ = db.prepare('SELECT * FROM exam_questions WHERE id=? AND exam_id=?').get(qItemMatch[1], examRow.id);
      if (!existingQ) fail(404, '找不到该题目。');
      if (method === 'PATCH') {
        const input = await body(req, 1024 * 1024);
        const section = input.section !== undefined ? (input.section === 'practical' ? 'practical' : 'written') : existingQ.section;
        const type = input.type !== undefined ? String(input.type).trim() : existingQ.type;
        if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
        if (section === 'written' && type === 'file_upload') fail(400, '文件提交题仅支持放在实机阶段。');
        const title = String(input.title ?? existingQ.title).trim();
        if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
        const prompt = String(input.prompt ?? existingQ.prompt).trim().slice(0, 20000);
        const points = roundScore(Math.min(1000, Math.max(0, Number(input.points ?? existingQ.points))));
        const sortOrder = input.sortOrder !== undefined ? Math.round(Number(input.sortOrder)) : existingQ.sort_order;
        const config = input.config !== undefined
          ? normalizeQuestionConfig(type, input.config, examRow.track)
          : parseJson(existingQ.config_json, {});
        const at = now();
        db.prepare(`
          UPDATE exam_questions
          SET section=?, sort_order=?, type=?, title=?, prompt=?, points=?, config_json=?, updated_at=?
          WHERE id=?
        `).run(section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, existingQ.id);
        db.prepare('UPDATE exams SET updated_at=? WHERE id=?').run(at, examRow.id);
        const updatedQ = db.prepare('SELECT * FROM exam_questions WHERE id=?').get(existingQ.id);
        const assets = db.prepare('SELECT * FROM exam_question_assets WHERE question_id=? ORDER BY created_at ASC').all(existingQ.id);
        return json(res, { question: hydrateQuestion(updatedQ, { managerMode: true, assets }) });
      }
      if (method === 'DELETE') {
        const assets = db.prepare('SELECT storage_name FROM exam_question_assets WHERE question_id=?').all(existingQ.id);
        const subFiles = db.prepare('SELECT storage_name FROM exam_submission_files WHERE question_id=?').all(existingQ.id);
        runTx(() => {
          const at = now();
          const activeAttemptIds = db.prepare('SELECT id FROM exam_attempts WHERE exam_id=? AND is_active=1')
            .all(examRow.id)
            .map((r) => r.id);
          pruneOpenAssignmentsForQuestionInsideTx(existingQ.id, examRow, user.id, at);
          db.prepare('DELETE FROM exam_questions WHERE id=?').run(existingQ.id);
          db.prepare('UPDATE exams SET updated_at=? WHERE id=?').run(at, examRow.id);
          for (const aid of activeAttemptIds) {
            syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
          }
        });
        for (const f of [...assets, ...subFiles]) {
          await rm(join(examFilesRoot, f.storage_name), { force: true }).catch((err) => {
            console.warn('[exams] cleanup deleted question file failed:', f.storage_name, err?.message || err);
          });
        }
        return json(res, { ok: true });
      }
    }

    // Proctor, Leader Approval & Grading Assignment endpoints (manager only)
    if (sub === 'attempts' && method === 'GET') {
      if (!isManager) fail(403, '无权查看监考与阅卷列表。');
      const includeHistory = params.get('history') === '1';
      const rows = db.prepare(`
        SELECT * FROM exam_attempts
        WHERE exam_id=? ${includeHistory ? '' : 'AND is_active=1'}
        ORDER BY is_active DESC, updated_at DESC
      `).all(examRow.id);
      const reconciled = rows.map((r) => reconcileAttemptDeadlines(r, examRow));
      const users = userSummaryMap(reconciled.map((r) => r.user_id));
      const fileCounts = new Map(
        db.prepare('SELECT attempt_id, COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE exam_id=?) GROUP BY attempt_id')
          .all(examRow.id)
          .map((r) => [r.attempt_id, Number(r.cnt)]),
      );
      const assignCounts = new Map(
        db.prepare(`
          SELECT i.attempt_id, COUNT(DISTINCT i.assignment_id) AS cnt
          FROM exam_grading_assignment_items i
          JOIN exam_grading_assignments a ON a.id = i.assignment_id
          WHERE a.exam_id = ? AND a.status <> 'cancelled'
          GROUP BY i.attempt_id
        `).all(examRow.id).map((r) => [r.attempt_id, Number(r.cnt)]),
      );
      return json(res, {
        exam: hydrateExamSummary(examRow, user),
        attempts: reconciled.map((a) => ({
          id: a.id,
          userId: a.user_id,
          candidate: users.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
          attemptNumber: a.attempt_number,
          isActive: Boolean(a.is_active),
          status: a.status,
          reviewStatus: a.review_status || 'none',
          reviewStatusLabel: REVIEW_STATUS_LABELS[a.review_status || 'none'] || '',
          reviewApprovedBy: a.review_approved_by || null,
          reviewApproverName: a.review_approved_by ? displayNameOf(a.review_approved_by) : '',
          reviewApprovedAt: a.review_approved_at || null,
          reviewNote: a.review_note || '',
          writtenFrozen: Boolean(a.written_frozen),
          startedAt: a.started_at,
          writtenSubmittedAt: a.written_submitted_at,
          practicalStartedAt: a.practical_started_at,
          submittedAt: a.submitted_at,
          violationCount: a.violation_count,
          terminatedReason: a.terminated_reason,
          fileCount: fileCounts.get(a.id) || 0,
          gradingAssignmentsCount: assignCounts.get(a.id) || 0,
          autoScore: roundScore(a.auto_score),
          manualScore: roundScore(a.manual_score),
          totalScore: roundScore(a.total_score),
          gradingStatus: a.grading_status,
          graderName: a.graded_by ? displayNameOf(a.graded_by) : '',
          gradedAt: a.graded_at,
          graderComment: a.grader_comment,
          lastHeartbeatAt: a.last_heartbeat_at,
        })),
      });
    }

    // Batch Leader Approval: POST /api/exams/:examId/attempts/approve-batch
    if (sub === 'attempts/approve-batch' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以审批考卷。');
      const input = await body(req);
      const note = String(input.note || '').trim().slice(0, 500);
      const hasExplicitIds = Array.isArray(input.attemptIds);
      const requestedIds = hasExplicitIds
        ? [...new Set(input.attemptIds.map((v) => String(v || '').trim()).filter(Boolean))]
        : [];
      if (hasExplicitIds && requestedIds.length === 0) {
        return json(res, { ok: true, approvedCount: 0, approvedIds: [] });
      }
      const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1').all(examRow.id);
      for (const r of activeRows) {
        if (!hasExplicitIds || requestedIds.includes(r.id)) {
          await reconcileAndJudgeAttempt(r, examRow);
        }
      }
      const result = runTx(() => {
        const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
        if (!latestExam || !canManageExam(user, latestExam)) {
          fail(403, '考试归属或组长权限已变更，无权审批该考卷。');
        }
        const at = now();
        const approverName = displayNameOf(user.id);
        const rows = db.prepare("SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 AND status IN ('submitted','terminated_violation')")
          .all(examRow.id);
        const rowMap = new Map(rows.map((r) => [r.id, r]));
        let targets = [];
        if (hasExplicitIds) {
          for (const aid of requestedIds) {
            const r = rowMap.get(aid);
            if (!r) fail(409, '所选考卷不存在、已被重置或尚未交卷，请刷新列表后重试。');
            if (r.review_status !== 'pending_approval' && r.review_status !== 'none') {
              fail(409, '部分所选考卷已被审批或驳回，请刷新列表后重试。');
            }
            targets.push(r);
          }
        } else {
          targets = rows.filter((r) => r.review_status === 'pending_approval' || r.review_status === 'none');
        }
        const approvedIds = [];
        const stmt = db.prepare(`
          UPDATE exam_attempts
          SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
          WHERE id=?
        `);
        for (const t of targets) {
          stmt.run(user.id, at, note || t.review_note || '', at, t.id);
          logExamEvent(t.id, examRow.id, user.id, t.status, 'review_approved', `${approverName} 审批通过了该考卷${note ? `：${note}` : ''}`);
          approvedIds.push(t.id);
        }
        return { approvedCount: approvedIds.length, approvedIds };
      });
      return json(res, { ok: true, ...result });
    }

    // Grading Assignments Management: GET/POST /api/exams/:examId/grading-assignments
    if (sub === 'grading-assignments') {
      if (!isManager) fail(403, '只有管理员或本组组长可以管理阅卷任务。');
      if (method === 'GET') {
        const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC').all(examRow.id);
        const reconciled = activeRows.map((r) => reconcileAttemptDeadlines(r, examRow));
        const approvedRows = reconciled.filter((r) => ['submitted', 'terminated_violation'].includes(r.status) && r.review_status === 'approved');
        const userMap = userSummaryMap(approvedRows.map((r) => r.user_id));
        const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
        const existingAssignments = listExamGradingAssignments(examRow);

        // Track which (attemptId, questionId) pairs already have active/completed assignments for leader visibility
        const pairAssignees = {};
        const pairRows = db.prepare(`
          SELECT i.attempt_id, i.question_id, a.assignee_id, a.status, i.graded_at
          FROM exam_grading_assignment_items i
          JOIN exam_grading_assignments a ON a.id = i.assignment_id
          WHERE a.exam_id = ? AND a.status <> 'cancelled'
        `).all(examRow.id);
        for (const pr of pairRows) {
          const key = `${pr.attempt_id}:${pr.question_id}`;
          if (!pairAssignees[key]) pairAssignees[key] = [];
          pairAssignees[key].push({
            assigneeId: pr.assignee_id,
            assigneeName: displayNameOf(pr.assignee_id),
            graded: Boolean(pr.graded_at),
          });
        }

        return json(res, {
          assignments: existingAssignments,
          eligibleGraders: listEligibleGradersForExam(user, examRow),
          approvedAttempts: approvedRows.map((a) => ({
            id: a.id,
            userId: a.user_id,
            candidate: userMap.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
            status: a.status,
            submittedAt: a.submitted_at,
            gradingStatus: a.grading_status,
            autoScore: roundScore(a.auto_score),
            manualScore: roundScore(a.manual_score),
            totalScore: roundScore(a.total_score),
          })),
          questions: qRows.map((q) => ({
            id: q.id,
            section: q.section,
            sortOrder: q.sort_order,
            type: q.type,
            title: q.title,
            points: roundScore(q.points),
            isAutoGraded: isAutoGradedQuestion(q),
            isManualDefault: !isAutoGradedQuestion(q),
          })),
          pairAssignees,
        });
      }

      if (method === 'POST') {
        const input = await body(req, 1024 * 1024);
        const assigneeId = Number(input.assigneeId);
        if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
          fail(400, '请选择要下发阅卷任务的成员。');
        }
        const assigneeAcc = getAccountAccess(assigneeId);
        if (!assigneeAcc?.user) fail(404, '所选阅卷人账号不存在。');
        if (!isReachableGraderAccount(assigneeAcc)) fail(400, '所选账号不可作为阅卷任务执行人。');

        const eligible = listEligibleGradersForExam(user, examRow);
        if (!eligible.some((g) => g.id === assigneeId)) {
          fail(403, '组长只能将阅卷任务下发给本组成员，跨组指派需要管理员权限。');
        }

        const mode = ['by_question', 'by_attempt', 'mixed'].includes(input.mode) ? input.mode : '';
        if (!mode) fail(400, '请指定阅卷分配方式（按题分配 / 按卷分配 / 混合精确指定）。');

        const note = String(input.note || '').trim().slice(0, 1000);
        const priority = ['urgent', 'high', 'medium', 'low'].includes(input.priority) ? input.priority : 'medium';
        const dueDate = String(input.dueDate || '').trim();
        const dueTime = String(input.dueTime || '23:59').trim();
        const customTitle = String(input.title || '').trim().slice(0, 160);
        const includeAutoGraded = Boolean(input.includeAutoGraded);

        const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
        if (!qRows.length) fail(409, '该试卷尚未添加任何题目。');
        const qMap = new Map(qRows.map((q) => [q.id, q]));
        const manualDefaultQIds = qRows.filter((q) => !isAutoGradedQuestion(q)).map((q) => q.id);

        // Reconcile active attempts before checking approval state
        const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1').all(examRow.id);
        for (const r of activeRows) reconcileAttemptDeadlines(r, examRow);

        const createdSummary = runTx(() => {
          const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
          if (!latestExam || !canManageExam(user, latestExam)) {
            fail(403, '考试归属或组长权限已变更，无权下发阅卷任务。');
          }
          const allActive = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC').all(examRow.id);
          const attemptMap = new Map(allActive.map((a) => [a.id, a]));
          const approvedActive = allActive.filter((a) => ['submitted', 'terminated_violation'].includes(a.status) && a.review_status === 'approved');

          const assertApprovedAttempt = (aid) => {
            const a = attemptMap.get(aid);
            if (!a) fail(404, '所选考卷不存在或已被重置。');
            if (!['submitted', 'terminated_violation'].includes(a.status)) {
              fail(409, '所选考卷尚未交卷，无法下发阅卷任务。');
            }
            if (a.review_status !== 'approved') {
              fail(409, '存在尚未通过组长审批的考卷，请先审批通过后再下发阅卷任务。');
            }
            return a;
          };

          const rawAttemptIds = Array.isArray(input.attemptIds)
            ? [...new Set(input.attemptIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : [];
          const rawQuestionIds = Array.isArray(input.questionIds)
            ? [...new Set(input.questionIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : [];
          const rawPairs = Array.isArray(input.pairs) ? input.pairs : [];

          const resolvedPairs = [];
          const pairSet = new Set();
          const addPair = (aid, qid) => {
            const key = `${aid}:${qid}`;
            if (pairSet.has(key)) return;
            pairSet.add(key);
            resolvedPairs.push({ attemptId: aid, questionId: qid });
          };

          if (rawPairs.length > 0) {
            for (const p of rawPairs) {
              const aid = String(p?.attemptId || '').trim();
              const qid = String(p?.questionId || '').trim();
              assertApprovedAttempt(aid);
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
              addPair(aid, qid);
            }
          } else if (mode === 'by_question') {
            if (!rawQuestionIds.length) fail(400, '按题分配时请至少选择一道题目。');
            for (const qid of rawQuestionIds) {
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
            }
            const targetAttempts = rawAttemptIds.length
              ? rawAttemptIds.map(assertApprovedAttempt)
              : approvedActive;
            if (!targetAttempts.length) {
              fail(409, '当前暂无已审批通过的考卷，请先审批考卷后再下发阅卷任务。');
            }
            for (const a of targetAttempts) {
              for (const qid of rawQuestionIds) addPair(a.id, qid);
            }
          } else if (mode === 'by_attempt') {
            if (!rawAttemptIds.length) fail(400, '按卷分配时请至少选择一份已审批考卷。');
            const targetAttempts = rawAttemptIds.map(assertApprovedAttempt);
            let targetQIds = [];
            if (rawQuestionIds.length) {
              for (const qid of rawQuestionIds) {
                if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
              }
              targetQIds = rawQuestionIds;
            } else if (includeAutoGraded || !manualDefaultQIds.length) {
              targetQIds = qRows.map((q) => q.id);
            } else {
              targetQIds = manualDefaultQIds;
            }
            for (const a of targetAttempts) {
              for (const qid of targetQIds) addPair(a.id, qid);
            }
          } else {
            // mixed without explicit pairs => selected attempts x selected questions
            if (!rawAttemptIds.length || !rawQuestionIds.length) {
              fail(400, '混合指定模式请同时选择考卷与题目，或直接勾选具体的「考生 × 题目」单元格。');
            }
            const targetAttempts = rawAttemptIds.map(assertApprovedAttempt);
            for (const qid of rawQuestionIds) {
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
            }
            for (const a of targetAttempts) {
              for (const qid of rawQuestionIds) addPair(a.id, qid);
            }
          }

          if (!resolvedPairs.length) fail(400, '未解析出任何有效的阅卷评分项。');
          if (resolvedPairs.length > 2000) fail(400, '单次下发的阅卷评分项不能超过 2000 项，请拆分派发。');

          // Enforce fairness: non-manager graders cannot grade their own attempt or be assigned while taking this exam
          const assigneeCanManage = canManageExam(assigneeAcc.user, examRow);
          if (!assigneeCanManage) {
            const activeInProgress = allActive.find((a) => a.user_id === assigneeId && ['written', 'practical'].includes(a.status));
            if (activeInProgress) {
              fail(409, '所选成员当前正在参加本场考试，无法同时指派为阅卷人。');
            }
            const selfPair = resolvedPairs.find((p) => attemptMap.get(p.attemptId)?.user_id === assigneeId);
            if (selfPair) {
              fail(400, '为保证考核公正，不能将考生本人的考卷分配给本人阅卷（请改用「混合精确指定」排除本人考卷或更换阅卷人）。');
            }
          }

          // Prevent duplicate active assignment of the same (attemptId, questionId) pair so two graders never clobber each other's score.
          const existingPairStmt = db.prepare(`
            SELECT a.assignee_id
            FROM exam_grading_assignment_items i
            JOIN exam_grading_assignments a ON a.id = i.assignment_id
            WHERE a.exam_id = ? AND a.status <> 'cancelled' AND i.attempt_id = ? AND i.question_id = ?
            LIMIT 1
          `);
          for (const p of resolvedPairs) {
            const conflict = existingPairStmt.get(examRow.id, p.attemptId, p.questionId);
            if (conflict) {
              const candName = displayNameOf(attemptMap.get(p.attemptId).user_id);
              const qTitle = qMap.get(p.questionId).title;
              fail(409, `「${candName} - ${qTitle}」已分配给 ${displayNameOf(conflict.assignee_id)} 阅卷，请先撤回原任务或在混合模式中取消勾选该项。`);
            }
          }

          const uniqueAttemptIds = [...new Set(resolvedPairs.map((p) => p.attemptId))];
          const uniqueQuestionIds = [...new Set(resolvedPairs.map((p) => p.questionId))];
          const modeLabel = GRADING_MODE_LABELS[mode] || mode;

          const scopeText = mode === 'by_question'
            ? `${uniqueQuestionIds.length} 道题 / ${uniqueAttemptIds.length} 份卷`
            : mode === 'by_attempt'
              ? `${uniqueAttemptIds.length} 份考卷（${uniqueQuestionIds.length} 道题）`
              : `${uniqueAttemptIds.length} 份卷 × ${uniqueQuestionIds.length} 道题，共 ${resolvedPairs.length} 项`;
          const finalTitle = customTitle || `[阅卷] ${examRow.title}（${scopeText}）`.slice(0, 160);

          // Keep native /tasks/ description minimal (no candidate PII or grading rubric leakage); full details live inside the least-privilege grading workspace.
          const taskDescription = [
            `考核名称：${examRow.title}`,
            `分配方式：${modeLabel}（涉及 ${uniqueAttemptIds.length} 份考卷、${uniqueQuestionIds.length} 道题目，共 ${resolvedPairs.length} 个评分项）`,
            '请点击「前往在线阅卷工作台」查看分配给你的具体考卷、题目与组长备注，全部评分完成后本任务单将自动结单。',
          ].join('\n');

          const assignmentId = randomUUID();
          const at = now();
          const linkUrl = `/exams/#/grading-task/${encodeURIComponent(assignmentId)}`;
          const taskInfo = createExamGradingTaskInsideTx({
            teamId: examRow.team_id || defaultTeamForTrack(examRow.track),
            creatorId: user.id,
            assigneeId,
            title: finalTitle,
            description: taskDescription,
            priority,
            dueDate,
            dueTime,
            assignmentId,
            linkUrl,
            at,
          });

          db.prepare(`
            INSERT INTO exam_grading_assignments(
              id, exam_id, assignee_id, assigned_by, mode, title, note,
              priority, due_date, due_time, task_id, task_number, status,
              created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
          `).run(
            assignmentId, examRow.id, assigneeId, user.id, mode, finalTitle, note,
            priority, taskInfo.dueDate, taskInfo.dueTime, taskInfo.taskId, taskInfo.taskNumber,
            at, at,
          );

          const insertItem = db.prepare(`
            INSERT INTO exam_grading_assignment_items(assignment_id, attempt_id, question_id)
            VALUES(?, ?, ?)
          `);
          for (const p of resolvedPairs) {
            insertItem.run(assignmentId, p.attemptId, p.questionId);
          }

          const assigneeName = displayNameOf(assigneeId);
          const leaderName = displayNameOf(user.id);
          for (const aid of uniqueAttemptIds) {
            const a = attemptMap.get(aid);
            syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
            logExamEvent(aid, examRow.id, user.id, a.status, 'grading_assigned', `${leaderName} 将阅卷任务（${modeLabel}）指派给 ${assigneeName}（任务 #${taskInfo.taskNumber}）`);
          }

          createNotification({
            recipients: [assigneeId],
            category: 'task',
            eventType: 'exam_grading_assigned',
            title: `你收到新的阅卷任务：${finalTitle}`,
            body: `${leaderName} 向你下发了《${examRow.title}》阅卷任务（${modeLabel}，共 ${resolvedPairs.length} 项，已同步创建任务 #${taskInfo.taskNumber}，DDL：${taskInfo.dueDate} ${taskInfo.dueTime}）。`,
            linkUrl,
            actor: user,
            excludeActor: false,
            meta: { examId: examRow.id, assignmentId, taskNumber: taskInfo.taskNumber, mode },
            at,
          });

          const row = db.prepare(`
            SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
            FROM exam_grading_assignments a
            JOIN exams e ON e.id = a.exam_id
            WHERE a.id = ?
          `).get(assignmentId);
          return hydrateGradingAssignmentSummary(row);
        });

        return json(res, { assignment: createdSummary }, 201);
      }
    }

    const cancelAssignMatch = sub.match(/^grading-assignments\/([a-f0-9-]+)$/);
    if (cancelAssignMatch && method === 'DELETE') {
      if (!isManager) fail(403, '无权撤回阅卷任务。');
      const assignmentId = cancelAssignMatch[1];
      const existingAssign = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=? AND exam_id=?').get(assignmentId, examRow.id);
      if (!existingAssign) fail(404, '找不到该阅卷任务。');
      runTx(() => {
        const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
        if (!latestExam || !canManageExam(user, latestExam)) {
          fail(403, '考试归属或组长权限已变更，无权撤回阅卷任务。');
        }
        const at = now();
        const coveredAttemptIds = db.prepare('SELECT DISTINCT attempt_id FROM exam_grading_assignment_items WHERE assignment_id=?')
          .all(existingAssign.id)
          .map((r) => r.attempt_id);
        db.prepare("UPDATE exam_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, existingAssign.id);
        cancelExamGradingTaskInsideTx({ taskId: existingAssign.task_id });
        for (const aid of coveredAttemptIds) {
          syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
        }
        createNotification({
          recipients: [existingAssign.assignee_id],
          category: 'task',
          eventType: 'exam_grading_cancelled',
          title: `阅卷任务已撤回：${existingAssign.title}`,
          body: `${displayNameOf(user.id)} 撤回了你负责的《${examRow.title}》阅卷任务，对应任务单已同步移除。`,
          linkUrl: '/exams/',
          actor: user,
          excludeActor: false,
          meta: { examId: examRow.id, assignmentId: existingAssign.id },
          at,
        });
      });
      return json(res, { ok: true });
    }

    const gradeDetailMatch = sub.match(/^attempts\/([a-f0-9-]+)\/(detail|approve|grade|reset|files\.zip)$/);
    if (gradeDetailMatch) {
      if (!isManager) fail(403, '无权执行监考或阅卷操作。');
      const [, targetAttemptId, action] = gradeDetailMatch;
      const targetAttempt = db.prepare('SELECT * FROM exam_attempts WHERE id=? AND exam_id=?').get(targetAttemptId, examRow.id);
      if (!targetAttempt) fail(404, '找不到该考生记录。');

      if (action === 'detail' && method === 'GET') {
        const judged = await reconcileAndJudgeAttempt(targetAttempt, examRow);
        return json(res, hydrateAttemptPayload(judged, examRow, user, { managerMode: true }));
      }

      if (action === 'approve' && method === 'POST') {
        const reconciled = await reconcileAndJudgeAttempt(targetAttempt, examRow);
        if (!reconciled.is_active) fail(409, '该场考卷已被重置失效，无法审批。');
        if (!['submitted', 'terminated_violation'].includes(reconciled.status)) {
          fail(409, '考生尚未交卷，请在交卷后再进行组长审批。');
        }
        const input = await body(req);
        const decision = input.decision === 'rejected' ? 'rejected' : 'approved';
        const note = String(input.note || '').trim().slice(0, 500);
        const updated = runTx(() => {
          const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
          if (!latestExam || !canManageExam(user, latestExam)) {
            fail(403, '考试归属或组长权限已变更，无权审批该考卷。');
          }
          const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
          if (!cur || !cur.is_active || !['submitted', 'terminated_violation'].includes(cur.status)) {
            fail(409, '考卷状态已变化，请刷新后重试。');
          }
          const at = now();
          db.prepare(`
            UPDATE exam_attempts
            SET review_status=?, review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
            WHERE id=?
          `).run(decision, user.id, at, note, at, cur.id);
          const approverName = displayNameOf(user.id);
          if (decision === 'rejected') {
            pruneOpenAssignmentsForAttemptInsideTx(cur.id, examRow, user.id, `${approverName} 驳回了该考生考卷`, at);
            logExamEvent(cur.id, examRow.id, user.id, cur.status, 'review_rejected', `${approverName} 驳回了该考卷${note ? `：${note}` : ''}`);
          } else {
            logExamEvent(cur.id, examRow.id, user.id, cur.status, 'review_approved', `${approverName} 审批通过了该考卷${note ? `：${note}` : ''}`);
          }
          return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(cur.id);
        });
        return json(res, {
          ok: true,
          attempt: {
            id: updated.id,
            reviewStatus: updated.review_status,
            reviewStatusLabel: REVIEW_STATUS_LABELS[updated.review_status] || '',
            reviewApprovedBy: updated.review_approved_by,
            reviewApproverName: updated.review_approved_by ? displayNameOf(updated.review_approved_by) : '',
            reviewApprovedAt: updated.review_approved_at,
            reviewNote: updated.review_note,
          },
        });
      }

      if (action === 'grade' && method === 'PUT') {
        const reconciled = await reconcileAndJudgeAttempt(targetAttempt, examRow);
        if (!reconciled.is_active) {
          fail(409, '该场考卷已被重置失效，无法保存人工阅卷成绩。');
        }
        if (!['submitted', 'terminated_violation'].includes(reconciled.status)) {
          fail(409, '考生尚未交卷，请在交卷后再保存人工阅卷成绩。');
        }
        const input = await body(req);
        const scores = input.scores && typeof input.scores === 'object' ? input.scores : {};
        const notes = input.notes && typeof input.notes === 'object' ? input.notes : {};
        const graderComment = String(input.graderComment ?? reconciled.grader_comment ?? '').trim().slice(0, 2000);
        const markGraded = input.markGraded !== false;

        const updated = runTx(() => {
          const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
          if (!latestExam || !canManageExam(user, latestExam)) {
            fail(403, '考试归属或组长权限已变更，无权保存阅卷成绩。');
          }
          const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
          if (!cur || !cur.is_active || !['submitted', 'terminated_violation'].includes(cur.status)) {
            fail(409, '考生考卷状态已变更，请刷新后重试。');
          }
          if (cur.review_status !== 'approved') {
            fail(409, cur.review_status === 'rejected'
              ? '该考卷已被驳回，请先在「考卷审批」中审批通过后再进行阅卷打分。'
              : '该考卷尚未审批通过，请先在「考卷审批」中审批通过后再进行阅卷打分。');
          }
          const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
          const qMap = new Map(questions.map((q) => [q.id, q]));
          const at = now();

          const upsertScore = db.prepare(`
            INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, manual_score, grader_note, graded_by, graded_at, frozen, updated_at)
            VALUES(?, ?, ?, '{}', ?, ?, ?, ?, 1, ?)
            ON CONFLICT(attempt_id, question_id) DO UPDATE SET
              manual_score = excluded.manual_score,
              grader_note = excluded.grader_note,
              graded_by = excluded.graded_by,
              graded_at = excluded.graded_at,
              updated_at = excluded.updated_at
          `);
          const syncOpenItemStmt = db.prepare(`
            UPDATE exam_grading_assignment_items
            SET graded_at=?, graded_by=?
            WHERE attempt_id=? AND question_id=? AND assignment_id IN (
              SELECT id FROM exam_grading_assignments WHERE exam_id=? AND status='open'
            )
          `);
          for (const [qid, rawScore] of Object.entries(scores)) {
            const q = qMap.get(qid);
            if (!q) continue;
            const scoreVal = validateManualScore(rawScore, q);
            const noteVal = String(notes[qid] ?? '').trim().slice(0, 1000);
            upsertScore.run(cur.id, q.id, q.section, scoreVal, noteVal, scoreVal !== null ? user.id : null, scoreVal !== null ? at : null, at);
            if (scoreVal !== null) {
              syncOpenItemStmt.run(at, user.id, cur.id, q.id, examRow.id);
            }
          }
          for (const [qid, rawNote] of Object.entries(notes)) {
            if (Object.hasOwn(scores, qid)) continue;
            const q = qMap.get(qid);
            if (!q) continue;
            db.prepare('UPDATE exam_answers SET grader_note=?, updated_at=? WHERE attempt_id=? AND question_id=?')
              .run(String(rawNote ?? '').trim().slice(0, 1000), at, cur.id, q.id);
          }

          // If manager marks the entire attempt graded, settle any open grading-assignment items for this attempt and reconcile linked tasks.
          const affectedOpenAssigns = db.prepare(`
            SELECT DISTINCT a.id
            FROM exam_grading_assignments a
            JOIN exam_grading_assignment_items i ON i.assignment_id = a.id
            WHERE a.exam_id = ? AND a.status = 'open' AND i.attempt_id = ?
          `).all(examRow.id, cur.id).map((r) => r.id);
          if (markGraded && affectedOpenAssigns.length) {
            db.prepare(`
              UPDATE exam_grading_assignment_items
              SET graded_at = COALESCE(graded_at, ?), graded_by = COALESCE(graded_by, ?)
              WHERE attempt_id = ? AND assignment_id IN (
                SELECT id FROM exam_grading_assignments WHERE exam_id = ? AND status = 'open'
              )
            `).run(at, user.id, cur.id, examRow.id);
          }
          for (const aid of affectedOpenAssigns) {
            const aRow = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(aid);
            if (!aRow || aRow.status !== 'open') continue;
            const st = db.prepare(`
              SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
              FROM exam_grading_assignment_items WHERE assignment_id=?
            `).get(aid);
            if (Number(st?.total || 0) > 0 && Number(st?.remaining || 0) === 0) {
              finalizeAssignmentCompletionInsideTx(aRow, examRow, user.id, Number(st.total), at);
            }
          }

          recalculateAttemptScoresInsideTx(cur.id, examRow.id);
          db.prepare(`
            UPDATE exam_attempts
            SET grading_status=?, graded_by=?, graded_at=?, grader_comment=?, updated_at=?
            WHERE id=?
          `).run(markGraded ? 'graded' : 'pending', markGraded ? user.id : null, markGraded ? at : null, graderComment, at, cur.id);
          logExamEvent(cur.id, examRow.id, user.id, cur.status, 'graded', `${displayNameOf(user.id)} 更新了阅卷评分`);
          return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(cur.id);
        });
        return json(res, hydrateAttemptPayload(updated, examRow, user, { managerMode: true }));
      }

      if (action === 'reset' && method === 'POST') {
        runTx(() => {
          const at = now();
          db.prepare('UPDATE exam_attempts SET is_active=0, updated_at=? WHERE id=?').run(at, targetAttempt.id);
          pruneOpenAssignmentsForAttemptInsideTx(targetAttempt.id, examRow, user.id, '考生考卷已被组长重置重考', at);
          logExamEvent(targetAttempt.id, examRow.id, user.id, targetAttempt.status, 'reset', `${displayNameOf(user.id)} 重置了该考生的本次考卷，允许重新参加`);
        });
        return json(res, { ok: true });
      }

      if (action === 'files.zip' && method === 'GET') {
        return streamAttemptZip(res, examRow, [targetAttempt]);
      }
    }

    if (sub === 'submissions.zip' && method === 'GET') {
      if (!isManager) fail(403, '无权打包下载全部考生实机文件。');
      const rows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC').all(examRow.id);
      return streamAttemptZip(res, examRow, rows);
    }

    if (sub === 'grades.csv' && method === 'GET') {
      if (!isManager) fail(403, '无权导出成绩表。');
      const rows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY total_score DESC, started_at ASC').all(examRow.id);
      const users = userSummaryMap(rows.map((r) => r.user_id));
      const fileCounts = new Map(
        db.prepare('SELECT attempt_id, COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE exam_id=?) GROUP BY attempt_id')
          .all(examRow.id)
          .map((r) => [r.attempt_id, Number(r.cnt)]),
      );
      const statusText = {
        written: '笔试进行中',
        practical: '实机进行中',
        submitted: '已交卷',
        terminated_violation: '切屏强制交卷',
      };
      const lines = [
        ['姓名', '用户名', '考试状态', '审批状态', '开考时间', '笔试冻结时间', '最终交卷时间', '违纪次数', '违纪原因', '实机文件数', '客观分', '主观分', '总分', '阅卷状态', '阅卷评语'].map(csvEscape).join(','),
      ];
      for (const a of rows) {
        const u = users.get(a.user_id) || { username: `user${a.user_id}`, name: displayNameOf(a.user_id) };
        lines.push([
          u.name,
          u.username,
          statusText[a.status] || a.status,
          REVIEW_STATUS_LABELS[a.review_status || 'none'] || a.review_status || '',
          a.started_at || '',
          a.written_submitted_at || '',
          a.submitted_at || '',
          a.violation_count || 0,
          a.terminated_reason || '',
          fileCounts.get(a.id) || 0,
          roundScore(a.auto_score),
          roundScore(a.manual_score),
          roundScore(a.total_score),
          a.grading_status === 'graded' ? '已阅卷' : '待阅卷',
          a.grader_comment || '',
        ].map(csvEscape).join(','));
      }
      const csvBuffer = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
      const csvName = `${safeZipSegment(examRow.title)}_成绩表.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': csvBuffer.byteLength,
        'Cache-Control': 'private, no-store',
        'Content-Disposition': contentDisposition('attachment', csvName, 'exam-scores.csv'),
      });
      res.end(csvBuffer);
      return;
    }
  }

  fail(404, '未找到对应的考试接口。');
}

registerAutoApprovalHandler('exam_attempt', {
  applyPending: (approver, scopeId, customNote) => {
    sweepExpiredActiveAttempts();
    return runTx(() => {
      const rows = db.prepare(`
        SELECT a.id, a.exam_id, a.status, a.review_status
        FROM exam_attempts a
        WHERE a.is_active = 1
          AND a.status IN ('submitted', 'terminated_violation')
          AND a.review_status IN ('pending_approval', 'none')
        ORDER BY a.submitted_at ASC, a.id ASC
      `).all();
      const examCache = new Map();
      const at = now();
      const approverName = displayNameOf(approver.id);
      const autoNote = formatAutoApprovalNote(customNote, '已按个人自动审批规则通过该考卷');
      const updateStmt = db.prepare(`
        UPDATE exam_attempts
        SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
        WHERE id=?
      `);
      let approvedCount = 0;
      let skippedCount = 0;
      for (const row of rows) {
        let examRow = examCache.get(row.exam_id);
        if (!examRow) {
          examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(row.exam_id);
          if (examRow) examCache.set(row.exam_id, examRow);
        }
        if (!examRow) continue;
        const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
        if (scopeId !== '*' && boundTeamId !== scopeId) continue;
        if (!canManageExam(approver, examRow)) {
          skippedCount++;
          continue;
        }
        updateStmt.run(approver.id, at, autoNote, at, row.id);
        logExamEvent(row.id, examRow.id, approver.id, row.status, 'review_approved', `${approverName} 自动审批通过了该考卷：${autoNote}`);
        approvedCount++;
      }
      return { approvedCount, skippedCount };
    });
  },
});
