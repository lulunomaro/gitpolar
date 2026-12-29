import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { startMemberServer } from './member-upload-fixture.mjs';

const exec = promisify(execFile), zero = '0'.repeat(40);
const bytes = Buffer.from([0,255,128,13,10,0,195,40]);
function upload(head, entries=[['实测 数据.bin',bytes]], directory='', branch='main') {
  const data = new FormData();
  for (const [key,value] of Object.entries({branch,directory,message:'上传实测文件'})) data.set(key,value);
  if (head !== undefined) data.set('expectedHead',head);
  for (const [name,content] of entries) data.append('files',new Blob([content]),name);
  return data;
}

test('verified member repository contributions over HTTP, Git and LFS', {timeout:180000}, async t => {
  const {origin,directory,request,call,close} = await startMemberServer(); t.after(close);
  const own = '/api/repos/uploads-own', upstream = '/api/repos/upstream';
  const info = await call('member','/api/session');
  assert.equal(info.user.role,'reader'); assert.equal(info.user.contributor,true);
  assert.notEqual((await call('reader','/api/session')).user.contributor,true);
  await call('reader','/api/repos','POST',{name:'forbidden'},403);
  const fresh=await call('member','/api/repos','POST',{name:'uploads-own',initialize:false,creator_id:1},201);
  assert.equal(fresh.creator_id,info.user.id); assert.equal(fresh.empty,true);
  const team=await call('owner','/api/repos','POST',{name:'upstream'},201);
  const raw = async (repo,path,ref='main') => {
    const res = await request('member',repo+'/raw?'+new URLSearchParams({path,ref}));
    assert.equal(res.status,200); return Buffer.from(await res.arrayBuffer());
  };
  let tip;
  await t.test('first commit, subdirectories, raw bytes, file locks and compare-and-swap', async () => {
    for (const [who,path] of [['reader',own],['member',upstream]]) await call(who,path+'/uploads','POST',upload(zero),403);
    await call('member',own+'/uploads','POST',upload(zero),403,{origin:'http://unrelated.invalid'});
    await call('member',own+'/uploads','POST',upload(undefined),400);
    const first=await call('member',own+'/uploads','POST',upload(zero,[['零.bin',bytes],['说明.txt','第一版'],['empty',Buffer.alloc(0)]], '记录'),201);
    assert.deepEqual(await raw(own,'记录/零.bin'),bytes);
    assert.deepEqual(await raw(own,'记录/empty'),Buffer.alloc(0));
    assert.equal((await call('member',own+'/browse?ref=main')).commit.author,'member');
    const lock=(await call('writer',own+'/locks','POST',{path:'记录/零.bin'},201)).lock;
    await call('member',own+'/uploads','POST',upload(first.oid,[['零.bin',bytes]],'记录'),409);
    await call('member',own+'/locks/'+lock.id+'/unlock','POST',{force:true},403);
    await call('writer',own+'/locks/'+lock.id+'/unlock','POST',{});
    const races=await Promise.all([1,2].map(i=>request('member',own+'/uploads','POST',upload(first.oid,[[i+'.bin',bytes]]))));
    assert.deepEqual(races.map(r=>r.status).sort(),[201,409]);
    tip=(await races.find(r=>r.status===201).json()).oid;
    await call('member',own+'/uploads','POST',upload(zero),409);
    await call('member',own+'/uploads','POST',upload(tip,undefined,'a/../b'),400);
    await call('member',own+'/uploads','POST',upload(tip,Array.from({length:11},(_,i)=>[i+'.txt','a'])),400);
    await call('member',own+'/uploads','POST',upload(tip,[['a',bytes],['a',bytes]]),400);
    await call('member',own+'/uploads','POST',upload(tip,[['big.bin',Buffer.alloc(info.uploadLimits.fileBytes+1)]]),413);
    assert.equal((await call('member',own+'/branches')).branches[0].oid,tip);
  });
  await t.test('Office writes reach the Office handler only for a writable repository', async () => {
    // Unsupported operation distinguishes the Office handler's 405 from the repository gate's 403.
    await call('member',own+'/office/preview?path=sample.docx','POST',{},405);
    await call('member',upstream+'/office/preview?path=sample.docx','POST',{},403);
    await call('reader',own+'/office/preview?path=sample.docx','POST',{},403);
    await call('writer',upstream+'/office/preview?path=sample.docx','POST',{},405);
  });
  await t.test('web upload honors staged Git LFS attributes, object availability and byte limit',async () => {
    const result=await call('member',own+'/uploads','POST',upload(tip,[['sample.model',bytes],['.gitattributes','*.model filter=lfs diff=lfs merge=lfs -text\n']]),201);
    const file=(await call('member',own+'/browse?ref=main&path=sample.model')).file;
    assert.equal(file.lfs,true); assert.equal(file.lfsAvailable,true);
    assert.equal(file.lfsOid,createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(await raw(own,'sample.model'),bytes);
    await call('member',own+'/uploads','POST',upload(result.oid,[['big.model',Buffer.alloc(2*1024**2+1)]]),413);
    assert.equal((await call('member',own+'/branches')).branches[0].oid,result.oid);
    // Streaming staging directory under lfs/<repoId>/.web-upload-tmp must leave no orphan files behind.
    const lfsRepoDir = join(directory, 'lfs', fresh.id);
    const lfsEntries = await readdir(lfsRepoDir);
    assert.equal(lfsEntries.includes('.web-upload-tmp'), false);
  });
  await t.test('reuse fork and PR, preserve target branches and legacy writer path',async () => {
    const base=team.branchList[0].oid;
    const spec={mode:'contribution',base:'main',expectedHead:base};
    await call('reader',upstream+'/forks','POST',spec,403);
    await call('member',upstream+'/forks','POST',{...spec,expectedHead:zero},409);
    // A pre-existing, manually named fork may be behind the target.
    await call('member',upstream+'/forks','POST',{name:'my-existing-fork'},201);
    const {oid:newBase}=await call('writer',upstream+'/file','PUT',{branch:'main',expectedHead:base,path:'folder/note',text:'writer'});
    const prepare=()=>call('member',upstream+'/forks','POST',{...spec,expectedHead:newBase});
    const [a,b]=await Promise.all([prepare(),prepare()]); assert.deepEqual(a,b);
    assert.equal(a.name,'my-existing-fork'); assert.equal(a.expectedHead,newBase);
    const source='/api/repos/'+a.name;
    const revision=await call('member',source+'/uploads','POST',upload(a.expectedHead,undefined,'folder',a.branch),201);
    const proposal={base:'main',head:a.branch,source:a.name,title:'设计记录',reuse:true,expectedHead:revision.oid};
    const [pr,same]=await Promise.all([1,2].map(()=>call('member',upstream+'/pulls','POST',proposal,201)));
    assert.equal(same.number,pr.number); assert.equal((await prepare()).pull,pr.number);
    assert.equal((await call('member',upstream+'/pulls')).pulls.length,1);
    assert.deepEqual((await call('owner',upstream+'/branches')).branches.map(b=>b.oid),[newBase]);
    assert.deepEqual(await raw(source,'folder/实测 数据.bin',a.branch),bytes);
    await call('member',upstream+'/pulls','POST',{...proposal,source:'upstream',head:'main'},403);
    await call('reader',upstream+'/pulls','POST',proposal,403);
    for (const [path,method,payload] of [['branches','POST',{name:'other',from:'main'}],['branches','DELETE',{name:'main',expectedOid:newBase}],['file','PUT',{branch:'main',text:'no',path:'note'}],['locks','POST',{path:'README.md'}],[`pulls/${pr.number}/merge`,'POST',{baseOid:newBase,headOid:revision.oid}],[`pulls/${pr.number}/resolve`,'POST',{}],['rules','PUT',{}]])
      await call('member',upstream+'/'+path,method,payload,403);
    await call('writer',upstream+'/rules','PUT',{auto:false,requireReview:true},403);
    await call('owner',upstream+'/rules','PUT',{auto:false,requireReview:true});
    await call('owner',upstream+`/pulls/${pr.number}/merge`,'POST',{baseOid:newBase,headOid:revision.oid},409);
    const album=await call('owner','/api/repos','POST',{name:'album-gate',kind:'album'},201);
    await call('member','/api/repos/album-gate/uploads','POST',upload(album.branchList[0].oid),403);
    await call('writer','/api/repos/album-gate/uploads','POST',upload(album.branchList[0].oid),409);
    await call('writer','/api/repos/album-gate/file','PUT',{branch:'main',path:'note',text:'no'},403);
    await call('reader','/api/repos/album-gate/album/pulls/uploads?name=x.png','PUT',bytes,403);
  });
  await t.test('real git push, LFS push and hydrated clone on owned repo only', async () => {
    const token=(await call('member','/api/tokens','POST',{name:'fixture git'},201)).token;
    const auth='Basic '+Buffer.from('member:'+token).toString('base64'), headers={Authorization:auth};
    const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(directory,'empty.gitconfig'),GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_VALUE_0:'Authorization: '+auth};
    const git=(args,cwd=directory)=>exec('git',args,{env,cwd,windowsHide:true,timeout:60000});
    const remote=origin+'/polar-lab/uploads-own.git', work=join(directory,'client'), clone=join(directory,'clone');
    await git(['clone',remote,work]); await git(['lfs','install','--local'],work);
    await git(['config','user.name','member'],work); await git(['config','user.email','member@local'],work);
    await writeFile(join(work,'native.model'),bytes); await git(['add','native.model'],work);
    await git(['commit','-m','LFS native'],work); await git(['push','origin','main'],work);
    assert.deepEqual(await raw(own,'native.model'),bytes);
    await git(['-c','filter.lfs.process=git-lfs filter-process','-c','filter.lfs.required=true','clone',remote,clone]);
    assert.deepEqual(await readFile(join(clone,'native.model')),bytes);
    const object={oid:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
    const locks=await call(null,'/polar-lab/uploads-own.git/info/lfs/locks','POST',{path:'native.model'},201,headers);
    await call(null,'/polar-lab/uploads-own.git/info/lfs/locks/verify','POST',{},200,headers);
    await call(null,'/polar-lab/uploads-own.git/info/lfs/locks/'+locks.lock.id+'/unlock','POST',{},200,headers);
    await assert.rejects(git(['push',origin+'/polar-lab/upstream.git','HEAD:refs/heads/not-allowed'],work),e=>/403|permission|权限/i.test(e.stderr));
    for (const [suffix,method,payload] of [['/objects/batch','POST',{operation:'upload',objects:[object]}],['/objects/'+object.oid,'PUT',bytes],['/objects/'+object.oid+'/verify','POST',object],['/locks','POST',{path:'a'}],['/locks/verify','POST',{}]])
      await call(null,'/polar-lab/upstream.git/info/lfs'+suffix,method,payload,403,headers);
    const denied=(await call('reader','/api/tokens','POST',{name:'fixture denied'},201)).token;
    const ro={Authorization:'Bearer '+denied};
    await call(null,'/polar-lab/uploads-own.git/info/refs?service=git-receive-pack','GET',undefined,403,ro);
    await call(null,'/polar-lab/uploads-own.git/info/lfs/objects/batch','POST',{operation:'upload',objects:[object]},403,ro);
  });
});

test('default web repository upload limits expose 5 GiB without env override', {timeout:30000}, async t => {
  const {call,close} = await startMemberServer({
    WEB_UPLOAD_MAX_FILE_BYTES: undefined,
    WEB_UPLOAD_MAX_TOTAL_BYTES: undefined,
  });
  t.after(close);
  const session = await call('member', '/api/session');
  assert.deepEqual(session.uploadLimits, {
    files: 10,
    fileBytes: 5 * 1024 ** 3,
    totalBytes: 5 * 1024 ** 3,
  });
});
