import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-duties-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    silent: true,
    env: {
      ...process.env,
      DATA_DIR: directory,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_PERSONAL_WORKSPACES: 'false',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
      IMMICH_BASE_URL: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-8192); });
  child.stdout.resume();
  const close = async () => {
    if (child.exitCode === null && child.connected) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    const origin = await Promise.race([
      once(child, 'message').then(([url]) => url),
      once(child, 'exit').then(() => { throw new Error(logs); }),
    ]);
    const cookies = {};
    const usersByKey = {};
    const request = (who, path, method = 'GET', data) => fetch(origin + path, {
      method,
      headers: {
        origin,
        ...(cookies[who] ? { cookie: cookies[who] } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const call = async (who, path, method = 'GET', data, status = 200) => {
      const res = await request(who, path, method, data);
      const text = await res.text();
      assert.equal(res.status, status, `${who} ${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
      return text ? JSON.parse(text) : null;
    };
    const password = 'duties-test-password-123';
    const setup = await request(null, '/api/setup', 'POST', { username: 'admin', name: '管理员', password });
    assert.equal(setup.status, 201);
    cookies.admin = setup.headers.get('set-cookie').split(';')[0];
    usersByKey.admin = (await setup.json()).user;

    for (const [key, name, role] of [
      ['ctrllead', '电控组长', 'writer'],
      ['mechlead', '机械组长', 'reader'],
      ['pcapprover', '采购代审员', 'writer'],
      ['taskapprover', '任务代审员', 'writer'],
      ['buyer1', '采购专员', 'reader'],
      ['buyer2', '特批采购员', 'reader'],
      ['pmuser', '项管专员', 'reader'],
      ['ungrouped', '待分组组员', 'writer'],
      ['dirmember', '通讯录组员', 'writer'],
    ]) {
      const { user } = await call('admin', '/api/users', 'POST', { username: key, name, password, role }, 201);
      usersByKey[key] = user;
    }

    // Seed Feishu directory rows for dirmember (机械组) and ungrouped ('')
    const db = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
    try {
      const stamp = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      db.prepare("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')").run();
      for (const [key, depts] of [['dirmember', '机械组'], ['ungrouped', '']]) {
        const uid = usersByKey[key].id;
        db.prepare('INSERT OR REPLACE INTO feishu_identities(open_id, tenant_key, user_id, created_at) VALUES(?, ?, ?, ?)')
          .run('open-' + key, 'tenant-1', uid, stamp);
        db.prepare('INSERT OR REPLACE INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, ?, ?, ?)')
          .run(uid, 'open-' + key, 'tenant-1', stamp);
        db.prepare('INSERT OR REPLACE INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed) VALUES(?, ?, ?, ?, 0, 1)')
          .run('tenant-1', 'union-' + key, uid, depts);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    for (const key of Object.keys(usersByKey)) {
      if (key === 'admin') continue;
      const login = await request(null, '/api/login', 'POST', { username: key, password });
      assert.equal(login.status, 200);
      cookies[key] = login.headers.get('set-cookie').split(';')[0];
    }

    return { origin, directory, call, usersByKey, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('admin central duties, group-leader member management, unified reading, and separate overrides', { timeout: 60000 }, async t => {
  const { directory, call, usersByKey: u, close } = await startFixture();
  t.after(close);

  await t.test('admin designates group leaders, buyers, PMs; group leaders enter duties console and manage own members only', async () => {
    // Non-admin non-leader cannot access /api/admin/duties
    await call('ctrllead', '/api/admin/duties', 'GET', undefined, 403);
    assert.equal((await call('ctrllead', '/api/session')).capabilities.adminConsole, false);

    // Initially only dirmember belongs to a Feishu-mapped team (机械组); everyone else is unassigned
    const initialDuties = await call('admin', '/api/admin/duties');
    const initialUnassignedIds = new Set(initialDuties.unassigned.map(x => x.userId));
    assert.equal(initialUnassignedIds.has(u.dirmember.id), false);
    assert.equal(initialUnassignedIds.has(u.ungrouped.id), true);
    assert.equal(initialUnassignedIds.has(u.ctrllead.id), true);
    assert.equal(initialUnassignedIds.has(u.buyer1.id), true);
    assert.equal(initialUnassignedIds.has(u.pmuser.id), true);

    // Admin designates ctrllead for 电控组, mechlead for 机械组, buyer1 for 采购, pmuser for 项管
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'embedded', userId: u.ctrllead.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'mechanical', userId: u.mechlead.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_buyer', userId: u.buyer1.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_pm', userId: u.pmuser.id });

    // Admin cross-group assigns pcapprover and taskapprover into 电控组
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'embedded', userId: u.pcapprover.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'embedded', userId: u.taskapprover.id });

    // Promoting an existing member (pcapprover) to leader AND repeating add_leader must be 100% idempotent,
    // and demoting back must preserve their explicit membership without dropping them into unassigned!
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'embedded', userId: u.pcapprover.id });
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'embedded', userId: u.pcapprover.id });
    const afterDemote = await call('admin', '/api/admin/duties', 'POST', { action: 'remove_leader', teamId: 'embedded', userId: u.pcapprover.id });
    assert.equal(afterDemote.teams.find(t => t.id === 'embedded').members.some(m => m.userId === u.pcapprover.id), true);
    assert.equal(afterDemote.unassigned.some(x => x.userId === u.pcapprover.id), false);

    // Group leader (even reader role like mechlead, or writer role like ctrllead) gets adminConsole=true, adminDutyOnly=true
    const ctrlSession = await call('ctrllead', '/api/session');
    assert.equal(ctrlSession.capabilities.adminConsole, true);
    assert.equal(ctrlSession.capabilities.adminDutyOnly, true);
    // Still blocked from full admin endpoints
    await call('ctrllead', '/api/admin/users', 'GET', undefined, 403);

    // Group leader sees only their own team in /api/admin/duties, candidates don't leak clubOffice, and global unassigned excludes other teams/buyers/PMs
    const leaderView = await call('ctrllead', '/api/admin/duties');
    assert.equal(leaderView.isLeaderOnly, true);
    assert.deepEqual(leaderView.teams.map(t => t.id), ['embedded']);
    assert.equal(leaderView.candidates.some(c => Object.hasOwn(c, 'clubOffice')), false);
    assert.deepEqual(
      leaderView.unassigned.map(x => x.userId).sort((a, b) => a - b),
      [u.admin.id, u.buyer2.id, u.ungrouped.id].sort((a, b) => a - b)
    );

    // ctrllead designates ungrouped into 电控组 -> immediately disappears from unassigned
    const afterAdd = await call('ctrllead', '/api/admin/duties', 'POST', {
      action: 'add_member',
      teamId: 'embedded',
      userId: u.ungrouped.id,
    });
    assert.ok(afterAdd.teams[0].members.some(m => m.userId === u.ungrouped.id));
    assert.equal(afterAdd.unassigned.some(x => x.userId === u.ungrouped.id), false);

    // ctrllead CANNOT designate members in 机械组, nor designate leaders/buyers/PMs
    await call('ctrllead', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'mechanical', userId: u.ungrouped.id }, 403);
    await call('ctrllead', '/api/admin/duties', 'POST', { action: 'add_leader', teamId: 'embedded', userId: u.ungrouped.id }, 403);
    await call('ctrllead', '/api/admin/duties', 'POST', { action: 'add_buyer', userId: u.ungrouped.id }, 403);
    await call('ctrllead', '/api/admin/duties', 'POST', { action: 'add_pm', userId: u.ungrouped.id }, 403);

    // mechlead (base role 'reader') can remove Feishu-listed dirmember from 机械组 — dirmember becomes unassigned immediately!
    const mechAfterRemove = await call('mechlead', '/api/admin/duties', 'POST', {
      action: 'remove_member',
      teamId: 'mechanical',
      userId: u.dirmember.id,
    });
    assert.equal(mechAfterRemove.teams[0].members.some(m => m.userId === u.dirmember.id), false);
    assert.equal(mechAfterRemove.unassigned.some(x => x.userId === u.dirmember.id), true);
    assert.deepEqual((await call('dirmember', '/api/repos')).userGroups, []);
    // Re-add dirmember via admin cross-team override into 电控组 -> disappears from unassigned again
    const afterReAdd = await call('admin', '/api/admin/duties', 'POST', {
      action: 'add_member',
      teamId: 'embedded',
      userId: u.dirmember.id,
    });
    assert.equal(afterReAdd.unassigned.some(x => x.userId === u.dirmember.id), false);
    assert.deepEqual((await call('dirmember', '/api/repos')).userGroups, ['电控组']);

    // Verify /api/admin/users reflects all central duties
    const { users } = await call('admin', '/api/admin/users');
    assert.equal(users.find(x => x.id === u.ctrllead.id).teamLeadership, '电控组组长');
    assert.equal(users.find(x => x.id === u.buyer1.id).procurementChief, 1);
    assert.equal(users.find(x => x.id === u.pmuser.id).clubOffice, '项管');

    // Verify ungrouped member added by ctrllead can immediately create repo in 电控组, see 电控组 tasks, and submit 电控组 procurement
    const createdRepo = await call('ungrouped', '/api/repos', 'POST', { name: 'ungrouped-now-embedded' }, 201);
    assert.equal(createdRepo.group, '电控组');
    const tasksData = await call('ungrouped', '/api/tasks');
    assert.deepEqual(tasksData.teams.map(t => t.id), ['embedded']);
    assert.deepEqual(tasksData.teams[0].leaders.map(l => l.userId), [u.ctrllead.id]);

    // Verify pmuser ('项管') has global procurement read access
    const pmMeta = await call('pmuser', '/api/procurement/meta');
    assert.equal(pmMeta.projectManager, true);
  });

  await t.test('procurement & tasks read from admin by default, while supporting independent approver overrides', async () => {
    // 1. Default mode: 电控组 procurement approver is ctrllead (from admin), chief is buyer1 (from admin)
    const req1 = (await call('ungrouped', '/api/procurement/requests', 'POST', {
      teamId: 'embedded',
      title: '默认跟随后台审批单',
      submitImmediately: true,
      items: [{ category: '线材', name: 'CAN线', quantity: 2, unit: '根', unitPriceCents: 500 }],
    }, 201)).request;
    assert.deepEqual(req1.reviewerIds, [u.ctrllead.id]);

    // ctrllead approves req1 -> goes to buyer1
    await call('ctrllead', `/api/procurement/requests/${req1.id}/actions`, 'POST', { action: 'approve' });
    const buyer1Inbox1 = (await call('buyer1', '/api/procurement/inbox')).requests.map(r => r.id);
    assert.ok(buyer1Inbox1.includes(req1.id));

    // 2. Separate Override: Set 电控组 procurement approver to pcapprover, while 电控组 group leader in admin stays ctrllead!
    await call('admin', '/api/procurement/approver-overrides', 'POST', {
      scope: 'team',
      action: 'set',
      teamId: 'embedded',
      userId: u.pcapprover.id,
    });
    // Also set separate chief override to buyer2
    await call('admin', '/api/procurement/approver-overrides', 'POST', {
      scope: 'chief',
      action: 'set',
      userId: u.buyer2.id,
    });

    // Verify Admin duties STILL has ctrllead as 电控组 leader and buyer1 as 采购,
    // and buyer2 (acting as effective chief override) is no longer listed as unassigned!
    const adminDuties = await call('admin', '/api/admin/duties');
    assert.deepEqual(adminDuties.teams.find(t => t.id === 'embedded').leaders.map(l => l.userId), [u.ctrllead.id]);
    assert.deepEqual(adminDuties.buyers.map(b => b.userId), [u.buyer1.id]);
    assert.equal(adminDuties.unassigned.some(x => x.userId === u.buyer2.id), false);

    // Verify Tasks STILL uses ctrllead as 电控组 leader!
    const tasksDefault = await call('ctrllead', '/api/tasks');
    assert.deepEqual(tasksDefault.teams.find(t => t.id === 'embedded').leaders.map(l => l.userId), [u.ctrllead.id]);

    // Submit a new procurement request req2 in 电控组 -> procurement approver is pcapprover, NOT ctrllead!
    const req2 = (await call('ungrouped', '/api/procurement/requests', 'POST', {
      teamId: 'embedded',
      title: '单独指定审批人采购单',
      submitImmediately: true,
      items: [{ category: '线材', name: 'GH1.25端子线', quantity: 5, unit: '根', unitPriceCents: 300 }],
    }, 201)).request;
    assert.deepEqual(req2.reviewerIds, [u.pcapprover.id]);

    // ctrllead cannot approve req2 (404/403), while pcapprover sees it in inbox and approves it!
    const ctrlInbox = (await call('ctrllead', '/api/procurement/inbox')).requests.map(r => r.id);
    assert.equal(ctrlInbox.includes(req2.id), false);
    const pcApproverInbox = (await call('pcapprover', '/api/procurement/inbox')).requests.map(r => r.id);
    assert.ok(pcApproverInbox.includes(req2.id));
    await call('pcapprover', `/api/procurement/requests/${req2.id}/actions`, 'POST', { action: 'approve' });

    // Chief stage now routes to buyer2, NOT buyer1!
    assert.equal((await call('buyer1', '/api/procurement/inbox')).requests.some(r => r.id === req2.id), false);
    assert.equal((await call('buyer2', '/api/procurement/inbox')).requests.some(r => r.id === req2.id), true);
    await call('buyer2', `/api/procurement/requests/${req2.id}/actions`, 'POST', { action: 'chiefApprove' });

    // 3. Separate Task Leader Override in /api/tasks/roster + reset back to admin default
    await call('admin', '/api/tasks/roster', 'POST', {
      action: 'set_leader_override',
      teamId: 'embedded',
      userId: u.taskapprover.id,
    });
    const tasksOverridden = await call('taskapprover', '/api/tasks');
    const embTaskTeam = tasksOverridden.teams.find(t => t.id === 'embedded');
    assert.equal(embTaskTeam.leaderOverridden, true);
    assert.equal(embTaskTeam.canManageMembers, false);
    assert.equal(tasksOverridden.user.canManageRoster, false);
    assert.deepEqual(embTaskTeam.leaders.map(l => l.userId), [u.taskapprover.id]);
    // Task-only override leader cannot modify central org members
    await call('taskapprover', '/api/tasks/roster', 'POST', {
      action: 'remove_member',
      teamId: 'embedded',
      userId: u.ungrouped.id,
    }, 403);
    // Admin duties STILL has ctrllead!
    assert.deepEqual((await call('admin', '/api/admin/duties')).teams.find(t => t.id === 'embedded').leaders.map(l => l.userId), [u.ctrllead.id]);

    // Reset both overrides -> immediately falls back to admin central duties!
    await call('admin', '/api/tasks/roster', 'POST', { action: 'reset_leader_override', teamId: 'embedded' });
    assert.deepEqual((await call('ctrllead', '/api/tasks')).teams.find(t => t.id === 'embedded').leaders.map(l => l.userId), [u.ctrllead.id]);

    await call('admin', '/api/procurement/approver-overrides', 'POST', { scope: 'team', action: 'reset', teamId: 'embedded' });
    await call('admin', '/api/procurement/approver-overrides', 'POST', { scope: 'chief', action: 'reset' });
    const metaReset = await call('admin', '/api/procurement/meta');
    assert.deepEqual(metaReset.leads.filter(l => l.teamId === 'embedded').map(l => l.userId), [u.ctrllead.id]);
    assert.deepEqual(metaReset.chiefs.map(c => c.userId), [u.buyer1.id]);
    // Once buyer2's chief override is reset, buyer2 returns to unassigned
    assert.equal((await call('admin', '/api/admin/duties')).unassigned.some(x => x.userId === u.buyer2.id), true);
  });

  await t.test('unassigned list respects clubOffice, cainiao, storekeeper, directory removal, pending, personalOnly, and stale-dialog conflicts', async () => {
    const password = 'duties-test-password-123';
    const created = {};
    for (const [key, name] of [
      ['president', '社长账号'],
      ['cainiao', '菜鸟负责人'],
      ['keeper', '仓管账号'],
      ['removeddir', '离队成员'],
      ['guestonly', '访客账号'],
      ['pendinguser', '预建成员'],
      ['idleuser', '空闲成员'],
    ]) {
      created[key] = (await call('admin', '/api/users', 'POST', { username: key, name, password, role: 'reader' }, 201)).user;
    }

    // Assign clubOffice=社长 via admin users API
    await call('admin', `/api/admin/users/${created.president.id}`, 'PATCH', { clubOffice: '社长' });

    const db = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
    try {
      const stamp = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(created.cainiao.id, stamp);
      db.prepare("INSERT INTO pc_assignments(user_id, team_id, role) VALUES(?, 'mechanical', 'storekeeper')").run(created.keeper.id);
      db.prepare('INSERT INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed) VALUES(?, ?, ?, ?, 0, 0)')
        .run('tenant-1', 'union-removeddir', created.removeddir.id, '');
      // Pre-provisioned pending directory member without prior login
      db.prepare('INSERT INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, ?, ?, ?)')
        .run(created.pendinguser.id, 'open-pendinguser', 'tenant-1', stamp);
      db.prepare('INSERT INTO feishu_directory_members(tenant_key, union_id, user_id, departments, pending, listed) VALUES(?, ?, ?, ?, 1, 1)')
        .run('tenant-1', 'union-pendinguser', created.pendinguser.id, '');
      // External personal-only workspace account (verified personal workspace without feishu_identities or listed directory row)
      db.prepare('INSERT INTO personal_workspaces(user_id, open_id, tenant_key, created_at) VALUES(?, ?, ?, ?)')
        .run(created.guestonly.id, 'open-guestonly', 'external-tenant', stamp);
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const duties = await call('admin', '/api/admin/duties');
    const unassignedIds = new Set(duties.unassigned.map(x => x.userId));
    const candidateIds = new Set(duties.candidates.map(x => x.id));
    assert.equal(unassignedIds.has(created.president.id), false);
    assert.equal(unassignedIds.has(created.cainiao.id), false);
    assert.equal(unassignedIds.has(created.keeper.id), false);
    assert.equal(unassignedIds.has(created.removeddir.id), false);
    assert.equal(unassignedIds.has(created.guestonly.id), false);
    assert.equal(candidateIds.has(created.guestonly.id), false);
    assert.equal(candidateIds.has(created.removeddir.id), false);
    assert.equal(unassignedIds.has(created.idleuser.id), true);
    assert.equal(duties.unassigned.find(x => x.userId === created.pendinguser.id)?.directoryPending, true);

    // Reject assigning duties to removed directory members or personalOnly accounts (stale dialog protection)
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_buyer', userId: created.removeddir.id }, 409);
    await call('admin', '/api/admin/duties', 'POST', { action: 'add_member', teamId: 'mechanical', userId: created.guestonly.id }, 409);

    // Quick-assign (expectUnassigned: true) succeeds once and rejects concurrent/stale second assignment with 409
    const assignedPending = await call('admin', '/api/admin/duties', 'POST', {
      action: 'add_member',
      teamId: 'mechanical',
      userId: created.pendinguser.id,
      expectUnassigned: true,
    });
    assert.equal(assignedPending.unassigned.some(x => x.userId === created.pendinguser.id), false);
    await call('admin', '/api/admin/duties', 'POST', {
      action: 'add_buyer',
      userId: created.pendinguser.id,
      expectUnassigned: true,
    }, 409);

    // Clearing clubOffice moves president into unassigned; assigning buyer moves idleuser out of unassigned
    await call('admin', `/api/admin/users/${created.president.id}`, 'PATCH', { clubOffice: '' });
    const afterClear = await call('admin', '/api/admin/duties');
    assert.equal(afterClear.unassigned.some(x => x.userId === created.president.id), true);

    const afterBuyer = await call('admin', '/api/admin/duties', 'POST', { action: 'add_buyer', userId: created.idleuser.id });
    assert.equal(afterBuyer.unassigned.some(x => x.userId === created.idleuser.id), false);
    const afterRemoveBuyer = await call('admin', '/api/admin/duties', 'POST', { action: 'remove_buyer', userId: created.idleuser.id });
    assert.equal(afterRemoveBuyer.unassigned.some(x => x.userId === created.idleuser.id), true);
  });
});
