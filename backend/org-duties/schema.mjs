import { createHash } from 'node:crypto';
import { db, now } from '../store.mjs';
import { runTx } from '../core/tx.mjs';
import { ensureOrgCoreTables } from '../core/schema-org.mjs';

export const CANONICAL_TEAM_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];

export function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

export function hasRelation(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=?").get(name));
}

export function parseDepartments(raw) {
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

export function ensureOrgDutiesInitialized() {
  ensureOrgCoreTables();
  db.exec(`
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

    runTx(applySchemaAndSeed);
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
    runTx(createCncView);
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
  runTx(() => {
    for (const name of missing) ensureTeamByName(name);
  });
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
