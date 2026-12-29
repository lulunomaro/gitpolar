import { db, ensureColumn, getAccountAccess, getUser, now } from './store.mjs';
import { authProvider, personalWorkspacesEnabled } from './config.mjs';
import { fail } from './auth.mjs';
import { getAgencyAccount, listAgencyAccounts, toAgencyUser } from './agency.mjs';
import { procurementService } from './procurement.mjs';
import {
  assertMcpObjectArgs,
  cleanMcpText,
  createMcpTransportHandler,
  issueMcpTokenMaterial,
  normalizeMcpExpiry,
  parseMcpJsonArray,
} from './core/mcp-engine.mjs';

export const MCP_ENDPOINT_PATH = '/mcp/procurement';
export const MCP_TOKEN_PREFIX = 'gpp_mcp_';

export const MCP_SCOPES = [
  { id: 'procurement:read', label: '只读查询', description: '查询采购单、详情、待办、进度与统计汇总' },
  { id: 'procurement:inventory:read', label: '库存查询', description: '查询现有库存与采购库存配对（需账号具备库存权限）' },
  { id: 'procurement:write', label: '创建与编辑', description: '创建采购/CNC 申请、编辑草稿/退回单、移入或恢复回收站' },
  { id: 'procurement:approve', label: '审批与下单', description: '执行组长初审、采购终审/下单、退回与 CNC 流转（仍校验实时职务）' },
  { id: 'procurement:quote', label: '询价批次', description: '创建、查看并回填铨洲询价批次（需采购负责人或项管权限）' },
  { id: 'procurement:logistics', label: '包裹物流', description: '新增、更新或移除采购单的快递包裹与物流单号' },
];

const SCOPE_SET = new Set(MCP_SCOPES.map(item => item.id));

db.exec(`
  CREATE TABLE IF NOT EXISTS procurement_mcp_tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    plaintext_token TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    team_ids TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    expires_at TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    last_used_ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS procurement_mcp_tokens_user ON procurement_mcp_tokens(user_id);
  CREATE TABLE IF NOT EXISTS procurement_mcp_audit (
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
  CREATE INDEX IF NOT EXISTS procurement_mcp_audit_time ON procurement_mcp_audit(created_at DESC);
`);
ensureColumn('procurement_mcp_tokens', 'plaintext_token', "TEXT NOT NULL DEFAULT ''");

function normalizeScopes(rawScopes, fallbackDefault = true) {
  if (rawScopes === undefined && fallbackDefault) return ['procurement:read'];
  if (!Array.isArray(rawScopes)) fail(400, '权限范围必须为数组。');
  const unique = [...new Set(rawScopes.map(v => String(v || '').trim()).filter(Boolean))];
  if (!unique.length) fail(400, '请至少选择一项 MCP 权限范围。');
  for (const scope of unique) {
    if (!SCOPE_SET.has(scope)) fail(400, `未知的采购 MCP 权限范围：${scope}`);
  }
  return MCP_SCOPES.map(s => s.id).filter(id => unique.includes(id));
}

function normalizeTeamIds(rawTeams) {
  if (rawTeams == null) return [];
  if (!Array.isArray(rawTeams)) fail(400, '车组白名单必须为数组。');
  const unique = [...new Set(rawTeams.map(v => String(v || '').trim()).filter(Boolean))];
  if (!unique.length) return [];
  const validTeams = new Set(procurementService.teams().map(t => t.id));
  for (const teamId of unique) {
    if (!validTeams.has(teamId)) fail(400, `未知车组 ID：${teamId}`);
  }
  return unique;
}

function formatTokenRow(row) {
  if (!row) return null;
  const expiresMs = row.expiresAt ? Date.parse(row.expiresAt) : null;
  const expired = Boolean(expiresMs && Number.isFinite(expiresMs) && expiresMs <= Date.now());
  return {
    id: row.id,
    tokenPrefix: row.tokenPrefix,
    plaintextToken: row.plaintextToken || '',
    name: row.name,
    userId: row.userId,
    username: row.username || '',
    userDisplayName: row.userDisplayName || row.username || '',
    isAgency: Boolean(row.isAgency),
    agencyEnabled: row.isAgency ? Boolean(row.agencyEnabled) : null,
    company: row.company || '',
    scopes: parseMcpJsonArray(row.scopes),
    teamIds: parseMcpJsonArray(row.teamIds),
    enabled: Boolean(row.enabled),
    expired,
    expiresAt: row.expiresAt || null,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt || null,
    lastUsedIp: row.lastUsedIp || '',
  };
}

function selectTokenRow(id) {
  return db.prepare(`
    SELECT t.id, t.hash, t.token_prefix AS tokenPrefix, t.plaintext_token AS plaintextToken, t.name, t.user_id AS userId,
      u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS userDisplayName,
      (a.user_id IS NOT NULL) AS isAgency, COALESCE(a.enabled, 0) AS agencyEnabled, COALESCE(a.company, '') AS company,
      t.scopes, t.team_ids AS teamIds, t.enabled, t.expires_at AS expiresAt,
      t.created_by AS createdBy, t.created_at AS createdAt, t.updated_at AS updatedAt,
      t.last_used_at AS lastUsedAt, t.last_used_ip AS lastUsedIp
    FROM procurement_mcp_tokens t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN agency_accounts a ON a.user_id = t.user_id
    WHERE t.id = ?
  `).get(id);
}

export function listProcurementMcpTokens() {
  return db.prepare(`
    SELECT t.id, t.token_prefix AS tokenPrefix, t.plaintext_token AS plaintextToken, t.name, t.user_id AS userId,
      u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS userDisplayName,
      (a.user_id IS NOT NULL) AS isAgency, COALESCE(a.enabled, 0) AS agencyEnabled, COALESCE(a.company, '') AS company,
      t.scopes, t.team_ids AS teamIds, t.enabled, t.expires_at AS expiresAt,
      t.created_by AS createdBy, t.created_at AS createdAt, t.updated_at AS updatedAt,
      t.last_used_at AS lastUsedAt, t.last_used_ip AS lastUsedIp
    FROM procurement_mcp_tokens t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN agency_accounts a ON a.user_id = t.user_id
    ORDER BY t.created_at DESC, t.id DESC
  `).all().map(formatTokenRow);
}

export function listEligibleMcpUsers() {
  const agencyList = listAgencyAccounts().map(row => ({
    id: row.userId,
    username: row.username,
    name: row.name || row.username,
    isAgency: true,
    company: row.company || '',
    enabled: row.enabled,
  }));
  const agencyIds = new Set(agencyList.map(item => item.id));
  const teamUsers = db.prepare(`
    SELECT u.id, u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS name
    FROM users u
    ORDER BY name, u.id
  `).all()
    .filter(row => !agencyIds.has(row.id))
    .filter(row => {
      const acc = getAccountAccess(row.id);
      if (!acc?.user) return false;
      return authProvider !== 'feishu' || acc.feishuTeam || (personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified);
    })
    .map(row => ({
      id: row.id,
      username: row.username,
      name: row.name,
      isAgency: false,
      company: '',
      enabled: true,
    }));
  return [...agencyList, ...teamUsers];
}

export function listProcurementMcpAudit(limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
  return db.prepare(`
    SELECT a.id, a.token_id AS tokenId, COALESCE(t.name, '(已删除)') AS tokenName,
      COALESCE(t.token_prefix, '') AS tokenPrefix,
      a.user_id AS userId, COALESCE(NULLIF(u.display_name,''), u.username, '') AS userDisplayName,
      a.method, a.tool_name AS toolName, a.status, a.detail, a.ip, a.created_at AS createdAt
    FROM procurement_mcp_audit a
    LEFT JOIN procurement_mcp_tokens t ON t.id = a.token_id
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC
    LIMIT ?
  `).all(safeLimit);
}

function resolveBindableUser(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, '请选择有效的绑定账号。');
  const agency = getAgencyAccount(id);
  if (agency) return { id, isAgency: true };
  const acc = getAccountAccess(id);
  if (!acc?.user) fail(404, '找不到指定的绑定账号。');
  if (authProvider === 'feishu' && !acc.feishuTeam && !(personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified)) {
    fail(400, '该账号当前无有效工作区访问资格，不能绑定 MCP 令牌。');
  }
  return { id, isAgency: false };
}

export function createProcurementMcpToken({ userId, name, scopes, teamIds = [], expiresAt, expiresInDays, createdBy = null }) {
  const bound = resolveBindableUser(userId);
  const cleanName = cleanMcpText(name, 100, '令牌名称', true);
  const normalizedScopes = normalizeScopes(scopes, true);
  const normalizedTeams = normalizeTeamIds(teamIds);
  const normalizedExpiry = normalizeMcpExpiry({ expiresAt, expiresInDays });
  const { id, plaintextToken, tokenHash, tokenPrefix } = issueMcpTokenMaterial(MCP_TOKEN_PREFIX);
  const at = now();
  db.prepare(`
    INSERT INTO procurement_mcp_tokens(
      id, hash, token_prefix, plaintext_token, name, user_id, scopes, team_ids, enabled, expires_at, created_by, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(
    id, tokenHash, tokenPrefix, plaintextToken, cleanName, bound.id,
    JSON.stringify(normalizedScopes), JSON.stringify(normalizedTeams),
    normalizedExpiry, createdBy ?? null, at, at,
  );
  return {
    tokenRecord: formatTokenRow(selectTokenRow(id)),
    plaintextToken,
  };
}

export function updateProcurementMcpToken(id, patch = {}) {
  if (!/^[a-f0-9]{12,64}$/.test(String(id || ''))) fail(404, '找不到指定的采购 MCP 令牌。');
  const existing = selectTokenRow(id);
  if (!existing) fail(404, '找不到指定的采购 MCP 令牌。');
  const nextName = patch.name !== undefined ? cleanMcpText(patch.name, 100, '令牌名称', true) : existing.name;
  const nextScopes = patch.scopes !== undefined ? JSON.stringify(normalizeScopes(patch.scopes, false)) : existing.scopes;
  const nextTeams = patch.teamIds !== undefined ? JSON.stringify(normalizeTeamIds(patch.teamIds)) : existing.teamIds;
  let nextEnabled = existing.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') fail(400, '启用状态须为布尔值。');
    nextEnabled = patch.enabled ? 1 : 0;
  }
  let nextExpiry = existing.expiresAt;
  if (patch.expiresAt !== undefined || patch.expiresInDays !== undefined) {
    nextExpiry = normalizeMcpExpiry({ expiresAt: patch.expiresAt, expiresInDays: patch.expiresInDays });
  }
  if (patch.regenerateToken !== undefined && typeof patch.regenerateToken !== 'boolean') {
    fail(400, '重置令牌参数须为布尔值。');
  }
  let nextHash = existing.hash;
  let nextPrefix = existing.tokenPrefix;
  let nextPlaintext = existing.plaintextToken || '';
  if (patch.regenerateToken) {
    const fresh = issueMcpTokenMaterial(MCP_TOKEN_PREFIX);
    nextHash = fresh.tokenHash;
    nextPrefix = fresh.tokenPrefix;
    nextPlaintext = fresh.plaintextToken;
  }
  db.prepare(`
    UPDATE procurement_mcp_tokens
    SET hash=?, token_prefix=?, plaintext_token=?, name=?, scopes=?, team_ids=?, enabled=?, expires_at=?, updated_at=?
    WHERE id=?
  `).run(nextHash, nextPrefix, nextPlaintext, nextName, nextScopes, nextTeams, nextEnabled, nextExpiry, now(), id);
  return formatTokenRow(selectTokenRow(id));
}

export function deleteProcurementMcpToken(id) {
  if (!/^[a-f0-9]{12,64}$/.test(String(id || ''))) fail(404, '找不到指定的采购 MCP 令牌。');
  const changed = db.prepare('DELETE FROM procurement_mcp_tokens WHERE id=?').run(id).changes;
  if (!changed) fail(404, '找不到指定的采购 MCP 令牌。');
  return { deleted: true, id };
}

async function resolveMcpActor(record) {
  const agency = getAgencyAccount(record.user_id);
  if (agency) {
    if (!agency.enabled) return null;
    const baseUser = getUser(record.user_id);
    if (!baseUser) return null;
    return procurementService.resolveActor(toAgencyUser(baseUser, agency));
  }
  const acc = getAccountAccess(record.user_id);
  if (!acc?.user) return null;
  let scopedUser;
  if (authProvider === 'feishu') {
    if (acc.feishuTeam) {
      // MCP 上下文中绝不继承站点管理员或超管绕过权，仅保留真实采购职务。
      scopedUser = {
        ...acc.user,
        role: acc.user.role === 'admin' ? 'writer' : acc.user.role,
        superAdmin: false,
      };
    } else if (personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified) {
      scopedUser = {
        ...acc.user,
        role: 'reader',
        contributor: false,
        personalOnly: true,
        superAdmin: false,
      };
    } else {
      return null;
    }
  } else {
    scopedUser = {
      ...acc.user,
      role: acc.user.role === 'admin' ? 'writer' : acc.user.role,
      superAdmin: false,
    };
  }
  return procurementService.resolveActor(scopedUser);
}

function assertTeamAllowed(teamIds, teamId) {
  if (!teamIds.length) return;
  if (!teamId || !teamIds.includes(teamId)) {
    fail(403, '当前 MCP 令牌未授权访问该车组的采购数据。');
  }
}

function filterByTeams(rows, teamIds) {
  if (!teamIds.length || !Array.isArray(rows)) return rows;
  const allowed = new Set(teamIds);
  return rows.filter(row => allowed.has(row.teamId));
}

function makeSearchParams(args = {}, keys = []) {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = args[key];
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return params;
}

const assertObjectArgs = args => assertMcpObjectArgs(args, '工具参数必须为对象。');

const TOOLS = [
  {
    name: 'procurement_get_context',
    scope: 'procurement:read',
    description: '获取当前采购 MCP 令牌的绑定身份、有效采购职责、授权范围、限定车组白名单与可用车组列表。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute(ctx) {
      return procurementService.transaction(() => {
        const meta = procurementService.meta(ctx.actor);
        const teams = ctx.teamIds.length ? (meta.teams || []).filter(t => ctx.teamIds.includes(t.id)) : (meta.teams || []);
        return {
          tokenName: ctx.tokenName,
          grantedScopes: [...ctx.scopes],
          allowedTeamIds: ctx.teamIds,
          user: {
            id: ctx.actor.id,
            username: ctx.actor.username,
            name: ctx.actor.name || ctx.actor.username,
            agency: Boolean(ctx.actor.agency),
            company: ctx.actor.company || '',
          },
          roles: {
            procurementChief: Boolean(meta.procurementChief),
            cncManager: Boolean(meta.cncManager),
            cainiaoManager: Boolean(meta.cainiaoManager),
            projectManager: Boolean(meta.projectManager),
            canViewReports: Boolean(meta.canViewReports),
            canSeeInventory: Boolean(meta.canSeeInventory),
            canQuote: Boolean(procurementService.canQuote(ctx.actor)),
          },
          teams,
          states: meta.states,
          logisticsStageLabels: meta.logisticsStageLabels,
        };
      }, false);
    },
  },
  {
    name: 'procurement_list_requests',
    scope: 'procurement:read',
    description: '按车组、状态、申请类型或关键词查询当前账号有权查看的采购/CNC 申请列表。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: '车组 ID，例如 mechanical' },
        state: { type: 'string', description: '状态：draft/submitted/rejected/approved/ordered/received/stocked/machining' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'], description: '申请类型' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'], description: '采购分支筛选：agency(走公司代理)/public_account(走公账)/invoice_pending(公账待补发票)/invoice_uploaded(公账已传发票)' },
        q: { type: 'string', description: '搜索关键词（标题、物料名、规格、单号等）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回最大条数，默认 50' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (args.teamId) assertTeamAllowed(ctx.teamIds, String(args.teamId).trim());
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 50)));
      const params = makeSearchParams(args, ['teamId', 'state', 'requestKind', 'procurementChannel', 'q']);
      return procurementService.transaction(() => {
        const all = filterByTeams(procurementService.listRequests(ctx.actor, params), ctx.teamIds);
        return { total: all.length, requests: all.slice(0, limit) };
      }, false);
    },
  },
  {
    name: 'procurement_get_request',
    scope: 'procurement:read',
    description: '获取单条采购/CNC 申请的完整详情，包含物料明细、询价、包裹物流与审批历史。',
    inputSchema: {
      type: 'object',
      required: ['requestId'],
      properties: {
        requestId: { type: 'string', description: '采购申请 ID' },
        includeTrashed: { type: 'boolean', description: '是否允许查看回收站中的申请' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const requestId = cleanMcpText(args.requestId, 64, '采购申请 ID', true);
      const allowTrashed = Boolean(args.includeTrashed);
      return procurementService.transaction(() => {
        const header = procurementService.requestHeader(ctx.actor, requestId, { allowTrashed });
        assertTeamAllowed(ctx.teamIds, header.teamId);
        return { request: procurementService.detail(ctx.actor, requestId, { allowTrashed }) };
      }, false);
    },
  },
  {
    name: 'procurement_get_inbox',
    scope: 'procurement:read',
    description: '获取当前账号的待审批/待处理采购单与已到货待取件列表。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute(ctx) {
      return procurementService.transaction(() => ({
        requests: filterByTeams(procurementService.pendingRequests(ctx.actor), ctx.teamIds),
        arrivedRequests: filterByTeams(procurementService.arrivedPickupRequests(ctx.actor), ctx.teamIds),
      }), false);
    },
  },
  {
    name: 'procurement_get_workbench',
    scope: 'procurement:read',
    description: '查询采购工作台物料级汇总明细，支持按状态、车组、分类与关键词分页筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        state: { type: 'string' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'] },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'] },
        category: { type: 'string' },
        q: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (args.teamId) assertTeamAllowed(ctx.teamIds, String(args.teamId).trim());
      const params = makeSearchParams(args, ['teamId', 'state', 'requestKind', 'procurementChannel', 'category', 'q', 'offset', 'limit']);
      if (!params.get('limit')) params.set('limit', '50');
      return procurementService.transaction(() => {
        if (!ctx.teamIds.length) return procurementService.workbench(ctx.actor, params);
        // 有车组白名单时，防止跨车组聚合统计（tree/categories/trashCount）泄露。
        const requests = filterByTeams(procurementService.listRequests(ctx.actor, params), ctx.teamIds);
        const wb = procurementService.workbench(ctx.actor, params);
        const items = filterByTeams(wb.items, ctx.teamIds);
        return { requests, items, total: items.length, offset: wb.offset, limit: wb.limit };
      }, false);
    },
  },
  {
    name: 'procurement_get_progress',
    scope: 'procurement:read',
    description: '获取采购与快递包裹物流进度总览。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        stage: { type: 'string' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'] },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (args.teamId) assertTeamAllowed(ctx.teamIds, String(args.teamId).trim());
      const params = makeSearchParams(args, ['teamId', 'stage', 'procurementChannel', 'q']);
      return procurementService.transaction(() => {
        const overview = procurementService.progressOverview(ctx.actor, params);
        if (!ctx.teamIds.length) return overview;
        const allowed = new Set(ctx.teamIds);
        const filteredRequests = Array.isArray(overview.requests)
          ? overview.requests.filter(row => allowed.has(row.teamId))
          : [];
        return { ...overview, requests: filteredRequests };
      }, false);
    },
  },
  {
    name: 'procurement_get_reports',
    scope: 'procurement:read',
    description: '获取采购汇总报表数据（需绑定账号实时具备组长、采购负责人、CNC 负责人或项管权限）。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        state: { type: 'string' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'] },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account', 'invoice_pending', 'invoice_uploaded'] },
        category: { type: 'string' },
        q: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (args.teamId) assertTeamAllowed(ctx.teamIds, String(args.teamId).trim());
      const limit = Math.max(1, Math.min(500, Math.trunc(Number(args.limit) || 200)));
      const params = makeSearchParams(args, ['teamId', 'state', 'requestKind', 'procurementChannel', 'category', 'q']);
      return procurementService.transaction(() => {
        const requests = filterByTeams(procurementService.reportRequests(ctx.actor, params), ctx.teamIds);
        const allowedReqIds = new Set(requests.map(r => r.id));
        const allItems = procurementService.reportItems(ctx.actor, params);
        const items = ctx.teamIds.length ? allItems.filter(it => allowedReqIds.has(it.requestId)) : allItems;
        return {
          requestCount: requests.length,
          itemCount: items.length,
          requests: requests.slice(0, limit),
          items: items.slice(0, limit),
        };
      }, false);
    },
  },
  {
    name: 'procurement_list_inventory',
    scope: 'procurement:inventory:read',
    description: '查询仓库库存列表（需账号具备库存查看权限）。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '搜索物料名、规格或库位' },
        category: { type: 'string' },
        kind: { type: 'string', enum: ['standard', 'machining'] },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (!procurementService.canSeeInventory(ctx.actor)) fail(403, '当前账号无权查看仓库库存。');
      const params = makeSearchParams(args, ['q', 'category', 'kind']);
      return procurementService.transaction(() => procurementService.inventory(params), false);
    },
  },
  {
    name: 'procurement_match_inventory',
    scope: 'procurement:inventory:read',
    description: '批量匹配采购物料与现有仓库库存，辅助避免重复采购。',
    inputSchema: {
      type: 'object',
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              spec: { type: 'string' },
              category: { type: 'string' },
              kind: { type: 'string' },
              unit: { type: 'string' },
              quantity: { type: 'number' },
            },
          },
        },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (!procurementService.canSeeInventory(ctx.actor)) fail(403, '当前账号无权查看仓库库存。');
      return procurementService.transaction(() => procurementService.matchInventoryForProcurement(args), false);
    },
  },
  {
    name: 'procurement_create_request',
    scope: 'procurement:write',
    description: '新建采购或 CNC 申请单（草稿或直接提交），受车组白名单与账号权限约束。',
    inputSchema: {
      type: 'object',
      required: ['title', 'items'],
      properties: {
        title: { type: 'string' },
        teamId: { type: 'string' },
        requestKind: { type: 'string', enum: ['procurement', 'cnc'] },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account'], description: '普通采购分支：agency(走公司代理) 或 public_account(走公账，审批后需提供发票)' },
        notes: { type: 'string' },
        submit: { type: 'boolean' },
        items: { type: 'array', minItems: 1 },
      },
      additionalProperties: true,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (ctx.teamIds.length) {
        const requestedTeam = String(args.teamId || '').trim();
        assertTeamAllowed(ctx.teamIds, requestedTeam);
      }
      return procurementService.transaction(() => {
        const result = procurementService.createRequest(ctx.actor, args);
        if (ctx.teamIds.length && result?.request?.teamId) {
          assertTeamAllowed(ctx.teamIds, result.request.teamId);
        }
        return result;
      }, true);
    },
  },
  {
    name: 'procurement_edit_request',
    scope: 'procurement:write',
    description: '编辑处于草稿或退回状态的采购申请单。',
    inputSchema: {
      type: 'object',
      required: ['requestId'],
      properties: {
        requestId: { type: 'string' },
        title: { type: 'string' },
        teamId: { type: 'string' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account'], description: '普通采购分支：agency(走公司代理) 或 public_account(走公账)' },
        notes: { type: 'string' },
        submit: { type: 'boolean' },
        items: { type: 'array' },
      },
      additionalProperties: true,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const { requestId, ...input } = args;
      const cleanId = cleanMcpText(requestId, 64, '采购申请 ID', true);
      return procurementService.transaction(() => {
        const header = procurementService.requestHeader(ctx.actor, cleanId);
        assertTeamAllowed(ctx.teamIds, header.teamId);
        if (input.teamId !== undefined && ctx.teamIds.length) {
          assertTeamAllowed(ctx.teamIds, String(input.teamId).trim());
        }
        return procurementService.editRequest(ctx.actor, cleanId, input);
      }, true);
    },
  },
  {
    name: 'procurement_trash_request',
    scope: 'procurement:write',
    description: '将采购申请移入回收站（mode=trash）或从回收站恢复（mode=restore）；不提供彻底删除。',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'mode'],
      properties: {
        requestId: { type: 'string' },
        mode: { type: 'string', enum: ['trash', 'restore'] },
        reason: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const cleanId = cleanMcpText(args.requestId, 64, '采购申请 ID', true);
      const mode = String(args.mode || '');
      if (!['trash', 'restore'].includes(mode)) fail(400, 'mode 必须为 trash 或 restore。');
      return procurementService.transaction(() => {
        const header = procurementService.requestHeader(ctx.actor, cleanId, { allowTrashed: mode === 'restore' });
        assertTeamAllowed(ctx.teamIds, header.teamId);
        return mode === 'trash'
          ? procurementService.trashRequest(ctx.actor, cleanId, { reason: args.reason || '' })
          : procurementService.restoreRequest(ctx.actor, cleanId, { reason: args.reason || '' });
      }, true);
    },
  },
  {
    name: 'procurement_request_action',
    scope: 'procurement:approve',
    description: '对采购/CNC 申请执行流转动作（approve/reject/chiefApprove/chiefReject/order/orderReject/cncApprove/cncReject/cncComplete/submit/withdraw/returnItem/addRejectNote），严格校验绑定账号实时职责与车组白名单。',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'action'],
      properties: {
        requestId: { type: 'string' },
        action: {
          type: 'string',
          enum: ['submit', 'withdraw', 'approve', 'reject', 'chiefApprove', 'chiefReject', 'order', 'orderReject', 'receive', 'cncApprove', 'cncReject', 'cncComplete', 'cncProcessingReject', 'returnItem', 'addRejectNote'],
        },
        note: { type: 'string' },
        reason: { type: 'string' },
        itemId: { type: 'string' },
        orderReference: { type: 'string' },
        supplier: { type: 'string' },
        trackingNumber: { type: 'string' },
        teamId: { type: 'string' },
        procurementChannel: { type: 'string', enum: ['agency', 'public_account'] },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const { requestId, ...input } = args;
      const cleanId = cleanMcpText(requestId, 64, '采购申请 ID', true);
      return procurementService.transaction(() => {
        const header = procurementService.requestHeader(ctx.actor, cleanId);
        assertTeamAllowed(ctx.teamIds, header.teamId);
        if (input.teamId !== undefined && ctx.teamIds.length) {
          assertTeamAllowed(ctx.teamIds, String(input.teamId).trim());
        }
        return procurementService.act(ctx.actor, cleanId, input);
      }, true);
    },
  },
  {
    name: 'procurement_create_quote_batch',
    scope: 'procurement:quote',
    description: '为已通过初审的碳板/CNC 零件创建铨洲询价批次（需采购负责人或项管权限）。',
    inputSchema: {
      type: 'object',
      required: ['itemIds'],
      properties: {
        itemIds: { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      if (!Array.isArray(args.itemIds) || !args.itemIds.length) fail(400, 'itemIds 不能为空。');
      return procurementService.transaction(() => {
        if (ctx.teamIds.length) {
          for (const rawItemId of args.itemIds) {
            const teamId = procurementService.itemTeamId(String(rawItemId || '').trim());
            if (teamId) assertTeamAllowed(ctx.teamIds, teamId);
          }
        }
        return { batch: procurementService.quotes.create(ctx.actor, { itemIds: args.itemIds }) };
      }, true);
    },
  },
  {
    name: 'procurement_get_quote_batch',
    scope: 'procurement:quote',
    description: '查看指定铨洲询价批次详情。',
    inputSchema: {
      type: 'object',
      required: ['batchId'],
      properties: { batchId: { type: 'string' } },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const batchId = cleanMcpText(args.batchId, 64, '报价批次 ID', true);
      return procurementService.transaction(() => {
        const batch = procurementService.quotes.batch(ctx.actor, batchId);
        if (ctx.teamIds.length) {
          for (const line of batch.lines || []) {
            const teamId = procurementService.itemTeamId(line.id);
            assertTeamAllowed(ctx.teamIds, teamId);
          }
        }
        return { batch };
      }, false);
    },
  },
  {
    name: 'procurement_update_quote_results',
    scope: 'procurement:quote',
    description: '回填或退回指定铨洲询价批次的报价结果。',
    inputSchema: {
      type: 'object',
      required: ['batchId', 'results'],
      properties: {
        batchId: { type: 'string' },
        returnIssues: { type: 'boolean', description: '为 true 时将 verdict=issue 的零件直接退回并生成修订单' },
        results: {
          type: 'array',
          minItems: 1,
          maxItems: 1000,
          items: {
            type: 'object',
            required: ['itemId', 'expectedState'],
            properties: {
              itemId: { type: 'string' },
              expectedState: { type: 'string', enum: ['pending', 'issue'] },
              operation: { type: 'string', enum: ['cancel'] },
              verdict: { type: 'string', enum: ['pass', 'issue'] },
              reason: { type: 'string' },
              activityPrice: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const { batchId, ...input } = args;
      const cleanId = cleanMcpText(batchId, 64, '报价批次 ID', true);
      return procurementService.transaction(() => {
        if (ctx.teamIds.length) {
          const existing = procurementService.quotes.batch(ctx.actor, cleanId);
          for (const line of existing.lines || []) {
            const teamId = procurementService.itemTeamId(line.id);
            assertTeamAllowed(ctx.teamIds, teamId);
          }
        }
        return { batch: procurementService.quotes.update(ctx.actor, cleanId, input) };
      }, true);
    },
  },
  {
    name: 'procurement_manage_parcel',
    scope: 'procurement:logistics',
    description: '为采购单新增（add）、更新（update）或移除（remove）快递包裹与物流单号。',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'operation'],
      properties: {
        requestId: { type: 'string' },
        operation: { type: 'string', enum: ['add', 'update', 'remove'] },
        parcelId: { type: 'string', description: 'update / remove 必填' },
        orderReference: { type: 'string' },
        trackingNumber: { type: 'string' },
        carrier: { type: 'string' },
        supplier: { type: 'string' },
        title: { type: 'string' },
        stage: { type: 'string' },
        pickupCode: { type: 'string' },
        pickupStation: { type: 'string' },
        lastEvent: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const { requestId, operation, parcelId, ...payload } = args;
      const cleanReqId = cleanMcpText(requestId, 64, '采购申请 ID', true);
      return procurementService.transaction(() => {
        const header = procurementService.requestHeader(ctx.actor, cleanReqId);
        assertTeamAllowed(ctx.teamIds, header.teamId);
        if (operation === 'add') return procurementService.logistics.addParcel(ctx.actor, cleanReqId, payload);
        const cleanParcelId = cleanMcpText(parcelId, 64, '包裹 ID', true);
        if (operation === 'update') return procurementService.logistics.updateParcel(ctx.actor, cleanReqId, cleanParcelId, payload);
        if (operation === 'remove') return procurementService.logistics.removeParcel(ctx.actor, cleanReqId, cleanParcelId);
        fail(400, 'operation 必须为 add、update 或 remove。');
      }, true);
    },
  },
];

export const handleProcurementMcp = createMcpTransportHandler({
  label: 'procurement-mcp',
  serverInfo: { name: 'gitpolar-procurement-mcp', version: '1.0.0' },
  instructions: 'Gitpolar 采购专用只隔离 MCP 服务。所有操作受令牌 scopes、绑定账号实时采购职责与车组白名单三重约束。',
  supportedProtocols: ['2025-03-26', '2024-11-05'],
  capabilities: { tools: { listChanged: false } },
  allowDelete: false,
  allowBatch: false,
  maxBodyBytes: 1024 * 1024,
  originErrorMessage: '禁止跨站来源访问采购 MCP 接口。',
  methodNotAllowedMessage: '采购 MCP 端点仅支持 POST JSON-RPC 2.0 请求。',
  tokenPrefix: MCP_TOKEN_PREFIX,
  tokenTable: 'procurement_mcp_tokens',
  auditTable: 'procurement_mcp_audit',
  realm: 'gitpolar-procurement-mcp',
  authFailLimit: 30,
  authFailWindowMs: 15 * 60 * 1000,
  tokenRateLimit: 120,
  tokenRateWindowMs: 60 * 1000,
  auditRetentionDays: 90,
  resolveContext: async (record) => {
    const actor = await resolveMcpActor(record);
    if (!actor) return null;
    return {
      actor,
      userId: actor.id,
      scopes: new Set(parseMcpJsonArray(record.scopes)),
      teamIds: parseMcpJsonArray(record.team_ids),
    };
  },
  tools: TOOLS,
  formatScopeDenied: (tool) => `权限不足：当前 MCP 令牌未授予 ${tool.scope} 权限。`,
  unknownToolMessage: (toolName) => `未知采购 MCP 工具：${toolName}`,
  fallbackErrorMessage: '采购 MCP 工具执行失败。',
  authMessages: {
    authRateLimited: '无效 MCP 令牌尝试过于频繁，请稍后再试。',
    missingToken: '缺少有效的采购 MCP Bearer 令牌（仅接受 gpp_mcp_ 专用令牌）。',
    invalidToken: '采购 MCP 令牌无效或已停用。',
    expiredToken: '采购 MCP 令牌已过期。',
    inactiveAccount: '采购 MCP 令牌绑定的账号已停用或失去访问资格。',
    tokenRateLimited: '采购 MCP 请求过于频繁，请稍后重试。',
  },
});
