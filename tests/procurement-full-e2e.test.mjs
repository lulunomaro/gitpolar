import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import readXlsxFile from 'read-excel-file/node';
import { unzipSync } from 'fflate';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const root = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const SAMPLE_STEP_PATH = join(root, 'node_modules/occt-import-js/test/testfiles/cax-if/s1-c5-214/FOOT.stp');

async function startFeishuCollector() {
  const messages = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/messages' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages }));
      return;
    }
    if (req.url === '/messages' && req.method === 'DELETE') {
      messages.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/feishu-send' && req.method === 'POST') {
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
    clear: async () => { await fetch(baseUrl + '/messages', { method: 'DELETE' }); },
    waitFor: async (expected, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const list = (await (await fetch(baseUrl + '/messages')).json()).messages;
        if (list.length >= expected || Date.now() >= deadline) return list;
        await pause(25);
      }
    },
    stop: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  };
}

async function launchFullServer(directory, collectorUrl) {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(done => probe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const preload = join(directory, 'feishu-preload.mjs');

  await writeFile(preload, `
    const realFetch = globalThis.fetch;
    const collectorUrl = ${JSON.stringify(collectorUrl)};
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
        return reply({
          code: 0,
          data: {
            open_id: 'ou_' + code,
            union_id: 'on_' + code,
            tenant_key: 'polar-tenant',
            name: code,
          },
        });
      }
      if (address.href === 'https://accounts.feishu.cn/oauth/v3/token') {
        const body = JSON.parse(options.body || '{}');
        return reply({ access_token: 'tenant-tok:' + body.client_id, expires_in: 7200 });
      }
      if (address.pathname === '/open-apis/im/v1/messages') {
        const body = JSON.parse(options.body || '{}');
        const forwarded = await realFetch(collectorUrl + '/feishu-send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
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
      WORKSPACE_NAME: 'polar-lab',
      FEISHU_APP_ID: 'cli_team_primary',
      FEISHU_APP_SECRET: 'sec_team_primary',
      FEISHU_ALLOWED_TENANTS: 'polar-tenant',
      FEISHU_PERSONAL_WORKSPACES: 'false',
      FEISHU_ADMIN_OPEN_IDS: 'ou_admin',
      FEISHU_NOTIFY_APP_ID: 'cli_notify_bot',
      FEISHU_NOTIFY_APP_SECRET: 'sec_notify_bot',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
      IMMICH_BASE_URL: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { logs += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { logs += chunk.toString('utf8'); });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Server exited early:\n' + logs);
    try {
      const res = await fetch(origin + '/api/health');
      if (res.ok) break;
    } catch {}
    await pause(50);
  }
  const health = await fetch(origin + '/api/health');
  assert.equal(health.ok, true, 'Server health check failed:\n' + logs);

  return {
    origin,
    stop: async () => {
      if (child.exitCode === null) {
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        await Promise.race([done, pause(5000)]);
      }
    },
  };
}

async function rawCall(server, path, { method = 'GET', cookie = '', body, contentType, raw = false } = {}) {
  const headers = { origin: server.origin };
  if (cookie) headers.cookie = cookie;
  let payload;
  if (raw) {
    payload = body;
    if (contentType) headers['Content-Type'] = contentType;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(server.origin + path, { method, headers, body: payload, redirect: 'manual' });
  const setCookie = res.headers.getSetCookie?.()[0] || res.headers.get('set-cookie') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  let value = null;
  if (res.headers.get('content-type')?.includes('application/json')) {
    value = JSON.parse(buf.toString('utf8'));
  }
  return {
    status: res.status,
    cookie: setCookie ? setCookie.split(';')[0] : '',
    location: res.headers.get('location') || '',
    contentType: res.headers.get('content-type') || '',
    buf,
    text: buf.toString('utf8'),
    value,
  };
}

async function feishuLogin(server, code) {
  const begin = await rawCall(server, '/auth/feishu');
  assert.equal(begin.status, 302);
  const state = new URL(begin.location).searchParams.get('state');
  const finish = await rawCall(server, `/auth/feishu/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    cookie: begin.cookie,
  });
  assert.equal(finish.status, 302);
  assert.ok(finish.cookie);
  return finish.cookie;
}

test('Full end-to-end lifecycle: Admin Duties -> Raw Material (板材/棒材) -> Reject Notes -> Logistics -> Warehouse Stock-in -> Universal CNC (STEP + param) -> 6-Stage Flow -> Warehouse Gate -> Stock-in -> Reports/Exports -> Recycle Bin', { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-full-e2e-'));
  await mkdir(join(directory, 'workspaces'), { recursive: true });
  const collector = await startFeishuCollector();
  const server = await launchFullServer(directory, collector.baseUrl);
  t.after(async () => {
    await server.stop();
    await collector.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  // Load actual frontend ES modules to verify UI rendering against real server JSON!
  const {
    disciplines,
    renderDisciplineForm,
    buildDisciplineItem,
    formatItemMetaSummary,
    resolveEditTarget,
  } = await import('../procurement/disciplines.js');
  const {
    CNC_FLOW_LABELS,
    describeItemProgress,
    renderBatchProgressCell,
    renderItemProgressCell,
    renderRequestTrackerBanner,
    renderVisualThumb,
  } = await import('../procurement/progress.js');
  const { renderProgressOverviewPage } = await import('../procurement/flow-board.js');
  const { parseSmsClientPreview, renderRequestLogisticsPanel } = await import('../procurement/logistics.js');
  const { categories: procCategories } = await import('../backend/procurement-categories.mjs');

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const icon = () => '';
  const money = c => `¥${(Number(c || 0) / 100).toFixed(2)}`;
  const time = v => String(v || '—');
  const badge = (text, color = '') => `<span class="badge ${color}">${esc(text)}</span>`;
  const option = (v, text, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(text)}</option>`;
  const reqHash = id => `#request/${encodeURIComponent(id)}`;
  const assertCleanHtml = (html, label) => {
    assert.ok(html.length > 0, `${label} rendered empty HTML`);
    assert.equal(html.includes('undefined'), false, `${label} leaked literal "undefined"`);
    assert.equal(html.includes('NaN'), false, `${label} leaked literal "NaN"`);
    assert.equal(html.includes('[object Object]'), false, `${label} leaked "[object Object]"`);
  };

  const api = async (who, path, { method = 'GET', body, status = 200 } = {}) => {
    const res = await rawCall(server, path, { method, cookie: who, body });
    assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}: ${res.text.slice(0, 400)}`);
    return res.value;
  };
  const pc = (who, path, opts = {}) => api(who, '/api/procurement' + path, opts);

  // Sign in all actors via Feishu OAuth
  const cookies = {};
  const ids = {};
  for (const code of ['admin', 'elec-lead', 'mech-lead', 'elec-member', 'ungrouped', 'buyer', 'cnc-mgr', 'cnc-mgr-2', 'cainiao-mgr', 'storekeeper']) {
    cookies[code] = await feishuLogin(server, code);
    ids[code] = (await pc(cookies[code], '/meta')).user.id;
  }

  let elecTeamId;
  let rawReqId;
  let cncReqId;
  let cncReturnedRevId;
  let cncItemStepId;

  await t.test('Stage 1: 后台职务管理（含 CNC 职务）、车组配置与采购覆盖设置', async () => {
    // Create 电控组
    elecTeamId = (await pc(cookies.admin, '/teams', { method: 'POST', body: { name: '电控组' }, status: 201 })).team.id;

    // Non-admin blocked from CNC duty mutation
    await api(cookies['elec-lead'], '/api/admin/duties', {
      method: 'POST',
      body: { action: 'add_cnc', userId: ids['cnc-mgr'] },
      status: 403,
    });

    // Designate all duties through admin central duties console
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_leader', teamId: elecTeamId, userId: ids['elec-lead'] } });
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_leader', teamId: 'mechanical', userId: ids['mech-lead'] } });
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_member', teamId: elecTeamId, userId: ids['elec-member'] } });
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_buyer', userId: ids.buyer } });
    const duties = await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_cnc', userId: ids['cnc-mgr'] } });

    assert.equal(duties.cncManagers.some(c => c.userId === ids['cnc-mgr']), true);
    assert.equal(duties.unassigned.some(u => u.userId === ids['cnc-mgr']), false);
    assert.equal(duties.unassigned.some(u => u.userId === ids.ungrouped), true);

    // Designate Cainiao manager & Storekeeper
    await pc(cookies.admin, '/cainiao-managers', { method: 'POST', body: { userId: ids['cainiao-mgr'] }, status: 201 });
    await pc(cookies.admin, '/assignments', { method: 'PUT', body: { userId: ids.storekeeper, teamId: elecTeamId, role: 'storekeeper' } });

    // Verify CNC approver override set/add/remove/reset
    await pc(cookies.admin, '/approver-overrides', { method: 'POST', body: { scope: 'cnc', action: 'set', userId: ids['cnc-mgr-2'] } });
    assert.equal((await pc(cookies['cnc-mgr-2'], '/meta')).cncManager, true);
    assert.equal((await pc(cookies['cnc-mgr'], '/meta')).cncManager, false);
    await pc(cookies.admin, '/approver-overrides', { method: 'POST', body: { scope: 'cnc', action: 'add', userId: ids['cnc-mgr'] } });
    assert.equal((await pc(cookies['cnc-mgr'], '/meta')).cncManager, true);
    await pc(cookies.admin, '/approver-overrides', { method: 'POST', body: { scope: 'cnc', action: 'remove', userId: ids['cnc-mgr-2'] } });
    await pc(cookies.admin, '/approver-overrides', { method: 'POST', body: { scope: 'cnc', action: 'reset' } });
    assert.equal((await pc(cookies['cnc-mgr'], '/meta')).cncManager, true);
    assert.equal((await pc(cookies['cnc-mgr-2'], '/meta')).cncManager, false);

    // Admin users endpoint exposes cncManager flag
    const adminUsers = await api(cookies.admin, '/api/admin/users');
    assert.equal(Boolean(adminUsers.users.find(u => u.id === ids['cnc-mgr']).cncManager), true);
  });

  await t.test('Stage 2: 原料采购独立板块（板材 + 棒材 + 附图）创建、撤回修改、退回与退回单补充备注', async () => {
    await collector.clear();

    // Verify raw_material is open to all teams
    assert.equal(disciplines.find(d => d.id === 'raw_material')?.alwaysAllowed, true);
    const formHtml = renderDisciplineForm({
      discipline: 'raw_material',
      mode: 'simple',
      item: null,
      gerberState: null,
      esc,
      icon,
      field: (l, c) => `<label>${l}${c}</label>`,
      option,
      priceInput: () => '',
      categories: procCategories,
    });
    assertCleanHtml(formHtml, 'raw_material form');
    for (const fieldName of ['rawShape', 'vendor', 'material', 'lengthMm', 'widthMm', 'heightMm']) {
      assert.ok(formHtml.includes(`name="${fieldName}"`), `Missing field ${fieldName}`);
    }

    // Upload item & request reference photos
    const imgItemRes = await rawCall(server, '/api/procurement/files?name=al6061.png&kind=image', {
      method: 'POST',
      cookie: cookies['elec-member'],
      body: TINY_PNG,
      contentType: 'application/octet-stream',
      raw: true,
    });
    assert.equal(imgItemRes.status, 201);
    const imgReqRes = await rawCall(server, '/api/procurement/files?name=quote_ref.png&kind=image', {
      method: 'POST',
      cookie: cookies['elec-member'],
      body: TINY_PNG,
      contentType: 'application/octet-stream',
      raw: true,
    });
    assert.equal(imgReqRes.status, 201);

    // Build 板材 + 棒材 items using actual frontend buildDisciplineItem
    const plate = buildDisciplineItem({
      form: {
        dataset: { discipline: 'raw_material', mode: 'simple' },
        _values: {
          rawShape: '板材',
          vendor: '1688 铝材直营店',
          material: '铝合金 6061',
          lengthMm: '300',
          widthMm: '200',
          heightMm: '10',
          name: '',
          quantity: '2',
          unit: '块',
          price: '48.50',
          url: 'https://example.com/al6061-plate',
          notesSpec: 'T6 状态',
          itemNote: '底盘底板原料',
        },
      },
      inputs: f => f._values,
      safeUrl: v => v || '',
      cents: v => Math.round(Number(v || 0) * 100),
      original: null,
      gerberState: null,
      itemImages: [{ id: imgItemRes.value.file.id, name: 'al6061.png', size: TINY_PNG.length, mimeType: 'image/png' }],
    });
    const rod = buildDisciplineItem({
      form: {
        dataset: { discipline: 'raw_material', mode: 'simple' },
        _values: {
          rawShape: '棒材',
          vendor: '淘宝金属材料',
          material: '铝合金 7075',
          lengthMm: '500',
          widthMm: '30',
          heightMm: '30',
          name: '7075 实心圆棒',
          quantity: '3',
          unit: '根',
          price: '32.00',
          url: '',
          notesSpec: '',
          itemNote: '云台主轴毛坯',
        },
      },
      inputs: f => f._values,
      safeUrl: v => v || '',
      cents: v => Math.round(Number(v || 0) * 100),
      original: null,
      gerberState: null,
      itemImages: [],
    });
    assert.equal(plate.name, '铝合金 6061 板材 300×200×10mm');
    assert.deepEqual(resolveEditTarget(plate), { discipline: 'raw_material', mode: 'simple' });
    assert.match(formatItemMetaSummary(plate), /形状：板材.*长 300 mm × 宽 200 mm × 高 10 mm/);
    assertCleanHtml(renderVisualThumb(plate, { esc }), 'plate thumb');
    assertCleanHtml(renderVisualThumb(rod, { esc }), 'rod thumb');

    // Create & submit raw material request as non-mechanical elec-member
    const created = await pc(cookies['elec-member'], '/requests', {
      method: 'POST',
      status: 201,
      body: {
        teamId: elecTeamId,
        title: '底盘与云台 CNC 毛坯原料采购',
        notes: '本批原料到货入库后直接用于下阶段 CNC 加工',
        imageFileIds: [imgReqRes.value.file.id],
        items: [plate, rod],
      },
    });
    rawReqId = created.request.id;
    assert.equal(created.request.requestKind, 'procurement');
    assert.equal(created.request.items[0].category, '原料');
    assert.equal(created.request.items[0].discipline, 'raw_material');
    assert.equal(created.request.items[0].meta.rawShape, '板材');
    assert.equal(created.request.items[1].meta.rawShape, '棒材');

    await pc(cookies['elec-member'], `/requests/${rawReqId}/actions`, { method: 'POST', body: { action: 'submit' } });

    // Feishu notifies elec-lead + buyer ONLY (NOT cnc-mgr)
    const submitMsgs = await collector.waitFor(2);
    await pause(80);
    const recvIds = new Set(submitMsgs.map(m => m.receiveId));
    assert.equal(recvIds.has('on_elec-lead'), true);
    assert.equal(recvIds.has('on_buyer'), true);
    assert.equal(recvIds.has('on_cnc-mgr'), false, '普通原料采购不应打扰 CNC 负责人');

    // Withdraw -> edit lengthMm to 320 mm -> resubmit
    await collector.clear();
    const withdrawn = await pc(cookies['elec-member'], `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'withdraw', note: '板材长度放宽 20mm 锯切余量' },
    });
    assert.equal(withdrawn.request.state, 'draft');

    const updatedPlate = {
      ...withdrawn.request.items[0],
      name: '铝合金 6061 板材 320×200×10mm',
      spec: '形状：板材 · 尺寸：长 320 mm × 宽 200 mm × 高 10 mm · T6 状态',
      meta: { ...withdrawn.request.items[0].meta, lengthMm: '320 mm' },
    };
    const patched = await pc(cookies['elec-member'], `/requests/${rawReqId}`, {
      method: 'PATCH',
      body: {
        items: [updatedPlate, withdrawn.request.items[1]],
        imageFileIds: [imgReqRes.value.file.id],
      },
    });
    assert.equal(patched.request.items[0].meta.lengthMm, '320 mm');
    await pc(cookies['elec-member'], `/requests/${rawReqId}/actions`, { method: 'POST', body: { action: 'submit' } });
    await collector.waitFor(2);

    // Reject without note -> 400; reject with note -> rejected + rejectionNotes
    await pc(cookies['elec-lead'], `/requests/${rawReqId}/actions`, { method: 'POST', body: { action: 'reject', note: '' }, status: 400 });
    const rejected = await pc(cookies['elec-lead'], `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'reject', note: '请确认板材需要拉丝还是原色表面' },
    });
    assert.equal(rejected.request.state, 'rejected');
    assert.equal(rejected.request.rejectionNotes.length, 1);
    assert.equal(rejected.request.canAddRejectNote, true);

    // Applicant cannot addRejectNote (403); lead & buyer CAN supplement notes directly on rejected order
    await pc(cookies['elec-member'], `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'addRejectNote', note: '申请人越权备注' },
      status: 403,
    });
    await pc(cookies['elec-lead'], `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'addRejectNote', note: '建议原色免氧化即可，后续还要 CNC 铣削' },
    });
    const afterNotes = await pc(cookies.buyer, `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'addRejectNote', note: '1688 优先选包邮含税规格' },
    });
    assert.equal(afterNotes.request.rejectionNotes.length, 3);
    assert.equal(afterNotes.request.lastEventNote, '1688 优先选包邮含税规格');

    // Resubmit -> lead approve -> buyer chiefApprove
    await pc(cookies['elec-member'], `/requests/${rawReqId}/actions`, { method: 'POST', body: { action: 'submit' } });
    await pc(cookies['elec-lead'], `/requests/${rawReqId}/actions`, { method: 'POST', body: { action: 'approve', note: '规格核对通过' } });
    const orderedRaw = await pc(cookies.buyer, `/requests/${rawReqId}/actions`, {
      method: 'POST',
      body: { action: 'chiefApprove', orderReference: 'TB-RAW-20261210', supplier: '1688 铝材直营店', trackingNumber: 'SF1029384756' },
    });
    assert.equal(orderedRaw.request.state, 'ordered');
  });

  await t.test('Stage 3: 原料物流驿站取件码追踪 + 入库管理拍照入库 + 本地库存核对', async () => {
    // Parse & attach Cainiao SMS pickup code via parcel API
    const sms = '【菜鸟驿站】您的顺丰包裹已到达深北莫西门菜鸟驿站，取件码8-2-4091，请凭码取件。';
    const preview = parseSmsClientPreview(sms);
    assert.equal(preview.pickupCode, '8-2-4091');

    const parcelRes = await pc(cookies['cainiao-mgr'], `/requests/${rawReqId}/parcels`, {
      method: 'POST',
      status: 201,
      body: { smsText: sms, trackingNumber: 'SF1029384756', carrier: '顺丰速运' },
    });
    const addedParcel = parcelRes.request.parcels.find(p => p.pickupCode === '8-2-4091');
    assert.ok(addedParcel, 'Added parcel with pickup code 8-2-4091 must exist');
    assert.equal(addedParcel.stage, 'arrived');
    assert.equal(addedParcel.pickupCode, '8-2-4091');

    // Render logistics panel & progress overview with live server payload
    const rawDetail = (await pc(cookies['elec-member'], `/requests/${rawReqId}`)).request;
    const memberMeta = await pc(cookies['elec-member'], '/meta');
    assertCleanHtml(renderRequestLogisticsPanel(rawDetail, memberMeta, { esc, icon, time }), 'raw logistics panel');
    const overview = await pc(cookies['elec-member'], '/progress-overview');
    assert.equal(overview.arrivedPickups.some(p => p.pickupCode === '8-2-4091'), true);
    assertCleanHtml(renderProgressOverviewPage({
      overview, meta: memberMeta, filters: { viewMode: 'requests' }, expandedIds: new Set([rawReqId]),
      esc, icon, money, time, badge, option, reqHash, refreshButton: '',
    }), 'raw progress overview');

    // Warehouse pending shows both raw material items with pickup code
    const whBefore = await api(cookies.storekeeper, '/api/warehouse');
    const pendingRaw = whBefore.pending.filter(p => p.requestId === rawReqId);
    assert.equal(pendingRaw.length, 2);

    // Stock in item #1 (板材) -> partial stock (request still ordered)
    const rec1 = await rawCall(server, `/api/warehouse/pending/${encodeURIComponent(pendingRaw[0].id)}/receive?location=RAW-A1`, {
      method: 'POST',
      cookie: cookies.storekeeper,
      body: TINY_PNG,
      contentType: 'image/png',
      raw: true,
    });
    assert.equal(rec1.status, 201);
    assert.equal((await pc(cookies['elec-member'], `/requests/${rawReqId}`)).request.state, 'ordered');

    // Verify acceptance photo is downloadable
    const photoRes = await rawCall(server, `/api/warehouse/receipts/${encodeURIComponent(rec1.value.receiptId)}/photo`, {
      cookie: cookies.storekeeper,
    });
    assert.equal(photoRes.status, 200);
    assert.ok(photoRes.buf.length > 0);

    // Stock in item #2 (棒材) -> request becomes stocked
    const rec2 = await rawCall(server, `/api/warehouse/pending/${encodeURIComponent(pendingRaw[1].id)}/receive?location=RAW-A2`, {
      method: 'POST',
      cookie: cookies.storekeeper,
      body: TINY_PNG,
      contentType: 'image/png',
      raw: true,
    });
    assert.equal(rec2.status, 201);
    const stockedRaw = (await pc(cookies['elec-member'], `/requests/${rawReqId}`)).request;
    assert.equal(stockedRaw.state, 'stocked');

    // Local inventory reflects both raw materials with exact counts & locations
    const inv = await pc(cookies.storekeeper, '/inventory?category=' + encodeURIComponent('原料'));
    assert.equal(inv.items.length, 2);
    assert.equal(inv.items.some(i => i.location === 'RAW-A1' && i.quantity === 2), true);
    assert.equal(inv.items.some(i => i.location === 'RAW-A2' && i.quantity === 3), true);
  });

  await t.test('Stage 4: 全员发起 CNC（无分组新队员 + 真实 STEP/DWG + 无图零件）与飞书精准通知', async () => {
    await collector.clear();

    const stepBuf = await readFile(SAMPLE_STEP_PATH);
    const stepUpload = await rawCall(server, '/api/procurement/files?name=chassis_mount.step', {
      method: 'POST',
      cookie: cookies.ungrouped,
      body: stepBuf,
      contentType: 'application/octet-stream',
      raw: true,
    });
    assert.equal(stepUpload.status, 201);

    const dwgUpload = await rawCall(server, '/api/procurement/files?name=chassis_mount.dwg', {
      method: 'POST',
      cookie: cookies.ungrouped,
      body: Buffer.from('AC1027-DWG-TEST-CONTENT'),
      contentType: 'application/octet-stream',
      raw: true,
    });
    assert.equal(dwgUpload.status, 201);

    const cncImg = await rawCall(server, '/api/procurement/files?name=cnc_sketch.png&kind=image', {
      method: 'POST',
      cookie: cookies.ungrouped,
      body: TINY_PNG,
      contentType: 'application/octet-stream',
      raw: true,
    });
    assert.equal(cncImg.status, 201);

    // Ungrouped member submits CNC request with real STEP+DWG item + parameter-only CNC item
    const createdCnc = await pc(cookies.ungrouped, '/requests', {
      method: 'POST',
      status: 201,
      body: {
        requestKind: 'cnc',
        teamId: elecTeamId,
        title: '电控底盘安装座与限位块 CNC 加工',
        notes: '用刚入库的 6061/7075 毛坯料加工',
        submitImmediately: true,
        items: [
          {
            kind: 'machining',
            discipline: 'mechanical',
            category: 'CNC',
            name: '底盘电机安装座',
            material: '铝合金 6061',
            process: 'CNC 三轴机加工',
            spec: '表面处理：去毛刺倒角\n公差要求：±0.05 mm',
            note: '装在 RAW-A1 的 6061 铝板上开料',
            quantity: 2,
            unit: '件',
            fileId: stepUpload.value.file.id,
            drawingFileId: dwgUpload.value.file.id,
            imageFileIds: [cncImg.value.file.id],
            threads: [{ meshIndex: 0, faceIndex: 1, point: [1, 2, 3], thread: 'M4', depthMode: 'supplier' }],
            plainHoles: [],
          },
          {
            kind: 'standard',
            discipline: 'mechanical',
            category: 'CNC',
            name: '限位垫块',
            material: '铝合金 7075',
            process: 'CNC 三轴机加工',
            spec: '40×20×8 mm，四周倒角 C1',
            note: '无3D模型，按尺寸加工',
            quantity: 4,
            unit: '件',
          },
        ],
      },
    });
    cncReqId = createdCnc.request.id;
    cncItemStepId = createdCnc.request.items[0].id;
    assert.equal(createdCnc.request.requestKind, 'cnc');
    assert.equal(createdCnc.request.state, 'submitted');

    // Feishu notifications go to elec-lead + cnc-mgr ONLY (NOT buyer!)
    const cncSubMsgs = await collector.waitFor(2);
    await pause(80);
    assert.equal((await collector.getMessages()).length, 2);
    const cncSubRecv = new Set(cncSubMsgs.map(m => m.receiveId));
    assert.equal(cncSubRecv.has('on_elec-lead'), true);
    assert.equal(cncSubRecv.has('on_cnc-mgr'), true);
    assert.equal(cncSubRecv.has('on_buyer'), false, 'CNC 申请不应通知普通采购负责人');

    // Dual-role deduplication: appoint mech-lead ALSO as CNC manager -> submit to mechanical -> only 1 msg to mech-lead + 1 to cnc-mgr
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'add_cnc', userId: ids['mech-lead'] } });
    await collector.clear();
    const dualCnc = await pc(cookies.ungrouped, '/requests', {
      method: 'POST',
      status: 201,
      body: {
        requestKind: 'cnc',
        teamId: 'mechanical',
        title: '兼职去重验证 CNC 单',
        submitImmediately: true,
        items: [{ kind: 'standard', category: 'CNC', name: '测试块', quantity: 1, unit: '件' }],
      },
    });
    const dualMsgs = await collector.waitFor(2);
    await pause(80);
    assert.equal(dualMsgs.filter(m => m.receiveId === 'on_mech-lead').length, 1, '组长兼 CNC 负责人应合并去重为 1 条飞书通知');
    assert.match(dualMsgs.find(m => m.receiveId === 'on_mech-lead').card.elements[0].text.content, /审核组长兼 CNC 负责人/);
    // Clean up dual test duty & trash dualCnc
    await api(cookies.admin, '/api/admin/duties', { method: 'POST', body: { action: 'remove_cnc', userId: ids['mech-lead'] } });
    await pc(cookies.ungrouped, `/requests/${dualCnc.request.id}/trash`, { method: 'POST', body: { reason: '测试清理' } });
    await pc(cookies.ungrouped, `/trash/${dualCnc.request.id}`, { method: 'DELETE' });
  });

  await t.test('Stage 5: CNC 六步流转（组长批 -> CNC负责人批退回/备注 -> 加工中 -> 仓管拦截 -> 单件退回 -> 完工待入库 -> 拍照入库）', async () => {
    // 5a. Team lead approves -> state='approved' -> Feishu notifies CNC manager
    await collector.clear();
    const afterLead = await pc(cookies['elec-lead'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'approve', note: '电控组长审核通过' },
    });
    assert.equal(afterLead.request.state, 'approved');
    const approvedMsgs = await collector.waitFor(1);
    await pause(80);
    assert.equal(approvedMsgs.length, 1);
    assert.equal(approvedMsgs[0].receiveId, 'on_cnc-mgr');
    assert.match(approvedMsgs[0].card.elements[0].text.content, /组长已审批通过，待 CNC 负责人审批加工/);

    // 5b. Role isolation: buyer cannot approve or quote CNC
    await pc(cookies.buyer, `/requests/${cncReqId}/actions`, { method: 'POST', body: { action: 'chiefApprove' }, status: 409 });
    await pc(cookies.buyer, `/requests/${cncReqId}/actions`, { method: 'POST', body: { action: 'cncApprove' }, status: 403 });
    await pc(cookies.buyer, '/quotes', { method: 'POST', body: { itemIds: [cncItemStepId] }, status: 409 });

    // 5c. CNC manager rejects (requires reason) -> supplements note -> applicant resubmits -> lead approves
    await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, { method: 'POST', body: { action: 'cncReject', note: '' }, status: 400 });
    const cncRej = await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'cncReject', note: '内拐角圆角需 ≥ R3' },
    });
    assert.equal(cncRej.request.state, 'rejected');
    assert.equal(cncRej.request.rejectionNotes.length, 1);
    const cncRejNote = await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'addRejectNote', note: '另外孔位请保持离边距 ≥ 4mm' },
    });
    assert.equal(cncRejNote.request.rejectionNotes.length, 2);

    await pc(cookies.ungrouped, `/requests/${cncReqId}/actions`, { method: 'POST', body: { action: 'submit' } });
    await pc(cookies['elec-lead'], `/requests/${cncReqId}/actions`, { method: 'POST', body: { action: 'approve' } });

    // 5d. CNC manager approves -> state='ordered' (加工中)
    const machining = await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'cncApprove', note: '已排机 3 号 CNC 开始加工' },
    });
    assert.equal(machining.request.state, 'ordered');

    // CRITICAL: While in 加工中 (ordered), CNC MUST NOT appear in warehouse pending, and CANNOT attach logistics parcels!
    const whWhileMachining = await api(cookies.storekeeper, '/api/warehouse');
    assert.equal(whWhileMachining.pending.some(p => p.requestId === cncReqId), false, '加工中的 CNC 不得出现在待入库列表');
    await pc(cookies['cainiao-mgr'], `/requests/${cncReqId}/parcels`, {
      method: 'POST',
      body: { trackingNumber: 'YT99999' },
      status: 409,
    });

    // Verify CNC manager inbox shows machining order & progress board renders all 6 exact labels
    const cncInbox = await pc(cookies['cnc-mgr'], '/inbox');
    assert.equal(cncInbox.requests.some(r => r.id === cncReqId && r.state === 'ordered'), true);

    const cncOvMach = await pc(cookies['cnc-mgr'], '/progress-overview?requestKind=cnc');
    assert.equal(cncOvMach.stageCounts.machining, 1);
    const cncMeta = await pc(cookies['cnc-mgr'], '/meta');
    const trackerHtml = renderRequestTrackerBanner(machining.request, cncMeta, { esc, icon });
    const flowBoardHtml = renderProgressOverviewPage({
      overview: cncOvMach, meta: cncMeta, filters: { requestKind: 'cnc', viewMode: 'requests' }, expandedIds: new Set([cncReqId]),
      esc, icon, money, time, badge, option, reqHash, refreshButton: '',
    });
    assertCleanHtml(trackerHtml, 'CNC tracker banner');
    assertCleanHtml(flowBoardHtml, 'CNC flow board');
    for (const stepLabel of CNC_FLOW_LABELS) {
      assert.ok(trackerHtml.includes(stepLabel), `Tracker missing "${stepLabel}"`);
      assert.ok(flowBoardHtml.includes(stepLabel), `Flow board missing "${stepLabel}"`);
    }

    // 5e. Single-item return during machining on item #2 (限位垫块)
    const item2 = machining.request.items[1];
    const retItem = await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'returnItem', itemId: item2.id, reason: '7075 料不够，请改为 6061 重提' },
    });
    cncReturnedRevId = retItem.itemReturn.revisionId;
    const revChild = (await pc(cookies.ungrouped, `/requests/${cncReturnedRevId}`)).request;
    assert.equal(revChild.requestKind, 'cnc');
    assert.equal(revChild.state, 'rejected');

    // Verify item progress cell renders clean HTML for both active machining item and returned item
    for (const it of retItem.request.items) {
      assertCleanHtml(renderItemProgressCell(it, retItem.request, { esc }), `CNC item progress ${it.name}`);
    }
    assertCleanHtml(renderBatchProgressCell(retItem.request, { esc }), 'CNC batch progress');

    // 5f. CNC manager completes machining -> state='received' (待入库)
    const completed = await pc(cookies['cnc-mgr'], `/requests/${cncReqId}/actions`, {
      method: 'POST',
      body: { action: 'cncComplete', note: '底盘电机安装座精铣完工，已检验' },
    });
    assert.equal(completed.request.state, 'received');
    const descReady = describeItemProgress(completed.request.items[0], completed.request);
    assert.equal(descReady.headline, '待入库');

    // Warehouse pending NOW shows ONLY the active CNC item (NOT the returned item #2)
    const whReady = await api(cookies.storekeeper, '/api/warehouse');
    const readyCncItems = whReady.pending.filter(p => p.requestId === cncReqId);
    assert.equal(readyCncItems.length, 1);
    assert.equal(readyCncItems[0].id, cncItemStepId);
    assert.equal(readyCncItems[0].requestKind, 'cnc');

    // 5g. Photo stock-in of CNC machined part -> state='stocked' (已入库)
    const cncReceive = await rawCall(server, `/api/warehouse/pending/${encodeURIComponent(cncItemStepId)}/receive?location=CNC-B2`, {
      method: 'POST',
      cookie: cookies.storekeeper,
      body: TINY_PNG,
      contentType: 'image/png',
      raw: true,
    });
    assert.equal(cncReceive.status, 201);

    const stockedCnc = (await pc(cookies.ungrouped, `/requests/${cncReqId}`)).request;
    assert.equal(stockedCnc.state, 'stocked');
    assert.equal(describeItemProgress(stockedCnc.items[0], stockedCnc).headline, '✓ 已入库');

    const whFinal = await api(cookies.storekeeper, '/api/warehouse');
    assert.equal(whFinal.pending.some(p => p.requestId === cncReqId), false);
    const cncReceiptRow = whFinal.received.find(r => r.requestId === cncReqId);
    assert.ok(cncReceiptRow);
    assert.equal(cncReceiptRow.requestKind, 'cnc');
    assert.equal(cncReceiptRow.location, 'CNC-B2');
  });

  await t.test('Stage 6: 加工中退回、顶掉重提、回收站恢复与彻底删除、工作台筛选、Excel/Word/ZIP 导出全验证', async () => {
    // 6a. Processing reject + supersede + trash restore + purge on a dedicated CNC order
    const tmpCnc = await pc(cookies['elec-member'], '/requests', {
      method: 'POST',
      status: 201,
      body: {
        requestKind: 'cnc',
        teamId: elecTeamId,
        title: '加工中退回与回收站测试 CNC 单',
        submitImmediately: true,
        items: [{ kind: 'standard', category: 'CNC', name: '试验夹具', quantity: 1, unit: '件' }],
      },
    });
    const tmpId = tmpCnc.request.id;
    await pc(cookies['elec-lead'], `/requests/${tmpId}/actions`, { method: 'POST', body: { action: 'approve' } });
    await pc(cookies['cnc-mgr'], `/requests/${tmpId}/actions`, { method: 'POST', body: { action: 'cncApprove' } });

    // Workbench machining filter finds it while ordered
    const wbMach = await pc(cookies['cnc-mgr'], '/workbench?requestKind=cnc&state=machining');
    assert.equal(wbMach.requests.some(r => r.id === tmpId), true);

    // Processing reject requires note
    await pc(cookies['cnc-mgr'], `/requests/${tmpId}/actions`, { method: 'POST', body: { action: 'cncProcessingReject', note: '' }, status: 400 });
    const procRej = await pc(cookies['cnc-mgr'], `/requests/${tmpId}/actions`, {
      method: 'POST',
      body: { action: 'cncProcessingReject', note: '上机装夹干涉，请修改底座厚度' },
    });
    assert.equal(procRej.request.state, 'rejected');

    // Supersede old CNC order with a new CNC order -> old moves to recycle bin
    const sup = await pc(cookies['elec-member'], '/requests', {
      method: 'POST',
      status: 201,
      body: {
        requestKind: 'cnc',
        teamId: elecTeamId,
        title: '顶掉新版 CNC 单',
        supersedesRequestId: tmpId,
        items: [{ kind: 'standard', category: 'CNC', name: '试验夹具 v2', quantity: 1, unit: '件' }],
      },
    });
    const supId = sup.request.id;
    const trashList = await pc(cookies['elec-member'], '/trash');
    assert.equal(trashList.requests.some(r => r.id === tmpId && r.trashType === 'superseded'), true);

    // Restore old trashed CNC order -> restores cleanly as draft; then trash & purge both temporary orders
    const restored = await pc(cookies['elec-member'], `/requests/${tmpId}/restore`, { method: 'POST', body: {} });
    assert.equal(restored.restoredAsDraft, true);
    await pc(cookies['elec-member'], `/requests/${tmpId}/trash`, { method: 'POST', body: { reason: '清理' } });
    await pc(cookies['elec-member'], `/trash/${tmpId}`, { method: 'DELETE' });
    await pc(cookies['elec-member'], `/requests/${supId}/trash`, { method: 'POST', body: { reason: '清理' } });
    await pc(cookies['elec-member'], `/trash/${supId}`, { method: 'DELETE' });

    // 6b. Workbench filters: requestKind=procurement vs requestKind=cnc & category=原料
    const wbRaw = await pc(cookies.admin, '/workbench?requestKind=procurement&category=' + encodeURIComponent('原料'));
    assert.equal(wbRaw.items.length, 2);
    const wbCnc = await pc(cookies.admin, '/workbench?requestKind=cnc');
    assert.equal(wbCnc.requests.some(r => r.id === cncReqId && r.state === 'stocked'), true);
    assert.equal(wbCnc.requests.some(r => r.id === cncReturnedRevId), true);

    // 6c. Reports JSON + Excel (.xlsx) real parse + Word (.docx) + Delivery ZIP export (with STEP + DWG)
    const reports = await pc(cookies.admin, '/reports');
    assert.equal(reports.requests.some(r => r.id === rawReqId), true);
    assert.equal(reports.requests.some(r => r.id === cncReqId), true);

    const xlsxRes = await rawCall(server, '/api/procurement/reports/export?format=xlsx', { cookie: cookies.admin });
    assert.equal(xlsxRes.status, 200);
    const sheets = await readXlsxFile(xlsxRes.buf);
    const rows = sheets[0]?.data || [];
    const flatText = rows.map(r => r.join(' | ')).join('\n');
    assert.ok(flatText.includes('铝合金 6061 板材 320×200×10mm'), 'Excel export missing raw plate item');
    assert.ok(flatText.includes('7075 实心圆棒'), 'Excel export missing raw rod item');
    assert.ok(flatText.includes('底盘电机安装座'), 'Excel export missing CNC item');
    assert.ok(flatText.includes('RAW-A1') && flatText.includes('CNC-B2'), 'Excel export missing stock locations');

    const docxRes = await rawCall(server, '/api/procurement/reports/export?format=docx', { cookie: cookies.admin });
    assert.equal(docxRes.status, 200);
    assert.equal(docxRes.buf.subarray(0, 2).toString('ascii'), 'PK', 'DOCX must be valid PKZIP archive');

    const zipRes = await rawCall(server, '/api/procurement/export', {
      method: 'POST',
      cookie: cookies.admin,
      body: { itemIds: [cncItemStepId] },
    });
    assert.equal(zipRes.status, 200);
    const zipEntries = Object.keys(unzipSync(new Uint8Array(zipRes.buf)));
    assert.equal(zipEntries.some(name => name.endsWith('.step')), true, 'Delivery ZIP missing STEP file');
    assert.equal(zipEntries.some(name => name.endsWith('.dwg')), true, 'Delivery ZIP missing DWG file');
    assert.equal(zipEntries.some(name => name.endsWith('.csv')), true, 'Delivery ZIP missing BOM CSV');
  });
});
