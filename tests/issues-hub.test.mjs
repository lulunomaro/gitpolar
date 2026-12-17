import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-issues-hub-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    execArgv: [],
    silent: true,
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let errors = '';
  child.stderr.on('data', b => { errors += b; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.send('stop');
    else if (child.exitCode === null) child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    exited.then(() => { throw new Error(errors || 'fixture exited early'); }),
  ]);

  const cookies = {};
  async function call(user, path, { method = 'GET', data, status = 200 } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    return { status: res.status, headers: res.headers, value };
  }

  return { dir, origin, call, cookies };
}

test('standalone Issue hub lets everyone (admin, writer, reader, personalOnly) file & discuss website and repo issues with proper auth', { timeout: 60000 }, async t => {
  const { dir, origin, call } = await startFixture(t);
  const password = 'issue-hub-test-password';

  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '站长', password }, status: 201 });
  for (const [username, name, role] of [
    ['writer1', '开发甲', 'writer'],
    ['reader1', '队员乙', 'reader'],
    ['guest1', '个人用户丙', 'reader'],
  ]) {
    await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 });
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Mark guest1 as personalOnly workspace account
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const guestId = db.prepare('SELECT id FROM users WHERE username=?').get('guest1').id;
    db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)')
      .run(guestId, 'ou_guest_personal_1', 'tenant_guest_1', new Date().toISOString());
  } finally {
    db.close();
  }

  // Create two code repositories and one album repository (albums must stay excluded from Issue Hub)
  await call('admin', '/api/repos', { method: 'POST', data: { name: 'robot-ctrl', description: '电控代码库' }, status: 201 });
  await call('admin', '/api/repos', { method: 'POST', data: { name: 'vision-algo', description: '视觉算法库' }, status: 201 });
  await call('admin', '/api/repos', { method: 'POST', data: { name: 'team-album', description: '内部活动相册', kind: 'album' }, status: 201 });
  // Seed a historical issue inside the album repo to verify it never leaks into /api/issue-hub
  await call('admin', '/api/repos/team-album/issues', { method: 'POST', data: { title: '相册内部备注', body: '不应泄漏到个人账号 Issue 中心' }, status: 201 });

  // Static /issues/ assets served with strict CSP
  for (const asset of ['/issues/', '/issues/app.js', '/issues/styles.css']) {
    const res = await fetch(origin + asset);
    assert.equal(res.status, 200, asset);
    if (asset === '/issues/') {
      assert.match(res.headers.get('content-security-policy'), /style-src 'self'/);
    }
  }

  // Unauthenticated request rejected with 401
  await call(null, '/api/issue-hub', { status: 401 });

  // personalOnly user gets session capabilities.issues === true and can browse issue hub + repos list
  const guestSession = (await call('guest1', '/api/session')).value;
  assert.equal(guestSession.user.personalOnly, true);
  assert.equal(guestSession.capabilities.issues, true);

  // personalOnly user creates a Website Issue
  const siteIssue1 = (await call('guest1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'site', category: 'ui', title: '顶部搜索框深色模式错位', body: '在采购页面深色模式下输入框未与图标对齐。' },
    status: 201,
  })).value.issue;
  assert.equal(siteIssue1.target, 'site');
  assert.equal(siteIssue1.number, 1);
  assert.equal(siteIssue1.category, 'ui');
  assert.equal(siteIssue1.author, 'guest1');
  assert.equal(siteIssue1.canEdit, true);

  // reader creates a Repository Issue via /api/issue-hub targeting robot-ctrl
  const repoIssue1 = (await call('reader1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'repo', repo: 'robot-ctrl', title: 'CAN 总线超时偶发丢帧', body: '云台俯仰轴高负载时偶发 10ms 超时。' },
    status: 201,
  })).value.issue;
  assert.equal(repoIssue1.target, 'repo');
  assert.equal(repoIssue1.repo, 'robot-ctrl');
  assert.equal(repoIssue1.number, 1);
  assert.equal(repoIssue1.author, 'reader1');

  // reader can ALSO create a repo issue directly via POST /api/repos/:repo/issues
  const directRepoIssue = (await call('reader1', '/api/repos/vision-algo/issues', {
    method: 'POST',
    data: { title: '装甲板灯条曝光过亮', body: '夜间场地建议降低曝光。' },
    status: 201,
  })).value;
  assert.equal(directRepoIssue.number, 1);

  // personalOnly user can ALSO submit an issue to any repository
  const guestRepoIssue = (await call('guest1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'repo', repo: 'robot-ctrl', title: 'README 缺少编译环境说明', body: '希望能补齐 ARM GCC 版本要求。' },
    status: 201,
  })).value.issue;
  assert.equal(guestRepoIssue.number, 2);

  // Repo issues submitted via /api/issue-hub sync directly with /api/issues & /api/repos/:name/issues/:n
  const legacyIssues = (await call('writer1', '/api/issues')).value.issues;
  assert.equal(legacyIssues.length, 4); // 3 code repo issues + 1 seeded album repo issue
  const directDetail = (await call('writer1', '/api/repos/robot-ctrl/issues/1')).value;
  assert.equal(directDetail.title, 'CAN 总线超时偶发丢帧');

  // Album repositories and their issues must NOT appear in or be accessible via /api/issue-hub
  const allHub = (await call('reader1', '/api/issue-hub')).value;
  assert.equal(allHub.counts.allOpen, 4);
  assert.equal(allHub.counts.siteOpen, 1);
  assert.equal(allHub.counts.repoOpen, 3);
  assert.deepEqual(allHub.repos.map(r => r.name).sort(), ['robot-ctrl', 'vision-algo']);
  assert.equal(allHub.issues.some(i => i.repo === 'team-album'), false);
  await call('guest1', '/api/issue-hub/repo/team-album/1', { status: 404 });
  await call('guest1', '/api/issue-hub', { method: 'POST', data: { target: 'repo', repo: 'team-album', title: '尝试向相册提单' }, status: 404 });

  const siteOnly = (await call('reader1', '/api/issue-hub?scope=site')).value;
  assert.equal(siteOnly.issues.length, 1);
  assert.equal(siteOnly.issues[0].target, 'site');

  const robotOnly = (await call('reader1', '/api/issue-hub?repo=robot-ctrl')).value;
  assert.equal(robotOnly.issues.length, 2);

  const searchHit = (await call('reader1', '/api/issue-hub?q=CAN')).value;
  assert.equal(searchHit.issues.length, 1);
  assert.equal(searchHit.issues[0].title, 'CAN 总线超时偶发丢帧');

  const mineGuest = (await call('guest1', '/api/issue-hub?mine=1')).value;
  assert.equal(mineGuest.issues.length, 2);

  // Everyone can comment on Website Issues and Repo Issues
  const commentedSite = (await call('reader1', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'comment', body: '我也遇到了同样的问题，深色模式很明显。' },
  })).value.issue;
  assert.equal(commentedSite.commentCount, 1);

  const commentedRepo = (await call('guest1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'comment', body: '附带复现日志时间点：20:15。' },
  })).value.issue;
  assert.equal(commentedRepo.commentCount, 1);

  // Authorization checks on Website Issue: non-author non-admin cannot close or edit (403)
  await call('writer1', '/api/issue-hub/site/1', { method: 'POST', data: { action: 'state', state: 'closed' }, status: 403 });
  await call('reader1', '/api/issue-hub/site/1', { method: 'POST', data: { action: 'edit', title: '篡改', body: '' }, status: 403 });

  // Author (guest1) CAN edit their own website issue; Admin CAN close & reopen it
  const editedSite = (await call('guest1', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'edit', title: '顶部搜索框深色模式错位（已补充截图）', body: '采购页深色模式', category: 'bug' },
  })).value.issue;
  assert.equal(editedSite.category, 'bug');
  assert.equal(editedSite.title, '顶部搜索框深色模式错位（已补充截图）');

  const closedSite = (await call('admin', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'state', state: 'closed', body: '已修复并部署。' },
  })).value.issue;
  assert.equal(closedSite.state, 'closed');
  assert.equal(closedSite.commentCount, 2); // closing note recorded atomically as comment
  const closedAtBefore = closedSite.closedAt;
  const postCountBefore = closedSite.posts.length;

  // Idempotent second close must NOT add duplicate closed event or overwrite closedBy/closedAt
  const closedSiteAgain = (await call('guest1', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'state', state: 'closed' },
  })).value.issue;
  assert.equal(closedSiteAgain.closedAt, closedAtBefore);
  assert.equal(closedSiteAgain.closedBy, 'admin');
  assert.equal(closedSiteAgain.posts.length, postCountBefore);

  // Optimistic concurrency conflict (409) when editing with stale expectedUpdatedAt
  await call('admin', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'edit', title: '过期编辑', body: '', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
    status: 409,
  });

  // Authorization checks on Repo Issue:
  // guest1 cannot close reader1's repo issue (403), nor modify repo metadata (403)
  await call('guest1', '/api/issue-hub/repo/robot-ctrl/1', { method: 'POST', data: { action: 'state', state: 'closed' }, status: 403 });
  await call('reader1', '/api/issue-hub/repo/robot-ctrl/1', { method: 'POST', data: { action: 'metadata', labels: [], assignees: [] }, status: 403 });
  // reader1 CAN atomically comment & close their own repo issue in one request
  const closedRepo = (await call('reader1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'state', state: 'closed', body: '现场重测后确认已恢复。' },
  })).value.issue;
  assert.equal(closedRepo.state, 'closed');
  assert.equal(closedRepo.commentCount, 2);
  const repoPostsBefore = closedRepo.posts.length;
  // Idempotent second close on repo issue adds no duplicate closed event
  const closedRepoAgain = (await call('writer1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'state', state: 'closed' },
  })).value.issue;
  assert.equal(closedRepoAgain.posts.length, repoPostsBefore);

  // Optimistic concurrency conflict (409) on repo issue edit
  await call('writer1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'edit', title: '过期编辑', body: '', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
    status: 409,
  });

  // /api/issues updated timestamp reflects latest comment/activity, matching /api/issue-hub
  const legacyAfter = (await call('writer1', '/api/issues')).value.issues.find(x => x.repo === 'robot-ctrl' && x.id === 1);
  assert.equal(legacyAfter.updated, closedRepo.updatedAt);

  // writer1 CAN reopen and set labels/assignees
  const createdLabel = (await call('writer1', '/api/repos/robot-ctrl/labels', {
    method: 'POST',
    data: { name: 'bug', color: 'd73a4a' },
    status: 201,
  })).value;
  const metaUpdated = (await call('writer1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'metadata', labels: [createdLabel.id], assignees: ['writer1'] },
  })).value.issue;
  assert.deepEqual(metaUpdated.labels.map(l => l.name), ['bug']);
  assert.deepEqual(metaUpdated.assignees, ['writer1']);

  // Feishu team member with a personal_workspaces row stays in `members` list
  const db2 = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const writerId = db2.prepare('SELECT id FROM users WHERE username=?').get('writer1').id;
    const nowIso = new Date().toISOString();
    db2.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)')
      .run('ou_writer_team_1', 'tenant_team_1', writerId, nowIso);
    db2.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)')
      .run(writerId, 'ou_writer_team_1', 'tenant_team_1', nowIso);
  } finally {
    db2.close();
  }
  const detailWithFeishuTeam = (await call('admin', '/api/issue-hub/repo/robot-ctrl/1')).value.issue;
  assert.ok(detailWithFeishuTeam.members.includes('writer1'), 'Feishu team member with personal_workspaces must stay in members');
  assert.equal(detailWithFeishuTeam.members.includes('guest1'), false, 'personalOnly user must not appear in team members');

  // Validation checks
  await call('guest1', '/api/issue-hub', { method: 'POST', data: { target: 'unknown', title: 'x' }, status: 400 });
  await call('guest1', '/api/issue-hub', { method: 'POST', data: { target: 'site', title: '   ' }, status: 400 });
  await call('guest1', '/api/issue-hub', { method: 'POST', data: { target: 'repo', repo: 'nonexistent-repo', title: 'x' }, status: 404 });

  // Issue Completion Status marking, permissions, timeline events & ?completion= filtering
  assert.equal(siteIssue1.completion, 'todo');
  assert.equal(repoIssue1.completion, 'todo');

  // Non-author non-admin cannot mark completion on site issue (403); non-author guest cannot mark completion on reader1's repo issue (403)
  await call('reader1', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'completion', completion: 'done' },
    status: 403,
  });
  await call('guest1', '/api/issue-hub/repo/robot-ctrl/1', {
    method: 'POST',
    data: { action: 'completion', completion: 'done' },
    status: 403,
  });
  await call('admin', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'completion', completion: 'invalid_state' },
    status: 400,
  });

  // Reopen site #1 while marking in_progress, then mark done
  const reopenedInProgress = (await call('admin', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'completion', completion: 'in_progress', reopen: true, body: '正在排查深色模式样式。' },
  })).value.issue;
  assert.equal(reopenedInProgress.state, 'open');
  assert.equal(reopenedInProgress.completion, 'in_progress');
  assert.equal(reopenedInProgress.completionLabel, '处理中');
  assert.equal(reopenedInProgress.completedAt, null);

  const markedDoneSite = (await call('admin', '/api/issue-hub/site/1', {
    method: 'POST',
    data: { action: 'completion', completion: 'done', body: '已完成修复并上线。' },
  })).value.issue;
  assert.equal(markedDoneSite.completion, 'done');
  assert.equal(markedDoneSite.completionLabel, '已完成');
  assert.ok(markedDoneSite.completedAt);
  assert.equal(markedDoneSite.completedBy, 'admin');
  assert.ok(markedDoneSite.posts.some(p => p.event === 'completion' && p.body === '已完成'));

  // Collaborator (writer1) marks repo issue completion via /api/repos/:repo/issues/:n
  const markedDoneRepo = (await call('writer1', '/api/repos/robot-ctrl/issues/2', {
    method: 'POST',
    data: { action: 'completion', completion: 'done' },
  })).value;
  assert.equal(markedDoneRepo.completion, 'done');
  assert.equal(markedDoneRepo.completedBy, 'writer1');

  // Filter /api/issue-hub by ?completion=done and verify completionCounts
  const doneHub = (await call('reader1', '/api/issue-hub?state=all&completion=done')).value;
  assert.equal(doneHub.issues.length, 2);
  assert.ok(doneHub.issues.every(item => item.completion === 'done'));
  assert.equal(doneHub.completionCounts.done, 2);
  assert.ok(Array.isArray(doneHub.completionStates) && doneHub.completionStates.length === 4);
});
