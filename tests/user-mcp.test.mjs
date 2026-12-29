import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function launchTestServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-user-mcp-'));
  await mkdir(join(directory, 'workspaces'), { recursive: true });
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
      FEISHU_PERSONAL_WORKSPACES: 'true',
      WORKSPACE_FILES_DIR: join(directory, 'workspaces'),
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
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(directory, { recursive: true, force: true });
  });

  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try {
      if ((await fetch(origin + '/api/health')).ok) break;
    } catch {}
    await wait(30);
    if (i === 159) throw new Error('测试服务启动超时：\n' + logs);
  }

  const dbPath = join(directory, 'data', 'gitpolar.sqlite');
  const db = new DatabaseSync(dbPath);
  const adminSecret = randomBytes(24).toString('base64url');
  const leaderSecret = randomBytes(24).toString('base64url');
  const memberSecret = randomBytes(24).toString('base64url');
  const patSecret = `gitpolar_${randomBytes(24).toString('base64url')}`;
  const at = new Date().toISOString();

  let adminId, leaderId, memberId;
  try {
    adminId = Number(db.prepare(`
      INSERT INTO users(username, password_hash, display_name, role, created_at, feishu_read_only)
      VALUES(?, NULL, ?, 'admin', ?, 0)
    `).run('site-owner', '站点超管', at).lastInsertRowid);
    db.prepare('INSERT INTO site_permission_setup(id, user_id) VALUES(1, ?)').run(adminId);
    db.prepare('INSERT INTO feishu_identities(open_id, tenant_key, user_id, created_at) VALUES(?, ?, ?, ?)').run('ou-owner', 't1', adminId, at);
    db.prepare('INSERT INTO sessions(hash, user_id, expires, provider) VALUES(?, ?, ?, ?)').run(sha256(adminSecret), adminId, Date.now() + 3600_000, 'feishu');
    db.prepare('INSERT INTO tokens(id, hash, user_id, name, created_at) VALUES(?, ?, ?, ?, ?)').run(randomBytes(8).toString('hex'), sha256(patSecret), adminId, 'git-pat', at);

    leaderId = Number(db.prepare(`
      INSERT INTO users(username, password_hash, display_name, role, created_at, feishu_read_only)
      VALUES(?, NULL, ?, 'writer', ?, 0)
    `).run('ec-leader', '电控组长', at).lastInsertRowid);
    db.prepare('INSERT INTO feishu_identities(open_id, tenant_key, user_id, created_at) VALUES(?, ?, ?, ?)').run('ou-leader', 't1', leaderId, at);
    db.prepare('INSERT INTO sessions(hash, user_id, expires, provider) VALUES(?, ?, ?, ?)').run(sha256(leaderSecret), leaderId, Date.now() + 3600_000, 'feishu');

    memberId = Number(db.prepare(`
      INSERT INTO users(username, password_hash, display_name, role, created_at, feishu_read_only)
      VALUES(?, NULL, ?, 'writer', ?, 0)
    `).run('ec-member', '电控组员', at).lastInsertRowid);
    db.prepare('INSERT INTO feishu_identities(open_id, tenant_key, user_id, created_at) VALUES(?, ?, ?, ?)').run('ou-member', 't1', memberId, at);
    db.prepare('INSERT INTO sessions(hash, user_id, expires, provider) VALUES(?, ?, ?, ?)').run(sha256(memberSecret), memberId, Date.now() + 3600_000, 'feishu');

    db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')").run();
    db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('mechanical', '机械组')").run();
    db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE id=1').run(adminId);
    db.prepare('INSERT OR IGNORE INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(adminId, at);
    db.prepare("INSERT OR IGNORE INTO pc_assignments(user_id, team_id, role) VALUES(?, 'embedded', 'lead')").run(leaderId);
    db.prepare("INSERT OR IGNORE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(leaderId, at);
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(leaderId, at);
    db.prepare("INSERT OR IGNORE INTO pc_assignments(user_id, team_id, role) VALUES(?, 'embedded', 'member')").run(memberId);
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(memberId, at);

    db.prepare(`
      INSERT INTO pc_inventory(id, kind, name, spec, unit, location, quantity, updated_at, category)
      VALUES(?, 'standard', 'STM32H723VGT6', 'LQFP-100', '片', '电控柜-A1', 15, ?, '电子元器件')
    `).run(randomUUID(), at);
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
    return req('/mcp', {
      method: 'POST',
      bearer,
      originHeader: extra.originHeader ?? null,
      cookie: extra.cookie || '',
      body: payload,
    });
  }

  async function callTool(bearer, name, args = {}) {
    const res = await mcp(bearer, 'tools/call', { name, arguments: args });
    assert.equal(res.status, 200, `HTTP status for ${name}: ${JSON.stringify(res.value)}`);
    return res.value?.result;
  }

  return {
    origin,
    dbPath,
    adminId,
    leaderId,
    memberId,
    adminCookie: `gitpolar_session=${adminSecret}`,
    leaderCookie: `gitpolar_session=${leaderSecret}`,
    memberCookie: `gitpolar_session=${memberSecret}`,
    patSecret,
    req,
    mcp,
    callTool,
  };
}

test('personal user MCP enforces physical site/admin isolation, real-time role inheritance, all workspace modules, and opt-in serial bridge', { timeout: 90000 }, async t => {
  const s = await launchTestServer(t);

  // 1. Transport & credential isolation checks
  const unauth = await s.mcp('', 'ping');
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /Bearer/i);

  const cookieOnly = await s.mcp('', 'ping', undefined, { cookie: s.adminCookie });
  assert.equal(cookieOnly.status, 401, 'Session cookie alone must never authenticate /mcp');

  const patRejected = await s.mcp(s.patSecret, 'ping');
  assert.equal(patRejected.status, 401, 'Git PAT must not be accepted on /mcp');

  // Git clone PAT must NOT be able to mint gpu_mcp_ tokens or spoof browser serial bridge
  const patMintAttempt = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    bearer: s.patSecret,
    body: { name: 'escalate-from-git-pat' },
  });
  assert.equal(patMintAttempt.status, 403, 'Git PAT must not escalate to mint gpu_mcp_ tokens');

  const patSerialSpoof = await s.req('/api/serial/bridge/sync', {
    method: 'POST',
    bearer: s.patSecret,
    body: { sessionId: 'spoof-123456', enabled: true, connected: true },
  });
  assert.equal(patSerialSpoof.status, 403, 'Git PAT must not spoof browser serial bridge');

  const crossOrigin = await s.mcp('', 'ping', undefined, { originHeader: 'https://attacker.example' });
  assert.equal(crossOrigin.status, 403);

  const getMethod = await s.req('/mcp', { method: 'GET', originHeader: null });
  assert.equal(getMethod.status, 405);
  assert.match(getMethod.headers.get('allow') || '', /POST/);

  const delMethod = await s.req('/mcp', { method: 'DELETE', originHeader: null });
  assert.equal(delMethod.status, 204);

  // 2. Self-service token minting for member, leader, admin, and agency account
  const memberMeta = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  assert.equal(memberMeta.status, 200);
  assert.equal(memberMeta.value.tokenPrefix, 'gpu_mcp_');
  const serialWriteScopeMeta = memberMeta.value.scopes.find(sc => sc.id === 'serial:write');
  assert.ok(serialWriteScopeMeta, 'serial:write scope should be listed');
  assert.equal(serialWriteScopeMeta.defaultOn, false, 'serial:write must default to OFF');

  const memberMint = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    cookie: s.memberCookie,
    body: { name: '组员的 Cursor', expiresInDays: 90 },
  });
  assert.equal(memberMint.status, 201);
  const memberToken = memberMint.value.plaintextToken;
  const memberTokenId = memberMint.value.tokenRecord.id;
  assert.ok(memberToken.startsWith('gpu_mcp_'));
  assert.equal(memberMint.value.tokenRecord.plaintextToken, memberToken, 'minted tokenRecord must persist plaintextToken');
  assert.ok(!memberMint.value.tokenRecord.scopes.includes('serial:write'), 'Default minted token must NOT include serial:write');

  // Repeatable viewing & copying: subsequent GET /api/me/mcp-tokens calls always return the user's own full plaintextToken
  const memberList1 = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  const memberList2 = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  assert.equal(memberList1.status, 200);
  assert.equal(memberList2.status, 200);
  assert.equal(memberList1.value.tokens.find(t => t.id === memberTokenId)?.plaintextToken, memberToken);
  assert.equal(memberList2.value.tokens.find(t => t.id === memberTokenId)?.plaintextToken, memberToken);

  const leaderMint = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    cookie: s.leaderCookie,
    body: { name: '组长的 Claude' },
  });
  assert.equal(leaderMint.status, 201);
  const leaderToken = leaderMint.value.plaintextToken;
  // Member's GET /api/me/mcp-tokens must NEVER include leader's token
  const memberCheckIsolation = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  assert.ok(!memberCheckIsolation.value.tokens.some(t => t.plaintextToken === leaderToken));

  const adminMint = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { name: '超管的个人业务令牌' },
  });
  assert.equal(adminMint.status, 201);
  const adminMcpToken = adminMint.value.plaintextToken;

  // Member cannot delete or edit leader's token
  const crossDelete = await s.req(`/api/me/mcp-tokens/${leaderMint.value.tokenRecord.id}`, {
    method: 'DELETE',
    cookie: s.memberCookie,
  });
  assert.equal(crossDelete.status, 404);

  // gpu_mcp_ token MUST be rejected if used directly on /api/admin*, /api/tokens, /api/me/mcp-tokens, or /api/repos
  for (const rawApiPath of ['/api/admin/overview', '/api/users', '/api/tokens', '/api/me/mcp-tokens', '/api/repos']) {
    const directAttempt = await s.req(rawApiPath, { bearer: adminMcpToken, originHeader: null });
    assert.equal(directAttempt.status, 401, `gpu_mcp_ must be rejected on direct API ${rawApiPath}`);
  }

  // Even superAdmin's gpu_mcp_ token has zero admin tools exposed
  const initRes = await s.mcp(adminMcpToken, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.value.result.protocolVersion, '2025-06-18');

  const adminToolsRes = await s.mcp(adminMcpToken, 'tools/list');
  assert.equal(adminToolsRes.status, 200);
  const adminToolNames = adminToolsRes.value.result.tools.map(x => x.name);
  assert.ok(!adminToolNames.some(n => n.includes('admin') || n.includes('token')), 'No admin or token tools may exist in user MCP');
  assert.ok(!adminToolNames.includes('serial_send'), 'serial_send must not appear when serial:write is not granted');

  // Agency account self-service MCP token is strictly isolated to procurement
  const agencyCreate = await s.req('/api/admin/agency-accounts', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { username: 'agency-bot', name: '代理采购员', company: '测试供应链', password: 'agency-password-123' },
  });
  assert.equal(agencyCreate.status, 201);
  const agencyLogin = await s.req('/api/login/agency', {
    method: 'POST',
    body: { username: 'agency-bot', password: 'agency-password-123' },
  });
  assert.equal(agencyLogin.status, 200);
  const agencyCookie = (agencyLogin.headers.get('set-cookie') || '').split(';')[0];

  const agencyIllegalScope = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    cookie: agencyCookie,
    body: { name: '越权测试', scopes: ['tasks:read'] },
  });
  assert.equal(agencyIllegalScope.status, 403);

  const agencyMint = await s.req('/api/me/mcp-tokens', {
    method: 'POST',
    cookie: agencyCookie,
    body: { name: '代理合法令牌' },
  });
  assert.equal(agencyMint.status, 201);
  const agencyTools = (await s.mcp(agencyMint.value.plaintextToken, 'tools/list')).value.result.tools.map(x => x.name);
  assert.ok(agencyTools.includes('procurement_query'));
  assert.ok(!agencyTools.includes('tasks_list'));
  assert.ok(!agencyTools.includes('exams_query'));
  assert.ok(!agencyTools.includes('serial_read'));

  // 3. Identity & Context
  const memberMe = await s.callTool(memberToken, 'gitpolar_get_me');
  assert.equal(memberMe.isError, undefined);
  assert.equal(memberMe.structuredContent.user.username, 'ec-member');
  assert.equal(memberMe.structuredContent.token.serialWriteEnabled, false);
  assert.deepEqual(memberMe.structuredContent.organization.memberTeams.map(x => x.id), ['embedded']);

  // 4. Tasks workflow: member cannot assign directly, proposes to leader -> leader approves & assigns -> member completes
  const futureDue = '2027-01-15';
  const memberIllegalAssign = await s.callTool(memberToken, 'tasks_create', {
    mode: 'assign',
    teamId: '电控组',
    title: '越权直发任务',
    dueDate: futureDue,
  });
  assert.equal(memberIllegalAssign.isError, true);

  const proposedTask = await s.callTool(memberToken, 'tasks_create', {
    mode: 'propose',
    teamId: '电控组',
    title: '整理达妙电机 CAN 通信测试报告',
    description: '核对 MIT 帧限幅与反馈曲线',
    priority: 'high',
    dueDate: futureDue,
  });
  assert.equal(proposedTask.isError, undefined, JSON.stringify(proposedTask));
  const taskNumber = proposedTask.structuredContent.task.number;
  assert.equal(proposedTask.structuredContent.task.status, 'pending_review');

  // Leader cannot assign to another group (机械组)
  const leaderCrossTeam = await s.callTool(leaderToken, 'tasks_create', {
    mode: 'assign',
    teamId: '机械组',
    title: '跨组越权任务',
    dueDate: futureDue,
  });
  assert.equal(leaderCrossTeam.isError, true);

  // Leader approves member's proposed task
  const leaderApproveTask = await s.callTool(leaderToken, 'tasks_act', {
    number: taskNumber,
    action: 'approve',
    note: '同意立项，本周五前完成',
  });
  assert.equal(leaderApproveTask.isError, undefined, JSON.stringify(leaderApproveTask));
  assert.equal(leaderApproveTask.structuredContent.task.status, 'open');

  // Member completes the approved task
  const memberCompleteTask = await s.callTool(memberToken, 'tasks_act', {
    number: taskNumber,
    action: 'complete',
    note: '已完成测试并归档',
  });
  assert.equal(memberCompleteTask.isError, undefined, JSON.stringify(memberCompleteTask));
  assert.equal(memberCompleteTask.structuredContent.task.status, 'completed');

  // 5. Messages, Direct Messages & Group Solitaire (群接龙)
  const dmSent = await s.callTool(memberToken, 'chat_send_dm', {
    target: '电控组长',
    body: '组长好，CAN 测试任务我已经通过 MCP 结单啦！',
  });
  assert.equal(dmSent.isError, undefined, JSON.stringify(dmSent));
  assert.ok(dmSent.structuredContent.conversationId);

  const leaderConv = await s.callTool(leaderToken, 'chat_get_conversation', {
    conversationId: dmSent.structuredContent.conversationId,
  });
  assert.equal(leaderConv.isError, undefined);
  assert.ok(leaderConv.structuredContent.messages.some(m => m.body.includes('通过 MCP 结单啦')));

  const groupCreated = await s.callTool(leaderToken, 'chat_manage_group', {
    action: 'create',
    title: '电控联调群',
    members: ['ec-member'],
  });
  assert.equal(groupCreated.isError, undefined, JSON.stringify(groupCreated));
  const groupConvId = groupCreated.structuredContent.conversation.id;

  const solitaireCreated = await s.callTool(leaderToken, 'chat_manage_solitaire', {
    action: 'create',
    conversationId: groupConvId,
    title: '今晚实车联调到场接龙',
    example: '姓名 + 负责模块',
  });
  assert.equal(solitaireCreated.isError, undefined, JSON.stringify(solitaireCreated));
  const solitaireId = solitaireCreated.structuredContent.solitaire.id;

  const solitaireJoined = await s.callTool(memberToken, 'chat_manage_solitaire', {
    action: 'add_entry',
    solitaireId,
    content: '电控组员 + 云台调参',
  });
  assert.equal(solitaireJoined.isError, undefined, JSON.stringify(solitaireJoined));

  // 6. Procurement: inventory match, member submit, member cannot approve, leader approves
  const invMatch = await s.callTool(memberToken, 'procurement_inventory', {
    action: 'match',
    items: [{ name: 'STM32H723VGT6', spec: 'LQFP-100', quantity: 2, unit: '片', category: '电子元器件' }],
  });
  assert.equal(invMatch.isError, undefined, JSON.stringify(invMatch));

  const procCreated = await s.callTool(memberToken, 'procurement_create_request', {
    title: '电控主控板备件采购',
    teamId: '电控组',
    procurementChannel: 'agency',
    submit: true,
    items: [
      {
        kind: 'standard',
        name: 'CAN 收发器 TJA1042T/3',
        spec: 'SOIC-8',
        quantity: 20,
        unit: '片',
        unitPrice: 2.5,
        vendor: '立创商城',
        url: 'https://item.szlcsc.com/12345.html',
        category: '电子元器件',
      },
    ],
  });
  assert.equal(procCreated.isError, undefined, JSON.stringify(procCreated));
  const procReqId = procCreated.structuredContent.request.id;
  assert.equal(procCreated.structuredContent.request.state, 'submitted');

  const memberSelfApprove = await s.callTool(memberToken, 'procurement_mutate', {
    operation: 'workflow',
    requestId: procReqId,
    workflowAction: 'approve',
  });
  assert.equal(memberSelfApprove.isError, true, 'Regular member must not approve procurement');

  const leaderApproveProc = await s.callTool(leaderToken, 'procurement_mutate', {
    operation: 'workflow',
    requestId: procReqId,
    workflowAction: 'approve',
    payload: { note: '电控组初审通过' },
  });
  assert.equal(leaderApproveProc.isError, undefined, JSON.stringify(leaderApproveProc));
  assert.equal(leaderApproveProc.structuredContent.request.state, 'approved');

  // 7. Online Exams: member cannot author, leader creates & publishes exam, member takes & submits, leader approves
  const memberCreateExam = await s.callTool(memberToken, 'exams_author', {
    action: 'create_exam',
    payload: { title: '组员越权出卷', track: 'embedded', teamId: '电控组', status: 'published' },
  });
  assert.equal(memberCreateExam.isError, true);

  const leaderCreateExam = await s.callTool(leaderToken, 'exams_author', {
    action: 'create_exam',
    payload: {
      title: '电控组嵌入式与通信基础周测',
      description: '测试 CAN 与定时中断基础',
      track: 'embedded',
      teamId: '电控组',
      scope: 'team_only',
      status: 'published',
      writtenDurationMin: 30,
      hasPractical: false,
      unlimitedEntryTime: true,
      questions: [
        {
          section: 'written',
          type: 'single_choice',
          title: '标准 CAN 2.0A 帧 ID 位数',
          prompt: '标准 CAN 2.0A 数据帧的标识符（ID）共有多少位？',
          points: 50,
          config: { options: ['8 位', '11 位', '16 位', '29 位'], answerIndex: 1 },
        },
        {
          section: 'written',
          type: 'true_false',
          title: 'STM32 ISR 阻塞规范',
          prompt: '在 STM32 中断服务函数（ISR）中不应调用 HAL_Delay 阻塞等待。',
          points: 50,
          config: { answer: true },
        },
      ],
    },
  });
  assert.equal(leaderCreateExam.isError, undefined, JSON.stringify(leaderCreateExam));
  const examId = leaderCreateExam.structuredContent.exam.id;

  const examStart = await s.callTool(memberToken, 'exams_take', { action: 'start', examId });
  assert.equal(examStart.isError, undefined, JSON.stringify(examStart));
  const attemptId = examStart.structuredContent.attempt.id;
  const examQuestions = examStart.structuredContent.writtenQuestions;
  assert.equal(examQuestions.length, 2);

  const ans1 = await s.callTool(memberToken, 'exams_take', {
    action: 'save_answer',
    attemptId,
    questionId: examQuestions[0].id,
    answer: { selected: 'B' },
  });
  assert.equal(ans1.isError, undefined, JSON.stringify(ans1));

  const ans2 = await s.callTool(memberToken, 'exams_take', {
    action: 'save_answer',
    attemptId,
    questionId: examQuestions[1].id,
    answer: { selected: true },
  });
  assert.equal(ans2.isError, undefined, JSON.stringify(ans2));

  const examSubmit = await s.callTool(memberToken, 'exams_take', { action: 'submit', attemptId });
  assert.equal(examSubmit.isError, undefined, JSON.stringify(examSubmit));
  assert.equal(examSubmit.structuredContent.attempt.status, 'submitted');
  // Candidate view strictly masks score; leader view sees full autoScore = 100
  assert.equal(examSubmit.structuredContent.attempt.autoScore, null);

  const examApprove = await s.callTool(leaderToken, 'exams_review_and_grade', {
    action: 'approve_attempt',
    examId,
    attemptId,
    payload: { decision: 'approved', note: '满分通过' },
  });
  assert.equal(examApprove.isError, undefined, JSON.stringify(examApprove));

  const leaderAttemptView = await s.callTool(leaderToken, 'exams_query', {
    action: 'attempt_detail',
    examId,
    attemptId,
    manage: true,
  });
  assert.equal(leaderAttemptView.isError, undefined, JSON.stringify(leaderAttemptView));
  assert.equal(leaderAttemptView.structuredContent.attempt.autoScore, 100);

  // 8. Homework, Site Issues, Dev-Issues, Collab-Docs & Hosted Business Repo
  const hwCreated = await s.callTool(leaderToken, 'homework_author', {
    action: 'create',
    payload: {
      title: 'PID 波形整定实验报告',
      track: 'embedded',
      teamId: '电控组',
      scope: 'team_only',
      questions: [{ type: 'file_upload', title: '实验报告 PDF', points: 100, required: true }],
    },
  });
  assert.equal(hwCreated.isError, undefined, JSON.stringify(hwCreated));

  const siteIssue = await s.callTool(memberToken, 'issues_mutate', {
    action: 'create',
    target: 'site',
    category: 'feedback',
    title: 'MCP 提 Issue 联调测试',
    body: '验证通过个人 MCP 提交站内反馈',
  });
  assert.equal(siteIssue.isError, undefined, JSON.stringify(siteIssue));

  const devIssue = await s.callTool(memberToken, 'dev_issues_mutate', {
    action: 'create',
    payload: {
      groupName: '电控组',
      problemType: 'CAN / 串口 / 裁判系统通信',
      title: 'CAN 终端电阻缺失导致丢帧',
      problemDetail: '总线上未并入 120 欧终端电阻时高速波特率丢包',
      occurredAt: '2026-12-21',
      resolved: true,
      solution: '测量双端电阻恢复至 60 欧后正常',
    },
  });
  assert.equal(devIssue.isError, undefined, JSON.stringify(devIssue));

  const collabDoc = await s.callTool(memberToken, 'collab_docs_mutate', {
    action: 'create',
    payload: {
      title: '电控串口联调速查表',
      space: '电控组',
      category: 'CAN / 串口 / 裁判系统协议',
      vehicleTag: '步兵',
      docType: 'doc',
      content: '## 串口协议要点\n- 波特率 115200 8N1',
    },
  });
  assert.equal(collabDoc.isError, undefined, JSON.stringify(collabDoc));

  // Hosted business Git repository (user data repo only, isolated from website code)
  const createdRepo = await s.callTool(leaderToken, 'repos_mutate', {
    action: 'create_repo',
    payload: {
      name: 'ec-gimbal-notes',
      description: '电控云台调试参数归档仓库',
      groupName: '电控组',
    },
  });
  assert.equal(createdRepo.isError, undefined, JSON.stringify(createdRepo));

  const committedFile = await s.callTool(memberToken, 'repos_mutate', {
    action: 'commit_file',
    repo: 'ec-gimbal-notes',
    payload: {
      branch: 'main',
      path: 'docs/pid.md',
      text: '# 云台 Yaw PID\nKp=18.5, Ki=0.05, Kd=0.8\n',
      message: 'docs: record gimbal yaw pid parameters via personal MCP',
    },
  });
  assert.equal(committedFile.isError, undefined, JSON.stringify(committedFile));

  const browsedFile = await s.callTool(memberToken, 'repos_query', {
    action: 'browse',
    repo: 'ec-gimbal-notes',
    ref: 'main',
    path: 'docs/pid.md',
  });
  assert.equal(browsedFile.isError, undefined, JSON.stringify(browsedFile));
  assert.match(JSON.stringify(browsedFile.structuredContent), /Kp=18\.5/);

  // Personal Workbench private files (per-user mechanical disk isolation)
  const wbWrite = await s.callTool(memberToken, 'workbench_files', {
    action: 'write',
    path: 'notes/tuning-log.md',
    text: '个人调车笔记：达妙 4310 零点标定完成',
  });
  assert.equal(wbWrite.isError, undefined, JSON.stringify(wbWrite));
  const wbFileId = wbWrite.structuredContent.id;
  assert.ok(wbFileId);

  const wbRead = await s.callTool(memberToken, 'workbench_files', {
    action: 'read',
    fileId: wbFileId,
  });
  assert.equal(wbRead.isError, undefined, JSON.stringify(wbRead));
  assert.match(wbRead.structuredContent.text, /达妙 4310 零点标定完成/);

  const leaderSpyWb = await s.callTool(leaderToken, 'workbench_files', {
    action: 'read',
    fileId: wbFileId,
  });
  assert.equal(leaderSpyWb.isError, true, 'Leader must not read another user private workbench file');

  // 9. Live Web Serial Bridge (/serial/ <-> MCP serial_read & opt-in serial_send)
  const bridgeSessionId = 'srw-test-member-tab1';
  const syncRes1 = await s.req('/api/serial/bridge/sync', {
    method: 'POST',
    cookie: s.memberCookie,
    body: {
      sessionId: bridgeSessionId,
      enabled: true,
      connected: true,
      allowTx: false,
      parserMode: 'robot',
      deviceInfo: { vid: '0x0483', pid: '0x5740', description: 'STM32 Virtual ComPort' },
      settings: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', sendMode: 'ascii', newlineMode: 'rn', appendNewline: true },
      stats: { rxBytes: 64, txBytes: 0 },
      lines: [
        { direction: 'rx', timestamp: Date.now() - 200, text: '[BOOT] DM_Board H723 Ready', hex: '5B 42 4F 4F 54 5D', byteLength: 26 },
        { direction: 'rx', timestamp: Date.now() - 100, text: 'imu_temp=42.5C', hex: '69 6D 75', byteLength: 14 },
      ],
      telemetry: {
        robot: {
          validFrames: 128,
          crc8Errors: 0,
          crc16Errors: 0,
          deviceTimestamp: 54321,
          imu: {
            deviceTimestamp: 54321,
            values: { 'imu.yaw': Math.PI / 2, 'imu.pitch': 0, 'imu.roll': 0, 'imu.yaw_vel': 0.1, 'imu.pitch_vel': 0, 'imu.roll_vel': 0 },
          },
          latestPackets: {
            debug: { id: 1, deviceTimestamp: 54321, values: { 'debug.motor_temp': 42.5 } },
          },
        },
      },
    },
  });
  assert.equal(syncRes1.status, 200);

  // Member reads own serial bridge data + StandardRobot++ IMU telemetry
  const serialReadMember = await s.callTool(memberToken, 'serial_read', { includeHex: true });
  assert.equal(serialReadMember.isError, undefined, JSON.stringify(serialReadMember));
  assert.equal(serialReadMember.structuredContent.active, true);
  assert.equal(serialReadMember.structuredContent.lines.length, 2);
  assert.equal(serialReadMember.structuredContent.lines[0].text, '[BOOT] DM_Board H723 Ready');
  assert.equal(serialReadMember.structuredContent.telemetry.robot.imu.deg.yaw, 90);
  assert.equal(serialReadMember.structuredContent.telemetry.robot.latestPackets.debug.values['debug.motor_temp'], 42.5);

  // Leader's MCP token CANNOT see member's serial bridge (strict per-user isolation)
  const serialReadLeader = await s.callTool(leaderToken, 'serial_read', {});
  assert.equal(serialReadLeader.isError, undefined);
  assert.equal(serialReadLeader.structuredContent.active, false);
  assert.equal(serialReadLeader.structuredContent.lines.length, 0);

  // Default member token does NOT have serial:write -> serial_send must be denied!
  const sendWithoutScope = await s.callTool(memberToken, 'serial_send', { data: 'PING' });
  assert.equal(sendWithoutScope.isError, true);
  assert.match(sendWithoutScope.content[0].text, /serial:write/);

  // Member explicitly grants serial:write on their token
  const nextScopes = [...memberMint.value.tokenRecord.scopes, 'serial:write'];
  const grantTx = await s.req(`/api/me/mcp-tokens/${memberTokenId}`, {
    method: 'PATCH',
    cookie: s.memberCookie,
    body: { scopes: nextScopes },
  });
  assert.equal(grantTx.status, 200);
  assert.ok(grantTx.value.tokenRecord.scopes.includes('serial:write'));

  // Browser tab currently has allowTx: false -> serial_send still blocked by browser switch!
  const sendBlockedByTabSwitch = await s.callTool(memberToken, 'serial_send', { data: 'PING' });
  assert.equal(sendBlockedByTabSwitch.isError, true);
  assert.match(sendBlockedByTabSwitch.content[0].text, /允许 MCP 发送/);

  // Browser tab enables allowTx: true -> simulate live roundtrip send ("PING" -> browser executes & replies "PONG")
  await s.req('/api/serial/bridge/sync', {
    method: 'POST',
    cookie: s.memberCookie,
    body: { sessionId: bridgeSessionId, enabled: true, connected: true, allowTx: true },
  });

  const sendPromise = s.callTool(memberToken, 'serial_send', {
    data: 'PING',
    mode: 'ascii',
    appendNewline: true,
    newlineMode: 'rn',
    waitReceiveMs: 400,
  });

  // Browser tab polls sync, picks up pending command, writes to serial, and returns ack + device reply "PONG"
  await wait(80);
  const pollSync = await s.req('/api/serial/bridge/sync', {
    method: 'POST',
    cookie: s.memberCookie,
    body: { sessionId: bridgeSessionId, enabled: true, connected: true, allowTx: true },
  });
  assert.equal(pollSync.status, 200);
  assert.equal(pollSync.value.pendingCommands.length, 1);
  const deliveredCmd = pollSync.value.pendingCommands[0];
  assert.equal(deliveredCmd.data, 'PING');

  await s.req('/api/serial/bridge/sync', {
    method: 'POST',
    cookie: s.memberCookie,
    body: {
      sessionId: bridgeSessionId,
      enabled: true,
      connected: true,
      allowTx: true,
      completedCommands: [{ id: deliveredCmd.id, ok: true, sentBytes: 6 }],
      lines: [
        { direction: 'tx', timestamp: Date.now(), text: 'PING', hex: '50 49 4E 47 0D 0A', byteLength: 6 },
        { direction: 'rx', timestamp: Date.now() + 5, text: 'PONG_OK', hex: '50 4F 4E 47 5F 4F 4B', byteLength: 7 },
      ],
    },
  });

  const sendDone = await sendPromise;
  assert.equal(sendDone.isError, undefined, JSON.stringify(sendDone));
  assert.equal(sendDone.structuredContent.ok, true);
  assert.equal(sendDone.structuredContent.sentBytes, 6);
  assert.ok(sendDone.structuredContent.receivedLines.some(l => l.text === 'PONG_OK'));

  // 10. Token pause & revocation immediately cuts off MCP access
  const pauseRes = await s.req(`/api/me/mcp-tokens/${memberTokenId}`, {
    method: 'PATCH',
    cookie: s.memberCookie,
    body: { enabled: false },
  });
  assert.equal(pauseRes.status, 200);
  const pausedCall = await s.mcp(memberToken, 'ping');
  assert.equal(pausedCall.status, 401);

  const revokeRes = await s.req(`/api/me/mcp-tokens/${memberTokenId}`, {
    method: 'DELETE',
    cookie: s.memberCookie,
  });
  assert.equal(revokeRes.status, 200);
  const revokedCall = await s.mcp(memberToken, 'ping');
  assert.equal(revokedCall.status, 401);

  // 11. Unified Admin "AI / MCP 令牌管理" (/admin/#mcp-tokens) overview, delegation & revocation
  const adminPageHtml = await s.req('/admin/', { cookie: s.adminCookie });
  assert.equal(adminPageHtml.status, 200);
  assert.match(String(adminPageHtml.value), /AI \/ MCP 令牌管理/);
  assert.doesNotMatch(String(adminPageHtml.value), />采购 MCP 令牌</);

  const memberAdminDenied = await s.req('/api/admin/mcp-tokens', { cookie: s.memberCookie });
  assert.equal(memberAdminDenied.status, 403);

  const unifiedAdminMcp = await s.req('/api/admin/mcp-tokens', { cookie: s.adminCookie });
  assert.equal(unifiedAdminMcp.status, 200);
  assert.equal(unifiedAdminMcp.value.workspaceMcp.endpointPath, '/mcp');
  assert.equal(unifiedAdminMcp.value.procurementMcp.endpointPath, '/mcp/procurement');
  assert.ok(unifiedAdminMcp.value.workspaceMcp.tokens.length >= 2);
  assert.ok(unifiedAdminMcp.value.workspaceMcp.recentAudit.length >= 5);

  const adminMintedForMember = await s.req('/api/admin/user-mcp-tokens', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { userId: s.memberId, name: 'admin-delegated-token', scopes: ['tasks:read', 'serial:read'], expiresInDays: 30 },
  });
  assert.equal(adminMintedForMember.status, 201, JSON.stringify(adminMintedForMember.value));
  const delegatedPlain = adminMintedForMember.value.plaintextToken;
  const delegatedId = adminMintedForMember.value.tokenRecord.id;
  assert.ok(delegatedPlain.startsWith('gpu_mcp_'));

  // Admin & bound member can both repeatedly view the full plaintextToken on subsequent GETs
  const adminRefetch = await s.req('/api/admin/mcp-tokens', { cookie: s.adminCookie });
  assert.equal(
    adminRefetch.value.workspaceMcp.tokens.find(t => t.id === delegatedId)?.plaintextToken,
    delegatedPlain,
  );
  const memberRefetchDelegated = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  assert.equal(
    memberRefetchDelegated.value.tokens.find(t => t.id === delegatedId)?.plaintextToken,
    delegatedPlain,
  );

  const delegatedPing = await s.mcp(delegatedPlain, 'ping');
  assert.equal(delegatedPing.status, 200);

  // Regenerating plaintextToken rotates secret, invalidates old secret, and persists new plaintextToken for repeatable viewing
  const regeneratedRes = await s.req(`/api/me/mcp-tokens/${delegatedId}`, {
    method: 'PATCH',
    cookie: s.memberCookie,
    body: { regenerateToken: true },
  });
  assert.equal(regeneratedRes.status, 200);
  const rotatedPlain = regeneratedRes.value.plaintextToken;
  assert.ok(rotatedPlain && rotatedPlain.startsWith('gpu_mcp_') && rotatedPlain !== delegatedPlain);
  assert.equal(regeneratedRes.value.tokenRecord.plaintextToken, rotatedPlain);
  assert.equal((await s.mcp(delegatedPlain, 'ping')).status, 401, 'old rotated token must immediately return 401');
  assert.equal((await s.mcp(rotatedPlain, 'ping')).status, 200, 'new rotated token must work immediately');
  const memberAfterRotate = await s.req('/api/me/mcp-tokens', { cookie: s.memberCookie });
  assert.equal(memberAfterRotate.value.tokens.find(t => t.id === delegatedId)?.plaintextToken, rotatedPlain);

  const adminDisableDelegated = await s.req(`/api/admin/user-mcp-tokens/${delegatedId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { enabled: false },
  });
  assert.equal(adminDisableDelegated.status, 200);
  assert.equal((await s.mcp(rotatedPlain, 'ping')).status, 401);

  const adminDeleteDelegated = await s.req(`/api/admin/user-mcp-tokens/${delegatedId}`, {
    method: 'DELETE',
    cookie: s.adminCookie,
  });
  assert.equal(adminDeleteDelegated.status, 200);
});
