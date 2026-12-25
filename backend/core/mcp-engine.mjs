/**
 * @file       mcp-engine.mjs
 * @brief      Gitpolar 统一 MCP（Model Context Protocol）JSON-RPC 2.0 传输引擎、有界滑动窗口限流器与令牌辅助基座。
 * @note       1. 位于 Layer 1 纯内核基础设施层，仅依赖标准库、store.mjs、request-origin.mjs 与 auth.mjs 基础原语；
 *             2. BoundedSlidingWindowLimiter 采用 Map 插入序 LRU + 过期桶回收 + 单桶长度封顶，彻底消除无界 Map 内存泄漏；
 *             3. 审计日志过期清理采用节流策略（默认每 100 次写入或间隔 >= 10 分钟执行一次），避免高频 RPC 下的全表 DELETE 写放大。
 */

import { createHash, randomBytes } from 'node:crypto';
import { db, now } from '../store.mjs';
import { requestOrigin } from '../request-origin.mjs';
import { HttpError, body, fail, json } from '../auth.mjs';

const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 有界滑动窗口限流器。
 * 内存上限严格受 `maxKeys * maxHits` 约束：
 * - 单键时间戳队列最多保留最近 `maxHits` 条有效记录；
 * - 键总数达到 `maxKeys` 时先驱逐已过期空桶，仍满则按 LRU 淘汰最久未活跃的键；
 * - 后台可选挂载 `.unref()` 定时器周期性清理静默过期键。
 */
export class BoundedSlidingWindowLimiter {
  #windowMs;
  #maxHits;
  #maxKeys;
  #buckets = new Map();
  #timer = null;

  constructor({ windowMs, maxHits, maxKeys = 4096, sweepIntervalMs = 60_000 } = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new TypeError('[mcp-engine] windowMs must be a positive finite number');
    }
    if (!Number.isInteger(maxHits) || maxHits < 1) {
      throw new TypeError('[mcp-engine] maxHits must be a positive integer');
    }
    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new TypeError('[mcp-engine] maxKeys must be a positive integer');
    }
    this.#windowMs = windowMs;
    this.#maxHits = maxHits;
    this.#maxKeys = maxKeys;

    if (Number.isFinite(sweepIntervalMs) && sweepIntervalMs > 0) {
      this.#timer = setInterval(() => this.prune(), sweepIntervalMs);
      this.#timer.unref?.();
    }
  }

  get size() {
    return this.#buckets.size;
  }

  get windowMs() {
    return this.#windowMs;
  }

  get maxHits() {
    return this.#maxHits;
  }

  get maxKeys() {
    return this.#maxKeys;
  }

  #readActiveBucket(key, nowMs) {
    const existing = this.#buckets.get(key);
    if (!existing) return null;
    const cutoff = nowMs - this.#windowMs;
    const active = existing.filter(ts => ts > cutoff);
    if (!active.length) {
      this.#buckets.delete(key);
      return null;
    }
    if (active.length !== existing.length) {
      this.#buckets.set(key, active);
    }
    return active;
  }

  #ensureCapacityForNewKey(nowMs) {
    if (this.#buckets.size < this.#maxKeys) return;
    this.prune(nowMs);
    while (this.#buckets.size >= this.#maxKeys) {
      const oldestKey = this.#buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.#buckets.delete(oldestKey);
    }
  }

  #touchBucket(key, values) {
    this.#buckets.delete(key);
    this.#buckets.set(key, values);
  }

  /**
   * 仅检查配额是否可用，不计入命中（用于鉴权前按 IP 拦截高频失败探测）。
   */
  check(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    const values = this.#readActiveBucket(key, nowMs);
    if (values && values.length >= this.#maxHits) {
      const retryAfter = Math.max(1, Math.ceil((values[0] + this.#windowMs - nowMs) / 1000));
      return { allowed: false, retryAfter };
    }
    return { allowed: true, retryAfter: 0 };
  }

  /**
   * 记录一次命中并刷新 LRU 顺序（用于鉴权失败后按 IP 记账）。
   */
  record(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    let values = this.#readActiveBucket(key, nowMs);
    if (!values) {
      this.#ensureCapacityForNewKey(nowMs);
      values = [];
    }
    values.push(nowMs);
    if (values.length > this.#maxHits) {
      values.splice(0, values.length - this.#maxHits);
    }
    this.#touchBucket(key, values);
  }

  /**
   * 原子检查并消费一次配额（用于有效 MCP 令牌的调用速率限制）。
   */
  consume(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    let values = this.#readActiveBucket(key, nowMs);
    if (values && values.length >= this.#maxHits) {
      this.#touchBucket(key, values);
      const retryAfter = Math.max(1, Math.ceil((values[0] + this.#windowMs - nowMs) / 1000));
      return { allowed: false, retryAfter };
    }
    if (!values) {
      this.#ensureCapacityForNewKey(nowMs);
      values = [];
    }
    values.push(nowMs);
    this.#touchBucket(key, values);
    return { allowed: true, retryAfter: 0 };
  }

  /**
   * 扫描并清理所有过期时间桶，保持剩余活跃键原有的 LRU 相对顺序。
   */
  prune(nowMs = Date.now()) {
    const cutoff = nowMs - this.#windowMs;
    let removed = 0;
    for (const [key, values] of this.#buckets) {
      const active = values.filter(ts => ts > cutoff);
      if (!active.length) {
        this.#buckets.delete(key);
        removed += 1;
      } else if (active.length !== values.length) {
        this.#buckets.set(key, active);
      }
    }
    return removed;
  }

  clear() {
    this.#buckets.clear();
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}

export function hashMcpToken(rawToken) {
  return createHash('sha256').update(String(rawToken)).digest('hex');
}

export function issueMcpTokenMaterial(prefix) {
  if (typeof prefix !== 'string' || !prefix) {
    throw new TypeError('[mcp-engine] token prefix must be a non-empty string');
  }
  const id = randomBytes(12).toString('hex');
  const plaintextToken = `${prefix}${randomBytes(32).toString('base64url')}`;
  const tokenHash = hashMcpToken(plaintextToken);
  const tokenPrefix = `${plaintextToken.slice(0, 14)}…`;
  return { id, plaintextToken, tokenHash, tokenPrefix };
}

export function cleanMcpText(value, max, label, required = false) {
  const result = value == null ? '' : String(value).trim();
  if (result.length > max || result.includes('\0') || (required && !result)) {
    fail(400, `${label}无效。`);
  }
  return result;
}

export function parseMcpJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function assertMcpObjectArgs(args, message = '工具参数必须为 JSON 对象。') {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    fail(400, message);
  }
  return args;
}

export function normalizeMcpExpiry({ expiresAt, expiresInDays } = {}) {
  if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
    const days = Number(expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      fail(400, '有效期天数须在 1 至 3650 之间。');
    }
    return new Date(Date.now() + Math.trunc(days) * 24 * 60 * 60 * 1000).toISOString();
  }
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null;
  const raw = String(expiresAt).trim();
  if (!/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(raw)) {
    fail(400, '过期时间格式无效，须包含明确日期（YYYY-MM-DD）。');
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= Date.now()) {
    fail(400, '过期时间必须晚于当前时间。');
  }
  return new Date(parsed).toISOString();
}

function assertSqlIdentifier(name, label) {
  if (typeof name !== 'string' || !SQL_IDENT_RE.test(name)) {
    throw new TypeError(`[mcp-engine] invalid SQL identifier for ${label}: ${String(name)}`);
  }
}

/**
 * 创建统一 Streamable HTTP MCP 传输处理器，完整支持 `/mcp`、`/mcp/procurement` 与 `/mcp/dev-sync`。
 */
export function createMcpTransportHandler({
  label = 'mcp',
  serverInfo,
  instructions = '',
  supportedProtocols = ['2025-06-18', '2025-03-26', '2024-11-05'],
  capabilities = { tools: { listChanged: false } },
  allowDelete = false,
  allowBatch = false,
  maxBatchSize = 32,
  maxBodyBytes = 1024 * 1024,
  supportEmptyResourcesAndPrompts = false,
  originErrorMessage = '禁止跨站来源访问 MCP 接口。',
  methodNotAllowedMessage = 'MCP 端点仅支持 POST JSON-RPC 2.0 请求。',
  tokenPrefix,
  tokenTable,
  auditTable = '',
  realm = 'gitpolar-mcp',
  authFailLimit = 30,
  authFailWindowMs = 15 * 60 * 1000,
  tokenRateLimit = 120,
  tokenRateWindowMs = 60 * 1000,
  limiterMaxKeys = 4096,
  limiterSweepIntervalMs = 60_000,
  auditRetentionDays = 90,
  auditSweepEveryWrites = 100,
  auditSweepIntervalMs = 10 * 60 * 1000,
  resolveContext,
  tools = [],
  isToolAllowed = (tool, ctx) => tool.scope === '*' || ctx.scopes.has(tool.scope),
  formatScopeDenied = (tool) => `权限不足：当前 MCP 令牌未授予 ${tool.scope} 权限。`,
  unknownToolMessage = (toolName) => `未知 MCP 工具：${toolName}`,
  fallbackErrorMessage = 'MCP 工具执行失败。',
  wrapArrayResult = false,
  wrapNonObjectResult = false,
  authMessages = {},
} = {}) {
  if (!serverInfo || typeof serverInfo.name !== 'string' || !serverInfo.name) {
    throw new TypeError('[mcp-engine] serverInfo.name is required');
  }
  if (typeof tokenPrefix !== 'string' || !tokenPrefix) {
    throw new TypeError('[mcp-engine] tokenPrefix is required');
  }
  assertSqlIdentifier(tokenTable, 'tokenTable');
  if (auditTable) assertSqlIdentifier(auditTable, 'auditTable');
  if (typeof resolveContext !== 'function') {
    throw new TypeError('[mcp-engine] resolveContext callback is required');
  }
  if (!Array.isArray(supportedProtocols) || !supportedProtocols.length) {
    throw new TypeError('[mcp-engine] supportedProtocols must be a non-empty array');
  }

  const toolList = [...tools];
  const toolByName = new Map(toolList.map(tool => [tool.name, tool]));
  const shouldWrapNonObject = Boolean(wrapArrayResult || wrapNonObjectResult);
  const wwwAuthenticateValue = `Bearer realm="${realm}"`;

  const messages = {
    authRateLimited: authMessages.authRateLimited || '无效 MCP 令牌尝试过于频繁，请稍后再试。',
    missingToken: authMessages.missingToken || `缺少有效的 MCP Bearer 令牌（仅接受 ${tokenPrefix} 专用令牌）。`,
    invalidToken: authMessages.invalidToken || 'MCP 令牌无效或已停用。',
    expiredToken: authMessages.expiredToken || 'MCP 令牌已过期。',
    inactiveAccount: authMessages.inactiveAccount || 'MCP 令牌绑定的账号已停用或失去访问资格。',
    tokenRateLimited: authMessages.tokenRateLimited || 'MCP 请求过于频繁，请稍后重试。',
  };

  const ipFailLimiter = new BoundedSlidingWindowLimiter({
    windowMs: authFailWindowMs,
    maxHits: authFailLimit,
    maxKeys: limiterMaxKeys,
    sweepIntervalMs: limiterSweepIntervalMs,
  });

  const tokenRateLimiter = new BoundedSlidingWindowLimiter({
    windowMs: tokenRateWindowMs,
    maxHits: tokenRateLimit,
    maxKeys: limiterMaxKeys,
    sweepIntervalMs: limiterSweepIntervalMs,
  });

  let auditWritesSinceSweep = 0;
  let lastAuditSweepMs = 0;

  function recordAudit(tokenId, userId, method, toolName, status, detail, ip) {
    if (!auditTable) return;
    try {
      const nowMs = Date.now();
      auditWritesSinceSweep += 1;
      if (
        lastAuditSweepMs === 0
        || auditWritesSinceSweep >= auditSweepEveryWrites
        || nowMs - lastAuditSweepMs >= auditSweepIntervalMs
      ) {
        auditWritesSinceSweep = 0;
        lastAuditSweepMs = nowMs;
        const cutoff = new Date(nowMs - auditRetentionDays * 24 * 60 * 60 * 1000).toISOString();
        db.prepare(`DELETE FROM ${auditTable} WHERE created_at < ?`).run(cutoff);
      }
      db.prepare(`
        INSERT INTO ${auditTable}(token_id, user_id, method, tool_name, status, detail, ip, created_at)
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
    } catch (error) {
      console.error(`${label} audit failed:`, error.message);
    }
  }

  async function authenticateRequest(req, res, ip) {
    const failLimit = ipFailLimiter.check(ip);
    if (!failLimit.allowed) {
      res.setHeader('Retry-After', String(failLimit.retryAfter));
      fail(429, messages.authRateLimited);
    }

    const authHeader = String(req.headers.authorization || '').trim();
    if (!authHeader.startsWith(`Bearer ${tokenPrefix}`)) {
      ipFailLimiter.record(ip);
      res.setHeader('WWW-Authenticate', wwwAuthenticateValue);
      fail(401, messages.missingToken);
    }

    const rawToken = authHeader.slice('Bearer '.length).trim();
    const record = db.prepare(`SELECT * FROM ${tokenTable} WHERE hash=?`).get(hashMcpToken(rawToken));
    if (!record || !record.enabled) {
      ipFailLimiter.record(ip);
      res.setHeader('WWW-Authenticate', wwwAuthenticateValue);
      fail(401, messages.invalidToken);
    }

    if (record.expires_at) {
      const expiresMs = Date.parse(record.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        ipFailLimiter.record(ip);
        res.setHeader('WWW-Authenticate', wwwAuthenticateValue);
        fail(401, messages.expiredToken);
      }
    }

    let resolved;
    try {
      resolved = await resolveContext(record, { ip, req, res });
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        ipFailLimiter.record(ip);
        if (!res.getHeader?.('WWW-Authenticate')) {
          res.setHeader('WWW-Authenticate', wwwAuthenticateValue);
        }
      }
      throw error;
    }

    if (!resolved) {
      ipFailLimiter.record(ip);
      res.setHeader('WWW-Authenticate', wwwAuthenticateValue);
      fail(401, messages.inactiveAccount);
    }

    const rate = tokenRateLimiter.consume(record.id);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfter));
      fail(429, messages.tokenRateLimited);
    }

    const at = now();
    db.prepare(`UPDATE ${tokenTable} SET last_used_at=?, last_used_ip=? WHERE id=?`)
      .run(at, String(ip).slice(0, 120), record.id);

    const scopes = resolved.scopes instanceof Set
      ? resolved.scopes
      : new Set(Array.isArray(resolved.scopes) ? resolved.scopes : parseMcpJsonArray(record.scopes));
    const userId = resolved.userId
      ?? resolved.user?.id
      ?? resolved.actor?.id
      ?? resolved.developer?.id
      ?? record.user_id;

    return {
      ...resolved,
      tokenId: record.id,
      tokenName: record.name,
      userId,
      scopes,
      ip,
    };
  }

  async function dispatchSingleRpc(payload, ctx, runtime) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      return {
        kind: 'response',
        status: 400,
        body: {
          jsonrpc: '2.0',
          id: (payload && !Array.isArray(payload) ? payload.id : null) ?? null,
          error: { code: -32600, message: '无效的 JSON-RPC 2.0 请求。' },
        },
      };
    }

    const hasId = Object.hasOwn(payload, 'id') && payload.id !== undefined;
    const id = payload.id;
    const method = payload.method;

    if (!hasId || method.startsWith('notifications/')) {
      return { kind: 'notification' };
    }

    if (method === 'initialize') {
      const requested = typeof payload.params?.protocolVersion === 'string' ? payload.params.protocolVersion : '';
      const protocolVersion = supportedProtocols.includes(requested) ? requested : supportedProtocols[0];
      recordAudit(ctx.tokenId, ctx.userId, method, '', 'ok', `protocol=${protocolVersion}`, ctx.ip);
      const effectiveCapabilities = supportEmptyResourcesAndPrompts
        ? {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false },
            ...capabilities,
          }
        : capabilities;
      return {
        kind: 'response',
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: effectiveCapabilities,
            serverInfo,
            instructions,
          },
        },
      };
    }

    if (method === 'ping') {
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: {} } };
    }

    if (supportEmptyResourcesAndPrompts && method === 'resources/list') {
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { resources: [] } } };
    }

    if (supportEmptyResourcesAndPrompts && method === 'prompts/list') {
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { prompts: [] } } };
    }

    if (method === 'tools/list') {
      const visibleTools = toolList
        .filter(tool => isToolAllowed(tool, ctx))
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      recordAudit(ctx.tokenId, ctx.userId, method, '', 'ok', `count=${visibleTools.length}`, ctx.ip);
      return { kind: 'response', status: 200, body: { jsonrpc: '2.0', id, result: { tools: visibleTools } } };
    }

    if (method === 'tools/call') {
      const toolName = typeof payload.params?.name === 'string' ? payload.params.name : '';
      const tool = toolByName.get(toolName);
      if (!tool) {
        recordAudit(ctx.tokenId, ctx.userId, method, toolName, 'denied', '未知工具', ctx.ip);
        return {
          kind: 'response',
          status: 200,
          body: { jsonrpc: '2.0', id, error: { code: -32602, message: unknownToolMessage(toolName) } },
        };
      }
      if (!isToolAllowed(tool, ctx)) {
        const msg = formatScopeDenied(tool, ctx);
        recordAudit(ctx.tokenId, ctx.userId, method, toolName, 'denied', msg, ctx.ip);
        return {
          kind: 'response',
          status: 200,
          body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: msg }], isError: true } },
        };
      }
      try {
        const result = await tool.execute(ctx, payload.params?.arguments, runtime);
        recordAudit(ctx.tokenId, ctx.userId, method, toolName, 'ok', 'success', ctx.ip);
        const structuredContent = shouldWrapNonObject
          ? (result && typeof result === 'object' && !Array.isArray(result) ? result : { data: result })
          : result;
        return {
          kind: 'response',
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent,
            },
          },
        };
      } catch (error) {
        const isHttp = error instanceof HttpError || (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600);
        const status = isHttp ? (error.status === 403 ? 'denied' : 'error') : 'error';
        const message = isHttp ? error.message : fallbackErrorMessage;
        if (!isHttp) {
          console.error(`${label} tool failed:`, toolName, error?.message || error);
        }
        recordAudit(ctx.tokenId, ctx.userId, method, toolName, status, message, ctx.ip);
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

  async function handleMcp(req, res, runtime) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Authorization');

    const reqOrigin = req.headers.origin;
    if (reqOrigin && reqOrigin !== requestOrigin().origin) {
      fail(403, originErrorMessage);
    }

    if (allowDelete && req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', allowDelete ? 'POST, DELETE' : 'POST');
      fail(405, methodNotAllowedMessage);
    }

    const ip = req.socket?.remoteAddress || 'unknown';
    const ctx = await authenticateRequest(req, res, ip);

    let payload;
    try {
      payload = await body(req, maxBodyBytes);
    } catch (error) {
      if (error instanceof HttpError && error.status === 413) throw error;
      return json(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON-RPC 请求体解析失败。' } }, 400);
    }

    if (Array.isArray(payload)) {
      if (!allowBatch) {
        return json(res, { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 JSON-RPC 2.0 请求。' } }, 400);
      }
      if (!payload.length || payload.length > maxBatchSize) {
        return json(
          res,
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: `JSON-RPC 批量请求数量须在 1–${maxBatchSize} 之间。` } },
          400,
        );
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

  handleMcp.stop = () => {
    ipFailLimiter.stop();
    tokenRateLimiter.stop();
  };
  handleMcp.limiters = { ipFailLimiter, tokenRateLimiter };

  return handleMcp;
}
