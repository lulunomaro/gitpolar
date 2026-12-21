import { officeApi } from './office.mjs';
import { collaborationRoute, repoCollab, globalCollab, updateInbox } from './collaboration.mjs';
import { nextNumber, deliver, requireManager, transaction } from './collab-store.mjs';
import { issueHubApi } from './site-issues.mjs';
import { tasksApi } from './tasks.mjs';
import { examsApi } from './exams.mjs';
import { homeworkApi } from './homework.mjs';
import { devIssuesApi } from './dev-issues.mjs';
import { collabDocsApi } from './collab-docs.mjs';
import { notificationsApi, createNotification, disconnectUserNotificationStreams, getUserDisplayName, notifyRepoChange, recordRepoParticipant, registerAuxSseStream } from './notifications.mjs';
import { autoRun } from './ci.mjs';
import { interfaceApi } from './interface.mjs';
import { workbenchApi } from './workbench.mjs';
import { serialBridgeApi } from './serial-bridge.mjs';
import { userMcpSelfApi } from './user-mcp.mjs';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db,getUser,userCount,repository,now } from './store.mjs';
import { namespace,githubConfigured,cookieName,authProvider,personalWorkspacesEnabled } from './config.mjs';
import { requestOrigin } from './request-origin.mjs';
import { authenticate,restoreBrowserSession,requireAuth,requireOrigin,body,json,fail,createUser,checkPassword,newSession,newToken,cookie,cookies,hash,setCookie,contentDisposition } from './auth.mjs';
import { namePattern,createRepository,describe,browse,fileContent,resolveRef,commitFiles,streamGit,fileIndex,fileMeta,history,tree,branchOverview,createBranch,deleteBranch } from './git.mjs';
import { availableRepoGroups, selectableRepoGroups, userGroups, hasDirectoryGroups, resolveUpdateRepoGroup } from './repo-groups.mjs';
import { uploadLimits, uploadRepositoryFiles } from './repository-uploads.mjs';
import { canContribute, requireRepositoryWrite } from './git.mjs';
import { objectPath,lockList,createLock,releaseLock } from './lfs.mjs';
import { downloadArchive } from './archive.mjs';
import { cadProject } from './snapshot.mjs';
import { previewInfo } from './preview.mjs';
import { compareVersions,dependencyHistory } from './compare.mjs';
import { commitGraph,graphCommit } from './graph.mjs';
import { repositoryContext,resolveRepositoryContext } from './repository-context.mjs';
import { adminApi } from './admin.mjs';
import { canAccessDutiesAdmin, isFullSiteAdmin } from './org-duties.mjs';
import { hasAnyApprovalPermission } from './auto-approval.mjs';
import { procurementApi } from './procurement.mjs';
import { warehouseApi } from './feishu-warehouse.mjs';
import { receivingApi } from './warehouse.mjs';
import { feishuCliApi } from './feishu-cli.mjs';
import { dedicatedFeishuLogin,feishuLoginConfigured,feishuCallbackOrigin,hasFeishuIdentity } from './feishu.mjs';
import { firmwareApi } from './firmware.mjs';
import { repositoryName as firmwareRepository } from './firmware-git.mjs';
import { albumList, albumView, albumMedia, savePhotoSelection, changeAlbumStar, visibleAlbumStars } from './album.mjs';
import { exportSerpentActivity } from './album-export.mjs';
import { albumPullApi } from './album-pulls.mjs';
import { albumAiApi } from './album-ai.mjs';
import { albumRefError } from './album-policy.mjs';
import { checkAgencyLoginLimit, checkAgencyPassword, clearAgencyLoginFailures, findAgencyLoginRecord, getAgencyAccount, recordAgencyLogin, recordAgencyLoginFailure, toAgencyUser } from './agency.mjs';
import { checkBitLearnerLoginLimit, checkBitLearnerPassword, clearBitLearnerLoginFailures, findBitLearnerLoginRecord, getBitLearnerAccount, recordBitLearnerLogin, recordBitLearnerLoginFailure, toBitLearnerUser } from './bit-learner.mjs';

function account(req,res,mutate=false) {
  const auth=authenticate(req);if(!auth)fail(401,'请登录或使用 gitpolar 访问令牌。');
  if(mutate&&!auth.token)requireOrigin(req);return auth.user;
}

function rejectAgencyOutsideProcurement(req, pathname) {
  const auth = authenticate(req, {includePersonal:true});
  if (!auth?.user?.agency) return;
  const preserveRequireAuth = pathname === '/api/users' || pathname === '/api/repos' || pathname.startsWith('/api/repos/')
    || pathname === '/api/tokens' || pathname.startsWith('/api/tokens/') || pathname.startsWith('/api/admin')
    || pathname === '/api/events' || pathname === '/api/repository-context/resolve'
    || pathname === '/api/firmware' || pathname.startsWith('/api/firmware/');
  if (preserveRequireAuth) return;
  const allowed = pathname === '/api/session' || pathname === '/api/logout' || pathname === '/api/health'
    || pathname === '/api/login/agency' || pathname === '/api/me/appearance' || pathname.startsWith('/api/me/appearance/')
    || pathname === '/api/me/mcp-tokens' || pathname.startsWith('/api/me/mcp-tokens/')
    || pathname === '/api/procurement' || pathname.startsWith('/api/procurement/');
  if (!allowed) fail(403, '公司代理账号仅可访问采购工作区。');
}
export async function api(req,res,pathname,params,changed,events) {
  rejectAgencyOutsideProcurement(req, pathname);
  if(pathname==='/api/issue-hub'||pathname.startsWith('/api/issue-hub/')) return issueHubApi(req,res,pathname,params,changed);
  if(pathname==='/api/tasks'||pathname.startsWith('/api/tasks/')) return tasksApi(req,res,pathname,params);
  if(pathname==='/api/exams'||pathname.startsWith('/api/exams/')) return examsApi(req,res,pathname,params);
  if(pathname==='/api/homework'||pathname.startsWith('/api/homework/')) return homeworkApi(req,res,pathname,params);
  if(pathname==='/api/dev-issues'||pathname.startsWith('/api/dev-issues/')) return devIssuesApi(req,res,pathname,params);
  if(pathname==='/api/collab-docs'||pathname.startsWith('/api/collab-docs/')) return collabDocsApi(req,res,pathname,params);
  if(pathname==='/api/notifications'||pathname.startsWith('/api/notifications/')) return notificationsApi(req,res,pathname,params);
  if(pathname==='/api/inbox' && req.method==='PUT') { const user=account(req,res,true);return json(res,updateInbox(user,await body(req))); }
  if(pathname==='/api/inbox' || pathname==='/api/pulls') return globalCollab(req,res,pathname);
  if(pathname==='/api/me/mcp-tokens' || pathname.startsWith('/api/me/mcp-tokens/')) return userMcpSelfApi(req,res,pathname);
  if(pathname.startsWith('/api/me/') || pathname.startsWith('/api/profiles/')) return interfaceApi(req,res,pathname,params);
  if(pathname === '/api/workbench' || pathname.startsWith('/api/workbench/')) return workbenchApi(req,res,pathname,params);
  if(pathname === '/api/serial/bridge' || pathname.startsWith('/api/serial/bridge/')) return serialBridgeApi(req,res,pathname);
  if(pathname.startsWith('/api/feishu-cli/'))return feishuCliApi(req,res,pathname,params);
  if(pathname==='/api/warehouse' || pathname.startsWith('/api/warehouse/'))return receivingApi(req,res,pathname,params);
  if(pathname.startsWith('/api/procurement/feishu/'))return warehouseApi(req,res,pathname,params);
  if(pathname==='/api/procurement'||pathname.startsWith('/api/procurement/'))return procurementApi(req,res,pathname,params,changed);
  if(pathname==='/api/admin'||pathname.startsWith('/api/admin/'))return adminApi(req,res,pathname,params,changed);
  if(pathname==='/api/firmware' || pathname.startsWith('/api/firmware/'))return firmwareApi(req,res,pathname,params,changed);
  if(pathname==='/api/health')return json(res,{ok:true,service:'gitpolar',storage:'git+sqlite+lfs'});
  if(pathname==='/api/albums' && req.method==='GET') { requireAuth(req,res); return json(res,await albumList()); }
  if(pathname==='/api/session' && req.method==='GET') {
    const auth=restoreBrowserSession(req,res),origin=requestOrigin(),feishuOrigin=feishuCallbackOrigin(origin);
    const agency = Boolean(auth?.user?.agency);
    const bitLearner = Boolean(auth?.user?.bitLearner);
    const team=!auth?.user?.personalOnly;
    const avatars=auth?Object.fromEntries(db.prepare('SELECT u.username,a.version FROM profile_avatars a JOIN users u ON u.id=a.user_id WHERE u.id=? OR (?=1 AND NOT EXISTS(SELECT 1 FROM personal_workspaces w WHERE w.user_id=u.id))').all(auth.user.id,+team).map(v=>[v.username,v.version])):{};
    const adminConsole = Boolean(team && !bitLearner && auth?.user && canAccessDutiesAdmin(auth.user));
    const adminDutyOnly = Boolean(adminConsole && auth?.user && !isFullSiteAdmin(auth.user));
    const autoApproval = Boolean(team && !bitLearner && auth?.user && hasAnyApprovalPermission(auth.user));
    return json(res,{avatars,uploadLimits,mode:'server',namespace,origin:origin.origin,user:auth?.user?{...auth.user,login:auth.user.username}:null,authProvider,agencyLoginEnabled:true,bitLearnerLoginEnabled:true,setupRequired:!userCount(),feishuLoginMethod:dedicatedFeishuLogin||feishuLoginConfigured?'web':'cli',feishuLoginUrl:feishuLoginConfigured?new URL('/auth/feishu',feishuOrigin).href:null,feishuCallbackUrl:new URL('/auth/feishu/callback',feishuOrigin).href,feishuLinked:Boolean(auth?.user && !bitLearner && (auth.user.personalOnly || hasFeishuIdentity(auth.user.id))),callbackUrl:new URL('/auth/github/callback',origin).href,loginUrl:authProvider!=='feishu'&&githubConfigured?new URL('/auth/github',origin).href:null,capabilities:{personalWorkbench:agency?false:personalWorkspacesEnabled,procurement:true,admin:agency||bitLearner?false:team,adminConsole:agency||bitLearner?false:adminConsole,adminDutyOnly:agency||bitLearner?false:adminDutyOnly,autoApproval:agency||bitLearner?false:autoApproval,repositoryContext:agency?false:team,git:agency?false:team,lfs:agency?false:team,locks:agency?false:team,cad:agency?false:team,preview:agency?false:team,hydratedArchives:agency?false:team,history:agency?false:team,ssh:false,issues:agency?false:true,tasks:agency?false:true,exams:agency?false:true,homework:agency?false:true,devIssues:agency?false:true,collabDocs:agency?false:true,notifications:agency?false:true,pulls:agency?false:team,firmware:agency?false:team&&Boolean(firmwareRepository)}});
  }
  if(pathname==='/api/setup' && req.method==='POST') {
    if(authProvider==='feishu')fail(403,'当前仅支持飞书登录。');
    requireOrigin(req);const user=await createUser(await body(req),true);newSession(res,user);return json(res,{user},201);
  }
  if(pathname==='/api/login' && req.method==='POST') {
    if(authProvider==='feishu')fail(403,'当前仅支持飞书登录。');
    requireOrigin(req);const values=await body(req);
    const record=typeof values.username==='string'&&db.prepare('SELECT * FROM users WHERE username=?').get(values.username);
    if(!record||!await checkPassword(values.password,record.password_hash))fail(401,'用户名或密码不正确。');
    const user=getUser(record.id);newSession(res,user);return json(res,{user});
  }
  if(pathname==='/api/login/agency' && req.method==='POST') {
    requireOrigin(req);
    const values = await body(req);
    const username = typeof values.username === 'string' ? values.username.trim() : '';
    const ip = req.socket.remoteAddress || 'unknown';
    const limit = checkAgencyLoginLimit(ip, username);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      fail(429, '登录尝试过于频繁，请稍后再试。');
    }
    const record = findAgencyLoginRecord(username);
    const validPassword = await checkAgencyPassword(values.password, record?.passwordHash);
    if (!record || !record.enabled || !validPassword) {
      recordAgencyLoginFailure(ip, username);
      fail(401, '账号或密码不正确，或账号已停用。');
    }
    clearAgencyLoginFailures(ip, username);
    recordAgencyLogin(record.id);
    const agencyUser = toAgencyUser(getUser(record.id), getAgencyAccount(record.id));
    newSession(res, agencyUser, 'agency');
    return json(res, {user:agencyUser, redirectTo:'/procurement/'});
  }
  if(pathname==='/api/login/bit-learner' && req.method==='POST') {
    requireOrigin(req);
    const values = await body(req);
    const username = typeof values.username === 'string' ? values.username.trim() : '';
    const ip = req.socket.remoteAddress || 'unknown';
    const limit = checkBitLearnerLoginLimit(ip, username);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      fail(429, '登录尝试过于频繁，请稍后再试。');
    }
    const record = findBitLearnerLoginRecord(username);
    const validPassword = await checkBitLearnerPassword(values.password, record?.passwordHash);
    if (!record || !record.enabled || !validPassword) {
      recordBitLearnerLoginFailure(ip, username);
      fail(401, '账号或密码不正确，或账号已停用。');
    }
    clearBitLearnerLoginFailures(ip, username);
    recordBitLearnerLogin(record.id);
    const learnerUser = toBitLearnerUser(getUser(record.id), getBitLearnerAccount(record.id));
    newSession(res, learnerUser, 'bit-learner');
    return json(res, {user:learnerUser, redirectTo:personalWorkspacesEnabled ? '/#/workbench' : '/'});
  }
  if(pathname==='/api/logout' && req.method==='POST') {
    const auth=authenticate(req,{includePersonal:true});if(!auth)fail(401,'请先登录。');
    if(!auth.token)requireOrigin(req);
    for(const secret of cookies(req,cookieName)){
      const digest=hash(secret);
      db.prepare('DELETE FROM sessions WHERE hash=? AND user_id=?').run(digest,auth.user.id);
      disconnectUserNotificationStreams(auth.user.id,{sessionHash:digest});
    }
    res.writeHead(204,{'Set-Cookie':setCookie(cookieName,'',0)}).end();return;
  }
  if(pathname==='/api/users') {
    requireAuth(req,res,req.method!=='GET',true);
    if(req.method==='GET')return json(res,{users:db.prepare('SELECT id,username,display_name AS name,role,created_at,github_id FROM users ORDER BY id').all()});
    if(req.method==='POST'){if(authProvider==='feishu')fail(403,'成员通过飞书登录加入工作区。');return json(res,{user:await createUser(await body(req))},201);}
  }
  if(pathname==='/api/tokens') {
    const user=account(req,res,req.method!=='GET');
    if(req.method==='GET')return json(res,{tokens:db.prepare('SELECT id,name,created_at,last_used FROM tokens WHERE user_id=? ORDER BY created_at DESC').all(user.id)});
    if(req.method==='POST')return json(res,newToken(user.id,(await body(req)).name),201);
  }
  const tokenMatch=pathname.match(/^\/api\/tokens\/([a-f0-9]+)$/);
  if(tokenMatch&&req.method==='DELETE') {
    const user=account(req,res,true);
    const existingToken=db.prepare('SELECT hash FROM tokens WHERE id=? AND user_id=?').get(tokenMatch[1],user.id);
    db.prepare('DELETE FROM tokens WHERE id=? AND user_id=?').run(tokenMatch[1],user.id);
    if(existingToken?.hash) disconnectUserNotificationStreams(user.id,{tokenHash:existingToken.hash});
    res.writeHead(204).end();return;
  }
  if(pathname==='/api/events' && req.method==='GET') {
    const user=account(req,res);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.write(': connected\n\n');req.socket.setTimeout(0);
    const aux=registerAuxSseStream(req,res,user,{requireTeam:true});
    let closed=false;
    let keepAlive;
    const stop=()=>{if(closed)return;closed=true;events.off('repository',listener);clearInterval(keepAlive);aux.cleanup();};
    const listener=name=>{
      if(!aux.isValid()){stop();return;}
      try{res.write(`event: repository\ndata: ${JSON.stringify({name})}\n\n`);}catch{stop();}
    };
    events.on('repository',listener);
    keepAlive=setInterval(()=>{
      if(!aux.isValid()){stop();return;}
      try{res.write(': keepalive\n\n');}catch{stop();}
    },25000);
    res.on('close',stop);return;
  }
  if(pathname==='/api/repository-context/resolve' && req.method==='POST') {
    const user=account(req,res,true),result=await resolveRepositoryContext(user,await body(req));
    return json(res,result.body,result.status);
  }
  if(pathname==='/api/repos') {
    const user=account(req,res,req.method!=='GET');
    if(req.method==='POST' && !canContribute(user))fail(403,'此账号不能创建仓库。');
    if(req.method==='GET') {
      const repos=db.prepare("SELECT * FROM repos WHERE status='ready' ORDER BY created_at DESC").all(),result=[];
      for(let i=0;i<repos.length;i+=4)result.push(...await Promise.all(repos.slice(i,i+4).map(r=>describe(r,user.id))));
      return json(res,{repos:result.sort((a,b)=>b.updated.localeCompare(a.updated)),groups:availableRepoGroups(),selectableGroups:selectableRepoGroups(),userGroups:userGroups(user.id),groupEnforced:hasDirectoryGroups()});
    }
    if(req.method==='POST') {const repo=await createRepository(user,await body(req));recordRepoParticipant(repo.id,user.id,'creator');changed(repo.name);return json(res,await describe(repo,user.id),201);}
  }
  if(pathname==='/api/issues' && req.method==='GET') {
    account(req,res);return json(res,{issues:db.prepare("SELECT i.number AS id,r.name AS repo,'issues' AS kind,i.title,i.body,i.state,i.completion,i.completed_at AS completedAt,(SELECT json_group_array(l.name) FROM issue_labels x JOIN repo_labels l ON x.label_id=l.id WHERE x.issue_id=i.id) labels,(SELECT json_group_array(a.username) FROM issue_assignees x JOIN users a ON x.user_id=a.id WHERE x.issue_id=i.id) assignees,i.created_at AS createdAt,u.username AS author,COALESCE((SELECT MAX(p.created_at) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number),i.created_at) AS updated FROM issues i JOIN repos r ON r.id=i.repo_id JOIN users u ON u.id=i.author_id WHERE r.status='ready' ORDER BY updated DESC,i.id DESC").all().map(i=>({...i,completion:i.completion||'todo',labels:JSON.parse(i.labels),assignees:JSON.parse(i.assignees)}))});
  }
  const match=pathname.match(/^\/api\/repos\/([^/]+)(?:\/(.*))?$/);
  if(match && namePattern.test(match[1])) {
    const action = match[2] || '';
    const proposalRoute = action === 'album/pulls' || action.startsWith('album/pulls/');
    const starTarget = /^album\/stars\/(activity|photo)\/([a-f0-9]{24})$/.exec(action);
    const write = !['GET','HEAD'].includes(req.method);
    const user = account(req,res,write);
    const repo = repository(match[1]); if(!repo)fail(404,'找不到该仓库。');
    if (write && !starTarget && action !== 'preferences') {
      const openIssueAction = action === 'issues' || /^issues\/\d+$/.test(action);
      if (proposalRoute || (req.method === 'POST' && ['forks','pulls'].includes(action))) {
        if (!canContribute(user)) fail(403,'此账号没有投稿权限。');
      } else if (action.startsWith('office/') || ['uploads','file','branches','locks'].includes(action) || /^locks\/[a-f0-9-]+\/unlock$/.test(action)) {
        requireRepositoryWrite(repo, user);
      } else if (!openIssueAction && user.role === 'reader') fail(403,'此账号只有读取权限。');
    }
    const expectedRepositoryId=req.headers['x-gitpolar-repository-id'];
    if(expectedRepositoryId!==undefined&&expectedRepositoryId!==repo.id)fail(409,'仓库标识与所选仓库不一致，请重新识别当前文档所属的仓库。');
    res.setHeader('X-Gitpolar-Repository-Id',repo.id);
    const ref=params.get('ref')||'main',path=params.get('path')||'';
    if(!action && req.method==='GET')return json(res,await describe(repo,user.id));
    if(collaborationRoute.test(action)) return repoCollab(req,res,repo,user,action,params,changed);
    if(action.startsWith('album/ai/')) return albumAiApi(req,res,repo,user,action,params);
    if(proposalRoute) return albumPullApi(req,res,repo,user,action,params,changed);
    if(action==='album/stars' && req.method==='GET')return json(res,await visibleAlbumStars(repo,user.id,ref));
    if (starTarget && ['PUT','DELETE'].includes(req.method)) {
      return json(res, await changeAlbumStar(repo,user,ref,starTarget[1],starTarget[2],req.method==='PUT'));
    }
    if(action==='album' && req.method==='GET')return json(res,await albumView(repo,ref,user.role !== 'reader' && !albumRefError(repo,'refs/heads/'+ref,user.id,user.superAdmin),user.id));
    if(action==='album/selection' && req.method==='PUT') {
      const result = await savePhotoSelection(repo,user,ref,await body(req));
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_album_selection',
        title:`相册仓库「${repo.name}」更新了照片整理`,
        body:`${getUserDisplayName(user)} 保存了相册筛选结果`,
        linkUrl:`/albums/?repo=${encodeURIComponent(repo.name)}`,
      });
      changed(repo.name);
      return json(res,result);
    }
    if(action==='album/serpent' && req.method==='GET')return exportSerpentActivity(repo,ref,params.get('activity'),res);
    if(action==='album/media' && ['GET','HEAD'].includes(req.method))return albumMedia(req,res,repo,params);
    if(action==='context' && req.method==='GET')return json(res,await repositoryContext(repo,user,{...(params.has('ref')?{ref:params.get('ref')}:{}),...(params.has('path')?{path:params.get('path')}:{})}));
    if(!action && req.method==='PATCH') {
      requireManager(repo,user);const value=await body(req);
      const hasDescription = value.description !== undefined;
      const hasGroup = value.group !== undefined;
      if(!hasDescription && !hasGroup)fail(400,'没有可保存的更改。');
      if(hasDescription && (typeof value.description!=='string'||value.description.length>240))fail(400,'仓库描述无效。');
      const nextGroup = transaction(() => {
        const fresh = db.prepare('SELECT id,description,group_name FROM repos WHERE id=?').get(repo.id);
        if (!fresh) fail(404,'找不到该仓库。');
        const updatedGroup = hasGroup ? resolveUpdateRepoGroup(user, fresh, value.group) : (fresh.group_name || '');
        if (hasDescription && hasGroup) db.prepare('UPDATE repos SET description=?,group_name=? WHERE id=?').run(value.description,updatedGroup,repo.id);
        else if (hasDescription) db.prepare('UPDATE repos SET description=? WHERE id=?').run(value.description,repo.id);
        else db.prepare('UPDATE repos SET group_name=? WHERE id=?').run(updatedGroup,repo.id);
        return updatedGroup;
      });
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_settings',
        title:`仓库「${repo.name}」设置已更新`,
        body:`${getUserDisplayName(user)} 更新了仓库${[hasDescription?'描述':'',hasGroup?`分组（${nextGroup||'未分组'}）`:''].filter(Boolean).join('与')}`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}`,
      });
      changed(repo.name);return json(res,{ok:true,group:nextGroup});
    }
    if(action==='branches' && req.method==='GET')return json(res,await branchOverview(repo));
    if(action==='branches' && req.method==='POST') {
      const values=await body(req),branch=await createBranch(repo,values.name,values.from,user.id,user.superAdmin);
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_branch_create',
        title:`仓库「${repo.name}」新建了分支 ${branch.name}`,
        body:`${getUserDisplayName(user)} 基于 ${values.from} 创建了分支 ${branch.name}`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(branch.name)}`,
      });
      changed(repo.name);return json(res,branch,201);
    }
    if(action==='branches' && req.method==='DELETE') {
      const values=await body(req);await deleteBranch(repo,values.name,values.expectedOid,user.id,user.superAdmin);
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_branch_delete',
        title:`仓库「${repo.name}」删除了分支 ${values.name}`,
        body:`${getUserDisplayName(user)} 删除了分支 ${values.name}`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}/branches`,
      });
      changed(repo.name);return json(res,{ok:true});
    }
    if(action==='tree' && req.method==='GET') {
      const oid=await resolveRef(repo,ref);return json(res,{ref,oid,path,entries:await tree(repo,oid,path)});
    }
    if(action==='graph' && req.method==='GET')return json(res,await commitGraph(repo,params));
    if(action==='commit' && req.method==='GET')return json(res,await graphCommit(repo,params.get('ref')||ref));
    if(action==='history' && req.method==='GET')return json(res,await (params.get('scope')==='dependencies' && path ? dependencyHistory(repo,ref,path,params.get('cursor')||'0') : history(repo,ref,path,params.get('cursor')||'0')));
    if(action==='compare' && req.method==='GET')return json(res,await compareVersions(repo,params.get('base'),params.get('head')||ref,path));
    if(action==='preview' && req.method==='GET')return json(res,await previewInfo(repo,ref,path));
    if(action==='cad' && req.method==='GET')return json(res,await cadProject(repo,ref));
    if(action==='files' && req.method==='GET')return json(res,{files:await fileIndex(repo,ref)});
    if(action.startsWith('office/')) return officeApi(req,res,repo,user,action,params,async (branch,oid)=>{
      changed(repo.name);
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_office_commit',
        title:`仓库「${repo.name}」在线文档已保存提交`,
        body:`${getUserDisplayName(user)} 更新了 ${path || 'Office 文档'}（分支：${branch}）`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(branch)}`,
      });
      await autoRun(repo,branch,oid);
    });
    if(action==='browse' && req.method==='GET')return json(res,await browse(repo,ref,path));
    if(action==='raw' && req.method==='GET') {
      const file=await fileContent(repo,ref,path);
      if(file.lfs) {
        if(!file.lfsAvailable)fail(404,'缺少 LFS 文件内容。');
        const target=objectPath(repo,file.lfsOid),info=await stat(target);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':info.size,'Content-Disposition':contentDisposition('attachment',file.name)});
        try { await pipeline(createReadStream(target), res); } catch (err) { if (!res.destroyed && !res.headersSent) throw err; }
        return;
      }
      const types={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.txt':'text/plain; charset=utf-8','.md':'text/plain; charset=utf-8'};
      return streamGit(repo,['cat-file','blob',file.oid],res,types[extname(path).toLowerCase()]||'application/octet-stream',params.has('download')?file.name:undefined);
    }
    if(action==='archive' && req.method==='GET') {
      return downloadArchive(repo,ref,res);
    }
    if(action==='uploads' && req.method==='POST') {
      const result = await uploadRepositoryFiles(req, repo, user);
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_upload',
        title:`仓库「${repo.name}」上传了 ${result.paths.length} 个文件`,
        body:`${getUserDisplayName(user)} 上传到 ${result.branch}：${result.paths.slice(0,5).join('、')}${result.paths.length>5?' 等':''}`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(result.branch)}`,
        meta:{branch:result.branch,paths:result.paths.slice(0,10)},
      });
      changed(repo.name);
      await autoRun(repo,result.branch,result.oid);
      return json(res,result,201);
    }
    if(action==='file' && req.method==='PUT') {
      const values=await body(req);if(typeof values.branch!=='string')fail(400,'请选择分支。');
      const commitMessage=String(values.message||`更新 ${values.path}`).slice(0,300);
      const oid=await commitFiles(repo,user,values.branch,[{path:values.path,text:values.text}],commitMessage,values.expectedHead);
      notifyRepoChange({
        repo,
        actor:user,
        eventType:'repo_commit',
        title:`仓库「${repo.name}」文件已更新：${values.path}`,
        body:`${getUserDisplayName(user)} 提交到 ${values.branch}：${commitMessage}`,
        linkUrl:`/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(values.branch)}`,
        meta:{branch:values.branch,path:values.path,oid},
      });
      await autoRun(repo,values.branch,oid);changed(repo.name);return json(res,{oid});
    }
    if(action==='issues' && req.method==='POST') {
      const values=await body(req);if(typeof values.title!=='string'||!values.title.trim()||values.title.length>160||typeof values.body!=='string'||values.body.length>6000)fail(400,'问题标题或描述无效。');
      const number=transaction(()=>{
        const n=nextNumber(repo);
        db.prepare('INSERT INTO issues(number,repo_id,author_id,title,body,created_at) VALUES(?,?,?,?,?,?)').run(n,repo.id,user.id,values.title.trim(),values.body,now());
        deliver(repo,'issues',n,values.title.trim(),user,[],values.body);
        notifyRepoChange({
          repo,
          actor:user,
          category:'issue',
          eventType:'repo_issue_opened',
          title:`仓库「${repo.name}」新增 Issue #${n}：${values.title.trim()}`,
          body:values.body || `${getUserDisplayName(user)} 在「${repo.name}」提出了新 Issue`,
          linkUrl:`/issues/#repo/${encodeURIComponent(repo.name)}/${n}`,
          mentionText:values.body,
          meta:{target:'repo',number:n},
        });
        return n;
      });
      changed(repo.name);return json(res,{number},201);
    }
    if(action==='locks' && req.method==='POST') {
      const values=await body(req);
      await fileMeta(repo,values.ref||ref,values.path);
      const result=createLock(repo,user,values.path);
      if(!result.created)fail(409,'文件已被以下用户锁定： '+result.lock.username+'.');
      recordRepoParticipant(repo.id,user.id,'lock');
      changed(repo.name);return json(res,{lock:{id:result.lock.id,path:result.lock.path,owner:result.lock.username,locked_at:result.lock.locked_at}},201);
    }
    const unlock=action.match(/^locks\/([a-f0-9-]+)\/unlock$/);
    if(unlock && req.method==='POST') {
      const values=await body(req),lock=releaseLock(repo,user,unlock[1],values.force);
      if(lock.owner_id && lock.owner_id !== user.id) {
        createNotification({
          recipients:[lock.owner_id],
          category:'repo',
          eventType:'repo_lock_released',
          title:`你在仓库「${repo.name}」的文件锁已被解除`,
          body:`${getUserDisplayName(user)} 强制解除了 ${lock.path} 的文件锁`,
          linkUrl:`/#/repos/${encodeURIComponent(repo.name)}`,
          actor:user,
          meta:{repo:repo.name,path:lock.path},
        });
      }
      changed(repo.name);return json(res,{lock:{id:lock.id,path:lock.path,owner:lock.username,locked_at:lock.locked_at}});
    }
    if(action==='locks' && req.method==='GET')return json(res,{locks:lockList(repo,{}).map(l=>({id:l.id,path:l.path,owner:l.username,locked_at:l.locked_at}))});
    if(action==='preferences' && req.method==='POST') {
      const values=await body(req);if(!['star','watch'].includes(values.kind))fail(400,'偏好设置无效。');
      if(values.enabled)db.prepare('INSERT OR IGNORE INTO preferences(user_id,repo_id,kind) VALUES(?,?,?)').run(user.id,repo.id,values.kind);else db.prepare('DELETE FROM preferences WHERE user_id=? AND repo_id=? AND kind=?').run(user.id,repo.id,values.kind);
      return json(res,{ok:true});
    }
  }
  fail(404,'找不到该 API 接口。');
}
