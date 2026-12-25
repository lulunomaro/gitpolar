import { db, repository, now } from './store.mjs';
import { fail } from './auth.mjs';
import { git, branches, repoPath, ZERO, canWriteRepository } from './git.mjs';
import { copyLfs, rootId } from './forks.mjs';
import { canManage, field, thread, post, nextNumber, transaction, deliver } from './collab-store.mjs';
import { snapshot as fileSnapshot } from './snapshot.mjs';
import { externalIntegration, checkResolutionCoverage, isAncestor } from './pull-integration.mjs';
import { getUserDisplayName, notifyRepoChange } from './notifications.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveCodePullAutoApprover,
} from './auto-approval.mjs';

const selectPull = `SELECT p.*,s.name AS source,r.name AS repo,u.username AS author,p.created_at AS createdAt,p.updated_at AS updatedAt FROM code_pulls p JOIN repos s ON s.id=p.source_id JOIN repos r ON r.id=p.repo_id JOIN users u ON u.id=p.author_id`;
const byNumber = (repo, number) =>
  db.prepare(selectPull + ' WHERE p.repo_id=? AND number=?').get(repo.id, number);
export async function listPulls(repo) {
  const rows = () => db.prepare(selectPull + " WHERE r.status='ready'" + (repo ? ' AND r.id=?' : '') +
    ' ORDER BY p.updated_at DESC').all(...(repo ? [repo.id] : []));
  const pulls = rows(), targets = new Map();
  for (const pr of pulls.filter(p => p.state === 'open')) {
    if (!targets.has(pr.repo)) targets.set(pr.repo, await branches({name: pr.repo}));
    const refs = targets.get(pr.repo);
    const tip = refs.find(b => b.name === pr.base)?.oid;
    if (tip && tip !== pr.base_oid) await withPull({id: pr.repo_id}, pr.number,
      () => snapshot(repository(pr.repo), pr.number));
  }
  return rows();
}
const refName = (branch) => 'refs/heads/' + branch;
const guard = new Map();
async function withPull(repo, number, fn) {
  const key = repo.id + ':' + number;
  const running = (guard.get(key) || Promise.resolve()).catch(() => {}).then(fn);
  guard.set(key, running);
  try { return await running; }
  finally { if (guard.get(key) === running) guard.delete(key); }
}
async function liveTips(repo, source, base, head) {
  const target = await branches(repo);
  const incoming = repo.id === source.id ? target : await branches(source);
  const baseOid = target.find((b) => b.name === base)?.oid,
    headOid = incoming.find((b) => b.name === head)?.oid;
  if (baseOid && headOid && source.id !== repo.id)
    await git(repo.name, [
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      repoPath(source.name),
      headOid,
    ]);
  return { baseOid, headOid };
}
export async function createPull(repo, user, v) {
  const source = repository(v.source || repo.name);
  if (!source || repo.kind === 'album' || rootId(source) !== rootId(repo))
    fail(400, '请选择同一派生仓库网络中的源仓库。');
  if (!canWriteRepository(source,user)) fail(403, '只能从有写权限的源仓库发起合并请求。');
  const title = field(v.title, 160, '标题'),
    text = field(v.body ?? '', 6000, '描述', false);
  if (source.id === repo.id && v.base === v.head) fail(400, '请选择两个不同的分支。');
  const tips = await liveTips(repo, source, v.base, v.head);
  if (!tips.baseOid || !tips.headOid) fail(404, '所选分支不存在。');
  const { baseOid, headOid } = tips;
  if (v.expectedHead !== undefined && v.expectedHead !== headOid) fail(409, '源分支已更新，请核对最新提交后再发起 PR。');
  if (!(await git(repo.name, ['merge-base', baseOid, headOid], { allowFailure: true })).trim())
    fail(409, '两个分支没有共同的提交历史。');
  if (
    (await git(repo.name, ['merge-base', '--is-ancestor', headOid, baseOid], { result: true })).code ===
    0
  )
    fail(409, '目标分支已包含这些提交。');
  const {number, created} = transaction(() => {
    const existing = db.prepare("SELECT number FROM code_pulls WHERE repo_id=? AND source_id=? AND base=? AND head=? AND state='open'")
      .get(repo.id, source.id, v.base, v.head);
    if (existing) {
      if (v.reuse === true) return {number:existing.number, created:false};
      fail(409, '这两个分支之间已有未关闭的合并请求。');
    }
    const n = nextNumber(repo),
      stamp = now();
    db.prepare(
      'INSERT INTO code_pulls(repo_id,number,source_id,base,head,author_id,title,body,base_oid,head_oid,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(repo.id, n, source.id, v.base, v.head, user.id, title, text, baseOid, headOid, stamp, stamp);
    deliver(repo, 'pulls', n, title, user, [], text);
    notifyRepoChange({
      repo,
      actor: user,
      eventType: 'repo_pr_opened',
      title: `仓库「${repo.name}」收到合并请求 #${n}：${title}`,
      body: `${getUserDisplayName(user)} 请求将 ${source.name}:${v.head} 合并到 ${v.base}${text ? ' · ' + text : ''}`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/pulls/${n}`,
      mentionText: text,
      meta: { number: n, source: source.name, base: v.base, head: v.head },
    });
    return {number:n, created:true};
  });
  if (!created) return byNumber(repo, number);
  await pinTips(repo, number, tips);
  await git(repo.name, ['update-ref', prefix(number) + 'opened-base', baseOid, ZERO]);
  const createdPr = byNumber(repo, number);
  const autoApprover = resolveCodePullAutoApprover({ repo, authorId: user.id });
  if (autoApprover?.user?.id && autoApprover.user.id !== user.id) {
    try {
      const autoNote = formatAutoApprovalNote(autoApprover.note, '已按个人自动审批规则评审通过');
      await actOnPull(repo, autoApprover.user, number, 'approve', {
        headOid: createdPr.head_oid,
        body: autoNote,
      });
    } catch (err) {
      // 自动评审失败时不阻断合并请求创建。
      console.warn(`[auto-approval] code pull #${number} auto-approve skipped:`, err?.message || err);
    }
  }
  return byNumber(repo, number);
}
const prefix = (n) => 'refs/gitpolar/pulls/' + n + '/';
async function pinTips(repo, n, { headOid, baseOid }) {
  await git(repo.name, ['update-ref', '--stdin'], {
    input: `update ${prefix(n)}head ${headOid}\nupdate ${prefix(n)}base ${baseOid}\n`,
  });
}
async function snapshot(repo, number) {
  const pr = byNumber(repo, number);
  if (!pr) fail(404, '找不到该合并请求。');
  // The Git transaction also records its decision so a restart between Git and SQLite is recoverable.
  if (pr.state === 'open') {
    const marker = (
      await git(repo.name, ['rev-parse', '--verify', '--quiet', prefix(number) + 'merged'], {
        allowFailure: true,
      })
    ).trim();
    if (marker) {
      const [base, head] = (await git(repo.name, ['rev-parse', prefix(number) + 'base', prefix(number) + 'head'])).trim().split('\n');
      return finishRecorded(repo, pr, marker, base, head);
    }
    const source = repository(pr.source);
    const tips = await liveTips(repo, source, pr.base, pr.head);
    const decision = await externalIntegration(repo, pr, tips.baseOid, tips.headOid || pr.head_oid);
    if (decision) {
      const r = prefix(number);
      const verifyHead = source.id === repo.id ? `verify ${refName(pr.head)} ${tips.headOid || ZERO}\n` : '';
      await git(repo.name, ['update-ref', '--stdin'], {input:
        `verify ${refName(pr.base)} ${tips.baseOid}\n` + verifyHead +
        `update ${r}base ${decision.base}\nupdate ${r}head ${decision.head}\ncreate ${r}merged ${decision.merged}\n`
      }).catch(() => fail(409, '核对合并时分支发生变化，请刷新合并请求。'));
      return finishRecorded(repo, pr, decision.merged, decision.base, decision.head);
    }
    if (!tips.baseOid || !tips.headOid) return { ...pr, branchesPresent: false };
    if (tips.baseOid !== pr.base_oid || tips.headOid !== pr.head_oid) {
      await pinTips(repo, number, tips);
      db.prepare("UPDATE code_pulls SET base_oid=?,head_oid=? WHERE id=? AND state='open'").run(
        tips.baseOid,
        tips.headOid,
        pr.id,
      );
    }
    return { ...pr, base_oid: tips.baseOid, head_oid: tips.headOid, branchesPresent: true };
  }
  return { ...pr, branchesPresent: true };
}
function finishRecorded(repo, pr, merged, base, head) {
  db.prepare("UPDATE code_pulls SET state='merged',merged_oid=?,base_oid=?,head_oid=?,updated_at=? WHERE id=? AND state='open'")
    .run(merged, base, head, now(), pr.id);
  return {...byNumber(repo, pr.number), branchesPresent: true};
}
async function changeList(repo, pr) {
  const ancestor = (
    await git(repo.name, ['merge-base', pr.base_oid, pr.head_oid], { allowFailure: true })
  ).trim();
  if (!ancestor) return { ancestor: null, files: [] };
  const raw = await git(repo.name, [
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--name-status',
    '-z',
    ancestor,
    pr.head_oid,
    '--',
  ]);
  const fields = raw.split('\0'),
    files = [];
  for (let i = 0; i + 1 < fields.length; i += 2) files.push({ status: fields[i], path: fields[i + 1] });
  return { ancestor, files };
}
function reviewStatus(repo, pr) {
  const votes = new Map();
  for (const p of thread(repo, 'pulls', pr.number))
    if (p.oid === pr.head_oid && ['approve', 'changes'].includes(p.event)) votes.set(p.author, p.event);
  return {
    approved: [...votes.values()].includes('approve'),
    changes: [...votes.values()].includes('changes'),
    required: Boolean(
      db.prepare('SELECT require_review FROM repo_rules WHERE repo_id=?').get(repo.id)?.require_review,
    ),
  };
}
export async function pullDetail(repo, n, path) {
  const pr = await withPull(repo, n, () => snapshot(repo, n)),
    { ancestor, files } = await changeList(repo, pr);
  const commits = ancestor
    ? (await git(repo.name, ['log', '--format=%H%x00%an%x00%s', '-100', ancestor + '..' + pr.head_oid]))
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [oid, author, title] = line.split('\0');
          return { oid, author, title };
        })
    : [];
  let patch = null;
  if (path) {
    if (!files.some((f) => f.path === path)) fail(404, '找不到已更改的文件。');
    const diff = await git(
      repo.name,
      [
        '--literal-pathspecs',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        ancestor,
        pr.head_oid,
        '--',
        path,
      ],
      { max: 2 * 1024 * 1024 },
    ).catch((e) => {
      if (e.code === 'GIT_OUTPUT_LIMIT') return '差异内容超出页面显示上限。';
      throw e;
    });
    patch = diff.slice(0, 120000) + (diff.length > 120000 ? '\n… 差异内容已截断' : '');
  }
  return {
    ...pr,
    files,
    commits,
    patch,
    reviews: reviewStatus(repo, pr),
    posts: thread(repo, 'pulls', n),
  };
}
async function merge(repo, user, pr, values, manual = false) {
  if (!pr.branchesPresent || values.headOid !== pr.head_oid || values.baseOid !== pr.base_oid)
    fail(409, '分支已有更新，请刷新并评审新版本。');
  if (await isAncestor(repo, pr.head_oid, pr.base_oid)) fail(409, '目标分支已包含此版本。');
  if (!(await git(repo.name, ['merge-base', pr.base_oid, pr.head_oid], {allowFailure: true})).trim())
    fail(409, '两个分支的历史已分离，请刷新合并请求。');
  const reviews = reviewStatus(repo, pr);
  if (reviews.changes || (reviews.required && !reviews.approved))
    fail(409, '当前版本需要获得评审通过。');
  let tree, resolution;
  if (manual) {
    const selected = (await branches(repo)).find((b) => b.name === values.resolutionBranch);
    if (!selected || selected.oid !== values.resolutionOid)
      fail(409, '冲突解决分支已更新，请重新检查保存的结果。');
    resolution = selected.oid;
    if (selected.name === pr.base || resolution === pr.base_oid)
      fail(409, '请选择已提交合图结果的独立分支。');
    if (!await isAncestor(repo, pr.base_oid, resolution))
      fail(409, '请将目标分支的最新修改合入结果分支，再确认合图。');
    await checkResolutionCoverage(repo, pr.base_oid, pr.head_oid, resolution);
    tree = (await git(repo.name, ['rev-parse', resolution + '^{tree}'])).trim();
  } else {
    const merged = await git(repo.name, ['merge-tree', '--write-tree', pr.base_oid, pr.head_oid], {
      result: true,
    });
    if (merged.code !== 0)
      fail(
        409,
        '存在合并冲突。请在源分支中解决冲突，或选择已手动解决冲突的装配体。',
      );
    tree = merged.output.trim().split('\n')[0];
  }
  const source = repository(pr.source);
  const paths = new Set(
    (await git(repo.name, ['diff', '--no-renames', '--name-only', '-z', pr.base_oid, tree])).split('\0'),
  );
  const env = {
    GIT_AUTHOR_NAME: user.username,
    GIT_COMMITTER_NAME: user.username,
    GIT_AUTHOR_EMAIL: user.username + '@gitpolar.local',
    GIT_COMMITTER_EMAIL: user.username + '@gitpolar.local',
  };
  const commit = (
    await git(
      repo.name,
      [
        'commit-tree',
        tree,
        '-p',
        pr.base_oid,
        '-p',
        pr.head_oid,
        ...(resolution && ![pr.base_oid, pr.head_oid].includes(resolution) ? ['-p', resolution] : []),
      ],
      { env, input: `合并来自 ${pr.source}/${pr.head} 的请求 #${pr.number}\n\n${pr.title}\n` },
    )
  ).trim();
  await copyLfs(source, repo);
  const missing = (await fileSnapshot(repo, commit)).files.find(file => file.lfs && !file.available);
  if (missing) fail(409, `缺少 ${missing.path} 的 LFS 原文件。请补传图纸后重试。`);
  if (source.id !== repo.id && (await liveTips(repo, source, pr.base, pr.head))?.headOid !== pr.head_oid)
    fail(409, '源分支已更新。');
  const verify = source.id === repo.id ? `verify ${refName(pr.head)} ${pr.head_oid}\n` : '';
  const guardResolution =
    manual &&
    values.resolutionBranch !== pr.base &&
    !(source.id === repo.id && values.resolutionBranch === pr.head)
      ? `verify ${refName(values.resolutionBranch)} ${resolution}\n`
      : '';
  const input = `${verify}${guardResolution}update ${refName(pr.base)} ${commit} ${pr.base_oid}\ncreate ${prefix(pr.number)}merged ${commit}\n`;
  const locked = db
    .prepare('SELECT path FROM locks WHERE repo_id=? AND owner_id<>?')
    .all(repo.id, user.id)
    .find((l) => paths.has(l.path));
  if (locked) fail(409, '文件已被其他成员锁定： ' + locked.path);
  await git(repo.name, ['update-ref', '--stdin'], { input }).catch(() =>
    fail(409, '合并期间分支发生变化，请刷新后重试。'),
  );
  db.prepare("UPDATE code_pulls SET state='merged',merged_oid=? WHERE id=?").run(commit, pr.id);
}
export async function actOnPull(repo, user, n, action, v) {
  return withPull(repo, n, async () => {
    const pr = await snapshot(repo, n);
    if (['merge', 'resolve'].includes(action) && pr.state === 'merged') return pr;
    const text = field(v.body ?? '', 6000, '评论', action === 'resolve');
    let path = null,
      line = null;
    if (v.path != null) {
      path = field(v.path, 1000, '文件路径');
      line = v.line ?? null;
      if (
        action !== 'comment' ||
        v.headOid !== pr.head_oid ||
        !(await changeList(repo, pr)).files.some((f) => f.path === path) ||
        (line !== null && (!Number.isSafeInteger(line) || line < 1))
      )
        fail(409, '请刷新并选择一个有更改的文件。');
    }
    if (action === 'reopen') {
      if (pr.state !== 'closed' || (user.id !== pr.author_id && user.role === 'reader'))
        fail(409, '此请求无法重新打开。');
      if (
        db
          .prepare(
            "SELECT 1 FROM code_pulls WHERE repo_id=? AND source_id=? AND base=? AND head=? AND state='open'",
          )
          .get(repo.id, pr.source_id, pr.base, pr.head)
      )
        fail(409, '已有未关闭的请求。');
      db.prepare("UPDATE code_pulls SET state='open' WHERE id=?").run(pr.id);
    } else if (action === 'comment') {
      field(v.body, 6000, '评论');
    } else {
      if (pr.state !== 'open') fail(409, '此合并请求已关闭或合并。');
      if (['resolve', 'merge'].includes(action)) await merge(repo, user, pr, v, action === 'resolve');
      else if (action === 'close')
        db.prepare("UPDATE code_pulls SET state='closed' WHERE id=?").run(pr.id);
      else if (['approve', 'changes'].includes(action)) {
        if (user.id === pr.author_id) fail(403, '需要由另一位团队成员评审此请求。');
        if (!pr.branchesPresent || pr.head_oid !== v.headOid)
          fail(409, '请刷新后评审当前提交。');
        if (action === 'changes') field(v.body, 6000, '评审意见');
      } else fail(404, '不支持此合并请求操作。');
    }
    post(repo, 'pulls', n, user, action, text, pr.head_oid, path, line);
    db.prepare('UPDATE code_pulls SET updated_at=? WHERE id=?').run(now(), pr.id);
    deliver(repo, 'pulls', n, pr.title, user, [pr.author_id], text);
    const prActionTitle = {
      approve: `仓库「${repo.name}」PR #${n} 评审通过：${pr.title}`,
      changes: `仓库「${repo.name}」PR #${n} 要求修改：${pr.title}`,
      merge: `仓库「${repo.name}」PR #${n} 已合并：${pr.title}`,
      resolve: `仓库「${repo.name}」PR #${n} 已解决冲突并合并：${pr.title}`,
      close: `仓库「${repo.name}」PR #${n} 已关闭：${pr.title}`,
      reopen: `仓库「${repo.name}」PR #${n} 已重新打开：${pr.title}`,
      comment: `仓库「${repo.name}」PR #${n} 有新评论：${pr.title}`,
    }[action] || `仓库「${repo.name}」PR #${n} 有更新：${pr.title}`;
    notifyRepoChange({
      repo,
      actor: user,
      eventType: `repo_pr_${action}`,
      title: prActionTitle,
      body: text ? `${getUserDisplayName(user)}：${text}` : `${getUserDisplayName(user)} 处理了合并请求 #${n}`,
      linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/pulls/${n}`,
      extraRecipients: [pr.author_id],
      mentionText: text,
      meta: { number: n, action },
    });
    return byNumber(repo, n);
  });
}

registerAutoApprovalHandler('code_pull_review', {
  applyPending: async (approver, scopeId, customNote) => {
    const repo = db.prepare("SELECT * FROM repos WHERE id=? AND status='ready' AND kind<>'album'").get(scopeId);
    if (!repo || !canManage(repo, approver) || approver.role === 'reader') {
      return { approvedCount: 0, skippedCount: 0 };
    }
    const requireReview = Boolean(db.prepare('SELECT require_review FROM repo_rules WHERE repo_id=?').get(repo.id)?.require_review);
    if (!requireReview) return { approvedCount: 0, skippedCount: 0 };

    const openPulls = db.prepare("SELECT number, author_id FROM code_pulls WHERE repo_id=? AND state='open' ORDER BY number ASC").all(repo.id);
    const autoNote = formatAutoApprovalNote(customNote, '已按个人自动审批规则评审通过');
    let approvedCount = 0;
    let skippedCount = 0;
    for (const row of openPulls) {
      if (row.author_id === approver.id) continue;
      try {
        const snap = await withPull(repo, row.number, () => snapshot(repo, row.number));
        if (snap.state !== 'open' || !snap.branchesPresent) {
          skippedCount++;
          continue;
        }
        const reviews = reviewStatus(repo, snap);
        if (reviews.approved || reviews.changes) continue;
        await actOnPull(repo, approver, row.number, 'approve', {
          headOid: snap.head_oid,
          body: autoNote,
        });
        approvedCount++;
      } catch (err) {
        console.warn(`[auto-approval] code pull #${row.number} batch approve skipped:`, err?.message || err);
        skippedCount++;
      }
    }
    return { approvedCount, skippedCount };
  },
});
