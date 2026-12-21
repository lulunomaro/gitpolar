import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Minimal valid 1x1 PNG bytes
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex'
);

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-notifications-'));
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
  child.stderr.on('data', (b) => { errors += b; });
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
  async function call(user, path, { method = 'GET', data, formData, status = 200 } = {}) {
    const headers = {
      Origin: origin,
      ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    const res = await fetch(origin + path, {
      method,
      headers,
      body: formData !== undefined ? formData : (data !== undefined ? JSON.stringify(data) : undefined),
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

test('standalone notifications hub: categorized triggers, group limits, owner-only kick/invite, images/files/@mentions/solitaires, universal DMs', { timeout: 90000 }, async (t) => {
  const { dir, origin, call, cookies } = await startFixture(t);
  const password = 'notifications-test-password-123';

  // 1. Setup users: admin, leader1, chief1, member1, member2, personal1
  await call('admin', '/api/setup', { method: 'POST', data: { username: 'admin', name: '管理员', password }, status: 201 });
  const usersByName = { admin: (await call('admin', '/api/session')).value.user.id };
  for (const [username, name, role] of [
    ['leader1', '机械组长', 'writer'],
    ['chief1', '采购总管', 'writer'],
    ['member1', '组员甲', 'writer'],
    ['member2', '组员乙', 'reader'],
    ['personal1', '个人用户丙', 'reader'],
  ]) {
    const created = (await call('admin', '/api/users', { method: 'POST', data: { username, name, role, password }, status: 201 })).value.user;
    usersByName[username] = created.id;
    await call(username, '/api/login', { method: 'POST', data: { username, password } });
  }

  // Mark personal1 as personalOnly workspace account & seed a second team for task transfer test
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  try {
    db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)')
      .run(usersByName.personal1, 'ou_personal_notify_1', 'tenant_personal_1', new Date().toISOString());
    db.prepare("INSERT INTO pc_teams(id,name) VALUES('electronics','电控组') ON CONFLICT(id) DO NOTHING").run();
  } finally {
    db.close();
  }

  // Verify standalone /notifications/ static assets & CSP
  for (const asset of ['/notifications/', '/notifications/app.js', '/notifications/styles.css']) {
    const res = await fetch(origin + asset);
    assert.equal(res.status, 200, asset);
    if (asset === '/notifications/') {
      const csp = res.headers.get('content-security-policy');
      assert.match(csp, /img-src 'self' data: blob:/);
    }
  }
  await call(null, '/api/notifications/summary', { status: 401 });

  // Verify personalOnly user can access notifications summary and user directory
  const personalSession = (await call('personal1', '/api/session')).value;
  assert.equal(personalSession.user.personalOnly, true);
  assert.equal(personalSession.capabilities.notifications, true);
  const personalUsers = (await call('personal1', '/api/notifications/users')).value.users;
  assert.ok(personalUsers.some((u) => u.id === usersByName.admin));
  assert.ok(personalUsers.some((u) => u.id === usersByName.member1));

  // 2. Duty assignment notifications (leader, member, buyer, PM, account role)
  await call('admin', '/api/admin/duties', { method: 'POST', data: { action: 'add_leader', teamId: 'mechanical', userId: usersByName.leader1 } });
  await call('admin', '/api/admin/duties', { method: 'POST', data: { action: 'add_member', teamId: 'mechanical', userId: usersByName.member1 } });
  await call('admin', '/api/admin/duties', { method: 'POST', data: { action: 'add_buyer', userId: usersByName.chief1 } });
  await call('admin', '/api/admin/users/' + usersByName.member2, { method: 'PATCH', data: { clubOffice: '项管' } });

  const leaderDuties = (await call('leader1', '/api/notifications/list?category=duty')).value.items;
  assert.ok(leaderDuties.some((n) => n.title.includes('组长')), 'leader should get duty notification');
  const member1Duties = (await call('member1', '/api/notifications/list?category=duty')).value.items;
  assert.ok(member1Duties.some((n) => n.title.includes('机械组')), 'member1 should get team join duty notification');
  const chiefDuties = (await call('chief1', '/api/notifications/list?category=duty')).value.items;
  assert.ok(chiefDuties.some((n) => n.title.includes('采购负责人')), 'chief1 should get buyer duty notification');
  const member2Duties = (await call('member2', '/api/notifications/list?category=duty')).value.items;
  assert.ok(member2Duties.some((n) => n.body.includes('项管')), 'member2 should get clubOffice duty notification');

  // 3. Task notifications: assign -> member1 notified; propose -> leader1 notified; approve/complete
  const task1 = (await call('leader1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: 'mechanical',
      title: '完成底盘总装图',
      dueDate: '2026-12-20',
      assigneeIds: [usersByName.member1],
    },
    status: 201,
  })).value.task;
  assert.ok(task1.number >= 1);
  const member1TaskNotifs = (await call('member1', '/api/notifications/list?category=task')).value.items;
  assert.ok(member1TaskNotifs.some((n) => n.title.includes('完成底盘总装图') && n.eventType === 'task_assigned'));

  const task2 = (await call('member1', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'propose',
      teamId: 'mechanical',
      title: '加工碳板侧翼',
      dueDate: '2026-12-22',
      assigneeIds: [usersByName.member1],
    },
    status: 201,
  })).value.task;
  const leaderTaskNotifs = (await call('leader1', '/api/notifications/list?category=task')).value.items;
  assert.ok(leaderTaskNotifs.some((n) => n.title.includes('加工碳板侧翼') && n.eventType === 'task_proposed'));

  await call('leader1', `/api/tasks/${task2.number}`, {
    method: 'POST',
    data: { action: 'review', decision: 'approve', note: '尽快安排' },
  });
  const member1TaskAfterApprove = (await call('member1', '/api/notifications/list?category=task')).value.items;
  assert.ok(member1TaskAfterApprove.some((n) => n.title.includes('加工碳板侧翼') && n.eventType === 'task_assigned'));

  // 4. Repository changes & Repo Issues & Website Issues
  const repo = (await call('member1', '/api/repos', { method: 'POST', data: { name: 'chassis-cad', description: '底盘仓库' }, status: 201 })).value;
  // leader1 edits a file in chassis-cad -> member1 (repo creator/participant) receives repo change notification
  await call('leader1', '/api/repos/chassis-cad/file', {
    method: 'PUT',
    data: { branch: 'main', path: 'notes.txt', text: 'v1 chassis notes', message: '添加底盘说明', expectedHead: repo.commit.oid },
  });
  const member1RepoNotifs = (await call('member1', '/api/notifications/list?category=repo')).value.items;
  assert.ok(member1RepoNotifs.some((n) => n.title.includes('chassis-cad') && n.eventType === 'repo_commit'));

  // leader1 creates a branch -> member1 notified; member1 creates a branch -> leader1 (now participant!) notified
  await call('leader1', '/api/repos/chassis-cad/branches', {
    method: 'POST',
    data: { name: 'dev-chassis', from: 'main' },
    status: 201,
  });
  await call('member1', '/api/repos/chassis-cad/branches', {
    method: 'POST',
    data: { name: 'feat-wheel', from: 'main' },
    status: 201,
  });
  const leaderRepoNotifs = (await call('leader1', '/api/notifications/list?category=repo')).value.items;
  assert.ok(leaderRepoNotifs.some((n) => n.title.includes('feat-wheel') && n.eventType === 'repo_branch_create'));

  // personal1 files a Repo Issue on chassis-cad via Issue Hub -> both member1 and leader1 (repo participants) get issue notification
  await call('personal1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'repo', repo: 'chassis-cad', title: '轮毂孔位干涉', body: '请 @member1 核对装配间隙' },
    status: 201,
  });
  const member1IssueNotifs = (await call('member1', '/api/notifications/list?category=issue')).value.items;
  const leaderIssueNotifs = (await call('leader1', '/api/notifications/list?category=issue')).value.items;
  assert.ok(member1IssueNotifs.some((n) => n.title.includes('轮毂孔位干涉')));
  assert.ok(leaderIssueNotifs.some((n) => n.title.includes('轮毂孔位干涉')));

  // personal1 files a Website Issue -> admin receives website issue notification
  const siteIssue = (await call('personal1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'site', category: 'bug', title: '移动端导航按钮偏小', body: '希望增大点击区域' },
    status: 201,
  })).value.issue;
  const adminIssueNotifs = (await call('admin', '/api/notifications/list?category=issue')).value.items;
  assert.ok(adminIssueNotifs.some((n) => n.title.includes('移动端导航按钮偏小') && n.eventType === 'site_issue_opened'));

  // admin replies to Website Issue -> personal1 receives issue notification!
  await call('admin', `/api/issue-hub/site/${siteIssue.number}`, {
    method: 'POST',
    data: { action: 'comment', body: '收到，已排期修复' },
  });
  const personalIssueNotifs = (await call('personal1', '/api/notifications/list?category=issue')).value.items;
  assert.ok(personalIssueNotifs.some((n) => n.title.includes('移动端导航按钮偏小') && n.eventType === 'site_issue_comment'));

  // 5. Procurement approval & progress notifications
  const pcReq = (await call('member1', '/api/procurement/requests', {
    method: 'POST',
    data: {
      teamId: 'mechanical',
      title: 'M4 螺丝与轴承采购',
      notes: '底盘装配急用',
      submitImmediately: true,
      items: [{ kind: 'standard', category: '标准件', name: 'M4x12 内六角螺丝', spec: '304', quantity: 50, unit: '颗', unitPriceYuan: 0.2 }],
    },
    status: 201,
  })).value.request;

  // Both team leader and procurement chief get procurement_approval notification on submit
  const leaderApprovals = (await call('leader1', '/api/notifications/list?category=procurement_approval')).value.items;
  const chiefApprovals = (await call('chief1', '/api/notifications/list?category=procurement_approval')).value.items;
  assert.ok(leaderApprovals.some((n) => n.title.includes('M4 螺丝与轴承采购')));
  assert.ok(chiefApprovals.some((n) => n.title.includes('M4 螺丝与轴承采购')));

  // Leader approves -> chief gets 待采购审批; member1 gets procurement_progress
  await call('leader1', `/api/procurement/requests/${pcReq.id}/actions`, {
    method: 'POST',
    data: { action: 'approve', note: '同意采购' },
  });
  const chiefApprovalsAfter = (await call('chief1', '/api/notifications/list?category=procurement_approval')).value.items;
  assert.ok(chiefApprovalsAfter.some((n) => n.title.includes('待采购审批') && n.title.includes('M4 螺丝与轴承采购')));
  const member1Progress1 = (await call('member1', '/api/notifications/list?category=procurement_progress')).value.items;
  assert.ok(member1Progress1.some((n) => n.title.includes('已通过组长初审')));

  // Chief orders -> member1 gets procurement_progress
  await call('chief1', `/api/procurement/requests/${pcReq.id}/actions`, {
    method: 'POST',
    data: { action: 'order', orderReference: 'TB-20261205-01', supplier: '紧固件旗舰店', trackingNumber: 'SF1234567890' },
  });
  const member1Progress2 = (await call('member1', '/api/notifications/list?category=procurement_progress')).value.items;
  assert.ok(member1Progress2.some((n) => n.title.includes('已确认下单')));

  // 6. Group creation limits: regular member limited to 3; leader & admin unlimited!
  const g1 = (await call('member1', '/api/notifications/groups', { method: 'POST', data: { title: '组员群1', memberIds: [usersByName.member2, usersByName.personal1] }, status: 201 })).value.conversation;
  assert.equal(g1.isOwner, true);
  assert.equal(g1.ownerId, usersByName.member1);
  await call('member1', '/api/notifications/groups', { method: 'POST', data: { title: '组员群2' }, status: 201 });
  const g3 = (await call('member1', '/api/notifications/groups', { method: 'POST', data: { title: '组员群3' }, status: 201 })).value.conversation;
  // 4th group for regular member MUST fail with 403!
  await call('member1', '/api/notifications/groups', { method: 'POST', data: { title: '组员群4-超限' }, status: 403 });

  // personalOnly user is also a regular member -> can create up to 3, 4th rejected
  for (let i = 1; i <= 3; i++) {
    await call('personal1', '/api/notifications/groups', { method: 'POST', data: { title: `个人建群${i}` }, status: 201 });
  }
  await call('personal1', '/api/notifications/groups', { method: 'POST', data: { title: '个人建群4-超限' }, status: 403 });

  // Dissolving g3 frees a slot for member1
  await call('member1', `/api/notifications/conversations/${g3.id}`, { method: 'DELETE' });
  await call('member1', '/api/notifications/groups', { method: 'POST', data: { title: '组员群3-重建' }, status: 201 });

  // Leader & Admin can create 4+ groups without limit!
  for (let i = 1; i <= 4; i++) {
    await call('leader1', '/api/notifications/groups', { method: 'POST', data: { title: `组长无限群${i}` }, status: 201 });
    await call('admin', '/api/notifications/groups', { method: 'POST', data: { title: `管理员无限群${i}` }, status: 201 });
  }

  // 7. Group owner-only invite (拉人) and kick (踢人)
  // Regular member (member2) CANNOT invite or kick!
  await call('member2', `/api/notifications/conversations/${g1.id}/members`, {
    method: 'POST',
    data: { userIds: [usersByName.chief1] },
    status: 403,
  });
  await call('member2', `/api/notifications/conversations/${g1.id}/members/${usersByName.personal1}`, {
    method: 'DELETE',
    status: 403,
  });
  // Even admin who is NOT owner of g1 cannot invite/kick in g1!
  await call('member1', `/api/notifications/conversations/${g1.id}/members`, {
    method: 'POST',
    data: { userIds: [usersByName.admin] },
    status: 201,
  });
  await call('admin', `/api/notifications/conversations/${g1.id}/members`, {
    method: 'POST',
    data: { userIds: [usersByName.chief1] },
    status: 403,
  });
  // Owner (member1) CAN invite and kick!
  await call('member1', `/api/notifications/conversations/${g1.id}/members`, {
    method: 'POST',
    data: { userIds: [usersByName.chief1] },
    status: 201,
  });
  await call('member1', `/api/notifications/conversations/${g1.id}/members/${usersByName.chief1}`, {
    method: 'DELETE',
  });
  // Kicked user (chief1) can no longer view group and got kicked notification
  await call('chief1', `/api/notifications/conversations/${g1.id}`, { status: 403 });
  const chiefMentions = (await call('chief1', '/api/notifications/list?category=mention')).value.items;
  assert.ok(chiefMentions.some((n) => n.eventType === 'group_kicked'));

  // 8. Group messaging: @mentions (single & @all), images, files, and solitaire (接龙)
  const mentionMsg = (await call('member1', `/api/notifications/conversations/${g1.id}/messages`, {
    method: 'POST',
    data: { body: '请 @组员乙 和 @个人用户丙 看一下图纸', mentions: [usersByName.member2] },
    status: 201,
  })).value.message;
  assert.ok(mentionMsg.mentions.users.some((u) => u.id === usersByName.member2));
  assert.ok(mentionMsg.mentions.users.some((u) => u.id === usersByName.personal1));
  const personalMentionNotifs = (await call('personal1', '/api/notifications/list?category=mention')).value.items;
  assert.ok(personalMentionNotifs.some((n) => n.eventType === 'group_mention' && n.title.includes('组员群1')));

  // Verify conversation list shows hasUnreadMention for personal1
  const personalConvs = (await call('personal1', '/api/notifications/conversations?kind=group')).value.conversations;
  const g1ForPersonal = personalConvs.find((c) => c.id === g1.id);
  assert.equal(g1ForPersonal.hasUnreadMention, true);
  assert.ok(g1ForPersonal.unreadCount >= 1);

  // Upload valid PNG image in group
  const imgForm = new FormData();
  imgForm.append('file', new Blob([VALID_PNG], { type: 'image/png' }), 'test-shot.png');
  imgForm.append('kind', 'image');
  imgForm.append('body', '现场拍照 @所有人');
  const imgMsg = (await call('member2', `/api/notifications/conversations/${g1.id}/upload`, {
    method: 'POST',
    formData: imgForm,
    status: 201,
  })).value.message;
  assert.equal(imgMsg.kind, 'image');
  assert.equal(imgMsg.mentions.all, true);
  assert.equal(imgMsg.attachment.mimeType, 'image/png');

  // Authorized group member can load image inline; non-member (chief1) gets 403!
  const imgRes = await fetch(origin + imgMsg.attachment.inlineUrl, { headers: { Cookie: cookies.personal1 } });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), VALID_PNG);
  const forbiddenImg = await fetch(origin + imgMsg.attachment.inlineUrl, { headers: { Cookie: cookies.chief1 } });
  assert.equal(forbiddenImg.status, 403);

  // Reject spoofed non-image uploaded with kind=image
  const fakeImgForm = new FormData();
  fakeImgForm.append('file', new Blob([Buffer.from('<svg onload=alert(1)>')], { type: 'image/svg+xml' }), 'evil.svg');
  fakeImgForm.append('kind', 'image');
  await call('member2', `/api/notifications/conversations/${g1.id}/upload`, {
    method: 'POST',
    formData: fakeImgForm,
    status: 422,
  });

  // Upload general file in group -> served with attachment & nosniff
  const fileForm = new FormData();
  fileForm.append('file', new Blob([Buffer.from('STEP-DATA-EXAMPLE')], { type: 'application/octet-stream' }), 'bracket.step');
  fileForm.append('kind', 'file');
  const fileMsg = (await call('personal1', `/api/notifications/conversations/${g1.id}/upload`, {
    method: 'POST',
    formData: fileForm,
    status: 201,
  })).value.message;
  assert.equal(fileMsg.kind, 'file');
  const fileRes = await fetch(origin + fileMsg.attachment.url, { headers: { Cookie: cookies.member1 } });
  assert.equal(fileRes.status, 200);
  assert.match(fileRes.headers.get('content-disposition'), /attachment;/);
  assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await fileRes.text(), 'STEP-DATA-EXAMPLE');

  // Solitaire (接龙) in group: create -> join -> edit -> close -> reject join on closed
  const solCreated = (await call('member2', `/api/notifications/conversations/${g1.id}/solitaires`, {
    method: 'POST',
    data: { title: '周六调试报名', description: '请填写姓名和时间', initialEntry: '组员乙 - 上午', allowMultiple: true },
    status: 201,
  })).value;
  assert.equal(solCreated.solitaire.entries.length, 1);

  const solJoined = (await call('personal1', `/api/notifications/solitaires/${solCreated.solitaire.id}/entries`, {
    method: 'POST',
    data: { content: '个人用户丙 - 下午' },
    status: 201,
  })).value.solitaire;
  assert.equal(solJoined.entries.length, 2);
  const myEntryId = solJoined.entries[1].id;

  // personal1 can edit own entry; member2 cannot edit personal1's entry (not owner of group, not owner of entry)
  await call('member2', `/api/notifications/solitaires/${solCreated.solitaire.id}/entries/${myEntryId}`, {
    method: 'PATCH',
    data: { content: '篡改' },
    status: 403,
  });
  const solEdited = (await call('personal1', `/api/notifications/solitaires/${solCreated.solitaire.id}/entries/${myEntryId}`, {
    method: 'PATCH',
    data: { content: '个人用户丙 - 全天' },
  })).value.solitaire;
  assert.equal(solEdited.entries[1].content, '个人用户丙 - 全天');

  // Creator closes solitaire -> joining rejected with 409
  await call('member2', `/api/notifications/solitaires/${solCreated.solitaire.id}`, {
    method: 'PATCH',
    data: { status: 'closed' },
  });
  await call('member1', `/api/notifications/solitaires/${solCreated.solitaire.id}/entries`, {
    method: 'POST',
    data: { content: '晚到了' },
    status: 409,
  });

  // 9. Universal 1-on-1 Direct Messages + live read/unread receipts (anyone <-> anyone, including personalOnly <-> admin)
  const dmConv = (await call('personal1', '/api/notifications/dm', {
    method: 'POST',
    data: { targetUserId: usersByName.admin },
  })).value.conversation;
  const dmMsg1 = (await call('personal1', `/api/notifications/conversations/${dmConv.id}/messages`, {
    method: 'POST',
    data: { body: '管理员你好，我有一点使用建议' },
    status: 201,
  })).value.message;
  const adminSummary = (await call('admin', '/api/notifications/summary')).value;
  assert.ok(adminSummary.dmUnread >= 1);
  assert.ok(adminSummary.totalUnread >= adminSummary.dmUnread + adminSummary.systemUnread);

  // Before admin reads: sender sees unread receipt both in conversation detail and DM sidebar list
  const senderBeforeRead = (await call('personal1', `/api/notifications/conversations/${dmConv.id}`)).value;
  assert.equal(senderBeforeRead.conversation.peerLastReadMessageId, 0);
  assert.equal(senderBeforeRead.conversation.lastMessageBySelf, true);
  assert.equal(senderBeforeRead.conversation.lastMessageReadByPeer, false);
  assert.equal(senderBeforeRead.messages[0].readByPeer, false);
  const senderDmListBefore = (await call('personal1', '/api/notifications/conversations?kind=dm')).value.conversations;
  const senderDmRowBefore = senderDmListBefore.find((c) => c.id === dmConv.id);
  assert.equal(senderDmRowBefore.lastMessageBySelf, true);
  assert.equal(senderDmRowBefore.lastMessageReadByPeer, false);

  // Open SSE stream for personal1 so we verify real-time read_receipt push when admin reads
  const receiptSseAbort = new AbortController();
  const receiptSseRes = await fetch(origin + '/api/notifications/stream', {
    headers: { Cookie: cookies.personal1 },
    signal: receiptSseAbort.signal,
  });
  assert.equal(receiptSseRes.status, 200);
  const receiptReader = receiptSseRes.body.getReader();
  const receiptDecoder = new TextDecoder();
  let receiptBuf = '';
  const waitReceiptSse = async (needle, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!receiptBuf.includes(needle)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for "${needle}" in DM receipt SSE: ${receiptBuf}`);
      const next = await Promise.race([
        receiptReader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DM receipt SSE timeout')), left)),
      ]);
      if (next.done) return false;
      receiptBuf += receiptDecoder.decode(next.value, { stream: true });
    }
    return true;
  };
  assert.equal(await waitReceiptSse('event: connected'), true);

  // Admin opens & marks DM read -> personal1 immediately receives read_receipt SSE
  const adminDmDetail = (await call('admin', `/api/notifications/conversations/${dmConv.id}`)).value;
  assert.equal(adminDmDetail.messages.length, 1);
  await call('admin', `/api/notifications/conversations/${dmConv.id}/read`, {
    method: 'POST',
    data: { lastMessageId: dmMsg1.id },
  });
  assert.equal((await call('admin', '/api/notifications/summary')).value.dmUnread, 0);
  assert.equal(await waitReceiptSse('"action":"read_receipt"'), true, 'sender should receive live read_receipt SSE');
  assert.ok(receiptBuf.includes(`"lastReadMessageId":${dmMsg1.id}`));
  receiptSseAbort.abort();

  // After admin reads msg1: sender sees msg1 as read; sending msg2 shows msg1=read, msg2=unread
  const senderAfterRead = (await call('personal1', `/api/notifications/conversations/${dmConv.id}`)).value;
  assert.equal(senderAfterRead.conversation.peerLastReadMessageId, dmMsg1.id);
  assert.equal(senderAfterRead.conversation.lastMessageReadByPeer, true);
  assert.equal(senderAfterRead.messages[0].readByPeer, true);

  const dmMsg2 = (await call('personal1', `/api/notifications/conversations/${dmConv.id}/messages`, {
    method: 'POST',
    data: { body: '另外还有一条补充消息' },
    status: 201,
  })).value.message;
  const senderMixed = (await call('personal1', `/api/notifications/conversations/${dmConv.id}`)).value;
  assert.equal(senderMixed.messages.find((m) => m.id === dmMsg1.id).readByPeer, true);
  assert.equal(senderMixed.messages.find((m) => m.id === dmMsg2.id).readByPeer, false);
  assert.equal(senderMixed.conversation.lastMessageReadByPeer, false);

  // Non-participant (member2) cannot read private DM between personal1 & admin!
  await call('member2', `/api/notifications/conversations/${dmConv.id}`, { status: 403 });

  // Category read-all works cleanly
  await call('member1', '/api/notifications/read', { method: 'POST', data: { action: 'read-all', category: 'task' } });
  const m1Summary = (await call('member1', '/api/notifications/summary')).value;
  assert.equal(m1Summary.byCategory.task, 0);
  assert.ok(m1Summary.byCategory.repo > 0, 'marking task read should not clear repo unread');

  // 10. Unseen @mention preservation: marking read up to message M1 must NOT clear newer @mention M2
  await call('member2', '/api/notifications/read', { method: 'POST', data: { action: 'read-all', category: 'mention' } });
  const m1Msg = (await call('member1', `/api/notifications/conversations/${g1.id}/messages`, {
    method: 'POST',
    data: { body: '第一条提醒 @组员乙', mentions: [usersByName.member2] },
    status: 201,
  })).value.message;
  const m2Msg = (await call('member1', `/api/notifications/conversations/${g1.id}/messages`, {
    method: 'POST',
    data: { body: '第二条未看提醒 @组员乙', mentions: [usersByName.member2] },
    status: 201,
  })).value.message;
  await call('member2', `/api/notifications/conversations/${g1.id}/read`, {
    method: 'POST',
    data: { lastMessageId: m1Msg.id },
  });
  const m2UnreadMentions = (await call('member2', '/api/notifications/list?category=mention&unread=1')).value.items;
  assert.ok(!m2UnreadMentions.some((n) => n.meta?.messageId === m1Msg.id), 'M1 mention should be marked read');
  assert.ok(m2UnreadMentions.some((n) => n.meta?.messageId === m2Msg.id), 'Newer M2 mention must remain unread');

  // 11. Task transfer + unassign must NOT leak new task title or new teamId to removed assignee
  const mechTeamId = 'mechanical';
  const secondTeamId = 'electronics';
  await call('admin', '/api/admin/duties', { method: 'POST', data: { action: 'add_member', teamId: secondTeamId, userId: usersByName.member2 } });
  const secretTask = (await call('admin', '/api/tasks', {
    method: 'POST',
    data: {
      mode: 'assign',
      teamId: mechTeamId,
      title: '旧任务公开标题',
      description: '原始描述',
      dueDate: '2026-12-28',
      dueTime: '18:00',
      assigneeIds: [usersByName.member1, usersByName.member2],
    },
    status: 201,
  })).value.task;
  await call('admin', `/api/tasks/${secretTask.number}`, {
    method: 'PATCH',
    data: {
      action: 'edit',
      teamId: secondTeamId,
      title: '机密转组新标题XYZ',
      assigneeIds: [usersByName.member2],
    },
  });
  const m1TaskNotifs = (await call('member1', '/api/notifications/list?category=task')).value.items;
  const unassignNotif = m1TaskNotifs.find((n) => n.eventType === 'task_unassigned' && n.meta?.taskNumber === secretTask.number);
  assert.ok(unassignNotif, 'removed assignee should receive unassign notification');
  assert.ok(unassignNotif.title.includes('旧任务公开标题'), 'should reference old task title');
  assert.ok(!unassignNotif.title.includes('机密转组新标题XYZ'), 'must not leak new title');
  assert.equal(unassignNotif.meta.teamId, mechTeamId, 'must not leak new teamId');

  // 11b. personalOnly user who filed a repo issue must NOT receive internal repo code commit notifications
  await call('personal1', '/api/issue-hub', {
    method: 'POST',
    data: { target: 'repo', repo: 'chassis-cad', title: '个人账号提交的仓库Issue', body: '测试问题' },
    status: 201,
  });
  await call('admin', '/api/repos/chassis-cad/file', {
    method: 'PUT',
    data: { branch: 'main', path: 'internal/secret-spec.txt', text: 'internal-only', message: '机密内部代码提交' },
  });
  const personalRepoNotifs = (await call('personal1', '/api/notifications/list?category=repo')).value.items;
  assert.ok(
    !personalRepoNotifs.some((n) => n.body.includes('secret-spec.txt') || n.body.includes('机密内部代码提交')),
    'personalOnly account must NOT receive internal repo commit notifications'
  );

  // 12. Applicant who is also procurement chief should NOT receive duplicate notifications on lead approve
  await call('admin', '/api/admin/duties', { method: 'POST', data: { action: 'add_member', teamId: mechTeamId, userId: usersByName.chief1 } });
  await call('chief1', '/api/notifications/read', { method: 'POST', data: { action: 'read-all', category: 'all' } });
  const chiefOwnReq = (await call('chief1', '/api/procurement/requests', {
    method: 'POST',
    data: {
      teamId: mechTeamId,
      title: '负责人自申采购测试',
      items: [{ name: '轴承', spec: '608', quantity: 2, unit: '个', unitPrice: 10 }],
    },
    status: 201,
  })).value.request;
  await call('chief1', `/api/procurement/requests/${chiefOwnReq.id}/actions`, {
    method: 'POST',
    data: { action: 'submit' },
  });
  await call('leader1', `/api/procurement/requests/${chiefOwnReq.id}/actions`, {
    method: 'POST',
    data: { action: 'approve', note: '同意采购' },
  });
  const chiefApproveNotifs = (await call('chief1', '/api/notifications/list?category=all&unread=1')).value.items
    .filter((n) => n.meta?.requestId === chiefOwnReq.id && n.eventType === 'procurement_lead_approved');
  assert.equal(chiefApproveNotifs.length, 1, 'applicant who is also chief must receive 1 notification, not 2');

  // 13. SSE live delivery + immediate disconnect upon admin credential revocation
  const sseAbort = new AbortController();
  const sseRes = await fetch(origin + '/api/notifications/stream', {
    headers: { Cookie: cookies.member2 },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  const readUntil = async (needle, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!sseBuf.includes(needle)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for "${needle}" in SSE stream: ${sseBuf}`);
      const next = await Promise.race([
        sseReader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('SSE read timeout')), left)),
      ]);
      if (next.done) return false;
      sseBuf += decoder.decode(next.value, { stream: true });
    }
    return true;
  };
  assert.equal(await readUntil('event: connected'), true);
  // Trigger a DM to member2 -> should arrive over SSE
  const sseDm = (await call('admin', '/api/notifications/dm', {
    method: 'POST',
    data: { targetUserId: usersByName.member2 },
  })).value.conversation;
  await call('admin', `/api/notifications/conversations/${sseDm.id}/messages`, {
    method: 'POST',
    data: { body: 'SSE实时送达测试' },
    status: 201,
  });
  assert.equal(await readUntil('event: chat'), true, 'SSE stream should deliver chat event in real time');

  // Revoke member2 credentials -> SSE stream must close immediately!
  await call('admin', `/api/admin/users/${usersByName.member2}/credentials`, { method: 'DELETE' });
  const closedAfterRevoke = await Promise.race([
    (async () => {
      for (;;) {
        const chunk = await sseReader.read();
        if (chunk.done) return true;
      }
    })(),
    new Promise((resolve) => setTimeout(() => resolve(false), 2500)),
  ]);
  sseAbort.abort();
  assert.equal(closedAfterRevoke, true, 'SSE stream must close immediately when credentials are revoked');
});

test('transferNotificationsOnClaim preserves self-DM history and third-party DM read progress + preview', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-claim-notify-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  // Run in isolated child process with its own DATA_DIR so we test transferNotificationsOnClaim & rollback-safe SSE directly
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const script = `
    import assert from 'node:assert/strict';
    import { db, now } from './backend/store.mjs';
    import { createNotification, transferNotificationsOnClaim } from './backend/notifications.mjs';

    const at = now();
    const uReserved = Number(db.prepare("INSERT INTO users(username,display_name,role,created_at) VALUES('reserved_u','预建用户','reader',?)").run(at).lastInsertRowid);
    const uTarget = Number(db.prepare("INSERT INTO users(username,display_name,role,created_at) VALUES('target_u','已登录用户','writer',?)").run(at).lastInsertRowid);
    const uPeer = Number(db.prepare("INSERT INTO users(username,display_name,role,created_at) VALUES('peer_u','第三方成员','writer',?)").run(at).lastInsertRowid);

    // 1. Self-DM between reserved & target with 1 message and 1 attachment (MUST be preserved, not deleted)
    const selfDmId = '11111111-1111-4111-8111-111111111111';
    const selfKey = Math.min(uReserved, uTarget) + ':' + Math.max(uReserved, uTarget);
    db.prepare("INSERT INTO chat_conversations(id,kind,dm_key,title,announcement,owner_id,created_by,last_message_id,last_message_at,last_message_preview,created_at,updated_at) VALUES(?,'dm',?,'','',NULL,?,0,?,'历史附件',?,?)")
      .run(selfDmId, selfKey, uTarget, at, at, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(selfDmId, uReserved, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(selfDmId, uTarget, at);
    const attId = '22222222-2222-4222-8222-222222222222';
    db.prepare("INSERT INTO chat_attachments(id,conversation_id,uploader_id,kind,original_name,mime_type,size_bytes,storage_name,created_at) VALUES(?,?,?,'file','notes.txt','application/octet-stream',12,?,?)")
      .run(attId, selfDmId, uTarget, attId, at);
    const selfMsgId = Number(db.prepare("INSERT INTO chat_messages(conversation_id,sender_id,kind,body,mentions_json,attachment_id,created_at) VALUES(?,?,'file','重要历史文件','{}',?,?)")
      .run(selfDmId, uTarget, attId, at).lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=? WHERE id=?').run(selfMsgId, selfDmId);

    // 2. Two overlapping DMs with third-party uPeer: existing (target<->peer) and source (reserved<->peer)
    const dmTargetPeer = '33333333-3333-4333-8333-333333333333';
    const dmReservedPeer = '44444444-4444-4444-8444-444444444444';
    const keyTP = Math.min(uTarget, uPeer) + ':' + Math.max(uTarget, uPeer);
    const keyRP = Math.min(uReserved, uPeer) + ':' + Math.max(uReserved, uPeer);
    db.prepare("INSERT INTO chat_conversations(id,kind,dm_key,title,announcement,owner_id,created_by,last_message_id,last_message_at,last_message_preview,created_at,updated_at) VALUES(?,'dm',?,'','',NULL,?,0,?,'旧预览',?,?)")
      .run(dmTargetPeer, keyTP, uTarget, at, at, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(dmTargetPeer, uTarget, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(dmTargetPeer, uPeer, at);
    const oldMsgId = Number(db.prepare("INSERT INTO chat_messages(conversation_id,sender_id,kind,body,mentions_json,created_at) VALUES(?,?,'text','旧消息','{}',?)")
      .run(dmTargetPeer, uPeer, at).lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=? WHERE id=?').run(oldMsgId, dmTargetPeer);
    db.prepare('UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?').run(oldMsgId, dmTargetPeer, uTarget);

    db.prepare("INSERT INTO chat_conversations(id,kind,dm_key,title,announcement,owner_id,created_by,last_message_id,last_message_at,last_message_preview,created_at,updated_at) VALUES(?,'dm',?,'','',NULL,?,0,?,'新消息预览',?,?)")
      .run(dmReservedPeer, keyRP, uPeer, at, at, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(dmReservedPeer, uReserved, at);
    db.prepare("INSERT INTO chat_members(conversation_id,user_id,role,joined_at,last_read_message_id) VALUES(?,?,'member',?,0)").run(dmReservedPeer, uPeer, at);
    const newerMsgId = Number(db.prepare("INSERT INTO chat_messages(conversation_id,sender_id,kind,body,mentions_json,created_at) VALUES(?,?,'text','最新合并消息内容','{}',?)")
      .run(dmReservedPeer, uPeer, at).lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=? WHERE id=?').run(newerMsgId, dmReservedPeer);
    db.prepare('UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?').run(newerMsgId, dmReservedPeer, uReserved);

    // Run claim migration inside a transaction & delete reserved user with foreign_keys=ON
    db.exec('BEGIN IMMEDIATE');
    transferNotificationsOnClaim(uReserved, uTarget);
    db.prepare('DELETE FROM users WHERE id=?').run(uReserved);
    db.exec('COMMIT');

    // Verify self-DM and its message & attachment survived intact
    const selfConv = db.prepare('SELECT * FROM chat_conversations WHERE id=?').get(selfDmId);
    assert.ok(selfConv, 'non-empty self-DM must be preserved');
    assert.equal(selfConv.dm_key, uTarget + ':' + uTarget);
    assert.ok(db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(selfMsgId), 'self-DM message preserved');
    assert.ok(db.prepare('SELECT 1 FROM chat_attachments WHERE id=?').get(attId), 'self-DM attachment preserved');

    // Verify merged third-party DM updated preview and preserved read cursor
    const mergedConv = db.prepare('SELECT * FROM chat_conversations WHERE id=?').get(dmTargetPeer);
    assert.equal(mergedConv.last_message_id, newerMsgId);
    assert.equal(mergedConv.last_message_preview, '最新合并消息内容');
    const targetMember = db.prepare('SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?').get(dmTargetPeer, uTarget);
    assert.equal(targetMember.last_read_message_id, newerMsgId, 'source read cursor must be preserved');

    // Verify rollback leaves 0 notification rows
    db.exec('BEGIN IMMEDIATE');
    createNotification({ recipients: [uTarget], category: 'task', eventType: 'rollback_test', title: '应回滚' });
    db.exec('ROLLBACK');
    const rolledBack = db.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE event_type='rollback_test'").get().n;
    assert.equal(rolledBack, 0);
    console.log('CLAIM_OK');
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, DATA_DIR: dir, AUTH_PROVIDER: 'local' },
  });
  assert.match(stdout, /CLAIM_OK/);
});

test('android background notification changes API bootstraps cleanly and isolates SSE pool', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-notify-android-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    env: { ...process.env, DATA_DIR: dir, AUTH_PROVIDER: 'local', WORKSPACE_NAME: 'polar-lab' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let errBuf = '';
  child.stderr.on('data', (b) => { errBuf += b; });
  child.stdout.resume();
  t.after(async () => {
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    once(child, 'exit').then(() => { throw new Error(errBuf || 'server exited'); }),
  ]);
  const setup = await fetch(origin + '/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  assert.equal(setup.status, 201);
  const ownerCookie = setup.headers.get('set-cookie').split(';')[0];

  const createdUser = await fetch(origin + '/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ username: 'member', name: '成员甲', role: 'writer', password: 'member-password-123' }),
  });
  assert.equal(createdUser.status, 201);
  const memberId = (await createdUser.json()).user.id;
  const memberLogin = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'member', password: 'member-password-123' }),
  });
  assert.equal(memberLogin.status, 200);
  const memberCookie = memberLogin.headers.get('set-cookie').split(';')[0];

  const boot = await fetch(origin + '/api/notifications/changes?bootstrap=1', { headers: { Cookie: memberCookie } }).then((r) => r.json());
  assert.equal(boot.ok, true);
  assert.equal(boot.bootstrap, true);
  assert.deepEqual(boot.notifications, []);
  assert.deepEqual(boot.messages, []);
  assert.ok(boot.serverTimeMs > 1_700_000_000_000);

  const acBg = new AbortController();
  const acWeb = new AbortController();
  t.after(() => { acBg.abort(); acWeb.abort(); });
  const bgStream = await fetch(origin + '/api/notifications/stream?client=android-bg', {
    headers: { Cookie: memberCookie },
    signal: acBg.signal,
  });
  const webStreams = await Promise.all([1, 2, 3].map(() => fetch(origin + '/api/notifications/stream', {
    headers: { Cookie: memberCookie },
    signal: acWeb.signal,
  })));
  assert.equal(bgStream.status, 200);
  for (const s of webStreams) assert.equal(s.status, 200);

  const dmRes = await fetch(origin + '/api/notifications/dm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ targetUserId: memberId }),
  });
  assert.equal(dmRes.status, 200);
  const convId = (await dmRes.json()).conversation.id;
  const msgRes = await fetch(origin + `/api/notifications/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ body: '请查收 Android 推送测试' }),
  });
  assert.equal(msgRes.status, 201);

  const delta = await fetch(origin + `/api/notifications/changes?sinceNotifId=${boot.latestNotifId}&sinceChatId=${boot.latestChatId}`, {
    headers: { Cookie: memberCookie },
  }).then((r) => r.json());
  assert.equal(delta.bootstrap, false);
  assert.equal(delta.messages.length, 1);
  assert.equal(delta.messages[0].body, '请查收 Android 推送测试');
  assert.equal(delta.messages[0].linkUrl, `/notifications/#chat/${encodeURIComponent(convId)}`);

  // Opening a 2nd android-bg stream receives event: connected and doesn't crash server.
  const reader = bgStream.body.getReader();
  const firstChunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(firstChunk, /event: connected/);
  reader.releaseLock();
  acBg.abort();
  acWeb.abort();
});

test('general notifications and DMs fallback to Feishu bot ONLY when Android App background is offline and user switch is enabled', { timeout: 40000 }, async (t) => {
  const { createServer } = await import('node:http');
  const { DatabaseSync } = await import('node:sqlite');

  // Spin up local mock Feishu Open API server
  const feishuMessages = [];
  const mockFeishu = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith('/oauth/v3/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, access_token: 'mock-tenant-token', expires_in: 7200 }));
      return;
    }
    if (req.url.startsWith('/open-apis/im/v1/messages')) {
      feishuMessages.push({ url: req.url, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { message_id: 'om_mock_' + feishuMessages.length } }));
      return;
    }
    res.writeHead(404).end();
  });
  mockFeishu.listen(0, '127.0.0.1');
  await once(mockFeishu, 'listening');
  const feishuOrigin = `http://127.0.0.1:${mockFeishu.address().port}`;
  t.after(() => new Promise((r) => mockFeishu.close(r)));

  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-notify-feishu-fallback-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATA_DIR: dir,
      AUTH_PROVIDER: 'local',
      WORKSPACE_NAME: 'polar-lab',
      FEISHU_MOCK_ORIGIN: feishuOrigin,
      FEISHU_NOTIFY_APP_ID: 'cli_mock_notify_app',
      FEISHU_NOTIFY_APP_SECRET: 'mock_notify_secret',
      GITPOLAR_FEISHU_OFFLINE_FALLBACK: 'true',
      GITPOLAR_FEISHU_OFFLINE_GRACE_MS: '120',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let errBuf = '';
  child.stderr.on('data', (b) => { errBuf += b; });
  child.stdout.resume();
  t.after(async () => {
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    once(child, 'exit').then(() => { throw new Error(errBuf || 'server exited'); }),
  ]);

  const setup = await fetch(origin + '/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  assert.equal(setup.status, 201);
  const ownerCookie = setup.headers.get('set-cookie').split(';')[0];

  const createdUser = await fetch(origin + '/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ username: 'member', name: '李四', role: 'writer', password: 'member-password-123' }),
  });
  assert.equal(createdUser.status, 201);
  const memberId = (await createdUser.json()).user.id;

  // Bind Feishu identity for member
  const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  db.prepare('INSERT INTO feishu_identities(open_id, tenant_key, user_id, created_at) VALUES(?, ?, ?, ?)').run('ou_member_123', 'tenant_test', memberId, at);
  db.close();

  const memberLogin = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'member', password: 'member-password-123' }),
  });
  const memberCookie = memberLogin.headers.get('set-cookie').split(';')[0];

  // Check initial GET /api/notifications/settings
  const initPref = await fetch(origin + '/api/notifications/settings', { headers: { Cookie: memberCookie } }).then((r) => r.json());
  assert.equal(initPref.feishuNotifyEnabled, true);
  assert.equal(initPref.feishuBound, true);
  assert.equal(initPref.androidAppOnline, false);

  // 1. Android App is OFFLINE -> DM triggers Feishu bot fallback push immediately!
  const dmOpen = await fetch(origin + '/api/notifications/dm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ targetUserId: memberId }),
  }).then((r) => r.json());
  const convId = dmOpen.conversation.id;

  const dmSend1 = await fetch(origin + `/api/notifications/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ body: '离线时发来的私信，应转发飞书' }),
  });
  assert.equal(dmSend1.status, 201);
  for (let i = 0; i < 30 && feishuMessages.length < 1; i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(feishuMessages.length, 1);
  assert.equal(feishuMessages[0].body.receive_id, 'ou_member_123');
  assert.match(feishuMessages[0].body.content, /离线时发来的私信，应转发飞书/);

  // 2. Android App connects background SSE (?client=android-bg) AND pulls /changes -> ONLINE, NO Feishu duplicate!
  const acBg = new AbortController();
  t.after(() => acBg.abort());
  const bgStream = await fetch(origin + '/api/notifications/stream?client=android-bg', {
    headers: { Cookie: memberCookie, 'User-Agent': 'Mozilla/5.0 GitpolarAndroid/1.0.6' },
    signal: acBg.signal,
  });
  assert.equal(bgStream.status, 200);
  const onlinePref = await fetch(origin + '/api/notifications/settings', { headers: { Cookie: memberCookie } }).then((r) => r.json());
  assert.equal(onlinePref.androidAppOnline, true);

  const dmSend2 = await fetch(origin + `/api/notifications/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ body: 'App 后台在线时的消息，不应发飞书' }),
  });
  assert.equal(dmSend2.status, 201);
  // Simulate alive GitpolarPushService pulling /changes immediately upon SSE ping
  await fetch(origin + '/api/notifications/changes?sinceNotifId=0&sinceChatId=0', { headers: { Cookie: memberCookie } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(feishuMessages.length, 1, 'Online Android App that pulled /changes must NOT receive duplicate Feishu push');

  // 3. Disconnect Android App background SSE + turn OFF 接收飞书通知 -> NO Feishu push even when offline!
  acBg.abort();
  await new Promise((r) => setTimeout(r, 50));
  const offRes = await fetch(origin + '/api/notifications/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: memberCookie },
    body: JSON.stringify({ feishuNotifyEnabled: false }),
  }).then((r) => r.json());
  assert.equal(offRes.feishuNotifyEnabled, false);

  const dmSend3 = await fetch(origin + `/api/notifications/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ body: '关闭飞书通知开关后的离线消息' }),
  });
  assert.equal(dmSend3.status, 201);
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(feishuMessages.length, 1, 'Opted-out user must NOT receive Feishu push even when offline');
});
