import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function seedGroupsAndUsers(directory) {
  const db = new DatabaseSync(join(directory, 'gitpolar.sqlite'));
  try {
    const stamp = new Date().toISOString();
    const tenant = 'test-tenant';
    db.exec('BEGIN IMMEDIATE');
    for (const [id, name] of [
      ['hardware', '硬件组'],
      ['embedded', '电控组'],
      ['algorithm', '算法组'],
      ['publicity', '宣运组'],
    ]) {
      db.prepare('INSERT OR IGNORE INTO pc_teams(id,name) VALUES(?,?)').run(id, name);
    }
    const linkFeishu = (username, departments, teamLeadId = null) => {
      const { id } = db.prepare('SELECT id FROM users WHERE username=?').get(username);
      const open = 'open-' + username;
      db.prepare('UPDATE users SET feishu_read_only=0 WHERE id=?').run(id);
      db.prepare('INSERT OR REPLACE INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)')
        .run(open, tenant, id, stamp);
      db.prepare('INSERT OR REPLACE INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)')
        .run(id, open, tenant, stamp);
      db.prepare('INSERT OR REPLACE INTO feishu_directory_members(tenant_key,union_id,user_id,departments,pending,listed) VALUES(?,?,?,?,0,1)')
        .run(tenant, 'union-' + username, id, departments);
      if (teamLeadId) {
        db.prepare('INSERT OR REPLACE INTO pc_assignments(user_id,team_id,role) VALUES(?,?,?)')
          .run(id, teamLeadId, 'lead');
      }
    };
    linkFeishu('admin', '机械组');
    linkFeishu('mechlead', '机械组', 'mechanical');
    linkFeishu('mechmember', '机械组');
    linkFeishu('ctrlmember', '电控组');
    linkFeishu('dualmember', '机械组、硬件组');
    linkFeishu('nogroup', '');
    // Cross-team storekeeper assignment must NOT grant repository creation rights for that other group.
    const mechMemberId = db.prepare('SELECT id FROM users WHERE username=?').get('mechmember').id;
    db.prepare('INSERT OR REPLACE INTO pc_assignments(user_id,team_id,role) VALUES(?,?,?)')
      .run(mechMemberId, 'embedded', 'storekeeper');
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

async function startFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-repo-groups-'));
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
      assert.equal(res.status, status, `${who} ${method} ${path}: ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    };
    const password = 'repo-group-password';
    const setup = await request(null, '/api/setup', 'POST', { username: 'admin', password });
    assert.equal(setup.status, 201);
    cookies.admin = setup.headers.get('set-cookie').split(';')[0];
    for (const [username, role] of [
      ['mechlead', 'writer'],
      ['mechmember', 'reader'],
      ['ctrlmember', 'reader'],
      ['dualmember', 'writer'],
      ['nogroup', 'writer'],
    ]) {
      await call('admin', '/api/users', 'POST', { username, password, role }, 201);
    }
    seedGroupsAndUsers(directory);
    for (const username of ['mechlead', 'mechmember', 'ctrlmember', 'dualmember', 'nogroup']) {
      const login = await request(null, '/api/login', 'POST', { username, password });
      assert.equal(login.status, 200);
      cookies[username] = login.headers.get('set-cookie').split(';')[0];
    }
    return { origin, directory, call, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('repository group field, group catalog order, and strict creation/update permissions', { timeout: 60000 }, async t => {
  const { call, close } = await startFixture();
  t.after(close);

  await t.test('catalog exposes canonical group list and caller groups', async () => {
    const catalog = await call('mechmember', '/api/repos');
    assert.deepEqual(catalog.groups, ['机械组', '硬件组', '电控组', '算法组', '宣运组']);
    assert.deepEqual(catalog.selectableGroups, ['机械组', '硬件组', '电控组', '算法组', '宣运组']);
    assert.deepEqual(catalog.userGroups, ['机械组']);
    assert.equal(catalog.groupEnforced, true);
  });

  await t.test('members and team leads can only create repos in their own group', async () => {
    // 组员: own group allowed (explicit and implicit), other group or empty rejected
    const ownExplicit = await call('mechmember', '/api/repos', 'POST', { name: 'mech-member-repo', group: '机械组' }, 201);
    assert.equal(ownExplicit.group, '机械组');
    const ownImplicit = await call('mechmember', '/api/repos', 'POST', { name: 'mech-member-auto' }, 201);
    assert.equal(ownImplicit.group, '机械组');
    await call('mechmember', '/api/repos', 'POST', { name: 'mech-cross-1', group: '电控组' }, 403);
    await call('mechmember', '/api/repos', 'POST', { name: 'mech-public-1', group: '' }, 403);
    await call('mechmember', '/api/repos', 'POST', { name: 'mech-unknown-1', group: '不存在组' }, 403);

    // 组长 (writer + pc_assignments lead): still strictly limited to own group
    const leadOwn = await call('mechlead', '/api/repos', 'POST', { name: 'mech-lead-repo', group: '机械组' }, 201);
    assert.equal(leadOwn.group, '机械组');
    await call('mechlead', '/api/repos', 'POST', { name: 'lead-cross', group: '电控组' }, 403);
    await call('mechlead', '/api/repos', 'POST', { name: 'lead-public', group: '' }, 403);

    // 组长 cannot smuggle their own repo into another group or ungrouped via PATCH
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { description: 'ok', group: '电控组' }, 403);
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { description: 'ok', group: '' }, 403);
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { description: '更新机械组说明', group: '机械组' }, 200);
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { description: '仅更新说明' }, 200);
    assert.equal((await call('mechlead', '/api/repos/mech-lead-repo')).group, '机械组');

    // Multi-group member must explicitly choose among own groups
    await call('dualmember', '/api/repos', 'POST', { name: 'dual-missing' }, 400);
    await call('dualmember', '/api/repos', 'POST', { name: 'dual-cross', group: '算法组' }, 403);
    const dualOk = await call('dualmember', '/api/repos', 'POST', { name: 'dual-hw', group: '硬件组' }, 201);
    assert.equal(dualOk.group, '硬件组');
    await call('dualmember', '/api/repos/dual-hw', 'PATCH', { group: '机械组' }, 200);
    assert.equal((await call('dualmember', '/api/repos/dual-hw')).group, '机械组');

    // Ungrouped non-admin cannot create repos once groups are enforced
    await call('nogroup', '/api/repos', 'POST', { name: 'no-group-1' }, 403);
    await call('nogroup', '/api/repos', 'POST', { name: 'no-group-2', group: '' }, 403);
    await call('nogroup', '/api/repos', 'POST', { name: 'no-group-3', group: '机械组' }, 403);
  });

  await t.test('only admin can create cross-group or ungrouped repos and reassign groups', async () => {
    const cross = await call('admin', '/api/repos', 'POST', { name: 'admin-ctrl-repo', group: '电控组' }, 201);
    assert.equal(cross.group, '电控组');
    assert.equal('group_name' in cross, false);
    const shared = await call('admin', '/api/repos', 'POST', { name: 'admin-shared-repo', group: '' }, 201);
    assert.equal(shared.group, '');
    await call('admin', '/api/repos', 'POST', { name: 'admin-bad-group', group: '火星组' }, 400);

    // Admin can reassign any existing repository's group
    await call('admin', '/api/repos/admin-shared-repo', 'PATCH', { group: '宣运组' }, 200);
    assert.equal((await call('admin', '/api/repos/admin-shared-repo')).group, '宣运组');
    await call('admin', '/api/repos/admin-shared-repo', 'PATCH', { group: '' }, 200);
    assert.equal((await call('admin', '/api/repos/admin-shared-repo')).group, '');

    // Once admin moves mech-lead-repo to 电控组, original creator (mechlead) CANNOT revert it back to 机械组,
    // and description-only PATCH preserves admin's new group without overwriting it.
    await call('admin', '/api/repos/mech-lead-repo', 'PATCH', { group: '电控组' }, 200);
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { group: '机械组' }, 403);
    await call('mechlead', '/api/repos/mech-lead-repo', 'PATCH', { description: '仅改描述不覆盖归属' }, 200);
    assert.equal((await call('admin', '/api/repos/mech-lead-repo')).group, '电控组');
    // Restore back to 机械组 for fork test
    await call('admin', '/api/repos/mech-lead-repo', 'PATCH', { group: '机械组' }, 200);

    const adminCatalog = await call('admin', '/api/admin/repositories');
    assert.equal(adminCatalog.repositories.find(r => r.name === 'admin-ctrl-repo').group, '电控组');
  });

  await t.test('cross-group fork is created in forker own group and cannot bypass group policy', async () => {
    // Explicit cross-group fork is rejected
    await call('ctrlmember', '/api/repos/mech-lead-repo/forks', 'POST', { name: 'ctrl-illegal-fork', group: '机械组' }, 403);
    // Normal cross-group fork lands in the forker's own group (电控组), NOT the upstream's group (机械组)
    const forked = await call('ctrlmember', '/api/repos/mech-lead-repo/forks', 'POST', { name: 'ctrl-fork-of-mech' }, 201);
    assert.equal(forked.group, '电控组');
    assert.equal((await call('ctrlmember', '/api/repos/ctrl-fork-of-mech')).group, '电控组');
    // Ungrouped member cannot bypass group enforcement via fork
    await call('nogroup', '/api/repos/mech-lead-repo/forks', 'POST', { name: 'nogroup-fork' }, 403);
    // Admin fork can still inherit upstream group
    const adminFork = await call('admin', '/api/repos/mech-lead-repo/forks', 'POST', { name: 'admin-fork-of-mech' }, 201);
    assert.equal(adminFork.group, '机械组');
  });
});
