import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { matchInventoryBatch, normalizeProcurementText } from '../backend/procurement-inventory-match.mjs';

test('inventory match engine normalizes threads, LCSC codes, models, and rejects thread conflicts', () => {
  assert.equal(normalizeProcurementText('12.9级沉头螺钉 M3×12mm'), '12.9级沉头螺丝 m3x12');

  const stockRows = [
    {
      id: 1,
      name: '12.9级高强度沉头内六角螺丝',
      spec: '[紧固件] M3*12，黑色氧化',
      category: '机械标准件',
      quantity: 260,
      unit: '颗',
      location: 'A1-03 零件盒',
    },
    {
      id: 2,
      name: '圆柱头内六角螺丝',
      spec: 'M3*65 304不锈钢',
      category: '机械标准件',
      quantity: 45,
      unit: '颗',
      location: 'A1-08 零件盒',
    },
    {
      id: 3,
      name: 'STM32G474RET6 微控制器',
      spec: '封装：LQFP-64 · 立创编号：C431258',
      category: '电子元器件',
      quantity: 18,
      unit: '片',
      location: 'B2-芯片柜',
    },
    {
      id: 4,
      name: '上银微型直线导轨滑块',
      spec: 'MGN9H 预紧 Z0',
      category: '传动件',
      quantity: 6,
      unit: '只',
      location: 'A3-导轨箱',
    },
  ];

  const transitRows = [
    {
      id: 101,
      requestId: 88,
      requestTitle: '步兵底盘备件采购',
      teamName: '机械组',
      applicantName: '王梓皓',
      state: 'ordered',
      name: '深沟球薄壁轴承 6704ZZ',
      spec: '20×27×4mm',
      quantity: 12,
      unit: '个',
    },
  ];

  const batch = matchInventoryBatch(
    [
      { key: 'q_screw_hit', name: '沉头螺钉', spec: 'M3×12' },
      { key: 'q_screw_conflict_diam', name: '内六角螺丝', spec: 'M4*10' },
      { key: 'q_screw_conflict_len', name: '沉头螺丝', spec: 'M3*20' },
      { key: 'q_lcsc', name: '主控芯片', spec: 'c431258' },
      { key: 'q_model', name: '滑块 MGN9H', spec: '' },
      { key: 'q_transit', name: '轴承 6704ZZ', spec: '' },
    ],
    stockRows,
    transitRows,
  );

  const byKey = Object.fromEntries(batch.results.map(r => [r.key, r]));

  assert.equal(byKey.q_screw_hit.hasExactStock, true);
  assert.equal(byKey.q_screw_hit.stockMatches[0].id, 1);
  assert.equal(byKey.q_screw_hit.totalStockQuantity, 260);

  // M4*10 must NOT false-match M3*12 or M3*65
  assert.equal(byKey.q_screw_conflict_diam.hasStock, false);
  // M3*20 must NOT false-match M3*12 or M3*65
  assert.equal(byKey.q_screw_conflict_len.hasStock, false);

  // Exact LCSC code match
  assert.equal(byKey.q_lcsc.hasExactStock, true);
  assert.equal(byKey.q_lcsc.stockMatches[0].id, 3);
  assert.equal(byKey.q_lcsc.stockMatches[0].reason, '立创编号一致');

  // Model token match
  assert.equal(byKey.q_model.hasExactStock, true);
  assert.equal(byKey.q_model.stockMatches[0].id, 4);

  // In-transit pending warehouse receipt match
  assert.equal(byKey.q_transit.hasStock, false);
  assert.equal(byKey.q_transit.hasTransit, true);
  assert.equal(byKey.q_transit.transitMatches[0].requestId, 88);
});

test('POST /api/procurement/inventory/match matches live SQLite inventory and in-transit orders (Issue #4)', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-inv-match-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', b => { errors += b; });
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

  let cookie = '';
  async function call(path, { method = 'GET', data, status = 200 } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    if (res.headers.has('set-cookie')) {
      cookie = res.headers.get('set-cookie').split(';')[0];
    }
    return value;
  }

  await call('/api/setup', {
    method: 'POST',
    data: { username: 'admin', name: '站长', password: 'inv-match-password' },
    status: 201,
  });

  // Seed warehouse inventory + an ordered in-transit procurement request in SQLite
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const at = new Date().toISOString();
    db.prepare(`
      INSERT INTO pc_inventory(id, kind, name, spec, unit, location, quantity, updated_at, category)
      VALUES(?, 'standard', ?, ?, ?, ?, ?, ?, ?)
    `).run('inv_cf_1', '碳纤维方管', '20*20*500mm 壁厚1.5', '根', '机械器材架-2层', 14, at, '机械型材');

    db.prepare(`
      INSERT INTO pc_requests(id, title, team_id, applicant_id, notes, state, created_at, updated_at)
      VALUES(?, ?, 'mechanical', 1, '', 'draft', ?, ?)
    `).run('req_hero_88', '英雄发射机构补单', at, at);
    db.prepare(`
      INSERT INTO pc_items(id, request_id, ordinal, kind, name, spec, quantity, unit, unit_price_cents, url, material, process, threads)
      VALUES(?, ?, 1, 'standard', ?, ?, ?, ?, 500, '', '', '', '')
    `).run('item_kq2_1', 'req_hero_88', '气动快插接头 KQ2L06-M5A', '6mm气管转M5', 10, '个');
    db.prepare(`UPDATE pc_requests SET state='ordered' WHERE id=?`).run('req_hero_88');
  } finally {
    db.close();
  }

  const matched = await call('/api/procurement/inventory/match', {
    method: 'POST',
    data: {
      items: [
        { key: 'form', name: '碳纤维方管', spec: '20×20×500' },
        { key: 'transit', name: '快插接头 KQ2L06-M5A', spec: '' },
        { key: 'none', name: '全新定制滑环部件XYZ', spec: '' },
      ],
    },
  });

  assert.equal(matched.matchedCount, 1);
  assert.equal(matched.exactCount, 1);
  assert.equal(matched.results[0].key, 'form');
  assert.equal(matched.results[0].hasExactStock, true);
  assert.equal(matched.results[0].totalStockQuantity, 14);
  assert.equal(matched.results[0].stockMatches[0].location, '机械器材架-2层');

  assert.equal(matched.results[1].key, 'transit');
  assert.equal(matched.results[1].hasTransit, true);
  assert.equal(matched.results[1].transitMatches[0].quantity, 10);
  assert.equal(matched.results[1].transitMatches[0].requestId, 'req_hero_88');

  // excludeRequestId excludes items belonging to that same request
  const excluded = await call('/api/procurement/inventory/match', {
    method: 'POST',
    data: {
      excludeRequestId: 'req_hero_88',
      items: [{ key: 'transit', name: '快插接头 KQ2L06-M5A', spec: '' }],
    },
  });
  assert.equal(excluded.results[0].hasTransit, false);

  assert.equal(matched.results[2].hasStock, false);
  assert.equal(matched.results[2].hasTransit, false);
});
