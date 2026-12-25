/**
 * @file       schema.mjs
 * @brief      作业系统常量预设、扩展名分类白名单与 SQLite 表结构初始化（Layer 0，零同级依赖）。
 */

import { db } from '../store.mjs';
import { ensureOrgDutiesInitialized } from '../org-duties.mjs';
import {
  DEFAULT_INLINE_IMAGE_MIMES,
  DEFAULT_INLINE_VIDEO_MIMES,
  DEFAULT_TEXT_PREVIEW_EXTS,
} from '../core/upload.mjs';

export const MAX_HOMEWORK_FILE_BYTES = null;
export const MAX_SUBMISSION_TOTAL_FILE_BYTES = null;
export const MAX_SUBMISSION_FILE_COUNT = 30;
export const MAX_HOMEWORK_ASSET_BYTES = null;
export const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;

export const TRACK_PRESETS = [
  { id: 'all', label: '全部', description: '面向全队或跨组综合文件提交作业' },
  { id: 'embedded', label: '电控组', description: '嵌入式 C/C++、STM32 工程、测试视频/截图与实验文档作业' },
  { id: 'mechanical', label: '机械组', description: 'SolidWorks / CAD 模型、工程图、仿真图片/视频与结构设计作业' },
  { id: 'algorithm', label: '算法组', description: 'Python / C++ 源码、测试视频/效果图与实验报告作业' },
  { id: 'hardware', label: '硬件组', description: '嘉立创 EDA 原理图、PCB、Gerber、实测图片/视频与文档作业' },
  { id: 'media', label: '宣运组', description: '图片设计稿、视频成片、文案与运营策划文件作业' },
];

export const IMAGE_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.tif', '.tiff', '.heic', '.heif', '.ico',
];
export const VIDEO_EXTENSIONS = [
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.wmv', '.flv',
];
export const SW_CAD_EXTENSIONS = [
  '.sldprt', '.sldasm', '.slddrw', '.step', '.stp', '.iges', '.igs', '.stl', '.x_t', '.x_b', '.dwg', '.dxf', '.3mf', '.obj', '.f3d', '.prt', '.asm',
];
export const C_EMBEDDED_EXTENSIONS = [
  '.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx', '.hxx', '.s', '.ld', '.ioc', '.uvprojx', '.uvoptx', '.hex', '.bin', '.elf', '.axf', '.map', '.cmake', '.mk', '.ino',
];
export const PYTHON_SCRIPT_EXTENSIONS = [
  '.py', '.pyw', '.pyi', '.ipynb', '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.log', '.xml', '.sh',
];
export const HARDWARE_EDA_EXTENSIONS = [
  '.epro', '.eprj', '.schdoc', '.pcbdoc', '.sch', '.pcb', '.gbr', '.drl', '.kicad_sch', '.kicad_pcb', '.kicad_pro', '.dsn', '.brd',
];
export const DOC_DESIGN_EXTENSIONS = [
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.rtf', '.psd', '.ai', '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg',
];
export const ARCHIVE_EXTENSIONS = [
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

export const INLINE_IMAGE_MIMES = DEFAULT_INLINE_IMAGE_MIMES;
export const INLINE_VIDEO_MIMES = DEFAULT_INLINE_VIDEO_MIMES;
export const TEXT_PREVIEW_EXTS = DEFAULT_TEXT_PREVIEW_EXTS;

export const QUESTION_TYPES = new Set(['file_upload']);

export const GRADING_MODE_LABELS = {
  by_question: '按提交项分配',
  by_submission: '按份分配',
  mixed: '混合精确指定',
};

export const REVIEW_STATUS_LABELS = {
  none: '草稿中',
  pending_approval: '待组长审批',
  approved: '已审批',
  rejected: '已驳回',
};

let initializedDb = null;

/**
 * @brief      幂等初始化作业中心全部数据表与索引。
 */
export function ensureHomeworkSchema() {
  if (initializedDb === db) return;
  ensureOrgDutiesInitialized();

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

  initializedDb = db;
}
