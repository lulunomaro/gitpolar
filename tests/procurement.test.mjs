import { receivePhoto } from './warehouse-photo-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { registerHooks } from 'node:module';
import { unzipSync } from 'fflate';

const password = 'procurement-integration-test-only';
const base = '/api/procurement';
const mechanical = 'mechanical';
const electronics = 'electronics';

async function launch(directory) {
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [], silent: true, windowsHide: true,
    env: {...process.env, DATA_DIR: directory, WORKSPACE_NAME: 'polar-lab', GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '', FEISHU_APP_ID: '', FEISHU_APP_SECRET: ''}
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const origin = await Promise.race([
    once(child, 'message').then(([url]) => url),
    exited.then(([code]) => { throw new Error(`Procurement fixture exited (${code}). ${logs}`); })
  ]);
  return {
    origin,
    checkWarehouse: async id => {
      const result = once(child, 'message');
      child.send({checkWarehouseFor: id});
      return (await result)[0];
    },
    stop: async () => { if (child.connected) child.send('stop'); await exited; }
  };
}

async function http(server, path, {method = 'GET', who, input, raw, headers = {}} = {}) {
  const resp = await fetch(server.origin + path, {
    method, headers: {Origin: server.origin, ...(who && {cookie: who.cookie}),
      ...(input !== undefined && {'Content-Type': 'application/json'}), ...headers},
    body: input !== undefined ? JSON.stringify(input) : raw,
    ...(raw instanceof Readable && {duplex: 'half'})
  });
  const value = resp.headers.get('content-type')?.startsWith('application/json')
    ? await resp.json() : Buffer.from(await resp.arrayBuffer());
  return {status: resp.status, value, headers: resp.headers, cookie: resp.headers.get('set-cookie')?.split(';')[0]};
}

function expect(result, status = 200) {
  assert.equal(result.status, status, JSON.stringify(result.value?.error ?? result.status));
  return result.value;
}

test('procurement from cart to warehouse with real HTTP, sessions, SQLite and streamed files', {timeout: 120_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-procurement-'));
  const workers = [];
  let probeHits = 0;
  const probe = createServer((req, res) => { probeHits++; res.writeHead(204).end(); });
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  let auditDb;
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.stop()));
    await new Promise(done => probe.close(done));
    auditDb?.close();
    const path = resolve(directory);
    assert.equal(dirname(path), resolve(tmpdir()));
    assert.ok(basename(path).startsWith('gitpolar-procurement-'));
    await rm(path, {recursive: true, force: true});
  });
  let server = await launch(directory);
  workers.push(server);
  const api = (path, who, options = {}) => http(server, base + path, {who, ...options});
  const get = async (path, who, status = 200) => expect(await api(path, who), status);
  const post = async (path, who, input, status = 200) => expect(await api(path, who, {method: 'POST', input}), status);
  const patch = async (id, who, input, status = 200) => expect(await api(`/requests/${id}`, who, {method: 'PATCH', input}), status);
  const act = async (id, who, action, fields = {}, status = 200) => post(`/requests/${id}/actions`, who, {action, ...fields}, status);
  const assign = async (target, teamId, role, who = pm, status = 200) => expect(await api('/assignments', who, {
    method: 'PUT', input: {userId: target.id, teamId, role}
  }), status);
  const upload = async (who, name, raw, status = 201) => expect(await api(`/files?name=${encodeURIComponent(name)}`, who, {method: 'POST', raw}), status).file;
  const create = async (who, items, fields = {}, status = 201) => post('/requests', who, {
    title: '装配工位采购', teamId: mechanical, items, ...fields
  }, status);
  const account = async (username, name, role) => {
    const created = expect(await http(server, '/api/users', {who: pm, method: 'POST', input: {username, name, role, password}}), 201).user;
    const result = await http(server, '/api/login', {method: 'POST', input: {username, password}});
    expect(result);
    return {...created, cookie: result.cookie};
  };

  const setup = await http(server, '/api/setup', {method: 'POST', input: {username: 'manager', name: '项管', password}});
  const pm = {...expect(setup, 201).user, cookie: setup.cookie};
  const member = await account('member', '机械申请人', 'reader');
  const peer = await account('peer', '同组组员', 'writer');
  const lead = await account('lead', '机械组长', 'reader');
  const otherLead = await account('elead', '电气组长', 'writer');
  const buyer = await account('buyer', '采购员', 'reader');
  const keeper = await account('keeper', '库管', 'reader');
  const shopUrl = `http://127.0.0.1:${probe.address().port}/shop?sku=M3%2A8`;
  const standard = {kind: 'standard', name: '内六角螺钉', spec: 'M3×8', quantity: 10, unit: '颗', unitPriceCents: 25, url: shopUrl};
  const annotation = {meshIndex: 0, faceIndex: 13, thread: 'M3×0.5', depthMm: 5.5, through: false, point: [0, -1.25, 3]};
  const modelBytes = Buffer.from('ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n');
  const drawingBytes = Buffer.from([0x41, 0x43, 0x31, 0x30, 0x33, 0x32, 0x00, 0xff]);
  let model, drawing, machining, requestId, finalRequest;
  auditDb = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
  auditDb.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');

  await t.test('team delegation, verified membership and Git-independent role checks', async () => {
    for (const path of ['/meta', '/requests', '/inventory']) await get(path, null, 401);
    const initial = await get('/meta', member);
    assert.equal(initial.projectManager, false);
    assert.deepEqual(initial.users, []);
    assert.deepEqual(initial.myRoles, []);
    assert.deepEqual(initial.teams, [{id: mechanical, name: '机械组'}]);
    const team = {id: electronics, name: '电气组'};
    await post('/teams', lead, team, 403);
    assert.deepEqual(await post('/teams', pm, team, 201), {team});
    await post('/teams', pm, team, 409);
    await assign(lead, mechanical, 'lead', member, 403);
    await assign(member, mechanical, 'member');
    await assign(peer, mechanical, 'member');
    await assign(pm, mechanical, 'member');
    await assign(pm, electronics, 'member');
    await assign(lead, mechanical, 'lead');
    await assign(otherLead, electronics, 'lead');
    await assign(buyer, electronics, 'buyer');
    await assign(keeper, electronics, 'member');
    await assign(keeper, electronics, 'storekeeper');
    await assign(keeper, electronics, 'projectManager', pm, 400);
    const meta = await get('/meta', pm);
    assert.equal(meta.projectManager, true);
    assert.equal(meta.users.length, 7);
    assert.equal(meta.assignments.filter(a => a.userId === keeper.id).length, 1);
    assert.deepEqual((await get('/meta', keeper)).myRoles, [{teamId: electronics, role: 'storekeeper'}]);
    for (const [who, allowed] of [[pm, true], [keeper, true], [buyer, false], [lead, false], [null, false]]) {
      assert.equal(await server.checkWarehouse(who?.id ?? -1), allowed);
    }
    await create(member, [standard], {teamId: electronics}, 403);
    await create(member, [standard], {teamId: 'missing-team'}, 403);
    expect(await api('/requests', member, {method: 'POST', input: {title: '跨站请求'}, headers: {origin: 'https://other.invalid'}}), 403);
    const token = expect(await http(server, '/api/tokens', {method: 'POST', who: member, input: {name: 'procurement-test'}}), 201).token;
    const result = expect(await api('/requests', null, {method: 'POST', input: {title: 'Token 草稿', teamId: mechanical, items: [standard]},
      headers: {authorization: `Bearer ${token}`, origin: ''}}), 201);
    assert.equal(result.request.applicantId, member.id);
  });

  await t.test('raw STEP/DWG uploads, file ownership and validated face annotations', async () => {
    await upload(null, 'plate.step', modelBytes, 401);
    await upload(member, '../plate.step', modelBytes, 400);
    await upload(member, '..\\part.STP', modelBytes, 400);
    await upload(member, 'plate.zip', modelBytes, 400);
    await upload(member, 'plate.step', Buffer.alloc(0), 400);
    model = await upload(member, "支撑板 (A's).STEP", modelBytes);
    drawing = await upload(member, '支撑板图.DwG', drawingBytes);
    assert.equal(model.name, "支撑板 (A's).STEP");
    assert.equal(model.size, modelBytes.length);
    assert.equal(model.sha256, createHash('sha256').update(modelBytes).digest('hex'));
    const dir = join(directory, 'procurement', 'files');
    assert.deepEqual((await readdir(dir)).sort(), [model.id, drawing.id].sort());
    assert.deepEqual(await readFile(join(dir, model.id)), modelBytes);
    const downloaded = await http(server, model.url, {who: member});
    assert.deepEqual(expect(downloaded), modelBytes);
    assert.match(downloaded.headers.get('content-disposition'), /attachment; filename\*=UTF-8''.*%27/);
    expect(await http(server, model.url), 401);
    expect(await http(server, model.url, {who: lead}), 404);
    machining = {kind: 'machining', name: '支撑板', spec: 'R2', material: '6061-T6', process: 'CNC',
      quantity: 2, unit: '块', unitPriceCents: 12550, fileId: model.id, drawingFileId: drawing.id, threads: [annotation]};
    const longSpec = '加工要求与孔备注'.repeat(130);
    assert.equal((await create(member, [{...machining, spec: longSpec}])).request.items[0].spec, longSpec);
    await create(peer, [machining], {}, 404);
    await create(member, [{...machining, fileId: null}], {}, 400);
    await create(member, [{...machining, fileId: drawing.id}], {}, 400);
    await create(member, [{...machining, drawingFileId: model.id}], {}, 400);
    for (const threads of [Array(201).fill(annotation), [{...annotation, meshIndex: -1}], [{...annotation, faceIndex: 1.5}],
      [{...annotation, thread: ''}], [{...annotation, through: 'false'}], [{...annotation, depthMm: 0}],
      [{...annotation, point: [0, 1]}], [{...annotation, point: [0, null, 2]}]]) {
      await create(member, [{...machining, threads}], {}, 400);
    }
    await create(member, [], {}, 400);
    for (const fields of [{url: 'javascript:noop'}, {url: 'file:///D:/price'}, {url: '/relative'}, {url: 'https://user:password@example.invalid'},
      {quantity: 0}, {quantity: '3'}, {quantity: 1_000_001}, {quantity: 1.5}, {unitPriceCents: -1}, {unitPriceCents: 0.5},
      {unitPriceCents: Number.MAX_SAFE_INTEGER, quantity: 2}]) {
      await create(member, [{...standard, ...fields}], {}, 400);
    }
    const {request} = await create(member, [standard, machining], {
      applicantId: pm.id, state: 'stocked', createdAt: '1990-01-01', notes: '装配前备料'
    });
    requestId = request.id;
    assert.equal(request.state, 'draft');
    assert.equal(request.applicantId, member.id);
    assert.equal(request.applicantName, member.name);
    assert.notEqual(request.createdAt, '1990-01-01');
    assert.equal(request.itemCount, 2);
    assert.equal(request.totalCents, 25350);
    assert.equal(request.items[0].url, shopUrl);
    assert.deepEqual(request.items[1].threads, [annotation]);
    await create(pm, [machining], {}, 409); // Explicitly privileged uploader access still respects other people's drafts.
    for (const who of [peer, otherLead, buyer, keeper]) {
      await get(`/requests/${requestId}`, who, 404);
      expect(await http(server, drawing.url, {who}), 404);
      assert.ok(!(await get('/requests', who)).requests.some(r => r.id === requestId));
    }
    const found = await get('/requests?q=' + encodeURIComponent('M3×8') + '&state=draft', lead);
    assert.ok(found.requests.some(r => r.id === requestId));
    assert.deepEqual(expect(await http(server,drawing.url,{who:lead})),drawingBytes);
    assert.deepEqual((await get('/requests?mine=1', lead)).requests, []);
    await patch(requestId, lead, {teamId: electronics}, 403);
    await patch(requestId, member, {teamId: electronics, title: '换组'}, 403);
    await patch(requestId, member, {title: '不应写入', items: [standard, {...standard, quantity: 0}]}, 400);
    const after = (await get(`/requests/${requestId}`, member)).request;
    assert.deepEqual(after, request);
    assert.equal(probeHits, 0);
  });

  await t.test('supplier selects tap depth without encoding a blind or through hole', async () => {
    const {meshIndex,faceIndex,point,thread} = annotation;
    const supplierTap = {meshIndex,faceIndex,point,thread,depthMode:'supplier'};
    const {request} = await create(member, [{...machining, threads:[supplierTap]}]);
    const item = (await get('/requests/'+request.id, member)).request.items[0];
    assert.deepEqual(item.threads,[supplierTap]);
    for (const extra of [{through:true},{depthMm:7},{depthMode:'guess'}]) {
      await patch(request.id, member, {items:[{...item,threads:[{...supplierTap,...extra}]}]}, 400);
    }
  });

  await t.test('reject with reason, edit and resubmit, then authorize each handoff', async () => {
    const id = requestId;
    const {request: edited} = await patch(id, member, {title: '十一月工位备料', notes: '支撑板配套螺钉'});
    assert.equal(edited.events.at(-1).action, 'edit');
    await act(id, member, 'approve', {}, 403);
    await act(id, pm, 'stock', {location: 'A-01'}, 409);
    assert.equal((await act(id, member, 'submit')).request.state, 'submitted');
    await act(id, member, 'submit', {}, 409);
    await patch(id, member, {items: [standard]}, 409);
    await act(id, otherLead, 'reject', {note: '跨组'}, 404);
    await act(id, lead, 'reject', {note: '   '}, 400);
    const rejected = (await act(id, lead, 'reject', {note: '请补充通孔规格'})).request;
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.events.at(-1).note, '请补充通孔规格');
    assert.equal(rejected.events.at(-1).actorName, lead.name);
    assert.equal(rejected.events.at(-1).adminOverride, false);
    const through = {...annotation, faceIndex: 18, through: true, depthMm: null};
    const revised = {...machining, threads: [annotation, through]};
    const fixed = (await patch(id, member, {items: [standard, revised, {...standard, quantity: 3}]})).request;
    assert.equal(fixed.totalCents, 25425);
    assert.equal(fixed.itemCount, 3);
    assert.deepEqual(fixed.items[1].threads, [annotation, through]);
    await act(id, member, 'submit');
    const approved = (await act(id, lead, 'approve', {note: '批准加工和采购'})).request;
    assert.equal(approved.state, 'approved');
    assert.deepEqual(approved.items, fixed.items);
    for (const who of [buyer, keeper]) {
      assert.deepEqual((await get(`/requests/${id}`, who)).request, approved);
      assert.deepEqual(expect(await http(server, drawing.url, {who})), drawingBytes);
      assert.deepEqual((await get('/requests?state=approved', who)).requests.map(r => r.id), [id]);
    }
    await get(`/requests/${id}`, peer, 404);
    await get(`/requests/${id}`, otherLead, 404);
    await patch(id, pm, {items: [standard]}, 409);
    await patch(id, member, {notes: '修改已批准内容'}, 409);
    await act(id, keeper, 'order', {orderReference: 'wrong'}, 403);
    await act(id, buyer, 'order', {supplier: '供应商'}, 400);
    assert.throws(() => auditDb.prepare('UPDATE pc_items SET quantity=1 WHERE request_id=?').run(id), /immutable/);
    const order = {orderReference: 'PO-LAB-27', trackingNumber: 'TRACK-01', supplier: '测试供应商'};
    const ordered = (await act(id, buyer, 'order', order)).request;
    for (const key of Object.keys(order)) assert.equal(ordered[key], order[key]);
    await act(id, keeper, 'stock', {location: 'A-01'}, 409);
    await act(id, otherLead, 'receive', {}, 404);
    await act(id, buyer, 'receive', {}, 403);
    assert.equal((await act(id, member, 'receive', {note: '清点齐全'})).request.state, 'received');
    await act(id, member, 'stock', {location: 'A-01'}, 409);
    const line = ordered.items[0].id;
    expect(await receivePhoto(server,null,line),401);
    expect(await receivePhoto(server,peer.cookie,line,'',Buffer.alloc(0)),400);
    expect(await receivePhoto(server,peer.cookie,line,'',Buffer.from('not a photo')),422);
    assert.deepEqual(await get('/inventory', member), {items: [], receipts: []});
  });

  await t.test('stock and receipt snapshots commit together, with one winner across two servers', async () => {
    const id = requestId;
    const before = (await get(`/requests/${id}`, member)).request;
    // 库存写入失败时，当次凭证、照片和流水须一起回滚。
    auditDb.exec(`CREATE TRIGGER test_receipt_failure BEFORE INSERT ON pc_inventory WHEN NEW.kind='machining'
      BEGIN SELECT RAISE(ABORT,'test stock failure'); END`);
    try { expect(await receivePhoto(server,peer.cookie,before.items.find(i=>i.kind==='machining').id,'A-01'),500); }
    finally { auditDb.exec('DROP TRIGGER test_receipt_failure'); }
    assert.deepEqual(await get('/inventory', peer), {items: [], receipts: []});
    assert.equal(auditDb.prepare('SELECT COUNT(*) AS n FROM warehouse_photos').get().n,0);
    const receiptDir = join(directory,'procurement','receipt-photos');
    assert.deepEqual(await readdir(receiptDir),[]);
    assert.equal(before.state, 'received');
    assert.equal(before.events.at(-1).action, 'receive');
    const second = await launch(directory);
    workers.push(second);
    const attempts = Array.from({length: 3}, (_,idx) => receivePhoto(idx % 2 ? server : second,peer.cookie,before.items[0].id,'A-01'));
    const answers = await Promise.all(attempts);
    assert.deepEqual(answers.map(v => v.status).sort(),[201,409,409]);
    const first = answers.find(answer => answer.status===201).value.receiptId;
    const proofPath = '/api/warehouse/receipts/'+first+'/photo';
    expect(await http(server,proofPath),401);
    const proof = await http(server,proofPath,{who:otherLead});
    assert.equal(proof.headers.get('content-type'),'image/jpeg');
    assert.equal(expect(proof).subarray(0,3).toString('hex'),'ffd8ff');
    const diskPhoto = await readFile(join(receiptDir, first + '.jpg'));
    assert.deepEqual(diskPhoto,expect(proof));
    assert.deepEqual(await readdir(receiptDir),[first + '.jpg']);
    assert.equal(auditDb.prepare('SELECT COUNT(*) AS n FROM warehouse_photos').get().n,0);
    // Older receipts can be opened before and after an upgrade.
    auditDb.prepare('DELETE FROM warehouse_photo_files WHERE receipt_id=?').run(first);
    auditDb.prepare('INSERT INTO warehouse_photos(receipt_id,jpeg) VALUES(?,?)').run(first,diskPhoto);
    assert.deepEqual(expect(await http(server,proofPath,{who:otherLead})),diskPhoto);
    const partial = expect(await http(server,'/api/warehouse',{who:peer}));
    assert.equal(partial.pending.length,2);assert.equal(partial.received.length,1);
    assert.equal(partial.received[0].actorName,peer.name);assert.equal(partial.received[0].hasPhoto,1);
    for (const item of before.items.slice(1)) expect(await receivePhoto(server,keeper.cookie,item.id,'A-01'),201);
    finalRequest = (await get(`/requests/${id}`, member)).request;
    assert.deepEqual(finalRequest.items, before.items);
    assert.equal(finalRequest.state, 'stocked');
    assert.deepEqual(finalRequest.events.map(event => event.action),
      ['create', 'edit', 'submit', 'reject', 'edit', 'submit', 'approve', 'order', 'receive', 'stockItem', 'stockItem', 'stockItem', 'stock']);
    assert.equal(finalRequest.events.at(-1).actorName, keeper.name);
    assert.ok(finalRequest.events.every(event => !event.adminOverride && Number.isFinite(Date.parse(event.createdAt))));
    const inventory = await get('/inventory', peer);
    assert.equal(inventory.receipts.length, 3);
    assert.equal(new Set(inventory.receipts.map(r => r.id)).size, 3);
    assert.ok(inventory.receipts.every(r => r.requestId === id && r.location === 'A-01' && [peer.name,keeper.name].includes(r.actorName) && r.feishuStatus === 'pending'));
    assert.deepEqual(inventory.items.map(i => [i.name, i.spec, i.unit, i.quantity]).sort(),
      [['内六角螺钉', 'M3×8', '颗', 13], ['支撑板', 'R2', '块', 2]].sort());
    const matches = await get('/inventory?q=' + encodeURIComponent('m3×8') + '&kind=standard', otherLead);
    assert.equal(matches.items.length, 1);
    assert.equal(matches.receipts.length, 2);
    assert.equal(matches.items[0].quantity, 13);
    assert.deepEqual(await get('/inventory?q=' + encodeURIComponent('%'), keeper), {items: [], receipts: []});
    assert.deepEqual(auditDb.prepare(`SELECT item_id FROM pc_stock_receipts WHERE request_id=? ORDER BY item_id`).all(id).map(r => r.item_id),
      finalRequest.items.map(i => i.id).sort());
    await act(id, pm, 'stock', {location: 'B-02'}, 409);
    await patch(id, pm, {items: [standard]}, 409);
    assert.throws(() => auditDb.prepare('UPDATE pc_events SET note=? WHERE request_id=?').run('改记录', id), /immutable/);
    assert.throws(() => auditDb.prepare('DELETE FROM pc_events WHERE request_id=?').run(id), /immutable/);
    assert.throws(() => auditDb.prepare('UPDATE pc_stock_receipts SET quantity=1 WHERE request_id=?').run(id), /immutable/);
    const receiptId = inventory.receipts[0].id;
    assert.deepEqual({...auditDb.prepare('SELECT feishu_record_id,feishu_error,feishu_synced_at FROM pc_stock_receipts WHERE id=?').get(receiptId)},
      {feishu_record_id: null, feishu_error: null, feishu_synced_at: null});
    // This is the worker's local DB contract. No Feishu requests are made by this fixture.
    auditDb.prepare("UPDATE pc_stock_receipts SET feishu_status='failed',feishu_error='fixture' WHERE id=?").run(receiptId);
    assert.equal((await get('/inventory', buyer)).receipts.find(r => r.id === receiptId).feishuStatus, 'failed');
    auditDb.prepare("UPDATE pc_stock_receipts SET feishu_status='synced',feishu_record_id='test-record',feishu_error=NULL,feishu_synced_at=? WHERE id=?")
      .run(new Date().toISOString(), receiptId);
    assert.equal((await get('/inventory', buyer)).receipts.find(r => r.id === receiptId).feishuStatus, 'synced');
    assert.equal(probeHits, 0);
  });

  await t.test('appointed team leads review their own requests; other applicants cannot self-approve', async () => {
    // A former lead remains a team member after the appointment is withdrawn.
    await assign(peer, mechanical, 'lead');
    await assign(peer, mechanical, 'member');
    const {request} = await create(lead, [standard]);
    assert.deepEqual(request.leads,[lead.name]);
    await act(request.id, lead, 'submit');
    assert.ok((await get('/inbox',lead)).requests.some(row=>row.id===request.id));
    assert.ok(!(await get('/inbox',peer)).requests.some(row=>row.id===request.id));
    await act(request.id, peer, 'approve', {}, 404);
    await act(request.id, pm, 'approve', {}, 403);
    const approved = (await act(request.id, lead, 'approve', {actorName:'其他用户'})).request;
    assert.equal(approved.events.at(-1).adminOverride, false);
    assert.equal(approved.events.at(-1).actorName, lead.name);
    await get(`/requests/${request.id}`, peer, 404);
    await act(request.id, buyer, 'order', {orderReference: 'PO-LAB-28'});
    const received = (await act(request.id, pm, 'receive')).request;
    assert.equal(received.events.at(-1).adminOverride, true);
    await assign(keeper, electronics, 'member');
    assert.equal(await server.checkWarehouse(keeper.id), false);
    await get(`/requests/${request.id}`, keeper, 404);
    await assign(keeper, electronics, 'storekeeper');
    expect(await receivePhoto(server,keeper.cookie,request.items[0].id,'B-02'),201);
    const found = await get('/inventory?q=' + encodeURIComponent('内六角螺钉'), member);
    assert.deepEqual(found.items.map(i => [i.location, i.quantity]), [['A-01', 13], ['B-02', 10]]);
    const self = (await create(pm, [standard], {teamId: electronics})).request;
    await act(self.id, pm, 'submit');
    await act(self.id, pm, 'approve', {}, 403);
    assert.equal((await act(self.id, otherLead, 'approve')).request.events.at(-1).actorName, otherLead.name);
  });

  await t.test('64 MiB streaming boundary including chunked uploads, rejected bodies leave no files', async () => {
    const limit = 64 * 1024 * 1024;
    const chunk = Buffer.alloc(256 * 1024, 0x5a);
    async function* blocks(oversize) {
      for (let size = 0; size < limit; size += chunk.length) yield chunk;
      if (oversize) yield Buffer.from([1]);
    }
    const extra = await upload(member, '模型.stp', Readable.from(blocks(false)));
    assert.equal(extra.size, limit);
    const dir = join(directory, 'procurement', 'files');
    const filenames = (await readdir(dir)).sort();
    await upload(member, 'too-large.step', Readable.from(blocks(true)), 413);
    const declared = await new Promise((done, reject) => {
      const req = httpRequest(server.origin + base + '/files?name=declared.step', {method: 'POST',
        headers: {origin: server.origin, cookie: member.cookie, 'content-length': String(limit + 1)}}, res => {
        res.resume(); done(res.statusCode);
      });
      req.on('error', reject); req.end();
    });
    assert.equal(declared, 413);
    assert.deepEqual((await readdir(dir)).sort(), filenames);
    assert.equal(auditDb.prepare('SELECT COUNT(*) AS n FROM pc_files').get().n, filenames.length);
  });

  await t.test('applicant retains manager-added attachments only within the same editable request', async () => {
    const supplied = await upload(pm, 'manager-supplied.step', modelBytes);
    const suppliedDrawing = await upload(pm, 'manager-supplied.dwg', drawingBytes);
    const draft = (await create(member, [standard], {title: '管理员代传附件'})).request;
    const line = {kind: 'machining', name: '代传加工件', spec: 'TEST', quantity: 2, unit: '件',
      fileId: supplied.id, drawingFileId: suppliedDrawing.id, threads: []};
    await patch(draft.id, pm, {items: [line]});
    const edited = (await patch(draft.id, member, {items: [{...line, quantity: 3}]})).request;
    assert.equal(edited.items[0].fileId, supplied.id);
    assert.equal(edited.items[0].drawingFileId, suppliedDrawing.id);
    assert.equal(edited.items[0].quantity, 3);
    assert.deepEqual(expect(await http(server, supplied.url, {who: member})), modelBytes);
    await create(member, [line], {title: '不得跨申请借用管理员附件'}, 404);
    const unrelated = await upload(pm, 'unrelated-private.step', modelBytes);
    await patch(draft.id, member, {items: [{...line, fileId: unrelated.id}]}, 404);
    assert.deepEqual((await get('/requests/' + draft.id, member)).request.items, edited.items);
  });

  await t.test('inventory overflow rolls back request state, audit event and every stock receipt', async () => {
    const line = {...standard, name: '库存精度上限测试', spec: 'MAX-SAFE', quantity: 1};
    const draft = (await create(member, [line], {title: '库存累加上限'})).request;
    await act(draft.id, member, 'submit');
    await act(draft.id, lead, 'approve');
    await act(draft.id, buyer, 'order', {orderReference: 'OVERFLOW-TEST'});
    const received = (await act(draft.id, member, 'receive')).request;
    auditDb.prepare('INSERT INTO pc_inventory(id,kind,name,spec,unit,location,quantity,updated_at,category) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('overflow-fixture', line.kind, line.name, line.spec, line.unit, 'LIMIT-TEST', Number.MAX_SAFE_INTEGER, new Date().toISOString(), '标准件');
    expect(await receivePhoto(server,keeper.cookie,draft.items[0].id,'LIMIT-TEST'),409);
    assert.deepEqual((await get('/requests/' + draft.id, member)).request, received);
    assert.equal(auditDb.prepare('SELECT COUNT(*) AS n FROM pc_stock_receipts WHERE request_id=?').get(draft.id).n, 0);
    assert.equal(auditDb.prepare('SELECT quantity FROM pc_inventory WHERE id=?').get('overflow-fixture').quantity, Number.MAX_SAFE_INTEGER);
    auditDb.prepare('DELETE FROM pc_inventory WHERE id=?').run('overflow-fixture');
  });

  await t.test('sessions, roles, attachments, history and stock survive closing both servers', async () => {
    const inventory = await get('/inventory', member);
    const roles = (await get('/meta', keeper)).myRoles;
    await Promise.all(workers.splice(0).map(worker => worker.stop()));
    auditDb.close(); auditDb = undefined;
    server = await launch(directory);
    workers.push(server);
    assert.deepEqual((await get(`/requests/${requestId}`, member)).request, finalRequest);
    assert.deepEqual(await get('/inventory', keeper), inventory);
    assert.deepEqual((await get('/meta', keeper)).myRoles, roles);
    assert.deepEqual(expect(await http(server, model.url, {who: buyer})), modelBytes);
    expect(await http(server, model.url, {who: otherLead}), 404);
    assert.equal(probeHits, 0);
  });
});

test('single-item notes across workbench/reports/exports/warehouse and single-item approval return workflow', {timeout: 90_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-procurement-notes-return-'));
  const server = await launch(directory);
  t.after(async () => {
    await server.stop();
    await rm(directory, {recursive: true, force: true, maxRetries: 3});
  });
  const pc = (who, path, method = 'GET', input) =>
    http(server, base + path, {who, method, ...(input !== undefined ? {input} : {})});

  const setupResp = await http(server, '/api/setup', {method: 'POST', input: {username: 'superadmin', name: '超管', password}});
  const superAdmin = {...expect(setupResp, 201).user, cookie: setupResp.cookie};
  const users = {};
  for (const [username, name, role] of [
    ['member', '机械申请人', 'reader'],
    ['lead', '机械组长', 'writer'],
    ['chief', '采购负责人', 'writer'],
    ['pmadmin', '普通项管', 'admin'],
  ]) {
    const created = expect(await http(server, '/api/users', {who: superAdmin, method: 'POST', input: {username, name, role, password}}), 201).user;
    const login = await http(server, '/api/login', {method: 'POST', input: {username, password}});
    expect(login);
    users[username] = {...created, cookie: login.cookie};
  }
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.member.id, teamId: mechanical, role: 'member'}));
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.lead.id, teamId: mechanical, role: 'lead'}));
  expect(await pc(superAdmin, '/chiefs', 'POST', {userId: users.chief.id}), 201);

  // 1. BOM paste import maps 单件备注 to item.note cleanly
  const pasted = expect(await pc(users.member, '/imports?format=paste', 'POST', {
    text: '名称\t规格\t单件备注\t数量\t单位\t单价\n导入轴承\t6704ZZ\t导入备注三号工位\t4\t个\t12.50',
  }), 201);
  assert.equal(pasted.items.length, 1);
  assert.equal(pasted.items[0].note, '导入备注三号工位');

  // 2. Create request with per-item notes, edit & verify clear works, then restore note
  const items = [
    {kind: 'standard', discipline: 'mechanical', name: '单件备注货品 A', spec: 'M3×12', note: 'A件发往三号工位', quantity: 2, unit: '颗', unitPriceCents: 150},
    {kind: 'standard', discipline: 'mechanical', name: '单件备注货品 B', spec: 'M4×16', note: 'B件需配套发黑垫片', quantity: 5, unit: '颗', unitPriceCents: 200},
  ];
  const created = expect(await pc(users.member, '/requests', 'POST', {title: '单件备注与退回测试单', teamId: mechanical, items}), 201).request;
  assert.equal(created.items[0].note, 'A件发往三号工位');
  assert.equal(created.items[1].note, 'B件需配套发黑垫片');

  const cleared = expect(await pc(users.member, `/requests/${created.id}`, 'PATCH', {
    items: [
      {...created.items[0], note: ''},
      created.items[1],
    ],
  })).request;
  assert.equal(cleared.items[0].note, '');
  const restoredNote = expect(await pc(users.member, `/requests/${created.id}`, 'PATCH', {
    items: [
      {...cleared.items[0], note: 'A件更新后备注'},
      cleared.items[1],
    ],
  })).request;
  assert.equal(restoredNote.items[0].note, 'A件更新后备注');

  // 3. Submit and check permission boundaries for returnItem
  expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'submit'}));
  assert.equal((await pc(users.chief, `/requests/${created.id}/actions`, 'POST', {action: 'returnItem', itemId: restoredNote.items[0].id, reason: '采购不能提前退'})).status, 403);
  assert.equal((await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'returnItem', itemId: restoredNote.items[0].id, reason: '申请人不能自退'})).status, 403);
  assert.equal((await pc(users.pmadmin, `/requests/${created.id}/actions`, 'POST', {action: 'returnItem', itemId: restoredNote.items[0].id, reason: '普通管理员不能代组长退'})).status, 403);

  // Workbench search finds items by 单件备注
  const wbSearch = expect(await pc(users.lead, `/workbench?q=${encodeURIComponent('配套发黑垫片')}`));
  assert.equal(wbSearch.items.length, 1);
  assert.equal(wbSearch.items[0].note, 'B件需配套发黑垫片');

  // 4. Lead returns item A individually; parent stays submitted with 1 active item (B) and 1 returned (A)
  const retRes = expect(await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: restoredNote.items[0].id,
    reason: 'A件长度需改为 M3×16',
  }));
  assert.equal(retRes.itemReturn.parentSuperseded, false);
  const parentAfter = retRes.request;
  assert.equal(parentAfter.state, 'submitted');
  assert.equal(parentAfter.activeItemCount, 1);
  assert.equal(parentAfter.returnedItemCount, 1);
  assert.equal(parentAfter.totalCents, 1000); // Only item B (5 * 200)
  const itemA = parentAfter.items.find(it => it.id === restoredNote.items[0].id);
  const itemB = parentAfter.items.find(it => it.id === restoredNote.items[1].id);
  assert.equal(itemA.returnReason, 'A件长度需改为 M3×16');
  assert.equal(itemA.returnActorName, '机械组长');
  assert.equal(itemA.returnSourceState, 'submitted');
  assert.equal(itemA.returnRevisionState, 'rejected');
  assert.equal(itemA.note, 'A件更新后备注');
  assert.ok(itemA.returnRevisionId);
  // Cannot return the same item twice
  assert.equal((await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'returnItem', itemId: itemA.id, reason: '重复退回'})).status, 409);

  // Check revision request created for item A
  const revReq = expect(await pc(users.member, `/requests/${itemA.returnRevisionId}`)).request;
  assert.equal(revReq.state, 'rejected');
  assert.equal(revReq.notes, ''); // notes not polluted by return reason
  assert.equal(revReq.returnedFrom.reason, 'A件长度需改为 M3×16');
  assert.equal(revReq.returnedFrom.actorName, '机械组长');
  assert.equal(revReq.returnedFrom.sourceState, 'submitted');
  assert.equal(revReq.returnedFrom.requestId, created.id);
  assert.equal(revReq.items.length, 1);
  assert.equal(revReq.items[0].note, 'A件更新后备注');

  // Applicant edits & resubmits revision request; parent reflects live revision state
  expect(await pc(users.member, `/requests/${revReq.id}`, 'PATCH', {
    items: [{...revReq.items[0], spec: 'M3×16', note: '已按组长要求改长'}],
  }));
  expect(await pc(users.member, `/requests/${revReq.id}/actions`, 'POST', {action: 'submit'}));
  const parentRefreshed = expect(await pc(users.lead, `/requests/${created.id}`)).request;
  assert.equal(parentRefreshed.items.find(it => it.id === itemA.id).returnRevisionState, 'submitted');

  // 5. Parent continues smoothly through lead approve -> chief approve -> reports/export -> warehouse stock
  expect(await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'approve'}));
  // Lead cannot return in approved stage
  assert.equal((await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'returnItem', itemId: itemB.id, reason: '组长已无权退回'})).status, 403);
  expect(await pc(users.chief, `/requests/${created.id}/actions`, 'POST', {action: 'chiefApprove'}));

  // Reports API & exports include 单件备注 and exclude returned item A from parent
  const reports = expect(await pc(users.chief, `/reports?teamId=${mechanical}`));
  const parentReportItems = reports.items.filter(it => it.requestId === created.id);
  assert.equal(parentReportItems.length, 1);
  assert.equal(parentReportItems[0].name, '单件备注货品 B');
  assert.equal(parentReportItems[0].note, 'B件需配套发黑垫片');
  for (const format of ['xlsx', 'docx']) {
    const file = expect(await pc(users.chief, `/reports/export?teamId=${mechanical}&format=${format}`));
    const xml = Object.entries(unzipSync(new Uint8Array(file)))
      .filter(([name]) => name.endsWith('.xml'))
      .map(([, buf]) => Buffer.from(buf).toString('utf8'))
      .join('');
    assert.match(xml, /单件备注/);
    assert.match(xml, /B件需配套发黑垫片/);
  }
  const exportedZip = expect(await pc(users.chief, '/export', 'POST', {itemIds: [itemB.id]}));
  const bomCsv = Buffer.from(unzipSync(new Uint8Array(exportedZip))['BOM.csv']).toString('utf8');
  assert.match(bomCsv, /单件备注/);
  assert.match(bomCsv, /B件需配套发黑垫片/);

  // Progress overview carries item notes & return fields
  const overview = expect(await pc(users.chief, '/progress-overview'));
  const ovParent = overview.requests.find(r => r.id === created.id);
  assert.equal(ovParent.items.find(it => it.id === itemB.id).note, 'B件需配套发黑垫片');
  assert.equal(ovParent.items.find(it => it.id === itemA.id).returnReason, 'A件长度需改为 M3×16');

  // Warehouse pending only shows active item B with its note; stocking B finishes parent
  const whBefore = expect(await http(server, '/api/warehouse', {who: users.chief}));
  const pendingForParent = whBefore.pending.filter(p => p.requestId === created.id);
  assert.equal(pendingForParent.length, 1);
  assert.equal(pendingForParent[0].id, itemB.id);
  assert.equal(pendingForParent[0].note, 'B件需配套发黑垫片');
  expect(await receivePhoto(server, users.chief.cookie, itemB.id, 'B-02'), 201);
  assert.equal(expect(await pc(users.chief, `/requests/${created.id}`)).request.state, 'stocked');
  const whAfter = expect(await http(server, '/api/warehouse', {who: users.chief}));
  assert.equal(whAfter.received.find(r => r.itemId === itemB.id).note, 'B件需配套发黑垫片');

  // 6. Returning the last active item supersedes parent into trash and protects against premature purge/restore
  const single = expect(await pc(users.member, '/requests', 'POST', {
    title: '单件全退替代测试',
    teamId: mechanical,
    items: [{kind: 'standard', discipline: 'mechanical', name: '唯一货品', spec: '608ZZ', note: '紧急装车', quantity: 2, unit: '个', unitPriceCents: 300}],
  }), 201).request;
  expect(await pc(users.member, `/requests/${single.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${single.id}/actions`, 'POST', {action: 'approve'}));
  const lastRet = expect(await pc(users.chief, `/requests/${single.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: single.items[0].id,
    reason: '供应商停产，请换型号',
  }));
  assert.equal(lastRet.itemReturn.parentSuperseded, true);
  assert.ok(lastRet.request.trashedAt);
  assert.equal(lastRet.request.trashType, 'superseded');
  assert.equal(lastRet.request.supersededById, lastRet.itemReturn.revisionId);
  assert.equal((await pc(users.chief, `/requests/${single.id}/restore`, 'POST', {})).status, 409);
  assert.equal((await pc(users.chief, `/trash/${single.id}`, 'DELETE')).status, 409);
  const singleRev = expect(await pc(users.member, `/requests/${lastRet.itemReturn.revisionId}`)).request;
  assert.equal(singleRev.state, 'rejected');
  assert.equal(singleRev.returnedFrom.sourceState, 'approved');
  assert.equal(singleRev.items[0].note, '紧急装车');

  // 7. Unplaced ordered request allows single-item return; once parcel attached, returnItem is blocked (409)
  const unplaced = expect(await pc(users.member, '/requests', 'POST', {
    title: '未下单单件退回测试',
    teamId: mechanical,
    items: [
      {kind: 'standard', discipline: 'mechanical', name: '未下单件 1', spec: 'S1', note: '备注1', quantity: 1, unit: '件', unitPriceCents: 100},
      {kind: 'standard', discipline: 'mechanical', name: '未下单件 2', spec: 'S2', note: '备注2', quantity: 1, unit: '件', unitPriceCents: 200},
    ],
  }), 201).request;
  expect(await pc(users.member, `/requests/${unplaced.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${unplaced.id}/actions`, 'POST', {action: 'approve'}));
  expect(await pc(users.chief, `/requests/${unplaced.id}/actions`, 'POST', {action: 'chiefApprove'}));
  const ordRet = expect(await pc(users.chief, `/requests/${unplaced.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: unplaced.items[0].id,
    reason: '未下单件 1 缺货',
  }));
  assert.equal(ordRet.request.state, 'ordered');
  assert.equal(ordRet.request.activeItemCount, 1);
  assert.equal(ordRet.itemReturn.sourceState, 'ordered');
  expect(await pc(users.chief, `/requests/${unplaced.id}/parcels`, 'POST', {
    stage: 'ordered',
    carrier: '顺丰',
    trackingNumber: 'SF1234567890',
  }), 201);
  assert.equal((await pc(users.chief, `/requests/${unplaced.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: unplaced.items[1].id,
    reason: '已关联包裹不能退回',
  })).status, 409);

  // 8. Cannot send an approval-returned machining STEP item into a Quanzhou quote batch
  const stepFile = expect(await http(server, `${base}/files?name=bracket.step`, {
    method: 'POST', who: users.member, raw: Buffer.from('ISO-10303-21; bracket;'),
  }), 201).file;
  const machReq = expect(await pc(users.member, '/requests', 'POST', {
    title: '加工件单件退回防送报测试',
    teamId: mechanical,
    items: [
      {kind: 'machining', discipline: 'mechanical', category: 'CNC', name: '加工件 1', spec: '6061', note: '加工备注 1', quantity: 1, unit: '件', fileId: stepFile.id, threads: []},
      {kind: 'machining', discipline: 'mechanical', category: 'CNC', name: '加工件 2', spec: '6061', note: '加工备注 2', quantity: 1, unit: '件', fileId: stepFile.id, threads: []},
    ],
  }), 201).request;
  expect(await pc(users.member, `/requests/${machReq.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${machReq.id}/actions`, 'POST', {action: 'returnItem', itemId: machReq.items[0].id, reason: '孔位需改'}));
  expect(await pc(users.lead, `/requests/${machReq.id}/actions`, 'POST', {action: 'approve'}));
  assert.equal((await pc(users.chief, '/quotes', 'POST', {itemIds: [machReq.items[0].id]})).status, 409);
  const qBatch = expect(await pc(users.chief, '/quotes', 'POST', {itemIds: [machReq.items[1].id]}), 201).batch;
  assert.equal(qBatch.lines[0].note, '加工备注 2');
});

let categoriesHookRegistered = false;
function ensureProcurementCategoryHook() {
  if (categoriesHookRegistered) return;
  categoriesHookRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './categories.js' && context.parentURL?.includes('/procurement/')) {
        return nextResolve('../backend/procurement-categories.mjs', context);
      }
      return nextResolve(specifier, context);
    },
  });
}

test('frontend discipline forms and item progress helpers handle itemNote and single-item returns across all disciplines', async () => {
  ensureProcurementCategoryHook();
  const { renderDisciplineForm, buildDisciplineItem } = await import('../procurement/disciplines.js');
  const { describeItemProgress } = await import('../procurement/progress.js');
  const esc = v => String(v ?? '');
  const icon = () => '';
  const field = (label, control) => `<label>${label}${control}</label>`;
  const option = (v, t) => `<option value="${v}">${t}</option>`;
  const priceInput = () => '';
  const categories = ['标准件', 'PCB打样', '电子元器件', '开发板与模块', '线材', '宣传物料', '其他'];

  const modes = [
    ['mechanical', 'standard'],
    ['hardware', 'pcb'],
    ['hardware', 'component'],
    ['embedded', 'simple'],
    ['publicity', 'simple'],
    ['algorithm', 'simple'],
  ];
  for (const [discipline, mode] of modes) {
    const html = renderDisciplineForm({
      discipline, mode, item: { name: '测试件', spec: 'S', note: '初始单件备注', quantity: 2, unit: '件' },
      gerberState: null, itemImages: [], esc, icon, field, option, priceInput, categories,
    });
    assert.match(html, /name="itemNote"/, `${discipline}/${mode} missing itemNote field`);
    assert.match(html, /初始单件备注/, `${discipline}/${mode} did not prefill item.note`);

    const makeForm = itemNote => ({ dataset: { discipline, mode }, _values: {
      name: '测试件', unit: '件', quantity: '2', price: '10.00', spec: 'S', package: '0603', itemNote,
    } });
    const built = buildDisciplineItem({
      form: makeForm('新备注'),
      inputs: f => f._values,
      safeUrl: () => '',
      cents: () => 1000,
      original: { note: '旧备注' },
      gerberState: null,
      itemImages: [],
    });
    assert.equal(built.note, '新备注', `${discipline}/${mode} did not save note`);
    const cleared = buildDisciplineItem({
      form: makeForm(''),
      inputs: f => f._values,
      safeUrl: () => '',
      cents: () => 1000,
      original: { note: '旧备注' },
      gerberState: null,
      itemImages: [],
    });
    assert.equal(cleared.note, '', `${discipline}/${mode} failed to clear original note`);
  }

  const retProgress = describeItemProgress({
    returnReason: '规格错误',
    returnActorName: '机械组长',
    returnSourceState: 'submitted',
    returnRevisionId: 'rev-1',
    returnRevisionState: 'rejected',
  }, { state: 'submitted' });
  assert.equal(retProgress.headline, '单件已单独退回');
  assert.equal(retProgress.revisionId, 'rev-1');
  assert.match(retProgress.approver, /机械组长.*规格错误/);

  const revProgress = describeItemProgress({}, {
    state: 'rejected',
    lastEventAction: 'item_return',
    lastEventActor: '采购负责人',
    returnedFrom: { sourceState: 'approved', actorName: '采购负责人' },
  });
  assert.equal(revProgress.headline, '单件退回待修订');
  assert.equal(revProgress.stepIndex, 2);
});

test('applicant can withdraw submitted/approved requests back to draft before purchase confirmation, edit and resubmit', {timeout: 90_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-procurement-withdraw-'));
  const server = await launch(directory);
  t.after(async () => {
    await server.stop();
    await rm(directory, {recursive: true, force: true, maxRetries: 3});
  });
  const pc = (who, path, method = 'GET', input) =>
    http(server, base + path, {who, method, ...(input !== undefined ? {input} : {})});

  const setupResp = await http(server, '/api/setup', {method: 'POST', input: {username: 'superadmin', name: '超管', password}});
  const superAdmin = {...expect(setupResp, 201).user, cookie: setupResp.cookie};
  const users = {};
  for (const [username, name, role] of [
    ['member', '申请人甲', 'reader'],
    ['peer', '同组组员乙', 'reader'],
    ['lead', '机械组长', 'writer'],
    ['chief', '采购负责人', 'writer'],
  ]) {
    const created = expect(await http(server, '/api/users', {who: superAdmin, method: 'POST', input: {username, name, role, password}}), 201).user;
    const login = await http(server, '/api/login', {method: 'POST', input: {username, password}});
    expect(login);
    users[username] = {...created, cookie: login.cookie};
  }
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.member.id, teamId: mechanical, role: 'member'}));
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.peer.id, teamId: mechanical, role: 'member'}));
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.lead.id, teamId: mechanical, role: 'lead'}));
  expect(await pc(superAdmin, '/chiefs', 'POST', {userId: users.chief.id}), 201);

  const created = expect(await pc(users.member, '/requests', 'POST', {
    title: '主动撤回修改测试单',
    teamId: mechanical,
    items: [{kind: 'standard', discipline: 'mechanical', name: '深沟球轴承', spec: '6704ZZ', note: '原备注', quantity: 2, unit: '个', unitPriceCents: 500}],
  }), 201).request;
  // Draft cannot be withdrawn again
  assert.equal((await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'withdraw'})).status, 409);

  // 1. Withdraw while submitted (待组长审批)
  expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'submit'}));
  assert.ok(expect(await pc(users.lead, '/inbox')).requests.some(r => r.id === created.id));
  assert.equal((await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'withdraw'})).status, 403);
  assert.equal((await pc(users.chief, `/requests/${created.id}/actions`, 'POST', {action: 'withdraw'})).status, 403);
  assert.equal((await pc(users.peer, `/requests/${created.id}/actions`, 'POST', {action: 'withdraw'})).status, 404);

  const withdrawnSub = expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {
    action: 'withdraw',
    note: '漏填了垫片，撤回补上',
  })).request;
  assert.equal(withdrawnSub.state, 'draft');
  assert.equal(withdrawnSub.events.at(-1).action, 'withdraw');
  assert.equal(withdrawnSub.events.at(-1).note, '漏填了垫片，撤回补上');
  assert.ok(!expect(await pc(users.lead, '/inbox')).requests.some(r => r.id === created.id));

  // Edit withdrawn draft & resubmit
  const edited1 = expect(await pc(users.member, `/requests/${created.id}`, 'PATCH', {
    items: [
      {...withdrawnSub.items[0], quantity: 6, note: '修改为6个'},
      {kind: 'standard', discipline: 'mechanical', name: '配套垫片', spec: 'M4', note: '补加垫片', quantity: 10, unit: '片', unitPriceCents: 20},
    ],
  })).request;
  assert.equal(edited1.items.length, 2);
  expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'approve'}));
  assert.ok(expect(await pc(users.chief, '/inbox')).requests.some(r => r.id === created.id));

  // 2. Withdraw while approved (待采购审批, before chiefApprove)
  const withdrawnApp = expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {
    action: 'withdraw',
    note: '采购前再改一下数量',
  })).request;
  assert.equal(withdrawnApp.state, 'draft');
  assert.ok(!expect(await pc(users.chief, '/inbox')).requests.some(r => r.id === created.id));
  // Modify and go through full lead -> chief approval again
  expect(await pc(users.member, `/requests/${created.id}`, 'PATCH', {
    items: [{...withdrawnApp.items[0], quantity: 8, note: '最终确定8个'}],
  }));
  expect(await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${created.id}/actions`, 'POST', {action: 'approve'}));
  expect(await pc(users.chief, `/requests/${created.id}/actions`, 'POST', {action: 'chiefApprove'}));

  // 3. After purchase confirmation (ordered), applicant can NO LONGER withdraw (409)
  assert.equal((await pc(users.member, `/requests/${created.id}/actions`, 'POST', {action: 'withdraw'})).status, 409);

  // 4. Quanzhou quote guard: blocked while pending quote; allowed after pass quote & cleanly releases FK for editing
  const stepFile = expect(await http(server, `${base}/files?name=arm.step`, {
    method: 'POST', who: users.member, raw: Buffer.from('ISO-10303-21; arm;'),
  }), 201).file;
  const mach = expect(await pc(users.member, '/requests', 'POST', {
    title: '报价前撤回测试',
    teamId: mechanical,
    items: [{kind: 'machining', discipline: 'mechanical', category: 'CNC', name: '摇臂', spec: '6061', note: '先打样', quantity: 1, unit: '件', fileId: stepFile.id, threads: []}],
  }), 201).request;
  expect(await pc(users.member, `/requests/${mach.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${mach.id}/actions`, 'POST', {action: 'approve'}));
  const batch = expect(await pc(users.chief, '/quotes', 'POST', {itemIds: [mach.items[0].id]}), 201).batch;
  assert.equal((await pc(users.member, `/requests/${mach.id}/actions`, 'POST', {action: 'withdraw'})).status, 409);
  expect(await pc(users.chief, `/quotes/${batch.id}/results`, 'POST', {
    returnIssues: false,
    results: [{itemId: mach.items[0].id, expectedState: 'pending', activityPrice: '6.80'}],
  }));
  const withdrawnQuoted = expect(await pc(users.member, `/requests/${mach.id}/actions`, 'POST', {action: 'withdraw'})).request;
  assert.equal(withdrawnQuoted.state, 'draft');
  // Editing items must succeed without FK constraint errors
  const patchedQuoted = expect(await pc(users.member, `/requests/${mach.id}`, 'PATCH', {
    items: [{...withdrawnQuoted.items[0], quantity: 3, note: '撤回后改数量'}],
  })).request;
  assert.equal(patchedQuoted.items[0].quantity, 3);
  assert.equal(patchedQuoted.items[0].note, '撤回后改数量');
});

test('batch itemNotes and request notes propagate through workbench, inbox, reports, progress, inventory receipts, trash, and UI helpers', {timeout: 90_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-procurement-notes-flow-'));
  const server = await launch(directory);
  t.after(async () => {
    await server.stop();
    await rm(directory, {recursive: true, force: true, maxRetries: 3});
  });
  const pc = (who, path, method = 'GET', input) =>
    http(server, base + path, {who, method, ...(input !== undefined ? {input} : {})});

  const setupResp = await http(server, '/api/setup', {method: 'POST', input: {username: 'superadmin', name: '超管', password}});
  const superAdmin = {...expect(setupResp, 201).user, cookie: setupResp.cookie};
  const users = {};
  for (const [username, name, role] of [
    ['member', '备注测试成员', 'reader'],
    ['lead', '备注测试组长', 'writer'],
    ['chief', '备注测试采购', 'writer'],
  ]) {
    const created = expect(await http(server, '/api/users', {who: superAdmin, method: 'POST', input: {username, name, role, password}}), 201).user;
    const login = await http(server, '/api/login', {method: 'POST', input: {username, password}});
    expect(login);
    users[username] = {...created, cookie: login.cookie};
  }
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.member.id, teamId: mechanical, role: 'member'}));
  expect(await pc(superAdmin, '/assignments', 'PUT', {userId: users.lead.id, teamId: mechanical, role: 'lead'}));
  expect(await pc(superAdmin, '/chiefs', 'POST', {userId: users.chief.id}), 201);

  const req = expect(await pc(users.member, '/requests', 'POST', {
    title: '全链路备注传递测试批次',
    notes: '整单备注：周五赛前联调急用',
    teamId: mechanical,
    items: [
      {kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件一轴承', spec: '6704ZZ', note: '件一发一号工位', quantity: 2, unit: '个', unitPriceCents: 100},
      {kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件二螺钉', spec: 'M3×8', note: '', quantity: 10, unit: '颗', unitPriceCents: 10},
      {kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件三垫片', spec: 'M3', note: '', quantity: 10, unit: '片', unitPriceCents: 5},
      {kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件四铜柱', spec: 'M3×15', note: '', quantity: 8, unit: '颗', unitPriceCents: 30},
      {kind: 'standard', discipline: 'mechanical', category: '线材', name: '件五硅胶线', spec: '16AWG', note: '件五超出预览上限仍须传递', quantity: 5, unit: '米', unitPriceCents: 250},
    ],
  }), 201).request;
  expect(await pc(users.member, `/requests/${req.id}/actions`, 'POST', {action: 'submit'}));

  // Workbench requests (申请批次) & items carry notes, previewItems[].note, and full itemNotes (including item #5)
  const wb = expect(await pc(users.lead, '/workbench'));
  const wbReq = wb.requests.find(r => r.id === req.id);
  assert.equal(wbReq.notes, '整单备注：周五赛前联调急用');
  assert.equal(wbReq.previewItems.length, 4);
  assert.equal(wbReq.previewItems[0].note, '件一发一号工位');
  assert.deepEqual(wbReq.itemNotes.map(n => n.note), ['件一发一号工位', '件五超出预览上限仍须传递']);
  const wbItem5 = wb.items.find(it => it.id === req.items[4].id);
  assert.equal(wbItem5.note, '件五超出预览上限仍须传递');
  assert.equal(wbItem5.requestNotes, '整单备注：周五赛前联调急用');

  // Searching by request-level notes matches both requests and items in workbench
  const wbNoteSearch = expect(await pc(users.lead, `/workbench?q=${encodeURIComponent('赛前联调急用')}`));
  assert.ok(wbNoteSearch.requests.some(r => r.id === req.id));
  assert.equal(wbNoteSearch.items.length, 5);

  // Inbox carries notes & itemNotes for approver
  const leadInbox = expect(await pc(users.lead, '/inbox'));
  const inboxReq = leadInbox.requests.find(r => r.id === req.id);
  assert.equal(inboxReq.notes, '整单备注：周五赛前联调急用');
  assert.deepEqual(inboxReq.itemNotes.map(n => n.note), ['件一发一号工位', '件五超出预览上限仍须传递']);

  // Workbench category filter narrows items list to chosen category while preserving whole-batch summary in requests
  const wbWire = expect(await pc(users.lead, `/workbench?category=${encodeURIComponent('线材')}`));
  assert.equal(wbWire.items.length, 1);
  assert.equal(wbWire.items[0].note, '件五超出预览上限仍须传递');
  const wbWireReq = wbWire.requests.find(r => r.id === req.id);
  assert.equal(wbWireReq.previewItems.length, 4);
  assert.deepEqual(wbWireReq.itemNotes.map(n => n.note), ['件一发一号工位', '件五超出预览上限仍须传递']);

  // Return item #1 individually; parent active itemNotes & previewItems exclude returned item #1, revision inherits parent notes
  const ret1 = expect(await pc(users.lead, `/requests/${req.id}/actions`, 'POST', {
    action: 'returnItem',
    itemId: req.items[0].id,
    reason: '型号需核对',
  }));
  const ret1Rev = expect(await pc(users.member, `/requests/${ret1.itemReturn.revisionId}`)).request;
  assert.equal(ret1Rev.notes, '整单备注：周五赛前联调急用');
  assert.equal(ret1Rev.items[0].note, '件一发一号工位');
  // Editing an existing item without sending `note` preserves existing single-item note; explicit empty string clears it
  const keptNote = expect(await pc(users.member, `/requests/${ret1Rev.id}`, 'PATCH', {
    items: [{id: ret1Rev.items[0].id, kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件一轴承', spec: '6704ZZ', quantity: 3, unit: '个', unitPriceCents: 100}],
  })).request;
  assert.equal(keptNote.items[0].note, '件一发一号工位');
  const clearedNote = expect(await pc(users.member, `/requests/${ret1Rev.id}`, 'PATCH', {
    items: [{id: ret1Rev.items[0].id, kind: 'standard', discipline: 'mechanical', category: '标准件', name: '件一轴承', spec: '6704ZZ', note: '', quantity: 3, unit: '个', unitPriceCents: 100}],
  })).request;
  assert.equal(clearedNote.items[0].note, '');

  // Parent inbox previewItems excludes returned item #1 while keeping active item #5 in itemNotes
  expect(await pc(users.lead, `/requests/${req.id}/actions`, 'POST', {action: 'approve'}));
  const chiefInbox = expect(await pc(users.chief, '/inbox'));
  const chiefInboxReq = chiefInbox.requests.find(r => r.id === req.id);
  assert.ok(!chiefInboxReq.previewItems.some(p => p.id === req.items[0].id));
  assert.deepEqual(chiefInboxReq.itemNotes.map(n => n.note), ['件五超出预览上限仍须传递']);
  expect(await pc(users.chief, `/requests/${req.id}/actions`, 'POST', {action: 'chiefApprove'}));

  // Reports requests respect category filter for itemNotes, carry request notes, and report accurate returnedItemCount
  const repAll = expect(await pc(users.chief, `/reports?teamId=${mechanical}`));
  const repAllReq = repAll.requests.find(r => r.id === req.id);
  assert.equal(repAllReq.returnedItemCount, 1);
  assert.equal(repAllReq.activeItemCount, 4);
  const repWire = expect(await pc(users.chief, `/reports?teamId=${mechanical}&category=${encodeURIComponent('线材')}`));
  const repWireReq = repWire.requests.find(r => r.id === req.id);
  assert.equal(repWireReq.notes, '整单备注：周五赛前联调急用');
  assert.deepEqual(repWireReq.itemNotes.map(n => n.note), ['件五超出预览上限仍须传递']);

  // Progress overview carries notes & active itemNotes
  const overview = expect(await pc(users.chief, '/progress-overview'));
  const ovReq = overview.requests.find(r => r.id === req.id);
  assert.equal(ovReq.notes, '整单备注：周五赛前联调急用');
  assert.deepEqual(ovReq.itemNotes.map(n => n.note), ['件五超出预览上限仍须传递']);

  // Export ZIP BOM.csv includes 明细状态, 单件备注, and 申请说明
  const exportedZip = expect(await pc(users.chief, '/export', 'POST', {itemIds: [req.items[0].id, req.items[4].id]}));
  const bomCsv = Buffer.from(unzipSync(new Uint8Array(exportedZip))['BOM.csv']).toString('utf8');
  assert.match(bomCsv, /明细状态/);
  assert.match(bomCsv, /已退回/);
  assert.match(bomCsv, /有效/);
  assert.match(bomCsv, /件五超出预览上限仍须传递/);
  assert.match(bomCsv, /整单备注：周五赛前联调急用/);

  // Warehouse pending/received & inventory receipts carry item note & requestNotes and support note search
  const whBefore = expect(await http(server, '/api/warehouse', {who: users.chief}));
  const pending5 = whBefore.pending.find(p => p.id === req.items[4].id);
  assert.equal(pending5.note, '件五超出预览上限仍须传递');
  assert.equal(pending5.requestNotes, '整单备注：周五赛前联调急用');
  expect(await receivePhoto(server, users.chief.cookie, req.items[4].id, 'C-08'), 201);
  const whAfter = expect(await http(server, '/api/warehouse', {who: users.chief}));
  const rec5 = whAfter.received.find(r => r.itemId === req.items[4].id);
  assert.equal(rec5.note, '件五超出预览上限仍须传递');
  assert.equal(rec5.requestNotes, '整单备注：周五赛前联调急用');
  const invByItemNote = expect(await pc(users.chief, `/inventory?q=${encodeURIComponent('超出预览上限')}`));
  assert.equal(invByItemNote.receipts.length, 1);
  assert.equal(invByItemNote.receipts[0].note, '件五超出预览上限仍须传递');
  assert.equal(invByItemNote.receipts[0].requestNotes, '整单备注：周五赛前联调急用');
  const invByReqNote = expect(await pc(users.chief, `/inventory?q=${encodeURIComponent('赛前联调急用')}`));
  assert.equal(invByReqNote.receipts.length, 1);

  // Trash carries notes & itemNotes and matches q against request notes
  const toTrash = expect(await pc(users.member, '/requests', 'POST', {
    title: '回收站备注保留单',
    notes: '回收站整单备注关键词XYZ',
    teamId: mechanical,
    items: [{kind: 'standard', discipline: 'mechanical', name: '待撤件', spec: 'M5', note: '回收站单件备注ABC', quantity: 1, unit: '件', unitPriceCents: 100}],
  }), 201).request;
  expect(await pc(users.member, `/requests/${toTrash.id}/trash`, 'POST', {reason: '测试撤单'}));
  const trashRes = expect(await pc(users.member, `/trash?q=${encodeURIComponent('关键词XYZ')}`));
  assert.equal(trashRes.requests.length, 1);
  assert.equal(trashRes.requests[0].notes, '回收站整单备注关键词XYZ');
  assert.equal(trashRes.requests[0].previewItems[0].note, '回收站单件备注ABC');
  assert.deepEqual(trashRes.requests[0].itemNotes.map(n => n.note), ['回收站单件备注ABC']);

  // P1-1 & P1-2: Historical quote batch hides withdrawn draft's private notes from non-lead chief;
  // quotePackage excludes returned lines & includes requestNotes; restoring superseded quoted order as draft allows editing without FK error.
  const stepFile = expect(await http(server, `${base}/files?name=plate.step`, {
    method: 'POST', who: users.member, raw: Buffer.from('ISO-10303-21; plate;'),
  }), 201).file;
  const quotedReq = expect(await pc(users.member, '/requests', 'POST', {
    title: '报价历史权限与恢复测试单',
    notes: '原申请公开说明',
    teamId: mechanical,
    items: [
      {kind: 'machining', discipline: 'mechanical', category: 'CNC', name: '件甲', spec: '6061', note: '件甲备注', quantity: 1, unit: '件', fileId: stepFile.id, threads: []},
      {kind: 'machining', discipline: 'mechanical', category: 'CNC', name: '件乙', spec: '6061', note: '件乙备注', quantity: 1, unit: '件', fileId: stepFile.id, threads: []},
    ],
  }), 201).request;
  expect(await pc(users.member, `/requests/${quotedReq.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${quotedReq.id}/actions`, 'POST', {action: 'approve'}));
  const qBatch = expect(await pc(users.chief, '/quotes', 'POST', {itemIds: [quotedReq.items[0].id, quotedReq.items[1].id]}), 201).batch;
  expect(await pc(users.chief, `/quotes/${qBatch.id}/results`, 'POST', {
    returnIssues: true,
    results: [
      {itemId: quotedReq.items[0].id, expectedState: 'pending', reason: '壁厚过薄', verdict: 'issue'},
      {itemId: quotedReq.items[1].id, expectedState: 'pending', activityPrice: '6.80'},
    ],
  }));
  // Quote package excludes returned item (件甲) and includes passed item (件乙) + 申请说明
  const qZip = expect(await pc(users.chief, `/quotes/${qBatch.id}/package`));
  const qFiles = unzipSync(new Uint8Array(qZip));
  const qCsv = Buffer.from(qFiles['BOM.csv']).toString('utf8');
  assert.doesNotMatch(qCsv, /件甲/);
  assert.match(qCsv, /件乙/);
  assert.match(qCsv, /件乙备注/);
  assert.match(qCsv, /原申请公开说明/);
  // Revision request exposes parentNotes via revisionOf without polluting required 修复说明 (notes)
  const qBatchAfter = expect(await pc(users.chief, `/quotes/${qBatch.id}`)).batch;
  const returnedLine = qBatchAfter.lines.find(l => l.id === quotedReq.items[0].id);
  const qRevDetail = expect(await pc(users.member, `/requests/${returnedLine.revisionId}`)).request;
  assert.equal(qRevDetail.notes, '');
  assert.equal(qRevDetail.revisionOf.parentNotes, '原申请公开说明');
  // Withdraw parent back to draft & write private draft note -> non-lead chief must NOT read private draft note via historical quote batch OR revision detail!
  expect(await pc(users.member, `/requests/${quotedReq.id}/actions`, 'POST', {action: 'withdraw'}));
  expect(await pc(users.member, `/requests/${quotedReq.id}`, 'PATCH', {notes: '私密草稿备注SECRET999'}));
  const qBatchHidden = expect(await pc(users.chief, `/quotes/${qBatch.id}`)).batch;
  assert.equal(qBatchHidden.lines.find(l => l.id === quotedReq.items[0].id).requestNotes, '');
  const qRevChiefView = expect(await pc(users.chief, `/requests/${returnedLine.revisionId}`)).request;
  assert.equal(qRevChiefView.revisionOf.parentNotes, '');
  const qRevMemberView = expect(await pc(users.member, `/requests/${returnedLine.revisionId}`)).request;
  assert.equal(qRevMemberView.revisionOf.parentNotes, '私密草稿备注SECRET999');
  // Now re-approve, quote pass, supersede into trash, restore as draft -> editing items must succeed without FK error!
  expect(await pc(users.member, `/requests/${quotedReq.id}/actions`, 'POST', {action: 'submit'}));
  expect(await pc(users.lead, `/requests/${quotedReq.id}/actions`, 'POST', {action: 'approve'}));
  const qBatch2 = expect(await pc(users.chief, '/quotes', 'POST', {itemIds: [quotedReq.items[1].id]}), 201).batch;
  expect(await pc(users.chief, `/quotes/${qBatch2.id}/results`, 'POST', {
    returnIssues: false,
    results: [{itemId: quotedReq.items[1].id, expectedState: 'pending', activityPrice: '6.80'}],
  }));
  expect(await pc(users.member, '/requests', 'POST', {
    title: '替代新单',
    teamId: mechanical,
    supersedesRequestId: quotedReq.id,
    items: [{kind: 'standard', discipline: 'mechanical', name: '替代件', spec: 'M6', note: '替代备注', quantity: 1, unit: '件', unitPriceCents: 50}],
  }), 201);
  const restoredSup = expect(await pc(users.member, `/requests/${quotedReq.id}/restore`, 'POST', {}));
  assert.equal(restoredSup.restoredAsDraft, true);
  const activeItemAfterRestore = restoredSup.request.items.find(it => it.id === quotedReq.items[1].id);
  const editedRestored = expect(await pc(users.member, `/requests/${quotedReq.id}`, 'PATCH', {
    notes: '恢复后修改整单备注成功',
    items: [{...activeItemAfterRestore, note: '恢复后修改单件备注成功'}],
  })).request;
  assert.equal(editedRestored.notes, '恢复后修改整单备注成功');
  assert.equal(editedRestored.items.find(it => it.id === quotedReq.items[1].id).note, '恢复后修改单件备注成功');

  // Frontend progress helpers render itemNotes + notes + digest note indicators with real HTML escaping
  ensureProcurementCategoryHook();
  const { renderBatchItemsDigest, renderBatchNotesSummary } = await import('../procurement/progress.js');
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const xssRow = {
    itemCount: 2,
    notes: '含特殊字符 <script>"&</script>',
    previewItems: [{id: 'p1', name: '件一<A>', quantity: 1, note: '注"<b>&</b>'}],
    itemNotes: [
      {itemId: 'p1', name: '件一<A>', note: '注"<b>&</b>'},
      {itemId: 'p5', name: '件五硅胶线', note: '件五超出预览上限仍须传递'},
    ],
  };
  const digestHtml = renderBatchItemsDigest(xssRow, { esc });
  assert.match(digestHtml, /pc-digest-note-dot/);
  assert.doesNotMatch(digestHtml, /<b>/);
  assert.match(digestHtml, /&quot;&lt;b&gt;&amp;&lt;\/b&gt;/);
  const batchNotesHtml = renderBatchNotesSummary(xssRow, { esc });
  assert.doesNotMatch(batchNotesHtml, /<script>/);
  assert.match(batchNotesHtml, /&lt;script&gt;&quot;&amp;&lt;\/script&gt;/);
  assert.match(batchNotesHtml, /件五硅胶线：.*件五超出预览上限仍须传递/);
  const reqOnlyHtml = renderBatchNotesSummary(xssRow, { esc, includeItemNotes: false });
  assert.doesNotMatch(reqOnlyHtml, /件五硅胶线/);
  assert.match(reqOnlyHtml, /申请备注：/);
});
