import { db,repository } from './store.mjs';
import { namespace } from './config.mjs';
import { requestOrigin, isApplicationOrigin } from './request-origin.mjs';
import { fail } from './auth.mjs';
import { git,namePattern,filePath,fileMeta,resolveRef } from './git.mjs';

export function repositoryIdentity(repo) {
  return {id:repo.id,name:repo.name,namespace,cloneUrl:new URL('/'+namespace+'/'+repo.name+'.git',requestOrigin()).href,apiUrl:'/api/repos/'+encodeURIComponent(repo.name)};
}

function documentOptions(values) {
  if(!values || typeof values!=='object' || Array.isArray(values))fail(400,'请提供仓库上下文对象。');
  if(values.ref!==undefined && (typeof values.ref!=='string'||!values.ref||values.ref.startsWith('-')||values.ref.includes('\0')||values.ref.length>255))fail(400,'Git 引用无效。');
  if(values.path!==undefined){filePath(values.path,true);if(/^[a-z]:/i.test(values.path))fail(400,'请使用相对于仓库根目录的文档路径，不要填写工作站上的本地路径。');}
}

export async function repositoryContext(repo,user,values={}) {
  documentOptions(values);
  const ref=values.ref??((await git(repo.name,['symbolic-ref','--short','HEAD'],{allowFailure:true})).trim()||'main');
  let oid=null;
  try{oid=await resolveRef(repo,ref);}catch(error){if(error.status!==404)throw error;}
  let document=null;
  if(values.path){
    document={path:values.path,state:oid?'not-in-revision':'revision-unavailable',blobOid:null};
    if(oid){
      try{const entry=await fileMeta(repo,oid,values.path);document={path:values.path,state:'tracked',blobOid:entry.oid,mode:entry.mode,size:entry.size};}
      catch(error){if(error.status!==404)throw error;}
    }
  }
  return {schemaVersion:1,resolved:true,repository:repositoryIdentity(repo),permissions:{read:true,write:user.role!=='reader'},revision:{ref,oid,available:Boolean(oid),...(oid?{}:{reason:'ref-not-on-server'})},document};
}

function remoteRepository(remote) {
  if(!remote || typeof remote!=='object' || Array.isArray(remote)||typeof remote.name!=='string'||!remote.name||remote.name.length>100||typeof remote.url!=='string'||!remote.url||remote.url.length>4096)fail(400,'每个远程仓库都必须包含名称和地址。');
  let url;try{url=new URL(remote.url);}catch{return null;}
  if(url.username||url.password||url.search||url.hash)fail(400,'远程仓库地址不能包含凭据、查询参数或片段标识。');
  if(!['http:','https:'].includes(url.protocol)||!isApplicationOrigin(url.origin))return null;
  let path;try{path=decodeURIComponent(url.pathname);}catch{fail(400,'远程仓库地址的路径无效。');}
  const segments=path.replace(/\/$/,'').split('/');
  if(segments.length!==3||segments[1]!==namespace)return null;
  const name=segments[2].replace(/\.git$/,'');
  return namePattern.test(name)?{remote:remote.name,name}:null;
}

function unresolved(status,reason,error,candidates=[]) {
  return {status,body:{schemaVersion:1,resolved:false,reason,...(error?{error}:{}),...(candidates.length?{candidates:candidates.map(repositoryIdentity)}:{})}};
}

export async function resolveRepositoryContext(user,values) {
  documentOptions(values);
  if(values.repositoryId!==undefined&&(typeof values.repositoryId!=='string'||!values.repositoryId||values.repositoryId.length>100))fail(400,'仓库 ID 无效。');
  if(values.remotes!==undefined&&(!Array.isArray(values.remotes)||values.remotes.length>32))fail(400,'远程仓库列表最多可包含 32 项。');
  if(values.preferredRemote!==undefined&&(typeof values.preferredRemote!=='string'||!values.preferredRemote))fail(400,'首选远程仓库无效。');
  const remotes=values.remotes??[],parsed=remotes.map(remoteRepository);
  if(values.preferredRemote!==undefined&&!remotes.some(remote=>remote.name===values.preferredRemote))fail(400,'未提供首选远程仓库。');
  const matches=parsed.filter((entry,index)=>entry&&(values.preferredRemote===undefined||remotes[index].name===values.preferredRemote));
  const candidates=[...new Map(matches.map(entry=>repository(entry.name)).filter(Boolean).map(repo=>[repo.id,repo])).values()];
  let selected;
  if(values.repositoryId!==undefined){
    selected=db.prepare("SELECT * FROM repos WHERE id=? AND status='ready'").get(values.repositoryId);
    if(!selected)return unresolved(404,'repository-id-not-found','已绑定的仓库 ID 不存在，请重新识别或手动重新绑定此工作副本。');
    if(matches.length&&!matches.some(entry=>entry.name===selected.name))return unresolved(409,'identity-conflict','已绑定的仓库 ID 与所选远程地址指向不同仓库。',candidates);
  }else{
    if(new Set(matches.map(entry=>entry.name)).size>1){
      const result=unresolved(409,'ambiguous-remotes','有多个匹配的 gitpolar 仓库路径，请选择远程仓库或绑定仓库 ID。',candidates);
      result.body.remoteChoices=matches.map(entry=>({name:entry.remote,repositoryName:entry.name,repositoryId:candidates.find(repo=>repo.name===entry.name)?.id??null}));
      return result;
    }
    if(matches.length&&!candidates.length)return unresolved(404,'repository-not-found','指定的 gitpolar 远程地址没有已就绪的仓库。');
    if(!candidates.length)return unresolved(200,remotes.length?'foreign-remote':'no-repository-identity');
    selected=candidates[0];
  }
  const context=await repositoryContext(selected,user,values);
  return {status:200,body:{...context,matchedBy:values.repositoryId===undefined?'remote':'repository-id',matchedRemotes:[...new Set(matches.filter(entry=>entry.name===selected.name).map(entry=>entry.remote))]}};
}
