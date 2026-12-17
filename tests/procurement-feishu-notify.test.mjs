import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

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
      // 真实飞书中 open_id 按应用隔离：非签发应用调用返回 99992361
      if (body.receiveIdType === 'open_id' && mode.webOpenIdOwnerApp && body.appId !== mode.webOpenIdOwnerApp) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          code: 99992361,
          msg: 'open_id cross app',
        }));
        return;
      }
      const appErrorCode = mode.failApps?.[body.appId];
      if (appErrorCode) {
        res.writeHead(400, {
          'Content-Type': 'application/json',
          ...(appErrorCode === 99991400 ? { 'x-ogw-ratelimit-reset': '42' } : {}),
        }).end(JSON.stringify({
          code: appErrorCode,
          msg: 'app scope/visibility error',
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
        data: { message_id: 'om_' + messages.length },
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
    setMode: async next => {
      await fetch(baseUrl + '/mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
    },
    stop: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  };
}

async function launchServer(directory, collectorUrl, extraEnv = {}) {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(done => probe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const preload = join(directory, 'feishu-notify-preload.mjs');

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
        if (typeof body.client_secret !== 'string' || body.client_secret === '[object Object]') {
          return reply({ code: 10014, msg: 'invalid app secret' }, 400);
        }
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
            tokenGen: rawTok.split(':')[1] || '',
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
      FEISHU_NOTIFY_APP_ID: 'cli_ dedicated_notify'.replace(' ', ''),
      FEISHU_NOTIFY_APP_SECRET: 'secret-notify-bot',
      FEISHU_APP_ID: 'cli_team_primary',
      FEISHU_APP_SECRET: 'secret-primary-do-not-leak',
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
  child.stderr.on('data', chunk => { logs += chunk; });
  child.stdout.on('data', chunk => { logs += chunk; });
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error('Server exited early: ' + logs);
    try {
      if ((await fetch(origin + '/api/health')).ok) {
        return {
          origin,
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

async function waitForNotifications(collector, expectedCount, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await collector.getMessages();
    if (list.length >= expectedCount) return list;
    if (Date.now() >= deadline) return list;
    await pause(25);
  }
}

test('new procurement submissions notify team leads and procurement chiefs via Feishu with strict app-scoping, deduplication, role re-checks, and retries', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-pc-feishu-notify-'));
  await mkdir(join(directory, 'workspaces'), { recursive: true });
  const cliDir = join(directory, 'lark-cli');
  await mkdir(cliDir, { recursive: true });
  // 同时验证钥匙串对象型 appSecret 被安全忽略、不会转成 "[object Object]"
  await writeFile(join(cliDir, 'config.json'), JSON.stringify({
    currentApp: 'keychain_profile',
    apps: [
      { name: 'keychain_profile', appId: 'cli_keychain_only', appSecret: { $include: 'keychain-ref' }, brand: 'feishu' },
    ],
  }));

  const collector = await startCollector();
  let server;
  t.after(async () => {
    await server?.stop();
    await collector.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });

  server = await launchServer(directory, collector.baseUrl, {
    FEISHU_ADMIN_OPEN_IDS: 'ou_admin',
    LARKSUITE_CLI_CONFIG_DIR: cliDir,
  });

  const pc = (cookie, path, method = 'GET', body) => apiCall(server, '/api/procurement' + path, { cookie, method, body });
  const getUserId = async cookie => (await pc(cookie, '/meta')).value.user.id;

  const admin = await feishuSignIn(server, 'admin');
  const applicant = await feishuSignIn(server, 'applicant');
  const mechLead1 = await feishuSignIn(server, 'mech-lead-1');
  const mechLeadDual = await feishuSignIn(server, 'mech-lead-dual');
  const otherTeamLead = await feishuSignIn(server, 'elec-lead');
  const chief2 = await feishuSignIn(server, 'nounion-chief-2');

  const [, applicantId, mechLead1Id, dualId, otherLeadId, chief2Id] = await Promise.all(
    [admin, applicant, mechLead1, mechLeadDual, otherTeamLead, chief2].map(getUserId)
  );

  const provision = snapshot => execFileSync(process.execPath, ['scripts/provision-feishu-workbenches.mjs', '-'], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      AUTH_PROVIDER: 'feishu',
      FEISHU_ALLOWED_TENANTS: 'polar-tenant',
      FEISHU_PERSONAL_WORKSPACES: 'true',
      DATA_DIR: join(directory, 'data'),
      WORKSPACE_FILES_DIR: join(directory, 'workspaces'),
    },
    input: JSON.stringify(snapshot),
  });

  // 预建两位目录成员，随后用 complete=true 移除其中一位（模拟离队人员 listed=0）
  provision({
    tenant_key: 'polar-tenant',
    complete: false,
    members: [
      { open_id: 'ou_cli_provisioned_hw_lead', union_id: 'on_provisioned_hw_lead', name: '预建硬件组长', departments: ['硬件组'] },
      { open_id: 'ou_cli_removed_lead', union_id: 'on_removed_lead', name: '已离队预建组长', departments: ['硬件组'] },
    ],
  });
  const usersBeforeRemoval = (await pc(admin, '/meta')).value.users;
  const hwLeadUser = usersBeforeRemoval.find(u => u.name === '预建硬件组长');
  const removedLeadUser = usersBeforeRemoval.find(u => u.name === '已离队预建组长');
  assert.ok(hwLeadUser && removedLeadUser);

  const elecTeam = (await pc(admin, '/teams', 'POST', { name: '电控组' })).value.team.id;
  const hwTeam = (await pc(admin, '/teams', 'POST', { name: '硬件组' })).value.team.id;

  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: applicantId, teamId: 'mechanical', role: 'member' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: applicantId, teamId: hwTeam, role: 'member' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: mechLead1Id, teamId: 'mechanical', role: 'lead' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: dualId, teamId: 'mechanical', role: 'lead' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: otherLeadId, teamId: elecTeam, role: 'lead' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: hwLeadUser.id, teamId: hwTeam, role: 'lead' })).status, 200);
  assert.equal((await pc(admin, '/assignments', 'PUT', { userId: removedLeadUser.id, teamId: hwTeam, role: 'lead' })).status, 200);

  // 用完整目录快照撤下「已离队预建组长」（listed=0）
  provision({
    tenant_key: 'polar-tenant',
    complete: true,
    members: [
      { open_id: 'ou_cli_provisioned_hw_lead', union_id: 'on_provisioned_hw_lead', name: '预建硬件组长', departments: ['硬件组'] },
    ],
  });

  // 设置两位采购负责人：dualId 兼任机械组组长，chief2Id 仅有登录应用签发的 open_id（无 union_id）
  assert.equal((await pc(admin, '/chiefs', 'POST', { userId: dualId })).status, 201);
  assert.equal((await pc(admin, '/chiefs', 'POST', { userId: chief2Id })).status, 201);

  let mechReqId;

  await t.test('1. 保存草稿不发飞书；正式提交时按 union_id 与签发应用的 open_id 精准投递，兼职合并且普通成员无权查看全站通知状态', async () => {
    // 普通组员访问 /feishu/status 不泄露 notifications 统计，访问 /notifications/status 返回 403
    const memberWhStatus = await pc(applicant, '/feishu/status');
    assert.equal(memberWhStatus.status, 200);
    assert.equal(Object.hasOwn(memberWhStatus.value, 'notifications'), false);
    assert.equal((await pc(applicant, '/notifications/status')).status, 403);

    const created = await pc(applicant, '/requests', 'POST', {
      teamId: 'mechanical',
      title: '底盘轴承与紧固件采购',
      notes: '急需 *M3*8* 与 __6804__ [测试]',
      items: [
        { kind: 'standard', name: '深沟球轴承', spec: '6804ZZ *高速* __A级__', quantity: 4, unit: '个', unitPriceCents: 1250 },
        { kind: 'standard', name: '内六角螺钉', spec: 'M3*8', quantity: 50, unit: '颗', unitPriceCents: 10 },
      ],
    });
    assert.equal(created.status, 201);
    mechReqId = created.value.request.id;
    await pause(80);
    assert.equal((await collector.getMessages()).length, 0);

    const submitted = await pc(applicant, `/requests/${mechReqId}/actions`, 'POST', { action: 'submit' });
    assert.equal(submitted.status, 200);

    const sent = await waitForNotifications(collector, 3);
    assert.equal(sent.length, 3);
    const allAttempts = await collector.getAttempts();
    // 关键断言：仅有 open_id 的 chief2 首选直接发往签发它的 cli_team_primary，零次误投 cli_dedicated_notify！
    const chief2Attempts = allAttempts.filter(a => a.receiveId === 'ou_nounion-chief-2');
    assert.equal(chief2Attempts.length, 1);
    assert.equal(chief2Attempts[0].appId, 'cli_team_primary');

    const recipients = new Map(sent.map(m => [`${m.receiveIdType}:${m.receiveId}`, m]));
    assert.ok(recipients.has('union_id:on_mech-lead-1'));
    assert.ok(recipients.has('union_id:on_mech-lead-dual'));
    assert.ok(recipients.has('open_id:ou_nounion-chief-2'));
    assert.equal(recipients.has('union_id:on_elec-lead'), false);

    // plain_text 卡片无反斜杠残留，原样呈现 *M3*8* 与 __6804__
    const leadCard = recipients.get('union_id:on_mech-lead-1').card;
    assert.equal(leadCard.elements[0].text.tag, 'plain_text');
    const bodyText = leadCard.elements[0].text.content;
    assert.ok(bodyText.includes('6804ZZ *高速* __A级__'));
    assert.ok(!bodyText.includes('\\*'));
    assert.equal(leadCard.elements[1].actions[0].url, `${server.origin}/procurement/#request/${encodeURIComponent(mechReqId)}`);

    const dualText = recipients.get('union_id:on_mech-lead-dual').card.elements[0].text.content;
    assert.match(dualText, /审核组长兼全队采购负责人/);
  });

  await t.test('2. 失败期间撤回并快速重提只发最新一轮，单件退回修订单与原子顶单准确标注', async () => {
    await collector.clearMessages();

    // 先让发送全部暂时失败 -> 提交旧版 -> 立即撤回修改标题重提 -> 恢复网络补发，验证旧版通知已作废，只发出新版！
    await collector.setMode({
      failApps: { cli_dedicated_notify: 99991500, cli_team_primary: 99991500 },
    });
    const quick = await pc(applicant, '/requests', 'POST', {
      teamId: 'mechanical',
      title: '旧版错误标题采购单',
      submitImmediately: true,
      items: [{ kind: 'standard', name: '平垫圈', spec: 'M3', quantity: 20, unit: '片', unitPriceCents: 5 }],
    });
    assert.equal(quick.status, 201);
    const quickId = quick.value.request.id;
    await pause(80);
    assert.equal((await pc(applicant, `/requests/${quickId}/actions`, 'POST', { action: 'withdraw' })).status, 200);
    assert.equal((await pc(applicant, `/requests/${quickId}`, 'PATCH', { title: '新版正确标题采购单' })).status, 200);

    await collector.setMode({ failApps: {} });
    assert.equal((await pc(applicant, `/requests/${quickId}/actions`, 'POST', { action: 'submit' })).status, 200);
    const quickSent = await waitForNotifications(collector, 3);
    await pause(80);
    assert.equal((await collector.getMessages()).length, 3, '旧版未送达通知必须作废，不能连发新旧两轮');
    for (const msg of quickSent) {
      assert.match(msg.card.elements[0].text.content, /新版正确标题采购单/);
      assert.doesNotMatch(msg.card.elements[0].text.content, /旧版错误标题采购单/);
    }

    // 单件退回修订单提交
    await collector.clearMessages();
    const detail = (await pc(applicant, `/requests/${mechReqId}`)).value.request;
    const returnedRes = await pc(mechLead1, `/requests/${mechReqId}/actions`, 'POST', {
      action: 'returnItem',
      itemId: detail.items[0].id,
      reason: '请改为 6804-2RS 胶封轴承',
    });
    assert.equal(returnedRes.status, 200);
    const revId = returnedRes.value.itemReturn.revisionId;
    await pause(60);
    assert.equal((await collector.getMessages()).length, 0);

    assert.equal((await pc(applicant, `/requests/${revId}/actions`, 'POST', { action: 'submit' })).status, 200);
    const revMsgs = await waitForNotifications(collector, 3);
    assert.equal(revMsgs.length, 3);
    assert.match(revMsgs[0].card.header.title.content, /采购修订单待审批/);
    assert.match(revMsgs[0].card.elements[0].text.content, /单件退回修订重提（原单：底盘轴承与紧固件采购）/);
  });

  await t.test('3. 已从目录移除的预建组长(listed=0)不收信；撤职后补发自动跳过；token 失效自动刷新且重试沿用同一 uuid', async () => {
    await collector.clearMessages();
    // 模拟专用机器人缺权限 (230027 -> 回退 cli_team_primary)，同时让预建硬件组长和 chief2 首次投递失败
    await collector.setMode({
      failApps: { cli_dedicated_notify: 230027 },
      failReceiveIds: ['on_provisioned_hw_lead', 'ou_nounion-chief-2'],
    });

    const hwReq = await pc(applicant, '/requests', 'POST', {
      teamId: hwTeam,
      title: '主控板阻容贴片采购',
      submitImmediately: true,
      items: [{ kind: 'standard', name: '贴片电容', spec: '100nF 0402', quantity: 200, unit: '颗', unitPriceCents: 2 }],
    });
    assert.equal(hwReq.status, 201);

    // dual 通过回退应用 cli_team_primary 送达；removedLeadUser (listed=0) 直接 skipped 零次请求！
    const firstWave = await waitForNotifications(collector, 1);
    assert.equal(firstWave.length, 1);
    assert.equal(firstWave[0].appId, 'cli_team_primary');
    assert.equal(firstWave[0].receiveId, 'on_mech-lead-dual');
    await pause(120);

    const firstAttempts = await collector.getAttempts();
    assert.equal(firstAttempts.some(a => a.receiveId.includes('removed_lead')), false, 'listed=0 预建成员严禁外发');
    const hwFirstAttempt = firstAttempts.find(a => a.receiveId === 'on_provisioned_hw_lead' && a.appId === 'cli_team_primary');
    assert.ok(hwFirstAttempt?.uuid);

    // 在补发前撤销 chief2 的采购负责人职务 -> 补发时应检测到已无职责并自动标记 skipped！
    assert.equal((await pc(admin, '/chiefs', 'DELETE', { userId: chief2Id })).status, 200);

    await collector.setMode({ failApps: { cli_dedicated_notify: 230027 }, failReceiveIds: [] });
    const retried = await pc(admin, '/notifications/retry', 'POST', {});
    assert.equal(retried.status, 200);
    assert.equal(retried.value.failed, 0);
    assert.equal(retried.value.batchSent, 1, '仅仍在任的预建硬件组长补发成功，已撤职的 chief2 自动跳过');

    const allSent = await collector.getMessages();
    assert.equal(allSent.length, 2);
    const hwDelivered = allSent.find(m => m.receiveId === 'on_provisioned_hw_lead');
    assert.ok(hwDelivered);
    assert.equal(hwDelivered.uuid, hwFirstAttempt.uuid, '失败重试必须严格复用原始幂等 uuid');
    assert.equal(allSent.some(m => m.receiveId === 'ou_nounion-chief-2'), false, '撤职人员不得在补发中收到采购明细');

    // 从回收站彻底删除时 ON DELETE CASCADE 正常清理
    assert.equal((await pc(applicant, `/requests/${hwReq.value.request.id}/trash`, 'POST', { reason: '归档清理' })).status, 200);
    assert.equal((await pc(applicant, `/trash/${hwReq.value.request.id}`, 'DELETE')).status, 200);
  });

  await t.test('4. CNC 加工申请提交同时通知组长与 CNC 负责人（不通知无关采购负责人），组长批后再次通知 CNC 负责人', async () => {
    await collector.clearMessages();
    await collector.setMode({ failApps: {}, failReceiveIds: [] });

    // 指定一个独立的 CNC 负责人账号，并由无分组的普通成员发起 CNC 申请（验证全员可提）
    const cncMgr = await feishuSignIn(server, 'cnc-manager-1');
    const cncApplicant = await feishuSignIn(server, 'cnc-applicant');
    const cncMgrId = await getUserId(cncMgr);
    assert.equal((await apiCall(server, '/api/admin/duties', {
      cookie: admin,
      method: 'POST',
      body: { action: 'add_cnc', userId: cncMgrId },
    })).status, 200);

    // 确认 CNC 负责人可查看通知状态
    assert.equal((await pc(cncMgr, '/notifications/status')).status, 200);

    // 提交 CNC 申请到电控组（组长 otherLeadId），验证：仅通知电控组长 + CNC负责人，不通知机械组采购负责人 dualId
    const cncCreated = await pc(cncApplicant, '/requests', 'POST', {
      requestKind: 'cnc',
      teamId: elecTeam,
      title: '电控雷达支架 CNC 加工',
      submitImmediately: true,
      items: [{ kind: 'standard', category: 'CNC', name: '雷达支架', spec: '6061-T6 5mm', quantity: 2, unit: '件' }],
    });
    assert.equal(cncCreated.status, 201);
    const cncReqId = cncCreated.value.request.id;

    const submitMsgs = await waitForNotifications(collector, 2);
    await pause(80);
    assert.equal((await collector.getMessages()).length, 2, '提交 CNC 单应仅发给审核组长与 CNC 负责人');
    const submitRecipients = new Map(submitMsgs.map(m => [m.receiveId, m]));
    assert.ok(submitRecipients.has('on_elec-lead'), '审核组长应收到 CNC 提交通知');
    assert.ok(submitRecipients.has('on_cnc-manager-1'), 'CNC 负责人应收到 CNC 提交通知');
    assert.equal(submitRecipients.has('on_mech-lead-dual'), false, '普通采购负责人不应收到 CNC 申请通知');
    assert.match(submitRecipients.get('on_elec-lead').card.header.title.content, /CNC/);
    assert.match(submitRecipients.get('on_cnc-manager-1').card.elements[0].text.content, /CNC 负责人/);

    // 组长审批通过 -> 飞书通知 CNC 负责人审批加工
    await collector.clearMessages();
    assert.equal((await pc(otherTeamLead, `/requests/${cncReqId}/actions`, 'POST', {
      action: 'approve',
      note: '电控组长同意加工',
    })).status, 200);

    const leadApprovedMsgs = await waitForNotifications(collector, 1);
    await pause(80);
    assert.equal((await collector.getMessages()).length, 1, '组长批通过 CNC 后应通知 CNC 负责人');
    assert.equal(leadApprovedMsgs[0].receiveId, 'on_cnc-manager-1');
    assert.match(leadApprovedMsgs[0].card.header.title.content, /CNC 加工单待审批/);
    assert.match(leadApprovedMsgs[0].card.elements[0].text.content, /组长已审批通过，待 CNC 负责人审批加工/);
    assert.match(leadApprovedMsgs[0].card.elements[0].text.content, /电控雷达支架 CNC 加工/);
  });
});
