/**
 * @file       schema-org.mjs
 * @brief      跨模块共享组织与职责基础表单一事实源（零业务模块依赖）。
 * @note       仅依赖 ../store.mjs 与 ./tx.mjs，打破 auth -> bit-learner -> org-duties 循环依赖；
 *             通过 sqlite_master 实时核验表与哨兵行，既避免重复获取写锁，又兼容单测任意时刻重建/删表。
 */

import { db } from '../store.mjs';
import { runTx } from './tx.mjs';

function hasRoutingTable() {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pc_routing'").get(),
  );
}

function isAdminRoleSchemaReady() {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('pc_chiefs', 'pc_cainiao_managers')`,
    )
    .get();
  return Boolean(row && row.n === 2);
}

/**
 * @brief      仅创建 store.mjs 基础层所需的管理员附属角色表（pc_chiefs / pc_cainiao_managers），
 *             不提前创建 pc_teams / pc_routing 以兼容测试对旧库延迟迁移的模拟。
 */
export function ensureAdminRoleTables() {
  if (isAdminRoleSchemaReady()) return;
  runTx(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pc_chiefs (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS pc_cainiao_managers (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT ''
      );
    `);
    if (hasRoutingTable()) {
      db.exec(`
        INSERT OR IGNORE INTO pc_chiefs(user_id, created_at)
          SELECT chief_user_id, datetime('now')
          FROM pc_routing
          WHERE id = 1 AND chief_user_id IS NOT NULL;
      `);
    }
  });
}

function isOrgCoreSchemaReady() {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM sqlite_master
       WHERE type = 'table'
         AND name IN (
           'pc_teams',
           'pc_assignments',
           'pc_routing',
           'org_team_members',
           'org_team_exclusions',
           'pc_chiefs',
           'pc_cainiao_managers'
         )`,
    )
    .get();
  if (!row || row.n !== 7) return false;
  const blankTeam = db.prepare("SELECT 1 FROM pc_teams WHERE id = ''").get();
  const routingRow = db.prepare('SELECT 1 FROM pc_routing WHERE id = 1').get();
  const unsyncedChief = db
    .prepare(
      `SELECT 1 FROM pc_routing r
       WHERE r.id = 1 AND r.chief_user_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pc_chiefs c WHERE c.user_id = r.chief_user_id)`,
    )
    .get();
  return Boolean(blankTeam && routingRow && !unsyncedChief);
}

/**
 * @brief      幂等创建 7 张跨模块共享组织核心表及必需的默认哨兵行。
 */
export function ensureOrgCoreTables() {
  if (isOrgCoreSchemaReady()) return;
  runTx(() => {
    if (isOrgCoreSchemaReady()) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS pc_teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );
      INSERT OR IGNORE INTO pc_teams(id, name)
        SELECT 'mechanical', '机械组'
        WHERE NOT EXISTS (SELECT 1 FROM pc_teams WHERE id = 'mechanical' OR name = '机械组');
      INSERT OR IGNORE INTO pc_teams(id, name) VALUES('', '');

      CREATE TABLE IF NOT EXISTS pc_assignments (
        user_id INTEGER NOT NULL REFERENCES users(id),
        team_id TEXT NOT NULL REFERENCES pc_teams(id),
        role TEXT NOT NULL CHECK(role IN ('member','lead','buyer','storekeeper')),
        PRIMARY KEY(user_id, team_id)
      );

      CREATE TABLE IF NOT EXISTS pc_routing (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        chief_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      INSERT OR IGNORE INTO pc_routing(id, chief_user_id) VALUES(1, NULL);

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

      CREATE TABLE IF NOT EXISTS pc_chiefs (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT ''
      );
      INSERT OR IGNORE INTO pc_chiefs(user_id, created_at)
        SELECT chief_user_id, datetime('now')
        FROM pc_routing
        WHERE id = 1 AND chief_user_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS pc_cainiao_managers (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT ''
      );
    `);
  });
}
