import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-agency-auth-'));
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
    env: {...process.env, NODE_ENV:'test', AUTH_PROVIDER:'feishu', HOST:'127.0.0.1', PORT:String(port), APP_ORIGIN:origin,
      DATA_DIR:join(directory, 'data'), GITHUB_CLIENT_ID:'', GITHUB_CLIENT_SECRET:'', FEISHU_APP_ID:'', FEISHU_APP_SECRET:'',
      FEISHU_LOGIN_APP_ID:'', FEISHU_LOGIN_APP_SECRET:'', FEISHU_WAREHOUSE_AUTO_SYNC:'false'},
  });
  child.stderr.on('data', chunk => { logs += chunk; });
  child.stdout.on('data', chunk => { logs += chunk; });
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try { if ((await fetch(origin + '/api/health')).ok) break; } catch {}
    await wait(30);
    if (i === 149) throw new Error('测试服务启动失败。');
  }
  const db = new DatabaseSync(join(directory, 'data', 'gitpolar.sqlite'));
  const adminSecret = randomBytes(24).toString('base64url');
  const at = new Date().toISOString();
  const admin = db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
    VALUES(?,?,?,?,?,0)`).run('test-admin', null, '测试管理员', 'admin', at).lastInsertRowid;
  db.prepare('INSERT INTO site_permission_setup(id,user_id) VALUES(1,?)').run(admin);
  db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run('ou-test-admin', 'test-tenant', admin, at);
  db.prepare('INSERT INTO sessions(hash,user_id,expires,provider) VALUES(?,?,?,?)').run(sha256(adminSecret), admin, Date.now() + 3600000, 'feishu');
  db.close();
  const adminCookie = `gitpolar_session=${adminSecret}`;
  async function request(path, {method = 'GET', cookie = '', body} = {}) {
    let response;
    try {
      response = await fetch(origin + path, {
      method,
      headers: {Origin:origin, ...(cookie ? {Cookie:cookie} : {}), ...(body === undefined ? {} : {'Content-Type':'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      });
    } catch (error) {
      console.error('agency test request failed', method, path, logs);
      throw error;
    }
    let text;
    try { text = await response.text(); }
    catch (error) { console.error('agency test response failed', method, path, logs); throw error; }
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    return {status:response.status, value, cookie:response.headers.get('set-cookie')?.split(';')[0] || ''};
  }
  t.after(async () => {
    if (child.exitCode !== null && logs) console.error(logs);
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await rm(directory, {recursive:true, force:true});
  });
  return {origin, directory, adminCookie, request};
}

test('agency login is available in Feishu mode and remains procurement-only', {timeout:60000}, async t => {
  const server = await launch(t);
  const created = await server.request('/api/admin/agency-accounts', {
    method:'POST', cookie:server.adminCookie,
    body:{username:'agency-one', name:'代理一号', company:'测试公司', password:'agency-password-123'},
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.account.company, '测试公司');
  assert.equal(Object.hasOwn(created.value.account, 'password_hash'), false);
  assert.equal((await server.request('/api/login', {method:'POST', body:{username:'agency-one', password:'agency-password-123'}})).status, 403);
  assert.equal((await server.request('/api/setup', {method:'POST', body:{username:'setup-attempt', password:'agency-password-123'}})).status, 403);

  const login = await server.request('/api/login/agency', {method:'POST', body:{username:'AGENCY-ONE', password:'agency-password-123'}});
  assert.equal(login.status, 200, JSON.stringify(login.value));
  assert.equal(login.value.redirectTo, '/procurement/');
  assert.ok(login.cookie.includes('gitpolar_session='));
  const agencyCookie = login.cookie;
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'test-admin', password:'agency-password-123'}})).status, 401);
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'missing-agency', password:'agency-password-123'}})).status, 401);
  const session = await server.request('/api/session', {cookie:agencyCookie});
  assert.equal(session.status, 200);
  assert.deepEqual({role:session.value.user.role, contributor:session.value.user.contributor, personalOnly:session.value.user.personalOnly, agency:session.value.user.agency, company:session.value.user.company, superAdmin:session.value.user.superAdmin},
    {role:'reader', contributor:false, personalOnly:true, agency:true, company:'测试公司', superAdmin:false});
  assert.equal(session.value.agencyLoginEnabled, true);
  assert.equal(session.value.capabilities.procurement, true);
  for (const key of ['personalWorkbench','admin','adminConsole','adminDutyOnly','git','lfs','locks','cad','preview','hydratedArchives','history','issues','tasks','exams','homework','devIssues','collabDocs','pulls','firmware','repositoryContext']) {
    assert.equal(session.value.capabilities[key], false, key);
  }

  const db = new DatabaseSync(join(server.directory, 'data', 'gitpolar.sqlite'));
  const at = new Date().toISOString();
  const applicant = db.prepare(`INSERT INTO users(username,password_hash,display_name,role,created_at,feishu_read_only)
    VALUES(?,?,?,?,?,0)`).run('requester', null, '申请人', 'writer', at).lastInsertRowid;
  const requestId = randomUUID(), itemId = randomUUID(), fileId = randomUUID();
  db.prepare(`INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at,mime_type) VALUES(?,?,?,?,?,?,?)`)
    .run(fileId, applicant, 'agency-test.txt', 6, sha256('agency'), at, 'text/plain');
  await mkdir(join(server.directory, 'data', 'procurement', 'files'), {recursive:true});
  await writeFile(join(server.directory, 'data', 'procurement', 'files', fileId), 'agency');
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,created_at,updated_at)
    VALUES(?,?,?,?,?,'draft','procurement',?,?)`).run(requestId, '跨组采购测试', 'mechanical', applicant, '', at, at);
  db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,threads,category,plain_holes,discipline,vendor,meta,note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(itemId, requestId, 0, 'standard', '测试物料', 'M3', 2, '件', 100, '', '', '', fileId, '[]', '标准件', '[]', '', '', '{}', '');
  db.prepare("UPDATE pc_requests SET state='approved' WHERE id=?").run(requestId);
  const secondId = randomUUID(), secondItemId = randomUUID();
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,created_at,updated_at)
    VALUES(?,?,?,?,?,'draft','procurement',?,?)`).run(secondId, '待审核采购测试', 'mechanical', applicant, '', at, at);
  db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,threads,category,plain_holes,discipline,vendor,meta,note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(secondItemId, secondId, 0, 'standard', '待审核物料', 'M4', 1, '件', 50, '', '', '', '[]', '标准件', '[]', '', '', '{}', '');
  db.prepare("UPDATE pc_requests SET state='submitted' WHERE id=?").run(secondId);
  db.prepare(`INSERT INTO pc_inventory(id,kind,name,spec,unit,location,quantity,updated_at,category) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(randomUUID(), 'standard', '库存测试', 'M3', '件', 'A-01', 3, at, '标准件');
  db.close();

  assert.equal((await server.request('/api/procurement/meta', {cookie:agencyCookie})).status, 200);
  const requests = await server.request('/api/procurement/requests', {cookie:agencyCookie});
  assert.equal(requests.status, 200);
  assert.ok(requests.value.requests.some(row => row.id === requestId));
  assert.equal((await server.request('/api/procurement/quote-bridge', {cookie:agencyCookie})).status, 200);
  assert.equal((await server.request('/api/procurement/reports', {cookie:agencyCookie})).status, 200);
  assert.equal((await server.request('/api/procurement/inventory', {cookie:agencyCookie})).status, 200);
  assert.equal((await server.request('/api/procurement/feishu/status', {cookie:agencyCookie})).status, 200);
  assert.equal((await server.request(`/api/procurement/files/${fileId}`, {cookie:agencyCookie})).status, 200);
  assert.equal((await server.request(`/api/procurement/requests/${requestId}/actions`, {method:'POST', cookie:agencyCookie, body:{action:'chiefApprove', orderReference:'PO-1', supplier:'供应商'}})).status, 200);
  assert.equal((await server.request(`/api/procurement/requests/${secondId}/actions`, {method:'POST', cookie:agencyCookie, body:{action:'approve'}})).status, 403);

  for (const path of ['/api/admin/users','/api/admin/agency-accounts','/api/repos','/api/users','/api/tokens','/api/tasks','/api/exams','/api/homework','/api/dev-issues','/api/collab-docs','/api/issue-hub','/api/workbench']) {
    assert.ok([401,403].includes((await server.request(path, {cookie:agencyCookie})).status), path);
  }

  const disabled = await server.request('/api/admin/agency-accounts/2', {method:'PATCH', cookie:server.adminCookie, body:{enabled:false}});
  assert.equal(disabled.status, 200, JSON.stringify(disabled.value));
  assert.equal((await server.request('/api/session', {cookie:agencyCookie})).value.user, null);
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'agency-one', password:'agency-password-123'}})).status, 401);
  const enabled = await server.request('/api/admin/agency-accounts/2', {method:'PATCH', cookie:server.adminCookie, body:{enabled:true}});
  assert.equal(enabled.status, 200);
  const relogin = await server.request('/api/login/agency', {method:'POST', body:{username:'agency-one', password:'agency-password-123'}});
  assert.equal(relogin.status, 200);
  const reset = await server.request('/api/admin/agency-accounts/2/password', {method:'POST', cookie:server.adminCookie, body:{password:'agency-password-456'}});
  assert.equal(reset.status, 200);
  assert.equal((await server.request('/api/session', {cookie:relogin.cookie})).value.user, null);
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'agency-one', password:'agency-password-123'}})).status, 401);
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'agency-one', password:'agency-password-456'}})).status, 200);

  for (let i = 0; i < 10; i++) {
    assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'agency-rate', password:'wrong-password-123'}})).status, 401);
  }
  assert.equal((await server.request('/api/login/agency', {method:'POST', body:{username:'agency-rate', password:'wrong-password-123'}})).status, 429);
  assert.equal((await server.request('/login/')).status, 200);
  const loginPage = await fetch(server.origin + '/login/').then(response => response.text());
  assert.match(loginPage, /公司代理登录/);
  assert.match(loginPage, /agency-form/);
  const loginJs = await fetch(server.origin + '/login/app.js').then(response => response.text());
  assert.match(loginJs, /\/api\/login\/agency/);
});
