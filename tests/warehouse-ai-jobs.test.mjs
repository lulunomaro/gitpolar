import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const python = process.env.GITPOLAR_ALBUM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
let pillow = true;
try { execFileSync(python,['-c','from PIL import Image'],{stdio:'ignore'}); } catch { pillow = false; }
const samplePhoto = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGM0bfZkgAEmOAudAwAlrQEHYToNGAAAAABJRU5ErkJggg==','base64');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'gitpolar-warehouse-ai-jobs-'));
  const key = randomUUID();
  const mock = createServer((req,res) => {
    req.resume();
    req.on('end',() => res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({sceneType:'electronics',summary:'后台识别完成',extracted:{},matches:[]})}}]})));
  });
  mock.listen(0,'127.0.0.1'); await once(mock,'listening');
  const child = fork(new URL('./warehouse-ai-fixture.mjs',import.meta.url),[],{execArgv:[],silent:true,windowsHide:true,env:{
    ...process.env,DATA_DIR:dir,BULK_DATA_DIR:dir,WAREHOUSE_AI_API_KEY:key,OPENCODE_API_KEY:'',
    WAREHOUSE_AI_BASE_URL:'http://127.0.0.1:'+mock.address().port,WAREHOUSE_AI_WORKER_CONCURRENCY:'3',
  }});
  child.stdout.resume(); child.stderr.resume();
  const exited = once(child,'exit');
  t.after(async () => { if (child.connected) child.send('stop'); await exited; mock.closeAllConnections(); mock.close(); await rm(dir,{recursive:true,force:true}); });
  const origin = await Promise.race([once(child,'message').then(([url]) => url),exited.then(() => { throw new Error('fixture exited before startup'); })]);
  const setup = await fetch(origin+'/api/setup',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'keeper',name:'库管',password:randomUUID()})});
  assert.equal(setup.status,201);
  return {origin,cookie:setup.headers.get('set-cookie').split(';')[0]};
}

test('rapid multi-photo enqueue returns 202 and drains persistently in the worker', {skip:!pillow}, async t => {
  const f = await fixture(t);
  const headers = {Origin:f.origin,Cookie:f.cookie,'Content-Type':'image/png'};
  const responses = await Promise.all(Array.from({length:10},() => fetch(f.origin+'/api/warehouse/ai-jobs?mode=express&filename=box.png',{method:'POST',headers,body:samplePhoto})));
  assert.deepEqual(responses.map(response => response.status),Array(10).fill(202));
  const ids = await Promise.all(responses.map(async response => (await response.json()).job.id));
  const deadline = Date.now()+30000;
  let data;
  do {
    await new Promise(resolve => setTimeout(resolve,100));
    data = await (await fetch(f.origin+'/api/warehouse/ai-jobs',{headers})).json();
  } while (Date.now() < deadline && ids.some(id => !data.jobs.find(job => job.id === id && job.state === 'ready')));
  assert.equal(data.jobs.filter(job => ids.includes(job.id) && job.state === 'ready').length,10);
  assert.equal(data.counts.queued + data.counts.processing,0);
});

test('autoReceive=1 automatically commits unambiguous pack-multiplied matches to submitted', {skip:!pillow}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'gitpolar-warehouse-ai-auto-'));
  const key = randomUUID();
  let reqId = '';
  let itemId = '';
  const mock = createServer((req,res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const meta = JSON.parse(parsed.messages[1].content[0].text);
      itemId = meta.catalog[0]?.itemId || itemId;
      const alreadyMatch = meta.alreadyReceivedCatalog?.length
        ? [{itemId:meta.alreadyReceivedCatalog[0].itemId,confidence:0.96,reason:'M10×50 已入库'}]
        : [];
      res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({
        sceneType:'express_label',summary:'自动入库测试',extracted:{specs:['M10*50']},
        matches:[{itemId,confidence:0.95,observedCount:15,reason:'M10×50 共 15 个'}],
        alreadyReceivedMatches:alreadyMatch,
      })}}]}));
    });
  });
  mock.listen(0,'127.0.0.1'); await once(mock,'listening');
  const child = fork(new URL('./warehouse-ai-fixture.mjs',import.meta.url),[],{execArgv:[],silent:true,windowsHide:true,env:{
    ...process.env,DATA_DIR:dir,BULK_DATA_DIR:dir,WAREHOUSE_AI_API_KEY:key,OPENCODE_API_KEY:'',
    WAREHOUSE_AI_BASE_URL:'http://127.0.0.1:'+mock.address().port,WAREHOUSE_AI_WORKER_CONCURRENCY:'2',
  }});
  child.stdout.resume(); child.stderr.resume();
  const exited = once(child,'exit');
  t.after(async () => { if (child.connected) child.send('stop'); await exited; mock.closeAllConnections(); mock.close(); await rm(dir,{recursive:true,force:true}); });
  const origin = await Promise.race([once(child,'message').then(([url]) => url),exited.then(() => { throw new Error('fixture exited'); })]);
  const setup = await fetch(origin+'/api/setup',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'keeper',name:'库管',password:randomUUID()})});
  assert.equal(setup.status,201);
  const setupJson = await setup.json();
  const userId = setupJson.user.id;
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  const headers = {Origin:origin,Cookie:cookie};
  itemId = 'bolt-pack';
  const ready = once(child,'message');
  child.send({seed:{userId,items:[{id:itemId,ordinal:1,kind:'standard',name:'内六角螺丝',spec:'M10*50[5个]',unit:'包',quantity:3,category:'紧固件'}]}});
  assert.ok((await ready)[0].seeded);
  const enq = await fetch(origin+'/api/warehouse/ai-jobs?mode=express&autoReceive=1&location=A-03',{method:'POST',headers:{...headers,'Content-Type':'image/png'},body:samplePhoto});
  assert.equal(enq.status,202);
  const jobId = (await enq.json()).job.id;
  const deadline = Date.now()+20000;
  let data;
  do {
    await new Promise(resolve => setTimeout(resolve,100));
    data = await (await fetch(origin+'/api/warehouse/ai-jobs',{headers})).json();
  } while (Date.now() < deadline && data.jobs.find(j => j.id === jobId)?.state !== 'submitted');
  const job = data.jobs.find(j => j.id === jobId);
  assert.equal(job.state,'submitted');
  assert.equal(job.autoReceivedCount,1);
  assert.equal(job.location,'A-03');
  const wh = await (await fetch(origin+'/api/warehouse',{headers})).json();
  assert.equal(wh.received.length,1);
  assert.equal(wh.received[0].location,'A-03');
  assert.equal(wh.pending.length,0);

  // Re-upload the same photo after item is stocked: job stays ready (never re-submits) and flags alreadyReceived
  const dupEnq = await fetch(origin+'/api/warehouse/ai-jobs?mode=express&autoReceive=1&location=A-03',{method:'POST',headers:{...headers,'Content-Type':'image/png'},body:samplePhoto});
  assert.equal(dupEnq.status,202);
  const dupId = (await dupEnq.json()).job.id;
  const dupDeadline = Date.now()+20000;
  let dupData;
  do {
    await new Promise(resolve => setTimeout(resolve,100));
    dupData = await (await fetch(origin+'/api/warehouse/ai-jobs',{headers})).json();
  } while (Date.now() < dupDeadline && !dupData.jobs.find(j => j.id === dupId && j.state === 'ready'));
  const dupJob = dupData.jobs.find(j => j.id === dupId);
  assert.equal(dupJob.state,'ready');
  assert.equal(dupJob.result.matches.length,0);
  assert.ok(dupJob.result.alreadyReceived.some(r => r.itemId === itemId), JSON.stringify(dupJob.result));
  assert.match(dupJob.autoNote,/已入库/);
});
