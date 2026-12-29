import { createHash,randomUUID } from 'node:crypto';
import { createReadStream,createWriteStream } from 'node:fs';
import { mkdir,stat,rename,unlink,writeFile } from 'node:fs/promises';
import { join,dirname } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { db,now } from './store.mjs';
import { lfsRoot,namespace,maxLfsBytes } from './config.mjs';
import { requestOrigin } from './request-origin.mjs';
import { requireAuth,body,fail } from './auth.mjs';
import { filePath, requireRepositoryWrite } from './git.mjs';

const mime='application/vnd.git-lfs+json';
const reply=(res,value,status=200)=>res.writeHead(status,{'Content-Type':mime}).end(JSON.stringify(value));
export const objectPath=(repo,oid)=>join(lfsRoot,repo.id,oid.slice(0,2),oid.slice(2,4),oid);
const validOid=oid=>typeof oid==='string' && /^[a-f0-9]{64}$/.test(oid);
function objectRecord(repo,oid) {
  if(!validOid(oid))fail(400,'LFS 对象 ID 无效。');
  const row=db.prepare('SELECT * FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,oid);
  if(!row)fail(404,'找不到该 LFS 对象。');
  return row;
}
async function storedObjectAvailable(record, target) {
  if (!record?.complete) return false;
  const info = await stat(target).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  return Boolean(info?.isFile() && info.size === record.size);
}
// Publish only complete bytes, using the same repository-scoped metadata as native LFS.
export async function webLfsPointer(repo, bytes) {
  if (bytes.length > maxLfsBytes) fail(413,'文件超过 Git LFS 大小限制。');
  const oid = createHash('sha256').update(bytes).digest('hex');
  const target = objectPath(repo,oid), temp = `${target}.${randomUUID()}.upload`;
  await mkdir(dirname(target),{recursive:true});
  try {
    await writeFile(temp,bytes,{flag:'wx',mode:0o600});
    await rename(temp,target);
    db.prepare('INSERT INTO lfs_objects(repo_id,oid,size,complete) VALUES(?,?,?,1) ON CONFLICT(repo_id,oid) DO UPDATE SET size=excluded.size,complete=1').run(repo.id,oid,bytes.length);
  } finally { await unlink(temp).catch(()=>{}); }
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`;
}
// Publish an already-streamed & hashed staging file directly into LFS storage without buffering in RAM.
export async function webLfsPointerFromFile(repo, tempPath, oid, size) {
  if (!validOid(oid) || !Number.isSafeInteger(size) || size < 0) fail(400, 'LFS 对象描述无效。');
  if (size > maxLfsBytes) fail(413, '文件超过 Git LFS 大小限制。');
  const target = objectPath(repo, oid);
  await mkdir(dirname(target), { recursive: true });
  const existing = db.prepare('SELECT size,complete FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id, oid);
  if (!await storedObjectAvailable(existing, target)) {
    try {
      await rename(tempPath, target);
    } catch (error) {
      if (error?.code === 'EXDEV') {
        const stage = `${target}.${randomUUID()}.upload`;
        try {
          await pipeline(createReadStream(tempPath), createWriteStream(stage, { flags: 'wx', mode: 0o600 }));
          await rename(stage, target);
        } finally {
          await unlink(stage).catch(() => {});
        }
      } else {
        const info = await stat(target).catch(() => null);
        if (!info?.isFile() || info.size !== size) throw error;
      }
    }
  }
  db.prepare('INSERT INTO lfs_objects(repo_id,oid,size,complete) VALUES(?,?,?,1) ON CONFLICT(repo_id,oid) DO UPDATE SET size=excluded.size,complete=1').run(repo.id, oid, size);
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;
}
export async function verifyWebPointer(repo, pointer) {
  const record = db.prepare('SELECT size,complete FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,pointer.oid);
  if (record?.size !== pointer.size || !await storedObjectAvailable(record,objectPath(repo,pointer.oid)))
    fail(409,'请先使用 Git LFS 上传此指针的原文件。');
}
function lfsWriter(req,res,repo) {
  const user = requireAuth(req,res,false,false,true);
  requireRepositoryWrite(repo,user);
  return user;
}
export function lockList(repo,params) {
  return db.prepare('SELECT l.*,u.username FROM locks l JOIN users u ON u.id=l.owner_id WHERE l.repo_id=? ORDER BY l.locked_at,l.id').all(repo.id)
    .filter(l=>(!params.path||l.path===params.path)&&(!params.id||l.id===params.id));
}
const presentLock=l=>({id:l.id,path:l.path,locked_at:l.locked_at,owner:{name:l.username}});
function paginate(locks,params) {
  const start=Math.max(0,Number(params.cursor)||0),limit=Math.min(1000,Math.max(1,Number(params.limit)||100));
  return {items:locks.slice(start,start+limit),next_cursor:start+limit<locks.length?String(start+limit):''};
}
export async function lfs(req,res,repo,suffix,searchParams,changed=()=>{}) {
  if(suffix==='/objects/batch' && req.method==='POST') {
    const initial=requireAuth(req,res,false,false,true);
    const values=await body(req);
    const upload=values.operation==='upload';
    if(!upload && values.operation!=='download')fail(400,'不支持此 LFS 操作。');
    if(upload)requireRepositoryWrite(repo,initial);
    if(values.hash_algo && values.hash_algo!=='sha256')fail(400,'仅支持 SHA-256 格式的 LFS 对象。');
    if(values.transfers && (!Array.isArray(values.transfers)||!values.transfers.includes('basic')))fail(406,'仅支持基本 LFS 传输适配器。');
    if(!Array.isArray(values.objects)||values.objects.length>1000)fail(400,'LFS 对象列表无效。');
    const objects=[];
    for(const object of values.objects) {
      if(!validOid(object.oid)||!Number.isSafeInteger(object.size)||object.size<0)fail(400,'LFS 对象描述无效。');
      const {oid,size}=object;
      if(size>maxLfsBytes){objects.push({oid,size,error:{code:413,message:`LFS 对象超过 LFS_MAX_BYTES 限制（${maxLfsBytes}）。`}});continue;}
      let record=db.prepare('SELECT * FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,oid);
      if(upload && !record) {
        db.prepare('INSERT OR IGNORE INTO lfs_objects(repo_id,oid,size) VALUES(?,?,?)').run(repo.id,oid,size);
        record=db.prepare('SELECT * FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,oid);
      }
      if(upload && record && !record.complete && record.size!==size) {
        db.prepare('UPDATE lfs_objects SET size=? WHERE repo_id=? AND oid=? AND complete=0').run(size,repo.id,oid);
        record=db.prepare('SELECT * FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,oid);
      }
      if(record && record.size!==size){objects.push({oid,size,error:{code:422,message:'LFS 对象大小与其哈希对应的记录不符。'}});continue;}
      const exists = await storedObjectAvailable(record, objectPath(repo, oid));
      const href=new URL(`/${namespace}/${repo.name}.git/info/lfs/objects/${oid}`,requestOrigin()).href;
      if(upload) {
        objects.push({oid,size,authenticated:true,...(!exists?{actions:{upload:{href,header:{...(req.headers.authorization?{Authorization:req.headers.authorization}:{})}},verify:{href:href+'/verify',header:{...(req.headers.authorization?{Authorization:req.headers.authorization}:{})}}}}:{})});
      } else if(exists) objects.push({oid,size,authenticated:true,actions:{download:{href,header:{...(req.headers.authorization?{Authorization:req.headers.authorization}:{})}}}});
      else objects.push({oid,size,error:{code:404,message:'此服务器上没有该 LFS 对象。'}});
    }
    return reply(res,{transfer:'basic',hash_algo:'sha256',objects});
  }
  const objectMatch=suffix.match(/^\/objects\/([a-f0-9]{64})(\/verify)?$/);
  if(objectMatch) {
    if(req.method==='GET')requireAuth(req,res,false,false,true);
    else lfsWriter(req,res,repo);
    const [,oid,verify]=objectMatch,record=objectRecord(repo,oid);
    const target=objectPath(repo,oid);
    if(req.method==='GET' && !verify) {
      if (!await storedObjectAvailable(record, target)) fail(404, 'LFS 对象缺失或不完整。');
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':record.size});
      return pipeline(createReadStream(target),res);
    }
    if(req.method==='PUT' && !verify) {
      await mkdir(dirname(target),{recursive:true});
      const temp=`${target}.${randomUUID()}.upload`;
      const hash=createHash('sha256');let size=0;
      const counter=new Transform({transform(chunk,encoding,callback){size+=chunk.length;if(size>record.size)return callback(new Error('LFS 大小超过声明的大小。'));hash.update(chunk);callback(null,chunk);}});
      try {
        await pipeline(req,counter,createWriteStream(temp,{flags:'wx',mode:0o600}));
        if(size!==record.size || hash.digest('hex')!==oid)fail(422,'LFS 的 SHA-256 或字节长度校验失败。');
        await rename(temp,target);
        // A competing batch may have changed pending metadata while this verified upload streamed.
        db.prepare('UPDATE lfs_objects SET size=?,complete=1 WHERE repo_id=? AND oid=?').run(size,repo.id,oid);
        res.writeHead(200).end();return;
      }finally{await unlink(temp).catch(()=>{});}
    }
    if(req.method==='POST' && verify) {
      const values=await body(req);
      if(values.oid!==oid||values.size!==record.size||!await storedObjectAvailable(record,target))fail(422,'LFS 对象校验失败。');
      return reply(res,{});
    }
    fail(405,'不支持此 LFS 对象请求方法。');
  }
  if(suffix==='/locks' && req.method==='GET') {
    requireAuth(req,res,false,false,true);
    const page=paginate(lockList(repo,Object.fromEntries(searchParams)),Object.fromEntries(searchParams));
    return reply(res,{locks:page.items.map(presentLock),next_cursor:page.next_cursor});
  }
  if(suffix==='/locks' && req.method==='POST') {
    const user=lfsWriter(req,res,repo),values=await body(req);
    filePath(values.path);
    const result=createLock(repo,user,values.path);
    if(!result.created)return reply(res,{message:'文件已被锁定。',lock:presentLock(result.lock)},409);
    changed(repo.name);
    return reply(res,{lock:presentLock(result.lock)},201);
  }
  if(suffix==='/locks/verify' && req.method==='POST') {
    const user=lfsWriter(req,res,repo),values=await body(req);
    const page=paginate(lockList(repo,{}),values);
    return reply(res,{ours:page.items.filter(l=>l.owner_id===user.id).map(presentLock),theirs:page.items.filter(l=>l.owner_id!==user.id).map(presentLock),next_cursor:page.next_cursor});
  }
  const unlock=suffix.match(/^\/locks\/([a-f0-9-]+)\/unlock$/);
  if(unlock && req.method==='POST') {
    const user=lfsWriter(req,res,repo),values=await body(req);
    const lock=releaseLock(repo,user,unlock[1],values.force);
    changed(repo.name);
    return reply(res,{lock:presentLock(lock)});
  }
  fail(404,'找不到该 LFS 接口。');
}

export function createLock(repo,user,path) {
  filePath(path);
  const existing=lockList(repo,{path})[0];
  if(existing)return {created:false,lock:existing};
  const lock={id:randomUUID(),path,locked_at:now(),username:user.username,owner_id:user.id};
  db.prepare('INSERT INTO locks(id,repo_id,path,owner_id,locked_at) VALUES(?,?,?,?,?)').run(lock.id,repo.id,path,user.id,lock.locked_at);
  return {created:true,lock};
}
export function releaseLock(repo,user,id,force=false) {
  const lock=lockList(repo,{id})[0];
  if(!lock)fail(404,'找不到指定的文件锁。');
  if(lock.owner_id!==user.id && !(force===true && user.role==='admin'))fail(403,'仅文件锁持有人可以解锁，管理员也可强制解锁。');
  db.prepare('DELETE FROM locks WHERE id=?').run(lock.id);
  return lock;
}
