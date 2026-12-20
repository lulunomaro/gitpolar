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
      ['raw_material', 'simple'],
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
      assert.doesNotMatch(html, /<datalist\b/i, `${discipline}/${mode} must not use native <datalist>`);
      assert.doesNotMatch(html, /\blist=["']/, `${discipline}/${mode} must not bind input[list]`);
      assert.match(html, /data-pc-combo/, `${discipline}/${mode} must render custom DOM combobox`);
      assert.match(html, /autocomplete="off"/, `${discipline}/${mode} combobox input must disable native autofill popup`);
      if (discipline === 'mechanical' && mode === 'standard') {
        assert.match(html, /data-pc-combo-option="紧固件（螺钉\/螺母\/垫圈）"/);
        assert.match(html, /data-pc-combo-option="机械工具与耗材"/);
      }
    }

    const appSource = await readFile(new URL('../procurement/app.js', import.meta.url), 'utf8');
    const wbSource = await readFile(new URL('../procurement/workbench.js', import.meta.url), 'utf8');
    const logisticsSource = await readFile(new URL('../procurement/logistics.js', import.meta.url), 'utf8');
    assert.doesNotMatch(appSource, /<datalist\b/i);
    assert.doesNotMatch(logisticsSource, /<datalist\b/i);
    assert.match(appSource, /installProcurementCombos\(document\)/);
    assert.match(appSource, /<form id="machine-form">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /<form id="cart-form" class="pc-submit-box">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /<form id="cart-form">\$\{implicitSubmitGuard\}/);
    assert.match(appSource, /saveMachine\(form,\s*intent\s*===\s*'next'\)/);
    assert.match(wbSource, /<form id="pc-batch-form" class="panel-body stack">'\+implicitSubmitGuard\+'/);

    // Interactive unit test for installProcurementCombos: click, prefilled open, filter, keyboard nav, Escape, arrow toggle
    const { installProcurementCombos } = await import('../procurement/disciplines.js');
    const listeners = new Map();
    const fakeRoot = {
      activeElement: null,
      addEventListener(type, fn, capture) {
        const key = `${type}:${Boolean(capture)}`;
        if (!listeners.has(key)) listeners.set(key, []);
        listeners.get(key).push(fn);
      },
      emit(type, event) {
        for (const fn of (listeners.get(`${type}:true`) || [])) fn(event);
        if (!event._stopped) {
          for (const fn of (listeners.get(`${type}:false`) || [])) fn(event);
        }
      },
    };
    const makeOption = (id, val) => {
      const classes = new Set(['pc-combo-option']);
      const attrs = new Map([['role', 'option'], ['aria-selected', 'false']]);
      const opt = {
        id,
        hidden: false,
        dataset: { pcComboOption: val },
        classList: {
          add: c => classes.add(c),
          remove: c => classes.delete(c),
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
          contains: c => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k) ?? null,
        matches: sel => sel === '[data-pc-combo-option]',
        closest(sel) {
          if (sel === '[data-pc-combo-option]') return opt;
          if (sel === '[data-pc-combo-list]' || sel === '[data-pc-combo-list], [data-pc-combo-arrow]') return listEl;
          if (sel === '[data-pc-combo]') return comboEl;
          return null;
        },
      };
      return opt;
    };
    const options = [
      makeOption('dl-mech-std-type-opt-0', '紧固件（螺钉/螺母/垫圈）'),
      makeOption('dl-mech-std-type-opt-1', '轴承 / 轴套 / 销轴'),
      makeOption('dl-mech-std-type-opt-2', '气动元件 / 气管接头'),
    ];
    const inputAttrs = new Map([['aria-expanded', 'false']]);
    const dispatched = [];
    const inputEl = {
      value: '轴承 / 轴套 / 销轴',
      disabled: false,
      readOnly: false,
      setAttribute: (k, v) => inputAttrs.set(k, String(v)),
      getAttribute: k => inputAttrs.get(k) ?? null,
      removeAttribute: k => inputAttrs.delete(k),
      focus: () => { fakeRoot.activeElement = inputEl; },
      dispatchEvent: ev => { dispatched.push(ev.type); },
      matches: sel => sel === '[data-pc-combo-input]',
      closest(sel) {
        if (sel === '[data-pc-combo-input]') return inputEl;
        if (sel === '[data-pc-combo]') return comboEl;
        return null;
      },
    };
    const arrowEl = {
      matches: sel => sel === '[data-pc-combo-arrow]',
      closest(sel) {
        if (sel === '[data-pc-combo-arrow]' || sel === '[data-pc-combo-list], [data-pc-combo-arrow]') return arrowEl;
        if (sel === '[data-pc-combo]') return comboEl;
        return null;
      },
    };
    const listEl = {
      hidden: true,
      querySelectorAll: sel => (sel === '[data-pc-combo-option]' ? options : []),
    };
    const comboClasses = new Set(['pc-combo']);
    const comboEl = {
      isConnected: true,
      classList: {
        add: c => comboClasses.add(c),
        remove: c => comboClasses.delete(c),
        contains: c => comboClasses.has(c),
      },
      contains: el => [comboEl, inputEl, arrowEl, listEl, ...options].includes(el),
      querySelector(sel) {
        if (sel === '[data-pc-combo-input]') return inputEl;
        if (sel === '[data-pc-combo-list]') return listEl;
        return null;
      },
    };
    const mkEv = (target, extra = {}) => ({
      target,
      defaultPrevented: false,
      _stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      ...extra,
    });

    installProcurementCombos(fakeRoot);

    // 1. Focusing pre-filled input shows ALL options (not filtered down to 1) and marks current match
    fakeRoot.activeElement = inputEl;
    fakeRoot.emit('focusin', mkEv(inputEl));
    assert.equal(listEl.hidden, false);
    assert.equal(options.filter(o => !o.hidden).length, 3);
    assert.equal(options[1].classList.contains('is-current'), true);

    // 2. Typing filters options dynamically; non-matching custom text hides popup cleanly
    inputEl.value = '气动';
    fakeRoot.emit('input', mkEv(inputEl));
    assert.equal(listEl.hidden, false);
    assert.deepEqual(options.filter(o => !o.hidden).map(o => o.dataset.pcComboOption), ['气动元件 / 气管接头']);

    inputEl.value = '自定义非标件';
    fakeRoot.emit('input', mkEv(inputEl));
    assert.equal(listEl.hidden, true);

    // 3. Clicking arrow toggles popup open showing all options, clicking option selects & prevents <label> re-trigger
    const arrowClick = mkEv(arrowEl);
    fakeRoot.emit('click', arrowClick);
    assert.equal(arrowClick.defaultPrevented, true);
    assert.equal(listEl.hidden, false);
    assert.equal(options.filter(o => !o.hidden).length, 3);

    const optClick = mkEv(options[0]);
    fakeRoot.emit('click', optClick);
    assert.equal(optClick.defaultPrevented, true);
    assert.equal(optClick._stopped, true);
    assert.equal(inputEl.value, '紧固件（螺钉/螺母/垫圈）');
    assert.equal(listEl.hidden, true);
    assert.deepEqual(dispatched, ['input', 'change']);

    // 4. Keyboard ArrowDown + Enter selects option without submitting form; Escape closes popup
    fakeRoot.emit('keydown', mkEv(inputEl, { key: 'ArrowDown' }));
    assert.equal(listEl.hidden, false);
    assert.equal(options[0].getAttribute('aria-selected'), 'true');
    fakeRoot.emit('keydown', mkEv(inputEl, { key: 'ArrowDown' }));
    assert.equal(options[1].getAttribute('aria-selected'), 'true');
    const enterEv = mkEv(inputEl, { key: 'Enter' });
    fakeRoot.emit('keydown', enterEv);
    assert.equal(enterEv.defaultPrevented, true);
    assert.equal(inputEl.value, '轴承 / 轴套 / 销轴');
    assert.equal(listEl.hidden, true);

    fakeRoot.emit('click', mkEv(inputEl));
    assert.equal(listEl.hidden, false);
    const escEv = mkEv(inputEl, { key: 'Escape' });
    fakeRoot.emit('keydown', escEv);
    assert.equal(escEv.defaultPrevented, true);
    assert.equal(escEv._stopped, true);
    assert.equal(listEl.hidden, true);
  });

  await t.test('raw_material standalone section renders vendor/material/shape(板材|棒材)/L×W×H fields, builds & validates structured items, and persists via API', async () => {
    const {
      disciplines,
      buildDisciplineItem,
      formatItemMetaSummary,
      resolveEditTarget,
    } = await import('../procurement/disciplines.js');
    const esc = value => String(value ?? '');
    const field = (label, control) => `<label><span>${label}</span>${control}</label>`;
    const option = (value, text) => `<option value="${value}">${text}</option>`;

    const rawDisc = disciplines.find(d => d.id === 'raw_material');
    assert.ok(rawDisc, 'raw_material discipline must exist');
    assert.equal(rawDisc.alwaysAllowed, true);

    const html = renderDisciplineForm({
      discipline: 'raw_material',
      mode: 'simple',
      item: null,
      gerberState: null,
      esc,
      icon: () => '',
      field,
      option,
      priceInput: () => '',
      categories: procurementCategories,
    });
    for (const needle of ['name="vendor"', 'name="material"', 'name="rawShape"', 'value="板材"', 'value="棒材"', 'name="lengthMm"', 'name="widthMm"', 'name="heightMm"']) {
      assert.ok(html.includes(needle), `raw_material form missing ${needle}`);
    }

    const plateItem = buildDisciplineItem({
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
          price: '45.50',
          url: '',
          notesSpec: 'T6 状态',
          itemNote: '底盘装甲用',
        },
      },
      inputs: f => f._values,
      safeUrl: v => v || '',
      cents: v => Math.round(Number(v || 0) * 100),
      original: null,
      gerberState: null,
      itemImages: [],
    });
    assert.equal(plateItem.discipline, 'raw_material');
    assert.equal(plateItem.category, '原料');
    assert.equal(plateItem.vendor, '1688 铝材直营店');
    assert.equal(plateItem.material, '铝合金 6061');
    assert.equal(plateItem.process, '板材');
    assert.equal(plateItem.name, '铝合金 6061 板材 300×200×10mm');
    assert.deepEqual(plateItem.meta, {
      subType: 'raw_material',
      rawShape: '板材',
      lengthMm: '300 mm',
      widthMm: '200 mm',
      heightMm: '10 mm',
      notesSpec: 'T6 状态',
    });
    // Editing an auto-named raw material's dimension updates the auto-generated name automatically
    const editedPlate = buildDisciplineItem({
      form: {
        dataset: { discipline: 'raw_material', mode: 'simple' },
        _values: {
          rawShape: '板材',
          vendor: '1688 铝材直营店',
          material: '铝合金 6061',
          lengthMm: '320',
          widthMm: '200',
          heightMm: '10',
          name: plateItem.name,
          quantity: '2',
          unit: '块',
          price: '45.50',
          url: '',
          notesSpec: 'T6 状态',
          itemNote: '底盘装甲用',
        },
      },
      inputs: f => f._values,
      safeUrl: v => v || '',
      cents: v => Math.round(Number(v || 0) * 100),
      original: plateItem,
      gerberState: null,
      itemImages: [],
    });
    assert.equal(editedPlate.name, '铝合金 6061 板材 320×200×10mm');
    assert.match(formatItemMetaSummary(plateItem), /形状：板材.*材料：铝合金 6061.*长 300 mm × 宽 200 mm × 高 10 mm/);
    assert.deepEqual(resolveEditTarget(plateItem), { discipline: 'raw_material', mode: 'simple' });

    const rodItem = buildDisciplineItem({
      form: {
        dataset: { discipline: 'raw_material', mode: 'simple' },
        _values: {
          rawShape: '棒材',
          vendor: '淘宝金属材料',
          material: '45 号钢',
          lengthMm: '500mm',
          widthMm: '25',
          heightMm: '25',
          name: '45号钢圆棒',
          quantity: '3',
          unit: '根',
          price: '',
          url: '',
          notesSpec: '',
          itemNote: '',
        },
      },
      inputs: f => f._values,
      safeUrl: v => v || '',
      cents: v => Math.round(Number(v || 0) * 100),
      original: null,
      gerberState: null,
      itemImages: [],
    });
    assert.equal(rodItem.process, '棒材');
    assert.equal(rodItem.name, '45号钢圆棒');
    assert.equal(rodItem.meta.lengthMm, '500 mm');

    // Missing required dimension throws clear validation error
    assert.throws(() => buildDisciplineItem({
      form: {
        dataset: { discipline: 'raw_material', mode: 'simple' },
        _values: {
          rawShape: '板材', vendor: '淘宝', material: '铝合金 6061',
          lengthMm: '100', widthMm: '', heightMm: '5', quantity: '1', unit: '块',
        },
      },
      inputs: f => f._values,
      safeUrl: () => '',
      cents: () => 0,
      original: null,
      gerberState: null,
      itemImages: [],
    }), /宽/);

    // Persist through real backend API and verify stored meta/category/discipline
    const saved = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '原料毛坯采购测试单',
        items: [plateItem, rodItem],
      },
    }), 201).request;
    assert.equal(saved.items.length, 2);
    assert.equal(saved.items[0].discipline, 'raw_material');
    assert.equal(saved.items[0].category, '原料');
    assert.equal(saved.items[0].meta.rawShape, '板材');
    assert.equal(saved.items[0].meta.lengthMm, '300 mm');
    assert.equal(saved.items[1].meta.rawShape, '棒材');
  });
});

test('editing a withdrawn item uses distinct labels and auto-flushes unsaved item edits on submit', async () => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const icon = () => '';
  const field = (label, control) => `<label><span>${label}</span>${control}</label>`;
  const option = (v, t, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(t)}</option>`;
  const priceInput = c => (c ? String((c / 100).toFixed(2)) : '');
  const editHtml = renderDisciplineForm({
    discipline: 'mechanical',
    mode: 'standard',
    item: { _key: 'k1', name: 'M3 螺丝', spec: 'M3x12 12.9级', quantity: 20, unit: '颗', vendor: '淘宝', meta: {} },
    esc,
    icon,
    field,
    option,
    priceInput,
    categories: procurementCategories,
    gerberState: null,
    itemImages: [],
    fileUrl: id => `/files/${id}`,
  });
  assert.match(editHtml, /更新此条目/);
  assert.doesNotMatch(editHtml, />保存修改</);

  const createHtml = renderDisciplineForm({
    discipline: 'mechanical',
    mode: 'standard',
    item: null,
    esc,
    icon,
    field,
    option,
    priceInput,
    categories: procurementCategories,
    gerberState: null,
    itemImages: [],
    fileUrl: id => `/files/${id}`,
  });
  assert.match(createHtml, /加入本次采购单/);

  const appSource = await readFile(new URL('../procurement/app.js', import.meta.url), 'utf8');
  assert.match(appSource, /async function flushActiveItemEditor\(/);
  const saveCartIdx = appSource.indexOf('async function saveCart(');
  const flushIdx = appSource.indexOf('await flushActiveItemEditor({ submit })', saveCartIdx);
  const payloadIdx = appSource.indexOf('const payload = { title: titleText', saveCartIdx);
  assert.ok(saveCartIdx > 0 && flushIdx > saveCartIdx && payloadIdx > flushIdx, 'saveCart must flush active item editor before building payload');
  assert.match(appSource, /更新此零件/);
  assert.match(appSource, /pc-edit-autosave-hint/);
});
