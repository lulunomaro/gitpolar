import {db} from './store.mjs';
import {body, fail, json, requireAuth} from './auth.mjs';
import {createNotification, getUserDisplayName} from './notifications.mjs';
import {families, boardRef, region, repositoryName, withRepository, catalog, head, branchHeads, controlUpdate,
  publish, expectedOid, sourcePath, resolveVersion, run, entry, createCommit, writeTree, mergeIntoMain,
  comparison, knownCommit, sourceDirs, sourceRef, copyDirectory} from './firmware-git.mjs';
import {stationApi} from './firmware-stations.mjs';

const groupPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const own = (object,key) => Object.hasOwn(object,key) ? object[key] : undefined;
function groupInfo(access, id) {
  if (typeof id !== 'string' || !groupPattern.test(id)) fail(400,'车组标识无效。');
  const info = own(access.groups,id);
  if (!info) fail(404,'找不到该固件车组。');
  return info;
}
function scopeFor(access, ref) {
  if (ref === 'main') return {ref,grants:access.main,path:'',main:true};
  if (ref === sourceRef) return {ref,legacy:true,grants:own(access.groups,ref)?.grants || access.main,path:''};
  const match = /^teams\/([a-z0-9][a-z0-9_-]{0,39})\/(dji|dm)$/.exec(ref || '');
  if (!match) fail(400,'请选择 main 或车辆固件分支。');
  const group = groupInfo(access,match[1]);
  return {ref,group:match[1],family:match[2],grants:group.grants,path:group.directories?.[match[2]] || region(match[1],match[2])};
}
function role(user,scope) {
  if (user.superAdmin) return 'manager';
  if (user.role === 'reader') return 'reader';
  if (scope.main && user.role === 'admin') return 'manager';
  return own(scope.grants,user.username) || 'reader';
}
function permit(user,scope,manage=false) {
  const level = role(user,scope);
  if (level === 'reader' || (manage && level !== 'manager')) fail(403,'你没有操作此固件范围的权限。');
}
function validMember(username) {
  if (typeof username !== 'string') fail(400,'请选择现有的读写成员或管理员。');
  const member = db.prepare('SELECT username,role FROM users WHERE username=?').get(username);
  if (!member || member.role === 'reader') fail(400,'请选择现有的读写成员或管理员。');
  return member.username;
}
function pathIn(scope, path) {
  return (scope.path ? scope.path + '/' : '') + sourcePath(path);
}
async function overview(user) {
  const heads = await branchHeads();
  const current = await catalog(heads);
  const main = scopeFor(current.access,'main');
  const groups = [];
  for (const [id,group] of Object.entries(current.access.groups)) {
    const boards = [];
    for (const family of families) {
      const ref = boardRef(id,family);
      boards.push({family,ref,oid:heads.get(ref) || null,directory:group.directories?.[family] || region(id,family)});
    }
    groups.push({id,name:group.name,role:role(user,{grants:group.grants}),boards});
  }
  const initial = heads.get(sourceRef);
  return {repository:repositoryName,accessVersion:current.oid,main:{ref:'main',oid:heads.get('main') || null,role:role(user,main)},
    source:initial?{ref:sourceRef,oid:initial,directories:sourceDirs,canBuild:user.role==='admin'||role(user,scopeFor(current.access,sourceRef))!=='reader'}:null,groups};
}
async function initialize(user,current,input) {
  permit(user,scopeFor(current.access,'main'),true);
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length>100)) fail(400,'车组名称无效。');
  if (current.oid || await head('main') || !groupPattern.test(sourceRef) || sourceRef === 'main') fail(409,'初始化需要旧版车辆分支，且不能已有汇总 main 分支或目录清单。');
  const from = await resolveVersion(sourceRef,expectedOid(input.expectedSource));
  if (from !== await head(sourceRef)) fail(409,'原分支已更新。');
  const owner = validMember(input.manager), updates = [{ref:'main',before:null,after:from}];
  for (const family of families) {
    const directory = await entry(from,sourceDirs[family]);
    if (directory?.type !== 'tree') fail(422,'原板卡目录缺失。');
    updates.push({ref:boardRef(sourceRef,family),before:null,after:from});
  }
  current.access.groups[sourceRef] = {name:input.name?.trim() || sourceRef,directories:sourceDirs,grants:{[owner]:'manager'}};
  const control = await controlUpdate(user,current);
  await publish([...updates,control]);
  return {accessVersion:control.after,main:from};
}
async function adminChange(user, current, action, input, method) {
  const main = scopeFor(current.access,'main');
  if (current.oid !== input.expectedAccess) fail(409,'车组清单或其权限已更改。');
  let updates = [];
  if (action === 'teams') {
    permit(user,main,true);
    const id = input.id;
    if (typeof id !== 'string' || !groupPattern.test(id)) fail(400,'车组标识无效。');
    if (method === 'POST') {
      if (id === 'main') fail(400,'main 标识保留给汇总分支使用。');
      if (own(current.access.groups,id)) fail(409,'车组已存在。');
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.length>100) fail(400,'请输入车组显示名称。');
      const owner = validMember(input.manager);
      const from = await resolveVersion('main',input.from);
      const template = input.templateGroup && groupInfo(current.access,input.templateGroup);
      const directories = id === sourceRef ? sourceDirs : {dji:region(id,'dji'),dm:region(id,'dm')};
      for (const family of families) {
        const ref = boardRef(id,family);
        if (await head(ref)) fail(409,'已有分支使用此车组名称。');
        let after = from;
        if (template && !await entry(from,directories[family])) {
          const original = await entry(from,template.directories?.[family] || region(input.templateGroup,family));
          if (original?.type !== 'tree') fail(422,'请先将模板固件合入 main。');
          const tree = await copyDirectory(from,original.oid,directories[family]);
          after = await createCommit(user,[from],tree,'初始化 ' + ref);
        }
        updates.push({ref,before:null,after});
      }
      current.access.groups[id] = {name:input.name.trim(),directories,grants:{[owner]:'manager'}};
    } else {
      groupInfo(current.access,id);
      for (const family of families) {
        const ref = boardRef(id,family);
        const before = expectedOid(input.expectedHeads?.[family]);
        if (before !== await head(ref)) fail(409,'分支的最新提交已更改。');
        updates.push({ref,before,after:null});
      }
      delete current.access.groups[id];
    }
  } else {
    const scope = input.scope === 'main' ? main : {grants:groupInfo(current.access,input.scope).grants};
    permit(user,scope,true);
    if (!['manager','writer',null].includes(input.role)) fail(400,'固件角色无效。');
    const username = input.role ? validMember(input.username) : input.username;
    if (typeof username !== 'string') fail(400,'请选择成员。');
    if (input.role) scope.grants[username] = input.role;
    else delete scope.grants[username];
    if (!scope.main && !Object.values(scope.grants).includes('manager')) fail(409,'每个车组必须至少保留一名管理员。');
  }
  const change = await controlUpdate(user,current);
  await publish([...updates,change]);
  if (action === 'teams' && method === 'POST') {
    const ownerRow = db.prepare('SELECT id FROM users WHERE username=?').get(input.manager);
    if (ownerRow?.id) {
      createNotification({
        recipients: [ownerRow.id],
        category: 'duty',
        eventType: 'duty_firmware_role',
        title: `你被任命为固件车组「${input.name.trim()}」管理员`,
        body: `${getUserDisplayName(user)} 创建了固件车组「${input.name.trim()}」并指定你为管理员`,
        linkUrl: '/firmware/',
        actor: user,
      });
    }
  } else if (action !== 'teams') {
    const targetRow = db.prepare('SELECT id FROM users WHERE username=?').get(input.username);
    if (targetRow?.id) {
      const scopeName = input.scope === 'main' ? '汇总分支 (main)' : (current.access.groups[input.scope]?.name || input.scope);
      const roleLabel = input.role === 'manager' ? '管理员' : input.role === 'writer' ? '协作者' : '';
      createNotification({
        recipients: [targetRow.id],
        category: 'duty',
        eventType: 'duty_firmware_role',
        title: roleLabel ? `你被指派为固件「${scopeName}」${roleLabel}` : `你的固件「${scopeName}」权限已移除`,
        body: roleLabel
          ? `${getUserDisplayName(user)} 授予你固件「${scopeName}」的${roleLabel}权限`
          : `${getUserDisplayName(user)} 移除了你在固件「${scopeName}」的角色权限`,
        linkUrl: '/firmware/',
        actor: user,
      });
    }
  }
  return {accessVersion:change.after};
}
const diagramPath = path => {
  if (typeof path !== 'string' || !path.toLowerCase().endsWith('.drawio')) fail(400,'请选择 .drawio 文件。');
  return path;
};
function fileChanges(scope, input, diagram) {
  if (diagram) {
    diagramPath(input.path);
    if (typeof input.xml !== 'string' || !/^\s*(?:<\?xml[^?]*\?>\s*)?<(?:mxfile|mxGraphModel)(?=[\s/>])/.test(input.xml)) fail(400,'请提供 draw.io XML 文档。');
  }
  const files = diagram ? [{path:input.path,text:input.xml}] : input.files;
  if (!Array.isArray(files) || !files.length || files.length>256) fail(400,'每次需提交 1 至 256 项更改。');
  const seen = new Set();
  return files.map(file => {
    const path = pathIn(scope,file?.path);
    if (seen.has(path)) fail(400,'文件路径重复。');
    seen.add(path);
    if (file.remove === true) return {path,remove:true};
    if (typeof file.text === 'string') {
      if (Buffer.byteLength(file.text)>3*1024*1024) fail(413,'此文件过大，无法在线编辑。');
      return {path,content:file.text};
    }
    if (typeof file.base64 === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64)) {
      const content = Buffer.from(file.base64,'base64');
      if (content.length>3*1024*1024) fail(413,'此文件过大，无法在线编辑。');
      return {path,content};
    }
    fail(400,'文件更改需要指定文本、Base64 内容或删除操作。');
  });
}
async function readFile(oid, path, diagram) {
  const item = await entry(oid,path);
  if (!item || item.type !== 'blob') fail(404,'此版本中找不到该文件。');
  const length = Number(await run(['cat-file','-s',item.oid]));
  if (length>3*1024*1024) fail(413,'此文件过大，无法在线编辑。');
  const bytes = await run(['cat-file','blob',item.oid],{buffer:true});
  if (diagram) return {oid,path,blob:item.oid,xml:bytes.toString('utf8')};
  const text = bytes.toString('utf8');
  return {oid,path,blob:item.oid,...(!bytes.includes(0) && Buffer.from(text).equals(bytes)
    ? {text} : {base64:bytes.toString('base64')})};
}
async function recordSource(user, input) {
  return withRepository(async () => {
    const {access} = await catalog();
    const scope = scopeFor(access,input.ref);
    if (!(scope.legacy && user.role === 'admin')) permit(user,scope);
    const oid = await resolveVersion(scope.ref,expectedOid(input.oid));
    const group = scope.main ? input.group : scope.group;
    const family = scope.main ? input.family : scope.family;
    const selectedGroup = scope.legacy ? sourceRef : group;
    const board = scope.legacy ? input.family : family;
    if (!groupPattern.test(selectedGroup || '') || !families.includes(board)) fail(400,'请选择车组和板卡系列。');
    const directory = scope.path || (selectedGroup === sourceRef ? sourceDirs[board] : region(selectedGroup,board));
    const subtree = await entry(oid,directory);
    if (!subtree || subtree.type !== 'tree') fail(404,'此版本没有所选板卡的源代码。');
    return {repository:repositoryName,ref:scope.ref,oid,group:selectedGroup,family:board,directory,tree:subtree.oid};
  });
}
async function compareDevice(identity, input) {
  if (!identity) return {state:'unknown',reason:'no-board-version'};
  if (identity.repository !== repositoryName) return {state:'unknown',reason:'different-repository',identity};
  return withRepository(async () => {
    const {access} = await catalog(), selected = scopeFor(access,input.ref);
    const target = await resolveVersion(selected.ref,input.oid);
    if (!await knownCommit(identity.oid)) return {state:'unknown',reason:'board-commit-unavailable',identity};
    return {state:'identified',identity,selected:{ref:selected.ref,oid:target},
      ...await comparison(identity.oid,target,input.path)};
  });
}

function assertFirmwareUser(user, write = false) {
  if (!user || typeof user !== 'object' || !Number.isSafeInteger(Number(user.id)) || Number(user.id) < 1) fail(401,'请先登录。');
  if (user.disabled) fail(403,'账号已停用。');
  if (user.personalOnly || user.agency || user.role === 'agency') fail(403,'当前账号无权访问团队固件仓库。');
  if (write && user.role === 'reader') fail(403,'只读账号不能修改固件仓库。');
}
function ensureObjectInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400,'请提交 JSON 对象。');
  return input;
}
const optionalArg = value => value === '' ? undefined : value;
async function listScopeFiles(scope, oid) {
  const prefix = scope.path || '';
  const data = await run(['ls-tree','-r','-z','--name-only',oid,'--',...(prefix?[prefix + '/']:[])]);
  return {oid,files:data.split('\0').filter(Boolean).map(p=>prefix?p.slice(prefix.length+1):p)};
}
async function readScopeHistory(scope, oid, {path = '', offset = 0} = {}) {
  const skip = offset === '' || offset === undefined || offset === null ? 0 : Number(offset);
  if (!Number.isSafeInteger(skip) || skip<0) fail(400,'历史记录偏移量无效。');
  const historyPath = path ? pathIn(scope,path) : scope.path;
  const data = await run(['log','-z','--format=%H%x00%an%x00%aI%x00%s','--max-count=51','--skip='+skip,oid,'--',...(historyPath?[historyPath]:[])]);
  const parts = data.split('\0'), commits = [];
  for (let i=0;i+3<parts.length;i+=4) commits.push({oid:parts[i],author:parts[i+1],date:parts[i+2],message:parts[i+3]});
  return {oid,commits:commits.slice(0,50),nextOffset:commits.length>50?skip+50:null};
}
async function commitScopeChanges(user, scope, oid, input, diagram = false) {
  if (scope.legacy) fail(403,'请编辑对应的受管车辆分支。');
  permit(user,scope);
  if (oid !== expectedOid(input.expectedHead) || oid !== await head(scope.ref)) fail(409,'此分支在打开后发生了变化。');
  if (typeof input.message !== 'string' || !input.message.trim() || input.message.length>300) fail(400,'请输入提交说明。');
  const tree = await writeTree(oid,fileChanges(scope,input,diagram));
  if (tree === (await run(['rev-parse',oid + '^{tree}'])).trim()) return {oid,unchanged:true};
  const next = await createCommit(user,[oid],tree,input.message.trim());
  await publish([{ref:scope.ref,before:oid,after:next}]);
  return {oid:next};
}

export const firmwareService = Object.freeze({
  async overview(user) {
    assertFirmwareUser(user, false);
    return withRepository(() => overview(user));
  },
  async listFiles(user, options = {}) {
    assertFirmwareUser(user, false);
    const { ref = 'main', oid = '' } = ensureObjectInput(options);
    return withRepository(async () => {
      const current = await catalog();
      const scope = scopeFor(current.access, ref || 'main');
      const resolved = await resolveVersion(scope.ref, optionalArg(oid));
      return listScopeFiles(scope, resolved);
    });
  },
  async readFile(user, options = {}) {
    assertFirmwareUser(user, false);
    const { ref = 'main', oid = '', path } = ensureObjectInput(options);
    return withRepository(async () => {
      const current = await catalog();
      const scope = scopeFor(current.access, ref || 'main');
      const resolved = await resolveVersion(scope.ref, optionalArg(oid));
      return readFile(resolved, pathIn(scope, path), false);
    });
  },
  async history(user, options = {}) {
    assertFirmwareUser(user, false);
    const { ref = 'main', oid = '', path = '', offset = 0 } = ensureObjectInput(options);
    return withRepository(async () => {
      const current = await catalog();
      const scope = scopeFor(current.access, ref || 'main');
      const resolved = await resolveVersion(scope.ref, optionalArg(oid));
      return readScopeHistory(scope, resolved, { path, offset });
    });
  },
  async compare(user, options = {}) {
    assertFirmwareUser(user, false);
    const { baseRef = 'main', baseOid, headRef = 'main', headOid, path = '' } = ensureObjectInput(options);
    return withRepository(async () => {
      const current = await catalog();
      const left = scopeFor(current.access, baseRef);
      const right = scopeFor(current.access, headRef);
      return comparison(
        await resolveVersion(left.ref, optionalArg(baseOid)),
        await resolveVersion(right.ref, optionalArg(headOid)),
        optionalArg(path),
      );
    });
  },
  async commit(user, input, changed) {
    assertFirmwareUser(user, true);
    ensureObjectInput(input);
    const value = await withRepository(async () => {
      const current = await catalog();
      const scope = scopeFor(current.access, input.ref || 'main');
      const oid = await resolveVersion(scope.ref, optionalArg(input.oid));
      return commitScopeChanges(user, scope, oid, input, false);
    });
    if (!value.unchanged) changed?.('firmware');
    return value;
  },
});

export async function firmwareApi(req,res,path,params,changed) {
  const action = path.slice('/api/firmware'.length).replace(/^\//,'');
  if (action.startsWith('station/') || action === 'stations' || action.startsWith('stations/')) {
    return stationApi(req,res,action,params,{recordSource,compareDevice});
  }
  const mutation = req.method !== 'GET';
  const user = requireAuth(req,res,mutation);
  const input = mutation ? await body(req,4*1024*1024) : Object.fromEntries(params);
  ensureObjectInput(input);
  const value = await withRepository(async () => {
    if (!action && !mutation) return overview(user);
    const current = await catalog();
    if (action === 'initialize' && req.method === 'POST') return initialize(user,current,input);
    if ((action === 'teams' && ['POST','DELETE'].includes(req.method)) || (action === 'access' && req.method === 'PUT')) {
      return adminChange(user,current,action,input,req.method);
    }
    if (action === 'access' && !mutation) {
      const scope = input.scope === 'main' ? scopeFor(current.access,'main') : {grants:groupInfo(current.access,input.scope).grants};
      permit(user,scope,true);
      return {accessVersion:current.oid,grants:scope.grants};
    }
    if (action === 'compare' && !mutation) {
      const left = scopeFor(current.access,input.baseRef), right = scopeFor(current.access,input.headRef);
      return comparison(await resolveVersion(left.ref,input.baseOid),await resolveVersion(right.ref,input.headOid),input.path);
    }
    const scope = scopeFor(current.access,input.ref || 'main');
    if (action === 'merge' && req.method === 'POST') {
      permit(user,scopeFor(current.access,'main'),true);
      if (!scope.family) fail(400,'请选择要集成的受管车辆分支。');
      return mergeIntoMain(user,scope.ref,scope.path,input.sourceOid,input.mainOid);
    }
    const oid = await resolveVersion(scope.ref,input.oid);
    if (action === 'history' && !mutation) {
      return readScopeHistory(scope,oid,{path:input.path,offset:input.offset});
    }
    if (action === 'files' && !mutation) {
      return listScopeFiles(scope,oid);
    }
    if (['file','drawio'].includes(action) && !mutation) {
      if (action === 'drawio') diagramPath(input.path);
      return readFile(oid,pathIn(scope,input.path),action === 'drawio');
    }
    if ((action === 'commits' && req.method === 'POST') || (action === 'drawio' && req.method === 'PUT')) {
      return commitScopeChanges(user,scope,oid,input,action === 'drawio');
    }
    fail(404,'找不到该固件 API 接口。');
  });
  if (mutation && value.merged !== false) changed('firmware');
  return json(res,value,value.merged === false ? 409 : 200);
}
