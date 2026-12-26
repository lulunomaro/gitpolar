import {randomUUID} from 'node:crypto';
import {db,now} from './store.mjs';
import {body,fail,hash,json,random,requireAuth} from './auth.mjs';
import {nasGitPath} from './firmware-git.mjs';
import {filePath,smartHttp} from './git.mjs';
import {runTx} from './core/tx.mjs';

db.exec(`
 CREATE TABLE IF NOT EXISTS fw_stations(
   id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), label TEXT NOT NULL,
   secret TEXT NOT NULL UNIQUE, seen INTEGER, session TEXT, snapshot TEXT NOT NULL DEFAULT '{}',
   last_batch INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS fw_jobs(
   id TEXT PRIMARY KEY, station TEXT NOT NULL REFERENCES fw_stations(id) ON DELETE CASCADE,
   kind TEXT NOT NULL, request TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL,
   result TEXT, created TEXT NOT NULL, updated TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS fw_jobs_station ON fw_jobs(station,state);
 CREATE TABLE IF NOT EXISTS fw_samples(
   seq INTEGER PRIMARY KEY, station TEXT NOT NULL REFERENCES fw_stations(id) ON DELETE CASCADE,
   sample TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS fw_samples_station ON fw_samples(station,seq);
 CREATE TABLE IF NOT EXISTS fw_verification(
   id TEXT PRIMARY KEY, station TEXT NOT NULL REFERENCES fw_stations(id), flash TEXT NOT NULL REFERENCES fw_jobs(id),
   actor INTEGER NOT NULL REFERENCES users(id), outcome TEXT NOT NULL, note TEXT NOT NULL, identity TEXT, created TEXT NOT NULL);
`);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const cutoff = 30000;
const online = station => station.seen && station.seen >= Date.now()-cutoff;
const getJob = id => db.prepare('SELECT * FROM fw_jobs WHERE id=?').get(id);
function publicJob(row, detail=false) {
  const {source=null,profile,generate,build,path} = JSON.parse(row.payload);
  const result = JSON.parse(row.result);
  if (!detail && row.kind==='edit' && result) delete result.text;
  return {id:row.id,kind:row.kind,state:row.state,source,profile,generate,build,path,
    result,created:row.created,updated:row.updated};
}
function boundedText(value, max) {
  return typeof value === 'string' && value.trim() && value.length<=max;
}
function stationStatus(row) {
  const status = JSON.parse(row.snapshot);
  status.identity = freshIdentity(row);
  return {id:row.id,label:row.label,online:Boolean(online(row)),lastSeen:row.seen,status};
}
function freshIdentity(row) {
  const state = JSON.parse(row.snapshot);
  return online(row) && state.port && !state.serialError ? state.identity || null : null;
}
function exchange(stationId, data) {
  if (!uuid.test(data.session) || !Number.isSafeInteger(data.batch) || data.batch<1 ||
      !Array.isArray(data.samples) || data.samples.length>256 || !data.status || typeof data.status!=='object') fail(400,'工位心跳数据无效。');
  return runTx(() => {
    // 读取请求体期间可能已有另一份心跳完成，批次判断和采样入库须使用同一事务。
    const station = db.prepare('SELECT id,session,seen,last_batch FROM fw_stations WHERE id=?').get(stationId);
    const sameSession = station.session === data.session;
    if (!sameSession && online(station)) fail(409,'此工位已有进程连接。');
    if (sameSession && data.batch < station.last_batch) fail(409,'工位心跳数据已过期。');
    const quietRetry = sameSession && data.batch === station.last_batch;
    if (!quietRetry) {
      if (sameSession && data.batch !== station.last_batch+1) fail(409,'工位批次序号不符合预期。');
      if (data.completed) {
        const done = data.completed, row = getJob(done.id);
        if (!row || row.station !== station.id || !['ok','failed'].includes(done.state)) fail(400,'找不到对应的已完成操作。');
        if (sameSession && row.state === 'running') {
          db.prepare('UPDATE fw_jobs SET state=?,result=?,updated=? WHERE id=?').run(done.state,JSON.stringify(done.result ?? {}),now(),row.id);
        }
      }
      // 已领取的烧录在断线或进程重启后不能自动重放。
      if (!sameSession) {
        db.prepare("UPDATE fw_jobs SET state='unknown',updated=? WHERE station=? AND state='running'").run(now(),station.id);
      }
      if (station.seen && !online(station)) {
        db.prepare("UPDATE fw_jobs SET state='expired',updated=? WHERE station=? AND kind='flash' AND state='queued'").run(now(),station.id);
      }
      if (!sameSession || !online(station)) {
        db.prepare("UPDATE fw_jobs SET state='expired',updated=? WHERE station=? AND kind='serial-write' AND state='queued'").run(now(),station.id);
      }
      if (data.samples.length) {
        const insert = db.prepare('INSERT INTO fw_samples(station,sample) VALUES(?,?)');
        for (const sample of data.samples) insert.run(station.id,JSON.stringify(sample));
        db.prepare('DELETE FROM fw_samples WHERE station=? AND seq < (SELECT seq FROM fw_samples WHERE station=? ORDER BY seq DESC LIMIT 1 OFFSET 511)').run(station.id,station.id);
      }
      db.prepare('UPDATE fw_stations SET session=?,seen=?,snapshot=?,last_batch=? WHERE id=?').run(data.session,Date.now(),JSON.stringify(data.status),data.batch,station.id);
    }
    let job = db.prepare("SELECT * FROM fw_jobs WHERE station=? AND state='running' ORDER BY rowid LIMIT 1").get(station.id);
    if (!quietRetry && !job && !data.active) {
      job = db.prepare("SELECT * FROM fw_jobs WHERE station=? AND state='queued' ORDER BY rowid LIMIT 1").get(station.id);
      if (job) db.prepare("UPDATE fw_jobs SET state='running',updated=? WHERE id=?").run(now(),job.id);
    }
    return {batch:data.batch,job:job && !data.active ? {id:job.id,kind:job.kind,...JSON.parse(job.payload)} : null};
  });
}
async function enqueue(station,user,input,services) {
  if (!uuid.test(input.id)) fail(400,'需要提供唯一的操作 UUID。');
  const request = JSON.stringify(input,Object.keys(input).sort());
  const existing = getJob(input.id);
  if (existing) {
    if (existing.station!==station.id || existing.request!==request) fail(409,'此操作 ID 已被使用。');
    return publicJob(existing);
  }
  if (!online(station)) fail(409,'请先连接这台 Windows 工位。');
  let payload = {};
  switch (input.kind) {
    case 'serial-open':
      if (!/^COM[1-9][0-9]{0,3}$/i.test(input.port || '') || !Number.isInteger(input.baud) || input.baud<300 || input.baud>4000000) fail(400,'请选择串口和波特率。');
      payload = {port:input.port.toUpperCase(),baud:input.baud};
      if (input.bits!==undefined || input.parity!==undefined || input.stops!==undefined) {
        if (![5,6,7,8].includes(input.bits) || !['N','E','O','M','S'].includes(input.parity) || ![1,1.5,2].includes(input.stops)) fail(400,'串口参数无效。');
        if (!JSON.parse(station.snapshot).serialTools) fail(409,'请更新 Windows 工位程序后设置串口参数。');
        Object.assign(payload,{bits:input.bits,parity:input.parity,stops:input.stops});
      }
      break;
    case 'serial-close':
      if (input.connection===undefined) break;
      // 网页发起的关闭和写入都绑定到打开时的连接，不能落到后来接入的设备上。
    case 'serial-write': {
      const snapshot=JSON.parse(station.snapshot);
      if (!snapshot.serialTools || !snapshot.port || !uuid.test(input.connection) || snapshot.connection!==input.connection) fail(409,'串口连接已更换，请刷新工位状态。');
      payload.connection=input.connection;
      if (input.kind==='serial-write') {
        if (db.prepare("SELECT 1 FROM fw_jobs WHERE station=? AND state IN ('queued','running') LIMIT 1").get(station.id)) fail(409,'工位正在执行其他操作，稍后再发送。');
        if (typeof input.data!=='string' || input.data.length>5464) fail(400,'每次发送限 4096 字节。');
        const bytes=Buffer.from(input.data,'base64');
        if (!bytes.length || bytes.length>4096 || bytes.toString('base64')!==input.data) fail(400,'发送数据格式无效。');
        payload.data=input.data;
      }
      break;
    }
    case 'edit':
    case 'build':
    case 'flash': {
      if (!boundedText(input.profile,100)) fail(400,'请选择工作站目标。');
      const source = await services.recordSource(user,input);
      payload = {source,profile:input.profile,generate:input.generate===true};
      if (input.kind==='edit') {
        filePath(input.path);
        if (input.path.length>1024 || !/\.(?:c|h|cpp|hpp)$/i.test(input.path)) fail(400,'请选择 C 或 C++ 源文件。');
        payload.path = input.path;
      }
      if (input.kind==='flash') {
        const built = getJob(input.build || '');
        if (!built || built.station!==station.id || built.kind!=='build' || built.state!=='ok') fail(409,'请选择在此工位成功完成的构建。');
        const prior = JSON.parse(built.payload);
        if (JSON.stringify(prior)!==JSON.stringify(payload)) fail(409,'所选版本或目标与构建不匹配。');
        payload.build = built.id;
        payload.sha256 = JSON.parse(built.result).sha256;
        if (!/^[0-9a-f]{64}$/.test(payload.sha256 || '')) fail(409,'此构建没有经过验证的固件镜像。');
      }
      break;
    }
    default: fail(400,'不支持此工位操作。');
  }
  const raced = getJob(input.id);
  if (raced && raced.station===station.id && raced.request===request) return publicJob(raced);
  if (raced) fail(409,'此操作 ID 已被使用。');
  db.prepare("INSERT INTO fw_jobs(id,station,kind,request,payload,state,created,updated) VALUES(?,?,?,?,?,'queued',?,?)")
    .run(input.id,station.id,input.kind,request,JSON.stringify(payload),now(),now());
  return publicJob(getJob(input.id));
}
const SERIAL_ONLY_JOB_KINDS = new Set(['serial-open', 'serial-write', 'serial-close']);
const SERIAL_LOCKED_SERVICES = Object.freeze({
  recordSource() {
    fail(403, '安全拦截：个人 MCP 已物理禁止远程固件烧录（flash）与未授权工位任务。');
  },
});
function assertStationUser(user, write = false) {
  if (!user || typeof user !== 'object' || !user.id) fail(401, '请先登录。');
  if (user.disabled) fail(403, '账号已停用。');
  if (user.personalOnly || user.agency || user.role === 'agency') fail(403, '当前账号无权访问团队固件工位。');
  if (write && user.role === 'reader') fail(403, '只读账号不能执行工位操作。');
}
function ownedStation(user, stationId) {
  const id = typeof stationId === 'string' ? stationId : '';
  const station = id ? db.prepare('SELECT * FROM fw_stations WHERE id=? AND owner=?').get(id, user.id) : null;
  if (!station) fail(404, '找不到该工位。');
  return station;
}
function readStationSamples(station, rawAfter = 0) {
  const after = rawAfter === '' || rawAfter === undefined || rawAfter === null ? 0 : Number(rawAfter);
  if (!Number.isSafeInteger(after) || after < 0) fail(400, '串口记录游标无效。');
  const records = db.prepare('SELECT seq,sample FROM fw_samples WHERE station=? AND seq>? ORDER BY seq LIMIT 128').all(station.id, after);
  return { samples: records.map(r => ({ seq: r.seq, data: JSON.parse(r.sample) })), identity: freshIdentity(station) };
}

export const firmwareStationService = Object.freeze({
  async listStations(user) {
    assertStationUser(user, false);
    return { stations: db.prepare('SELECT * FROM fw_stations WHERE owner=?').all(user.id).map(stationStatus) };
  },
  async getStation(user, stationId) {
    assertStationUser(user, false);
    return stationStatus(ownedStation(user, stationId));
  },
  async getSamples(user, stationId, options = {}) {
    assertStationUser(user, false);
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail(400, '请提交 JSON 对象。');
    const { after = 0 } = options;
    return readStationSamples(ownedStation(user, stationId), after);
  },
  async enqueueSerialJob(user, stationId, input) {
    assertStationUser(user, true);
    if (!SERIAL_ONLY_JOB_KINDS.has(input?.kind)) {
      fail(403, '安全拦截：个人 MCP 已物理禁止远程固件烧录（flash）与未授权工位任务。');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请提交 JSON 对象。');
    const station = ownedStation(user, stationId);
    return enqueue(station, user, input, SERIAL_LOCKED_SERVICES);
  },
});

export async function stationApi(req,res,action,params,services) {
  if (action.startsWith('station/')) {
    const key = (req.headers.authorization || '').replace(/^Bearer /,'');
    const station = key && db.prepare('SELECT id,owner FROM fw_stations WHERE secret=?').get(hash(key));
    if (!station) fail(401,'工位标识无效。');
    if (action==='station/exchange' && req.method==='POST') {
      return json(res,exchange(station.id,await body(req,512*1024)));
    }
    const source = /^station\/source\/([a-f0-9-]{36})\/repo\.git\/(info\/refs|git-upload-pack)$/.exec(action);
    if (nasGitPath && source) {
      const job = getJob(source[1]);
      if (!job || job.station!==station.id || !['build','edit'].includes(job.kind) || job.state!=='running') fail(403,'此工位没有对应的源码任务。');
      const advertise = source[2]==='info/refs' && req.method==='GET' && params.get('service')==='git-upload-pack';
      if (!advertise && !(source[2]==='git-upload-pack' && req.method==='POST')) fail(405,'此接口只支持读取构建源码。');
      return smartHttp(req,res,{id:0},{id:station.owner,username:'station'},nasGitPath+'/'+source[2],advertise?'service=git-upload-pack':'');
    }
    fail(404,'找不到该工位接口。');
  }
  const user = requireAuth(req,res,req.method!=='GET');
  if (action==='stations') {
    if (req.method==='GET') return json(res,{stations:db.prepare('SELECT * FROM fw_stations WHERE owner=?').all(user.id).map(stationStatus)});
    if (req.method==='POST') {
      const {label} = await body(req);
      if (!boundedText(label,80)) fail(400,'请输入工位名称。');
      const id=randomUUID(), key='gp_station_'+random();
      db.prepare('INSERT INTO fw_stations(id,owner,label,secret) VALUES(?,?,?,?)').run(id,user.id,label,hash(key));
      return json(res,{id,key},201);
    }
  }
  const [,id,part,item] = action.split('/');
  const station = db.prepare('SELECT * FROM fw_stations WHERE id=? AND owner=?').get(id || '',user.id);
  if (!station) fail(404,'找不到该工位。');
  if (!part && req.method==='GET') return json(res,stationStatus(station));
  if (part==='samples' && req.method==='GET') {
    return json(res,readStationSamples(station,params.get('after')));
  }
  if (part==='compare' && req.method==='GET') return json(res,await services.compareDevice(freshIdentity(station),Object.fromEntries(params)));
  if (part==='jobs') {
    if (req.method==='POST' && !item) return json(res,await enqueue(station,user,await body(req),services),202);
    if (req.method==='GET' && !item) return json(res,{jobs:db.prepare('SELECT * FROM fw_jobs WHERE station=? ORDER BY rowid DESC LIMIT 50').all(id).map(publicJob)});
    const row = item && getJob(item);
    if (req.method==='GET' && row?.station===id) return json(res,publicJob(row,true));
  }
  if (part==='verification' && req.method==='GET') return json(res,{records:db.prepare('SELECT * FROM fw_verification WHERE station=? ORDER BY rowid DESC LIMIT 100').all(id).map(r=>({...r,identity:JSON.parse(r.identity)}))});
  if (part==='verification' && req.method==='POST') {
    const input=await body(req), flash=getJob(input.flash || '');
    if (!flash || flash.station!==id || flash.kind!=='flash' || flash.state!=='ok') fail(409,'请选择已完成的烧录操作。');
    if (!['passed','failed'].includes(input.outcome) || !boundedText(input.note,2000)) fail(400,'请记录实际观察到的结果。');
    const identity=freshIdentity(station), {source,build}=JSON.parse(flash.payload);
    if (input.outcome==='passed' && (!identity || identity.buildId!==build || ['oid','ref','family','repository'].some(k=>source[k]!==identity[k]))) fail(409,'在线板卡尚未上报此构建版本。');
    const key=randomUUID();
    db.prepare('INSERT INTO fw_verification(id,station,flash,actor,outcome,note,identity,created) VALUES(?,?,?,?,?,?,?,?)')
      .run(key,id,flash.id,user.id,input.outcome,input.note,JSON.stringify(identity),now());
    return json(res,{id:key,identity},201);
  }
  fail(404,'找不到该工位接口。');
}
