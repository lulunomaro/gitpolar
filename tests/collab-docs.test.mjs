import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startCollabFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-collab-docs-'));
  const bulkDir = await mkdtemp(join(tmpdir(), 'gitpolar-collab-bulk-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      BULK_DATA_DIR: bulkDir,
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
    await rm(bulkDir, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);

  const cookies = {};
  async function call(user, path, { method = 'GET', data, rawBody, headers = {}, status = 200 } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: rawBody !== undefined ? rawBody : (data !== undefined ? JSON.stringify(data) : undefined),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    return { status: res.status, headers: res.headers, value, buf };
  }

  return { dir, bulkDir, origin, call };
}

test('collaborative docs & mechanical knowledge base supports rich docs, Qingflow-style sheets, revisions, images, and strict CSP (Issue #3)', { timeout: 60000 }, async t => {
  const { dir, bulkDir, origin, call } = await startCollabFixture(t);
  const password = 'collab-docs-test-pass';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '站长', password }, status: 201 });
  for (const [username, name, role] of [
    ['mech1', '王梓皓', 'reader'],
    ['elec1', '周寒初', 'reader'],
    ['guest1', '外部个人用户', 'reader'],
  ]) {
    await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 });
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Mark guest1 as personalOnly account (must not access internal team collab-docs)
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const guestId = db.prepare('SELECT id FROM users WHERE username=?').get('guest1').id;
    db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)')
      .run(guestId, 'ou_guest_cd_1', 'tenant_cd_1', new Date().toISOString());
  } finally {
    db.close();
  }

  // 1. Static assets served with strict style-src 'self' CSP and zero inline style="..." attributes
  for (const asset of ['/collab-docs/', '/collab-docs/app.js', '/collab-docs/styles.css']) {
    const res = await fetch(origin + asset);
    assert.equal(res.status, 200, asset);
    if (asset === '/collab-docs/') {
      assert.match(res.headers.get('content-security-policy') || '', /style-src 'self'/);
    }
  }
  const htmlSrc = await readFile(new URL('../collab-docs/index.html', import.meta.url), 'utf8');
  const appSrc = await readFile(new URL('../collab-docs/app.js', import.meta.url), 'utf8');
  assert.equal(/\sstyle\s*=/.test(htmlSrc), false, 'collab-docs/index.html must not contain inline style=');
  assert.equal(/\sstyle\s*=/.test(appSrc), false, 'collab-docs/app.js must not contain inline style=');

  // 2. Auth boundaries: unauthenticated rejected with 401; all logged-in accounts (including personalOnly) can browse collab-docs
  await call(null, '/api/collab-docs', { status: 401 });
  const guestWs = (await call('guest1', '/api/collab-docs')).value;
  assert.equal(guestWs.user.personalOnly, true);

  const mechSession = (await call('mech1', '/api/session')).value;
  assert.equal(mechSession.capabilities.collabDocs, true);

  // 3. Workspace discovery includes 机械组 space and mechanical templates
  const ws = (await call('mech1', '/api/collab-docs')).value;
  assert.ok(ws.spaces.includes('机械组'));
  assert.ok(ws.templates.some(tpl => tpl.id === 'mech_experience'));
  assert.ok(ws.templates.some(tpl => tpl.id === 'mech_sheet'));

  // 4. Upload PNG image to BULK_DATA_DIR/collab-docs and reject non-image bytes
  await call('mech1', '/api/collab-docs/images?name=bad.txt', {
    method: 'POST',
    rawBody: Buffer.from('not-an-image'),
    headers: { 'Content-Type': 'application/octet-stream' },
    status: 422,
  });

  // Minimal valid 1x1 PNG
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const uploaded = (await call('mech1', '/api/collab-docs/images?name=bearing-fit.png', {
    method: 'POST',
    rawBody: pngBytes,
    headers: { 'Content-Type': 'image/png' },
    status: 201,
  })).value.file;
  assert.equal(uploaded.mimeType, 'image/png');
  const bulkFileStat = await stat(join(bulkDir, 'collab-docs', `${uploaded.id}.png`));
  assert.equal(bulkFileStat.size, pngBytes.length);

  const fetchedImg = await call('elec1', uploaded.url);
  assert.equal(fetchedImg.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.compare(fetchedImg.buf, pngBytes), 0);

  // 5. Create Tencent-Docs-style rich Markdown experience doc + nested child doc
  const parentDoc = (await call('mech1', '/api/collab-docs', {
    method: 'POST',
    data: {
      templateId: 'mech_experience',
      spaceName: '机械组',
      title: '步兵云台俯仰轴轴承座公差与防松总结',
      vehicleTag: '步兵',
      tags: ['轴承配合', 'CNC', '防松'],
    },
    status: 201,
  })).value.doc;
  assert.equal(parentDoc.spaceName, '机械组');
  assert.equal(parentDoc.docType, 'doc');
  assert.equal(parentDoc.version, 1);

  const childDoc = (await call('mech1', '/api/collab-docs', {
    method: 'POST',
    data: {
      spaceName: '机械组',
      parentId: parentDoc.id,
      title: '附：拨弹盘整车装配检查单',
      docType: 'doc',
      contentMd: `## 上场前检查\n- [ ] 紧固螺丝已涂乐泰 243\n- [ ] 轴承轴向无旷量\n\n![配图](${uploaded.url})\n`,
    },
    status: 201,
  })).value.doc;
  assert.equal(childDoc.parentId, parentDoc.id);

  // Toggle interactive checklist item
  const toggled = (await call('elec1', `/api/collab-docs/${childDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'toggle_checkbox', checkboxIndex: 0, checked: true },
  })).value.doc;
  assert.equal(toggled.version, 2);
  assert.match(toggled.contentMd, /- \[x\] 紧固螺丝已涂乐泰 243/);

  // Optimistic concurrency conflict (409) when saving with stale expectedVersion
  await call('mech1', `/api/collab-docs/${childDoc.id}`, {
    method: 'PATCH',
    data: { expectedVersion: 1, contentMd: '过期覆盖内容' },
    status: 409,
  });

  // Co-edit with latest expectedVersion=2 -> v3, then inspect and restore v1 revision
  const updatedV3 = (await call('elec1', `/api/collab-docs/${childDoc.id}`, {
    method: 'PATCH',
    data: {
      expectedVersion: 2,
      contentMd: `${toggled.contentMd}\n> [!TIP] 电控联调补充：俯仰限位处预留 CAN 线束折弯半径 >= 25mm。\n`,
      summary: '补充线束走线避坑说明',
    },
  })).value.doc;
  assert.equal(updatedV3.version, 3);
  assert.equal(updatedV3.revisions.length, 3);

  const v1Rev = updatedV3.revisions.find(r => r.version === 1);
  const revDetail = (await call('mech1', `/api/collab-docs/${childDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'get_revision', revisionId: v1Rev.id },
  })).value.revision;
  assert.equal(revDetail.version, 1);

  const restoredV4 = (await call('mech1', `/api/collab-docs/${childDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'restore_revision', revisionId: v1Rev.id },
  })).value.doc;
  assert.equal(restoredV4.version, 4);
  assert.match(restoredV4.contentMd, /- \[ \] 紧固螺丝已涂乐泰 243/);

  // Presence & Comments
  const presence = (await call('elec1', `/api/collab-docs/${parentDoc.id}/presence`, {
    method: 'POST',
    data: { peerId: 'tab1', mode: 'editing' },
  })).value;
  assert.equal(presence.collaborators.length, 1);
  assert.equal(presence.collaborators[0].username, 'elec1');

  const commented = (await call('elec1', `/api/collab-docs/${parentDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'comment', body: '已按 H7 公差修改了云台轴承座图纸 @mech1' },
  })).value.doc;
  assert.equal(commented.comments.length, 1);

  // 6. Create Qingflow-style structured data sheet (`docType: 'sheet'`) and mutate rows/cells
  const sheetDoc = (await call('mech1', '/api/collab-docs', {
    method: 'POST',
    data: {
      templateId: 'mech_sheet',
      spaceName: '机械组',
      title: '机械组轴承与公差标准件经验台账',
      editScope: 'author_only',
    },
    status: 201,
  })).value.doc;
  assert.equal(sheetDoc.docType, 'sheet');
  assert.ok(sheetDoc.tableData.columns.length >= 4);
  const initialRowCount = sheetDoc.tableData.rows.length;

  // editScope = 'author_only' blocks other reader from mutating sheet
  await call('elec1', `/api/collab-docs/${sheetDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'sheet_add_row', cells: {} },
    status: 403,
  });

  // Author adds a row, updates a cell, and deletes a row
  const firstColId = sheetDoc.tableData.columns[0].id;
  const afterAdd = (await call('mech1', `/api/collab-docs/${sheetDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'sheet_add_row', cells: { [firstColId]: '交叉滚子轴承 RB3010' } },
  })).value.doc;
  assert.equal(afterAdd.tableData.rows.length, initialRowCount + 1);
  const addedRow = afterAdd.tableData.rows.at(-1);
  assert.equal(addedRow.cells[firstColId], '交叉滚子轴承 RB3010');

  const afterCellEdit = (await call('mech1', `/api/collab-docs/${sheetDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'sheet_update_cell', rowId: addedRow.id, colId: firstColId, value: '交叉滚子轴承 RB3010（云台主轴）' },
  })).value.doc;
  assert.equal(afterCellEdit.tableData.rows.at(-1).cells[firstColId], '交叉滚子轴承 RB3010（云台主轴）');

  const afterDel = (await call('mech1', `/api/collab-docs/${sheetDoc.id}/actions`, {
    method: 'POST',
    data: { action: 'sheet_delete_row', rowId: addedRow.id },
  })).value.doc;
  assert.equal(afterDel.tableData.rows.length, initialRowCount);
});
