import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createRouter } from './core/router.mjs';
import { officeApi } from './office.mjs';
import { repoCollab } from './collaboration.mjs';
import { nextNumber, deliver, requireManager, transaction } from './collab-store.mjs';
import { createNotification, getUserDisplayName, notifyRepoChange, recordRepoParticipant } from './notifications.mjs';
import { autoRun } from './ci.mjs';
import { db, repository, now } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail, contentDisposition } from './auth.mjs';
import {
  createRepository,
  describe,
  browse as gitBrowse,
  fileContent,
  resolveRef,
  commitFiles,
  streamGit,
  fileIndex,
  fileMeta,
  history as gitHistory,
  tree as gitTree,
  branchOverview,
  createBranch as createGitBranch,
  deleteBranch as deleteGitBranch,
  canContribute,
  requireRepositoryWrite,
} from './git.mjs';
import {
  availableRepoGroups,
  selectableRepoGroups,
  userGroups,
  hasDirectoryGroups,
  resolveUpdateRepoGroup,
} from './repo-groups.mjs';
import { uploadRepositoryFiles } from './repository-uploads.mjs';
import { objectPath, lockList, createLock as createLfsLock, releaseLock } from './lfs.mjs';
import { downloadArchive } from './archive.mjs';
import { cadProject } from './snapshot.mjs';
import { previewInfo } from './preview.mjs';
import { compareVersions, dependencyHistory } from './compare.mjs';
import { commitGraph, graphCommit } from './graph.mjs';
import { repositoryContext } from './repository-context.mjs';
import {
  albumList,
  albumView as loadAlbumView,
  albumMedia,
  savePhotoSelection,
  changeAlbumStar as mutateAlbumStar,
  visibleAlbumStars,
} from './album.mjs';
import { exportSerpentActivity } from './album-export.mjs';
import { albumPullApi } from './album-pulls.mjs';
import { albumAiApi } from './album-ai.mjs';
import { albumRefError } from './album-policy.mjs';

const RAW_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const ALL_HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALBUM_STAR_TARGET_RE = /^album\/stars\/(activity|photo)\/([a-f0-9]{24})$/;
const LOCK_ID_RE = /^[a-f0-9-]+$/;
const UNLOCK_ACTION_RE = /^locks\/[a-f0-9-]+\/unlock$/;
const noopChanged = () => {};

function resolveChanged(changedOrOpts) {
  if (typeof changedOrOpts === 'function') return changedOrOpts;
  if (changedOrOpts && typeof changedOrOpts === 'object' && typeof changedOrOpts.changed === 'function') {
    return changedOrOpts.changed;
  }
  return noopChanged;
}

function account(req, mutate = false) {
  const auth = authenticate(req);
  if (!auth) fail(401, '请登录或使用 gitpolar 访问令牌。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function assertTeamRepoUser(user) {
  if (!user || typeof user !== 'object' || !Number.isSafeInteger(Number(user.id)) || Number(user.id) < 1) {
    fail(401, '请登录或使用 gitpolar 访问令牌。');
  }
  if (user.personalOnly || user.agency) {
    fail(403, '仅团队成员账号可访问该资源。');
  }
  return user;
}

function authorizeRepoRequest(user, repoName, method, action = '', expectedRepositoryId = undefined) {
  assertTeamRepoUser(user);
  const repo = typeof repoName === 'string' && repoName ? repository(repoName) : null;
  if (!repo) fail(404, '找不到该仓库。');

  const upperMethod = String(method || 'GET').toUpperCase();
  const proposalRoute = action === 'album/pulls' || action.startsWith('album/pulls/');
  const starTarget = ALBUM_STAR_TARGET_RE.exec(action);
  const write = !['GET', 'HEAD'].includes(upperMethod);

  if (write && !starTarget && action !== 'preferences') {
    const openIssueAction = action === 'issues' || /^issues\/\d+$/.test(action);
    if (proposalRoute || (upperMethod === 'POST' && ['forks', 'pulls'].includes(action))) {
      if (!canContribute(user)) fail(403, '此账号没有投稿权限。');
    } else if (
      action.startsWith('office/') ||
      ['uploads', 'file', 'branches', 'locks'].includes(action) ||
      UNLOCK_ACTION_RE.test(action)
    ) {
      requireRepositoryWrite(repo, user);
    } else if (!openIssueAction && user.role === 'reader') {
      fail(403, '此账号只有读取权限。');
    }
  }

  if (expectedRepositoryId !== undefined && expectedRepositoryId !== repo.id) {
    fail(409, '仓库标识与所选仓库不一致，请重新识别当前文档所属的仓库。');
  }

  return { repo, proposalRoute, starTarget };
}

function asObject(input) {
  return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

function runUpdateRepo(repo, user, input, changed) {
  requireManager(repo, user);
  const value = asObject(input);
  const hasDescription = value.description !== undefined;
  const hasGroup = value.group !== undefined;
  if (!hasDescription && !hasGroup) fail(400, '没有可保存的更改。');
  if (hasDescription && (typeof value.description !== 'string' || value.description.length > 240)) {
    fail(400, '仓库描述无效。');
  }
  const nextGroup = transaction(() => {
    const fresh = db.prepare('SELECT id,description,group_name FROM repos WHERE id=?').get(repo.id);
    if (!fresh) fail(404, '找不到该仓库。');
    const updatedGroup = hasGroup ? resolveUpdateRepoGroup(user, fresh, value.group) : (fresh.group_name || '');
    if (hasDescription && hasGroup) {
      db.prepare('UPDATE repos SET description=?,group_name=? WHERE id=?').run(value.description, updatedGroup, repo.id);
    } else if (hasDescription) {
      db.prepare('UPDATE repos SET description=? WHERE id=?').run(value.description, repo.id);
    } else {
      db.prepare('UPDATE repos SET group_name=? WHERE id=?').run(updatedGroup, repo.id);
    }
    return updatedGroup;
  });
  notifyRepoChange({
    repo,
    actor: user,
    eventType: 'repo_settings',
    title: `仓库「${repo.name}」设置已更新`,
    body: `${getUserDisplayName(user)} 更新了仓库${[hasDescription ? '描述' : '', hasGroup ? `分组（${nextGroup || '未分组'}）` : ''].filter(Boolean).join('与')}`,
    linkUrl: `/#/repos/${encodeURIComponent(repo.name)}`,
  });
  resolveChanged(changed)(repo.name);
  return { ok: true, group: nextGroup };
}

async function runCreateBranch(repo, user, input, changed) {
  const values = asObject(input);
  const branch = await createGitBranch(repo, values.name, values.from, user.id, user.superAdmin);
  notifyRepoChange({
    repo,
    actor: user,
    eventType: 'repo_branch_create',
    title: `仓库「${repo.name}」新建了分支 ${branch.name}`,
    body: `${getUserDisplayName(user)} 基于 ${values.from} 创建了分支 ${branch.name}`,
    linkUrl: `/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(branch.name)}`,
  });
  resolveChanged(changed)(repo.name);
  return branch;
}

async function runDeleteBranch(repo, user, input, changed) {
  const values = asObject(input);
  await deleteGitBranch(repo, values.name, values.expectedOid, user.id, user.superAdmin);
  notifyRepoChange({
    repo,
    actor: user,
    eventType: 'repo_branch_delete',
    title: `仓库「${repo.name}」删除了分支 ${values.name}`,
    body: `${getUserDisplayName(user)} 删除了分支 ${values.name}`,
    linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/branches`,
  });
  resolveChanged(changed)(repo.name);
  return { ok: true };
}

async function runTree(repo, ref = 'main', path = '') {
  const oid = await resolveRef(repo, ref);
  return { ref, oid, path, entries: await gitTree(repo, oid, path) };
}

function runHistory(repo, ref = 'main', path = '', cursor = '0', scope = '') {
  return scope === 'dependencies' && path
    ? dependencyHistory(repo, ref, path, cursor)
    : gitHistory(repo, ref, path, cursor);
}

async function runCommitFile(repo, user, input, changed) {
  const values = asObject(input);
  if (typeof values.branch !== 'string') fail(400, '请选择分支。');
  const commitMessage = String(values.message || `更新 ${values.path}`).slice(0, 300);
  const oid = await commitFiles(repo, user, values.branch, [{ path: values.path, text: values.text }], commitMessage, values.expectedHead);
  notifyRepoChange({
    repo,
    actor: user,
    eventType: 'repo_commit',
    title: `仓库「${repo.name}」文件已更新：${values.path}`,
    body: `${getUserDisplayName(user)} 提交到 ${values.branch}：${commitMessage}`,
    linkUrl: `/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(values.branch)}`,
    meta: { branch: values.branch, path: values.path, oid },
  });
  await autoRun(repo, values.branch, oid);
  resolveChanged(changed)(repo.name);
  return { oid };
}

function runListLocks(repo) {
  return {
    locks: lockList(repo, {}).map(l => ({
      id: l.id,
      path: l.path,
      owner: l.username,
      locked_at: l.locked_at,
    })),
  };
}

async function runCreateLock(repo, user, input, defaultRef = 'main', changed) {
  const values = typeof input === 'string' ? { path: input } : asObject(input);
  await fileMeta(repo, values.ref || defaultRef, values.path);
  const result = createLfsLock(repo, user, values.path);
  if (!result.created) fail(409, '文件已被以下用户锁定： ' + result.lock.username + '.');
  recordRepoParticipant(repo.id, user.id, 'lock');
  resolveChanged(changed)(repo.name);
  return {
    lock: {
      id: result.lock.id,
      path: result.lock.path,
      owner: result.lock.username,
      locked_at: result.lock.locked_at,
    },
  };
}

function runUnlockFile(repo, user, lockId, input, changed) {
  const values = asObject(input);
  const lock = releaseLock(repo, user, lockId, values.force);
  if (lock.owner_id && lock.owner_id !== user.id) {
    createNotification({
      recipients: [lock.owner_id],
      category: 'repo',
      eventType: 'repo_lock_released',
      title: `你在仓库「${repo.name}」的文件锁已被解除`,
      body: `${getUserDisplayName(user)} 强制解除了 ${lock.path} 的文件锁`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}`,
      actor: user,
      meta: { repo: repo.name, path: lock.path },
    });
  }
  resolveChanged(changed)(repo.name);
  return {
    lock: {
      id: lock.id,
      path: lock.path,
      owner: lock.username,
      locked_at: lock.locked_at,
    },
  };
}

function runPreference(repo, user, input) {
  const values = asObject(input);
  if (!['star', 'watch'].includes(values.kind)) fail(400, '偏好设置无效。');
  if (values.enabled) {
    db.prepare('INSERT OR IGNORE INTO preferences(user_id,repo_id,kind) VALUES(?,?,?)').run(user.id, repo.id, values.kind);
  } else {
    db.prepare('DELETE FROM preferences WHERE user_id=? AND repo_id=? AND kind=?').run(user.id, repo.id, values.kind);
  }
  return { ok: true };
}

function runAlbumView(repo, user, ref = 'main') {
  const writable = user.role !== 'reader' && !albumRefError(repo, 'refs/heads/' + ref, user.id, user.superAdmin);
  return loadAlbumView(repo, ref, writable, user.id);
}

const reposRouter = createRouter();

// 1. 仓库概览与元数据设置
reposRouter.get('/', async (_req, res, _rp, ctx) => json(res, await describe(ctx.repo, ctx.user.id)));
reposRouter.patch('/', async (req, res, _rp, ctx) =>
  json(res, runUpdateRepo(ctx.repo, ctx.user, await body(req), ctx.changed)),
);

// 2. 协作子域（与 collaborationRoute 完全等价的声明式静态 + 动态路由集合）
const forwardRepoCollab = (req, res, _rp, ctx) =>
  repoCollab(req, res, ctx.repo, ctx.user, ctx.action, ctx.params, ctx.changed);

for (const collabPattern of [
  '/issues/:number(\\d+)',
  '/labels',
  '/pulls',
  '/pulls/*',
  '/forks',
  '/projects',
  '/projects/*',
  '/packages',
  '/actions',
  '/actions/runs',
  '/security',
  '/security/alerts/:alertId(\\d+)',
  '/security/sarif',
  '/security/reports',
  '/security/reports/:reportId(\\d+)',
  '/rules',
]) {
  reposRouter.on(ALL_HTTP_METHODS, collabPattern, forwardRepoCollab);
}

// 3. 相册子域（AI、投稿 PR、星标、视图、筛选、Serpent 导出与媒体流）
reposRouter.on(ALL_HTTP_METHODS, '/album/ai/*', (req, res, _rp, ctx) =>
  albumAiApi(req, res, ctx.repo, ctx.user, ctx.action, ctx.params),
);

const forwardAlbumPulls = (req, res, _rp, ctx) =>
  albumPullApi(req, res, ctx.repo, ctx.user, ctx.action, ctx.params, ctx.changed);
reposRouter.on(ALL_HTTP_METHODS, '/album/pulls', forwardAlbumPulls);
reposRouter.on(ALL_HTTP_METHODS, '/album/pulls/*', forwardAlbumPulls);

reposRouter.get('/album/stars', async (_req, res, _rp, ctx) =>
  json(res, await visibleAlbumStars(ctx.repo, ctx.user.id, ctx.ref)),
);

reposRouter.on(
  ['PUT', 'DELETE'],
  '/album/stars/:targetKind(activity|photo)/:targetId([a-f0-9]{24})',
  async (req, res, rp, ctx) =>
    json(
      res,
      await mutateAlbumStar(ctx.repo, ctx.user, ctx.ref, rp.targetKind, rp.targetId, req.method === 'PUT'),
    ),
);

reposRouter.get('/album', async (_req, res, _rp, ctx) =>
  json(res, await runAlbumView(ctx.repo, ctx.user, ctx.ref)),
);

reposRouter.put('/album/selection', async (req, res, _rp, ctx) => {
  const result = await savePhotoSelection(ctx.repo, ctx.user, ctx.ref, await body(req));
  notifyRepoChange({
    repo: ctx.repo,
    actor: ctx.user,
    eventType: 'repo_album_selection',
    title: `相册仓库「${ctx.repo.name}」更新了照片整理`,
    body: `${getUserDisplayName(ctx.user)} 保存了相册筛选结果`,
    linkUrl: `/albums/?repo=${encodeURIComponent(ctx.repo.name)}`,
  });
  ctx.changed(ctx.repo.name);
  return json(res, result);
});

reposRouter.get('/album/serpent', (_req, res, _rp, ctx) =>
  exportSerpentActivity(ctx.repo, ctx.ref, ctx.params.get('activity'), res),
);

reposRouter.on(['GET', 'HEAD'], '/album/media', (req, res, _rp, ctx) =>
  albumMedia(req, res, ctx.repo, ctx.params),
);

// 4. 仓库上下文、分支、Git 树/图/历史/对比/预览/CAD/Office/文件流/上传/提交
reposRouter.get('/context', async (_req, res, _rp, ctx) =>
  json(res, await repositoryContext(ctx.repo, ctx.user, {
    ...(ctx.params.has('ref') ? { ref: ctx.params.get('ref') } : {}),
    ...(ctx.params.has('path') ? { path: ctx.params.get('path') } : {}),
  })),
);

reposRouter.get('/branches', async (_req, res, _rp, ctx) => json(res, await branchOverview(ctx.repo)));
reposRouter.post('/branches', async (req, res, _rp, ctx) =>
  json(res, await runCreateBranch(ctx.repo, ctx.user, await body(req), ctx.changed), 201),
);
reposRouter.delete('/branches', async (req, res, _rp, ctx) =>
  json(res, await runDeleteBranch(ctx.repo, ctx.user, await body(req), ctx.changed)),
);

reposRouter.get('/tree', async (_req, res, _rp, ctx) =>
  json(res, await runTree(ctx.repo, ctx.ref, ctx.path)),
);
reposRouter.get('/graph', async (_req, res, _rp, ctx) => json(res, await commitGraph(ctx.repo, ctx.params)));
reposRouter.get('/commit', async (_req, res, _rp, ctx) =>
  json(res, await graphCommit(ctx.repo, ctx.params.get('ref') || ctx.ref)),
);
reposRouter.get('/history', async (_req, res, _rp, ctx) => {
  const cursor = ctx.params.get('cursor') || '0';
  return json(res, await runHistory(ctx.repo, ctx.ref, ctx.path, cursor, ctx.params.get('scope') || ''));
});
reposRouter.get('/compare', async (_req, res, _rp, ctx) =>
  json(res, await compareVersions(ctx.repo, ctx.params.get('base'), ctx.params.get('head') || ctx.ref, ctx.path)),
);
reposRouter.get('/preview', async (_req, res, _rp, ctx) =>
  json(res, await previewInfo(ctx.repo, ctx.ref, ctx.path)),
);
reposRouter.get('/cad', async (_req, res, _rp, ctx) => json(res, await cadProject(ctx.repo, ctx.ref)));
reposRouter.get('/files', async (_req, res, _rp, ctx) => json(res, { files: await fileIndex(ctx.repo, ctx.ref) }));

reposRouter.on(ALL_HTTP_METHODS, '/office/*', (req, res, _rp, ctx) =>
  officeApi(req, res, ctx.repo, ctx.user, ctx.action, ctx.params, async (branch, oid) => {
    ctx.changed(ctx.repo.name);
    notifyRepoChange({
      repo: ctx.repo,
      actor: ctx.user,
      eventType: 'repo_office_commit',
      title: `仓库「${ctx.repo.name}」在线文档已保存提交`,
      body: `${getUserDisplayName(ctx.user)} 更新了 ${ctx.path || 'Office 文档'}（分支：${branch}）`,
      linkUrl: `/#/repos/${encodeURIComponent(ctx.repo.name)}?ref=${encodeURIComponent(branch)}`,
    });
    await autoRun(ctx.repo, branch, oid);
  }),
);

reposRouter.get('/browse', async (_req, res, _rp, ctx) =>
  json(res, await gitBrowse(ctx.repo, ctx.ref, ctx.path)),
);

reposRouter.get('/raw', async (_req, res, _rp, ctx) => {
  const file = await fileContent(ctx.repo, ctx.ref, ctx.path);
  if (file.lfs) {
    if (!file.lfsAvailable) fail(404, '缺少 LFS 文件内容。');
    const target = objectPath(ctx.repo, file.lfsOid);
    const info = await stat(target);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': info.size,
      'Content-Disposition': contentDisposition('attachment', file.name),
    });
    try {
      await pipeline(createReadStream(target), res);
    } catch (err) {
      if (!res.destroyed && !res.headersSent) throw err;
    }
    return;
  }
  return streamGit(
    ctx.repo,
    ['cat-file', 'blob', file.oid],
    res,
    RAW_MIME_TYPES[extname(ctx.path).toLowerCase()] || 'application/octet-stream',
    ctx.params.has('download') ? file.name : undefined,
  );
});

reposRouter.get('/archive', (_req, res, _rp, ctx) => downloadArchive(ctx.repo, ctx.ref, res));

reposRouter.post('/uploads', async (req, res, _rp, ctx) => {
  const result = await uploadRepositoryFiles(req, ctx.repo, ctx.user);
  notifyRepoChange({
    repo: ctx.repo,
    actor: ctx.user,
    eventType: 'repo_upload',
    title: `仓库「${ctx.repo.name}」上传了 ${result.paths.length} 个文件`,
    body: `${getUserDisplayName(ctx.user)} 上传到 ${result.branch}：${result.paths.slice(0, 5).join('、')}${result.paths.length > 5 ? ' 等' : ''}`,
    linkUrl: `/#/repos/${encodeURIComponent(ctx.repo.name)}?ref=${encodeURIComponent(result.branch)}`,
    meta: { branch: result.branch, paths: result.paths.slice(0, 10) },
  });
  ctx.changed(ctx.repo.name);
  await autoRun(ctx.repo, result.branch, result.oid);
  return json(res, result, 201);
});

reposRouter.put('/file', async (req, res, _rp, ctx) =>
  json(res, await runCommitFile(ctx.repo, ctx.user, await body(req), ctx.changed)),
);

// 5. Issue 新建、LFS 文件锁与仓库偏好设置
reposRouter.post('/issues', async (req, res, _rp, ctx) => {
  const values = await body(req);
  if (
    typeof values.title !== 'string' ||
    !values.title.trim() ||
    values.title.length > 160 ||
    typeof values.body !== 'string' ||
    values.body.length > 6000
  ) {
    fail(400, '问题标题或描述无效。');
  }
  const number = transaction(() => {
    const n = nextNumber(ctx.repo);
    db.prepare('INSERT INTO issues(number,repo_id,author_id,title,body,created_at) VALUES(?,?,?,?,?,?)')
      .run(n, ctx.repo.id, ctx.user.id, values.title.trim(), values.body, now());
    deliver(ctx.repo, 'issues', n, values.title.trim(), ctx.user, [], values.body);
    notifyRepoChange({
      repo: ctx.repo,
      actor: ctx.user,
      category: 'issue',
      eventType: 'repo_issue_opened',
      title: `仓库「${ctx.repo.name}」新增 Issue #${n}：${values.title.trim()}`,
      body: values.body || `${getUserDisplayName(ctx.user)} 在「${ctx.repo.name}」提出了新 Issue`,
      linkUrl: `/issues/#repo/${encodeURIComponent(ctx.repo.name)}/${n}`,
      mentionText: values.body,
      meta: { target: 'repo', number: n },
    });
    return n;
  });
  ctx.changed(ctx.repo.name);
  return json(res, { number }, 201);
});

reposRouter.get('/locks', (_req, res, _rp, ctx) => json(res, runListLocks(ctx.repo)));
reposRouter.post('/locks', async (req, res, _rp, ctx) =>
  json(res, await runCreateLock(ctx.repo, ctx.user, await body(req), ctx.ref, ctx.changed), 201),
);
reposRouter.post('/locks/:lockId([a-f0-9-]+)/unlock', async (req, res, rp, ctx) =>
  json(res, runUnlockFile(ctx.repo, ctx.user, rp.lockId, await body(req), ctx.changed)),
);

reposRouter.post('/preferences', async (req, res, _rp, ctx) =>
  json(res, runPreference(ctx.repo, ctx.user, await body(req))),
);

export async function reposApi(req, res, repoName, action, params, changed) {
  const write = !['GET', 'HEAD'].includes(req.method);
  const user = account(req, write);
  const { repo } = authorizeRepoRequest(
    user,
    repoName,
    req.method,
    action,
    req.headers['x-gitpolar-repository-id'],
  );
  res.setHeader('X-Gitpolar-Repository-Id', repo.id);

  const ctx = {
    user,
    repo,
    action,
    params,
    ref: params.get('ref') || 'main',
    path: params.get('path') || '',
    changed: resolveChanged(changed),
  };
  const subPath = action ? `/${action}` : '/';
  const handled = await reposRouter.dispatch(req, res, subPath, ctx);
  if (!handled) {
    fail(404, '找不到该 API 接口。');
  }
}

export const reposService = Object.freeze({
  async listRepos(user) {
    assertTeamRepoUser(user);
    const repos = db.prepare("SELECT * FROM repos WHERE status='ready' ORDER BY created_at DESC").all();
    const result = [];
    for (let i = 0; i < repos.length; i += 4) {
      result.push(...await Promise.all(repos.slice(i, i + 4).map(r => describe(r, user.id))));
    }
    return {
      repos: result.sort((a, b) => b.updated.localeCompare(a.updated)),
      groups: availableRepoGroups(),
      selectableGroups: selectableRepoGroups(),
      userGroups: userGroups(user.id),
      groupEnforced: hasDirectoryGroups(),
    };
  },

  async createRepo(user, input = {}, changed) {
    assertTeamRepoUser(user);
    if (!canContribute(user)) fail(403, '此账号不能创建仓库。');
    const repo = await createRepository(user, asObject(input));
    recordRepoParticipant(repo.id, user.id, 'creator');
    resolveChanged(changed)(repo.name);
    return describe(repo, user.id);
  },

  async listAlbums(user) {
    assertTeamRepoUser(user);
    return albumList();
  },

  async get(user, repoName) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', '');
    return describe(repo, user.id);
  },

  async updateRepo(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'PATCH', '');
    return runUpdateRepo(repo, user, input, changed);
  },

  async branches(user, repoName) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'branches');
    return branchOverview(repo);
  },

  async createBranch(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'branches');
    return runCreateBranch(repo, user, input, changed);
  },

  async deleteBranch(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'DELETE', 'branches');
    return runDeleteBranch(repo, user, input, changed);
  },

  async tree(user, repoName, refOrOpts, maybePath) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'tree');
    const isObj = refOrOpts && typeof refOrOpts === 'object';
    const ref = (isObj ? refOrOpts.ref : refOrOpts) || 'main';
    const path = (isObj ? refOrOpts.path : maybePath) || '';
    return runTree(repo, ref, path);
  },

  async browse(user, repoName, refOrOpts, maybePath) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'browse');
    const isObj = refOrOpts && typeof refOrOpts === 'object';
    const ref = (isObj ? refOrOpts.ref : refOrOpts) || 'main';
    const path = (isObj ? refOrOpts.path : maybePath) || '';
    return gitBrowse(repo, ref, path);
  },

  async history(user, repoName, refOrOpts, maybePath, maybeCursor, maybeScope) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'history');
    const isObj = refOrOpts && typeof refOrOpts === 'object';
    const ref = (isObj ? refOrOpts.ref : refOrOpts) || 'main';
    const path = (isObj ? refOrOpts.path : maybePath) || '';
    const cursor = String((isObj ? refOrOpts.cursor : maybeCursor) || '0');
    const scope = (isObj ? refOrOpts.scope : maybeScope) || '';
    return runHistory(repo, ref, path, cursor, scope);
  },

  async compare(user, repoName, baseOrOpts, maybeHead, maybePath) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'compare');
    const isObj = baseOrOpts && typeof baseOrOpts === 'object';
    const base = isObj ? baseOrOpts.base : baseOrOpts;
    const head = (isObj ? (baseOrOpts.head || baseOrOpts.ref) : maybeHead) || 'main';
    const path = (isObj ? baseOrOpts.path : maybePath) || '';
    return compareVersions(repo, base, head, path);
  },

  async commitFile(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'PUT', 'file');
    return runCommitFile(repo, user, input, changed);
  },

  async locks(user, repoName) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'locks');
    return runListLocks(repo);
  },

  async createLock(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'locks');
    const defaultRef = (changed && typeof changed === 'object' && changed.ref) || 'main';
    return runCreateLock(repo, user, input, defaultRef, changed);
  },

  async unlockFile(user, repoName, lockIdOrOpts, inputOrChanged = {}, changed) {
    let lockId = lockIdOrOpts;
    let input = inputOrChanged;
    let cb = changed;
    if (lockIdOrOpts && typeof lockIdOrOpts === 'object') {
      lockId = lockIdOrOpts.lockId ?? lockIdOrOpts.id;
      input = lockIdOrOpts;
      cb = inputOrChanged;
    } else if (typeof inputOrChanged === 'function') {
      input = {};
      cb = inputOrChanged;
    }
    const idStr = typeof lockId === 'string' ? lockId : '';
    const action = LOCK_ID_RE.test(idStr) ? `locks/${idStr}/unlock` : `locks/${idStr || '_'}/unlock`;
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', action);
    if (!LOCK_ID_RE.test(idStr)) fail(404, '找不到该 API 接口。');
    return runUnlockFile(repo, user, idStr, input, cb);
  },

  async preference(user, repoName, input = {}, _changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'preferences');
    return runPreference(repo, user, input);
  },

  async albumView(user, repoName, refOrOpts) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'album');
    const ref = (refOrOpts && typeof refOrOpts === 'object' ? refOrOpts.ref : refOrOpts) || 'main';
    return runAlbumView(repo, user, ref);
  },

  async albumStars(user, repoName, refOrOpts) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'album/stars');
    const ref = (refOrOpts && typeof refOrOpts === 'object' ? refOrOpts.ref : refOrOpts) || 'main';
    return visibleAlbumStars(repo, user.id, ref);
  },

  async changeAlbumStar(user, repoName, arg3, arg4, arg5, arg6) {
    let ref = 'main';
    let targetKind;
    let targetId;
    let starred;
    if (arg3 && typeof arg3 === 'object') {
      ref = arg3.ref || 'main';
      targetKind = arg3.targetKind ?? arg3.kind;
      targetId = arg3.targetId ?? arg3.id;
      starred = arg3.starred !== false;
    } else if ((arg3 === 'activity' || arg3 === 'photo') && typeof arg5 !== 'string') {
      targetKind = arg3;
      targetId = arg4;
      starred = arg5 !== false;
      if (typeof arg6 === 'string' && arg6) ref = arg6;
    } else {
      ref = arg3 || 'main';
      targetKind = arg4;
      targetId = arg5;
      starred = arg6 !== false;
    }
    const action = `album/stars/${targetKind ?? ''}/${targetId ?? ''}`;
    const { repo, starTarget } = authorizeRepoRequest(
      user,
      repoName,
      starred ? 'PUT' : 'DELETE',
      action,
    );
    if (!starTarget) fail(404, '找不到该 API 接口。');
    return mutateAlbumStar(repo, user, ref, starTarget[1], starTarget[2], starred);
  },
});
