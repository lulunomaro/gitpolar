import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function launch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-procurement-mcp-'));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      AUTH_PROVIDER: 'feishu',
      HOST: '127.0.0.1',
      PORT: String(port),
      APP_ORIGIN: origin,
      DATA_DIR: join(directory, 'data'),
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_LOGIN_APP_ID: '',
      FEISHU_LOGIN_APP_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
    },
  });
  child.stderr.on('data', chunk => { logs += chunk; });
  child.stdout.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode !== null && logs) console.error(logs);
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await rm(directory, { recursive: true, force: true });
  });
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try { if ((await fetch(origin + '/api/health')).ok) break; } catch {}
    await wait(30);
    if (i === 149) throw new Error('测试服务启动失败。');
  }
  const dbPath = join(directory, 'data', 'gitpolar.sqlite');
  const db = new DatabaseSync(dbPath);
  const adminSecret = randomBytes(24).toString('base64url');
  const memberSecret = randomBytes(24).toString('base64url');
  const patSecret = `gitpolar_${randomBytes(24).toString('base64url')}`;
  const at = new Date().toISOString();
  let adminId, memberId, otherId;
  const mechReqId = randomUUID(), mechItemId = randomUUID(), stepFileId = randomUUID();
  const hwReqId = randomUUID(), hwItemId = randomUUID();

  try {
    adminId = Number(db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,0)`).run('mcp-admin', null, '超管', 'admin', at).lastInsertRowid);
    db.prepare('INSERT INTO site_permission_setup(id,user_id) VALUES(1,?)').run(adminId);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-mcp-admin', 't1', adminId, at);
    db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(sha256(adminSecret), adminId, Date.now() + 3600000, 'feishu');
    db.prepare('INSERT INTO tokens(id,hash,user_id,name,created_at) VALUES(?,?,?,?,?)').run(randomBytes(8).toString('hex'), sha256(patSecret), adminId, 'git-pat', at);

    memberId = Number(db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,0)`).run('mcp-member', null, '普通成员', 'writer', at).lastInsertRowid);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-mcp-member', 't1', memberId, at);
    db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(sha256(memberSecret), memberId, Date.now() + 3600000, 'feishu');

    otherId = Number(db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,0)`).run('mcp-other', null, '硬件申请人', 'writer', at).lastInsertRowid);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-mcp-other', 't1', otherId, at);

    db.prepare("INSERT OR IGNORE INTO pc_teams(id,name) VALUES('hardware','硬件组')").run();
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id,user_id,created_at) VALUES('mechanical',?,?)").run(memberId, at);
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id,user_id,created_at) VALUES('hardware',?,?)").run(otherId, at);

    db.prepare(`INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at,mime_type) VALUES(?,?,?,?,?,?,?)`)
      .run(stepFileId, memberId, 'plate.step', 10, sha256('step-bytes'), at, 'application/octet-stream');
    await mkdir(join(directory, 'data', 'procurement', 'files'), { recursive: true });
    await writeFile(join(directory, 'data', 'procurement', 'files', stepFileId), 'step-bytes');
    db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,created_at,updated_at)
      VALUES(?,?,?,?,?,'draft','procurement',?,?)`).run(mechReqId, '机械组碳板采购', 'mechanical', memberId, '', at, at);
    db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,threads,category,plain_holes,discipline,vendor,meta,note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mechItemId, mechReqId, 0, 'machining', '3mm 碳板', '150x40x3', 2, '件', 500, '', '碳纤维', 'CNC', stepFileId, '[]', '碳纤维', '[]', 'mechanical', '碳板厂', '{}', '');
    db.prepare("UPDATE pc_requests SET state='approved' WHERE id=?").run(mechReqId);

    db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,created_at,updated_at)
      VALUES(?,?,?,?,?,'draft','procurement',?,?)`).run(hwReqId, '硬件组芯片采购', 'hardware', otherId, '', at, at);
    db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,threads,category,plain_holes,discipline,vendor,meta,note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(hwItemId, hwReqId, 0, 'standard', 'STM32', 'C123456', 5, '片', 1200, '', '', '', '[]', '电子件', '[]', 'hardware', '立创', '{}', '');
    db.prepare("UPDATE pc_requests SET state='approved' WHERE id=?").run(hwReqId);

    db.prepare(`INSERT INTO pc_inventory(id,kind,name,spec,unit,location,quantity,updated_at,category) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), 'standard', 'M3 螺丝', 'M3*12', '颗', 'A-01', 100, at, '标准件');
  } finally {
    db.close();
  }

  async function req(path, { method = 'GET', cookie = '', bearer = '', originHeader = origin, body } = {}) {
    const headers = {};
    if (originHeader !== null) headers.Origin = originHeader;
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await response.text();
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    return { status: response.status, value, headers: response.headers };
  }

  let rpcId = 1;
  async function mcp(bearer, method, params = undefined, extra = {}) {
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    if (!extra.notification) payload.id = rpcId++;
    return req('/mcp/procurement', {
      method: 'POST',
      bearer,
      originHeader: extra.originHeader ?? null,
      cookie: extra.cookie || '',
      body: payload,
    });
  }

  return {
    origin,
    dbPath,
    adminId,
    memberId,
    otherId,
    mechReqId,
    mechItemId,
    hwReqId,
    adminCookie: `gitpolar_session=${adminSecret}`,
    memberCookie: `gitpolar_session=${memberSecret}`,
    patSecret,
    req,
    mcp,
  };
}

test('procurement MCP enforces strict credential isolation, scope intersection, team allowlist, and agency revocation', { timeout: 60000 }, async t => {
  const s = await launch(t);

  // 1. Endpoint hardening: missing Bearer, cookie-only superAdmin, Git PAT, wrong Origin, non-POST
  const noAuth = await s.req('/mcp/procurement', { method: 'POST', originHeader: null, body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate') || '', /Bearer/i);

  const cookieOnly = await s.mcp('', 'ping', undefined, { cookie: s.adminCookie });
  assert.equal(cookieOnly.status, 401);

  const gitPatRejected = await s.mcp(s.patSecret, 'ping');
  assert.equal(gitPatRejected.status, 401);

  const badOrigin = await s.mcp('', 'ping', undefined, { originHeader: 'https://evil.example' });
  assert.equal(badOrigin.status, 403);

  const getMethod = await s.req('/mcp/procurement', { method: 'GET', originHeader: null });
  assert.equal(getMethod.status, 405);
  assert.equal(getMethod.headers.get('allow'), 'POST');

  // 2. Non-superAdmin cannot manage MCP tokens
  const memberDenied = await s.req('/api/admin/procurement-mcp-tokens', { cookie: s.memberCookie });
  assert.equal(memberDenied.status, 403);

  // 3. Provision agency account + scoped MCP tokens
  const agencyRes = await s.req('/api/admin/agency-accounts', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { username: 'mcp-agency', name: '采购代理', company: '代理公司', password: 'agency-password-999' },
  });
  assert.equal(agencyRes.status, 201);
  const agencyUserId = agencyRes.value.account.userId;

  const readOnlyCreate = await s.req('/api/admin/procurement-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { userId: agencyUserId, name: '代理只读', scopes: ['procurement:read'] },
  });
  assert.equal(readOnlyCreate.status, 201, JSON.stringify(readOnlyCreate.value));
  const readOnlyToken = readOnlyCreate.value.plaintextToken;
  assert.ok(readOnlyToken.startsWith('gpp_mcp_'));

  // 4. Physical cross-module isolation: MCP token MUST be rejected (401) by EVERY non-MCP endpoint
  const forbiddenPaths = [
    '/api/admin/users',
    '/api/admin/procurement-mcp-tokens',
    '/api/repos',
    '/api/users',
    '/api/tokens',
    '/api/tasks',
    '/api/exams',
    '/api/homework',
    '/api/dev-issues',
    '/api/collab-docs',
    '/api/issue-hub',
    '/api/admin/agency-accounts',
    '/api/procurement/workbench',
    '/api/warehouse/records',
    '/api/procurement/requests',
    '/api/notifications',
  ];
  for (const path of forbiddenPaths) {
    const res = await s.req(path, { bearer: readOnlyToken, originHeader: null });
    assert.equal(res.status, 401, `MCP token unexpectedly accepted on ${path}: ${res.status}`);
  }

  // 5. MCP handshake & dynamic tools/list filtering
  const initRes = await s.mcp(readOnlyToken, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.value.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.value.result.serverInfo.name, 'gitpolar-procurement-mcp');

  const notifRes = await s.mcp(readOnlyToken, 'notifications/initialized', {}, { notification: true });
  assert.equal(notifRes.status, 202);

  const pingRes = await s.mcp(readOnlyToken, 'ping');
  assert.equal(pingRes.status, 200);
  assert.deepEqual(pingRes.value.result, {});

  const listToolsRes = await s.mcp(readOnlyToken, 'tools/list');
  const readToolNames = listToolsRes.value.result.tools.map(tool => tool.name);
  assert.ok(readToolNames.includes('procurement_list_requests'));
  assert.ok(!readToolNames.includes('procurement_request_action'));
  assert.ok(!readToolNames.includes('procurement_create_request'));
  assert.ok(!readToolNames.includes('procurement_manage_parcel'));
  assert.ok(!readToolNames.includes('procurement_list_inventory'));

  // Read-only token calling approve/write tool is denied
  const deniedApprove = await s.mcp(readOnlyToken, 'tools/call', {
    name: 'procurement_request_action',
    arguments: { requestId: s.mechReqId, action: 'chiefApprove', orderReference: 'PO-1' },
  });
  assert.equal(deniedApprove.value.result.isError, true);
  assert.match(deniedApprove.value.result.content[0].text, /procurement:approve/);

  // 6. Dual-layer intersection: regular member WITH approve+quote scopes STILL cannot chiefApprove or quote or see other team's request
  const memberTokenRes = await s.req('/api/admin/procurement-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      userId: s.memberId,
      name: '成员越权测试',
      scopes: ['procurement:read', 'procurement:approve', 'procurement:quote'],
    },
  });
  assert.equal(memberTokenRes.status, 201);
  const memberToken = memberTokenRes.value.plaintextToken;

  const memberCannotChief = await s.mcp(memberToken, 'tools/call', {
    name: 'procurement_request_action',
    arguments: { requestId: s.mechReqId, action: 'chiefApprove', orderReference: 'PO-ILLEGAL' },
  });
  assert.equal(memberCannotChief.value.result.isError, true);

  const memberCannotQuote = await s.mcp(memberToken, 'tools/call', {
    name: 'procurement_create_quote_batch',
    arguments: { itemIds: [s.mechItemId] },
  });
  assert.equal(memberCannotQuote.value.result.isError, true);

  const memberCannotSeeHw = await s.mcp(memberToken, 'tools/call', {
    name: 'procurement_get_request',
    arguments: { requestId: s.hwReqId },
  });
  assert.equal(memberCannotSeeHw.value.result.isError, true);

  // 7. Team allowlist isolation + Agency procurement parity
  const agencyScopedRes = await s.req('/api/admin/procurement-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      userId: agencyUserId,
      name: '代理仅限机械组',
      scopes: ['procurement:read', 'procurement:inventory:read', 'procurement:approve', 'procurement:quote', 'procurement:logistics'],
      teamIds: ['mechanical'],
    },
  });
  assert.equal(agencyScopedRes.status, 201);
  const agencyScopedToken = agencyScopedRes.value.plaintextToken;

  const scopedList = await s.mcp(agencyScopedToken, 'tools/call', { name: 'procurement_list_requests', arguments: {} });
  assert.equal(scopedList.value.result.isError, undefined);
  const listedIds = scopedList.value.result.structuredContent.requests.map(r => r.id);
  assert.ok(listedIds.includes(s.mechReqId));
  assert.ok(!listedIds.includes(s.hwReqId));

  const deniedHwDetail = await s.mcp(agencyScopedToken, 'tools/call', {
    name: 'procurement_get_request',
    arguments: { requestId: s.hwReqId },
  });
  assert.equal(deniedHwDetail.value.result.isError, true);
  assert.match(deniedHwDetail.value.result.content[0].text, /白名单|未授权/);

  const invRes = await s.mcp(agencyScopedToken, 'tools/call', { name: 'procurement_list_inventory', arguments: { q: 'M3' } });
  assert.equal(invRes.value.result.isError, undefined);
  assert.ok(invRes.value.result.structuredContent.items.some(i => i.name === 'M3 螺丝'));

  const quoteRes = await s.mcp(agencyScopedToken, 'tools/call', {
    name: 'procurement_create_quote_batch',
    arguments: { itemIds: [s.mechItemId] },
  });
  assert.equal(quoteRes.value.result.isError, undefined, JSON.stringify(quoteRes.value));
  const batchId = quoteRes.value.result.structuredContent.batch.id;
  assert.ok(batchId);

  // Cancel quote so mechReqId becomes orderable, then chiefApprove + add parcel
  const cancelQuote = await s.mcp(agencyScopedToken, 'tools/call', {
    name: 'procurement_update_quote_results',
    arguments: { batchId, results: [{ itemId: s.mechItemId, expectedState: 'pending', operation: 'cancel' }] },
  });
  assert.equal(cancelQuote.value.result.isError, undefined, JSON.stringify(cancelQuote.value));

  const approveRes = await s.mcp(agencyScopedToken, 'tools/call', {
    name: 'procurement_request_action',
    arguments: { requestId: s.mechReqId, action: 'chiefApprove', orderReference: 'PO-MCP-1', supplier: '代理供应商' },
  });
  assert.equal(approveRes.value.result.isError, undefined, JSON.stringify(approveRes.value));
  assert.equal(approveRes.value.result.structuredContent.request.state, 'ordered');

  const parcelRes = await s.mcp(agencyScopedToken, 'tools/call', {
    name: 'procurement_manage_parcel',
    arguments: { requestId: s.mechReqId, operation: 'add', trackingNumber: 'SF999888777', carrier: '顺丰' },
  });
  assert.equal(parcelRes.value.result.isError, undefined, JSON.stringify(parcelRes.value));

  // 8. Disabling the bound agency account IMMEDIATELY revokes MCP token access
  const disableAgency = await s.req(`/api/admin/agency-accounts/${agencyUserId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { enabled: false },
  });
  assert.equal(disableAgency.status, 200);
  assert.equal((await s.mcp(agencyScopedToken, 'ping')).status, 401);

  // 9. SuperAdmin-bound token does NOT inherit superAdmin bypass in MCP
  const adminTokenRes = await s.req('/api/admin/procurement-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      userId: s.adminId,
      name: '超管绑定非特权测试',
      scopes: ['procurement:read', 'procurement:approve'],
      teamIds: ['mechanical'],
    },
  });
  assert.equal(adminTokenRes.status, 201);
  const adminMcpToken = adminTokenRes.value.plaintextToken;
  const adminTokenId = adminTokenRes.value.tokenRecord.id;

  const adminCannotSeeHw = await s.mcp(adminMcpToken, 'tools/call', {
    name: 'procurement_get_request',
    arguments: { requestId: s.hwReqId },
  });
  assert.equal(adminCannotSeeHw.value.result.isError, true);

  // Revoking token immediately returns 401
  const revoked = await s.req(`/api/admin/procurement-mcp-tokens/${adminTokenId}`, { method: 'DELETE', cookie: s.adminCookie });
  assert.equal(revoked.status, 200);
  assert.equal((await s.mcp(adminMcpToken, 'ping')).status, 401);

  // 10. Active tokens remain repeatedly viewable in admin list, while revoked tokens and audit log NEVER leak plaintext tokens
  const adminList = await s.req('/api/admin/procurement-mcp-tokens', { cookie: s.adminCookie });
  assert.equal(adminList.status, 200);
  assert.ok(adminList.value.recentAudit.length >= 5);
  assert.equal(adminList.value.tokens.some(t => t.plaintextToken === readOnlyToken), true);
  assert.equal(adminList.value.tokens.some(t => t.plaintextToken === agencyScopedToken), true);
  assert.equal(JSON.stringify(adminList.value).includes(adminMcpToken), false, 'revoked token must be completely purged');
  assert.equal(JSON.stringify(adminList.value.recentAudit).includes(readOnlyToken), false, 'audit log must not store full plaintext');
  assert.equal(JSON.stringify(adminList.value.recentAudit).includes(agencyScopedToken), false, 'audit log must not store full plaintext');
});

test('procurement MCP sanitizes context, enforces write team allowlist, and rate-limits invalid auth', { timeout: 60000 }, async t => {
  const s = await launch(t);
  const createRes = await s.req('/api/admin/procurement-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      userId: s.memberId,
      name: '写入与限流测试',
      scopes: ['procurement:read', 'procurement:write'],
      teamIds: ['mechanical'],
    },
  });
  assert.equal(createRes.status, 201);
  let token = createRes.value.plaintextToken;
  const tokenId = createRes.value.tokenRecord.id;
  assert.equal(createRes.value.tokenRecord.plaintextToken, token);

  // Admin GET /api/admin/procurement-mcp-tokens repeatedly returns saved plaintextToken
  const listRes1 = await s.req('/api/admin/procurement-mcp-tokens', { cookie: s.adminCookie });
  assert.equal(listRes1.status, 200);
  assert.equal(listRes1.value.tokens.find(t => t.id === tokenId)?.plaintextToken, token);

  // Admin PATCH regenerateToken rotates and persists fresh plaintextToken
  const regenRes = await s.req(`/api/admin/procurement-mcp-tokens/${tokenId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { regenerateToken: true },
  });
  assert.equal(regenRes.status, 200);
  assert.ok(regenRes.value.plaintextToken.startsWith('gpp_mcp_'));
  assert.notEqual(regenRes.value.plaintextToken, token);
  assert.equal((await s.mcp(token, 'ping')).status, 401);
  token = regenRes.value.plaintextToken;
  assert.equal((await s.mcp(token, 'ping')).status, 200);
  const listRes2 = await s.req('/api/admin/procurement-mcp-tokens', { cookie: s.adminCookie });
  assert.equal(listRes2.value.tokens.find(t => t.id === tokenId)?.plaintextToken, token);

  const ctxRes = await s.mcp(token, 'tools/call', { name: 'procurement_get_context', arguments: {} });
  assert.equal(ctxRes.value.result.isError, undefined);
  const sc = ctxRes.value.result.structuredContent;
  assert.equal('users' in sc, false);
  assert.equal('superAdmin' in sc.user, false);
  assert.deepEqual(sc.teams.map(team => team.id), ['mechanical']);

  // Creating a request outside allowed teamIds MUST fail
  const blockedCreate = await s.mcp(token, 'tools/call', {
    name: 'procurement_create_request',
    arguments: {
      title: '非法跨组单',
      teamId: 'hardware',
      items: [{ kind: 'standard', name: 'M3 螺母', spec: 'M3', quantity: 10, unit: '颗', category: '标准件' }],
    },
  });
  assert.equal(blockedCreate.value.result.isError, true);

  // Creating a draft inside allowed teamIds succeeds, and trashing it works
  const okCreate = await s.mcp(token, 'tools/call', {
    name: 'procurement_create_request',
    arguments: {
      title: '机械组草稿测试',
      teamId: 'mechanical',
      items: [{ kind: 'standard', name: 'M3 螺母', spec: 'M3', quantity: 10, unit: '颗', category: '标准件' }],
    },
  });
  assert.equal(okCreate.value.result.isError, undefined, JSON.stringify(okCreate.value));
  const createdId = okCreate.value.result.structuredContent.request.id;
  assert.ok(createdId);

  const trashRes = await s.mcp(token, 'tools/call', {
    name: 'procurement_trash_request',
    arguments: { requestId: createdId, mode: 'trash', reason: '测试清理' },
  });
  assert.equal(trashRes.value.result.isError, undefined, JSON.stringify(trashRes.value));

  // Invalid Bearer attempts trigger 429 rate limiting after threshold
  let got429 = false;
  let retryAfter = '';
  for (let i = 0; i < 35; i++) {
    const res = await s.mcp(`gpp_mcp_invalid_probe_${i}`, 'ping');
    if (res.status === 429) {
      got429 = true;
      retryAfter = res.headers.get('retry-after') || '';
      break;
    }
    assert.equal(res.status, 401);
  }
  assert.equal(got429, true);
  assert.ok(Number(retryAfter) > 0);
});
