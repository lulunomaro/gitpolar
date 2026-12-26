import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDataDir = mkdtempSync(join(tmpdir(), 'gitpolar-mcp-engine-unit-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = tempDataDir;
process.env.APP_ORIGIN = 'http://127.0.0.1:4317';

const { db } = await import('../backend/store.mjs');
const { HttpError } = await import('../backend/auth.mjs');
const {
  BoundedSlidingWindowLimiter,
  assertMcpObjectArgs,
  cleanMcpText,
  createMcpTransportHandler,
  hashMcpToken,
  issueMcpTokenMaterial,
  normalizeMcpExpiry,
  parseMcpJsonArray,
} = await import('../backend/core/mcp-engine.mjs');
const {
  DEFAULT_MCP_ALLOWED_ROUTES,
  DIRECT_PASS_THROUGH,
  clearDirectServices,
  createInternalApiCaller,
  registerDirectService,
} = await import('../backend/core/internal-call.mjs');

after(() => {
  clearDirectServices();
  try { db.close(); } catch {}
  rmSync(tempDataDir, { recursive: true, force: true });
});

function createMockHttpExchange({
  method = 'POST',
  headers = {},
  ip = '127.0.0.1',
  rawBody = '',
} = {}) {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) normalizedHeaders[k.toLowerCase()] = v;
  }
  const req = {
    method,
    headers: normalizedHeaders,
    complete: true,
    socket: { remoteAddress: ip },
    async *[Symbol.asyncIterator]() {
      if (buf && buf.length) yield buf;
    },
  };

  const resHeaders = new Map();
  const chunks = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) { resHeaders.set(String(k).toLowerCase(), String(v)); },
    getHeader(k) { return resHeaders.get(String(k).toLowerCase()); },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(hdrs)) this.setHeader(k, v);
      this.headersSent = true;
      return this;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      this.headersSent = true;
      return this;
    },
  };

  return {
    req,
    res,
    readResult() {
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed = text;
      try { if (text) parsed = JSON.parse(text); } catch {}
      return { status: res.statusCode, headers: resHeaders, text, value: parsed };
    },
  };
}

test('BoundedSlidingWindowLimiter strictly caps memory under random key flood and recovers after window expiry', () => {
  const limiter = new BoundedSlidingWindowLimiter({
    windowMs: 10_000,
    maxHits: 3,
    maxKeys: 64,
    sweepIntervalMs: 0,
  });

  try {
    const t0 = 1_000_000;

    // 1. Random key flood (10,000 distinct spoofed IPs/tokens) MUST never exceed maxKeys = 64
    for (let i = 0; i < 10_000; i += 1) {
      const res = limiter.consume(`flood-ip-${i}`, t0 + (i % 500));
      assert.equal(res.allowed, true);
      assert.ok(limiter.size <= 64, `expected limiter.size <= 64, got ${limiter.size}`);
    }
    assert.equal(limiter.size, 64);

    // 2. LRU ordering: keep 'hot-ip' active while churning 100 new cold keys -> 'hot-ip' stays tracked & throttled
    limiter.clear();
    assert.equal(limiter.consume('hot-ip', t0).allowed, true);
    assert.equal(limiter.consume('hot-ip', t0 + 10).allowed, true);
    assert.equal(limiter.consume('hot-ip', t0 + 20).allowed, true);
    const blocked = limiter.consume('hot-ip', t0 + 30);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfter, 10);

    for (let i = 0; i < 120; i += 1) {
      limiter.consume(`cold-ip-${i}`, t0 + 40);
      // Touch hot-ip periodically so it remains recently active in LRU order
      if (i % 30 === 0) {
        assert.equal(limiter.consume('hot-ip', t0 + 40).allowed, false);
      }
      assert.ok(limiter.size <= 64);
    }
    assert.equal(limiter.check('hot-ip', t0 + 50).allowed, false);

    // 3. Sliding window recovery: once oldest hit expires past t0 + 10_000, quota opens again
    assert.equal(limiter.check('hot-ip', t0 + 10_001).allowed, true);
    assert.equal(limiter.consume('hot-ip', t0 + 10_001).allowed, true);
    // Now hits are [t0+10, t0+20, t0+10_001] -> 4th hit blocked until t0 + 10_010
    const blockedAgain = limiter.consume('hot-ip', t0 + 10_002);
    assert.equal(blockedAgain.allowed, false);
    assert.equal(blockedAgain.retryAfter, 1);
    assert.equal(limiter.consume('hot-ip', t0 + 10_011).allowed, true);

    // 4. Repeated record() spam on single key caps per-bucket array and expires cleanly on prune()
    for (let i = 0; i < 500; i += 1) {
      limiter.record('brute-force-ip', t0 + 20_000 + i);
    }
    assert.equal(limiter.check('brute-force-ip', t0 + 20_500).allowed, false);
    const removed = limiter.prune(t0 + 40_000);
    assert.ok(removed >= 1);
    assert.equal(limiter.size, 0);
  } finally {
    limiter.stop();
  }
});

test('mcp-engine token/arg helpers enforce strict validation rules', () => {
  assert.equal(cleanMcpText('  hello  ', 10, '标题', true), 'hello');
  assert.throws(() => cleanMcpText('   ', 10, '标题', true), err => err instanceof HttpError && err.status === 400);
  assert.throws(() => cleanMcpText('a\0b', 10, '标题'), err => err instanceof HttpError && err.status === 400);
  assert.throws(() => cleanMcpText('123456', 5, '标题'), err => err instanceof HttpError && err.status === 400);

  assert.deepEqual(parseMcpJsonArray('["a","b"]'), ['a', 'b']);
  assert.deepEqual(parseMcpJsonArray('{"not":"array"}'), []);
  assert.deepEqual(parseMcpJsonArray('invalid-json'), []);

  assert.deepEqual(assertMcpObjectArgs(null), {});
  assert.deepEqual(assertMcpObjectArgs({ k: 1 }), { k: 1 });
  assert.throws(() => assertMcpObjectArgs([1, 2]), err => err instanceof HttpError && err.status === 400);

  assert.equal(normalizeMcpExpiry({}), null);
  const in30Days = normalizeMcpExpiry({ expiresInDays: 30 });
  assert.ok(Date.parse(in30Days) > Date.now() + 29 * 86400_000);
  assert.throws(() => normalizeMcpExpiry({ expiresInDays: 0 }), err => err instanceof HttpError && err.status === 400);
  assert.throws(() => normalizeMcpExpiry({ expiresInDays: 4000 }), err => err instanceof HttpError && err.status === 400);
  assert.throws(() => normalizeMcpExpiry({ expiresAt: '2020-01-01T00:00:00Z' }), err => err instanceof HttpError && err.status === 400);
  assert.throws(() => normalizeMcpExpiry({ expiresAt: 'garbage 2099' }), err => err instanceof HttpError && err.status === 400);

  const mat = issueMcpTokenMaterial('gpu_mcp_');
  assert.match(mat.id, /^[a-f0-9]{24}$/);
  assert.ok(mat.plaintextToken.startsWith('gpu_mcp_'));
  assert.equal(mat.tokenHash, hashMcpToken(mat.plaintextToken));
  assert.equal(mat.tokenPrefix, `${mat.plaintextToken.slice(0, 14)}…`);
});

test('createMcpTransportHandler covers /mcp batching, DELETE 204, protocol 2025-06-18, non-object wrapping, and throttled audit sweeps', async () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_mcp_tokens (
      id TEXT PRIMARY KEY,
      hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      name TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      scopes TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      last_used_at TEXT,
      last_used_ip TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS test_mcp_audit (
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
  `);

  const mat = issueMcpTokenMaterial('gpu_mcp_');
  db.prepare(`
    INSERT INTO test_mcp_tokens(id, hash, token_prefix, name, user_id, scopes, enabled)
    VALUES(?, ?, ?, 'Engine Test Token', 42, '["demo:read"]', 1)
  `).run(mat.id, mat.tokenHash, mat.tokenPrefix);

  const handler = createMcpTransportHandler({
    label: 'test-mcp',
    serverInfo: { name: 'gitpolar-test-mcp', version: '1.0.0' },
    instructions: 'unit test handler',
    supportedProtocols: ['2025-06-18', '2025-03-26', '2024-11-05'],
    allowDelete: true,
    allowBatch: true,
    supportEmptyResourcesAndPrompts: true,
    wrapArrayResult: true,
    tokenPrefix: 'gpu_mcp_',
    tokenTable: 'test_mcp_tokens',
    auditTable: 'test_mcp_audit',
    realm: 'gitpolar-test-mcp',
    authFailLimit: 3,
    tokenRateLimit: 300,
    auditRetentionDays: 90,
    auditSweepEveryWrites: 100,
    limiterSweepIntervalMs: 0,
    resolveContext: (record) => ({
      user: { id: record.user_id, username: 'tester' },
    }),
    tools: [
      {
        name: 'list_numbers',
        scope: 'demo:read',
        description: 'returns an array to test wrapArrayResult',
        inputSchema: { type: 'object', properties: {} },
        execute: () => [10, 20, 30],
      },
      {
        name: 'write_secret',
        scope: 'demo:write',
        description: 'requires demo:write',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ ok: true }),
      },
    ],
  });

  try {
    // 1. DELETE -> 204 without auth; GET -> 405 with Allow: POST, DELETE; bad Origin -> 403
    const delEx = createMockHttpExchange({ method: 'DELETE' });
    await handler(delEx.req, delEx.res, {});
    assert.equal(delEx.readResult().status, 204);

    const getEx = createMockHttpExchange({ method: 'GET' });
    await assert.rejects(() => handler(getEx.req, getEx.res, {}), err => err instanceof HttpError && err.status === 405);
    assert.equal(getEx.res.getHeader('allow'), 'POST, DELETE');

    const originEx = createMockHttpExchange({
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    await assert.rejects(() => handler(originEx.req, originEx.res, {}), err => err instanceof HttpError && err.status === 403);

    // 2. IP auth failure limiter triggers 429 after 3 bad tokens
    for (let i = 0; i < 3; i += 1) {
      const badEx = createMockHttpExchange({
        method: 'POST',
        ip: '10.0.0.99',
        headers: { authorization: `Bearer gpu_mcp_wrong_${i}` },
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      await assert.rejects(() => handler(badEx.req, badEx.res, {}), err => err instanceof HttpError && err.status === 401);
      assert.match(badEx.res.getHeader('www-authenticate') || '', /gitpolar-test-mcp/);
    }
    const throttledEx = createMockHttpExchange({
      method: 'POST',
      ip: '10.0.0.99',
      headers: { authorization: `Bearer ${mat.plaintextToken}` },
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    await assert.rejects(() => handler(throttledEx.req, throttledEx.res, {}), err => err instanceof HttpError && err.status === 429);
    assert.ok(Number(throttledEx.res.getHeader('retry-after')) >= 1);

    // 2b. Behind loopback reverse proxy (127.0.0.1), one client hitting 429 MUST NOT block another public client IP!
    for (let i = 0; i < 3; i += 1) {
      const badProxied = createMockHttpExchange({
        method: 'POST',
        ip: '127.0.0.1',
        headers: {
          'x-forwarded-for': '203.0.113.10',
          authorization: `Bearer gpu_mcp_proxy_wrong_${i}`,
        },
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      await assert.rejects(() => handler(badProxied.req, badProxied.res, {}), err => err instanceof HttpError && err.status === 401);
    }
    const blockedProxied = createMockHttpExchange({
      method: 'POST',
      ip: '127.0.0.1',
      headers: {
        'x-forwarded-for': '203.0.113.10',
        authorization: `Bearer ${mat.plaintextToken}`,
      },
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    await assert.rejects(() => handler(blockedProxied.req, blockedProxied.res, {}), err => err instanceof HttpError && err.status === 429);

    const unaffectedProxied = createMockHttpExchange({
      method: 'POST',
      ip: '127.0.0.1',
      headers: {
        'x-forwarded-for': '203.0.113.20',
        authorization: `Bearer ${mat.plaintextToken}`,
      },
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    await handler(unaffectedProxied.req, unaffectedProxied.res, {});
    assert.equal(unaffectedProxied.readResult().status, 200);

    // 3. Batch JSON-RPC (initialize 2025-06-18 + resources/list + prompts/list + notification + array-returning tool + scope-denied tool)
    const oldExpiredIso = new Date(Date.now() - 120 * 86400_000).toISOString();
    db.prepare(`
      INSERT INTO test_mcp_audit(token_id, user_id, method, tool_name, status, detail, ip, created_at)
      VALUES('old', 42, 'tools/list', '', 'ok', 'stale-before-boot', '127.0.0.1', ?)
    `).run(oldExpiredIso);

    const batchPayload = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'resources/list' },
      { jsonrpc: '2.0', id: 3, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_numbers', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'write_secret', arguments: {} } },
    ];
    const batchEx = createMockHttpExchange({
      method: 'POST',
      headers: { authorization: `Bearer ${mat.plaintextToken}` },
      rawBody: JSON.stringify(batchPayload),
    });
    await handler(batchEx.req, batchEx.res, {});
    const batchOut = batchEx.readResult();
    assert.equal(batchOut.status, 200);
    assert.equal(batchOut.value.length, 5);
    assert.equal(batchOut.value[0].result.protocolVersion, '2025-06-18');
    assert.deepEqual(batchOut.value[1].result, { resources: [] });
    assert.deepEqual(batchOut.value[2].result, { prompts: [] });
    assert.deepEqual(batchOut.value[3].result.structuredContent, { data: [10, 20, 30] });
    assert.equal(batchOut.value[4].result.isError, true);

    // First audit write (initialize) triggered boot sweep and reset counter to 0;
    // the remaining 2 audited calls in the batch (2x tools/call) left counter at 2.
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM test_mcp_audit WHERE detail = 'stale-before-boot'").get().n,
      0,
    );

    // 4. Throttled audit cleanup: inject another expired row; next 97 audited writes (reaching 99 since last sweep)
    // must NOT run full-table DELETE; 98th write (100th since last sweep) sweeps it!
    db.prepare(`
      INSERT INTO test_mcp_audit(token_id, user_id, method, tool_name, status, detail, ip, created_at)
      VALUES('old', 42, 'tools/list', '', 'ok', 'stale-mid-window', '127.0.0.1', ?)
    `).run(oldExpiredIso);

    for (let i = 0; i < 97; i += 1) {
      const ex = createMockHttpExchange({
        method: 'POST',
        headers: { authorization: `Bearer ${mat.plaintextToken}` },
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'tools/list' }),
      });
      await handler(ex.req, ex.res, {});
    }
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM test_mcp_audit WHERE detail = 'stale-mid-window'").get().n,
      1,
      'throttled audit cleanup should skip DELETE before reaching 100 writes',
    );

    const sweepTriggerEx = createMockHttpExchange({
      method: 'POST',
      headers: { authorization: `Bearer ${mat.plaintextToken}` },
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/list' }),
    });
    await handler(sweepTriggerEx.req, sweepTriggerEx.res, {});
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM test_mcp_audit WHERE detail = 'stale-mid-window'").get().n,
      0,
      '100th audit write must trigger expired audit cleanup',
    );
  } finally {
    handler.stop();
  }
});

test('internal-call explicit allowlist deterministically rejects unlisted/admin/flash routes with 403 and supports direct services', async () => {
  const caller = createInternalApiCaller();
  const memberCtx = {
    user: { id: 7, username: 'ec-member', role: 'writer', personalOnly: false, agency: false },
    ip: '127.0.0.1',
  };
  const agencyCtx = {
    user: { id: 8, username: 'agency-bot', role: 'reader', personalOnly: true, agency: true },
    ip: '127.0.0.1',
  };

  // 1. All unlisted, admin, auth, token, stream, roster, feishu-projects, firmware management & flash routes MUST fail with 403
  const forbiddenRequests = [
    { method: 'GET', pathname: '/api/admin' },
    { method: 'GET', pathname: '/api/admin/overview' },
    { method: 'POST', pathname: '/api/admin/users' },
    { method: 'GET', pathname: '/api/admin/mcp-tokens' },
    { method: 'GET', pathname: '/api/users' },
    { method: 'POST', pathname: '/api/users' },
    { method: 'GET', pathname: '/api/tokens' },
    { method: 'DELETE', pathname: '/api/tokens/deadbeef1234' },
    { method: 'GET', pathname: '/api/me/mcp-tokens' },
    { method: 'POST', pathname: '/api/me/mcp-tokens' },
    { method: 'DELETE', pathname: '/api/me/mcp-tokens/deadbeef123456' },
    { method: 'POST', pathname: '/api/setup' },
    { method: 'POST', pathname: '/api/login' },
    { method: 'POST', pathname: '/api/login/agency' },
    { method: 'POST', pathname: '/api/logout' },
    { method: 'GET', pathname: '/api/feishu-cli/status' },
    { method: 'GET', pathname: '/api/events' },
    { method: 'GET', pathname: '/api/notifications/stream' },
    { method: 'POST', pathname: '/api/serial/bridge/sync' },
    { method: 'GET', pathname: '/api/tasks/roster' },
    { method: 'POST', pathname: '/api/tasks/roster' },
    { method: 'GET', pathname: '/api/tasks/feishu-projects' },
    { method: 'POST', pathname: '/api/firmware/initialize' },
    { method: 'GET', pathname: '/api/firmware/teams' },
    { method: 'POST', pathname: '/api/firmware/station' },
    { method: 'POST', pathname: '/api/firmware/stations/pair' },
    { method: 'DELETE', pathname: '/api/firmware/stations/st-1' },
    { method: 'POST', pathname: '/api/firmware/access' },
    { method: 'PUT', pathname: '/api/firmware/access' },
    { method: 'DELETE', pathname: '/api/firmware/access' },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: { id: 'j1', kind: 'flash', ref: 'main' } },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', rawBody: JSON.stringify({ id: 'j2', kind: 'flash' }) },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: { id: 'j3', kind: 'erase' } },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: {} },
    { method: 'GET', pathname: '/api/brand-new-unlisted-endpoint' },
    { method: 'GET', pathname: '/api/tasks/../admin/overview' },
    { method: 'GET', pathname: '/api/tasks/%2e%2e/admin' },
    { method: 'GET', pathname: '/api/notifications/conversations/foo%2Fmembers%2F1' },
    { method: 'GET', pathname: '/api/tasks/%252e%252e%252fadmin' },
    { method: 'GET', pathname: '/api/tasks\\12' },
    { method: 'GET', pathname: '/api/tasks/\0' },
    { method: 'GET', pathname: '/mcp' },
  ];

  let apiCalled = false;
  const unexpectedRuntime = {
    api() {
      apiCalled = true;
      throw new Error('runtime.api must NEVER be reached for forbidden routes');
    },
  };

  for (const reqSpec of forbiddenRequests) {
    assert.equal(caller.isAllowed({ ...reqSpec, ctx: memberCtx }), false, `expected ${reqSpec.method} ${reqSpec.pathname} to be rejected`);
    await assert.rejects(
      () => caller(memberCtx, unexpectedRuntime, reqSpec),
      err => err instanceof HttpError && err.status === 403,
      `expected 403 for ${reqSpec.method} ${reqSpec.pathname}`,
    );
  }
  assert.equal(apiCalled, false);

  // Agency user calling a member-allowed non-procurement route MUST also receive deterministic 403
  await assert.rejects(
    () => caller(agencyCtx, unexpectedRuntime, { method: 'GET', pathname: '/api/tasks' }),
    err => err instanceof HttpError && err.status === 403,
  );

  // 2. Legitimate routes across all 16 user-mcp domains are explicitly permitted
  const allowedSamples = [
    { method: 'GET', pathname: '/api/tasks' },
    { method: 'POST', pathname: '/api/tasks' },
    { method: 'GET', pathname: '/api/tasks/12' },
    { method: 'POST', pathname: '/api/tasks/12' },
    { method: 'DELETE', pathname: '/api/tasks/12' },
    { method: 'GET', pathname: '/api/notifications/summary' },
    { method: 'PUT', pathname: '/api/notifications/settings' },
    { method: 'POST', pathname: '/api/notifications/conversations/conv-1/solitaires' },
    { method: 'PATCH', pathname: '/api/notifications/solitaires/sol-1/entries/3' },
    { method: 'GET', pathname: '/api/warehouse' },
    { method: 'POST', pathname: '/api/warehouse/pending/batch-receive' },
    { method: 'GET', pathname: '/api/exams' },
    { method: 'POST', pathname: '/api/exams/papers/p-1/publish' },
    { method: 'PUT', pathname: '/api/exams/attempts/att-1/answers/q-1' },
    { method: 'POST', pathname: '/api/exams/ex-1/attempts/att-1/approve' },
    { method: 'GET', pathname: '/api/homework' },
    { method: 'POST', pathname: '/api/homework/hw-1/feishu-remind' },
    { method: 'PUT', pathname: '/api/homework/hw-1/submissions/sub-1/grade' },
    { method: 'GET', pathname: '/api/issue-hub/repo/gimbal/8' },
    { method: 'POST', pathname: '/api/dev-issues/5/actions' },
    { method: 'PATCH', pathname: '/api/collab-docs/9' },
    { method: 'GET', pathname: '/api/inbox' },
    { method: 'GET', pathname: '/api/pulls' },
    { method: 'GET', pathname: '/api/albums' },
    { method: 'PUT', pathname: '/api/repos/gimbal/file' },
    { method: 'POST', pathname: '/api/repos/gimbal/pulls/3/approve' },
    { method: 'PUT', pathname: '/api/repos/photos/album/stars/photo/abcdef0123456789abcdef01' },
    { method: 'GET', pathname: '/api/firmware' },
    { method: 'GET', pathname: '/api/firmware/access' },
    { method: 'GET', pathname: '/api/firmware/branches' },
    { method: 'POST', pathname: '/api/firmware/commits' },
    { method: 'GET', pathname: '/api/firmware/stations/st-1/samples' },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: { id: 'j-open', kind: 'serial-open', port: 'COM3', baud: 115200 } },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: { id: 'j-tx', kind: 'serial-write', data: 'UElORw==' } },
    { method: 'POST', pathname: '/api/firmware/stations/st-1/jobs', jsonBody: { id: 'j-close', kind: 'serial-close' } },
    { method: 'PUT', pathname: '/api/workbench/files' },
    { method: 'GET', pathname: '/api/profiles/ec-member' },
    { method: 'PATCH', pathname: '/api/me/profile' },
    { method: 'POST', pathname: '/api/me/auto-approvals/apply-pending' },
  ];
  assert.ok(DEFAULT_MCP_ALLOWED_ROUTES.length >= 40);
  for (const okSpec of allowedSamples) {
    assert.equal(caller.isAllowed({ ...okSpec, ctx: memberCtx }), true, `expected ${okSpec.method} ${okSpec.pathname} to be allowed`);
  }

  // 3. Direct Service bypasses runtime.api completely (zero stream, zero JSON double-serialization), yet NEVER bypasses allowlist!
  const unregisterGlobal = registerDirectService('GET', /^\/api\/exams\/([^/]+)$/, async ({ user, params, match }) => {
    if (match[1] === 'fallback-exam') return DIRECT_PASS_THROUGH;
    return { direct: true, examId: match[1], viewer: user.username, manage: params.get('manage') === '1' };
  });
  // Even if someone registers a direct service on /api/admin/overview, allowlist gate still rejects 403 first!
  const unregisterIllegal = caller.registerDirectService('GET', '/api/admin/overview', async () => ({ leaked: true }));

  try {
    const directRes = await caller(memberCtx, unexpectedRuntime, {
      method: 'GET',
      pathname: '/api/exams/ex-direct-1',
      query: { manage: '1' },
    });
    assert.deepEqual(directRes, { direct: true, examId: 'ex-direct-1', viewer: 'ec-member', manage: true });

    await assert.rejects(
      () => caller(memberCtx, unexpectedRuntime, { method: 'GET', pathname: '/api/admin/overview' }),
      err => err instanceof HttpError && err.status === 403,
    );

    // 4. Chained direct services support seamless DIRECT_PASS_THROUGH handoff without ever touching runtime.api,
    //    and any allowed route without an active direct service deterministically fails with 501 (fake HTTP stream retired)
    const unregisterSecondary = caller.registerDirectService('GET', /^\/api\/exams\/([^/]+)$/, async ({ user, query, match }) => {
      if (match[1] === 'unhandled-exam') return DIRECT_PASS_THROUGH;
      return {
        chainedFromPassThrough: true,
        examId: match[1],
        viewer: user.username,
        manage: query.manage,
      };
    });

    try {
      const chainedRes = await caller(memberCtx, unexpectedRuntime, {
        method: 'GET',
        pathname: '/api/exams/fallback-exam',
        query: { manage: '1' },
      });
      assert.deepEqual(chainedRes, {
        chainedFromPassThrough: true,
        examId: 'fallback-exam',
        viewer: 'ec-member',
        manage: '1',
      });
      assert.equal(apiCalled, false);
    } finally {
      unregisterSecondary();
    }

    // When all matching direct services return DIRECT_PASS_THROUGH, or no direct service is registered,
    // caller deterministically throws 501 without falling back to any fake HTTP stream
    await assert.rejects(
      () => caller(memberCtx, unexpectedRuntime, {
        method: 'GET',
        pathname: '/api/exams/fallback-exam',
        query: { manage: '1' },
      }),
      err => err instanceof HttpError && err.status === 501,
    );
    await assert.rejects(
      () => caller(memberCtx, unexpectedRuntime, {
        method: 'POST',
        pathname: '/api/tasks',
        jsonBody: { title: '未注册直调服务应返回501' },
      }),
      err => err instanceof HttpError && err.status === 501,
    );
    assert.equal(apiCalled, false);

    // 5. Direct service returning oversized payload (> maxResponseBytes) deterministically throws HttpError(413)
    const cappedCaller = createInternalApiCaller({ maxResponseBytes: 128, useGlobalServices: false });
    cappedCaller.registerDirectService('GET', '/api/tasks', () => ({ payload: 'x'.repeat(512) }));
    cappedCaller.registerDirectService('GET', '/api/warehouse', () => 's'.repeat(256));
    cappedCaller.registerDirectService('GET', '/api/inbox', () => Buffer.alloc(256, 0x61));
    cappedCaller.registerDirectService('GET', '/api/pulls', () => new Uint8Array(256));
    cappedCaller.registerDirectService('GET', '/api/albums', () => ({ ok: true }));

    for (const oversizedPath of ['/api/tasks', '/api/warehouse', '/api/inbox', '/api/pulls']) {
      await assert.rejects(
        () => cappedCaller(memberCtx, unexpectedRuntime, { method: 'GET', pathname: oversizedPath }),
        err => err instanceof HttpError && err.status === 413,
        `expected 413 for oversized direct payload on ${oversizedPath}`,
      );
    }
    assert.deepEqual(
      await cappedCaller(memberCtx, unexpectedRuntime, { method: 'GET', pathname: '/api/albums' }),
      { ok: true },
    );
    assert.equal(apiCalled, false);

    // 6. Source-level guard: confirm legacy fake HTTP stream & pseudo-request helpers are completely absent
    const internalCallSource = readFileSync(new URL('../backend/core/internal-call.mjs', import.meta.url), 'utf8');
    assert.equal(internalCallSource.includes('MemoryApiResponse'), false);
    assert.equal(internalCallSource.includes('createLightweightInternalRequest'), false);
  } finally {
    unregisterGlobal();
    unregisterIllegal();
  }
});
