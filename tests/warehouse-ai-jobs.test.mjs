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
