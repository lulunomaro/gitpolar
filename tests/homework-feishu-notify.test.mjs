import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startCollector() {
  const messages = [];
  const attempts = [];
  let mode = { failReceiveIds: [], failApps: {}, webOpenIdOwnerApp: 'cli_team_primary' };
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/mode' && req.method === 'PUT') {
      mode = { failReceiveIds: [], failApps: {}, webOpenIdOwnerApp: 'cli_team_primary', ...body };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/messages' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages, attempts }));
      return;
    }
    if (req.url === '/messages' && req.method === 'DELETE') {
      messages.length = 0;
      attempts.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/feishu-send' && req.method === 'POST') {
      attempts.push(body);
      if (body.receiveIdType === 'open_id' && mode.webOpenIdOwnerApp && body.appId !== mode.webOpenIdOwnerApp) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          code: 99992361,
          msg: 'open_id cross app',
        }));
        return;
      }
      const appErrorCode = mode.failApps?.[body.appId];
      if (appErrorCode) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          code: appErrorCode,
          msg: 'app permission error',
        }));
        return;
      }
      if ((mode.failReceiveIds || []).includes(body.receiveId)) {
        res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          code: 99991500,
          msg: 'simulated upstream transient error',
        }));
        return;
      }
      messages.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        code: 0,
        data: { message_id: 'om_hw_' + messages.length },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    getMessages: async () => (await (await fetch(baseUrl + '/messages')).json()).messages,
    getAttempts: async () => (await (await fetch(baseUrl + '/messages')).json()).attempts,
    clearMessages: async () => { await fetch(baseUrl + '/messages', { method: 'DELETE' }); },
    setMode: async (next) => {
      await fetch(baseUrl + '/mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
    },
    stop: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}

async function launchServer(directory, collectorUrl, extraEnv = {}) {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const preload = join(directory, 'hw-feishu-preload.mjs');

  await writeFile(preload, `
    const realFetch = globalThis.fetch;
    const collectorUrl = ${JSON.stringify(collectorUrl)};
    let tokenSeq = 0;
    globalThis.fetch = async (url, options = {}) => {
      const address = new URL(url);
      const reply = (value, status = 200) => new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
      if (address.href === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
        const body = JSON.parse(options.body || '{}');
        return reply({ access_token: 'user-tok:' + body.code, expires_in: 7200 });
      }
      if (address.pathname === '/open-apis/authen/v1/user_info') {
        const code = String(options.headers?.Authorization || '').replace(/^Bearer\\s+user-tok:/, '');
        const noUnion = code.startsWith('nounion-');
        return reply({
          code: 0,
          data: {
            open_id: 'ou_' + code,
            ...(noUnion ? {} : { union_id: 'on_' + code }),
            tenant_key: 'polar-tenant',
            name: '成员-' + code,
          },
        });
      }
      if (address.href === 'https://accounts.feishu.cn/oauth/v3/token') {
        const body = JSON.parse(options.body || '{}');
        tokenSeq++;
        return reply({ access_token: 'tenant-tok:' + body.client_id + ':' + tokenSeq, expires_in: 7200 });
      }
      if (address.pathname === '/open-apis/im/v1/messages') {
        const rawTok = String(options.headers?.Authorization || '').replace(/^Bearer\\s+tenant-tok:/, '');
        const appId = rawTok.split(':')[0];
        const body = JSON.parse(options.body || '{}');
        const forwarded = await realFetch(collectorUrl + '/feishu-send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            appId,
            receiveIdType: address.searchParams.get('receive_id_type'),
            receiveId: body.receive_id,
            msgType: body.msg_type,
            uuid: body.uuid,
            card: JSON.parse(body.content),
          }),
        });
        return new Response(await forwarded.text(), {
          status: forwarded.status,
          headers: Object.fromEntries(forwarded.headers.entries()),
        });
      }
      if (address.hostname === '127.0.0.1' || address.hostname === 'localhost') {
        return realFetch(url, options);
      }
      throw new Error('Unexpected external fetch: ' + address.href);
    };
  `);

  let logs = '';
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'server.mjs'], {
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
      WORKSPACE_FILES_DIR: join(directory, 'workspaces'),
      FEISHU_PERSONAL_WORKSPACES: 'true',
      FEISHU_ALLOWED_TENANTS: 'polar-tenant',
      FEISHU_NOTIFY_APP_ID: 'cli_dedicated_notify',
      FEISHU_NOTIFY_APP_SECRET: 'secret-notify-bot',
      FEISHU_APP_ID: 'cli_team_primary',
      FEISHU_APP_SECRET: 'secret-primary',
      FEISHU_LOGIN_APP_ID: '',
      FEISHU_LOGIN_APP_SECRET: '',
      FEISHU_CLI_CONFIG_DIR: '',
      LARKSUITE_CLI_CONFIG_DIR: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      ...extraEnv,
    },
  });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error('Server exited early: ' + logs);
    try {
      if ((await fetch(origin + '/api/health')).ok) {
        return {
          origin,
          dataDir: join(directory, 'data'),
          stop: async () => {
            if (child.exitCode !== null) return;
            const stopped = once(child, 'exit');
            child.kill();
            await stopped;
          },
        };
      }
    } catch {}
    await pause(30);
  }
  child.kill();
  throw new Error('Server startup timed out: ' + logs);
}

async function apiCall(server, path, { cookie, method = 'GET', body, redirect = 'manual' } = {}) {
  const res = await fetch(server.origin + path, {
    method,
    redirect,
    headers: {
      Origin: server.origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let value;
  try { value = JSON.parse(text); } catch { value = text; }
  return {
    status: res.status,
    value,
    cookie: res.headers.get('set-cookie')?.split(';')[0],
    location: res.headers.get('location'),
  };
}

async function feishuSignIn(server, code) {
  const begin = await apiCall(server, '/auth/feishu');
  assert.equal(begin.status, 302);
  const state = new URL(begin.location).searchParams.get('state');
  const finish = await apiCall(server, `/auth/feishu/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    cookie: begin.cookie,
  });
  assert.equal(finish.status, 302);
  return finish.cookie;
}

async function waitForCount(fn, expected, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const items = await fn();
    if (items.length >= expected) return items;
    if (Date.now() >= deadline) return items;
    await pause(25);
  }
}

test('homework Feishu notification: leader publishes to group members, open_id fallback, draft->publish, remind missing only, app fallback, retry & close cancel', { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-hw-feishu-'));
  const collector = await startCollector();
  const server = await launchServer(dir, collector.baseUrl);
  t.after(async () => {
    await server.stop();
    await collector.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });

  // Sign in users via Feishu OAuth:
  // 1. ctrllead (first user -> auto admin, also leader of embedded)
  // 2. alice (embedded member with union_id)
  // 3. nounion-bob (embedded member with open_id only)
  // 4. mechmem (mechanical group member -> must NOT receive embedded homework notifications)
  const leadCookie = await feishuSignIn(server, 'ctrllead');
  const aliceCookie = await feishuSignIn(server, 'alice');
  const bobCookie = await feishuSignIn(server, 'nounion-bob');
  const mechCookie = await feishuSignIn(server, 'mechmem');

  const leadMe = (await apiCall(server, '/api/session', { cookie: leadCookie })).value.user;
  const aliceMe = (await apiCall(server, '/api/session', { cookie: aliceCookie })).value.user;
  const bobMe = (await apiCall(server, '/api/session', { cookie: bobCookie })).value.user;
  const mechMe = (await apiCall(server, '/api/session', { cookie: mechCookie })).value.user;

  // Seed teams, team memberships, and 2 pre-provisioned Feishu directory accounts:
  // - charlie: listed=1 (never logged in yet, has directory union_id -> SHOULD receive Feishu card)
  // - removed_mem: listed=0 (removed from directory -> must NOT receive Feishu card)
  const db = new DatabaseSync(join(server.dataDir, 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  let charlieId;
  let removedId;
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')").run();
    db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('mechanical', '机械组')").run();
    db.prepare("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(leadMe.id, at);

    const insUser = db.prepare(`
      INSERT INTO users(username, display_name, password_hash, role, created_at)
      VALUES(?, ?, 'feishu-placeholder', 'reader', ?)
    `);
    charlieId = Number(insUser.run('charlie_dir', '电控预建小张', at).lastInsertRowid);
    removedId = Number(insUser.run('removed_dir', '离队成员', at).lastInsertRowid);

    db.prepare(`
      INSERT INTO personal_workspaces(user_id, tenant_key, open_id, created_at)
      VALUES(?, 'polar-tenant', ?, ?)
    `).run(charlieId, 'ou_pending_charlie', at);
    db.prepare(`
      INSERT INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed)
      VALUES('polar-tenant', 'on_charlie_dir', ?, '["电控组"]', 1, 1)
    `).run(charlieId);

    db.prepare(`
      INSERT INTO personal_workspaces(user_id, tenant_key, open_id, created_at)
      VALUES(?, 'polar-tenant', ?, ?)
    `).run(removedId, 'ou_removed_mem', at);
    db.prepare(`
      INSERT INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed)
      VALUES('polar-tenant', 'on_removed_mem', ?, '["电控组"]', 1, 0)
    `).run(removedId);

    for (const uid of [leadMe.id, aliceMe.id, bobMe.id, charlieId, removedId]) {
      db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, ?)").run(uid, at);
    }
    db.prepare("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('mechanical', ?, ?)").run(mechMe.id, at);
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Leader creates & immediately publishes an embedded homework -> sends Feishu cards to alice, nounion-bob, and charlie_dir!
  const createRes = await apiCall(server, '/api/homework', {
    cookie: leadCookie,
    method: 'POST',
    body: {
      title: '电控第 1 周：PID 源码与实测视频提交',
      description: '请提交 .c / .py 源码以及电机实测视频。',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      dueDate: '2026-12-25',
      dueTime: '23:59',
      allowLate: true,
      status: 'published',
      notifyMembers: true,
    },
  });
  assert.equal(createRes.status, 201);
  const hw1Id = createRes.value.homework.id;

  const sent1 = await waitForCount(collector.getMessages, 3);
  assert.equal(sent1.length, 3, 'alice, nounion-bob, and pre-provisioned charlie should all receive Feishu cards');

  const recipients1 = new Set(sent1.map((m) => `${m.receiveIdType}:${m.receiveId}`));
  assert.ok(recipients1.has('union_id:on_alice'), 'alice receives via union_id');
  assert.ok(recipients1.has('open_id:ou_nounion-bob'), 'nounion-bob receives via open_id');
  assert.ok(recipients1.has('union_id:on_charlie_dir'), 'pre-provisioned listed directory member receives via union_id');
  assert.ok(!recipients1.has('union_id:on_ctrllead'), 'leader self is not notified');
  assert.ok(!recipients1.has('union_id:on_mechmem'), 'other team member is not notified');
  assert.ok(!recipients1.has('union_id:on_removed_mem'), 'removed directory member is not notified');

  const bobMsg = sent1.find((m) => m.receiveId === 'ou_nounion-bob');
  assert.equal(bobMsg.appId, 'cli_team_primary', 'open_id-only recipient should route directly to web-login app');

  const aliceMsg = sent1.find((m) => m.receiveId === 'on_alice');
  assert.equal(aliceMsg.msgType, 'interactive');
  assert.equal(aliceMsg.card.header.template, 'blue');
  assert.match(aliceMsg.card.header.title.content, /新作业发布 · 电控组/);
  const cardBody = aliceMsg.card.elements[0].text.content;
  assert.match(cardBody, /电控第 1 周：PID 源码与实测视频提交/);
  assert.match(cardBody, /所属组别：电控组/);
  assert.match(cardBody, /布置人：成员-ctrllead/);
  assert.match(cardBody, /作业文件提交（100 分）/);
  const btn = aliceMsg.card.elements[1].actions[0];
  assert.equal(btn.text.content, '前往提交作业');
  assert.equal(btn.url, `${server.origin}/homework/#/work/${hw1Id}`);

  // Check homework detail exposes Feishu delivery stats
  const hw1Detail = (await apiCall(server, `/api/homework/${hw1Id}`, { cookie: leadCookie })).value.homework;
  assert.equal(hw1Detail.feishuNotify.configured, true);
  assert.equal(hw1Detail.feishuNotify.sent, 3);
  assert.equal(hw1Detail.feishuNotify.failed, 0);

  // 2. Alice submits homework, then leader sends "飞书提醒未交" -> ONLY bob and charlie receive remind card (not alice!)
  await collector.clearMessages();
  const aliceStart = await apiCall(server, `/api/homework/${hw1Id}/start`, { cookie: aliceCookie, method: 'POST', body: {} });
  assert.equal(aliceStart.status, 200);
  const subId = aliceStart.value.submission.id;
  const subRes = await apiCall(server, `/api/homework/submissions/${subId}/submit`, { cookie: aliceCookie, method: 'POST', body: {} });
  assert.equal(subRes.status, 200);

  const remindRes = await apiCall(server, `/api/homework/${hw1Id}/feishu-remind`, { cookie: leadCookie, method: 'POST', body: {} });
  assert.equal(remindRes.status, 200);
  assert.equal(remindRes.value.missingCount, 2);
  assert.equal(remindRes.value.enqueued, 2);

  const remindSent = await waitForCount(collector.getMessages, 2);
  assert.equal(remindSent.length, 2);
  const remindRecipients = new Set(remindSent.map((m) => m.receiveId));
  assert.ok(remindRecipients.has('ou_nounion-bob'));
  assert.ok(remindRecipients.has('on_charlie_dir'));
  assert.ok(!remindRecipients.has('on_alice'), 'already submitted member must not receive reminder');
  assert.equal(remindSent[0].card.header.template, 'orange');
  assert.match(remindSent[0].card.header.title.content, /作业提交提醒 · 电控组/);

  // 3. Draft homework does NOT send Feishu notifications; publishing draft sends once; app fallback (99991672) works!
  await collector.clearMessages();
  await collector.setMode({ failApps: { cli_dedicated_notify: 99991672 } });
  const draftRes = await apiCall(server, '/api/homework', {
    cookie: leadCookie,
    method: 'POST',
    body: {
      title: '电控第 2 周：草稿待发布作业',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      status: 'draft',
    },
  });
  assert.equal(draftRes.status, 201);
  const hw2Id = draftRes.value.homework.id;
  await pause(150);
  assert.equal((await collector.getMessages()).length, 0, 'draft homework must not send Feishu notifications');

  const pubRes = await apiCall(server, `/api/homework/${hw2Id}/status`, {
    cookie: leadCookie,
    method: 'POST',
    body: { status: 'published', notifyMembers: true },
  });
  assert.equal(pubRes.status, 200);
  const sent2 = await waitForCount(collector.getMessages, 3);
  assert.equal(sent2.length, 3);
  assert.ok(sent2.every((m) => m.appId === 'cli_team_primary'), 'should fall back from 99991672 notify app to primary app');

  // Calling published again is idempotent (no duplicate Feishu cards)
  await apiCall(server, `/api/homework/${hw2Id}/status`, {
    cookie: leadCookie,
    method: 'POST',
    body: { status: 'published', notifyMembers: true },
  });
  await pause(150);
  assert.equal((await collector.getMessages()).length, 3);

  // 4. Transient failure -> manual retry succeeds; closing homework cancels pending/failed notifications!
  await collector.clearMessages();
  await collector.setMode({ failReceiveIds: ['on_alice', 'ou_nounion-bob', 'on_charlie_dir'] });
  const hw3Res = await apiCall(server, '/api/homework', {
    cookie: leadCookie,
    method: 'POST',
    body: {
      title: '电控第 3 周：重试与取消验证',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      status: 'published',
      notifyMembers: true,
    },
  });
  assert.equal(hw3Res.status, 201);
  const hw3Id = hw3Res.value.homework.id;

  // Wait until all 3 fail once
  for (let i = 0; i < 60; i++) {
    const st = (await apiCall(server, `/api/homework/${hw3Id}`, { cookie: leadCookie })).value.homework.feishuNotify;
    if (st.failed === 3) break;
    await pause(30);
  }
  let hw3St = (await apiCall(server, `/api/homework/${hw3Id}`, { cookie: leadCookie })).value.homework.feishuNotify;
  assert.equal(hw3St.failed, 3);

  // Recover alice only, retry -> alice sent, bob & charlie still failed
  await collector.setMode({ failReceiveIds: ['ou_nounion-bob', 'on_charlie_dir'] });
  const retryRes = await apiCall(server, `/api/homework/${hw3Id}/feishu-retry`, { cookie: leadCookie, method: 'POST', body: {} });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.value.feishuNotify.sent, 1);
  assert.equal(retryRes.value.feishuNotify.failed, 2);

  // Close homework -> remaining 2 failed notifications are cancelled (skipped) and will NOT deliver even after recovery
  await apiCall(server, `/api/homework/${hw3Id}/status`, { cookie: leadCookie, method: 'POST', body: { status: 'closed' } });
  await collector.setMode({ failReceiveIds: [] });
  const retryAfterClose = await apiCall(server, `/api/homework/${hw3Id}/feishu-retry`, { cookie: leadCookie, method: 'POST', body: {} });
  assert.equal(retryAfterClose.value.feishuNotify.sent, 1);
  assert.equal(retryAfterClose.value.feishuNotify.failed, 0);
  assert.equal(retryAfterClose.value.feishuNotify.skipped, 2);
  assert.equal((await collector.getMessages()).length, 1);

  // 5. Custom target members: Feishu publish + incremental PATCH add + remind ONLY target selected members!
  await collector.clearMessages();
  await collector.setMode({ failReceiveIds: [] });
  const hw4Res = await apiCall(server, '/api/homework', {
    cookie: leadCookie,
    method: 'POST',
    body: {
      title: '电控第 4 周：定向成员作业通知验证',
      track: 'embedded',
      teamId: 'embedded',
      scope: 'team_only',
      targetMode: 'selected',
      targetUserIds: [aliceMe.id],
      status: 'published',
      notifyMembers: true,
    },
  });
  assert.equal(hw4Res.status, 201);
  const hw4Id = hw4Res.value.homework.id;
  const sent4 = await waitForCount(collector.getMessages, 1);
  await pause(150);
  assert.equal((await collector.getMessages()).length, 1, 'only the selected member (alice) must receive publish Feishu card');
  assert.equal(sent4[0].receiveId, 'on_alice');

  // Expand targets on published homework to add bob -> ONLY bob gets notified (alice is NOT re-notified!)
  await collector.clearMessages();
  const addBobRes = await apiCall(server, `/api/homework/${hw4Id}`, {
    cookie: leadCookie,
    method: 'PATCH',
    body: {
      targetMode: 'selected',
      targetUserIds: [aliceMe.id, bobMe.id],
    },
  });
  assert.equal(addBobRes.status, 200);
  assert.equal(addBobRes.value.addedNotifyCount, 1);
  const sent4Add = await waitForCount(collector.getMessages, 1);
  await pause(150);
  assert.equal((await collector.getMessages()).length, 1, 'incremental target update must notify ONLY newly added bob');
  assert.equal(sent4Add[0].receiveId, 'ou_nounion-bob');

  // Remind missing on hw4 -> ONLY reminds [alice, bob], NOT charlie_dir!
  await collector.clearMessages();
  const remind4 = await apiCall(server, `/api/homework/${hw4Id}/feishu-remind`, { cookie: leadCookie, method: 'POST', body: {} });
  assert.equal(remind4.status, 200);
  assert.equal(remind4.value.missingCount, 2);
  const remind4Msgs = await waitForCount(collector.getMessages, 2);
  const remind4Ids = new Set(remind4Msgs.map((m) => m.receiveId));
  assert.ok(remind4Ids.has('on_alice'));
  assert.ok(remind4Ids.has('ou_nounion-bob'));
  assert.ok(!remind4Ids.has('on_charlie_dir'), 'unselected group member must not receive remind Feishu card');
});
