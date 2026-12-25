import { namespace } from '../config.mjs';
import { repository } from '../store.mjs';
import { HttpError, requireAuth } from '../auth.mjs';
import { git, smartHttp, namePattern, requireRepositoryWrite, ZERO } from '../git.mjs';
import { lfs } from '../lfs.mjs';
import { autoRun, needsPushEvents } from '../ci.mjs';
import { notifyRepoChange } from '../notifications.mjs';

const GIT_REPO_ROUTE_RE = /^\/([a-z0-9][a-z0-9_-]{0,47})\/([^/]+)\.git(\/.*)$/;
const ALLOWED_SMART_HTTP_ENDPOINTS = new Set([
  '/info/refs',
  '/git-upload-pack',
  '/git-receive-pack',
  '/HEAD',
]);

async function dispatchPostPushEffects({ repo, user, pushedRefs, runCi }) {
  const branchUpdates = pushedRefs
    .filter(u => typeof u?.ref === 'string' && u.ref.startsWith('refs/heads/') && u.oldOid !== u.newOid)
    .map(u => ({ name: u.ref.slice('refs/heads/'.length), oldOid: u.oldOid, oid: u.newOid }));
  const updated = branchUpdates.filter(u => u.oid && u.oid !== ZERO);
  const deleted = branchUpdates.filter(u => u.oid === ZERO).map(u => u.name);

  if (updated.length || deleted.length) {
    try {
      const parts = [];
      if (updated.length) parts.push(`更新分支：${updated.map(b => b.name).join('、')}`);
      if (deleted.length) parts.push(`删除分支：${deleted.join('、')}`);
      let latestSubject = '';
      if (updated[0]?.oid) {
        latestSubject = (await git(repo.name, ['log', '-1', '--format=%s', updated[0].oid], { allowFailure: true })).trim();
      }
      const latestMsg = latestSubject ? ` · 最新提交：${latestSubject}` : '';
      notifyRepoChange({
        repo,
        actor: user,
        eventType: 'repo_push',
        title: `仓库「${repo.name}」有新的 Git 推送`,
        body: parts.join('；') + latestMsg,
        linkUrl: `/#/repos/${encodeURIComponent(repo.name)}${updated[0] ? '?ref=' + encodeURIComponent(updated[0].name) : ''}`,
        meta: { branches: updated.map(b => b.name), deletedBranches: deleted },
      });
    } catch (err) {
      console.error('[git-http] Push notification dispatch failed:', err?.message || err);
    }
  }

  if (runCi && updated.length) {
    const results = await Promise.allSettled(updated.map(b => autoRun(repo, b.name, b.oid)));
    for (const item of results) {
      if (item.status === 'rejected') {
        console.error('[git-http] Push CI dispatch failed:', item.reason?.message || item.reason);
      }
    }
  }
}

export async function handleGitHttpRequest(req, res, pathname, url, changed) {
  const match = pathname.match(GIT_REPO_ROUTE_RE);
  if (!match || match[1] !== namespace || !namePattern.test(match[2])) {
    return false;
  }

  const repo = repository(match[2]);
  if (!repo) throw new HttpError(404, '找不到该仓库。');

  const gitAction = match[3];
  if (gitAction.startsWith('/info/lfs/')) {
    await lfs(req, res, repo, gitAction.slice('/info/lfs'.length), url.searchParams, changed);
    return true;
  }

  const write = gitAction === '/git-receive-pack' || url.searchParams.get('service') === 'git-receive-pack';
  const user = requireAuth(req, res, false, false, true);
  if (write) requireRepositoryWrite(repo, user);
  if (!ALLOWED_SMART_HTTP_ENDPOINTS.has(gitAction)) {
    throw new HttpError(404, '不支持此 Git 接口。');
  }

  const isPushPost = write && req.method === 'POST';
  const runCi = Boolean(isPushPost && needsPushEvents(repo));
  await smartHttp(req, res, repo, user, pathname, url.searchParams.toString(), (name, pushedRefs) => {
    changed(name);
    if (isPushPost && Array.isArray(pushedRefs) && pushedRefs.length) {
      dispatchPostPushEffects({ repo, user, pushedRefs, runCi }).catch(err => {
        console.error('[git-http] Post-push background dispatch error:', err?.message || err);
      });
    }
  });
  return true;
}
