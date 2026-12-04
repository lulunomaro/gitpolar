import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('existing Gitpolar commits show the current Feishu name and keep their Git author', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-commit-author-'));
  process.env.DATA_DIR = directory;
  await import('../backend/feishu.mjs');
  const { db, getUser, now } = await import('../backend/store.mjs');
  const { createRepository, browse, describe, history, commitInfo, git } = await import('../backend/git.mjs');
  t.after(async () => { db.close(); await rm(directory, {recursive:true, force:true, maxRetries:3}); });
  const login = 'fs-0123456789abcdef0012';
  const id = Number(db.prepare("INSERT INTO users(username,display_name,role,created_at) VALUES(?,?,'writer',?)")
    .run(login, '显示名甲', now()).lastInsertRowid);
  const repo = await createRepository(getUser(id), {name:'author-fixture'});
  const readHead = () => browse(repo, 'main');
  const old = (await readHead()).commit;
  assert.equal(old.authorName, login);
  db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('fixture-open','test',id,now());
  const detail = await readHead();
  for (const c of [detail.commit, detail.entries[0].lastCommit, (await describe(repo,id)).commit, (await history(repo,'main')).commits[0]]) {
    assert.equal(c.author, login);
    assert.equal(c.authorName, '显示名甲');
    assert.equal(c.oid, old.oid);
  }
  db.prepare('UPDATE users SET display_name=? WHERE id=?').run('显示名乙',id);
  assert.equal((await readHead()).commit.authorName, '显示名乙');
  const tree = (await git(repo.name, ['rev-parse','HEAD^{tree}'])).trim();
  const oid = (await git(repo.name, ['commit-tree',tree,'-p',old.oid], {input:'外部提交\n', env:{
    GIT_AUTHOR_NAME:login, GIT_AUTHOR_EMAIL:'other@example.org', GIT_COMMITTER_NAME:'External', GIT_COMMITTER_EMAIL:'other@example.org'
  }})).trim();
  assert.equal((await commitInfo(repo,oid)).authorName, login);
});
