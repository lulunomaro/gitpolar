import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createRouter } from './core/router.mjs';
import { officeApi } from './office.mjs';
import { collaborationRoute, repoCollab } from './collaboration.mjs';
import { nextNumber, deliver, requireManager, transaction } from './collab-store.mjs';
import { createNotification, getUserDisplayName, notifyRepoChange, recordRepoParticipant } from './notifications.mjs';
import { autoRun } from './ci.mjs';
import { db, repository, now } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail, contentDisposition } from './auth.mjs';
import {
  createRepository, describe, browse as gitBrowse, fileContent, resolveRef, commitFiles,
  streamGit, fileIndex, fileMeta, history as gitHistory, tree as gitTree,
  branchOverview, createBranch as createGitBranch, deleteBranch as deleteGitBranch,
  canContribute, requireRepositoryWrite,
} from './git.mjs';
import {
  availableRepoGroups, selectableRepoGroups, userGroups, hasDirectoryGroups, resolveUpdateRepoGroup,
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
  albumList, albumView as loadAlbumView, albumMedia, savePhotoSelection,
  changeAlbumStar as mutateAlbumStar, visibleAlbumStars,
} from './album.mjs';
import { exportSerpentActivity } from './album-export.mjs';
import { albumPullApi } from './album-pulls.mjs';
import { albumAiApi } from './album-ai.mjs';
import { albumRefError } from './album-policy.mjs';

const RAW_MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};

const ALBUM_STAR_TARGET_RE = /^album\/stars\/(activity|photo)\/([a-f0-9]{24})$/;
const LOCK_ID_RE = /^[a-f0-9-]+$/;
const UNLOCK_ACTION_RE = /^locks\/[a-f0-9-]+\/unlock$/;
const noopChanged = () => {};
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const formatLock = (l) => ({ id: l.id, path: l.path, owner: l.username, locked_at: l.locked_at });

function resolveChanged(changedOrOpts) {
  if (typeof changedOrOpts === 'function') return changedOrOpts;
  if (typeof changedOrOpts?.changed === 'function') return changedOrOpts.changed;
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
  if (user.personalOnly || user.agency) fail(403, '仅团队成员账号可访问该资源。');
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
    } else if (action.startsWith('office/') || ['uploads', 'file', 'branches', 'locks'].includes(action) || UNLOCK_ACTION_RE.test(action)) {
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

export const reposService = Object.freeze({
  async listRepos(user) {
    assertTeamRepoUser(user);
    const repos = db.prepare("SELECT * FROM repos WHERE status='ready' ORDER BY created_at DESC").all();
    const result = [];
    for (let i = 0; i < repos.length; i += 4) {
      result.push(...await Promise.all(repos.slice(i, i + 4).map((r) => describe(r, user.id))));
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
  },

  async branches(user, repoName) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'branches');
    return branchOverview(repo);
  },

  async createBranch(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'branches');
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
  },

  async deleteBranch(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'DELETE', 'branches');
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
  },

  async tree(user, repoName, { ref = 'main', path = '' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'tree');
    const actualRef = ref || 'main', actualPath = path || '';
    const oid = await resolveRef(repo, actualRef);
    return { ref: actualRef, oid, path: actualPath, entries: await gitTree(repo, oid, actualPath) };
  },
  async browse(user, repoName, { ref = 'main', path = '' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'browse');
    return gitBrowse(repo, ref || 'main', path || '');
  },
  async history(user, repoName, { ref = 'main', path = '', cursor = '0', scope = '' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'history');
    const actualRef = ref || 'main', actualPath = path || '', actualCursor = String(cursor || '0');
    return scope === 'dependencies' && actualPath
      ? dependencyHistory(repo, actualRef, actualPath, actualCursor)
      : gitHistory(repo, actualRef, actualPath, actualCursor);
  },
  async compare(user, repoName, { base, head, ref, path = '' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'compare');
    return compareVersions(repo, base, head || ref || 'main', path || '');
  },

  async commitFile(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'PUT', 'file');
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
  },

  async locks(user, repoName) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'locks');
    return { locks: lockList(repo, {}).map(formatLock) };
  },

  async createLock(user, repoName, input = {}, changed) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'locks');
    const values = asObject(input);
    await fileMeta(repo, values.ref || 'main', values.path);
    const result = createLfsLock(repo, user, values.path);
    if (!result.created) fail(409, '文件已被以下用户锁定： ' + result.lock.username + '.');
    recordRepoParticipant(repo.id, user.id, 'lock');
    resolveChanged(changed)(repo.name);
    return { lock: formatLock(result.lock) };
  },

  async unlockFile(user, repoName, lockId, input = {}, changed) {
    const idStr = typeof lockId === 'string' ? lockId : '';
    const action = LOCK_ID_RE.test(idStr) ? `locks/${idStr}/unlock` : 'locks/_/unlock';
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', action);
    if (!LOCK_ID_RE.test(idStr)) fail(404, '找不到该 API 接口。');
    const lock = releaseLock(repo, user, idStr, asObject(input).force);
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
    return { lock: formatLock(lock) };
  },

  async preference(user, repoName, input = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'POST', 'preferences');
    const values = asObject(input);
    if (!['star', 'watch'].includes(values.kind)) fail(400, '偏好设置无效。');
    if (values.enabled) {
      db.prepare('INSERT OR IGNORE INTO preferences(user_id,repo_id,kind) VALUES(?,?,?)').run(user.id, repo.id, values.kind);
    } else {
      db.prepare('DELETE FROM preferences WHERE user_id=? AND repo_id=? AND kind=?').run(user.id, repo.id, values.kind);
    }
    return { ok: true };
  },

  async albumView(user, repoName, { ref = 'main' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'album');
    const actualRef = ref || 'main';
    const writable = user.role !== 'reader' && !albumRefError(repo, 'refs/heads/' + actualRef, user.id, user.superAdmin);
    return loadAlbumView(repo, actualRef, writable, user.id);
  },
  async albumStars(user, repoName, { ref = 'main' } = {}) {
    const { repo } = authorizeRepoRequest(user, repoName, 'GET', 'album/stars');
    return visibleAlbumStars(repo, user.id, ref || 'main');
  },
  async changeAlbumStar(user, repoName, { ref = 'main', targetKind, targetId, starred = true } = {}) {
    const isStarred = starred !== false;
    const { repo, starTarget } = authorizeRepoRequest(
      user, repoName, isStarred ? 'PUT' : 'DELETE', `album/stars/${targetKind ?? ''}/${targetId ?? ''}`,
    );
    if (!starTarget) fail(404, '找不到该 API 接口。');
    return mutateAlbumStar(repo, user, ref || 'main', starTarget[1], starTarget[2], isStarred);
  },
});

const reposRouter = createRouter();

// 1. 仓库概览与元数据设置
reposRouter.get('/', async (_req, res, _rp, ctx) => json(res, await reposService.get(ctx.user, ctx.repo.name)));
reposRouter.patch('/', async (req, res, _rp, ctx) =>
  json(res, await reposService.updateRepo(ctx.user, ctx.repo.name, await body(req), ctx.changed)));

// 2. 相册星标、视图、筛选、Serpent 导出与媒体流
reposRouter.get('/album/stars', async (_req, res, _rp, ctx) =>
  json(res, await reposService.albumStars(ctx.user, ctx.repo.name, { ref: ctx.ref })));
reposRouter.on(['PUT', 'DELETE'], '/album/stars/:targetKind(activity|photo)/:targetId([a-f0-9]{24})', async (req, res, rp, ctx) =>
  json(res, await reposService.changeAlbumStar(ctx.user, ctx.repo.name, {
    ref: ctx.ref, targetKind: rp.targetKind, targetId: rp.targetId, starred: req.method === 'PUT',
  })));
reposRouter.get('/album', async (_req, res, _rp, ctx) =>
  json(res, await reposService.albumView(ctx.user, ctx.repo.name, { ref: ctx.ref })));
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
reposRouter.get('/album/serpent', (_req, res, _rp, ctx) => exportSerpentActivity(ctx.repo, ctx.ref, ctx.params.get('activity'), res));
reposRouter.on(['GET', 'HEAD'], '/album/media', (req, res, _rp, ctx) => albumMedia(req, res, ctx.repo, ctx.params));

// 3. 仓库上下文、分支、Git 树/图/历史/对比/预览/CAD/文件流/上传/提交
reposRouter.get('/context', async (_req, res, _rp, ctx) => json(res, await repositoryContext(ctx.repo, ctx.user, {
  ...(ctx.params.has('ref') ? { ref: ctx.params.get('ref') } : {}),
  ...(ctx.params.has('path') ? { path: ctx.params.get('path') } : {}),
})));
reposRouter.get('/branches', async (_req, res, _rp, ctx) => json(res, await reposService.branches(ctx.user, ctx.repo.name)));
reposRouter.post('/branches', async (req, res, _rp, ctx) =>
  json(res, await reposService.createBranch(ctx.user, ctx.repo.name, await body(req), ctx.changed), 201));
reposRouter.delete('/branches', async (req, res, _rp, ctx) =>
  json(res, await reposService.deleteBranch(ctx.user, ctx.repo.name, await body(req), ctx.changed)));
reposRouter.get('/tree', async (_req, res, _rp, ctx) =>
  json(res, await reposService.tree(ctx.user, ctx.repo.name, { ref: ctx.ref, path: ctx.path })));
reposRouter.get('/graph', async (_req, res, _rp, ctx) => json(res, await commitGraph(ctx.repo, ctx.params)));
reposRouter.get('/commit', async (_req, res, _rp, ctx) => json(res, await graphCommit(ctx.repo, ctx.params.get('ref') || ctx.ref)));
reposRouter.get('/history', async (_req, res, _rp, ctx) => json(res, await reposService.history(ctx.user, ctx.repo.name, {
  ref: ctx.ref, path: ctx.path, cursor: ctx.params.get('cursor') || '0', scope: ctx.params.get('scope') || '',
})));
reposRouter.get('/compare', async (_req, res, _rp, ctx) => json(res, await reposService.compare(ctx.user, ctx.repo.name, {
  base: ctx.params.get('base'), head: ctx.params.get('head') || ctx.ref, path: ctx.path,
})));
reposRouter.get('/preview', async (_req, res, _rp, ctx) => json(res, await previewInfo(ctx.repo, ctx.ref, ctx.path)));
reposRouter.get('/cad', async (_req, res, _rp, ctx) => json(res, await cadProject(ctx.repo, ctx.ref)));
reposRouter.get('/files', async (_req, res, _rp, ctx) => json(res, { files: await fileIndex(ctx.repo, ctx.ref) }));
reposRouter.get('/browse', async (_req, res, _rp, ctx) =>
  json(res, await reposService.browse(ctx.user, ctx.repo.name, { ref: ctx.ref, path: ctx.path })));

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
    ctx.repo, ['cat-file', 'blob', file.oid], res,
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
  json(res, await reposService.commitFile(ctx.user, ctx.repo.name, await body(req), ctx.changed)));

// 4. Issue 新建、LFS 文件锁与仓库偏好设置
reposRouter.post('/issues', async (req, res, _rp, ctx) => {
  const values = await body(req);
  if (
    typeof values.title !== 'string' || !values.title.trim() || values.title.length > 160 ||
    typeof values.body !== 'string' || values.body.length > 6000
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

reposRouter.get('/locks', async (_req, res, _rp, ctx) => json(res, await reposService.locks(ctx.user, ctx.repo.name)));
reposRouter.post('/locks', async (req, res, _rp, ctx) => {
  const values = asObject(await body(req));
  return json(res, await reposService.createLock(ctx.user, ctx.repo.name, { ...values, ref: values.ref || ctx.ref }, ctx.changed), 201);
});
reposRouter.post('/locks/:lockId([a-f0-9-]+)/unlock', async (req, res, rp, ctx) =>
  json(res, await reposService.unlockFile(ctx.user, ctx.repo.name, rp.lockId, await body(req), ctx.changed)));
reposRouter.post('/preferences', async (req, res, _rp, ctx) =>
  json(res, await reposService.preference(ctx.user, ctx.repo.name, await body(req))));

export async function reposApi(req, res, repoName, action, params, changed) {
  const write = !['GET', 'HEAD'].includes(req.method);
  const user = account(req, write);
  const { repo, proposalRoute } = authorizeRepoRequest(
    user, repoName, req.method, action, req.headers['x-gitpolar-repository-id'],
  );
  res.setHeader('X-Gitpolar-Repository-Id', repo.id);

  const onChanged = resolveChanged(changed);
  const ref = params.get('ref') || 'main';
  const path = params.get('path') || '';

  if (collaborationRoute.test(action)) return repoCollab(req, res, repo, user, action, params, onChanged);
  if (action.startsWith('album/ai/')) return albumAiApi(req, res, repo, user, action, params);
  if (proposalRoute) return albumPullApi(req, res, repo, user, action, params, onChanged);
  if (action.startsWith('office/')) {
    return officeApi(req, res, repo, user, action, params, async (branch, oid) => {
      onChanged(repo.name);
      notifyRepoChange({
        repo,
        actor: user,
        eventType: 'repo_office_commit',
        title: `仓库「${repo.name}」在线文档已保存提交`,
        body: `${getUserDisplayName(user)} 更新了 ${path || 'Office 文档'}（分支：${branch}）`,
        linkUrl: `/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(branch)}`,
      });
      await autoRun(repo, branch, oid);
    });
  }

  const ctx = { user, repo, action, params, ref, path, changed: onChanged };
  if (!(await reposRouter.dispatch(req, res, action ? `/${action}` : '/', ctx))) {
    fail(404, '找不到该 API 接口。');
  }
}
