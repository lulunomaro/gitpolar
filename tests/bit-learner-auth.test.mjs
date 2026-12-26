import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function launch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-bit-learner-'));
  await mkdir(join(directory, 'workspaces'), { recursive: true });
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      AUTH_PROVIDER: 'feishu',
      FEISHU_PERSONAL_WORKSPACES: 'true',
      FEISHU_PROCUREMENT_GROUP_SOURCE: 'cli',
      HOST: '127.0.0.1',
      PORT: String(port),
      APP_ORIGIN: origin,
      DATA_DIR: join(directory, 'data'),
      WORKSPACE_FILES_DIR: join(directory, 'workspaces'),
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      FEISHU_LOGIN_APP_ID: '',
      FEISHU_LOGIN_APP_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
    },
  });
  child.stderr.on('data', chunk => { logs += chunk; });
  child.stdout.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode !== null && logs) console.error(logs);
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await rm(directory, { recursive: true, force: true });
  });
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try { if ((await fetch(origin + '/api/health')).ok) break; } catch {}
    await wait(40);
    if (i === 299) throw new Error('测试服务启动失败。\n' + logs);
  }
  const dbPath = join(directory, 'data', 'gitpolar.sqlite');
  const db = new DatabaseSync(dbPath);
  const adminSecret = randomBytes(24).toString('base64url');
  const memberSecret = randomBytes(24).toString('base64url');
  const at = new Date().toISOString();
  let adminId, memberId;
  const mechExamId = randomUUID(), hwExamId = randomUUID(), allExamId = randomUUID();
  const mechHwId = randomUUID(), hwHwId = randomUUID();
  try {
    adminId = Number(db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,0)`).run('bit-admin', null, '超管', 'admin', at).lastInsertRowid);
    db.prepare('INSERT INTO site_permission_setup(id,user_id) VALUES(1,?)').run(adminId);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-bit-admin', 't1', adminId, at);
    db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(sha256(adminSecret), adminId, Date.now() + 3600000, 'feishu');

    memberId = Number(db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
      VALUES(?,?,?,?,?,0)`).run('bit-member', null, '普通队员', 'writer', at).lastInsertRowid);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-bit-member', 't1', memberId, at);
    db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(sha256(memberSecret), memberId, Date.now() + 3600000, 'feishu');

    db.prepare("INSERT OR IGNORE INTO pc_teams(id,name) VALUES('hardware','硬件组')").run();
    db.prepare("INSERT OR IGNORE INTO pc_teams(id,name) VALUES('embedded','电控组')").run();
    db.prepare("INSERT OR IGNORE INTO pc_teams(id,name) VALUES('algorithm','算法组')").run();

    db.prepare(`INSERT INTO exams(id,title,description,team_id,track,scope,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'team_only','published',?,?,?)`).run(mechExamId, '机械组笔试', '', 'mechanical', 'mechanical', adminId, at, at);
    db.prepare(`INSERT INTO exams(id,title,description,team_id,track,scope,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'team_only','published',?,?,?)`).run(hwExamId, '硬件组笔试', '', 'hardware', 'hardware', adminId, at, at);
    db.prepare(`INSERT INTO exams(id,title,description,team_id,track,scope,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'all','published',?,?,?)`).run(allExamId, '全队通识笔试', '', '', 'all', adminId, at, at);

    db.prepare(`INSERT INTO homeworks(id,title,description,team_id,track,scope,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'team_only','published',?,?,?)`).run(mechHwId, '机械组建模作业', '', 'mechanical', 'mechanical', adminId, at, at);
    db.prepare(`INSERT INTO homeworks(id,title,description,team_id,track,scope,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'team_only','published',?,?,?)`).run(hwHwId, '硬件组原理图作业', '', 'hardware', 'hardware', adminId, at, at);
  } finally {
    db.close();
  }

  async function req(path, { method = 'GET', cookie = '', bearer = '', originHeader = origin, body } = {}) {
    const headers = {};
    if (originHeader !== null) headers.Origin = originHeader;
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await response.text();
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    const setCookie = response.headers.get('set-cookie') || '';
    const sessionCookie = setCookie.split(';')[0] || '';
    return { status: response.status, value, headers: response.headers, sessionCookie };
  }

  return {
    origin,
    adminId,
    memberId,
    mechExamId,
    hwExamId,
    allExamId,
    mechHwId,
    hwHwId,
    adminCookie: `gitpolar_session=${adminSecret}`,
    memberCookie: `gitpolar_session=${memberSecret}`,
    req,
  };
}

test('BIT learner login provides full team member parity, team-scoped exams/homework, and strict admin isolation', { timeout: 60000 }, async t => {
  const s = await launch(t);

  // 1. Login page & CSS modal scroll fix presence
  const loginHtml = await s.req('/login/');
  assert.equal(loginHtml.status, 200);
  assert.match(loginHtml.value, /北理学习队员登录/);
  assert.match(loginHtml.value, /公司代理登录/);

  const pcCss = await s.req('/procurement/styles.css');
  assert.equal(pcCss.status, 200);
  assert.match(pcCss.value, /#preview-content\s*\{/);
  assert.match(pcCss.value, /overscroll-behavior:\s*contain/);
  assert.match(pcCss.value, /html:has\(dialog\[open\]\)/);
  assert.match(pcCss.value, /html\.gp-android-app dialog\[open\]/);

  // 2. Only SuperAdmin can manage BIT learners
  assert.equal((await s.req('/api/admin/bit-learners', { cookie: s.memberCookie })).status, 403);
  const initialList = await s.req('/api/admin/bit-learners', { cookie: s.adminCookie });
  assert.equal(initialList.status, 200);
  assert.ok(initialList.value.teams.some(team => team.id === 'mechanical'));

  // 3. Single create + batch create (including Chinese team alias & auto password + duplicate error)
  const createRes = await s.req('/api/admin/bit-learners', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      username: 'bit_2026001',
      name: '张三',
      studentNo: '1120260001',
      note: '2026级机械学习队员',
      teamIds: ['mechanical'],
      password: 'BitPass!2026',
    },
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.value));
  const learnerId = createRes.value.account.userId;
  assert.deepEqual(createRes.value.account.teamIds, ['mechanical']);

  const batchRes = await s.req('/api/admin/bit-learners/batch', {
    method: 'POST',
    cookie: s.adminCookie,
    body: {
      entries: [
        { username: 'bit_2026002', name: '李四', studentNo: '1120260002', teamIds: ['电控组', '算法组'] },
        { username: 'bit_2026001', name: '重复测试', teamIds: ['机械组'] },
      ],
    },
  });
  assert.equal(batchRes.status, 201, JSON.stringify(batchRes.value));
  assert.equal(batchRes.value.created.length, 1);
  assert.equal(batchRes.value.errors.length, 1);
  assert.deepEqual(batchRes.value.created[0].account.teamIds.sort(), ['algorithm', 'embedded']);
  assert.ok(batchRes.value.created[0].plaintextPassword.length >= 12);

  // Batch-generated password can log in immediately
  const batchLogin = await s.req('/api/login/bit-learner', {
    method: 'POST',
    body: { username: 'bit_2026002', password: batchRes.value.created[0].plaintextPassword },
  });
  assert.equal(batchLogin.status, 200);

  // 4. Cross-mode login isolation
  const agencyCreate = await s.req('/api/admin/agency-accounts', {
    method: 'POST',
    cookie: s.adminCookie,
    body: { username: 'agency_iso', name: '代理', company: '代理公司', password: 'AgencyPassword!2026' },
  });
  assert.equal(agencyCreate.status, 201);
  assert.equal((await s.req('/api/login', { method: 'POST', body: { username: 'bit_2026001', password: 'BitPass!2026' } })).status, 403);
  assert.equal((await s.req('/api/login/agency', { method: 'POST', body: { username: 'bit_2026001', password: 'BitPass!2026' } })).status, 401);
  assert.equal((await s.req('/api/login/bit-learner', { method: 'POST', body: { username: 'agency_iso', password: 'AgencyPassword!2026' } })).status, 401);

  // 5. BIT learner logs in & gets full team member capabilities EXCEPT admin
  const loginRes = await s.req('/api/login/bit-learner', {
    method: 'POST',
    body: { username: 'bit_2026001', password: 'BitPass!2026' },
  });
  assert.equal(loginRes.status, 200);
  const learnerCookie = loginRes.sessionCookie;
  assert.ok(learnerCookie.startsWith('gitpolar_session='));

  const sessRes = await s.req('/api/session', { cookie: learnerCookie });
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.value.bitLearnerLoginEnabled, true);
  assert.equal(sessRes.value.user.bitLearner, true);
  assert.equal(sessRes.value.user.role, 'writer');
  assert.equal(sessRes.value.user.contributor, true);
  assert.equal(sessRes.value.user.personalOnly, false);
  assert.equal(sessRes.value.capabilities.git, true);
  assert.equal(sessRes.value.capabilities.lfs, true);
  assert.equal(sessRes.value.capabilities.homework, true);
  assert.equal(sessRes.value.capabilities.exams, true);
  assert.equal(sessRes.value.capabilities.procurement, true);
  assert.equal(sessRes.value.capabilities.tasks, true);
  assert.equal(sessRes.value.capabilities.collabDocs, true);
  assert.equal(sessRes.value.capabilities.personalWorkbench, true);
  // STRICT admin isolation in session capabilities
  assert.equal(sessRes.value.capabilities.admin, false);
  assert.equal(sessRes.value.capabilities.adminConsole, false);
  assert.equal(sessRes.value.capabilities.adminDutyOnly, false);
  assert.equal(sessRes.value.capabilities.autoApproval, false);

  // 6. Full formal-member feature access: repos, PAT, workbench, procurement, exams, homework
  const repoCreate = await s.req('/api/repos', {
    method: 'POST',
    cookie: learnerCookie,
    body: { name: 'bit-learner-demo', description: '学习队员测试仓库', initialize: true },
  });
  assert.equal(repoCreate.status, 201, JSON.stringify(repoCreate.value));

  const patCreate = await s.req('/api/tokens', {
    method: 'POST',
    cookie: learnerCookie,
    body: { name: 'learner-git-pat' },
  });
  assert.equal(patCreate.status, 201, JSON.stringify(patCreate.value));
  const learnerPat = patCreate.value.token;
  assert.ok(learnerPat.startsWith('gitpolar_'));

  const patRepos = await s.req('/api/repos', { bearer: learnerPat, originHeader: null });
  assert.equal(patRepos.status, 200);
  const repoList = patRepos.value.repos || patRepos.value.repositories || [];
  assert.ok(repoList.some(r => r.name === 'bit-learner-demo'), JSON.stringify(patRepos.value));

  const wbRes = await s.req('/api/workbench', { cookie: learnerCookie });
  assert.equal(wbRes.status, 200, JSON.stringify(wbRes.value));

  const pcMeta = await s.req('/api/procurement/meta', { cookie: learnerCookie });
  assert.equal(pcMeta.status, 200, JSON.stringify(pcMeta.value));
  assert.equal(pcMeta.value.membership?.available, true);
  assert.deepEqual(pcMeta.value.membership?.teamIds, ['mechanical']);

  // Team-scoped exams & homework match mechanical, NOT hardware
  const examsMech = await s.req('/api/exams', { cookie: learnerCookie });
  assert.equal(examsMech.status, 200);
  const examIds1 = (examsMech.value.exams || []).map(e => e.id);
  assert.ok(examIds1.includes(s.mechExamId));
  assert.ok(examIds1.includes(s.allExamId));
  assert.ok(!examIds1.includes(s.hwExamId));

  const hwMech = await s.req('/api/homework', { cookie: learnerCookie });
  assert.equal(hwMech.status, 200);
  const hwIds1 = (hwMech.value.homeworks || []).map(h => h.id);
  assert.ok(hwIds1.includes(s.mechHwId));
  assert.ok(!hwIds1.includes(s.hwHwId));

  // Admin re-binds learner to hardware -> team-scoped visibility updates immediately
  const rebindRes = await s.req(`/api/admin/bit-learners/${learnerId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { teamIds: ['hardware'] },
  });
  assert.equal(rebindRes.status, 200);
  assert.deepEqual(rebindRes.value.account.teamIds, ['hardware']);

  const examsHw = await s.req('/api/exams', { cookie: learnerCookie });
  const examIds2 = (examsHw.value.exams || []).map(e => e.id);
  assert.ok(examIds2.includes(s.hwExamId));
  assert.ok(!examIds2.includes(s.mechExamId));

  const hwHw = await s.req('/api/homework', { cookie: learnerCookie });
  const hwIds2 = (hwHw.value.homeworks || []).map(h => h.id);
  assert.ok(hwIds2.includes(s.hwHwId));
  assert.ok(!hwIds2.includes(s.mechHwId));

  // 7. STRICT Admin Isolation: every admin endpoint rejects BIT learner (cookie AND PAT)
  const adminEndpoints = [
    '/api/admin/overview',
    '/api/admin/users',
    '/api/admin/duties',
    '/api/admin/super-admins',
    '/api/admin/agency-accounts',
    '/api/admin/bit-learners',
    '/api/admin/procurement-mcp-tokens',
    '/api/users',
  ];
  for (const path of adminEndpoints) {
    assert.equal((await s.req(path, { cookie: learnerCookie })).status, 403, `Cookie allowed on ${path}`);
    assert.equal((await s.req(path, { bearer: learnerPat, originHeader: null })).status, 403, `PAT allowed on ${path}`);
  }

  // Cannot escalate BIT learner via super-admins or /api/admin/users/:id
  assert.equal((await s.req('/api/admin/super-admins', {
    method: 'PUT',
    cookie: s.adminCookie,
    body: { userId: learnerId },
  })).status, 404);
  assert.equal((await s.req(`/api/admin/users/${learnerId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { role: 'admin' },
  })).status, 403);

  // 8. Password reset immediately revokes cookie + PAT
  const resetRes = await s.req(`/api/admin/bit-learners/${learnerId}/password`, {
    method: 'POST',
    cookie: s.adminCookie,
    body: { password: 'NewBitPass!2026' },
  });
  assert.equal(resetRes.status, 200);
  assert.equal((await s.req('/api/repos', { cookie: learnerCookie })).status, 401);
  assert.equal((await s.req('/api/repos', { bearer: learnerPat, originHeader: null })).status, 401);

  const relogin = await s.req('/api/login/bit-learner', {
    method: 'POST',
    body: { username: 'bit_2026001', password: 'NewBitPass!2026' },
  });
  assert.equal(relogin.status, 200);
  const newCookie = relogin.sessionCookie;
  const newPat = (await s.req('/api/tokens', { method: 'POST', cookie: newCookie, body: { name: 'pat2' } })).value.token;

  // 9. Disabling account immediately revokes cookie + PAT and blocks future login
  const disableRes = await s.req(`/api/admin/bit-learners/${learnerId}`, {
    method: 'PATCH',
    cookie: s.adminCookie,
    body: { enabled: false },
  });
  assert.equal(disableRes.status, 200);
  assert.equal((await s.req('/api/repos', { cookie: newCookie })).status, 401);
  assert.equal((await s.req('/api/repos', { bearer: newPat, originHeader: null })).status, 401);
  assert.equal((await s.req('/api/login/bit-learner', {
    method: 'POST',
    body: { username: 'bit_2026001', password: 'NewBitPass!2026' },
  })).status, 401);

  // 10. Rate limit on repeated bad passwords -> 429 + Retry-After
  let got429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await s.req('/api/login/bit-learner', {
      method: 'POST',
      body: { username: 'bit_2026002', password: 'WrongPassword!' },
    });
    if (r.status === 429) {
      got429 = true;
      assert.ok(Number(r.headers.get('retry-after')) > 0);
      break;
    }
    assert.equal(r.status, 401);
  }
  assert.equal(got429, true);
});
