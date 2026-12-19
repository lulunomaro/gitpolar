import { randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db, getUser, now } from './store.mjs';

const scrypt = promisify(derive);
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,47}$/;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const PAIR_LIMIT = 10;
const IP_LIMIT = 30;
const failuresByPair = new Map();
const failuresByIp = new Map();
const dummyHash = 'scrypt:gitpolar-agency-dummy-salt:' + '00'.repeat(128);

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
  const value = String(username ?? '').trim().toLowerCase();
  return value;
}

function cleanPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 1024) {
    fail(400, '密码长度必须为 10 至 1024 个字符。');
  }
  return password;
}

function prune(map, key, at = Date.now()) {
  const cutoff = at - LOGIN_WINDOW_MS;
  const values = (map.get(key) || []).filter(value => value > cutoff);
  if (values.length) map.set(key, values);
  else map.delete(key);
  return values;
}

function agencyAccountRow(row) {
  if (!row) return null;
  return {
    userId: row.userId ?? row.id,
    username: row.username,
    name: row.name ?? '',
    company: row.company ?? '',
    enabled: Boolean(row.enabled),
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastLoginAt: row.lastLoginAt ?? null,
  };
}

function publicUser(user, account) {
  return {
    ...user,
    role: 'reader',
    contributor: false,
    personalOnly: true,
    agency: true,
    company: account.company || '',
    superAdmin: false,
  };
}

export function getAgencyAccount(userId) {
  return agencyAccountRow(db.prepare(`
    SELECT a.user_id AS userId,u.username,u.display_name AS name,a.company,a.enabled,
      a.created_by AS createdBy,a.created_at AS createdAt,a.updated_at AS updatedAt,a.last_login_at AS lastLoginAt
    FROM agency_accounts a JOIN users u ON u.id=a.user_id WHERE a.user_id=?
  `).get(userId));
}

export function isActiveAgencyAccount(userId) {
  return Boolean(db.prepare('SELECT 1 FROM agency_accounts WHERE user_id=? AND enabled=1').get(userId));
}

export function listAgencyAccounts() {
  return db.prepare(`
    SELECT a.user_id AS userId,u.username,u.display_name AS name,a.company,a.enabled,
      a.created_by AS createdBy,a.created_at AS createdAt,a.updated_at AS updatedAt,a.last_login_at AS lastLoginAt
    FROM agency_accounts a JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC,a.user_id DESC
  `).all().map(agencyAccountRow);
}

export function findAgencyLoginRecord(username) {
  const value = cleanUsername(username);
  if (!value) return null;
  return db.prepare(`
    SELECT u.id,u.username,u.password_hash AS passwordHash,u.display_name AS name,
      a.company,a.enabled,a.user_id AS agencyUserId
    FROM users u JOIN agency_accounts a ON a.user_id=u.id
    WHERE lower(u.username)=lower(?)
  `).get(value) || null;
}

export async function passwordHash(password) {
  const value = cleanPassword(password);
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(value, salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}

export async function checkAgencyPassword(password, encoded) {
  const value = typeof password === 'string' && password.length <= 1024 ? password : '';
  const [algorithm, salt, expected] = String(encoded || dummyHash).split(':');
  let actual;
  try { actual = await scrypt(value, salt || 'gitpolar-agency-dummy-salt', 64); }
  catch { return false; }
  const saved = /^[0-9a-f]+$/i.test(expected || '') ? Buffer.from(expected, 'hex') : Buffer.alloc(0);
  return algorithm === 'scrypt' && actual.length === saved.length && timingSafeEqual(actual, saved);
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

async function disconnectAgencyStreams(userId) {
  try {
    const notifications = await import('./notifications.mjs');
    notifications.disconnectUserNotificationStreams(userId);
  } catch {}
}

async function revokeAgencyCredentials(userId) {
  transaction(() => {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(userId);
  });
  await disconnectAgencyStreams(userId);
}

export async function createAgencyAccount({ username, name = '', company = '', password, createdBy = null }) {
  const login = cleanUsername(username);
  if (!USERNAME_PATTERN.test(login)) fail(400, '账号名只能包含小写字母、数字、连字符和下划线，长度为 3 至 48 个字符。');
  const displayName = text(name, 100, '显示名称');
  const companyName = text(company, 200, '公司名称');
  const encoded = await passwordHash(password);
  const result = transaction(() => {
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(login)) fail(409, '账号名已被使用。');
    const at = now();
    const user = db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,1)`).run(login, encoded, displayName, 'reader', at);
    const userId = Number(user.lastInsertRowid);
    db.prepare(`INSERT INTO agency_accounts(user_id,company,enabled,created_by,created_at,updated_at)
      VALUES(?,?,1,?,?,?)`).run(userId, companyName, createdBy || null, at, at);
    return userId;
  });
  return getAgencyAccount(result);
}

export async function updateAgencyAccount(userId, { name, company, enabled } = {}) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1 || !getAgencyAccount(id)) fail(404, '找不到公司代理账号。');
  if (name !== undefined && typeof name !== 'string') fail(400, '显示名称无效。');
  if (company !== undefined && typeof company !== 'string') fail(400, '公司名称无效。');
  if (enabled !== undefined && typeof enabled !== 'boolean') fail(400, '账号状态无效。');
  const disabled = enabled === false;
  transaction(() => {
    const at = now();
    db.prepare(`UPDATE users SET display_name=COALESCE(?,display_name),role='reader',feishu_read_only=1 WHERE id=?`)
      .run(name === undefined ? null : text(name, 100, '显示名称'), id);
    db.prepare(`UPDATE agency_accounts SET company=COALESCE(?,company),enabled=COALESCE(?,enabled),updated_at=? WHERE user_id=?`)
      .run(company === undefined ? null : text(company, 200, '公司名称'), enabled === undefined ? null : Number(enabled), at, id);
    if (disabled) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
    }
  });
  if (disabled) await disconnectAgencyStreams(id);
  return getAgencyAccount(id);
}

export async function resetAgencyPassword(userId, password) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1 || !getAgencyAccount(id)) fail(404, '找不到公司代理账号。');
  const encoded = await passwordHash(password);
  transaction(() => {
    db.prepare('UPDATE users SET password_hash=?,role=\'reader\',feishu_read_only=1 WHERE id=?').run(encoded, id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
  });
  await disconnectAgencyStreams(id);
  return {ok: true, credentialsRevoked: true};
}

export function recordAgencyLogin(userId) {
  const at = now();
  db.prepare('UPDATE agency_accounts SET last_login_at=?,updated_at=? WHERE user_id=?').run(at, at, userId);
}

export function checkAgencyLoginLimit(ip, username) {
  const address = cleanIp(ip), login = cleanUsername(username), at = Date.now();
  const pair = prune(failuresByPair, `${address}\0${login}`, at);
  const byIp = prune(failuresByIp, address, at);
  const values = pair.length >= PAIR_LIMIT ? pair : byIp.length >= IP_LIMIT ? byIp : [];
  if (!values.length) return {allowed: true, retryAfter: 0};
  return {allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + LOGIN_WINDOW_MS - at) / 1000))};
}

export function recordAgencyLoginFailure(ip, username) {
  const address = cleanIp(ip), login = cleanUsername(username), at = Date.now();
  const pairKey = `${address}\0${login}`;
  const pair = prune(failuresByPair, pairKey, at);
  const byIp = prune(failuresByIp, address, at);
  pair.push(at); byIp.push(at);
  failuresByPair.set(pairKey, pair); failuresByIp.set(address, byIp);
}

export function clearAgencyLoginFailures(ip, username) {
  failuresByPair.delete(`${cleanIp(ip)}\0${cleanUsername(username)}`);
}

export function toAgencyUser(user, account) {
  return publicUser(user, account);
}
