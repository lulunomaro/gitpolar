import { receivePhoto } from './warehouse-photo-fixture.mjs';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});
const { renderBatchProgressCell, renderItemProgressCell, renderRequestTrackerBanner } = await import('../procurement/progress.js');
const { implicitSubmitGuard, renderDisciplineForm } = await import('../procurement/disciplines.js');
const { categories: procurementCategories } = await import('../backend/procurement-categories.mjs');
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zipSync, unzipSync, strToU8 } from 'fflate';

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGM0bfZkgAEmOAudAwAlrQEHYToNGAAAAABJRU5ErkJggg==',
  'base64'
);

async function startFixture({ ssdDir, hddDir }) {
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: ssdDir,
      BULK_DATA_DIR: hddDir,
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', chunk => {
    errors += chunk;
  });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([
    once(child, 'message').then(([value]) => value),
    exited.then(() => {
      throw new Error(errors || 'fixture exited early');
    }),
  ]);
  async function request(path, { method = 'GET', who, data, raw, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(who ? { Cookie: who.cookie } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data ? JSON.stringify(data) : raw,
    });
    return {
      status: response.status,
      headers: response.headers,
      value: response.headers.get('content-type')?.includes('application/json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer()),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  return {
    origin,
    request,
    pc: (path, options) => request('/api/procurement' + path, options),
    stop: async () => {
      if (child.connected) child.send('stop');
      await exited;
    },
  };
}

const ok = (result, status = 200) => {
  assert.equal(result.status, status, Buffer.isBuffer(result.value) ? result.value.toString('utf8') : JSON.stringify(result.value));
  return result.value;
};

test('four-step procurement flow, four disciplines, Gerber zip and SSD/HDD storage tiering', { timeout: 45000 }, async t => {
  const ssdDir = await mkdtemp(join(tmpdir(), 'gitpolar-ssd-'));
  const hddDir = await mkdtemp(join(tmpdir(), 'gitpolar-hdd-'));
  let activeServer = null;
  t.after(async () => {
    if (activeServer) await activeServer.stop();
    await rm(ssdDir, { recursive: true, force: true });
    await rm(hddDir, { recursive: true, force: true });
  });

  // First boot to initialize schema & users, then inject a legacy SQLite BLOB avatar to verify startup migration.
  let server = (activeServer = await startFixture({ ssdDir, hddDir }));
  const password = 'discipline-storage-password';
  const setup = await server.request('/api/setup', { method: 'POST', data: { username: 'pm', name: '超管', password } });
  const pm = { ...ok(setup, 201).user, cookie: setup.cookie };
  await server.stop();
  activeServer = null;

  const seedDb = new DatabaseSync(join(ssdDir, 'gitpolar.sqlite'));
  try {
    seedDb
      .prepare('INSERT OR REPLACE INTO profile_avatars(user_id, bytes, version) VALUES(?, ?, ?)')
      .run(pm.id, samplePng, '3');
  } finally {
    seedDb.close();
  }

  server = activeServer = await startFixture({ ssdDir, hddDir });

  const pmLogin = await server.request('/api/login', { method: 'POST', data: { username: 'pm', password } });
  pm.cookie = ok(pmLogin).user ? pmLogin.cookie : pm.cookie;

  await t.test('legacy SQLite avatar BLOB migrates to HDD bulk directory on startup and streams sequentially', async () => {
    const db = new DatabaseSync(join(ssdDir, 'gitpolar.sqlite'));
    try {
      const row = db.prepare('SELECT length(bytes) AS len, version FROM profile_avatars WHERE user_id = ?').get(pm.id);
      assert.equal(row.len, 0);
      assert.equal(row.version, '3');
    } finally {
      db.close();
    }
    assert.ok(existsSync(join(hddDir, 'avatars', `${pm.id}-3.png`)));
    assert.ok(!existsSync(join(ssdDir, 'avatars')));
    const avatarRes = await server.request('/api/profiles/pm/avatar', { who: pm });
    assert.equal(avatarRes.status, 200);
    assert.deepEqual(avatarRes.value, samplePng);
  });

  async function createRoleUser(username, name, teamId, role) {
    const created = ok(await server.request('/api/users', { method: 'POST', who: pm, data: { username, name, role: 'writer', password } }), 201).user;
    const login = await server.request('/api/login', { method: 'POST', data: { username, password } });
    ok(login);
    const user = { ...created, cookie: login.cookie };
    if (teamId && role) {
      ok(await server.pc('/assignments', { method: 'PUT', who: pm, data: { userId: user.id, teamId, role } }));
    }
    return user;
  }

  const member = await createRoleUser('hw_member', '硬件组员', 'mechanical', 'member');
  const leader = await createRoleUser('mech_lead', '车组组长', 'mechanical', 'lead');
  const chief = await createRoleUser('chief_buyer', '采购总负责人', null, null);
  ok(await server.pc('/chief', { method: 'PUT', who: pm, data: { userId: chief.id } }));

  let gerberFile, stepFile, lcscItems, createdReq;

  await t.test('Gerber zip validates PKZIP and writes sequentially to HDD while bare .zip without kind=gerber stays rejected', async () => {
    const validGerber = zipSync({
      'GTL_TopLayer.gtl': strToU8('G04 Top Copper*\nX0Y0D02*\nM02*\n'),
      'DRL_Through.drl': strToU8('M48\nMETRIC\n%\nM30\n'),
    });
    assert.equal((await server.pc('/files?name=power-board.zip', { method: 'POST', who: member, raw: validGerber })).status, 400);
    assert.equal((await server.pc('/files?name=bad-gerber.zip&kind=gerber', { method: 'POST', who: member, raw: Buffer.from('not-a-zip') })).status, 400);
    const traversalZip = zipSync({ '../escape.gtl': strToU8('G04 bad*') });
    assert.equal((await server.pc('/files?name=evil-gerber.zip&kind=gerber', { method: 'POST', who: member, raw: traversalZip })).status, 400);
    const emptyDirZip = zipSync({ 'empty_folder/': new Uint8Array(0) });
    assert.equal((await server.pc('/files?name=empty-gerber.zip&kind=gerber', { method: 'POST', who: member, raw: emptyDirZip })).status, 400);

    gerberFile = ok(await server.pc('/files?name=power-board-gerber.zip&kind=gerber', { method: 'POST', who: member, raw: validGerber }), 201).file;
    stepFile = ok(await server.pc('/files?name=gimbal-bracket.step', { method: 'POST', who: member, raw: Buffer.from('ISO-10303-21; gimbal bracket;') }), 201).file;

    assert.equal(gerberFile.name, 'power-board-gerber.zip');
    assert.ok(existsSync(join(hddDir, 'procurement', 'files', gerberFile.id)));
    assert.ok(existsSync(join(hddDir, 'procurement', 'files', stepFile.id)));
    assert.ok(!existsSync(join(ssdDir, 'procurement')));
  });

  await t.test('LCSC / EDA BOM paste import auto-recognizes package, LCSC code and hardware component category', async () => {
    const bomText = [
      '元件名称\t型号\t封装\t立创商城编号\t位号\t数量\t单位\t单价',
      '主控MCU\tSTM32H723VGT6\tLQFP-100\tC2847655\tU1\t5\t片\t32.50',
      '贴片电容\t100nF 50V X7R\t0402\tC1525\tC1,C2\t200\t颗\t0.02',
    ].join('\n');
    const imported = ok(await server.pc('/imports?format=paste', { method: 'POST', who: member, data: { text: bomText } }), 201);
    assert.equal(imported.items.length, 2);
    lcscItems = imported.items;
    assert.equal(lcscItems[0].category, '电子元器件');
    assert.equal(lcscItems[0].discipline, 'hardware');
    assert.equal(lcscItems[0].vendor, '立创商城');
    assert.equal(lcscItems[0].meta.package, 'LQFP-100');
    assert.equal(lcscItems[0].meta.lcscCode, 'C2847655');
    assert.equal(lcscItems[0].meta.designator, 'U1');
    assert.equal(lcscItems[0].meta.notesSpec, 'STM32H723VGT6');
  });

  await t.test('four-discipline items flow linearly through member submit -> leader approve -> chief approve -> photo stock-in on HDD', async () => {
    createdReq = ok(
      await server.pc('/requests', {
        method: 'POST',
        who: member,
        data: {
          teamId: 'mechanical',
          title: '哨兵四兵种联合采购单',
          submit: true,
          items: [
            {
              kind: 'machining',
              discipline: 'mechanical',
              category: 'CNC',
              vendor: '铨洲',
              name: '云台俯仰耳座',
              spec: '6061铝合金 · 喷砂本色阳极 · ±0.05mm',
              material: '6061铝合金',
              process: '三轴 CNC 铣削',
              quantity: 2,
              unit: '件',
              unitPriceCents: 6500,
              fileId: stepFile.id,
              meta: { surface: '喷砂本色阳极', tolerance: '常规 ±0.1mm / Ra3.2' },
            },
            {
              kind: 'standard',
              discipline: 'hardware',
              category: 'PCB打样',
              vendor: '嘉立创PCB',
              name: '哨兵分电板 v2.1',
              spec: '4层 · FR-4 1.6mm · 2oz · 哑光黑 · 沉金 · 85×60mm',
              quantity: 5,
              unit: '片',
              unitPriceCents: 2000,
              archiveFileId: gerberFile.id,
              meta: { layers: '4层', copper: '2oz', solderColor: '哑光黑', finish: '沉金' },
            },
            lcscItems[0],
            {
              kind: 'standard',
              discipline: 'embedded',
              category: '开发板与模块',
              vendor: '大疆官方商城',
              name: 'RoboMaster 开发板 C 型',
              spec: 'STM32F407IGH6 标准套装',
              quantity: 1,
              unit: '块',
              unitPriceCents: 39900,
            },
            {
              kind: 'standard',
              discipline: 'algorithm',
              category: '其他',
              vendor: '京东自营',
              name: '工业相机 USB3.0 锁紧线',
              spec: 'Micro-B 带螺钉 1.5m',
              quantity: 2,
              unit: '根',
              unitPriceCents: 4500,
            },
            {
              kind: 'standard',
              discipline: 'publicity',
              category: '宣传物料',
              vendor: '图文广告快印店',
              name: '赛季招新易拉宝展架',
              spec: '[海报 / 展架 / 横幅贴纸] 80×180cm 铝合金底座',
              quantity: 4,
              unit: '套',
              unitPriceCents: 6800,
              meta: { subCategory: '海报 / 展架 / 横幅贴纸' },
            },
          ],
        },
      }),
      201
    ).request;

    assert.equal(createdReq.state, 'draft');
    createdReq = ok(await server.pc(`/requests/${createdReq.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } })).request;
    assert.equal(createdReq.state, 'submitted');
    assert.equal(createdReq.items.length, 6);
    const pubItem = createdReq.items.find(item => item.discipline === 'publicity');
    assert.equal(pubItem.category, '宣传物料');
    assert.equal(pubItem.vendor, '图文广告快印店');
    const pcbItem = createdReq.items.find(item => item.category === 'PCB打样');
    assert.equal(pcbItem.archiveFileId, gerberFile.id);
    assert.equal(pcbItem.vendor, '嘉立创PCB');
    assert.equal(pcbItem.meta.layers, '4层');

    // Workbench exposes archiveFileId, vendor, reviewerIds, leads, chiefName, previewItems and HDD 3D thumbnail cache
    assert.equal((await server.pc(`/files/${stepFile.id}/thumb`, { who: leader })).status, 404);
    assert.equal((await server.pc(`/files/${stepFile.id}/thumb?dims=112.00,54.00,46.40`, { method: 'PUT', who: member, raw: samplePng })).status, 200);
    assert.ok(existsSync(join(hddDir, 'procurement', 'thumbs', `${stepFile.id}.png`)));
    assert.ok(!existsSync(join(ssdDir, 'procurement', 'thumbs')));
    const thumbRes = await server.pc(`/files/${stepFile.id}/thumb`, { who: leader });
    assert.equal(thumbRes.status, 200);
    assert.deepEqual(thumbRes.value, samplePng);

    const wb = ok(await server.pc('/workbench?category=' + encodeURIComponent('PCB打样'), { who: leader }));
    assert.equal(wb.total, 1);
    assert.equal(wb.items[0].archiveFileId, gerberFile.id);
    assert.equal(wb.items[0].vendor, '嘉立创PCB');
    assert.deepEqual(wb.items[0].leads, ['车组组长']);
    assert.equal(wb.items[0].chiefName, '采购总负责人');
    assert.ok(Array.isArray(wb.requests[0].reviewerIds) && wb.requests[0].reviewerIds.includes(leader.id));
    assert.ok(Array.isArray(wb.requests[0].previewItems) && wb.requests[0].previewItems.length === 4);

    const stepWb = ok(await server.pc('/workbench?category=CNC', { who: leader }));
    assert.equal(stepWb.items[0].hasThumb, true);
    assert.equal(stepWb.items[0].fileDimensions, '112.00,54.00,46.40');

    const vendorWb = ok(await server.pc('/workbench?q=' + encodeURIComponent('嘉立创PCB'), { who: leader }));
    assert.equal(vendorWb.requests.length, 1);
    assert.equal(vendorWb.items.length, 1);

    const exportedZip = await server.pc('/export', { method: 'POST', who: leader, data: { itemIds: [pcbItem.id] } });
    assert.equal(exportedZip.status, 200);
    const entries = Object.keys(unzipSync(new Uint8Array(exportedZip.value)));
    assert.ok(entries.some(entry => entry.endsWith('power-board-gerber.zip')), JSON.stringify(entries));

    // Step 2: Leader approves -> status becomes approved
    const leaderInbox = ok(await server.pc('/inbox', { who: leader }));
    assert.equal(leaderInbox.requests.length, 1);
    const afterLeader = ok(await server.pc(`/requests/${createdReq.id}/actions`, { method: 'POST', who: leader, data: { action: 'approve', note: '参数与Gerber核对无误' } })).request;
    assert.equal(afterLeader.state, 'approved');

    // Step 3: Chief approves -> status becomes ordered and immediately enters warehouse pending
    const chiefInbox = ok(await server.pc('/inbox', { who: chief }));
    assert.equal(chiefInbox.requests.length, 1);
    const afterChief = ok(
      await server.pc(`/requests/${createdReq.id}/actions`, {
        method: 'POST',
        who: chief,
        data: { action: 'chiefApprove', orderReference: 'JLC-20261130-01' },
      })
    ).request;
    assert.equal(afterChief.state, 'ordered');

    // Step 4: Warehouse pending -> photo stock-in for all 6 items -> stocked, photos on HDD only
    const beforeWh = ok(await server.request('/api/warehouse', { who: member }));
    assert.equal(beforeWh.pending.length, 6);
    assert.equal(beforeWh.pending[0].teamId, 'mechanical');
    assert.equal(beforeWh.pending[0].applicantName, '硬件组员');
    assert.deepEqual(beforeWh.leadTeamIds, []);

    const leaderWhBefore = ok(await server.request('/api/warehouse', { who: leader }));
    assert.deepEqual(leaderWhBefore.leadTeamIds, ['mechanical']);
    assert.ok(leaderWhBefore.teams.some(t => t.id === 'mechanical' && t.name === '机械组'));

    for (const [idx, pendingItem] of beforeWh.pending.entries()) {
      const actorCookie = idx < 2 ? member.cookie : leader.cookie;
      const res = await receivePhoto(server, actorCookie, pendingItem.id, 'B架-02');
      assert.equal(res.status, 201, JSON.stringify(res.value));
      if (idx === 0) {
        const partialDetail = ok(await server.pc(`/requests/${createdReq.id}`, { who: member })).request;
        assert.equal(partialDetail.stockedItemCount, 1);
        assert.deepEqual(partialDetail.stockActors, ['硬件组员']);
        const stockedReceipt = partialDetail.itemReceipts[pendingItem.id];
        assert.ok(stockedReceipt?.receiptId);
        assert.equal(stockedReceipt.receivedBy, '硬件组员');
        assert.equal(stockedReceipt.stockLocation, 'B架-02');

        const partialBatchHtml = renderBatchProgressCell(partialDetail, { esc: String });
        assert.match(partialBatchHtml, /已入库人：硬件组员/);
        const partialBannerHtml = renderRequestTrackerBanner(partialDetail, {}, { esc: String, icon: () => '' });
        assert.match(partialBannerHtml, /已入库人：硬件组员/);
      }
    }

    const afterWh = ok(await server.request('/api/warehouse', { who: member }));
    assert.equal(afterWh.pending.length, 0);
    assert.equal(afterWh.received.length, 6);
    assert.equal(afterWh.received[0].teamId, 'mechanical');
    assert.equal(afterWh.received[0].applicantName, '硬件组员');

    const photoFiles = await readdir(join(hddDir, 'procurement', 'receipt-photos'));
    assert.equal(photoFiles.filter(name => name.endsWith('.jpg')).length, 6);
    assert.ok(!existsSync(join(ssdDir, 'procurement', 'receipt-photos')));

    const db = new DatabaseSync(join(ssdDir, 'gitpolar.sqlite'));
    try {
      const legacyCount = db.prepare('SELECT COUNT(*) AS count FROM warehouse_photos').get().count;
      assert.equal(legacyCount, 0);
    } finally {
      db.close();
    }

    const photoStream = await server.request(`/api/warehouse/receipts/${afterWh.received[0].id}/photo`, { who: member });
    assert.equal(photoStream.status, 200);
    assert.equal(photoStream.value[0], 0xff);
    assert.equal(photoStream.value[1], 0xd8);

    const finalDetail = ok(await server.pc(`/requests/${createdReq.id}`, { who: member })).request;
    assert.equal(finalDetail.state, 'stocked');
    assert.deepEqual(finalDetail.stockActors, ['硬件组员', '车组组长']);
    assert.ok(finalDetail.lastStockedAt);

    // Leader summary views, batch progress, 4-step tracker banner, search by actor, and Excel/Word export
    const finalBatchHtml = renderBatchProgressCell(finalDetail, { esc: String });
    assert.match(finalBatchHtml, /入库人：硬件组员、车组组长/);
    const finalBannerHtml = renderRequestTrackerBanner(finalDetail, {}, { esc: String, icon: () => '' });
    assert.match(finalBannerHtml, /入库人：硬件组员、车组组长/);
    const firstItemHtml = renderItemProgressCell(finalDetail.items[0], finalDetail, { esc: String });
    assert.match(firstItemHtml, /入库人：硬件组员/);

    const byActorWb = ok(await server.pc('/workbench?q=' + encodeURIComponent('车组组长'), { who: leader }));
    assert.equal(byActorWb.requests.length, 1);
    assert.deepEqual(byActorWb.requests[0].stockActors, ['硬件组员', '车组组长']);
    assert.equal(byActorWb.items.length, 4);

    const byActorInv = ok(await server.pc('/inventory?q=' + encodeURIComponent('硬件组员'), { who: leader }));
    assert.equal(byActorInv.receipts.length, 2);
    assert.equal(byActorInv.receipts[0].teamName, '机械组');

    const leaderReports = ok(await server.pc('/reports', { who: leader }));
    assert.equal(leaderReports.requests.length, 1);
    assert.deepEqual(leaderReports.requests[0].stockActors, ['硬件组员', '车组组长']);

    for (const format of ['xlsx', 'docx']) {
      const reportRes = ok(await server.pc(`/reports/export?format=${format}`, { who: leader }));
      const xml = Object.entries(unzipSync(new Uint8Array(reportRes)))
        .filter(([name]) => name.endsWith('.xml'))
        .map(([, bytes]) => Buffer.from(bytes).toString('utf8'))
        .join('');
      assert.match(xml, /硬件组员/);
      assert.match(xml, /车组组长/);
      assert.match(xml, /B架-02/);
    }
  });

  await t.test('ordinary members can only submit to their own team while team leads and admins can submit to any team', async () => {
    const pubTeam = ok(await server.pc('/teams', { method: 'POST', who: pm, data: { id: 'publicity-team', name: '宣运组' } }), 201).team;
    const pubLead = await createRoleUser('pub_lead', '宣运组长', pubTeam.id, 'lead');

    // 1. Ordinary member of 'mechanical' CANNOT create or patch a request to 'publicity-team'
    const memberCross = await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: pubTeam.id,
        title: '组员越权跨组申请',
        items: [{ kind: 'standard', category: '宣传物料', name: '横幅', quantity: 1, unit: '条' }],
      },
    });
    assert.equal(memberCross.status, 403);

    const memberOwn = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '组员本组申请',
        items: [{ kind: 'standard', category: '标准件', name: '垫圈', quantity: 10, unit: '个' }],
      },
    }), 201).request;
    assert.equal((await server.pc(`/requests/${memberOwn.id}`, { method: 'PATCH', who: member, data: { teamId: pubTeam.id } })).status, 403);

    // 2. Team lead of 'mechanical' CAN create and submit a request for 'publicity-team', routed to pubLead
    const leadCross = ok(await server.pc('/requests', {
      method: 'POST',
      who: leader,
      data: {
        teamId: pubTeam.id,
        title: '机械组长发起宣运采购',
        items: [{ kind: 'standard', discipline: 'publicity', category: '宣传物料', name: '比赛海报', quantity: 2, unit: '张' }],
      },
    }), 201).request;
    assert.equal(leadCross.teamId, pubTeam.id);
    ok(await server.pc(`/requests/${leadCross.id}/actions`, { method: 'POST', who: leader, data: { action: 'submit' } }));
    // Cannot self-approve another team's request; pubLead sees it in inbox and approves
    assert.equal((await server.pc(`/requests/${leadCross.id}/actions`, { method: 'POST', who: leader, data: { action: 'approve' } })).status, 403);
    const pubInbox = ok(await server.pc('/inbox', { who: pubLead }));
    assert.ok(pubInbox.requests.some(r => r.id === leadCross.id));
    ok(await server.pc(`/requests/${leadCross.id}/actions`, { method: 'POST', who: pubLead, data: { action: 'approve' } }));

    // 3. Site admin (pm) CAN create and submit a request for any team without explicit team membership
    const adminCross = ok(await server.pc('/requests', {
      method: 'POST',
      who: pm,
      data: {
        teamId: pubTeam.id,
        title: '管理员发起宣运采购',
        items: [{ kind: 'standard', discipline: 'publicity', category: '宣传物料', name: '队旗', quantity: 1, unit: '面' }],
      },
    }), 201).request;
    assert.equal(adminCross.teamId, pubTeam.id);
    ok(await server.pc(`/requests/${adminCross.id}/actions`, { method: 'POST', who: pm, data: { action: 'submit' } }));
  });

  await t.test('all initiate-procurement discipline forms place disabled hidden implicit-submit guard first so Enter never jumps to next item', async () => {
    const esc = value => String(value ?? '');
    const field = (label, control) => `<label><span>${label}</span>${control}</label>`;
    const option = (value, text) => `<option value="${value}">${text}</option>`;
    const variants = [
      ['mechanical', 'standard'],
      ['hardware', 'pcb'],
      ['hardware', 'component'],
      ['embedded', 'simple'],
      ['algorithm', 'simple'],
      ['publicity', 'simple'],
    ];
    for (const [discipline, mode] of variants) {
      const html = renderDisciplineForm({
        discipline,
        mode,
        item: null,
        gerberState: null,
        esc,
        icon: () => '',
        field,
        option,
        priceInput: () => '',
        categories: procurementCategories,
      });
      const guardIdx = html.indexOf(implicitSubmitGuard);
      const stayIdx = html.indexOf('name="after" value="stay"');
      assert.ok(guardIdx > 0, `${discipline}/${mode} missing implicitSubmitGuard`);
      assert.ok(stayIdx > guardIdx, `${discipline}/${mode} guard must precede real submit button`);
      const buttons = [...html.matchAll(/<button\b([^>]*)>/g)].map(m => m[1]);
      const firstSubmitAttrs = buttons.find(attrs => !/\btype=["'](?:button|reset)["']/.test(attrs));
      assert.ok(firstSubmitAttrs?.includes('data-implicit-submit'), `${discipline}/${mode} first submit button must be guard`);
      assert.ok(/\bdisabled\b/.test(firstSubmitAttrs) && /\bhidden\b/.test(firstSubmitAttrs), `${discipline}/${mode} guard must be disabled and hidden`);
    }

    const appSource = await readFile(new URL('../procurement/app.js', import.meta.url), 'utf8');
    const wbSource = await readFile(new URL('../procurement/workbench.js', import.meta.url), 'utf8');
    assert.match(appSource, /<form id="machine-form">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /<form id="cart-form" class="pc-submit-box">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /<form id="cart-form">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /saveMachine\(form,\s*intent\s*===\s*'next'\)/);
    assert.match(wbSource, /<form id="pc-batch-form" class="panel-body stack">'\+implicitSubmitGuard\+'/);
  });
});
