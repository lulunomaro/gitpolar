/**
 * @file       schema.mjs
 * @brief      任务中心常量预设、日历/字段校验原语、权威表结构（单一事实源）与版本化迁移。
 */

import { db } from '../store.mjs';
import { fail } from '../auth.mjs';
import { ensureColumn, hasTable, runMigrationOnce } from '../core/migrations.mjs';
import { ensureOrgCoreTables } from '../core/schema-org.mjs';

export const CANONICAL_GROUP_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];

export const TASK_PRIORITIES = [
  { id: 'urgent', label: '紧急', rank: 0 },
  { id: 'high', label: '高', rank: 1 },
  { id: 'medium', label: '中', rank: 2 },
  { id: 'low', label: '低', rank: 3 },
];

export const PRIORITY_MAP = new Map(TASK_PRIORITIES.map((item) => [item.id, item]));

export const TASK_STATUS_LABELS = {
  pending_review: '待组长审核',
  open: '未完成',
  completed: '已完成',
  rejected: '已驳回',
};

export function shanghaiTodayParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    today: `${map.year}-${map.month}-${map.day}`,
    nowDueAt: `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}:00+08:00`,
    currentMonth: `${map.year}-${map.month}`,
  };
}

export function parseTextField(value, label, maxLen, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(400, `${label}格式无效。`);
  const cleaned = value.replace(/\r\n/g, '\n').trim();
  if ((required && !cleaned) || cleaned.length > maxLen || cleaned.includes('\0')) {
    fail(400, required && !cleaned ? `请填写${label}。` : `${label}不能超过 ${maxLen} 个字符。`);
  }
  return cleaned;
}

export function parsePriority(value, fallback = 'medium') {
  const key = value === undefined || value === null || value === '' ? fallback : String(value).trim();
  if (!PRIORITY_MAP.has(key)) fail(400, '无效的任务优先级。');
  return key;
}

export function isValidCalendarDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function daysBetweenYmd(fromYmd, toYmd) {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

export function addDaysYmd(baseYmd, deltaDays) {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

export function parseDueSchedule(input, fallbackDate = null, fallbackTime = '23:59') {
  let rawDate = input?.dueDate ?? input?.ddlDate ?? '';
  let rawTime = input?.dueTime ?? input?.ddlTime ?? '';
  if (!rawDate && typeof input?.ddl === 'string' && input.ddl.trim()) {
    const trimmed = input.ddl.trim();
    const dtMatch = /^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}))?/.exec(trimmed);
    if (dtMatch) {
      rawDate = dtMatch[1];
      if (!rawTime && dtMatch[2]) rawTime = dtMatch[2];
    } else {
      rawDate = trimmed;
    }
  }
  const dueDate = rawDate ? String(rawDate).trim() : fallbackDate;
  if (!dueDate || !isValidCalendarDate(dueDate)) {
    fail(400, '请填写有效的截止日期（YYYY-MM-DD）。');
  }
  const dueTime = rawTime ? String(rawTime).trim() : (fallbackTime || '23:59');
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dueTime)) {
    fail(400, '截止时间格式无效（请使用 HH:MM）。');
  }
  return {
    dueDate,
    dueTime,
    dueAt: `${dueDate}T${dueTime}:00+08:00`,
  };
}

export function resolveTaskStartDate(input, dueDate, existingStartDate = null) {
  const hasExplicit =
    input?.startDate !== undefined && input?.startDate !== null && String(input.startDate).trim() !== '';
  if (hasExplicit) {
    const startDate = String(input.startDate).trim();
    if (!isValidCalendarDate(startDate)) {
      fail(400, '请填写有效的开始日期（YYYY-MM-DD）。');
    }
    if (startDate > dueDate) {
      fail(400, '任务开始日期不能晚于截止日期（DDL）。');
    }
    return startDate;
  }
  if (existingStartDate && isValidCalendarDate(existingStartDate)) {
    return existingStartDate <= dueDate ? existingStartDate : dueDate;
  }
  const { today } = shanghaiTodayParts();
  return today <= dueDate ? today : dueDate;
}

export function parseAssigneeIds(raw) {
  if (!Array.isArray(raw) || !raw.length) {
    fail(400, '请至少选择一位任务执行人。');
  }
  if (raw.length > 60) {
    fail(400, '单次指派人数不能超过 60 人。');
  }
  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const uid = Number(item);
    if (!Number.isSafeInteger(uid) || uid < 1) {
      fail(400, '任务执行人编号无效。');
    }
    if (!seen.has(uid)) {
      seen.add(uid);
      unique.push(uid);
    }
  }
  return unique;
}

export function parseStrictBoolean(value, label) {
  if (typeof value !== 'boolean') {
    fail(400, `${label}须为布尔值（true 或 false）。`);
  }
  return value;
}

function backfillMissingStartDates() {
  const missing = db
    .prepare("SELECT id, title, due_date AS dueDate, created_at AS createdAt FROM tasks WHERE start_date = ''")
    .all();
  if (!missing.length) return;
  const update = db.prepare('UPDATE tasks SET start_date = ? WHERE id = ?');
  for (const row of missing) {
    let inferred = '';
    const rangeMatch = /(\d{4}-\d{2}-\d{2})\s*(?:至|~|～|到)\s*(\d{4}-\d{2}-\d{2})/.exec(row.title || '');
    if (rangeMatch && isValidCalendarDate(rangeMatch[1]) && rangeMatch[1] <= row.dueDate) {
      inferred = rangeMatch[1];
    } else {
      const createdMs = Date.parse(row.createdAt || '');
      if (Number.isFinite(createdMs)) {
        const createdDay = shanghaiTodayParts(new Date(createdMs)).today;
        if (isValidCalendarDate(createdDay)) {
          inferred = createdDay <= row.dueDate ? createdDay : row.dueDate;
        }
      }
    }
    if (!inferred || inferred > row.dueDate) inferred = row.dueDate;
    update.run(inferred, row.id);
  }
}

let schemaInitialized = false;

/**
 * @brief      幂等初始化任务中心全部数据表、旧库增量列升级与开始日期一次性回填迁移。
 */
export function ensureTasksSchema() {
  if (schemaInitialized && hasTable('tasks')) return;
  ensureOrgCoreTables();

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_team_members (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY(team_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER NOT NULL UNIQUE,
      team_id TEXT NOT NULL REFERENCES pc_teams(id) CHECK(team_id <> ''),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'medium'
        CHECK(priority IN ('urgent','high','medium','low')),
      start_date TEXT NOT NULL DEFAULT '',
      due_date TEXT NOT NULL,
      due_time TEXT NOT NULL DEFAULT '23:59',
      due_at TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'assigned'
        CHECK(source_kind IN ('proposed','assigned')),
      status TEXT NOT NULL DEFAULT 'open'
        CHECK(status IN ('pending_review','open','completed','rejected')),
      creator_id INTEGER NOT NULL REFERENCES users(id),
      target_leader_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TEXT,
      review_note TEXT NOT NULL DEFAULT '',
      completed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      completed_at TEXT,
      admin_override INTEGER NOT NULL DEFAULT 0 CHECK(admin_override IN (0,1)),
      external_source TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL DEFAULT '',
      external_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tasks_team_status_due ON tasks(team_id, status, due_at ASC);
    CREATE INDEX IF NOT EXISTS tasks_status_due ON tasks(status, due_at ASC);
    CREATE INDEX IF NOT EXISTS tasks_due_date ON tasks(due_date, team_id);
    CREATE INDEX IF NOT EXISTS tasks_creator ON tasks(creator_id);

    CREATE TABLE IF NOT EXISTS task_assignees (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      completed_at TEXT,
      assigned_at TEXT NOT NULL,
      PRIMARY KEY(task_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS task_assignees_user ON task_assignees(user_id, task_id);

    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL REFERENCES users(id),
      event TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id, id ASC);

    CREATE TABLE IF NOT EXISTS task_sequence (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      last_number INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO task_sequence(id, last_number)
      VALUES(1, COALESCE((SELECT MAX(number) FROM tasks), 0));

    CREATE TABLE IF NOT EXISTS task_feishu_sync_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      source_url TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT '',
      base_token TEXT NOT NULL DEFAULT '',
      table_id TEXT NOT NULL DEFAULT '',
      doc_token TEXT NOT NULL DEFAULT '',
      default_team_id TEXT NOT NULL DEFAULT '',
      field_map_json TEXT NOT NULL DEFAULT '{}',
      last_synced_at TEXT,
      last_sync_summary TEXT NOT NULL DEFAULT '',
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);

  // 兼容存量旧版 SQLite 数据库平滑补列（列补齐后再建依赖索引）
  ensureColumn('tasks', 'start_date', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('tasks', 'external_source', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('tasks', 'external_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('tasks', 'external_url', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE INDEX IF NOT EXISTS tasks_start_due ON tasks(start_date, due_date);
    CREATE UNIQUE INDEX IF NOT EXISTS tasks_external_uid
      ON tasks(external_source, external_id)
      WHERE external_source <> '' AND external_id <> '';
  `);

  runMigrationOnce('tasks_backfill_start_date_v1', () => {
    backfillMissingStartDates();
  });

  schemaInitialized = true;
}
