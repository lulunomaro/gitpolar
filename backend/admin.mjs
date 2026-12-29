import { readFile, readdir, lstat, realpath, stat, statfs } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { db, getUser, listAccountAccess, hasSuperAdminPolicy } from './store.mjs';
import { afterCommit, runReadTx, runTx } from './core/tx.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';
import { roleMemberList, setSuperAdmin, superAdminList } from './team-permissions.mjs';
import { canAccessDutiesAdmin, getAdminDutiesPayload, mutateAdminDuties } from './org-duties.mjs';
import { dataRoot, bulkRoot, repoRoot, lfsRoot, procurementRoot, albumPreviewRoot, officePreviewRoot, firmwareCacheRoot, avatarRoot, workspaceFilesRoot, dbPath, root, namespace, origin, githubConfigured, callbackUrl, maxLfsBytes, maxPreviewBytes, authProvider } from './config.mjs';
import { authenticate, requireOrigin, requireAuth, body, json, fail, createUser, passwordHash } from './auth.mjs';
import { git, branchOverview } from './git.mjs';
import { releaseLock } from './lfs.mjs';
import { feishuLoginConfigured, feishuCallbackUrl, getLastFeishuAuthFailure } from './feishu.mjs';
import { feishuCliStatus } from './feishu-cli.mjs';
import { requestOrigin } from './request-origin.mjs';
import { createNotification, disconnectUserNotificationStreams, getUserDisplayName } from './notifications.mjs';
import { createAgencyAccount, listAgencyAccounts, resetAgencyPassword, updateAgencyAccount } from './agency.mjs';
import {
  createBitLearnerAccount,
  createBitLearnerAccountsBatch,
  getBitLearnerAccount,
  listAssignableBitTeams,
  listBitLearnerAccounts,
  resetBitLearnerPassword,
  updateBitLearnerAccount,
} from './bit-learner.mjs';
import {
  MCP_ENDPOINT_PATH, MCP_SCOPES, createProcurementMcpToken, deleteProcurementMcpToken,
  listEligibleMcpUsers, listProcurementMcpAudit, listProcurementMcpTokens, updateProcurementMcpToken,
} from './procurement-mcp.mjs';
import {
  USER_MCP_ENDPOINT_PATH, USER_MCP_SCOPES,
  adminCreateUserMcpToken, adminDeleteUserMcpToken, adminUpdateUserMcpToken,
  listAllUserMcpAuditAdmin, listAllUserMcpTokensAdmin, listEligibleUserMcpAccountsAdmin,
} from './user-mcp.mjs';
import {
  APP_SYNC_MCP_ENDPOINT_PATH, APP_SYNC_MCP_SCOPES,
  createAppSyncMcpToken, deleteAppSyncFeature, deleteAppSyncMcpToken,
  ensureRepoAppSyncLoaded, getAppSyncOverviewCounts, listAppSyncFeatures,
  listAppSyncMcpAudit, listAppSyncMcpTokens, listEligibleAppSyncMcpUsers,
  registerAppSyncFeature, updateAppSyncFeature, updateAppSyncMcpToken,
} from './app-sync.mjs';
import { procurementService } from './procurement.mjs';

const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
const versions = Promise.all([
  git(null, ['--version']).then(value => value.trim()).catch(() => null),
  git(null, ['lfs', 'version']).then(value => value.trim()).catch(() => null)
]);
let cachedStorage, scanning;
const within = (base, path) => path.startsWith(base + sep);
const add = (map, key, bytes) => map.set(key, (map.get(key) || 0) + bytes);
const emptyBreakdown = () => ({totalBytes:0, gitBytes:0, lfsBytes:0, previewBytes:0, databaseBytes:0, otherBytes:0});
function mergeBreakdown(target, source) {
  for (const key of ['totalBytes', 'gitBytes', 'lfsBytes', 'previewBytes', 'databaseBytes', 'otherBytes']) {
    target[key] += source[key];
  }
}

export function linuxMajorMinor(dev) {
  const value = BigInt(dev);
  const major = Number(((value >> 8n) & 0xfffn) | ((value >> 32n) & ~0xfffn));
  const minor = Number((value & 0xffn) | ((value >> 12n) & 0xffffff00n));
  return `${major}:${minor}`;
}

const unescapeMountField = value => value.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));

export async function inspectLinuxDevices(devs, {
  sysDevBlockRoot = '/sys/dev/block',
  mountInfoPath = '/proc/self/mountinfo',
  resolveSysBlock = majMin => realpath(join(sysDevBlockRoot, majMin)).catch(() => null),
  statPath = path => stat(path).catch(() => null)
} = {}) {
  const result = new Map();
  if (!devs.size) return result;
  let mountSourcesPromise;
  function loadMountSources() {
    mountSourcesPromise ??= readFile(mountInfoPath, 'utf8').catch(() => '').then(raw => {
      const map = new Map();
      for (const line of raw.split('\n')) {
        const sepIdx = line.indexOf(' - ');
        if (sepIdx < 0) continue;
        const left = line.slice(0, sepIdx).trim().split(/\s+/);
        const right = line.slice(sepIdx + 3).trim().split(/\s+/);
        if (left[2] && right[1] && !map.has(left[2])) map.set(left[2], unescapeMountField(right[1]));
      }
      return map;
    });
    return mountSourcesPromise;
  }
  async function diskMedium(dir, depth = 0) {
    if (depth > 4) return null;
    const slaves = await readdir(join(dir, 'slaves')).catch(() => []);
    if (slaves.length) {
      const childInfos = await Promise.all(slaves.map(async name => {
        const target = await realpath(join(dir, 'slaves', name)).catch(() => join(dir, 'slaves', name));
        return diskMedium(target, depth + 1);
      }));
      if (childInfos.some(info => !info?.medium)) return null;
      const kinds = new Set(childInfos.map(info => info.medium));
      if (kinds.size !== 1) return null;
      const model = await readFile(join(dir, 'device/model'), 'utf8').then(s => s.trim() || null, () => null)
        || childInfos.find(info => info.model)?.model || null;
      return {medium:[...kinds][0], model};
    }
    const rota = await readFile(join(dir, 'queue/rotational'), 'utf8').then(s => s.trim(), () => null);
    if (rota !== '0' && rota !== '1') return null;
    const model = await readFile(join(dir, 'device/model'), 'utf8').then(s => s.trim() || null, () => null);
    return {medium: rota === '0' ? 'ssd' : 'hdd', model};
  }
  async function readBlockDir(majMin) {
    const sysPath = await resolveSysBlock(majMin);
    if (!sysPath) return null;
    for (const dir of [sysPath, dirname(sysPath)]) {
      const info = await diskMedium(dir);
      if (info) return info;
    }
    return null;
  }
  async function resolveMajMin(majMin) {
    const direct = await readBlockDir(majMin);
    if (direct) return direct;
    const mountSources = await loadMountSources();
    const source = mountSources.get(majMin);
    if (source?.startsWith('/dev/')) {
      const devStat = await statPath(source);
      if (devStat?.isBlockDevice?.() && devStat.rdev) return readBlockDir(linuxMajorMinor(devStat.rdev));
    }
    return null;
  }
  await Promise.all([...devs].map(async dev => {
    const info = await resolveMajMin(linuxMajorMinor(dev));
    if (info) result.set(dev, info);
  }));
  return result;
}

async function directoryIdentity(path, info) {
  if (info?.dev && info?.ino) return `${info.dev}:${info.ino}`;
  return realpath(path).catch(() => path);
}

// Scan asynchronously and cache for 15 seconds: NAS volumes may contain many CAD objects.
// File lengths are apparent bytes, not filesystem allocation or deduplicated physical usage.
export async function scanStorage({
  rootsOverride,
  pathsOverride,
  inspectDevices = devs => process.platform === 'linux' ? inspectLinuxDevices(devs) : Promise.resolve(new Map()),
  statfsFn = statfs,
  lstatFn = lstat,
  statFn = stat,
  readdirFn = readdir
} = {}) {
  const storage = {
    totalBytes:0, gitBytes:0, lfsBytes:0, previewBytes:0, databaseBytes:0, otherBytes:0,
    ssdBytes:0, hddBytes:0, unknownMediumBytes:0,
    media:{ssd:emptyBreakdown(), hdd:emptyBreakdown()},
    disk:null, warnings:[]
  };
  const orderedRoots = rootsOverride || [...new Set([bulkRoot, dataRoot, workspaceFilesRoot].filter(Boolean))];
  const seenDirs = new Set(), scannedRootDevs = new Set();
  const gitSizes = new Map(), lfsSizes = new Map(), deviceTotals = new Map(), deviceSamples = new Map();
  for (const rootDir of orderedRoots) {
    let rootInfo;
    try { rootInfo = await lstatFn(rootDir); }
    catch (error) {
      if (error.code !== 'ENOENT' || rootDir === dataRoot) storage.warnings.push(rootDir + ': ' + error.code);
      continue;
    }
    if (rootInfo.isSymbolicLink()) { storage.warnings.push('已跳过符号链接： ' + rootDir); continue; }
    if (!rootInfo.isDirectory()) continue;
    scannedRootDevs.add(rootInfo.dev);
    if (!deviceSamples.has(rootInfo.dev)) deviceSamples.set(rootInfo.dev, rootDir);
    const rootKey = await directoryIdentity(rootDir, rootInfo);
    if (seenDirs.has(rootKey)) continue;
    seenDirs.add(rootKey);
    const directories = [rootDir];
    while (directories.length) {
      const batch = directories.splice(0, 8);
      await Promise.all(batch.map(async directory => {
        let entries;
        try { entries = await readdirFn(directory, {withFileTypes:true}); }
        catch (error) { storage.warnings.push(directory + ': ' + error.code); return; }
        for (let offset = 0; offset < entries.length; offset += 64) {
          await Promise.all(entries.slice(offset, offset + 64).map(async entry => {
            const path = join(directory, entry.name);
            let info;
            try { info = await lstatFn(path); }
            catch (error) { if(error.code !== 'ENOENT') storage.warnings.push(path + ': ' + error.code); return; }
            if (info.isSymbolicLink()) { storage.warnings.push('已跳过符号链接： ' + path); return; }
            if (info.isDirectory()) {
              const key = await directoryIdentity(path, info);
              if (!seenDirs.has(key)) { seenDirs.add(key); directories.push(path); }
              return;
            }
            if (!info.isFile()) return;
            const bytes = info.size;
            let category = 'otherBytes';
            storage.totalBytes += bytes;
            if (within(repoRoot, path)) {
              category = 'gitBytes';
              storage.gitBytes += bytes;
              const parts = relative(repoRoot, path).split(sep);
              if (parts[0] === namespace && parts[1]?.endsWith('.git')) add(gitSizes, parts[1].slice(0, -4), bytes);
            } else if (within(lfsRoot, path)) {
              category = 'lfsBytes';
              storage.lfsBytes += bytes;
              add(lfsSizes, relative(lfsRoot, path).split(sep)[0], bytes);
            } else if (within(albumPreviewRoot, path) || within(officePreviewRoot, path)) {
              category = 'previewBytes';
              storage.previewBytes += bytes;
            } else if ([dbPath, dbPath + '-wal', dbPath + '-shm'].includes(path)) {
              category = 'databaseBytes';
              storage.databaseBytes += bytes;
            } else storage.otherBytes += bytes;

            let devTotal = deviceTotals.get(info.dev);
            if (!devTotal) {
              deviceTotals.set(info.dev, devTotal = emptyBreakdown());
              if (!deviceSamples.has(info.dev)) deviceSamples.set(info.dev, directory);
            }
            devTotal.totalBytes += bytes;
            devTotal[category] += bytes;
          }));
        }
      }));
    }
  }
  const byDevice = new Map();
  const backupDirectory = process.env.GITPOLAR_BACKUP_DIR || (process.platform === 'linux' ? '/mnt/hdd2/gitpolar/backups' : null);
  const paths = pathsOverride || [
    ['随机库与鉴权', dataRoot], ['顺序大文件存储', bulkRoot !== dataRoot ? bulkRoot : null],
    ['Git 仓库', repoRoot], ['LFS 原件', lfsRoot],
    ['采购附件与入库照片', procurementRoot], ['相册预览', albumPreviewRoot],
    ['文档预览', officePreviewRoot], ['固件镜像', firmwareCacheRoot], ['用户头像', avatarRoot],
    ['个人文件', process.env.WORKSPACE_FILES_DIR], ['备份', backupDirectory]
  ];
  async function ensureVolume(dev, samplePath) {
    let volume = byDevice.get(dev);
    if (!volume) {
      let totalBytes = null, availableBytes = null;
      try {
        const disk = await statfsFn(samplePath);
        totalBytes = disk.bsize * disk.blocks;
        availableBytes = disk.bsize * disk.bavail;
      } catch (error) {
        storage.warnings.push('无法读取卷容量：' + samplePath + ' (' + error.code + ')');
      }
      volume = {labels:[], paths:[], totalBytes, availableBytes};
      byDevice.set(dev, volume);
    }
    return volume;
  }
  for (const [label, path] of paths) {
    if (!path) continue;
    let pathStat;
    try { pathStat = await statFn(path); }
    catch (error) {
      if (error.code !== 'ENOENT' || path === dataRoot) storage.warnings.push('无法读取卷容量：' + path + ' (' + error.code + ')');
      continue;
    }
    const volume = await ensureVolume(pathStat.dev, path);
    volume.labels.push(label);
    volume.paths.push(path);
    if (path === dataRoot && volume.totalBytes !== null) {
      storage.disk = {totalBytes:volume.totalBytes, availableBytes:volume.availableBytes};
    }
  }
  for (const dev of deviceTotals.keys()) {
    if (!byDevice.has(dev)) {
      const samplePath = deviceSamples.get(dev) || dataRoot;
      const volume = await ensureVolume(dev, samplePath);
      volume.labels.push('子挂载卷');
      volume.paths.push(samplePath);
    }
  }
  const allDevs = new Set([...deviceTotals.keys(), ...byDevice.keys()]);
  const detectedDevices = await inspectDevices(allDevs);
  for (const [dev, breakdown] of deviceTotals) {
    const medium = detectedDevices.get(dev)?.medium || null;
    if (medium === 'ssd') mergeBreakdown(storage.media.ssd, breakdown);
    else if (medium === 'hdd') mergeBreakdown(storage.media.hdd, breakdown);
    else storage.unknownMediumBytes += breakdown.totalBytes;
  }
  storage.ssdBytes = storage.media.ssd.totalBytes;
  storage.hddBytes = storage.media.hdd.totalBytes;
  for (const [dev, volume] of byDevice) {
    const hw = detectedDevices.get(dev);
    volume.medium = hw?.medium || null;
    volume.model = hw?.model || null;
    volume.siteBytes = deviceTotals.has(dev) ? deviceTotals.get(dev).totalBytes : scannedRootDevs.has(dev) ? 0 : null;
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
  return runReadTx(() => {
    const accounts = new Map(listAccountAccess().map(account => [account.user.id,account]));
    return db.prepare(`SELECT u.id,u.username,u.display_name AS name,u.role,u.created_at AS createdAt,
      u.club_office AS clubOffice,
      (SELECT GROUP_CONCAT(t.name || '组长','、') FROM org_team_leaders l JOIN pc_teams t ON t.id=l.team_id
        WHERE l.user_id=u.id) AS teamLeadership,
      EXISTS(SELECT 1 FROM org_buyers WHERE user_id=u.id) AS procurementChief,
      EXISTS(SELECT 1 FROM org_cnc_managers WHERE user_id=u.id) AS cncManager,
      EXISTS(SELECT 1 FROM org_project_managers WHERE user_id=u.id) AS projectManagerDuty,
      EXISTS(SELECT 1 FROM pc_cainiao_managers WHERE user_id=u.id) AS cainiaoManager,
      u.github_id IS NOT NULL AS githubConnected,u.password_hash IS NOT NULL AS localLogin,
      (SELECT count(*) FROM tokens t WHERE t.user_id=u.id) AS tokens,
      (SELECT count(*) FROM sessions s WHERE s.user_id=u.id AND s.expires>?) AS activeSessions
      FROM users u ORDER BY u.id`).all(Date.now()).map(row => {
      const {user, access, directoryPending, directoryRemoved, explicitReadOnly, feishuBound, feishuVerified} = accounts.get(row.id);
      return {...row, ...user, access, directoryPending, directoryRemoved, explicitReadOnly, feishuVerified,
        githubConnected:Boolean(row.githubConnected), localLogin:Boolean(row.localLogin), feishuConnected:feishuBound};
    });
  });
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
  runTx(() => {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
    db.prepare('DELETE FROM user_mcp_tokens WHERE user_id=?').run(id);
    afterCommit(() => disconnectUserNotificationStreams(id));
  });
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
  if (refresh) ensureRepoAppSyncLoaded(true);
  const appSyncSummary = getAppSyncOverviewCounts();
  const [{storage}, [gitVersion, gitLfsVersion],cliStatus] = await Promise.all([storageSnapshot(refresh), versions,feishuCliStatus()]);
  const counts = {
    ...userCounts(),
    repositories:count('SELECT count(*) AS n FROM repos'),
    readyRepositories:count("SELECT count(*) AS n FROM repos WHERE status='ready'"),
    errorRepositories:count("SELECT count(*) AS n FROM repos WHERE status='error'"),
    locks:count('SELECT count(*) AS n FROM locks'),
    tokens:count('SELECT count(*) AS n FROM tokens'),
    activeSessions:count('SELECT count(*) AS n FROM sessions WHERE expires>?', Date.now()),
    unsyncedAppFeatures: appSyncSummary.unsyncedCount,
    pendingAppFeatures: appSyncSummary.pendingCount,
    inProgressAppFeatures: appSyncSummary.inProgressCount,
    syncedAppFeatures: appSyncSummary.syncedCount,
  };
  const lastFeishuFailure = getLastFeishuAuthFailure();
  const feishuOauthDetail = !feishuLoginConfigured
    ? (cliStatus.configured ? '飞书 CLI 扫码登录已就绪。' : '请在 NAS 上配置飞书网页登录凭据。')
    : lastFeishuFailure
      ? `最近一次飞书网页登录失败（${lastFeishuFailure.stage}${lastFeishuFailure.code ? ` / ${lastFeishuFailure.code}` : ''}${lastFeishuFailure.status ? ` / HTTP ${lastFeishuFailure.status}` : ''}）：${lastFeishuFailure.detail || lastFeishuFailure.error || '请查看服务端日志'}。`
      : '已配置飞书网页登录。';
  const diagnostics = [
    {id:'git', status:gitVersion ? 'ok' : 'warning', title:'Git Smart HTTP', detail:gitVersion || 'Git 不可用。'},
    {id:'lfs', status:gitLfsVersion ? 'ok' : 'warning', title:'Git LFS', detail:gitLfsVersion || '请在 NAS 容器中安装 Git LFS。'},
    {id:'oauth', status:(cliStatus.configured || feishuLoginConfigured) && !lastFeishuFailure ? 'ok' : 'warning', title:'飞书登录', detail:feishuOauthDetail},
    {id:'repositories', status:counts.errorRepositories ? 'warning' : 'ok', title:'仓库创建', detail:counts.errorRepositories ? counts.errorRepositories + ' 条仓库创建记录需要检查。' : '没有创建失败的仓库记录。'},
    {id:'storage', status:storage.warnings.length ? 'warning' : 'ok', title:'存储扫描', detail:storage.warnings.length ? '存储用量统计不完整，详情见存储警告。' : '已统计 Git、LFS 和 SQLite 的存储用量。'},
    {id:'app-sync', status:appSyncSummary.unsyncedCount > 0 ? 'warning' : 'ok', title:'App 待同步功能', detail:appSyncSummary.unsyncedCount > 0 ? `当前有 ${appSyncSummary.unsyncedCount} 项网页端功能尚未同步至 App${appSyncSummary.currentAndroidVersion ? '（当前线上 APK：v' + appSyncSummary.currentAndroidVersion + '）' : ''}。` : '所有网页端功能均已同步至 App。'},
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

function requireDutiesActor(req, checkOrigin = true) {
  const auth = authenticate(req);
  if (!auth?.user) fail(401, '请登录或使用 gitpolar 访问令牌。');
  if (auth.user.bitLearner) fail(403, '北理学习队员账号无权访问管理后台。');
  if (checkOrigin && !['GET', 'HEAD'].includes(req.method) && !auth.token) requireOrigin(req);
  if (!canAccessDutiesAdmin(auth.user)) fail(403, '需要管理员或组长权限。');
  return auth.user;
}

async function handleDutiesAdmin(req, res) {
  const actor = requireDutiesActor(req, true);
  if (req.method === 'GET') return json(res, getAdminDutiesPayload(actor));
  if (req.method === 'POST') {
    const payload = await body(req);
    const fresh = requireDutiesActor(req, false);
    mutateAdminDuties(fresh, payload);
    return json(res, getAdminDutiesPayload(fresh));
  }
  fail(405, '不支持此请求方法。');
}

async function handleLearnerAdmin(req, res, pathname, actor) {
  const match = pathname.match(/^\/api\/admin\/bit-learners(?:\/(batch)|\/([1-9][0-9]*)(?:\/(password))?)?$/);
  if (!match) fail(404, '不支持此管理接口或请求方法。');
  if (!actor.superAdmin) fail(403, '只有完整超级管理员可以管理北理学习队员账号。');
  const [, isBatch, rawId, isPassword] = match;
  if (!isBatch && !rawId) {
    if (req.method === 'GET') return json(res, { accounts: listBitLearnerAccounts(), teams: listAssignableBitTeams() });
    if (req.method === 'POST') {
      const value = await values(req, ['username', 'name', 'studentNo', 'note', 'teamIds', 'password']);
      return json(res, { account: await createBitLearnerAccount({ ...value, createdBy: actor.id }) }, 201);
    }
  } else if (isBatch && req.method === 'POST') {
    const value = await values(req, ['entries']);
    return json(res, await createBitLearnerAccountsBatch(value.entries, { createdBy: actor.id }), 201);
  } else if (rawId && isPassword && req.method === 'POST') {
    const value = await values(req, ['password']);
    return json(res, await resetBitLearnerPassword(Number(rawId), value.password));
  } else if (rawId && !isPassword && req.method === 'PATCH') {
    const value = await values(req, ['name', 'studentNo', 'note', 'teamIds', 'enabled']);
    return json(res, { account: await updateBitLearnerAccount(Number(rawId), value) });
  }
  fail(405, '不支持此请求方法。');
}

async function handleAgencyAdmin(req, res, pathname, actor) {
  const match = pathname.match(/^\/api\/admin\/agency-accounts(?:\/([1-9][0-9]*)(?:\/(password))?)?$/);
  if (!match) fail(404, '不支持此管理接口或请求方法。');
  if (!actor.superAdmin) fail(403, '只有完整超级管理员可以管理公司代理账号。');
  const [, rawId, isPassword] = match;
  if (!rawId) {
    if (req.method === 'GET') return json(res, { accounts: listAgencyAccounts() });
    if (req.method === 'POST') {
      const value = await values(req, ['username', 'name', 'company', 'password']);
      return json(res, { account: await createAgencyAccount({ ...value, createdBy: actor.id }) }, 201);
    }
  } else if (isPassword && req.method === 'POST') {
    const value = await values(req, ['password']);
    return json(res, await resetAgencyPassword(Number(rawId), value.password));
  } else if (!isPassword && req.method === 'PATCH') {
    const value = await values(req, ['name', 'company', 'enabled']);
    return json(res, { account: await updateAgencyAccount(Number(rawId), value) });
  }
  fail(404, '不支持此管理接口或请求方法。');
}

const workspaceMcpPayload = (baseOrigin = requestOrigin()) => ({
  endpointPath: USER_MCP_ENDPOINT_PATH,
  endpointUrl: new URL(USER_MCP_ENDPOINT_PATH, baseOrigin).href,
  scopes: USER_MCP_SCOPES,
  users: listEligibleUserMcpAccountsAdmin(),
  tokens: listAllUserMcpTokensAdmin(),
  recentAudit: listAllUserMcpAuditAdmin(50),
});

const procurementMcpPayload = (auditLimit = 50, baseOrigin = requestOrigin()) => ({
  endpointPath: MCP_ENDPOINT_PATH,
  endpointUrl: new URL(MCP_ENDPOINT_PATH, baseOrigin).href,
  scopes: MCP_SCOPES,
  teams: procurementService.teams(),
  users: listEligibleMcpUsers(),
  tokens: listProcurementMcpTokens(),
  recentAudit: listProcurementMcpAudit(auditLimit),
});

async function handleMcpTokensAdmin(req, res, pathname, actor) {
  if (pathname === '/api/admin/mcp-tokens') {
    if (req.method !== 'GET') fail(404, '不支持此管理接口或请求方法。');
    if (!actor.superAdmin) fail(403, '只有完整超级管理员可以管理全站 MCP 令牌。');
    const baseOrigin = requestOrigin();
    return json(res, {
      workspaceMcp: workspaceMcpPayload(baseOrigin),
      procurementMcp: procurementMcpPayload(30, baseOrigin),
    });
  }
  const userMcpMatch = pathname.match(/^\/api\/admin\/user-mcp-tokens(?:\/([a-f0-9]{12,64}))?$/);
  if (userMcpMatch) {
    if (!actor.superAdmin) fail(403, '只有完整超级管理员可以管理全站全功能 MCP 令牌。');
    const id = userMcpMatch[1];
    if (!id) {
      if (req.method === 'GET') return json(res, workspaceMcpPayload());
      if (req.method === 'POST') {
        const value = await values(req, ['userId', 'name', 'scopes', 'expiresAt', 'expiresInDays']);
        const created = adminCreateUserMcpToken(value);
        return json(res, { ...created, mcpUrl: new URL(USER_MCP_ENDPOINT_PATH, requestOrigin()).href }, 201);
      }
      fail(405, '不支持此请求方法。');
    }
    if (req.method === 'PATCH') {
      const value = await values(req, ['name', 'scopes', 'enabled', 'expiresAt', 'expiresInDays', 'regenerateToken']);
      const tokenRecord = adminUpdateUserMcpToken(id, value);
      return json(res, {
        tokenRecord,
        ...(value.regenerateToken
          ? { plaintextToken: tokenRecord.plaintextToken, mcpUrl: new URL(USER_MCP_ENDPOINT_PATH, requestOrigin()).href }
          : {}),
      });
    }
    if (req.method === 'DELETE') return json(res, adminDeleteUserMcpToken(id));
    fail(405, '不支持此请求方法。');
  }
  const procMcpMatch = pathname.match(/^\/api\/admin\/procurement-mcp-tokens(?:\/([a-f0-9]{12,64}))?$/);
  if (procMcpMatch) {
    if (!actor.superAdmin) fail(403, '只有完整超级管理员可以管理采购 MCP 令牌。');
    const id = procMcpMatch[1];
    if (!id) {
      if (req.method === 'GET') return json(res, procurementMcpPayload(50));
      if (req.method === 'POST') {
        const value = await values(req, ['userId', 'name', 'scopes', 'teamIds', 'expiresAt', 'expiresInDays']);
        const created = createProcurementMcpToken({ ...value, createdBy: actor.id });
        return json(res, { ...created, mcpUrl: new URL(MCP_ENDPOINT_PATH, requestOrigin()).href }, 201);
      }
      fail(405, '不支持此请求方法。');
    }
    if (req.method === 'PATCH') {
      const value = await values(req, ['name', 'scopes', 'teamIds', 'enabled', 'expiresAt', 'expiresInDays', 'regenerateToken']);
      const tokenRecord = updateProcurementMcpToken(id, value);
      return json(res, {
        tokenRecord,
        ...(value.regenerateToken
          ? { plaintextToken: tokenRecord.plaintextToken, mcpUrl: new URL(MCP_ENDPOINT_PATH, requestOrigin()).href }
          : {}),
      });
    }
    if (req.method === 'DELETE') return json(res, deleteProcurementMcpToken(id));
    fail(405, '不支持此请求方法。');
  }
  fail(404, '不支持此管理接口或请求方法。');
}

async function handleAppSyncAdmin(req, res, pathname, actor, refresh) {
  if (pathname === '/api/admin/app-sync') {
    if (req.method !== 'GET') fail(405, '不支持此请求方法。');
    if (refresh) ensureRepoAppSyncLoaded(true);
    return json(res, {
      summary: getAppSyncOverviewCounts(),
      features: listAppSyncFeatures({ includeSynced: true }),
      mcp: {
        endpointPath: APP_SYNC_MCP_ENDPOINT_PATH,
        endpointUrl: new URL(APP_SYNC_MCP_ENDPOINT_PATH, requestOrigin()).href,
        scopes: APP_SYNC_MCP_SCOPES,
        users: listEligibleAppSyncMcpUsers(),
        tokens: listAppSyncMcpTokens(),
        recentAudit: listAppSyncMcpAudit(40),
      },
    });
  }
  if (pathname === '/api/admin/app-sync/features') {
    if (req.method !== 'POST') fail(405, '不支持此请求方法。');
    const value = await values(req, [
      'id', 'module', 'moduleLabel', 'title', 'status', 'priority', 'summary',
      'webVersionNote', 'targetAppVersion', 'apiContract', 'webFiles', 'appSyncChecklist', 'upsert',
    ]);
    return json(res, { feature: registerAppSyncFeature(value, { actorName: getUserDisplayName(actor), source: 'admin' }) }, 201);
  }
  const featureMatch = pathname.match(/^\/api\/admin\/app-sync\/features\/([a-z0-9][a-z0-9._-]{1,79})$/i);
  if (featureMatch) {
    if (req.method === 'PATCH') {
      const value = await values(req, [
        'module', 'moduleLabel', 'title', 'status', 'priority', 'summary', 'webVersionNote',
        'targetAppVersion', 'syncedAppVersion', 'apiContract', 'webFiles', 'appSyncChecklist',
        'claimedBy', 'syncedBy', 'syncNote',
      ]);
      return json(res, { feature: updateAppSyncFeature(featureMatch[1], value, { actorName: getUserDisplayName(actor) }) });
    }
    if (req.method === 'DELETE') return json(res, deleteAppSyncFeature(featureMatch[1]));
    fail(405, '不支持此请求方法。');
  }
  if (pathname === '/api/admin/app-sync/tokens') {
    if (req.method !== 'POST') fail(405, '不支持此请求方法。');
    const value = await values(req, ['userId', 'name', 'scopes', 'expiresAt', 'expiresInDays']);
    const created = createAppSyncMcpToken({ ...value, createdBy: actor.id });
    return json(res, { ...created, mcpUrl: new URL(APP_SYNC_MCP_ENDPOINT_PATH, requestOrigin()).href }, 201);
  }
  const tokenMatch = pathname.match(/^\/api\/admin\/app-sync\/tokens\/([a-f0-9]{12,64})$/);
  if (tokenMatch) {
    if (req.method === 'PATCH') {
      const value = await values(req, ['name', 'scopes', 'enabled', 'expiresAt', 'expiresInDays', 'regenerateToken']);
      const tokenRecord = updateAppSyncMcpToken(tokenMatch[1], value);
      return json(res, {
        tokenRecord,
        ...(value.regenerateToken
          ? { plaintextToken: tokenRecord.plaintextToken, mcpUrl: new URL(APP_SYNC_MCP_ENDPOINT_PATH, requestOrigin()).href }
          : {}),
      });
    }
    if (req.method === 'DELETE') return json(res, deleteAppSyncMcpToken(tokenMatch[1]));
    fail(405, '不支持此请求方法。');
  }
  fail(404, '不支持此管理接口或请求方法。');
}

async function handleUserAdmin(req, res, pathname, actor) {
  if (pathname === '/api/admin/super-admins') {
    if (!actor.superAdmin) fail(403, '只有超级管理员可以维护此名单。');
    if (req.method === 'GET') return json(res, { superAdmins: superAdminList(), members: roleMemberList() });
    if (['PUT', 'DELETE'].includes(req.method)) {
      const { userId } = await values(req, ['userId']);
      runTx(() => setSuperAdmin(requireAuth(req, res, true, true), userId, req.method === 'PUT'));
      return json(res, { ok: true });
    }
    fail(404, '不支持此管理接口或请求方法。');
  }
  if (pathname === '/api/admin/users') {
    if (req.method === 'GET') return json(res, { users: userList(), manualSuperAdmins: hasSuperAdminPolicy() });
    if (req.method === 'POST') {
      if (authProvider === 'feishu') fail(403, '成员通过飞书登录加入工作区。');
      const value = await values(req, ['username', 'password', 'name', 'role']);
      if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 100)) fail(400, '显示名称最多可包含 100 个字符。');
      return json(res, { user: await createUser(value) }, 201);
    }
    fail(404, '不支持此管理接口或请求方法。');
  }
  const userMatch = pathname.match(/^\/api\/admin\/users\/([1-9][0-9]*)(?:\/(password|credentials))?$/);
  if (!userMatch) fail(404, '不支持此管理接口或请求方法。');
  const id = Number(userMatch[1]);
  const action = userMatch[2];
  userRecord(id);
  if (getBitLearnerAccount(id) && action !== 'credentials') {
    fail(403, '请在「北理学习队员」页面管理该账号的角色、分组与密码。');
  }
  if (!action && req.method === 'PATCH') {
    const value = await values(req, ['name', 'role', 'clubOffice', 'directoryContribution']);
    if (!Object.keys(value).length) fail(400, '请填写显示名称或选择角色。');
    if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 100)) fail(400, '显示名称最多可包含 100 个字符。');
    if (value.role !== undefined && !['admin', 'writer', 'reader'].includes(value.role)) fail(400, '无效的角色。');
    if (value.directoryContribution !== undefined && (value.role !== 'reader' || typeof value.directoryContribution !== 'boolean')) {
      fail(400, '通讯录贡献设置仅适用于 reader 基础角色。');
    }
    if (value.clubOffice !== undefined && !['', '项管', '社长', '副社长'].includes(value.clubOffice)) fail(400, '无效的社团职务。');
    runTx(() => {
      requireAuth(req, res, true, true);
      const current = userRecord(id);
      if (hasSuperAdminPolicy() && value.role && value.role !== current.role && [current.role, value.role].includes('admin')) {
        fail(403, '请在管理后台的「超级管理员」页面管理此权限。');
      }
      if (current.role === 'admin' && value.role && value.role !== 'admin') {
        const admins = listAccountAccess().filter(a => a.user.role === 'admin' && (authProvider !== 'feishu' || a.feishuTeam));
        if (admins.length === 1 && admins[0].user.id === id) fail(409, '必须至少保留一名管理员。');
      }
      const readOnly = value.role === undefined ? null : Number(value.role === 'reader' && !value.directoryContribution);
      const beforeClubOffice = db.prepare('SELECT club_office FROM users WHERE id=?').get(id)?.club_office || '';
      db.prepare(`UPDATE users SET display_name=COALESCE(?,display_name),role=COALESCE(?,role),
        feishu_read_only=COALESCE(?,feishu_read_only),club_office=COALESCE(?,club_office) WHERE id=?`)
        .run(value.name ?? null, value.role ?? null, readOnly, value.clubOffice ?? null, id);
      const dutyParts = [];
      const roleLabels = { admin: '管理员', writer: '读写成员', reader: '只读成员' };
      if (value.role !== undefined && value.role !== current.role) dutyParts.push(`站点角色调整为「${roleLabels[value.role] || value.role}」`);
      if (value.clubOffice !== undefined && value.clubOffice !== beforeClubOffice) {
        dutyParts.push(value.clubOffice ? `社团职务指派为「${value.clubOffice}」` : `社团职务「${beforeClubOffice}」已解除`);
      }
      if (dutyParts.length) {
        createNotification({
          recipients: [id], category: 'duty', eventType: 'duty_account_updated',
          title: '你的职务或账号权限已更新',
          body: `${getUserDisplayName(actor)} 将你的${dutyParts.join('，')}`,
          linkUrl: '/#/profile', actor,
        });
      }
    });
    return json(res, { user: getUser(id) });
  }
  if (action === 'password' && req.method === 'POST') {
    if (authProvider === 'feishu') fail(403, '密码登录已关闭，请通过飞书身份管理该账号。');
    const value = await values(req, ['password']);
    const encoded = await passwordHash(value.password);
    // The authorizing account may have changed while scrypt was running.
    requireAuth(req, res, true, true);
    runTx(() => {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(encoded, id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM tokens WHERE user_id=?').run(id);
      db.prepare('DELETE FROM user_mcp_tokens WHERE user_id=?').run(id);
      afterCommit(() => disconnectUserNotificationStreams(id));
    });
    return json(res, { ok: true, credentialsRevoked: true });
  }
  if (action === 'credentials' && req.method === 'DELETE') {
    revokeCredentials(id);
    return json(res, { ok: true });
  }
  fail(404, '不支持此管理接口或请求方法。');
}

function handleLockAdmin(req, res, pathname, changed) {
  if (pathname === '/api/admin/locks' && req.method === 'GET') {
    return json(res, {
      locks: db.prepare(`SELECT l.id,l.repo_id AS repositoryId,r.name AS repositoryName,l.path,
        l.owner_id AS ownerId,u.username AS ownerName,l.locked_at AS lockedAt
        FROM locks l JOIN repos r ON r.id=l.repo_id JOIN users u ON u.id=l.owner_id
        ORDER BY l.locked_at,l.id`).all(),
    });
  }
  const lockMatch = pathname.match(/^\/api\/admin\/locks\/([a-f0-9-]+)$/);
  if (lockMatch && req.method === 'DELETE') {
    const repo = db.prepare('SELECT r.* FROM repos r JOIN locks l ON l.repo_id=r.id WHERE l.id=?').get(lockMatch[1]);
    if (!repo) fail(404, '找不到指定的文件锁。');
    const user = requireAuth(req, res, true, true);
    const lock = releaseLock(repo, user, lockMatch[1], true);
    if (lock?.owner_id && lock.owner_id !== user.id) {
      createNotification({
        recipients: [lock.owner_id], category: 'repo', eventType: 'repo_lock_released',
        title: `你在仓库「${repo.name}」的文件锁已被管理员解除`,
        body: `${getUserDisplayName(user)} 强制解除了 ${lock.path} 的文件锁`,
        linkUrl: `/#/repos/${encodeURIComponent(repo.name)}`, actor: user,
      });
    }
    changed?.(repo.name);
    return json(res, { ok: true });
  }
  fail(404, '不支持此管理接口或请求方法。');
}

export async function adminApi(req, res, pathname, params, changed) {
  if (pathname === '/api/admin/duties') return handleDutiesAdmin(req, res);
  const actor = requireAuth(req, res, !['GET', 'HEAD'].includes(req.method), true);
  if (!isFullSiteAdmin(actor)) fail(403, '需要管理员权限。');
  const refresh = params.get('refresh') === '1';
  const hasPrefix = prefix => pathname === prefix || pathname.startsWith(prefix + '/');

  if (hasPrefix('/api/admin/bit-learners')) return handleLearnerAdmin(req, res, pathname, actor);
  if (hasPrefix('/api/admin/agency-accounts')) return handleAgencyAdmin(req, res, pathname, actor);
  if (pathname === '/api/admin/mcp-tokens' || hasPrefix('/api/admin/user-mcp-tokens') || hasPrefix('/api/admin/procurement-mcp-tokens')) {
    return handleMcpTokensAdmin(req, res, pathname, actor);
  }
  if (hasPrefix('/api/admin/app-sync')) return handleAppSyncAdmin(req, res, pathname, actor, refresh);
  if (pathname === '/api/admin/overview' && req.method === 'GET') return json(res, await overview(refresh));
  if (pathname === '/api/admin/repositories' && req.method === 'GET') return json(res, await repositories(refresh));
  if (pathname === '/api/admin/super-admins' || hasPrefix('/api/admin/users')) return handleUserAdmin(req, res, pathname, actor);
  if (hasPrefix('/api/admin/locks')) return handleLockAdmin(req, res, pathname, changed);
  fail(404, '不支持此管理接口或请求方法。');
}
