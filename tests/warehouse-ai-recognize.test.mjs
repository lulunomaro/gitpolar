import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const python = process.env.GITPOLAR_ALBUM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const plates = Array.from({length:33}, (_,i) => ({
  id:'plate-'+(i+1), fileId:'cad-'+(i+1), ordinal:i, kind:'machining', name:'碳板'+(i+1),
  dimensions:(158+i)+',40,4', material:'碳纤维', process:'CNC', unit:'块',
}));
const items = [
  ...plates.slice(0,3),
  {id:'bolt',ordinal:3,name:'螺钉',spec:'M3*12 12.9级 DIN912',quantity:200,inBox:true},
  {id:'washer',ordinal:4,name:'垫片',quantity:10,inBox:true},
  {id:'chip',ordinal:5,name:'电阻',spec:'贴片',meta:{lcscCode:'C123456'}},
];

async function fixture(t, rows, enabled = true, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(),'gitpolar-warehouse-ai-'));
  const key = enabled ? randomUUID() : '';
  const state = {response:{}, requests:[]};
  const mock = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const h = req.headers;
    state.requests.push({body, headersValid:req.url === '/chat/completions' && req.method === 'POST' &&
      h.authorization === 'Bearer '+key && h['content-type'] === 'application/json' &&
      h['user-agent'] === 'opencode/1.2.0' && /^ses_gitpolar_[0-9a-f]{20}$/.test(h['x-opencode-session']) &&
      /^req_[0-9a-f]{20}$/.test(h['x-opencode-request'])});
    state.started?.();
    if (state.delay) await state.delay;
    res.end(JSON.stringify({choices:[{message:{reasoning_content:'ignore', content:JSON.stringify(state.response)}}]}));
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const child = fork(new URL('./warehouse-ai-fixture.mjs',import.meta.url),[],{
    execArgv:[],silent:true,windowsHide:true,env:{
      ...process.env, DATA_DIR:dir, BULK_DATA_DIR:dir, WAREHOUSE_AI_API_KEY:key, OPENCODE_API_KEY:'',
      WAREHOUSE_AI_BASE_URL:'http://127.0.0.1:'+mock.address().port,
      ...extraEnv,
    },
  });
  child.stderr.resume();
  child.stdout.resume();
  const exited = once(child,'exit');
  t.after(async () => { if (child.connected) child.send('stop'); await exited; });
  const origin = await Promise.race([once(child,'message').then(([url]) => url),
    exited.then(() => { throw new Error('fixture exited before startup'); })]);
  const db = new DatabaseSync(join(dir,'gitpolar.sqlite'));
  t.after(() => db.close());
  t.after(() => rm(dir,{recursive:true,force:true}));
  const setup = await fetch(origin+'/api/setup',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({username:'keeper',name:'库管',password:randomUUID()})});
  assert.equal(setup.status,201);
  const headers = {Cookie:setup.headers.get('set-cookie').split(';')[0],Origin:origin};
  const userId = (await setup.json()).user.id;
  const ready = once(child,'message');
  child.send({seed:{userId,items:rows}});
  assert.ok((await ready)[0].seeded);

  const root = join(dir,'procurement');
  const photo = execFileSync(python,['-c',`
from PIL import Image, ImageDraw
import pathlib, sys
folder = pathlib.Path(sys.argv[1])/'thumbs'
folder.mkdir(parents=True, exist_ok=True)
desk = Image.new("RGB", (2000,1000), "tan")
for i in range(1,34):
    panel = Image.new("RGB",(350,250),"white")
    draw = ImageDraw.Draw(panel)
    if i == 2:
        draw.ellipse((70,15,290,235), fill="black")
    else:
        draw.rectangle((20,80,330,170), fill="black")
    draw.ellipse((110+i,100,146+i,136),fill="white")
    panel.save(folder/("cad-%d.png"%i))
    if i <= 2:
        desk.paste(panel,(i*625,400))
desk.save(sys.stdout.buffer,"JPEG",exif=b"Exif\\x00\\x00private-metadata")
`,root],{windowsHide:true});
  const get = path => fetch(origin+'/api/warehouse'+path,{headers});
  async function post(path,status = 200,body = photo) {
    const res = await fetch(origin+'/api/warehouse'+path,{method:'POST',headers,body});
    assert.equal(res.status,status);
    return res.json();
  }
  return Object.assign(state,{db,get,post,origin,root,headers});
}

const images = body => body.messages[1].content.filter(x => x.type === 'image_url')
  .map(x => Buffer.from(x.image_url.url.split(',')[1],'base64'));

test('real JPEG cleanup, CAD reference matching, injection filtering and read-only recognition',async t => {
  const f = await fixture(t,items);
  const list = await (await f.get('')).json();
  assert.equal(list.aiRecognize.enabled,true);
  assert.ok(list.pending.find(r => r.id === 'bolt').logistics.trackingNumber);
  const path = '/pending/plate-1/thumb';
  assert.equal((await fetch(f.origin+'/api/warehouse'+path)).status,401);
  const thumb = await f.get(path);
  assert.equal(thumb.status,200);
  assert.equal(thumb.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await thumb.arrayBuffer()),await readFile(join(f.root,'thumbs','cad-1.png')));
  const version = () => f.db.prepare('PRAGMA data_version').get().data_version;
  const before = version();
  f.response = {sceneType:'carbon_plate_table',summary:'<img onerror=x>'+'a'.repeat(600),
    extracted:{keywords:['<script>'],ocrText:'x'.repeat(2000)},
    detectedItems:[
      {position:'左上',observedCount:1,matchedRef:'C1',confidence:9,shapeNote:'狭长'},
      {position:'右侧',observedCount:1,matchedRef:'C2',confidence:.95,shapeNote:'圆盘'},
      {itemId:'forged',matchedRef:'C3',confidence:1},null,
    ],
    matches:[{itemId:'plate-3',matchedRef:'C2',confidence:1},{itemId:'bolt',confidence:1}],
  };
  const data = await f.post('/ai-recognize?mode=carbon&teamId=mechanical');
  assert.equal(version(),before);
  assert.equal((await readdir(f.root)).includes('receipt-photos'),false);
  assert.equal(data.cadRefCount,3);
  assert.equal(data.usedCadCollage,true);
  assert.equal(data.summary.length,280);
  assert.doesNotMatch(JSON.stringify(data),/forged|<script|<img/);
  assert.equal(data.extracted.ocrText.length,800);
  assert.deepEqual(data.detectedItems.map(x => x.itemId),['plate-1','plate-2']);
  assert.deepEqual(data.matches.map(x => [x.itemId,x.positionHint,x.observedCount,x.confidence,x.fileDimensions]),
    [['plate-1','左上',1,1,'158,40,4'],['plate-2','右侧',1,.95,'159,40,4']]);
  const [{body,headersValid}] = f.requests;
  assert.ok(headersValid);
  assert.equal(body.temperature,.1);
  assert.equal(body.max_tokens,32768);
  assert.equal(body.reasoning_effort,'max');
  assert.equal('tools' in body || 'functions' in body,false);
  const photos = images(body);
  assert.equal(photos.length,2);
  assert.equal(photos[0].includes('private-metadata'),false);
  for (const [i,photo] of photos.entries()) {
    const size = execFileSync(python,['-c','from PIL import Image; import sys,io; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); im.load(); print(im.format,*im.size)'],{input:photo,windowsHide:true});
    assert.equal(String(size).trim(),i ? 'JPEG 1600 1480' : 'JPEG 1600 800');
  }
  await f.post('/ai-recognize',422,Buffer.from('bad photo'));
  f.response = null;
  await f.post('/ai-recognize',502);
});

test('express uses exact parcel numbers, normalized threads and LCSC codes for multiple items',async t => {
  const f = await fixture(t,items);
  f.response = {sceneType:'fastener_box',extracted:{trackingNumbers:['SF1234567890'],specs:['C123456']}};
  const result = await f.post('/ai-recognize?mode=express');
  assert.equal(images(f.requests[0].body).length,1);
  assert.equal(result.usedCadCollage,false);
  assert.deepEqual(result.matches.map(m => [m.itemId,m.confidence]),[['bolt',.99],['washer',.99],['chip',.96]]);
  f.response = {sceneType:'bogus',extracted:{trackingNumbers:['SF12345678901'],specs:['M3×12','12.9级'],estimatedCount:200}};
  const second = await f.post('/ai-recognize?mode=express');
  assert.equal(second.sceneType,'express_label');
  assert.deepEqual(second.matches.map(m => [m.itemId,m.confidence,m.observedCount]),[['bolt',.92,200]]);
});

test('two sheets cover 32 references, a duplicate order requires review, matches capped at 24',async t => {
  const f = await fixture(t,[...plates,{...plates[0],id:'repeat',ordinal:34},
    {...plates[1],id:'thick',ordinal:35,fileId:'cad-34',dimensions:'159,40,6'}]);
  f.response = {sceneType:'carbon_plate_table',detectedItems:plates.map((_,i) =>
    ({matchedRef:'C'+(i+1),observedCount:1,confidence:.96}))};
  const result = await f.post('/ai-recognize');
  assert.equal(result.cadRefCount,32);
  assert.equal(images(f.requests[0].body).length,3);
  assert.equal(result.matches.length,24);
  assert.equal(result.detectedItems.length,24);
  for (const id of ['plate-1','repeat','plate-2']) {
    const match = result.matches.find(m => m.itemId === id);
    assert.equal(match.autoSelect,false);
    assert.match(match.reason,/订单/);
  }
  assert.equal(result.matches.find(m => m.itemId === 'plate-3').autoSelect,true);
  f.response = {sceneType:'carbon_plate',extracted:{specs:['159×40','6mm']}};
  const sizes = await f.post('/ai-recognize?mode=carbon');
  assert.equal(sizes.matches[0].itemId,'thick');
  assert.equal(sizes.matches[0].autoSelect,false);
});

test('batch receipt commits individual inventory and JPEG files, cleans failures and skips conflicts',async t => {
  const f = await fixture(t,items);
  const batch = '/pending/batch-receive?location=A-01&itemIds=';
  const dir = join(f.root,'receipt-photos');
  await f.post(batch+Array(51).fill('bolt').join(','),400);
  f.db.exec("CREATE TRIGGER test_abort BEFORE INSERT ON pc_inventory BEGIN SELECT RAISE(ABORT,'test'); END");
  await f.post(batch+'plate-1',500);
  assert.deepEqual(await readdir(dir),[]);
  f.db.exec('DROP TRIGGER test_abort');
  const first = await f.post(batch+'plate-1,plate-2,plate-1',201);
  assert.equal(first.received.length,2);
  const state = () => f.db.prepare("SELECT state FROM pc_requests WHERE id='request-ai-fixture'").get().state;
  assert.equal(state(),'ordered');
  const second = await f.post(batch+'plate-1,plate-3,missing,bolt,washer,chip',201);
  assert.deepEqual(second.skipped.map(m => m.itemId),['plate-1','missing']);
  assert.equal(state(),'stocked');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM pc_stock_receipts').get().n,6);
  assert.equal(f.db.prepare("SELECT SUM(quantity) n FROM pc_inventory WHERE location='A-01'").get().n,214);
  const files = await readdir(dir);
  assert.equal(files.length,6);
  for (const receipt of [...first.received,...second.received]) {
    const bytes = await readFile(join(dir,receipt.receiptId+'.jpg'));
    assert.equal(bytes.subarray(0,3).toString('hex'),'ffd8ff');
  }
});

test('recognition disabled without API key',async t => {
  const f = await fixture(t,items,false);
  assert.equal((await (await f.get('')).json()).aiRecognize.enabled,false);
  await f.post('/ai-recognize',503);
  assert.equal(f.requests.length,0);
});

test('four active recognition slots and 120 requests per five minutes',async t => {
  const f = await fixture(t,items);
  const started = new Promise(resolve => { f.started = resolve; });
  let release;
  f.delay = new Promise(resolve => { release = resolve; });
  const path = '/ai-recognize?mode=express';
  const first = Promise.all(Array.from({length:4},() => f.post(path)));
  await Promise.race([first,started]);
  while (f.requests.length < 4) await new Promise(resolve => setTimeout(resolve,10));
  try {
    const fifth = await fetch(f.origin+'/api/warehouse'+path,{method:'POST',headers:f.headers,body:Buffer.from('busy')});
    assert.equal(fifth.status,429);
    assert.equal((await fifth.json()).code,'too_many_active');
  } finally { release(); }
  await first;
  for (let i = 4; i < 120; i++) await f.post(path);
  const limited = await f.post(path,429);
  assert.equal(limited.code,'rate_limited');
  assert.equal(f.requests.length,120);
});

test('category keyword fusion surfaces pending gas spring candidates without auto-receiving',async t => {
  const f = await fixture(t,[
    {id:'gs-1',ordinal:1,kind:'standard',name:'ACE GS-12-40-AA-90N 气弹簧',spec:'气动元件',unit:'颗',quantity:4},
    {id:'gs-2',ordinal:2,kind:'standard',name:'ACE气弹簧GS-12-40',spec:'气动元件',unit:'颗',quantity:4},
    {id:'tap-1',ordinal:3,kind:'standard',name:'直槽含钴丝锥',spec:'M3',unit:'支',quantity:10},
  ]);
  f.response = {sceneType:'express_label',extracted:{keywords:['快递标签','气弹簧','五金'],specs:[]},matches:[]};
  const gs = await f.post('/ai-recognize?mode=express');
  assert.deepEqual(gs.matches.map(m => m.itemId).sort(),['gs-1','gs-2']);
  assert.ok(gs.matches.every(m => m.confidence < .8 && m.autoSelect === false));
  f.response = {sceneType:'express_label',extracted:{keywords:['丝锥'],specs:['M3']},matches:[]};
  const tap = await f.post('/ai-recognize?mode=express');
  assert.deepEqual(tap.matches.map(m => [m.itemId,m.confidence,m.autoSelect]),[['tap-1',.78,false]]);
});

test('re-photographing already stocked items reports alreadyReceived and blocks duplicate pending matches',async t => {
  const f = await fixture(t,items);
  // First receive bolt into stock
  const received = await f.post('/pending/batch-receive?location=B-02&itemIds=bolt',201);
  assert.equal(received.received.length,1);
  // Even if model tries to return stocked bolt in matches, fuseMatches rejects it and alreadyReceived catches it
  f.response = {
    sceneType:'fastener_box',
    summary:'圆通快递盒 M3×12 12.9级',
    extracted:{trackingNumbers:['SF1234567890'],specs:['M3×12','12.9级']},
    matches:[{itemId:'bolt',confidence:0.98,reason:'模型误放已入库项'}],
    alreadyReceivedMatches:[{itemId:'bolt',confidence:0.97,reason:'已入库螺丝'}],
  };
  const dup = await f.post('/ai-recognize?mode=express');
  assert.equal(dup.matches.some(m => m.itemId === 'bolt'),false);
  const hit = dup.alreadyReceived.find(item => item.itemId === 'bolt');
  assert.ok(hit, JSON.stringify(dup.alreadyReceived));
  assert.equal(hit.location,'B-02');
  assert.equal(hit.actorName,'库管');
  assert.ok(hit.confidence >= 0.92);
});
