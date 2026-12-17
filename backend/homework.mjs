import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { db, getAccountAccess, listAccountAccess, now } from './store.mjs';
import { authenticate, body, contentDisposition, fail, json, requireOrigin } from './auth.mjs';
import { authProvider, homeworkFilesRoot } from './config.mjs';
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
  cancelPendingHomeworkFeishuForUsersTx,
  cancelPendingHomeworkFeishuTx,
  enqueueHomeworkFeishuNotificationsTx,
  getHomeworkFeishuStatus,
  kickHomeworkNotifications,
  retryHomeworkNotifications,
} from './homework-notify.mjs';
import {
  cancelHomeworkGradingTaskInsideTx,
  createHomeworkGradingTaskInsideTx,
  syncHomeworkGradingTaskInsideTx,
} from './tasks.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveHomeworkAutoApprover,
} from './auto-approval.mjs';

ensureOrgDutiesInitialized();

export const MAX_HOMEWORK_FILE_BYTES = null;
export const MAX_SUBMISSION_TOTAL_FILE_BYTES = null;
export const MAX_SUBMISSION_FILE_COUNT = 30;
export const MAX_HOMEWORK_ASSET_BYTES = null;
const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;

export const TRACK_PRESETS = [
  { id: 'all', label: '全部', description: '面向全队或跨组综合文件提交作业' },
  { id: 'embedded', label: '电控组', description: '嵌入式 C/C++、STM32 工程、测试视频/截图与实验文档作业' },
  { id: 'mechanical', label: '机械组', description: 'SolidWorks / CAD 模型、工程图、仿真图片/视频与结构设计作业' },
  { id: 'algorithm', label: '算法组', description: 'Python / C++ 源码、测试视频/效果图与实验报告作业' },
  { id: 'hardware', label: '硬件组', description: '嘉立创 EDA 原理图、PCB、Gerber、实测图片/视频与文档作业' },
  { id: 'media', label: '宣运组', description: '图片设计稿、视频成片、文案与运营策划文件作业' },
];

const IMAGE_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.tif', '.tiff', '.heic', '.heif', '.ico',
];
const VIDEO_EXTENSIONS = [
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.wmv', '.flv',
];
const SW_CAD_EXTENSIONS = [
  '.sldprt', '.sldasm', '.slddrw', '.step', '.stp', '.iges', '.igs', '.stl', '.x_t', '.x_b', '.dwg', '.dxf', '.3mf', '.obj', '.f3d', '.prt', '.asm',
];
const C_EMBEDDED_EXTENSIONS = [
  '.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx', '.hxx', '.s', '.ld', '.ioc', '.uvprojx', '.uvoptx', '.hex', '.bin', '.elf', '.axf', '.map', '.cmake', '.mk', '.ino',
];
const PYTHON_SCRIPT_EXTENSIONS = [
  '.py', '.pyw', '.pyi', '.ipynb', '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.log', '.xml', '.sh',
];
const HARDWARE_EDA_EXTENSIONS = [
  '.epro', '.eprj', '.schdoc', '.pcbdoc', '.sch', '.pcb', '.gbr', '.drl', '.kicad_sch', '.kicad_pcb', '.kicad_pro', '.dsn', '.brd',
];
const DOC_DESIGN_EXTENSIONS = [
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.rtf', '.psd', '.ai', '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg',
];
const ARCHIVE_EXTENSIONS = [
  '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.tar.gz', '.bz2', '.xz',
];

const uniqExts = (...groups) => [...new Set(groups.flat())];

export const FILE_PRESETS = {
  all: {
    label: '全部常用文件（图片 / 视频 / SW / C / Python / 硬件 / 文档 / 压缩包）',
    extensions: uniqExts(
      IMAGE_EXTENSIONS,
      VIDEO_EXTENSIONS,
      SW_CAD_EXTENSIONS,
      C_EMBEDDED_EXTENSIONS,
      PYTHON_SCRIPT_EXTENSIONS,
      HARDWARE_EDA_EXTENSIONS,
      DOC_DESIGN_EXTENSIONS,
      ARCHIVE_EXTENSIONS,
    ),
  },
  any: {
    label: '不限文件格式（拦截危险可执行程序外均可提交）',
    extensions: [],
  },
  media: {
    label: '图片与视频（含文档与压缩包）',
    extensions: uniqExts(IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, DOC_DESIGN_EXTENSIONS, ARCHIVE_EXTENSIONS),
  },
  mechanical: {
    label: '机械 SolidWorks / CAD + 图片视频',
    extensions: uniqExts(SW_CAD_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, DOC_DESIGN_EXTENSIONS, ARCHIVE_EXTENSIONS),
  },
  embedded: {
    label: '电控 C / C++ / STM32 + 图片视频',
    extensions: uniqExts(C_EMBEDDED_EXTENSIONS, PYTHON_SCRIPT_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, DOC_DESIGN_EXTENSIONS, ARCHIVE_EXTENSIONS),
  },
  algorithm: {
    label: '算法 Python / C++ + 图片视频',
    extensions: uniqExts(PYTHON_SCRIPT_EXTENSIONS, C_EMBEDDED_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, DOC_DESIGN_EXTENSIONS, ARCHIVE_EXTENSIONS),
  },
  hardware: {
    label: '硬件 EDA / PCB + 图片视频',
    extensions: uniqExts(HARDWARE_EDA_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, DOC_DESIGN_EXTENSIONS, ARCHIVE_EXTENSIONS),
  },
};

const INLINE_IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);

const INLINE_VIDEO_MIMES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.ogg', 'video/ogg'],
]);

const TEXT_PREVIEW_EXTS = new Set([
  '.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx', '.hxx', '.s', '.ld', '.ino', '.cmake', '.mk',
  '.py', '.pyw', '.pyi', '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.log', '.xml', '.sh',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.vbs', '.vbe', '.ps1', '.dll', '.sys',
]);

const QUESTION_TYPES = new Set([
  'file_upload',
]);

const GRADING_MODE_LABELS = {
  by_question: '按提交项分配',
  by_submission: '按份分配',
  mixed: '混合精确指定',
};

const REVIEW_STATUS_LABELS = {
  none: '草稿中',
  pending_approval: '待组长审批',
  approved: '已审批',
  rejected: '已驳回',
};

db.exec(`
  CREATE TABLE IF NOT EXISTS homeworks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    team_id TEXT NOT NULL DEFAULT '',
    track TEXT NOT NULL DEFAULT 'all',
    scope TEXT NOT NULL DEFAULT 'all' CHECK(scope IN ('all','team_only')),
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','closed')),
    due_at TEXT,
    allow_late INTEGER NOT NULL DEFAULT 1 CHECK(allow_late IN (0,1)),
    allow_resubmit INTEGER NOT NULL DEFAULT 1 CHECK(allow_resubmit IN (0,1)),
    show_score_after_grade INTEGER NOT NULL DEFAULT 1 CHECK(show_score_after_grade IN (0,1)),
    show_answer_after_grade INTEGER NOT NULL DEFAULT 0 CHECK(show_answer_after_grade IN (0,1)),
    allowed_languages_json TEXT NOT NULL DEFAULT '["c","python"]',
    published_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homeworks_status_updated ON homeworks(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS homeworks_track ON homeworks(track, status);

  CREATE TABLE IF NOT EXISTS homework_targets (
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY(homework_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS homework_targets_user ON homework_targets(user_id, homework_id);

  CREATE TABLE IF NOT EXISTS homework_questions (
    id TEXT PRIMARY KEY,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL CHECK(type IN ('single_choice','multiple_choice','true_false','fill_blank','short_answer','code','file_upload')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    points REAL NOT NULL DEFAULT 10,
    required INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0,1)),
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homework_questions_order ON homework_questions(homework_id, sort_order, created_at);

  CREATE TABLE IF NOT EXISTS homework_assets (
    id TEXT PRIMARY KEY,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    question_id TEXT REFERENCES homework_questions(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    uploaded_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homework_assets_hw ON homework_assets(homework_id, question_id, created_at);

  CREATE TABLE IF NOT EXISTS homework_submissions (
    id TEXT PRIMARY KEY,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted')),
    is_late INTEGER NOT NULL DEFAULT 0 CHECK(is_late IN (0,1)),
    submitted_at TEXT,
    review_status TEXT NOT NULL DEFAULT 'none' CHECK(review_status IN ('none','pending_approval','approved','rejected')),
    review_approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    review_approved_at TEXT,
    review_note TEXT NOT NULL DEFAULT '',
    auto_score REAL NOT NULL DEFAULT 0,
    manual_score REAL NOT NULL DEFAULT 0,
    total_score REAL NOT NULL DEFAULT 0,
    grading_status TEXT NOT NULL DEFAULT 'pending' CHECK(grading_status IN ('pending','graded')),
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    graded_at TEXT,
    grader_comment TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(homework_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS homework_submissions_hw ON homework_submissions(homework_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS homework_submissions_user ON homework_submissions(user_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS homework_answers (
    submission_id TEXT NOT NULL REFERENCES homework_submissions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES homework_questions(id) ON DELETE CASCADE,
    answer_json TEXT NOT NULL DEFAULT '{}',
    code_result_json TEXT,
    auto_score REAL NOT NULL DEFAULT 0,
    manual_score REAL,
    grader_note TEXT NOT NULL DEFAULT '',
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    graded_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(submission_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS homework_answers_sub ON homework_answers(submission_id);

  CREATE TABLE IF NOT EXISTS homework_submission_files (
    id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL REFERENCES homework_submissions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES homework_questions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    original_name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homework_submission_files_sub ON homework_submission_files(submission_id, question_id, created_at);

  CREATE TABLE IF NOT EXISTS homework_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id TEXT NOT NULL REFERENCES homework_submissions(id) ON DELETE CASCADE,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    event_type TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS homework_events_sub ON homework_events(submission_id, id ASC);

  CREATE TABLE IF NOT EXISTS homework_grading_assignments (
    id TEXT PRIMARY KEY,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assigned_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('by_question','by_submission','mixed')),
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
  CREATE INDEX IF NOT EXISTS homework_grading_assign_hw ON homework_grading_assignments(homework_id, status, created_at DESC);
  CREATE INDEX IF NOT EXISTS homework_grading_assign_user ON homework_grading_assignments(assignee_id, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS homework_grading_assignment_items (
    assignment_id TEXT NOT NULL REFERENCES homework_grading_assignments(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL REFERENCES homework_submissions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES homework_questions(id) ON DELETE CASCADE,
    graded_at TEXT,
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY(assignment_id, submission_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS homework_grading_items_sub ON homework_grading_assignment_items(submission_id, question_id);
`);

// ---------------------------------------------------------------------------
// Utility & Permission Helpers
// ---------------------------------------------------------------------------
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
        groupNames: getOrgUserGroupNames(acc.id),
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

function trackForTeamId(teamId) {
  if (!teamId) return 'all';
  const row = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId);
  const name = row?.name || '';
  const map = {
    '机械组': 'mechanical',
    '电控组': 'embedded',
    '算法组': 'algorithm',
    '硬件组': 'hardware',
    '宣运组': 'media',
  };
  return map[name] || 'all';
}

function canManageAllHomeworks(user) {
  return Boolean(user && !user.personalOnly && isFullSiteAdmin(user));
}

function canCreateHomework(user) {
  if (!user || user.personalOnly) return false;
  if (canManageAllHomeworks(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

function canManageHomework(user, hw) {
  if (!user || user.personalOnly || !hw) return false;
  if (canManageAllHomeworks(user)) return true;
  const boundTeamId = hw.team_id || defaultTeamForTrack(hw.track);
  if (!boundTeamId) return false;
  return leadsOrgTeam(user.id, boundTeamId);
}

function getHomeworkTargetUserIds(homeworkId) {
  if (!homeworkId) return [];
  return db.prepare('SELECT user_id FROM homework_targets WHERE homework_id=? ORDER BY user_id ASC')
    .all(homeworkId)
    .map((r) => Number(r.user_id))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

function getHomeworkTargetMembers(homeworkId) {
  const ids = getHomeworkTargetUserIds(homeworkId);
  if (!ids.length) return [];
  const uMap = userSummaryMap(ids);
  return ids
    .map((id) => uMap.get(id) || { id, username: `user${id}`, name: displayNameOf(id), groupNames: [] })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
}

function replaceHomeworkTargetsInsideTx(homeworkId, targetUserIds = [], at = now()) {
  db.prepare('DELETE FROM homework_targets WHERE homework_id=?').run(homeworkId);
  const uniqueIds = [...new Set((targetUserIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!uniqueIds.length) return;
  const stmt = db.prepare('INSERT OR IGNORE INTO homework_targets(homework_id, user_id, created_at) VALUES(?, ?, ?)');
  for (const uid of uniqueIds) {
    stmt.run(homeworkId, uid, at);
  }
}

function listAssignableMembersForManager(user) {
  if (!canCreateHomework(user)) return [];
  const fullAccess = canManageAllHomeworks(user);
  const ledSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    const ledTeamIds = userLedOrgTeamIds(u.id);
    if (!fullAccess) {
      const inLedTeam = teamIds.some((tid) => ledSet.has(tid));
      if (!inLedTeam) continue;
    }
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      teamIds,
      ledTeamIds,
      groupNames: getOrgUserGroupNames(u.id),
      isSuperAdmin: Boolean(isFullSiteAdmin(u)),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  return out;
}

function canViewOrSubmitHomework(user, hw) {
  if (!user || !hw) return false;
  if (canManageHomework(user, hw)) return true;
  if (hw.status === 'draft') return false;
  const targetIds = getHomeworkTargetUserIds(hw.id);
  if (targetIds.length > 0) {
    return targetIds.includes(user.id);
  }
  if (hw.scope === 'all') return true;
  const boundTeamId = hw.team_id || defaultTeamForTrack(hw.track);
  if (!boundTeamId) return false;
  return getOrgUserTeamIds(user.id).includes(boundTeamId);
}

function requireHomeworkUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录 gitpolar 后再进入作业中心。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function isReachableAccount(acc) {
  if (!acc?.user?.id || acc.user.personalOnly) return false;
  if (authProvider !== 'feishu') return true;
  if (acc.directoryRemoved && !acc.user.superAdmin && !acc.feishuBound) return false;
  return Boolean(acc.feishuTeam || acc.directoryEligible || acc.directoryPending || acc.user.superAdmin);
}

function normalizeDueAt(rawDueAt, rawDueDate, rawDueTime) {
  if (rawDueAt !== undefined) {
    const s = String(rawDueAt || '').trim();
    if (!s) return null;
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) fail(400, '截止时间格式无效。');
    return new Date(ms).toISOString();
  }
  if (rawDueDate !== undefined) {
    const d = String(rawDueDate || '').trim();
    if (!d) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) fail(400, '截止日期格式应为 YYYY-MM-DD。');
    const t = String(rawDueTime || '23:59').trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)) fail(400, '截止时间格式应为 HH:MM。');
    const iso = `${d}T${t}:00+08:00`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) fail(400, '截止日期时间无效。');
    return new Date(ms).toISOString();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// File Upload Streaming & Sanitization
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
  const hasExplicit = (Array.isArray(raw) && raw.length > 0) || (typeof raw === 'string' && raw.trim().length > 0);
  if (!hasExplicit && fallbackPreset === 'any') {
    return [];
  }
  let list = [];
  if (Array.isArray(raw) && raw.length > 0) {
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
  if (normalized.length) return normalized;
  return fallbackPreset === 'any' ? [] : FILE_PRESETS.all.extensions;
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

function classifyFileMeta(filename, baseUrl) {
  const ext = extractFileExt(filename);
  let category = 'other';
  if (IMAGE_EXTENSIONS.includes(ext)) category = 'image';
  else if (VIDEO_EXTENSIONS.includes(ext)) category = 'video';
  else if (SW_CAD_EXTENSIONS.includes(ext)) category = 'cad';
  else if (C_EMBEDDED_EXTENSIONS.includes(ext)) category = 'c';
  else if (PYTHON_SCRIPT_EXTENSIONS.includes(ext)) category = 'python';
  else if (HARDWARE_EDA_EXTENSIONS.includes(ext)) category = 'hardware';
  else if (ARCHIVE_EXTENSIONS.includes(ext)) category = 'archive';
  else if (DOC_DESIGN_EXTENSIONS.includes(ext)) category = 'doc';

  let previewKind = 'none';
  let previewUrl = null;
  if (INLINE_IMAGE_MIMES.has(ext)) {
    previewKind = 'image';
    previewUrl = `${baseUrl}?inline=1`;
  } else if (INLINE_VIDEO_MIMES.has(ext)) {
    previewKind = 'video';
    previewUrl = `${baseUrl}?inline=1`;
  } else if (TEXT_PREVIEW_EXTS.has(ext)) {
    previewKind = 'text';
    previewUrl = `${baseUrl}?preview=text`;
  }
  return { category, previewKind, previewUrl };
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

async function parseMultipartUploadToFile(req, tmpPath, { allowedFields = new Set(['questionId']) } = {}) {
  const boundary = extractMultipartBoundary(req.headers['content-type'] || '');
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
    sha.update(slice);
    await writeAllToHandle(fileHandle, slice);
  };

  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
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
            if (hasFile) fail(400, '单次请求仅支持上传一个文件。');
            hasFile = true;
            fileName = sanitizeFileName(filename);
            fileMime = contentType || 'application/octet-stream';
            fileHandle = await open(tmpPath, 'w');
            state = 'file';
          } else {
            currentFieldName = name;
            fieldChunks = [];
            fieldBytes = 0;
            state = 'field';
          }
          progress = true;
        } else if (state === 'file') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            await appendFileSlice(buf.subarray(0, idx));
            await fileHandle.close();
            fileHandle = null;
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeEnd = buf.length - keepTail;
            await appendFileSlice(buf.subarray(0, safeEnd));
            buf = buf.subarray(safeEnd);
          }
        } else if (state === 'field') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            const tail = buf.subarray(0, idx);
            fieldBytes += tail.length;
            if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
            fieldChunks.push(tail);
            if (allowedFields.has(currentFieldName)) {
              fields[currentFieldName] = Buffer.concat(fieldChunks).toString('utf8');
            }
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeEnd = buf.length - keepTail;
            fieldBytes += safeEnd;
            if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
            fieldChunks.push(buf.subarray(0, safeEnd));
            buf = buf.subarray(safeEnd);
          }
        }
      }
    }
    if (state !== 'done' || !hasFile) {
      fail(400, '上传表单不完整或未选择文件。');
    }
    if (fileSize === 0) {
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
    if (fileHandle) await fileHandle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    activeUploads = Math.max(0, activeUploads - 1);
  }
}

async function streamStoredFile(req, res, filePath, originalName, { inline = false, previewText = false } = {}) {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    fail(404, '找不到该文件内容，可能已被清理。');
  }
  try {
    const info = await handle.stat();
    const ext = extractFileExt(originalName);

    if (previewText) {
      if (!TEXT_PREVIEW_EXTS.has(ext)) {
        fail(415, '该文件格式不支持文本在线预览，请直接下载查看。');
      }
      const readLen = Math.min(info.size, MAX_TEXT_PREVIEW_BYTES);
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = readLen > 0 ? await handle.read(buf, 0, readLen, 0) : { bytesRead: 0 };
      const text = buf.subarray(0, bytesRead).toString('utf8');
      return json(res, {
        name: originalName,
        ext,
        sizeBytes: info.size,
        truncated: info.size > MAX_TEXT_PREVIEW_BYTES,
        text,
      });
    }

    const encodedName = encodeURIComponent(originalName || 'download.bin').replaceAll("'", '%27');
    const safeInlineMime = inline ? (INLINE_IMAGE_MIMES.get(ext) || INLINE_VIDEO_MIMES.get(ext) || null) : null;

    if (safeInlineMime) {
      const rangeHeader = String(req.headers.range || '').trim();
      const baseHeaders = {
        'Content-Type': safeInlineMime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition('inline', originalName, 'preview'),
      };
      if (rangeHeader && info.size > 0) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (!m || (!m[1] && !m[2])) {
          res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
          res.end();
          return;
        }
        let start = m[1] ? Number(m[1]) : Math.max(0, info.size - Number(m[2]));
        let end = m[2] && m[1] ? Number(m[2]) : info.size - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= info.size || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
          res.end();
          return;
        }
        end = Math.min(end, info.size - 1);
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${info.size}`,
          'Content-Length': chunkLen,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
        return;
      }
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': info.size,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ autoClose: false }), res);
      return;
    }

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

function safeZipSegment(name, fallback = 'item') {
  const s = String(name || '')
    .replace(/[\r\n\0/\\:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return (s || fallback).slice(0, 80);
}

function csvEscape(v) {
  const raw = String(v ?? '');
  const guarded = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// Deliverable Normalization & Hydration (File-Submission Only)
// ---------------------------------------------------------------------------
function normalizeQuestionConfig(type, rawConfig = {}, _fallbackTrack = 'all') {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (type !== 'file_upload') {
    fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
  }
  const preset = FILE_PRESETS[cfg.preset] ? cfg.preset : 'all';
  const allowedExtensions = normalizeExtensionList(cfg.allowedExtensions, preset);
  return {
    preset,
    allowedExtensions,
    maxFiles: Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10)),
    requireNote: Boolean(cfg.requireNote),
    gradingRubric: String(cfg.gradingRubric || '').trim(),
  };
}

function hydrateAsset(a) {
  const url = `/api/homework/${encodeURIComponent(a.homework_id)}/assets/${encodeURIComponent(a.id)}`;
  return {
    id: a.id,
    homeworkId: a.homework_id,
    questionId: a.question_id || null,
    name: a.original_name,
    sizeBytes: a.size_bytes,
    ext: a.ext,
    url,
    ...classifyFileMeta(a.original_name, url),
    createdAt: a.created_at,
  };
}

function hydrateQuestion(row, { managerMode = false, graderMode = false, assets = [] } = {}) {
  const config = parseJson(row.config_json, {});
  const preset = FILE_PRESETS[config.preset] ? config.preset : 'all';
  const allowedExtensions = Array.isArray(config.allowedExtensions)
    ? config.allowedExtensions
    : (preset === 'any' ? [] : (FILE_PRESETS[preset]?.extensions || FILE_PRESETS.all.extensions));
  const normalizedCfg = {
    preset,
    allowedExtensions,
    maxFiles: config.maxFiles || 10,
    requireNote: Boolean(config.requireNote),
    ...(managerMode || graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
  };
  return {
    id: row.id,
    homeworkId: row.homework_id,
    sortOrder: row.sort_order,
    type: 'file_upload',
    title: row.title,
    prompt: row.prompt,
    points: roundScore(row.points),
    required: Boolean(row.required),
    assets: assets.map(hydrateAsset),
    config: normalizedCfg,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isAutoGradedQuestion() {
  return false;
}

function validateManualScore(raw, questionRow) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  const maxPts = roundScore(questionRow.points);
  if (!Number.isFinite(n) || n < 0 || n > maxPts) {
    fail(400, `交付项「${questionRow.title}」的得分必须在 0 到 ${maxPts} 之间。`);
  }
  return roundScore(n);
}

function logHomeworkEvent(submissionId, homeworkId, userId, eventType, detail = '') {
  db.prepare(`
    INSERT INTO homework_events(submission_id, homework_id, user_id, event_type, detail, created_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `).run(submissionId, homeworkId, userId, eventType, String(detail || '').slice(0, 500), now());
}

// ---------------------------------------------------------------------------
// Expected Members & Stats Helpers
// ---------------------------------------------------------------------------
function getExpectedMembersForHomework(hwRow) {
  const targetIds = getHomeworkTargetUserIds(hwRow.id);
  if (targetIds.length > 0) {
    const targetSet = new Set(targetIds);
    const accounts = listAccountAccess().filter(isReachableAccount);
    const members = [];
    for (const acc of accounts) {
      const u = acc.user;
      if (!targetSet.has(u.id)) continue;
      members.push({
        id: u.id,
        username: u.username,
        name: (u.name || u.username).trim(),
        groupNames: getOrgUserGroupNames(u.id),
      });
    }
    members.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
    return members;
  }

  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  const accounts = listAccountAccess().filter(isReachableAccount);
  const leaderSet = new Set(
    boundTeamId
      ? db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId).map((r) => r.user_id)
      : [],
  );
  const members = [];
  for (const acc of accounts) {
    const u = acc.user;
    if (boundTeamId) {
      const tids = getOrgUserTeamIds(u.id);
      if (!tids.includes(boundTeamId)) continue;
      if (leaderSet.has(u.id)) continue;
    } else {
      if (isFullSiteAdmin(u)) continue;
    }
    members.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      groupNames: getOrgUserGroupNames(u.id),
    });
  }
  members.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  return members;
}

function getHomeworkApprovalRecipientIds(hwRow) {
  const ids = new Set();
  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  if (boundTeamId) {
    const leadRows = db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId);
    for (const r of leadRows) {
      const acc = getAccountAccess(r.user_id);
      if (isReachableAccount(acc)) ids.add(acc.user.id);
    }
  }
  if (hwRow.created_by) {
    const creatorAcc = getAccountAccess(hwRow.created_by);
    if (isReachableAccount(creatorAcc) && canManageHomework(creatorAcc.user, hwRow)) {
      ids.add(creatorAcc.user.id);
    }
  }
  if (!ids.size) {
    for (const acc of listAccountAccess()) {
      if (isReachableAccount(acc) && canManageAllHomeworks(acc.user)) {
        ids.add(acc.user.id);
      }
    }
  }
  return [...ids];
}

function listEligibleGradersForHomework(user, hwRow) {
  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  const fullAccess = canManageAllHomeworks(user);
  const ledTeamSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    if (!fullAccess) {
      const allowedForTeam = boundTeamId
        ? (teamIds.includes(boundTeamId) || (u.id === user.id && leadsOrgTeam(user.id, boundTeamId)))
        : (teamIds.some((tid) => ledTeamSet.has(tid)) || u.id === user.id);
      if (!allowedForTeam) continue;
    }
    const inHomeworkTeam = Boolean(boundTeamId && teamIds.includes(boundTeamId));
    const groupNames = getOrgUserGroupNames(u.id);
    const isLeader = boundTeamId ? leadsOrgTeam(u.id, boundTeamId) : userLedOrgTeamIds(u.id).length > 0;
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      role: u.role,
      teamIds,
      groupNames,
      inHomeworkTeam,
      isLeader,
    });
  }
  out.sort((a, b) => (
    Number(b.inHomeworkTeam) - Number(a.inHomeworkTeam)
    || Number(a.isLeader) - Number(b.isLeader)
    || a.name.localeCompare(b.name, 'zh-CN')
    || a.id - b.id
  ));
  return out;
}

// ---------------------------------------------------------------------------
// Submission State, Auto-Judging & Grading Task Synchronization
// ---------------------------------------------------------------------------
function assertSubmissionWritableInsideTx(submissionId, hwRow) {
  const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(submissionId);
  if (!cur) fail(404, '找不到该作业提交记录。');
  if (hwRow.status === 'closed') {
    fail(409, '该作业已关闭，无法继续修改或提交。');
  }
  if (hwRow.status === 'draft') {
    fail(409, '该作业尚未发布。');
  }
  if (cur.status === 'submitted') {
    if (cur.review_status === 'rejected' && hwRow.allow_resubmit) {
      return cur;
    }
    fail(409, cur.review_status === 'approved'
      ? '作业已审批通过，无法再修改。'
      : '作业已提交，如需修改请先点击「撤回修改」。');
  }
  return cur;
}

function upsertAnswerInsideTx(submissionId, questionRow, payload, at) {
  const safePayload = payload && typeof payload === 'object'
    ? { text: String(payload.text ?? '').slice(0, 20000) }
    : {};
  const nextJson = JSON.stringify(safePayload);
  const existing = db.prepare('SELECT 1 FROM homework_answers WHERE submission_id=? AND question_id=?')
    .get(submissionId, questionRow.id);

  if (existing) {
    db.prepare(`
      UPDATE homework_answers
      SET answer_json=?, code_result_json=NULL, auto_score=0, updated_at=?
      WHERE submission_id=? AND question_id=?
    `).run(nextJson, at, submissionId, questionRow.id);
  } else {
    db.prepare(`
      INSERT INTO homework_answers(submission_id, question_id, answer_json, code_result_json, auto_score, updated_at)
      VALUES(?, ?, ?, NULL, 0, ?)
    `).run(submissionId, questionRow.id, nextJson, at);
  }
}

function recalculateSubmissionScoresInsideTx(submissionId, homeworkId) {
  const questions = db.prepare('SELECT id FROM homework_questions WHERE homework_id=?').all(homeworkId);
  const answers = db.prepare('SELECT question_id, manual_score FROM homework_answers WHERE submission_id=?').all(submissionId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));

  let manualTotal = 0;
  for (const q of questions) {
    const aRow = ansMap.get(q.id);
    if (aRow && aRow.manual_score !== null && aRow.manual_score !== undefined) {
      manualTotal += Number(aRow.manual_score) || 0;
    }
  }

  manualTotal = roundScore(manualTotal);
  const sub = db.prepare('SELECT grading_status FROM homework_submissions WHERE id=?').get(submissionId);
  const nextGradingStatus = sub?.grading_status === 'graded' ? 'graded' : 'pending';

  db.prepare(`
    UPDATE homework_submissions
    SET auto_score=0, manual_score=?, total_score=?, grading_status=?, updated_at=?
    WHERE id=?
  `).run(manualTotal, manualTotal, nextGradingStatus, now(), submissionId);

  return { autoScore: 0, manualScore: manualTotal, totalScore: manualTotal, gradingStatus: nextGradingStatus };
}

function hasAssignedGradingItem(userId, submissionId, questionId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM homework_grading_assignment_items i
    JOIN homework_grading_assignments a ON a.id = i.assignment_id
    JOIN homework_submissions s ON s.id = i.submission_id
    WHERE a.assignee_id = ?
      AND a.status <> 'cancelled'
      AND s.status = 'submitted'
      AND s.review_status = 'approved'
      AND i.submission_id = ?
      AND i.question_id = ?
    LIMIT 1
  `).get(userId, submissionId, questionId));
}

function hasAnyAssignedHomeworkTask(userId, homeworkId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM homework_grading_assignments
    WHERE assignee_id = ? AND homework_id = ? AND status <> 'cancelled'
    LIMIT 1
  `).get(userId, homeworkId));
}

function cancelHomeworkTasksInsideTx(homeworkId) {
  const rows = db.prepare('SELECT id, task_id FROM homework_grading_assignments WHERE homework_id=?').all(homeworkId);
  for (const r of rows) {
    if (r.task_id) cancelHomeworkGradingTaskInsideTx({ taskId: r.task_id });
    db.prepare("UPDATE user_notifications SET link_url='/homework/' WHERE link_url=?")
      .run(`/homework/#/grading-task/${encodeURIComponent(r.id)}`);
  }
  const enc = encodeURIComponent(homeworkId);
  db.prepare("UPDATE user_notifications SET link_url='/homework/' WHERE link_url IN (?, ?, ?, ?)").run(
    `/homework/#/work/${enc}`,
    `/homework/#/approval/${enc}`,
    `/homework/#/grading/${enc}`,
    `/homework/#/stats/${enc}`,
  );
}

function finalizeAssignmentCompletionInsideTx(assignmentRow, hwRow, actorId, totalItems, at = now()) {
  const wasCompleted = assignmentRow.status === 'completed';
  db.prepare("UPDATE homework_grading_assignments SET status='completed', completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?")
    .run(at, at, assignmentRow.id);
  syncHomeworkGradingTaskInsideTx({ taskId: assignmentRow.task_id, actorId, completed: true, at });
  if (!wasCompleted) {
    const actorName = displayNameOf(actorId);
    createNotification({
      recipients: [assignmentRow.assigned_by],
      category: 'task',
      eventType: 'homework_grading_completed',
      title: `作业批改任务已完成：${assignmentRow.title}`,
      body: `${actorName} 已完成《${hwRow.title}》的作业批改任务（共 ${totalItems} 项），关联任务已自动结单。`,
      linkUrl: `/homework/#/grading/${encodeURIComponent(hwRow.id)}`,
      actor: actorId,
      excludeActor: false,
      meta: { homeworkId: hwRow.id, assignmentId: assignmentRow.id, taskNumber: assignmentRow.task_number },
      at,
    });
  }
}

function reconcileOpenAssignmentsAfterPruneInsideTx(assignmentIds, hwRow, actorId, cancelReason, at = now()) {
  for (const aid of assignmentIds) {
    const a = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(aid);
    if (!a || a.status !== 'open') continue;
    const stats = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
      FROM homework_grading_assignment_items WHERE assignment_id=?
    `).get(aid);
    const total = Number(stats?.total || 0);
    const remaining = Number(stats?.remaining || 0);
    if (total === 0) {
      db.prepare("UPDATE homework_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, aid);
      cancelHomeworkGradingTaskInsideTx({ taskId: a.task_id });
      createNotification({
        recipients: [a.assignee_id],
        category: 'task',
        eventType: 'homework_grading_cancelled',
        title: `作业批改任务已自动撤回：${a.title}`,
        body: `${cancelReason}，关联作业批改任务已取消。`,
        linkUrl: '/homework/',
        actor: actorId,
        excludeActor: false,
        meta: { homeworkId: hwRow.id, assignmentId: aid },
        at,
      });
    } else if (remaining === 0) {
      finalizeAssignmentCompletionInsideTx(a, hwRow, actorId, total, at);
    }
  }
}

function pruneOpenAssignmentsForSubmissionInsideTx(submissionId, hwRow, actorId, reasonText, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM homework_grading_assignment_items i
    JOIN homework_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.submission_id = ?
  `).all(submissionId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM homework_grading_assignment_items WHERE assignment_id=? AND submission_id=?');
  for (const aid of affected) delStmt.run(aid, submissionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, hwRow, actorId, reasonText, at);
}

function pruneOpenAssignmentsForQuestionInsideTx(questionId, hwRow, actorId, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM homework_grading_assignment_items i
    JOIN homework_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.question_id = ?
  `).all(questionId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM homework_grading_assignment_items WHERE assignment_id=? AND question_id=?');
  for (const aid of affected) delStmt.run(aid, questionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, hwRow, actorId, '原分配作业题目已被删除', at);
}

function syncSubmissionGradingCompletionInsideTx(submissionId, hwRow, actorId, at = now()) {
  const curSub = db.prepare('SELECT id, user_id, status, review_status, grading_status FROM homework_submissions WHERE id=?').get(submissionId);
  if (!curSub) return;
  recalculateSubmissionScoresInsideTx(submissionId, hwRow.id);
  if (curSub.status !== 'submitted' || curSub.review_status !== 'approved') return;

  const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(hwRow.id);
  const answers = db.prepare('SELECT question_id, manual_score FROM homework_answers WHERE submission_id=?').all(submissionId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const manualQuestions = questions.filter((q) => !isAutoGradedQuestion(q));
  const allManualScored = manualQuestions.every((q) => {
    const a = ansMap.get(q.id);
    return Boolean(a && a.manual_score !== null && a.manual_score !== undefined);
  });
  const ungradedOpenItems = Number(db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM homework_grading_assignment_items i
    JOIN homework_grading_assignments a ON a.id = i.assignment_id
    WHERE i.submission_id = ? AND a.status <> 'cancelled' AND i.graded_at IS NULL
  `).get(submissionId)?.cnt || 0);

  if (allManualScored && ungradedOpenItems === 0) {
    const wasGraded = curSub.grading_status === 'graded';
    db.prepare(`
      UPDATE homework_submissions
      SET grading_status='graded', graded_by=?, graded_at=?, updated_at=?
      WHERE id=?
    `).run(actorId, at, at, submissionId);
    if (!wasGraded && hwRow.show_score_after_grade && curSub.user_id !== actorId) {
      const latest = db.prepare('SELECT total_score FROM homework_submissions WHERE id=?').get(submissionId);
      createNotification({
        recipients: [curSub.user_id],
        category: 'task',
        eventType: 'homework_graded',
        title: `作业已批改：《${hwRow.title}》`,
        body: `你的作业《${hwRow.title}》已完成批改，当前得分 ${roundScore(latest?.total_score || 0)} 分，可点击查看详细评分与评语。`,
        linkUrl: `/homework/#/work/${encodeURIComponent(hwRow.id)}`,
        actor: actorId,
        excludeActor: true,
        meta: { homeworkId: hwRow.id, submissionId },
        at,
      });
    }
  } else {
    db.prepare(`
      UPDATE homework_submissions
      SET grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
      WHERE id=? AND grading_status='graded'
    `).run(at, submissionId);
  }
}

// ---------------------------------------------------------------------------
// Hydration Helpers
// ---------------------------------------------------------------------------
function computeHomeworkStats(hwRow, totalPoints) {
  const subs = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=?').all(hwRow.id);
  const expectedMembers = getExpectedMembersForHomework(hwRow);
  const expectedSet = new Set(expectedMembers.map((m) => m.id));
  const submittedSubs = subs.filter((s) => s.status === 'submitted');
  for (const s of submittedSubs) expectedSet.add(s.user_id);

  let onTime = 0;
  let late = 0;
  let pendingApproval = 0;
  let approved = 0;
  let rejected = 0;
  let graded = 0;
  let ungradedApproved = 0;
  const approvedScores = [];
  const gradedScores = [];

  for (const s of submittedSubs) {
    if (s.is_late) late++;
    else onTime++;
    const rev = s.review_status || 'pending_approval';
    if (rev === 'pending_approval' || rev === 'none') pendingApproval++;
    else if (rev === 'approved') {
      approved++;
      approvedScores.push(roundScore(s.total_score));
      if (s.grading_status === 'graded') {
        graded++;
        gradedScores.push(roundScore(s.total_score));
      } else {
        ungradedApproved++;
      }
    } else if (rev === 'rejected') {
      rejected++;
    }
  }

  const draftCount = subs.filter((s) => s.status === 'draft').length;
  const expectedCount = expectedSet.size;
  const submittedCount = submittedSubs.length;
  const missingCount = Math.max(0, expectedCount - submittedCount);
  const submitRate = expectedCount > 0 ? Math.round((submittedCount / expectedCount) * 1000) / 10 : 0;
  const scoreSource = gradedScores.length ? gradedScores : approvedScores;
  const avgScore = scoreSource.length ? roundScore(scoreSource.reduce((a, b) => a + b, 0) / scoreSource.length) : null;
  const maxScore = scoreSource.length ? Math.max(...scoreSource) : null;
  const minScore = scoreSource.length ? Math.min(...scoreSource) : null;
  const passThreshold = totalPoints > 0 ? totalPoints * 0.6 : 0;
  const passCount = scoreSource.filter((sc) => sc >= passThreshold).length;
  const passRate = scoreSource.length ? Math.round((passCount / scoreSource.length) * 1000) / 10 : null;

  return {
    expectedCount,
    submittedCount,
    draftCount,
    missingCount,
    submitRate,
    onTime,
    late,
    pendingApproval,
    approved,
    rejected,
    graded,
    ungradedApproved,
    avgScore,
    maxScore,
    minScore,
    passRate,
  };
}

function hydrateHomeworkSummary(hwRow, user, mySubmission = null) {
  const qStats = db.prepare(`
    SELECT COUNT(*) AS cnt,
           COALESCE(SUM(points), 0) AS total_points
    FROM homework_questions WHERE homework_id=?
  `).get(hwRow.id);
  const totalPoints = roundScore(qStats?.total_points || 0);
  const manage = canManageHomework(user, hwRow);
  const assetCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM homework_assets WHERE homework_id=? AND question_id IS NULL').get(hwRow.id)?.cnt || 0);
  const dueMs = hwRow.due_at ? Date.parse(hwRow.due_at) : null;
  const isPastDue = Boolean(dueMs && Date.now() > dueMs);

  let mySubPayload = null;
  if (mySubmission) {
    const canSeeScore = Boolean(manage || (hwRow.show_score_after_grade && mySubmission.grading_status === 'graded'));
    mySubPayload = {
      id: mySubmission.id,
      revision: mySubmission.revision,
      status: mySubmission.status,
      isLate: Boolean(mySubmission.is_late),
      submittedAt: mySubmission.submitted_at,
      reviewStatus: mySubmission.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[mySubmission.review_status] || mySubmission.review_status,
      reviewNote: mySubmission.review_note || '',
      gradingStatus: mySubmission.grading_status,
      graderComment: canSeeScore ? (mySubmission.grader_comment || '') : '',
      totalScore: canSeeScore ? roundScore(mySubmission.total_score) : null,
      manualScore: canSeeScore ? roundScore(mySubmission.manual_score) : null,
      updatedAt: mySubmission.updated_at,
    };
  }

  const targetUserIds = getHomeworkTargetUserIds(hwRow.id);
  const targetMode = targetUserIds.length > 0 ? 'selected' : (hwRow.scope === 'team_only' ? 'group' : 'all');

  return {
    id: hwRow.id,
    title: hwRow.title,
    description: hwRow.description,
    teamId: hwRow.team_id || '',
    track: hwRow.track,
    trackLabel: trackLabelFor(hwRow.track, hwRow.team_id),
    scope: hwRow.scope,
    targetMode,
    targetCount: targetUserIds.length,
    status: hwRow.status,
    dueAt: hwRow.due_at || null,
    isPastDue,
    allowLate: Boolean(hwRow.allow_late),
    allowResubmit: Boolean(hwRow.allow_resubmit),
    showScoreAfterGrade: Boolean(hwRow.show_score_after_grade),
    questionCount: Number(qStats?.cnt || 0),
    fileQuestionCount: Number(qStats?.cnt || 0),
    assetCount,
    totalPoints,
    creatorId: hwRow.created_by,
    creatorName: displayNameOf(hwRow.created_by),
    publishedAt: hwRow.published_at || null,
    createdAt: hwRow.created_at,
    updatedAt: hwRow.updated_at,
    canManage: manage,
    canSubmit: canViewOrSubmitHomework(user, hwRow) && hwRow.status === 'published',
    mySubmission: mySubPayload,
    ...(manage ? {
      targetUserIds,
      targetMembers: targetUserIds.length ? getHomeworkTargetMembers(hwRow.id) : [],
      stats: computeHomeworkStats(hwRow, totalPoints),
      feishuNotify: getHomeworkFeishuStatus(hwRow.id),
    } : {}),
  };
}

function hydrateHomeworkQuestions(homeworkId, opts = {}) {
  const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(homeworkId);
  const allAssets = db.prepare('SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NOT NULL ORDER BY created_at ASC').all(homeworkId);
  const byQ = new Map();
  for (const a of allAssets) {
    if (!byQ.has(a.question_id)) byQ.set(a.question_id, []);
    byQ.get(a.question_id).push(a);
  }
  return qRows.map((q) => hydrateQuestion(q, { ...opts, assets: byQ.get(q.id) || [] }));
}

function hydrateSubmissionPayload(subRow, hwRow, user, { managerMode = false } = {}) {
  const isGraded = subRow.grading_status === 'graded';
  const revealScore = Boolean(managerMode || (hwRow.show_score_after_grade && isGraded));
  const questions = hydrateHomeworkQuestions(hwRow.id, { managerMode });
  const hwAssets = db.prepare('SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NULL ORDER BY created_at ASC')
    .all(hwRow.id)
    .map(hydrateAsset);
  const ansRows = db.prepare('SELECT * FROM homework_answers WHERE submission_id=?').all(subRow.id);
  const fileRows = db.prepare('SELECT * FROM homework_submission_files WHERE submission_id=? ORDER BY created_at ASC').all(subRow.id);
  const events = managerMode
    ? db.prepare('SELECT * FROM homework_events WHERE submission_id=? ORDER BY id ASC').all(subRow.id).map((e) => ({
      id: e.id,
      eventType: e.event_type,
      detail: e.detail,
      actorId: e.user_id,
      actorName: displayNameOf(e.user_id),
      createdAt: e.created_at,
    }))
    : [];

  const answers = {};
  for (const a of ansRows) {
    answers[a.question_id] = {
      answer: parseJson(a.answer_json, {}),
      manualScore: revealScore && a.manual_score !== null && a.manual_score !== undefined ? roundScore(a.manual_score) : null,
      graderNote: revealScore ? (a.grader_note || '') : '',
      gradedBy: a.graded_by || null,
      gradedByName: a.graded_by ? displayNameOf(a.graded_by) : '',
      gradedAt: a.graded_at || null,
      updatedAt: a.updated_at,
    };
  }

  const filesByQuestion = {};
  let totalFileBytes = 0;
  for (const f of fileRows) {
    totalFileBytes += Number(f.size_bytes || 0);
    if (!filesByQuestion[f.question_id]) filesByQuestion[f.question_id] = [];
    const fileUrl = `/api/homework/files/${encodeURIComponent(f.id)}`;
    filesByQuestion[f.question_id].push({
      id: f.id,
      questionId: f.question_id,
      name: f.original_name,
      ext: f.ext,
      sizeBytes: f.size_bytes,
      sha256: f.sha256,
      url: fileUrl,
      ...classifyFileMeta(f.original_name, fileUrl),
      createdAt: f.created_at,
    });
  }

  const canEdit = Boolean(
    !managerMode
    && subRow.user_id === user.id
    && hwRow.status === 'published'
    && (subRow.status === 'draft' || (subRow.review_status === 'rejected' && hwRow.allow_resubmit)),
  );
  const canWithdraw = Boolean(
    !managerMode
    && subRow.user_id === user.id
    && hwRow.status === 'published'
    && hwRow.allow_resubmit
    && subRow.status === 'submitted'
    && subRow.review_status === 'pending_approval',
  );

  const studentAcc = getAccountAccess(subRow.user_id)?.user;
  return {
    serverNow: now(),
    homework: hydrateHomeworkSummary(hwRow, user, subRow),
    homeworkAssets: hwAssets,
    submission: {
      id: subRow.id,
      homeworkId: subRow.homework_id,
      userId: subRow.user_id,
      student: studentAcc
        ? { id: studentAcc.id, username: studentAcc.username, name: (studentAcc.name || studentAcc.username).trim(), groupNames: getOrgUserGroupNames(studentAcc.id) }
        : { id: subRow.user_id, username: `user${subRow.user_id}`, name: displayNameOf(subRow.user_id), groupNames: [] },
      revision: subRow.revision,
      status: subRow.status,
      isLate: Boolean(subRow.is_late),
      submittedAt: subRow.submitted_at,
      reviewStatus: subRow.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[subRow.review_status] || subRow.review_status,
      reviewApprovedBy: subRow.review_approved_by || null,
      reviewApproverName: subRow.review_approved_by ? displayNameOf(subRow.review_approved_by) : '',
      reviewApprovedAt: subRow.review_approved_at || null,
      reviewNote: subRow.review_note || '',
      gradingStatus: subRow.grading_status,
      gradedBy: subRow.graded_by || null,
      gradedByName: subRow.graded_by ? displayNameOf(subRow.graded_by) : '',
      gradedAt: subRow.graded_at || null,
      graderComment: revealScore ? (subRow.grader_comment || '') : '',
      manualScore: revealScore ? roundScore(subRow.manual_score) : null,
      totalScore: revealScore ? roundScore(subRow.total_score) : null,
      revealScore,
      canEdit,
      canWithdraw,
      totalFileBytes,
      totalFileCount: fileRows.length,
      createdAt: subRow.created_at,
      updatedAt: subRow.updated_at,
    },
    questions,
    answers,
    filesByQuestion,
    events,
    limits: {
      maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
      maxSubmissionTotalFileBytes: MAX_SUBMISSION_TOTAL_FILE_BYTES,
      maxSubmissionFileCount: MAX_SUBMISSION_FILE_COUNT,
    },
  };
}

function hydrateGradingAssignmentSummary(row) {
  const items = db.prepare(`
    SELECT i.submission_id, i.question_id, i.graded_at,
           s.user_id AS student_id,
           q.title AS question_title, q.sort_order AS question_sort
    FROM homework_grading_assignment_items i
    JOIN homework_submissions s ON s.id = i.submission_id
    JOIN homework_questions q ON q.id = i.question_id
    WHERE i.assignment_id = ?
    ORDER BY q.sort_order ASC, s.submitted_at ASC
  `).all(row.id);

  const submissionIds = [];
  const subSet = new Set();
  const questionIds = [];
  const qSet = new Set();
  const studentNames = [];
  const questionTitles = [];
  let completedCount = 0;

  for (const it of items) {
    if (it.graded_at) completedCount++;
    if (!subSet.has(it.submission_id)) {
      subSet.add(it.submission_id);
      submissionIds.push(it.submission_id);
      studentNames.push(displayNameOf(it.student_id));
    }
    if (!qSet.has(it.question_id)) {
      qSet.add(it.question_id);
      questionIds.push(it.question_id);
      questionTitles.push(it.question_title);
    }
  }

  return {
    id: row.id,
    homeworkId: row.homework_id,
    homeworkTitle: row.hw_title || '',
    trackLabel: row.hw_track ? trackLabelFor(row.hw_track, row.hw_team_id || '') : '',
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
    submissionCount: submissionIds.length,
    questionCount: questionIds.length,
    submissionIds,
    questionIds,
    studentNames,
    questionTitles,
    linkUrl: `/homework/#/grading-task/${encodeURIComponent(row.id)}`,
  };
}

function listMyGradingTasks(user) {
  if (!user?.id) return [];
  const rows = db.prepare(`
    SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
    FROM homework_grading_assignments a
    JOIN homeworks h ON h.id = a.homework_id
    WHERE a.assignee_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, COALESCE(NULLIF(a.due_date, ''), '9999-12-31') ASC, a.created_at DESC
  `).all(user.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

function listHomeworkGradingAssignments(hwRow) {
  const rows = db.prepare(`
    SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
    FROM homework_grading_assignments a
    JOIN homeworks h ON h.id = a.homework_id
    WHERE a.homework_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, a.created_at DESC
  `).all(hwRow.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

function hydrateGradingTaskWorkspace(assignmentRow, hwRow, user) {
  const summary = hydrateGradingAssignmentSummary({
    ...assignmentRow,
    hw_title: hwRow.title,
    hw_track: hwRow.track,
    hw_team_id: hwRow.team_id,
  });
  const rawItems = db.prepare(`
    SELECT i.submission_id, i.question_id, i.graded_at, i.graded_by
    FROM homework_grading_assignment_items i
    JOIN homework_questions q ON q.id = i.question_id
    JOIN homework_submissions s ON s.id = i.submission_id
    WHERE i.assignment_id = ?
    ORDER BY q.sort_order ASC, s.submitted_at ASC
  `).all(assignmentRow.id);

  const subIds = [...new Set(rawItems.map((r) => r.submission_id))];
  const qIds = [...new Set(rawItems.map((r) => r.question_id))];
  const qMap = new Map();
  for (const qid of qIds) {
    const qRow = db.prepare('SELECT * FROM homework_questions WHERE id=?').get(qid);
    if (!qRow) continue;
    const assets = db.prepare('SELECT * FROM homework_assets WHERE question_id=? ORDER BY created_at ASC').all(qid);
    qMap.set(qid, hydrateQuestion(qRow, { graderMode: true, assets }));
  }

  const subMap = new Map();
  for (const sid of subIds) {
    const sRow = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(sid);
    if (sRow) subMap.set(sid, sRow);
  }
  const uMap = userSummaryMap([...subMap.values()].map((s) => s.user_id));

  const items = [];
  for (const r of rawItems) {
    const q = qMap.get(r.question_id);
    const sub = subMap.get(r.submission_id);
    if (!q || !sub) continue;
    const ans = db.prepare('SELECT * FROM homework_answers WHERE submission_id=? AND question_id=?').get(sub.id, q.id);
    const files = db.prepare('SELECT * FROM homework_submission_files WHERE submission_id=? AND question_id=? ORDER BY created_at ASC')
      .all(sub.id, q.id)
      .map((f) => {
        const fileUrl = `/api/homework/files/${encodeURIComponent(f.id)}`;
        return {
          id: f.id,
          name: f.original_name,
          ext: f.ext,
          sizeBytes: f.size_bytes,
          url: fileUrl,
          ...classifyFileMeta(f.original_name, fileUrl),
          createdAt: f.created_at,
        };
      });
    items.push({
      submissionId: sub.id,
      questionId: q.id,
      student: uMap.get(sub.user_id) || { id: sub.user_id, username: `user${sub.user_id}`, name: displayNameOf(sub.user_id), groupNames: [] },
      revision: sub.revision,
      isLate: Boolean(sub.is_late),
      submittedAt: sub.submitted_at,
      question: q,
      answer: ans ? parseJson(ans.answer_json, {}) : {},
      files,
      manualScore: ans && ans.manual_score !== null && ans.manual_score !== undefined ? roundScore(ans.manual_score) : null,
      graderNote: ans?.grader_note || '',
      itemGradedAt: r.graded_at || null,
      itemGradedByName: r.graded_by ? displayNameOf(r.graded_by) : '',
    });
  }

  return {
    assignment: summary,
    homework: {
      id: hwRow.id,
      title: hwRow.title,
      description: hwRow.description,
      track: hwRow.track,
      trackLabel: trackLabelFor(hwRow.track, hwRow.team_id),
      dueAt: hwRow.due_at || null,
    },
    canGrade: assignmentRow.status !== 'cancelled' && (assignmentRow.assignee_id === user.id || canManageHomework(user, hwRow)),
    isManager: canManageHomework(user, hwRow),
    items,
  };
}

// ---------------------------------------------------------------------------
// Homework Creation, Validation & Duplication
// ---------------------------------------------------------------------------
function validateHomeworkMetaInput(input, user, existing = null) {
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title || title.length > 160) fail(400, '请输入 1–160 字的作业名称。');
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 12000);

  let track = String(input.track ?? existing?.track ?? 'all').trim();
  if (!TRACK_PRESETS.some((t) => t.id === track)) track = 'all';

  let teamId = input.teamId !== undefined ? String(input.teamId || '').trim() : (existing?.team_id || '');
  if (input.track !== undefined && input.teamId === undefined) {
    teamId = track === 'all' ? '' : defaultTeamForTrack(track);
  } else if (input.teamId !== undefined && input.track === undefined) {
    track = teamId ? trackForTeamId(teamId) : 'all';
  }
  if (teamId) {
    const teamExists = db.prepare('SELECT id FROM pc_teams WHERE id=?').get(teamId);
    if (!teamExists) fail(400, '所选组织分组不存在。');
    const teamTrack = trackForTeamId(teamId);
    if (track === 'all') {
      track = teamTrack;
    } else if (teamTrack !== 'all' && teamTrack !== track) {
      fail(400, '所属组别与绑定组织分组不一致，请选择同一组别。');
    }
  } else if (track !== 'all') {
    teamId = defaultTeamForTrack(track);
  }

  // Enforce non-admin group leader scoping!
  if (!canManageAllHomeworks(user)) {
    const ledIds = userLedOrgTeamIds(user.id);
    if (!ledIds.length) fail(403, '只有管理员或各组组长可以发布或管理作业。');
    if (!teamId && ledIds.length === 1) {
      teamId = ledIds[0];
      track = trackForTeamId(teamId);
    }
    if (!teamId || !leadsOrgTeam(user.id, teamId)) {
      fail(403, '组长只能发布和管理自己负责组别的作业，跨组或全队无归属作业需管理员操作。');
    }
  }

  let scope = input.scope !== undefined ? String(input.scope) : (existing?.scope || (teamId ? 'team_only' : 'all'));
  const rawTargetMode = input.targetMode !== undefined ? String(input.targetMode || '').trim() : '';
  if (rawTargetMode === 'all' && input.scope === undefined) scope = 'all';
  if (rawTargetMode === 'group' && input.scope === undefined && teamId) scope = 'team_only';
  if (rawTargetMode === 'selected' && input.scope === undefined) scope = teamId ? 'team_only' : 'all';
  if (!['all', 'team_only'].includes(scope)) scope = teamId ? 'team_only' : 'all';
  if (scope === 'team_only' && !teamId) scope = 'all';

  const hasTargetInput = input.targetUserIds !== undefined || input.targetMode !== undefined;
  let targetUserIds = [];
  if (hasTargetInput) {
    if (rawTargetMode === 'group' || rawTargetMode === 'all') {
      targetUserIds = [];
    } else {
      const rawList = Array.isArray(input.targetUserIds) ? input.targetUserIds : [];
      targetUserIds = [...new Set(rawList.map((v) => Number(v)).filter((id) => Number.isSafeInteger(id) && id > 0))];
      if (rawTargetMode === 'selected' && targetUserIds.length === 0) {
        fail(400, '自定义指定组员时，请至少选择一位接收作业的组员。');
      }
    }
  } else if (existing?.id) {
    targetUserIds = getHomeworkTargetUserIds(existing.id);
    if (scope === 'team_only' && teamId && existing.team_id !== teamId && targetUserIds.length > 0) {
      targetUserIds = targetUserIds.filter((uid) => getOrgUserTeamIds(uid).includes(teamId));
    }
  }

  if (targetUserIds.length > 0) {
    const fullAccess = canManageAllHomeworks(user);
    for (const uid of targetUserIds) {
      const acc = getAccountAccess(uid);
      if (!isReachableAccount(acc)) {
        fail(400, '所选接收成员包含无效或未启用的账号，请刷新成员列表后重试。');
      }
      if (!fullAccess) {
        if (!teamId || !getOrgUserTeamIds(uid).includes(teamId)) {
          fail(403, '组长只能选择本组内的成员作为作业接收人。');
        }
      } else if (scope === 'team_only' && teamId && !getOrgUserTeamIds(uid).includes(teamId)) {
        fail(400, '指定成员必须属于当前绑定的组织分组（如需跨组指定请将所属组别设为「全部」）。');
      }
    }
  }

  const parsedDue = normalizeDueAt(input.dueAt, input.dueDate, input.dueTime);
  const dueAt = parsedDue !== undefined ? parsedDue : (existing?.due_at || null);

  const allowLate = input.allowLate !== undefined ? (input.allowLate ? 1 : 0) : (existing?.allow_late ?? 1);
  const allowResubmit = input.allowResubmit !== undefined ? (input.allowResubmit ? 1 : 0) : (existing?.allow_resubmit ?? 1);
  const showScoreAfterGrade = input.showScoreAfterGrade !== undefined ? (input.showScoreAfterGrade ? 1 : 0) : (existing?.show_score_after_grade ?? 1);
  const showAnswerAfterGrade = 0;

  return {
    title,
    description,
    teamId,
    track,
    scope,
    targetUserIds,
    dueAt,
    allowLate,
    allowResubmit,
    showScoreAfterGrade,
    showAnswerAfterGrade,
    allowedLanguagesJson: '[]',
  };
}

function insertHomeworkQuestionInsideTx(homeworkId, track, rawQ, sortOrder) {
  const type = String(rawQ?.type || 'file_upload').trim();
  if (!QUESTION_TYPES.has(type)) {
    fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
  }
  const title = String(rawQ?.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的文件交付项名称。');
  const prompt = String(rawQ?.prompt || '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(rawQ?.points ?? 100))));
  const required = rawQ?.required === false ? 0 : 1;
  const config = normalizeQuestionConfig(type, rawQ?.config, track);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO homework_questions(id, homework_id, sort_order, type, title, prompt, points, required, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, homeworkId, sortOrder, type, title, prompt, points, required, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM homework_questions WHERE id=?').get(id);
}

function notifyHomeworkPublishedInsideTx(hwRow, actor, at = now(), { recipientIds = null } = {}) {
  const rawIds = Array.isArray(recipientIds)
    ? recipientIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : getExpectedMembersForHomework(hwRow).map((m) => m.id);
  const recipients = [...new Set(rawIds)].filter((id) => id !== actor.id);
  if (!recipients.length) return 0;
  const teamLabel = trackLabelFor(hwRow.track, hwRow.team_id);
  const actorName = displayNameOf(actor.id);
  const dueText = hwRow.due_at ? `，截止时间：${new Date(hwRow.due_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}` : '';
  createNotification({
    recipients,
    category: 'task',
    eventType: 'homework_published',
    title: `新作业发布：《${hwRow.title}》`,
    body: `${actorName} 发布了【${teamLabel}】作业《${hwRow.title}》${dueText}，请按时前往作业中心上传提交文件。`,
    linkUrl: `/homework/#/work/${encodeURIComponent(hwRow.id)}`,
    actor,
    excludeActor: true,
    meta: { homeworkId: hwRow.id, track: hwRow.track, teamId: hwRow.team_id },
    at,
  });
  const deliverables = db.prepare(
    'SELECT title, points, required FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC'
  ).all(hwRow.id);
  const totalPoints = roundScore(deliverables.reduce((acc, q) => acc + Number(q.points || 0), 0));
  return enqueueHomeworkFeishuNotificationsTx({
    hwRow,
    actorName,
    teamLabel,
    recipients,
    deliverables,
    totalPoints,
    kind: 'published',
    batchId: Array.isArray(recipientIds) ? `assign:${hwRow.id}:${randomUUID()}` : `publish:${hwRow.id}`,
    at,
  });
}

function createHomeworkWithOptionalQuestions(user, input) {
  const meta = validateHomeworkMetaInput(input, user, null);
  const rawQuestions = Array.isArray(input.questions) && input.questions.length ? input.questions : null;
  const wantPublish = input.status === 'published';
  const notifyMembers = input.notifyMembers !== false;

  const builtQuestions = [];
  if (rawQuestions) {
    builtQuestions.push(...rawQuestions);
  } else {
    const presetKey = FILE_PRESETS[input.filePreset] ? input.filePreset : 'all';
    const maxFiles = Math.min(20, Math.max(1, Number(input.maxFiles) || 10));
    builtQuestions.push({
      type: 'file_upload',
      title: '作业文件提交',
      prompt: '请按作业要求上传相关文件（支持图片、视频、SolidWorks / CAD 文件、C / C++ 文件、Python 文件、文档及压缩包等），并可在下方填写提交说明。',
      points: 100,
      required: true,
      config: {
        preset: presetKey,
        allowedExtensions: input.allowedExtensions !== undefined ? input.allowedExtensions : undefined,
        maxFiles,
        requireNote: false,
        gradingRubric: '按完成度、工程规范与文件清晰度综合评分。',
      },
    });
  }

  let feishuQueued = 0;
  const created = runTx(() => {
    const id = randomUUID();
    const at = now();
    const status = wantPublish ? 'published' : 'draft';
    db.prepare(`
      INSERT INTO homeworks(
        id, title, description, team_id, track, scope, status, due_at,
        allow_late, allow_resubmit, show_score_after_grade, show_answer_after_grade,
        allowed_languages_json, published_at, created_by, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, meta.title, meta.description, meta.teamId, meta.track, meta.scope, status, meta.dueAt,
      meta.allowLate, meta.allowResubmit, meta.showScoreAfterGrade, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, wantPublish ? at : null, user.id, at, at,
    );
    replaceHomeworkTargetsInsideTx(id, meta.targetUserIds, at);
    builtQuestions.forEach((q, idx) => {
      insertHomeworkQuestionInsideTx(id, meta.track, q, idx + 1);
    });
    const row = db.prepare('SELECT * FROM homeworks WHERE id=?').get(id);
    if (wantPublish && notifyMembers) {
      feishuQueued = notifyHomeworkPublishedInsideTx(row, user, at);
    }
    return row;
  });
  if (feishuQueued > 0) kickHomeworkNotifications();
  return created;
}

function assertHomeworkManageableInsideTx(user, homeworkId) {
  const latest = db.prepare('SELECT * FROM homeworks WHERE id=?').get(homeworkId);
  if (!latest) fail(404, '找不到该作业。');
  if (!canManageHomework(user, latest)) fail(403, '作业归属或组长权限已变更，无权执行该操作。');
  return latest;
}

// ---------------------------------------------------------------------------
// Permissions Snapshot Builder
// ---------------------------------------------------------------------------
function buildPermissionsSnapshot(user, managedSummaries = null, myGradingTasks = null) {
  const canManageAny = canCreateHomework(user);
  const tasks = myGradingTasks || listMyGradingTasks(user);
  const openGradingTasksCount = tasks.filter((t) => t.status === 'open').length;

  let pendingApprovalTotal = 0;
  let ungradedApprovedTotal = 0;
  if (canManageAny) {
    const list = managedSummaries || db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC').all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    for (const s of list) {
      pendingApprovalTotal += Number(s.stats?.pendingApproval || 0);
      ungradedApprovedTotal += Number(s.stats?.ungradedApproved || 0);
    }
  }

  return {
    canCreate: canManageAny,
    canManageAll: canManageAllHomeworks(user),
    canManageAny,
    canAccessPublish: canManageAny,
    canAccessApproval: canManageAny,
    canAccessGrading: canManageAny || tasks.length > 0,
    canAccessStats: canManageAny,
    hasAssignedGradingTasks: tasks.length > 0,
    approvalPendingCount: canManageAny ? pendingApprovalTotal : 0,
    ungradedApprovedTotal: canManageAny ? ungradedApprovedTotal : 0,
    openGradingTasksCount,
    gradingPendingCount: (canManageAny ? ungradedApprovedTotal : 0) + openGradingTasksCount,
    ledTeamIds: userLedOrgTeamIds(user.id),
  };
}

// ---------------------------------------------------------------------------
// ZIP Archive Streaming
// ---------------------------------------------------------------------------
async function streamSubmissionsZip(res, hwRow, subRows) {
  const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(hwRow.id);
  const qIndexMap = new Map(questions.map((q, idx) => [q.id, { q, num: idx + 1 }]));
  const uMap = userSummaryMap(subRows.map((s) => s.user_id));

  const zip = new ZipFile();
  const usedPaths = new Set();
  const uniqueZipPath = (candidate) => {
    let p = candidate;
    let n = 2;
    while (usedPaths.has(p)) {
      const dot = candidate.lastIndexOf('.');
      p = dot > candidate.lastIndexOf('/')
        ? `${candidate.slice(0, dot)}_${n}${candidate.slice(dot)}`
        : `${candidate}_${n}`;
      n++;
    }
    usedPaths.add(p);
    return p;
  };

  let addedAny = false;
  for (const sub of subRows) {
    const stu = uMap.get(sub.user_id) || { username: `user${sub.user_id}`, name: displayNameOf(sub.user_id) };
    const folder = `${safeZipSegment(stu.name)}_${safeZipSegment(stu.username)}`;

    const files = db.prepare('SELECT * FROM homework_submission_files WHERE submission_id=? ORDER BY created_at ASC').all(sub.id);
    for (const f of files) {
      const fullPath = join(homeworkFilesRoot, f.storage_name);
      try {
        await stat(fullPath);
      } catch {
        continue;
      }
      const qInfo = qIndexMap.get(f.question_id);
      const qPrefix = qInfo ? `Q${qInfo.num}_${safeZipSegment(qInfo.q.title, 'item')}` : 'files';
      const zipPath = uniqueZipPath(`${folder}/${qPrefix}/${safeZipSegment(f.original_name, 'file.bin')}`);
      zip.addFile(fullPath, zipPath);
      addedAny = true;
    }

    const ansRows = db.prepare('SELECT * FROM homework_answers WHERE submission_id=?').all(sub.id);
    for (const a of ansRows) {
      const qInfo = qIndexMap.get(a.question_id);
      if (!qInfo) continue;
      const parsed = parseJson(a.answer_json, {});
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
        const zipPath = uniqueZipPath(`${folder}/Q${qInfo.num}_${safeZipSegment(qInfo.q.title, 'item')}/说明备注.txt`);
        zip.addBuffer(Buffer.from(parsed.text, 'utf8'), zipPath);
        addedAny = true;
      }
    }
  }

  if (!addedAny) {
    zip.addBuffer(Buffer.from('当前选定范围内暂无可打包的作业附件。\n', 'utf8'), 'README.txt');
  }
  zip.outputStream.on('error', () => {});
  zip.on('error', (error) => zip.outputStream.destroy(error));
  const abort = () => { zip.outputStream.destroy(); };
  res.once('close', abort);
  zip.end();

  const fileLabel = subRows.length === 1
    ? `${safeZipSegment(hwRow.title)}_${safeZipSegment(displayNameOf(subRows[0].user_id))}_作业附件.zip`
    : `${safeZipSegment(hwRow.title)}_全员作业附件.zip`;
  try {
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': contentDisposition('attachment', fileLabel, 'homework.zip'),
    });
    await pipeline(zip.outputStream, res);
  } finally {
    res.off('close', abort);
    abort();
  }
}

// ---------------------------------------------------------------------------
// Main API Router: /api/homework[...]
// ---------------------------------------------------------------------------
export async function homeworkApi(req, res, pathname, params) {
  const method = req.method || 'GET';
  const mutate = !['GET', 'HEAD'].includes(method);
  const user = requireHomeworkUser(req, mutate);

  // 1. Runtime capabilities
  if (pathname === '/api/homework/runtime' && method === 'GET') {
    return json(res, {
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      limits: {
        maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
        maxSubmissionTotalFileBytes: MAX_SUBMISSION_TOTAL_FILE_BYTES,
        maxSubmissionFileCount: MAX_SUBMISSION_FILE_COUNT,
        maxAssetBytes: MAX_HOMEWORK_ASSET_BYTES,
      },
    });
  }

  // 2. Homework Lobby List / Create Homework
  if (pathname === '/api/homework') {
    if (method === 'GET') {
      const trackFilter = params.get('track') || '';
      const statusFilter = params.get('status') || '';
      const allHomeworks = db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC, created_at DESC').all();
      const mySubs = db.prepare('SELECT * FROM homework_submissions WHERE user_id=?').all(user.id);
      const subByHw = new Map(mySubs.map((s) => [s.homework_id, s]));
      const myGradingTasks = listMyGradingTasks(user);

      const visible = [];
      const managedSummaries = [];
      for (const hw of allHomeworks) {
        const manage = canManageHomework(user, hw);
        const canSee = manage || canViewOrSubmitHomework(user, hw);
        if (!canSee) continue;
        const summary = hydrateHomeworkSummary(hw, user, subByHw.get(hw.id) || null);
        if (manage) managedSummaries.push(summary);
        // Lobby shows published & closed homework for everyone (managers manage drafts in 「发布」)
        if (!statusFilter && hw.status === 'draft') continue;
        if (trackFilter && trackFilter !== 'all' && hw.track !== trackFilter) continue;
        if (statusFilter && hw.status !== statusFilter) continue;
        visible.push(summary);
      }

      return json(res, {
        homeworks: visible,
        myGradingTasks,
        teams: listCanonicalTeams(),
        tracks: TRACK_PRESETS,
        filePresets: FILE_PRESETS,
        assignableMembers: canCreateHomework(user) ? listAssignableMembersForManager(user) : [],
        permissions: buildPermissionsSnapshot(user, managedSummaries, myGradingTasks),
      });
    }
    if (method === 'POST') {
      if (!canCreateHomework(user)) fail(403, '只有管理员或各组组长可以创建和发布作业。');
      const input = await body(req, 4 * 1024 * 1024);
      const created = createHomeworkWithOptionalQuestions(user, input);
      return json(res, {
        homework: hydrateHomeworkSummary(created, user, null),
        questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
      }, 201);
    }
  }

  // 2a. Import Homework JSON
  if (pathname === '/api/homework/import' && method === 'POST') {
    if (!canCreateHomework(user)) fail(403, '只有管理员或各组组长可以导入作业。');
    const input = await body(req, 4 * 1024 * 1024);
    const created = createHomeworkWithOptionalQuestions(user, input);
    return json(res, {
      homework: hydrateHomeworkSummary(created, user, null),
      questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
    }, 201);
  }

  // 2b. Publish Center (STRICT: Admin & Leaders ONLY)
  if (pathname === '/api/homework/publish-center' && method === 'GET') {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业发布管理。');
    const allHomeworks = db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC, created_at DESC').all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return json(res, {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      assignableMembers: listAssignableMembersForManager(user),
      permissions: buildPermissionsSnapshot(user, managedHomeworks, myGradingTasks),
    });
  }

  // 2c. Approval Center (STRICT: Admin & Leaders ONLY — never regular members!)
  if (pathname === '/api/homework/approval-center' && method === 'GET') {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业审批。');
    const allHomeworks = db.prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC").all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC').all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return json(res, {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    });
  }

  // 2d. Grading Center (STRICT: Admin/Leaders OR Grader with dispatched grading tasks)
  if (pathname === '/api/homework/grading-center' && method === 'GET') {
    const canManageAny = canCreateHomework(user);
    const myGradingTasks = listMyGradingTasks(user);
    if (!canManageAny && myGradingTasks.length === 0) {
      fail(403, '在组长下发作业批改任务前，只有管理员和组长才能进入作业批改。');
    }
    if (!canManageAny) {
      return json(res, {
        roleMode: 'grader',
        managedHomeworks: [],
        myGradingTasks,
      });
    }
    const allHomeworks = db.prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC").all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC').all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    return json(res, {
      roleMode: 'manager',
      managedHomeworks,
      myGradingTasks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    });
  }

  // 2e. Stats Center (STRICT: Admin & Leaders ONLY)
  if (pathname === '/api/homework/stats-center' && method === 'GET') {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业统计。');
    const allHomeworks = db.prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC").all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db.prepare('SELECT * FROM homeworks ORDER BY updated_at DESC').all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return json(res, {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    });
  }

  // 3. Download / inline preview submission file: /api/homework/files/:fileId
  const fileDownloadMatch = pathname.match(/^\/api\/homework\/files\/([a-f0-9-]+)$/);
  if (fileDownloadMatch && (method === 'GET' || method === 'HEAD')) {
    const fileRow = db.prepare('SELECT * FROM homework_submission_files WHERE id=?').get(fileDownloadMatch[1]);
    if (!fileRow) fail(404, '找不到该作业提交文件。');
    const sub = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(fileRow.submission_id);
    const hw = sub && db.prepare('SELECT * FROM homeworks WHERE id=?').get(sub.homework_id);
    if (!sub || !hw) fail(404, '找不到所属作业记录。');
    if (
      sub.user_id !== user.id
      && !canManageHomework(user, hw)
      && !hasAssignedGradingItem(user.id, sub.id, fileRow.question_id)
    ) {
      fail(403, '无权访问该成员的作业附件。');
    }
    const inline = params.get('inline') === '1' || params.get('inline') === 'true';
    const previewText = params.get('preview') === 'text';
    return streamStoredFile(req, res, join(homeworkFilesRoot, fileRow.storage_name), fileRow.original_name, { inline, previewText });
  }

  // 4. Assigned Grader Task endpoints: /api/homework/grading-tasks[/:assignmentId[/grade]]
  if (pathname === '/api/homework/grading-tasks' && method === 'GET') {
    return json(res, { tasks: listMyGradingTasks(user) });
  }

  const gradingTaskMatch = pathname.match(/^\/api\/homework\/grading-tasks\/([a-f0-9-]+)(?:\/(grade))?$/);
  if (gradingTaskMatch) {
    const [, assignmentId, subAction] = gradingTaskMatch;
    const assignmentRow = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(assignmentId);
    if (!assignmentRow) fail(404, '找不到该作业批改任务。');
    const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(assignmentRow.homework_id);
    if (!hwRow) fail(404, '找不到所属作业。');
    const isAssignee = assignmentRow.assignee_id === user.id;
    const isManager = canManageHomework(user, hwRow);
    if (!isAssignee && !isManager) fail(403, '无权访问他人的作业批改任务。');
    if (assignmentRow.status === 'cancelled' && !isManager) {
      fail(410, '该作业批改任务已被组长撤回。');
    }

    if (!subAction && method === 'GET') {
      const freshAssign = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(assignmentRow.id);
      const freshHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(assignmentRow.homework_id);
      if (!freshAssign || !freshHw) fail(404, '找不到该作业批改任务。');
      return json(res, hydrateGradingTaskWorkspace(freshAssign, freshHw, user));
    }

    if (subAction === 'grade' && method === 'PUT') {
      if (assignmentRow.status === 'cancelled') fail(409, '该批改任务已被撤回，无法继续评分。');
      const input = await body(req, 1024 * 1024);
      const rawItems = Array.isArray(input.items) ? input.items : [];
      if (!rawItems.length) fail(400, '请提供至少一项批改评分内容。');

      const updatedAssign = runTx(() => {
        const curAssign = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(assignmentRow.id);
        if (!curAssign || curAssign.status === 'cancelled') fail(409, '该批改任务已被撤回，请刷新页面。');
        const assignedRows = db.prepare('SELECT submission_id, question_id FROM homework_grading_assignment_items WHERE assignment_id=?')
          .all(curAssign.id);
        const allowedKeys = new Set(assignedRows.map((r) => `${r.submission_id}:${r.question_id}`));
        const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(hwRow.id);
        const qMap = new Map(qRows.map((q) => [q.id, q]));
        const at = now();

        const upsertAnswer = db.prepare(`
          INSERT INTO homework_answers(submission_id, question_id, answer_json, manual_score, grader_note, graded_by, graded_at, updated_at)
          VALUES(?, ?, '{}', ?, ?, ?, ?, ?)
          ON CONFLICT(submission_id, question_id) DO UPDATE SET
            manual_score = excluded.manual_score,
            grader_note = excluded.grader_note,
            graded_by = excluded.graded_by,
            graded_at = excluded.graded_at,
            updated_at = excluded.updated_at
        `);
        const markItem = db.prepare(`
          UPDATE homework_grading_assignment_items
          SET graded_at=?, graded_by=?
          WHERE assignment_id=? AND submission_id=? AND question_id=?
        `);

        const touchedSubs = new Set();
        for (const it of rawItems) {
          const sid = String(it?.submissionId || '').trim();
          const qid = String(it?.questionId || '').trim();
          if (!allowedKeys.has(`${sid}:${qid}`)) {
            fail(403, '存在未分配给你的作业份数或题目，无权评分。');
          }
          const subCur = db.prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?').get(sid, hwRow.id);
          if (!subCur || subCur.status !== 'submitted' || subCur.review_status !== 'approved') {
            fail(409, '存在已被驳回或未审批通过的作业，无法评分。');
          }
          const q = qMap.get(qid);
          if (!q) continue;
          const scoreVal = validateManualScore(it.score, q);
          const noteVal = String(it.note ?? '').trim().slice(0, 1000);
          upsertAnswer.run(sid, q.id, scoreVal, noteVal, scoreVal !== null ? user.id : null, scoreVal !== null ? at : null, at);
          markItem.run(scoreVal !== null ? at : null, scoreVal !== null ? user.id : null, curAssign.id, sid, q.id);
          touchedSubs.add(sid);
        }

        const graderName = displayNameOf(user.id);
        for (const sid of touchedSubs) {
          syncSubmissionGradingCompletionInsideTx(sid, hwRow, user.id, at);
          logHomeworkEvent(sid, hwRow.id, user.id, 'item_graded', `${graderName} 更新了作业批改评分`);
        }

        const stats = db.prepare(`
          SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
          FROM homework_grading_assignment_items WHERE assignment_id=?
        `).get(curAssign.id);
        const total = Number(stats?.total || 0);
        const remaining = Number(stats?.remaining || 0);
        if (total > 0 && remaining === 0) {
          finalizeAssignmentCompletionInsideTx(curAssign, hwRow, user.id, total, at);
        } else {
          db.prepare("UPDATE homework_grading_assignments SET status='open', completed_at=NULL, updated_at=? WHERE id=?").run(at, curAssign.id);
          syncHomeworkGradingTaskInsideTx({ taskId: curAssign.task_id, actorId: user.id, completed: false, at });
        }
        return db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(curAssign.id);
      });

      return json(res, hydrateGradingTaskWorkspace(updatedAssign, hwRow, user));
    }
  }

  // 5. Student Submission Workspace endpoints: /api/homework/submissions/:submissionId[...]
  const subMatch = pathname.match(/^\/api\/homework\/submissions\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (subMatch) {
    const submissionId = subMatch[1];
    const sub = subMatch[2] || '';
    const subRow = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(submissionId);
    if (!subRow) fail(404, '找不到该作业提交记录。');
    const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(subRow.homework_id);
    if (!hwRow) fail(404, '找不到所属作业。');
    const isOwner = subRow.user_id === user.id;
    const isManager = canManageHomework(user, hwRow);
    if (!isOwner && !isManager) fail(403, '无权访问他人的作业提交记录。');

    if (!sub && method === 'GET') {
      return json(res, hydrateSubmissionPayload(subRow, hwRow, user, { managerMode: !isOwner && isManager }));
    }

    if (!isOwner) fail(403, '只有作业提交者本人可以修改作答内容。');

    const ansMatch = sub.match(/^answers\/([a-f0-9-]+)$/);
    if (ansMatch && method === 'PUT') {
      const qRow = db.prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?').get(ansMatch[1], hwRow.id);
      if (!qRow) fail(404, '找不到该文件交付项。');
      const input = await body(req, 512 * 1024);
      const answerPayload = input.answer && typeof input.answer === 'object' ? input.answer : input;
      const at = now();
      runTx(() => {
        const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
        assertSubmissionWritableInsideTx(subRow.id, latestHw);
        upsertAnswerInsideTx(subRow.id, qRow, answerPayload, at);
        db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(at, subRow.id);
      });
      return json(res, { ok: true, savedAt: at });
    }

    if (sub === 'files' && method === 'POST') {
      const latestHwPre = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
      runTx(() => assertSubmissionWritableInsideTx(subRow.id, latestHwPre));

      await mkdir(join(homeworkFilesRoot, 'submissions', subRow.id), { recursive: true });
      const fileId = randomUUID();
      const tmpPath = join(homeworkFilesRoot, 'submissions', subRow.id, `.tmp-${fileId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        allowedFields: new Set(['questionId']),
      });
      const qid = String(parsed.fields.questionId || '').trim();
      const qRow = db.prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?').get(qid, hwRow.id);
      if (!qRow) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(404, '找不到对应的作业文件提交项。');
      }
      const cfg = parseJson(qRow.config_json, {});
      const preset = FILE_PRESETS[cfg.preset] ? cfg.preset : 'all';
      const allowedExts = Array.isArray(cfg.allowedExtensions)
        ? cfg.allowedExtensions
        : (preset === 'any' ? [] : FILE_PRESETS.all.extensions);
      const maxFiles = Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10));

      if (!isAllowedUploadExt(parsed.fileName, allowedExts)) {
        await rm(tmpPath, { force: true }).catch(() => {});
        const extHint = allowedExts.length
          ? `（允许：${allowedExts.slice(0, 12).join(' ')}${allowedExts.length > 12 ? ' 等' : ''}）`
          : '（禁止上传可执行脚本或程序，请打包为 ZIP）';
        fail(400, `文件格式不受支持${extHint}。`);
      }

      const ext = extractFileExt(parsed.fileName);
      const storageName = `submissions/${subRow.id}/${fileId}.bin`;
      const finalPath = join(homeworkFilesRoot, storageName);
      let committed = false;
      try {
        await rename(tmpPath, finalPath);
        const at = now();
        runTx(() => {
          const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
          assertSubmissionWritableInsideTx(subRow.id, latestHw);
          const qFilesCnt = Number(db.prepare('SELECT COUNT(*) AS c FROM homework_submission_files WHERE submission_id=? AND question_id=?').get(subRow.id, qRow.id)?.c || 0);
          if (qFilesCnt >= maxFiles) fail(400, `本交付项最多上传 ${maxFiles} 个文件。`);
          const totals = db.prepare('SELECT COUNT(*) AS c FROM homework_submission_files WHERE submission_id=?').get(subRow.id);
          if (Number(totals.c) >= MAX_SUBMISSION_FILE_COUNT) fail(400, `单次作业最多上传 ${MAX_SUBMISSION_FILE_COUNT} 个文件。`);
          db.prepare(`
            INSERT INTO homework_submission_files(id, submission_id, question_id, user_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(fileId, subRow.id, qRow.id, user.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, at);
          db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(at, subRow.id);
          logHomeworkEvent(subRow.id, hwRow.id, user.id, 'file_uploaded', `上传作业文件 ${parsed.fileName} (${parsed.sizeBytes} B)`);
        });
        committed = true;
        const fileUrl = `/api/homework/files/${encodeURIComponent(fileId)}`;
        return json(res, {
          file: {
            id: fileId,
            questionId: qRow.id,
            name: parsed.fileName,
            ext,
            sizeBytes: parsed.sizeBytes,
            sha256: parsed.sha256,
            url: fileUrl,
            ...classifyFileMeta(parsed.fileName, fileUrl),
            createdAt: at,
          },
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        if (!committed) await rm(finalPath, { force: true }).catch(() => {});
        throw error;
      }
    }

    const delFileMatch = sub.match(/^files\/([a-f0-9-]+)$/);
    if (delFileMatch && method === 'DELETE') {
      const storageName = runTx(() => {
        const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
        assertSubmissionWritableInsideTx(subRow.id, latestHw);
        const f = db.prepare('SELECT * FROM homework_submission_files WHERE id=? AND submission_id=?').get(delFileMatch[1], subRow.id);
        if (!f) fail(404, '找不到要删除的附件。');
        db.prepare('DELETE FROM homework_submission_files WHERE id=?').run(f.id);
        db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(now(), subRow.id);
        logHomeworkEvent(subRow.id, hwRow.id, user.id, 'file_deleted', `删除作业文件 ${f.original_name}`);
        return f.storage_name;
      });
      await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    if (sub === 'submit' && method === 'POST') {
      const input = await body(req, 2 * 1024 * 1024);
      const drafts = input.drafts && typeof input.drafts === 'object' ? input.drafts : null;
      const at = now();
      const nowMs = Date.now();

      const finalSub = runTx(() => {
        const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
        const cur = assertSubmissionWritableInsideTx(subRow.id, latestHw);
        const dueMs = latestHw.due_at ? Date.parse(latestHw.due_at) : null;
        const isLate = Boolean(dueMs && nowMs > dueMs);
        if (isLate && !latestHw.allow_late) {
          fail(409, '该作业已超过截止时间，且未开放逾期补交。');
        }
        if (drafts) {
          const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(latestHw.id);
          const qById = new Map(questions.map((q) => [q.id, q]));
          for (const [qid, payload] of Object.entries(drafts)) {
            const q = qById.get(qid);
            if (!q) continue;
            upsertAnswerInsideTx(subRow.id, q, payload, at);
          }
        }
        const wasSubmittedBefore = Boolean(cur.submitted_at);
        const nextRevision = wasSubmittedBefore ? Number(cur.revision || 1) + 1 : 1;
        const submitAt = now();
        db.prepare(`
          UPDATE homework_submissions
          SET status='submitted', revision=?, is_late=?, submitted_at=?,
              review_status='pending_approval', review_approved_by=NULL, review_approved_at=NULL, review_note='',
              grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
          WHERE id=?
        `).run(nextRevision, Number(isLate), submitAt, submitAt, cur.id);

        pruneOpenAssignmentsForSubmissionInsideTx(cur.id, latestHw, user.id, `${displayNameOf(user.id)} 重新提交了作业`, submitAt);
        recalculateSubmissionScoresInsideTx(cur.id, latestHw.id);

        const stuName = displayNameOf(user.id);
        const revLabel = nextRevision > 1 ? `（第 ${nextRevision} 次重交${isLate ? ' · 逾期' : ''}）` : (isLate ? '（逾期补交）' : '');
        logHomeworkEvent(cur.id, latestHw.id, user.id, 'submitted', `${stuName} 提交了作业${revLabel}`);

        const boundTeamId = latestHw.team_id || defaultTeamForTrack(latestHw.track);
        const autoApprover = resolveHomeworkAutoApprover({ teamId: boundTeamId });
        if (autoApprover?.user?.id && canManageHomework(autoApprover.user, latestHw)) {
          const autoNote = formatAutoApprovalNote(autoApprover.note, '已按个人自动审批规则通过该作业');
          db.prepare(`
            UPDATE homework_submissions
            SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
            WHERE id=?
          `).run(autoApprover.user.id, submitAt, autoNote, submitAt, cur.id);
          logHomeworkEvent(
            cur.id,
            latestHw.id,
            autoApprover.user.id,
            'review_approved',
            `${displayNameOf(autoApprover.user.id)} 自动审批通过了该作业：${autoNote}`,
          );
          syncSubmissionGradingCompletionInsideTx(cur.id, latestHw, autoApprover.user.id, submitAt);
        } else {
          const recipients = getHomeworkApprovalRecipientIds(latestHw).filter((id) => id !== user.id);
          if (recipients.length) {
            createNotification({
              recipients,
              category: 'task',
              eventType: 'homework_pending_approval',
              title: `待审批作业：${stuName} 已提交《${latestHw.title}》`,
              body: `成员 ${stuName} 已提交作业《${latestHw.title}》${revLabel}，请前往「作业 → 审批」核验通过后再下发批改任务。`,
              linkUrl: `/homework/#/approval/${encodeURIComponent(latestHw.id)}`,
              actor: user,
              excludeActor: true,
              meta: { homeworkId: latestHw.id, submissionId: cur.id, revision: nextRevision, isLate },
              at: submitAt,
            });
          }
        }
        return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
      });

      return json(res, hydrateSubmissionPayload(finalSub, hwRow, user, { managerMode: false }));
    }

    if (sub === 'withdraw' && method === 'POST') {
      const updated = runTx(() => {
        const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
        if (!latestHw || latestHw.status !== 'published') fail(409, '该作业已关闭，无法撤回修改。');
        if (!latestHw.allow_resubmit) fail(409, '该作业不允许撤回重交。');
        const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(subRow.id);
        if (!cur || cur.status !== 'submitted') fail(409, '当前未处于已提交状态。');
        if (cur.review_status === 'approved') fail(409, '作业已被组长审批通过，无法撤回修改。');
        const at = now();
        db.prepare(`
          UPDATE homework_submissions
          SET status='draft', review_status='none', updated_at=?
          WHERE id=?
        `).run(at, cur.id);
        logHomeworkEvent(cur.id, latestHw.id, user.id, 'withdrawn', `${displayNameOf(user.id)} 撤回作业修改`);
        return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
      });
      return json(res, hydrateSubmissionPayload(updated, hwRow, user, { managerMode: false }));
    }

    fail(404, '找不到请求的作业提交接口。');
  }

  // 6. Single Homework Resource endpoints: /api/homework/:homeworkId[...]
  const hwMatch = pathname.match(/^\/api\/homework\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (hwMatch) {
    const homeworkId = hwMatch[1];
    const sub = hwMatch[2] || '';
    const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(homeworkId);
    if (!hwRow) fail(404, '找不到该作业。');
    const isManager = canManageHomework(user, hwRow);

    if (!sub && method === 'GET') {
      if (!isManager && !canViewOrSubmitHomework(user, hwRow)) {
        fail(403, '你无权查看该组别的作业。');
      }
      const mySub = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=? AND user_id=?').get(hwRow.id, user.id) || null;
      const hwAssets = db.prepare('SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NULL ORDER BY created_at ASC')
        .all(hwRow.id)
        .map(hydrateAsset);
      return json(res, {
        homework: hydrateHomeworkSummary(hwRow, user, mySub),
        homeworkAssets: hwAssets,
        questions: hydrateHomeworkQuestions(hwRow.id, { managerMode: isManager }),
        ...(isManager ? { assignableMembers: listAssignableMembersForManager(user) } : {}),
      });
    }

    if (!sub && method === 'PATCH') {
      if (!isManager) fail(403, '只有管理员或本组组长可以编辑该作业。');
      const input = await body(req);
      const notifyAddedMembers = input.notifyAddedMembers !== false;
      let feishuQueued = 0;
      let addedNotifyCount = 0;
      const updated = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const prevExpectedIds = new Set(getExpectedMembersForHomework(latest).map((m) => m.id));
        const meta = validateHomeworkMetaInput(input, user, latest);
        const at = now();
        db.prepare(`
          UPDATE homeworks SET
            title=?, description=?, team_id=?, track=?, scope=?, due_at=?,
            allow_late=?, allow_resubmit=?, show_score_after_grade=?, show_answer_after_grade=?,
            allowed_languages_json=?, updated_at=?
          WHERE id=?
        `).run(
          meta.title, meta.description, meta.teamId, meta.track, meta.scope, meta.dueAt,
          meta.allowLate, meta.allowResubmit, meta.showScoreAfterGrade, meta.showAnswerAfterGrade,
          meta.allowedLanguagesJson, at, latest.id,
        );
        replaceHomeworkTargetsInsideTx(latest.id, meta.targetUserIds, at);
        const fresh = db.prepare('SELECT * FROM homeworks WHERE id=?').get(latest.id);
        if (fresh.status === 'published') {
          const nextExpected = getExpectedMembersForHomework(fresh);
          const nextExpectedSet = new Set(nextExpected.map((m) => m.id));
          const removedIds = [...prevExpectedIds].filter((id) => !nextExpectedSet.has(id));
          if (removedIds.length) {
            cancelPendingHomeworkFeishuForUsersTx(fresh.id, removedIds, '成员已移出本次作业接收名单，取消待发飞书通知。');
          }
          if (notifyAddedMembers) {
            const submittedSet = new Set(
              db.prepare("SELECT user_id FROM homework_submissions WHERE homework_id=? AND status='submitted'")
                .all(fresh.id)
                .map((r) => r.user_id),
            );
            const addedIds = nextExpected
              .map((m) => m.id)
              .filter((id) => id !== user.id && !prevExpectedIds.has(id) && !submittedSet.has(id));
            if (addedIds.length) {
              addedNotifyCount = addedIds.length;
              feishuQueued = notifyHomeworkPublishedInsideTx(fresh, user, at, { recipientIds: addedIds });
            }
          }
        }
        return fresh;
      });
      if (feishuQueued > 0) kickHomeworkNotifications();
      return json(res, { homework: hydrateHomeworkSummary(updated, user, null), addedNotifyCount });
    }

    if (!sub && method === 'DELETE') {
      if (!isManager) fail(403, '只有管理员或本组组长可以删除该作业。');
      const { assetPaths, subIds } = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const aPaths = db.prepare('SELECT storage_name FROM homework_assets WHERE homework_id=?').all(latest.id).map((r) => r.storage_name);
        const sIds = db.prepare('SELECT id FROM homework_submissions WHERE homework_id=?').all(latest.id).map((r) => r.id);
        cancelHomeworkTasksInsideTx(latest.id);
        db.prepare('DELETE FROM homeworks WHERE id=?').run(latest.id);
        return { assetPaths: aPaths, subIds: sIds };
      });
      await rm(join(homeworkFilesRoot, 'assets', hwRow.id), { recursive: true, force: true }).catch(() => {});
      for (const p of assetPaths) await rm(join(homeworkFilesRoot, p), { force: true }).catch(() => {});
      for (const sid of subIds) await rm(join(homeworkFilesRoot, 'submissions', sid), { recursive: true, force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    if (sub === 'status' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以更改作业发布状态。');
      const input = await body(req);
      const nextStatus = String(input.status || '').trim();
      if (!['draft', 'published', 'closed'].includes(nextStatus)) {
        fail(400, '无效的作业状态（仅支持 draft / published / closed）。');
      }
      const notifyMembers = input.notifyMembers !== false;
      let feishuQueued = 0;
      const updated = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        if (nextStatus === 'published') {
          const qCnt = Number(db.prepare('SELECT COUNT(*) AS c FROM homework_questions WHERE homework_id=?').get(latest.id)?.c || 0);
          if (qCnt === 0) fail(400, '请至少添加一个文件提交项后再发布作业。');
        }
        const at = now();
        const wasDraft = latest.status === 'draft';
        const publishedAt = nextStatus === 'published' ? (latest.published_at || at) : latest.published_at;
        db.prepare('UPDATE homeworks SET status=?, published_at=?, updated_at=? WHERE id=?')
          .run(nextStatus, publishedAt, at, latest.id);
        const fresh = db.prepare('SELECT * FROM homeworks WHERE id=?').get(latest.id);
        if (nextStatus === 'published' && wasDraft && notifyMembers) {
          feishuQueued = notifyHomeworkPublishedInsideTx(fresh, user, at);
        } else if (nextStatus !== 'published') {
          cancelPendingHomeworkFeishuTx(
            latest.id,
            nextStatus === 'closed' ? '作业已关闭，已取消未发出的飞书通知。' : '作业已退回草稿，已取消未发出的飞书通知。',
          );
        }
        return fresh;
      });
      if (feishuQueued > 0) kickHomeworkNotifications();
      return json(res, { homework: hydrateHomeworkSummary(updated, user, null) });
    }

    if (sub === 'feishu-remind' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以发送作业飞书提醒。');
      const { enqueued, missingCount } = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        if (latest.status !== 'published') fail(409, '仅已发布进行中的作业可以向未提交成员发送提醒。');
        const expected = getExpectedMembersForHomework(latest);
        const submittedIds = new Set(
          db.prepare("SELECT user_id FROM homework_submissions WHERE homework_id=? AND status='submitted'")
            .all(latest.id)
            .map((r) => r.user_id),
        );
        const recipients = expected
          .map((m) => m.id)
          .filter((id) => id !== user.id && !submittedIds.has(id));
        if (!recipients.length) return { enqueued: 0, missingCount: 0 };
        const at = now();
        const teamLabel = trackLabelFor(latest.track, latest.team_id);
        const actorName = displayNameOf(user.id);
        const dueText = latest.due_at ? `，截止时间：${new Date(latest.due_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}` : '';
        createNotification({
          recipients,
          category: 'task',
          eventType: 'homework_reminded',
          title: `作业提交提醒：《${latest.title}》`,
          body: `${actorName} 提醒你尽快完成【${teamLabel}】作业《${latest.title}》${dueText}，请前往作业中心上传提交文件。`,
          linkUrl: `/homework/#/work/${encodeURIComponent(latest.id)}`,
          actor: user,
          excludeActor: true,
          meta: { homeworkId: latest.id, track: latest.track, teamId: latest.team_id },
          at,
        });
        const deliverables = db.prepare(
          'SELECT title, points, required FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC'
        ).all(latest.id);
        const totalPoints = roundScore(deliverables.reduce((acc, q) => acc + Number(q.points || 0), 0));
        const count = enqueueHomeworkFeishuNotificationsTx({
          hwRow: latest,
          actorName,
          teamLabel,
          recipients,
          deliverables,
          totalPoints,
          kind: 'remind',
          batchId: `remind:${randomUUID()}`,
          at,
        });
        return { enqueued: count, missingCount: recipients.length };
      });
      if (enqueued > 0) kickHomeworkNotifications();
      return json(res, {
        ok: true,
        enqueued,
        missingCount,
        feishuNotify: getHomeworkFeishuStatus(hwRow.id),
      });
    }

    if (sub === 'feishu-retry' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以重试作业飞书通知。');
      const feishuNotify = await retryHomeworkNotifications(hwRow.id);
      return json(res, { ok: true, feishuNotify });
    }

    if (sub === 'duplicate' && method === 'POST') {
      if (!isManager) fail(403, '无权复制该作业。');
      const input = await body(req);
      const copyTitle = String(input.title || `${hwRow.title}（副本）`).trim().slice(0, 160);
      const { created, copyQueue } = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const newId = randomUUID();
        const at = now();
        db.prepare(`
          INSERT INTO homeworks(
            id, title, description, team_id, track, scope, status, due_at,
            allow_late, allow_resubmit, show_score_after_grade, show_answer_after_grade,
            allowed_languages_json, published_at, created_by, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        `).run(
          newId, copyTitle, latest.description, latest.team_id, latest.track, latest.scope, latest.due_at,
          latest.allow_late, latest.allow_resubmit, latest.show_score_after_grade, latest.show_answer_after_grade,
          latest.allowed_languages_json, user.id, at, at,
        );
        replaceHomeworkTargetsInsideTx(newId, getHomeworkTargetUserIds(latest.id), at);
        const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(latest.id);
        const qIdMap = new Map();
        for (const q of qRows) {
          const newQId = randomUUID();
          qIdMap.set(q.id, newQId);
          db.prepare(`
            INSERT INTO homework_questions(id, homework_id, sort_order, type, title, prompt, points, required, config_json, created_at, updated_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(newQId, newId, q.sort_order, q.type, q.title, q.prompt, q.points, q.required, q.config_json, at, at);
        }
        const assets = db.prepare('SELECT * FROM homework_assets WHERE homework_id=?').all(latest.id);
        const queue = [];
        for (const a of assets) {
          const newAssetId = randomUUID();
          const newStorage = `assets/${newId}/${newAssetId}.bin`;
          const newQId = a.question_id ? (qIdMap.get(a.question_id) || null) : null;
          db.prepare(`
            INSERT INTO homework_assets(id, homework_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(newAssetId, newId, newQId, a.original_name, a.ext, a.mime_type, a.size_bytes, a.sha256, newStorage, user.id, at);
          queue.push({ src: join(homeworkFilesRoot, a.storage_name), dst: join(homeworkFilesRoot, newStorage), dir: join(homeworkFilesRoot, 'assets', newId) });
        }
        return { created: db.prepare('SELECT * FROM homeworks WHERE id=?').get(newId), copyQueue: queue };
      });
      for (const item of copyQueue) {
        await mkdir(item.dir, { recursive: true });
        await copyFile(item.src, item.dst).catch(() => {});
      }
      return json(res, {
        homework: hydrateHomeworkSummary(created, user, null),
        questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
      }, 201);
    }

    if (sub === 'export' && method === 'GET') {
      if (!isManager) fail(403, '无权导出该作业。');
      const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(hwRow.id);
      const targetUserIds = getHomeworkTargetUserIds(hwRow.id);
      return json(res, {
        title: hwRow.title,
        description: hwRow.description,
        track: hwRow.track,
        teamId: hwRow.team_id,
        scope: hwRow.scope,
        targetMode: targetUserIds.length > 0 ? 'selected' : (hwRow.scope === 'team_only' ? 'group' : 'all'),
        targetUserIds,
        dueAt: hwRow.due_at || null,
        allowLate: Boolean(hwRow.allow_late),
        allowResubmit: Boolean(hwRow.allow_resubmit),
        showScoreAfterGrade: Boolean(hwRow.show_score_after_grade),
        questions: qRows.map((q) => ({
          sortOrder: q.sort_order,
          type: 'file_upload',
          title: q.title,
          prompt: q.prompt,
          points: roundScore(q.points),
          required: Boolean(q.required),
          config: parseJson(q.config_json, {}),
        })),
      });
    }

    // Download / preview homework or deliverable reference asset
    const assetGetMatch = sub.match(/^assets\/([a-f0-9-]+)$/);
    if (assetGetMatch && (method === 'GET' || method === 'HEAD')) {
      const assetRow = db.prepare('SELECT * FROM homework_assets WHERE id=? AND homework_id=?').get(assetGetMatch[1], hwRow.id);
      if (!assetRow) fail(404, '找不到作业参考附件。');
      if (!isManager && !canViewOrSubmitHomework(user, hwRow) && !hasAnyAssignedHomeworkTask(user.id, hwRow.id)) {
        fail(403, '无权访问该作业参考附件。');
      }
      const inline = params.get('inline') === '1' || params.get('inline') === 'true';
      const previewText = params.get('preview') === 'text';
      return streamStoredFile(req, res, join(homeworkFilesRoot, assetRow.storage_name), assetRow.original_name, { inline, previewText });
    }

    // Upload homework-level reference asset
    if (sub === 'assets' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以上传作业参考资料。');
      await mkdir(join(homeworkFilesRoot, 'assets', hwRow.id), { recursive: true });
      const assetId = randomUUID();
      const tmpPath = join(homeworkFilesRoot, 'assets', hwRow.id, `.tmp-${assetId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        allowedFields: new Set(),
      });
      if (BLOCKED_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(400, '不允许上传可执行程序作为作业附件，请打包为 ZIP。');
      }
      const ext = extractFileExt(parsed.fileName);
      const storageName = `assets/${hwRow.id}/${assetId}.bin`;
      const finalPath = join(homeworkFilesRoot, storageName);
      let committed = false;
      try {
        await rename(tmpPath, finalPath);
        const at = now();
        runTx(() => {
          const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
          db.prepare(`
            INSERT INTO homework_assets(id, homework_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
            VALUES(?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(assetId, latest.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, user.id, at);
          db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
        });
        committed = true;
        return json(res, {
          asset: hydrateAsset({
            id: assetId,
            homework_id: hwRow.id,
            question_id: null,
            original_name: parsed.fileName,
            size_bytes: parsed.sizeBytes,
            ext,
            created_at: at,
          }),
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        if (!committed) await rm(finalPath, { force: true }).catch(() => {});
        throw error;
      }
    }

    const assetDelMatch = sub.match(/^assets\/([a-f0-9-]+)$/);
    if (assetDelMatch && method === 'DELETE') {
      if (!isManager) fail(403, '无权删除作业参考资料。');
      const storageName = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const row = db.prepare('SELECT * FROM homework_assets WHERE id=? AND homework_id=? AND question_id IS NULL').get(assetDelMatch[1], latest.id);
        if (!row) fail(404, '找不到该参考附件。');
        db.prepare('DELETE FROM homework_assets WHERE id=?').run(row.id);
        db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
        return row.storage_name;
      });
      await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    // Question CRUD inside homework
    if (sub === 'questions' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以添加作业题目。');
      const input = await body(req, 1024 * 1024);
      const inserted = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const maxOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM homework_questions WHERE homework_id=?').get(latest.id)?.m || 0);
        const q = insertHomeworkQuestionInsideTx(latest.id, latest.track, input, maxOrder + 1);
        db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
        return q;
      });
      return json(res, { question: hydrateQuestion(inserted, { managerMode: true }) }, 201);
    }

    if (sub === 'questions/reorder' && method === 'POST') {
      if (!isManager) fail(403, '无权调整题目顺序。');
      const input = await body(req);
      const ids = Array.isArray(input.questionIds) ? input.questionIds : [];
      runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const stmt = db.prepare('UPDATE homework_questions SET sort_order=?, updated_at=? WHERE id=? AND homework_id=?');
        const at = now();
        ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, latest.id));
        db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
      });
      return json(res, { ok: true });
    }

    const qAssetUploadMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets$/);
    if (qAssetUploadMatch && method === 'POST') {
      if (!isManager) fail(403, '无权上传题目参考附件。');
      const q = db.prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?').get(qAssetUploadMatch[1], hwRow.id);
      if (!q) fail(404, '找不到该题目。');
      await mkdir(join(homeworkFilesRoot, 'assets', hwRow.id), { recursive: true });
      const assetId = randomUUID();
      const tmpPath = join(homeworkFilesRoot, 'assets', hwRow.id, `.tmp-${assetId}`);
      const parsed = await parseMultipartUploadToFile(req, tmpPath, {
        allowedFields: new Set(),
      });
      if (BLOCKED_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
        await rm(tmpPath, { force: true }).catch(() => {});
        fail(400, '不允许上传可执行程序作为题目附件，请打包为 ZIP。');
      }
      const ext = extractFileExt(parsed.fileName);
      const storageName = `assets/${hwRow.id}/${assetId}.bin`;
      const finalPath = join(homeworkFilesRoot, storageName);
      let committed = false;
      try {
        await rename(tmpPath, finalPath);
        const at = now();
        runTx(() => {
          const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
          const curQ = db.prepare('SELECT id FROM homework_questions WHERE id=? AND homework_id=?').get(q.id, latest.id);
          if (!curQ) fail(404, '找不到该题目。');
          db.prepare(`
            INSERT INTO homework_assets(id, homework_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(assetId, latest.id, curQ.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, user.id, at);
          db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
        });
        committed = true;
        return json(res, {
          asset: hydrateAsset({
            id: assetId,
            homework_id: hwRow.id,
            question_id: q.id,
            original_name: parsed.fileName,
            size_bytes: parsed.sizeBytes,
            ext,
            created_at: at,
          }),
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        if (!committed) await rm(finalPath, { force: true }).catch(() => {});
        throw error;
      }
    }

    const qAssetDelMatch = sub.match(/^questions\/([a-f0-9-]+)\/assets\/([a-f0-9-]+)$/);
    if (qAssetDelMatch && method === 'DELETE') {
      if (!isManager) fail(403, '无权删除题目附件。');
      const storageName = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const row = db.prepare('SELECT * FROM homework_assets WHERE id=? AND question_id=? AND homework_id=?')
          .get(qAssetDelMatch[2], qAssetDelMatch[1], latest.id);
        if (!row) fail(404, '找不到该附件。');
        db.prepare('DELETE FROM homework_assets WHERE id=?').run(row.id);
        db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
        return row.storage_name;
      });
      await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
      return json(res, { ok: true });
    }

    const qItemMatch = sub.match(/^questions\/([a-f0-9-]+)$/);
    if (qItemMatch) {
      if (!isManager) fail(403, '无权编辑或删除题目。');
      const existingQ = db.prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?').get(qItemMatch[1], hwRow.id);
      if (!existingQ) fail(404, '找不到该题目。');
      if (method === 'PATCH') {
        const input = await body(req, 1024 * 1024);
        const { updatedQ, assets } = runTx(() => {
          const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
          const curQ = db.prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?').get(existingQ.id, latest.id);
          if (!curQ) fail(404, '找不到该题目。');
          const type = input.type !== undefined ? String(input.type).trim() : 'file_upload';
          if (!QUESTION_TYPES.has(type)) fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
          const title = String(input.title ?? curQ.title).trim();
          if (!title || title.length > 200) fail(400, '请输入 1–200 字的文件交付项名称。');
          const prompt = String(input.prompt ?? curQ.prompt).trim().slice(0, 20000);
          const points = roundScore(Math.min(1000, Math.max(0, Number(input.points ?? curQ.points))));
          const required = input.required !== undefined ? (input.required ? 1 : 0) : curQ.required;
          const sortOrder = input.sortOrder !== undefined ? Math.round(Number(input.sortOrder)) : curQ.sort_order;
          const config = input.config !== undefined ? normalizeQuestionConfig(type, input.config, latest.track) : parseJson(curQ.config_json, {});
          const at = now();
          db.prepare(`
            UPDATE homework_questions
            SET sort_order=?, type=?, title=?, prompt=?, points=?, required=?, config_json=?, updated_at=?
            WHERE id=?
          `).run(sortOrder, type, title, prompt, points, required, JSON.stringify(config), at, curQ.id);
          db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
          return {
            updatedQ: db.prepare('SELECT * FROM homework_questions WHERE id=?').get(curQ.id),
            assets: db.prepare('SELECT * FROM homework_assets WHERE question_id=? ORDER BY created_at ASC').all(curQ.id),
          };
        });
        return json(res, { question: hydrateQuestion(updatedQ, { managerMode: true, assets }) });
      }
      if (method === 'DELETE') {
        const assets = runTx(() => {
          const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
          const curQ = db.prepare('SELECT id FROM homework_questions WHERE id=? AND homework_id=?').get(existingQ.id, latest.id);
          if (!curQ) fail(404, '找不到该题目。');
          const at = now();
          pruneOpenAssignmentsForQuestionInsideTx(curQ.id, latest, user.id, at);
          const list = db.prepare('SELECT storage_name FROM homework_assets WHERE question_id=?').all(curQ.id);
          db.prepare('DELETE FROM homework_questions WHERE id=?').run(curQ.id);
          db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
          const subIds = db.prepare('SELECT id FROM homework_submissions WHERE homework_id=?').all(latest.id).map((r) => r.id);
          for (const sid of subIds) recalculateSubmissionScoresInsideTx(sid, latest.id);
          return list;
        });
        for (const f of assets) await rm(join(homeworkFilesRoot, f.storage_name), { force: true }).catch(() => {});
        return json(res, { ok: true });
      }
    }

    // Start / Enter Homework Workspace (idempotent!)
    if (sub === 'start' && method === 'POST') {
      if (!canViewOrSubmitHomework(user, hwRow)) fail(403, '你无权参加该组别的作业。');
      if (hwRow.status === 'draft' && !isManager) fail(403, '该作业尚未发布。');
      const submission = runTx(() => {
        const existing = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=? AND user_id=?').get(hwRow.id, user.id);
        if (existing) return existing;
        if (hwRow.status === 'closed') fail(409, '该作业已关闭，未提交记录无法新建作答。');
        const subId = randomUUID();
        const at = now();
        db.prepare(`
          INSERT INTO homework_submissions(id, homework_id, user_id, revision, status, is_late, review_status, grading_status, created_at, updated_at)
          VALUES(?, ?, ?, 1, 'draft', 0, 'none', 'pending', ?, ?)
        `).run(subId, hwRow.id, user.id, at, at);
        logHomeworkEvent(subId, hwRow.id, user.id, 'started', `${displayNameOf(user.id)} 开始作答作业`);
        return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(subId);
      });
      return json(res, hydrateSubmissionPayload(submission, hwRow, user, { managerMode: false }));
    }

    // Manager: List all submissions + missing members + score distribution
    if (sub === 'submissions' && method === 'GET') {
      if (!isManager) fail(403, '只有管理员或本组组长可以查看全员提交与统计数据。');
      const subRows = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY submitted_at DESC, updated_at DESC').all(hwRow.id);
      const uMap = userSummaryMap(subRows.map((s) => s.user_id));
      const fileCounts = new Map(
        db.prepare('SELECT submission_id, COUNT(*) AS cnt FROM homework_submission_files WHERE submission_id IN (SELECT id FROM homework_submissions WHERE homework_id=?) GROUP BY submission_id')
          .all(hwRow.id)
          .map((r) => [r.submission_id, Number(r.cnt)]),
      );
      const qStats = db.prepare('SELECT COALESCE(SUM(points), 0) AS total_points FROM homework_questions WHERE homework_id=?').get(hwRow.id);
      const totalPoints = roundScore(qStats?.total_points || 0);

      const submittedUserIds = new Set(subRows.filter((s) => s.status === 'submitted').map((s) => s.user_id));
      const draftUserMap = new Map(subRows.filter((s) => s.status === 'draft').map((s) => [s.user_id, s]));
      const expectedMembers = getExpectedMembersForHomework(hwRow);
      const missingMembers = expectedMembers
        .filter((m) => !submittedUserIds.has(m.id))
        .map((m) => ({
          ...m,
          hasDraft: draftUserMap.has(m.id),
          draftUpdatedAt: draftUserMap.get(m.id)?.updated_at || null,
        }));

      const submissions = subRows.map((s) => ({
        id: s.id,
        homeworkId: s.homework_id,
        userId: s.user_id,
        student: uMap.get(s.user_id) || { id: s.user_id, username: `user${s.user_id}`, name: displayNameOf(s.user_id), groupNames: [] },
        revision: s.revision,
        status: s.status,
        isLate: Boolean(s.is_late),
        submittedAt: s.submitted_at,
        reviewStatus: s.review_status,
        reviewStatusLabel: REVIEW_STATUS_LABELS[s.review_status] || s.review_status,
        reviewApprovedBy: s.review_approved_by || null,
        reviewApproverName: s.review_approved_by ? displayNameOf(s.review_approved_by) : '',
        reviewApprovedAt: s.review_approved_at || null,
        reviewNote: s.review_note || '',
        autoScore: roundScore(s.auto_score),
        manualScore: roundScore(s.manual_score),
        totalScore: roundScore(s.total_score),
        gradingStatus: s.grading_status,
        gradedBy: s.graded_by || null,
        gradedByName: s.graded_by ? displayNameOf(s.graded_by) : '',
        gradedAt: s.graded_at || null,
        graderComment: s.grader_comment || '',
        fileCount: fileCounts.get(s.id) || 0,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
      }));

      // Score distribution buckets for approved/graded submissions
      const dist = [
        { key: 'excellent', label: '优秀 (≥90%)', count: 0 },
        { key: 'good', label: '良好 (80-89%)', count: 0 },
        { key: 'medium', label: '中等 (70-79%)', count: 0 },
        { key: 'pass', label: '及格 (60-69%)', count: 0 },
        { key: 'fail', label: '待提高 (<60%)', count: 0 },
      ];
      const approvedSubmitted = submissions.filter((s) => s.status === 'submitted' && s.reviewStatus === 'approved');
      for (const s of approvedSubmitted) {
        const pct = totalPoints > 0 ? (s.totalScore / totalPoints) * 100 : 100;
        if (pct >= 90) dist[0].count++;
        else if (pct >= 80) dist[1].count++;
        else if (pct >= 70) dist[2].count++;
        else if (pct >= 60) dist[3].count++;
        else dist[4].count++;
      }

      return json(res, {
        homework: hydrateHomeworkSummary(hwRow, user, null),
        submissions,
        expectedMembers,
        missingMembers,
        scoreDistribution: dist,
      });
    }

    // Manager: Batch Approve Submissions
    if (sub === 'submissions/approve-batch' && method === 'POST') {
      if (!isManager) fail(403, '只有管理员或本组组长可以批量审批作业。');
      const input = await body(req);
      const rawIds = Array.isArray(input.submissionIds) ? input.submissionIds.map((v) => String(v || '').trim()).filter(Boolean) : [];
      const note = String(input.note || '').trim().slice(0, 500);
      const approvedIds = runTx(() => {
        const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
        const candidates = rawIds.length
          ? rawIds.map((id) => db.prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?').get(id, latest.id)).filter(Boolean)
          : db.prepare("SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' AND review_status IN ('pending_approval','none')").all(latest.id);
        const at = now();
        const approverName = displayNameOf(user.id);
        const done = [];
        for (const s of candidates) {
          if (s.status !== 'submitted') continue;
          if (s.review_status === 'approved') continue;
          db.prepare(`
            UPDATE homework_submissions
            SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
            WHERE id=?
          `).run(user.id, at, note, at, s.id);
          logHomeworkEvent(s.id, latest.id, user.id, 'review_approved', `${approverName} 批量审批通过了该作业${note ? `：${note}` : ''}`);
          syncSubmissionGradingCompletionInsideTx(s.id, latest, user.id, at);
          done.push(s.id);
        }
        return done;
      });
      return json(res, { ok: true, approvedCount: approvedIds.length, approvedIds });
    }

    // Manager: Grading Assignments GET / POST
    if (sub === 'grading-assignments') {
      if (!isManager) fail(403, '只有管理员或本组组长可以管理作业批改任务。');
      if (method === 'GET') {
        const approvedRows = db.prepare("SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' AND review_status='approved' ORDER BY submitted_at ASC").all(hwRow.id);
        const uMap = userSummaryMap(approvedRows.map((r) => r.user_id));
        const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(hwRow.id);
        const existingAssignments = listHomeworkGradingAssignments(hwRow);

        const pairAssignees = {};
        const pairRows = db.prepare(`
          SELECT i.submission_id, i.question_id, a.assignee_id, a.status, i.graded_at
          FROM homework_grading_assignment_items i
          JOIN homework_grading_assignments a ON a.id = i.assignment_id
          WHERE a.homework_id = ? AND a.status <> 'cancelled'
        `).all(hwRow.id);
        for (const pr of pairRows) {
          const key = `${pr.submission_id}:${pr.question_id}`;
          if (!pairAssignees[key]) pairAssignees[key] = [];
          pairAssignees[key].push({
            assigneeId: pr.assignee_id,
            assigneeName: displayNameOf(pr.assignee_id),
            graded: Boolean(pr.graded_at),
          });
        }

        return json(res, {
          assignments: existingAssignments,
          eligibleGraders: listEligibleGradersForHomework(user, hwRow),
          approvedSubmissions: approvedRows.map((s) => ({
            id: s.id,
            userId: s.user_id,
            student: uMap.get(s.user_id) || { id: s.user_id, username: `user${s.user_id}`, name: displayNameOf(s.user_id), groupNames: [] },
            revision: s.revision,
            isLate: Boolean(s.is_late),
            submittedAt: s.submitted_at,
            gradingStatus: s.grading_status,
            autoScore: roundScore(s.auto_score),
            manualScore: roundScore(s.manual_score),
            totalScore: roundScore(s.total_score),
          })),
          questions: qRows.map((q) => ({
            id: q.id,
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
          fail(400, '请选择要下发作业批改任务的成员。');
        }
        const assigneeAcc = getAccountAccess(assigneeId);
        if (!assigneeAcc?.user) fail(404, '所选批改人账号不存在。');
        if (!isReachableAccount(assigneeAcc)) fail(400, '所选账号不可作为作业批改任务执行人。');

        const eligible = listEligibleGradersForHomework(user, hwRow);
        if (!eligible.some((g) => g.id === assigneeId)) {
          fail(403, '组长只能将作业批改任务下发给本组成员，跨组指派需要管理员权限。');
        }

        const mode = ['by_question', 'by_submission', 'mixed'].includes(input.mode) ? input.mode : '';
        if (!mode) fail(400, '请指定批改分配方式（按提交项分配 / 按份分配 / 混合精确指定）。');

        const note = String(input.note || '').trim().slice(0, 1000);
        const priority = ['urgent', 'high', 'medium', 'low'].includes(input.priority) ? input.priority : 'medium';
        const dueDate = String(input.dueDate || '').trim();
        const dueTime = String(input.dueTime || '23:59').trim();
        const customTitle = String(input.title || '').trim().slice(0, 160);
        const includeAutoGraded = Boolean(input.includeAutoGraded);

        const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC').all(hwRow.id);
        if (!qRows.length) fail(409, '该作业尚未添加任何题目。');
        const qMap = new Map(qRows.map((q) => [q.id, q]));
        const manualDefaultQIds = qRows.filter((q) => !isAutoGradedQuestion(q)).map((q) => q.id);

        const createdSummary = runTx(() => {
          const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
          const allSubs = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY submitted_at ASC').all(latestHw.id);
          const subMap = new Map(allSubs.map((s) => [s.id, s]));
          const approvedSubs = allSubs.filter((s) => s.status === 'submitted' && s.review_status === 'approved');

          const assertApprovedSub = (sid) => {
            const s = subMap.get(sid);
            if (!s) fail(404, '所选作业提交不存在。');
            if (s.status !== 'submitted') fail(409, '所选作业尚未提交，无法下发批改任务。');
            if (s.review_status !== 'approved') {
              fail(409, '存在尚未通过组长审批的作业，请先在「审批」页通过后再下发批改任务。');
            }
            return s;
          };

          const rawSubIds = Array.isArray(input.submissionIds)
            ? [...new Set(input.submissionIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : [];
          const rawQuestionIds = Array.isArray(input.questionIds)
            ? [...new Set(input.questionIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : [];
          const rawPairs = Array.isArray(input.pairs) ? input.pairs : [];

          const resolvedPairs = [];
          const pairSet = new Set();
          const addPair = (sid, qid) => {
            const key = `${sid}:${qid}`;
            if (pairSet.has(key)) return;
            pairSet.add(key);
            resolvedPairs.push({ submissionId: sid, questionId: qid });
          };

          if (rawPairs.length > 0) {
            for (const p of rawPairs) {
              const sid = String(p?.submissionId || '').trim();
              const qid = String(p?.questionId || '').trim();
              assertApprovedSub(sid);
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
              addPair(sid, qid);
            }
          } else if (mode === 'by_question') {
            if (!rawQuestionIds.length) fail(400, '按提交项分配时请至少选择一个文件提交项。');
            for (const qid of rawQuestionIds) {
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
            }
            const targetSubs = rawSubIds.length ? rawSubIds.map(assertApprovedSub) : approvedSubs;
            if (!targetSubs.length) fail(409, '当前暂无已审批通过的作业，请先审批后再下发批改任务。');
            for (const s of targetSubs) {
              for (const qid of rawQuestionIds) addPair(s.id, qid);
            }
          } else if (mode === 'by_submission') {
            if (!rawSubIds.length) fail(400, '按份分配时请至少选择一份已审批作业。');
            const targetSubs = rawSubIds.map(assertApprovedSub);
            let targetQIds = [];
            if (rawQuestionIds.length) {
              for (const qid of rawQuestionIds) {
                if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
              }
              targetQIds = rawQuestionIds;
            } else if (includeAutoGraded || !manualDefaultQIds.length) {
              targetQIds = qRows.map((q) => q.id);
            } else {
              targetQIds = manualDefaultQIds;
            }
            for (const s of targetSubs) {
              for (const qid of targetQIds) addPair(s.id, qid);
            }
          } else {
            if (!rawSubIds.length || !rawQuestionIds.length) {
              fail(400, '混合指定模式请同时选择提交份数与题目，或直接勾选具体的「成员 × 题目」单元格。');
            }
            const targetSubs = rawSubIds.map(assertApprovedSub);
            for (const qid of rawQuestionIds) {
              if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
            }
            for (const s of targetSubs) {
              for (const qid of rawQuestionIds) addPair(s.id, qid);
            }
          }

          if (!resolvedPairs.length) fail(400, '未解析出任何有效的批改评分项。');
          if (resolvedPairs.length > 2000) fail(400, '单次下发的批改项不能超过 2000 项，请拆分派发。');

          // Prevent self-grading for non-managers
          const assigneeCanManage = canManageHomework(assigneeAcc.user, latestHw);
          if (!assigneeCanManage) {
            const selfPair = resolvedPairs.find((p) => subMap.get(p.submissionId)?.user_id === assigneeId);
            if (selfPair) {
              fail(400, '为保证批改公正，不能将本人提交的作业分配给本人批改（请改用「混合精确指定」排除本人作业或更换批改人）。');
            }
          }

          // Prevent duplicate active assignment of same (submissionId, questionId)
          const existingPairStmt = db.prepare(`
            SELECT a.assignee_id
            FROM homework_grading_assignment_items i
            JOIN homework_grading_assignments a ON a.id = i.assignment_id
            WHERE a.homework_id = ? AND a.status <> 'cancelled' AND i.submission_id = ? AND i.question_id = ?
            LIMIT 1
          `);
          for (const p of resolvedPairs) {
            const conflict = existingPairStmt.get(latestHw.id, p.submissionId, p.questionId);
            if (conflict) {
              const stuName = displayNameOf(subMap.get(p.submissionId).user_id);
              const qTitle = qMap.get(p.questionId).title;
              fail(409, `「${stuName} - ${qTitle}」已分配给 ${displayNameOf(conflict.assignee_id)} 批改，请先撤回原任务或在混合模式中取消勾选该项。`);
            }
          }

          const uniqueSubIds = [...new Set(resolvedPairs.map((p) => p.submissionId))];
          const uniqueQIds = [...new Set(resolvedPairs.map((p) => p.questionId))];
          const modeLabel = GRADING_MODE_LABELS[mode] || mode;
          const scopeText = mode === 'by_question'
            ? `${uniqueQIds.length} 道题 / ${uniqueSubIds.length} 份作业`
            : mode === 'by_submission'
              ? `${uniqueSubIds.length} 份作业（${uniqueQIds.length} 道题）`
              : `${uniqueSubIds.length} 份 × ${uniqueQIds.length} 题，共 ${resolvedPairs.length} 项`;
          const finalTitle = customTitle || `[批改] ${latestHw.title}（${scopeText}）`.slice(0, 160);
          const taskDescription = [
            `作业名称：${latestHw.title}`,
            `分配方式：${modeLabel}（涉及 ${uniqueSubIds.length} 份作业、${uniqueQIds.length} 道题目，共 ${resolvedPairs.length} 个评分项）`,
            '请点击「前往作业批改工作台」查看分配给你的具体作业内容与组长备注，全部批改完成后本任务单将自动结单。',
          ].join('\n');

          const assignmentId = randomUUID();
          const at = now();
          const linkUrl = `/homework/#/grading-task/${encodeURIComponent(assignmentId)}`;
          const taskInfo = createHomeworkGradingTaskInsideTx({
            teamId: latestHw.team_id || defaultTeamForTrack(latestHw.track),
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
            INSERT INTO homework_grading_assignments(
              id, homework_id, assignee_id, assigned_by, mode, title, note,
              priority, due_date, due_time, task_id, task_number, status, created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
          `).run(
            assignmentId, latestHw.id, assigneeId, user.id, mode, finalTitle, note,
            priority, taskInfo.dueDate, taskInfo.dueTime, taskInfo.taskId, taskInfo.taskNumber,
            at, at,
          );

          const insertItem = db.prepare(`
            INSERT INTO homework_grading_assignment_items(assignment_id, submission_id, question_id)
            VALUES(?, ?, ?)
          `);
          for (const p of resolvedPairs) insertItem.run(assignmentId, p.submissionId, p.questionId);

          const assigneeName = displayNameOf(assigneeId);
          const leaderName = displayNameOf(user.id);
          for (const sid of uniqueSubIds) {
            syncSubmissionGradingCompletionInsideTx(sid, latestHw, user.id, at);
            logHomeworkEvent(sid, latestHw.id, user.id, 'grading_assigned', `${leaderName} 将作业批改任务（${modeLabel}）指派给 ${assigneeName}（任务 #${taskInfo.taskNumber}）`);
          }

          createNotification({
            recipients: [assigneeId],
            category: 'task',
            eventType: 'homework_grading_assigned',
            title: `你收到新的作业批改任务：${finalTitle}`,
            body: `${leaderName} 向你下发了《${latestHw.title}》作业批改任务（${modeLabel}，共 ${resolvedPairs.length} 项，已同步创建任务 #${taskInfo.taskNumber}，DDL：${taskInfo.dueDate} ${taskInfo.dueTime}）。`,
            linkUrl,
            actor: user,
            excludeActor: false,
            meta: { homeworkId: latestHw.id, assignmentId, taskNumber: taskInfo.taskNumber, mode },
            at,
          });

          const row = db.prepare(`
            SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
            FROM homework_grading_assignments a
            JOIN homeworks h ON h.id = a.homework_id
            WHERE a.id = ?
          `).get(assignmentId);
          return hydrateGradingAssignmentSummary(row);
        });

        return json(res, { assignment: createdSummary }, 201);
      }
    }

    const cancelAssignMatch = sub.match(/^grading-assignments\/([a-f0-9-]+)$/);
    if (cancelAssignMatch && method === 'DELETE') {
      if (!isManager) fail(403, '无权撤回作业批改任务。');
      const existingAssign = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=? AND homework_id=?').get(cancelAssignMatch[1], hwRow.id);
      if (!existingAssign) fail(404, '找不到该作业批改任务。');
      runTx(() => {
        const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
        const at = now();
        const coveredSubIds = db.prepare('SELECT DISTINCT submission_id FROM homework_grading_assignment_items WHERE assignment_id=?')
          .all(existingAssign.id)
          .map((r) => r.submission_id);
        db.prepare("UPDATE homework_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, existingAssign.id);
        cancelHomeworkGradingTaskInsideTx({ taskId: existingAssign.task_id });
        for (const sid of coveredSubIds) syncSubmissionGradingCompletionInsideTx(sid, latestHw, user.id, at);
        createNotification({
          recipients: [existingAssign.assignee_id],
          category: 'task',
          eventType: 'homework_grading_cancelled',
          title: `作业批改任务已撤回：${existingAssign.title}`,
          body: `${displayNameOf(user.id)} 撤回了你负责的《${latestHw.title}》作业批改任务，对应任务单已同步移除。`,
          linkUrl: '/homework/',
          actor: user,
          excludeActor: false,
          meta: { homeworkId: latestHw.id, assignmentId: existingAssign.id },
          at,
        });
      });
      return json(res, { ok: true });
    }

    // Single submission manager actions: detail / approve / grade / files.zip
    const subActionMatch = sub.match(/^submissions\/([a-f0-9-]+)\/(detail|approve|grade|files\.zip)$/);
    if (subActionMatch) {
      if (!isManager) fail(403, '无权执行作业审批或批改操作。');
      const [, targetSubId, action] = subActionMatch;
      const targetSub = db.prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?').get(targetSubId, hwRow.id);
      if (!targetSub) fail(404, '找不到该成员的作业提交记录。');

      if (action === 'detail' && method === 'GET') {
        const fresh = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
        return json(res, hydrateSubmissionPayload(fresh, hwRow, user, { managerMode: true }));
      }

      if (action === 'approve' && method === 'POST') {
        if (targetSub.status !== 'submitted') fail(409, '成员尚未提交作业，请在提交后再进行审批。');
        const input = await body(req);
        const decision = input.decision === 'rejected' ? 'rejected' : 'approved';
        const note = String(input.note || '').trim().slice(0, 500);
        const updated = runTx(() => {
          const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
          const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
          if (!cur || cur.status !== 'submitted') fail(409, '作业提交状态已变化，请刷新后重试。');
          const at = now();
          db.prepare(`
            UPDATE homework_submissions
            SET review_status=?, review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
            WHERE id=?
          `).run(decision, user.id, at, note, at, cur.id);
          const approverName = displayNameOf(user.id);
          if (decision === 'rejected') {
            pruneOpenAssignmentsForSubmissionInsideTx(cur.id, latestHw, user.id, `${approverName} 驳回了该成员作业`, at);
            db.prepare("UPDATE homework_submissions SET grading_status='pending', graded_by=NULL, graded_at=NULL WHERE id=?").run(cur.id);
            logHomeworkEvent(cur.id, latestHw.id, user.id, 'review_rejected', `${approverName} 驳回了该作业${note ? `：${note}` : ''}`);
            if (cur.user_id !== user.id) {
              createNotification({
                recipients: [cur.user_id],
                category: 'task',
                eventType: 'homework_rejected',
                title: `作业被驳回，请修改重交：《${latestHw.title}》`,
                body: `${approverName} 驳回了你提交的作业《${latestHw.title}》${note ? `，原因：${note}` : ''}。${latestHw.allow_resubmit ? '请修改完成后重新提交。' : ''}`,
                linkUrl: `/homework/#/work/${encodeURIComponent(latestHw.id)}`,
                actor: user,
                excludeActor: true,
                meta: { homeworkId: latestHw.id, submissionId: cur.id },
                at,
              });
            }
          } else {
            logHomeworkEvent(cur.id, latestHw.id, user.id, 'review_approved', `${approverName} 审批通过了该作业${note ? `：${note}` : ''}`);
            syncSubmissionGradingCompletionInsideTx(cur.id, latestHw, user.id, at);
          }
          return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
        });
        return json(res, {
          ok: true,
          submission: {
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
        if (targetSub.status !== 'submitted') fail(409, '成员尚未提交作业，无法保存批改成绩。');
        const input = await body(req);
        const scores = input.scores && typeof input.scores === 'object' ? input.scores : {};
        const notes = input.notes && typeof input.notes === 'object' ? input.notes : {};
        const graderComment = String(input.graderComment ?? targetSub.grader_comment ?? '').trim().slice(0, 2000);
        const markGraded = input.markGraded !== false;

        const updated = runTx(() => {
          const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
          const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
          if (!cur || cur.status !== 'submitted') fail(409, '作业提交状态已变更，请刷新后重试。');
          if (cur.review_status !== 'approved') {
            fail(409, cur.review_status === 'rejected'
              ? '该作业已被驳回，请先在「审批」中通过后再进行批改打分。'
              : '该作业尚未审批通过，请先在「审批」中通过后再进行批改打分。');
          }
          const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(latestHw.id);
          const qMap = new Map(questions.map((q) => [q.id, q]));
          const at = now();

          const upsertScore = db.prepare(`
            INSERT INTO homework_answers(submission_id, question_id, answer_json, manual_score, grader_note, graded_by, graded_at, updated_at)
            VALUES(?, ?, '{}', ?, ?, ?, ?, ?)
            ON CONFLICT(submission_id, question_id) DO UPDATE SET
              manual_score = excluded.manual_score,
              grader_note = excluded.grader_note,
              graded_by = excluded.graded_by,
              graded_at = excluded.graded_at,
              updated_at = excluded.updated_at
          `);
          const syncOpenItemStmt = db.prepare(`
            UPDATE homework_grading_assignment_items
            SET graded_at=?, graded_by=?
            WHERE submission_id=? AND question_id=? AND assignment_id IN (
              SELECT id FROM homework_grading_assignments WHERE homework_id=? AND status='open'
            )
          `);
          for (const [qid, rawScore] of Object.entries(scores)) {
            const q = qMap.get(qid);
            if (!q) continue;
            const scoreVal = validateManualScore(rawScore, q);
            const noteVal = String(notes[qid] ?? '').trim().slice(0, 1000);
            upsertScore.run(cur.id, q.id, scoreVal, noteVal, scoreVal !== null ? user.id : null, scoreVal !== null ? at : null, at);
            if (scoreVal !== null) syncOpenItemStmt.run(at, user.id, cur.id, q.id, latestHw.id);
          }
          for (const [qid, rawNote] of Object.entries(notes)) {
            if (Object.hasOwn(scores, qid)) continue;
            const q = qMap.get(qid);
            if (!q) continue;
            db.prepare('UPDATE homework_answers SET grader_note=?, updated_at=? WHERE submission_id=? AND question_id=?')
              .run(String(rawNote ?? '').trim().slice(0, 1000), at, cur.id, q.id);
          }

          const affectedOpenAssigns = db.prepare(`
            SELECT DISTINCT a.id
            FROM homework_grading_assignments a
            JOIN homework_grading_assignment_items i ON i.assignment_id = a.id
            WHERE a.homework_id = ? AND a.status = 'open' AND i.submission_id = ?
          `).all(latestHw.id, cur.id).map((r) => r.id);
          if (markGraded && affectedOpenAssigns.length) {
            db.prepare(`
              UPDATE homework_grading_assignment_items
              SET graded_at = COALESCE(graded_at, ?), graded_by = COALESCE(graded_by, ?)
              WHERE submission_id = ? AND assignment_id IN (
                SELECT id FROM homework_grading_assignments WHERE homework_id = ? AND status = 'open'
              )
            `).run(at, user.id, cur.id, latestHw.id);
          }
          for (const aid of affectedOpenAssigns) {
            const aRow = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(aid);
            if (!aRow || aRow.status !== 'open') continue;
            const st = db.prepare(`
              SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
              FROM homework_grading_assignment_items WHERE assignment_id=?
            `).get(aid);
            if (Number(st?.total || 0) > 0 && Number(st?.remaining || 0) === 0) {
              finalizeAssignmentCompletionInsideTx(aRow, latestHw, user.id, Number(st.total), at);
            }
          }

          const wasGraded = cur.grading_status === 'graded';
          recalculateSubmissionScoresInsideTx(cur.id, latestHw.id);
          db.prepare(`
            UPDATE homework_submissions
            SET grading_status=?, graded_by=?, graded_at=?, grader_comment=?, updated_at=?
            WHERE id=?
          `).run(markGraded ? 'graded' : 'pending', markGraded ? user.id : null, markGraded ? at : null, graderComment, at, cur.id);
          logHomeworkEvent(cur.id, latestHw.id, user.id, 'graded', `${displayNameOf(user.id)} 更新了作业批改评分`);
          const fresh = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
          if (markGraded && !wasGraded && latestHw.show_score_after_grade && fresh.user_id !== user.id) {
            createNotification({
              recipients: [fresh.user_id],
              category: 'task',
              eventType: 'homework_graded',
              title: `作业已批改：《${latestHw.title}》`,
              body: `${displayNameOf(user.id)} 完成了你提交的作业《${latestHw.title}》批改，得分 ${roundScore(fresh.total_score)} 分${graderComment ? `，评语：${graderComment.slice(0, 80)}` : ''}。`,
              linkUrl: `/homework/#/work/${encodeURIComponent(latestHw.id)}`,
              actor: user,
              excludeActor: true,
              meta: { homeworkId: latestHw.id, submissionId: fresh.id },
              at,
            });
          }
          return fresh;
        });
        return json(res, hydrateSubmissionPayload(updated, hwRow, user, { managerMode: true }));
      }

      if (action === 'files.zip' && method === 'GET') {
        return streamSubmissionsZip(res, hwRow, [targetSub]);
      }
    }

    if (sub === 'submissions.zip' && method === 'GET') {
      if (!isManager) fail(403, '无权打包下载全员作业附件。');
      const rows = db.prepare("SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' ORDER BY submitted_at ASC").all(hwRow.id);
      return streamSubmissionsZip(res, hwRow, rows);
    }

    if (sub === 'stats.csv' && method === 'GET') {
      if (!isManager) fail(403, '无权导出作业统计表。');
      const subRows = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY total_score DESC, submitted_at ASC').all(hwRow.id);
      const uMap = userSummaryMap(subRows.map((r) => r.user_id));
      const fileCounts = new Map(
        db.prepare('SELECT submission_id, COUNT(*) AS cnt FROM homework_submission_files WHERE submission_id IN (SELECT id FROM homework_submissions WHERE homework_id=?) GROUP BY submission_id')
          .all(hwRow.id)
          .map((r) => [r.submission_id, Number(r.cnt)]),
      );
      const totalPoints = roundScore(db.prepare('SELECT COALESCE(SUM(points), 0) AS p FROM homework_questions WHERE homework_id=?').get(hwRow.id)?.p || 0);
      const expectedMembers = getExpectedMembersForHomework(hwRow);
      const subByUser = new Map(subRows.map((s) => [s.user_id, s]));

      const lines = [
        ['姓名', '用户名', '所属组别', '提交状态', '是否逾期', '提交次数', '提交时间', '审批状态', '附件数', '总分', '得分率', '批改状态', '批改评语'].map(csvEscape).join(','),
      ];

      // First: submitted rows sorted by total_score desc
      const submittedRows = subRows.filter((s) => s.status === 'submitted');
      for (const s of submittedRows) {
        const u = uMap.get(s.user_id) || { username: `user${s.user_id}`, name: displayNameOf(s.user_id), groupNames: [] };
        const rate = totalPoints > 0 ? `${Math.round((roundScore(s.total_score) / totalPoints) * 100)}%` : '—';
        lines.push([
          u.name,
          u.username,
          (u.groupNames || []).join(' / '),
          '已提交',
          s.is_late ? '逾期补交' : '按时提交',
          s.revision || 1,
          s.submitted_at || '',
          REVIEW_STATUS_LABELS[s.review_status || 'pending_approval'] || s.review_status || '',
          fileCounts.get(s.id) || 0,
          roundScore(s.total_score),
          rate,
          s.grading_status === 'graded' ? '已批改' : '待批改',
          s.grader_comment || '',
        ].map(csvEscape).join(','));
      }
      // Next: missing / draft-only expected members
      for (const m of expectedMembers) {
        const sub = subByUser.get(m.id);
        if (sub && sub.status === 'submitted') continue;
        lines.push([
          m.name,
          m.username,
          (m.groupNames || []).join(' / '),
          sub ? '草稿未交' : '未提交',
          '—',
          0,
          '',
          '未提交',
          sub ? (fileCounts.get(sub.id) || 0) : 0,
          '',
          '',
          '未提交',
          '',
        ].map(csvEscape).join(','));
      }

      const csvBuffer = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
      const csvName = `${safeZipSegment(hwRow.title)}_作业统计表.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': csvBuffer.byteLength,
        'Cache-Control': 'private, no-store',
        'Content-Disposition': contentDisposition('attachment', csvName, 'homework.csv'),
      });
      res.end(csvBuffer);
      return;
    }
  }

  fail(404, '未找到对应的作业接口。');
}

registerAutoApprovalHandler('homework_submission', {
  applyPending: (approver, scopeId, customNote) => runTx(() => {
    const rows = db.prepare(`
      SELECT id, homework_id, review_status
      FROM homework_submissions
      WHERE status = 'submitted' AND review_status IN ('pending_approval', 'none')
      ORDER BY submitted_at ASC, id ASC
    `).all();
    const hwCache = new Map();
    const at = now();
    const approverName = displayNameOf(approver.id);
    const autoNote = formatAutoApprovalNote(customNote, '已按个人自动审批规则通过该作业');
    const updateStmt = db.prepare(`
      UPDATE homework_submissions
      SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
      WHERE id=?
    `);
    let approvedCount = 0;
    let skippedCount = 0;
    for (const row of rows) {
      let hwRow = hwCache.get(row.homework_id);
      if (!hwRow) {
        hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(row.homework_id);
        if (hwRow) hwCache.set(row.homework_id, hwRow);
      }
      if (!hwRow) continue;
      const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
      if (scopeId !== '*' && boundTeamId !== scopeId) continue;
      if (!canManageHomework(approver, hwRow)) {
        skippedCount++;
        continue;
      }
      updateStmt.run(approver.id, at, autoNote, at, row.id);
      logHomeworkEvent(row.id, hwRow.id, approver.id, 'review_approved', `${approverName} 自动审批通过了该作业：${autoNote}`);
      syncSubmissionGradingCompletionInsideTx(row.id, hwRow, approver.id, at);
      approvedCount++;
    }
    return { approvedCount, skippedCount };
  }),
});
