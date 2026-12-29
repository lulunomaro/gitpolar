/**
 * @file       user-tokens.mjs
 * @brief      个人工作区 MCP（/mcp）令牌与审计表建表、自助令牌 CRUD、管理员令牌管理与实时账号身份解析。
 */

import { db, ensureColumn, getAccountAccess, getUser, now } from '../store.mjs';
import { authProvider, personalWorkspacesEnabled } from '../config.mjs';
import { requestOrigin } from '../request-origin.mjs';
import { authenticate, body, fail, json, requireOrigin } from '../auth.mjs';
import { getAgencyAccount, toAgencyUser } from '../agency.mjs';
import { getBitLearnerAccount, toBitLearnerUser } from '../bit-learner.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import {
  cleanMcpText,
  issueMcpTokenMaterial,
  normalizeMcpExpiry,
  parseMcpJsonArray,
} from '../core/mcp-engine.mjs';

export const USER_MCP_ENDPOINT_PATH = '/mcp';
export const USER_MCP_TOKEN_PREFIX = 'gpu_mcp_';
export const USER_MCP_MAX_BODY_BYTES = 2 * 1024 * 1024;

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
const MAX_TOKENS_PER_USER = 20;

db.exec(`
  CREATE TABLE IF NOT EXISTS user_mcp_tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    plaintext_token TEXT NOT NULL DEFAULT '',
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
ensureColumn('user_mcp_tokens', 'plaintext_token', "TEXT NOT NULL DEFAULT ''");

export function resolveLiveMcpUser(userId) {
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

function formatTokenRow(row) {
  if (!row) return null;
  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : null;
  const expired = Boolean(expiresMs && Number.isFinite(expiresMs) && expiresMs <= Date.now());
  return {
    id: row.id,
    tokenPrefix: row.token_prefix,
    plaintextToken: row.plaintext_token || '',
    name: row.name,
    userId: row.user_id,
    scopes: parseMcpJsonArray(row.scopes),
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
  const cleanName = cleanMcpText(name, 100, '令牌名称', true);
  const normalizedScopes = normalizeScopesForUser(user, scopes, true);
  const normalizedExpiry = normalizeMcpExpiry({ expiresAt, expiresInDays });
  const { id, plaintextToken, tokenHash, tokenPrefix } = issueMcpTokenMaterial(USER_MCP_TOKEN_PREFIX);
  const at = now();
  db.prepare(`
    INSERT INTO user_mcp_tokens(
      id, hash, token_prefix, plaintext_token, name, user_id, scopes, enabled, expires_at, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id, tokenHash, tokenPrefix, plaintextToken, cleanName, user.id,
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
  const nextName = patch.name !== undefined ? cleanMcpText(patch.name, 100, '令牌名称', true) : existing.name;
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
    nextExpiry = normalizeMcpExpiry({ expiresAt: patch.expiresAt, expiresInDays: patch.expiresInDays });
  }
  if (patch.regenerateToken !== undefined && typeof patch.regenerateToken !== 'boolean') {
    fail(400, '重置令牌参数须为布尔值。');
  }
  let nextHash = existing.hash;
  let nextPrefix = existing.token_prefix;
  let nextPlaintext = existing.plaintext_token || '';
  if (patch.regenerateToken) {
    const fresh = issueMcpTokenMaterial(USER_MCP_TOKEN_PREFIX);
    nextHash = fresh.tokenHash;
    nextPrefix = fresh.tokenPrefix;
    nextPlaintext = fresh.plaintextToken;
  }
  db.prepare(`
    UPDATE user_mcp_tokens
    SET hash=?, token_prefix=?, plaintext_token=?, name=?, scopes=?, enabled=?, expires_at=?, updated_at=?
    WHERE id=? AND user_id=?
  `).run(nextHash, nextPrefix, nextPlaintext, nextName, nextScopes, nextEnabled, nextExpiry, now(), cleanId, user.id);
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
    const admin = isFullSiteAdmin(liveUser);
    return {
      kind: admin ? 'admin' : 'member',
      label: admin ? '管理员' : '团队成员',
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
  if (auth.token) {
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
      const payload = await body(req);
      const tokenRecord = updateUserMcpToken(user, itemMatch[1], payload);
      return json(res, {
        tokenRecord,
        ...(payload?.regenerateToken ? { plaintextToken: tokenRecord.plaintextToken } : {}),
      });
    }
    if (req.method === 'DELETE') {
      return json(res, deleteUserMcpToken(user, itemMatch[1]));
    }
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到个人 MCP 令牌管理接口。');
}
