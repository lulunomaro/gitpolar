import { createHash } from 'node:crypto';
import { mkdir, link, copyFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { constants } from 'node:fs';
import { db, repository } from './store.mjs';
import { git, branches, ZERO, createRepository, repoPath } from './git.mjs';
import { resolveForkRepoGroup } from './repo-groups.mjs';
import { objectPath } from './lfs.mjs';
import { fail } from './auth.mjs';
import { getUserDisplayName, notifyRepoChange, recordRepoParticipant } from './notifications.mjs';

export const rootId = (repo) =>
  db.prepare('SELECT root_id FROM repo_forks WHERE repo_id=?').get(repo.id)?.root_id || repo.id;
export function forkNetwork(repo) {
  return db
    .prepare(
      `SELECT r.id,r.name,u.username AS owner,p.name AS parent FROM repos r JOIN users u ON u.id=r.creator_id LEFT JOIN repo_forks f ON f.repo_id=r.id LEFT JOIN repos p ON p.id=f.parent_id WHERE r.status='ready' AND (r.id=? OR f.root_id=?) ORDER BY r.created_at`,
    )
    .all(rootId(repo), rootId(repo));
}
export async function copyLfs(source, target) {
  if (source.id === target.id) return;
  const missing = db
    .prepare(
      `SELECT s.oid,s.size FROM lfs_objects s WHERE s.repo_id=? AND s.complete=1 AND NOT EXISTS (SELECT 1 FROM lfs_objects t WHERE t.repo_id=? AND t.oid=s.oid AND t.complete=1)`,
    )
    .all(source.id, target.id);
  for (const { oid, size } of missing) {
    const from = objectPath(source, oid),
      to = objectPath(target, oid);
    await mkdir(dirname(to), { recursive: true });
    try {
      await link(from, to);
    } catch (e) {
      if (['EXDEV', 'ENOTSUP', 'EPERM'].includes(e.code)) {
        try {
          await copyFile(from, to, constants.COPYFILE_EXCL);
        } catch (copy) {
          if (copy.code !== 'EEXIST') throw copy;
        }
      } else if (e.code !== 'EEXIST') throw e;
    }
    if ((await stat(to)).size !== size) fail(409, '派生仓库中的 LFS 对象大小不正确。');
    db.prepare(
      'INSERT INTO lfs_objects(repo_id,oid,size,complete) VALUES(?,?,?,1) ON CONFLICT(repo_id,oid) DO UPDATE SET size=excluded.size,complete=1',
    ).run(target.id, oid, size);
  }
}
export async function forkRepository(source, user, name, requestedGroup) {
  if (source.kind === 'album') fail(409, '请提交相册合并请求，为此相册贡献内容。');
  const group = resolveForkRepoGroup(user, source, requestedGroup);
  await createRepository(
    user,
    { name, description: source.description, initialize: false, group },
    async (target) => {
      await git(target.name, [
        'fetch',
        '--no-write-fetch-head',
        '--no-tags',
        repoPath(source.name),
        '+refs/heads/*:refs/heads/*',
        '+refs/tags/*:refs/tags/*',
      ]);
      const head = (await git(source.name, ['symbolic-ref', 'HEAD'])).trim();
      await git(target.name, ['symbolic-ref', 'HEAD', head]);
      await copyLfs(source, target);
      db.prepare('INSERT INTO repo_forks(repo_id,parent_id,root_id) VALUES(?,?,?)').run(
        target.id,
        source.id,
        rootId(source),
      );
    },
  );
  const created = repository(name);
  if (!created) return created;
  recordRepoParticipant(created.id, user.id, 'creator');
  notifyRepoChange({
    repo: source,
    actor: user,
    eventType: 'repo_forked',
    title: `仓库「${source.name}」被派生为「${created.name}」`,
    body: `${getUserDisplayName(user)} 创建了派生仓库「${created.name}」`,
    linkUrl: `/#/repos/${encodeURIComponent(created.name)}`,
    meta: { forkRepo: created.name },
  });
  const { group_name: groupName = '', ...rest } = created;
  return { ...rest, group: groupName };
}

// Two tabs preparing the same contribution should share the fork creation (including its LFS copy).
const preparingForks = new Map();
async function personalFork(source,user) {
  const root = rootId(source), key = `${root}:${user.id}`;
  if (preparingForks.has(key)) return preparingForks.get(key);
  const prepare = async () => {
    const existing = db.prepare(`SELECT r.* FROM repos r JOIN repo_forks f ON f.repo_id=r.id
      WHERE r.status='ready' AND r.creator_id=? AND r.id<>? AND f.root_id=?
      ORDER BY (f.parent_id=?) DESC,r.created_at,r.id LIMIT 1`).get(user.id,source.id,root,source.id);
    if (existing) return existing;
    for (let index = 1; ; index++) {
      const suffix = `-u${user.id}` + (index === 1 ? '' : `-${index}`);
      const name = Array.from(source.name).slice(0,48-suffix.length).join('') + suffix;
      const taken = db.prepare('SELECT status,creator_id FROM repos WHERE name=?').get(name);
      if (!taken) return forkRepository(source,user,name);
      if (taken.status === 'creating' && taken.creator_id === user.id) fail(409,'派生仓库正在创建，请稍后重试。');
    }
  };
  const work = prepare();
  preparingForks.set(key,work);
  try { return await work; } finally { preparingForks.delete(key); }
}

export async function prepareContribution(target,user,{base,expectedHead}) {
  if (target.kind === 'album') fail(409,'请使用相册投稿。');
  const tip = (await branches(target)).find(b => b.name === base);
  if (!tip || tip.oid !== expectedHead) fail(409,'上游分支已更新或尚未初始化，请刷新后再投稿。');
  // Prefer the member's existing open PR, even when its fork or branch was named manually.
  const open = db.prepare(`SELECT p.number,p.head,r.name FROM code_pulls p JOIN repos r ON r.id=p.source_id
    WHERE p.repo_id=? AND p.base=? AND p.author_id=? AND r.creator_id=? AND r.id<>? AND r.status='ready' AND p.state='open'
    ORDER BY p.updated_at DESC,p.number DESC LIMIT 1`).get(target.id,base,user.id,user.id,target.id);
  if (open) {
    const head = (await branches(repository(open.name))).find(b => b.name === open.head);
    if (!head) fail(409,`投稿 #${open.number} 的源分支已删除，请先处理该投稿。`);
    return {name:open.name,branch:open.head,expectedHead:head.oid,pull:open.number};
  }
  const fork = await personalFork(target,user);
  // Retrying an unfinished upload reuses its topic branch. A completed review starts a fresh one.
  const last = db.prepare('SELECT max(number) AS n FROM code_pulls WHERE repo_id=? AND source_id=? AND base=?').get(target.id,fork.id,base).n;
  const key = createHash('sha256').update(JSON.stringify([target.id,base,tip.oid,last])).digest('hex').slice(0,16);
  const branch = `uploads/${target.name}/${key}`;
  let head = (await branches(fork)).find(b => b.name === branch);
  if (!head) {
    await git(fork.name,['fetch','--no-tags','--no-write-fetch-head',repoPath(target.name),tip.oid]);
    await copyLfs(target,fork);
    // Never reset a branch another request has prepared or advanced.
    await git(fork.name,['update-ref','refs/heads/'+branch,tip.oid,ZERO],{result:true});
    head = (await branches(fork)).find(b => b.name === branch);
    if (!head) fail(409,'无法创建投稿分支，请检查派生仓库的分支名称。');
  }
  return {name:fork.name,branch,expectedHead:head.oid,pull:null};
}
