import { createHash, randomUUID } from 'node:crypto';
import { db, ensureColumn, now } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail } from './auth.mjs';
import { dedicatedFeishuLogin, feishuConfigured, feishuLoginConfigured, feishuTenantToken } from './feishu.mjs';
import { procurementMembership, rosterEnabled } from './procurement-roster.mjs';
import { canManageDuties, requireRoleMember, roleMemberList } from './team-permissions.mjs';
import {
  leadsOrgTeam,
  mutateAdminDuties,
  mutateTaskLeaderOverride,
  syncOrgTeamsFromDirectory,
} from './org-duties.mjs';
import { parseDepartmentList } from './repo-groups.mjs';
import { createNotification, getUserDisplayName } from './notifications.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveTaskReviewAutoApprover,
} from './auto-approval.mjs';

const CANONICAL_GROUP_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];

export const TASK_PRIORITIES = [
  { id: 'urgent', label: '紧急', rank: 0 },
  { id: 'high', label: '高', rank: 1 },
  { id: 'medium', label: '中', rank: 2 },
  { id: 'low', label: '低', rank: 3 },
];
const priorityMap = new Map(TASK_PRIORITIES.map(item => [item.id, item]));

export const TASK_STATUS_LABELS = {
  pending_review: '待组长审核',
  open: '未完成',
  completed: '已完成',
  rejected: '已驳回',
};

db.exec(`
  CREATE TABLE IF NOT EXISTS pc_teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS pc_assignments (
    user_id INTEGER NOT NULL REFERENCES users(id),
    team_id TEXT NOT NULL REFERENCES pc_teams(id),
    role TEXT NOT NULL CHECK(role IN ('member','lead','buyer','storekeeper')),
    PRIMARY KEY(user_id, team_id)
  );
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

function nextTaskNumber() {
  db.prepare(`
    UPDATE task_sequence
    SET last_number = MAX(last_number, COALESCE((SELECT MAX(number) FROM tasks), 0)) + 1
    WHERE id = 1
  `).run();
  return db.prepare('SELECT last_number AS n FROM task_sequence WHERE id = 1').get().n;
}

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

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

export function isTaskAdmin(user) {
  return Boolean(user && (user.superAdmin || (user.role === 'admin' && !user.personalOnly)));
}

function sortTeamRows(rows) {
  const rank = name => {
    const idx = CANONICAL_GROUP_ORDER.indexOf(name);
    return idx === -1 ? CANONICAL_GROUP_ORDER.length : idx;
  };
  return [...rows].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
}

function ensureTeamByName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed.length > 100) return null;
  const id = 'fs-' + createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  const existing = db.prepare('SELECT id FROM pc_teams WHERE id=? OR name=? ORDER BY (id=?) DESC LIMIT 1').get(id, trimmed, id);
  if (existing) return existing.id;
  db.prepare('INSERT INTO pc_teams(id, name) VALUES(?, ?)').run(id, trimmed);
  return id;
}

function syncDirectoryTeams() {
  syncOrgTeamsFromDirectory();
}

function shanghaiTodayParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    today: `${map.year}-${map.month}-${map.day}`,
    nowDueAt: `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}:00+08:00`,
    currentMonth: `${map.year}-${map.month}`,
  };
}

function parseTextField(value, label, maxLen, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(400, `${label}格式无效。`);
  const cleaned = value.replace(/\r\n/g, '\n').trim();
  if ((required && !cleaned) || cleaned.length > maxLen || cleaned.includes('\0')) {
    fail(400, required && !cleaned ? `请填写${label}。` : `${label}不能超过 ${maxLen} 个字符。`);
  }
  return cleaned;
}

function parsePriority(value, fallback = 'medium') {
  const key = value === undefined || value === null || value === '' ? fallback : String(value).trim();
  if (!priorityMap.has(key)) fail(400, '无效的任务优先级。');
  return key;
}

function isValidCalendarDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function daysBetweenYmd(fromYmd, toYmd) {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

function addDaysYmd(baseYmd, deltaDays) {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

function backfillMissingStartDates() {
  const missing = db.prepare("SELECT id, title, due_date AS dueDate, created_at AS createdAt FROM tasks WHERE start_date = ''").all();
  if (!missing.length) return;
  const update = db.prepare('UPDATE tasks SET start_date = ? WHERE id = ?');
  runTx(() => {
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
  });
}
backfillMissingStartDates();

function parseDueSchedule(input, fallbackDate = null, fallbackTime = '23:59') {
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

function resolveTaskStartDate(input, dueDate, existingStartDate = null) {
  const hasExplicit = input?.startDate !== undefined && input?.startDate !== null && String(input.startDate).trim() !== '';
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

function parseAssigneeIds(raw) {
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

function displayNameSql(alias = 'u') {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

function buildOrgSnapshot(currentUser, dynamicTeamIds = null, allowSync = true) {
  if (allowSync) syncDirectoryTeams();
  const teams = sortTeamRows(
    db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all()
  );
  const teamById = new Map(teams.map(t => [t.id, t]));
  const teamByName = new Map(teams.map(t => [t.name, t.id]));

  const rawMembers = roleMemberList();
  const memberById = new Map();
  for (const m of rawMembers) {
    memberById.set(m.id, {
      id: m.id,
      username: m.username,
      name: (m.name && m.name.trim()) ? m.name.trim() : m.username,
      role: m.role,
      clubOffice: m.clubOffice || '',
      departments: m.departments || '',
      directoryPending: Boolean(m.directoryPending),
    });
  }
  if (currentUser && !memberById.has(currentUser.id)) {
    const row = db.prepare(`SELECT id, username, ${displayNameSql('users')} AS name, role, club_office AS clubOffice FROM users WHERE id=?`).get(currentUser.id);
    if (row) {
      memberById.set(row.id, {
        id: row.id,
        username: row.username,
        name: row.name,
        role: row.role,
        clubOffice: row.clubOffice || '',
        departments: '',
        directoryPending: false,
      });
    }
  }

  const directoryRows = hasTable('feishu_directory_members')
    ? db.prepare('SELECT user_id AS userId, departments, listed FROM feishu_directory_members').all()
    : [];
  const directoryMap = new Map(directoryRows.map(r => [r.userId, {
    listed: r.listed === 1,
    depts: r.listed === 1 ? parseDepartmentList(r.departments) : [],
  }]));

  const effectiveLeadRows = db.prepare("SELECT user_id AS userId, team_id AS teamId FROM task_effective_team_leads WHERE team_id<>''").all();
  const orgLeaderRows = db.prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_leaders WHERE team_id<>''").all();
  const orgMemberRows = db.prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_members WHERE team_id<>''").all();
  const orgExclusionRows = db.prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_exclusions WHERE team_id<>''").all();
  const manualRows = db.prepare("SELECT user_id AS userId, team_id AS teamId FROM task_team_members WHERE team_id<>''").all();
  const leaderOverrideRows = db.prepare(`
    SELECT DISTINCT o.team_id AS teamId
    FROM task_team_leader_overrides o
    JOIN task_team_leaders a ON a.team_id = o.team_id
    WHERE o.team_id <> ''
      AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
  `).all();
  const leaderOverrideTeamSet = new Set(leaderOverrideRows.map(r => r.teamId));

  const excludedPairSet = new Set(orgExclusionRows.map(r => `${r.teamId}:${r.userId}`));
  const manualPairSet = new Set([
    ...manualRows.map(r => `${r.teamId}:${r.userId}`),
    ...orgMemberRows.map(r => `${r.teamId}:${r.userId}`),
  ]);

  const isDirectoryRemoved = userId => {
    const info = directoryMap.get(userId);
    return Boolean(info && !info.listed);
  };

  const leadsByTeam = new Map(teams.map(t => [t.id, new Set()]));
  const membersByTeam = new Map(teams.map(t => [t.id, new Set()]));
  const leadTeamsByUser = new Map();
  const memberTeamsByUser = new Map();

  const addLead = (userId, teamId) => {
    if (isDirectoryRemoved(userId)) return;
    if (!teamById.has(teamId) || !memberById.has(userId)) return;
    leadsByTeam.get(teamId).add(userId);
    membersByTeam.get(teamId).add(userId);
    if (!leadTeamsByUser.has(userId)) leadTeamsByUser.set(userId, new Set());
    leadTeamsByUser.get(userId).add(teamId);
    if (!memberTeamsByUser.has(userId)) memberTeamsByUser.set(userId, new Set());
    memberTeamsByUser.get(userId).add(teamId);
  };

  const addMember = (userId, teamId) => {
    if (isDirectoryRemoved(userId)) return;
    if (!teamById.has(teamId) || !memberById.has(userId)) return;
    membersByTeam.get(teamId).add(userId);
    if (!memberTeamsByUser.has(userId)) memberTeamsByUser.set(userId, new Set());
    memberTeamsByUser.get(userId).add(teamId);
  };

  for (const row of effectiveLeadRows) {
    addLead(row.userId, row.teamId);
  }

  for (const row of orgLeaderRows) {
    addMember(row.userId, row.teamId);
  }

  for (const row of orgMemberRows) {
    addMember(row.userId, row.teamId);
  }

  for (const userId of memberById.keys()) {
    const dirInfo = directoryMap.get(userId);
    if (dirInfo?.listed && dirInfo.depts.length > 0) {
      for (const deptName of dirInfo.depts) {
        const tid = teamByName.get(deptName);
        if (tid && !excludedPairSet.has(`${tid}:${userId}`)) addMember(userId, tid);
      }
    }
  }

  for (const row of manualRows) {
    addMember(row.userId, row.teamId);
  }

  if (currentUser && Array.isArray(dynamicTeamIds)) {
    for (const tid of dynamicTeamIds) {
      if (!excludedPairSet.has(`${tid}:${currentUser.id}`)) addMember(currentUser.id, tid);
    }
  }

  const sortTeamIds = ids => teams.filter(t => ids.has(t.id)).map(t => t.id);
  const sortUsers = ids => [...ids]
    .map(uid => memberById.get(uid))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const admin = isTaskAdmin(currentUser);
  const myLeadTeamIds = currentUser ? sortTeamIds(leadTeamsByUser.get(currentUser.id) || new Set()) : [];
  const myMemberTeamIds = currentUser ? sortTeamIds(memberTeamsByUser.get(currentUser.id) || new Set()) : [];
  const visibleTeamIds = admin ? teams.map(t => t.id) : myMemberTeamIds;
  const visibleTeamSet = new Set(visibleTeamIds);

  return {
    teams,
    teamById,
    teamByName,
    memberById,
    leadsByTeam,
    membersByTeam,
    manualPairSet,
    leaderOverrideTeamSet,
    leadTeamsByUser,
    memberTeamsByUser,
    sortTeamIds,
    sortUsers,
    admin,
    myLeadTeamIds,
    myLeadTeamSet: new Set(myLeadTeamIds),
    myMemberTeamIds,
    myMemberTeamSet: new Set(myMemberTeamIds),
    visibleTeamIds,
    visibleTeamSet,
  };
}

async function requireTaskContext(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录后再访问任务中心。');
  if (mutate && !auth.token) requireOrigin(req);
  let dynamicTeamIds = null;
  if (rosterEnabled && process.env.FEISHU_PROCUREMENT_GROUP_SOURCE?.trim() !== 'cli') {
    const membership = await procurementMembership(auth.user).catch(() => null);
    if (Array.isArray(membership?.teamIds) && membership.teamIds.length) {
      dynamicTeamIds = membership.teamIds;
    }
  }
  syncDirectoryTeams();
  const org = buildOrgSnapshot(auth.user, dynamicTeamIds, false);
  return { user: auth.user, org, dynamicTeamIds };
}

function logTaskEvent(taskId, actorId, event, detail = '', at = now()) {
  db.prepare('INSERT INTO task_events(task_id, actor_id, event, detail, created_at) VALUES(?, ?, ?, ?, ?)')
    .run(taskId, actorId, event, String(detail || '').slice(0, 1000), at);
}

function hydrateTasks(rows, user, org, includeEvents = false) {
  if (!rows.length) return [];
  const taskIds = rows.map(r => r.id);
  const placeholders = taskIds.map(() => '?').join(',');
  const assigneeRows = db.prepare(`
    SELECT ta.task_id AS taskId, ta.user_id AS userId, ta.completed_at AS completedAt, ta.assigned_at AS assignedAt,
      u.username, ${displayNameSql('u')} AS name
    FROM task_assignees ta
    JOIN users u ON u.id = ta.user_id
    WHERE ta.task_id IN (${placeholders})
    ORDER BY ta.assigned_at ASC, name COLLATE NOCASE ASC, ta.user_id ASC
  `).all(...taskIds);

  const assigneesByTask = new Map();
  for (const a of assigneeRows) {
    if (!assigneesByTask.has(a.taskId)) assigneesByTask.set(a.taskId, []);
    assigneesByTask.get(a.taskId).push({
      userId: a.userId,
      username: a.username,
      name: a.name,
      completed: Boolean(a.completedAt),
      completedAt: a.completedAt || null,
    });
  }

  const eventsByTask = new Map();
  if (includeEvents) {
    const eventRows = db.prepare(`
      SELECT e.id, e.task_id AS taskId, e.actor_id AS actorId, u.username AS actorUsername,
        ${displayNameSql('u')} AS actorName, e.event, e.detail, e.created_at AS createdAt
      FROM task_events e
      JOIN users u ON u.id = e.actor_id
      WHERE e.task_id IN (${placeholders})
      ORDER BY e.id ASC
    `).all(...taskIds);
    for (const ev of eventRows) {
      if (!eventsByTask.has(ev.taskId)) eventsByTask.set(ev.taskId, []);
      eventsByTask.get(ev.taskId).push({
        id: ev.id,
        actorId: ev.actorId,
        actorUsername: ev.actorUsername,
        actorName: ev.actorName,
        event: ev.event,
        detail: ev.detail,
        createdAt: ev.createdAt,
      });
    }
  }

  const { nowDueAt, today } = shanghaiTodayParts();

  return rows.map(row => {
    const assignees = assigneesByTask.get(row.id) || [];
    const myEntry = assignees.find(a => a.userId === user.id) || null;
    const isAssignee = Boolean(myEntry);
    const leadsThisTeam = org.myLeadTeamSet.has(row.teamId);
    const canManageTeam = org.admin || leadsThisTeam;
    const completedAssigneeCount = assignees.filter(a => a.completed).length;
    const priorityInfo = priorityMap.get(row.priority) || TASK_PRIORITIES[2];
    const teamLeaders = org.sortUsers(org.leadsByTeam.get(row.teamId) || new Set()).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
    }));
    const isOverdue = row.status === 'open' && row.dueAt < nowDueAt;
    const isDueToday = row.status === 'open' && row.dueDate === today;
    const effectiveStartDate = row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
      ? row.startDate
      : row.dueDate;
    const durationDays = Math.max(1, daysBetweenYmd(effectiveStartDate, row.dueDate) + 1);
    const sourceLabel = row.externalSource === 'feishu_project'
      ? '飞书立项同步'
      : row.externalSource === 'exam_grading'
        ? '在线考试阅卷'
        : row.externalSource === 'homework_grading'
          ? '作业批改任务'
          : (row.sourceKind === 'proposed' ? '提报审核' : '组长/管理员下达');
    const isManagedGrading = row.externalSource === 'exam_grading' || row.externalSource === 'homework_grading';

    return {
      id: row.number,
      number: row.number,
      teamId: row.teamId,
      teamName: row.teamName || org.teamById.get(row.teamId)?.name || row.teamId,
      teamLeaders,
      title: row.title,
      description: row.description,
      priority: row.priority,
      priorityLabel: priorityInfo.label,
      priorityRank: priorityInfo.rank,
      startDate: effectiveStartDate,
      dueDate: row.dueDate,
      dueTime: row.dueTime,
      dueAt: row.dueAt,
      durationDays,
      isOverdue,
      isDueToday,
      sourceKind: row.sourceKind,
      sourceLabel,
      externalSource: row.externalSource || '',
      externalId: row.externalId || '',
      externalUrl: row.externalUrl || '',
      status: row.status,
      statusLabel: TASK_STATUS_LABELS[row.status] || row.status,
      assignees,
      isMultiAssignee: assignees.length > 1,
      completedAssigneeCount,
      totalAssigneeCount: assignees.length,
      isAssignee,
      myCompleted: Boolean(myEntry?.completed),
      creatorId: row.creatorId,
      creatorUsername: row.creatorUsername,
      creatorName: row.creatorName,
      targetLeaderId: row.targetLeaderId || null,
      targetLeaderName: row.targetLeaderName || '',
      reviewedBy: row.reviewedBy || null,
      reviewedByName: row.reviewedByName || '',
      reviewedAt: row.reviewedAt || null,
      reviewNote: row.reviewNote || '',
      completedBy: row.completedBy || null,
      completedByName: row.completedByName || '',
      completedAt: row.completedAt || null,
      adminOverride: Boolean(row.adminOverride),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      canEdit: isManagedGrading ? false : canManageTeam,
      canReview: isManagedGrading ? false : (row.status === 'pending_review' && canManageTeam),
      canResubmit: isManagedGrading ? false : (row.status === 'rejected' && row.creatorId === user.id),
      canDelete: isManagedGrading ? false : (canManageTeam || ((row.status === 'pending_review' || row.status === 'rejected') && row.creatorId === user.id)),
      canCompleteWhole: isManagedGrading ? false : ((row.status === 'open' || row.status === 'completed') && (canManageTeam || (assignees.length === 1 && isAssignee))),
      canToggleMyPart: isManagedGrading ? false : ((row.status === 'open' || row.status === 'completed') && isAssignee),
      ...(includeEvents ? { events: eventsByTask.get(row.id) || [] } : {}),
    };
  });
}

const BASE_TASK_SELECT = `
  SELECT t.id, t.number, t.team_id AS teamId, tm.name AS teamName,
    t.title, t.description, t.priority,
    t.start_date AS startDate, t.due_date AS dueDate, t.due_time AS dueTime, t.due_at AS dueAt,
    t.source_kind AS sourceKind, t.status,
    t.external_source AS externalSource, t.external_id AS externalId, t.external_url AS externalUrl,
    t.creator_id AS creatorId, cu.username AS creatorUsername, ${displayNameSql('cu')} AS creatorName,
    t.target_leader_id AS targetLeaderId, ${displayNameSql('lu')} AS targetLeaderName,
    t.reviewed_by AS reviewedBy, ${displayNameSql('ru')} AS reviewedByName,
    t.reviewed_at AS reviewedAt, t.review_note AS reviewNote,
    t.completed_by AS completedBy, ${displayNameSql('du')} AS completedByName,
    t.completed_at AS completedAt,
    t.admin_override AS adminOverride,
    t.created_at AS createdAt, t.updated_at AS updatedAt
  FROM tasks t
  LEFT JOIN pc_teams tm ON tm.id = t.team_id
  JOIN users cu ON cu.id = t.creator_id
  LEFT JOIN users lu ON lu.id = t.target_leader_id
  LEFT JOIN users ru ON ru.id = t.reviewed_by
  LEFT JOIN users du ON du.id = t.completed_by
`;

function isDirectAssigneeOfTask(taskId, userId) {
  return Boolean(db.prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND user_id=? LIMIT 1').get(taskId, userId));
}

function getVisibleTaskRowByNumber(number, user, org) {
  if (!Number.isSafeInteger(number) || number < 1) fail(404, '找不到该任务。');
  const row = db.prepare(`${BASE_TASK_SELECT} WHERE t.number = ?`).get(number);
  if (!row) fail(404, '找不到该任务。');
  if (row.externalSource === 'exam_grading' || row.externalSource === 'homework_grading') {
    const allowedGradingViewer = org.admin
      || row.creatorId === user.id
      || isDirectAssigneeOfTask(row.id, user.id)
      || org.myLeadTeamSet.has(row.teamId);
    if (!allowedGradingViewer) {
      fail(403, row.externalSource === 'homework_grading'
        ? '作业批改任务仅对指派的批改人、派发人、本组组长与管理员可见。'
        : '阅卷任务仅对指派的阅卷人、派发人、本组组长与管理员可见。');
    }
    return row;
  }
  if (!org.admin && !org.visibleTeamSet.has(row.teamId) && !isDirectAssigneeOfTask(row.id, user.id)) {
    fail(403, '只能查看本组任务，跨组查看需要管理员权限。');
  }
  return row;
}

function getTaskDetail(user, org, number) {
  const row = getVisibleTaskRowByNumber(number, user, org);
  return hydrateTasks([row], user, org, true)[0];
}

function validateAssigneesForTeam(org, teamId, assigneeIds, allowAdminOverride) {
  const teamMemberIds = org.membersByTeam.get(teamId) || new Set();
  let usedOverride = false;
  for (const uid of assigneeIds) {
    if (!org.memberById.has(uid)) {
      const existsInUsers = db.prepare('SELECT 1 FROM users WHERE id=?').get(uid);
      if (!existsInUsers) fail(404, '所选任务执行人不存在。');
    }
    if (!teamMemberIds.has(uid)) {
      if (!allowAdminOverride) {
        fail(403, '只能选择本组组员或本组组长作为任务执行人，跨组指派需要管理员权限。');
      }
      usedOverride = true;
    }
  }
  return usedOverride;
}

function tryAutoApproveTaskInsideTx({
  taskId,
  taskNumber,
  teamId,
  title,
  dueDate,
  dueTime,
  creatorId,
  assigneeIds,
  targetLeaderId = null,
  adminOverride = false,
  org,
  at = now(),
  explicitApprover = null,
}) {
  const matched = explicitApprover || resolveTaskReviewAutoApprover({ teamId, targetLeaderId });
  if (!matched?.user?.id || !assigneeIds.length) return false;
  const approver = matched.user;
  const approverIsAdmin = isTaskAdmin(approver);
  const teamMemberIds = org.membersByTeam.get(teamId) || new Set();
  const teamLeads = org.leadsByTeam.get(teamId) || new Set();
  let usedOverride = Boolean(adminOverride);
  if (approverIsAdmin && !teamLeads.has(approver.id)) usedOverride = true;
  for (const uid of assigneeIds) {
    if (!org.memberById.has(uid) && !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) {
      return false;
    }
    if (!teamMemberIds.has(uid)) {
      if (!approverIsAdmin) return false;
      usedOverride = true;
    }
  }
  const autoNote = formatAutoApprovalNote(matched.note, '已按个人自动审批规则审核通过并下达任务');
  db.prepare(`
    UPDATE tasks
    SET status='open', reviewed_by=?, reviewed_at=?, review_note=?, admin_override=?, updated_at=?
    WHERE id=?
  `).run(approver.id, at, autoNote, usedOverride ? 1 : 0, at, taskId);
  logTaskEvent(taskId, approver.id, 'approved', autoNote, at);
  const teamName = org.teamById.get(teamId)?.name || '任务组';
  createNotification({
    recipients: assigneeIds,
    category: 'task',
    eventType: 'task_assigned',
    title: `你收到新任务 #${taskNumber}：${title}`,
    body: `${getUserDisplayName(approver)} 自动审核通过并下达了「${teamName}」任务 · DDL：${dueDate} ${dueTime} · ${autoNote}`,
    linkUrl: `/tasks/#task/${taskNumber}`,
    actor: approver,
    meta: { taskNumber, teamId },
    at,
  });
  if (!assigneeIds.includes(creatorId)) {
    createNotification({
      recipients: [creatorId],
      category: 'task',
      eventType: 'task_approved',
      title: `你提报的任务 #${taskNumber} 已自动审核通过：${title}`,
      body: `${getUserDisplayName(approver)} 的自动审批规则已批准并正式下达该任务 · ${autoNote}`,
      linkUrl: `/tasks/#task/${taskNumber}`,
      actor: approver,
      meta: { taskNumber, teamId },
      at,
    });
  }
  return true;
}

function createTask(user, dynamicTeamIds, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const mode = input.mode === 'assign' ? 'assign' : input.mode === 'propose' ? 'propose' : '';
  if (!mode) fail(400, '请指定操作类型：提任务（propose）或下任务（assign）。');

  const title = parseTextField(input.title, '任务事项标题', 160, true);
  const description = parseTextField(input.description ?? '', '任务详细说明', 6000, false);
  const priority = parsePriority(input.priority, 'medium');
  const { dueDate, dueTime, dueAt } = parseDueSchedule(input);
  const startDate = resolveTaskStartDate(input, dueDate, null);
  const assigneeIds = parseAssigneeIds(input.assigneeIds);
  const requestedTeamId = typeof input.teamId === 'string' ? input.teamId.trim() : '';

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    let teamId = requestedTeamId;
    if (!teamId) {
      if (mode === 'assign') {
        if (org.myLeadTeamIds.length === 1) teamId = org.myLeadTeamIds[0];
        else if (org.admin && org.teams.length === 1) teamId = org.teams[0].id;
        else fail(400, '请选择要下达任务的组别。');
      } else {
        if (org.myMemberTeamIds.length === 1) teamId = org.myMemberTeamIds[0];
        else if (org.admin && org.teams.length === 1) teamId = org.teams[0].id;
        else fail(400, org.myMemberTeamIds.length ? '请选择要提报任务的所属组别。' : '当前账号尚未归属任何组别，请联系管理员分配组别后再提任务。');
      }
    }
    if (!org.teamById.has(teamId)) fail(404, '所选组别不存在。');

    let adminOverride = false;
    if (mode === 'propose') {
      if (!org.myMemberTeamSet.has(teamId)) {
        if (!org.admin) {
          fail(403, org.myMemberTeamIds.length
            ? '组员只能给自己的组长提任务，跨组提任务需要管理员权限。'
            : '当前账号尚未归属任何组别，请联系管理员分配组别后再提任务。');
        }
        adminOverride = true;
      }
    } else {
      if (!org.myLeadTeamSet.has(teamId)) {
        if (!org.admin) {
          fail(403, org.myLeadTeamIds.length
            ? '组长只能给自己的组员下任务，跨组下任务需要管理员权限。'
            : '普通组员不能直接下任务，请使用「提任务」提交给自己的组长审核。');
        }
        adminOverride = true;
      }
    }

    const crossMemberOverride = validateAssigneesForTeam(org, teamId, assigneeIds, org.admin);
    if (crossMemberOverride) adminOverride = true;

    const teamLeadSet = org.leadsByTeam.get(teamId) || new Set();
    let targetLeaderId = null;
    if (mode === 'propose') {
      if (input.targetLeaderId !== undefined && input.targetLeaderId !== null && input.targetLeaderId !== '') {
        const lid = Number(input.targetLeaderId);
        if (!Number.isSafeInteger(lid) || !teamLeadSet.has(lid)) {
          fail(400, '所选审核人不是该组的组长。');
        }
        targetLeaderId = lid;
      } else if (teamLeadSet.size === 1) {
        targetLeaderId = [...teamLeadSet][0];
      }
    }

    const status = mode === 'propose' ? 'pending_review' : 'open';
    const sourceKind = mode === 'propose' ? 'proposed' : 'assigned';
    const nextNum = nextTaskNumber();
    const at = now();
    const res = db.prepare(`
      INSERT INTO tasks(
        number, team_id, title, description, priority,
        start_date, due_date, due_time, due_at, source_kind, status,
        creator_id, target_leader_id, admin_override, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextNum, teamId, title, description, priority,
      startDate, dueDate, dueTime, dueAt, sourceKind, status,
      user.id, targetLeaderId, adminOverride ? 1 : 0, at, at
    );
    const taskId = Number(res.lastInsertRowid);
    const insertAssignee = db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)');
    for (const uid of assigneeIds) {
      insertAssignee.run(taskId, uid, at);
    }
    logTaskEvent(
      taskId,
      user.id,
      mode === 'propose' ? 'proposed' : 'assigned',
      adminOverride ? '管理员越权创建' : '',
      at
    );
    const teamName = org.teamById.get(teamId)?.name || '任务组';
    const prioLabel = priorityMap.get(priority)?.label || priority;
    const taskLink = `/tasks/#task/${nextNum}`;
    if (mode === 'propose') {
      const autoApproved = tryAutoApproveTaskInsideTx({
        taskId,
        taskNumber: nextNum,
        teamId,
        title,
        dueDate,
        dueTime,
        creatorId: user.id,
        assigneeIds,
        targetLeaderId,
        adminOverride,
        org,
        at,
      });
      if (!autoApproved) {
        const reviewers = targetLeaderId ? [targetLeaderId] : [...teamLeadSet];
        createNotification({
          recipients: reviewers,
          category: 'task',
          eventType: 'task_proposed',
          title: `有新任务待你审核 #${nextNum}：${title}`,
          body: `${getUserDisplayName(user)} 向「${teamName}」提报了任务 · 优先级：${prioLabel} · DDL：${dueDate} ${dueTime}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: nextNum, teamId, teamName },
          at,
        });
      }
    } else {
      createNotification({
        recipients: assigneeIds,
        category: 'task',
        eventType: 'task_assigned',
        title: `你收到新任务 #${nextNum}：${title}`,
        body: `${getUserDisplayName(user)} 下发了「${teamName}」任务 · 优先级：${prioLabel} · DDL：${dueDate} ${dueTime}`,
        linkUrl: taskLink,
        actor: user,
        meta: { taskNumber: nextNum, teamId, teamName },
        at,
      });
    }
    return { task: getTaskDetail(user, org, nextNum) };
  });
}

function replaceTaskAssignees(taskId, nextAssigneeIds, preserveCompleted, at) {
  const existingRows = db.prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=?').all(taskId);
  const prevMap = new Map(existingRows.map(r => [r.userId, r.completedAt]));
  db.prepare('DELETE FROM task_assignees WHERE task_id=?').run(taskId);
  const insert = db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, ?, ?)');
  for (const uid of nextAssigneeIds) {
    const doneAt = preserveCompleted && prevMap.has(uid) ? (prevMap.get(uid) || null) : null;
    insert.run(taskId, uid, doneAt, at);
  }
}

function checkExpectedVersion(input, row) {
  if (
    typeof input.expectedUpdatedAt === 'string' &&
    input.expectedUpdatedAt &&
    input.expectedUpdatedAt !== row.updatedAt
  ) {
    fail(409, '该任务已被其他人更新，请刷新后再操作。');
  }
}

function parseStrictBoolean(value, label) {
  if (typeof value !== 'boolean') {
    fail(400, `${label}须为布尔值（true 或 false）。`);
  }
  return value;
}

function actOnTask(user, dynamicTeamIds, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || '').trim();

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    const row = getVisibleTaskRowByNumber(number, user, org);
    if (row.externalSource === 'exam_grading') {
      fail(409, '在线考试阅卷任务由在线考试中心自动同步状态，请前往在线阅卷工作台评分结单，或由组长在考试审批页撤回。');
    }
    if (row.externalSource === 'homework_grading') {
      fail(409, '作业批改任务由作业中心自动同步状态，请前往作业批改工作台评分结单，或由组长在作业批改页撤回。');
    }
    const leadsThisTeam = org.myLeadTeamSet.has(row.teamId);
    const canManageTeam = org.admin || leadsThisTeam;
    const at = now();

    if (action === 'edit') {
      if (!canManageTeam) {
        fail(403, '只有本组组长或管理员可以更改人员、任务内容、优先级和截止时间。');
      }
      checkExpectedVersion(input, row);

      let nextTeamId = row.teamId;
      let usedOverride = Boolean(row.adminOverride);
      if (input.teamId !== undefined && String(input.teamId).trim() !== row.teamId) {
        if (!org.admin) {
          fail(403, '只有管理员可以将任务调整到其他组别。');
        }
        nextTeamId = String(input.teamId).trim();
        if (!org.teamById.has(nextTeamId)) fail(404, '目标组别不存在。');
        usedOverride = true;
      }

      const nextTitle = input.title !== undefined
        ? parseTextField(input.title, '任务事项标题', 160, true)
        : row.title;
      const nextDesc = input.description !== undefined
        ? parseTextField(input.description, '任务详细说明', 6000, false)
        : row.description;
      const nextPriority = input.priority !== undefined
        ? parsePriority(input.priority, row.priority)
        : row.priority;

      const hasScheduleChange = input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasScheduleChange
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevStartDate = row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
        ? row.startDate
        : row.dueDate;
      const nextStartDate = resolveTaskStartDate(input, schedule.dueDate, prevStartDate);

      let nextAssigneeIds = null;
      if (input.assigneeIds !== undefined) {
        nextAssigneeIds = parseAssigneeIds(input.assigneeIds);
        const crossOverride = validateAssigneesForTeam(org, nextTeamId, nextAssigneeIds, org.admin);
        if (crossOverride) usedOverride = true;
      } else if (nextTeamId !== row.teamId) {
        const currentIds = db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
        const crossOverride = validateAssigneesForTeam(org, nextTeamId, currentIds, org.admin);
        if (crossOverride) usedOverride = true;
      }

      const changes = [];
      if (nextTeamId !== row.teamId) changes.push(`组别→${org.teamById.get(nextTeamId)?.name}`);
      if (nextTitle !== row.title || nextDesc !== row.description) changes.push('任务内容');
      if (nextPriority !== row.priority) changes.push(`优先级→${priorityMap.get(nextPriority)?.label}`);
      if (nextStartDate !== prevStartDate) changes.push(`开始日期→${nextStartDate}`);
      if (schedule.dueAt !== row.dueAt) changes.push(`DDL→${schedule.dueDate} ${schedule.dueTime}`);
      if (nextAssigneeIds) changes.push('执行人员');

      // 若调整了组别且原指定审核组长不属于新组，重算审核组长
      let nextTargetLeaderId = row.targetLeaderId;
      if (nextTeamId !== row.teamId) {
        const nextLeads = org.leadsByTeam.get(nextTeamId) || new Set();
        if (!nextTargetLeaderId || !nextLeads.has(nextTargetLeaderId)) {
          nextTargetLeaderId = nextLeads.size === 1 ? [...nextLeads][0] : null;
        }
      }

      db.prepare(`
        UPDATE tasks
        SET team_id=?, target_leader_id=?, title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?, admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTeamId, nextTargetLeaderId, nextTitle, nextDesc, nextPriority,
        nextStartDate, schedule.dueDate, schedule.dueTime, schedule.dueAt,
        usedOverride ? 1 : 0, at, row.id
      );

      const prevAssigneeIds = db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      if (changes.length) {
        logTaskEvent(row.id, user.id, 'edited', `更新了${changes.join('、')}`, at);
      }

      if (nextAssigneeIds) {
        replaceTaskAssignees(row.id, nextAssigneeIds, true, at);
        const hasPendingAssignee = Boolean(
          db.prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND completed_at IS NULL LIMIT 1').get(row.id)
        );
        const totalAssignees = db.prepare('SELECT COUNT(*) AS n FROM task_assignees WHERE task_id=?').get(row.id).n;
        if (row.status === 'open' && totalAssignees > 0 && !hasPendingAssignee) {
          db.prepare("UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?")
            .run(user.id, at, at, row.id);
          logTaskEvent(row.id, user.id, 'completed', '人员调整后当前执行人均已完成，任务归入已完成', at);
        } else if (row.status === 'completed' && hasPendingAssignee) {
          db.prepare("UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?")
            .run(at, row.id);
          logTaskEvent(row.id, user.id, 'reopened', '新增待完成执行人，任务移回未完成', at);
        }
      }

      const taskLink = `/tasks/#task/${number}`;
      const nextTeamName = org.teamById.get(nextTeamId)?.name || '任务组';
      const finalAssignees = nextAssigneeIds || prevAssigneeIds;
      const prevSet = new Set(prevAssigneeIds);
      const nextSet = new Set(finalAssignees);
      const addedAssignees = finalAssignees.filter(id => !prevSet.has(id));
      const removedAssignees = prevAssigneeIds.filter(id => !nextSet.has(id));
      const keptAssignees = finalAssignees.filter(id => prevSet.has(id));
      if (addedAssignees.length) {
        createNotification({
          recipients: addedAssignees,
          category: 'task',
          eventType: 'task_assigned',
          title: `你被分配到任务 #${number}：${nextTitle}`,
          body: `${getUserDisplayName(user)} 将你加入「${nextTeamName}」任务执行人 · DDL：${schedule.dueDate} ${schedule.dueTime}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: number, teamId: nextTeamId },
          at,
        });
      }
      if (removedAssignees.length) {
        createNotification({
          recipients: removedAssignees,
          category: 'task',
          eventType: 'task_unassigned',
          title: `你已从任务 #${number} 执行人中移出：${row.title}`,
          body: `${getUserDisplayName(user)} 将你移出了该任务执行人列表`,
          linkUrl: '/tasks/',
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      if (changes.length && keptAssignees.length) {
        createNotification({
          recipients: keptAssignees,
          category: 'task',
          eventType: 'task_updated',
          title: `任务 #${number} 有更新：${nextTitle}`,
          body: `${getUserDisplayName(user)} 更新了${changes.join('、')}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: number, teamId: nextTeamId },
          at,
        });
      }

      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'review') {
      if (!canManageTeam) {
        fail(403, '只有本组组长或管理员可以审核提报的任务。');
      }
      checkExpectedVersion(input, row);
      if (row.status !== 'pending_review') {
        fail(409, '该任务当前不在待审核状态。');
      }
      const decision = String(input.decision || '').trim();
      if (!['approve', 'reject'].includes(decision)) {
        fail(400, '请选择审核结果：通过（approve）或驳回（reject）。');
      }
      const reviewNote = parseTextField(input.note ?? input.reviewNote ?? '', '审核备注', 1000, false);

      if (decision === 'reject') {
        db.prepare(`
          UPDATE tasks
          SET status='rejected', reviewed_by=?, reviewed_at=?, review_note=?, updated_at=?
          WHERE id=?
        `).run(user.id, at, reviewNote, at, row.id);
        logTaskEvent(row.id, user.id, 'rejected', reviewNote || '审核未通过', at);
        createNotification({
          recipients: [row.creatorId],
          category: 'task',
          eventType: 'task_rejected',
          title: `你提报的任务 #${number} 被驳回：${row.title}`,
          body: `${getUserDisplayName(user)} 驳回了该任务${reviewNote ? ' · 原因：' + reviewNote : ''}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
        return { task: getTaskDetail(user, org, number) };
      }

      // approve: 即使原样通过也按当前名册复核全部执行人是否属于本组（组长不可批准跨组或已退组人员）
      const nextTitle = input.title !== undefined
        ? parseTextField(input.title, '任务事项标题', 160, true)
        : row.title;
      const nextDesc = input.description !== undefined
        ? parseTextField(input.description, '任务详细说明', 6000, false)
        : row.description;
      const nextPriority = input.priority !== undefined
        ? parsePriority(input.priority, row.priority)
        : row.priority;
      const hasSchedule = input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasSchedule
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevReviewStartDate = row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
        ? row.startDate
        : row.dueDate;
      const nextReviewStartDate = resolveTaskStartDate(input, schedule.dueDate, prevReviewStartDate);

      let usedOverride = Boolean(row.adminOverride);
      if (org.admin && !leadsThisTeam) usedOverride = true;

      const effectiveAssigneeIds = input.assigneeIds !== undefined
        ? parseAssigneeIds(input.assigneeIds)
        : db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      if (!effectiveAssigneeIds.length) fail(400, '请至少选择一位任务执行人。');
      const crossOverride = validateAssigneesForTeam(org, row.teamId, effectiveAssigneeIds, org.admin);
      if (crossOverride) usedOverride = true;
      if (input.assigneeIds !== undefined) {
        replaceTaskAssignees(row.id, effectiveAssigneeIds, false, at);
      }

      db.prepare(`
        UPDATE tasks
        SET title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?,
            status='open', reviewed_by=?, reviewed_at=?, review_note=?,
            admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTitle, nextDesc, nextPriority,
        nextReviewStartDate, schedule.dueDate, schedule.dueTime, schedule.dueAt,
        user.id, at, reviewNote,
        usedOverride ? 1 : 0, at, row.id
      );
      logTaskEvent(row.id, user.id, 'approved', reviewNote || '审核通过并下达任务', at);
      const approveTeamName = org.teamById.get(row.teamId)?.name || '任务组';
      createNotification({
        recipients: effectiveAssigneeIds,
        category: 'task',
        eventType: 'task_assigned',
        title: `你收到新任务 #${number}：${nextTitle}`,
        body: `${getUserDisplayName(user)} 审核通过并下达了「${approveTeamName}」任务 · DDL：${schedule.dueDate} ${schedule.dueTime}${reviewNote ? ' · 备注：' + reviewNote : ''}`,
        linkUrl: `/tasks/#task/${number}`,
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      if (!effectiveAssigneeIds.includes(row.creatorId)) {
        createNotification({
          recipients: [row.creatorId],
          category: 'task',
          eventType: 'task_approved',
          title: `你提报的任务 #${number} 已审核通过：${nextTitle}`,
          body: `${getUserDisplayName(user)} 已批准并正式下达该任务${reviewNote ? ' · 备注：' + reviewNote : ''}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'resubmit') {
      if (row.creatorId !== user.id && !canManageTeam) {
        fail(403, '只有原提报人、本组组长或管理员可以重新提交该任务。');
      }
      checkExpectedVersion(input, row);
      if (!org.admin && !org.myMemberTeamSet.has(row.teamId)) {
        fail(403, '你已不在该组别中，无法重新提交该组任务。');
      }
      if (row.status !== 'rejected') {
        fail(409, '只有已驳回的任务可以修改后重新提交审核。');
      }
      const nextTitle = input.title !== undefined
        ? parseTextField(input.title, '任务事项标题', 160, true)
        : row.title;
      const nextDesc = input.description !== undefined
        ? parseTextField(input.description, '任务详细说明', 6000, false)
        : row.description;
      const nextPriority = input.priority !== undefined
        ? parsePriority(input.priority, row.priority)
        : row.priority;
      const hasSchedule = input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasSchedule
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevResubmitStartDate = row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
        ? row.startDate
        : row.dueDate;
      const nextResubmitStartDate = resolveTaskStartDate(input, schedule.dueDate, prevResubmitStartDate);

      let usedOverride = Boolean(row.adminOverride);
      const effectiveAssigneeIds = input.assigneeIds !== undefined
        ? parseAssigneeIds(input.assigneeIds)
        : db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      const crossOverride = validateAssigneesForTeam(org, row.teamId, effectiveAssigneeIds, org.admin);
      if (crossOverride) usedOverride = true;
      if (input.assigneeIds !== undefined) {
        replaceTaskAssignees(row.id, effectiveAssigneeIds, false, at);
      }

      const teamLeads = org.leadsByTeam.get(row.teamId) || new Set();
      let nextTargetLeaderId = row.targetLeaderId && teamLeads.has(row.targetLeaderId) ? row.targetLeaderId : null;
      if (!nextTargetLeaderId && teamLeads.size === 1) nextTargetLeaderId = [...teamLeads][0];

      db.prepare(`
        UPDATE tasks
        SET title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?, target_leader_id=?,
            status='pending_review', reviewed_by=NULL, reviewed_at=NULL, review_note='',
            admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTitle, nextDesc, nextPriority,
        nextResubmitStartDate, schedule.dueDate, schedule.dueTime, schedule.dueAt, nextTargetLeaderId,
        usedOverride ? 1 : 0, at, row.id
      );
      logTaskEvent(row.id, user.id, 'resubmitted', '修改后重新提交组长审核', at);
      const autoApproved = tryAutoApproveTaskInsideTx({
        taskId: row.id,
        taskNumber: number,
        teamId: row.teamId,
        title: nextTitle,
        dueDate: schedule.dueDate,
        dueTime: schedule.dueTime,
        creatorId: row.creatorId,
        assigneeIds: effectiveAssigneeIds,
        targetLeaderId: nextTargetLeaderId,
        adminOverride: usedOverride,
        org,
        at,
      });
      if (!autoApproved) {
        createNotification({
          recipients: nextTargetLeaderId ? [nextTargetLeaderId] : [...teamLeads],
          category: 'task',
          eventType: 'task_resubmitted',
          title: `任务 #${number} 已修改并重新提交审核：${nextTitle}`,
          body: `${getUserDisplayName(user)} 重新提交了任务，请前往审核`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'complete') {
      checkExpectedVersion(input, row);
      if (row.status !== 'open' && row.status !== 'completed') {
        fail(409, '待审核或已驳回的任务无法标记完成状态。');
      }
      const assigneeRows = db.prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=?').all(row.id);
      const isAssignee = assigneeRows.some(a => a.userId === user.id);
      const isSingleAssignee = assigneeRows.length === 1 && isAssignee;
      if (!canManageTeam && !isSingleAssignee) {
        fail(403, isAssignee
          ? '多人任务请点击「完成我的部分」，或由组长/管理员整单标记完成。'
          : '只有任务执行人、本组组长或管理员可以更新任务完成状态。');
      }
      const done = parseStrictBoolean(input.done, '完成状态');
      if (done) {
        if (row.status === 'completed') {
          return { task: getTaskDetail(user, org, number) };
        }
        db.prepare("UPDATE task_assignees SET completed_at = COALESCE(completed_at, ?) WHERE task_id = ?").run(at, row.id);
        db.prepare("UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?")
          .run(user.id, at, at, row.id);
        logTaskEvent(row.id, user.id, 'completed', '标记任务为已完成', at);
      } else {
        if (row.status === 'open' && assigneeRows.every(a => !a.completedAt)) {
          return { task: getTaskDetail(user, org, number) };
        }
        db.prepare('UPDATE task_assignees SET completed_at = NULL WHERE task_id = ?').run(row.id);
        db.prepare("UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?")
          .run(at, row.id);
        logTaskEvent(row.id, user.id, 'reopened', '将任务移回未完成', at);
      }
      createNotification({
        recipients: [row.creatorId, ...(org.leadsByTeam.get(row.teamId) || []), ...assigneeRows.map(a => a.userId)],
        category: 'task',
        eventType: done ? 'task_completed' : 'task_reopened',
        title: done ? `任务 #${number} 已完成：${row.title}` : `任务 #${number} 已重新打开：${row.title}`,
        body: `${getUserDisplayName(user)} ${done ? '将任务标记为已完成' : '将任务移回未完成'}`,
        linkUrl: `/tasks/#task/${number}`,
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'toggle_my_done') {
      checkExpectedVersion(input, row);
      if (row.status !== 'open' && row.status !== 'completed') {
        fail(409, '待审核或已驳回的任务无法标记完成状态。');
      }
      const myAssignment = db.prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=? AND user_id=?')
        .get(row.id, user.id);
      if (!myAssignment) {
        fail(403, '你不在该任务的执行人员名单中。');
      }
      const done = parseStrictBoolean(input.done, '个人完成状态');
      if (Boolean(myAssignment.completedAt) === done) {
        return { task: getTaskDetail(user, org, number) };
      }
      db.prepare('UPDATE task_assignees SET completed_at=? WHERE task_id=? AND user_id=?')
        .run(done ? at : null, row.id, user.id);

      const remaining = db.prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND completed_at IS NULL LIMIT 1').get(row.id);
      const allTaskAssignees = db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      if (!remaining) {
        db.prepare("UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?")
          .run(user.id, at, at, row.id);
        logTaskEvent(row.id, user.id, 'completed', '全部执行人已完成，任务归入已完成', at);
        createNotification({
          recipients: [row.creatorId, ...(org.leadsByTeam.get(row.teamId) || []), ...allTaskAssignees],
          category: 'task',
          eventType: 'task_completed',
          title: `任务 #${number} 已全部完成：${row.title}`,
          body: `${getUserDisplayName(user)} 完成了最后一项负责部分，任务已归入已完成`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      } else {
        const wasCompleted = row.status === 'completed';
        db.prepare("UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?")
          .run(at, row.id);
        logTaskEvent(row.id, user.id, done ? 'member_done' : 'member_undone', done ? '完成了个人负责部分' : (wasCompleted ? '撤回个人完成状态，任务移回未完成' : '撤回个人完成状态'), at);
        createNotification({
          recipients: [row.creatorId, ...(org.leadsByTeam.get(row.teamId) || [])],
          category: 'task',
          eventType: done ? 'task_member_done' : 'task_member_undone',
          title: `任务 #${number} 进度更新：${row.title}`,
          body: `${getUserDisplayName(user)} ${done ? '完成了个人负责部分' : '撤回了个人完成状态'}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'delete') {
      checkExpectedVersion(input, row);
      const canSelfDeletePending = (row.status === 'pending_review' || row.status === 'rejected') && row.creatorId === user.id;
      if (!canManageTeam && !canSelfDeletePending) {
        fail(403, '只有本组组长、管理员或待审任务的提报人可以删除该任务。');
      }
      const deletedAssignees = db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      db.prepare('DELETE FROM tasks WHERE id=?').run(row.id);
      createNotification({
        recipients: [row.creatorId, ...deletedAssignees],
        category: 'task',
        eventType: 'task_deleted',
        title: `任务 #${number} 已被删除：${row.title}`,
        body: `${getUserDisplayName(user)} 删除了该任务`,
        linkUrl: '/tasks/',
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      return { deleted: true, number };
    }

    fail(400, '不支持的任务操作。');
  });
}

function listTasksPayload(user, org, params) {
  const dimension = params.get('dimension') === 'group' ? 'group' : 'personal';
  const bucket = ['incomplete', 'completed', 'pending'].includes(params.get('bucket'))
    ? params.get('bucket')
    : 'incomplete';
  const sort = ['due', 'priority', 'newest', 'updated'].includes(params.get('sort'))
    ? params.get('sort')
    : 'due';
  const priorityFilter = (params.get('priority') || '').trim();
  if (priorityFilter && !priorityMap.has(priorityFilter)) {
    fail(400, '无效的优先级筛选条件。');
  }
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();

  const rawTeamFilter = (params.get('teamId') || '').trim();
  if (rawTeamFilter && rawTeamFilter !== 'all') {
    if (!org.teamById.has(rawTeamFilter)) fail(404, '所选组别不存在。');
    if (!org.admin && !org.visibleTeamSet.has(rawTeamFilter)) {
      fail(403, '只能查看自己所属组的任务，跨组查看需要管理员权限。');
    }
  }

  const visibleTeams = org.visibleTeamIds.map(tid => {
    const team = org.teamById.get(tid);
    const leaders = org.sortUsers(org.leadsByTeam.get(tid) || new Set()).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
    }));
    const members = org.sortUsers(org.membersByTeam.get(tid) || new Set()).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      isLeader: (org.leadsByTeam.get(tid) || new Set()).has(u.id),
      isManualMember: org.manualPairSet.has(`${tid}:${u.id}`),
    }));
    return {
      id: team.id,
      name: team.name,
      isMember: org.myMemberTeamSet.has(team.id),
      isLeader: org.myLeadTeamSet.has(team.id),
      canManageMembers: Boolean(!user.personalOnly && (org.admin || canManageDuties(user) || leadsOrgTeam(user.id, team.id))),
      leaderOverridden: org.leaderOverrideTeamSet.has(team.id),
      leaders,
      members,
    };
  });

  // 收集当前可见范围内的成员列表（组员/组长仅可见本组成员；管理员可见全部成员）
  const visibleUsersMap = new Map();
  if (org.admin) {
    for (const m of org.memberById.values()) {
      const uTeams = org.sortTeamIds(org.memberTeamsByUser.get(m.id) || new Set())
        .map(tid => ({ id: tid, name: org.teamById.get(tid)?.name || tid }));
      const uLeadTeams = org.sortTeamIds(org.leadTeamsByUser.get(m.id) || new Set());
      visibleUsersMap.set(m.id, {
        id: m.id,
        username: m.username,
        name: m.name,
        teams: uTeams,
        leadTeamIds: uLeadTeams,
      });
    }
  } else {
    for (const tid of org.visibleTeamIds) {
      for (const u of org.sortUsers(org.membersByTeam.get(tid) || new Set())) {
        if (!visibleUsersMap.has(u.id)) {
          const uTeams = org.sortTeamIds(org.memberTeamsByUser.get(u.id) || new Set())
            .filter(id => org.visibleTeamSet.has(id))
            .map(id => ({ id, name: org.teamById.get(id)?.name || id }));
          const uLeadTeams = org.sortTeamIds(org.leadTeamsByUser.get(u.id) || new Set())
            .filter(id => org.visibleTeamSet.has(id));
          visibleUsersMap.set(u.id, {
            id: u.id,
            username: u.username,
            name: u.name,
            teams: uTeams,
            leadTeamIds: uLeadTeams,
          });
        }
      }
    }
  }
  const visibleUsers = [...visibleUsersMap.values()].sort(
    (a, b) => (a.id === user.id ? -1 : b.id === user.id ? 1 : 0) || a.name.localeCompare(b.name, 'zh-CN')
  );

  const rawUserFilter = (params.get('userId') || '').trim();
  let selectedUserId = null; // null represents 'all' in personal view
  if (dimension === 'personal') {
    if (!rawUserFilter || rawUserFilter === 'me') {
      selectedUserId = user.id;
    } else if (rawUserFilter === 'all') {
      selectedUserId = null;
    } else {
      const uid = Number(rawUserFilter);
      if (!Number.isSafeInteger(uid) || uid < 1) fail(400, '所选成员编号无效。');
      if (!org.admin && uid !== user.id && !visibleUsersMap.has(uid)) {
        fail(403, '只能查看本组成员的个人任务表，跨组查看需要管理员权限。');
      }
      selectedUserId = uid;
    }
  }

  let selectedTeamId = '';
  if (rawTeamFilter && rawTeamFilter !== 'all') {
    selectedTeamId = rawTeamFilter;
  } else if (dimension === 'group' && !rawTeamFilter && visibleTeams.length === 1) {
    selectedTeamId = visibleTeams[0].id;
  }

  // 查询当前账号可见范围内的全部任务（本组任务 + 管理员跨组直接指派给本人的任务）
  let rawRows = [];
  if (org.admin) {
    rawRows = db.prepare(`${BASE_TASK_SELECT} ORDER BY t.due_at ASC, t.number DESC`).all();
  } else if (org.visibleTeamIds.length > 0) {
    const teamPlaceholders = org.visibleTeamIds.map(() => '?').join(',');
    rawRows = db.prepare(`
      ${BASE_TASK_SELECT}
      WHERE t.team_id IN (${teamPlaceholders})
         OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)
      ORDER BY t.due_at ASC, t.number DESC
    `).all(...org.visibleTeamIds, user.id);
  } else {
    rawRows = db.prepare(`
      ${BASE_TASK_SELECT}
      WHERE EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)
      ORDER BY t.due_at ASC, t.number DESC
    `).all(user.id);
  }

  if (!org.admin) {
    rawRows = rawRows.filter((row) => {
      if (row.externalSource !== 'exam_grading' && row.externalSource !== 'homework_grading') return true;
      return row.creatorId === user.id
        || org.myLeadTeamSet.has(row.teamId)
        || isDirectAssigneeOfTask(row.id, user.id);
    });
  }

  const allVisibleTasks = hydrateTasks(rawRows, user, org, false);

  // 统计汇总（全局可见、我的个人、各组别、各成员）
  const teamStats = Object.fromEntries(visibleTeams.map(t => [t.id, {
    incomplete: 0,
    completed: 0,
    pendingReview: 0,
    rejected: 0,
    overdue: 0,
  }]));
  const memberStats = Object.fromEntries(visibleUsers.map(u => [u.id, {
    incomplete: 0,
    completed: 0,
    pendingReview: 0,
    overdue: 0,
  }]));

  const mySummary = {
    assignedIncomplete: 0,
    assignedCompleted: 0,
    assignedOverdue: 0,
    assignedDueToday: 0,
    toReviewCount: 0,
    myProposedPending: 0,
    myProposedRejected: 0,
  };

  for (const task of allVisibleTasks) {
    const ts = teamStats[task.teamId];
    if (ts) {
      if (task.status === 'open') {
        ts.incomplete++;
        if (task.isOverdue) ts.overdue++;
      } else if (task.status === 'completed') {
        ts.completed++;
      } else if (task.status === 'pending_review') {
        ts.pendingReview++;
      } else if (task.status === 'rejected') {
        ts.rejected++;
      }
    }
    if (task.canReview) mySummary.toReviewCount++;
    if (task.creatorId === user.id && task.status === 'pending_review') mySummary.myProposedPending++;
    if (task.creatorId === user.id && task.status === 'rejected') mySummary.myProposedRejected++;

    for (const a of task.assignees) {
      const ms = memberStats[a.userId];
      if (ms) {
        if (task.status === 'open') {
          ms.incomplete++;
          if (task.isOverdue) ms.overdue++;
        } else if (task.status === 'completed') {
          ms.completed++;
        } else if (task.status === 'pending_review') {
          ms.pendingReview++;
        }
      }
      if (a.userId === user.id) {
        if (task.status === 'open') {
          mySummary.assignedIncomplete++;
          if (task.isOverdue) mySummary.assignedOverdue++;
          if (task.isDueToday) mySummary.assignedDueToday++;
        } else if (task.status === 'completed') {
          mySummary.assignedCompleted++;
        }
      }
    }
  }

  // 按当前视角（个人 vs 组别）过滤范围：组别视角下非管理员严格只展示所属组任务
  let scopedTasks = allVisibleTasks.filter(task => {
    if (dimension === 'group' && !org.admin && !org.visibleTeamSet.has(task.teamId)) return false;
    if (selectedTeamId && task.teamId !== selectedTeamId) return false;
    if (dimension === 'personal' && selectedUserId !== null) {
      if (bucket === 'pending' && selectedUserId === user.id) {
        return task.assignees.some(a => a.userId === user.id) || task.creatorId === user.id || task.canReview;
      }
      return task.assignees.some(a => a.userId === selectedUserId);
    }
    if (dimension === 'personal' && selectedUserId === null && !org.admin && !org.visibleTeamSet.has(task.teamId)) {
      return false;
    }
    return true;
  });

  if (priorityFilter) {
    scopedTasks = scopedTasks.filter(task => task.priority === priorityFilter);
  }

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    scopedTasks = scopedTasks.filter(task => {
      const hay = [
        `#${task.number}`,
        task.title,
        task.description,
        task.teamName,
        task.priorityLabel,
        task.creatorName,
        task.creatorUsername,
        ...task.assignees.map(a => `${a.name} ${a.username}`),
      ].join(' ').toLowerCase();
      return terms.every(term => hay.includes(term));
    });
  }

  // 计算当前筛选维度下三大分开收录桶的数量
  const bucketCounts = {
    incomplete: 0,
    completed: 0,
    pending: 0,
    pendingReview: 0,
    rejected: 0,
    overdue: 0,
  };
  for (const task of scopedTasks) {
    if (task.status === 'open') {
      bucketCounts.incomplete++;
      if (task.isOverdue) bucketCounts.overdue++;
    } else if (task.status === 'completed') {
      bucketCounts.completed++;
    } else if (task.status === 'pending_review') {
      bucketCounts.pending++;
      bucketCounts.pendingReview++;
    } else if (task.status === 'rejected') {
      bucketCounts.pending++;
      bucketCounts.rejected++;
    }
  }

  // 严格按「未完成」「已完成」「待审核」分开收录输出
  let tasks = scopedTasks.filter(task => {
    if (bucket === 'incomplete') return task.status === 'open';
    if (bucket === 'completed') return task.status === 'completed';
    return task.status === 'pending_review' || task.status === 'rejected';
  });

  tasks.sort((a, b) => {
    if (bucket === 'pending' && a.status !== b.status) {
      return a.status === 'pending_review' ? -1 : 1;
    }
    if (sort === 'priority') {
      return a.priorityRank - b.priorityRank || a.dueAt.localeCompare(b.dueAt) || b.number - a.number;
    }
    if (sort === 'newest') {
      return b.createdAt.localeCompare(a.createdAt) || b.number - a.number;
    }
    if (sort === 'updated') {
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
    }
    // sort === 'due'
    return a.dueAt.localeCompare(b.dueAt) || a.priorityRank - b.priorityRank || b.number - a.number;
  });

  const { today, currentMonth } = shanghaiTodayParts();

  return {
    today,
    currentMonth,
    priorities: TASK_PRIORITIES,
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      role: user.role,
      personalOnly: Boolean(user.personalOnly),
      isAdmin: org.admin,
      canManageRoster: Boolean(!user.personalOnly && (org.admin || canManageDuties(user) || visibleTeams.some(t => leadsOrgTeam(user.id, t.id)))),
      leadTeamIds: org.myLeadTeamIds,
      memberTeamIds: org.myMemberTeamIds,
      canPropose: org.admin || org.myMemberTeamIds.length > 0,
      canAssign: org.admin || org.myLeadTeamIds.length > 0,
    },
    teams: visibleTeams.map(t => ({
      ...t,
      stats: teamStats[t.id] || { incomplete: 0, completed: 0, pendingReview: 0, rejected: 0, overdue: 0 },
    })),
    members: visibleUsers.map(u => ({
      ...u,
      stats: memberStats[u.id] || { incomplete: 0, completed: 0, pendingReview: 0, overdue: 0 },
    })),
    allUsers: (!user.personalOnly && (org.admin || canManageDuties(user) || visibleTeams.some(t => leadsOrgTeam(user.id, t.id))))
      ? [...org.memberById.values()]
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username))
          .map(u => ({
            id: u.id,
            username: u.username,
            name: u.name,
            departments: u.departments,
            teamIds: org.sortTeamIds(org.memberTeamsByUser.get(u.id) || new Set()),
            leadTeamIds: org.sortTeamIds(org.leadTeamsByUser.get(u.id) || new Set()),
          }))
      : [],
    mySummary,
    bucketCounts,
    dimension,
    bucket,
    selectedTeamId: selectedTeamId || 'all',
    selectedUserId: dimension === 'personal' ? (selectedUserId === null ? 'all' : selectedUserId) : null,
    feishuProjectSync: getFeishuSyncSummary(org),
    tasks,
  };
}

function isSafeFeishuWebUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com');
  } catch {
    return false;
  }
}

export function parseFeishuProjectSourceUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) fail(400, '请填写飞书立项链接（支持多维表格、知识库页面、电子表格或飞书文档链接）。');
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    fail(400, '飞书立项链接格式无效，请粘贴完整的 https://*.feishu.cn/... 链接。');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    !(host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com'))
  ) {
    fail(400, '仅支持飞书官方域名（*.feishu.cn 或 *.larksuite.com）的立项链接。');
  }
  const m = /^\/(base|wiki|docx|docs|sheets)\/([A-Za-z0-9_-]{6,128})(?:\/|$)/.exec(parsed.pathname);
  if (!m) {
    fail(400, '未能从链接中识别飞书文档或多维表格标识（支持 /base/、/wiki/、/docx/、/sheets/ 链接）。');
  }
  const rawKind = m[1] === 'docs' ? 'docx' : m[1];
  const token = m[2];
  const rawTable = (parsed.searchParams.get('table') || '').trim();
  const tableId = /^tbl[A-Za-z0-9_-]{3,64}$/.test(rawTable) ? rawTable : '';
  const rawView = (parsed.searchParams.get('view') || '').trim();
  const viewId = /^vew[A-Za-z0-9_-]{3,64}$/.test(rawView) ? rawView : '';
  const rawSheet = (parsed.searchParams.get('sheet') || '').trim();
  const sheetId = /^[A-Za-z0-9_-]{1,64}$/.test(rawSheet) ? rawSheet : '';
  let querySuffix = '';
  if (tableId) {
    querySuffix = `?table=${encodeURIComponent(tableId)}${viewId ? `&view=${encodeURIComponent(viewId)}` : ''}`;
  } else if (sheetId) {
    querySuffix = `?sheet=${encodeURIComponent(sheetId)}`;
  } else if (viewId) {
    querySuffix = `?view=${encodeURIComponent(viewId)}`;
  }
  const cleanUrl = `${parsed.origin}/${m[1]}/${token}${querySuffix}`;
  return { kind: rawKind, token, tableId, viewId, sheetId, cleanUrl };
}

function getFeishuSyncSummary(org) {
  const envUrl = process.env.FEISHU_PROJECT_SOURCE_URL?.trim() || '';
  const row = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
  const syncedCount = org.admin
    ? db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE external_source = 'feishu_project'").get().n
    : (org.visibleTeamIds.length
      ? db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE external_source = 'feishu_project' AND team_id IN (${org.visibleTeamIds.map(() => '?').join(',')})`).get(...org.visibleTeamIds).n
      : 0);
  const sourceUrl = row?.source_url || envUrl || '';
  return {
    appConfigured: Boolean(feishuConfigured || feishuLoginConfigured),
    configured: Boolean(sourceUrl),
    sourceUrl: (org.admin || org.myLeadTeamIds.length > 0) ? sourceUrl : '',
    sourceKind: row?.source_kind || '',
    tableId: row?.table_id || '',
    defaultTeamId: row?.default_team_id || '',
    lastSyncedAt: row?.last_synced_at || null,
    lastSyncSummary: row?.last_sync_summary || '',
    syncedCount,
  };
}

function saveFeishuSyncConfig(user, org, input) {
  if (!org.admin) {
    fail(403, '只有管理员可以修改全局飞书立项源配置。');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const rawUrl = String(input.sourceUrl ?? '').trim();
  const defaultTeamId = String(input.defaultTeamId ?? '').trim();
  if (defaultTeamId && !org.teamById.has(defaultTeamId)) {
    fail(404, '默认归属组别不存在。');
  }

  let parsed = { kind: '', token: '', tableId: '', sheetId: '', cleanUrl: '' };
  if (rawUrl) {
    parsed = parseFeishuProjectSourceUrl(rawUrl);
  }
  const explicitTableId = String(input.tableId ?? '').trim();
  if (explicitTableId && !/^[A-Za-z0-9_-]{1,64}$/.test(explicitTableId)) {
    fail(400, '数据表或工作表 ID 格式无效。');
  }
  const finalTableId = explicitTableId || parsed.tableId || parsed.sheetId || '';
  const at = now();
  db.prepare(`
    INSERT INTO task_feishu_sync_settings(
      id, source_url, source_kind, base_token, table_id, doc_token, default_team_id, updated_by, updated_at
    ) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_url = excluded.source_url,
      source_kind = excluded.source_kind,
      base_token = excluded.base_token,
      table_id = excluded.table_id,
      doc_token = excluded.doc_token,
      default_team_id = excluded.default_team_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(
    parsed.cleanUrl,
    parsed.kind,
    parsed.kind === 'base' ? parsed.token : '',
    finalTableId,
    parsed.kind && parsed.kind !== 'base' ? parsed.token : '',
    defaultTeamId,
    user.id,
    at
  );
  return { ok: true, feishuProjectSync: getFeishuSyncSummary(org) };
}

async function feishuProjectOpenApi(path, method = 'GET', data = undefined) {
  if (!feishuConfigured && !feishuLoginConfigured) {
    fail(503, '服务端尚未配置飞书应用凭据（FEISHU_APP_ID / FEISHU_APP_SECRET）。');
  }
  const candidates = [];
  if (feishuConfigured) candidates.push(false);
  if (dedicatedFeishuLogin && feishuLoginConfigured) candidates.push(true);
  if (!candidates.length && feishuLoginConfigured) candidates.push(true);

  let lastCode = null;
  let lastMsg = '';
  for (const useWebsite of candidates) {
    const token = await feishuTenantToken(useWebsite);
    const response = await fetch('https://open.feishu.cn/open-apis/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    if (response.ok && payload?.code === 0) {
      return payload.data;
    }
    lastCode = payload?.code ?? response.status;
    lastMsg = payload?.msg || '';
  }

  if (lastCode === 99991672) {
    fail(502, `飞书应用尚未开通读取该立项文档所需的开放平台权限（错误码 ${lastCode}）。你可在飞书开放平台开通对应权限，或在弹窗中直接粘贴飞书立项表格内容完成同步。`);
  }
  if ([91403, 1254302, 131006, 1770032, 1061004].includes(Number(lastCode))) {
    fail(502, `gitpolar 飞书应用暂无该立项文档的阅读权限（错误码 ${lastCode}）。请在飞书文档右上角「分享 / 协作 → 添加文档应用」中添加 gitpolar 应用，或在弹窗中直接粘贴立项表格内容同步。`);
  }
  fail(502, `飞书立项接口请求失败（错误码 ${lastCode}${lastMsg ? `：${lastMsg}` : ''}）。请检查链接有效性与应用文档权限。`);
}

function feishuCellText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map(item => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          return item.text || item.name || item.en_name || item.title || item.link || '';
        }
        return item == null ? '' : String(item);
      })
      .filter(Boolean)
      .join(value.some(v => v && typeof v === 'object' && ('id' in v || 'name' in v) && !('text' in v)) ? '、' : '')
      .trim();
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.value)) return feishuCellText(value.value);
    return String(value.text || value.name || value.link || '').trim();
  }
  return String(value).trim();
}

function parseFlexibleDateYmd(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e11 ? value : value * 1000;
    const d = shanghaiTodayParts(new Date(ms)).today;
    return isValidCalendarDate(d) ? d : '';
  }
  if (Array.isArray(value) && value.length) {
    return parseFlexibleDateYmd(value[0]);
  }
  if (typeof value === 'object') {
    if (value.value !== undefined) return parseFlexibleDateYmd(value.value);
    if (value.text !== undefined) return parseFlexibleDateYmd(value.text);
  }
  const s = String(value).trim();
  if (!s) return '';
  if (/^\d{10,13}$/.test(s)) {
    return parseFlexibleDateYmd(Number(s));
  }
  const full = /(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})/.exec(s);
  if (full) {
    const ymd = `${full[1]}-${String(Number(full[2])).padStart(2, '0')}-${String(Number(full[3])).padStart(2, '0')}`;
    return isValidCalendarDate(ymd) ? ymd : '';
  }
  return '';
}

function clampAddDaysYmd(baseYmd, deltaDays) {
  const res = addDaysYmd(baseYmd, deltaDays);
  if (res > '2100-12-31') return '2100-12-31';
  if (res < '2000-01-01') return '2000-01-01';
  return res;
}

function mapPriorityKeyword(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return 'medium';
  // 先匹配“不紧急/非紧急”等否定词，防止子串“紧急”误判为 urgent
  if (/不紧急|非紧急|不急|p3|c级|低|延后|次要|low/.test(text)) return 'low';
  if (/p0|s级|紧急|特急|urgent|critical|最高/.test(text)) return 'urgent';
  if (/p1|a级|高|重点|核心|high|重要/.test(text)) return 'high';
  if (/一般|普通|常规|p2|b级|中|medium|normal/.test(text)) return 'medium';
  return 'medium';
}

function mapStatusKeyword(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return 'open';
  if (/作废|已取消|取消|废弃|归档删除|cancelled|canceled/.test(text)) return 'skip';
  if (/驳回|未通过|不通过|打回|已拒绝|rejected/.test(text)) return 'rejected';
  if (/待审|待审批|审批中|审核中|立项申请|待立项|pending[\s_-]*review/.test(text)) return 'pending_review';
  // 先匹配所有“未/待/进行中”否定与未完结状态，防止被子串“完成/结项”误判为已完成
  if (/未完成|未结项|待结项|待完成|未验收|待验收|进行中|研发中|推进中|执行中|开发中|测试中|联调中|已立项|立项通过|未开始|待开始|in[\s_-]*progress|open|todo|doing/.test(text)) {
    return 'open';
  }
  if (/^(?:已结项|已完成|结项完成|已上线|已交付|已验收|完成|结项|done|completed|100%)$|已结项|已完成|已验收|已交付/.test(text)) {
    return 'completed';
  }
  return 'open';
}

function extractBitableAssignees(cellValue) {
  const tokens = [];
  const walk = val => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) walk(item);
      return;
    }
    if (typeof val === 'object') {
      if (Array.isArray(val.users)) {
        walk(val.users);
        return;
      }
      if (Array.isArray(val.value)) {
        walk(val.value);
        return;
      }
      const id = typeof val.id === 'string' ? val.id.trim() : '';
      const name = typeof val.name === 'string' ? val.name.trim() : (typeof val.text === 'string' ? val.text.trim() : '');
      if (id || name) tokens.push({ id, name });
      return;
    }
    if (typeof val === 'string') {
      for (const part of val.split(/[,，、;；/\s]+/).map(s => s.trim()).filter(Boolean)) {
        tokens.push({ id: '', name: part });
      }
    }
  };
  walk(cellValue);
  return tokens;
}

function detectFieldMapping(fieldNames, primaryFieldName = '') {
  const pick = patterns => {
    for (const pat of patterns) {
      const hit = fieldNames.find(name => pat.test(name));
      if (hit) return hit;
    }
    return '';
  };
  const idField = pick([
    /^(?:立项编号|项目编号|课题编号|任务编号|立项id|项目id|编号|序号)$/i,
    /立项编号|项目编号|课题编号|唯一编号/,
  ]);
  const titleField = pick([
    /^(?:立项名称|项目名称|课题名称|任务名称|立项标题|任务描述|工作内容|分工内容|事项描述|任务内容|研发项目|项目|标题|事项|名称)$/,
    /立项名称|项目名称|课题名称|任务名称|立项题目|项目标题|任务描述|事项描述|分工内容|工作内容/,
  ])
    || (primaryFieldName && fieldNames.includes(primaryFieldName) ? primaryFieldName : '')
    || pick([/名称|标题|事项|课题|项目/])
    || fieldNames.find(n => n !== idField)
    || fieldNames[0]
    || '';

  const teamField = pick([
    /^(?:所属组别|负责组别|组别|车组|部门|所属部门|负责组|小组)$/,
    /组别|车组|部门|负责组/,
  ]);
  const ownerField = pick([
    /^(?:项目负责人|立项负责人|负责人|立项人|主负责人|执行人)$/,
    /负责人|立项人|牵头人|组长/,
  ]);
  const membersField = pick([
    /^(?:项目成员|参与成员|参与人|协助人|成员|组员|执行人员)$/,
    /成员|参与人|执行人|协作人/,
  ]);
  const startField = pick([
    /^(?:立项日期|立项时间|开始日期|开始时间|启动时间|起始日期|计划开始)$/,
    /立项日期|立项时间|开始|启动|起始/,
  ]);
  const dueField = pick([
    /^(?:结项日期|结项时间|截止日期|截止时间|计划完成时间|预计完成时间|验收日期|验收时间|结束日期|ddl)$/i,
    /结项|截止|完成时间|结束|验收|ddl/i,
  ]);
  const priorityField = pick([/优先级|重要程度|紧急程度|等级|级别/]);
  const statusField = pick([/^(?:立项状态|项目状态|当前状态|状态|进度|阶段)$/, /状态|进度|阶段/]);
  const urlField = pick([/链接|文档|详情链接|立项书|方案链接|url/i]);
  const reservedFields = new Set([
    idField, titleField, teamField, ownerField, membersField,
    startField, dueField, priorityField, statusField, urlField,
  ].filter(Boolean));
  const descRank = name => {
    if (/状态备注/.test(name)) return 0;
    if (/完成度|评估/.test(name)) return 1;
    if (/风险/.test(name)) return 2;
    if (/简介|说明|背景|目标|内容|详情|方案|描述/.test(name)) return 3;
    if (/验收标准|交付物/.test(name)) return 4;
    if (/备注/.test(name)) return 5;
    if (/文本/.test(name)) return 6;
    return 7;
  };
  const descFields = fieldNames
    .filter(name =>
      !reservedFields.has(name) &&
      /简介|说明|背景|目标|内容|详情|验收标准|交付物|备注|状态备注|描述|方案|风险|完成度|评估|文本/.test(name)
    )
    .sort((a, b) => descRank(a) - descRank(b) || a.localeCompare(b, 'zh-CN'));

  return {
    idField,
    titleField,
    teamField,
    ownerField,
    membersField,
    startField,
    dueField,
    priorityField,
    statusField,
    descFields,
    urlField,
  };
}

function normalizeRecordsWithHeader(records, fieldNames, idPrefix, sourceUrl, primaryFieldName = '') {
  const map = detectFieldMapping(fieldNames, primaryFieldName);
  if (!map.titleField) return [];
  const items = [];
  const seenExternalIds = new Set();
  const sourceScope = sourceUrl
    ? createHash('sha256').update(sourceUrl).digest('hex').slice(0, 10)
    : 'local';

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const fields = (rec.fields && typeof rec.fields === 'object') ? rec.fields : rec;
    const title = feishuCellText(fields[map.titleField]).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!title) continue;

    const rawStatusCell = map.statusField ? feishuCellText(fields[map.statusField]) : '';
    const hasStatus = Boolean(rawStatusCell);
    const status = hasStatus ? mapStatusKeyword(rawStatusCell) : 'open';
    if (status === 'skip') continue;

    const descParts = [];
    for (const df of map.descFields) {
      const val = feishuCellText(fields[df]);
      if (val) {
        const label = /^文本(?:\s*\d+)?$/.test(df) ? '补充说明' : df;
        descParts.push(`【${label}】${val}`);
      }
    }
    let itemUrl = sourceUrl || '';
    if (map.urlField) {
      const rawFieldVal = fields[map.urlField];
      const extractedLink = (rawFieldVal && typeof rawFieldVal === 'object' && !Array.isArray(rawFieldVal) && rawFieldVal.link)
        ? String(rawFieldVal.link).trim()
        : feishuCellText(rawFieldVal);
      if (isSafeFeishuWebUrl(extractedLink)) itemUrl = extractedLink;
    }

    const assignees = [
      ...(map.ownerField ? extractBitableAssignees(fields[map.ownerField]) : []),
      ...(map.membersField && map.membersField !== map.ownerField ? extractBitableAssignees(fields[map.membersField]) : []),
    ];

    const rawStartVal = map.startField ? fields[map.startField] : '';
    const rawDueVal = map.dueField ? fields[map.dueField] : '';
    const rawStartText = feishuCellText(rawStartVal);
    const rawDueText = feishuCellText(rawDueVal);
    const startDate = rawStartText ? parseFlexibleDateYmd(rawStartVal) : '';
    const dueDate = rawDueText ? parseFlexibleDateYmd(rawDueVal) : '';
    if (rawStartText && !startDate) {
      fail(400, `立项「${title}」的开始日期格式无效（${rawStartText}）。`);
    }
    if (rawDueText && !dueDate) {
      fail(400, `立项「${title}」的截止日期格式无效（${rawDueText}）。`);
    }
    if (startDate && dueDate && startDate > dueDate) {
      fail(400, `立项「${title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
    }

    const priority = map.priorityField ? mapPriorityKeyword(feishuCellText(fields[map.priorityField])) : 'medium';
    const teamText = map.teamField ? feishuCellText(fields[map.teamField]) : '';
    const explicitRowCode = map.idField ? feishuCellText(fields[map.idField]) : '';

    const recId = rec.record_id
      ? `${idPrefix}:${rec.record_id}`
      : `${idPrefix}:${sourceScope}:${createHash('sha256').update(explicitRowCode ? `code:${explicitRowCode}` : `${teamText.toLowerCase()}|${title.toLowerCase()}`).digest('hex').slice(0, 20)}`;

    if (seenExternalIds.has(recId)) {
      fail(400, `立项表中存在重复的立项记录「${title}」，请补充立项编号或调整重名项后再同步。`);
    }
    seenExternalIds.add(recId);

    items.push({
      externalId: recId,
      externalUrl: isSafeFeishuWebUrl(itemUrl) ? itemUrl : '',
      title,
      description: descParts.join('\n\n').slice(0, 6000),
      teamText,
      assignees,
      startDate,
      dueDate,
      priority,
      status,
      hasStatus,
    });
  }
  return items;
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      inQuotes = true;
      cell = '';
      continue;
    }
    if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  row.push(cell.trim());
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

export function parsePastedFeishuTable(rawText, sourceUrl = '') {
  const text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return [];
  const firstPhysicalLine = text.split('\n')[0] || '';

  let rows;
  if (firstPhysicalLine.includes('\t')) {
    rows = parseDelimitedRows(text, '\t');
  } else if (firstPhysicalLine.includes('|')) {
    rows = text
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(line => line.replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()))
      .filter(cells => !cells.every(c => /^:?-{2,}:?$/.test(c)));
  } else if (firstPhysicalLine.includes(',')) {
    rows = parseDelimitedRows(text, ',');
  } else {
    fail(400, '粘贴的立项表格需包含制表符（Tab）、竖线（|）或逗号分隔的表头列与数据行。');
  }

  if (rows.length < 2) {
    fail(400, '粘贴的立项表格至少需要包含表头行和 1 行数据。');
  }
  const headers = rows[0].map((h, idx) => h || `列${idx + 1}`);
  const recordObjs = rows.slice(1).map(cells => ({
    fields: Object.fromEntries(headers.map((h, idx) => [h, cells[idx] ?? ''])),
  }));
  return normalizeRecordsWithHeader(recordObjs, headers, 'paste', sourceUrl);
}

async function fetchRemoteFeishuProjects(parsedSource, overrideTableId = '') {
  let kind = parsedSource.kind;
  let objToken = parsedSource.token;
  let tableId = overrideTableId || parsedSource.tableId || parsedSource.sheetId || '';

  if (kind === 'wiki') {
    const nodeData = await feishuProjectOpenApi(`wiki/v2/spaces/get_node?token=${encodeURIComponent(objToken)}`);
    const node = nodeData?.node;
    if (!node?.obj_token) fail(502, '飞书知识库未返回立项页面节点信息。');
    objToken = node.obj_token;
    if (node.obj_type === 'bitable') kind = 'base';
    else if (node.obj_type === 'docx' || node.obj_type === 'doc') kind = 'docx';
    else if (node.obj_type === 'sheet') kind = 'sheets';
    else fail(400, `暂不支持该飞书知识库节点类型（${node.obj_type}），请提供多维表格或飞书文档链接。`);
  }

  if (kind === 'base') {
    if (!tableId) {
      const tablesData = await feishuProjectOpenApi(`bitable/v1/apps/${encodeURIComponent(objToken)}/tables?page_size=50`);
      const tableList = Array.isArray(tablesData?.items) ? tablesData.items : [];
      if (!tableList.length) fail(404, '该飞书多维表格中没有任何数据表。');
      const preferred = tableList.find(t => /立项|项目|课题|研发|任务|分工/.test(t.name || '')) || tableList[0];
      tableId = preferred.table_id;
    }

    const fieldNames = [];
    let primaryFieldName = '';
    const seenFieldNames = new Set();
    const seenFieldTokens = new Set();
    let fieldPageToken = '';
    do {
      const fqs = new URLSearchParams({ page_size: '100' });
      if (fieldPageToken) fqs.set('page_token', fieldPageToken);
      const fieldsData = await feishuProjectOpenApi(
        `bitable/v1/apps/${encodeURIComponent(objToken)}/tables/${encodeURIComponent(tableId)}/fields?${fqs}`
      );
      for (const f of (fieldsData?.items || [])) {
        if (f?.is_primary && f?.field_name && !primaryFieldName) {
          primaryFieldName = f.field_name;
        }
        if (f?.field_name && !seenFieldNames.has(f.field_name)) {
          seenFieldNames.add(f.field_name);
          fieldNames.push(f.field_name);
        }
      }
      fieldPageToken = fieldsData?.has_more ? (fieldsData.page_token || '') : '';
      if (fieldPageToken && seenFieldTokens.has(fieldPageToken)) break;
      if (fieldPageToken) seenFieldTokens.add(fieldPageToken);
    } while (fieldPageToken);

    const records = [];
    const seenTokens = new Set();
    let pageToken = '';
    do {
      const qs = new URLSearchParams({ page_size: '500', user_id_type: 'union_id' });
      if (pageToken) qs.set('page_token', pageToken);
      const page = await feishuProjectOpenApi(
        `bitable/v1/apps/${encodeURIComponent(objToken)}/tables/${encodeURIComponent(tableId)}/records/search?${qs}`,
        'POST',
        {}
      );
      if (Array.isArray(page?.items)) records.push(...page.items);
      pageToken = page?.has_more ? (page.page_token || '') : '';
      if (pageToken && seenTokens.has(pageToken)) break;
      if (pageToken) seenTokens.add(pageToken);
    } while (pageToken);

    for (const r of records) {
      for (const k of Object.keys(r.fields || {})) {
        if (!seenFieldNames.has(k)) {
          seenFieldNames.add(k);
          fieldNames.push(k);
        }
      }
    }
    return {
      resolvedTableId: tableId,
      items: normalizeRecordsWithHeader(records, fieldNames, `bitable:${objToken}:${tableId}`, parsedSource.cleanUrl, primaryFieldName),
    };
  }

  if (kind === 'docx') {
    const rawData = await feishuProjectOpenApi(`docx/v1/documents/${encodeURIComponent(objToken)}/raw_content`);
    const content = String(rawData?.content || '').trim();
    if (!content) return { resolvedTableId: '', items: [] };
    const tableLines = content.split('\n').filter(l => l.includes('|') || l.includes('\t'));
    if (tableLines.length >= 2) {
      const headersAndRows = parsePastedFeishuTable(tableLines.join('\n'), parsedSource.cleanUrl);
      return {
        resolvedTableId: '',
        items: headersAndRows.map(it => ({
          ...it,
          externalId: it.externalId.replace(/^paste:/, `docx:${objToken}:`),
        })),
      };
    }
    const bulletItems = [];
    const seenBulletIds = new Set();
    for (const line of content.split('\n')) {
      const cleaned = line.replace(/^[\s*\-•\d.、()（）]+/, '').trim();
      if (cleaned.length >= 3 && cleaned.length <= 140 && !/^#/.test(line.trim())) {
        const extId = `docx:${objToken}:${createHash('sha256').update(cleaned.toLowerCase()).digest('hex').slice(0, 16)}`;
        if (seenBulletIds.has(extId)) continue;
        seenBulletIds.add(extId);
        bulletItems.push({
          externalId: extId,
          externalUrl: parsedSource.cleanUrl,
          title: cleaned,
          description: '同步自飞书立项文档',
          teamText: '',
          assignees: [],
          startDate: '',
          dueDate: '',
          priority: 'medium',
          status: 'open',
          hasStatus: false,
        });
      }
    }
    return { resolvedTableId: '', items: bulletItems };
  }

  if (kind === 'sheets') {
    const meta = await feishuProjectOpenApi(`sheets/v3/spreadsheets/${encodeURIComponent(objToken)}/sheets/query`);
    const sheets = Array.isArray(meta?.sheets) ? meta.sheets : [];
    if (!sheets.length) fail(404, '该飞书电子表格中没有任何工作表。');
    let targetSheet = null;
    if (tableId) {
      targetSheet = sheets.find(s => s.sheet_id === tableId || s.title === tableId) || null;
      if (!targetSheet) fail(404, `在该飞书电子表格中找不到指定的工作表（${tableId}）。`);
    } else {
      targetSheet = sheets.find(s => /立项|项目|任务/.test(s.title || '')) || sheets[0];
    }
    const sheetData = await feishuProjectOpenApi(
      `sheets/v2/spreadsheets/${encodeURIComponent(objToken)}/values/${encodeURIComponent(targetSheet.sheet_id)}?valueRenderOption=ToString`
    );
    const values = sheetData?.valueRange?.values;
    if (!Array.isArray(values) || values.length < 2) return { resolvedTableId: targetSheet.sheet_id, items: [] };
    const headers = values[0].map((h, i) => feishuCellText(h) || `列${i + 1}`);
    const rowObjs = values.slice(1).map(cells => ({
      fields: Object.fromEntries(headers.map((h, idx) => [h, cells?.[idx] ?? ''])),
    }));
    return {
      resolvedTableId: targetSheet.sheet_id,
      items: normalizeRecordsWithHeader(rowObjs, headers, `sheet:${objToken}:${targetSheet.sheet_id}`, parsedSource.cleanUrl),
    };
  }

  fail(400, '不支持的飞书立项源类型。');
}

function buildFeishuUserLookup(org) {
  const byUnionId = new Map();
  const byOpenId = new Map();
  const byName = new Map();
  const byUsername = new Map();

  for (const m of org.memberById.values()) {
    byUsername.set(m.username.toLowerCase(), m.id);
    if (m.name) {
      const key = m.name.trim().toLowerCase();
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(m.id);
    }
  }
  if (hasTable('feishu_directory_members')) {
    for (const r of db.prepare('SELECT union_id AS unionId, user_id AS userId FROM feishu_directory_members WHERE listed = 1').all()) {
      if (r.unionId) byUnionId.set(r.unionId, r.userId);
    }
  }
  if (hasTable('feishu_identities')) {
    for (const r of db.prepare('SELECT open_id AS openId, user_id AS userId FROM feishu_identities').all()) {
      if (r.openId) byOpenId.set(r.openId, r.userId);
    }
  }
  if (hasTable('personal_workspaces')) {
    for (const r of db.prepare('SELECT open_id AS openId, user_id AS userId FROM personal_workspaces').all()) {
      if (r.openId && !byOpenId.has(r.openId)) byOpenId.set(r.openId, r.userId);
    }
  }
  if (hasTable('feishu_login_subjects')) {
    for (const r of db.prepare('SELECT union_id AS unionId, open_id AS openId FROM feishu_login_subjects').all()) {
      if (r.unionId && !byUnionId.has(r.unionId) && byOpenId.has(r.openId)) {
        byUnionId.set(r.unionId, byOpenId.get(r.openId));
      }
    }
  }
  return { byUnionId, byOpenId, byName, byUsername };
}

function matchPersonToUserId(person, lookup, org, preferredTeamSet = null) {
  if (person.userId && org.memberById.has(person.userId)) return person.userId;
  if (person.id) {
    const byId = lookup.byUnionId.get(person.id) || lookup.byOpenId.get(person.id);
    if (byId && org.memberById.has(byId)) return byId;
  }
  if (person.name) {
    const lower = person.name.toLowerCase();
    const exactUsername = lookup.byUsername.get(lower);
    if (exactUsername && org.memberById.has(exactUsername)) return exactUsername;
    const candidates = (lookup.byName.get(lower) || []).filter(uid => org.memberById.has(uid));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      if (preferredTeamSet) {
        const inTeam = candidates.filter(uid => preferredTeamSet.has(uid));
        if (inTeam.length === 1) return inTeam[0];
      }
      // 若同名候选人中仅 1 人具有有效组别归属（其余为无部门预建或个人空间账号），优先命中该正式组员
      const withTeam = candidates.filter(uid => (org.memberTeamsByUser.get(uid)?.size || 0) > 0);
      if (withTeam.length === 1) return withTeam[0];
    }
  }
  return null;
}

function resolveExplicitTeamId(org, rawTeamText) {
  const cleaned = String(rawTeamText || '').trim();
  if (!cleaned) return '';
  if (org.teamById.has(cleaned)) return cleaned;
  if (org.teamByName.has(cleaned)) return org.teamByName.get(cleaned);
  for (const team of org.teams) {
    const core = team.name.replace(/组$/, '');
    if (core && (cleaned.includes(team.name) || cleaned.includes(core))) {
      return team.id;
    }
  }
  return '';
}

function resolveTeamFromProjectText(org, rawTeamText, matchedAssigneeIds, defaultTeamId, itemTitle = '') {
  const explicit = resolveExplicitTeamId(org, rawTeamText);
  if (explicit) return explicit;
  for (const uid of matchedAssigneeIds) {
    const uTeams = org.sortTeamIds(org.memberTeamsByUser.get(uid) || new Set());
    if (uTeams.length) return uTeams[0];
  }
  if (itemTitle) {
    const titleExplicit = resolveExplicitTeamId(org, itemTitle);
    if (titleExplicit) return titleExplicit;
  }
  if (defaultTeamId && org.teamById.has(defaultTeamId)) return defaultTeamId;
  if (org.myLeadTeamIds.length) return org.myLeadTeamIds[0];
  if (org.myMemberTeamIds.length) return org.myMemberTeamIds[0];
  if (org.teams.length) return org.teams[0].id;
  fail(400, '系统中暂无可用组别，请先创建或同步组别。');
}

function normalizeDirectImportItems(rawItems, fallbackUrl = '') {
  if (!Array.isArray(rawItems)) {
    fail(400, '待同步的飞书立项列表格式无效。');
  }
  if (!rawItems.length) return [];
  if (rawItems.length > 500) {
    fail(400, '单次最多同步 500 条立项记录。');
  }
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    if (!it || typeof it !== 'object') continue;
    const title = String(it.title ?? it.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!title) continue;
    const rawStatus = String(it.status ?? '').trim();
    const hasStatus = Boolean(rawStatus);
    const status = ['open', 'completed', 'pending_review', 'rejected'].includes(rawStatus)
      ? rawStatus
      : (hasStatus ? mapStatusKeyword(rawStatus) : 'open');
    if (status === 'skip') continue;
    const priority = priorityMap.has(it.priority) ? it.priority : mapPriorityKeyword(it.priority);

    const rawStart = it.startDate ?? it.start_date ?? '';
    const rawDue = it.dueDate ?? it.due_date ?? it.ddl ?? '';
    const startText = feishuCellText(rawStart);
    const dueText = feishuCellText(rawDue);
    const startDate = startText ? parseFlexibleDateYmd(rawStart) : '';
    const dueDate = dueText ? parseFlexibleDateYmd(rawDue) : '';
    if (startText && !startDate) fail(400, `立项「${title}」的开始日期格式无效。`);
    if (dueText && !dueDate) fail(400, `立项「${title}」的截止日期格式无效。`);
    if (startDate && dueDate && startDate > dueDate) {
      fail(400, `立项「${title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
    }

    const teamText = String(it.teamId ?? it.teamName ?? it.teamText ?? it.team ?? '').trim();
    const assignees = extractBitableAssignees(it.assignees ?? it.owners ?? []);
    if (Array.isArray(it.assigneeIds)) {
      for (const uid of it.assigneeIds) {
        if (Number.isSafeInteger(Number(uid)) && Number(uid) > 0) {
          assignees.push({ userId: Number(uid), id: '', name: '' });
        }
      }
    }
    const extUrl = isSafeFeishuWebUrl(it.externalUrl || fallbackUrl) ? (it.externalUrl || fallbackUrl).trim() : '';
    const extId = String(it.externalId || `import:${createHash('sha256').update(`${teamText.toLowerCase()}|${title.toLowerCase()}`).digest('hex').slice(0, 20)}`)
      .trim()
      .slice(0, 180);
    if (seenIds.has(extId)) {
      fail(400, `同步批次中存在重复的立项标识「${title}」。`);
    }
    seenIds.add(extId);

    out.push({
      externalId: extId,
      externalUrl: extUrl,
      title,
      description: String(it.description ?? '').replace(/\r\n/g, '\n').trim().slice(0, 6000),
      teamText,
      assignees,
      startDate,
      dueDate,
      priority,
      status,
      hasStatus,
    });
  }
  return out;
}

async function syncFeishuProjects(user, dynamicTeamIds, input) {
  const initialOrg = buildOrgSnapshot(user, dynamicTeamIds, false);
  if (!initialOrg.admin && !initialOrg.myLeadTeamIds.length) {
    fail(403, '只有管理员或组长可以同步飞书立项任务。');
  }
  const payload = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const settingsRow = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
  const configuredSourceUrl = settingsRow?.source_url || process.env.FEISHU_PROJECT_SOURCE_URL?.trim() || '';
  const configuredTableId = settingsRow?.table_id || '';

  const requestedDefaultTeamId = String(
    payload.defaultTeamId !== undefined && payload.defaultTeamId !== ''
      ? payload.defaultTeamId
      : (initialOrg.admin ? (settingsRow?.default_team_id || '') : (initialOrg.myLeadTeamIds[0] || ''))
  ).trim();
  if (requestedDefaultTeamId) {
    if (!initialOrg.teamById.has(requestedDefaultTeamId)) fail(404, '默认归属组别不存在。');
    if (!initialOrg.admin && !initialOrg.myLeadTeamSet.has(requestedDefaultTeamId)) {
      fail(403, '组长只能将立项同步到自己负责的组别。');
    }
  }

  const hasDirectItems = Array.isArray(payload.items);
  const hasPastedTable = typeof payload.tsvText === 'string' && payload.tsvText.trim() !== '';
  const explicitSourceUrl = typeof payload.sourceUrl === 'string' ? payload.sourceUrl.trim() : '';
  const explicitTableId = typeof payload.tableId === 'string' ? payload.tableId.trim() : '';

  if (!initialOrg.admin && !hasDirectItems && !hasPastedTable) {
    if (explicitSourceUrl && explicitSourceUrl !== configuredSourceUrl) {
      fail(403, '组长仅可从管理员已授权配置的飞书立项链接拉取，或直接粘贴本组立项表格内容。');
    }
    if (explicitTableId && explicitTableId !== configuredTableId) {
      fail(403, '组长不能覆盖全局飞书立项数据表 ID。');
    }
  }

  let normalizedItems = [];
  let effectiveUrl = explicitSourceUrl || configuredSourceUrl;
  let resolvedTableId = explicitTableId;
  let parsedSource = null;

  if (hasDirectItems) {
    if (effectiveUrl && isSafeFeishuWebUrl(effectiveUrl)) {
      try { parsedSource = parseFeishuProjectSourceUrl(effectiveUrl); effectiveUrl = parsedSource.cleanUrl; } catch {}
    }
    normalizedItems = normalizeDirectImportItems(payload.items, effectiveUrl);
  } else if (hasPastedTable) {
    if (effectiveUrl && isSafeFeishuWebUrl(effectiveUrl)) {
      try { parsedSource = parseFeishuProjectSourceUrl(effectiveUrl); effectiveUrl = parsedSource.cleanUrl; } catch {}
    }
    normalizedItems = parsePastedFeishuTable(payload.tsvText, effectiveUrl);
  } else {
    if (!effectiveUrl) {
      fail(400, '尚未配置飞书立项链接。请先由管理员填写飞书立项链接，或在弹窗中直接粘贴立项表格内容。');
    }
    parsedSource = parseFeishuProjectSourceUrl(effectiveUrl);
    effectiveUrl = parsedSource.cleanUrl;
    const inheritedTableId = (!explicitTableId && !parsedSource.tableId && !parsedSource.sheetId && settingsRow?.source_url === effectiveUrl)
      ? (settingsRow?.table_id || '')
      : '';
    const tableOverride = explicitTableId || parsedSource.tableId || parsedSource.sheetId || inheritedTableId;
    const remote = await fetchRemoteFeishuProjects(parsedSource, tableOverride);
    resolvedTableId = remote.resolvedTableId || tableOverride;
    normalizedItems = remote.items;
  }

  const { today } = shanghaiTodayParts();

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    const lookup = buildFeishuUserLookup(org);
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let skippedCrossTeam = 0;
    const at = now();

    for (const item of normalizedItems) {
      const existing = db.prepare(
        "SELECT * FROM tasks WHERE external_source = 'feishu_project' AND external_id = ?"
      ).get(item.externalId);

      // 安全边界：非管理员组长绝不能覆盖或迁移已归属其他组别的飞书立项任务
      if (existing && !org.admin && !org.myLeadTeamSet.has(existing.team_id)) {
        skippedCrossTeam++;
        continue;
      }

      const explicitTeamId = resolveExplicitTeamId(org, item.teamText);
      const preferredTeamSet = explicitTeamId ? (org.membersByTeam.get(explicitTeamId) || null) : null;

      const matchedIds = [];
      const seenUids = new Set();
      for (const person of item.assignees) {
        const uid = matchPersonToUserId(person, lookup, org, preferredTeamSet);
        if (uid && !seenUids.has(uid)) {
          seenUids.add(uid);
          matchedIds.push(uid);
        }
      }

      const teamId = resolveTeamFromProjectText(org, item.teamText, matchedIds, requestedDefaultTeamId, item.title);
      if (!org.admin && !org.myLeadTeamSet.has(teamId)) {
        skippedCrossTeam++;
        continue;
      }

      // 若刚确定了 teamId 且先前未按组消歧同名人员，再对同名人员按确定后的 teamId 二次消歧
      const teamMembers = org.membersByTeam.get(teamId) || new Set();
      if (!preferredTeamSet && item.assignees.length > matchedIds.length) {
        for (const person of item.assignees) {
          const uid = matchPersonToUserId(person, lookup, org, teamMembers);
          if (uid && !seenUids.has(uid)) {
            seenUids.add(uid);
            matchedIds.push(uid);
          }
        }
      }

      let assigneeIds = org.admin ? matchedIds : matchedIds.filter(uid => teamMembers.has(uid));
      if (!assigneeIds.length) {
        const teamLeads = org.sortUsers(org.leadsByTeam.get(teamId) || new Set()).map(u => u.id);
        if (teamLeads.length) assigneeIds = [teamLeads[0]];
        else if (org.admin || teamMembers.has(user.id)) assigneeIds = [user.id];
        else {
          const firstTeamMember = org.sortUsers(teamMembers)[0]?.id;
          if (firstTeamMember) assigneeIds = [firstTeamMember];
        }
      }
      if (!assigneeIds.length) {
        skippedCrossTeam++;
        continue;
      }

      const crossOverride = assigneeIds.some(uid => !teamMembers.has(uid)) || (org.admin && !org.myLeadTeamSet.has(teamId));

      let startDate = item.startDate && isValidCalendarDate(item.startDate) ? item.startDate : '';
      let dueDate = item.dueDate && isValidCalendarDate(item.dueDate) ? item.dueDate : '';
      if (existing) {
        if (!startDate && !dueDate) {
          startDate = existing.start_date || existing.due_date;
          dueDate = existing.due_date;
        } else if (startDate && !dueDate) {
          dueDate = existing.due_date >= startDate ? existing.due_date : clampAddDaysYmd(startDate, 14);
        } else if (!startDate && dueDate) {
          startDate = existing.start_date && existing.start_date <= dueDate ? existing.start_date : (today <= dueDate ? today : dueDate);
        }
      } else {
        if (startDate && !dueDate) dueDate = clampAddDaysYmd(startDate, 14);
        if (!startDate && dueDate) startDate = today <= dueDate ? today : dueDate;
        if (!startDate && !dueDate) {
          startDate = today;
          dueDate = clampAddDaysYmd(today, 14);
        }
      }
      if (startDate > dueDate) {
        fail(400, `立项「${item.title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
      }
      const dueTime = existing ? (existing.due_time || '23:59') : '23:59';
      const dueAt = `${dueDate}T${dueTime}:00+08:00`;

      if (!existing) {
        const nextNum = nextTaskNumber();
        const initStatus = item.hasStatus ? item.status : 'open';
        const completedBy = initStatus === 'completed' ? user.id : null;
        const completedAt = initStatus === 'completed' ? at : null;
        const res = db.prepare(`
          INSERT INTO tasks(
            number, team_id, title, description, priority,
            start_date, due_date, due_time, due_at, source_kind, status,
            creator_id, completed_by, completed_at, admin_override,
            external_source, external_id, external_url, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?, ?, ?, ?, 'feishu_project', ?, ?, ?, ?)
        `).run(
          nextNum, teamId, item.title, item.description, item.priority,
          startDate, dueDate, dueTime, dueAt, initStatus,
          user.id, completedBy, completedAt, crossOverride ? 1 : 0,
          item.externalId, item.externalUrl || '', at, at
        );
        const taskId = Number(res.lastInsertRowid);
        const insertAssignee = db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, ?, ?)');
        for (const uid of assigneeIds) {
          insertAssignee.run(taskId, uid, completedAt, at);
        }
        logTaskEvent(taskId, user.id, 'feishu_synced', '从飞书立项同步创建', at);
        if (initStatus !== 'completed' && assigneeIds.length) {
          createNotification({
            recipients: assigneeIds,
            category: 'task',
            eventType: 'task_assigned',
            title: `你收到新任务 #${nextNum}：${item.title}`,
            body: `飞书立项同步任务 · DDL：${dueDate} ${dueTime}`,
            linkUrl: `/tasks/#task/${nextNum}`,
            actor: user,
            meta: { taskNumber: nextNum, teamId },
            at,
          });
        }
        created++;
      } else {
        const currentAssigneeRows = db.prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id = ? ORDER BY user_id ASC')
          .all(existing.id);
        const currentAssigneeIds = currentAssigneeRows.map(r => r.userId);
        const sortedNextIds = [...assigneeIds].sort((a, b) => a - b);
        const sameAssignees = currentAssigneeIds.length === sortedNextIds.length
          && currentAssigneeIds.every((id, idx) => id === sortedNextIds[idx]);

        let nextStatus = item.hasStatus ? item.status : existing.status;
        if (existing.status === 'completed' && nextStatus === 'open') {
          const lastManualState = db.prepare(
            "SELECT event FROM task_events WHERE task_id = ? AND event IN ('completed', 'reopened', 'feishu_synced') ORDER BY id DESC LIMIT 1"
          ).get(existing.id);
          if (lastManualState?.event === 'completed') {
            nextStatus = 'completed';
          }
        }
        if (!item.hasStatus && !sameAssignees && existing.status === 'completed') {
          const prevDoneSet = new Set(currentAssigneeRows.filter(r => r.completedAt).map(r => r.userId));
          if (assigneeIds.some(uid => !prevDoneSet.has(uid))) {
            nextStatus = 'open';
          }
        }

        const sameFields = existing.team_id === teamId
          && existing.title === item.title
          && existing.description === item.description
          && existing.priority === item.priority
          && existing.start_date === startDate
          && existing.due_date === dueDate
          && existing.status === nextStatus
          && existing.external_url === (item.externalUrl || '');

        if (sameFields && sameAssignees) {
          unchanged++;
        } else {
          const nextCompletedBy = nextStatus === 'completed' ? (existing.completed_by || user.id) : null;
          const nextCompletedAt = nextStatus === 'completed' ? (existing.completed_at || at) : null;
          db.prepare(`
            UPDATE tasks
            SET team_id = ?, title = ?, description = ?, priority = ?,
                start_date = ?, due_date = ?, due_time = ?, due_at = ?,
                status = ?, completed_by = ?, completed_at = ?,
                admin_override = ?, external_url = ?, updated_at = ?
            WHERE id = ?
          `).run(
            teamId, item.title, item.description, item.priority,
            startDate, dueDate, dueTime, dueAt,
            nextStatus, nextCompletedBy, nextCompletedAt,
            crossOverride ? 1 : 0, item.externalUrl || '', at, existing.id
          );
          if (!sameAssignees) {
            replaceTaskAssignees(existing.id, assigneeIds, existing.status === 'completed' || nextStatus === 'open', at);
          }
          if (nextStatus === 'completed') {
            db.prepare('UPDATE task_assignees SET completed_at = COALESCE(completed_at, ?) WHERE task_id = ?')
              .run(nextCompletedAt, existing.id);
          } else if (existing.status === 'completed' && nextStatus !== 'completed') {
            db.prepare('UPDATE task_assignees SET completed_at = NULL WHERE task_id = ?')
              .run(existing.id);
          }
          logTaskEvent(existing.id, user.id, 'feishu_synced', '从飞书立项同步更新', at);
          const newlyAdded = assigneeIds.filter(id => !currentAssigneeIds.includes(id));
          if (newlyAdded.length && nextStatus !== 'completed') {
            createNotification({
              recipients: newlyAdded,
              category: 'task',
              eventType: 'task_assigned',
              title: `你被分配到任务 #${existing.number}：${item.title}`,
              body: `飞书立项同步更新 · DDL：${dueDate} ${dueTime}`,
              linkUrl: `/tasks/#task/${existing.number}`,
              actor: user,
              meta: { taskNumber: existing.number, teamId },
              at,
            });
          }
          updated++;
        }
      }
    }

    const summaryText = normalizedItems.length === 0
      ? '飞书立项源当前为空（0 项）'
      : `新增 ${created} 项，更新 ${updated} 项，未变 ${unchanged} 项${skippedCrossTeam ? `，跳过跨组 ${skippedCrossTeam} 项` : ''}`;

    const freshSettings = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
    if (org.admin && explicitSourceUrl && parsedSource) {
      db.prepare(`
        INSERT INTO task_feishu_sync_settings(
          id, source_url, source_kind, base_token, table_id, doc_token, default_team_id,
          last_synced_at, last_sync_summary, updated_by, updated_at
        ) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source_url = excluded.source_url,
          source_kind = excluded.source_kind,
          base_token = excluded.base_token,
          table_id = excluded.table_id,
          doc_token = excluded.doc_token,
          default_team_id = CASE WHEN ? <> '' THEN excluded.default_team_id ELSE task_feishu_sync_settings.default_team_id END,
          last_synced_at = excluded.last_synced_at,
          last_sync_summary = excluded.last_sync_summary,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(
        parsedSource.cleanUrl,
        parsedSource.kind,
        parsedSource.kind === 'base' ? parsedSource.token : '',
        resolvedTableId || '',
        parsedSource.kind !== 'base' ? parsedSource.token : '',
        String(payload.defaultTeamId ?? '').trim(),
        at,
        summaryText,
        user.id,
        at,
        String(payload.defaultTeamId ?? '').trim()
      );
    } else if (freshSettings) {
      db.prepare(`
        UPDATE task_feishu_sync_settings
        SET last_synced_at = ?, last_sync_summary = ?, updated_at = ?
        WHERE id = 1
      `).run(at, summaryText, at);
    } else if (org.admin) {
      db.prepare(`
        INSERT INTO task_feishu_sync_settings(
          id, last_synced_at, last_sync_summary, updated_by, updated_at
        ) VALUES(1, ?, ?, ?, ?)
      `).run(at, summaryText, user.id, at);
    }

    return {
      ok: true,
      created,
      updated,
      unchanged,
      skippedCrossTeam,
      total: normalizedItems.length,
      summary: summaryText,
      feishuProjectSync: getFeishuSyncSummary(org),
    };
  });
}

function updateRoster(user, org, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const op = String(input.action || '').trim();
  const isAdmin = org.admin || canManageDuties(user);

  if (['set_leader_override', 'add_leader_override', 'remove_leader_override', 'reset_leader_override'].includes(op)) {
    if (!isAdmin) fail(403, '只有管理员可以单独指定任务负责人。');
    return runTx(() => mutateTaskLeaderOverride(user, input));
  }

  if (op === 'create_team') {
    if (!isAdmin) fail(403, '只有管理员可以维护组别。');
    return mutateAdminDuties(user, { action: 'create_team', name: input.name, id: input.id });
  }

  if (op === 'add_leader' || op === 'remove_leader') {
    if (!isAdmin) fail(403, '只有管理员可以维护组长名单。');
    if (op === 'add_leader') {
      const teamId = parseTextField(input.teamId, '组别', 64, true);
      const userId = Number(input.userId);
      const existingRole = db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role;
      if (existingRole === 'storekeeper' && !input.confirmReplaceStorekeeper) {
        fail(409, '该成员在本组已有库管职责，如需改为组长请在采购负责人设置中确认替换。');
      }
    }
    return mutateAdminDuties(user, { action: op, teamId: input.teamId, userId: input.userId });
  }

  if (op === 'add_member' || op === 'remove_member') {
    if (user.personalOnly) fail(403, '个人工作台账号无权修改组员名单。');
    const teamId = parseTextField(input.teamId, '组别', 64, true);
    if (!isAdmin && !leadsOrgTeam(user.id, teamId)) {
      fail(403, '只有管理员或本组组长可以维护本组组员名单。');
    }
    return mutateAdminDuties(user, { action: op, teamId, userId: input.userId });
  }

  fail(400, '不支持的组别人员维护操作。');
}

export async function tasksApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const { user, org, dynamicTeamIds } = await requireTaskContext(req, mutate);
  const sub = pathname.slice('/api/tasks'.length);

  if (sub === '' || sub === '/') {
    if (req.method === 'GET') return json(res, listTasksPayload(user, org, params));
    if (req.method === 'POST') return json(res, createTask(user, dynamicTeamIds, await body(req)), 201);
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/roster') {
    if (req.method === 'POST') {
      const payload = await body(req);
      const freshCtx = await requireTaskContext(req, true);
      const result = updateRoster(freshCtx.user, freshCtx.org, payload);
      return json(res, result);
    }
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/feishu-projects') {
    if (req.method === 'GET') {
      return json(res, { feishuProjectSync: getFeishuSyncSummary(org) });
    }
    if (req.method === 'POST') {
      return json(res, saveFeishuSyncConfig(user, org, await body(req)));
    }
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/feishu-projects/sync') {
    if (req.method === 'POST') {
      return json(res, await syncFeishuProjects(user, dynamicTeamIds, await body(req)));
    }
    fail(405, '不支持此请求方法。');
  }

  const numberMatch = /^\/([1-9]\d*)$/.exec(sub);
  if (numberMatch) {
    const number = Number(numberMatch[1]);
    if (req.method === 'GET') return json(res, { task: getTaskDetail(user, org, number) });
    if (req.method === 'POST' || req.method === 'PATCH') {
      return json(res, actOnTask(user, dynamicTeamIds, number, await body(req)));
    }
    if (req.method === 'DELETE') {
      return json(res, actOnTask(user, dynamicTeamIds, number, { action: 'delete' }));
    }
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到该任务接口。');
}

// ---------------------------------------------------------------------------
// Cross-module hooks for Online Exam Grading Tasks (caller manages transaction)
// ---------------------------------------------------------------------------
export function createExamGradingTaskInsideTx({
  teamId,
  creatorId,
  assigneeId,
  title,
  description = '',
  priority = 'medium',
  dueDate = '',
  dueTime = '23:59',
  assignmentId,
  linkUrl,
  at = now(),
}) {
  let resolvedTeamId = String(teamId || '').trim();
  if (!resolvedTeamId || !db.prepare("SELECT 1 FROM pc_teams WHERE id=? AND id<>''").get(resolvedTeamId)) {
    const fallbackTeam = db.prepare("SELECT id FROM pc_teams WHERE id<>'' ORDER BY id ASC LIMIT 1").get();
    resolvedTeamId = fallbackTeam?.id || ensureTeamByName('机械组');
  }
  const { today } = shanghaiTodayParts();
  const safeDueDate = dueDate && isValidCalendarDate(dueDate) ? dueDate : addDaysYmd(today, 3);
  const safeDueTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(dueTime || '')) ? String(dueTime) : '23:59';
  const startDate = today <= safeDueDate ? today : safeDueDate;
  const dueAt = `${safeDueDate}T${safeDueTime}:00+08:00`;
  const safePriority = priorityMap.has(priority) ? priority : 'medium';
  const safeTitle = String(title || '在线考试阅卷任务').trim().slice(0, 160);
  const safeDesc = String(description || '').trim().slice(0, 4000);
  const nextNum = nextTaskNumber();

  const res = db.prepare(`
    INSERT INTO tasks(
      number, team_id, title, description, priority,
      start_date, due_date, due_time, due_at, source_kind, status,
      creator_id, target_leader_id, admin_override,
      external_source, external_id, external_url, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', 'open', ?, NULL, 0, 'exam_grading', ?, ?, ?, ?)
  `).run(
    nextNum, resolvedTeamId, safeTitle, safeDesc, safePriority,
    startDate, safeDueDate, safeDueTime, dueAt,
    creatorId, String(assignmentId || ''), String(linkUrl || ''), at, at,
  );
  const taskId = Number(res.lastInsertRowid);
  db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)')
    .run(taskId, assigneeId, at);
  logTaskEvent(taskId, creatorId, 'assigned', '由在线考试中心下发阅卷任务', at);
  return { taskId, taskNumber: nextNum, teamId: resolvedTeamId, dueDate: safeDueDate, dueTime: safeDueTime };
}

export function syncExamGradingTaskInsideTx({ taskId, actorId, completed, at = now() }) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  const row = db.prepare('SELECT id, status FROM tasks WHERE id=?').get(taskId);
  if (!row) return;
  if (completed) {
    if (row.status === 'completed') return;
    db.prepare('UPDATE task_assignees SET completed_at=COALESCE(completed_at, ?) WHERE task_id=?').run(at, row.id);
    db.prepare("UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?")
      .run(actorId, at, at, row.id);
    logTaskEvent(row.id, actorId, 'completed', '在线阅卷任务已全部批改完成，系统自动结单', at);
  } else if (row.status === 'completed') {
    db.prepare('UPDATE task_assignees SET completed_at=NULL WHERE task_id=?').run(row.id);
    db.prepare("UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?")
      .run(at, row.id);
    logTaskEvent(row.id, actorId, 'reopened', '阅卷任务存在未完成项，已重新打开', at);
  }
}

export function cancelExamGradingTaskInsideTx({ taskId }) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
}

// ---------------------------------------------------------------------------
// Cross-module hooks for Homework Grading Tasks (caller manages transaction)
// ---------------------------------------------------------------------------
export function createHomeworkGradingTaskInsideTx({
  teamId,
  creatorId,
  assigneeId,
  title,
  description = '',
  priority = 'medium',
  dueDate = '',
  dueTime = '23:59',
  assignmentId,
  linkUrl,
  at = now(),
}) {
  let resolvedTeamId = String(teamId || '').trim();
  if (!resolvedTeamId || !db.prepare("SELECT 1 FROM pc_teams WHERE id=? AND id<>''").get(resolvedTeamId)) {
    const fallbackTeam = db.prepare("SELECT id FROM pc_teams WHERE id<>'' ORDER BY id ASC LIMIT 1").get();
    resolvedTeamId = fallbackTeam?.id || ensureTeamByName('机械组');
  }
  const { today } = shanghaiTodayParts();
  const safeDueDate = dueDate && isValidCalendarDate(dueDate) ? dueDate : addDaysYmd(today, 3);
  const safeDueTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(dueTime || '')) ? String(dueTime) : '23:59';
  const startDate = today <= safeDueDate ? today : safeDueDate;
  const dueAt = `${safeDueDate}T${safeDueTime}:00+08:00`;
  const safePriority = priorityMap.has(priority) ? priority : 'medium';
  const safeTitle = String(title || '作业批改任务').trim().slice(0, 160);
  const safeDesc = String(description || '').trim().slice(0, 4000);
  const nextNum = nextTaskNumber();

  const res = db.prepare(`
    INSERT INTO tasks(
      number, team_id, title, description, priority,
      start_date, due_date, due_time, due_at, source_kind, status,
      creator_id, target_leader_id, admin_override,
      external_source, external_id, external_url, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', 'open', ?, NULL, 0, 'homework_grading', ?, ?, ?, ?)
  `).run(
    nextNum, resolvedTeamId, safeTitle, safeDesc, safePriority,
    startDate, safeDueDate, safeDueTime, dueAt,
    creatorId, String(assignmentId || ''), String(linkUrl || ''), at, at,
  );
  const taskId = Number(res.lastInsertRowid);
  db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)')
    .run(taskId, assigneeId, at);
  logTaskEvent(taskId, creatorId, 'assigned', '由作业中心下发作业批改任务', at);
  return { taskId, taskNumber: nextNum, teamId: resolvedTeamId, dueDate: safeDueDate, dueTime: safeDueTime };
}

export function syncHomeworkGradingTaskInsideTx({ taskId, actorId, completed, at = now() }) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  const row = db.prepare('SELECT id, status FROM tasks WHERE id=?').get(taskId);
  if (!row) return;
  if (completed) {
    if (row.status === 'completed') return;
    db.prepare('UPDATE task_assignees SET completed_at=COALESCE(completed_at, ?) WHERE task_id=?').run(at, row.id);
    db.prepare("UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?")
      .run(actorId, at, at, row.id);
    logTaskEvent(row.id, actorId, 'completed', '作业批改任务已全部批改完成，系统自动结单', at);
  } else if (row.status === 'completed') {
    db.prepare('UPDATE task_assignees SET completed_at=NULL WHERE task_id=?').run(row.id);
    db.prepare("UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?")
      .run(at, row.id);
    logTaskEvent(row.id, actorId, 'reopened', '作业批改任务存在未完成项，已重新打开', at);
  }
}

export function cancelHomeworkGradingTaskInsideTx({ taskId }) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
}

registerAutoApprovalHandler('task_review', {
  applyPending: (approver, scopeId, customNote) => runTx(() => {
    const org = buildOrgSnapshot(approver, null, false);
    const rows = scopeId === '*'
      ? db.prepare(`
          SELECT id, number, team_id AS teamId, title, due_date AS dueDate, due_time AS dueTime,
                 creator_id AS creatorId, target_leader_id AS targetLeaderId, admin_override AS adminOverride
          FROM tasks
          WHERE status = 'pending_review' AND external_source NOT IN ('exam_grading', 'homework_grading')
          ORDER BY created_at ASC, id ASC
        `).all()
      : db.prepare(`
          SELECT id, number, team_id AS teamId, title, due_date AS dueDate, due_time AS dueTime,
                 creator_id AS creatorId, target_leader_id AS targetLeaderId, admin_override AS adminOverride
          FROM tasks
          WHERE status = 'pending_review' AND team_id = ? AND external_source NOT IN ('exam_grading', 'homework_grading')
          ORDER BY created_at ASC, id ASC
        `).all(scopeId);
    let approvedCount = 0;
    let skippedCount = 0;
    const at = now();
    for (const row of rows) {
      const canManage = org.admin || org.myLeadTeamSet.has(row.teamId);
      if (!canManage) {
        skippedCount++;
        continue;
      }
      const assigneeIds = db.prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?').all(row.id).map(r => r.userId);
      const ok = tryAutoApproveTaskInsideTx({
        taskId: row.id,
        taskNumber: row.number,
        teamId: row.teamId,
        title: row.title,
        dueDate: row.dueDate,
        dueTime: row.dueTime,
        creatorId: row.creatorId,
        assigneeIds,
        targetLeaderId: row.targetLeaderId,
        adminOverride: Boolean(row.adminOverride),
        org,
        at,
        explicitApprover: { user: approver, note: customNote || '' },
      });
      if (ok) approvedCount++;
      else skippedCount++;
    }
    return { approvedCount, skippedCount };
  }),
});
