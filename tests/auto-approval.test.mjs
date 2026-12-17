import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const exec = promisify(execFile);
const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAGUlEQVR4nGNkaGAgCTCRppxhVANRYDgEKwBC6wCYoXACLgAAAABJRU5ErkJggg==', 'base64');

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-auto-approval-'));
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
  async function call(user, path, { method = 'GET', data, status = 200, headers: extraHeaders = {} } = {}) {
    const res = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(user && cookies[user] ? { Cookie: cookies[user] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    if (user && res.headers.has('set-cookie')) {
      cookies[user] = res.headers.get('set-cookie').split(';')[0];
    }
    const text = await res.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    assert.equal(res.status, status, `${user || 'anon'} ${method} ${path} expected ${status}, got ${res.status}: ${text}`);
    return { status: res.status, value };
  }

  return { dir, origin, call };
}

async function uploadProcurementFile(origin, cookie, name, content = 'ISO-10303-21;\nEND-ISO-10303-21;\n') {
  const res = await fetch(origin + '/api/procurement/files?name=' + encodeURIComponent(name), {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from(content, 'utf8'),
  });
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  return data.file;
}

test('unified auto-approval covers permissions, procurement/CNC cascade, tasks, exams, homework, PRs, backlog apply, and live revocation', { timeout: 90000 }, async (t) => {
  const { dir, origin, call } = await startFixture(t);

  // 1. Setup accounts
  await call('owner', '/api/setup', { method: 'POST', data: { username: 'owner', password: 'auto-approval-password' }, status: 201 });
  const usersToCreate = [
    ['lead1', 'writer'],
    ['lead2', 'writer'],
    ['chief', 'writer'],
    ['cncmgr', 'writer'],
    ['member', 'writer'],
  ];
  for (const [username, role] of usersToCreate) {
    await call('owner', '/api/users', { method: 'POST', data: { username, password: 'auto-approval-password', role }, status: 201 });
    await call(username, '/api/login', { method: 'POST', data: { username, password: 'auto-approval-password' } });
  }

  // Promote owner to superAdmin in site_permission_setup so superAdmin override paths are tested too
  const usersRes = (await call('owner', '/api/users')).value.users;
  const uid = (name) => usersRes.find((u) => u.username === name).id;
  {
    const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
    try {
      db.prepare('INSERT OR REPLACE INTO site_permission_setup(id, user_id) VALUES(1, ?)').run(uid('owner'));
    } finally {
      db.close();
    }
  }

  // Create second team (hardware) and assign duties
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'create_team', id: 'hardware', name: '硬件组' } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'add_leader', teamId: 'mechanical', userId: uid('lead1') } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'add_leader', teamId: 'mechanical', userId: uid('lead2') } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'add_member', teamId: 'mechanical', userId: uid('member') } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'add_buyer', userId: uid('chief') } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'add_cnc', userId: uid('cncmgr') } });

  // 2. Verify session/profile permissions & unauthorized rejection
  const memberSession = (await call('member', '/api/session')).value;
  assert.equal(memberSession.capabilities.autoApproval, false);
  const memberProfile = (await call('member', '/api/profiles/member')).value;
  assert.equal(memberProfile.canManageAutoApproval, false);
  const memberAa = (await call('member', '/api/me/auto-approvals')).value;
  assert.equal(memberAa.hasPermissions, false);
  assert.equal(memberAa.rules.length, 0);
  await call('member', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_lead', scopeId: 'mechanical', enabled: true },
    status: 403,
  });

  // Viewing someone else's profile must NOT expose autoApproval fields
  const leadProfileAsMember = (await call('member', '/api/profiles/lead1')).value;
  assert.equal(leadProfileAsMember.own, false);
  assert.equal(leadProfileAsMember.canManageAutoApproval, undefined);
  assert.equal(leadProfileAsMember.autoApprovalSummary, undefined);

  // Lead1 sees mechanical rules only; cannot configure hardware or chief
  const lead1Session = (await call('lead1', '/api/session')).value;
  assert.equal(lead1Session.capabilities.autoApproval, true);
  const lead1Profile = (await call('lead1', '/api/profiles/lead1')).value;
  assert.equal(lead1Profile.canManageAutoApproval, true);
  const lead1Aa = (await call('lead1', '/api/me/auto-approvals')).value;
  assert.equal(lead1Aa.hasPermissions, true);
  const lead1Keys = lead1Aa.rules.map((r) => `${r.approvalType}:${r.scopeId}`).sort();
  assert.deepEqual(lead1Keys, [
    'cnc_lead:mechanical',
    'exam_attempt:mechanical',
    'homework_submission:mechanical',
    'procurement_lead:mechanical',
    'task_review:mechanical',
  ]);
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_lead', scopeId: 'hardware', enabled: true },
    status: 403,
  });
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_chief', scopeId: '', enabled: true },
    status: 403,
  });

  // Chief sees ONLY procurement_chief; CNC manager sees ONLY cnc_manager
  const chiefAa = (await call('chief', '/api/me/auto-approvals')).value;
  assert.deepEqual(chiefAa.rules.map((r) => `${r.approvalType}:${r.scopeId}`), ['procurement_chief:']);
  const cncAa = (await call('cncmgr', '/api/me/auto-approvals')).value;
  assert.deepEqual(cncAa.rules.map((r) => `${r.approvalType}:${r.scopeId}`), ['cnc_manager:']);

  // 3. Procurement: Lead auto-approve -> stays approved when chief OFF; cascades to ordered when chief ON
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_lead', scopeId: 'mechanical', enabled: true, note: '机械常规标准件自动初审' },
  });
  const pc1 = (await call('member', '/api/procurement/requests', {
    method: 'POST',
    status: 201,
    data: {
      title: '自动初审测试螺栓',
      teamId: 'mechanical',
      submitImmediately: true,
      items: [{ kind: 'standard', category: '标准件', name: 'M3 螺丝', spec: 'M3x10', quantity: 20, unit: '颗', unitPriceCents: 100 }],
    },
  })).value.request;
  assert.equal(pc1.state, 'approved');
  assert.ok(pc1.events.some((e) => e.action === 'approve' && e.actorName === 'lead1' && e.note.includes('【自动审批】机械常规标准件自动初审')));

  // Chief sees pendingCount = 1 before enabling, then turns ON chief auto-approval
  let chiefState = (await call('chief', '/api/me/auto-approvals')).value;
  assert.equal(chiefState.summary.pendingCount, 1);
  await call('chief', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_chief', scopeId: '', enabled: true, note: '采购终审自动放行' },
  });
  // Existing pc1 stays approved until apply-pending is invoked
  assert.equal((await call('member', `/api/procurement/requests/${pc1.id}`)).value.request.state, 'approved');
  // Apply pending for chief -> approves pc1 into ordered
  const chiefApplied = (await call('chief', '/api/me/auto-approvals/apply-pending', { method: 'POST', data: {} })).value;
  assert.equal(chiefApplied.approvedTotal, 1);
  assert.equal(chiefApplied.state.summary.pendingCount, 0);
  const pc1After = (await call('member', `/api/procurement/requests/${pc1.id}`)).value.request;
  assert.equal(pc1After.state, 'ordered');
  assert.ok(pc1After.events.some((e) => e.action === 'chiefApprove' && e.actorName === 'chief' && e.note.includes('【自动审批】')));

  // New procurement request cascades all the way submitted -> approved -> ordered!
  const pc2 = (await call('member', '/api/procurement/requests', {
    method: 'POST',
    status: 201,
    data: {
      title: '二级联动自动审批单',
      teamId: 'mechanical',
      submitImmediately: true,
      items: [{ kind: 'standard', category: '电子元器件', name: 'XT60 插头', spec: '公母对', quantity: 5, unit: '对', unitPriceCents: 500 }],
    },
  })).value.request;
  assert.equal(pc2.state, 'ordered');
  assert.ok(pc2.events.some((e) => e.action === 'approve' && e.actorName === 'lead1'));
  assert.ok(pc2.events.some((e) => e.action === 'chiefApprove' && e.actorName === 'chief'));

  // 4. CNC: Cascade lead + cnc_manager auto-approval
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'cnc_lead', scopeId: 'mechanical', enabled: true },
  });
  await call('cncmgr', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'cnc_manager', scopeId: '', enabled: true, note: 'CNC 排产自动放行' },
  });
  // Retrieve member cookie for raw file upload
  const memberLoginRes = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'member', password: 'auto-approval-password' }),
  });
  const memberCookie = memberLoginRes.headers.get('set-cookie').split(';')[0];
  const stepFile = await uploadProcurementFile(origin, memberCookie, 'bracket.step');
  const cncReq = (await call('member', '/api/procurement/requests', {
    method: 'POST',
    status: 201,
    data: {
      requestKind: 'cnc',
      title: 'CNC 自动审批测试件',
      teamId: 'mechanical',
      submitImmediately: true,
      items: [{ kind: 'machining', category: 'CNC', process: 'CNC', name: '云台支架', material: '6061铝合金', spec: '阳极氧化', quantity: 2, unit: '件', fileId: stepFile.id }],
    },
  })).value.request;
  assert.equal(cncReq.state, 'ordered');
  assert.ok(cncReq.events.some((e) => e.action === 'approve' && e.actorName === 'lead1'));
  assert.ok(cncReq.events.some((e) => e.action === 'cncApprove' && e.actorName === 'cncmgr' && e.note.includes('【自动审批】')));

  // 5. SuperAdmin global procurement_lead:* must NOT self-override-approve SuperAdmin's own request when not formal lead
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_lead', scopeId: 'mechanical', enabled: false },
  });
  await call('chief', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_chief', scopeId: '', enabled: false },
  });
  await call('owner', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'procurement_lead', scopeId: '*', enabled: true },
  });
  const ownerSelfPc = (await call('owner', '/api/procurement/requests', {
    method: 'POST',
    status: 201,
    data: {
      title: '超管自提单不可越权自批',
      teamId: 'mechanical',
      submitImmediately: true,
      items: [{ kind: 'standard', category: '其他', name: '内六角扳手', spec: '2.5mm', quantity: 1, unit: '把', unitPriceCents: 1200 }],
    },
  })).value.request;
  assert.equal(ownerSelfPc.state, 'submitted');
  // Turn off owner global rule for subsequent tests
  await call('owner', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { setAllEnabled: false },
  });

  // 6. Tasks: propose auto-approval, targetLeaderId respect, and resubmit auto-approval
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'task_review', scopeId: 'mechanical', enabled: true, note: '机械任务自动立项' },
  });
  // Unspecified targetLeaderId -> lead1 auto-approves
  const task1 = (await call('member', '/api/tasks', {
    method: 'POST',
    status: 201,
    data: { mode: 'propose', teamId: 'mechanical', title: '底盘总装复检', dueDate: '2026-12-20', assigneeIds: [uid('member')] },
  })).value.task;
  assert.equal(task1.status, 'open');
  assert.equal(task1.reviewedBy, uid('lead1'));
  assert.ok(task1.reviewNote.includes('【自动审批】机械任务自动立项'));

  // Explicitly targeting lead2 (auto-approval OFF) -> stays pending_review, not hijacked by lead1
  const task2 = (await call('member', '/api/tasks', {
    method: 'POST',
    status: 201,
    data: { mode: 'propose', teamId: 'mechanical', targetLeaderId: uid('lead2'), title: '指定二号组长复核任务', dueDate: '2026-12-21', assigneeIds: [uid('member')] },
  })).value.task;
  assert.equal(task2.status, 'pending_review');
  // Lead2 rejects it, then enables auto-approval, member resubmits -> auto-approved!
  await call('lead2', `/api/tasks/${task2.number}`, {
    method: 'POST',
    data: { action: 'review', decision: 'reject', note: '补充验收标准' },
  });
  await call('lead2', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'task_review', scopeId: 'mechanical', enabled: true },
  });
  const task2Resub = (await call('member', `/api/tasks/${task2.number}`, {
    method: 'POST',
    data: { action: 'resubmit', description: '已补充验收标准' },
  })).value.task;
  assert.equal(task2Resub.status, 'open');
  assert.equal(task2Resub.reviewedBy, uid('lead2'));
  assert.ok(task2Resub.reviewNote.includes('【自动审批】'));

  // 7. Exams: attempt auto-approval on submit
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'exam_attempt', scopeId: 'mechanical', enabled: true, note: '机考自动核验通过' },
  });
  const examCreated = (await call('lead1', '/api/exams', {
    method: 'POST',
    status: 201,
    data: {
      title: '机械基础考核',
      teamId: 'mechanical',
      track: 'mechanical',
      scope: 'team',
      writtenDurationMin: 30,
      hasPractical: false,
      status: 'published',
    },
  })).value.exam;
  await call('lead1', `/api/exams/${examCreated.id}/questions`, {
    method: 'POST',
    status: 201,
    data: {
      section: 'written',
      type: 'single_choice',
      title: '常用铝合金牌号',
      prompt: '机器人结构件常用牌号是？',
      points: 10,
      config: { options: ['6061', 'Q235'], answer: '6061' },
    },
  });
  const attemptStart = (await call('member', `/api/exams/${examCreated.id}/start`, { method: 'POST', data: {}, status: 201 })).value;
  const attemptFinished = (await call('member', `/api/exams/attempts/${attemptStart.attempt.id}/finish-written`, {
    method: 'POST',
    data: { drafts: {} },
  })).value;
  assert.equal(attemptFinished.attempt.status, 'submitted');
  assert.equal(attemptFinished.attempt.reviewStatus, 'approved');
  const attemptDetail = (await call('lead1', `/api/exams/${examCreated.id}/attempts/${attemptStart.attempt.id}/detail`)).value;
  assert.equal(attemptDetail.attempt.reviewApprovedBy, uid('lead1'));
  assert.ok(attemptDetail.attempt.reviewNote.includes('【自动审批】机考自动核验通过'));

  // 8. Homework: submission auto-approval on submit
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'homework_submission', scopeId: 'mechanical', enabled: true, note: '机械作业自动放行' },
  });
  const hwCreated = (await call('lead1', '/api/homework', {
    method: 'POST',
    status: 201,
    data: {
      title: '第一周结构设计作业',
      teamId: 'mechanical',
      track: 'mechanical',
      scope: 'team',
      status: 'published',
      questions: [{ type: 'file_upload', title: '设计模型与文档', prompt: '上传方案文件', points: 100 }],
    },
  })).value.homework;
  const hwWork = (await call('member', `/api/homework/${hwCreated.id}/start`, { method: 'POST', data: {} })).value;
  const hwSub = (await call('member', `/api/homework/submissions/${hwWork.submission.id}/submit`, {
    method: 'POST',
    data: { drafts: {} },
  })).value;
  assert.equal(hwSub.submission.status, 'submitted');
  assert.equal(hwSub.submission.reviewStatus, 'approved');
  assert.equal(hwSub.submission.reviewApprovedBy, uid('lead1'));
  assert.ok(hwSub.submission.reviewNote.includes('【自动审批】机械作业自动放行'));

  // 9. Code PR review auto-approval (only for repos with requireReview=true, never self-approve)
  const repoCreated = (await call('lead1', '/api/repos', {
    method: 'POST',
    status: 201,
    data: { name: 'mech-cad-docs', description: '机械文档库' },
  })).value;
  const repoInit = (await call('lead1', '/api/repos/mech-cad-docs/file', {
    method: 'PUT',
    data: { branch: 'main', path: 'README.md', text: '# Mech\n', message: 'init' },
  })).value;
  await call('lead1', '/api/repos/mech-cad-docs/rules', {
    method: 'PUT',
    data: { auto: false, requireReview: true },
  });
  const lead1WithRepoAa = (await call('lead1', '/api/me/auto-approvals')).value;
  assert.ok(lead1WithRepoAa.rules.some((r) => r.approvalType === 'code_pull_review' && r.scopeId === repoCreated.id));
  await call('lead1', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'code_pull_review', scopeId: repoCreated.id, enabled: true, note: '文档 PR 自动评审' },
  });
  await call('member', '/api/repos/mech-cad-docs/branches', {
    method: 'POST',
    status: 201,
    data: { name: 'feat-doc', from: 'main' },
  });
  await call('member', '/api/repos/mech-cad-docs/file', {
    method: 'PUT',
    data: { branch: 'feat-doc', path: 'NOTES.md', text: 'notes', message: 'add notes', expectedHead: repoInit.oid },
  });
  const pr = (await call('member', '/api/repos/mech-cad-docs/pulls', {
    method: 'POST',
    status: 201,
    data: { title: '补充装配文档', body: 'test', base: 'main', head: 'feat-doc' },
  })).value;
  const prDetail = (await call('member', `/api/repos/mech-cad-docs/pulls/${pr.number}`)).value;
  assert.equal(prDetail.reviews.approved, true);
  assert.ok(prDetail.posts.some((p) => p.event === 'approve' && p.author === 'lead1' && p.body.includes('【自动审批】文档 PR 自动评审')));

  // Lead1 opening own PR must NOT self-approve
  await call('lead1', '/api/repos/mech-cad-docs/branches', {
    method: 'POST',
    status: 201,
    data: { name: 'lead-self', from: 'main' },
  });
  await call('lead1', '/api/repos/mech-cad-docs/file', {
    method: 'PUT',
    data: { branch: 'lead-self', path: 'SELF.md', text: 'self', message: 'self commit', expectedHead: repoInit.oid },
  });
  const selfPr = (await call('lead1', '/api/repos/mech-cad-docs/pulls', {
    method: 'POST',
    status: 201,
    data: { title: '本人 PR 不自审', body: '', base: 'main', head: 'lead-self' },
  })).value;
  const selfPrDetail = (await call('lead1', `/api/repos/mech-cad-docs/pulls/${selfPr.number}`)).value;
  assert.equal(selfPrDetail.reviews.approved, false);

  // 10. Dynamic revocation: remove lead1 from mechanical team leaders -> stale rule no longer triggers!
  await call('lead2', '/api/me/auto-approvals', { method: 'PUT', data: { setAllEnabled: false } });
  await call('owner', '/api/admin/duties', { method: 'POST', data: { action: 'remove_leader', teamId: 'mechanical', userId: uid('lead1') } });

  const lead1AfterRevoke = (await call('lead1', '/api/me/auto-approvals')).value;
  assert.ok(!lead1AfterRevoke.rules.some((r) => r.approvalType === 'task_review'));
  assert.ok(!lead1AfterRevoke.rules.some((r) => r.approvalType === 'homework_submission'));
  const taskAfterRevoke = (await call('member', '/api/tasks', {
    method: 'POST',
    status: 201,
    data: { mode: 'propose', teamId: 'mechanical', title: '撤职后不应再被旧组长自动审批', dueDate: '2026-12-25', assigneeIds: [uid('member')] },
  })).value.task;
  assert.equal(taskAfterRevoke.status, 'pending_review');

  // Lead2 turns on setAllEnabled and runs apply-pending -> picks up ownerSelfPc & taskAfterRevoke!
  await call('lead2', '/api/me/auto-approvals', { method: 'PUT', data: { setAllEnabled: true } });
  const lead2BeforeApply = (await call('lead2', '/api/me/auto-approvals')).value;
  assert.ok(lead2BeforeApply.summary.enabledPendingCount >= 2);
  const lead2Applied = (await call('lead2', '/api/me/auto-approvals/apply-pending', { method: 'POST', data: {} })).value;
  assert.ok(lead2Applied.approvedTotal >= 2);
  assert.equal(lead2Applied.state.summary.enabledPendingCount, 0);
  assert.equal((await call('owner', `/api/procurement/requests/${ownerSelfPc.id}`)).value.request.state, 'approved');
  assert.equal((await call('member', `/api/tasks/${taskAfterRevoke.number}`)).value.task.status, 'open');
});

test('album pull auto-approval merges new photo proposals and applies pending backlog', { timeout: 90000 }, async (t) => {
  const python = process.env.GITPOLAR_ALBUM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  try {
    await exec(python, ['-c', 'from PIL import Image'], { windowsHide: true });
  } catch {
    t.skip('Album upload integration requires Python with Pillow');
    return;
  }
  const { dir, origin, call } = await startFixture(t);
  await call('owner', '/api/setup', { method: 'POST', data: { username: 'owner', password: 'auto-approval-password' }, status: 201 });
  await call('owner', '/api/users', { method: 'POST', data: { username: 'albumowner', password: 'auto-approval-password', role: 'writer' }, status: 201 });
  await call('owner', '/api/users', { method: 'POST', data: { username: 'albumcoowner', password: 'auto-approval-password', role: 'writer' }, status: 201 });
  await call('owner', '/api/users', { method: 'POST', data: { username: 'shooter', password: 'auto-approval-password', role: 'writer' }, status: 201 });
  await call('albumowner', '/api/login', { method: 'POST', data: { username: 'albumowner', password: 'auto-approval-password' } });
  await call('albumcoowner', '/api/login', { method: 'POST', data: { username: 'albumcoowner', password: 'auto-approval-password' } });
  await call('shooter', '/api/login', { method: 'POST', data: { username: 'shooter', password: 'auto-approval-password' } });

  const albumRepo = (await call('albumowner', '/api/repos', {
    method: 'POST',
    status: 201,
    data: { name: 'team-photos', kind: 'album', description: '活动相册' },
  })).value;

  const albumCoownerId = (await call('owner', '/api/users')).value.users.find((u) => u.username === 'albumcoowner').id;
  {
    const db = new DatabaseSync(join(dir, 'gitpolar.sqlite'));
    try {
      db.prepare('INSERT INTO album_reviewers(repo_id,user_id,added_by,created_at) VALUES(?,?,?,?)')
        .run(albumRepo.id, albumCoownerId, 1, new Date().toISOString());
    } finally {
      db.close();
    }
  }

  const albumOwnerAa = (await call('albumowner', '/api/me/auto-approvals')).value;
  assert.ok(albumOwnerAa.rules.some((r) => r.approvalType === 'album_pull' && r.scopeId === albumRepo.id));
  const albumCoownerAa = (await call('albumcoowner', '/api/me/auto-approvals')).value;
  assert.ok(albumCoownerAa.rules.some((r) => r.approvalType === 'album_pull' && r.scopeId === albumRepo.id));

  // Get shooter cookie for raw PUT photo upload
  const loginRes = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'shooter', password: 'auto-approval-password' }),
  });
  const shooterCookie = loginRes.headers.get('set-cookie').split(';')[0];
  async function uploadPhoto(name) {
    const res = await fetch(origin + '/api/repos/team-photos/album/pulls/uploads?name=' + encodeURIComponent(name), {
      method: 'PUT',
      headers: { Origin: origin, Cookie: shooterCookie, 'Content-Type': 'application/octet-stream' },
      body: samplePng,
    });
    const val = await res.json();
    assert.equal(res.status, 201, JSON.stringify(val));
    return val;
  }

  // First proposal while auto-approval is OFF -> stays open, counted in pendingCount
  const initialSnap = (await call('shooter', '/api/repos/team-photos/album')).value;
  const img1 = await uploadPhoto('pic1.png');
  const pr1 = (await call('shooter', '/api/repos/team-photos/album/pulls', {
    method: 'POST',
    status: 201,
    data: { title: '赛前调试', date: '2026-12-10', activityName: '区域赛', uploads: [img1.id], expectedHead: initialSnap.oid, key: randomUUID() },
  })).value;
  assert.equal(pr1.state, 'open');

  const pendingAa = (await call('albumowner', '/api/me/auto-approvals')).value;
  const albumRule = pendingAa.rules.find((r) => r.approvalType === 'album_pull' && r.scopeId === albumRepo.id);
  assert.equal(albumRule.pendingCount, 1);

  // Enable auto-approval and apply pending -> merges pr1!
  await call('albumowner', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'album_pull', scopeId: albumRepo.id, enabled: true, note: '活动照片自动合入' },
  });
  const applied = (await call('albumowner', '/api/me/auto-approvals/apply-pending', { method: 'POST', data: {} })).value;
  assert.equal(applied.approvedTotal, 1);
  assert.equal((await call('shooter', `/api/repos/team-photos/album/pulls/${pr1.number}`)).value.state, 'merged');

  // Second proposal while auto-approval is ON -> immediately merged on create!
  const nextSnap = (await call('shooter', '/api/repos/team-photos/album')).value;
  const img2 = await uploadPhoto('pic2.png');
  const pr2 = (await call('shooter', '/api/repos/team-photos/album/pulls', {
    method: 'POST',
    status: 201,
    data: { title: '赛后合影', date: '2026-12-11', activityName: '区域赛', uploads: [img2.id], expectedHead: nextSnap.oid, key: randomUUID() },
  })).value;
  assert.equal(pr2.state, 'merged');
  const afterAlbum = (await call('albumowner', '/api/repos/team-photos/album')).value;
  assert.ok(afterAlbum.stats.photos >= 1);

  // Co-reviewer auto-approval also resolves and merges independently.
  await call('albumowner', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'album_pull', scopeId: albumRepo.id, enabled: false },
  });
  await call('albumcoowner', '/api/me/auto-approvals', {
    method: 'PUT',
    data: { approvalType: 'album_pull', scopeId: albumRepo.id, enabled: true, note: '共同负责人自动合入' },
  });
  const finalSnap = (await call('shooter', '/api/repos/team-photos/album')).value;
  const img3 = await uploadPhoto('pic3.png');
  const pr3 = (await call('shooter', '/api/repos/team-photos/album/pulls', {
    method: 'POST',
    status: 201,
    data: { title: '共同审核', date: '2026-12-12', activityName: '区域赛', uploads: [img3.id], expectedHead: finalSnap.oid, key: randomUUID() },
  })).value;
  assert.equal(pr3.state, 'merged');
});
