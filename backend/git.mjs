import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, unlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { db, getUser, now } from './store.mjs';
import { repoRoot, dataRoot, namespace, dbPath, lfsRoot } from './config.mjs';
import { contentDisposition, fail } from './auth.mjs';
import { albumRefError } from './album-policy.mjs';
import { resolveCreateRepoGroup } from './repo-groups.mjs';

export const ZERO = '0'.repeat(40);
export const namePattern = /^[\p{Script=Han}a-z0-9][\p{Script=Han}a-z0-9_\-]{0,47}$/u;
export const repoPath = name => resolve(repoRoot,namespace,`${name}.git`);
// The verified contributor flag is independent of the site-wide writer role.
export const canContribute = user => Boolean(user && !user.personalOnly &&
  (user.role === 'admin' || user.role === 'writer' || (user.role === 'reader' && user.contributor === true)));
export const canWriteRepository = (repo, user) => canContribute(user) &&
  (user.role !== 'reader' || repo.creator_id === user.id);
export function requireRepositoryWrite(repo, user) {
  if (!canWriteRepository(repo, user)) fail(403, '此账号没有该仓库的写入权限。');
}
export function filePath(path, empty = false) {
  if (typeof path !== 'string' || (!empty && !path) || path.startsWith('/') || path.includes('\\') || path.includes('\0') || (path && path.split('/').some(s=>!s || s==='.' || s==='..'))) fail(400,'仓库文件路径无效。');
  return path;
}
export function git(name, args, options = {}) {
  return new Promise((resolvePromise,reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT:'0', GIT_OPTIONAL_LOCKS:'0', ...options.env };
    delete env.GIT_DIR; delete env.GIT_WORK_TREE;
    const child = spawn('git',[...(name ? ['-c','core.quotepath=false','-C',repoPath(name),'--git-dir=.'] : []),...args],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    const chunks = []; let size = 0, errors = '';
    child.stdout.on('data',chunk=>{size+=chunk.length; if(size>(options.max || 32*1024*1024)) child.kill(); else chunks.push(chunk);});
    child.stderr.on('data',chunk=>errors=(errors+chunk).slice(-8192));
    child.on('error',reject);
    child.stdin.on('error',()=>{});
    child.on('close',code=>{
      if (size>(options.max || 32*1024*1024)) return reject(Object.assign(new Error('Git 输出超过配置的读取上限。'), {code:'GIT_OUTPUT_LIMIT'}));
      if(options.result) return resolvePromise({code,output:Buffer.concat(chunks).toString('utf8')});
      if(code && !options.allowFailure) { const error=new Error(errors.trim() || `Git 已退出，退出码为 ${code}。`); error.gitCode=code; return reject(error); }
      resolvePromise(options.buffer ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(options.input);
  });
}
const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;
export async function installHook(repo) {
  const entry = fileURLToPath(new URL('./pre-receive.mjs',import.meta.url)).replaceAll('\\','/');
  const content = `#!/bin/sh\nexec "$GITPOLAR_NODE" ${shellQuote(entry)}\n`;
  await writeFile(join(repoPath(repo.name),'hooks','pre-receive'),content,{mode:0o755});
}
export async function createRepository(user, values, prepare) {
  const {name,description='',initialize=true,cad=false,kind='files',group}=values;
  if (typeof name !== 'string' || !namePattern.test(name)) fail(400, '仓库名可用汉字、小写字母、数字、短横线和下划线，最多 48 个字符，须以汉字、字母或数字开头。');
  if(!['files','album'].includes(kind)) fail(400,'仓库类型无效。');
  if(typeof description!=='string' || description.length>240) fail(400,'描述最多可包含 240 个字符。');
  const groupName = resolveCreateRepoGroup(user, group);
  if(db.prepare('SELECT id FROM repos WHERE name=?').get(name)) fail(409,'仓库已存在。');
  const repo={id:randomUUID(),name,description,creator_id:user.id,created_at:now(),kind,group_name:groupName};
  db.prepare('INSERT INTO repos(id,name,description,creator_id,created_at,kind,group_name) VALUES(?,?,?,?,?,?,?)').run(repo.id,name,description,user.id,repo.created_at,kind,groupName);
  try {
    await mkdir(resolve(repoRoot,namespace),{recursive:true});
    // Exclusive directory creation protects an existing bare repository from reinitialization.
    await mkdir(repoPath(name));
    await git(null,['init','--bare','--object-format=sha1','--initial-branch=main',repoPath(name)]);
    await git(name,['config','http.receivepack','true']);
    await git(name,['config','receive.denyNonFastForwards','false']);
    await git(name,['config','core.logAllRefUpdates','true']);
    await installHook(repo);
    if(initialize) {
      const initial=[{path:'README.md',text:`# ${name}\n\n${description}\n`}];
      if (kind==='album') initial.push({path:'.gitpolar/album.json',text:JSON.stringify({version:1,title:name,albums:[],photos:[]})+'\n'},{path:'.gitattributes',text:'photos/** filter=lfs diff=lfs merge=lfs -text\n'});
      await commitFiles(repo,user,'main',initial,'初始提交');
    }
    if(cad) {
      const attributes=await readFile(fileURLToPath(new URL('../templates/solidworks.gitattributes',import.meta.url)),'utf8');
      const ignore=await readFile(fileURLToPath(new URL('../templates/solidworks.gitignore',import.meta.url)),'utf8');
      await commitFiles(repo,user,'main',[{path:'.gitattributes',text:attributes},{path:'.gitignore',text:ignore}],'为 SolidWorks 配置 Git LFS');
    }
    if (prepare) await prepare(repo);
    db.prepare("UPDATE repos SET status='ready' WHERE id=?").run(repo.id);
    return repo;
  } catch(error) { db.prepare("UPDATE repos SET status='error' WHERE id=?").run(repo.id); throw error; }
}
export async function branches(repo) {
  const result=await git(repo.name,['for-each-ref','--sort=-committerdate','--format=%(refname:strip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)','refs/heads/']);
  return result.trimEnd().split('\n').filter(Boolean).map(line=>{const[name,oid,date,author,message]=line.split('\0');return {name,oid,date,author,message};});
}

export async function tags(repo) {
  const result = await git(repo.name, ['for-each-ref', '--sort=-creatordate',
    '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)%00%(creatordate:iso-strict)%00%(subject)%00%(objecttype)%00%(*objecttype)', 'refs/tags/']);
  return result.trimEnd().split('\n').filter(Boolean).flatMap((line) => {
    const [name, object, peeled, date, message, type, peeledType] = line.split('\0');
    // Only commit tags can be browsed as repository snapshots.
    if (type !== 'commit' && peeledType !== 'commit') return [];
    return [{name, oid: type === 'commit' ? object : peeled, date, message}];
  });
}

export async function branchOverview(repo) {
  const [refs, tagList, symbolicHead] = await Promise.all([
    branches(repo), tags(repo), git(repo.name, ['symbolic-ref', '--short', 'HEAD'], {allowFailure: true}),
  ]);
  const head = symbolicHead.trim() || 'main';
  return {branches:refs,tags:tagList,defaultBranch:refs.some(b=>b.name===head)?head:refs[0]?.name||head};
}
export async function createBranch(repo,name,from,userId,superAdmin=false) {
  if(typeof name!=='string'||!name||name.length>255||name.startsWith('-')||name==='HEAD')fail(400,'分支名称无效。');
  await git(repo.name,['check-ref-format','refs/heads/'+name]).catch(()=>fail(400,'分支名称无效。'));
  if(typeof from!=='string'||!from)fail(400,'请选择源分支或提交。');
  const oid=await resolveRef(repo,from);
  const restriction = albumRefError(repo,'refs/heads/'+name,userId,superAdmin);
  if (restriction) fail(403,restriction);
  try {await git(repo.name,['update-ref','--create-reflog','-m','创建分支，起始版本为 '+from,'refs/heads/'+name,oid,ZERO]);}
  catch {fail(409,'此分支已存在，或名称与现有分支冲突。');}
  return {name,oid};
}
export async function deleteBranch(repo,name,expectedOid,userId,superAdmin=false) {
  const {branches:refs,defaultBranch}=await branchOverview(repo),branch=refs.find(b=>b.name===name);
  if(!branch)fail(404,'找不到该分支。');
  const restriction = albumRefError(repo,'refs/heads/'+name,userId,superAdmin);
  if (restriction) fail(403,restriction);
  if(name===defaultBranch)fail(409,'无法删除默认分支。');
  if(typeof expectedOid!=='string'||!/^[0-9a-f]{40}$/.test(expectedOid))fail(400,'请提供预期的分支提交 ID。');
  try {await git(repo.name,['update-ref','-d','refs/heads/'+name,expectedOid]);}
  catch {fail(409,'分支已更新，请刷新分支列表后再删除。');}
}

// Only immutable commit IDs are cached; branches and tags are resolved on every request.
const commitIds=new Map(),commitIndexes=new Map();
function remember(map,key,create,limit){
  if(map.has(key)){const value=map.get(key);map.delete(key);map.set(key,value);return value;}
  const value=create();map.set(key,value);while(map.size>limit)map.delete(map.keys().next().value);
  value.catch(()=>{if(map.get(key)===value)map.delete(key);});return value;
}
export async function resolveRef(repo,ref='main') {
  if(typeof ref!=='string' || !ref || ref.startsWith('-') || ref.includes('\0') || ref.length>255) fail(400,'Git 引用无效。');
  if(/^[0-9a-f]{40}$/.test(ref)) {
    try{return await remember(commitIds,repo.id+':'+ref,async()=>(await git(repo.name,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`])).trim(),128);}catch{fail(404,'找不到该提交。');}
  }
  for(const prefix of /^(refs\/heads\/|refs\/tags\/)/.test(ref) ? [''] : ['refs/heads/','refs/tags/']) {
    const oid=(await git(repo.name,['rev-parse','--verify','--end-of-options',`${prefix}${ref}^{commit}`],{allowFailure:true})).trim();
    if(/^[0-9a-f]{40}$/.test(oid)) return oid;
  }
  fail(404,'找不到该分支或标签。');
}
let feishuCommitMember;
function commitAuthorName(author, email) {
  if (!author || !email) return author;
  const login = author.toLowerCase();
  const address = email.toLowerCase();
  if (address !== `${login}@gitpolar.local` && address !== `${login}@local`) return author;
  // Standalone Git tools can open a database before Feishu has been configured.
  if (!feishuCommitMember) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='feishu_identities'").get()) return author;
    feishuCommitMember = db.prepare(`SELECT u.display_name AS name FROM users u
      JOIN feishu_identities f ON f.user_id=u.id WHERE u.username=?`);
  }
  return feishuCommitMember.get(login)?.name?.trim() || author;
}

export async function commitInfo(repo,ref,path) {
  const result=await git(repo.name,['--literal-pathspecs','log','-1','--format=%H%x00%an%x00%aI%x00%s%x00%ae',ref,...(path?['--',path]:[])]);
  const [oid,author,date,message,email='']=result.trimEnd().split('\0');
  const handle=/^([a-z0-9][a-z0-9_-]{0,47})@(?:local|gitpolar\.local)$/i.exec(email)?.[1];
  const team=' FROM users u WHERE NOT EXISTS(SELECT 1 FROM personal_workspaces w WHERE w.user_id=u.id) AND ';
  const names=handle?db.prepare('SELECT u.username'+team+'u.username=?').all(handle):db.prepare('SELECT u.username'+team+'(u.username=? OR u.display_name=?) LIMIT 2').all(author,author);
  return {hash:oid?.slice(0,7),oid,author,authorName:commitAuthorName(author,email),date,message,username:names.length===1?names[0].username:null};
}
export async function describe(repo,userId) {
  const {branches: refs, tags: tagList, defaultBranch} = await branchOverview(repo);
  const commit=refs.length?await commitInfo(repo,defaultBranch):{author:'',message:'空仓库',date:repo.created_at,hash:''};
  const prefs=db.prepare('SELECT kind FROM preferences WHERE user_id=? AND repo_id=?').all(userId,repo.id).map(r=>r.kind);
  const b=Object.fromEntries(refs.filter(r=>r.name!=='main').map(r=>[r.name,{oid:r.oid}]));
  const forkCount=db.prepare("SELECT count(*) n FROM repo_forks f JOIN repos r ON r.id=f.repo_id WHERE f.parent_id=? AND r.status='ready'").get(repo.id).n;
  const parent=db.prepare('SELECT r.name FROM repo_forks f JOIN repos r ON r.id=f.parent_id WHERE f.repo_id=?').get(repo.id)?.name;
  const { group_name: groupName = '', ...repoFields } = repo;
  return {...repoFields,group:groupName,forkCount,parent,owner:namespace,creator:getUser(repo.creator_id),albumUrl:repo.kind==='album'?'/albums/?repo='+encodeURIComponent(repo.name):null,visibility:'Internal',defaultBranch,empty:!refs.length,branchList:refs,tagList,branches:b,commit,updated:commit.date,language:repo.kind==='album'?'Photos':'Files',tone:'blue',files:[],starred:prefs.includes('star'),watched:prefs.includes('watch'),watchCount:db.prepare("SELECT count(*) AS n FROM preferences WHERE repo_id=? AND kind='watch'").get(repo.id).n,starCount:db.prepare("SELECT count(*) AS n FROM preferences WHERE repo_id=? AND kind='star'").get(repo.id).n};
}
export async function tree(repo,ref,path='') {
  filePath(path,true);
  const oid=await resolveRef(repo,ref);
  let output;
  try {output=await git(repo.name,['ls-tree','-z','-l',path?`${oid}:${path}`:oid]);}catch{fail(404,'找不到该路径。');}
  return output.split('\0').filter(Boolean).map(record=>{
    const tab=record.indexOf('\t'),header=record.slice(0,tab),name=record.slice(tab+1);
    const [mode,type,objectId,size]=header.trim().split(/\s+/);
    return {name,path:path?`${path}/${name}`:name,mode,type,oid:objectId,size:size==='-'?null:Number(size)};
  });
}
export async function fileMeta(repo,ref,path) {
  filePath(path);const oid=await resolveRef(repo,ref),index=await commitIndex(repo,oid),entry=index.byPath.get(path);
  if(!entry)fail(404,'找不到该文件。');return {...entry};
}
export function lfsPointer(buffer) {
  if(buffer.length>1024) return null;
  const match=buffer.toString('utf8').match(/^version https:\/\/git-lfs.github.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\s*$/);
  return match?{oid:match[1],size:Number(match[2])}:null;
}
const binaryExtensions=new Set(['.sldprt','.sldasm','.slddrw','.sldlfp','.slddrt','.prtdot','.asmdot','.drwdot','.step','.stp','.x_t','.x_b','.stl','.3mf','.zip','.7z','.pdf','.png','.jpg','.jpeg','.gif','.webp','.mp4','.bin','.exe','.dll']);
export async function fileContent(repo,ref,path) {
  filePath(path);const oid=await resolveRef(repo,ref),index=await commitIndex(repo,oid),entry=index.byPath.get(path);
  if(!entry)fail(404,'找不到该文件。');
  return readEntry(repo, entry, index);
}
async function readEntry(repo, entry, index) {
  if(entry.size>512*1024) return {...entry,binary:true,tooLarge:true};
  const bytes=index && entry.size<=1024?(await smallBlobs(repo,index)).get(entry.oid):await git(repo.name,['cat-file','blob',entry.oid],{buffer:true,max:1024*1024});
  const lfs=lfsPointer(bytes);
  if(lfs) {
    const record=db.prepare('SELECT size,complete FROM lfs_objects WHERE repo_id=? AND oid=?').get(repo.id,lfs.oid);
    const info=record?.complete?await stat(join(lfsRoot,repo.id,lfs.oid.slice(0,2),lfs.oid.slice(2,4),lfs.oid)).catch(()=>null):null;
    return {...entry,size:lfs.size,binary:true,lfs:true,lfsOid:lfs.oid,lfsAvailable:Boolean(record?.complete && record.size===lfs.size && info?.isFile() && info.size===lfs.size)};
  }
  const binary=bytes.includes(0)||binaryExtensions.has(extname(entry.path).toLowerCase());
  return {...entry,binary,...(!binary?{text:bytes.toString('utf8')}:{} )};
}
export async function browse(repo,ref,path='') {
  const [refs, tagList] = await Promise.all([branches(repo), tags(repo)]);
  if(!refs.length && !tagList.length) return {empty:true,ref:'main',path:'',entries:[],branches:[],tags:[],commit:{author:'',message:'空仓库'}};
  const oid = await resolveRef(repo, ref);
  const [content, commit, count] = await Promise.all([
    browsePath(repo, oid, path),
    commitInfo(repo, oid),
    git(repo.name, ['rev-list', '--count', oid]),
  ]);
  const snapshot = {ref, oid, path, branches: refs, tags: tagList, commit};
  if (content.missing) return {...snapshot, ...content, locks: []};
  const locks=db.prepare('SELECT l.id,l.path,l.locked_at,u.username AS owner FROM locks l JOIN users u ON u.id=l.owner_id WHERE l.repo_id=? ORDER BY l.locked_at').all(repo.id);
  return {...snapshot, ...content, locks, commitCount: Number(count.trim())};
}
async function browsePath(repo, oid, path) {
  if (path) {
    try {
      const file = await fileContent(repo, oid, path);
      return {file, entries: [], readme: null};
    } catch (error) { if (error.status !== 404) throw error; }
  }
  let entries;
  try { entries = await tree(repo, oid, path); }
  catch (error) {
    if (error.status !== 404) throw error;
    return {missing: true, entries: []};
  }
  const readmeEntry = entries.find(e => e.type === 'blob' && /^readme\.md$/i.test(e.name));
  const [history, readme] = await Promise.all([
    directoryHistory(repo, oid, entries),
    // ls-tree already supplied this exact blob. A directory README doesn't need an index of the entire commit.
    readmeEntry ? readEntry(repo, readmeEntry) : null,
  ]);
  return {entries: history, readme};
}
async function directoryHistory(repo, oid, entries) {
  const enriched = [];
  for (let offset = 0; offset < entries.length; offset += 8) {
    const batch = entries.slice(offset, offset + 8);
    enriched.push(...await Promise.all(batch.map(async entry => ({...entry, lastCommit: await commitInfo(repo, oid, entry.path)}))));
  }
  return enriched;
}
export async function commitFiles(repo,user,branch,files,message,expectedHead,preparedBlobs=new Map()) {
  const restriction = albumRefError(repo,'refs/heads/'+branch,user.id,user.superAdmin);
  if (restriction) fail(403,restriction);
  if(!files.length || files.length>10) fail(400,'文件清单无效。');
  await git(repo.name,['check-ref-format',`refs/heads/${branch}`]).catch(()=>fail(400,'分支名称无效。'));
  const parent=(await branches(repo)).find(b=>b.name===branch)?.oid || null;
  if(expectedHead!==undefined && expectedHead!==parent)fail(409,'分支在编辑器打开后已有更新，请刷新后重试。');
  const temp=join(dataRoot,'tmp',`${randomUUID()}.index`);
  await mkdir(join(dataRoot,'tmp'),{recursive:true});
  const env={GIT_INDEX_FILE:temp,GIT_AUTHOR_NAME:user.username,GIT_AUTHOR_EMAIL:`${user.username}@gitpolar.local`,GIT_COMMITTER_NAME:user.username,GIT_COMMITTER_EMAIL:`${user.username}@gitpolar.local`};
  try {
    if(parent) await git(repo.name,['read-tree',parent],{env});
    for(const file of files) {
      filePath(file.path);
      const lock=db.prepare('SELECT owner_id FROM locks WHERE repo_id=? AND path=?').get(repo.id,file.path);
      if(lock && lock.owner_id!==user.id) fail(409,'此文件已被其他用户锁定。');
      let blob=preparedBlobs.get(file.path);
      if (file.prepareBlob) blob=await file.prepareBlob(env);
      if (!blob) {
        if(typeof file.text!=='string' || Buffer.byteLength(file.text)>512*1024) fail(400,'在线编辑仅支持不超过 512 KiB 的文本文件。');
        if(binaryExtensions.has(extname(file.path).toLowerCase())) fail(400,'请使用上传文件或 Git LFS 提交二进制文件。');
        blob=(await git(repo.name,['hash-object','-w','--stdin'],{input:file.text})).trim();
      }
      await git(repo.name,['update-index','--add','--cacheinfo',file.mode || '100644',blob,file.path],{env})
        .catch(()=>fail(409,'文件路径与仓库中的目录或文件冲突：'+file.path));
    }
    const treeOid=(await git(repo.name,['write-tree'],{env})).trim();
    const commit=(await git(repo.name,['commit-tree',treeOid,...(parent?['-p',parent]:[])],{input:message+'\n',env})).trim();
    // A lock may have been acquired while hashing a multi-file upload.
    for (const file of files) {
      if (db.prepare('SELECT 1 FROM locks WHERE repo_id=? AND path=? AND owner_id<>?').get(repo.id,file.path,user.id))
        fail(409,'此文件已被其他用户锁定：'+file.path);
    }
    try{await git(repo.name,['update-ref',`refs/heads/${branch}`,commit,parent||ZERO]);}catch{fail(409,'保存期间分支发生变化，请刷新后重试。');}
    return commit;
  }finally{await unlink(temp).catch(()=>{});await unlink(temp+'.lock').catch(()=>{});}
}
export async function smartHttp(req,res,repo,user,pathname,query,onPush) {
  const isReceivePost = req.method === 'POST' && pathname.endsWith('/git-receive-pack');
  const pushRefsFile = isReceivePost ? join(tmpdir(), `gitpolar-push-${randomUUID()}.json`) : '';
  const env={...process.env,GIT_PROJECT_ROOT:repoRoot.replaceAll('\\','/'),GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:pathname,REQUEST_METHOD:req.method,QUERY_STRING:query,CONTENT_TYPE:req.headers['content-type']||'',CONTENT_LENGTH:req.headers['content-length']||'',REMOTE_USER:user.username,REMOTE_ADDR:req.socket.remoteAddress||'',AUTH_TYPE:'Basic',SERVER_PROTOCOL:'HTTP/1.1',HTTP_GIT_PROTOCOL:req.headers['git-protocol']||'',GITPOLAR_NODE:process.execPath.replaceAll('\\','/'),GITPOLAR_DB_PATH:dbPath,GITPOLAR_LFS_ROOT:lfsRoot,GITPOLAR_REPO_ID:repo.id,GITPOLAR_USER_ID:String(user.id),...(pushRefsFile?{GITPOLAR_PUSH_REFS_FILE:pushRefsFile}:{})};
  const child=spawn('git',['http-backend'],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  let errors='',headers=Buffer.alloc(0),sent=false;
  const drainAbort = new AbortController();
  const onClose = () => { drainAbort.abort(); if (!res.writableEnded) child.kill(); };
  child.stderr.on('data',chunk=>errors=(errors+chunk).slice(-8192));
  child.stdin.on('error',()=>{});
  req.on('aborted',()=>{drainAbort.abort();child.kill();});
  res.on('close',onClose);
  req.pipe(child.stdin);
  const waitDrain = async () => {
    if (res.destroyed || res.writableEnded) return false;
    try { await once(res,'drain',{signal:drainAbort.signal}); return !res.destroyed; }
    catch { return false; }
  };
  const closed=once(child,'close');
  try {
    for await(const chunk of child.stdout) {
      if(!sent) {
        headers=Buffer.concat([headers,chunk]);
        let index=headers.indexOf('\r\n\r\n'),skip=4;
        if(index<0){index=headers.indexOf('\n\n');skip=2;}
        if(index<0){if(headers.length>65536)throw new Error('Git CGI 响应无效。');continue;}
        let statusCode=200;
        for(const line of headers.subarray(0,index).toString().split(/\r?\n/)) {
          const colon=line.indexOf(':');if(colon<0)continue;
          const key=line.slice(0,colon),value=line.slice(colon+1).trim();
          if(key.toLowerCase()==='status')statusCode=Number(value.split(' ')[0]);else res.setHeader(key,value);
        }
        res.writeHead(statusCode);sent=true;
        const rest=headers.subarray(index+skip);if(rest.length&&!res.write(rest)&&!(await waitDrain()))break;
        headers=null;
      } else if(!res.write(chunk)&&!(await waitDrain()))break;
    }
    const [code]=await closed;
    if(!sent)throw new Error(errors||'Git CGI 进程未返回响应。');
    if(!res.destroyed && !res.writableEnded) res.end();
    if(code===0 && pathname.endsWith('/git-receive-pack')) {
      let pushedRefs = null;
      if (pushRefsFile) {
        try {
          pushedRefs = JSON.parse(await readFile(pushRefsFile, 'utf8'));
        } catch {
          pushedRefs = [];
        }
      }
      onPush(repo.name, pushedRefs);
    }
  } finally {
    res.off('close',onClose);
    if (pushRefsFile) await unlink(pushRefsFile).catch(() => {});
  }
}
export function streamGit(repo,args,res,type,filename) {
  const child=spawn('git',['-C',repoPath(repo.name),'--git-dir=.',...args],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  res.setHeader('Content-Type',type);
  if(filename) res.setHeader('Content-Disposition',contentDisposition('attachment',filename));
  child.stdout.pipe(res);
  child.stderr.resume();
  child.on('error',()=>res.destroy());
  child.on('close',code=>{if(code && !res.writableEnded)res.destroy();});
  res.on('close',()=>child.kill());
}

async function commitIndex(repo,oid) {
  return remember(commitIndexes,repo.id+':'+oid,async()=>{
    const output=await git(repo.name,['ls-tree','-r','-z','-l',oid]);
    const files=output.split('\0').filter(Boolean).map(record=>{
      const tab=record.indexOf('\t'),head=record.slice(0,tab).trim().split(/\s+/),path=record.slice(tab+1);
      return {path,name:path.split('/').at(-1),mode:head[0],type:head[1],oid:head[2],size:Number(head[3])};
    }).filter(entry=>entry.type==='blob');
    return {files,byPath:new Map(files.map(file=>[file.path,file]))};
  },8);
}
async function smallBlobs(repo,index) {
  if(!index.small)index.small=(async()=>{
    const ids=[...new Set(index.files.filter(file=>file.size<=1024).map(file=>file.oid))],blobs=new Map();
    for(let start=0;start<ids.length;start+=128){const selected=ids.slice(start,start+128),bytes=await git(repo.name,['cat-file','--batch'],{input:selected.join('\n')+'\n',buffer:true,max:256*1024});let offset=0;
      for(const id of selected){const end=bytes.indexOf(10,offset),[oid,type,length]=bytes.subarray(offset,end).toString().split(' '),size=Number(length);
        if(end<0||oid!==id||type!=='blob'||!Number.isSafeInteger(size)||size<0||end+size+2>bytes.length)throw Error('无法读取提交中的文件指针。');
        blobs.set(id,bytes.subarray(end+1,end+1+size));offset=end+size+2;
      }
    }return blobs;
  })().catch(error=>{index.small=null;throw error;});
  return index.small;
}
// Verify manifest paths against one immutable Git tree before exposing derived photo data.
export async function albumPointerMatches(repo, oid, photos) {
  const index = await commitIndex(repo, oid);
  const blobs = await smallBlobs(repo, index);
  return photos.filter(photo => {
    const entry = index.byPath.get(photo.path);
    const blob = entry && blobs.get(entry.oid);
    const pointer = blob && lfsPointer(blob);
    return pointer && pointer.oid === photo.lfsOid && pointer.size === photo.size;
  });
}
export async function fileIndex(repo,ref) {
  const index=await commitIndex(repo,await resolveRef(repo,ref));
  // Snapshot inspection enriches entries with LFS state, so give each caller its own objects.
  return index.files.map(file=>({...file}));
}

export async function history(repo,ref,path='',cursor='0') {
  filePath(path,true);
  if (!/^\d{1,7}$/.test(cursor)) fail(400,'历史记录游标无效。');
  const skip=Number(cursor),limit=25,oid=await resolveRef(repo,ref);
  // Keep literal file paths: a CAD name may contain Git pathspec metacharacters.
  const output=await git(repo.name,['--literal-pathspecs','log','-z','--format=%H%x00%an%x00%aI%x00%s%x00%ae','--max-count='+String(limit+1),'--skip='+String(skip),...(path?['--diff-filter=AMT']:[]),oid,...(path?['--',path]:[])]);
  const fields=output.split('\0');
  if(fields.at(-1)==='')fields.pop();
  const commits=[];
  for (let i=0; i+4<fields.length; i+=5) {
    const [oid,author,date,message,email] = fields.slice(i,i+5);
    commits.push({oid,hash:oid.slice(0,7),author,authorName:commitAuthorName(author,email),date,message});
  }
  return {ref,oid,path,commits:commits.slice(0,limit),nextCursor:commits.length>limit?String(skip+limit):null};
}
