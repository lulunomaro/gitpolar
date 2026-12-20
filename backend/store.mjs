import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dataRoot, dbPath } from './config.mjs';
import { prepareFeishuAccounts } from './feishu-access.mjs';
mkdirSync(dataRoot, { recursive: true });
export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout=5000');
// Concurrent starters can hold read locks while both try to enable WAL. Retry the mode switch outside a transaction.
const deadline = Date.now() + 5000;
for (;;) {
  try { db.exec('PRAGMA journal_mode=WAL'); break; }
  catch (error) {
    if ((error.errcode & 255) !== 5 || Date.now() >= deadline) throw error;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
db.exec(`
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT, github_id INTEGER UNIQUE, display_name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK(role IN ('admin','writer','reader')), created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS agency_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    company TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  );
  CREATE TABLE IF NOT EXISTS bit_learner_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    student_no TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  );
  CREATE TABLE IF NOT EXISTS personal_workspaces (
    user_id INTEGER PRIMARY KEY REFERENCES users(id), open_id TEXT NOT NULL UNIQUE, tenant_key TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspace_files (
    user_id INTEGER NOT NULL REFERENCES personal_workspaces(user_id), path TEXT NOT NULL,
    object_id TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(user_id,path)
  );
  CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, created_at TEXT NOT NULL, last_used TEXT);
  CREATE TABLE IF NOT EXISTS repos (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL, creator_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'creating');
  CREATE TABLE IF NOT EXISTS repo_forks (repo_id TEXT PRIMARY KEY REFERENCES repos(id), parent_id TEXT NOT NULL REFERENCES repos(id), root_id TEXT NOT NULL REFERENCES repos(id));
  CREATE TABLE IF NOT EXISTS lfs_objects (repo_id TEXT NOT NULL REFERENCES repos(id), oid TEXT NOT NULL, size INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repo_id,oid));
  CREATE TABLE IF NOT EXISTS locks (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id), path TEXT NOT NULL, owner_id INTEGER NOT NULL REFERENCES users(id), locked_at TEXT NOT NULL, UNIQUE(repo_id,path));
  CREATE TABLE IF NOT EXISTS issues (id INTEGER PRIMARY KEY, number INTEGER NOT NULL, repo_id TEXT NOT NULL REFERENCES repos(id), author_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, UNIQUE(repo_id,number));
  CREATE TABLE IF NOT EXISTS preferences (user_id INTEGER NOT NULL REFERENCES users(id), repo_id TEXT NOT NULL REFERENCES repos(id), kind TEXT NOT NULL CHECK(kind IN ('star','watch')), PRIMARY KEY(user_id,repo_id,kind));
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
`);
// Recheck under the write lock when two workers upgrade an existing database together.
export function ensureColumn(table, column, definition) {
  const exists = () => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
  if (exists()) return;
  if (db.isTransaction) {
    if (!exists()) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!exists()) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch {} }
    throw error;
  }
}
ensureColumn('users', 'club_office', "TEXT NOT NULL DEFAULT '' CHECK(club_office IN ('','项管','社长','副社长'))");
ensureColumn('sessions', 'provider', "TEXT NOT NULL DEFAULT 'local'");
ensureColumn('repos', 'kind', "TEXT NOT NULL DEFAULT 'files'");
ensureColumn('repos', 'group_name', "TEXT NOT NULL DEFAULT ''");
ensureColumn('issues', 'completion', "TEXT NOT NULL DEFAULT 'todo' CHECK(completion IN ('todo','in_progress','done','deferred'))");
ensureColumn('issues', 'completed_at', 'TEXT');
ensureColumn('issues', 'completed_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
export const now = () => new Date().toISOString();
db.exec(`CREATE TABLE IF NOT EXISTS site_permission_setup (
    id INTEGER PRIMARY KEY CHECK(id=1), user_id INTEGER NOT NULL REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS site_super_admins (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  previous_role TEXT NOT NULL CHECK(previous_role IN ('reader','writer'))
);
  CREATE TABLE IF NOT EXISTS pc_chiefs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT ''
);
  CREATE TABLE IF NOT EXISTS pc_cainiao_managers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT ''
);
  CREATE VIEW IF NOT EXISTS site_administrators AS
    SELECT user_id FROM site_permission_setup UNION SELECT user_id FROM site_super_admins`);
export const hasSuperAdminPolicy = () => Boolean(db.prepare('SELECT 1 FROM site_administrators LIMIT 1').get());
export const siteMaintainerId = () => db.prepare('SELECT user_id FROM site_permission_setup WHERE id=1').get()?.user_id;
const accounts = prepareFeishuAccounts(db, ensureColumn);
export const getAccountAccess = accounts.get;
export const listAccountAccess = accounts.list;
export const getUser = id => getAccountAccess(id)?.user;
export const userCount = () => db.prepare('SELECT count(*) AS n FROM users').get().n;
export const repository = name => db.prepare("SELECT * FROM repos WHERE name=? AND status='ready'").get(name);
