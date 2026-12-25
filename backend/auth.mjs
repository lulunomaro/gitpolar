import { randomBytes, createHash, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db, getAccountAccess, getUser, userCount, now } from './store.mjs';
import { cookieName, sessionSeconds, authProvider, personalWorkspacesEnabled } from './config.mjs';
import { requestOrigin, sharesHttpHostname } from './request-origin.mjs';
import { getAgencyAccount, isActiveAgencyAccount, toAgencyUser } from './agency.mjs';
import { getBitLearnerAccount, isActiveBitLearnerAccount, toBitLearnerUser } from './bit-learner.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';
export const hash = text => createHash('sha256').update(text).digest('hex');
export const random = () => randomBytes(32).toString('base64url');
export const MCP_INTERNAL_AUTH = Symbol('gitpolar.mcpInternalAuth');
const scrypt = promisify(derive);
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };
export const cookie = (req, key) => req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(`${key}=`))?.slice(key.length+1);
export const cookies = (req, key) => (req.headers.cookie || '').split(';').map(s=>s.trim()).filter(s=>s.startsWith(`${key}=`)).map(s=>s.slice(key.length+1)).filter(Boolean);
export const setCookie = (key, value, seconds) => `${key}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${requestOrigin().protocol === 'https:' && !sharesHttpHostname() ? '; Secure' : ''}`;
export const encodeContentFilename = name => encodeURIComponent(String(name || 'download').replace(/[\r\n\0]/g, '').trim() || 'download')
  .replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export function contentDisposition(type, name, fallbackBase = 'download') {
  const clean = String(name || fallbackBase).replace(/[\r\n\0]/g, '').trim() || fallbackBase;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot).replace(/[^\w.-]/g, '') : '';
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || (fallbackBase + ext);
  return `${type}; filename*=UTF-8''${encodeContentFilename(clean)}; filename="${ascii}"`;
}
export async function passwordHash(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 1024) fail(400, '密码长度必须为 10 至 1024 个字符。');
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}
export async function checkPassword(password, encoded) {
  if (typeof password !== 'string' || password.length > 1024 || !encoded) return false;
  const [, salt, expected] = encoded.split(':');
  const actual = await scrypt(password, salt, 64);
  const saved = Buffer.from(expected, 'hex');
  return actual.length === saved.length && timingSafeEqual(actual, saved);
}
export async function createUser({ username, password, role = 'writer', name = '' }, setup = false) {
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(username || '')) fail(400, '用户名只能包含小写字母、数字、连字符和下划线。');
  if (!['admin','writer','reader'].includes(role)) fail(400, '无效的角色。');
  const encoded = await passwordHash(password);
  // Check after password hashing as two initial setup requests may overlap.
  if (setup && userCount()) fail(409, 'gitpolar 已完成初始化。');
  if (db.prepare('SELECT id FROM users WHERE username=?').get(username)) fail(409, '用户名已被使用。');
  const result = db.prepare('INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only) VALUES(?,?,?,?,?,?)').run(username,encoded,String(name).slice(0,100),setup?'admin':role,now(),Number(!setup && role === 'reader'));
  return getUser(Number(result.lastInsertRowid));
}
export function newSession(res, user, provider = 'local', secret = random()) {
  if (provider === 'feishu' && (user.personalOnly || user.superAdmin && !db.prepare('SELECT 1 FROM feishu_identities WHERE user_id=?').get(user.id))) provider = 'feishu-personal';
  db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
  db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(hash(secret),user.id,Date.now()+sessionSeconds*1000,provider);
  res.setHeader('Set-Cookie',setCookie(cookieName,secret,sessionSeconds));
}
export function redeliverFeishuSession(req, res, userId, secret) {
  const session = db.prepare("SELECT expires FROM sessions WHERE hash=? AND user_id=? AND provider IN ('feishu','feishu-personal') AND expires>?").get(hash(secret), userId, Date.now());
  if (!session) return false;
  if (cookie(req, cookieName) !== secret) res.setHeader('Set-Cookie', setCookie(cookieName, secret, Math.ceil((session.expires-Date.now())/1000)));
  return true;
}
function resolveCookieSession(req, {includePersonal = false} = {}) {
  const nowMs = Date.now();
  for (const secret of cookies(req, cookieName)) {
    const record = db.prepare('SELECT user_id,provider FROM sessions WHERE hash=? AND expires>?').get(hash(secret), nowMs);
    if (!record) continue;
    if (record.provider === 'feishu' || record.provider === 'feishu-personal') {
      const account = getAccountAccess(record.user_id);
      if (!account) continue;
      const {user} = account;
      if (record.provider === 'feishu-personal' && !personalWorkspacesEnabled) continue;
      // A personal cookie can enter the team only by a current directory match or a site appointment.
      if (account.feishuTeam && (record.provider === 'feishu' || account.directoryEligible || user.superAdmin)) {
        return {user, secret};
      }
      if (includePersonal && personalWorkspacesEnabled && account.hasWorkspace && account.feishuVerified) {
        return {user:{...user, contributor:false, personalOnly:true}, secret};
      }
      continue;
    }
    if (record.provider === 'agency') {
      if (!includePersonal || !isActiveAgencyAccount(record.user_id)) continue;
      const account = getAgencyAccount(record.user_id);
      const user = getUser(record.user_id);
      if (account && user) return {user:toAgencyUser(user, account), secret};
      continue;
    }
    if (record.provider === 'bit-learner') {
      if (!isActiveBitLearnerAccount(record.user_id)) continue;
      const account = getBitLearnerAccount(record.user_id);
      const user = getUser(record.user_id);
      if (account && user) return {user:toBitLearnerUser(user, account), secret};
      continue;
    }
    if (authProvider !== 'feishu') {
      const user = getUser(record.user_id);
      if (user) return {user, secret};
    }
  }
  return null;
}
export function authenticate(req, {includePersonal = false, recordUsage = true} = {}) {
  const internalMcp = req?.[MCP_INTERNAL_AUTH];
  if (internalMcp?.user) {
    if (!includePersonal && (internalMcp.user.personalOnly || internalMcp.user.agency)) return null;
    return { user: internalMcp.user, token: true, mcp: true };
  }
  const authorization = req.headers.authorization || '';
  let token, username;
  if (authorization.startsWith('Bearer ')) token = authorization.slice(7);
  else if (authorization.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6),'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    username = decoded.slice(0,colon); token = colon >= 0 ? decoded.slice(colon+1) : '';
  }
  if (token && /^(?:gpu|gpp|gpd)_mcp_/.test(token.trim())) {
    return null;
  }
  if (token) {
    const record = db.prepare('SELECT id,user_id FROM tokens WHERE hash=?').get(hash(token));
    const account = record && getAccountAccess(record.user_id);
    const user = account?.user;
    const bitAccount = record && getBitLearnerAccount(record.user_id);
    if (bitAccount) {
      if (user && bitAccount.enabled && (!username || user.username.toLowerCase() === username.toLowerCase())) {
        if (recordUsage) db.prepare('UPDATE tokens SET last_used=? WHERE id=?').run(now(),record.id);
        return { user: toBitLearnerUser(user, bitAccount), token: true };
      }
    } else if (user && !getAgencyAccount(record.user_id) && (authProvider !== 'feishu' || account.feishuTeam) && (!username || user.username.toLowerCase() === username.toLowerCase())) {
      if (recordUsage) db.prepare('UPDATE tokens SET last_used=? WHERE id=?').run(now(),record.id);
      return { user, token: true };
    }
  }
  const found = resolveCookieSession(req, {includePersonal});
  return found ? {user: found.user, token: false} : null;
}
// The web UI checks /api/session when a browser opens the site. Re-send the
// cookie even on a read-only visit so a lost renewal response can be retried.
export function restoreBrowserSession(req, res) {
  const authorization = req.headers.authorization || '';
  if (authorization.startsWith('Bearer ') || authorization.startsWith('Basic ')) {
    const auth = authenticate(req, {includePersonal: true});
    if (auth?.token) return auth;
  }
  const found = resolveCookieSession(req, {includePersonal: true});
  if (!found?.user) return null;

  const {user, secret} = found;
  const digest = hash(secret);
  const nowMs = Date.now();
  const nextExpiry = nowMs + sessionSeconds * 1000;
  let session = db.prepare('SELECT expires FROM sessions WHERE hash=? AND expires>?').get(digest, nowMs);
  if (!session) return null;
  if (nextExpiry - session.expires >= 24 * 60 * 60 * 1000) {
    session = db.prepare(`
      UPDATE sessions SET expires=MAX(expires, ?) WHERE hash=? AND expires>? RETURNING expires
    `).get(nextExpiry, digest, nowMs);
    if (!session) return null;
  }
  const secondsLeft = Math.ceil((session.expires - nowMs) / 1000);
  res.setHeader('Set-Cookie', setCookie(cookieName, secret, secondsLeft));
  return {user, token: false};
}
export function requireAuth(req, res, write = false, admin = false, git = false) {
  const auth = authenticate(req);
  if (!auth || (git && !auth.token)) { if (git) res.setHeader('WWW-Authenticate','Basic realm="gitpolar", charset="UTF-8"'); fail(401,git?'访问 Git 和 LFS 时请使用 gitpolar 访问令牌。':'请登录或使用 gitpolar 访问令牌。'); }
  if (admin && auth.mcp) fail(403, '个人 MCP 令牌已物理隔离站点管理后台权限。');
  if (write && auth.user.role === 'reader') fail(403,'此账号只有读取权限。');
  if (admin && !isFullSiteAdmin(auth.user)) fail(403,'需要管理员权限。');
  if (write && !git && !auth.token && req.headers.origin !== requestOrigin().origin) fail(403,'请求来源与 APP_ORIGIN 配置不一致。');
  return auth.user;
}
export function requireOrigin(req) { if (req.headers.origin !== requestOrigin().origin) fail(403,'请求来源与 APP_ORIGIN 配置不一致。'); }
export async function body(req, max = 512 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > max) fail(413,'请求内容过大。'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { fail(400,'请求内容不是有效的 JSON。'); }
}
export function json(res, data, status = 200) { res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data)); }
export function newToken(userId, name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100) fail(400,'请输入令牌名称，最长 100 个字符。');
  const token = `gitpolar_${random()}`, id = randomBytes(12).toString('hex');
  db.prepare('INSERT INTO tokens(id,hash,user_id,name,created_at) VALUES(?,?,?,?,?)').run(id,hash(token),userId,name.trim(),now());
  return { id,token,name:name.trim() };
}
