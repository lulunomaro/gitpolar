/**
 * @file       user-mcp.mjs
 * @brief      Gitpolar 全员个人工作区 MCP 服务（/mcp）与自助令牌管理接口（/api/me/mcp-tokens）。
 * @note       1. 所有已注册并具备访问资格的 Gitpolar 成员（飞书团队成员、北理学习队员、个人工作区成员、采购代理）均可自助签发；
 *             2. 每次调用实时重验绑定账号的网站职务与角色权限，严格受「令牌勾选的 Scopes ∩ 本人网页端实时权限」双重约束；
 *             3. 物理隔离一切修改网站 UI/前后端源码、站点管理后台（/api/admin*）、用户与职务分配、令牌签发及远程固件烧录能力；
 *             4. 串口发送（serial:write）默认不勾选，需用户显式授权且网页端开启「允许 MCP 发送」后方可执行。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { db, getAccountAccess, getUser, now } from './store.mjs';
import { authProvider, personalWorkspacesEnabled } from './config.mjs';
import { requestOrigin } from './request-origin.mjs';
import { HttpError, MCP_INTERNAL_AUTH, authenticate, body, fail, hash, json, requireOrigin } from './auth.mjs';
import { getAgencyAccount, toAgencyUser } from './agency.mjs';
import { getBitLearnerAccount, toBitLearnerUser } from './bit-learner.mjs';
import { getOrgUserTeamIds, isFullSiteAdmin, isProjectManagerDuty, sortTeamRows, userLedOrgTeamIds } from './org-duties.mjs';
import { procurementService } from './procurement.mjs';
import { enqueueUserSerialSend, listUserSerialBridges, readUserSerialBridge } from './serial-bridge.mjs';

export const USER_MCP_ENDPOINT_PATH = '/mcp';
export const USER_MCP_TOKEN_PREFIX = 'gpu_mcp_';

export const USER_MCP_SCOPES = [
  { id: 'tasks:read', group: '任务与协作', label: '任务只读', defaultOn: true, description: '查看任务列表、任务详情、本人待办与各组列表' },
  { id: 'tasks:write', group: '任务与协作', label: '发任务与操作', defaultOn: true, description: '组员提任务、完成任务与评论；组长可下发任务、审核提报任务与编辑管理' },
  { id: 'messages:read', group: '消息与通知', label: '消息与通知只读', defaultOn: true, description: '查看未读通知、站内联系人、私信与群聊历史消息及群接龙' },
  { id: 'messages:write', group: '消息与通知', label: '发消息与群聊接龙', defaultOn: true, description: '发送私信、群聊消息、标记通知已读、创建群聊、发起或参与群接龙' },
  { id: 'procurement:read', group: '采购与仓储', label: '采购与库存只读', defaultOn: true, description: '查询采购单、审批待办、包裹进度、仓库库存与库存配对' },
  { id: 'procurement:write', group: '采购与仓储', label: '发采购与职责操作', defaultOn: true, description: '创建/编辑采购与 CNC 申请；具备组长/采购负责人/CNC/库管职责时可执行审批、物流、询价与入库' },
  { id: 'exams:read', group: '考核与作业', label: '在线考试只读', defaultOn: true, description: '查看考试大厅、试卷详情、本人答卷状态；组长/阅卷人可查看试卷库、待审考卷、阅卷任务与成绩' },
  { id: 'exams:write', group: '考核与作业', label: '发考试、作答与阅卷', defaultOn: true, description: '考生参加考试与代码判题；组长可创建试卷/考试、编题、发布考试、审批考卷及下发/执行阅卷' },
  { id: 'homework:read', group: '考核与作业', label: '作业中心只读', defaultOn: true, description: '查看作业列表、作业详情、本人提交记录及组长/批改人管理视图' },
  { id: 'homework:write', group: '考核与作业', label: '发作业、提交与批改', defaultOn: true, description: '作答/撤回作业、执行批改评分；组长可创建/发布作业、编题、催交与审批' },
  { id: 'issues:read', group: '知识库与问题', label: 'Issue 与问题只读', defaultOn: true, description: '查看站内/仓库 Issue 与各组开发问题经验汇总' },
  { id: 'issues:write', group: '知识库与问题', label: '提 Issue 与开发问题', defaultOn: true, description: '提交与评论 Issue、登记或更新开发问题复盘与解决方案' },
  { id: 'docs:read', group: '知识库与问题', label: '协作文档只读', defaultOn: true, description: '查看各组空间与跨组通用协作文档及结构化数据表' },
  { id: 'docs:write', group: '知识库与问题', label: '编写协作文档', defaultOn: true, description: '新建、编辑、评论、收藏或恢复本人有权限的协作文档与数据表' },
  { id: 'repos:read', group: '仓库与上位机', label: '业务仓库与相册只读', defaultOn: true, description: '浏览站内业务 Git 仓库目录、文件内容、提交历史、合并请求、相册与上位机分支（不含网站自身源码）' },
  { id: 'repos:write', group: '仓库与上位机', label: '业务仓库协作提交', defaultOn: true, description: '在有写权限的业务仓库新建分支、提交代码/文本文件、发起/评审 PR、管理文件锁与相册星标（禁远程烧录）' },
  { id: 'workbench:read', group: '个人空间', label: '个人文件与资料只读', defaultOn: true, description: '查看本人个人文件区列表与文本内容、个人公开资料与自动审批规则' },
  { id: 'workbench:write', group: '个人空间', label: '个人文件与资料维护', defaultOn: true, description: '上传/更新本人个人文件区文件、编辑个人公开资料与本人自动审批开关' },
  { id: 'serial:read', group: '硬件串口', label: '读串口（网页桥接与工位）', defaultOn: true, description: '读取本人在网页 standrobot串口 (/serial/) 共享的实时日志、HEX 数据、StandardRobot++ 姿态/调试帧及配对工位采样' },
  { id: 'serial:write', group: '硬件串口', label: '串口发送（可选 · 默认关闭）', defaultOn: false, optionalHighRisk: true, description: '允许 AI 向本人已连接且允许发送的网页 /serial/ 串口或本人配对工位串口下发文本/HEX 指令（不含固件烧录）' },
];

const ALL_SCOPE_SET = new Set(USER_MCP_SCOPES.map(s => s.id));
const AGENCY_ALLOWED_SCOPES = new Set(['procurement:read', 'procurement:write']);
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_INTERNAL_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOKENS_PER_USER = 20;
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const AUTH_FAIL_LIMIT = 35;
const TOKEN_RATE_WINDOW_MS = 60 * 1000;
const TOKEN_RATE_LIMIT = 180;
const AUDIT_RETENTION_DAYS = 90;

const authFailuresByIp = new Map();
const callsByToken = new Map();

db.exec(`
  CREATE TABLE IF NOT EXISTS user_mcp_tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    name TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    last_used_ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS user_mcp_tokens_user ON user_mcp_tokens(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS user_mcp_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    method TEXT NOT NULL,
    tool_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS user_mcp_audit_user_time ON user_mcp_audit(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS user_mcp_audit_time ON user_mcp_audit(created_at DESC);
`);

function cleanText(value, max, label, required = false) {
  const result = value == null ? '' : String(value).trim();
  if (result.length > max || result.includes('\0') || (required && !result)) {
    fail(400, `${label}无效。`);
  }
  return result;
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function assertObjectArgs(args) {
  if (args == null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) fail(400, '工具参数必须为 JSON 对象。');
  return args;
}

export function availableUserMcpScopes(user) {
  if (user?.agency) {
    return USER_MCP_SCOPES.filter(s => AGENCY_ALLOWED_SCOPES.has(s.id));
  }
  if (user?.personalOnly) {
    return USER_MCP_SCOPES.filter(s => !s.id.startsWith('repos:') && !s.id.startsWith('serial:'));
  }
  return USER_MCP_SCOPES;
}

function normalizeScopesForUser(user, rawScopes, fallbackDefault = true) {
  const allowedList = availableUserMcpScopes(user);
  const allowedSet = new Set(allowedList.map(s => s.id));
  if (rawScopes === undefined && fallbackDefault) {
    return allowedList.filter(s => s.defaultOn).map(s => s.id);
  }
  if (!Array.isArray(rawScopes)) fail(400, '权限范围 scopes 必须为数组。');
  const unique = [...new Set(rawScopes.map(v => String(v || '').trim()).filter(Boolean))];
  if (!unique.length) fail(400, '请至少勾选一项 MCP 权限范围。');
  for (const sc of unique) {
    if (!ALL_SCOPE_SET.has(sc)) fail(400, `未知的 MCP 权限范围：${sc}`);
    if (!allowedSet.has(sc)) fail(403, `当前账号类型不支持授予权限范围：${sc}`);
  }
  return allowedList.map(s => s.id).filter(id => unique.includes(id));
}

function normalizeExpiry({ expiresAt, expiresInDays } = {}) {
  if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
    const days = Number(expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) fail(400, '有效期天数须在 1 至 3650 之间。');
    return new Date(Date.now() + Math.trunc(days) * 24 * 60 * 60 * 1000).toISOString();
  }
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null;
  const parsed = Date.parse(String(expiresAt));
  if (!Number.isFinite(parsed) || parsed <= Date.now()) fail(400, '过期时间必须晚于当前时间。');
  return new Date(parsed).toISOString();
}

function formatTokenRow(row) {
  if (!row) return null;
  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : null;
  const expired = Boolean(expiresMs && Number.isFinite(expiresMs) && expiresMs <= Date.now());
  return {
    id: row.id,
    tokenPrefix: row.token_prefix,
    name: row.name,
    userId: row.user_id,
    scopes: parseJsonArray(row.scopes),
    enabled: Boolean(row.enabled),
    expired,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at || null,
    lastUsedIp: row.last_used_ip || '',
  };
}

export function listUserMcpTokens(userId) {
  return db.prepare(`
    SELECT * FROM user_mcp_tokens
    WHERE user_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(userId).map(formatTokenRow);
}

export function listUserMcpAudit(userId, limit = 30) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30)));
  return db.prepare(`
    SELECT a.id, a.token_id AS tokenId, COALESCE(t.name, '(已撤销)') AS tokenName,
      a.method, a.tool_name AS toolName, a.status, a.detail, a.ip, a.created_at AS createdAt
    FROM user_mcp_audit a
    LEFT JOIN user_mcp_tokens t ON t.id = a.token_id
    WHERE a.user_id = ?
    ORDER BY a.id DESC
    LIMIT ?
  `).all(userId, safeLimit);
}

export function createUserMcpToken(user, { name, scopes, expiresAt, expiresInDays } = {}) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM user_mcp_tokens WHERE user_id=?').get(user.id)?.n || 0;
  if (Number(count) >= MAX_TOKENS_PER_USER) {
    fail(400, `每个账号最多同时保留 ${MAX_TOKENS_PER_USER} 个个人 MCP 令牌，请先撤销不再使用的旧令牌。`);
  }
  const cleanName = cleanText(name, 100, '令牌名称', true);
  const normalizedScopes = normalizeScopesForUser(user, scopes, true);
  const normalizedExpiry = normalizeExpiry({ expiresAt, expiresInDays });
  const id = randomBytes(12).toString('hex');
  const plaintextToken = `${USER_MCP_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenPrefix = `${plaintextToken.slice(0, 14)}…`;
  const at = now();
  db.prepare(`
    INSERT INTO user_mcp_tokens(
      id, hash, token_prefix, name, user_id, scopes, enabled, expires_at, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id, hash(plaintextToken), tokenPrefix, cleanName, user.id,
    JSON.stringify(normalizedScopes), normalizedExpiry, at, at,
  );
  const row = db.prepare('SELECT * FROM user_mcp_tokens WHERE id=?').get(id);
  return {
    tokenRecord: formatTokenRow(row),
    plaintextToken,
  };
}

export function updateUserMcpToken(user, tokenId, patch = {}) {
  const cleanId = String(tokenId || '').trim();
  if (!/^[a-f0-9]{12,64}$/.test(cleanId)) fail(404, '找不到该个人 MCP 令牌。');
  const existing = db.prepare('SELECT * FROM user_mcp_tokens WHERE id=? AND user_id=?').get(cleanId, user.id);
  if (!existing) fail(404, '找不到该个人 MCP 令牌。');
  const nextName = patch.name !== undefined ? cleanText(patch.name, 100, '令牌名称', true) : existing.name;
  const nextScopes = patch.scopes !== undefined
    ? JSON.stringify(normalizeScopesForUser(user, patch.scopes, false))
    : existing.scopes;
  let nextEnabled = existing.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') fail(400, '启用状态须为布尔值。');
    nextEnabled = patch.enabled ? 1 : 0;
  }
  let nextExpiry = existing.expires_at;
  if (patch.expiresAt !== undefined || patch.expiresInDays !== undefined) {
    nextExpiry = normalizeExpiry({ expiresAt: patch.expiresAt, expiresInDays: patch.expiresInDays });
  }
  db.prepare(`
    UPDATE user_mcp_tokens
    SET name=?, scopes=?, enabled=?, expires_at=?, updated_at=?
    WHERE id=? AND user_id=?
  `).run(nextName, nextScopes, nextEnabled, nextExpiry, now(), cleanId, user.id);
  return formatTokenRow(db.prepare('SELECT * FROM user_mcp_tokens WHERE id=?').get(cleanId));
}

export function deleteUserMcpToken(user, tokenId) {
  const cleanId = String(tokenId || '').trim();
  if (!/^[a-f0-9]{12,64}$/.test(cleanId)) fail(404, '找不到该个人 MCP 令牌。');
  const changed = db.prepare('DELETE FROM user_mcp_tokens WHERE id=? AND user_id=?').run(cleanId, user.id).changes;
  if (!changed) fail(404, '找不到该个人 MCP 令牌。');
  return { deleted: true, id: cleanId };
}

function classifyMcpAccountBadge(liveUser, userId) {
  if (liveUser?.agency) {
    return {
      kind: 'agency',
      label: liveUser.company ? `公司代理 · ${liveUser.company}` : '公司代理',
      active: true,
    };
  }
  if (liveUser?.bitLearner) {
    return { kind: 'bit-learner', label: '北理学习队员', active: true };
  }
  if (liveUser?.personalOnly) {
    return { kind: 'personal', label: '个人工作区', active: true };
  }
  if (liveUser) {
    return {
      kind: isFullSiteAdmin(liveUser) ? 'admin' : 'member',
      label: isFullSiteAdmin(liveUser) ? '管理员' : '团队成员',
      active: true,
    };
  }
  const deadAgency = getAgencyAccount(userId);
  if (deadAgency) return { kind: 'agency', label: '公司代理（已停用）', active: false };
  const deadLearner = getBitLearnerAccount(userId);
  if (deadLearner) return { kind: 'bit-learner', label: '北理学习队员（已停用）', active: false };
  return { kind: 'inactive', label: '未激活 / 已停用', active: false };
}

function enrichAdminUserMcpTokenRow(formattedRow, rawUserRow) {
  if (!formattedRow) return null;
  const liveUser = resolveLiveMcpUser(formattedRow.userId);
  const badge = classifyMcpAccountBadge(liveUser, formattedRow.userId);
  const username = rawUserRow?.username || liveUser?.username || `user-${formattedRow.userId}`;
  const userDisplayName = (rawUserRow?.display_name || liveUser?.name || username).trim();
  return {
    ...formattedRow,
    username,
    userDisplayName,
    accountKind: badge.kind,
    accountLabel: badge.label,
    accountActive: badge.active,
  };
}

export function listEligibleUserMcpAccountsAdmin() {
  const rows = db.prepare('SELECT id, username, display_name FROM users ORDER BY id ASC').all();
  const out = [];
  for (const r of rows) {
    const liveUser = resolveLiveMcpUser(r.id);
    if (!liveUser) continue;
    const badge = classifyMcpAccountBadge(liveUser, r.id);
    const allowedScopes = availableUserMcpScopes(liveUser);
    out.push({
      id: r.id,
      username: r.username,
      name: (r.display_name || r.username || '').trim(),
      accountKind: badge.kind,
      accountLabel: badge.label,
      allowedScopeIds: allowedScopes.map(s => s.id),
      defaultScopeIds: allowedScopes.filter(s => s.defaultOn).map(s => s.id),
    });
  }
  return out;
}

export function listAllUserMcpTokensAdmin() {
  return db.prepare(`
    SELECT t.*, u.username, u.display_name
    FROM user_mcp_tokens t
    JOIN users u ON u.id = t.user_id
    ORDER BY t.created_at DESC, t.id DESC
  `).all().map(row => enrichAdminUserMcpTokenRow(formatTokenRow(row), row));
}

export function listAllUserMcpAuditAdmin(limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
  return db.prepare(`
    SELECT a.id, a.token_id AS tokenId,
      COALESCE(t.name, '(已撤销)') AS tokenName,
      COALESCE(t.token_prefix, 'gpu_mcp_…') AS tokenPrefix,
      a.user_id AS userId,
      COALESCE(u.username, '') AS username,
      COALESCE(NULLIF(u.display_name, ''), u.username, '账号 ' || a.user_id) AS userDisplayName,
      a.method, a.tool_name AS toolName, a.status, a.detail, a.ip, a.created_at AS createdAt
    FROM user_mcp_audit a
    LEFT JOIN user_mcp_tokens t ON t.id = a.token_id
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC
    LIMIT ?
  `).all(safeLimit);
}

export function adminCreateUserMcpToken({ userId, name, scopes, expiresAt, expiresInDays } = {}) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) fail(400, '请选择有效的绑定账号。');
  const liveUser = resolveLiveMcpUser(uid);
  if (!liveUser) fail(400, '所选账号不存在、已停用或尚未激活工作区权限。');
  const created = createUserMcpToken(liveUser, { name, scopes, expiresAt, expiresInDays });
  const rawUser = db.prepare('SELECT username, display_name FROM users WHERE id=?').get(uid);
  return {
    plaintextToken: created.plaintextToken,
    tokenRecord: enrichAdminUserMcpTokenRow(created.tokenRecord, rawUser),
  };
}

export function adminUpdateUserMcpToken(tokenId, patch = {}) {
  const cleanId = String(tokenId || '').trim();
  if (!/^[a-f0-9]{12,64}$/.test(cleanId)) fail(404, '找不到该全功能 MCP 令牌。');
  const existing = db.prepare('SELECT * FROM user_mcp_tokens WHERE id=?').get(cleanId);
  if (!existing) fail(404, '找不到该全功能 MCP 令牌。');
  const targetUser = resolveLiveMcpUser(existing.user_id) || getUser(existing.user_id);
  if (!targetUser) fail(404, '找不到该令牌绑定的用户。');
  const updated = updateUserMcpToken(targetUser, cleanId, patch);
  const rawUser = db.prepare('SELECT username, display_name FROM users WHERE id=?').get(existing.user_id);
  return enrichAdminUserMcpTokenRow(updated, rawUser);
}

export function adminDeleteUserMcpToken(tokenId) {
  const cleanId = String(tokenId || '').trim();
  if (!/^[a-f0-9]{12,64}$/.test(cleanId)) fail(404, '找不到该全功能 MCP 令牌。');
  const changed = db.prepare('DELETE FROM user_mcp_tokens WHERE id=?').run(cleanId).changes;
  if (!changed) fail(404, '找不到该全功能 MCP 令牌。');
  return { deleted: true, id: cleanId };
}

export async function userMcpSelfApi(req, res, pathname) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录 Gitpolar 后管理个人 MCP 令牌。');
  if (auth.mcp || auth.token) {
    fail(403, '禁止使用 API 令牌或 MCP 令牌查询、签发或修改个人 MCP 令牌，请使用浏览器登录网页端在「设置 → AI / MCP 接入」中操作。');
  }
  if (!['GET', 'HEAD'].includes(req.method)) requireOrigin(req);
  const user = auth.user;

  if (pathname === '/api/me/mcp-tokens') {
    if (req.method === 'GET') {
      const endpointUrl = new URL(USER_MCP_ENDPOINT_PATH, requestOrigin()).href;
      return json(res, {
        endpointUrl,
        tokenPrefix: USER_MCP_TOKEN_PREFIX,
        scopes: availableUserMcpScopes(user),
        tokens: listUserMcpTokens(user.id),
        recentAudit: listUserMcpAudit(user.id, 25),
      });
    }
    if (req.method === 'POST') {
      const created = createUserMcpToken(user, await body(req));
      return json(res, created, 201);
    }
    fail(405, '不支持此请求方法。');
  }

  const itemMatch = /^\/api\/me\/mcp-tokens\/([a-f0-9]{12,64})$/.exec(pathname);
  if (itemMatch) {
    if (req.method === 'PATCH') {
      return json(res, { tokenRecord: updateUserMcpToken(user, itemMatch[1], await body(req)) });
    }
    if (req.method === 'DELETE') {
      return json(res, deleteUserMcpToken(user, itemMatch[1]));
    }
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到个人 MCP 令牌管理接口。');
}

// ---------------------------------------------------------------------------
// Rate Limiting, Authentication & Real-Time Actor Resolution
// ---------------------------------------------------------------------------

function pruneWindow(map, key, windowMs, at = Date.now()) {
  const cutoff = at - windowMs;
  const values = (map.get(key) || []).filter(ts => ts > cutoff);
  if (values.length) map.set(key, values);
  else map.delete(key);
  return values;
}

function checkIpAuthLimit(ip) {
  const values = pruneWindow(authFailuresByIp, ip, AUTH_FAIL_WINDOW_MS);
  if (values.length >= AUTH_FAIL_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + AUTH_FAIL_WINDOW_MS - Date.now()) / 1000)) };
  }
  return { allowed: true };
}

function recordIpAuthFailure(ip) {
  const at = Date.now();
  const values = pruneWindow(authFailuresByIp, ip, AUTH_FAIL_WINDOW_MS, at);
  values.push(at);
  authFailuresByIp.set(ip, values);
}

function checkTokenRateLimit(tokenId) {
  const at = Date.now();
  const values = pruneWindow(callsByToken, tokenId, TOKEN_RATE_WINDOW_MS, at);
  if (values.length >= TOKEN_RATE_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + TOKEN_RATE_WINDOW_MS - at) / 1000)) };
  }
  values.push(at);
  callsByToken.set(tokenId, values);
  return { allowed: true };
}

function recordAudit(tokenId, userId, method, toolName, status, detail, ip) {
  try {
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM user_mcp_audit WHERE created_at < ?').run(cutoff);
    db.prepare(`
      INSERT INTO user_mcp_audit(token_id, user_id, method, tool_name, status, detail, ip, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tokenId,
      userId,
      String(method || '').slice(0, 64),
      String(toolName || '').slice(0, 80),
      status,
      String(detail || '').slice(0, 240),
      String(ip || '').slice(0, 120),
      now(),
    );
  } catch (err) {
    console.error('user-mcp audit failed:', err.message);
  }
}

function resolveLiveMcpUser(userId) {
  const agency = getAgencyAccount(userId);
  if (agency) {
    if (!agency.enabled) return null;
    const baseUser = getUser(userId);
    return baseUser ? toAgencyUser(baseUser, agency) : null;
  }
  const bitLearner = getBitLearnerAccount(userId);
  if (bitLearner) {
    if (!bitLearner.enabled) return null;
    const acc = getAccountAccess(userId);
    return acc?.user ? toBitLearnerUser(acc.user, bitLearner) : null;
  }
  const acc = getAccountAccess(userId);
  if (!acc?.user) return null;
  if (authProvider === 'feishu') {
    if (acc.feishuTeam) return acc.user;
    if (personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified) {
      return { ...acc.user, contributor: false, personalOnly: true };
    }
    return null;
  }
  return acc.user;
}

function authenticateUserMcpRequest(req, res, ip) {
  const failLimit = checkIpAuthLimit(ip);
  if (!failLimit.allowed) {
    res.setHeader('Retry-After', String(failLimit.retryAfter));
    fail(429, '无效个人 MCP 令牌尝试过于频繁，请稍后再试。');
  }
  const authHeader = String(req.headers.authorization || '').trim();
  if (!authHeader.startsWith(`Bearer ${USER_MCP_TOKEN_PREFIX}`)) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-user-mcp"');
    fail(401, `缺少有效的个人 MCP Bearer 令牌（请在「设置 → AI / MCP 接入」生成 ${USER_MCP_TOKEN_PREFIX} 令牌）。`);
  }
  const rawToken = authHeader.slice('Bearer '.length).trim();
  const record = db.prepare('SELECT * FROM user_mcp_tokens WHERE hash=?').get(hash(rawToken));
  if (!record || !record.enabled) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-user-mcp"');
    fail(401, '个人 MCP 令牌无效或已被停用/撤销。');
  }
  if (record.expires_at) {
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      recordIpAuthFailure(ip);
      res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-user-mcp"');
      fail(401, '个人 MCP 令牌已过期，请前往网站重新生成。');
    }
  }
  const user = resolveLiveMcpUser(record.user_id);
  if (!user) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-user-mcp"');
    fail(401, '个人 MCP 令牌绑定的账号已停用或已失去工作区访问资格。');
  }
  const rate = checkTokenRateLimit(record.id);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfter));
    fail(429, '个人 MCP 请求过于频繁，请稍后重试。');
  }
  const at = now();
  db.prepare('UPDATE user_mcp_tokens SET last_used_at=?, last_used_ip=? WHERE id=?')
    .run(at, String(ip).slice(0, 120), record.id);

  // Intersect stored scopes with live allowed scopes for current account classification
  const allowedNow = new Set(availableUserMcpScopes(user).map(s => s.id));
  const activeScopes = new Set(parseJsonArray(record.scopes).filter(s => allowedNow.has(s)));

  return {
    tokenId: record.id,
    tokenName: record.name,
    scopes: activeScopes,
    user,
    ip,
  };
}

// ---------------------------------------------------------------------------
// Hard-Isolated In-Process API Dispatcher
// ---------------------------------------------------------------------------

const FORBIDDEN_INTERNAL_PATTERNS = [
  /^\/api\/admin(?:\/|$)/i,
  /^\/api\/users(?:\/|$)/i,
  /^\/api\/tokens(?:\/|$)/i,
  /^\/api\/me\/mcp-tokens(?:\/|$)/i,
  /^\/api\/setup(?:\/|$)/i,
  /^\/api\/login(?:\/|$)/i,
  /^\/api\/logout(?:\/|$)/i,
  /^\/api\/feishu-cli(?:\/|$)/i,
  /^\/api\/events(?:\/|$)/i,
  /^\/api\/notifications\/stream(?:\/|$)/i,
  /^\/api\/serial\/bridge(?:\/|$)/i,
  /^\/api\/tasks\/roster(?:\/|$)/i,
  /^\/api\/tasks\/feishu-projects(?:\/|$)/i,
  /^\/api\/firmware\/(?:initialize|teams|station)(?:\/|$)/i,
];

function assertSafeInternalRoute(method, pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/api/') || pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) {
    fail(403, '非法的内部 API 路径。');
  }
  for (const rx of FORBIDDEN_INTERNAL_PATTERNS) {
    if (rx.test(pathname)) {
      fail(403, '安全拦截：个人 MCP 已物理隔离站点管理、账号职务分配与令牌系统。');
    }
  }
  if (pathname === '/api/firmware/access' && method !== 'GET') {
    fail(403, '安全拦截：个人 MCP 不允许修改固件权限分配。');
  }
}

class MemoryApiResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = new Map();
    this.headersSent = false;
    this.chunks = [];
    this.totalBytes = 0;
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  getHeader(name) {
    return this.headers.get(String(name).toLowerCase());
  }

  removeHeader(name) {
    this.headers.delete(String(name).toLowerCase());
  }

  writeHead(statusCode, headers) {
    this.statusCode = Number(statusCode) || 200;
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        this.setHeader(k, v);
      }
    }
    this.headersSent = true;
    return this;
  }

  _write(chunk, encoding, callback) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    this.totalBytes += buf.length;
    if (this.totalBytes > MAX_INTERNAL_RESPONSE_BYTES) {
      callback(new HttpError(413, '目标资源体积超过 MCP 单次读取上限（4 MiB），请在网页端直接下载。'));
      return;
    }
    this.headersSent = true;
    this.chunks.push(buf);
    callback();
  }

  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      return super.end(chunk);
    }
    return super.end(chunk, encoding, cb);
  }
}

async function invokeInternalApi(ctx, runtime, { method = 'GET', pathname, query = {}, jsonBody, rawBody, contentType, extraHeaders = {} }) {
  const upperMethod = String(method || 'GET').toUpperCase();
  assertSafeInternalRoute(upperMethod, pathname);
  if (ctx.user.agency && !(pathname === '/api/procurement' || pathname.startsWith('/api/procurement/'))) {
    fail(403, '公司代理账号仅可访问采购工作区工具。');
  }

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') {
      params.set(k, String(v));
    }
  }

  let bodyBuf = null;
  let finalContentType = contentType || '';
  if (rawBody !== undefined && rawBody !== null) {
    bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
    if (!finalContentType) finalContentType = 'application/octet-stream';
  } else if (jsonBody !== undefined) {
    bodyBuf = Buffer.from(JSON.stringify(jsonBody), 'utf8');
    finalContentType = 'application/json; charset=utf-8';
  }

  const originObj = requestOrigin();
  const reqStream = Readable.from(bodyBuf ? [bodyBuf] : []);
  reqStream.method = upperMethod;
  const search = params.toString();
  reqStream.url = pathname + (search ? `?${search}` : '');
  reqStream.complete = true;
  reqStream.headers = {
    host: originObj.host,
    origin: originObj.origin,
    'user-agent': 'GitpolarUserMCP/1.0',
    ...(finalContentType ? { 'content-type': finalContentType } : {}),
    ...(bodyBuf ? { 'content-length': String(bodyBuf.byteLength) } : {}),
    ...extraHeaders,
  };
  reqStream.socket = {
    remoteAddress: ctx.ip || '127.0.0.1',
    setTimeout() {},
  };
  reqStream[MCP_INTERNAL_AUTH] = { user: ctx.user };

  const resCollector = new MemoryApiResponse();
  await runtime.api(reqStream, resCollector, pathname, params, runtime.changed, runtime.events);
  if (!resCollector.writableEnded && !resCollector.destroyed) {
    await Promise.race([
      once(resCollector, 'finish'),
      once(resCollector, 'close'),
      once(resCollector, 'error').then(([err]) => { throw err; }),
    ]);
  }

  const outBuf = Buffer.concat(resCollector.chunks);
  const respType = String(resCollector.getHeader('content-type') || '').toLowerCase();
  if (resCollector.statusCode >= 400) {
    let errMsg = `请求失败 (${resCollector.statusCode})`;
    if (outBuf.length) {
      try {
        const parsed = JSON.parse(outBuf.toString('utf8'));
        if (parsed?.error) errMsg = parsed.error;
      } catch {
        errMsg = outBuf.toString('utf8').slice(0, 300) || errMsg;
      }
    }
    throw new HttpError(resCollector.statusCode, errMsg);
  }

  if (resCollector.statusCode === 204 || outBuf.length === 0) {
    return { ok: true };
  }
  if (respType.includes('application/json')) {
    return JSON.parse(outBuf.toString('utf8'));
  }
  const asUtf8 = outBuf.toString('utf8');
  const isText = respType.startsWith('text/') || (!outBuf.includes(0) && Buffer.from(asUtf8, 'utf8').equals(outBuf));
  if (isText) {
    return { contentType: respType || 'text/plain', sizeBytes: outBuf.length, text: asUtf8 };
  }
  return { contentType: respType || 'application/octet-stream', sizeBytes: outBuf.length, base64: outBuf.toString('base64') };
}

// ---------------------------------------------------------------------------
// Smart Lookup Helpers (Team Name -> teamId, Username/Name -> userId)
// ---------------------------------------------------------------------------

function resolveTeamIdInput(teamIdOrName, required = false) {
  const raw = String(teamIdOrName || '').trim();
  if (!raw) {
    if (required) fail(400, '请指定组别（teamId 或组名，例如“电控组”“机械组”）。');
    return '';
  }
  const byId = db.prepare("SELECT id FROM pc_teams WHERE id=? AND id<>''").get(raw);
  if (byId) return byId.id;
  const byName = db.prepare("SELECT id FROM pc_teams WHERE name=? AND id<>''").get(raw);
  if (byName) return byName.id;
  const fuzzy = db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name LIKE ?").all(`%${raw}%`);
  if (fuzzy.length === 1) return fuzzy[0].id;
  fail(404, `找不到名为「${raw}」的组别。`);
}

function resolveUserIdInput(identifier, label = '成员') {
  if (typeof identifier === 'number' && Number.isSafeInteger(identifier) && identifier > 0) {
    const u = db.prepare('SELECT id FROM users WHERE id=?').get(identifier);
    if (!u) fail(404, `找不到 ID 为 ${identifier} 的${label}。`);
    return u.id;
  }
  const text = String(identifier || '').trim();
  if (!text) fail(400, `请指定${label}（用户 ID、用户名或姓名）。`);
  if (/^[1-9]\d*$/.test(text)) {
    const numId = Number(text);
    const byNum = db.prepare('SELECT id FROM users WHERE id=?').get(numId);
    if (byNum) return byNum.id;
  }
  const byUsername = db.prepare('SELECT id FROM users WHERE lower(username)=lower(?)').get(text);
  if (byUsername) return byUsername.id;
  const byDisplay = db.prepare('SELECT id, username, display_name FROM users WHERE display_name=?').all(text)
    .filter(r => Boolean(resolveLiveMcpUser(r.id)));
  if (byDisplay.length === 1) return byDisplay[0].id;
  if (byDisplay.length > 1) {
    fail(409, `存在多位姓名为「${text}」的成员（${byDisplay.map(r => `${r.display_name}#${r.id}(${r.username})`).join('、')}），请改用具体的 userId 或 username。`);
  }
  fail(404, `找不到标识为「${text}」的${label}，可先调用 chat_list_users 搜索成员名单。`);
}

function resolveUserIdsArray(ids, namesOrUsernames, label = '成员') {
  const out = new Set();
  if (Array.isArray(ids)) {
    for (const item of ids) out.add(resolveUserIdInput(item, label));
  }
  if (Array.isArray(namesOrUsernames)) {
    for (const item of namesOrUsernames) out.add(resolveUserIdInput(item, label));
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Unified Personal Workspace MCP Tool Definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  // 1. Identity & Workspace Context
  {
    name: 'gitpolar_get_me',
    scope: '*',
    description: '获取当前 MCP 令牌绑定的 Gitpolar 账号身份、所属组别、组长/采购等实时职务、已授予的 MCP 权限范围、可用组别列表及当前在线串口状态。开始复杂操作前建议先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx) {
      const user = ctx.user;
      const allTeams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
      const teamMap = new Map(allTeams.map(t => [t.id, t.name]));
      const ledIds = user.agency || user.personalOnly ? [] : userLedOrgTeamIds(user.id);
      const memberIds = user.agency || user.personalOnly ? [] : getOrgUserTeamIds(user.id);
      const isStorekeeper = Boolean(db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(user.id));
      let procurementRoles = null;
      if (ctx.scopes.has('procurement:read') || ctx.scopes.has('procurement:write')) {
        try {
          const actor = await procurementService.resolveActor(user);
          const meta = procurementService.meta(actor);
          procurementRoles = {
            procurementChief: Boolean(meta.procurementChief),
            cncManager: Boolean(meta.cncManager),
            cainiaoManager: Boolean(meta.cainiaoManager),
            projectManager: Boolean(meta.projectManager || isProjectManagerDuty(user)),
            storekeeper: isStorekeeper,
            canSeeInventory: Boolean(meta.canSeeInventory),
          };
        } catch {}
      }
      const webSerialSessions = ctx.scopes.has('serial:read') && !user.agency && !user.personalOnly
        ? listUserSerialBridges(user.id)
        : [];
      return {
        serverNow: now(),
        token: {
          name: ctx.tokenName,
          grantedScopes: [...ctx.scopes],
          serialWriteEnabled: ctx.scopes.has('serial:write'),
        },
        user: {
          id: user.id,
          username: user.username,
          name: user.name || user.username,
          role: user.role,
          isSiteAdminForBusiness: isFullSiteAdmin(user),
          siteAdminPanelIsolated: true,
          personalOnly: Boolean(user.personalOnly),
          bitLearner: Boolean(user.bitLearner),
          agency: Boolean(user.agency),
          company: user.company || '',
        },
        organization: {
          ledTeams: ledIds.map(id => ({ id, name: teamMap.get(id) || id })),
          memberTeams: memberIds.map(id => ({ id, name: teamMap.get(id) || id })),
          allTeams,
          procurementRoles,
        },
        serialBridge: {
          webSessionsCount: webSerialSessions.length,
          connectedWebSessions: webSerialSessions.filter(s => s.connected),
        },
      };
    },
  },

  // 2. Tasks (/tasks/)
  {
    name: 'tasks_list',
    scope: 'tasks:read',
    description: '查询任务中心列表、各组信息、待审核任务与统计汇总。支持按组别、状态、优先级、关键词或月份筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: '组别 ID 或组名（如“电控组”“机械组”）' },
        status: { type: 'string', enum: ['all', 'open', 'pending_review', 'completed', 'rejected'], description: '任务状态筛选' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'], description: '优先级筛选' },
        mine: { type: 'boolean', description: '为 true 时仅筛选与我相关（我负责或我发起）的任务' },
        q: { type: 'string', description: '按标题或编号搜索关键词' },
        month: { type: 'string', description: '月份 YYYY-MM（可选）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回最大任务条数，默认 60' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const resolvedTeamId = args.teamId ? resolveTeamIdInput(args.teamId, false) : '';
      const data = await invokeInternalApi(ctx, runtime, {
        method: 'GET',
        pathname: '/api/tasks',
        query: {
          teamId: resolvedTeamId,
          status: args.status && args.status !== 'all' ? args.status : '',
          priority: args.priority || '',
          q: args.q || '',
          month: args.month || '',
        },
      });
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 60)));
      let tasks = Array.isArray(data.tasks) ? data.tasks : [];
      if (args.mine) {
        tasks = tasks.filter(t => t.creatorId === ctx.user.id || (Array.isArray(t.assignees) && t.assignees.some(a => a.userId === ctx.user.id || a.id === ctx.user.id)));
      }
      if (args.status && args.status !== 'all') {
        tasks = tasks.filter(t => t.status === args.status);
      }
      if (args.priority) {
        tasks = tasks.filter(t => t.priority === args.priority);
      }
      return {
        ...data,
        totalMatched: tasks.length,
        tasks: tasks.slice(0, limit),
      };
    },
  },
  {
    name: 'tasks_get',
    scope: 'tasks:read',
    description: '按任务编号（如 #12 传 number: 12）获取单条任务的完整详情、负责人完成状态与流转日志。',
    inputSchema: {
      type: 'object',
      required: ['number'],
      properties: {
        number: { type: 'integer', minimum: 1, description: '任务编号（正整数）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的任务编号 number。');
      return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/tasks/${num}` });
    },
  },
  {
    name: 'tasks_create',
    scope: 'tasks:write',
    description: '发任务：普通组员使用 mode="propose" 向本组组长提报任务；组长（或管理员）使用 mode="assign" 向组员直接下达任务。支持直接传组名（如“电控组”）和成员姓名/用户名。',
    inputSchema: {
      type: 'object',
      required: ['title', 'dueDate'],
      properties: {
        mode: { type: 'string', enum: ['propose', 'assign'], description: 'propose=组员向组长提任务（待组长审核）；assign=组长/管理员直接下达任务。未传时按当前账号对该组是否有组长权限自动推断' },
        teamId: { type: 'string', description: '目标组别 ID 或中文组名（如“机械组”“电控组”“算法组”“硬件组”“宣运组”）' },
        title: { type: 'string', description: '任务标题（1–160 字）' },
        description: { type: 'string', description: '任务详细说明（可选）' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'], description: '优先级，默认 medium' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD（可选，默认今天）' },
        dueDate: { type: 'string', description: '截止日期 YYYY-MM-DD（必填）' },
        dueTime: { type: 'string', description: '截止时间 HH:MM（可选，默认 23:59）' },
        assigneeIds: { type: 'array', items: { type: 'integer' }, description: '执行人用户 ID 数组' },
        assignees: { type: 'array', items: { type: 'string' }, description: '执行人用户名或姓名数组（可与 assigneeIds 混用；不传则默认指派给自己）' },
        targetLeader: { type: 'string', description: 'mode=propose 时可选指定审核组长的 ID、用户名或姓名' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const teamId = args.teamId ? resolveTeamIdInput(args.teamId, true) : '';
      const ledSet = new Set(userLedOrgTeamIds(ctx.user.id));
      let mode = args.mode;
      if (!mode) {
        if (isFullSiteAdmin(ctx.user) || (teamId && ledSet.has(teamId)) || (!teamId && ledSet.size === 1)) {
          mode = 'assign';
        } else {
          mode = 'propose';
        }
      }
      const resolvedAssignees = resolveUserIdsArray(args.assigneeIds, args.assignees, '任务执行人');
      const finalAssigneeIds = resolvedAssignees.length ? resolvedAssignees : [ctx.user.id];
      const targetLeaderId = args.targetLeader ? resolveUserIdInput(args.targetLeader, '审核组长') : undefined;
      return invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: '/api/tasks',
        jsonBody: {
          mode,
          ...(teamId ? { teamId } : {}),
          title: args.title,
          description: args.description || '',
          priority: args.priority || 'medium',
          ...(args.startDate ? { startDate: args.startDate } : {}),
          dueDate: args.dueDate,
          dueTime: args.dueTime || '23:59',
          assigneeIds: finalAssigneeIds,
          ...(targetLeaderId ? { targetLeaderId } : {}),
        },
      });
    },
  },
  {
    name: 'tasks_act',
    scope: 'tasks:write',
    description: '对已有任务执行状态流转或维护：complete（标记整单完成）、reopen（重开为未完成）、toggle_my_done（多人任务标记/撤回本人完成部分）、approve（组长审核通过提报任务）、reject（组长驳回提报任务）、resubmit（驳回后修改重提审核）、edit（组长/管理员编辑任务）、delete（删除任务）。',
    inputSchema: {
      type: 'object',
      required: ['number', 'action'],
      properties: {
        number: { type: 'integer', minimum: 1, description: '任务编号' },
        action: { type: 'string', enum: ['complete', 'reopen', 'toggle_my_done', 'approve', 'reject', 'resubmit', 'edit', 'delete'] },
        done: { type: 'boolean', description: 'toggle_my_done 时指定完成状态，默认 true' },
        note: { type: 'string', description: '审核通过/驳回备注（approve/reject）' },
        title: { type: 'string', description: 'edit / approve / resubmit 时的新标题' },
        description: { type: 'string', description: 'edit / approve / resubmit 时的新说明' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'] },
        startDate: { type: 'string' },
        dueDate: { type: 'string' },
        dueTime: { type: 'string' },
        teamId: { type: 'string', description: 'edit 时可调整组别 ID 或组名' },
        assigneeIds: { type: 'array', items: { type: 'integer' } },
        assignees: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '无效的任务编号。');
      if (args.action === 'delete') {
        return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `/api/tasks/${num}` });
      }
      let payload;
      if (args.action === 'approve' || args.action === 'reject') {
        payload = { action: 'review', decision: args.action, note: args.note || '' };
      } else if (args.action === 'complete') {
        payload = { action: 'complete', done: true };
      } else if (args.action === 'reopen') {
        payload = { action: 'complete', done: false };
      } else if (args.action === 'toggle_my_done') {
        payload = { action: 'toggle_my_done', done: args.done !== false };
      } else {
        payload = { action: args.action };
      }
      if (args.title !== undefined) payload.title = args.title;
      if (args.description !== undefined) payload.description = args.description;
      if (args.priority !== undefined) payload.priority = args.priority;
      if (args.startDate !== undefined) payload.startDate = args.startDate;
      if (args.dueDate !== undefined) payload.dueDate = args.dueDate;
      if (args.dueTime !== undefined) payload.dueTime = args.dueTime;
      if (args.teamId) payload.teamId = resolveTeamIdInput(args.teamId, true);
      if (args.assigneeIds || args.assignees) {
        payload.assigneeIds = resolveUserIdsArray(args.assigneeIds, args.assignees, '任务执行人');
      }
      return invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: `/api/tasks/${num}`,
        jsonBody: payload,
      });
    },
  },

  // 3. Notifications, Direct Messages, Group Chats & Solitaires (/notifications/)
  {
    name: 'notifications_list',
    scope: 'messages:read',
    description: '获取本人未读通知与私信汇总计数、站内通知列表及飞书离线补发通知设置。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['all', 'task', 'repo', 'issue', 'procurement_approval', 'procurement_progress', 'duty', 'mention'] },
        unreadOnly: { type: 'boolean', description: '仅返回未读通知' },
        beforeId: { type: 'integer', description: '分页游标' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 30' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const [summary, list, settings] = await Promise.all([
        invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/notifications/summary' }),
        invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/notifications/list',
          query: {
            category: args.category && args.category !== 'all' ? args.category : '',
            unread: args.unreadOnly ? '1' : '',
            before: args.beforeId || '',
            limit: args.limit || 30,
          },
        }),
        invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/notifications/settings' }),
      ]);
      return { summary, settings, ...list };
    },
  },
  {
    name: 'notifications_manage',
    scope: 'messages:write',
    description: '标记本人站内通知已读（全部已读或按 ID 标记），或切换本人 App 离线飞书机器人补发开关。',
    inputSchema: {
      type: 'object',
      properties: {
        markAllRead: { type: 'boolean', description: '将所有未读站内通知设为已读' },
        category: { type: 'string', description: '配合 markAllRead 仅将某一分类标为已读' },
        ids: { type: 'array', items: { type: 'integer' }, description: '指定要标为已读的通知 ID 数组' },
        feishuNotifyEnabled: { type: 'boolean', description: '可选：开启或关闭本人飞书离线通知补发' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const out = {};
      if (args.markAllRead || (Array.isArray(args.ids) && args.ids.length)) {
        out.readResult = await invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: '/api/notifications/read',
          jsonBody: args.markAllRead
            ? { all: true, ...(args.category ? { category: args.category } : {}) }
            : { ids: args.ids },
        });
      }
      if (typeof args.feishuNotifyEnabled === 'boolean') {
        out.settings = await invokeInternalApi(ctx, runtime, {
          method: 'PUT',
          pathname: '/api/notifications/settings',
          jsonBody: { feishuNotifyEnabled: args.feishuNotifyEnabled },
        });
      }
      if (!Object.keys(out).length) fail(400, '请指定 markAllRead、ids 或 feishuNotifyEnabled。');
      return out;
    },
  },
  {
    name: 'chat_list_users',
    scope: 'messages:read',
    description: '搜索站内可联系成员名录（返回 userId、username、姓名与职务标签），用于发私信、拉群或指派任务。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '按姓名、用户名或职务模糊搜索' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '默认 60' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const res = await invokeInternalApi(ctx, runtime, {
        method: 'GET',
        pathname: '/api/notifications/users',
        query: { q: args.q || '' },
      });
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 60)));
      const users = Array.isArray(res.users) ? res.users : [];
      return { total: users.length, currentUserId: res.currentUserId, users: users.slice(0, limit) };
    },
  },
  {
    name: 'chat_list_conversations',
    scope: 'messages:read',
    description: '列出本人参与的所有私信（dm）与群聊（group）会话及未读数、最新消息预览。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '按会话名称或对方姓名筛选' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      return invokeInternalApi(ctx, runtime, {
        method: 'GET',
        pathname: '/api/notifications/conversations',
        query: { q: args.q || '' },
      });
    },
  },
  {
    name: 'chat_get_conversation',
    scope: 'messages:read',
    description: '读取指定私信或群聊会话的历史消息、成员列表与群接龙记录。',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: { type: 'string', description: '会话 UUID' },
        beforeId: { type: 'integer', description: '向前翻页的消息 ID 游标' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 40' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const convId = cleanText(args.conversationId, 64, '会话 ID', true);
      return invokeInternalApi(ctx, runtime, {
        method: 'GET',
        pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
        query: { before: args.beforeId || '', limit: args.limit || 40 },
      });
    },
  },
  {
    name: 'chat_send_dm',
    scope: 'messages:write',
    description: '一键给指定成员发私信（自动打开或创建双人私信会话并发送文本消息，若对方 App 离线且开启了飞书补发会自动推送飞书提醒）。',
    inputSchema: {
      type: 'object',
      required: ['target', 'body'],
      properties: {
        target: { type: ['string', 'integer'], description: '接收人用户 ID、Git 用户名或真实姓名' },
        body: { type: 'string', description: '私信文本内容（1–4000 字）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const targetUserId = resolveUserIdInput(args.target, '私信接收人');
      const text = cleanText(args.body, 4000, '消息内容', true);
      const dm = await invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: '/api/notifications/dm',
        jsonBody: { userId: targetUserId, targetUserId },
      });
      const convId = dm?.conversation?.id || dm?.conversationId || dm?.id;
      if (!convId) fail(500, '未能创建私信会话。');
      const sent = await invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/messages`,
        jsonBody: { body: text },
      });
      return { conversationId: convId, conversation: dm.conversation || null, ...sent };
    },
  },
  {
    name: 'chat_send_message',
    scope: 'messages:write',
    description: '向已有的私信或群聊会话（conversationId）发送文本消息（群聊内支持 @姓名 / @用户名 提及）或标记会话已读。',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: { type: 'string', description: '会话 UUID' },
        body: { type: 'string', description: '要发送的文本消息内容' },
        markRead: { type: 'boolean', description: '是否将会话标记为已读' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const convId = cleanText(args.conversationId, 64, '会话 ID', true);
      const out = {};
      if (typeof args.body === 'string' && args.body.trim()) {
        out.sent = await invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/messages`,
          jsonBody: { body: args.body },
        });
      }
      if (args.markRead) {
        out.read = await invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/read`,
          jsonBody: {},
        });
      }
      if (!Object.keys(out).length) fail(400, '请提供消息正文 body 或设置 markRead: true。');
      return out;
    },
  },
  {
    name: 'chat_manage_group',
    scope: 'messages:write',
    description: '创建或管理站内群聊：create（建群）、update（改群名/群公告）、add_members（拉人）、remove_member（踢人）、leave（退群）、dissolve（解散群）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'add_members', 'remove_member', 'leave', 'dissolve'] },
        conversationId: { type: 'string', description: '除 create 外必填' },
        title: { type: 'string', description: '群名称（create / update）' },
        announcement: { type: 'string', description: '群公告（create / update）' },
        members: { type: 'array', items: { type: ['string', 'integer'] }, description: '成员 ID、用户名或姓名列表（create / add_members）' },
        targetMember: { type: ['string', 'integer'], description: 'remove_member 时要移除的成员 ID、用户名或姓名' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'create') {
        const memberIds = Array.isArray(args.members) ? args.members.map(m => resolveUserIdInput(m, '群成员')) : [];
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: '/api/notifications/groups',
          jsonBody: {
            title: args.title || '',
            announcement: args.announcement || '',
            memberIds,
          },
        });
      }
      const convId = cleanText(args.conversationId, 64, '群聊会话 ID', true);
      if (args.action === 'update') {
        return invokeInternalApi(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
          jsonBody: {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.announcement !== undefined ? { announcement: args.announcement } : {}),
          },
        });
      }
      if (args.action === 'add_members') {
        const memberIds = Array.isArray(args.members) ? args.members.map(m => resolveUserIdInput(m, '新群成员')) : [];
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/members`,
          jsonBody: { memberIds, userIds: memberIds },
        });
      }
      if (args.action === 'remove_member') {
        const uid = resolveUserIdInput(args.targetMember, '待移除成员');
        return invokeInternalApi(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/members/${uid}`,
        });
      }
      if (args.action === 'leave') {
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/leave`,
          jsonBody: {},
        });
      }
      if (args.action === 'dissolve') {
        return invokeInternalApi(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}`,
        });
      }
      fail(400, '不支持的群聊操作。');
    },
  },
  {
    name: 'chat_manage_solitaire',
    scope: 'messages:write',
    description: '在群聊中发起或参与群接龙：create（发起接龙）、add_entry（参与接龙）、update_entry（修改接龙项）、delete_entry（删除接龙项）、set_status（关闭/重开接龙）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'add_entry', 'update_entry', 'delete_entry', 'set_status'] },
        conversationId: { type: 'string', description: 'create 时必填群聊会话 ID' },
        solitaireId: { type: 'string', description: '除 create 外必填接龙 UUID' },
        entryId: { type: 'integer', description: 'update_entry / delete_entry 时必填接龙条目 ID' },
        title: { type: 'string', description: 'create 时的接龙主题' },
        description: { type: 'string', description: 'create 时的补充说明' },
        example: { type: 'string', description: 'create 时的填写示例' },
        allowMultiple: { type: 'boolean', description: '是否允许每人填多条，默认 true' },
        content: { type: 'string', description: 'add_entry / update_entry 时的接龙填写内容' },
        status: { type: 'string', enum: ['open', 'closed'], description: 'set_status 时的目标状态' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'create') {
        const convId = cleanText(args.conversationId, 64, '群聊会话 ID', true);
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/conversations/${encodeURIComponent(convId)}/solitaires`,
          jsonBody: {
            title: args.title,
            description: args.description || '',
            example: args.example || '',
            allowMultiple: args.allowMultiple !== false,
          },
        });
      }
      const solId = cleanText(args.solitaireId, 64, '接龙 ID', true);
      if (args.action === 'add_entry') {
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries`,
          jsonBody: { content: args.content },
        });
      }
      if (args.action === 'update_entry') {
        const entryId = Math.trunc(Number(args.entryId));
        if (!Number.isSafeInteger(entryId) || entryId < 1) fail(400, '请提供有效的 entryId。');
        return invokeInternalApi(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries/${entryId}`,
          jsonBody: { content: args.content },
        });
      }
      if (args.action === 'delete_entry') {
        const entryId = Math.trunc(Number(args.entryId));
        if (!Number.isSafeInteger(entryId) || entryId < 1) fail(400, '请提供有效的 entryId。');
        return invokeInternalApi(ctx, runtime, {
          method: 'DELETE',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}/entries/${entryId}`,
        });
      }
      if (args.action === 'set_status') {
        return invokeInternalApi(ctx, runtime, {
          method: 'PATCH',
          pathname: `/api/notifications/solitaires/${encodeURIComponent(solId)}`,
          jsonBody: { status: args.status },
        });
      }
      fail(400, '不支持的接龙操作。');
    },
  },

  // 4. Procurement & Warehouse (/procurement/, /warehouse/)
  {
    name: 'procurement_query',
    scope: 'procurement:read',
    description: '查询采购与 CNC 工作区：context（我的采购职责与车组）、list（申请单列表）、detail（申请单详情）、inbox（我的待办审批与待取件）、workbench（物料级工作台）、progress（包裹物流总览）、reports（汇总报表，需组长/负责人/项管职责）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['context', 'list', 'detail', 'inbox', 'workbench', 'progress', 'reports'] },
        requestId: { type: 'string', description: 'action=detail 时必填采购单 ID' },
        includeTrashed: { type: 'boolean', description: 'action=detail 时是否包含回收站单据' },
        teamId: { type: 'string', description: '车组 ID 或中文车组名' },
        state: { type: 'string', description: '状态：draft/submitted/rejected/approved/ordered/received/stocked/machining' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'] },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'] },
        cncChannel: { type: 'string', enum: ['quanzhou', 'inhouse'] },
        category: { type: 'string' },
        stage: { type: 'string' },
        q: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const teamId = args.teamId ? resolveTeamIdInput(args.teamId, false) : '';
      const params = new URLSearchParams();
      if (teamId) params.set('teamId', teamId);
      for (const k of ['state', 'requestKind', 'procurementChannel', 'cncChannel', 'category', 'stage', 'q', 'offset', 'limit']) {
        if (args[k] !== undefined && args[k] !== null && args[k] !== '') params.set(k, String(args[k]));
      }
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 50)));
      return procurementService.transaction(() => {
        if (args.action === 'context') {
          const meta = procurementService.meta(actor);
          return {
            user: { id: actor.id, username: actor.username, name: actor.name || actor.username, agency: Boolean(actor.agency) },
            roles: {
              procurementChief: Boolean(meta.procurementChief),
              cncManager: Boolean(meta.cncManager),
              cainiaoManager: Boolean(meta.cainiaoManager),
              projectManager: Boolean(meta.projectManager),
              canViewReports: Boolean(meta.canViewReports),
              canSeeInventory: Boolean(meta.canSeeInventory),
              canQuote: Boolean(procurementService.canQuote(actor)),
            },
            teams: meta.teams || [],
            categories: meta.categories || ['CNC', '碳纤维', '玻璃纤维', '铝方管', '3D打印', '板材', '原料', '标准件', 'PCB打样', '电子元器件', '开发板与模块', '线材', '宣传物料', '其他'],
            states: meta.states,
          };
        }
        if (args.action === 'list') {
          const all = procurementService.listRequests(actor, params);
          return { total: all.length, requests: all.slice(0, limit) };
        }
        if (args.action === 'detail') {
          const reqId = cleanText(args.requestId, 64, '采购申请 ID', true);
          return { request: procurementService.detail(actor, reqId, { allowTrashed: Boolean(args.includeTrashed) }) };
        }
        if (args.action === 'inbox') {
          return {
            requests: procurementService.pendingRequests(actor),
            arrivedRequests: procurementService.arrivedPickupRequests(actor),
          };
        }
        if (args.action === 'workbench') {
          if (!params.get('limit')) params.set('limit', String(limit));
          return procurementService.workbench(actor, params);
        }
        if (args.action === 'progress') {
          return procurementService.progressOverview(actor, params);
        }
        if (args.action === 'reports') {
          const requests = procurementService.reportRequests(actor, params);
          const items = procurementService.reportItems(actor, params);
          return {
            requestCount: requests.length,
            itemCount: items.length,
            requests: requests.slice(0, limit),
            items: items.slice(0, limit),
          };
        }
        fail(400, '未知的采购查询动作。');
      }, false);
    },
  },
  {
    name: 'procurement_inventory',
    scope: 'procurement:read',
    description: '查询仓库现有库存列表（action="list"），或对计划采购的物料执行实时库存/在途智能配对（action="match"）以避免重复采购。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'match'] },
        q: { type: 'string', description: 'action=list 时的搜索词' },
        category: { type: 'string' },
        kind: { type: 'string', enum: ['standard', 'machining'] },
        items: {
          type: 'array',
          description: 'action=match 时待匹配的物料数组（包含 name, spec, quantity, unit, category 等）',
          items: { type: 'object' },
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      if (!procurementService.canSeeInventory(actor)) fail(403, '当前账号无权查看仓库库存。');
      return procurementService.transaction(() => {
        if (args.action === 'list') {
          const params = new URLSearchParams();
          for (const k of ['q', 'category', 'kind']) {
            if (args[k]) params.set(k, String(args[k]));
          }
          return procurementService.inventory(params);
        }
        if (!Array.isArray(args.items) || !args.items.length) fail(400, 'action=match 时请提供非空 items 数组。');
        return procurementService.matchInventoryForProcurement({ items: args.items });
      }, false);
    },
  },
  {
    name: 'procurement_create_request',
    scope: 'procurement:write',
    description: '发采购 / CNC 申请单：支持创建草稿（submit=false）或直接提交审批（submit=true）。每个标准件物料建议提供 name、spec、quantity、unit、unitPrice（元）或 unitPriceCents（分）、url、vendor、category。',
    inputSchema: {
      type: 'object',
      required: ['title', 'items'],
      properties: {
        title: { type: 'string', description: '采购单标题' },
        teamId: { type: 'string', description: '所属车组 ID 或中文组名（如“机械组”“电控组”）' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'], description: '默认 procurement' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account'], description: '普通采购渠道：agency（走公司代理）或 public_account（走公账，审批后补发票）' },
        cncChannel: { type: 'string', enum: ['quanzhou', 'inhouse'], description: 'CNC 加工方式：quanzhou（发铨洲加工，默认优先 6.8 活动）或 inhouse（找李然加工 / 队内自加工）' },
        notes: { type: 'string', description: '整单用途备注' },
        submit: { type: 'boolean', description: '是否创建后立即提交进入组长初审（默认 true）' },
        items: {
          type: 'array',
          minItems: 1,
          description: '物料明细数组，每项如 { kind:"standard", name:"M3内六角螺丝", spec:"M3x12 12.9级", quantity:50, unit:"颗", unitPrice:0.15, vendor:"立创/淘宝", url:"https://...", category:"标准件", note:"" }。category 可选值：CNC、碳纤维、玻璃纤维、铝方管、3D打印、板材、原料、标准件、PCB打样、电子元器件、开发板与模块、线材、宣传物料、其他',
          items: { type: 'object' },
        },
      },
      additionalProperties: true,
    },
    async execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const resolvedTeamId = args.teamId ? resolveTeamIdInput(args.teamId, true) : undefined;
      const wantSubmit = args.submitImmediately !== undefined ? Boolean(args.submitImmediately) : (args.submit !== false);
      const payload = {
        ...args,
        ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
        submitImmediately: wantSubmit,
      };
      return procurementService.transaction(() => procurementService.createRequest(actor, payload), true);
    },
  },
  {
    name: 'procurement_mutate',
    scope: 'procurement:write',
    description: '对采购/CNC 单据执行后续操作（严格校验本人实时职责）：edit（编辑草稿/退回单）、trash/restore（移入或恢复回收站）、workflow（submit/withdraw/approve/reject/chiefApprove/chiefReject/order/orderReject/receive/cncApprove/cncReject/cncComplete/returnItem/addRejectNote）、parcel（快递包裹增删改）、quote（铨洲询价批次）。',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['edit', 'trash', 'restore', 'workflow', 'parcel_add', 'parcel_update', 'parcel_remove', 'quote_create', 'quote_get', 'quote_update'] },
        requestId: { type: 'string', description: '采购申请单 ID' },
        workflowAction: {
          type: 'string',
          enum: ['submit', 'withdraw', 'approve', 'reject', 'chiefApprove', 'chiefReject', 'order', 'orderReject', 'receive', 'cncApprove', 'cncReject', 'cncComplete', 'cncProcessingReject', 'returnItem', 'addRejectNote'],
          description: 'operation=workflow 时必填具体流转动作',
        },
        payload: { type: 'object', description: '对应操作的参数对象（如 edit 的 title/items/submit；workflow 的 note/reason/orderReference/trackingNumber/procurementChannel；parcel 的 trackingNumber/carrier/pickupCode；quote 的 batchId/itemIds/results）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const actor = await procurementService.resolveActor(ctx.user);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);

      if (args.operation === 'quote_create') {
        if (!Array.isArray(data.itemIds) || !data.itemIds.length) fail(400, 'payload.itemIds 不能为空。');
        return procurementService.transaction(() => ({ batch: procurementService.quotes.create(actor, { itemIds: data.itemIds }) }), true);
      }
      if (args.operation === 'quote_get') {
        const batchId = cleanText(data.batchId, 64, '报价批次 ID', true);
        return procurementService.transaction(() => ({ batch: procurementService.quotes.batch(actor, batchId) }), false);
      }
      if (args.operation === 'quote_update') {
        const batchId = cleanText(data.batchId, 64, '报价批次 ID', true);
        const { batchId: _omit, ...rest } = data;
        return procurementService.transaction(() => ({ batch: procurementService.quotes.update(actor, batchId, rest) }), true);
      }

      const reqId = cleanText(args.requestId || data.requestId, 64, '采购申请 ID', true);
      if (args.operation === 'edit') {
        return procurementService.transaction(() => {
          const hasEditFields = ['title', 'notes', 'items', 'teamId', 'imageFileIds', 'procurementChannel', 'cncChannel'].some(key => Object.hasOwn(data, key));
          const wantSubmit = data.submit === true || data.submitImmediately === true;
          let res = null;
          if (hasEditFields || !wantSubmit) {
            res = procurementService.editRequest(actor, reqId, data);
          }
          if (wantSubmit) {
            res = procurementService.act(actor, reqId, {
              action: 'submit',
              ...(data.teamId ? { teamId: data.teamId } : {}),
              ...(data.procurementChannel ? { procurementChannel: data.procurementChannel } : {}),
              ...(data.cncChannel ? { cncChannel: data.cncChannel } : {}),
            });
          }
          return res;
        }, true);
      }
      if (args.operation === 'trash') {
        return procurementService.transaction(() => procurementService.trashRequest(actor, reqId, { reason: data.reason || '' }), true);
      }
      if (args.operation === 'restore') {
        return procurementService.transaction(() => procurementService.restoreRequest(actor, reqId, { reason: data.reason || '' }), true);
      }
      if (args.operation === 'workflow') {
        const action = cleanText(args.workflowAction || data.action, 40, 'workflowAction', true);
        return procurementService.transaction(() => procurementService.act(actor, reqId, { ...data, action }), true);
      }
      if (args.operation === 'parcel_add') {
        return procurementService.transaction(() => procurementService.logistics.addParcel(actor, reqId, data), true);
      }
      if (args.operation === 'parcel_update') {
        const parcelId = cleanText(data.parcelId, 64, '包裹 ID', true);
        return procurementService.transaction(() => procurementService.logistics.updateParcel(actor, reqId, parcelId, data), true);
      }
      if (args.operation === 'parcel_remove') {
        const parcelId = cleanText(data.parcelId, 64, '包裹 ID', true);
        return procurementService.transaction(() => procurementService.logistics.removeParcel(actor, reqId, parcelId), true);
      }
      fail(400, '不支持的采购操作类型。');
    },
  },
  {
    name: 'warehouse_access',
    scope: 'procurement:read',
    description: '入库管理工作台：查询待入库物料与近期已入库流水（action="list"），或对已到货物料执行批量签收入库（action="batch_receive"，需同时授予 procurement:write 且账号具备入库权限）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'batch_receive'] },
        itemIds: { type: 'array', items: { type: 'string' }, description: 'action=batch_receive 时待入库物料 ID 列表（1–50 个）' },
        location: { type: 'string', description: '入库存放库位（如“电控柜 B-02”）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/warehouse' });
      }
      if (!ctx.scopes.has('procurement:write')) {
        fail(403, '批量入库需要令牌授予 procurement:write 权限。');
      }
      if (!Array.isArray(args.itemIds) || !args.itemIds.length) fail(400, '请提供 itemIds 数组。');
      return invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: '/api/warehouse/pending/batch-receive',
        query: {
          itemIds: args.itemIds.join(','),
          location: args.location || '',
        },
        jsonBody: {},
      });
    },
  },

  // 5. Online Exams (/exams/)
  {
    name: 'exams_query',
    scope: 'exams:read',
    description: '查询在线考试系统：lobby（考试大厅列表）、exam_detail（单场考试详情，组长可设 manage=true 看完整题目与答案配置）、author_center（组长/管理员独立试卷库列表）、paper_detail（试卷库单套试卷与题目）、approval_center（待审批考卷中心）、grading_center（阅卷管理中心）、my_grading_tasks（分配给我的阅卷任务）、grading_task_detail（单条阅卷任务工作台）、scores_center（成绩中心）、attempts_list（某场考试所有考生记录）、attempt_detail（单份答卷详情）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'lobby', 'exam_detail', 'exam_export', 'author_center', 'paper_detail', 'paper_export',
            'approval_center', 'grading_center', 'my_grading_tasks', 'grading_task_detail',
            'scores_center', 'attempts_list', 'attempt_detail', 'grading_assignments',
          ],
        },
        examId: { type: 'string' },
        paperId: { type: 'string' },
        attemptId: { type: 'string' },
        assignmentId: { type: 'string' },
        track: { type: 'string', enum: ['all', 'embedded', 'mechanical', 'algorithm', 'hardware', 'media'] },
        status: { type: 'string', enum: ['draft', 'published', 'archived'] },
        manage: { type: 'boolean', description: '组长/管理员查看考试或答卷时是否开启管理模式' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      switch (args.action) {
        case 'lobby':
          return invokeInternalApi(ctx, runtime, {
            method: 'GET',
            pathname: '/api/exams',
            query: { track: args.track || '', status: args.status || '' },
          });
        case 'exam_detail': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, {
            method: 'GET',
            pathname: `/api/exams/${encodeURIComponent(examId)}`,
            query: args.manage ? { manage: '1' } : {},
          });
        }
        case 'exam_export': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/export` });
        }
        case 'author_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/exams/author-center' });
        case 'paper_detail': {
          const paperId = cleanText(args.paperId, 80, 'paperId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}` });
        }
        case 'paper_export': {
          const paperId = cleanText(args.paperId, 80, 'paperId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}/export` });
        }
        case 'approval_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/exams/approval-center' });
        case 'grading_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/exams/grading-center' });
        case 'my_grading_tasks':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/exams/grading-tasks' });
        case 'grading_task_detail': {
          const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/grading-tasks/${encodeURIComponent(assignmentId)}` });
        }
        case 'scores_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/exams/scores-center' });
        case 'attempts_list': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/attempts` });
        }
        case 'attempt_detail': {
          const attemptId = cleanText(args.attemptId, 80, 'attemptId', true);
          if (args.examId && args.manage) {
            return invokeInternalApi(ctx, runtime, {
              method: 'GET',
              pathname: `/api/exams/${encodeURIComponent(cleanText(args.examId, 80, 'examId', true))}/attempts/${encodeURIComponent(attemptId)}/detail`,
            });
          }
          return invokeInternalApi(ctx, runtime, {
            method: 'GET',
            pathname: `/api/exams/attempts/${encodeURIComponent(attemptId)}`,
            query: args.manage ? { manage: '1' } : {},
          });
        }
        case 'grading_assignments': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/grading-assignments` });
        }
        default:
          fail(400, '未知的考试查询动作。');
      }
    },
  },
  {
    name: 'exams_author',
    scope: 'exams:write',
    description: '发考试与编题（需具备各组组长或管理员权限）：支持一键创建并发布带题目的在线考试（create_exam / import_exam）、管理独立试卷库并发布（create_paper / update_paper / publish_paper / delete_paper）、修改考试设置与准入时间段（update_exam）、以及增删改排试题（add_question / update_question / delete_question / reorder_questions）。题型支持 single_choice / multiple_choice / true_false / fill_blank / short_answer / code / file_upload。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create_exam', 'import_exam', 'update_exam', 'delete_exam', 'save_exam_as_paper',
            'create_paper', 'import_paper', 'update_paper', 'delete_paper', 'publish_paper',
            'add_question', 'update_question', 'delete_question', 'reorder_questions',
          ],
        },
        examId: { type: 'string', description: '针对已发布/草稿考试操作时的考试 ID' },
        paperId: { type: 'string', description: '针对独立试卷库操作时的试卷 ID' },
        questionId: { type: 'string', description: 'update_question / delete_question 时必填题目 ID' },
        payload: {
          type: 'object',
          description: '考试/试卷或题目内容。例如 create_exam: { title, description, track:"embedded", teamId:"电控组", scope:"team_only"|"all", status:"published"|"draft", writtenDurationMin:60, hasPractical:false, practicalDurationMin:90, maxViolations:2, unlimitedEntryTime:true, entryStartAt:null, entryEndAt:null, questions:[{ section:"written", type:"single_choice", title:"...", prompt:"...", points:10, config:{ options:["选项A","选项B"], correctAnswer:"B" } }] }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);
      const normalizeQuestionItem = q => {
        if (!q || typeof q !== 'object' || Array.isArray(q)) return q;
        const cfg = q.config && typeof q.config === 'object' && !Array.isArray(q.config) ? { ...q.config } : null;
        if (!cfg) return q;
        if (q.type === 'single_choice' && cfg.correctAnswer === undefined && Number.isInteger(cfg.answerIndex) && cfg.answerIndex >= 0 && cfg.answerIndex < 26) {
          cfg.correctAnswer = String.fromCharCode(65 + cfg.answerIndex);
        }
        if (q.type === 'multiple_choice' && cfg.correctAnswers === undefined && Array.isArray(cfg.answerIndices)) {
          cfg.correctAnswers = cfg.answerIndices
            .filter(i => Number.isInteger(i) && i >= 0 && i < 26)
            .map(i => String.fromCharCode(65 + i));
        }
        return { ...q, config: cfg };
      };
      if (Array.isArray(data.questions)) {
        data.questions = data.questions.map(normalizeQuestionItem);
      } else if (data.config && data.type) {
        Object.assign(data, normalizeQuestionItem(data));
      }

      switch (args.action) {
        case 'create_exam':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/exams', jsonBody: data });
        case 'import_exam':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/exams/import', jsonBody: data });
        case 'update_exam': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `/api/exams/${encodeURIComponent(examId)}`, jsonBody: data });
        }
        case 'delete_exam': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `/api/exams/${encodeURIComponent(examId)}` });
        }
        case 'save_exam_as_paper': {
          const examId = cleanText(args.examId, 80, 'examId', true);
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `/api/exams/${encodeURIComponent(examId)}/save-as-paper`, jsonBody: data });
        }
        case 'create_paper':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/exams/papers', jsonBody: data });
        case 'import_paper':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/exams/papers/import', jsonBody: data });
        case 'update_paper': {
          const paperId = cleanText(args.paperId, 80, 'paperId', true);
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}`, jsonBody: data });
        }
        case 'delete_paper': {
          const paperId = cleanText(args.paperId, 80, 'paperId', true);
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}` });
        }
        case 'publish_paper': {
          const paperId = cleanText(args.paperId, 80, 'paperId', true);
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}/publish`, jsonBody: data });
        }
        case 'add_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanText(args.examId, 80, 'examId', true))}`;
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/questions`, jsonBody: data });
        }
        case 'update_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanText(args.examId, 80, 'examId', true))}`;
          const qid = cleanText(args.questionId, 80, 'questionId', true);
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `${base}/questions/${encodeURIComponent(qid)}`, jsonBody: data });
        }
        case 'delete_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanText(args.examId, 80, 'examId', true))}`;
          const qid = cleanText(args.questionId, 80, 'questionId', true);
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `${base}/questions/${encodeURIComponent(qid)}` });
        }
        case 'reorder_questions': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanText(args.examId, 80, 'examId', true))}`;
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/questions/reorder`, jsonBody: data });
        }
        default:
          fail(400, '不支持的考试编题操作。');
      }
    },
  },
  {
    name: 'exams_take',
    scope: 'exams:write',
    description: '作为考生参加在线考试：start（开始考试）、heartbeat（心跳保活）、save_answer（保存单题答案）、compile_code / run_code / judge_code（编程题编译/自测运行/测试用例评测）、finish_written（完成笔试进入实机阶段）、submit（最终交卷）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['start', 'heartbeat', 'save_answer', 'compile_code', 'run_code', 'judge_code', 'finish_written', 'submit'] },
        examId: { type: 'string', description: 'action=start 时必填考试 ID' },
        attemptId: { type: 'string', description: '除 start 外必填本人当前答卷 attemptId' },
        questionId: { type: 'string', description: 'save_answer 及代码编译/运行/判题时必填题目 ID' },
        answer: { type: 'object', description: 'save_answer 时的答案对象（单选: { selected: "B" }；多选: { selected: ["A","C"] }；判断: { selected: true }；填空: { blanks: ["..."] }；简答: { text: "..." }；编程: { language: "c", code: "..." }）' },
        language: { type: 'string', enum: ['c', 'python'], description: '编程题语言' },
        code: { type: 'string', description: '编程题代码源码' },
        stdin: { type: 'string', description: 'run_code 时的自测标准输入' },
        drafts: { type: 'object', description: 'finish_written / submit 时可选附带的未保存草稿映射' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'start') {
        const examId = cleanText(args.examId, 80, 'examId', true);
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `/api/exams/${encodeURIComponent(examId)}/start`, jsonBody: {} });
      }
      const attemptId = cleanText(args.attemptId, 80, 'attemptId', true);
      const base = `/api/exams/attempts/${encodeURIComponent(attemptId)}`;
      if (args.action === 'heartbeat') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/heartbeat`, jsonBody: {} });
      }
      if (args.action === 'save_answer') {
        const qid = cleanText(args.questionId, 80, 'questionId', true);
        const rawAns = args.answer && typeof args.answer === 'object' && !Array.isArray(args.answer) ? { ...args.answer } : {};
        if (rawAns.selected === undefined) {
          if (Number.isInteger(rawAns.index) && rawAns.index >= 0 && rawAns.index < 26) {
            rawAns.selected = String.fromCharCode(65 + rawAns.index);
          } else if (Array.isArray(rawAns.indices)) {
            rawAns.selected = rawAns.indices
              .filter(i => Number.isInteger(i) && i >= 0 && i < 26)
              .map(i => String.fromCharCode(65 + i));
          } else if (typeof rawAns.value === 'boolean') {
            rawAns.selected = rawAns.value;
          }
        }
        return invokeInternalApi(ctx, runtime, {
          method: 'PUT',
          pathname: `${base}/answers/${encodeURIComponent(qid)}`,
          jsonBody: { answer: rawAns },
        });
      }
      if (args.action === 'compile_code' || args.action === 'run_code' || args.action === 'judge_code') {
        const sub = args.action === 'compile_code' ? 'code/compile' : args.action === 'run_code' ? 'code/run' : 'code/judge';
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/${sub}`,
          jsonBody: {
            questionId: cleanText(args.questionId, 80, 'questionId', true),
            language: args.language,
            code: args.code ?? '',
            stdin: args.stdin ?? '',
          },
        });
      }
      if (args.action === 'finish_written') {
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/finish-written`,
          jsonBody: { drafts: args.drafts || {} },
        });
      }
      if (args.action === 'submit') {
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/submit`,
          jsonBody: { drafts: args.drafts || {} },
        });
      }
      fail(400, '不支持的考生作答动作。');
    },
  },
  {
    name: 'exams_review_and_grade',
    scope: 'exams:write',
    description: '考试审批与阅卷：approve_attempt（组长审批单份考卷通过/驳回）、approve_batch（组长批量审批考卷）、grade_attempt（组长直接给单份考卷打分）、reset_attempt（组长重置考生重考）、assign_grading_task（组长派发阅卷任务给成员）、cancel_grading_task（撤回阅卷任务）、submit_task_grades（被指派的阅卷人提交阅卷任务评分）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['approve_attempt', 'approve_batch', 'grade_attempt', 'reset_attempt', 'assign_grading_task', 'cancel_grading_task', 'submit_task_grades'],
        },
        examId: { type: 'string', description: '除 submit_task_grades 外必填考试 ID' },
        attemptId: { type: 'string', description: '单份答卷操作时必填' },
        assignmentId: { type: 'string', description: 'cancel_grading_task / submit_task_grades 时必填阅卷任务 ID' },
        payload: { type: 'object', description: '操作详情（如 approve_attempt: { decision:"approved"|"rejected", note }；grade_attempt: { scores:{ [questionId]: 45 }, notes:{ [questionId]: "评语" }, graderComment }；assign_grading_task: { assignee, mode:"by_question"|"by_attempt"|"mixed", questionIds, attemptIds, dueDate }；submit_task_grades: { items:[{ attemptId, questionId, manualScore, graderNote }] }）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'submit_task_grades') {
        const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
        return invokeInternalApi(ctx, runtime, {
          method: 'PUT',
          pathname: `/api/exams/grading-tasks/${encodeURIComponent(assignmentId)}/grade`,
          jsonBody: data,
        });
      }
      const examId = cleanText(args.examId, 80, 'examId', true);
      const base = `/api/exams/${encodeURIComponent(examId)}`;
      if (args.action === 'approve_batch') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/approve-batch`, jsonBody: data });
      }
      if (args.action === 'assign_grading_task') {
        if (data.assignee !== undefined && data.assigneeId === undefined) {
          data.assigneeId = resolveUserIdInput(data.assignee, '阅卷人');
        } else if (data.assigneeId !== undefined) {
          data.assigneeId = resolveUserIdInput(data.assigneeId, '阅卷人');
        }
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/grading-assignments`, jsonBody: data });
      }
      if (args.action === 'cancel_grading_task') {
        const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
        return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `${base}/grading-assignments/${encodeURIComponent(assignmentId)}` });
      }
      const attemptId = cleanText(args.attemptId, 80, 'attemptId', true);
      if (args.action === 'approve_attempt') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/approve`, jsonBody: data });
      }
      if (args.action === 'grade_attempt') {
        if (data.scores && typeof data.scores === 'object' && !Array.isArray(data.scores)) {
          const normScores = {};
          const normNotes = data.notes && typeof data.notes === 'object' && !Array.isArray(data.notes) ? { ...data.notes } : {};
          for (const [qid, val] of Object.entries(data.scores)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              normScores[qid] = val.manualScore ?? val.score ?? null;
              if (val.graderNote !== undefined || val.note !== undefined) {
                normNotes[qid] = val.graderNote ?? val.note ?? '';
              }
            } else {
              normScores[qid] = val;
            }
          }
          data.scores = normScores;
          data.notes = normNotes;
        }
        return invokeInternalApi(ctx, runtime, { method: 'PUT', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/grade`, jsonBody: data });
      }
      if (args.action === 'reset_attempt') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/reset`, jsonBody: data });
      }
      fail(400, '不支持的考试阅卷操作。');
    },
  },

  // 6. Homework (/homework/)
  {
    name: 'homework_query',
    scope: 'homework:read',
    description: '查询作业中心：lobby（作业大厅）、detail（单个作业详情）、publish_center（组长发布管理）、approval_center（作业审批中心）、grading_center（批改中心）、stats_center（统计中心）、my_grading_tasks（分配给我的批改任务）、grading_task_detail（单条批改工作台）、submissions_list（某项作业全员提交与未交名单）、submission_detail（单份提交详情）、export（导出作业配置）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'lobby', 'detail', 'export', 'publish_center', 'approval_center', 'grading_center',
            'stats_center', 'my_grading_tasks', 'grading_task_detail', 'submissions_list',
            'submission_detail', 'grading_assignments',
          ],
        },
        homeworkId: { type: 'string' },
        submissionId: { type: 'string' },
        assignmentId: { type: 'string' },
        track: { type: 'string', enum: ['all', 'embedded', 'mechanical', 'algorithm', 'hardware', 'media'] },
        status: { type: 'string', enum: ['draft', 'published', 'closed'] },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      switch (args.action) {
        case 'lobby':
          return invokeInternalApi(ctx, runtime, {
            method: 'GET',
            pathname: '/api/homework',
            query: { track: args.track || '', status: args.status || '' },
          });
        case 'detail': {
          const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}` });
        }
        case 'export': {
          const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/export` });
        }
        case 'publish_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/homework/publish-center' });
        case 'approval_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/homework/approval-center' });
        case 'grading_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/homework/grading-center' });
        case 'stats_center':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/homework/stats-center' });
        case 'my_grading_tasks':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/homework/grading-tasks' });
        case 'grading_task_detail': {
          const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/grading-tasks/${encodeURIComponent(assignmentId)}` });
        }
        case 'submissions_list': {
          const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/submissions` });
        }
        case 'submission_detail': {
          const subId = cleanText(args.submissionId, 80, 'submissionId', true);
          if (args.homeworkId) {
            return invokeInternalApi(ctx, runtime, {
              method: 'GET',
              pathname: `/api/homework/${encodeURIComponent(cleanText(args.homeworkId, 80, 'homeworkId', true))}/submissions/${encodeURIComponent(subId)}/detail`,
            });
          }
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/submissions/${encodeURIComponent(subId)}` });
        }
        case 'grading_assignments': {
          const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/grading-assignments` });
        }
        default:
          fail(400, '未知的作业查询动作。');
      }
    },
  },
  {
    name: 'homework_author',
    scope: 'homework:write',
    description: '发作业与管理（需具备各组组长或管理员权限）：create / import（创建作业及文件交付项）、update（修改作业信息与接收范围）、set_status（发布 published / 关闭 closed / 退回草稿 draft）、feishu_remind（向未交成员发送站内+飞书催交提醒）、duplicate（复制）、delete（删除）、add_question / update_question / delete_question / reorder_questions（管理作业文件提交项）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create', 'import', 'update', 'set_status', 'feishu_remind', 'duplicate', 'delete',
            'add_question', 'update_question', 'delete_question', 'reorder_questions',
          ],
        },
        homeworkId: { type: 'string', description: '除 create / import 外必填' },
        questionId: { type: 'string', description: 'update_question / delete_question 时必填' },
        payload: { type: 'object', description: '作业或交付项配置参数' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);
      if (Array.isArray(data.targetUsers)) {
        data.targetUserIds = data.targetUsers.map(u => resolveUserIdInput(u, '作业目标成员'));
        delete data.targetUsers;
      }

      if (args.action === 'create') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/homework', jsonBody: data });
      }
      if (args.action === 'import') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/homework/import', jsonBody: data });
      }
      const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
      const base = `/api/homework/${encodeURIComponent(hwId)}`;
      switch (args.action) {
        case 'update':
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: base, jsonBody: data });
        case 'set_status':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/status`, jsonBody: data });
        case 'feishu_remind':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/feishu-remind`, jsonBody: {} });
        case 'duplicate':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/duplicate`, jsonBody: data });
        case 'delete':
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: base });
        case 'add_question':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/questions`, jsonBody: data });
        case 'update_question': {
          const qid = cleanText(args.questionId, 80, 'questionId', true);
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `${base}/questions/${encodeURIComponent(qid)}`, jsonBody: data });
        }
        case 'delete_question': {
          const qid = cleanText(args.questionId, 80, 'questionId', true);
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `${base}/questions/${encodeURIComponent(qid)}` });
        }
        case 'reorder_questions':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/questions/reorder`, jsonBody: data });
        default:
          fail(400, '不支持的作业管理动作。');
      }
    },
  },
  {
    name: 'homework_submit_and_grade',
    scope: 'homework:write',
    description: '作业提交、审批与批改：start（开启本人作业提交记录）、submit（确认提交本人作业）、withdraw（撤回本人作业重改）、approve_submission / approve_batch（组长审批作业）、grade_submission（组长直接批改）、assign_grading_task / cancel_grading_task（组长派发或撤回批改任务）、submit_task_grades（批改人提交批改评分）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'start', 'submit', 'withdraw',
            'approve_submission', 'approve_batch', 'grade_submission',
            'assign_grading_task', 'cancel_grading_task', 'submit_task_grades',
          ],
        },
        homeworkId: { type: 'string' },
        submissionId: { type: 'string' },
        assignmentId: { type: 'string' },
        payload: { type: 'object' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'start') {
        const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `/api/homework/${encodeURIComponent(hwId)}/start`, jsonBody: {} });
      }
      if (args.action === 'submit' || args.action === 'withdraw') {
        const subId = cleanText(args.submissionId, 80, 'submissionId', true);
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/homework/submissions/${encodeURIComponent(subId)}/${args.action}`,
          jsonBody: data,
        });
      }
      if (args.action === 'submit_task_grades') {
        const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
        if (Array.isArray(data.items)) {
          data.items = data.items.map(it => (it && typeof it === 'object' ? {
            ...it,
            score: it.score !== undefined ? it.score : it.manualScore,
            note: it.note !== undefined ? it.note : (it.graderNote ?? ''),
          } : it));
        }
        return invokeInternalApi(ctx, runtime, {
          method: 'PUT',
          pathname: `/api/homework/grading-tasks/${encodeURIComponent(assignmentId)}/grade`,
          jsonBody: data,
        });
      }
      const hwId = cleanText(args.homeworkId, 80, 'homeworkId', true);
      const base = `/api/homework/${encodeURIComponent(hwId)}`;
      if (args.action === 'approve_batch') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/submissions/approve-batch`, jsonBody: data });
      }
      if (args.action === 'assign_grading_task') {
        if (data.assignee !== undefined && data.assigneeId === undefined) {
          data.assigneeId = resolveUserIdInput(data.assignee, '作业批改人');
        } else if (data.assigneeId !== undefined) {
          data.assigneeId = resolveUserIdInput(data.assigneeId, '作业批改人');
        }
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/grading-assignments`, jsonBody: data });
      }
      if (args.action === 'cancel_grading_task') {
        const assignmentId = cleanText(args.assignmentId, 80, 'assignmentId', true);
        return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `${base}/grading-assignments/${encodeURIComponent(assignmentId)}` });
      }
      const subId = cleanText(args.submissionId, 80, 'submissionId', true);
      if (args.action === 'approve_submission') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/submissions/${encodeURIComponent(subId)}/approve`, jsonBody: data });
      }
      if (args.action === 'grade_submission') {
        if (data.scores && typeof data.scores === 'object' && !Array.isArray(data.scores)) {
          const normScores = {};
          const normNotes = data.notes && typeof data.notes === 'object' && !Array.isArray(data.notes) ? { ...data.notes } : {};
          for (const [qid, val] of Object.entries(data.scores)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              normScores[qid] = val.manualScore ?? val.score ?? null;
              if (val.graderNote !== undefined || val.note !== undefined) {
                normNotes[qid] = val.graderNote ?? val.note ?? '';
              }
            } else {
              normScores[qid] = val;
            }
          }
          data.scores = normScores;
          data.notes = normNotes;
        }
        return invokeInternalApi(ctx, runtime, { method: 'PUT', pathname: `${base}/submissions/${encodeURIComponent(subId)}/grade`, jsonBody: data });
      }
      fail(400, '不支持的作业批改操作。');
    },
  },

  // 7. Issue Hub (/issues/) & Dev-Issues (/dev-issues/)
  {
    name: 'issues_query',
    scope: 'issues:read',
    description: '查询全站与仓库 Issue 中心（/issues/）：list（列表筛选）、get_site（获取站内反馈 Issue 详情）、get_repo（获取指定业务仓库的 Issue 详情）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get_site', 'get_repo'] },
        number: { type: 'integer', minimum: 1, description: 'get_site / get_repo 时的 Issue 编号' },
        repo: { type: 'string', description: 'get_repo 或 list 按仓库筛选时的仓库名' },
        target: { type: 'string', enum: ['all', 'site', 'repo'] },
        state: { type: 'string', enum: ['all', 'open', 'closed'] },
        completion: { type: 'string', enum: ['all', 'todo', 'in_progress', 'done', 'deferred'] },
        category: { type: 'string' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/issue-hub',
          query: {
            target: args.target && args.target !== 'all' ? args.target : '',
            repo: args.repo || '',
            state: args.state && args.state !== 'all' ? args.state : '',
            completion: args.completion && args.completion !== 'all' ? args.completion : '',
            category: args.category || '',
            q: args.q || '',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 Issue 编号 number。');
      if (args.action === 'get_site') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/issue-hub/site/${num}` });
      }
      const repo = cleanText(args.repo, 80, '仓库名称', true);
      return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/issue-hub/repo/${encodeURIComponent(repo)}/${num}` });
    },
  },
  {
    name: 'issues_mutate',
    scope: 'issues:write',
    description: '发起或操作 Issue：create（创建站内反馈 Issue 或仓库 Issue）、comment（评论）、state（关闭/重开）、completion（标记完成情况 todo/in_progress/done/deferred）、edit（修改标题或正文）、metadata（更新仓库 Issue 标签与负责人）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'comment', 'state', 'completion', 'edit', 'metadata'] },
        target: { type: 'string', enum: ['site', 'repo'], description: '默认 site；操作仓库 Issue 时传 repo 并提供 repo 仓库名' },
        repo: { type: 'string', description: 'target="repo" 时必填仓库名' },
        number: { type: 'integer', minimum: 1, description: '除 create 外必填 Issue 编号' },
        title: { type: 'string' },
        body: { type: 'string' },
        category: { type: 'string', enum: ['bug', 'feature', 'ui', 'procurement', 'feedback', 'other'] },
        state: { type: 'string', enum: ['open', 'closed'] },
        completion: { type: 'string', enum: ['todo', 'in_progress', 'done', 'deferred'] },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const isRepo = args.target === 'repo' || Boolean(args.repo);
      if (args.action === 'create') {
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: '/api/issue-hub',
          jsonBody: {
            target: isRepo ? 'repo' : 'site',
            ...(isRepo ? { repo: cleanText(args.repo, 80, '仓库名称', true) } : {}),
            title: args.title,
            body: args.body || '',
            category: args.category || 'feedback',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 Issue 编号 number。');
      const path = isRepo
        ? `/api/issue-hub/repo/${encodeURIComponent(cleanText(args.repo, 80, '仓库名称', true))}/${num}`
        : `/api/issue-hub/site/${num}`;
      return invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: path,
        jsonBody: {
          action: args.action,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.category !== undefined ? { category: args.category } : {}),
          ...(args.state !== undefined ? { state: args.state } : {}),
          ...(args.completion !== undefined ? { completion: args.completion } : {}),
          ...(args.labels !== undefined ? { labels: args.labels } : {}),
          ...(args.assignees !== undefined ? { assignees: args.assignees } : {}),
        },
      });
    },
  },
  {
    name: 'dev_issues_query',
    scope: 'issues:read',
    description: '查询「开发问题汇总」经验库（/dev-issues/）：list（按组别、问题分类、解决状态或关键词检索）、detail（按编号查看完整问题现象、根因方案与讨论）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'detail'] },
        number: { type: 'integer', minimum: 1, description: 'action=detail 时必填编号' },
        group: { type: 'string', description: '组别筛选（机械组/硬件组/电控组/算法组/宣运组/跨组通用）' },
        resolved: { type: 'string', enum: ['all', 'resolved', 'unresolved'] },
        problemType: { type: 'string' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/dev-issues',
          query: {
            group: args.group || '',
            resolved: args.resolved && args.resolved !== 'all' ? (args.resolved === 'resolved' ? '1' : '0') : '',
            problemType: args.problemType || '',
            q: args.q || '',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的开发问题编号 number。');
      return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/dev-issues/${num}` });
    },
  },
  {
    name: 'dev_issues_mutate',
    scope: 'issues:write',
    description: '登记或维护「开发问题汇总」条目：create（新建问题与复盘）、update（编辑问题详情或解决方案）、comment（追加评论）、resolve（标记已解决并填写方案）、reopen（重新标记未解决）、delete（删除）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'comment', 'resolve', 'reopen', 'delete'] },
        number: { type: 'integer', minimum: 1, description: '除 create 外必填编号' },
        payload: {
          type: 'object',
          description: 'create/update 字段：{ groupName:"电控组", problemType:"CAN / 串口 / 裁判系统通信", title:"...", problemDetail:"...", occurredAt:"YYYY-MM-DD", resolved:true|false, solution:"...", references:[...], referenceNote:"..." }；comment/resolve 时传 { body, solution }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.group && !data.groupName) data.groupName = data.group;
      if (args.action === 'create') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/dev-issues', jsonBody: data });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的开发问题编号 number。');
      if (args.action === 'update') {
        return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `/api/dev-issues/${num}`, jsonBody: data });
      }
      if (args.action === 'delete') {
        return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `/api/dev-issues/${num}` });
      }
      const mappedBody = args.action === 'resolve'
        ? { ...data, action: 'toggle_resolved', resolved: true }
        : args.action === 'reopen'
          ? { ...data, action: 'toggle_resolved', resolved: false }
          : { ...data, action: args.action };
      return invokeInternalApi(ctx, runtime, {
        method: 'POST',
        pathname: `/api/dev-issues/${num}/actions`,
        jsonBody: mappedBody,
      });
    },
  },

  // 8. Collaborative Docs (/collab-docs/)
  {
    name: 'collab_docs_query',
    scope: 'docs:read',
    description: '查询「协作文档」知识库（/collab-docs/）：list（列出各组空间文档、数据表与内置模板）、detail（获取单篇文档正文、结构化表格数据、修订历史与评论）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'detail'] },
        docId: { type: 'integer', minimum: 1, description: 'action=detail 时必填文档 ID' },
        space: { type: 'string', description: '空间筛选（机械组/硬件组/电控组/算法组/宣运组/跨组通用）' },
        category: { type: 'string' },
        vehicleTag: { type: 'string' },
        docType: { type: 'string', enum: ['doc', 'sheet'] },
        starred: { type: 'boolean' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/collab-docs',
          query: {
            space: args.space || '',
            category: args.category || '',
            vehicleTag: args.vehicleTag || '',
            docType: args.docType || '',
            starred: args.starred ? '1' : '',
            q: args.q || '',
          },
        });
      }
      const docId = Math.trunc(Number(args.docId));
      if (!Number.isSafeInteger(docId) || docId < 1) fail(400, '请提供有效的 docId。');
      return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/collab-docs/${docId}` });
    },
  },
  {
    name: 'collab_docs_mutate',
    scope: 'docs:write',
    description: '新建或编辑「协作文档」与结构化数据表：create（新建富文本文档或数据表）、update（保存正文/表格或元数据）、act（comment 评论 / star 收藏 / pin 置顶 / restore_revision 恢复历史版本）、delete（删除）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'act', 'delete'] },
        docId: { type: 'integer', minimum: 1, description: '除 create 外必填文档 ID' },
        payload: {
          type: 'object',
          description: 'create/update: { title, space:"电控组"|"跨组通用", category, vehicleTag, docType:"doc"|"sheet", summary, content, sheetData:{ columns, rows }, editPolicy }；act: { action:"comment"|"star"|"pin"|"restore_revision", body, revisionId }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.space !== undefined && data.spaceName === undefined) data.spaceName = data.space;
      if (data.content !== undefined && data.contentMd === undefined) data.contentMd = data.content;
      if (data.sheetData !== undefined && data.tableData === undefined) data.tableData = data.sheetData;
      if (data.editPolicy !== undefined && data.editScope === undefined) data.editScope = data.editPolicy;
      if (args.action === 'create') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/collab-docs', jsonBody: data });
      }
      const docId = Math.trunc(Number(args.docId));
      if (!Number.isSafeInteger(docId) || docId < 1) fail(400, '请提供有效的 docId。');
      if (args.action === 'update') {
        return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: `/api/collab-docs/${docId}`, jsonBody: data });
      }
      if (args.action === 'delete') {
        return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `/api/collab-docs/${docId}` });
      }
      return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `/api/collab-docs/${docId}/actions`, jsonBody: data });
    },
  },

  // 9. Hosted Business Git Repositories, Albums & Firmware (Strictly User Data Repos, NEVER Website Code)
  {
    name: 'repos_query',
    scope: 'repos:read',
    description: '只读浏览站内托管的团队业务 Git 仓库（CAD、嵌入式工程、文档等用户数据仓库，物理隔离网站自身源码）：list（仓库列表）、get（仓库概览）、branches（分支列表）、tree（目录结构）、browse（浏览目录或读取文本文件内容）、history（提交记录）、compare（对比两个版本）、pulls（合并请求列表）、pull_detail（PR 详情）、locks（LFS 文件锁）、inbox（仓库协作收件箱）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'branches', 'tree', 'browse', 'history', 'compare', 'pulls', 'pull_detail', 'locks', 'inbox'] },
        repo: { type: 'string', description: '业务仓库名称（list / inbox / 全局 pulls 时可省略）' },
        ref: { type: 'string', description: '分支名或 commit OID，默认 main' },
        base: { type: 'string', description: 'compare 时的基准分支或提交' },
        head: { type: 'string', description: 'compare 时的目标分支或提交' },
        path: { type: 'string', description: '仓库内相对文件/目录路径' },
        pullNumber: { type: 'integer', minimum: 1, description: 'pull_detail 时的 PR 编号' },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/repos' });
      if (args.action === 'inbox') return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/inbox' });
      if (args.action === 'pulls' && !args.repo) return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/pulls' });

      const repo = cleanText(args.repo, 80, '仓库名称', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      switch (args.action) {
        case 'get':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: base });
        case 'branches':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/branches` });
        case 'tree':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/tree`, query: { ref: args.ref || 'main', path: args.path || '' } });
        case 'browse':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/browse`, query: { ref: args.ref || 'main', path: args.path || '' } });
        case 'history':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/history`, query: { ref: args.ref || 'main', path: args.path || '', cursor: args.cursor || '0' } });
        case 'compare':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/compare`, query: { base: args.base || 'main', head: args.head || args.ref || 'main', path: args.path || '' } });
        case 'pulls':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/pulls` });
        case 'pull_detail': {
          const num = Math.trunc(Number(args.pullNumber));
          if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 pullNumber。');
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/pulls/${num}`, query: { path: args.path || '' } });
        }
        case 'locks':
          return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/locks` });
        default:
          fail(400, '未知的仓库查询操作。');
      }
    },
  },
  {
    name: 'repos_mutate',
    scope: 'repos:write',
    description: '在有权限的团队业务 Git 仓库中执行协作写入（仅限用户数据仓库，绝不触碰网站自身代码）：create_repo（创建新业务仓库）、update_repo（更新描述或分组）、create_branch / delete_branch（管理分支）、commit_file（在线提交更新单个文本文件）、fork（派生仓库）、create_pull / act_pull（发起或评审/合并 PR）、lock_file / unlock_file（LFS 文件锁）、preference（星标/关注仓库）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create_repo', 'update_repo', 'create_branch', 'delete_branch',
            'commit_file', 'fork', 'create_pull', 'act_pull',
            'lock_file', 'unlock_file', 'preference',
          ],
        },
        repo: { type: 'string', description: '除 create_repo 外必填目标仓库名称' },
        pullNumber: { type: 'integer', minimum: 1, description: 'act_pull 时必填 PR 编号' },
        pullAction: { type: 'string', enum: ['comment', 'approve', 'request_changes', 'merge', 'close', 'reopen'], description: 'act_pull 时的动作' },
        lockId: { type: 'string', description: 'unlock_file 时必填锁 ID' },
        payload: { type: 'object', description: '具体参数对象（如 commit_file: { branch, path, text, message, expectedHead }；create_branch: { name, from }；create_pull: { title, body, base, head, source }）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'create_repo') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/repos', jsonBody: data });
      }
      const repo = cleanText(args.repo, 80, '仓库名称', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      switch (args.action) {
        case 'update_repo':
          return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: base, jsonBody: data });
        case 'create_branch':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/branches`, jsonBody: data });
        case 'delete_branch':
          return invokeInternalApi(ctx, runtime, { method: 'DELETE', pathname: `${base}/branches`, jsonBody: data });
        case 'commit_file':
          return invokeInternalApi(ctx, runtime, { method: 'PUT', pathname: `${base}/file`, jsonBody: data });
        case 'fork':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/forks`, jsonBody: data });
        case 'create_pull':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/pulls`, jsonBody: data });
        case 'act_pull': {
          const num = Math.trunc(Number(args.pullNumber));
          if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 pullNumber。');
          const pAct = cleanText(args.pullAction, 32, 'pullAction', true);
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/pulls/${num}/${encodeURIComponent(pAct)}`, jsonBody: data });
        }
        case 'lock_file':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/locks`, jsonBody: data });
        case 'unlock_file': {
          const lockId = cleanText(args.lockId, 64, 'lockId', true);
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/locks/${encodeURIComponent(lockId)}/unlock`, jsonBody: data });
        }
        case 'preference':
          return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: `${base}/preferences`, jsonBody: data });
        default:
          fail(400, '不支持的仓库修改操作。');
      }
    },
  },
  {
    name: 'albums_access',
    scope: 'repos:read',
    description: '相册工作区（/albums/）：list（相册仓库列表）、view（查看相册活动与照片）、stars（查看星标）、set_star（星标/取消星标照片或活动，需 repos:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'view', 'stars', 'set_star'] },
        repo: { type: 'string', description: '相册仓库名称（除 list 外必填）' },
        ref: { type: 'string', description: '默认 main' },
        targetKind: { type: 'string', enum: ['activity', 'photo'] },
        targetId: { type: 'string', description: '24 位十六进制照片或活动 ID' },
        starred: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/albums' });
      const repo = cleanText(args.repo, 80, '相册仓库名', true);
      const base = `/api/repos/${encodeURIComponent(repo)}`;
      if (args.action === 'view') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/album`, query: { ref: args.ref || 'main' } });
      }
      if (args.action === 'stars') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `${base}/album/stars`, query: { ref: args.ref || 'main' } });
      }
      if (!ctx.scopes.has('repos:write')) fail(403, '修改相册星标需要令牌授予 repos:write 权限。');
      const kind = args.targetKind === 'activity' ? 'activity' : 'photo';
      const tid = cleanText(args.targetId, 40, 'targetId', true);
      return invokeInternalApi(ctx, runtime, {
        method: args.starred === false ? 'DELETE' : 'PUT',
        pathname: `${base}/album/stars/${kind}/${encodeURIComponent(tid)}`,
        query: { ref: args.ref || 'main' },
      });
    },
  },
  {
    name: 'firmware_access',
    scope: 'repos:read',
    description: '上位机固件源码工作区（/firmware/）：overview（各车组与板卡固件分支概览）、files（文件列表）、read_file（读取固件源码文件）、history（提交历史）、compare（对比分支）、commit（向有权限的车辆分支提交固件代码更改，需 repos:write；物理禁止远程烧录 flash 与权限变更）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['overview', 'files', 'read_file', 'history', 'compare', 'commit'] },
        ref: { type: 'string', description: 'main 或 teams/<group>/<dji|dm>' },
        oid: { type: 'string' },
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        baseRef: { type: 'string' },
        headRef: { type: 'string' },
        expectedHead: { type: 'string', description: 'commit 时的期望分支最新 commit OID' },
        message: { type: 'string', description: 'commit 时的提交说明' },
        files: {
          type: 'array',
          description: 'commit 时的更改数组：[{ path, text } 或 { path, remove: true }]',
          items: { type: 'object' },
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'overview') return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/firmware' });
      if (args.action === 'files') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/firmware/files', query: { ref: args.ref || 'main', oid: args.oid || '' } });
      }
      if (args.action === 'read_file') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/file',
          query: { ref: args.ref || 'main', oid: args.oid || '', path: cleanText(args.path, 512, 'path', true) },
        });
      }
      if (args.action === 'history') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/history',
          query: { ref: args.ref || 'main', oid: args.oid || '', path: args.path || '', offset: args.offset || 0 },
        });
      }
      if (args.action === 'compare') {
        return invokeInternalApi(ctx, runtime, {
          method: 'GET',
          pathname: '/api/firmware/compare',
          query: { baseRef: args.baseRef || 'main', headRef: args.headRef || args.ref || 'main', path: args.path || '' },
        });
      }
      if (args.action === 'commit') {
        if (!ctx.scopes.has('repos:write')) fail(403, '提交固件源码修改需要令牌授予 repos:write 权限。');
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: '/api/firmware/commits',
          jsonBody: {
            ref: cleanText(args.ref, 120, 'ref', true),
            expectedHead: cleanText(args.expectedHead, 64, 'expectedHead', true),
            message: cleanText(args.message, 300, 'message', true),
            files: args.files || [],
          },
        });
      }
      fail(400, '未知的上位机固件操作。');
    },
  },

  // 10. Personal Workbench Files & Personal Profile / Auto-Approval
  {
    name: 'workbench_files',
    scope: 'workbench:read',
    description: '本人专属个人文件区（/#/files）：list（列出本人机械盘工作台文件）、read（按文件 ID 读取文本或小型二进制文件）、write（上传或更新本人工作台中的文件，需 workbench:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write'] },
        fileId: { type: 'string', description: 'action=read 时必填文件 UUID' },
        path: { type: 'string', description: 'action=write 时必填相对路径（如 notes/plan.md）' },
        text: { type: 'string', description: 'action=write 时的 UTF-8 文本内容' },
        base64: { type: 'string', description: 'action=write 时的二进制 Base64 内容（与 text 二选一）' },
        ifMatchId: { type: 'string', description: '覆盖已有文件时需传入原文件的 id（防并发覆盖冲突）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      if (args.action === 'list') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/workbench' });
      }
      if (args.action === 'read') {
        const fid = cleanText(args.fileId, 64, 'fileId', true);
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/workbench/files/${encodeURIComponent(fid)}` });
      }
      if (!ctx.scopes.has('workbench:write')) {
        fail(403, '写入个人工作台文件需要令牌授予 workbench:write 权限。');
      }
      const relPath = cleanText(args.path, 512, 'path', true);
      let rawBuf;
      if (typeof args.base64 === 'string' && args.base64.length) {
        rawBuf = Buffer.from(args.base64, 'base64');
      } else if (typeof args.text === 'string') {
        rawBuf = Buffer.from(args.text, 'utf8');
      } else {
        fail(400, 'action=write 时请提供 text 或 base64 内容。');
      }
      if (rawBuf.byteLength > MAX_BODY_BYTES) fail(413, '通过 MCP 单次写入个人文件不能超过 2 MiB。');
      const extraHeaders = args.ifMatchId ? { 'if-match': `"${String(args.ifMatchId).trim()}"` } : {};
      return invokeInternalApi(ctx, runtime, {
        method: 'PUT',
        pathname: '/api/workbench/files',
        query: { path: relPath },
        rawBody: rawBuf,
        extraHeaders,
      });
    },
  },
  {
    name: 'account_preferences',
    scope: 'workbench:read',
    description: '本人公开资料与个人自动审批设置：get_profile（读取个人资料与贡献统计）、update_profile（更新昵称/简介/位置/置顶仓库，需 workbench:write）、get_auto_approvals（读取本人名下可配置的自动审批规则）、update_auto_approvals / apply_pending_auto_approvals（开关自动审批或一键自动审批当前待办，需 workbench:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get_profile', 'update_profile', 'get_auto_approvals', 'update_auto_approvals', 'apply_pending_auto_approvals'] },
        username: { type: 'string', description: 'get_profile 时可选查看指定成员用户名，不传默认查看自己' },
        payload: { type: 'object', description: 'update_profile 或 update_auto_approvals 的参数对象' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'get_profile') {
        const targetUsername = cleanText(args.username || ctx.user.username, 64, 'username', true);
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/profiles/${encodeURIComponent(targetUsername)}` });
      }
      if (args.action === 'get_auto_approvals') {
        return invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/me/auto-approvals' });
      }
      if (!ctx.scopes.has('workbench:write')) {
        fail(403, '修改个人资料或自动审批规则需要令牌授予 workbench:write 权限。');
      }
      if (args.action === 'update_profile') {
        return invokeInternalApi(ctx, runtime, { method: 'PATCH', pathname: '/api/me/profile', jsonBody: data });
      }
      if (args.action === 'update_auto_approvals') {
        return invokeInternalApi(ctx, runtime, { method: 'PUT', pathname: '/api/me/auto-approvals', jsonBody: data });
      }
      if (args.action === 'apply_pending_auto_approvals') {
        return invokeInternalApi(ctx, runtime, { method: 'POST', pathname: '/api/me/auto-approvals/apply-pending', jsonBody: data });
      }
      fail(400, '不支持的个人资料操作。');
    },
  },

  // 11. Serial Port Reading & Optional Sending (/serial/ Web Serial Bridge + /firmware/ Windows Workstation)
  {
    name: 'serial_list_sources',
    scope: 'serial:read',
    description: '列出当前账号下所有可用的串口数据源：包括浏览器已打开并开启共享的「standrobot串口」(/serial/) 实时连接会话（波特率、VID/PID、协议模式、收发字节数、是否允许发送），以及本人配对的「上位机」(/firmware/) Windows 工位串口状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx, _rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const webSessions = listUserSerialBridges(ctx.user.id);
      let stations = [];
      try {
        const res = await invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
        stations = Array.isArray(res?.stations) ? res.stations : [];
      } catch {}
      return {
        serialWriteGrantedOnToken: ctx.scopes.has('serial:write'),
        webSerialSessions: webSessions,
        firmwareStations: stations,
      };
    },
  },
  {
    name: 'serial_read',
    scope: 'serial:read',
    description: '读串口数据：支持读取本人在浏览器打开的「standrobot串口」(/serial/) 实时串口日志、原始 HEX 流、以及解码后的 StandardRobot++ 协议遥测（IMU 欧拉角/角速度、PID 目标与反馈、自定义 debug.* 变量、机器人在线模块、裁判系统血量热量），或读取本人配对工位（source="station"）的串口采样。支持传入 afterSeq 增量追踪新输出。',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['web', 'station'], description: '默认 web（浏览器 /serial/ 实时桥接）；传 station 则读取 /firmware/ 配对工位采样' },
        sessionId: { type: 'string', description: 'source="web" 时可选指定网页会话 ID，不传则自动选取当前已连接设备的会话' },
        stationId: { type: 'string', description: 'source="station" 时可选指定工位 UUID，不传则自动选取在线工位' },
        afterSeq: { type: 'integer', minimum: 0, description: '增量游标：仅返回 seq > afterSeq 的新串口行/采样（首次读取传 0 或不传）' },
        limit: { type: 'integer', minimum: 1, maximum: 300, description: '最大返回行数，默认 80' },
        direction: { type: 'string', enum: ['all', 'rx', 'tx', 'sys'], description: 'source="web" 时按收发方向过滤，默认 rx（仅看接收数据）或 all' },
        contains: { type: 'string', description: '按关键词过滤串口文本或 HEX' },
        includeHex: { type: 'boolean', description: '是否同时返回每行的十六进制原始字节（默认 false，调试二进制协议时建议设 true）' },
        includeTelemetry: { type: 'boolean', description: '是否返回解码后的 StandardRobot++ IMU/PID/Debug 遥测快照（默认 true）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const args = assertObjectArgs(rawArgs);
      if (args.source === 'station') {
        let stationId = String(args.stationId || '').trim();
        if (!stationId) {
          const stRes = await invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
          const list = Array.isArray(stRes?.stations) ? stRes.stations : [];
          const chosen = list.find(s => s.online && s.status?.port) || list.find(s => s.online) || list[0];
          if (!chosen) fail(404, '当前账号尚未配对任何 Windows 上位机工位，或请改用 source="web" 读取浏览器 /serial/ 串口。');
          stationId = chosen.id;
        }
        const [status, samples] = await Promise.all([
          invokeInternalApi(ctx, runtime, { method: 'GET', pathname: `/api/firmware/stations/${encodeURIComponent(stationId)}` }),
          invokeInternalApi(ctx, runtime, {
            method: 'GET',
            pathname: `/api/firmware/stations/${encodeURIComponent(stationId)}/samples`,
            query: { after: Math.max(0, Math.trunc(Number(args.afterSeq) || 0)) },
          }),
        ]);
        const list = Array.isArray(samples?.samples) ? samples.samples : [];
        const nextSeq = list.length ? list[list.length - 1].seq : Math.max(0, Math.trunc(Number(args.afterSeq) || 0));
        return { source: 'station', station: status, samples: list, identity: samples?.identity || null, nextSeq };
      }

      return {
        source: 'web',
        ...readUserSerialBridge(ctx.user.id, {
          sessionId: args.sessionId,
          afterSeq: args.afterSeq,
          limit: args.limit || 80,
          direction: args.direction || 'rx',
          contains: args.contains || '',
          includeHex: Boolean(args.includeHex),
          includeTelemetry: args.includeTelemetry !== false,
        }),
      };
    },
  },
  {
    name: 'serial_send',
    scope: 'serial:write',
    description: '向本人已连接的串口发送指令（高危可选工具：需令牌显式勾选 serial:write 权限，且网页 /serial/ 开启「允许 MCP 发送」）。支持 ASCII 文本或 HEX 十六进制发送，并可设置 waitReceiveMs 在一次调用内直接等待并收回下位机的应答数据；也支持操作本人配对工位的串口（open/write/close，绝不允许固件烧录）。',
    inputSchema: {
      type: 'object',
      required: ['data'],
      properties: {
        source: { type: 'string', enum: ['web', 'station'], description: '默认 web（发送到浏览器 /serial/ 已连接串口）；传 station 则操作 /firmware/ 配对工位串口' },
        sessionId: { type: 'string', description: 'source="web" 时可选指定网页会话 ID' },
        data: { type: 'string', description: '要发送的内容（mode="ascii" 时为文本字符串；mode="hex" 时为十六进制字节如 "AA 55 01 02"；stationAction="open" 时传串口名如 "COM3"）' },
        mode: { type: 'string', enum: ['ascii', 'hex'], description: '发送编码模式，默认 ascii' },
        appendNewline: { type: 'boolean', description: 'mode="ascii" 时是否在末尾自动追加换行符（不传则沿用当前网页串口设置）' },
        newlineMode: { type: 'string', enum: ['rn', 'n', 'r'], description: '换行符类型：rn=\\r\\n，n=\\n，r=\\r' },
        waitReceiveMs: { type: 'integer', minimum: 0, maximum: 3000, description: 'source="web" 发送成功后额外等待接收下位机回复的毫秒数（例如 400），可在返回结果 receivedLines 中直接拿到应答' },
        stationId: { type: 'string', description: 'source="station" 时的工位 UUID' },
        stationAction: { type: 'string', enum: ['write', 'open', 'close'], description: 'source="station" 时的动作，默认 write' },
        baudRate: { type: 'integer', minimum: 300, maximum: 4000000, description: 'source="station" 且 stationAction="open" 时的波特率，默认 115200' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const args = assertObjectArgs(rawArgs);
      if (args.source === 'station') {
        let stationId = String(args.stationId || '').trim();
        const stRes = await invokeInternalApi(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
        const list = Array.isArray(stRes?.stations) ? stRes.stations : [];
        const station = stationId ? list.find(s => s.id === stationId) : (list.find(s => s.online) || list[0]);
        if (!station) fail(404, '找不到在线的配对工位。');
        const act = args.stationAction || 'write';
        if (act === 'open') {
          return invokeInternalApi(ctx, runtime, {
            method: 'POST',
            pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
            jsonBody: {
              id: randomUUID(),
              kind: 'serial-open',
              port: String(args.data || '').trim().toUpperCase(),
              baud: Math.trunc(Number(args.baudRate) || 115200),
            },
          });
        }
        if (act === 'close') {
          return invokeInternalApi(ctx, runtime, {
            method: 'POST',
            pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
            jsonBody: {
              id: randomUUID(),
              kind: 'serial-close',
              ...(station.status?.connection ? { connection: station.status.connection } : {}),
            },
          });
        }
        if (!station.status?.connection) fail(409, '该工位当前尚未打开串口，请先执行 stationAction="open"。');
        let bytes;
        if (args.mode === 'hex') {
          const cleanHex = String(args.data || '').replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
          if (!cleanHex || cleanHex.length % 2 !== 0) fail(400, 'HEX 数据长度必须为偶数位十六进制字符。');
          bytes = Buffer.from(cleanHex, 'hex');
        } else {
          let text = String(args.data ?? '');
          if (args.appendNewline) {
            const nl = args.newlineMode === 'n' ? '\n' : args.newlineMode === 'r' ? '\r' : '\r\n';
            if (!text.endsWith('\n') && !text.endsWith('\r')) text += nl;
          }
          bytes = Buffer.from(text, 'utf8');
        }
        return invokeInternalApi(ctx, runtime, {
          method: 'POST',
          pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
          jsonBody: {
            id: randomUUID(),
            kind: 'serial-write',
            connection: station.status.connection,
            data: bytes.toString('base64'),
          },
        });
      }

      return enqueueUserSerialSend(ctx.user.id, {
        sessionId: args.sessionId,
        data: args.data,
        mode: args.mode || 'ascii',
        appendNewline: args.appendNewline,
        newlineMode: args.newlineMode,
        waitReceiveMs: args.waitReceiveMs || 0,
      });
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map(tool => [tool.name, tool]));

function isToolAllowedForContext(tool, ctx) {
  if (tool.scope === '*') return true;
  return ctx.scopes.has(tool.scope);
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Streamable HTTP Handler (/mcp)
// ---------------------------------------------------------------------------

async function dispatchSingleRpc(payload, ctx, runtime) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return { kind: 'response', status: 400, body: { jsonrpc: '2.0', id: payload?.id ?? null, error: { code: -32600, message: '无效的 JSON-RPC 2.0 请求。' } } };
  }

  const hasId = Object.hasOwn(payload, 'id') && payload.id !== undefined;
  const id = payload.id;
  const method = payload.method;

  if (!hasId || method.startsWith('notifications/')) {
    return { kind: 'notification' };
  }

  if (method === 'initialize') {
    const requested = typeof payload.params?.protocolVersion === 'string' ? payload.params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    recordAudit(ctx.tokenId, ctx.user.id, method, '', 'ok', `protocol=${protocolVersion}`, ctx.ip);
    return {
      kind: 'response',
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: { name: 'gitpolar-workspace-mcp', version: '1.0.0' },
          instructions: 'Gitpolar 个人工作区 MCP 服务。所有工具严格在当前令牌绑定成员的实时职务权限与令牌勾选的 Scopes 交集内执行，已物理隔离网站 UI/后端代码、站点管理后台与远程固件烧录。开始操作前可先调用 gitpolar_get_me 了解当前账号身份、所属组别与在线串口。',
        },
      },
    };
  }

  if (method === 'ping') {
    return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }

  if (method === 'resources/list') {
    return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { resources: [] } } };
  }

  if (method === 'prompts/list') {
    return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { prompts: [] } } };
  }

  if (method === 'tools/list') {
    const tools = TOOLS
      .filter(tool => isToolAllowedForContext(tool, ctx))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    recordAudit(ctx.tokenId, ctx.user.id, method, '', 'ok', `count=${tools.length}`, ctx.ip);
    return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { tools } } };
  }

  if (method === 'tools/call') {
    const toolName = typeof payload.params?.name === 'string' ? payload.params.name : '';
    const tool = TOOL_BY_NAME.get(toolName);
    if (!tool) {
      recordAudit(ctx.tokenId, ctx.user.id, method, toolName, 'denied', '未知工具', ctx.ip);
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, error: { code: -32602, message: `未知 Gitpolar MCP 工具：${toolName}` } } };
    }
    if (!isToolAllowedForContext(tool, ctx)) {
      const hint = tool.scope === 'serial:write'
        ? '串口发送属于默认关闭的可选高危权限，请前往 Gitpolar「设置 → AI / MCP 接入」为当前令牌勾选「串口发送 (serial:write)」权限。'
        : `请前往 Gitpolar「设置 → AI / MCP 接入」检查该令牌是否勾选了 ${tool.scope} 权限。`;
      const msg = `权限不足：当前个人 MCP 令牌未授予 ${tool.scope} 权限。${hint}`;
      recordAudit(ctx.tokenId, ctx.user.id, method, toolName, 'denied', msg, ctx.ip);
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: msg }], isError: true } } };
    }
    try {
      const result = await tool.execute(ctx, payload.params?.arguments, runtime);
      recordAudit(ctx.tokenId, ctx.user.id, method, toolName, 'ok', 'success', ctx.ip);
      return {
        kind: 'response',
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result && typeof result === 'object' && !Array.isArray(result) ? result : { data: result },
          },
        },
      };
    } catch (error) {
      const status = error instanceof HttpError ? (error.status === 403 ? 'denied' : 'error') : 'error';
      const message = error instanceof HttpError ? error.message : 'MCP 工具执行失败。';
      if (!(error instanceof HttpError)) console.error('user-mcp tool failed:', toolName, error);
      recordAudit(ctx.tokenId, ctx.user.id, method, toolName, status, message, ctx.ip);
      return {
        kind: 'response',
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: message }], isError: true },
        },
      };
    }
  }

  return {
    kind: 'response',
    status: 200,
    body: { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的 MCP 方法：${method}` } },
  };
}

export async function handleUserMcp(req, res, runtime) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Authorization');

  const reqOrigin = req.headers.origin;
  if (reqOrigin && reqOrigin !== requestOrigin().origin) {
    fail(403, '禁止跨站浏览器来源直接访问个人 MCP 端点。');
  }

  if (req.method === 'DELETE') {
    res.writeHead(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, DELETE');
    fail(405, 'Gitpolar 个人 MCP 端点请使用 POST 发送 JSON-RPC 2.0 请求。');
  }

  const ip = req.socket?.remoteAddress || 'unknown';
  const ctx = authenticateUserMcpRequest(req, res, ip);

  let payload;
  try {
    payload = await body(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) throw error;
    return json(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON-RPC 请求体解析失败。' } }, 400);
  }

  if (Array.isArray(payload)) {
    if (!payload.length || payload.length > 32) {
      return json(res, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC 批量请求数量须在 1–32 之间。' } }, 400);
    }
    const responses = [];
    for (const item of payload) {
      const out = await dispatchSingleRpc(item, ctx, runtime);
      if (out.kind === 'response') responses.push(out.body);
    }
    if (!responses.length) {
      res.writeHead(202).end();
      return;
    }
    return json(res, responses, 200);
  }

  const out = await dispatchSingleRpc(payload, ctx, runtime);
  if (out.kind === 'notification') {
    res.writeHead(202).end();
    return;
  }
  return json(res, out.body, out.status);
}
