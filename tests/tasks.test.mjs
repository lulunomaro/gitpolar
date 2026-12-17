import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-tasks-'));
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
      FEISHU_PROCUREMENT_GROUP_SOURCE: '',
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
    assert.equal(res.status, status, `${user || 'anon'} ${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    return { status: res.status, headers: res.headers, value };
  }

  return { dir, origin, call };
}

test('task center enforces group/leader/admin permissions, separate incomplete/completed buckets, personal/group scopes, and account merge', { timeout: 60000 }, async t => {
  const { dir, origin, call } = await startFixture(t);
  const password = 'tasks-module-password';

  // 1. Setup admin and team users
  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '总管理员', password }, status: 201 });
  const accounts = [
    ['mechlead', '机械组长甲', 'writer'],
    ['mechm1', '机械组员一', 'reader'],
    ['mechm2', '机械组员二', 'reader'],
    ['mechbystander', '机械组员三', 'reader'],
    ['ctrllead', '电控组长兼机械组员', 'writer'],
    ['ctrlm1', '电控组员一', 'reader'],
    ['nogroup', '未分组人员', 'reader'],
  ];
  const userIds = {};
  for (const [username, name, role] of accounts) {
    const created = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    userIds[username] = created.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Seed Feishu directory departments + pc_teams + pc_assignments(role='lead')
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    const stamp = new Date().toISOString();
    const tenant = 'tenant-tasks-test';
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('mechanical', '机械组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('embedded', '电控组');
    db.prepare('INSERT OR IGNORE INTO pc_teams(id, name) VALUES(?, ?)').run('algorithm', '算法组');

    const seedDir = (uid, uname, depts) => {
      db.prepare('INSERT OR REPLACE INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed) VALUES(?, ?, ?, ?, 0, 1)')
        .run(tenant, 'u-' + uname, uid, depts);
    };
    seedDir(userIds.mechlead, 'mechlead', '机械组');
    seedDir(userIds.mechm1, 'mechm1', '机械组');
    seedDir(userIds.mechm2, 'mechm2', '机械组');
    seedDir(userIds.mechbystander, 'mechbystander', '机械组');
    // ctrllead 既是电控组组长，也是机械组普通组员
    seedDir(userIds.ctrllead, 'ctrllead', '电控组、机械组');
    seedDir(userIds.ctrlm1, 'ctrlm1', '电控组');
    seedDir(userIds.nogroup, 'nogroup', '');

    db.prepare("INSERT OR REPLACE INTO pc_assignments(user_id, team_id, role) VALUES(?, 'mechanical', 'lead')").run(userIds.mechlead);
    db.prepare("INSERT OR REPLACE INTO pc_assignments(user_id, team_id, role) VALUES(?, 'embedded', 'lead')").run(userIds.ctrllead);
    // storekeeper 跨组职责不应授予任务组归属
    db.prepare("INSERT OR REPLACE INTO pc_assignments(user_id, team_id, role) VALUES(?, 'algorithm', 'storekeeper')").run(userIds.mechm1);
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 2. Static assets & CSP verification (strictly zero unsafe-inline & zero inline style/event attributes)
  for (const asset of ['/tasks', '/tasks/', '/tasks/index.html', '/tasks/app.js', '/tasks/styles.css', '/ui/icons.js']) {
    const res = await fetch(origin + asset);
    assert.equal(res.status, 200, asset);
    const bodyText = await res.text();
    if (asset === '/tasks/') {
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /(?:^|;\s*)script-src 'self'(?:\s+'wasm-unsafe-eval')?(?:;|$)/);
      assert.match(csp, /(?:^|;\s*)style-src 'self'(?:;|$)/);
      assert.doesNotMatch(csp, /unsafe-inline/);
    }
    if (asset === '/tasks/index.html' || asset === '/tasks/app.js' || asset === '/ui/icons.js') {
      assert.doesNotMatch(bodyText, /\s(?:style|on[a-z]+)\s*=/i, `inline attribute forbidden in ${asset}`);
    }
  }
  await call(null, '/api/tasks', { status: 401 });
  const m1Session = (await call('mechm1', '/api/session')).value;
  assert.equal(m1Session.capabilities.tasks, true);

  // 3. 组员提任务：只能给本组组长提，不能给外组提，不能跨组选人，不能直接下任务
  await call('mechm1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '组员越权直接下任务',
      priority: 'high',
      dueDate: '2026-12-15',
    },
    status: 403,
  });

  await call('mechm1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'embedded',
      assigneeIds: [userIds.ctrlm1],
      title: '机械组员向电控组提任务',
      priority: 'medium',
      dueDate: '2026-12-15',
    },
    status: 403,
  });

  await call('mechm1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'mechanical',
      assigneeIds: [userIds.ctrlm1],
      title: '机械组员指派电控组员',
      priority: 'medium',
      dueDate: '2026-12-15',
    },
    status: 403,
  });

  // 未分组账号不能提任务
  await call('nogroup', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '未分组提任务',
      dueDate: '2026-12-15',
    },
    status: 403,
  });

  // 机械组员正常向本组组长提报多人任务（mechm1 + mechm2）
  const proposed1 = (await call('mechm1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1, userIds.mechm2],
      title: '完成英雄发射机构拨弹轮加工装配',
      description: '核对公差后完成双人装配测试',
      priority: 'high',
      dueDate: '2026-12-18',
      dueTime: '18:30',
    },
    status: 201,
  })).value.task;
  assert.equal(proposed1.number, 1);
  assert.equal(proposed1.status, 'pending_review');
  assert.equal(proposed1.targetLeaderId, userIds.mechlead);
  assert.equal(proposed1.isMultiAssignee, true);
  assert.equal(proposed1.totalAssigneeCount, 2);

  // 待审任务不应混入未完成（open）任务表
  const m1IncompleteBeforeApprove = (await call('mechm1', '/api/tasks?dimension=personal&bucket=incomplete')).value;
  assert.equal(m1IncompleteBeforeApprove.tasks.length, 0);
  const m1PendingBeforeApprove = (await call('mechm1', '/api/tasks?dimension=personal&bucket=pending')).value;
  assert.equal(m1PendingBeforeApprove.tasks.length, 1);

  // 4. 审核与下任务边界：电控组长（兼机械组普通组员）不能审核机械组任务，也不能在机械组直接下任务，但可在机械组提任务、在电控组直接下任务
  await call('ctrllead', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'review', decision: 'approve' },
    status: 403,
  });
  await call('ctrllead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '电控组长在机械组越权下任务',
      dueDate: '2026-12-19',
    },
    status: 403,
  });

  // 电控组长在自己的电控组只能给电控组员下任务，不能指派纯机械组员
  await call('ctrllead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'embedded',
      assigneeIds: [userIds.mechm1],
      title: '电控组长跨组指派机械组员',
      dueDate: '2026-12-19',
    },
    status: 403,
  });

  // 电控组长在电控组正常给电控组员下达单人任务
  const ctrlTask = (await call('ctrllead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'embedded',
      assigneeIds: [userIds.ctrlm1],
      title: '完成底盘超电 CAN 通信掉线保护',
      priority: 'urgent',
      dueDate: '2026-12-12',
      dueTime: '20:00',
    },
    status: 201,
  })).value.task;
  assert.equal(ctrlTask.status, 'open');
  assert.equal(ctrlTask.teamName, '电控组');

  // 5. 机械组组长审核通过 #1，并在通过时调整优先级与截止时间
  const approved1 = (await call('mechlead', '/api/tasks/1', {
    method: 'POST',
    data: {
      action: 'review',
      decision: 'approve',
      priority: 'urgent',
      dueDate: '2026-12-16',
      dueTime: '21:00',
      note: '同意，提前两天完成联调',
    },
  })).value.task;
  assert.equal(approved1.status, 'open');
  assert.equal(approved1.priority, 'urgent');
  assert.equal(approved1.dueDate, '2026-12-16');
  assert.equal(approved1.dueTime, '21:00');

  // 6. 管理员越权：可向任意组（算法组）提任务和下任务，并可跨组指派任意人员
  const adminOverrideTask = (await call('admin', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'algorithm',
      assigneeIds: [userIds.mechm1, userIds.ctrlm1],
      title: '视觉与机械电控联合标定外参',
      priority: 'high',
      dueDate: '2026-12-20',
    },
    status: 201,
  })).value.task;
  assert.equal(adminOverrideTask.adminOverride, true);
  assert.equal(adminOverrideTask.status, 'open');

  // 7. 可见性隔离：组员和组长只能看到自己组的任务，管理员能看到所有的
  const mechLeadGroupView = (await call('mechlead', '/api/tasks?dimension=group&bucket=incomplete')).value;
  assert.deepEqual(mechLeadGroupView.teams.map(t => t.name), ['机械组']);
  assert.deepEqual(mechLeadGroupView.tasks.map(t => t.number), [1]);
  // 机械组组长无法读取电控组或算法组任务详情，也无法按外组筛选
  await call('mechlead', `/api/tasks/${ctrlTask.number}`, { status: 403 });
  await call('mechlead', `/api/tasks/${adminOverrideTask.number}`, { status: 403 });
  await call('mechm1', '/api/tasks?dimension=group&teamId=embedded', { status: 403 });
  await call('mechm1', `/api/tasks?dimension=personal&userId=${userIds.ctrlm1}`, { status: 403 });

  // 管理员可看到所有 3 个组及全部 3 条未完成任务
  const adminAllGroups = (await call('admin', '/api/tasks?dimension=group&teamId=all&bucket=incomplete')).value;
  assert.equal(adminAllGroups.teams.length, 3);
  assert.equal(adminAllGroups.tasks.length, 3);

  // 8. 更改权限：只有组长和管理员可更改人员、任务内容、优先级和时间；组员无权修改
  await call('mechm1', '/api/tasks/1', {
    method: 'PATCH',
    data: {
      action: 'edit',
      title: '组员私自改标题',
      dueDate: '2026-12-30',
    },
    status: 403,
  });

  // 组长不能在修改时把其他组人员塞进来
  await call('mechlead', '/api/tasks/1', {
    method: 'PATCH',
    data: {
      action: 'edit',
      assigneeIds: [userIds.mechm1, userIds.ctrlm1],
    },
    status: 403,
  });

  // 组长正常更改人员、内容、优先级与 DDL
  const editedByLead = (await call('mechlead', '/api/tasks/1', {
    method: 'PATCH',
    data: {
      action: 'edit',
      expectedUpdatedAt: approved1.updatedAt,
      assigneeIds: [userIds.mechm1, userIds.mechm2],
      title: '完成英雄发射机构拨弹轮与摩擦轮联调',
      description: '双人协作完成射频 15Hz 稳定测试',
      priority: 'high',
      dueDate: '2026-12-17',
      dueTime: '19:00',
    },
  })).value.task;
  assert.equal(editedByLead.title, '完成英雄发射机构拨弹轮与摩擦轮联调');
  assert.equal(editedByLead.priority, 'high');
  assert.equal(editedByLead.dueDate, '2026-12-17');
  assert.equal(editedByLead.dueTime, '19:00');
  // 旧的 expectedUpdatedAt 乐观锁冲突返回 409
  await call('mechlead', '/api/tasks/1', {
    method: 'PATCH',
    data: {
      action: 'edit',
      expectedUpdatedAt: approved1.updatedAt,
      title: '过期版本更新',
    },
    status: 409,
  });

  // 9. 多人任务与单人任务完成、已完成与未完成严格分开收录
  // 无关旁观组员不能操作完成
  await call('mechbystander', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'toggle_my_done', done: true },
    status: 403,
  });
  await call('mechbystander', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'complete', done: true },
    status: 403,
  });

  // 多人任务第一位成员完成个人部分 -> 1/2，整单仍在「未完成」
  // 注意：mechm1 个人未完成表包含 #1（本组）与管理员越权指派给本人的 #3（算法组），而机械组别表仅含 #1
  const halfDone = (await call('mechm1', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'toggle_my_done', done: true },
  })).value.task;
  assert.equal(halfDone.status, 'open');
  assert.equal(halfDone.completedAssigneeCount, 1);

  assert.deepEqual(
    (await call('mechm1', '/api/tasks?dimension=personal&bucket=incomplete')).value.tasks.map(x => x.number).sort((a, b) => a - b),
    [1, adminOverrideTask.number]
  );
  assert.deepEqual(
    (await call('mechm1', '/api/tasks?dimension=group&bucket=incomplete')).value.tasks.map(x => x.number),
    [1]
  );
  assert.equal((await call('mechm1', '/api/tasks?dimension=personal&bucket=completed')).value.tasks.length, 0);

  // 外组被管理员越权指派的执行人可正常提交自己的完成进度
  const crossMemberPartDone = (await call('mechm1', `/api/tasks/${adminOverrideTask.number}`, {
    method: 'POST',
    data: { action: 'toggle_my_done', done: true },
  })).value.task;
  assert.equal(crossMemberPartDone.completedAssigneeCount, 1);
  assert.equal(crossMemberPartDone.status, 'open');

  // 非布尔值 done 参数必须被严格拒绝（防止字符串 "false" 误判为 true）
  await call('mechm2', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'toggle_my_done', done: 'false' },
    status: 400,
  });

  // 多人任务第二位成员完成个人部分 -> 2/2，整单自动归入「已完成」，从「未完成」移除
  const fullDone = (await call('mechm2', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'toggle_my_done', done: true },
  })).value.task;
  assert.equal(fullDone.status, 'completed');
  assert.equal(fullDone.completedAssigneeCount, 2);

  const m1IncompleteAfter = (await call('mechm1', '/api/tasks?dimension=personal&bucket=incomplete')).value;
  const m1CompletedAfter = (await call('mechm1', '/api/tasks?dimension=personal&bucket=completed')).value;
  assert.deepEqual(m1IncompleteAfter.tasks.map(x => x.number), [adminOverrideTask.number]);
  assert.equal(m1CompletedAfter.tasks.length, 1);
  assert.equal(m1CompletedAfter.tasks[0].number, 1);

  // 已归档任务若组长新增一位尚未完成的组员，不应伪造其完成时间，任务应自动移回「未完成」
  const afterAddMemberOnCompleted = (await call('mechlead', '/api/tasks/1', {
    method: 'PATCH',
    data: {
      action: 'edit',
      assigneeIds: [userIds.mechm1, userIds.mechm2, userIds.mechbystander],
    },
  })).value.task;
  assert.equal(afterAddMemberOnCompleted.status, 'open');
  assert.equal(afterAddMemberOnCompleted.completedAssigneeCount, 2);
  assert.equal(afterAddMemberOnCompleted.totalAssigneeCount, 3);

  // 管理员向机械组越权提报含外组人员的任务时，机械组普通组长原样审批应被拦截（403），管理员可批准
  const crossProposed = (await call('admin', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1, userIds.ctrlm1],
      title: '管理员跨组提报待审任务',
      dueDate: '2026-12-22',
    },
    status: 201,
  })).value.task;
  await call('mechlead', `/api/tasks/${crossProposed.number}`, {
    method: 'POST',
    data: { action: 'review', decision: 'approve' },
    status: 403,
  });
  const adminApprovedCross = (await call('admin', `/api/tasks/${crossProposed.number}`, {
    method: 'POST',
    data: { action: 'review', decision: 'approve' },
  })).value.task;
  assert.equal(adminApprovedCross.status, 'open');

  // 删除最高编号任务后，新建任务绝不复用已删编号
  await call('admin', `/api/tasks/${crossProposed.number}`, { method: 'DELETE' });
  const nextCreated = (await call('mechlead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '验证单调递增任务号',
      dueDate: '2026-12-23',
    },
    status: 201,
  })).value.task;
  assert.equal(nextCreated.number, crossProposed.number + 1);

  // 单人任务（电控组 ctrlTask）：单人执行人可直接整单标记完成
  const singleDone = (await call('ctrlm1', `/api/tasks/${ctrlTask.number}`, {
    method: 'POST',
    data: { action: 'complete', done: true },
  })).value.task;
  assert.equal(singleDone.status, 'completed');

  // 组长可将已完成任务移回未完成
  await call('mechlead', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'complete', done: true },
  });
  const reopened = (await call('mechlead', '/api/tasks/1', {
    method: 'POST',
    data: { action: 'complete', done: false },
  })).value.task;
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.completedAssigneeCount, 0);

  // 9.5 甘特图起止日期（startDate / durationDays）与校验，以及飞书立项同步测试
  await call('mechlead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '开始日期晚于截止日期的非法任务',
      startDate: '2026-12-20',
      dueDate: '2026-12-15',
    },
    status: 400,
  });

  const ganttTask = (await call('mechlead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      assigneeIds: [userIds.mechm1],
      title: '底盘四舵轮转向耐久测试周计划',
      priority: 'high',
      startDate: '2026-12-05',
      dueDate: '2026-12-12',
    },
    status: 201,
  })).value.task;
  assert.equal(ganttTask.startDate, '2026-12-05');
  assert.equal(ganttTask.dueDate, '2026-12-12');
  assert.equal(ganttTask.durationDays, 8);

  const editedGanttTask = (await call('mechlead', `/api/tasks/${ganttTask.number}`, {
    method: 'PATCH',
    data: {
      action: 'edit',
      startDate: '2026-12-06',
      dueDate: '2026-12-13',
    },
  })).value.task;
  assert.equal(editedGanttTask.startDate, '2026-12-06');
  assert.equal(editedGanttTask.dueDate, '2026-12-13');
  assert.equal(editedGanttTask.durationDays, 8);

  // 普通组员不能同步飞书立项（403）
  await call('mechm1', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      tsvText: '项目名称\t组别\t负责人\t立项日期\t截止日期\t优先级\n舵轮减重立项\t机械组\tm1\t2026-12-05\t2026-12-18\t高',
    },
    status: 403,
  });

  // 机械组组长同步包含本组与外组的立项表格：本组立项创建成功，外组立项自动跳过（不越权）
  const leadSyncRes = (await call('mechlead', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      tsvText: [
        '立项名称\t组别\t负责人\t立项日期\t结项日期\t优先级\t立项说明',
        '27赛季全向底盘立项\t机械组\tmechm1\t2026-12-05\t2026-12-19\tP1\t完成底盘总装与减重验证',
        '视觉自瞄弹道解算立项\t算法组\talgom1\t2026-12-05\t2026-12-25\tP0\t跨组条目对非本组组长应跳过',
      ].join('\n'),
    },
  })).value;
  assert.equal(leadSyncRes.created, 1);
  assert.equal(leadSyncRes.skippedCrossTeam, 1);

  // 重复同步同一内容幂等（unchanged = 1，不重复新增）
  const leadResyncSame = (await call('mechlead', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      tsvText: [
        '立项名称\t组别\t负责人\t立项日期\t结项日期\t优先级\t立项说明',
        '27赛季全向底盘立项\t机械组\tmechm1\t2026-12-05\t2026-12-19\tP1\t完成底盘总装与减重验证',
      ].join('\n'),
    },
  })).value;
  assert.equal(leadResyncSame.created, 0);
  assert.equal(leadResyncSame.unchanged, 1);

  // 非管理员组长无权修改全局飞书立项源配置（403）
  await call('mechlead', '/api/tasks/feishu-projects', {
    method: 'POST',
    data: {
      sourceUrl: 'https://polarbear.feishu.cn/wiki/wikcnUnauthorized',
    },
    status: 403,
  });

  // 管理员可保存全局飞书立项源链接，并跨全组同步（支持跨行双引号说明、状态精确识别：未完成/待结项 -> open，已结项/已完成 -> completed）
  await call('admin', '/api/tasks/feishu-projects', {
    method: 'POST',
    data: {
      sourceUrl: 'https://polarbear.feishu.cn/wiki/wikcnTestProjectNode?table=tblProjectInit01',
    },
  });
  const adminSyncRes = (await call('admin', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      sourceUrl: 'https://polarbear.feishu.cn/wiki/wikcnTestProjectNode?table=tblProjectInit01',
      tsvText: [
        '立项名称\t组别\t负责人\t立项日期\t结项日期\t优先级\t立项状态\t立项说明',
        '27赛季全向底盘立项\t机械组\tmechm1、mechm2\t2026-12-05\t2026-12-21\tP0\t待结项\t"第一行：补充双人协作\n第二行：延期两天验收"',
        '电控超级电容功率控制立项\t电控组\tctrlm1\t2026-12-06\t2026-12-20\t高\t未完成\t完成闭环恒功率测试',
        '英雄拨弹盘寿命立项\t机械组\tmechm1\t2026-12-01\t2026-12-05\t中\t已结项\t已完成 5000 发测试',
      ].join('\n'),
    },
  })).value;
  assert.equal(adminSyncRes.created, 3); // 新 sourceUrl 作用域下创建 3 条，外加先前无 URL 本地粘贴的 1 条共 4 条
  assert.equal(adminSyncRes.feishuProjectSync.syncedCount, 4);

  // 校验“待结项”“未完成”处于 open（未完成桶），“已结项”处于 completed（已完成桶）且多行说明未被拆成两条任务
  const adminOpenSynced = (await call('admin', '/api/tasks?dimension=group&teamId=all&bucket=incomplete')).value.tasks;
  const adminDoneSynced = (await call('admin', '/api/tasks?dimension=group&teamId=all&bucket=completed')).value.tasks;
  const chassisInitTask = adminOpenSynced.find(t => t.title === '27赛季全向底盘立项' && t.externalUrl.includes('wikcnTestProjectNode'));
  assert.ok(chassisInitTask);
  assert.match(chassisInitTask.description, /第一行：补充双人协作\n第二行：延期两天验收/);
  assert.ok(adminOpenSynced.some(t => t.title === '电控超级电容功率控制立项' && t.status === 'open'));
  assert.ok(adminDoneSynced.some(t => t.title === '英雄拨弹盘寿命立项' && t.status === 'completed'));

  // 状态重同步：将“电控超级电容功率控制立项”状态改为“已完成” -> updated=1 且归入 completed；再改回“未完成” -> updated=1 移回 open 且清空 completedAt
  const statusToDone = (await call('admin', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      sourceUrl: 'https://polarbear.feishu.cn/wiki/wikcnTestProjectNode?table=tblProjectInit01',
      tsvText: [
        '立项名称\t组别\t负责人\t立项日期\t结项日期\t优先级\t立项状态\t立项说明',
        '电控超级电容功率控制立项\t电控组\tctrlm1\t2026-12-06\t2026-12-20\t高\t已完成\t完成闭环恒功率测试',
      ].join('\n'),
    },
  })).value;
  assert.equal(statusToDone.updated, 1);

  const statusBackOpen = (await call('admin', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      sourceUrl: 'https://polarbear.feishu.cn/wiki/wikcnTestProjectNode?table=tblProjectInit01',
      tsvText: [
        '立项名称\t组别\t负责人\t立项日期\t结项日期\t优先级\t立项状态\t立项说明',
        '电控超级电容功率控制立项\t电控组\tctrlm1\t2026-12-06\t2026-12-20\t高\t未完成\t完成闭环恒功率测试',
      ].join('\n'),
    },
  })).value;
  assert.equal(statusBackOpen.updated, 1);

  // 跨组劫持防护：机械组组长用相同 externalId 伪造 teamId='mechanical' 企图接管电控组已同步立项时，必须被拦截跳过，原任务保持归属电控组
  await call('admin', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      items: [{
        externalId: 'bitable:appSec:tblSec:recCtrlOnly01',
        title: '电控组核心主控板立项',
        teamId: 'embedded',
        assigneeIds: [userIds.ctrlm1],
        startDate: '2026-12-05',
        dueDate: '2026-12-18',
      }],
    },
  });
  const hijackAttempt = (await call('mechlead', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      items: [{
        externalId: 'bitable:appSec:tblSec:recCtrlOnly01',
        title: '被机械组篡改接管的立项',
        teamId: 'mechanical',
        assigneeIds: [userIds.mechm1],
        startDate: '2026-12-05',
        dueDate: '2026-12-18',
      }],
    },
  })).value;
  assert.equal(hijackAttempt.updated, 0);
  assert.equal(hijackAttempt.skippedCrossTeam, 1);
  const stillCtrlTask = (await call('admin', '/api/tasks?dimension=group&teamId=embedded&bucket=incomplete')).value.tasks
    .find(t => t.externalId === 'bitable:appSec:tblSec:recCtrlOnly01');
  assert.ok(stillCtrlTask);
  assert.equal(stillCtrlTask.title, '电控组核心主控板立项');
  assert.equal(stillCtrlTask.teamId, 'embedded');

  // 空 items 数组同步应返回 200（total = 0）而不误走远程抓取
  const emptyItemsSync = (await call('mechlead', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: { items: [] },
  })).value;
  assert.equal(emptyItemsSync.total, 0);
  assert.equal(emptyItemsSync.created, 0);

  // 「成员分工安排」真实字段结构兼容校验：首列为“状态备注”、主标题列为“任务描述”、优先级含“不紧急/一般/紧急”、状态含“延期/暂缓”与“取消”、含“风险级/完成度/文本 3”扩展列及 view 参数保留
  const allocationSync = (await call('admin', '/api/tasks/feishu-projects/sync', {
    method: 'POST',
    data: {
      sourceUrl: 'https://icn0xy82owlb.feishu.cn/base/Vkwnb2kvSagMKjsA9MJcB0rXnJh?table=tbllcEOY4fWgXBxc&view=vew4AVlMYq',
      tsvText: [
        '状态备注\t完成度\t风险级\t状态\t任务描述\t任务所需时长\t开始日期\t优先级\t负责人\t文本 3\t备注\t截止日期',
        '\t\t中风险\t进行中\t算法组27赛季自瞄框架\t61\t2026-10-01\t一般\t算法组员甲\t任务1:自瞄框架搭建\t\t2026-12-01',
        '需要优化\t\t高风险\t延期/暂缓\t射频接收机改造\t30\t2026-05-01\t不紧急\t电控组员甲\t\t补充测试记录\t2026-05-31',
        '成员离队\t\t低风险\t取消\t已取消底盘方案\t46\t2026-11-15\t不紧急\t机械组员甲\t\t\t2026-12-31',
        '\t良好\t高风险\t完成\t重装双臂6自由度机械臂设计\t14\t2026-09-15\t紧急\t机械组员甲\t\t\t2026-09-28',
      ].join('\n'),
    },
  })).value;
  assert.equal(allocationSync.created, 3); // “取消”行自动跳过，其余 3 条创建成功
  assert.equal(allocationSync.feishuProjectSync.sourceUrl, 'https://icn0xy82owlb.feishu.cn/base/Vkwnb2kvSagMKjsA9MJcB0rXnJh?table=tbllcEOY4fWgXBxc&view=vew4AVlMYq');

  const allocOpenTasks = (await call('admin', '/api/tasks?dimension=group&teamId=all&bucket=incomplete')).value.tasks;
  const allocDoneTasks = (await call('admin', '/api/tasks?dimension=group&teamId=all&bucket=completed')).value.tasks;

  const aimTask = allocOpenTasks.find(t => t.title === '算法组27赛季自瞄框架');
  assert.ok(aimTask);
  assert.equal(aimTask.priority, 'medium');
  assert.equal(aimTask.status, 'open');
  assert.match(aimTask.description, /【风险级】中风险/);
  assert.match(aimTask.description, /【补充说明】任务1:自瞄框架搭建/);

  const rfTask = allocOpenTasks.find(t => t.title === '射频接收机改造');
  assert.ok(rfTask);
  assert.equal(rfTask.priority, 'low'); // “不紧急”精确映射为 low，而非误判为 urgent
  assert.equal(rfTask.status, 'open');  // “延期/暂缓”保留在未完成列表
  assert.match(rfTask.description, /【状态备注】需要优化/);
  assert.match(rfTask.description, /【风险级】高风险/);

  assert.ok(!allocOpenTasks.some(t => t.title === '已取消底盘方案'));
  assert.ok(!allocDoneTasks.some(t => t.title === '已取消底盘方案'));

  const armDoneTask = allocDoneTasks.find(t => t.title === '重装双臂6自由度机械臂设计');
  assert.ok(armDoneTask);
  assert.equal(armDoneTask.priority, 'urgent');
  assert.equal(armDoneTask.status, 'completed');
  assert.match(armDoneTask.description, /【完成度】良好/);

  // 飞书通讯录 listed=0 移除成员后，残留组长任命不再保留该组访问或下任务权限
  const dbRevoke = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    dbRevoke.prepare('UPDATE feishu_directory_members SET listed=0, departments=? WHERE user_id=?')
      .run('', userIds.ctrllead);
  } finally {
    dbRevoke.close();
  }
  const revokedView = (await call('ctrllead', '/api/tasks?dimension=group')).value;
  assert.equal(revokedView.teams.length, 0);
  await call('ctrllead', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'embedded',
      assigneeIds: [userIds.ctrlm1],
      title: '已移出通讯录原组长尝试下任务',
      dueDate: '2026-12-24',
    },
    status: 403,
  });

  // 10. 验证预建飞书目录账号合并（claimDirectorySubject）时任务外键与重复执行人安全迁移
  const mergeDir = await mkdtemp(join(tmpdir(), 'gitpolar-tasks-merge-'));
  try {
    const verifyScript = `
      import assert from 'node:assert/strict';
      process.env.DATA_DIR = ${JSON.stringify(mergeDir)};
      const { db, now } = await import('./backend/store.mjs');
      const { claimDirectorySubject } = await import('./backend/feishu-directory.mjs');
      await import('./backend/procurement.mjs');
      await import('./backend/tasks.mjs');

      const at = now();
      const tenant = 'tenant-merge-test';
      const targetId = Number(db.prepare("INSERT INTO users(username, display_name, role, created_at) VALUES('old-ws-user', '合并成员', 'reader', ?)").run(at).lastInsertRowid);
      const reservedId = Number(db.prepare("INSERT INTO users(username, display_name, role, created_at) VALUES('reserved-dir-user', '合并成员', 'reader', ?)").run(at).lastInsertRowid);
      db.prepare("INSERT INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, 'open-target', ?, ?)").run(targetId, tenant, at);
      db.prepare("INSERT INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, 'open-reserved', ?, ?)").run(reservedId, tenant, at);
      db.prepare("INSERT INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed) VALUES(?, 'union-merge', ?, '机械组', 1, 1)").run(tenant, reservedId);
      db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('mechanical', '机械组')").run();

      const tId = Number(db.prepare("INSERT INTO tasks(number, team_id, title, description, priority, due_date, due_time, due_at, source_kind, status, creator_id, created_at, updated_at) VALUES(999, 'mechanical', '账号合并测试任务', '', 'medium', '2026-12-25', '23:59', '2026-12-25T23:59:00+08:00', 'assigned', 'open', ?, ?, ?)").run(reservedId, at, at).lastInsertRowid);
      db.prepare("INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)").run(tId, targetId, at);
      db.prepare("INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, ?, ?)").run(tId, reservedId, at, at);
      db.prepare("INSERT INTO task_events(task_id, actor_id, event, detail, created_at) VALUES(?, ?, 'assigned', '', ?)").run(tId, reservedId, at);
      db.prepare("INSERT INTO task_feishu_sync_settings(id, source_url, updated_by, updated_at) VALUES(1, 'https://polarbear.feishu.cn/wiki/node1', ?, ?)").run(reservedId, at);

      db.exec('BEGIN IMMEDIATE');
      claimDirectorySubject(tenant, 'union-merge', 'open-target');
      db.exec('COMMIT');

      const assignees = db.prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=?').all(tId);
      assert.equal(assignees.length, 1);
      assert.equal(assignees[0].userId, targetId);
      assert.ok(assignees[0].completedAt);
      const mergedTask = db.prepare('SELECT creator_id AS creatorId, status FROM tasks WHERE id=?').get(tId);
      assert.equal(mergedTask.creatorId, targetId);
      assert.equal(mergedTask.status, 'completed');
      const syncCfg = db.prepare('SELECT updated_by AS updatedBy FROM task_feishu_sync_settings WHERE id = 1').get();
      assert.equal(syncCfg.updatedBy, targetId);
      db.close();
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], {
      cwd: new URL('..', import.meta.url),
      windowsHide: true,
      stdio: 'pipe',
    });
  } finally {
    await rm(mergeDir, { recursive: true, force: true, maxRetries: 4 });
  }
});
