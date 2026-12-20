import { createHash, randomUUID } from 'node:crypto';
import { db, getAccountAccess, listAccountAccess, now } from './store.mjs';
import { fail } from './auth.mjs';
import { canManageDuties, requireRoleMember, roleMemberList } from './team-permissions.mjs';
import { rosterEnabled } from './procurement-roster.mjs';
import { createNotification, getUserDisplayName } from './notifications.mjs';

export const CANONICAL_TEAM_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function hasRelation(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=?").get(name));
}

function parseDepartments(raw) {
  const text = String(raw || '').trim();
  if (!text || text === '[]') return [];
  return text.split('、').map(item => item.trim()).filter(Boolean);
}

export function sortTeamRows(rows) {
  const rank = name => {
    const idx = CANONICAL_TEAM_ORDER.indexOf(name);
    return idx === -1 ? CANONICAL_TEAM_ORDER.length : idx;
  };
  return [...rows].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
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

export function ensureOrgDutiesInitialized() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pc_teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE
    );
    INSERT OR IGNORE INTO pc_teams(id, name)
      SELECT 'mechanical', '机械组'
      WHERE NOT EXISTS (SELECT 1 FROM pc_teams WHERE id='mechanical' OR name='机械组');
    INSERT OR IGNORE INTO pc_teams(id, name) VALUES('', '');

    CREATE TABLE IF NOT EXISTS pc_assignments (
      user_id INTEGER NOT NULL REFERENCES users(id),
      team_id TEXT NOT NULL REFERENCES pc_teams(id),
      role TEXT NOT NULL CHECK(role IN ('member','lead','buyer','storekeeper')),
      PRIMARY KEY(user_id, team_id)
    );

    CREATE TABLE IF NOT EXISTS pc_routing (
      id INTEGER PRIMARY KEY CHECK(id=1),
      chief_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    INSERT OR IGNORE INTO pc_routing(id, chief_user_id) VALUES(1, NULL);

    CREATE TABLE IF NOT EXISTS org_duties_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS org_team_leaders (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(team_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS org_team_members (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(team_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS org_team_exclusions (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(team_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS org_buyers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS org_cnc_managers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS org_project_managers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS pc_team_approver_overrides (
      team_id TEXT PRIMARY KEY REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS pc_team_approvers (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(team_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS pc_chief_override (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      updated_at TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO pc_chief_override(id, enabled, updated_at) VALUES(1, 0, '');

    CREATE TABLE IF NOT EXISTS pc_chief_approvers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS pc_cnc_override (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      updated_at TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO pc_cnc_override(id, enabled, updated_at) VALUES(1, 0, '');

    CREATE TABLE IF NOT EXISTS pc_cnc_approvers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS task_team_leader_overrides (
      team_id TEXT PRIMARY KEY REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS task_team_leaders (
      team_id TEXT NOT NULL REFERENCES pc_teams(id) ON DELETE CASCADE CHECK(team_id <> ''),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(team_id, user_id)
    );
  `);

  const schemaVer = db.prepare("SELECT value FROM org_duties_meta WHERE key='schema_v2'").get()?.value;
  if (!schemaVer) {
    const applySchemaAndSeed = () => {
      if (db.prepare("SELECT 1 FROM org_duties_meta WHERE key='schema_v2'").get()) return;
      const at = now();
      if (!db.prepare("SELECT 1 FROM org_duties_meta WHERE key='seeded_v1'").get()) {
        db.prepare(`
          INSERT OR IGNORE INTO org_team_leaders(team_id, user_id, created_at)
          SELECT team_id, user_id, ? FROM pc_assignments WHERE role='lead' AND team_id<>''
        `).run(at);
        db.prepare(`
          INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at)
          SELECT team_id, user_id, ? FROM pc_assignments WHERE role='member' AND team_id<>''
        `).run(at);
        if (hasTable('task_team_members')) {
          db.prepare(`
            INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at)
            SELECT team_id, user_id, created_at FROM task_team_members WHERE team_id<>''
          `).run();
        }
        if (hasTable('pc_chiefs')) {
          db.prepare(`
            INSERT OR IGNORE INTO org_buyers(user_id, created_at)
            SELECT user_id, COALESCE(NULLIF(created_at, ''), ?) FROM pc_chiefs
          `).run(at);
        }
        db.prepare(`
          INSERT OR IGNORE INTO org_buyers(user_id, created_at)
          SELECT chief_user_id, ? FROM pc_routing WHERE chief_user_id IS NOT NULL
        `).run(at);
        if (hasTable('pc_chiefs')) {
          db.prepare(`
            INSERT OR IGNORE INTO pc_chiefs(user_id, created_at)
            SELECT user_id, created_at FROM org_buyers
          `).run();
        }
        db.prepare(`
          INSERT OR IGNORE INTO org_project_managers(user_id, created_at)
          SELECT id, ? FROM users WHERE club_office='项管'
        `).run(at);
        db.prepare("INSERT INTO org_duties_meta(key, value) VALUES('seeded_v1', ?)").run(at);
      }

      db.exec(`
        DROP VIEW IF EXISTS pc_effective_team_leads;
        DROP VIEW IF EXISTS pc_effective_chiefs;
        DROP VIEW IF EXISTS task_effective_team_leads;

        CREATE VIEW pc_effective_team_leads AS
          SELECT a.team_id, a.user_id
          FROM pc_team_approvers a
          JOIN pc_team_approver_overrides o ON o.team_id = a.team_id
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
          UNION
          SELECT l.team_id, l.user_id
          FROM org_team_leaders l
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = l.user_id AND d.listed = 0)
            AND NOT EXISTS (
              SELECT 1 FROM pc_team_approvers a2
              JOIN pc_team_approver_overrides o2 ON o2.team_id = a2.team_id
              WHERE a2.team_id = l.team_id
                AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d2 WHERE d2.user_id = a2.user_id AND d2.listed = 0)
            );

        CREATE VIEW pc_effective_chiefs AS
          SELECT a.user_id
          FROM pc_chief_approvers a
          WHERE EXISTS (SELECT 1 FROM pc_chief_override WHERE id = 1 AND enabled = 1)
            AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
          UNION
          SELECT b.user_id
          FROM org_buyers b
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = b.user_id AND d.listed = 0)
            AND NOT (
              EXISTS (SELECT 1 FROM pc_chief_override WHERE id = 1 AND enabled = 1)
              AND EXISTS (
                SELECT 1 FROM pc_chief_approvers a2
                WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d2 WHERE d2.user_id = a2.user_id AND d2.listed = 0)
              )
            );

        CREATE VIEW task_effective_team_leads AS
          SELECT a.team_id, a.user_id
          FROM task_team_leaders a
          JOIN task_team_leader_overrides o ON o.team_id = a.team_id
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
          UNION
          SELECT l.team_id, l.user_id
          FROM org_team_leaders l
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = l.user_id AND d.listed = 0)
            AND NOT EXISTS (
              SELECT 1 FROM task_team_leaders a2
              JOIN task_team_leader_overrides o2 ON o2.team_id = a2.team_id
              WHERE a2.team_id = l.team_id
                AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d2 WHERE d2.user_id = a2.user_id AND d2.listed = 0)
            );

        DROP TRIGGER IF EXISTS org_sync_pc_assign_insert;
        DROP TRIGGER IF EXISTS org_sync_pc_assign_update;
        DROP TRIGGER IF EXISTS org_sync_pc_assign_delete;
        DROP TRIGGER IF EXISTS org_sync_pc_chiefs_insert;
        DROP TRIGGER IF EXISTS org_sync_pc_chiefs_delete;
        DROP TRIGGER IF EXISTS org_sync_club_office_update;

        CREATE TRIGGER org_sync_pc_assign_insert AFTER INSERT ON pc_assignments
        WHEN NEW.team_id <> ''
        BEGIN
          INSERT INTO org_team_leaders(team_id, user_id, created_at)
            SELECT NEW.team_id, NEW.user_id, datetime('now')
            WHERE NEW.role = 'lead'
              AND NOT EXISTS (SELECT 1 FROM org_team_leaders WHERE team_id = NEW.team_id AND user_id = NEW.user_id);
          DELETE FROM org_team_exclusions
            WHERE team_id = NEW.team_id AND user_id = NEW.user_id AND NEW.role IN ('lead', 'member');
          INSERT INTO org_team_members(team_id, user_id, created_at)
            SELECT NEW.team_id, NEW.user_id, datetime('now')
            WHERE NEW.role = 'member'
              AND NOT EXISTS (SELECT 1 FROM org_team_members WHERE team_id = NEW.team_id AND user_id = NEW.user_id);
        END;

        CREATE TRIGGER org_sync_pc_assign_update AFTER UPDATE ON pc_assignments
        BEGIN
          DELETE FROM org_team_leaders
            WHERE OLD.role = 'lead' AND (NEW.role <> 'lead' OR NEW.team_id <> OLD.team_id OR NEW.user_id <> OLD.user_id)
              AND team_id = OLD.team_id AND user_id = OLD.user_id;
          DELETE FROM org_team_members
            WHERE OLD.role = 'member' AND (NEW.role <> 'member' OR NEW.team_id <> OLD.team_id OR NEW.user_id <> OLD.user_id)
              AND team_id = OLD.team_id AND user_id = OLD.user_id;
          INSERT INTO org_team_leaders(team_id, user_id, created_at)
            SELECT NEW.team_id, NEW.user_id, datetime('now')
            WHERE NEW.team_id <> '' AND NEW.role = 'lead'
              AND NOT EXISTS (SELECT 1 FROM org_team_leaders WHERE team_id = NEW.team_id AND user_id = NEW.user_id);
          DELETE FROM org_team_exclusions
            WHERE NEW.team_id <> '' AND NEW.role IN ('lead', 'member')
              AND team_id = NEW.team_id AND user_id = NEW.user_id;
          INSERT INTO org_team_members(team_id, user_id, created_at)
            SELECT NEW.team_id, NEW.user_id, datetime('now')
            WHERE NEW.team_id <> '' AND NEW.role = 'member'
              AND NOT EXISTS (SELECT 1 FROM org_team_members WHERE team_id = NEW.team_id AND user_id = NEW.user_id);
        END;

        CREATE TRIGGER org_sync_pc_assign_delete AFTER DELETE ON pc_assignments
        BEGIN
          DELETE FROM org_team_leaders WHERE OLD.role = 'lead' AND team_id = OLD.team_id AND user_id = OLD.user_id;
          DELETE FROM org_team_members WHERE OLD.role = 'member' AND team_id = OLD.team_id AND user_id = OLD.user_id;
        END;

        CREATE TRIGGER org_sync_pc_chiefs_insert AFTER INSERT ON pc_chiefs
        BEGIN
          INSERT INTO org_buyers(user_id, created_at)
            SELECT NEW.user_id, COALESCE(NULLIF(NEW.created_at, ''), datetime('now'))
            WHERE NOT EXISTS (SELECT 1 FROM org_buyers WHERE user_id = NEW.user_id);
        END;

        CREATE TRIGGER org_sync_pc_chiefs_delete AFTER DELETE ON pc_chiefs
        BEGIN
          DELETE FROM org_buyers WHERE user_id = OLD.user_id;
        END;

        CREATE TRIGGER org_sync_club_office_update AFTER UPDATE OF club_office ON users
        BEGIN
          DELETE FROM org_project_managers WHERE OLD.club_office = '项管' AND NEW.club_office <> '项管' AND user_id = OLD.id;
          INSERT INTO org_project_managers(user_id, created_at)
            SELECT NEW.id, datetime('now')
            WHERE NEW.club_office = '项管'
              AND NOT EXISTS (SELECT 1 FROM org_project_managers WHERE user_id = NEW.id);
        END;
      `);

      db.prepare("INSERT OR REPLACE INTO org_duties_meta(key, value) VALUES('schema_v2', ?)").run(at);
    };

    if (db.isTransaction) applySchemaAndSeed();
    else runTx(applySchemaAndSeed);
  }

  if (!hasRelation('pc_effective_cnc_managers')) {
    const createCncView = () => {
      db.exec(`
        DROP VIEW IF EXISTS pc_effective_cnc_managers;
        CREATE VIEW pc_effective_cnc_managers AS
          SELECT a.user_id
          FROM pc_cnc_approvers a
          WHERE EXISTS (SELECT 1 FROM pc_cnc_override WHERE id = 1 AND enabled = 1)
            AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
          UNION
          SELECT c.user_id
          FROM org_cnc_managers c
          WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = c.user_id AND d.listed = 0)
            AND NOT (
              EXISTS (SELECT 1 FROM pc_cnc_override WHERE id = 1 AND enabled = 1)
              AND EXISTS (
                SELECT 1 FROM pc_cnc_approvers a2
                WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d2 WHERE d2.user_id = a2.user_id AND d2.listed = 0)
              )
            );
      `);
    };
    if (db.isTransaction) createCncView();
    else runTx(createCncView);
  }
}

ensureOrgDutiesInitialized();

export function ensureTeamByName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed.length > 100) return null;
  const id = 'fs-' + createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  const existing = db.prepare('SELECT id FROM pc_teams WHERE id=? OR name=? ORDER BY (id=?) DESC LIMIT 1').get(id, trimmed, id);
  if (existing) return existing.id;
  db.prepare('INSERT INTO pc_teams(id, name) VALUES(?, ?)').run(id, trimmed);
  return id;
}

export function syncOrgTeamsFromDirectory() {
  if (!hasTable('feishu_directory_members')) return;
  const rows = db.prepare("SELECT DISTINCT departments FROM feishu_directory_members WHERE listed=1 AND departments<>''").all();
  if (!rows.length) return;
  const names = new Set();
  for (const row of rows) {
    for (const dept of parseDepartments(row.departments)) names.add(dept);
  }
  if (!names.size) return;
  const known = new Set(db.prepare("SELECT name FROM pc_teams WHERE name<>''").all().map(r => r.name));
  const missing = [...names].filter(n => !known.has(n));
  if (!missing.length) return;
  if (db.isTransaction) {
    for (const name of missing) ensureTeamByName(name);
    return;
  }
  runTx(() => {
    for (const name of missing) ensureTeamByName(name);
  });
}

function isDirectoryRemoved(userId) {
  if (!hasTable('feishu_directory_members')) return false;
  const row = db.prepare('SELECT listed FROM feishu_directory_members WHERE user_id=?').get(userId);
  return Boolean(row && row.listed === 0);
}

export function isFullSiteAdmin(user) {
  if (!user || user.bitLearner) return false;
  return Boolean(user.superAdmin || (user.role === 'admin' && !user.personalOnly));
}

export function canManageAllDuties(user) {
  return Boolean(user && canManageDuties(user));
}

export function userLedOrgTeamIds(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return [];
  const rows = db.prepare(`
    SELECT t.id, t.name
    FROM org_team_leaders l
    JOIN pc_teams t ON t.id = l.team_id
    WHERE l.user_id = ? AND t.id <> ''
  `).all(userId);
  return sortTeamRows(rows).map(r => r.id);
}

export function leadsOrgTeam(userId, teamId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || !teamId || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_team_leaders WHERE team_id=? AND user_id=? LIMIT 1').get(teamId, userId));
}

export function canAccessDutiesAdmin(user) {
  if (!user || user.personalOnly || user.bitLearner) return false;
  if (isFullSiteAdmin(user) || canManageAllDuties(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

export function isOrgProjectManager(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(
    db.prepare('SELECT 1 FROM org_project_managers WHERE user_id=? LIMIT 1').get(userId) ||
    db.prepare("SELECT 1 FROM users WHERE id=? AND club_office='项管' LIMIT 1").get(userId)
  );
}

export function isProjectManagerDuty(user) {
  if (!user || user.personalOnly) return false;
  return isFullSiteAdmin(user) || isOrgProjectManager(user.id);
}

export function isOrgBuyer(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_buyers WHERE user_id=? LIMIT 1').get(userId));
}

export function isOrgCncManager(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_cnc_managers WHERE user_id=? LIMIT 1').get(userId));
}

/**
 * 统一从管理后台读取用户所属组（默认以管理后台指定与移除为准，兼容飞书通讯录未排除归属）。
 */
export function getOrgUserTeams(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return [];
  const teams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
  if (!teams.length) return [];
  const teamByName = new Map(teams.map(t => [t.name, t.id]));
  const excluded = new Set(
    db.prepare('SELECT team_id FROM org_team_exclusions WHERE user_id=?').all(userId).map(r => r.team_id)
  );
  const joined = new Set();

  for (const r of db.prepare('SELECT team_id FROM org_team_leaders WHERE user_id=?').all(userId)) {
    joined.add(r.team_id);
  }
  for (const r of db.prepare('SELECT team_id FROM org_team_members WHERE user_id=?').all(userId)) {
    joined.add(r.team_id);
  }
  if (hasTable('feishu_directory_members')) {
    const dir = db.prepare('SELECT departments, listed FROM feishu_directory_members WHERE user_id=?').get(userId);
    if (dir && dir.listed === 1) {
      for (const deptName of parseDepartments(dir.departments)) {
        const tid = teamByName.get(deptName);
        if (tid && !excluded.has(tid)) joined.add(tid);
      }
    }
  }
  return teams.filter(t => joined.has(t.id));
}

export function getOrgUserTeamIds(userId) {
  return getOrgUserTeams(userId).map(t => t.id);
}

export function getOrgUserGroupNames(userId) {
  return getOrgUserTeams(userId).map(t => t.name);
}

function syncLegacyChiefRoutingFromOrg() {
  const first = db.prepare(`
    SELECT u.id AS userId
    FROM org_buyers b
    JOIN users u ON u.id = b.user_id
    ORDER BY COALESCE(NULLIF(u.display_name,''), u.username), u.id
    LIMIT 1
  `).get();
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE id=1').run(first ? first.userId : null);
}

export function getAdminDutiesPayload(actor) {
  syncOrgTeamsFromDirectory();
  const fullAdmin = canManageAllDuties(actor) || isFullSiteAdmin(actor);
  const canEditAll = canManageAllDuties(actor);
  const myLedIds = new Set(userLedOrgTeamIds(actor.id));
  if (!fullAdmin && !myLedIds.size) {
    fail(403, '需要管理员或组长权限。');
  }

  const allTeams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
  const visibleTeams = fullAdmin ? allTeams : allTeams.filter(t => myLedIds.has(t.id));
  const teamByName = new Map(allTeams.map(t => [t.name, t.id]));

  const rawMembers = roleMemberList();
  const memberById = new Map();
  for (const m of rawMembers) {
    memberById.set(m.id, {
      id: m.id,
      username: m.username,
      name: (m.name && m.name.trim()) ? m.name.trim() : m.username,
      departments: m.departments || '',
      clubOffice: m.clubOffice || '',
      directoryPending: Boolean(m.directoryPending),
    });
  }

  const dirRows = hasTable('feishu_directory_members')
    ? db.prepare('SELECT user_id AS userId, departments, listed FROM feishu_directory_members').all()
    : [];
  const dirMap = new Map(dirRows.map(r => [r.userId, {
    listed: r.listed === 1,
    depts: r.listed === 1 ? parseDepartments(r.departments) : [],
  }]));
  const removedUserSet = new Set(dirRows.filter(r => r.listed === 0).map(r => r.userId));

  const leaderRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_leaders').all();
  const explicitMemberRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_members').all();
  const exclusionRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_exclusions').all();

  const excludedPairs = new Set(exclusionRows.map(r => `${r.teamId}:${r.userId}`));
  const explicitPairs = new Set(explicitMemberRows.map(r => `${r.teamId}:${r.userId}`));
  const leadersByTeam = new Map(allTeams.map(t => [t.id, new Set()]));
  const membersByTeam = new Map(allTeams.map(t => [t.id, new Set()]));

  for (const r of leaderRows) {
    if (removedUserSet.has(r.userId) || !leadersByTeam.has(r.teamId) || !memberById.has(r.userId)) continue;
    leadersByTeam.get(r.teamId).add(r.userId);
    membersByTeam.get(r.teamId).add(r.userId);
  }
  for (const r of explicitMemberRows) {
    if (removedUserSet.has(r.userId) || !membersByTeam.has(r.teamId) || !memberById.has(r.userId)) continue;
    membersByTeam.get(r.teamId).add(r.userId);
  }
  for (const userId of memberById.keys()) {
    if (removedUserSet.has(userId)) continue;
    const d = dirMap.get(userId);
    if (d?.listed && d.depts.length) {
      for (const deptName of d.depts) {
        const tid = teamByName.get(deptName);
        if (tid && !excludedPairs.has(`${tid}:${userId}`)) {
          membersByTeam.get(tid)?.add(userId);
        }
      }
    }
  }

  const sortUsers = ids => [...ids]
    .map(uid => memberById.get(uid))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const teamsPayload = visibleTeams.map(team => {
    const lSet = leadersByTeam.get(team.id) || new Set();
    const mSet = membersByTeam.get(team.id) || new Set();
    const canManageThisTeamMembers = canEditAll || myLedIds.has(team.id);
    return {
      id: team.id,
      name: team.name,
      canManageLeaders: canEditAll,
      canManageMembers: canManageThisTeamMembers,
      leaders: sortUsers(lSet).map(u => ({
        userId: u.id,
        username: u.username,
        name: u.name,
        departments: u.departments,
      })),
      members: sortUsers(mSet).map(u => ({
        userId: u.id,
        username: u.username,
        name: u.name,
        departments: u.departments,
        isLeader: lSet.has(u.id),
        isExplicit: explicitPairs.has(`${team.id}:${u.id}`),
      })),
    };
  });

  const buyerIds = new Set(
    db.prepare('SELECT user_id AS userId FROM org_buyers').all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );
  const cncIds = new Set(
    db.prepare('SELECT user_id AS userId FROM org_cnc_managers').all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );
  const pmIds = new Set(
    db.prepare(`
      SELECT user_id AS userId FROM org_project_managers
      UNION
      SELECT id AS userId FROM users WHERE club_office='项管'
    `).all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );

  const personalOnlyUserIds = new Set(
    listAccountAccess()
      .filter(a => a.user?.personalOnly)
      .map(a => a.user.id)
  );
  const activeMembers = [...memberById.values()]
    .filter(u => !removedUserSet.has(u.id) && !personalOnlyUserIds.has(u.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const candidates = activeMembers.map(u => ({
    id: u.id,
    username: u.username,
    name: u.name,
    departments: u.departments,
    directoryPending: u.directoryPending,
  }));

  const assignedUserIds = new Set([...buyerIds, ...cncIds, ...pmIds]);
  for (const lSet of leadersByTeam.values()) {
    for (const uid of lSet) assignedUserIds.add(uid);
  }
  for (const mSet of membersByTeam.values()) {
    for (const uid of mSet) assignedUserIds.add(uid);
  }
  for (const u of activeMembers) {
    if (u.clubOffice) assignedUserIds.add(u.id);
  }
  if (hasTable('pc_cainiao_managers')) {
    for (const r of db.prepare('SELECT user_id AS userId FROM pc_cainiao_managers').all()) {
      if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
    }
  }
  if (hasTable('pc_assignments')) {
    for (const r of db.prepare("SELECT user_id AS userId FROM pc_assignments WHERE role='storekeeper'").all()) {
      if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
    }
  }
  for (const viewName of ['pc_effective_team_leads', 'pc_effective_chiefs', 'pc_effective_cnc_managers', 'task_effective_team_leads']) {
    if (hasRelation(viewName)) {
      for (const r of db.prepare(`SELECT user_id AS userId FROM ${viewName}`).all()) {
        if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
      }
    }
  }

  const unassigned = activeMembers
    .filter(u => !assignedUserIds.has(u.id))
    .map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
      directoryPending: u.directoryPending,
    }));

  return {
    canManageAll: canEditAll,
    isLeaderOnly: !fullAdmin,
    rosterEnabled,
    teams: teamsPayload,
    buyers: fullAdmin ? sortUsers(buyerIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    cncManagers: fullAdmin ? sortUsers(cncIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    projectManagers: fullAdmin ? sortUsers(pmIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    unassigned,
    candidates,
  };
}

function parsePositiveInt(val, label) {
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < 1) fail(400, `${label}无效。`);
  return n;
}

function parseRequiredText(val, label, maxLen) {
  if (typeof val !== 'string') fail(400, `${label}无效。`);
  const s = val.trim();
  if (!s || s.length > maxLen || s.includes('\0')) fail(400, `${label}无效。`);
  return s;
}

function hasAnyAssignedDuty(userId) {
  syncOrgTeamsFromDirectory();
  if (getOrgUserTeamIds(userId).length > 0) return true;
  if (isOrgBuyer(userId) || isOrgCncManager(userId) || isOrgProjectManager(userId)) return true;
  if (db.prepare("SELECT 1 FROM users WHERE id=? AND club_office<>'' LIMIT 1").get(userId)) return true;
  if (hasTable('pc_cainiao_managers') && db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=? LIMIT 1').get(userId)) return true;
  if (hasTable('pc_assignments') && db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(userId)) return true;
  for (const viewName of ['pc_effective_team_leads', 'pc_effective_chiefs', 'pc_effective_cnc_managers', 'task_effective_team_leads']) {
    if (hasRelation(viewName) && db.prepare(`SELECT 1 FROM ${viewName} WHERE user_id=? LIMIT 1`).get(userId)) return true;
  }
  return false;
}

function requireAssignableMember(userId, expectUnassigned = false) {
  requireRoleMember(userId);
  if (isDirectoryRemoved(userId)) {
    fail(409, '该成员已移出飞书通讯录，无法分配职务。');
  }
  if (getAccountAccess(userId)?.user?.personalOnly) {
    fail(409, '个人工作台账号无法分配团队职务。');
  }
  if (expectUnassigned && hasAnyAssignedDuty(userId)) {
    fail(409, '该成员已被分配其他职务，请刷新后查看最新状态。');
  }
}

export function mutateAdminDuties(actor, input) {
  if (!actor || actor.personalOnly) fail(403, '个人工作台账号无权修改团队职务。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || '').trim();
  const expectUnassigned = input.expectUnassigned === true;
  const canEditAll = canManageAllDuties(actor);

  return runTx(() => {
    const at = now();

    if (action === 'create_team') {
      if (!canEditAll) fail(403, '只有管理员可以新建组别。');
      if (rosterEnabled) fail(409, '当前组别由飞书同步维护。');
      const name = parseRequiredText(input.name, '组别名称', 100);
      const rawId = input.id != null && String(input.id).trim() ? String(input.id).trim() : randomUUID();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawId)) {
        fail(400, '组别标识只能包含小写字母、数字、短横线或下划线。');
      }
      if (db.prepare('SELECT 1 FROM pc_teams WHERE id=? OR name=?').get(rawId, name)) {
        fail(409, '该组别已存在。');
      }
      db.prepare('INSERT INTO pc_teams(id, name) VALUES(?, ?)').run(rawId, name);
      return { ok: true, team: { id: rawId, name } };
    }

    if (action === 'add_leader' || action === 'remove_leader') {
      if (!canEditAll) fail(403, '只有管理员可以指定或移除组长。');
      const teamId = parseRequiredText(input.teamId, '组别', 64);
      const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
      if (!teamRow) fail(404, '找不到目标组别。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_leader') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_team_leaders WHERE team_id=? AND user_id=?').get(teamId, userId));
        const wasExplicitMember = Boolean(db.prepare('SELECT 1 FROM org_team_members WHERE team_id=? AND user_id=?').get(teamId, userId));
        db.prepare('INSERT OR IGNORE INTO org_team_leaders(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        db.prepare('DELETE FROM org_team_exclusions WHERE team_id=? AND user_id=?').run(teamId, userId);
        const existingPcRole = db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role;
        if (existingPcRole !== 'storekeeper') {
          db.prepare(`
            INSERT INTO pc_assignments(user_id, team_id, role) VALUES(?, ?, 'lead')
            ON CONFLICT(user_id, team_id) DO UPDATE SET role='lead'
          `).run(userId, teamId);
        }
        if (wasExplicitMember) {
          db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        }
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_leader_added',
            title: `你被任命为「${teamRow.name}」组长`,
            body: `${actorName} 任命你担任「${teamRow.name}」组长（可管理本组任务、采购初审及成员，且建群无数量限制）`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_team_leaders WHERE team_id=? AND user_id=?').run(teamId, userId).changes > 0;
        db.prepare("DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role='lead'").run(userId, teamId);
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_leader_removed',
            title: `你的「${teamRow.name}」组长职务已移除`,
            body: `${actorName} 移除了你的「${teamRow.name}」组长职务`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_member' || action === 'remove_member') {
      const teamId = parseRequiredText(input.teamId, '组别', 64);
      const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
      if (!teamRow) fail(404, '找不到目标组别。');
      if (!canEditAll && !leadsOrgTeam(actor?.id, teamId)) {
        fail(403, '只有管理员或本组组长可以指定本组组员。');
      }
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_member') {
        requireAssignableMember(userId, expectUnassigned);
        const alreadyIn = getOrgUserTeamIds(userId).includes(teamId);
        db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        db.prepare('DELETE FROM org_team_exclusions WHERE team_id=? AND user_id=?').run(teamId, userId);
        const existingPcRole = db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role;
        if (!existingPcRole) {
          db.prepare("INSERT OR IGNORE INTO pc_assignments(user_id, team_id, role) VALUES(?, ?, 'member')").run(userId, teamId);
        }
        if (!alreadyIn) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_member_added',
            title: `你已加入「${teamRow.name}」`,
            body: `${actorName} 将你分配至「${teamRow.name}」组员名单`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      } else {
        if (leadsOrgTeam(userId, teamId)) {
          fail(409, '请先移除组长身份，再移出本组。');
        }
        const wasIn = getOrgUserTeamIds(userId).includes(teamId);
        db.prepare('DELETE FROM org_team_members WHERE team_id=? AND user_id=?').run(teamId, userId);
        if (hasTable('task_team_members')) {
          db.prepare('DELETE FROM task_team_members WHERE team_id=? AND user_id=?').run(teamId, userId);
        }
        db.prepare("DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role='member'").run(userId, teamId);
        db.prepare('INSERT OR IGNORE INTO org_team_exclusions(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        if (wasIn) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_member_removed',
            title: `你已被移出「${teamRow.name}」`,
            body: `${actorName} 将你从「${teamRow.name}」组员名单中移除`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_buyer' || action === 'remove_buyer') {
      if (!canEditAll) fail(403, '只有管理员可以指定采购职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_buyer') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_buyers WHERE user_id=?').get(userId));
        db.prepare('INSERT OR IGNORE INTO org_buyers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        if (hasTable('pc_chiefs')) {
          db.prepare('INSERT OR IGNORE INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(userId, at);
        }
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_buyer_added',
            title: '你被任命为采购负责人',
            body: `${actorName} 将你指派为采购负责人`,
            linkUrl: '/procurement/#inbox',
            actor,
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_buyers WHERE user_id=?').run(userId).changes > 0;
        if (hasTable('pc_chiefs')) {
          db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(userId);
        }
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_buyer_removed',
            title: '你的采购负责人职务已移除',
            body: `${actorName} 移除了你的采购负责人职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      syncLegacyChiefRoutingFromOrg();
      return { ok: true };
    }

    if (action === 'add_cnc' || action === 'remove_cnc') {
      if (!canEditAll) fail(403, '只有管理员可以指定 CNC 职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_cnc') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_cnc_managers WHERE user_id=?').get(userId));
        db.prepare('INSERT OR IGNORE INTO org_cnc_managers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_cnc_added',
            title: '你被任命为 CNC 负责人',
            body: `${actorName} 将你指派为 CNC 负责人，负责 CNC 加工审批与加工推进`,
            linkUrl: '/procurement/#inbox',
            actor,
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_cnc_managers WHERE user_id=?').run(userId).changes > 0;
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_cnc_removed',
            title: '你的 CNC 负责人职务已移除',
            body: `${actorName} 移除了你的 CNC 负责人职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_pm' || action === 'remove_pm') {
      if (!canEditAll) fail(403, '只有管理员可以指定项管职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_pm') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = isOrgProjectManager(userId);
        db.prepare('INSERT OR IGNORE INTO org_project_managers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        db.prepare("UPDATE users SET club_office='项管' WHERE id=? AND club_office=''").run(userId);
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_pm_added',
            title: '你被任命为项管（项目管理员）',
            body: `${actorName} 将你指派为项管职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      } else {
        const existed = isOrgProjectManager(userId);
        db.prepare('DELETE FROM org_project_managers WHERE user_id=?').run(userId);
        db.prepare("UPDATE users SET club_office='' WHERE id=? AND club_office='项管'").run(userId);
        if (existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_pm_removed',
            title: '你的项管职务已移除',
            body: `${actorName} 移除了你的项管职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      return { ok: true };
    }

    fail(400, '不支持的职务操作。');
  });
}

export function mutateProcurementApproverOverride(actor, input) {
  if (!canManageAllDuties(actor)) fail(403, '只有管理员可以单独指定采购审批人。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const scope = String(input.scope || '').trim();
  const action = String(input.action || '').trim();
  const at = now();

  if (scope === 'team') {
    const teamId = parseRequiredText(input.teamId, '车组', 64);
    const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
    if (!teamRow) fail(404, '找不到目标车组。');
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
    const notifyTeamDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_team_approver_added',
          title: `你被指定为「${teamRow.name}」采购初审人`,
          body: `${actorName} 将你设为「${teamRow.name}」的采购审批组长`,
          linkUrl: '/procurement/#inbox',
          actor,
          meta: { teamId, teamName: teamRow.name },
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_team_approver_removed',
          title: `你的「${teamRow.name}」采购初审职务已调整`,
          body: `${actorName} 调整了「${teamRow.name}」的采购审批人名单`,
          linkUrl: '/procurement/',
          actor,
          meta: { teamId, teamName: teamRow.name },
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_team_approvers WHERE team_id=?').run(teamId);
      db.prepare('DELETE FROM pc_team_approver_overrides WHERE team_id=?').run(teamId);
      notifyTeamDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const alreadyOverridden = Boolean(db.prepare('SELECT 1 FROM pc_team_approver_overrides WHERE team_id=?').get(teamId));
      if (action === 'set' || !alreadyOverridden) {
        if (action === 'set') db.prepare('DELETE FROM pc_team_approvers WHERE team_id=?').run(teamId);
        db.prepare(`
          INSERT INTO pc_team_approver_overrides(team_id, updated_at) VALUES(?, ?)
          ON CONFLICT(team_id) DO UPDATE SET updated_at=excluded.updated_at
        `).run(teamId, at);
      } else {
        db.prepare('UPDATE pc_team_approver_overrides SET updated_at=? WHERE team_id=?').run(at, teamId);
      }
      db.prepare('INSERT OR IGNORE INTO pc_team_approvers(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
      notifyTeamDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_team_approvers WHERE team_id=? AND user_id=?').run(teamId, userId);
      const remaining = db.prepare('SELECT 1 FROM pc_team_approvers WHERE team_id=? LIMIT 1').get(teamId);
      if (!remaining) {
        db.prepare('DELETE FROM pc_team_approver_overrides WHERE team_id=?').run(teamId);
      }
      notifyTeamDiff();
      return { ok: true };
    }
    fail(400, '不支持的车组审批操作。');
  }

  if (scope === 'chief') {
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_chiefs').all().map(r => r.user_id));
    const notifyChiefDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_chiefs').all().map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_chief_approver_added',
          title: '你被指定为采购终审负责人',
          body: `${actorName} 将你设为采购终审审批人`,
          linkUrl: '/procurement/#inbox',
          actor,
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_chief_approver_removed',
          title: '你的采购终审负责人职务已调整',
          body: `${actorName} 调整了采购终审审批人名单`,
          linkUrl: '/procurement/',
          actor,
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_chief_approvers').run();
      db.prepare('UPDATE pc_chief_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      notifyChiefDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const enabled = Boolean(db.prepare('SELECT enabled FROM pc_chief_override WHERE id=1').get()?.enabled);
      if (action === 'set' || !enabled) {
        if (action === 'set') db.prepare('DELETE FROM pc_chief_approvers').run();
        db.prepare('UPDATE pc_chief_override SET enabled=1, updated_at=? WHERE id=1').run(at);
      } else {
        db.prepare('UPDATE pc_chief_override SET updated_at=? WHERE id=1').run(at);
      }
      db.prepare('INSERT OR IGNORE INTO pc_chief_approvers(user_id, created_at) VALUES(?, ?)').run(userId, at);
      notifyChiefDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_chief_approvers WHERE user_id=?').run(userId);
      const remaining = db.prepare('SELECT 1 FROM pc_chief_approvers LIMIT 1').get();
      if (!remaining) {
        db.prepare('UPDATE pc_chief_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      }
      notifyChiefDiff();
      return { ok: true };
    }
    fail(400, '不支持的采购审批操作。');
  }

  if (scope === 'cnc') {
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_cnc_managers').all().map(r => r.user_id));
    const notifyCncDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_cnc_managers').all().map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_cnc_approver_added',
          title: '你被指定为 CNC 审批负责人',
          body: `${actorName} 将你设为 CNC 加工审批与加工负责人`,
          linkUrl: '/procurement/#inbox',
          actor,
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_cnc_approver_removed',
          title: '你的 CNC 审批负责人职务已调整',
          body: `${actorName} 调整了 CNC 审批负责人名单`,
          linkUrl: '/procurement/',
          actor,
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_cnc_approvers').run();
      db.prepare('UPDATE pc_cnc_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      notifyCncDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const enabled = Boolean(db.prepare('SELECT enabled FROM pc_cnc_override WHERE id=1').get()?.enabled);
      if (action === 'set' || !enabled) {
        if (action === 'set') db.prepare('DELETE FROM pc_cnc_approvers').run();
        db.prepare('UPDATE pc_cnc_override SET enabled=1, updated_at=? WHERE id=1').run(at);
      } else {
        db.prepare('UPDATE pc_cnc_override SET updated_at=? WHERE id=1').run(at);
      }
      db.prepare('INSERT OR IGNORE INTO pc_cnc_approvers(user_id, created_at) VALUES(?, ?)').run(userId, at);
      notifyCncDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_cnc_approvers WHERE user_id=?').run(userId);
      const remaining = db.prepare('SELECT 1 FROM pc_cnc_approvers LIMIT 1').get();
      if (!remaining) {
        db.prepare('UPDATE pc_cnc_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      }
      notifyCncDiff();
      return { ok: true };
    }
    fail(400, '不支持的 CNC 审批操作。');
  }

  fail(400, '不支持的单独指定范围。');
}

export function mutateTaskLeaderOverride(actor, input) {
  if (!canManageAllDuties(actor) && !isFullSiteAdmin(actor)) fail(403, '只有管理员可以单独指定任务负责人。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const teamId = parseRequiredText(input.teamId, '组别', 64);
  const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
  if (!teamRow) fail(404, '找不到目标组别。');
  const action = String(input.action || '').trim();
  const at = now();
  const prevEffective = new Set(db.prepare('SELECT user_id FROM task_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
  const notifyTaskLeadDiff = () => {
    const nextEffective = new Set(db.prepare('SELECT user_id FROM task_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
    const added = [...nextEffective].filter(id => !prevEffective.has(id));
    const removed = [...prevEffective].filter(id => !nextEffective.has(id));
    const actorName = getUserDisplayName(actor);
    if (added.length) {
      createNotification({
        recipients: added,
        category: 'duty',
        eventType: 'duty_task_leader_added',
        title: `你被指定为「${teamRow.name}」任务负责人`,
        body: `${actorName} 将你设为「${teamRow.name}」的任务审核与下达负责人`,
        linkUrl: '/tasks/',
        actor,
        meta: { teamId, teamName: teamRow.name },
        at,
      });
    }
    if (removed.length) {
      createNotification({
        recipients: removed,
        category: 'duty',
        eventType: 'duty_task_leader_removed',
        title: `你的「${teamRow.name}」任务负责人职务已调整`,
        body: `${actorName} 调整了「${teamRow.name}」的任务负责人名单`,
        linkUrl: '/tasks/',
        actor,
        meta: { teamId, teamName: teamRow.name },
        at,
      });
    }
  };

  if (action === 'reset_leader_override') {
    db.prepare('DELETE FROM task_team_leaders WHERE team_id=?').run(teamId);
    db.prepare('DELETE FROM task_team_leader_overrides WHERE team_id=?').run(teamId);
    notifyTaskLeadDiff();
    return { ok: true };
  }
  if (action === 'set_leader_override' || action === 'add_leader_override') {
    const userId = parsePositiveInt(input.userId, '账号编号');
    requireRoleMember(userId);
    const alreadyOverridden = Boolean(db.prepare('SELECT 1 FROM task_team_leader_overrides WHERE team_id=?').get(teamId));
    if (action === 'set_leader_override' || !alreadyOverridden) {
      if (action === 'set_leader_override') db.prepare('DELETE FROM task_team_leaders WHERE team_id=?').run(teamId);
      db.prepare(`
        INSERT INTO task_team_leader_overrides(team_id, updated_at) VALUES(?, ?)
        ON CONFLICT(team_id) DO UPDATE SET updated_at=excluded.updated_at
      `).run(teamId, at);
    } else {
      db.prepare('UPDATE task_team_leader_overrides SET updated_at=? WHERE team_id=?').run(at, teamId);
    }
    db.prepare('INSERT OR IGNORE INTO task_team_leaders(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
    notifyTaskLeadDiff();
    return { ok: true };
  }
  if (action === 'remove_leader_override') {
    const userId = parsePositiveInt(input.userId, '账号编号');
    db.prepare('DELETE FROM task_team_leaders WHERE team_id=? AND user_id=?').run(teamId, userId);
    const remaining = db.prepare('SELECT 1 FROM task_team_leaders WHERE team_id=? LIMIT 1').get(teamId);
    if (!remaining) {
      db.prepare('DELETE FROM task_team_leader_overrides WHERE team_id=?').run(teamId);
    }
    notifyTaskLeadDiff();
    return { ok: true };
  }
  fail(400, '不支持的任务负责人单独指定操作。');
}

export function transferOrgDutiesOnClaim(reserved, target) {
  const tablesWithTeam = ['org_team_leaders', 'org_team_members', 'org_team_exclusions', 'pc_team_approvers', 'task_team_leaders'];
  for (const tbl of tablesWithTeam) {
    if (hasTable(tbl)) {
      db.prepare(`INSERT OR IGNORE INTO ${tbl}(team_id, user_id, created_at) SELECT team_id, ?, created_at FROM ${tbl} WHERE user_id=?`).run(target, reserved);
      db.prepare(`DELETE FROM ${tbl} WHERE user_id=?`).run(reserved);
    }
  }
  const tablesUserOnly = ['org_buyers', 'org_cnc_managers', 'org_project_managers', 'pc_chief_approvers', 'pc_cnc_approvers'];
  for (const tbl of tablesUserOnly) {
    if (hasTable(tbl)) {
      db.prepare(`INSERT OR IGNORE INTO ${tbl}(user_id, created_at) SELECT ?, created_at FROM ${tbl} WHERE user_id=?`).run(target, reserved);
      db.prepare(`DELETE FROM ${tbl} WHERE user_id=?`).run(reserved);
    }
  }
}
