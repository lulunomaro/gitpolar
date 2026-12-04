import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const team = 'fixture-team', outside = 'fixture-outside', origin = 'http://127.0.0.1:4317';
const iso = '2026-11-30T00:00:00Z';
const digest = s => createHash('sha256').update(s).digest('hex');
const member = (i, departments = []) => ({union_id:'union-'+i,open_id:'open-'+i,name:'同名',departments});
const profile = (i, tenant = team, open = 'web-'+i) => ({union_id:'union-'+i,open_id:open,tenant_key:tenant,name:'同名'});
const cookieReq = secret => ({headers:{cookie:'gitpolar_session='+secret,origin}});
const bearer = token => ({headers:{authorization:'Bearer '+token}});
function response() {
  const headers = {};
  return {setHeader(k,v){headers[k]=v;}, getHeader(k){return headers[k];}, writeHead(status, extra){this.status=status;Object.assign(headers,extra);return this;},
    end(text){if(text) this.data=JSON.parse(text);}};
}

// This is the old schema, before either of the two new columns exists. All identifiers are synthetic.
function seedLegacy(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT NOT NULL UNIQUE COLLATE NOCASE,password_hash TEXT,github_id INTEGER UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',role TEXT NOT NULL CHECK(role IN ('admin','writer','reader')),created_at TEXT NOT NULL);
      CREATE TABLE personal_workspaces(user_id INTEGER PRIMARY KEY REFERENCES users(id),open_id TEXT NOT NULL UNIQUE,tenant_key TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE feishu_identities(open_id TEXT PRIMARY KEY, tenant_key TEXT NOT NULL, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),created_at TEXT NOT NULL);
      CREATE TABLE feishu_directory_members(tenant_key TEXT NOT NULL,union_id TEXT NOT NULL,user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),departments TEXT NOT NULL,
        pending INTEGER NOT NULL CHECK(pending IN (0,1)),PRIMARY KEY(tenant_key,union_id));
      CREATE TABLE sessions(hash TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),expires INTEGER NOT NULL,provider TEXT NOT NULL DEFAULT 'local');`);
    for (let id=1; id<=88; id++) {
      const role = id<=83 ? 'reader' : id<=86 ? 'admin' : 'writer';
      db.prepare('INSERT INTO users(id,username,display_name,role,created_at) VALUES(?,?,?,?,?)').run(id,'fixture-'+id,'同名',role,iso);
      if (id===83) continue;
      db.prepare('INSERT INTO personal_workspaces VALUES(?,?,?,?)').run(id,'open-'+id,team,iso);
      const pending = id<=82 || id===86;
      db.prepare('INSERT INTO feishu_directory_members VALUES(?,?,?,?,?)').run(team,'union-'+id,id,id<=30?'':'机械组',+pending);
      if (!pending) db.prepare('INSERT INTO feishu_identities VALUES(?,?,?,?)').run('open-'+id,team,id,iso);
    }
    for (const [index,id] of [84,85,87,88,84].entries()) {
      db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(digest('old-'+index),id,Date.now()+86400000,'feishu');
    }
  } finally {db.close();}
}

test('Feishu directory contribution on a migrated NAS account database', async t => {
  const dir = await mkdtemp(join(tmpdir(),'gitpolar-contribution-db-'));
  Object.assign(process.env,{DATA_DIR:dir,APP_ORIGIN:origin,APP_ORIGIN_ALIASES:'',NODE_ENV:'test',AUTH_PROVIDER:'feishu',WORKSPACE_NAME:'fixture',
    FEISHU_PERSONAL_WORKSPACES:'true',WORKSPACE_FILES_DIR:join(dir,'files'),FEISHU_ALLOWED_TENANTS:team,FEISHU_ADMIN_OPEN_IDS:'open-84',FEISHU_ALLOWED_OPEN_IDS:'',
    FEISHU_APP_ID:'',FEISHU_APP_SECRET:'',FEISHU_LOGIN_APP_ID:'fixture-web',FEISHU_LOGIN_APP_SECRET:'fixture-only'});
  seedLegacy(join(dir,'gitpolar.sqlite'));
  const {db,getUser,getAccountAccess} = await import('../backend/store.mjs');
  t.after(async () => { db.close(); await rm(dir,{recursive:true,force:true}); });
  db.exec(`INSERT INTO site_permission_setup VALUES(1,84); INSERT INTO site_super_admins VALUES(85,'writer'),(86,'reader');
    CREATE TABLE pc_teams(id TEXT PRIMARY KEY,name TEXT NOT NULL); INSERT INTO pc_teams VALUES('me','机械组');
    CREATE TABLE pc_assignments(user_id INTEGER REFERENCES users(id),team_id TEXT REFERENCES pc_teams(id),role TEXT,PRIMARY KEY(user_id,team_id));
    CREATE TABLE pc_routing(id INTEGER PRIMARY KEY,chief_user_id INTEGER REFERENCES users(id)); INSERT INTO pc_routing VALUES(1,1);
    INSERT INTO pc_assignments VALUES(1,'me','lead'); UPDATE users SET club_office='副社长' WHERE id=1;`);
  const {getOrCreateFeishuUser:login, beginFeishu, finishFeishu} = await import('../backend/feishu.mjs');
  const {provisionDirectory} = await import('../backend/feishu-directory.mjs');
  const {authenticate,restoreBrowserSession,newSession,newToken,requireAuth} = await import('../backend/auth.mjs');
  const {adminApi} = await import('../backend/admin.mjs');
  const sync = (members,complete=false,tenant=team) => provisionDirectory({tenant_key:tenant,members,complete});
  const session = (user,secret) => {newSession(response(),user,'feishu',secret);return cookieReq(secret);};
  const admin = async (route,patch) => {
    const req = Readable.from(patch ? [Buffer.from(JSON.stringify(patch))] : []), res=response();
    req.headers=cookieReq('old-0').headers; req.method=patch?'PATCH':'GET';
    await adminApi(req,res,'/api/admin/'+route,new URLSearchParams());return res.data;
  };
  const bindingCount = () => db.prepare('SELECT count(*) n FROM feishu_identities').get().n;

  await t.test('88 accounts, 83 readers, 30 empty departments, five old Feishu sessions', async () => {
    const {counts}=await admin('overview'), {users}=await admin('users');
    assert.deepEqual([counts.users,counts.admins,counts.pendingAdmins,counts.writers,counts.contributors,counts.pendingContributors,
      counts.readers,counts.teamReaders,counts.personalOnly,counts.unlinked,counts.directoryPending,counts.activeSessions],[88,3,1,2,0,82,0,0,0,1,83,5]);
    assert.equal(users.filter(u=>u.role==='reader').length,83);
    assert.equal(users.filter(u=>u.access==='pendingContributor' && u.directoryPending && !u.contributor && !u.feishuVerified).length,82);
    assert.equal(users.find(u=>u.id===83).access,'unlinked');
    assert.equal(getUser(86).contributor,false);
    assert.equal(bindingCount(),4);
    for (const [i,role] of ['admin','admin','writer','writer','admin'].entries()) assert.equal(authenticate(cookieReq('old-'+i)).user.role,role);
    for (const id of [1,83,86]) assert.equal(authenticate(bearer(newToken(id,'fixture-only').token)),null);
    assert.equal(authenticate(cookieReq('never-issued')),null);
  });

  await t.test('website callback claims the correct blank-department reservation across app IDs', async () => {
    const start=response();beginFeishu({headers:{}},start,new URLSearchParams());
    const state=new URL(start.getHeader('Location')).searchParams.get('state');
    const realFetch=globalThis.fetch, replies=[{access_token:'fixture-only'},{code:0,data:profile(1)}];
    globalThis.fetch=async () => {assert.ok(replies.length);return Response.json(replies.shift());};
    let end=response();
    try {await finishFeishu({headers:{cookie:start.getHeader('Set-Cookie').split(';')[0]}},end,new URLSearchParams({state,code:'fixture'}));}
    finally {globalThis.fetch=realFetch;}
    assert.equal(end.getHeader('Location'),'/#/workbench');assert.equal(replies.length,0);
    const req={headers:{cookie:end.getHeader('Set-Cookie')[0].split(';')[0],origin}}, user=restoreBrowserSession(req,response()).user;
    assert.deepEqual([user.id,user.role,user.contributor,Boolean(user.personalOnly)],[1,'reader',true,false]);
    assert.equal(getUser(1).contributor,true);assert.equal(getUser(2).contributor,false);
    const token=newToken(1,'test').token, pat=authenticate(bearer(token));
    assert.equal(pat.user.contributor,true);assert.equal(pat.token,true);
    assert.throws(()=>requireAuth(req,response(),true),e=>e.status===403);
    const row=(await admin('users')).users.find(u=>u.id===1);
    assert.deepEqual([row.access,row.directoryPending,row.clubOffice,row.teamLeadership,row.procurementChief],['contributor',false,'副社长','机械组组长',1]);
    assert.equal((await admin('overview')).counts.pendingContributors,81);
    assert.equal(login(profile(1)).id,1);assert.equal(bindingCount(),5);
    assert.throws(()=>login({...profile(2),open_id:'open-1'}),e=>e.status===409);
  });

  await t.test('explicit restrictions survive first login, role edits, live cookies and PATs', async () => {
    await admin('users/2',{role:'reader'});
    assert.equal(getAccountAccess(2).access,'readOnly');
    const user=login(profile(2)), req=session(user,'restricted'), token=bearer(newToken(user.id,'fixture').token);
    assert.equal(getUser(2).contributor,false);assert.equal(authenticate(req).user.personalOnly,undefined);
    assert.equal(authenticate(token).user.contributor,false);
    await admin('users/2',{clubOffice:'社长'});assert.equal(login(profile(2)).contributor,false);
    await admin('users/2',{role:'reader',directoryContribution:true});
    assert.equal(authenticate(req).user.contributor,true);assert.equal(authenticate(token).user.contributor,true);
    await admin('users/2',{role:'reader'});assert.equal(authenticate(req).user.contributor,false);
    // A reader already bound under the pre-patch login policy was also expressly limited.
    db.prepare("UPDATE users SET role='reader',feishu_read_only=NULL WHERE id=88").run();
    assert.equal(getAccountAccess(88).access,'readOnly'); assert.equal(login(profile(88,team,'open-88')).contributor,false);
    assert.equal(login(profile(86)).role,'admin');assert.equal(login(profile(87,team,'open-87')).role,'writer');
  });

  await t.test('verified personal sessions re-evaluate a claimed directory identity under the login allowlist', async () => {
    process.env.FEISHU_ALLOWED_TENANTS='';
    const user=login(profile('old',team,'open-old')), req=session(user,'old-personal');
    const stranger=login(profile('old',outside,'outside-old')), guest=session(stranger,'guest');
    const token=bearer(newToken(user.id,'test').token);
    db.prepare('INSERT INTO feishu_trusted_tenants VALUES(?,?,?)').run(team,84,iso);
    sync([member('old')]);
    assert.equal(authenticate(req),null);assert.equal(authenticate(token),null);
    assert.equal(authenticate(req,{includePersonal:true}).user.personalOnly,true);
    // An admin ID is still an explicit login policy: trust from an earlier bootstrap does not open the tenant.
    assert.equal(getAccountAccess(user.id).access,'personal');assert.equal(login(profile('old',team,'open-old')).personalOnly,true);
    process.env.FEISHU_ALLOWED_TENANTS=team;
    const claimed=restoreBrowserSession(req,response()).user;
    assert.deepEqual([claimed.id,claimed.role,claimed.contributor,Boolean(claimed.personalOnly)],[user.id,'reader',true,false]);
    assert.equal(getUser(user.id).contributor,true);assert.equal(authenticate(token).user.contributor,true);
    assert.equal(authenticate(guest),null);assert.equal(authenticate(guest,{includePersonal:true}).user.contributor,false);
    assert.equal(getAccountAccess(stranger.id).access,'personal');assert.equal(getUser(stranger.id).personalOnly,true);
    const followup=login(profile('old',team,'open-old'));assert.equal(followup.id,user.id);assert.equal(followup.role,'reader');
  });

  await t.test('merging an old open_id-only workspace carries its files, the reservation duties and the read-only decision', async () => {
    process.env.FEISHU_ALLOWED_TENANTS='';
    const old=login({tenant_key:team,open_id:'website-merge',name:'同名'}), req=session(old,'old-open-only');
    db.prepare('INSERT INTO workspace_files VALUES(?,?,?,?,?)').run(old.id,'original.txt','fixture-object',1,iso);
    process.env.FEISHU_ALLOWED_TENANTS=team;
    sync([member('merge')]);
    const reserved=db.prepare('SELECT user_id FROM feishu_directory_members WHERE tenant_key=? AND union_id=?').get(team,'union-merge').user_id;
    assert.notEqual(reserved,old.id);
    assert.equal(authenticate(req),null); // A matching display name cannot claim the reservation.
    await admin('users/'+reserved,{role:'reader',clubOffice:'项管'});
    db.prepare("INSERT INTO pc_assignments VALUES(?,'me','lead')").run(reserved);
    const merged=login(profile('merge',team,'website-merge'));
    assert.deepEqual([merged.id,merged.role,merged.contributor],[old.id,'reader',false]);
    assert.equal(authenticate(req).user.personalOnly,undefined);
    const row=(await admin('users')).users.find(u=>u.id===old.id);
    assert.deepEqual([row.access,row.clubOffice,row.teamLeadership],['readOnly','项管','机械组组长']);
    assert.equal(getUser(reserved),undefined);
    assert.equal(db.prepare('SELECT user_id FROM workspace_files WHERE object_id=?').get('fixture-object').user_id,old.id);
  });

  await t.test('complete and partial imports govern the same active cookies, tokens and subsequent login', () => {
    const user=login(profile(1)), req=session(user,'directory-session'), token=bearer(newToken(1,'scope').token);
    sync([member(2)]);assert.equal(authenticate(req).user.contributor,true);
    assert.throws(()=>sync([member(2),member(2)],true));assert.equal(getUser(1).contributor,true);
    sync([member(2)],true);
    assert.equal(getUser(1).contributor,false);assert.equal(getUser(1).personalOnly,true);assert.equal(authenticate(req),null);assert.equal(authenticate(token),null);
    assert.equal(authenticate(req,{includePersonal:true}).user.personalOnly,true);
    assert.equal(login(profile(1)).personalOnly,true);assert.equal(getAccountAccess(1).access,'personal');
    sync([member(1)]);assert.equal(authenticate(req).user.contributor,true);assert.equal(authenticate(token).user.contributor,true);
    sync([],true);assert.equal(authenticate(token),null);assert.equal(getAccountAccess(2).access,'personal');
    sync([member(1),member(2)]);assert.equal(getAccountAccess(2).access,'readOnly');
  });

  await t.test('admitted new subject matches a later import, while an outsider with a directory row stays personal', () => {
    const fresh=login(profile('later',team,'website-later')), req=session(fresh,'later-session');
    assert.equal(fresh.role,'reader');assert.equal(fresh.contributor,false);assert.equal(getAccountAccess(fresh.id).access,'teamReader');
    sync([member('later')]);assert.equal(authenticate(req).user.contributor,true);assert.equal(getUser(fresh.id).role,'reader');
    db.prepare('INSERT INTO feishu_trusted_tenants VALUES(?,?,?)').run(outside,84,iso);
    sync([member('outsider')],false,outside);
    const guest=login(profile('outsider',outside)), personal=session(guest,'outside-with-directory');
    assert.equal(guest.personalOnly,true);assert.equal(guest.contributor,false);assert.equal(authenticate(personal),null);
    assert.equal(authenticate(bearer(newToken(guest.id,'guest').token)),null);
    assert.equal(getAccountAccess(guest.id).access,'personal');
  });
});
