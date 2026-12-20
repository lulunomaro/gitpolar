import { randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db, now } from './store.mjs';

const CANONICAL_TEAM_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];
function sortTeamRows(rows) {
  const rank = name => {
    const idx = CANONICAL_TEAM_ORDER.indexOf(name);
    return idx === -1 ? CANONICAL_TEAM_ORDER.length : idx;
  };
  return [...rows].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
}
function ensureTeamTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pc_teams (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    INSERT OR IGNORE INTO pc_teams(id, name)
      SELECT 'mechanical', '机械组'
      WHERE NOT EXISTS (SELECT 1 FROM pc_teams WHERE id='mechanical' OR name='机械组');
    INSERT OR IGNORE INTO pc_teams(id, name) VALUES('', '');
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
  `);
}

const scrypt = promisify(derive);
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,47}$/;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const PAIR_LIMIT = 10;
const IP_LIMIT = 30;
const failuresByPair = new Map();
const failuresByIp = new Map();
const dummyHash = 'scrypt:gitpolar-bit-learner-dummy-salt:' + '00'.repeat(128);
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function text(value, max, label, required = false) {
  const result = value == null ? '' : String(value).trim();
  if (result.length > max || result.includes('\0') || (required && !result)) fail(400, `${label}无效。`);
  return result;
}

function cleanIp(ip) {
  return text(ip || 'unknown', 200, '客户端地址', true);
}

function cleanUsername(username) {
  return String(username ?? '').trim().toLowerCase();
}

function cleanPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 1024) {
    fail(400, '密码长度必须为 8 至 1024 个字符。');
  }
  return password;
}

export function generateBitLearnerPassword(length = 12) {
  const chars = [];
  while (chars.length < length) {
    const bytes = randomBytes(length * 2);
    for (const b of bytes) {
      if (b < 256 - (256 % PASSWORD_ALPHABET.length)) {
        chars.push(PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]);
        if (chars.length >= length) break;
      }
    }
  }
  return chars.join('');
}

function prune(map, key, at = Date.now()) {
  const cutoff = at - LOGIN_WINDOW_MS;
  const values = (map.get(key) || []).filter(value => value > cutoff);
  if (values.length) map.set(key, values);
  else map.delete(key);
  return values;
}

function transaction(work) {
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    if (own) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (own && db.isTransaction) { try { db.exec('ROLLBACK'); } catch {} }
    throw error;
  }
}

export function listAssignableBitTeams() {
  ensureTeamTables();
  const rows = db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all();
  return sortTeamRows(rows);
}

function resolveTeamIds(rawTeams) {
  ensureTeamTables();
  if (rawTeams === undefined || rawTeams === null) return [];
  const items = Array.isArray(rawTeams)
    ? rawTeams
    : typeof rawTeams === 'string'
      ? rawTeams.split(/[、,，;；|\s]+/).filter(Boolean)
      : null;
  if (!items) fail(400, '所属车组格式无效。');
  if (!items.length) return [];
  const teams = listAssignableBitTeams();
  const byId = new Map(teams.map(t => [t.id.toLowerCase(), t.id]));
  const byName = new Map(teams.map(t => [t.name, t.id]));
  const aliases = new Map([
    ['机械', '机械组'],
    ['硬件', '硬件组'],
    ['电控', '电控组'],
    ['算法', '算法组'],
    ['宣运', '宣运组'],
  ]);
  const resolved = [];
  const seen = new Set();
  for (const raw of items) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    const mappedName = aliases.get(token) || token;
    const id = byId.get(token.toLowerCase()) || byName.get(mappedName);
    if (!id) fail(400, `未知的车组或方向：${token}`);
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  }
  return resolved;
}

function teamsForUser(userId) {
  ensureTeamTables();
  const rows = db.prepare(`
    SELECT t.id, t.name
    FROM org_team_members m
    JOIN pc_teams t ON t.id = m.team_id
    WHERE m.user_id = ? AND t.id <> '' AND t.name <> ''
  `).all(userId);
  return sortTeamRows(rows);
}

function replaceUserTeamsTx(userId, teamIds, at) {
  ensureTeamTables();
  db.prepare('DELETE FROM org_team_members WHERE user_id=?').run(userId);
  const insert = db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)');
  const clearExcl = db.prepare('DELETE FROM org_team_exclusions WHERE team_id=? AND user_id=?');
  for (const teamId of teamIds) {
    insert.run(teamId, userId, at);
    clearExcl.run(teamId, userId);
  }
}

function learnerAccountRow(row) {
  if (!row) return null;
  const teams = teamsForUser(row.userId ?? row.id);
  return {
    userId: row.userId ?? row.id,
    username: row.username,
    name: row.name ?? '',
    studentNo: row.studentNo ?? '',
    note: row.note ?? '',
    enabled: Boolean(row.enabled),
    teamIds: teams.map(t => t.id),
    teams,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastLoginAt: row.lastLoginAt ?? null,
  };
}

function publicUser(user, account) {
  return {
    ...user,
    role: 'writer',
    contributor: Boolean(account.enabled),
    personalOnly: false,
    agency: false,
    bitLearner: true,
    studentNo: account.studentNo || '',
    note: account.note || '',
    teamIds: Array.isArray(account.teamIds) ? account.teamIds : [],
    superAdmin: false,
  };
}

export function getBitLearnerAccount(userId) {
  return learnerAccountRow(db.prepare(`
    SELECT b.user_id AS userId, u.username, u.display_name AS name, b.student_no AS studentNo,
      b.note, b.enabled, b.created_by AS createdBy, b.created_at AS createdAt,
      b.updated_at AS updatedAt, b.last_login_at AS lastLoginAt
    FROM bit_learner_accounts b
    JOIN users u ON u.id = b.user_id
    WHERE b.user_id = ?
  `).get(userId));
}

export function isActiveBitLearnerAccount(userId) {
  return Boolean(db.prepare('SELECT 1 FROM bit_learner_accounts WHERE user_id=? AND enabled=1').get(userId));
}

export function listBitLearnerAccounts() {
  return db.prepare(`
    SELECT b.user_id AS userId, u.username, u.display_name AS name, b.student_no AS studentNo,
      b.note, b.enabled, b.created_by AS createdBy, b.created_at AS createdAt,
      b.updated_at AS updatedAt, b.last_login_at AS lastLoginAt
    FROM bit_learner_accounts b
    JOIN users u ON u.id = b.user_id
    ORDER BY b.created_at DESC, b.user_id DESC
  `).all().map(learnerAccountRow);
}

export function findBitLearnerLoginRecord(username) {
  const value = cleanUsername(username);
  if (!value) return null;
  return db.prepare(`
    SELECT u.id, u.username, u.password_hash AS passwordHash, u.display_name AS name,
      b.student_no AS studentNo, b.note, b.enabled, b.user_id AS learnerUserId
    FROM users u
    JOIN bit_learner_accounts b ON b.user_id = u.id
    WHERE lower(u.username) = lower(?)
  `).get(value) || null;
}

export async function bitLearnerPasswordHash(password) {
  const value = cleanPassword(password);
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(value, salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}

export async function checkBitLearnerPassword(password, encoded) {
  const value = typeof password === 'string' && password.length <= 1024 ? password : '';
  const [algorithm, salt, expected] = String(encoded || dummyHash).split(':');
  let actual;
  try { actual = await scrypt(value, salt || 'gitpolar-bit-learner-dummy-salt', 64); }
  catch { return false; }
  const saved = /^[0-9a-f]+$/i.test(expected || '') ? Buffer.from(expected, 'hex') : Buffer.alloc(0);
  return algorithm === 'scrypt' && actual.length === saved.length && timingSafeEqual(actual, saved);
}

async function disconnectLearnerStreams(userId) {
  try {
    const notifications = await import('./notifications.mjs');
    notifications.disconnectUserNotificationStreams(userId);
  } catch {}
}

export async function createBitLearnerAccount({
  username,
  name = '',
  studentNo = '',
  note = '',
  teamIds = [],
  password,
  createdBy = null,
}) {
  const login = cleanUsername(username);
  if (!USERNAME_PATTERN.test(login)) {
    fail(400, '账号名只能包含小写字母、数字、连字符和下划线，长度为 3 至 48 个字符。');
  }
  const displayName = text(name, 100, '姓名 / 显示名称');
  const cleanStudentNo = text(studentNo, 64, '学号');
  const cleanNote = text(note, 200, '备注');
  const cleanTeams = resolveTeamIds(teamIds);
  const encoded = await bitLearnerPasswordHash(password);

  const userId = transaction(() => {
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(login)) {
      fail(409, '账号名已被使用。');
    }
    const at = now();
    const user = db.prepare(`
      INSERT INTO users(username, password_hash, display_name, role, created_at, feishu_read_only, club_office)
      VALUES(?, ?, ?, 'writer', ?, 0, '')
    `).run(login, encoded, displayName, at);
    const id = Number(user.lastInsertRowid);
    db.prepare(`
      INSERT INTO bit_learner_accounts(user_id, student_no, note, enabled, created_by, created_at, updated_at)
      VALUES(?, ?, ?, 1, ?, ?, ?)
    `).run(id, cleanStudentNo, cleanNote, createdBy || null, at, at);
    db.prepare(`
      INSERT OR IGNORE INTO personal_workspaces(user_id, open_id, tenant_key, created_at)
      VALUES(?, ?, 'bit-learner', ?)
    `).run(id, `bit-learner:${id}`, at);
    replaceUserTeamsTx(id, cleanTeams, at);
    return id;
  });
  return getBitLearnerAccount(userId);
}

export async function createBitLearnerAccountsBatch(entries, { createdBy = null } = {}) {
  if (!Array.isArray(entries) || !entries.length) fail(400, '请至少提供一条学习队员账号信息。');
  if (entries.length > 200) fail(400, '单次批量配发最多支持 200 个账号。');
  const created = [];
  const errors = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i] && typeof entries[i] === 'object' ? entries[i] : {};
    const rawPassword = typeof item.password === 'string' && item.password.length ? item.password : generateBitLearnerPassword(12);
    try {
      const account = await createBitLearnerAccount({
        username: item.username,
        name: item.name ?? '',
        studentNo: item.studentNo ?? '',
        note: item.note ?? '',
        teamIds: item.teamIds ?? item.teams ?? [],
        password: rawPassword,
        createdBy,
      });
      created.push({ account, plaintextPassword: rawPassword });
    } catch (error) {
      errors.push({
        index: i,
        username: String(item.username ?? '').trim(),
        error: error.message || '创建失败。',
      });
    }
  }
  return { created, errors };
}

export async function updateBitLearnerAccount(userId, { name, studentNo, note, teamIds, enabled } = {}) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1 || !getBitLearnerAccount(id)) {
    fail(404, '找不到北理学习队员账号。');
  }
  if (name !== undefined && typeof name !== 'string') fail(400, '姓名 / 显示名称无效。');
  if (studentNo !== undefined && typeof studentNo !== 'string') fail(400, '学号无效。');
  if (note !== undefined && typeof note !== 'string') fail(400, '备注无效。');
  if (enabled !== undefined && typeof enabled !== 'boolean') fail(400, '账号状态无效。');
  const cleanTeams = teamIds !== undefined ? resolveTeamIds(teamIds) : undefined;
  const disabled = enabled === false;

  transaction(() => {
    const at = now();
    db.prepare(`
      UPDATE users
      SET display_name = COALESCE(?, display_name), role = 'writer', feishu_read_only = 0, club_office = ''
      WHERE id = ?
    `).run(name === undefined ? null : text(name, 100, '姓名 / 显示名称'), id);
    db.prepare(`
      UPDATE bit_learner_accounts
      SET student_no = COALESCE(?, student_no),
          note = COALESCE(?, note),
          enabled = COALESCE(?, enabled),
          updated_at = ?
      WHERE user_id = ?
    `).run(
      studentNo === undefined ? null : text(studentNo, 64, '学号'),
      note === undefined ? null : text(note, 200, '备注'),
      enabled === undefined ? null : Number(enabled),
      at,
      id
    );
    if (cleanTeams !== undefined) {
      replaceUserTeamsTx(id, cleanTeams, at);
    }
    if (disabled) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
    }
  });
  if (disabled) await disconnectLearnerStreams(id);
  return getBitLearnerAccount(id);
}

export async function resetBitLearnerPassword(userId, password) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1 || !getBitLearnerAccount(id)) {
    fail(404, '找不到北理学习队员账号。');
  }
  const encoded = await bitLearnerPasswordHash(password);
  transaction(() => {
    db.prepare("UPDATE users SET password_hash=?, role='writer', feishu_read_only=0, club_office='' WHERE id=?").run(encoded, id);
    db.prepare('UPDATE bit_learner_accounts SET updated_at=? WHERE user_id=?').run(now(), id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
  });
  await disconnectLearnerStreams(id);
  return { ok: true, credentialsRevoked: true };
}

export function recordBitLearnerLogin(userId) {
  const at = now();
  db.prepare('UPDATE bit_learner_accounts SET last_login_at=?, updated_at=? WHERE user_id=?').run(at, at, userId);
}

export function checkBitLearnerLoginLimit(ip, username) {
  const address = cleanIp(ip), login = cleanUsername(username), at = Date.now();
  const pair = prune(failuresByPair, `${address}\0${login}`, at);
  const byIp = prune(failuresByIp, address, at);
  const values = pair.length >= PAIR_LIMIT ? pair : byIp.length >= IP_LIMIT ? byIp : [];
  if (!values.length) return { allowed: true, retryAfter: 0 };
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + LOGIN_WINDOW_MS - at) / 1000)) };
}

export function recordBitLearnerLoginFailure(ip, username) {
  const address = cleanIp(ip), login = cleanUsername(username), at = Date.now();
  const pairKey = `${address}\0${login}`;
  const pair = prune(failuresByPair, pairKey, at);
  const byIp = prune(failuresByIp, address, at);
  pair.push(at);
  byIp.push(at);
  failuresByPair.set(pairKey, pair);
  failuresByIp.set(address, byIp);
}

export function clearBitLearnerLoginFailures(ip, username) {
  failuresByPair.delete(`${cleanIp(ip)}\0${cleanUsername(username)}`);
}

export function toBitLearnerUser(user, account) {
  return publicUser(user, account);
}
