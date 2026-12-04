import { extname } from 'node:path';
import { filePath } from './git.mjs';
import { snapshot } from './snapshot.mjs';
import { maxPreviewBytes } from './config.mjs';
import { readManifest, dependencyScope, projectFingerprint } from './cad-manifest.mjs';
export { projectFingerprint } from './cad-manifest.mjs';
const formats=new Map([['.step','step'],['.stp','step'],['.stl','stl']]);
const rawUrl=(repo,oid,path)=>'/api/repos/'+repo.name+'/raw?'+new URLSearchParams({ref:oid,path});
export async function previewInfo(repo,ref,path,loaded) {
  filePath(path);
  const data=loaded?.data||await snapshot(repo,ref),source=data.files.find(f=>f.path===path);
  if(!source)return {available:false,reason:'missing',message:'此版本不存在该文件。',oid:data.oid,sourcePath:path};
  const base={oid:data.oid,sourcePath:path,maxBytes:maxPreviewBytes};
  let model=source,configuration='',derived=false;
  if(!formats.has(extname(path).toLowerCase())) {
    if(!['.sldasm','.sldprt'].includes(extname(path).toLowerCase()))return {...base,available:false,reason:'unsupported',message:'此文件类型不支持三维预览。'};
    const manifest=loaded?.manifest||await readManifest(repo,data);
    if(manifest.error)return {...base,available:false,reason:'manifest',message:manifest.error};
    const scope=dependencyScope(data,manifest,path),entry=scope.entry;
    if(!entry)return {...base,available:false,reason:'not-generated',message:'请为此版本生成并提交 SolidWorks 预览。'};
    if(scope.error)return {...base,available:false,reason:'manifest',message:scope.error};
    const stale=(manifest.version===1||!entry.dependencies)?entry.projectFingerprint!==projectFingerprint(data.files):scope.stale;
    if(stale)return {...base,available:false,reason:'stale',message:'模型或依赖文件已更改，请重新生成预览。'};
    configuration=typeof entry.configuration==='string'?entry.configuration.slice(0,200):'';derived=true;
    if(entry.components!==undefined) {
      if(!Array.isArray(entry.components)||!entry.components.length||entry.components.length>20000)return {...base,available:false,reason:'manifest',message:'装配体预览中没有有效的零部件实例。'};
      const assets=new Map(),ids=new Set(),deps=new Set(scope.paths),files=new Map(data.files.map(f=>[f.path,f]));
      for(const part of entry.components){
        try{filePath(part.path);filePath(part.source);}catch{return {...base,available:false,reason:'manifest',message:'零部件资源路径无效。'};}
        if(typeof part.id!=='string'||!part.id||ids.has(part.id)||!deps.has(part.source)||!Array.isArray(part.transform)||part.transform.length!==16||!part.transform.every(Number.isFinite)||part.transform[3]!==0||part.transform[7]!==0||part.transform[11]!==0||part.transform[15]!==1)return {...base,available:false,reason:'manifest',message:'零部件标识、依赖或变换无效。'};
        ids.add(part.id);const file=files.get(part.path),format=file&&formats.get(extname(file.path).toLowerCase());
        if(!file||!format||file.oid!==part.previewOid)return {...base,available:false,reason:'stale',message:'零部件预览缺失，或已在导出后发生变化。'};
        if(!file.available)return {...base,available:false,reason:'missing-lfs',message:'缺少零部件预览所需的 LFS 对象。'};
        assets.set(file.path,{path:file.path,contentId:file.lfsOid||file.oid,format,size:file.size,url:rawUrl(repo,data.oid,file.path)});
      }
      const size=[...assets.values()].reduce((n,a)=>n+a.size,0);
      if(size>maxPreviewBytes)return {...base,available:false,reason:'too-large',message:'装配体预览超过配置的浏览器大小上限。',size};
      return {...base,available:true,format:'scene',derived,configuration,size,dependencyScope:'explicit',assets:[...assets.values()],components:entry.components.map(c=>({id:c.id,name:typeof c.name==='string'?c.name.slice(0,500):c.id,source:c.source,configuration:typeof c.configuration==='string'?c.configuration.slice(0,200):'',asset:c.path,transform:c.transform}))};
    }
    model=data.files.find(f=>f.path===entry.path);
    if(!model||!formats.has(extname(model.path).toLowerCase()))return {...base,available:false,reason:'missing-preview',message:'找不到已登记的 STEP 或 STL 预览文件。'};
    if(entry.previewOid!==model.oid)return {...base,available:false,reason:'stale',message:'预览文件在登记后发生了变化。'};
  }
  if(!model.available)return {...base,available:false,reason:'missing-lfs',message:'缺少预览所需的 LFS 文件内容。'};
  if(model.size>maxPreviewBytes)return {...base,available:false,reason:'too-large',message:'预览超过浏览器允许的大小。',size:model.size};
  return {...base,available:true,format:formats.get(extname(model.path).toLowerCase()),path:model.path,contentId:model.lfsOid||model.oid,size:model.size,derived,configuration,url:rawUrl(repo,data.oid,model.path)};
}
