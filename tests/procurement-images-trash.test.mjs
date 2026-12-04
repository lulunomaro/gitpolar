import { receivePhoto } from './warehouse-photo-fixture.mjs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync, strToU8 } from 'fflate';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
      return nextResolve('../backend/procurement-categories.mjs', context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  buildInspectorImageEntries,
  extractClipboardImages,
  renderInlinePhotoStage,
  renderSideImageGallery,
} = await import('../procurement/images.js');
const { renderBatchThumb, renderVisualThumb } = await import('../procurement/progress.js');

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGOUz3/NAANMcBY6BwA2TQF/LQ8p2QAAAABJRU5ErkJggg==',
  'base64'
);
const sampleJpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDEooor9DPkz//Z',
  'base64'
);
const sampleWebp = Buffer.from(
  'UklGRjwAAABXRUJQVlA4IDAAAADwAQCdASoEAAMAAUAmJaACdLoB+AAETAAA/u3O3/7g49g49g4/et/+fmd24v5zAAA=',
  'base64'
);
const sampleGif = Buffer.from(
  'R0lGODdhBAADAIEAAB9v6wAAAAAAAAAAACwAAAAABAADAAAICAABCBxIUGBAADs=',
  'base64'
);
const corruptJpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const corruptWebp = Buffer.concat([
  Buffer.from('RIFF'), Buffer.from([0x14, 0, 0, 0]), Buffer.from('WEBP'),
  Buffer.from('VP8 '), Buffer.from([0x04, 0, 0, 0, 0, 0, 0, 0]),
]);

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
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([
    once(child, 'message').then(([value]) => value),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);
  async function request(path, { method = 'GET', who, data, raw, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(who ? { Cookie: who.cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : raw,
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

test('clipboard image extraction and workbench inspector rendering helpers', () => {
  const fakePng = { name: 'image.png', type: 'image/png', size: 120 };
  const clipboardWithScreenshot = {
    getData: () => '',
    items: [{ kind: 'file', getAsFile: () => fakePng }],
    files: [fakePng],
  };
  const textInput = {
    matches: () => true,
    closest: () => null,
    isContentEditable: false,
  };
  // Screenshot paste inside a text input (no text/plain) extracts image once (not duplicated from items + files)
  assert.deepEqual(extractClipboardImages(clipboardWithScreenshot, textInput), [fakePng]);

  // Excel cell copy (has text/plain + image bitmap) inside a text input does NOT intercept text paste (even whitespace/tabs)
  const excelClipboard = {
    getData: type => (type === 'text/plain' ? 'M3螺钉\t20' : ''),
    items: [{ kind: 'file', getAsFile: () => fakePng }],
    files: [fakePng],
  };
  assert.deepEqual(extractClipboardImages(excelClipboard, textInput), []);
  const excelTabOnlyClipboard = {
    getData: type => (type === 'text/plain' ? '\t\n' : ''),
    items: [{ kind: 'file', getAsFile: () => fakePng }],
    files: [fakePng],
  };
  assert.deepEqual(extractClipboardImages(excelTabOnlyClipboard, textInput), []);

  // Inside dropzone, even text+image clipboard extracts image
  const dropzoneTarget = {
    matches: () => false,
    closest: sel => (sel === '[data-image-dropzone]' ? {} : null),
    isContentEditable: false,
  };
  assert.deepEqual(extractClipboardImages(excelClipboard, dropzoneTarget), [fakePng]);

  // Workbench inspector entries combine item images, request images, and receipt photo cleanly
  const item = {
    id: 'it-1',
    name: '达妙开发板',
    images: [{ id: 'img-a', name: '淘宝截图.png' }],
  };
  const parentReq = {
    id: 'req-1',
    images: [{ id: 'img-b', name: '整单清单.jpg' }],
    itemReceipts: { 'it-1': { receiptId: 'rec-1', hasPhoto: true } },
  };
  const entries = buildInspectorImageEntries({ item, parentReq, fileUrl: id => `/api/procurement/files/${id}` });
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(e => e.tag), ['物料附图', '采购单附图', '入库实拍']);
  const stageHtml = renderInlinePhotoStage(entries, 0, { esc: String, icon: () => '', targetAttr: 'data-pc-img' });
  assert.match(stageHtml, /\/api\/procurement\/files\/img-a/);
  assert.match(stageHtml, /物料附图 · 1\/3/);
  const galleryHtml = renderSideImageGallery(entries, { esc: String, icon: () => '', zoomAttr: 'data-pc-img-zoom' });
  assert.match(galleryHtml, /淘宝截图\.png/);
  assert.match(galleryHtml, /整单清单\.jpg/);
  const thumbHtml = renderVisualThumb(item, { esc: String });
  assert.match(thumbHtml, /\/api\/procurement\/files\/img-a/);
  const batchHtml = renderBatchThumb({ itemCount: 2, title: '电控采购', coverImage: { id: 'img-b' } }, { esc: String });
  assert.match(batchHtml, /\/api\/procurement\/files\/img-b/);
});

test('procurement reference images end-to-end and recycle bin (revoke, supersede, restore, manual delete, 30-day purge)', { timeout: 60000 }, async t => {
  const ssdDir = await mkdtemp(join(tmpdir(), 'gitpolar-img-ssd-'));
  const hddDir = await mkdtemp(join(tmpdir(), 'gitpolar-img-hdd-'));
  let activeServer = null;
  t.after(async () => {
    if (activeServer) await activeServer.stop();
    await rm(ssdDir, { recursive: true, force: true });
    await rm(hddDir, { recursive: true, force: true });
  });

  let server = (activeServer = await startFixture({ ssdDir, hddDir }));
  const password = 'images-trash-password';
  const setup = await server.request('/api/setup', { method: 'POST', data: { username: 'pm', name: '管理员', password } });
  const pm = { ...ok(setup, 201).user, cookie: setup.cookie };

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

  const member = await createRoleUser('member1', '组员甲', 'mechanical', 'member');
  const peer = await createRoleUser('peer1', '无关组员乙', 'mechanical', 'member');
  const lead = await createRoleUser('lead1', '机械组长', 'mechanical', 'lead');
  const chief = await createRoleUser('chief1', '采购负责人', null, null);
  ok(await server.pc('/chief', { method: 'PUT', who: pm, data: { userId: chief.id } }));

  let img1, img2, img3, stepFile, req1;

  await t.test('validates image magic bytes, stores on HDD, serves inline/download with strict auth', async () => {
    // Reject bad formats / fake bytes / corrupt images / SVG / non-image kind
    assert.equal((await server.pc('/files?name=evil.svg&kind=image', { method: 'POST', who: member, raw: Buffer.from('<svg></svg>') })).status, 400);
    assert.equal((await server.pc('/files?name=fake.png&kind=image', { method: 'POST', who: member, raw: Buffer.from('not-a-png-file') })).status, 400);
    assert.equal((await server.pc('/files?name=truncated.png&kind=image', { method: 'POST', who: member, raw: samplePng.subarray(0, 30) })).status, 400);
    assert.equal((await server.pc('/files?name=corrupt.jpg&kind=image', { method: 'POST', who: member, raw: corruptJpeg })).status, 400);
    assert.equal((await server.pc('/files?name=corrupt.webp&kind=image', { method: 'POST', who: member, raw: corruptWebp })).status, 400);
    assert.equal((await server.pc('/files?name=photo.png', { method: 'POST', who: member, raw: samplePng })).status, 400);

    // Valid PNG, JPEG, WebP, GIF uploads (including extension normalization when PNG bytes are named .jpg)
    img1 = ok(await server.pc('/files?name=截图_电机.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    img2 = ok(await server.pc('/files?name=sku_ref.jpg&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    img3 = ok(await server.pc('/files?name=order_cart.webp&kind=image', { method: 'POST', who: member, raw: sampleWebp }), 201).file;
    const jpegFile = ok(await server.pc('/files?name=board.jpeg&kind=image', { method: 'POST', who: member, raw: sampleJpeg }), 201).file;
    const gifFile = ok(await server.pc('/files?name=anim.gif&kind=image', { method: 'POST', who: member, raw: sampleGif }), 201).file;
    stepFile = ok(await server.pc('/files?name=arm-bracket.step', { method: 'POST', who: member, raw: strToU8('ISO-10303-21; arm;') }), 201).file;

    assert.equal(img1.mimeType, 'image/png');
    assert.equal(img2.mimeType, 'image/png');
    assert.ok(img2.name.endsWith('.png'), `expected normalized .png name, got ${img2.name}`);
    assert.equal(img3.mimeType, 'image/webp');
    assert.equal(jpegFile.mimeType, 'image/jpeg');
    assert.equal(gifFile.mimeType, 'image/gif');
    assert.ok(existsSync(join(hddDir, 'procurement', 'files', img1.id)));
    assert.ok(!existsSync(join(ssdDir, 'procurement')));

    // Inline serving vs download serving
    const inlineRes = await server.request(img1.url, { who: member });
    assert.equal(inlineRes.status, 200);
    assert.equal(inlineRes.headers.get('content-type'), 'image/png');
    assert.match(inlineRes.headers.get('content-disposition'), /^inline;/);
    assert.deepEqual(inlineRes.value, samplePng);

    const dlRes = await server.request(`${img1.url}?download=1`, { who: member });
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition'), /^attachment;/);

    // Unauthorized peer cannot access
    assert.equal((await server.request(img1.url, { who: peer })).status, 404);
  });

  await t.test('images flow with procurement request to workbench, detail, progress-overview, export ZIP and stay immutable after submit', async () => {
    // Reject attaching image file into STEP slot, or STEP file into imageFileIds
    assert.equal((await server.pc('/requests', {
      method: 'POST', who: member,
      data: { teamId: 'mechanical', title: '错误槽位', items: [{ kind: 'machining', name: '误放图', quantity: 1, unit: '件', fileId: img1.id }] },
    })).status, 400);
    assert.equal((await server.pc('/requests', {
      method: 'POST', who: member,
      data: { teamId: 'mechanical', title: '错误槽位2', items: [{ kind: 'standard', name: '误放STEP', quantity: 1, unit: '件', imageFileIds: [stepFile.id] }] },
    })).status, 400);

    req1 = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '带图电控与加工联合采购单',
        notes: '请参考截图规格下单',
        imageFileIds: [img3.id],
        items: [
          {
            kind: 'standard',
            discipline: 'embedded',
            category: '开发板与模块',
            name: '达妙 DM-MC02 开发板',
            spec: '带散热片版本',
            quantity: 2,
            unit: '块',
            unitPriceCents: 18800,
            imageFileIds: [img1.id, img2.id],
          },
          {
            kind: 'machining',
            discipline: 'mechanical',
            category: 'CNC',
            name: '云台支架',
            material: '6061铝合金',
            quantity: 1,
            unit: '件',
            fileId: stepFile.id,
            imageFileIds: [img1.id],
          },
        ],
      },
    }), 201).request;

    assert.equal(req1.images.length, 1);
    assert.equal(req1.images[0].id, img3.id);
    assert.deepEqual(req1.items[0].imageFileIds, [img1.id, img2.id]);
    assert.deepEqual(req1.items[1].imageFileIds, [img1.id]);

    // Submit -> team lead & chief can view both item images and request images
    req1 = ok(await server.pc(`/requests/${req1.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } })).request;
    assert.equal((await server.request(img1.url, { who: lead })).status, 200);
    assert.equal((await server.request(img3.url, { who: chief })).status, 200);
    assert.equal((await server.request(img1.url, { who: peer })).status, 404);

    // Workbench exposes images for right-side inspector and batch cover
    const wb = ok(await server.pc('/workbench', { who: lead }));
    const boardRow = wb.items.find(it => it.name === '达妙 DM-MC02 开发板');
    assert.equal(boardRow.images.length, 2);
    assert.equal(boardRow.requestImages.length, 1);
    assert.equal(wb.requests[0].coverImage.id, img1.id);

    // Progress overview also exposes item images
    const prog = ok(await server.pc('/progress-overview', { who: lead }));
    assert.equal(prog.requests[0].items[0].images.length, 2);

    // Export ZIP includes both item images and request images
    const zipRes = await server.pc('/export', { method: 'POST', who: lead, data: { itemIds: [req1.items[0].id] } });
    assert.equal(zipRes.status, 200);
    const zipEntries = Object.keys(unzipSync(new Uint8Array(zipRes.value)));
    assert.ok(zipEntries.some(e => e.endsWith('截图_电机.png')), JSON.stringify(zipEntries));
    assert.ok(zipEntries.some(e => e.includes('采购单附图') && e.endsWith('order_cart.webp')), JSON.stringify(zipEntries));

    // Immutability triggers block direct DB mutation of images on submitted request
    const auditDb = new DatabaseSync(join(ssdDir, 'gitpolar.sqlite'));
    try {
      assert.throws(() => auditDb.prepare('DELETE FROM pc_item_images WHERE item_id=?').run(req1.items[0].id), /immutable/);
      assert.throws(() => auditDb.prepare('DELETE FROM pc_request_images WHERE request_id=?').run(req1.id), /immutable/);
    } finally {
      auditDb.close();
    }
  });

  await t.test('revoke moves order to recycle bin, hides from active views, and restore brings it back cleanly', async () => {
    // Unauthorized peer cannot revoke
    assert.equal((await server.pc(`/requests/${req1.id}/trash`, { method: 'POST', who: peer, data: { reason: '越权' } })).status, 404);
    // Cannot permanently delete an active request directly
    assert.equal((await server.pc(`/trash/${req1.id}`, { method: 'DELETE', who: member })).status, 409);

    // Applicant revokes submitted request -> enters recycle bin
    const trashed = ok(await server.pc(`/requests/${req1.id}/trash`, { method: 'POST', who: member, data: { reason: '临时调整数量' } })).request;
    assert.ok(trashed.trashedAt);
    assert.equal(trashed.trashType, 'withdraw');
    assert.equal(trashed.trashReason, '临时调整数量');
    assert.equal(trashed.remainingDays, 30);

    // Hidden from workbench, inbox, requests, progress-overview, and default detail endpoint (unless includeTrashed=1)
    assert.equal(ok(await server.pc('/workbench', { who: lead })).requests.length, 0);
    assert.equal(ok(await server.pc('/inbox', { who: lead })).requests.length, 0);
    assert.equal(ok(await server.pc('/progress-overview', { who: lead })).requests.length, 0);
    assert.equal((await server.pc(`/requests/${req1.id}`, { who: lead })).status, 404);
    assert.equal(ok(await server.pc(`/requests/${req1.id}?includeTrashed=1`, { who: lead })).request.id, req1.id);

    // Visible in recycle bin with exact count
    const trashList = ok(await server.pc('/trash', { who: member }));
    assert.equal(trashList.count, 1);
    assert.equal(trashList.requests[0].id, req1.id);
    assert.equal(trashList.requests[0].trashType, 'withdraw');
    assert.equal(trashList.requests[0].coverImage.id, img1.id);
    assert.equal(ok(await server.pc('/meta', { who: member })).trashCount, 1);

    // Cannot approve while in recycle bin
    assert.equal((await server.pc(`/requests/${req1.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } })).status, 404);

    // Restore from recycle bin -> back to submitted state and visible again
    const restored = ok(await server.pc(`/requests/${req1.id}/restore`, { method: 'POST', who: member, data: {} })).request;
    assert.equal(restored.trashedAt, null);
    assert.equal(restored.state, 'submitted');
    assert.equal(restored.events.at(-1).action, 'restore');
    assert.equal(ok(await server.pc('/workbench', { who: lead })).requests.length, 1);
    assert.equal(ok(await server.pc('/trash', { who: member })).count, 0);
  });

  await t.test('superseding an order moves the old order to recycle bin and manual delete cleans orphan files only', async () => {
    // Upload an exclusive image for the old order vs shared image reused in new order
    const exclusiveImg = ok(await server.pc('/files?name=only_old.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    const oldOrder = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '旧版采购单',
        imageFileIds: [exclusiveImg.id],
        items: [{ kind: 'standard', name: '旧螺钉', quantity: 5, unit: '颗', imageFileIds: [img2.id] }],
      },
    }), 201).request;
    ok(await server.pc(`/requests/${oldOrder.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } }));

    // Lead creates a new order superseding member's old order (reusing member's img2 via retained files!)
    const newOrder = ok(await server.pc('/requests', {
      method: 'POST',
      who: lead,
      data: {
        teamId: 'mechanical',
        title: '新版替代采购单',
        supersedesRequestId: oldOrder.id,
        items: [{ kind: 'standard', name: '新版螺钉', quantity: 20, unit: '颗', imageFileIds: [img2.id] }],
      },
    }), 201).request;
    assert.equal(newOrder.items[0].imageFileIds[0], img2.id);

    // Old order is now in recycle bin marked as 'superseded'
    // Private replacement draft created by lead must NOT leak its title/id to member, while lead sees it
    const memberTrashAfterSupersede = ok(await server.pc('/trash?type=superseded', { who: member }));
    assert.equal(memberTrashAfterSupersede.requests.length, 1);
    assert.equal(memberTrashAfterSupersede.requests[0].id, oldOrder.id);
    assert.equal(memberTrashAfterSupersede.requests[0].trashType, 'superseded');
    assert.equal(memberTrashAfterSupersede.requests[0].supersededById, null);
    assert.equal(memberTrashAfterSupersede.requests[0].supersededByTitle, null);
    const leadTrashAfterSupersede = ok(await server.pc('/trash?type=superseded', { who: lead }));
    assert.equal(leadTrashAfterSupersede.requests[0].supersededById, newOrder.id);
    assert.equal(leadTrashAfterSupersede.requests[0].supersededByTitle, '新版替代采购单');

    // Restoring oldOrder while replacement newOrder is still active converts oldOrder to 'draft' (no duplicate submitted!)
    const restoredWhileActive = ok(await server.pc(`/requests/${oldOrder.id}/restore`, { method: 'POST', who: member, data: {} }));
    assert.equal(restoredWhileActive.restoredAsDraft, true);
    assert.equal(restoredWhileActive.request.state, 'draft');
    // Put oldOrder back into recycle bin so we can verify manual delete + orphan cleanup
    ok(await server.pc(`/requests/${oldOrder.id}/trash`, { method: 'POST', who: member, data: { reason: '确认删旧单' } }));

    // Manual delete from recycle bin deletes oldOrder & exclusiveImg from HDD, but preserves shared img2!
    const delRes = ok(await server.pc(`/trash/${oldOrder.id}`, { method: 'DELETE', who: member }));
    assert.equal(delRes.deleted, true);
    assert.equal((await server.pc(`/requests/${oldOrder.id}?includeTrashed=1`, { who: member })).status, 404);
    assert.ok(!existsSync(join(hddDir, 'procurement', 'files', exclusiveImg.id)), 'orphan file should be unlinked from HDD');
    assert.ok(existsSync(join(hddDir, 'procurement', 'files', img2.id)), 'shared file must remain on HDD');
    assert.equal((await server.request(img2.url, { who: lead })).status, 200);
  });

  await t.test('codex review edge cases: cross-team block, version check, atomic submit+supersede, edit preserve images, lead supersede member draft, received block, expired restore block', async () => {
    // Create a second team (without a lead yet, then with a lead) for cross-team & atomic-submit tests
    ok(await server.pc('/teams', { method: 'POST', who: pm, data: { id: 'embedded', name: '电控组' } }), 201);
    const draftImg = ok(await server.pc('/files?name=draft_keep.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    const memberDraft = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '组员草稿待编辑',
        items: [{ kind: 'standard', name: '电容', quantity: 10, unit: '颗', imageFileIds: [draftImg.id] }],
      },
    }), 201).request;

    // Editing item while omitting imageFileIds preserves existing images; explicit [] clears them
    const editedKeep = ok(await server.pc(`/requests/${memberDraft.id}`, {
      method: 'PATCH',
      who: member,
      data: {
        items: [{ id: memberDraft.items[0].id, kind: 'standard', name: '电容', quantity: 25, unit: '颗' }],
      },
    })).request;
    assert.deepEqual(editedKeep.items[0].imageFileIds, [draftImg.id]);

    // Stale supersedesUpdatedAt returns 409 conflict
    assert.equal((await server.pc('/requests', {
      method: 'POST',
      who: lead,
      data: {
        teamId: 'mechanical',
        title: '过期版本顶单',
        supersedesRequestId: memberDraft.id,
        supersedesUpdatedAt: '2000-01-01T00:00:00.000Z',
        items: [{ kind: 'standard', name: '电容', quantity: 30, unit: '颗', imageFileIds: [draftImg.id] }],
      },
    })).status, 409);

    // Cross-team superseding is blocked (400) so attachments cannot be exfiltrated across teams
    assert.equal((await server.pc('/requests', {
      method: 'POST',
      who: lead,
      data: {
        teamId: 'embedded',
        title: '跨组顶单尝试',
        supersedesRequestId: memberDraft.id,
        items: [{ kind: 'standard', name: '电容', quantity: 30, unit: '颗', imageFileIds: [draftImg.id] }],
      },
    })).status, 400);

    // Team lead superseding member's own draft WITH member's image succeeds (no 409 self-conflict) AND atomic submit=true works
    const replacedAtomic = ok(await server.pc('/requests', {
      method: 'POST',
      who: lead,
      data: {
        teamId: 'mechanical',
        title: '组长原子重提并提交',
        supersedesRequestId: memberDraft.id,
        supersedesUpdatedAt: editedKeep.updatedAt,
        submitImmediately: true,
        items: [{ kind: 'standard', name: '电容升级版', quantity: 30, unit: '颗', imageFileIds: [draftImg.id] }],
      },
    }), 201).request;
    assert.equal(replacedAtomic.state, 'submitted');
    assert.deepEqual(replacedAtomic.items[0].imageFileIds, [draftImg.id]);
    assert.ok(ok(await server.pc(`/requests/${memberDraft.id}?includeTrashed=1`, { who: lead })).request.trashedAt);

    // Atomic submitImmediately=true rolls back completely (old order NOT trashed) when submit fails (no lead on embedded team)
    const embeddedDraft = ok(await server.pc('/requests', {
      method: 'POST',
      who: pm,
      data: { teamId: 'embedded', title: '无组长车组旧单', items: [{ kind: 'standard', name: '电阻', quantity: 5, unit: '颗' }] },
    }), 201).request;
    assert.equal((await server.pc('/requests', {
      method: 'POST',
      who: pm,
      data: {
        teamId: 'embedded',
        title: '原子提交失败测试',
        supersedesRequestId: embeddedDraft.id,
        submitImmediately: true,
        items: [{ kind: 'standard', name: '电阻', quantity: 8, unit: '颗' }],
      },
    })).status, 409);
    // Original order remains active (NOT trashed)
    assert.equal(ok(await server.pc(`/requests/${embeddedDraft.id}`, { who: pm })).request.trashedAt, null);

    // Received order cannot be trashed (409)
    const recvOrder = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: { teamId: 'mechanical', title: '确认到货防撤销单', items: [{ kind: 'standard', name: '轴承', quantity: 2, unit: '个' }] },
    }), 201).request;
    ok(await server.pc(`/requests/${recvOrder.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${recvOrder.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    ok(await server.pc(`/requests/${recvOrder.id}/actions`, { method: 'POST', who: chief, data: { action: 'chiefApprove' } }));
    ok(await server.pc(`/requests/${recvOrder.id}/actions`, { method: 'POST', who: member, data: { action: 'receive' } }));
    assert.equal((await server.pc(`/requests/${recvOrder.id}/trash`, { method: 'POST', who: chief, data: { reason: '尝试撤销已到货' } })).status, 409);
  });

  await t.test('30-day automatic cleanup purges expired trashed orders and keeps unexpired ones; stocked orders cannot be trashed', async () => {
    const expiredImg = ok(await server.pc('/files?name=expired.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    const expiredReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '31天前的撤销单',
        items: [{ kind: 'standard', name: '过期件', quantity: 1, unit: '件', imageFileIds: [expiredImg.id] }],
      },
    }), 201).request;
    const freshReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '10天前的撤销单',
        items: [{ kind: 'standard', name: '保留件', quantity: 1, unit: '件' }],
      },
    }), 201).request;
    ok(await server.pc(`/requests/${expiredReq.id}/trash`, { method: 'POST', who: member, data: { reason: '测试到期' } }));
    ok(await server.pc(`/requests/${freshReq.id}/trash`, { method: 'POST', who: member, data: { reason: '测试保留' } }));

    // Backdate expiredReq to 31 days ago and freshReq to 10 days ago
    const db = new DatabaseSync(join(ssdDir, 'gitpolar.sqlite'));
    try {
      const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare('UPDATE pc_requests SET trashed_at=? WHERE id=?').run(thirtyOneDaysAgo, expiredReq.id);
      db.prepare('UPDATE pc_requests SET trashed_at=? WHERE id=?').run(tenDaysAgo, freshReq.id);
    } finally {
      db.close();
    }

    // Expired trashed order cannot be restored even before /trash cleanup runs (410)
    assert.equal((await server.pc(`/requests/${expiredReq.id}/restore`, { method: 'POST', who: member, data: {} })).status, 410);

    // Accessing /trash triggers 30-day cleanup automatically
    const trashNow = ok(await server.pc('/trash', { who: member }));
    assert.ok(trashNow.requests.some(r => r.id === freshReq.id && r.remainingDays === 20));
    assert.ok(!trashNow.requests.some(r => r.id === expiredReq.id));
    assert.equal((await server.pc(`/requests/${expiredReq.id}?includeTrashed=1`, { who: member })).status, 404);
    assert.ok(!existsSync(join(hddDir, 'procurement', 'files', expiredImg.id)));

    // Stocked request cannot be moved to recycle bin
    ok(await server.pc(`/requests/${req1.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    ok(await server.pc(`/requests/${req1.id}/actions`, { method: 'POST', who: chief, data: { action: 'chiefApprove' } }));
    const wh = ok(await server.request('/api/warehouse', { who: member }));
    const targetLine = wh.pending.find(p => p.requestId === req1.id);
    assert.ok(targetLine);
    assert.equal((await receivePhoto(server, member.cookie, targetLine.id, 'A-01')).status, 201);
    assert.equal((await server.pc(`/requests/${req1.id}/trash`, { method: 'POST', who: chief, data: { reason: '尝试撤销已入库' } })).status, 409);
  });

  await t.test('Quanzhou full-return revision copies item & request images, moves empty parent to recycle bin, and protects parent from restore/delete while revision is active', async () => {
    const partImg = ok(await server.pc('/files?name=cnc_ref.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    const reqImg = ok(await server.pc('/files?name=cnc_order_ref.png&kind=image', { method: 'POST', who: member, raw: samplePng }), 201).file;
    const cncStep = ok(await server.pc('/files?name=single-cnc.step', { method: 'POST', who: member, raw: strToU8('ISO-10303-21; single;') }), 201).file;
    const singleReq = ok(await server.pc('/requests', {
      method: 'POST',
      who: member,
      data: {
        teamId: 'mechanical',
        title: '单件CNC报价测试单',
        imageFileIds: [reqImg.id],
        items: [{ kind: 'machining', category: 'CNC', name: '单件耳座', quantity: 1, unit: '件', fileId: cncStep.id, imageFileIds: [partImg.id] }],
      },
    }), 201).request;
    ok(await server.pc(`/requests/${singleReq.id}/actions`, { method: 'POST', who: member, data: { action: 'submit' } }));
    ok(await server.pc(`/requests/${singleReq.id}/actions`, { method: 'POST', who: lead, data: { action: 'approve' } }));
    const batch = ok(await server.pc('/quotes', { method: 'POST', who: chief, data: { itemIds: [singleReq.items[0].id] } }), 201).batch;
    const quoteRes = ok(await server.pc(`/quotes/${batch.id}/results`, {
      method: 'POST',
      who: chief,
      data: { returnIssues: true, results: [{ itemId: singleReq.items[0].id, expectedState: 'pending', reason: '非6.8件：壁厚过薄' }] },
    })).batch;
    const revId = quoteRes.lines[0].revisionId;
    assert.ok(revId);
    const revDetail = ok(await server.pc(`/requests/${revId}`, { who: member })).request;
    assert.deepEqual(revDetail.items[0].imageFileIds, [partImg.id]);
    assert.deepEqual(revDetail.imageFileIds, [reqImg.id]);
    assert.ok(revDetail.revisionOf);

    // Original single-item request is now automatically in recycle bin as 'superseded'
    const origDetail = ok(await server.pc(`/requests/${singleReq.id}?includeTrashed=1`, { who: member })).request;
    assert.ok(origDetail.trashedAt);
    assert.equal(origDetail.trashType, 'superseded');
    assert.equal(origDetail.supersededById, revId);

    // 0-active-item parent cannot be restored (409) and cannot be permanently deleted while child revision is active (409)
    assert.equal((await server.pc(`/requests/${singleReq.id}/restore`, { method: 'POST', who: member, data: {} })).status, 409);
    assert.equal((await server.pc(`/trash/${singleReq.id}`, { method: 'DELETE', who: member })).status, 409);
    // Child revision still keeps its revisionOf intact
    assert.ok(ok(await server.pc(`/requests/${revId}`, { who: member })).request.revisionOf);
  });
});
