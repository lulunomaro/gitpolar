import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-appsync-exam-'));
  const tempBacklogPath = join(dir, 'app-sync-backlog.json');
  await copyFile(join(repoRoot, 'config/app-sync-backlog.json'), tempBacklogPath);

  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      APP_SYNC_BACKLOG_FILE: tempBacklogPath,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_PROCUREMENT_GROUP_SOURCE: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', (b) => { errors += b; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.send('stop');
    else if (child.exitCode === null) child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);

  const cookies = {};
  async function call(user, path, { method = 'GET', data, status = 200, headers = {} } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${user || 'anon'} ${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    return { status: res.status, headers: res.headers, value };
  }

  async function mcpRpc(token, method, params, { expectedStatus = 200, extraHeaders = {} } = {}) {
    const res = await fetch(origin + '/mcp/dev-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, expectedStatus, `MCP ${method} expected HTTP ${expectedStatus}, got ${res.status}: ${text}`);
    return value;
  }

  return { dir, origin, cookies, call, mcpRpc };
}

test('exam admission window + hard force-submit deadline + GitpolarAndroid UA isolation', { timeout: 60000 }, async (t) => {
  const { dir, call } = await startFixture(t);
  const password = 'exam-window-password-123';
  const androidUa = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36 GitpolarAndroid/1.0.6';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['ctrllead', '电控组长', 'writer'],
    ['alice', '考生小王', 'reader'],
    ['bob', '考生小李', 'reader'],
    ['latecharlie', '迟到考生', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.ctrllead, new Date().toISOString());
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Create a two-stage paper in Paper Library
  const paperRes = await call('ctrllead', '/api/exams/papers', {
    method: 'POST',
    status: 201,
    data: {
      title: '电控准入窗口考核模板',
      track: 'embedded',
      writtenDurationMin: 60,
      hasPractical: true,
      practicalDurationMin: 90,
      questions: [
        {
          section: 'written',
          type: 'single_choice',
          title: 'STM32 主频基础',
          prompt: 'F407 常见最高主频是多少？',
          points: 20,
          config: {
            options: [{ key: 'A', text: '168 MHz' }, { key: 'B', text: '72 MHz' }],
            correctAnswer: 'A',
          },
        },
        {
          section: 'practical',
          type: 'short_answer',
          title: '实机调试总结',
          prompt: '简述 CAN 波特率计算。',
          points: 30,
          config: {},
        },
      ],
    },
  });
  const paperId = paperRes.value.paper.id;

  // 2. Validation & GitpolarAndroid UA publish block
  const nowBase = Date.now();
  await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 400,
    data: {
      title: '非法时间段场次',
      unlimitedEntryTime: false,
      entryStartAt: new Date(nowBase + 120_000).toISOString(),
      entryEndAt: new Date(nowBase + 60_000).toISOString(),
    },
  });

  await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 403,
    headers: { 'User-Agent': androidUa },
    data: {
      title: 'App端尝试发布带准入窗口场次',
      unlimitedEntryTime: false,
      entryStartAt: new Date(nowBase + 60_000).toISOString(),
      entryEndAt: new Date(nowBase + 3600_000).toISOString(),
    },
  });

  // Unlimited entry time publish works normally even from App UA
  const unlimPub = await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 201,
    headers: { 'User-Agent': androidUa },
    data: {
      title: '不限准入时间常规考核',
      unlimitedEntryTime: true,
    },
  });
  assert.equal(unlimPub.value.exam.hasEntryWindow, false);
  assert.equal(unlimPub.value.exam.entryState, 'unlimited');

  // 3. Publish an upcoming exam (starts in +5 min, ends in +65 min) -> candidate cannot enter early
  const pubRes = await call('ctrllead', `/api/exams/papers/${paperId}/publish`, {
    method: 'POST',
    status: 201,
    data: {
      savePaperFirst: true,
      paperMeta: {
        title: '电控准入窗口考核模板',
        track: 'embedded',
        writtenDurationMin: 60,
        hasPractical: true,
        practicalDurationMin: 90,
      },
      examTitle: '电控周日晚准入限时统考',
      unlimitedEntryTime: false,
      entryStartAt: new Date(nowBase + 5 * 60_000).toISOString(),
      entryEndAt: new Date(nowBase + 65 * 60_000).toISOString(),
    },
  });
  const examId = pubRes.value.exam.id;
  assert.equal(pubRes.value.exam.hasEntryWindow, true);
  assert.equal(pubRes.value.exam.entryState, 'upcoming');

  // Early start blocked with 403
  await call('alice', `/api/exams/${examId}/start`, { method: 'POST', data: {}, status: 403 });

  // 4. Patch admission window so it is currently OPEN and hits hard deadline in ~2.4s (total span 62s >= 60s)
  const openStartIso = new Date(Date.now() - 59_600).toISOString();
  const hardEndIso = new Date(Date.now() + 2_400).toISOString();
  const patched = await call('ctrllead', `/api/exams/${examId}`, {
    method: 'PATCH',
    data: {
      unlimitedEntryTime: false,
      entryStartAt: openStartIso,
      entryEndAt: hardEndIso,
    },
  });
  assert.equal(patched.value.exam.entryState, 'open');

  // Android App UA cannot start an exam that has an admission window
  await call('alice', `/api/exams/${examId}/start`, {
    method: 'POST',
    headers: { 'User-Agent': androidUa },
    data: {},
    status: 403,
  });

  // Web candidate Alice starts in Written phase -> writtenDeadlineAt must be capped to hardEndIso!
  const aliceStart = await call('alice', `/api/exams/${examId}/start`, {
    method: 'POST',
    data: {},
    status: 201,
  });
  const aliceAttemptId = aliceStart.value.attempt.id;
  const writtenQId = aliceStart.value.writtenQuestions[0].id;
  assert.equal(aliceStart.value.attempt.status, 'written');
  assert.equal(aliceStart.value.attempt.writtenDeadlineAt, hardEndIso);
  assert.equal(aliceStart.value.attempt.hardDeadlineAt, hardEndIso);

  // Alice answers the written multiple-choice question correctly before deadline
  await call('alice', `/api/exams/attempts/${aliceAttemptId}/answers/${writtenQId}`, {
    method: 'PUT',
    data: { answer: { selected: 'A' } },
  });

  // Web candidate Bob starts and transitions into Practical phase -> practicalDeadlineAt must ALSO be capped to hardEndIso!
  const bobStart = await call('bob', `/api/exams/${examId}/start`, {
    method: 'POST',
    data: {},
    status: 201,
  });
  const bobAttemptId = bobStart.value.attempt.id;
  const bobPractical = await call('bob', `/api/exams/attempts/${bobAttemptId}/finish-written`, {
    method: 'POST',
    data: { drafts: { [writtenQId]: { selected: 'B' } } },
  });
  assert.equal(bobPractical.value.attempt.status, 'practical');
  assert.equal(bobPractical.value.attempt.practicalDeadlineAt, hardEndIso);

  // 5. Wait past hardEndIso -> all in-progress attempts (Written & Practical) force-submit, late entry blocked!
  await wait(2700);

  // Late candidate cannot start after window end
  await call('latecharlie', `/api/exams/${examId}/start`, {
    method: 'POST',
    data: {},
    status: 403,
  });

  // Alice cannot write answers past hard deadline
  await call('alice', `/api/exams/attempts/${aliceAttemptId}/answers/${writtenQId}`, {
    method: 'PUT',
    data: { answer: { selected: 'B' } },
    status: 409,
  });

  // Alice's attempt (was in Written even though exam has Practical!) is force-submitted directly to 'submitted'
  const aliceAfter = await call('alice', `/api/exams/attempts/${aliceAttemptId}`);
  assert.equal(aliceAfter.value.attempt.status, 'submitted');
  assert.equal(aliceAfter.value.attempt.reviewStatus, 'pending_approval');
  assert.equal(aliceAfter.value.attempt.writtenFrozen, true);

  // Bob's attempt (was in Practical) is also force-submitted
  const bobAfter = await call('bob', `/api/exams/attempts/${bobAttemptId}`);
  assert.equal(bobAfter.value.attempt.status, 'submitted');
  assert.equal(bobAfter.value.attempt.reviewStatus, 'pending_approval');

  // Manager views Alice's attempt: auto-score preserved (20 pts) and hard-deadline event logged
  const aliceMgr = await call('ctrllead', `/api/exams/attempts/${aliceAttemptId}?manage=1`);
  assert.equal(aliceMgr.value.attempt.autoScore, 20);
  assert.ok(
    aliceMgr.value.events.some((ev) => ev.eventType === 'auto_submitted_hard_deadline'),
    'expected auto_submitted_hard_deadline event in timeline',
  );
});

test('admin-only app-sync dashboard & cross-developer /mcp/dev-sync multi-AI workflow', { timeout: 60000 }, async (t) => {
  const { dir, cookies, call, mcpRpc } = await startFixture(t);
  const password = 'appsync-admin-password-123';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const users = [
    ['dev1', '开发者甲', 'writer'],
    ['dev2', '开发者乙', 'writer'],
    ['viewer', '普通组员', 'reader'],
  ];
  const ids = {};
  for (const [username, name, role] of users) {
    const u = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    ids[username] = u.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Make dev1 a team leader (so dev1 can access /api/admin/duties, but MUST STILL BE DENIED /api/admin/app-sync!)
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(ids.dev1, new Date().toISOString());
  } finally {
    db.close();
  }

  // 1. Strict Admin-Only Visibility checks
  await call(null, '/api/admin/app-sync', { status: 401 });
  await call('viewer', '/api/admin/app-sync', { status: 403 });
  await call('dev1', '/api/admin/duties', { status: 200 }); // Team leader has duties access
  await call('dev1', '/api/admin/app-sync', { status: 403 }); // Team leader CANNOT see unsynced App features!

  // Full site admin CAN view /api/admin/app-sync & overview diagnostics
  const initialSync = await call('admin', '/api/admin/app-sync');
  const initialPending = initialSync.value.summary.pendingCount;
  assert.ok(initialPending >= 2);
  const examSyncItem = initialSync.value.features.find((f) => f.id === 'exam-entry-window');
  assert.ok(examSyncItem, 'expected exam-entry-window loaded from config/app-sync-backlog.json');
  assert.equal(examSyncItem.status, 'pending_app');
  assert.ok(examSyncItem.apiContract.includes('/api/exams'));
  const mcpSerialSyncItem = initialSync.value.features.find((f) => f.id === 'workspace-mcp-serial-bridge');
  assert.ok(mcpSerialSyncItem, 'expected workspace-mcp-serial-bridge loaded from config/app-sync-backlog.json');
  assert.equal(mcpSerialSyncItem.status, 'pending_app');

  const overview = await call('admin', '/api/admin/overview');
  assert.ok(overview.value.counts.unsyncedAppFeatures >= 1);
  const appSyncDiag = overview.value.diagnostics.find((d) => d.id === 'app-sync');
  assert.ok(appSyncDiag);
  assert.equal(appSyncDiag.status, 'warning');

  // 2. Issue dedicated gpd_mcp_ tokens for two different developers' AIs + one read-only token
  const t1Res = await call('admin', '/api/admin/app-sync/tokens', {
    method: 'POST',
    status: 201,
    data: {
      userId: ids.dev1,
      name: '开发者甲 Claude Code',
      scopes: ['dev-sync:read', 'dev-sync:write'],
      expiresInDays: 90,
    },
  });
  const tokenDev1 = t1Res.value.plaintextToken;
  assert.ok(tokenDev1.startsWith('gpd_mcp_'));

  const t2Res = await call('admin', '/api/admin/app-sync/tokens', {
    method: 'POST',
    status: 201,
    data: {
      userId: ids.dev2,
      name: '开发者乙 Codex',
      scopes: ['dev-sync:read', 'dev-sync:write'],
    },
  });
  const tokenDev2 = t2Res.value.plaintextToken;

  const tReadRes = await call('admin', '/api/admin/app-sync/tokens', {
    method: 'POST',
    status: 201,
    data: {
      userId: ids.dev2,
      name: '只读检查助手',
      scopes: ['dev-sync:read'],
    },
  });
  const tokenReadOnly = tReadRes.value.plaintextToken;

  // 3. Credential physical isolation: gpd_mcp_ token rejected on REST /Admin /Procurement MCP, Cookie rejected on /mcp/dev-sync
  await mcpRpc(null, 'initialize', { protocolVersion: '2025-03-26' }, {
    expectedStatus: 401,
    extraHeaders: { Cookie: cookies.admin },
  });
  await call(null, '/api/admin/app-sync', {
    status: 401,
    headers: { Authorization: `Bearer ${tokenDev1}` },
  });

  // 4. Multi-developer AI collaboration via /mcp/dev-sync
  const initRpc = await mcpRpc(tokenDev1, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(initRpc.result.serverInfo.name, 'gitpolar-dev-sync-mcp');

  const toolsRpc = await mcpRpc(tokenDev1, 'tools/list', {});
  assert.equal(toolsRpc.result.tools.length, 6);

  // Read-only token only sees read tools and cannot claim
  const roTools = await mcpRpc(tokenReadOnly, 'tools/list', {});
  assert.equal(roTools.result.tools.length, 2);
  const roClaim = await mcpRpc(tokenReadOnly, 'tools/call', {
    name: 'dev_sync_claim_feature',
    arguments: { id: 'exam-entry-window' },
  });
  assert.equal(roClaim.result.isError, true);

  // Developer 1's AI proactively lists unsynced features
  const listRpc = await mcpRpc(tokenDev1, 'tools/call', {
    name: 'dev_sync_list_features',
    arguments: { status: 'unsynced' },
  });
  assert.equal(listRpc.result.isError, undefined);
  const discovered = listRpc.result.structuredContent.features;
  assert.ok(discovered.some((f) => f.id === 'exam-entry-window'));

  // Developer 1's AI claims 'exam-entry-window' before coding
  const claim1 = await mcpRpc(tokenDev1, 'tools/call', {
    name: 'dev_sync_claim_feature',
    arguments: { id: 'exam-entry-window', agentLabel: 'Claude Code', note: 'feat/android-exam-window' },
  });
  assert.equal(claim1.result.structuredContent.feature.status, 'in_progress');
  assert.match(claim1.result.structuredContent.feature.claimedBy, /开发者甲/);

  // Developer 2's AI tries to claim the same feature -> blocked with conflict so they don't duplicate work!
  const claim2Conflict = await mcpRpc(tokenDev2, 'tools/call', {
    name: 'dev_sync_claim_feature',
    arguments: { id: 'exam-entry-window', agentLabel: 'Codex' },
  });
  assert.equal(claim2Conflict.result.isError, true);
  assert.match(claim2Conflict.result.content[0].text, /正由.*认领开发中/);

  // Developer 2's AI upgrades another Web feature and proactively registers it online
  const reg2 = await mcpRpc(tokenDev2, 'tools/call', {
    name: 'dev_sync_register_feature',
    arguments: {
      id: 'collab-doc-table-export',
      module: 'collab-docs',
      moduleLabel: '协作文档',
      title: '协作文档表格导出 Excel',
      priority: 'medium',
      summary: 'Web 端已支持导出 .xlsx，App 端下载回调待适配。',
      apiContract: 'GET /api/collab-docs/:id/export.xlsx 返回二进制流。',
      webFiles: ['backend/collab-docs.mjs', 'collab-docs/app.js'],
      appSyncChecklist: ['适配 Android DownloadManager Content-Disposition 文件名解析'],
    },
  });
  assert.equal(reg2.result.structuredContent.feature.status, 'pending_app');

  // Developer 1's AI finishes syncing 'exam-entry-window' to App v1.0.7
  const done1 = await mcpRpc(tokenDev1, 'tools/call', {
    name: 'dev_sync_complete_feature',
    arguments: {
      id: 'exam-entry-window',
      syncedAppVersion: '1.0.7',
      note: '已完成 Android WebView 时间选择器适配并移除 GitpolarAndroid UA 限制',
    },
  });
  assert.equal(done1.result.structuredContent.feature.status, 'synced');
  assert.equal(done1.result.structuredContent.feature.syncedAppVersion, '1.0.7');

  // Admin refreshes /api/admin/app-sync -> sees 1 synced ('exam-entry-window'), initialPending remaining pending, and repeatable plaintextToken on MCP tokens
  const afterAdmin = await call('admin', '/api/admin/app-sync');
  assert.equal(afterAdmin.value.summary.syncedCount, 1);
  assert.equal(afterAdmin.value.summary.pendingCount, initialPending);
  assert.ok(afterAdmin.value.mcp.recentAudit.length >= 5);
  assert.equal(
    afterAdmin.value.mcp.tokens.find((t) => t.id === t1Res.value.tokenRecord.id)?.plaintextToken,
    tokenDev1,
  );
  const regenDevSync = await call('admin', `/api/admin/app-sync/tokens/${tReadRes.value.tokenRecord.id}`, {
    method: 'PATCH',
    data: { regenerateToken: true },
  });
  assert.ok(regenDevSync.value.plaintextToken.startsWith('gpd_mcp_'));
  assert.notEqual(regenDevSync.value.plaintextToken, tokenReadOnly);
  const afterRegenAdmin = await call('admin', '/api/admin/app-sync');
  assert.equal(
    afterRegenAdmin.value.mcp.tokens.find((t) => t.id === tReadRes.value.tokenRecord.id)?.plaintextToken,
    regenDevSync.value.plaintextToken,
  );
});
