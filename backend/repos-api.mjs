import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { officeApi } from './office.mjs';
import { collaborationRoute, repoCollab } from './collaboration.mjs';
import { nextNumber, deliver, requireManager, transaction } from './collab-store.mjs';
import { createNotification, getUserDisplayName, notifyRepoChange, recordRepoParticipant } from './notifications.mjs';
import { autoRun } from './ci.mjs';
import { db, repository, now } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail, contentDisposition } from './auth.mjs';
import {
  describe,
  browse,
  fileContent,
  resolveRef,
  commitFiles,
  streamGit,
  fileIndex,
  fileMeta,
  history,
  tree,
  branchOverview,
  createBranch,
  deleteBranch,
  canContribute,
  requireRepositoryWrite,
} from './git.mjs';
import { resolveUpdateRepoGroup } from './repo-groups.mjs';
import { uploadRepositoryFiles } from './repository-uploads.mjs';
import { objectPath, lockList, createLock, releaseLock } from './lfs.mjs';
import { downloadArchive } from './archive.mjs';
import { cadProject } from './snapshot.mjs';
import { previewInfo } from './preview.mjs';
import { compareVersions, dependencyHistory } from './compare.mjs';
import { commitGraph, graphCommit } from './graph.mjs';
import { repositoryContext } from './repository-context.mjs';
import { albumView, albumMedia, savePhotoSelection, changeAlbumStar, visibleAlbumStars } from './album.mjs';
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

function account(req, mutate = false) {
  const auth = authenticate(req);
  if (!auth) fail(401, '请登录或使用 gitpolar 访问令牌。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

export async function reposApi(req, res, repoName, action, params, changed) {
  const proposalRoute = action === 'album/pulls' || action.startsWith('album/pulls/');
  const starTarget = /^album\/stars\/(activity|photo)\/([a-f0-9]{24})$/.exec(action);
  const write = !['GET', 'HEAD'].includes(req.method);
  const user = account(req, write);
  const repo = repository(repoName);
  if (!repo) fail(404, '找不到该仓库。');

  if (write && !starTarget && action !== 'preferences') {
    const openIssueAction = action === 'issues' || /^issues\/\d+$/.test(action);
    if (proposalRoute || (req.method === 'POST' && ['forks', 'pulls'].includes(action))) {
      if (!canContribute(user)) fail(403, '此账号没有投稿权限。');
    } else if (
      action.startsWith('office/') ||
      ['uploads', 'file', 'branches', 'locks'].includes(action) ||
      /^locks\/[a-f0-9-]+\/unlock$/.test(action)
    ) {
      requireRepositoryWrite(repo, user);
    } else if (!openIssueAction && user.role === 'reader') {
      fail(403, '此账号只有读取权限。');
    }
  }

  const expectedRepositoryId = req.headers['x-gitpolar-repository-id'];
  if (expectedRepositoryId !== undefined && expectedRepositoryId !== repo.id) {
    fail(409, '仓库标识与所选仓库不一致，请重新识别当前文档所属的仓库。');
  }
  res.setHeader('X-Gitpolar-Repository-Id', repo.id);

  const ref = params.get('ref') || 'main';
  const path = params.get('path') || '';

  if (!action && req.method === 'GET') return json(res, await describe(repo, user.id));
  if (collaborationRoute.test(action)) return repoCollab(req, res, repo, user, action, params, changed);
  if (action.startsWith('album/ai/')) return albumAiApi(req, res, repo, user, action, params);
  if (proposalRoute) return albumPullApi(req, res, repo, user, action, params, changed);
  if (action === 'album/stars' && req.method === 'GET') return json(res, await visibleAlbumStars(repo, user.id, ref));
  if (starTarget && ['PUT', 'DELETE'].includes(req.method)) {
    return json(res, await changeAlbumStar(repo, user, ref, starTarget[1], starTarget[2], req.method === 'PUT'));
  }
  if (action === 'album' && req.method === 'GET') {
    const writable = user.role !== 'reader' && !albumRefError(repo, 'refs/heads/' + ref, user.id, user.superAdmin);
    return json(res, await albumView(repo, ref, writable, user.id));
  }
  if (action === 'album/selection' && req.method === 'PUT') {
    const result = await savePhotoSelection(repo, user, ref, await body(req));
    notifyRepoChange({
      repo,
      actor: user,
      eventType: 'repo_album_selection',
      title: `相册仓库「${repo.name}」更新了照片整理`,
      body: `${getUserDisplayName(user)} 保存了相册筛选结果`,
      linkUrl: `/albums/?repo=${encodeURIComponent(repo.name)}`,
    });
    changed(repo.name);
    return json(res, result);
  }
  if (action === 'album/serpent' && req.method === 'GET') {
    return exportSerpentActivity(repo, ref, params.get('activity'), res);
  }
  if (action === 'album/media' && ['GET', 'HEAD'].includes(req.method)) {
    return albumMedia(req, res, repo, params);
  }
  if (action === 'context' && req.method === 'GET') {
    return json(res, await repositoryContext(repo, user, {
      ...(params.has('ref') ? { ref: params.get('ref') } : {}),
      ...(params.has('path') ? { path: params.get('path') } : {}),
    }));
  }
  if (!action && req.method === 'PATCH') {
    requireManager(repo, user);
    const value = await body(req);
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
    changed(repo.name);
    return json(res, { ok: true, group: nextGroup });
  }
  if (action === 'branches' && req.method === 'GET') return json(res, await branchOverview(repo));
  if (action === 'branches' && req.method === 'POST') {
    const values = await body(req);
    const branch = await createBranch(repo, values.name, values.from, user.id, user.superAdmin);
    notifyRepoChange({
      repo,
      actor: user,
      eventType: 'repo_branch_create',
      title: `仓库「${repo.name}」新建了分支 ${branch.name}`,
      body: `${getUserDisplayName(user)} 基于 ${values.from} 创建了分支 ${branch.name}`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(branch.name)}`,
    });
    changed(repo.name);
    return json(res, branch, 201);
  }
  if (action === 'branches' && req.method === 'DELETE') {
    const values = await body(req);
    await deleteBranch(repo, values.name, values.expectedOid, user.id, user.superAdmin);
    notifyRepoChange({
      repo,
      actor: user,
      eventType: 'repo_branch_delete',
      title: `仓库「${repo.name}」删除了分支 ${values.name}`,
      body: `${getUserDisplayName(user)} 删除了分支 ${values.name}`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/branches`,
    });
    changed(repo.name);
    return json(res, { ok: true });
  }
  if (action === 'tree' && req.method === 'GET') {
    const oid = await resolveRef(repo, ref);
    return json(res, { ref, oid, path, entries: await tree(repo, oid, path) });
  }
  if (action === 'graph' && req.method === 'GET') return json(res, await commitGraph(repo, params));
  if (action === 'commit' && req.method === 'GET') return json(res, await graphCommit(repo, params.get('ref') || ref));
  if (action === 'history' && req.method === 'GET') {
    const cursor = params.get('cursor') || '0';
    return json(res, await (params.get('scope') === 'dependencies' && path
      ? dependencyHistory(repo, ref, path, cursor)
      : history(repo, ref, path, cursor)));
  }
  if (action === 'compare' && req.method === 'GET') {
    return json(res, await compareVersions(repo, params.get('base'), params.get('head') || ref, path));
  }
  if (action === 'preview' && req.method === 'GET') return json(res, await previewInfo(repo, ref, path));
  if (action === 'cad' && req.method === 'GET') return json(res, await cadProject(repo, ref));
  if (action === 'files' && req.method === 'GET') return json(res, { files: await fileIndex(repo, ref) });
  if (action.startsWith('office/')) {
    return officeApi(req, res, repo, user, action, params, async (branch, oid) => {
      changed(repo.name);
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
  if (action === 'browse' && req.method === 'GET') return json(res, await browse(repo, ref, path));
  if (action === 'raw' && req.method === 'GET') {
    const file = await fileContent(repo, ref, path);
    if (file.lfs) {
      if (!file.lfsAvailable) fail(404, '缺少 LFS 文件内容。');
      const target = objectPath(repo, file.lfsOid);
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
      repo,
      ['cat-file', 'blob', file.oid],
      res,
      RAW_MIME_TYPES[extname(path).toLowerCase()] || 'application/octet-stream',
      params.has('download') ? file.name : undefined
    );
  }
  if (action === 'archive' && req.method === 'GET') {
    return downloadArchive(repo, ref, res);
  }
  if (action === 'uploads' && req.method === 'POST') {
    const result = await uploadRepositoryFiles(req, repo, user);
    notifyRepoChange({
      repo,
      actor: user,
      eventType: 'repo_upload',
      title: `仓库「${repo.name}」上传了 ${result.paths.length} 个文件`,
      body: `${getUserDisplayName(user)} 上传到 ${result.branch}：${result.paths.slice(0, 5).join('、')}${result.paths.length > 5 ? ' 等' : ''}`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}?ref=${encodeURIComponent(result.branch)}`,
      meta: { branch: result.branch, paths: result.paths.slice(0, 10) },
    });
    changed(repo.name);
    await autoRun(repo, result.branch, result.oid);
    return json(res, result, 201);
  }
  if (action === 'file' && req.method === 'PUT') {
    const values = await body(req);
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
    changed(repo.name);
    return json(res, { oid });
  }
  if (action === 'issues' && req.method === 'POST') {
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
      const n = nextNumber(repo);
      db.prepare('INSERT INTO issues(number,repo_id,author_id,title,body,created_at) VALUES(?,?,?,?,?,?)')
        .run(n, repo.id, user.id, values.title.trim(), values.body, now());
      deliver(repo, 'issues', n, values.title.trim(), user, [], values.body);
      notifyRepoChange({
        repo,
        actor: user,
        category: 'issue',
        eventType: 'repo_issue_opened',
        title: `仓库「${repo.name}」新增 Issue #${n}：${values.title.trim()}`,
        body: values.body || `${getUserDisplayName(user)} 在「${repo.name}」提出了新 Issue`,
        linkUrl: `/issues/#repo/${encodeURIComponent(repo.name)}/${n}`,
        mentionText: values.body,
        meta: { target: 'repo', number: n },
      });
      return n;
    });
    changed(repo.name);
    return json(res, { number }, 201);
  }
  if (action === 'locks' && req.method === 'POST') {
    const values = await body(req);
    await fileMeta(repo, values.ref || ref, values.path);
    const result = createLock(repo, user, values.path);
    if (!result.created) fail(409, '文件已被以下用户锁定： ' + result.lock.username + '.');
    recordRepoParticipant(repo.id, user.id, 'lock');
    changed(repo.name);
    return json(res, {
      lock: {
        id: result.lock.id,
        path: result.lock.path,
        owner: result.lock.username,
        locked_at: result.lock.locked_at,
      },
    }, 201);
  }
  const unlock = action.match(/^locks\/([a-f0-9-]+)\/unlock$/);
  if (unlock && req.method === 'POST') {
    const values = await body(req);
    const lock = releaseLock(repo, user, unlock[1], values.force);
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
    changed(repo.name);
    return json(res, {
      lock: {
        id: lock.id,
        path: lock.path,
        owner: lock.username,
        locked_at: lock.locked_at,
      },
    });
  }
  if (action === 'locks' && req.method === 'GET') {
    return json(res, {
      locks: lockList(repo, {}).map(l => ({
        id: l.id,
        path: l.path,
        owner: l.username,
        locked_at: l.locked_at,
      })),
    });
  }
  if (action === 'preferences' && req.method === 'POST') {
    const values = await body(req);
    if (!['star', 'watch'].includes(values.kind)) fail(400, '偏好设置无效。');
    if (values.enabled) {
      db.prepare('INSERT OR IGNORE INTO preferences(user_id,repo_id,kind) VALUES(?,?,?)').run(user.id, repo.id, values.kind);
    } else {
      db.prepare('DELETE FROM preferences WHERE user_id=? AND repo_id=? AND kind=?').run(user.id, repo.id, values.kind);
    }
    return json(res, { ok: true });
  }

  fail(404, '找不到该 API 接口。');
}
