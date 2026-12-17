import { receivePhoto } from './warehouse-photo-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { registerHooks } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const { workflowBanner } = await import('../procurement/disciplines.js');
const {
  ORDER_FLOW_STAGES,
  describeItemProgress,
  renderBatchProgressCell,
  renderItemProgressCell,
  renderRequestTrackerBanner
} = await import('../procurement/progress.js');
const { parseSmsClientPreview, renderChiefCainiaoPanel, renderCainiaoMcpPage, renderRequestLogisticsPanel } = await import('../procurement/logistics.js');
const { renderProgressOverviewPage } = await import('../procurement/flow-board.js');

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = id => `<svg data-icon="${id}"></svg>`;
const time = v => String(v || '');

async function startFixture(dataDir, extraEnv = {}) {
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      WORKSPACE_NAME: 'polar-lab',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      ...extraEnv,
    },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([
    once(child, 'message').then(([url]) => url),
    exited.then(([code]) => { throw new Error(`Fixture exited (${code}): ${stderr}`); }),
  ]);

  async function req(path, { method = 'GET', who, data } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(who ? { Cookie: who.cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const isJson = res.headers.get('content-type')?.includes('application/json');
    return {
      status: res.status,
      value: isJson ? await res.json() : await res.text(),
      cookie: res.headers.get('set-cookie')?.split(';')[0],
    };
  }

  return {
    origin,
    req,
    pc: (path, opts) => req('/api/procurement' + path, opts),
    stop: async () => {
      if (child.connected) child.send('stop');
      await exited;
    },
  };
}

function ok(res, expected = 200) {
  assert.equal(res.status, expected, typeof res.value === 'string' ? res.value : JSON.stringify(res.value));
  return res.value;
}

test('Cainiao auto full-sync on login, automatic matching without manual review, unmatched hiding, and strict role/team visibility', { timeout: 90_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gitpolar-cainiao-'));
  let server = await startFixture(dataDir, {
    PACKAGE_ASSISTANT_SKIP_BROWSER_CAPTURE: 'true',
    CAINIAO_QR_TEST_MOCK: '1',
    CAINIAO_QR_TEST_AUTO_SYNC: '1',
  });
  t.after(async () => {
    if (server) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const password = 'cainiao-mcp-test-pass';
  const setup = await server.req('/api/setup', { method: 'POST', data: { username: 'admin', name: '超管', password } });
  const admin = { ...ok(setup, 201).user, cookie: setup.cookie };

  async function makeUser(username, name, teamId, role) {
    const u = ok(await server.req('/api/users', { method: 'POST', who: admin, data: { username, name, role: 'reader', password } }), 201).user;
    const login = await server.req('/api/login', { method: 'POST', data: { username, password } });
    ok(login);
    const user = { ...u, cookie: login.cookie };
    if (teamId && role) {
      ok(await server.pc('/assignments', { method: 'PUT', who: admin, data: { userId: user.id, teamId, role } }));
    }
    return user;
  }

  ok(await server.pc('/teams', { method: 'POST', who: admin, data: { id: 'hardware', name: '硬件组' } }), 201);
  const applicant = await makeUser('mech_user', '机械队员甲', 'mechanical', 'member');
  const sameTeamPeer = await makeUser('mech_peer', '机械队员乙', 'mechanical', 'member');
  const lead = await makeUser('mech_lead', '机械组长', 'mechanical', 'lead');
  const hwLead = await makeUser('hw_lead', '硬件组长', 'hardware', 'lead');
  const hwApplicant = await makeUser('hw_user', '硬件队员', 'hardware', 'member');
  const keeper = await makeUser('wh_keeper', '纯库管', 'hardware', 'storekeeper');
  const chief = await makeUser('chief_user', '采购总负责人', null, null);
  const cainiaoMgr = await makeUser('cainiao_user', '菜鸟驿站负责人', null, null);
  ok(await server.pc('/chief', { method: 'PUT', who: admin, data: { userId: chief.id } }));
  ok(await server.pc('/cainiao-manager', { method: 'PUT', who: admin, data: { userId: cainiaoMgr.id } }));

  await t.test('procurement chief and Cainiao station manager are completely independent roles with strict bidirectional 403 isolation', async () => {
    const chiefMeta = ok(await server.pc('/meta', { who: chief }));
    assert.equal(chiefMeta.procurementChief, true);
    assert.equal(chiefMeta.cainiaoManager, false);
    assert.equal(chiefMeta.canViewReports, true);

    const cainiaoMeta = ok(await server.pc('/meta', { who: cainiaoMgr }));
    assert.equal(cainiaoMeta.procurementChief, false);
    assert.equal(cainiaoMeta.cainiaoManager, true);
    assert.equal(cainiaoMeta.canViewReports, false);

    // Procurement chief (not appointed as Cainiao manager) is blocked (403) from all Cainiao account login/sync/ingest/SMS operations
    assert.equal((await server.pc('/mcp/qr-session', { method: 'POST', who: chief, data: { provider: 'cainiao' } })).status, 403);
    assert.equal((await server.pc('/mcp/qr-session', { who: chief })).status, 403);
    assert.equal((await server.pc('/mcp/login', { method: 'POST', who: chief, data: { provider: 'cainiao' } })).status, 403);
    assert.equal((await server.pc('/mcp/sync', { method: 'POST', who: chief, data: {} })).status, 403);
    assert.equal((await server.pc('/mcp/ingest', { method: 'POST', who: chief, data: { packages: [] } })).status, 403);
    assert.equal((await server.pc('/mcp/parse-sms', { method: 'POST', who: chief, data: { text: '【菜鸟驿站】取件码 1-2-3333' } })).status, 403);
    // Chief can still read /mcp/status in read-only mode (canLogin: false, canOperate: false)
    const chiefMcpStatus = ok(await server.pc('/mcp/status', { who: chief }));
    assert.equal(chiefMcpStatus.canLogin, false);
    assert.equal(chiefMcpStatus.canOperate, false);

    // Cainiao manager CAN parse SMS and read /mcp/status with canLogin: true, but is blocked (403) from /reports and /quote-bridge
    const cainiaoMcpStatus = ok(await server.pc('/mcp/status', { who: cainiaoMgr }));
    assert.equal(cainiaoMcpStatus.canLogin, true);
    assert.equal(cainiaoMcpStatus.canOperate, true);
    assert.equal((await server.pc('/mcp/parse-sms', { method: 'POST', who: cainiaoMgr, data: { text: '【菜鸟驿站】取件码 1-2-3333' } })).status, 200);
    assert.equal((await server.pc('/reports', { who: cainiaoMgr })).status, 403);
    assert.equal((await server.pc('/quote-bridge', { who: cainiaoMgr })).status, 403);

    // Admin user list marks procurementChief and cainiaoManager independently
    const adminUsers = ok(await server.req('/api/admin/users', { who: admin })).users;
    const chiefRow = adminUsers.find(u => u.id === chief.id);
    const cainiaoRow = adminUsers.find(u => u.id === cainiaoMgr.id);
    assert.equal(Boolean(chiefRow.procurementChief), true);
    assert.equal(Boolean(chiefRow.cainiaoManager), false);
    assert.equal(Boolean(cainiaoRow.procurementChief), false);
    assert.equal(Boolean(cainiaoRow.cainiaoManager), true);
  });

  await t.test('static /procurement/logistics.js asset is served with 200 OK and double-slash //procurement/ redirects cleanly', async () => {
    const jsRes = await server.req('/procurement/logistics.js');
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.value, /renderRequestLogisticsPanel/);
    // Manual one-by-one binding drawer is removed so procurement does not need to inspect packages one by one
    assert.doesNotMatch(jsRes.value, /mcp-pick-open/);

    const port = Number(new URL(server.origin).port);
    const redirectRes = await new Promise((resolve, reject) => {
      const r = httpRequest({ hostname: '127.0.0.1', port, path: '//procurement/', method: 'GET' }, res => {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location });
      });
      r.on('error', reject);
      r.end();
    });
    assert.equal(redirectRes.status, 308);
    assert.equal(redirectRes.location, '/procurement/');
  });

  let reqId, itemA, itemB, itemC, hwReqId;

  await t.test('multi-parcel 5-stage transitions & strict warehouse express isolation (same-team peer, outsider, and pure storekeeper cannot see express info)', async () => {
    const created = ok(await server.pc('/requests', {
      method: 'POST',
      who: applicant,
      data: {
        teamId: 'mechanical',
        title: '步兵电控与紧固件采购',
        items: [
          { kind: 'standard', name: '达妙 DM-J4310 电机', spec: '24V CAN', quantity: 2, unit: '台', unitPriceCents: 38000 },
          { kind: 'standard', name: '特软硅胶线 16AWG', spec: '红黑各5米', quantity: 2, unit: '卷', unitPriceCents: 1800 },
          { kind: 'standard', name: '内六角螺钉包', spec: 'M3×10', quantity: 50, unit: '颗', unitPriceCents: 10 },
        ],
      },
    }), 201).request;
    reqId = created.id;
    [itemA, itemB, itemC] = created.items;

    assert.equal(created.logistics.active, false);
    ok(await server.pc(`/requests/${reqId}/actions`, { method: 'POST', who: applicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${reqId}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));

    // Cainiao manager cannot perform procurement 2nd-level approval (403)
    assert.equal((await server.pc(`/requests/${reqId}/actions`, {
      method: 'POST',
      who: cainiaoMgr,
      data: { action: 'chiefApprove', orderReference: 'TB-ILLEGAL' },
    })).status, 403);
    assert.equal((await server.pc(`/requests/${reqId}/actions`, {
      method: 'POST',
      who: cainiaoMgr,
      data: { action: 'chiefReject', note: '无权二审退回' },
    })).status, 403);

    // Chief approves -> enters ordered stage (已下单)
    const afterChief = ok(await server.pc(`/requests/${reqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', orderReference: 'TB-900001' },
    })).request;
    assert.equal(afterChief.state, 'ordered');
    assert.equal(afterChief.parcels.length, 1);

    const p1Id = afterChief.parcels[0].id;
    for (const [stage, expectedLabel] of [
      ['pending_shipment', '待发货'],
      ['shipped', '已发货'],
      ['in_transit', '运输中'],
    ]) {
      const updated = ok(await server.pc(`/requests/${reqId}/parcels/${p1Id}`, {
        method: 'PATCH',
        who: chief,
        data: { stage, carrier: '顺丰速运', trackingNumber: 'SF1000000001', itemIds: [itemA.id] },
      })).request;
      assert.equal(updated.itemLogistics[itemA.id].stage, stage);
      assert.equal(updated.itemLogistics[itemA.id].stageLabel, expectedLabel);
    }

    // Applicant adds SMS parcel for itemB
    const withSmsParcel = ok(await server.pc(`/requests/${reqId}/parcels`, {
      method: 'POST',
      who: applicant,
      data: {
        smsText: '【菜鸟驿站】您的圆通速递包裹(YT888877776666)已到深圳北理莫斯科大学菜鸟驿站，请凭3-2-1048前往取件。',
        itemIds: [itemB.id],
      },
    }), 201).request;
    assert.equal(withSmsParcel.parcels.length, 2);
    assert.equal(withSmsParcel.itemLogistics[itemB.id].pickups[0].pickupCode, '3-2-1048');

    // Also create a Hardware Team procurement request with a Taobao purchase link (NO orderReference or trackingNumber typed by chief!)
    const hwCreated = ok(await server.pc('/requests', {
      method: 'POST',
      who: hwApplicant,
      data: {
        teamId: 'hardware',
        title: '视觉相机与镜头采购',
        items: [
          {
            kind: 'standard',
            name: '海康机器视觉工业相机',
            spec: 'MV-CA016-10UC',
            url: 'https://item.taobao.com/item.htm?id=741852963001',
            quantity: 1,
            unit: '台',
            unitPriceCents: 65000,
          },
        ],
      },
    }), 201).request;
    hwReqId = hwCreated.id;
    ok(await server.pc(`/requests/${hwReqId}/actions`, { method: 'POST', who: hwApplicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${hwReqId}/actions`, { method: 'POST', who: hwLead, data: { action: 'approve' } }));
    // Chief approves WITHOUT entering orderReference or trackingNumber!
    ok(await server.pc(`/requests/${hwReqId}/actions`, { method: 'POST', who: chief, data: { action: 'chiefApprove' } }));

    // Warehouse pending express visibility:
    // 1) Applicant, Mechanical Lead, Chief, Cainiao Manager, and Admin CAN see itemB's express info & pickup code!
    for (const authorized of [applicant, lead, chief, cainiaoMgr, admin]) {
      const wh = ok(await server.req('/api/warehouse', { who: authorized }));
      const row = wh.pending.find(r => r.id === itemB.id);
      assert.equal(row.logistics?.stage, 'arrived');
      assert.equal(row.logistics?.pickups[0]?.pickupCode, '3-2-1048');
    }
    // 2) Same-team non-initiator (sameTeamPeer), other-team users (hwApplicant, hwLead), and pure storekeeper (keeper) CANNOT see express info!
    for (const unauthorized of [sameTeamPeer, hwApplicant, hwLead, keeper]) {
      const wh = ok(await server.req('/api/warehouse', { who: unauthorized }));
      const row = wh.pending.find(r => r.id === itemB.id);
      assert.equal(row.logistics, null);
    }
    // Pure storekeeper also sees stripped logistics, redacted order/tracking refs, and no parcel events on /requests/:id, plus empty /progress-overview
    const keeperDetail = ok(await server.pc(`/requests/${reqId}`, { who: keeper })).request;
    assert.deepEqual(keeperDetail.parcels, []);
    assert.equal(keeperDetail.orderReference, '');
    assert.equal(keeperDetail.trackingNumber, '');
    assert.ok(!keeperDetail.events.some(e => e.action.startsWith('parcel_')));
    assert.equal(keeperDetail.logistics.active, false);
    assert.equal(ok(await server.pc('/progress-overview', { who: keeper })).requests.length, 0);
  });

  await t.test('Cainiao manager QR login automatically syncs ALL packages in background, auto-matches by waybill/link without manual binding, hides unmatched Cainiao items, and scopes visibility by role', async () => {
    // Seed Cainiao manager's Cainiao MCP store with 4 packages:
    // 1) SF1000000001 -> matches Mechanical reqId by waybill (arrived, pickupCode A5-208)
    // 2) JDVA99001122 -> matches Hardware hwReqId automatically via Taobao item URL id=741852963001 (even though chief typed NO order/tracking number!)
    // 3) taobao-private-999 ("个人零食大礼包") -> NO corresponding procurement request on website -> MUST be hidden after sync!
    // 4) cainiao-uninitiated-777 (orderId "TB-LATER-777", tracking "YT777000111", "未来补提碳板包裹") -> NOT initiated on website yet -> hidden now, auto-shown later when initiated!
    const cainiaoMcpDataDir = join(dataDir, 'cainiao-mcp', `user-${cainiaoMgr.id}`, 'data');
    await mkdir(cainiaoMcpDataDir, { recursive: true });
    await writeFile(join(cainiaoMcpDataDir, 'packages.json'), JSON.stringify({
      packages: [
        {
          id: 'cainiao-SF1000000001',
          source: 'cainiao',
          title: '达妙 DM-J4310 电机包裹',
          status: 'delivered',
          stage: 'arrived',
          pickupCode: 'A5-208',
          pickupStation: '北区菜鸟驿站',
          carrier: '顺丰速运',
          trackingNumber: 'SF1000000001',
          lastEvent: '已到达北区菜鸟驿站，取件码 A5-208',
          lastUpdatedAt: new Date().toISOString(),
          events: [
            { time: '2026-12-02 15:20', description: '已到达北区菜鸟驿站，取件码 A5-208' },
            { time: '2026-12-02 09:10', description: '顺丰速运派件中' },
          ],
        },
        {
          id: 'cainiao-JDVA99001122',
          source: 'cainiao',
          orderId: 'TB-AUTO-CAM-01',
          title: '海康机器视觉工业相机 MV-CA016',
          platformItemIds: ['tb:741852963001'],
          status: 'in_transit',
          stage: 'in_transit',
          carrier: '京东快递',
          trackingNumber: 'JDVA99001122',
          lastEvent: '快件已到达【深圳转运中心】',
          lastUpdatedAt: new Date().toISOString(),
          events: [{ time: '2026-12-02 14:00', description: '快件已到达【深圳转运中心】' }],
        },
        {
          id: 'taobao-private-999',
          source: 'taobao',
          title: '个人零食大礼包',
          status: 'delivered',
          stage: 'arrived',
          pickupCode: 'PRIV-999',
          pickupStation: '私人小区驿站',
          trackingNumber: 'ZT999888777',
          lastEvent: '已到私人小区驿站',
          lastUpdatedAt: new Date().toISOString(),
          events: [],
        },
        {
          id: 'cainiao-uninitiated-777',
          source: 'cainiao',
          orderId: 'TB-LATER-777',
          title: '未来补提碳板包裹',
          status: 'delivered',
          stage: 'arrived',
          pickupCode: '9-8-7777',
          pickupStation: '东区菜鸟驿站',
          carrier: '中通快递',
          trackingNumber: 'YT777000111',
          lastEvent: '已到东区菜鸟驿站，凭 9-8-7777 取件',
          lastUpdatedAt: new Date().toISOString(),
          events: [],
        },
      ],
    }, null, 2), 'utf8');

    // Cainiao manager starts QR login and polls once -> server authenticates AND automatically syncs all 4 packages in background without calling POST /mcp/sync!
    const startedQr = ok(await server.pc('/mcp/qr-session', {
      method: 'POST',
      who: cainiaoMgr,
      data: { provider: 'cainiao' },
    }));
    assert.equal(startedQr.active, true);
    const polledQr = ok(await server.pc('/mcp/qr-session', { who: cainiaoMgr }));
    assert.equal(polledQr.status, 'authenticated');
    assert.equal(polledQr.autoSyncTriggered, true);

    // Wait briefly for the background stdio MCP sync triggered by login to commit
    let statusAfterLogin = null;
    for (let attempt = 0; attempt < 80; attempt++) {
      statusAfterLogin = ok(await server.pc('/mcp/status', { who: cainiaoMgr }));
      if (statusAfterLogin.lastSyncedAt && !statusAfterLogin.syncInProgress) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(statusAfterLogin?.lastSyncedAt, 'login should have automatically synced all packages without manual click');
    // Out of 4 Cainiao packages: 2 matched website requests (visible), 2 had NO website request (hidden!)
    assert.equal(statusAfterLogin.packageCount, 2);
    assert.equal(statusAfterLogin.hiddenCount, 2);

    // Admin and non-Cainiao Chief can also view /mcp/status (while canLogin=false for both)
    for (const readerWho of [admin, chief]) {
      const readStatus = ok(await server.pc('/mcp/status', { who: readerWho }));
      assert.equal(readStatus.packageCount, 2);
      assert.equal(readStatus.hiddenCount, 2);
      assert.equal(readStatus.hasSavedSession, true);
      assert.equal(readStatus.canLogin, false);
    }

    // Verify zero-input automatic matching on Hardware request (matched via Taobao item URL id=741852963001!)
    const hwRefreshed = ok(await server.pc(`/requests/${hwReqId}`, { who: hwApplicant })).request;
    assert.equal(hwRefreshed.parcels.length, 1);
    assert.equal(hwRefreshed.parcels[0].trackingNumber, 'JDVA99001122');
    assert.equal(hwRefreshed.logistics.stage, 'in_transit');

    // Verify Role Visibility Matrix across /mcp/packages AND /progress-overview:
    // 1) Mechanical applicant: sees ONLY own Mechanical request's 2 parcels (SF1000000001 + YT888877776666)
    const appPkgs = ok(await server.pc('/mcp/packages', { who: applicant })).packages;
    assert.deepEqual(appPkgs.map(p => p.trackingNumber).sort(), ['SF1000000001', 'YT888877776666']);
    const appOverview = ok(await server.pc('/progress-overview', { who: applicant }));
    assert.deepEqual(appOverview.requests.map(r => r.id), [reqId]);

    // 2) Same-team non-initiator (sameTeamPeer): sees 0 packages and 0 requests!
    assert.deepEqual(ok(await server.pc('/mcp/packages', { who: sameTeamPeer })).packages, []);
    assert.deepEqual(ok(await server.pc('/progress-overview', { who: sameTeamPeer })).requests, []);

    // 3) Mechanical Lead: sees Mechanical Team's 2 parcels, does NOT see Hardware Team's JDVA99001122 or hidden packages!
    const mechLeadPkgs = ok(await server.pc('/mcp/packages', { who: lead })).packages;
    assert.deepEqual(mechLeadPkgs.map(p => p.trackingNumber).sort(), ['SF1000000001', 'YT888877776666']);
    assert.deepEqual(ok(await server.pc('/progress-overview', { who: lead })).requests.map(r => r.id), [reqId]);

    // 4) Hardware Applicant & Hardware Lead: see ONLY Hardware Team's JDVA99001122!
    for (const hwWho of [hwApplicant, hwLead]) {
      const pList = ok(await server.pc('/mcp/packages', { who: hwWho })).packages;
      assert.deepEqual(pList.map(p => p.trackingNumber), ['JDVA99001122']);
      assert.deepEqual(ok(await server.pc('/progress-overview', { who: hwWho })).requests.map(r => r.id), [hwReqId]);
    }

    // 5) Admin, Procurement Chief, & Cainiao Manager: see ALL 3 matched parcels across Mechanical + Hardware, and ZERO unmatched hidden packages!
    for (const globalWho of [admin, chief, cainiaoMgr]) {
      const allPkgs = ok(await server.pc('/mcp/packages', { who: globalWho })).packages;
      assert.deepEqual(allPkgs.map(p => p.trackingNumber).sort(), ['JDVA99001122', 'SF1000000001', 'YT888877776666']);
      assert.ok(!allPkgs.some(p => p.title.includes('零食') || p.pickupCode === 'PRIV-999' || p.pickupCode === '9-8-7777'));
      const globalOv = ok(await server.pc('/progress-overview', { who: globalWho }));
      assert.equal(globalOv.requests.length, 2);
    }

    // Verify UI components render complete express info + trace events without manual binding clutter
    const refreshed = ok(await server.pc(`/requests/${reqId}`, { who: applicant })).request;
    const meta = ok(await server.pc('/meta', { who: applicant }));
    const panelHtml = renderRequestLogisticsPanel(refreshed, meta, { esc, icon, time });
    assert.ok(panelHtml.includes('A5-208') && panelHtml.includes('3-2-1048'));
    assert.ok(panelHtml.includes('查看完整快递轨迹'));
    assert.ok(!panelHtml.includes('从菜鸟包裹关联'));

    const cainiaoHtml = renderCainiaoMcpPage({
      status: statusAfterLogin,
      packages: ok(await server.pc('/mcp/packages', { who: cainiaoMgr })).packages,
      meta: ok(await server.pc('/meta', { who: cainiaoMgr })),
      esc,
      icon,
      time,
    });
    assert.ok(cainiaoHtml.includes('JDVA99001122') && cainiaoHtml.includes('SF1000000001'));
    assert.ok(cainiaoHtml.includes('扫码登录菜鸟 / 淘宝'));
    assert.ok(!cainiaoHtml.includes('个人零食大礼包'));
    assert.ok(!cainiaoHtml.includes('选择采购单…'));

    // Chief's Cainiao page shows matched packages WITHOUT QR login buttons!
    const chiefCainiaoHtml = renderCainiaoMcpPage({
      status: ok(await server.pc('/mcp/status', { who: chief })),
      packages: ok(await server.pc('/mcp/packages', { who: chief })).packages,
      meta: ok(await server.pc('/meta', { who: chief })),
      esc,
      icon,
      time,
    });
    assert.ok(chiefCainiaoHtml.includes('JDVA99001122'));
    assert.ok(!chiefCainiaoHtml.includes('扫码登录菜鸟 / 淘宝'));

    // Stocking in Mechanical items retires pickup prompts
    for (const it of [itemA, itemB, itemC]) {
      assert.equal((await receivePhoto(server, applicant.cookie, it.id, 'C架-01')).status, 201);
    }
    const stockedReq = ok(await server.pc(`/requests/${reqId}`, { who: applicant })).request;
    assert.equal(stockedReq.state, 'stocked');
    assert.deepEqual(stockedReq.logistics.pickupList, []);
  });

  await t.test('previously hidden Cainiao package automatically un-hides when matching website procurement is later initiated, while unverified member waybill cannot probe private package', async () => {
    // Initiate a request on the website matching order TB-LATER-777 (which was already synced & hidden earlier!)
    const laterReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: sameTeamPeer,
      data: {
        teamId: 'mechanical',
        title: '底盘碳板补提采购',
        items: [
          { kind: 'standard', name: '底盘异形碳纤维板', spec: '3mm', quantity: 2, unit: '块', unitPriceCents: 15000 },
        ],
      },
    }), 201).request;

    // While still in draft, TB-LATER-777 remains hidden!
    assert.equal(ok(await server.pc('/mcp/status', { who: chief })).hiddenCount, 2);

    ok(await server.pc(`/requests/${laterReq.id}/actions`, { method: 'POST', who: sameTeamPeer, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${laterReq.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    const afterOrder = ok(await server.pc(`/requests/${laterReq.id}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', orderReference: 'TB-LATER-777' },
    })).request;

    // Immediately (without re-syncing Cainiao!), cainiao-uninitiated-777 un-hides and attaches to laterReq with pickupCode 9-8-7777!
    assert.equal(afterOrder.parcels.length, 1);
    assert.equal(afterOrder.parcels[0].trackingNumber, 'YT777000111');
    assert.equal(afterOrder.parcels[0].pickupCode, '9-8-7777');
    assert.equal(ok(await server.pc('/mcp/status', { who: chief })).hiddenCount, 1); // Only '个人零食大礼包' remains hidden!

    // sameTeamPeer now sees ONLY their own laterReq express info, while applicant still only sees applicant's reqId!
    assert.deepEqual(ok(await server.pc('/mcp/packages', { who: sameTeamPeer })).packages.map(p => p.pickupCode), ['9-8-7777']);
    assert.ok(!ok(await server.pc('/mcp/packages', { who: applicant })).packages.some(p => p.pickupCode === '9-8-7777'));
    // Mechanical lead sees BOTH applicant's and sameTeamPeer's requests in Mechanical Team!
    assert.equal(ok(await server.pc('/progress-overview', { who: lead })).requests.length, 2);

    // Member typing chief's private waybill ZT999888777 (either via POST or PATCH on an existing trusted parcel) cannot hijack chief's hidden personal package '个人零食大礼包'
    const afterMemberProbe = ok(await server.pc(`/requests/${laterReq.id}/parcels`, {
      method: 'POST',
      who: sameTeamPeer,
      data: { trackingNumber: 'ZT999888777', stage: 'shipped' },
    }), 201).request;
    const probed = afterMemberProbe.parcels.find(p => p.trackingNumber === 'ZT999888777');
    assert.equal(probed.pickupCode, '');
    assert.equal(probed.title, '');
    assert.equal(ok(await server.pc('/mcp/status', { who: chief })).hiddenCount, 1);
    ok(await server.pc(`/requests/${laterReq.id}/parcels/${probed.id}`, { method: 'DELETE', who: sameTeamPeer }));

    // Member also cannot overwrite an already Cainiao-bound parcel's trackingNumber to probe ZT999888777 (403)
    const trustedParcelId = afterOrder.parcels[0].id;
    assert.equal((await server.pc(`/requests/${laterReq.id}/parcels/${trustedParcelId}`, {
      method: 'PATCH',
      who: sameTeamPeer,
      data: { trackingNumber: 'ZT999888777' },
    })).status, 403);
    assert.equal(ok(await server.pc('/mcp/status', { who: chief })).hiddenCount, 1);
  });

  await t.test('split shipments, placeholder upgrade, and multiple independent Cainiao managers + procurement chiefs', async () => {
    const chief2 = await makeUser('chief_two', '第二采购负责人', null, null);
    const cainiaoMgr2 = await makeUser('cainiao_two', '第二菜鸟负责人', null, null);
    const cainiaoMgrTemp = await makeUser('cainiao_temp', '替补菜鸟负责人', null, null);
    ok(await server.pc('/chiefs', { method: 'POST', who: admin, data: { userId: chief2.id } }), 201);
    ok(await server.pc('/cainiao-managers', { method: 'POST', who: admin, data: { userId: cainiaoMgrTemp.id } }), 201);
    // Change cainiaoMgrTemp -> cainiaoMgr2 via PATCH /cainiao-managers
    const changedRes = ok(await server.pc('/cainiao-managers', {
      method: 'PATCH',
      who: admin,
      data: { previousUserId: cainiaoMgrTemp.id, userId: cainiaoMgr2.id },
    }));
    assert.deepEqual(changedRes.cainiaoManagers.map(m => m.userId).sort((a, b) => a - b), [cainiaoMgr.id, cainiaoMgr2.id].sort((a, b) => a - b));
    assert.equal((await server.pc('/mcp/ingest', { method: 'POST', who: cainiaoMgrTemp, data: { packages: [] } })).status, 403);

    // Chief 2 and Cainiao Manager 2 immediately see ALL matched procurement packages across all teams, and 0 hidden personal packages!
    for (const viewer of [chief2, cainiaoMgr2]) {
      const vPkgs = ok(await server.pc('/mcp/packages', { who: viewer })).packages;
      assert.equal(vPkgs.length, 4);
      assert.ok(!vPkgs.some(p => p.title.includes('零食')));
    }

    // Chief 1 approves a split-shipment order TB-SPLIT-888, while Cainiao Manager 2 ingests the Cainiao packages -> cross-role match works seamlessly!
    const splitReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: applicant,
      data: {
        teamId: 'mechanical',
        title: '同单拆包跨菜鸟负责人测试',
        items: [
          { kind: 'standard', name: '碳纤维圆管', spec: '20×18×500mm', quantity: 4, unit: '根', unitPriceCents: 2500 },
          { kind: 'standard', name: '铝合金夹紧座', spec: 'D20', quantity: 8, unit: '件', unitPriceCents: 1200 },
        ],
      },
    }), 201).request;
    ok(await server.pc(`/requests/${splitReq.id}/actions`, { method: 'POST', who: applicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${splitReq.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    ok(await server.pc(`/requests/${splitReq.id}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', orderReference: 'TB-SPLIT-888' },
    }));

    // Cainiao Manager 2 ingests split packages A & B + an unrelated orphan package -> A & B match Chief 1's order, orphan stays hidden!
    const ingestRes = ok(await server.pc('/mcp/ingest', {
      method: 'POST',
      who: cainiaoMgr2,
      data: {
        packages: [
          {
            id: 'split-pkg-A',
            source: 'cainiao',
            orderId: 'TB-SPLIT-888',
            trackingNumber: 'YT1111111111',
            carrier: '圆通速递',
            title: '碳纤维圆管分包A',
            stage: 'arrived',
            pickupCode: '2-1-8011',
            pickupStation: '南区菜鸟驿站',
          },
          {
            id: 'split-pkg-B',
            source: 'taobao',
            orderId: 'TB-SPLIT-888',
            trackingNumber: 'YT2222222222',
            carrier: '圆通速递',
            title: '铝合金夹紧座分包B',
            stage: 'shipped',
            lastEvent: '卖家已发货',
          },
          {
            id: 'chief2-unrelated-pkg',
            source: 'cainiao',
            trackingNumber: 'SF000999888',
            title: '私人生活用品',
            stage: 'in_transit',
          },
        ],
      },
    }));
    assert.equal(ingestRes.visibleCount, 2);
    assert.equal(ingestRes.hiddenCount, 1);

    const afterSplit = ok(await server.pc(`/requests/${splitReq.id}`, { who: applicant })).request;
    assert.equal(afterSplit.parcels.length, 2);
    assert.equal(afterSplit.logistics.partial, true);

    // Stage counts on /progress-overview reflect both shipped and arrived for multi-parcel split order
    const ov = ok(await server.pc('/progress-overview', { who: applicant }));
    assert.ok(ov.stageCounts.shipped >= 1);
    assert.ok(ov.stageCounts.arrived >= 1);
    assert.equal(ok(await server.pc('/progress-overview?stage=shipped', { who: applicant })).requests.length, 1);

    // Removing cainiaoMgr2 via DELETE /cainiao-managers revokes Cainiao sync permissions while already-matched parcels stay visible
    const removedRes = ok(await server.pc('/cainiao-managers', { method: 'DELETE', who: admin, data: { userId: cainiaoMgr2.id } }));
    assert.equal(removedRes.removed, true);
    assert.equal((await server.pc('/mcp/ingest', { method: 'POST', who: cainiaoMgr2, data: { packages: [] } })).status, 403);

    const cainiaoPanelHtml = renderChiefCainiaoPanel({
      status: ok(await server.pc('/mcp/status', { who: cainiaoMgr })),
      qrSession: null,
      managerName: '菜鸟驿站负责人',
      esc,
      icon,
      time,
    });
    assert.ok(cainiaoPanelHtml.includes('菜鸟驿站登录与订单同步'));
    assert.ok(!cainiaoPanelHtml.includes('菜鸟驿站负责人扫码登录后'));
    assert.ok(!cainiaoPanelHtml.includes('选择采购单…'));
  });

  await t.test('client SMS preview avoids Cainiao Station false carrier match and partial pickup-code lock', async () => {
    // Generic 【菜鸟驿站】 prefix without carrier must NOT falsely match '菜鸟速递'
    const generic = parseSmsClientPreview('【菜鸟驿站】您的包裹已到驿站，请凭3-2-1048前往取件。');
    assert.equal(generic.carrier, '');
    assert.equal(generic.pickupCode, '3-2-1048');
    assert.equal(generic.pickupStation, '菜鸟驿站');
    assert.equal(generic.stage, 'arrived');

    // Partial typing before pickup code has >= 3 chars must NOT emit 1-digit pickup code
    const partial = parseSmsClientPreview('【菜鸟驿站】您的圆通速递包裹(YT202612028899)已到深圳北理莫斯科大学生活区菜鸟驿站，请凭7');
    assert.equal(partial.pickupCode, '');
    assert.equal(partial.carrier, '圆通速递');
    assert.equal(partial.trackingNumber, 'YT202612028899');
    assert.equal(partial.pickupStation, '深圳北理莫斯科大学生活区菜鸟驿站');

    const full = parseSmsClientPreview('【菜鸟驿站】您的圆通速递包裹(YT202612028899)已到深圳北理莫斯科大学生活区菜鸟驿站，请凭7-1-3092前往取件。');
    assert.equal(full.pickupCode, '7-1-3092');
    assert.equal(full.carrier, '圆通速递');
    assert.equal(full.trackingNumber, 'YT202612028899');
    assert.equal(full.pickupStation, '深圳北理莫斯科大学生活区菜鸟驿站');
    assert.equal(full.stage, 'arrived');

    // Actual 菜鸟速递 SMS still matches '菜鸟速递'
    const cnExpress = parseSmsClientPreview('【菜鸟驿站】您的菜鸟速递包裹已到北区菜鸟驿站，取件码 A8-2041');
    assert.equal(cnExpress.carrier, '菜鸟速递');
    assert.equal(cnExpress.pickupCode, 'A8-2041');
  });

  await t.test('unplaced (未下单) stage & returning unplaced procurement to applicant by team lead or procurement chief', async () => {
    const customReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: applicant,
      data: {
        teamId: 'mechanical',
        title: '异形薄壁件加工（测试厂家拒单退回）',
        items: [
          { kind: 'standard', name: '0.3mm 极限薄壁支架', spec: '7075-T6', quantity: 2, unit: '件', unitPriceCents: 26000 },
        ],
      },
    }), 201).request;
    const uReqId = customReq.id;
    const uItemId = customReq.items[0].id;

    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: applicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    // Chief approves with supplier name only (no orderReference / trackingNumber) -> enters unplaced (未下单)
    const unplaced = ok(await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', supplier: '外部机加工厂' },
    })).request;
    assert.equal(unplaced.state, 'ordered');
    assert.equal(unplaced.parcels.length, 0);
    assert.equal(unplaced.logistics.stage, 'unplaced');
    assert.equal(unplaced.logistics.stageLabel, '未下单');
    assert.equal(unplaced.itemLogistics[uItemId].stage, 'unplaced');
    assert.equal(unplaced.itemLogistics[uItemId].stageLabel, '未下单');

    // Progress overview counts and filters 'unplaced'
    const ovUnplaced = ok(await server.pc('/progress-overview?stage=unplaced', { who: lead }));
    assert.ok(ovUnplaced.stageCounts.unplaced >= 1);
    assert.ok(ovUnplaced.requests.some(r => r.id === uReqId));

    // Unauthorized roles (applicant, same-team peer, other-team lead, storekeeper, Cainiao manager) cannot orderReject (403)
    for (const badActor of [applicant, sameTeamPeer, hwLead, keeper, cainiaoMgr]) {
      const res = await server.pc(`/requests/${uReqId}/actions`, {
        method: 'POST',
        who: badActor,
        data: { action: 'orderReject', note: '尝试退回' },
      });
      assert.ok([403, 404].includes(res.status), `expected 403/404, got ${res.status}`);
    }

    // Missing note on orderReject returns 400
    assert.equal((await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: lead,
      data: { action: 'orderReject', note: '   ' },
    })).status, 400);

    // 1) Team Lead returns from unplaced -> rejected!
    const afterLeadReturn = ok(await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: lead,
      data: { action: 'orderReject', note: '厂家反馈 0.3mm 薄壁易变形不给做，请改为 1.5mm 壁厚' },
    })).request;
    assert.equal(afterLeadReturn.state, 'rejected');
    assert.equal(afterLeadReturn.lastEventAction, 'orderReject');
    assert.equal(afterLeadReturn.supplier, '');
    // Disappears from warehouse pending immediately
    const whAfterReturn = ok(await server.req('/api/warehouse', { who: applicant }));
    assert.ok(!whAfterReturn.pending.some(r => r.id === uItemId));
    // Progress UI renders 未下单已退回 / 未下单退回修改
    assert.equal(describeItemProgress(afterLeadReturn.items[0], afterLeadReturn).headline, '未下单已退回');
    assert.match(renderBatchProgressCell(afterLeadReturn, { esc }), /未下单已退回/);
    assert.match(renderRequestTrackerBanner(afterLeadReturn, ok(await server.pc('/meta', { who: applicant })), { esc, icon }), /未下单退回修改/);

    // Applicant edits the returned request and resubmits!
    const edited = ok(await server.pc(`/requests/${uReqId}`, {
      method: 'PATCH',
      who: applicant,
      data: {
        items: [
          { id: uItemId, kind: 'standard', name: '1.5mm 加厚支架', spec: '7075-T6', quantity: 2, unit: '件', unitPriceCents: 22000 },
        ],
      },
    })).request;
    assert.equal(edited.items[0].name, '1.5mm 加厚支架');
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: applicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));

    // Chief approves WITH an orderReference -> enters 'ordered' (已下单, parcels.length === 1)
    const withOrder = ok(await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'chiefApprove', orderReference: 'TB-CANCELED-001' },
    })).request;
    assert.equal(withOrder.logistics.stage, 'ordered');
    assert.equal(withOrder.parcels.length, 1);

    // While a parcel is still attached, orderReject is blocked with 409
    assert.equal((await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'orderReject', note: '厂家砍单' },
    })).status, 409);

    // Removing the canceled parcel restores 'unplaced' (未下单) and allows Chief to orderReject!
    const afterRemoveParcel = ok(await server.pc(`/requests/${uReqId}/parcels/${withOrder.parcels[0].id}`, {
      method: 'DELETE',
      who: chief,
    })).request;
    assert.equal(afterRemoveParcel.logistics.stage, 'unplaced');
    assert.equal(afterRemoveParcel.orderReference, '');

    // 2) Procurement Chief returns from unplaced -> rejected!
    const afterChiefReturn = ok(await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'orderReject', note: '淘宝店铺缺货砍单，退回更换供应商' },
    })).request;
    assert.equal(afterChiefReturn.state, 'rejected');
    assert.equal(afterChiefReturn.lastEventAction, 'orderReject');

    // Re-approve and stock in -> once stocked, orderReject is permanently blocked with 409
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: applicant, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    ok(await server.pc(`/requests/${uReqId}/actions`, { method: 'POST', who: chief, data: { action: 'chiefApprove' } }));
    assert.equal((await receivePhoto(server, applicant.cookie, uItemId, 'A-09')).status, 201);
    assert.equal((await server.pc(`/requests/${uReqId}/actions`, {
      method: 'POST',
      who: chief,
      data: { action: 'orderReject', note: '已入库后不可退回' },
    })).status, 409);
  });
});
