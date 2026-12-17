import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const passPhoto = join(process.cwd(), 'tests', 'warehouse-ai-photo-pass.mjs');
const passCollage = join(process.cwd(), 'tests', 'warehouse-ai-collage-pass.mjs');
const fakePhoto = Buffer.from('fixture-photo');

async function launch(directory, aiKey = 'fixture-key', baseUrl = '') {
  const child = fork(new URL('./warehouse-ai-fixture.mjs', import.meta.url), [], { execArgv: [], silent: true, windowsHide: true, env: { ...process.env, DATA_DIR: directory, BULK_DATA_DIR: directory, WAREHOUSE_AI_API_KEY: aiKey, OPENCODE_API_KEY: '', WAREHOUSE_AI_BASE_URL: baseUrl, GITPOLAR_ALBUM_PYTHON: process.execPath, GITPOLAR_WAREHOUSE_PHOTO_SCRIPT: passPhoto, GITPOLAR_WAREHOUSE_AI_PHOTO_SCRIPT: passPhoto, GITPOLAR_WAREHOUSE_AI_COLLAGE_SCRIPT: passCollage } });
  let logs = ''; child.stderr.on('data', chunk => { logs += chunk; }); child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([once(child, 'message').then(([value]) => value), exited.then(([code]) => { throw new Error(`fixture exited ${code}: ${logs}`); })]);
  return { origin, child, logs: () => logs, stop: async () => { if (child.connected) child.send('stop'); await exited; } };
}

async function request(server, path, { method = 'GET', cookie = '', body, type = 'application/json' } = {}) {
  const response = await fetch(server.origin + path, { method, headers: { Origin: server.origin, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}) }, body });
  return { response, data: await response.json().catch(() => null) };
}

test('warehouse AI uses a zero-tool two-image request, filters output, serves CAD thumbs and batch receives', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-warehouse-ai-'));
  const seen = [];
  const mock = createServer(async (req, res) => {
    const body = []; for await (const chunk of req) body.push(chunk);
    const parsed = JSON.parse(Buffer.concat(body)); seen.push({ headers: req.headers, body: parsed });
    const itemIds = ['plate-1', 'plate-2'];
    const express = seen.length > 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const result = express ? { sceneType: 'fastener_box', summary: '一箱标准件', extracted: { trackingNumbers: ['SF1234567890'], specs: ['M3×12', '12.9级'], keywords: ['DIN912'], estimatedCount: 200, ocrText: 'M3x12 12.9级内六角螺丝 200颗 SF1234567890' }, detectedItems: [], matches: [] } : { sceneType: 'carbon_plate_table', summary: '<img onerror=x>', extracted: { trackingNumbers: [], specs: ['158×158×4mm'], keywords: ['碳纤维'], estimatedCount: 2, ocrText: '桌面照片' }, detectedItems: [{ position: '左上', observedCount: 1, shapeNote: '细长孔阵', matchedRef: 'C1', itemId: '', confidence: 1.4 }, { position: '中央', observedCount: 1, shapeNote: '圆盘大孔', matchedRef: 'C2', itemId: '', confidence: .91 }, { position: '危险', observedCount: 999, itemId: 'forged-id', confidence: 9, reason: '<script>' }], matches: [{ itemId: '', confidence: 1.4, autoSelect: true, observedCount: 1, positionHint: '左上', matchedRef: 'C1', reason: '厚4' }, { itemId: '', confidence: .91, autoSelect: true, observedCount: 1, positionHint: '中央', matchedRef: 'C2', reason: '圆盘' }, { itemId: 'forged-id', confidence: 1 }] };
    res.end(JSON.stringify({ choices: [{ message: { reasoning_content: 'reasoning', content: JSON.stringify(result) } }] }));
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const server = await launch(directory, 'fixture-key', `http://127.0.0.1:${mock.address().port}`);
  const baseUrl = `http://127.0.0.1:${mock.address().port}`;
  const db = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
  t.after(async () => { db.close(); await server.stop(); await new Promise(done => mock.close(done)); await rm(directory, { recursive: true, force: true }); });
  const setup = await request(server, '/api/setup', { method: 'POST', body: JSON.stringify({ username: 'keeper', name: '库管', password: 'test-password' }) });
  assert.equal(setup.response.status, 201); const cookie = setup.response.headers.get('set-cookie').split(';')[0]; const userId = setup.data.user.id;
  server.child.send({ seed: { userId, items: [{ id: 'plate-1', ordinal: 0, kind: 'machining', name: '细长碳板', spec: '158×40×4', material: '碳纤维', process: 'CNC', quantity: 1, unit: '块', fileId: 'cad-1', dimensions: '158.51,40.00,4.00' }, { id: 'plate-2', ordinal: 1, kind: 'machining', name: '圆盘碳板', spec: '直径80×4', material: '碳纤维', process: 'CNC', quantity: 1, unit: '块', fileId: 'cad-2', dimensions: '80.00,80.00,4.00' }, { id: 'plate-3', ordinal: 2, kind: 'machining', name: '第三块碳板', spec: '200×100×6', material: '碳纤维', process: 'CNC', quantity: 1, unit: '块', fileId: 'cad-3', dimensions: '200.00,100.00,6.00' }, { id: 'bolt-1', ordinal: 3, kind: 'standard', name: '内六角螺丝', spec: 'M3×12 12.9级 DIN912', quantity: 200, unit: '颗' }] } });
  const seeded = await once(server.child, 'message'); assert.equal(seeded[0]?.seedError, undefined, seeded[0]?.seedError);
  const list = await request(server, '/api/warehouse', { cookie }); assert.equal(list.response.status, 200); assert.equal(list.data.pending.length, 4); assert.equal(list.data.pending[0].fileDimensions.length > 0, true);
  const thumb = await fetch(server.origin + '/api/warehouse/pending/plate-1/thumb', { headers: { Cookie: cookie } }); assert.equal(thumb.status, 200); assert.equal(thumb.headers.get('content-type'), 'image/png');
  const ai = await request(server, '/api/warehouse/ai-recognize?mode=carbon&teamId=mechanical', { method: 'POST', cookie, body: fakePhoto, type: 'image/jpeg' }); assert.equal(ai.response.status, 200, `${JSON.stringify(ai.data)}\n${server.logs()}`); assert.equal(ai.data.usedCadCollage, true); assert.equal(ai.data.cadRefCount, 3); assert.equal(ai.data.matches.length, 2); assert.equal(ai.data.matches[0].positionHint, '左上'); assert.equal(ai.data.matches[0].fileDimensions, '158.51,40.00,4.00'); assert.equal(ai.data.detectedItems.some(item => item.itemId === 'forged-id'), false); assert.ok(ai.data.summary.includes('<img onerror=x>'));
  assert.equal(seen.length, 1); assert.equal(seen[0].body.tools, undefined); assert.equal(seen[0].body.functions, undefined); assert.equal(seen[0].headers.authorization, 'Bearer fixture-key'); assert.match(seen[0].headers['x-opencode-session'], /^ses_gitpolar_[0-9a-f]{20}$/); assert.equal(seen[0].headers['user-agent'], 'opencode/1.2.0'); assert.equal(seen[0].body.messages[1].content.filter(part => part.type === 'image_url').length, 2);
  const expressResult = await request(server, '/api/warehouse/ai-recognize?mode=express', { method: 'POST', cookie, body: fakePhoto, type: 'image/jpeg' }); assert.equal(expressResult.response.status, 200); assert.equal(expressResult.data.sceneType, 'fastener_box'); assert.equal(expressResult.data.matches.some(item => item.itemId === 'bolt-1' && item.confidence === 0.99), true); assert.deepEqual(expressResult.data.extracted.trackingNumbers, ['SF1234567890']);
  const batch = await request(server, '/api/warehouse/pending/batch-receive?itemIds=plate-1,plate-2,plate-1&location=A-01', { method: 'POST', cookie, body: fakePhoto, type: 'image/jpeg' }); assert.equal(batch.response.status, 201); assert.equal(batch.data.received.length, 2); assert.equal(batch.data.skipped.length, 0); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pc_stock_receipts').get().n, 2); assert.equal(db.prepare("SELECT state FROM pc_requests WHERE id='request-ai-fixture'").get().state, 'ordered');
  const second = await request(server, '/api/warehouse/pending/batch-receive?itemIds=plate-1,plate-3,bolt-1&location=A-02', { method: 'POST', cookie, body: fakePhoto, type: 'image/jpeg' }); assert.equal(second.response.status, 201); assert.equal(second.data.received.length, 2); assert.equal(second.data.skipped.length, 1); assert.equal(db.prepare("SELECT state FROM pc_requests WHERE id='request-ai-fixture'").get().state, 'stocked');
  void baseUrl;
});

test('warehouse AI gracefully returns 503 without an API key', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-warehouse-ai-no-key-')); const server = await launch(directory, '');
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  const setup = await request(server, '/api/setup', { method: 'POST', body: JSON.stringify({ username: 'keeper', name: '库管', password: 'test-password' }) });
  const cookie = setup.response.headers.get('set-cookie').split(';')[0]; const result = await request(server, '/api/warehouse/ai-recognize', { method: 'POST', cookie, body: fakePhoto, type: 'image/jpeg' }); assert.equal(result.response.status, 503, JSON.stringify(result.data));
});
