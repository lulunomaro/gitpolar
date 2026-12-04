import { readFile, readdir, lstat, realpath, stat, statfs } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { db, getUser, listAccountAccess, hasSuperAdminPolicy } from './store.mjs';
import { roleMemberList, setSuperAdmin, superAdminList } from './team-permissions.mjs';
import { dataRoot, bulkRoot, repoRoot, lfsRoot, procurementRoot, albumPreviewRoot, officePreviewRoot, firmwareCacheRoot, avatarRoot, dbPath, root, namespace, origin, githubConfigured, callbackUrl, maxLfsBytes, maxPreviewBytes, authProvider } from './config.mjs';
import { requireAuth, body, json, fail, createUser, passwordHash } from './auth.mjs';
import { git, branchOverview } from './git.mjs';
import { releaseLock } from './lfs.mjs';
import { feishuLoginConfigured,feishuCallbackUrl } from './feishu.mjs';
import { feishuCliStatus } from './feishu-cli.mjs';
import { requestOrigin } from './request-origin.mjs';

const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
const versions = Promise.all([
  git(null, ['--version']).then(value => value.trim()).catch(() => null),
  git(null, ['lfs', 'version']).then(value => value.trim()).catch(() => null)
]);
let cachedStorage, scanning;
const within = (base, path) => path.startsWith(base + sep);
const add = (map, key, bytes) => map.set(key, (map.get(key) || 0) + bytes);

// Scan asynchronously and cache for 15 seconds: NAS volumes may contain many CAD objects.
// File lengths are apparent bytes, not filesystem allocation or deduplicated physical usage.
async function scanStorage() {
  const storage = {totalBytes:0, gitBytes:0, lfsBytes:0, previewBytes:0, databaseBytes:0, otherBytes:0, disk:null, warnings:[]};
  const roots = bulkRoot === dataRoot || within(dataRoot, bulkRoot) ? [dataRoot]
    : within(bulkRoot, dataRoot) ? [bulkRoot] : [dataRoot, bulkRoot];
  const bindAliases = bulkRoot === dataRoot ? new Set()
    : new Set(['repositories','lfs','procurement','album-previews','office-preview','firmware','avatars'].map(name => join(dataRoot, name)));
  const seenDirs = new Set();
  const gitSizes = new Map(), lfsSizes = new Map(), directories = [];
  for (const r of roots) {
    const canon = await realpath(r).catch(() => r);
    if (!seenDirs.has(canon)) { seenDirs.add(canon); directories.push(r); }
  }
  while (directories.length) {
    const batch = directories.splice(0, 8);
    await Promise.all(batch.map(async directory => {
      let entries;
      try { entries = await readdir(directory, {withFileTypes:true}); }
      catch (error) { storage.warnings.push(directory + ': ' + error.code); return; }
      for (let offset = 0; offset < entries.length; offset += 64) {
        await Promise.all(entries.slice(offset, offset + 64).map(async entry => {
          const path = join(directory, entry.name);
          if (bindAliases.has(path)) return;
          let info;
          try { info = await lstat(path); }
          catch (error) { if(error.code !== 'ENOENT') storage.warnings.push(path + ': ' + error.code); return; }
          if (info.isSymbolicLink()) { storage.warnings.push('已跳过符号链接： ' + path); return; }
          if (info.isDirectory()) {
            const canon = await realpath(path).catch(() => path);
            if (!seenDirs.has(canon)) { seenDirs.add(canon); directories.push(path); }
            return;
          }
          if (!info.isFile()) return;
          const bytes = info.size;
          storage.totalBytes += bytes;
          if (within(repoRoot, path)) {
            storage.gitBytes += bytes;
            const parts = relative(repoRoot, path).split(sep);
            if (parts[0] === namespace && parts[1]?.endsWith('.git')) add(gitSizes, parts[1].slice(0, -4), bytes);
          } else if (within(lfsRoot, path)) {
            storage.lfsBytes += bytes;
            add(lfsSizes, relative(lfsRoot, path).split(sep)[0], bytes);
          } else if (within(albumPreviewRoot, path) || within(officePreviewRoot, path)) {
            storage.previewBytes += bytes;
          } else if ([dbPath, dbPath + '-wal', dbPath + '-shm'].includes(path)) storage.databaseBytes += bytes;
          else storage.otherBytes += bytes;
        }));
      }
    }));
  }
  const byDevice = new Map();
  const backupDirectory = process.env.GITPOLAR_BACKUP_DIR || (process.platform === 'linux' ? '/mnt/hdd2/gitpolar/backups' : null);
  const paths = [
    ['SSD 随机库与鉴权', dataRoot], ['机械盘顺序存储', bulkRoot !== dataRoot ? bulkRoot : null],
    ['Git 仓库', repoRoot], ['LFS 原件', lfsRoot],
    ['采购附件与入库照片', procurementRoot], ['相册预览', albumPreviewRoot],
    ['文档预览', officePreviewRoot], ['固件镜像', firmwareCacheRoot], ['用户头像', avatarRoot],
    ['个人文件', process.env.WORKSPACE_FILES_DIR], ['备份', backupDirectory]
  ];
  for (const [label, path] of paths) {
    if (!path) continue;
    try {
      const {dev} = await stat(path);
      if (!byDevice.has(dev)) {
        const disk = await statfs(path);
        byDevice.set(dev, {labels:[], paths:[], totalBytes:disk.bsize * disk.blocks, availableBytes:disk.bsize * disk.bavail});
      }
      const volume = byDevice.get(dev);
      volume.labels.push(label);
      volume.paths.push(path);
      if (path === dataRoot) storage.disk = {totalBytes:volume.totalBytes, availableBytes:volume.availableBytes};
    } catch (error) {
      if (error.code !== 'ENOENT' || path === dataRoot) storage.warnings.push('无法读取卷容量：' + path + ' (' + error.code + ')');
    }
  }
  storage.volumes = [...byDevice.values()];
  storage.scannedAt = new Date().toISOString();
  return {storage, gitSizes, lfsSizes, at:Date.now()};
}
async function storageSnapshot(refresh) {
  if (!refresh && cachedStorage && Date.now() - cachedStorage.at < 15000) return cachedStorage;
  if (!scanning) scanning = scanStorage().then(value => cachedStorage = value).finally(() => scanning = null);
  return scanning;
}
const count = (sql, ...values) => db.prepare(sql).get(...values).n;
function userList() {
  // A separate directory-import process can claim a reservation while this list is read.
  db.exec('BEGIN');
  try {
    const accounts = new Map(listAccountAccess().map(account => [account.user.id,account]));
    return db.prepare(`SELECT u.id,u.username,u.display_name AS name,u.role,u.created_at AS createdAt,
      u.club_office AS clubOffice,
      (SELECT GROUP_CONCAT(t.name || '组长','、') FROM pc_assignments a JOIN pc_teams t ON t.id=a.team_id
        WHERE a.user_id=u.id AND a.role='lead') AS teamLeadership,
      (EXISTS(SELECT 1 FROM pc_chiefs WHERE user_id=u.id) OR EXISTS(SELECT 1 FROM pc_routing WHERE chief_user_id=u.id)) AS procurementChief,
      EXISTS(SELECT 1 FROM pc_cainiao_managers WHERE user_id=u.id) AS cainiaoManager,
      u.github_id IS NOT NULL AS githubConnected,u.password_hash IS NOT NULL AS localLogin,
      (SELECT count(*) FROM tokens t WHERE t.user_id=u.id) AS tokens,
      (SELECT count(*) FROM sessions s WHERE s.user_id=u.id AND s.expires>?) AS activeSessions
      FROM users u ORDER BY u.id`).all(Date.now()).map(row => {
      const {user, access, directoryPending, directoryRemoved, explicitReadOnly, feishuBound, feishuVerified} = accounts.get(row.id);
      return {...row, ...user, access, directoryPending, directoryRemoved, explicitReadOnly, feishuVerified,
        githubConnected:Boolean(row.githubConnected), localLogin:Boolean(row.localLogin), feishuConnected:feishuBound};
    });
  } finally { db.exec('END'); }
}
function userRecord(id) {
  const user = getUser(id);
  if (!user) fail(404, '找不到该用户。');
  return user;
}
async function values(req, allowed) {
  const value = await body(req);
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '请提交 JSON 对象。');
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, '不支持此管理字段。');
  return value;
}
function revokeCredentials(id) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function userCounts() {
  const accounts = listAccountAccess();
  const keys = {admin:'admins', writer:'writers', contributor:'contributors', pendingContributor:'pendingContributors',
    readOnly:'readers', teamReader:'teamReaders', personal:'personalOnly', unlinked:'unlinked'};
  const counts = Object.fromEntries(Object.values(keys).map(key => [key,0]));
  counts.users = accounts.length;
  counts.directoryPending = 0;
  counts.pendingAdmins = 0;
  for (const account of accounts) {
    counts[keys[account.access]]++;
    if (account.directoryPending && !account.directoryRemoved) {
      counts.directoryPending++;
      if (account.access === 'admin') counts.pendingAdmins++;
    }
  }
  return counts;
}
async function overview(refresh) {
  const [{storage}, [gitVersion, gitLfsVersion],cliStatus] = await Promise.all([storageSnapshot(refresh), versions,feishuCliStatus()]);
  const counts = {
    ...userCounts(),
    repositories:count('SELECT count(*) AS n FROM repos'),
    readyRepositories:count("SELECT count(*) AS n FROM repos WHERE status='ready'"),
    errorRepositories:count("SELECT count(*) AS n FROM repos WHERE status='error'"),
    locks:count('SELECT count(*) AS n FROM locks'),
    tokens:count('SELECT count(*) AS n FROM tokens'),
    activeSessions:count('SELECT count(*) AS n FROM sessions WHERE expires>?', Date.now())
  };
  const diagnostics = [
    {id:'git', status:gitVersion ? 'ok' : 'warning', title:'Git Smart HTTP', detail:gitVersion || 'Git 不可用。'},
    {id:'lfs', status:gitLfsVersion ? 'ok' : 'warning', title:'Git LFS', detail:gitLfsVersion || '请在 NAS 容器中安装 Git LFS。'},
    {id:'oauth', status:cliStatus.configured||feishuLoginConfigured ? 'ok' : 'warning', title:'飞书登录', detail:feishuLoginConfigured ? '已配置飞书网页登录。' : cliStatus.configured ? '飞书 CLI 扫码登录已就绪。' : '请在 NAS 上配置飞书网页登录凭据。'},
    {id:'repositories', status:counts.errorRepositories ? 'warning' : 'ok', title:'仓库创建', detail:counts.errorRepositories ? counts.errorRepositories + ' 条仓库创建记录需要检查。' : '没有创建失败的仓库记录。'},
    {id:'storage', status:storage.warnings.length ? 'warning' : 'ok', title:'存储扫描', detail:storage.warnings.length ? '存储用量统计不完整，详情见存储警告。' : '已统计 Git、LFS 和 SQLite 的存储用量。'}
  ];
  return {
    service:{name:'gitpolar',version,nodeVersion:process.version,platform:process.platform,uptimeSeconds:Math.floor(process.uptime())},
    counts, storage,
    deployment:{origin:origin.origin,namespace,dataRoot,bulkRoot,repositoryRoot:repoRoot,lfsRoot,databasePath:dbPath,authProvider,githubConfigured:authProvider!=='feishu'&&githubConfigured,githubCallbackUrl:callbackUrl,feishuConfigured:feishuLoginConfigured||cliStatus.configured,feishuCliConfigured:cliStatus.configured,feishuCliAvailable:cliStatus.available,feishuCallbackUrl,maxLfsBytes,maxPreviewBytes,gitVersion,gitLfsVersion},
    diagnostics
  };
}
async function repositories(refresh) {
  const snapshot = await storageSnapshot(refresh);
  const records = db.prepare(`SELECT r.*,u.username AS creator,
    (SELECT count(*) FROM locks l WHERE l.repo_id=r.id) AS locks,
    (SELECT count(*) FROM lfs_objects o WHERE o.repo_id=r.id AND o.complete=1) AS lfsObjects,
    (SELECT count(*) FROM lfs_objects o WHERE o.repo_id=r.id AND o.complete=0) AS incompleteLfsObjects
    FROM repos r JOIN users u ON u.id=r.creator_id ORDER BY r.created_at DESC,r.name`).all();
  const result = [];
  for (let offset=0; offset<records.length; offset+=4) {
    result.push(...await Promise.all(records.slice(offset, offset+4).map(async repo => {
      let branches = {defaultBranch:null,branches:[]}, error;
      if (repo.status === 'ready') {
        try { branches = await branchOverview(repo); }
        catch { error = '无法读取仓库的 Git 数据，请检查挂载的仓库目录。'; }
      }
      return {id:repo.id,name:repo.name,description:repo.description,group:repo.group_name||'',status:repo.status,createdAt:repo.created_at,creator:repo.creator,
        defaultBranch:branches.defaultBranch,branchCount:branches.branches.length,
        cloneUrl:new URL('/' + namespace + '/' + repo.name + '.git',requestOrigin()).href,
        gitBytes:snapshot.gitSizes.get(repo.name) || 0,lfsBytes:snapshot.lfsSizes.get(repo.id) || 0,
        lfsObjects:repo.lfsObjects,incompleteLfsObjects:repo.incompleteLfsObjects,locks:repo.locks,...(error?{error}:{})};
    })));
  }
  return {repositories:result, scannedAt:snapshot.storage.scannedAt};
}

export async function adminApi(req,res,pathname,params,changed) {
  const actor = requireAuth(req,res,!['GET','HEAD'].includes(req.method),true);
  const refresh = params.get('refresh') === '1';
  if (pathname === '/api/admin/overview' && req.method === 'GET') return json(res, await overview(refresh));
  if (pathname === '/api/admin/repositories' && req.method === 'GET') return json(res, await repositories(refresh));
  if (pathname === '/api/admin/super-admins') {
    if (!actor.superAdmin) fail(403,'只有超级管理员可以维护此名单。');
    if (req.method === 'GET') return json(res,{superAdmins:superAdminList(),members:roleMemberList()});
    if (['PUT','DELETE'].includes(req.method)) {
      const {userId} = await values(req,['userId']);
      db.exec('BEGIN IMMEDIATE');
      try {
        setSuperAdmin(requireAuth(req,res,true,true),userId,req.method === 'PUT');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return json(res,{ok:true});
    }
  }
  if (pathname === '/api/admin/users') {
    if (req.method === 'GET') return json(res,{users:userList(),manualSuperAdmins:hasSuperAdminPolicy()});
    if (req.method === 'POST') {
      if(authProvider === 'feishu') fail(403, '成员通过飞书登录加入工作区。');
      const value = await values(req, ['username','password','name','role']);
      if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 100)) fail(400, '显示名称最多可包含 100 个字符。');
      return json(res,{user:await createUser(value)},201);
    }
  }
  const userMatch = pathname.match(/^\/api\/admin\/users\/([1-9][0-9]*)(?:\/(password|credentials))?$/);
  if (userMatch) {
    const id = Number(userMatch[1]);
    userRecord(id);
    if (!userMatch[2] && req.method === 'PATCH') {
      const value = await values(req,['name','role','clubOffice','directoryContribution']);
      if (!Object.keys(value).length) fail(400, '请填写显示名称或选择角色。');
      if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 100)) fail(400, '显示名称最多可包含 100 个字符。');
      if (value.role !== undefined && !['admin','writer','reader'].includes(value.role)) fail(400, '无效的角色。');
      if (value.directoryContribution !== undefined && (value.role !== 'reader' || typeof value.directoryContribution !== 'boolean')) fail(400,'通讯录贡献设置仅适用于 reader 基础角色。');
      if (value.clubOffice !== undefined && !['','项管','社长','副社长'].includes(value.clubOffice)) fail(400,'无效的社团职务。');
      db.exec('BEGIN IMMEDIATE');
      try {
        requireAuth(req,res,true,true);
        const current = userRecord(id);
        if (hasSuperAdminPolicy() && value.role && value.role !== current.role && [current.role,value.role].includes('admin'))
          fail(403,'请在管理后台的「超级管理员」页面管理此权限。');
        if (current.role === 'admin' && value.role && value.role !== 'admin') {
          const admins = listAccountAccess().filter(a => a.user.role === 'admin' && (authProvider !== 'feishu' || a.feishuTeam));
          if (admins.length === 1 && admins[0].user.id === id) fail(409, '必须至少保留一名管理员。');
        }
        const readOnly = value.role === undefined ? null : Number(value.role === 'reader' && !value.directoryContribution);
        db.prepare(`UPDATE users SET display_name=COALESCE(?,display_name),role=COALESCE(?,role),
          feishu_read_only=COALESCE(?,feishu_read_only),club_office=COALESCE(?,club_office) WHERE id=?`)
          .run(value.name ?? null,value.role ?? null,readOnly,value.clubOffice ?? null,id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return json(res,{user:getUser(id)});
    }
    if (userMatch[2] === 'password' && req.method === 'POST') {
      if(authProvider === 'feishu') fail(403, '密码登录已关闭，请通过飞书身份管理该账号。');
      const value = await values(req,['password']);
      const encoded = await passwordHash(value.password);
      // The authorizing account may have changed while scrypt was running.
      requireAuth(req,res,true,true);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(encoded,id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return json(res,{ok:true,credentialsRevoked:true});
    }
    if (userMatch[2] === 'credentials' && req.method === 'DELETE') {
      revokeCredentials(id);
      return json(res,{ok:true});
    }
  }
  if (pathname === '/api/admin/locks' && req.method === 'GET') {
    return json(res,{locks:db.prepare(`SELECT l.id,l.repo_id AS repositoryId,r.name AS repositoryName,l.path,
      l.owner_id AS ownerId,u.username AS ownerName,l.locked_at AS lockedAt
      FROM locks l JOIN repos r ON r.id=l.repo_id JOIN users u ON u.id=l.owner_id
      ORDER BY l.locked_at,l.id`).all()});
  }
  const lockMatch = pathname.match(/^\/api\/admin\/locks\/([a-f0-9-]+)$/);
  if (lockMatch && req.method === 'DELETE') {
    const repo = db.prepare('SELECT r.* FROM repos r JOIN locks l ON l.repo_id=r.id WHERE l.id=?').get(lockMatch[1]);
    if (!repo) fail(404,'找不到指定的文件锁。');
    const user = requireAuth(req,res,true,true);
    releaseLock(repo,user,lockMatch[1],true);
    changed(repo.name);
    return json(res,{ok:true});
  }
  fail(404,'不支持此管理接口或请求方法。');
}
