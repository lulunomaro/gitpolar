/**
 * @file       schema.mjs
 * @brief      在线考试系统常量预设、表结构单一事实源与版本化迁移。
 */

import { db } from '../store.mjs';
import { ensureColumn, runMigrationOnce } from '../core/migrations.mjs';
import { ensureOrgDutiesInitialized } from '../org-duties.mjs';

export const MAX_EXAM_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_ATTEMPT_TOTAL_FILE_BYTES = 300 * 1024 * 1024;
export const MAX_ATTEMPT_FILE_COUNT = 30;
export const MAX_QUESTION_ASSET_BYTES = 50 * 1024 * 1024;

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

export const QUESTION_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'code',
  'file_upload',
]);

export const VIOLATION_REASON_LABELS = {
  tab_hidden: '切换浏览器标签页或最小化窗口',
  window_blur: '切换应用程序或窗口失去焦点',
  fullscreen_exit: '退出考试全屏模式',
  page_leave: '关闭或刷新笔试页面',
  other: '检测到离开笔试考场行为',
};

export const GRADING_MODE_LABELS = {
  by_question: '按题分配',
  by_attempt: '按卷分配',
  mixed: '混合精确指定',
};

export const REVIEW_STATUS_LABELS = {
  none: '考试进行中',
  pending_approval: '待组长审批',
  approved: '已审批',
  rejected: '已驳回',
};

let schemaInitialized = false;

/**
 * @brief      幂等初始化在线考试系统全部数据表、旧库兼容列与一次性状态回填迁移。
 */
export function ensureExamsSchema() {
  if (schemaInitialized) return;
  ensureOrgDutiesInitialized();

  db.exec(`
    CREATE TABLE IF NOT EXISTS exams (
      id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL DEFAULT '',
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
      review_status TEXT NOT NULL DEFAULT 'none' CHECK(review_status IN ('none','pending_approval','approved','rejected')),
      review_approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      review_approved_at TEXT,
      review_note TEXT NOT NULL DEFAULT '',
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
      graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      graded_at TEXT,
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

  // 兼容存量旧版 SQLite 数据库平滑补列（列补齐后再建 exams_paper 索引）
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

  runMigrationOnce('exams_backfill_review_status_v1', (database) => {
    database.exec(`
      UPDATE exam_attempts
      SET review_status = 'pending_approval'
      WHERE status IN ('submitted', 'terminated_violation') AND review_status = 'none' AND is_active = 1
    `);
  });

  schemaInitialized = true;
}
