import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

import {
  QUANZHOU_68_RULES,
  evaluateQuanzhou68Dfm,
  extractStepDfmMetrics,
  renderQuanzhouDfmBadge,
  renderQuanzhouDfmPanel,
  summarizeDfmForMeta,
} from '../procurement/quanzhou-dfm.js';

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function makeBoxMesh(x0, y0, z0, x1, y1, z1) {
  // 6 planar BRep faces (each 2 triangles) with outward normals
  const faces = [
    // +Z top
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    // -Z bottom
    [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]],
    // +X
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
    // -X
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
    // +Y
    [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]],
    // -Y
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
  ];
  const positions = [];
  const indices = [];
  const brep_faces = [];
  let vOff = 0;
  let tOff = 0;
  for (const quad of faces) {
    for (const p of quad) positions.push(...p);
    indices.push(vOff, vOff + 1, vOff + 2, vOff, vOff + 2, vOff + 3);
    brep_faces.push({ first: tOff, last: tOff + 1 });
    vOff += 4;
    tOff += 2;
  }
  return {
    attributes: { position: { array: new Float32Array(positions) } },
    index: { array: new Uint32Array(indices) },
    brep_faces,
  };
}

function appendQuadFace(mesh, quad) {
  const pos = Array.from(mesh.attributes.position.array);
  const idx = Array.from(mesh.index.array);
  const vOff = pos.length / 3;
  const tOff = idx.length / 3;
  for (const p of quad) pos.push(...p);
  idx.push(vOff, vOff + 1, vOff + 2, vOff, vOff + 2, vOff + 3);
  mesh.attributes.position.array = new Float32Array(pos);
  mesh.index.array = new Uint32Array(idx);
  mesh.brep_faces.push({ first: tOff, last: tOff + 1 });
}

function appendCurvedQuarterCylinder(mesh, { vertical = true, radius = 3, length = 6 } = {}) {
  const pos = Array.from(mesh.attributes.position.array);
  const idx = Array.from(mesh.index.array);
  const vOff = pos.length / 3;
  const tOff = idx.length / 3;
  const segs = 8;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * (Math.PI / 2);
    if (vertical) {
      // Vertical XY corner fillet (normals purely perpendicular to Z) -> ALLOWED!
      pos.push(radius * Math.cos(a), radius * Math.sin(a), 0);
      pos.push(radius * Math.cos(a), radius * Math.sin(a), length);
    } else {
      // Horizontal top-edge 3D R fillet (normals curve from +X to +Z) -> DISALLOWED!
      pos.push(10 + radius * Math.cos(a), 0, 6 - radius + radius * Math.sin(a));
      pos.push(10 + radius * Math.cos(a), 20, 6 - radius + radius * Math.sin(a));
    }
  }
  for (let i = 0; i < segs; i++) {
    const a = vOff + i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    idx.push(a, c, b, b, c, d);
  }
  const tEnd = idx.length / 3 - 1;
  mesh.attributes.position.array = new Float32Array(pos);
  mesh.index.array = new Uint32Array(idx);
  mesh.brep_faces.push({ first: tOff, last: tEnd });
}

test('Quanzhou 6.8 DFM engine: compliant 6061 plate with vertical fillets and proper M3 bottom hole passes 100%', () => {
  const mesh = makeBoxMesh(0, 0, 0, 120, 80, 6);
  // Add a normal vertical XY pocket corner fillet -> MUST NOT false-positive!
  appendCurvedQuarterCylinder(mesh, { vertical: true, radius: 2, length: 6 });
  const holes = [
    {
      diameter: 2.5,
      depth: 6,
      axis: [0, 0, 1],
      center: [20, 20, 3],
      ends: [[20, 20, 0], [20, 20, 6]],
      faces: [{ meshIndex: 0, faceIndex: 99, point: [21.25, 20, 3] }],
    },
  ];
  const geom = extractStepDfmMetrics([mesh], holes, { meshes: [0], children: [] });
  assert.deepEqual(geom.dimensions, [120, 80, 6]);
  assert.equal(geom.solidCount, 1);
  assert.equal(geom.curved3dFaceCount, 0, 'Vertical XY corner fillet must not trigger 3D planar R-fillet');
  assert.equal(geom.chamferCount, 0);

  const report = evaluateQuanzhou68Dfm({
    geometry: geom,
    fileSizeBytes: 320 * 1024,
    fileName: 'chassis_plate.step',
    material: '铝合金 6061',
    surface: '本色',
    threads: [{ meshIndex: 0, faceIndex: 99, point: [21.25, 20, 3], thread: 'M3', depthMode: 'supplier' }],
    quantity: 2,
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.checks, null, 2));
  assert.equal(report.failCount, 0);
  assert.equal(report.warnCount, 0);
  const metaSummary = summarizeDfmForMeta(report);
  assert.equal(metaSummary.status, 'pass');
  assert.equal(metaSummary.issues.length, 0);
  assert.match(renderQuanzhouDfmBadge(metaSummary, { esc }), /符合铨洲 6\.8/);
});

test('Quanzhou 6.8 DFM engine: flags every red-line violation accurately', () => {
  // 1. Multi-body + oversized file + out-of-range size + non-6061 + anodized finish
  const body1 = makeBoxMesh(0, 0, 0, 700, 460, 35);
  const body2 = makeBoxMesh(800, 0, 0, 820, 20, 10);
  const geomBig = extractStepDfmMetrics([body1, body2], [], { children: [{ meshes: [0] }, { meshes: [1] }] });
  assert.equal(geomBig.solidCount, 2);
  const repBig = evaluateQuanzhou68Dfm({
    geometry: geomBig,
    fileSizeBytes: QUANZHOU_68_RULES.maxFileBytes + 500_000,
    material: '铝合金 7075',
    surface: '阳极氧化（黑）',
  });
  const failedIds = new Set(repBig.checks.filter(c => c.status === 'fail').map(c => c.id));
  assert.equal(repBig.status, 'fail');
  assert.ok(failedIds.has('file_size'), 'Must flag >7MB file size');
  assert.ok(failedIds.has('single_solid'), 'Must flag multi-body assembly');
  assert.ok(failedIds.has('bbox_size'), 'Must flag oversized dimensions');
  assert.ok(failedIds.has('standard_thickness'), 'Must flag non-standard thickness 35mm');
  assert.ok(failedIds.has('material_6061'), 'Must flag non-6061 material');
  assert.ok(failedIds.has('surface_finish'), 'Must flag anodizing surface finish');

  // 2. Non-standard thin plate (7.5mm on 150x100) + tiny hole + deep hole (>=5D) + tilted hole + wrong tap drill + thin wall margin + large chamfer + 3D planar R-fillet
  const tricky = makeBoxMesh(0, 0, 0, 150, 100, 7.5);
  // Large 45° chamfer of height 2.0mm (> C1.0 hard fail)
  appendQuadFace(tricky, [[0, 0, 5.5], [2, 0, 7.5], [2, 40, 7.5], [0, 40, 5.5]]);
  // Horizontal top-edge 3D R fillet (radius 2mm)
  appendCurvedQuarterCylinder(tricky, { vertical: false, radius: 2, length: 6 });

  const holes = [
    // Tiny hole Ø0.9 < 1.2
    { diameter: 0.9, depth: 3, axis: [0, 0, 1], center: [30, 30, 3.75], ends: [[30, 30, 2.25], [30, 30, 5.25]], faces: [{ meshIndex: 0, faceIndex: 50, point: [30.45, 30, 3.75] }] },
    // Deep hole Ø2.0 × 12 mm = 6D >= 5D
    { diameter: 2.0, depth: 12, axis: [1, 0, 0], center: [6, 50, 3.75], ends: [[0, 50, 3.75], [12, 50, 3.75]], faces: [{ meshIndex: 0, faceIndex: 51, point: [6, 51, 3.75] }] },
    // Tilted hole (25 deg off Z)
    { diameter: 4.0, depth: 7.5, axis: [Math.sin(25 * Math.PI / 180), 0, Math.cos(25 * Math.PI / 180)], center: [60, 50, 3.75], ends: [[58.4, 50, 0.3], [61.6, 50, 7.2]], faces: [{ meshIndex: 0, faceIndex: 52, point: [62, 50, 3.75] }] },
    // Wrong tap drill (Ø3.2 marked M3 instead of Ø2.5) AND too close to edge (center x=2.0 -> margin = 2.0 - 1.5 = 0.5mm < 1.0mm)
    { diameter: 3.2, depth: 7.5, axis: [0, 0, 1], center: [2.0, 50, 3.75], ends: [[2.0, 50, 0], [2.0, 50, 7.5]], faces: [{ meshIndex: 0, faceIndex: 53, point: [3.6, 50, 3.75] }] },
  ];
  const geomTricky = extractStepDfmMetrics([tricky], holes, { meshes: [0], children: [] });
  const repTricky = evaluateQuanzhou68Dfm({
    geometry: geomTricky,
    fileSizeBytes: 200 * 1024,
    material: '铝合金 6061',
    surface: '去毛刺倒角',
    threads: [{ meshIndex: 0, faceIndex: 53, point: [3.6, 50, 3.75], thread: 'M3', depthMode: 'supplier' }],
  });
  const trickyFails = new Set(repTricky.checks.filter(c => c.status === 'fail').map(c => c.id));
  assert.ok(trickyFails.has('standard_thickness'), 'Must flag 7.5mm non-standard thin plate');
  assert.ok(trickyFails.has('min_hole_diameter'), 'Must flag Ø0.9mm hole');
  assert.ok(trickyFails.has('hole_depth_ratio'), 'Must flag 6D deep hole');
  assert.ok(trickyFails.has('tilted_holes'), 'Must flag 25° tilted hole');
  assert.ok(trickyFails.has('tap_drill_match'), 'Must flag M3 marked on Ø3.2mm');
  assert.ok(trickyFails.has('tap_wall_margin'), 'Must flag 0.5mm wall margin < 1.0mm');
  assert.ok(trickyFails.has('chamfer_limit'), 'Must flag >C1.0 chamfer');
  assert.ok(trickyFails.has('planar_3d_fillet'), 'Must flag top-edge 3D R-fillet');

  const panelHtml = renderQuanzhouDfmPanel(repTricky, { esc, cncChannel: 'quanzhou', showSwitchHint: true });
  assert.match(panelHtml, /pc-dfm-card is-fail/);
  assert.match(panelHtml, /不符合铨洲 6\.8 活动规则/);
  assert.match(panelHtml, /找李然加工/);
});

async function startServerFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-cnc-dfm-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    silent: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_PERSONAL_WORKSPACES: 'false',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
      IMMICH_BASE_URL: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-8192); });
  child.stdout.resume();
  const close = async () => {
    if (child.exitCode === null && child.connected) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    const origin = await Promise.race([
      once(child, 'message').then(([url]) => url),
      once(child, 'exit').then(() => { throw new Error(logs); }),
    ]);
    const password = 'TestPass-Cnc-Dfm-2026!';
    const cookies = {};
    const users = {};
    const rawFetch = (who, path, { method = 'GET', headers = {}, body } = {}) => fetch(origin + path, {
      method,
      headers: {
        origin,
        ...(cookies[who] ? { cookie: cookies[who] } : {}),
        ...headers,
      },
      body,
    });
    const call = async (who, path, method = 'GET', body = null, expected = 200) => {
      const res = await rawFetch(who, path, {
        method,
        headers: body != null ? { 'Content-Type': 'application/json' } : {},
        body: body != null ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      assert.equal(res.status, expected, `${who} ${method} ${path} expected ${expected} got ${res.status}: ${text.slice(0, 400)}`);
      return text ? JSON.parse(text) : null;
    };

    const setup = await rawFetch(null, '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', name: '管理员', password }),
    });
    assert.equal(setup.status, 201);
    cookies.admin = setup.headers.get('set-cookie').split(';')[0];
    users.admin = (await setup.json()).user;

    for (const [key, username, name, role] of [
      ['lead', 'lead1', '王梓皓', 'writer'],
      ['cncMgr', 'liran', '李然', 'reader'],
      ['member', 'member1', '张队员', 'writer'],
    ]) {
      const { user } = await call('admin', '/api/users', 'POST', { username, name, password, role }, 201);
      users[key] = user;
      const login = await rawFetch(null, '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(login.status, 200);
      cookies[key] = login.headers.get('set-cookie').split(';')[0];
    }
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'mechanical', userId: users.lead.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'mechanical', userId: users.member.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_cnc', userId: users.cncMgr.id });
    return { origin, dir, users, rawFetch, call, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test('Frontend CNC channel & DFM UI helpers render Quanzhou 6.8 recommendation and red DFM badges', async () => {
  const progress = await import('../procurement/progress.js');
  const pickerHtml = progress.renderCncChannelPicker({ value: 'quanzhou', esc });
  assert.match(pickerHtml, /发铨洲加工（优先 6\.8 元活动）/);
  assert.match(pickerHtml, /找李然加工（队内自加工）/);
  assert.match(pickerHtml, /无特殊情况尽量发铨洲 6\.8 活动/);

  const row = {
    requestKind: 'cnc',
    cncChannel: 'quanzhou',
    items: [{ name: '测试件', meta: { quanzhouDfm: { status: 'fail', failCount: 2, issues: [{ name: '标准板厚', status: 'fail', detail: '建议改8mm' }] } } }],
  };
  const badgesHtml = progress.renderCncChannelBadges(row, { esc });
  assert.match(badgesHtml, /发铨洲 · 6\.8优先/);
  assert.match(badgesHtml, /1件不符合6\.8/);

  const calloutHtml = progress.renderCncChannelApprovalCallout(row, { esc });
  assert.match(calloutHtml, /发铨洲加工（优先 6\.8 元活动）/);
  assert.match(calloutHtml, /铨洲 6\.8 DFM 标红预警/);
});

test('Backend CNC channel (quanzhou vs inhouse) + structured quanzhouDfm persistence, filtering, return & static asset', { timeout: 60000 }, async t => {
  const { origin, dir, rawFetch, call, close } = await startServerFixture();
  t.after(close);

  // 1. Static asset /procurement/quanzhou-dfm.js is served properly
  const assetRes = await fetch(`${origin}/procurement/quanzhou-dfm.js`);
  assert.equal(assetRes.status, 200);
  assert.match(await assetRes.text(), /evaluateQuanzhou68Dfm/);

  // 2. Create CNC request with default cncChannel ('quanzhou') and persisted red DFM summary
  const dfmMeta = {
    status: 'fail',
    failCount: 2,
    warnCount: 0,
    passCount: 8,
    summary: '不符合铨洲 6.8 活动规则（2 项红线不达标）',
    dims: '150.0 × 100.0 × 7.5 mm',
    checkedAt: '2026-12-22T12:00:00.000Z',
    issues: [
      { id: 'standard_thickness', name: '标准板厚与薄板红线', status: 'fail', actual: '7.5 mm', limit: '标准板厚', detail: '建议改为 8 mm' },
      { id: 'material_6061', name: '活动材质（6061 铝合金）', status: 'fail', actual: '铝合金 7075', limit: '铝合金 6061', detail: '非 6061 材质' },
    ],
  };

  const createdQz = await call('member', '/api/procurement/requests', 'POST', {
    requestKind: 'cnc',
    title: '底盘侧板 CNC（发铨洲）',
    items: [{ kind: 'standard', category: 'CNC', name: '底盘侧板', quantity: 2, unit: '件', material: '铝合金 7075', meta: { quanzhouDfm: dfmMeta } }],
  }, 201);
  assert.equal(createdQz.request.cncChannel, 'quanzhou', 'New CNC request defaults to quanzhou (6.8 priority)');
  assert.deepEqual(createdQz.request.items[0].meta.quanzhouDfm, dfmMeta);

  // 3. Reject invalid cncChannel and invalid quanzhouDfm
  await call('member', '/api/procurement/requests', 'POST', {
    requestKind: 'cnc',
    cncChannel: 'unknown_vendor',
    title: '非法渠道',
    items: [{ kind: 'standard', category: 'CNC', name: 'A', quantity: 1 }],
  }, 400);
  await call('member', '/api/procurement/requests', 'POST', {
    requestKind: 'cnc',
    title: '非法 DFM',
    items: [{ kind: 'standard', category: 'CNC', name: 'A', quantity: 1, meta: { quanzhouDfm: { status: 'invalid' } } }],
  }, 400);

  // 4. Create CNC request with cncChannel: 'inhouse' (找李然加工), then test PATCH switching & workbench filtering
  const createdInhouse = await call('member', '/api/procurement/requests', 'POST', {
    requestKind: 'cnc',
    cncChannel: 'inhouse',
    title: '急件拨盘支架（找李然加工）',
    items: [{ kind: 'standard', category: 'CNC', name: '拨盘支架', quantity: 1, unit: '件', material: '铝合金 6061' }],
  }, 201);
  assert.equal(createdInhouse.request.cncChannel, 'inhouse');

  // Switch draft channel via PATCH and back
  const patched = await call('member', `/api/procurement/requests/${createdInhouse.request.id}`, 'PATCH', { cncChannel: 'quanzhou' });
  assert.equal(patched.request.cncChannel, 'quanzhou');
  await call('member', `/api/procurement/requests/${createdInhouse.request.id}`, 'PATCH', { cncChannel: 'inhouse' });

  // Submit both
  await call('member', `/api/procurement/requests/${createdQz.request.id}/actions`, 'POST', { action: 'submit' });
  await call('member', `/api/procurement/requests/${createdInhouse.request.id}/actions`, 'POST', { action: 'submit' });

  // Filter workbench by cncChannel
  const wbQz = await call('lead', '/api/procurement/workbench?requestKind=cnc&cncChannel=quanzhou');
  assert.equal(wbQz.requests.length, 1);
  assert.equal(wbQz.requests[0].id, createdQz.request.id);
  assert.equal(wbQz.items[0].cncChannel, 'quanzhou');
  assert.equal(wbQz.items[0].meta.quanzhouDfm.status, 'fail');

  const wbInhouse = await call('lead', '/api/procurement/workbench?requestKind=cnc&cncChannel=inhouse');
  assert.equal(wbInhouse.requests.length, 1);
  assert.equal(wbInhouse.requests[0].id, createdInhouse.request.id);
  assert.equal(wbInhouse.items[0].cncChannel, 'inhouse');

  // Check Feishu notification outbox carries cncChannel & dfmFailCount
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const row = db.prepare('SELECT payload_json, message_text FROM pc_feishu_notifications WHERE request_id=? LIMIT 1').get(createdQz.request.id);
    assert.ok(row, 'Feishu outbox notification should be queued');
    const payload = JSON.parse(row.payload_json);
    assert.equal(payload.cncChannel, 'quanzhou');
    assert.equal(payload.dfmFailCount, 1);
    assert.match(row.message_text, /发铨洲加工/);
    assert.match(row.message_text, /不符合 6\.8 规则/);
  } finally {
    db.close();
  }

  // Single-item return preserves cncChannel and meta.quanzhouDfm on revision CNC request
  const ret = await call('lead', `/api/procurement/requests/${createdQz.request.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: createdQz.request.items[0].id,
    reason: '7.5mm 非标板厚请改 8mm 走 6.8 活动',
  });
  const revDetail = await call('member', `/api/procurement/requests/${ret.itemReturn.revisionId}`);
  assert.equal(revDetail.request.requestKind, 'cnc');
  assert.equal(revDetail.request.cncChannel, 'quanzhou');
  assert.equal(revDetail.request.items[0].meta.quanzhouDfm.failCount, 2);

  // Reports Excel & Word export succeed for CNC channel items
  const xlsx = await rawFetch('lead', '/api/procurement/reports/export?format=xlsx&requestKind=cnc');
  assert.equal(xlsx.status, 200);
  const docx = await rawFetch('lead', '/api/procurement/reports/export?format=docx&requestKind=cnc');
  assert.equal(docx.status, 200);
});
