import {createHash} from 'node:crypto';
import { receivePhoto } from './warehouse-photo-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {access,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:net';
import {request as httpRequest} from 'node:http';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {strFromU8,unzipSync} from 'fflate';
const root=fileURLToPath(new URL('../',import.meta.url));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function launch(directory,extra={},mock=false){
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const preload=join(directory,'mock-fetch.mjs');
  if(mock === true)await writeFile(preload,`const records=new Map();let lostReply=true;
    globalThis.fetch=async(url,options={})=>{
      const address=new URL(url),value=options.body?JSON.parse(options.body):{};
      const response=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
      if(address.href==='https://open.feishu.cn/open-apis/authen/v2/oauth/token'){
        const expectedId=process.env.FEISHU_LOGIN_APP_ID||process.env.FEISHU_APP_ID;
        const expectedSecret=process.env.FEISHU_LOGIN_APP_SECRET||process.env.FEISHU_APP_SECRET;
        if(value.grant_type!=='authorization_code'||!value.code_verifier||!value.redirect_uri?.endsWith('/auth/feishu/callback')||value.client_id!==expectedId||value.client_secret!==expectedSecret)return response({error:'invalid_client'});
        if(process.env.TEST_EXPECT_REDIRECT_URI && value.redirect_uri!==process.env.TEST_EXPECT_REDIRECT_URI)return response({error:'redirect_uri_mismatch'});
        return response({access_token:value.code,expires_in:7200});
      }
      if(address.href==='https://accounts.feishu.cn/oauth/v3/token'&&value.grant_type==='client_credentials')return response({access_token:'app-token',expires_in:7200});
      if(address.pathname==='/open-apis/authen/v1/user_info'){
        const code=options.headers.Authorization.slice(7);
        const switched={oldOwner:['team-tenant','old-owner','subject-a'],newOwner:['team-tenant','new-owner','subject-a'],secondMember:['team-tenant','new-member','subject-b'],otherTenant:['another-tenant','different-person','subject-a']};
        const [tenant_key,id,union_id]=switched[code]||[code==='denied'?'foreign-tenant':'team-tenant',code,code.startsWith('pc-')?code:undefined];
        const names={profileOld:'旧显示名',profileUpdated:' 新显示名 ',profileBlank:'   ',profilePeer:'新显示名'};
        const subject={profileOld:'profile-owner',profileUpdated:'profile-owner',profileBlank:'profile-owner',profilePeer:'profile-peer'}[code] || id;
        return response({code:0,data:{open_id:'ou_'+subject,union_id,tenant_key,name:names[code] ?? '飞书成员'}});
      }
      if(address.pathname.endsWith('/records/search')){
        if(address.pathname.includes('/tables/pc-roster/')){
          if(address.searchParams.get('user_id_type')!=='union_id'||!value.field_names.includes('人员'))throw new Error('Invalid personnel query');
          const groups=[['pc-a','甲车组'],['pc-b','乙车组'],['pc-lead','甲车组'],['pc-other','乙车组'],['pc-chief','乙车组']];
          const next=address.searchParams.get('page_token')==='second';
          return response({code:0,data:{items:(next?groups.slice(2):groups.slice(0,2)).map(([id,team])=>({fields:{人员:[{id}],车组:team,采购总负责人:id===process.env.TEST_PC_CHIEF || (id==='pc-other'&&process.env.TEST_PC_DUPLICATE==='yes')}})),has_more:!next,page_token:next?'':'second'}});
        }
        if(address.pathname.includes('/tables/inventory/'))return response({code:0,data:{items:[{record_id:'rec_stock',fields:{'物料名称':[{text:'M3螺钉'}],'规格型号':'M3×12','单位':'个','库存数量':32,'库位':'A-02'}}],has_more:false}});
        const key=value.filter.conditions[0].value[0];return response({code:0,data:{items:records.has(key)?[{record_id:records.get(key)}]:[]}});
      }
      if(address.pathname==='/open-apis/im/v1/messages'){
        const idType=address.searchParams.get('receive_id_type');
        if(!['union_id','open_id'].includes(idType)||!value.receive_id||!value.msg_type||!value.content||!value.uuid)throw new Error('Invalid Feishu IM message payload');
        return response({code:0,data:{message_id:'om_'+value.uuid}});
      }
      if(address.pathname.endsWith('/records')){
        const id=value.fields['gitpolar入库ID'];
        if(address.searchParams.get('client_token')!==id)throw new Error('Missing stable idempotency key');
        if(records.has(id))throw new Error('Duplicate external receipt');
        records.set(id,'rec_'+records.size);
        if(lostReply){lostReply=false;throw new Error('Simulated lost network acknowledgement');}
        return response({code:0,data:{record:{record_id:records.get(id)}}});
      }
      throw new Error('Unexpected test network request');
    };`);
  let logs='';const child=spawn(process.execPath,[...(mock?['--import',pathToFileURL(typeof mock === 'string' ? mock : preload).href]:[]),'server.mjs'],{cwd:root,windowsHide:true,env:{...process.env,NODE_ENV:'test',AUTH_PROVIDER:'local',HOST:'127.0.0.1',PORT:String(port),APP_ORIGIN:origin,DATA_DIR:join(directory,'data'),GITHUB_CLIENT_ID:'',GITHUB_CLIENT_SECRET:'',FEISHU_APP_ID:'',FEISHU_APP_SECRET:'',FEISHU_LOGIN_APP_ID:'',FEISHU_LOGIN_APP_SECRET:'',FEISHU_WAREHOUSE_AUTO_SYNC:'false',...extra}});
  child.stderr.on('data',chunk=>logs+=chunk);child.stdout.on('data',chunk=>logs+=chunk);
  for(let i=0;i<150;i++){if(child.exitCode!==null)throw new Error(logs);try{if((await fetch(origin+'/api/health')).ok)return{origin,stop:async()=>{if(child.exitCode!==null)return;const stopped=once(child,'exit');child.kill();await stopped;}};}catch{}await pause(30);}
  child.kill();throw new Error('Test server failed: '+logs);
}
async function request(server,path,{cookie,body,method='GET',redirect='manual',headers={}}={}){
  const response=await fetch(server.origin+path,{method,redirect,headers:{Origin:server.origin,...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
  const text=await response.text();let value;try{value=JSON.parse(text);}catch{value=text;}return{status:response.status,value,setCookies:response.headers.getSetCookie(),cookie:response.headers.get('set-cookie')?.split(';')[0],location:response.headers.get('location')};
}
const configured={FEISHU_APP_ID:'test-feishu-app',FEISHU_APP_SECRET:'test-feishu-private-secret',FEISHU_ALLOWED_TENANTS:'team-tenant',FEISHU_WAREHOUSE_BASE_TOKEN:'base',FEISHU_WAREHOUSE_TABLE_ID:'ledger',FEISHU_INVENTORY_TABLE_ID:'inventory'};
async function loginOAuth(server,code,sessionCookie,link=false,returnTo){
  const params = new URLSearchParams();
  if (link) params.set('link','1');
  if (returnTo) params.set('returnTo',returnTo);
  const begin=await request(server,'/auth/feishu?'+params,{cookie:sessionCookie});assert.equal(begin.status,302);
  const target=new URL(begin.location);assert.equal(target.origin,'https://accounts.feishu.cn');assert.equal(target.searchParams.get('code_challenge_method'),'S256');
  assert.equal(target.searchParams.get('prompt'),'consent');
  const state=target.searchParams.get('state'),cookie=[begin.cookie,sessionCookie].filter(Boolean).join('; ');
  const end=await request(server,'/auth/feishu/callback?'+new URLSearchParams({code,state}),{cookie});return{...end,state,oauthCookie:cookie};
}

test('personal Feishu sign-in provisions persistent owner-scoped files independently of team membership', {timeout:45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-workbench-db-'));
  const files = await mkdtemp(join(process.env.GITPOLAR_TEST_FILES_BASE || tmpdir(), 'gitpolar-workbench-files-'));
  const options = {...configured, AUTH_PROVIDER:'feishu', FEISHU_PERSONAL_WORKSPACES:'true', WORKSPACE_FILES_DIR:files};
  let server = await launch(directory, options, true);
  const path = '装配/零件.SLDPRT';
  const route = '/api/workbench/files?' + new URLSearchParams({path});
  const fileUrl = id => '/api/workbench/files/' + id;
  const put = (cookie, bytes, previous) => fetch(server.origin + route, {method:'PUT', body:bytes, headers:{
    Cookie:cookie, Origin:server.origin, ...(previous ? {'If-Match':'"'+previous+'"'} : {'If-None-Match':'*'})
  }});
  try {
    const alice = await loginOAuth(server, 'denied', undefined, false, '/');
    const bob = await loginOAuth(server, 'member', undefined, false, '/');
    assert.equal(alice.location, '/#/workbench'); assert.equal(bob.location, '/#/workbench');
    const who = async cookie => (await request(server, '/api/session', {cookie})).value.user;
    const a = await who(alice.cookie), b = await who(bob.cookie);
    assert.equal(a.personalOnly, true); assert.equal(b.role, 'writer'); assert.notEqual(a.id, b.id);
    assert.equal((await request(server, '/api/repos', {cookie:alice.cookie})).status, 401);
    assert.equal((await request(server, '/api/repos', {cookie:bob.cookie})).status, 200);
    assert.equal((await request(server, '/api/workbench')).status, 401);
    const one = await put(alice.cookie, Buffer.from([0,1,2,255]));
    const two = await put(bob.cookie, 'second drawing');
    assert.equal(one.status, 201); assert.equal(two.status, 201);
    const first = await one.json(), second = await two.json();
    assert.deepEqual(await readFile(join(files,String(a.id),first.id)), Buffer.from([0,1,2,255]));
    assert.equal(await readFile(join(files,String(b.id),second.id),'utf8'), 'second drawing');
    assert.equal((await request(server, fileUrl(first.id), {cookie:bob.cookie})).status, 404);
    assert.equal((await request(server, fileUrl(second.id), {cookie:alice.cookie})).status, 404);
    assert.equal((await put(alice.cookie, 'unconfirmed replacement')).status, 409);
    const revised = await put(alice.cookie, 'revised', first.id);
    assert.equal(revised.status, 200);
    const saved = await revised.json();
    assert.equal((await put(alice.cookie, 'stale', first.id)).status, 409);
    await server.stop(); server = await launch(directory, options, true);
    const again = await loginOAuth(server, 'denied', undefined, false, '/');
    assert.equal((await who(again.cookie)).id, a.id);
    const list = (await request(server, '/api/workbench', {cookie:again.cookie})).value.files;
    assert.deepEqual(list.map(f=>[f.path,f.id]), [[path,saved.id]]);
    assert.equal((await request(server, fileUrl(saved.id), {cookie:again.cookie})).value,'revised');
    await request(server, '/api/logout', {method:'POST',cookie:again.cookie});
    assert.equal((await request(server, '/api/workbench', {cookie:again.cookie})).status,401);
    // 后来加入团队仍保留原来的工作台和文件。
    await server.stop(); server = await launch(directory, {...options,FEISHU_ALLOWED_TENANTS:'foreign-tenant'}, true);
    const joined = await loginOAuth(server, 'denied', undefined, false, '/');
    assert.equal((await who(joined.cookie)).id, a.id);
    assert.equal((await who(joined.cookie)).role, 'writer');
    assert.equal((await request(server, fileUrl(saved.id), {cookie:joined.cookie})).value,'revised');
  } finally {
    await server.stop();
    await rm(files, {recursive:true, force:true});
    await rm(directory, {recursive:true, force:true});
  }
});

test('全队工作台预建、同名区分及首次登录承接手动指定的职责', {timeout:45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(),'gitpolar-directory-'));
  const files = await mkdtemp(join(process.env.GITPOLAR_TEST_FILES_BASE || tmpdir(),'gitpolar-directory-files-'));
  const options = {...configured,AUTH_PROVIDER:'feishu',FEISHU_PERSONAL_WORKSPACES:'true',WORKSPACE_FILES_DIR:files,FEISHU_ADMIN_OPEN_IDS:'ou_pc-admin'};
  const server = await launch(directory,options,true);
  const database = new DatabaseSync(join(directory,'data','gitpolar.sqlite'));
  const who = async cookie => (await request(server,'/api/session',{cookie})).value.user;
  try {
    const admin = (await loginOAuth(server,'pc-admin')).cookie;
    const old = await loginOAuth(server,'pc-legacy'), legacy = await who(old.cookie);
    const stored = await fetch(server.origin+'/api/workbench/files?path=legacy.txt',{method:'PUT',body:'原文件',headers:{
      Cookie:old.cookie, Origin:server.origin,'If-None-Match':'*'
    }});
    assert.equal(stored.status,201);
    // 模拟旧版本只记录网站 open_id 的成员。
    database.prepare('DELETE FROM feishu_login_subjects WHERE union_id=?').run('pc-legacy');
    const members = ['pc-admin','pc-legacy','pc-new','pc-other'].map((id,i)=>({
      name:'同名成员',open_id:'directory-'+id,union_id:id,departments:[i%2?'机械':'电控']
    }));
    const snapshot = join(directory,'members.json');
    await writeFile(snapshot,JSON.stringify({tenant_key:'team-tenant',members}));
    const provision = () => JSON.parse(execFileSync(process.execPath,['scripts/provision-feishu-workbenches.mjs',snapshot],{
      cwd:root,env:{...process.env,...options,DATA_DIR:join(directory,'data')},encoding:'utf8',windowsHide:true
    }));
    assert.deepEqual(provision(),{members:4,created:3,workspaces:5});
    assert.deepEqual(provision(),{members:4,created:0,workspaces:5});
    const reserved = Object.fromEntries(database.prepare('SELECT union_id,user_id FROM feishu_directory_members').all().map(r=>[r.union_id,r.user_id]));
    for (const id of Object.values(reserved)) await access(join(files,String(id)));
    assert.equal(reserved['pc-admin'],(await who(admin)).id);
    assert.notEqual(reserved['pc-new'],reserved['pc-other']);
    const meta = async cookie => (await request(server,'/api/procurement/meta',{cookie})).value;
    assert.equal((await meta(admin)).users.filter(u=>u.name==='同名成员').length,3);
    assert.deepEqual((await meta(old.cookie)).users,[]);
    const assign = (endpoint,body) => request(server,'/api/procurement/'+endpoint,{cookie:admin,method:'PUT',body});
    assert.equal((await assign('assignments',{userId:reserved['pc-new'],teamId:'mechanical',role:'lead'})).status,200);
    assert.equal((await assign('chief',{userId:reserved['pc-legacy']})).status,200);
    const fresh = await loginOAuth(server,'pc-new');
    assert.equal(fresh.location,'/#/workbench');
    assert.equal((await who(fresh.cookie)).id,reserved['pc-new']);
    assert.ok((await meta(fresh.cookie)).myRoles.some(r=>r.role==='lead'));
    const again = await loginOAuth(server,'pc-legacy',undefined,false,'/procurement/#inbox');
    assert.equal(again.location,'/procurement/#inbox');
    assert.equal((await who(again.cookie)).id,legacy.id);
    assert.equal((await meta(again.cookie)).procurementChief,true);
    assert.deepEqual((await request(server,'/api/workbench',{cookie:again.cookie})).value.files.map(f=>f.path),['legacy.txt']);
    assert.deepEqual(provision(),{members:4,created:0,workspaces:4});
    const outsider = await loginOAuth(server,'denied');
    assert.equal(outsider.location,'/#/workbench');
    assert.equal((await who(outsider.cookie)).personalOnly,true);
    assert.deepEqual((await request(server,'/api/workbench',{cookie:outsider.cookie})).value.files,[]);
  } finally {
    database.close(); await server.stop();
    await rm(files,{recursive:true,force:true}); await rm(directory,{recursive:true,force:true});
  }
});

test('Feishu OAuth uses PKCE, identity binding, allowlists and persistent gitpolar accounts',{timeout:45000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-feishu-'));let server=await launch(directory,{},true);
  try{
    assert.equal((await request(server,'/auth/feishu')).status,503);
    assert.equal((await request(server,'/api/session')).value.feishuLoginUrl,null);
    await server.stop();server=await launch(directory,configured,true);
    const setup=await request(server,'/api/setup',{method:'POST',body:{username:'manager',password:'test-only-password'}});const localCookie=setup.cookie;
    assert.equal((await request(server,'/auth/feishu?link=1')).status,401);
    const denied=await loginOAuth(server,'denied');assert.equal(denied.location,'/?auth=not-allowed');
    const joined=await loginOAuth(server,'member');assert.equal(joined.location,'/procurement/');
    const destination = '/#/repos/robot?branch=main';
    assert.equal((await loginOAuth(server,'member',undefined,false,destination)).location,destination);
    assert.equal((await loginOAuth(server,'member',undefined,false,'https://example.org/')).location,'/procurement/');
    const deniedReturn = new URL((await loginOAuth(server,'denied',undefined,false,destination)).location,server.origin);
    assert.equal(deniedReturn.pathname,'/login/');assert.equal(deniedReturn.searchParams.get('returnTo'),destination);
    const member=(await request(server,'/api/session',{cookie:joined.cookie})).value.user;assert.equal(member.role,'writer');
    assert.equal((await request(server,'/api/session',{cookie:joined.cookie})).value.feishuLinked,true);
    const replay=await request(server,'/auth/feishu/callback?'+new URLSearchParams({state:joined.state,code:'member'}),{cookie:joined.oauthCookie});assert.equal(replay.location,'/?auth=failed');
    const linked=await loginOAuth(server,'manager',localCookie,true);assert.equal(linked.location,'/procurement/');
    assert.equal((await request(server,'/api/session',{cookie:linked.cookie})).value.user.id,setup.value.user.id);
    const byFeishu=await loginOAuth(server,'manager');assert.equal((await request(server,'/api/session',{cookie:byFeishu.cookie})).value.user.id,setup.value.user.id);
    const conflict=await loginOAuth(server,'manager',joined.cookie,true);assert.equal(conflict.location,'/?auth=identity-conflict');
    assert.equal((await request(server,'/api/admin/users',{cookie:byFeishu.cookie})).value.users.length,2);
    assert.equal((await request(server,'/api/admin/users',{cookie:byFeishu.cookie})).value.users.filter(user=>user.feishuConnected).length,2);
    await server.stop();server=await launch(directory,configured,true);
    const again=await loginOAuth(server,'manager');assert.equal((await request(server,'/api/session',{cookie:again.cookie})).value.user.id,setup.value.user.id);
  }finally{await server.stop();}
});

test('verified name refresh keeps two same-name Feishu accounts, their repositories and their file trees separate', {timeout:30000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-profile-scope-'));
  const server = await launch(dir, {...configured, AUTH_PROVIDER:'feishu'}, true);
  const signIn = async code => (await loginOAuth(server, code, undefined, false, '/')).cookie;
  const get = async (cookie, path) => {
    const res = await request(server, path, {cookie});
    assert.equal(res.status, 200, path);
    return res.value;
  };
  const write = async (cookie, path, method, body, status=200) => {
    const res = await request(server, path, {cookie, method, body});
    assert.equal(res.status, status, JSON.stringify(res.value));
  };
  try {
    const old = await signIn('profileOld'), peer = await signIn('profilePeer');
    const before = (await get(old, '/api/session')).user, other = (await get(peer, '/api/session')).user;
    assert.equal(before.name, '旧显示名');
    await write(old, '/api/me/profile', 'PATCH', {name:'图纸审核员'});
    await write(old, '/api/repos', 'POST', {name:'mine-cad'}, 201);
    await write(peer, '/api/repos', 'POST', {name:'team-cad'}, 201);
    await write(old, '/api/repos/team-cad/preferences', 'POST', {kind:'star', enabled:true});
    await write(old, '/api/me/profile', 'PATCH', {pins:['team-cad']});
    for (const [cookie, repo, file] of [[old,'mine-cad','my-file.txt'],[peer,'team-cad','peer-file.txt']]) {
      await write(cookie, '/api/repos/'+repo+'/file', 'PUT', {branch:'main',path:file,text:repo});
    }
    const refreshed = await signIn('profileUpdated');
    const current = (await get(refreshed, '/api/session')).user;
    assert.equal(current.id, before.id);
    assert.equal(current.username, before.username);
    assert.equal(current.name, '新显示名');
    assert.equal(current.name, other.name);
    assert.notEqual(current.id, other.id);
    const mine = await get(refreshed, '/api/profiles/'+current.username);
    assert.equal(mine.name, current.name);
    assert.equal(mine.nickname, '图纸审核员');
    assert.deepEqual(mine.repositories, ['mine-cad']);
    assert.deepEqual(mine.starred, ['team-cad']);
    assert.deepEqual((await get(peer, '/api/profiles/'+other.username)).repositories, ['team-cad']);
    assert.deepEqual((await get(refreshed, '/api/repos')).repos.map(r=>r.name).sort(), ['mine-cad','team-cad']);
    assert.deepEqual((await get(refreshed, '/api/repos/mine-cad/browse?ref=main')).entries.map(e=>e.name).sort(), ['README.md','my-file.txt']);
    assert.deepEqual((await get(peer, '/api/repos/team-cad/browse?ref=main')).entries.map(e=>e.name).sort(), ['README.md','peer-file.txt']);
    assert.equal((await get(await signIn('profileBlank'), '/api/session')).user.name, current.name);
  } finally { await server.stop(); await rm(dir,{recursive:true,force:true}); }
});

test('website sign-in uses only its own client and retains verified identities across an application switch', {timeout:30000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'gitpolar-web-login-'));
  const options={...configured,AUTH_PROVIDER:'feishu',FEISHU_ADMIN_OPEN_IDS:'ou_old-owner'};
  let server=await launch(dir,options,true);
  try {
    const first=await loginOAuth(server,'oldOwner',undefined,false,'/');
    const before=(await request(server,'/api/session',{cookie:first.cookie})).value.user;
    assert.equal(before.role,'admin');
    await server.stop();
    server=await launch(dir,{...options,FEISHU_LOGIN_APP_ID:'website-id',FEISHU_LOGIN_APP_SECRET:'website-secret'},true);
    const metadata=(await request(server,'/api/session')).value;
    assert.equal(metadata.feishuLoginMethod,'web');
    assert.ok(metadata.feishuLoginUrl.endsWith('/auth/feishu'));
    const authorize=new URL((await request(server,'/auth/feishu')).location);
    assert.equal(authorize.searchParams.get('client_id'),'website-id');
    assert.equal(authorize.searchParams.has('scope'),false);
    assert.equal(authorize.searchParams.has('client_secret'),false);
    assert.equal((await request(server,'/api/feishu-cli/start',{method:'POST'})).status,409);
    assert.deepEqual((await request(server,'/api/feishu-cli/status')).value,{available:false,configured:false,mode:'web'});
    const a=await loginOAuth(server,'newOwner',undefined,false,'/');
    const b=await loginOAuth(server,'secondMember',undefined,false,'/');
    const who=async cookie=>(await request(server,'/api/session',{cookie})).value.user;
    assert.equal((await who(a.cookie)).id,before.id);
    assert.equal((await who(a.cookie)).role,'admin');
    assert.notEqual((await who(b.cookie)).id,before.id);
    assert.equal((await who(b.cookie)).role,'writer');
    const foreign=await loginOAuth(server,'otherTenant');
    assert.equal(foreign.location,'/?auth=not-allowed');
    await server.stop();
    server=await launch(dir,{...options,FEISHU_LOGIN_APP_ID:'incomplete'},true);
    const incomplete=(await request(server,'/api/session')).value;
    assert.equal(incomplete.feishuLoginMethod,'web');
    assert.equal(incomplete.feishuLoginUrl,null);
    assert.equal((await request(server,'/auth/feishu')).status,503);
    assert.equal((await request(server,'/api/feishu-cli/start',{method:'POST'})).status,409);
  } finally { await server.stop(); }
});

async function warehouseApplicant(server, setup) {
  const {cookie} = setup;
  const userId = setup.value.user.id;
  const assign = (endpoint, body) => request(server, '/api/procurement/' + endpoint, {method:'PUT', cookie, body});
  assert.equal((await assign('assignments', {userId, teamId:'mechanical', role:'lead'})).status, 200);
  assert.equal((await assign('chief', {userId})).status, 200);
  const login = {username:'member',password:'test-only-password'};
  assert.equal((await request(server,'/api/admin/users',{method:'POST',cookie,body:{...login,role:'reader'}})).status,201);
  const signed = await request(server,'/api/login',{method:'POST',body:login});
  assert.equal((await assign('assignments',{userId:signed.value.user.id,teamId:'mechanical',role:'member'})).status,200);
  return signed.cookie;
}

test('Feishu warehouse retries lost acknowledgements without duplicate receipts and reads remote inventory',{timeout:45000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-warehouse-'));const server=await launch(directory,configured,true);
  try{
    const setup=await request(server,'/api/setup',{method:'POST',body:{username:'manager',password:'test-only-password'}});const cookie=setup.cookie;
    assert.equal((await request(server,'/api/procurement/feishu/status')).status,401);
    const memberCookie=await warehouseApplicant(server,setup);
    assert.equal((await request(server,'/api/procurement/feishu/sync',{method:'POST',cookie:memberCookie})).status,403);
    assert.equal((await request(server,'/api/procurement/feishu/sync',{method:'POST',cookie,headers:{Origin:'https://foreign.example'}})).status,403);
    const created=await request(server,'/api/procurement/requests',{method:'POST',cookie:memberCookie,body:{title:'M3标准件采购',teamId:'mechanical',items:[{kind:'standard',name:'M3螺钉',spec:'M3×12',quantity:5,unit:'个',unitPriceCents:12,url:'https://shop.example/item/1'}]}});assert.equal(created.status,201);
    const id=created.value.request.id;
    for(const action of ['submit','approve','chiefApprove']){
      const result=await request(server,'/api/procurement/requests/'+id+'/actions',{method:'POST',cookie:['submit','receive'].includes(action)?memberCookie:cookie,body:{action,note:'联调记录',orderReference:'ORDER-TEST',location:'A-02'}});assert.equal(result.status,200,JSON.stringify(result.value));
    }
    assert.equal((await receivePhoto(server,memberCookie,created.value.request.items[0].id,'A-02')).status,201);
    const first=await request(server,'/api/procurement/feishu/sync',{method:'POST',cookie});assert.equal(first.status,200);assert.equal(first.value.failed,1);
    const second=await request(server,'/api/procurement/feishu/sync',{method:'POST',cookie});assert.equal(second.value.synced,1);
    const third=await request(server,'/api/procurement/feishu/sync',{method:'POST',cookie});assert.equal(third.value.synced,0);
    const status=await request(server,'/api/procurement/feishu/status',{cookie});assert.equal(status.value.synced,1);assert.equal(status.value.failed,0);assert.equal(status.value.inventoryConfigured,true);
    assert(!JSON.stringify(status.value).includes('test-feishu-private-secret'));
    const inventory=await request(server,'/api/procurement/inventory',{cookie});assert.equal(inventory.value.items[0].quantity,5);assert.equal(inventory.value.receipts[0].feishuStatus,'synced');
    const remote=await request(server,'/api/procurement/feishu/inventory?q=M3',{cookie:memberCookie});assert.equal(remote.value.items[0].quantity,32);assert.equal(remote.value.items[0].name,'M3螺钉');
    assert.equal((await request(server,'/api/procurement/inventory',{cookie})).value.items[0].quantity,5);
  }finally{await server.stop();}
});


test('normal deployment permits only Feishu, rejects legacy sessions and password/GitHub bypasses',{timeout:45000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-feishu-only-'));
  let server=await launch(directory,{...configured,GITHUB_CLIENT_ID:'legacy-github',GITHUB_CLIENT_SECRET:'legacy-secret'},true);
  try{
    const legacy=await request(server,'/api/setup',{method:'POST',body:{username:'manager',password:'test-only-password'}});
    const unlinked=await request(server,'/api/admin/users',{method:'POST',cookie:legacy.cookie,body:{username:'old-admin',password:'test-only-password',role:'admin'}});
    const oldLogin=await request(server,'/api/login',{method:'POST',body:{username:'old-admin',password:'test-only-password'}});
    const oldToken=(await request(server,'/api/tokens',{method:'POST',cookie:oldLogin.cookie,body:{name:'Old local credentials'}})).value.token;
    const linked=await loginOAuth(server,'manager',legacy.cookie,true);
    assert.equal(linked.location,'/procurement/');
    await server.stop();server=await launch(directory,{...configured,NODE_ENV:'production',AUTH_PROVIDER:'local',GITHUB_CLIENT_ID:'legacy-github',GITHUB_CLIENT_SECRET:'legacy-secret',FEISHU_ADMIN_OPEN_IDS:'ou_designated'},true);
    const metadata=(await request(server,'/api/session')).value;assert.equal(metadata.authProvider,'feishu');assert.equal(metadata.loginUrl,null);assert(metadata.feishuLoginUrl);
    for(const path of ['/api/setup','/api/login'])assert.equal((await request(server,path,{method:'POST',body:{username:'manager',password:'test-only-password'}})).status,403);
    for(const path of ['/auth/github','/auth/github/callback?code=any&state=any'])assert.equal((await request(server,path)).status,403);
    assert.equal((await request(server,'/api/session',{cookie:legacy.cookie})).value.user,null);
    assert.equal((await request(server,'/api/session',{cookie:oldLogin.cookie})).value.user,null);
    assert.equal((await request(server,'/api/repos',{headers:{Authorization:'Bearer '+oldToken}})).status,401);
    assert.equal((await request(server,'/api/admin/overview',{cookie:linked.cookie})).status,200);
    assert.equal((await request(server,'/api/admin/users',{method:'POST',cookie:linked.cookie,body:{username:'hidden-local',password:'test-only-password'}})).status,403);
    assert.equal((await request(server,'/api/users',{method:'POST',cookie:linked.cookie,body:{username:'hidden-local',password:'test-only-password'}})).status,403);
    assert.equal((await request(server,'/api/admin/users/'+legacy.value.user.id+'/password',{method:'POST',cookie:linked.cookie,body:{password:'replacement-password'}})).status,403);
    assert.equal((await request(server,'/api/admin/users/'+legacy.value.user.id,{method:'PATCH',cookie:linked.cookie,body:{role:'writer'}})).status,409);
    const token=(await request(server,'/api/tokens',{method:'POST',cookie:linked.cookie,body:{name:'Feishu Git client'}})).value.token;
    assert.equal((await request(server,'/api/repos',{headers:{Authorization:'Bearer '+token}})).status,200);
    const signIn=await loginOAuth(server,'manager');assert.equal((await request(server,'/api/session',{cookie:signIn.cookie})).value.user.id,legacy.value.user.id);
    const designated=await loginOAuth(server,'designated');assert.equal((await request(server,'/api/session',{cookie:designated.cookie})).value.user.role,'admin');
    assert.equal((await request(server,'/api/procurement/meta',{cookie:signIn.cookie})).value.projectManager,true);
  }finally{await server.stop();}
});


async function warehouseAuditMock() {
  const {readFile, writeFile, access} = await import('node:fs/promises');
  const pause = ms => new Promise(done => setTimeout(done, ms));
  const response = data => new Response(JSON.stringify(data), {headers: {'Content-Type': 'application/json'}});
  globalThis.fetch = async (url, options = {}) => {
    const address = new URL(url), body = options.body ? JSON.parse(options.body) : {};
    if (address.href === 'https://accounts.feishu.cn/oauth/v3/token') return response({access_token: 'audit-bot-token', expires_in: 7200});
    if (address.pathname.endsWith('/records/search')) {
      const id = body.filter.conditions[0].value[0];
      if (process.env.WAREHOUSE_AUDIT_MODE === 'queue') {
        const control = JSON.parse(await readFile(process.env.WAREHOUSE_AUDIT_CONTROL, 'utf8'));
        if (control.failedIds.includes(id)) throw new Error('Fixture receipt is temporarily unavailable');
        return response({code: 0, data: {items: []}});
      }
      if (process.env.WAREHOUSE_AUDIT_MODE === 'late-failure') {
        await writeFile(process.env.WAREHOUSE_AUDIT_READY, id);
        const deadline = Date.now() + 8000;
        for (;;) {
          try { await access(process.env.WAREHOUSE_AUDIT_RELEASE); break; } catch {}
          if (Date.now() > deadline) throw new Error('Fixture synchronization deadline');
          await pause(10);
        }
        throw new Error('Fixture delayed network failure');
      }
      return response({code: 0, data: {items: [{record_id: 'race-existing-record'}]}});
    }
    if (address.pathname.endsWith('/records')) {
      const id = body.fields['gitpolar入库ID'];
      if (address.searchParams.get('client_token') !== id) throw new Error('Missing receipt idempotency key');
      return response({code: 0, data: {record: {record_id: 'audit-' + id}}});
    }
    throw new Error('Unexpected isolated warehouse request');
  };
}

async function stockAuditItems(server, cookie, applicant, items) {
  const created = await request(server, '/api/procurement/requests', {method: 'POST', cookie:applicant,
    body: {title: '飞书同步异常回归', teamId: 'mechanical', items}});
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const id = created.value.request.id;
  for (const action of ['submit', 'approve', 'chiefApprove']) {
    const result = await request(server, '/api/procurement/requests/' + id + '/actions', {method:'POST', cookie:['submit','receive'].includes(action) ? applicant : cookie,
      body: {action, orderReference: 'AUDIT-ORDER', location: 'AUDIT-LOC', note: '隔离业务回归'}});
    assert.equal(result.status, 200, JSON.stringify(result.value));
  }
  for (const line of created.value.request.items) assert.equal((await receivePhoto(server,applicant,line.id,'AUDIT-LOC')).status,201);
  return id;
}

test('warehouse retries do not starve new receipts behind a full failed batch', {timeout: 20000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-warehouse-queue-'));
  const preload = join(directory, 'audit-mock.mjs'), control = join(directory, 'control.json');
  await writeFile(preload, 'await (' + warehouseAuditMock.toString() + ')();');
  await writeFile(control, JSON.stringify({failedIds: []}));
  const server = await launch(directory, {...configured, WAREHOUSE_AUDIT_MODE: 'queue', WAREHOUSE_AUDIT_CONTROL: control}, preload);
  try {
    const setup = await request(server, '/api/setup', {method: 'POST', body: {username: 'manager', password: 'test-only-password'}});
    const cookie = setup.cookie;
    const item = {kind: 'standard', name: '排队测试', spec: 'M3', unit: '件', quantity: 1, unitPriceCents: 1, url: 'https://shop.example/test'};
    const applicant = await warehouseApplicant(server,setup);
    const older = await stockAuditItems(server, cookie, applicant, Array.from({length: 20}, (_, i) => ({...item, name: '旧凭证-' + i})));
    const newer = await stockAuditItems(server, cookie, applicant, [{...item, name: '新凭证'}]);
    const inventory = await request(server, '/api/procurement/inventory', {cookie});
    const failedIds = inventory.value.receipts.filter(row => row.requestId === older).map(row => row.id);
    assert.equal(failedIds.length, 20);
    await writeFile(control, JSON.stringify({failedIds}));
    const first = await request(server, '/api/procurement/feishu/sync', {method: 'POST', cookie});
    assert.equal(first.value.failed, 20);
    const second = await request(server, '/api/procurement/feishu/sync', {method: 'POST', cookie});
    assert.equal(second.value.synced, 1);
    const final = await request(server, '/api/procurement/inventory', {cookie});
    assert.equal(final.value.receipts.find(row => row.requestId === newer).feishuStatus, 'synced');
    assert.ok(final.value.receipts.filter(row => row.requestId === older).every(row => row.feishuStatus === 'failed'));
  } finally { await server.stop(); }
});

test('a late failed worker cannot downgrade another worker successful warehouse synchronization', {timeout: 20000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-warehouse-race-'));
  const preload = join(directory, 'audit-mock.mjs'), ready = join(directory, 'ready'), release = join(directory, 'release');
  await writeFile(preload, 'await (' + warehouseAuditMock.toString() + ')();');
  const late = await launch(directory, {...configured, WAREHOUSE_AUDIT_MODE: 'late-failure', WAREHOUSE_AUDIT_READY: ready, WAREHOUSE_AUDIT_RELEASE: release}, preload);
  let winner;
  try {
    const setup = await request(late, '/api/setup', {method: 'POST', body: {username: 'manager', password: 'test-only-password'}});
    const cookie = setup.cookie;
    const applicant = await warehouseApplicant(late,setup);
    await stockAuditItems(late, cookie, applicant, [{kind: 'standard', name: '并发同步', spec: 'M4', unit: '件', quantity: 2, unitPriceCents: 1, url: 'https://shop.example/test'}]);
    winner = await launch(directory, {...configured, WAREHOUSE_AUDIT_MODE: 'winner'}, preload);
    const pending = request(late, '/api/procurement/feishu/sync', {method: 'POST', cookie});
    const deadline = Date.now() + 5000;
    for (;;) { try { await access(ready); break; } catch {} if (Date.now() > deadline) assert.fail('Delayed worker never entered external search'); await pause(10); }
    const success = await request(winner, '/api/procurement/feishu/sync', {method: 'POST', cookie});
    assert.equal(success.value.synced, 1);
    await writeFile(release, 'release');
    const delayed = await pending;
    assert.equal(delayed.value.failed, 0);
    const inventory = await request(late, '/api/procurement/inventory', {cookie});
    assert.equal(inventory.value.receipts[0].feishuStatus, 'synced');
    const status = await request(winner, '/api/procurement/feishu/status', {cookie});
    assert.equal(status.value.synced, 1);
    assert.equal(status.value.failed, 0);
  } finally { await writeFile(release, 'release'); await winner?.stop(); await late.stop(); }
});

test('个人工作台成员仅可向本人所属组申请，管理员指定组长和全队采购负责人', {timeout:45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-manual-routing-'));
  const server = await launch(directory, {...configured, AUTH_PROVIDER:'feishu', FEISHU_PERSONAL_WORKSPACES:'true',
    WORKSPACE_FILES_DIR:join(directory,'personal'), FEISHU_ADMIN_OPEN_IDS:'ou_pc-admin'}, true);
  const base = '/api/procurement';
  try {
    const login = async code => (await loginOAuth(server,code)).cookie;
    const applicant = await login('denied'), admin = await login('pc-admin'), lead = await login('pc-lead');
    const otherLead = await login('pc-other'), chief = await login('pc-chief');
    const call = (cookie,path,method='GET',body) => request(server,base+path,{cookie,method,body});
    const meta = async cookie => (await call(cookie,'/meta')).value;
    const userId = async cookie => (await meta(cookie)).user.id;
    const inbox = async cookie => (await call(cookie,'/inbox')).value.requests.map(row=>row.id);
    const appoint = (cookie,userId) => call(cookie,'/chief','PUT',{userId});
    const addLead = async (cookie,teamId) => call(admin,'/assignments','PUT',{userId:await userId(cookie),teamId,role:'lead'});
    const action = (cookie,id,action) => call(cookie,'/requests/'+id+'/actions','POST',{action});
    const create = async (teamId,title) => {
      const result = await call(applicant,'/requests','POST',{teamId,title,items:[{kind:'standard',name:'轴承',
        quantity:2,unit:'个',unitPriceCents:350,url:'https://example.com/item'}]});
      assert.equal(result.status,201,JSON.stringify(result.value)); return result.value.request.id;
    };
    const session = (await request(server,'/api/session',{cookie:applicant})).value;
    assert.ok(session.user.personalOnly && session.capabilities.procurement);
    assert.equal((await meta(applicant)).rosterEnabled,false);
    assert.equal((await call(applicant,'/inventory')).status,403);
    const team = (await call(admin,'/teams','POST',{name:'工程车组'})).value.team.id;
    const memberId = await userId(applicant);
    const cross = await call(applicant,'/requests','POST',{teamId:team,title:'未经授权跨组',items:[{category:'线材',name:'线',quantity:1}]});
    assert.equal(cross.status,403);
    for (const teamId of [team,'mechanical']) assert.equal((await call(admin,'/assignments','PUT',{userId:memberId,teamId,role:'member'})).status,200);
    const a = await create(team,'工程车组补料'), b = await create('mechanical','机械组备件');
    await create(team,'私人草稿');
    assert.equal((await action(applicant,a,'submit')).status,409);
    assert.equal((await addLead(lead,team)).status,200);
    assert.equal((await addLead(otherLead,'mechanical')).status,200);
    const applicantId = await userId(applicant);
    for (const actor of [applicant, lead]) {
      const permissions = await meta(actor);
      assert.equal(permissions.projectManager,false);
      assert.deepEqual(permissions.users,[]);
      assert.equal((await call(actor,'/assignments','PUT',{userId:applicantId,teamId:team,role:'lead'})).status,403);
    }
    assert.equal((await meta(admin)).leads.some(l=>l.userId===applicantId),false);
    for (const id of [a,b]) assert.equal((await action(applicant,id,'submit')).status,200);
    assert.deepEqual(await inbox(lead),[a]); assert.deepEqual(await inbox(otherLead),[b]);
    assert.equal((await action(lead,a,'approve')).status,409); // 保留待办直到管理员指定总负责人。
    assert.equal((await appoint(applicant,await userId(applicant))).status,403);
    assert.equal((await appoint(admin,await userId(chief))).status,200);
    assert.equal((await call(chief,'/assignments','PUT',{userId:applicantId,teamId:team,role:'lead'})).status,403);
    assert.equal((await action(otherLead,a,'approve')).status,404);
    assert.equal((await action(admin,a,'approve')).status,403);
    assert.equal((await action(lead,a,'approve')).status,200);
    assert.deepEqual(await inbox(lead),[]); assert.deepEqual(await inbox(chief),[a]);
    assert.deepEqual(new Set((await call(chief,'/reports')).value.requests.map(row=>row.id)),new Set([a,b]));
    for (const format of ['xlsx','docx']) {
      const endpoint = server.origin+base+'/reports/export?format='+format;
      const download = await fetch(endpoint,{headers:{Cookie:chief}});
      assert.equal(download.status,200);
      const parts = unzipSync(new Uint8Array(await download.arrayBuffer()));
      const xml = Object.entries(parts).filter(([name])=>name.endsWith('.xml')).map(([,v])=>strFromU8(v)).join('');
      assert.match(xml,/工程车组补料/);assert.match(xml,/机械组备件/);assert.match(xml,/14(?:\.00)?/);assert.doesNotMatch(xml,/私人草稿/);
      const local = await fetch(endpoint,{headers:{Cookie:lead}});
      assert.equal(local.status,200);
      const localXml = Object.entries(unzipSync(new Uint8Array(await local.arrayBuffer()))).filter(([n])=>n.endsWith('.xml')).map(([,v])=>strFromU8(v)).join('');
      assert.match(localXml,/工程车组补料/); assert.doesNotMatch(localXml,/机械组备件/);
    }
    assert.equal((await appoint(admin,await userId(applicant))).status,200);
    assert.deepEqual(await inbox(chief),[]); assert.equal((await call(chief,'/reports')).status,403);
    assert.deepEqual(await inbox(applicant),[a]); assert.equal((await call(applicant,'/reports')).status,200);
    assert.equal((await request(server,'/api/admin/users',{cookie:applicant})).status,401);

    const duty = {teamId:'mechanical',userId:await userId(lead),role:'lead'};
    const changeDuty = (actor,method,data) => call(actor,'/assignments',method,data);
    assert.equal((await changeDuty(admin,'PUT',{...duty,previousRole:null})).status,200);
    assert.equal((await meta(admin)).leads.filter(l=>l.teamId==='mechanical').length,2);
    for (const actor of [lead,applicant]) assert.equal((await changeDuty(actor,'DELETE',duty)).status,403);
    assert.equal((await changeDuty(admin,'DELETE',duty)).value.removed,true);
    assert.deepEqual(await inbox(lead),[]); assert.deepEqual(await inbox(otherLead),[b]);
    assert.ok((await meta(lead)).myRoles.some(r=>r.teamId===team && r.role==='lead'));
    const keeper = {...duty,role:'storekeeper'};
    assert.equal((await changeDuty(admin,'PUT',{...keeper,previousRole:null})).status,200);
    assert.equal((await changeDuty(admin,'DELETE',duty)).value.removed,false);
    assert.equal((await changeDuty(admin,'PUT',{...duty,previousRole:null})).status,409);
    assert.ok((await meta(lead)).myRoles.some(r=>r.teamId==='mechanical' && r.role==='storekeeper'));
    assert.equal((await changeDuty(admin,'DELETE',keeper)).value.removed,true);
    assert.equal((await call(admin,'/chief','PUT',{userId:null,previousUserId:await userId(chief)})).status,409);
    assert.equal((await call(admin,'/chief','PUT',{userId:null,previousUserId:applicantId})).status,200);
    assert.equal((await meta(admin)).chief,null);

    const original = {previousTeamId:'mechanical',previousUserId:await userId(otherLead)};
    const replacement = {...original,teamId:'mechanical',userId:duty.userId};
    assert.equal((await changeDuty(applicant,'PATCH',replacement)).status,403);
    assert.equal((await changeDuty(admin,'PATCH',{...replacement,teamId:team})).status,409);
    assert.equal((await changeDuty(admin,'PATCH',{...replacement,userId:999999})).status,404);
    assert.deepEqual(await inbox(otherLead),[b]);
    assert.equal((await changeDuty(admin,'PATCH',replacement)).status,200);
    assert.deepEqual(await inbox(lead),[b]); assert.deepEqual(await inbox(otherLead),[]);
    assert.equal((await changeDuty(admin,'PATCH',replacement)).status,409);
    assert.equal((await changeDuty(admin,'PATCH',{previousTeamId:'mechanical',previousUserId:duty.userId,teamId:team,userId:original.previousUserId})).status,200);
    assert.ok((await meta(otherLead)).myRoles.some(r=>r.teamId===team && r.role==='lead'));
    assert.ok((await meta(lead)).myRoles.some(r=>r.teamId===team && r.role==='lead'));
    assert.equal((await appoint(admin,await userId(chief))).status,200);
    assert.equal((await action(chief,a,'chiefApprove')).status,200);
    const inboxWarehouse=await request(server,'/api/warehouse',{cookie:applicant});
    assert.equal(inboxWarehouse.status,200);
    const approvedItem=inboxWarehouse.value.pending.find(item=>item.requestId===a);
    assert.ok(approvedItem);assert.ok(!inboxWarehouse.value.pending.some(item=>item.requestId===b));
    assert.equal((await receivePhoto(server,applicant,approvedItem.id)).status,201);
    const history=(await request(server,'/api/warehouse',{cookie:applicant})).value.received;
    assert.ok(history.some(row=>row.itemId===approvedItem.id && row.hasPhoto && Date.parse(row.receivedAt)));
  } finally { await server.stop(); await rm(directory,{recursive:true,force:true,maxRetries:3}); }
});

test('长期维护账号始终拥有最高权限，超级管理员可增删，组长仅代办本组申请',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-site-roles-'));
  const options={...configured,AUTH_PROVIDER:'feishu',FEISHU_PERSONAL_WORKSPACES:'true',
    FEISHU_ADMIN_OPEN_IDS:'ou_pc-setup,ou_pc-former',WORKSPACE_FILES_DIR:join(directory,'files')};
  await mkdir(options.WORKSPACE_FILES_DIR);
  const server=await launch(directory,options,true);
  const pc=(cookie,path,method='GET',body)=>request(server,'/api/procurement'+path,{cookie,method,body});
  const meta=async cookie=>(await pc(cookie,'/meta')).value;
  const adminList=cookie=>request(server,'/api/admin/super-admins',{cookie});
  const elect=(cookie,id,method='PUT')=>request(server,'/api/admin/super-admins',{cookie,method,body:{userId:id}});
  const login=async code=>(await loginOAuth(server,code)).cookie;
  try {
    const [owner,former,member,lead,outsider]=await Promise.all(['pc-setup','pc-former','pc-member','pc-lead','pc-other'].map(login));
    const [ownerId,formerId,memberId,leadId,otherId]=await Promise.all([owner,former,member,lead,outsider].map(async c=>(await meta(c)).user.id));
    const database=new DatabaseSync(join(directory,'data','gitpolar.sqlite'));
    database.prepare('INSERT INTO site_permission_setup(id,user_id) VALUES(1,?)').run(ownerId);
    database.close();
    const snapshot={tenant_key:'team-tenant',complete:true,members:[{union_id:'pc-future',open_id:'different-app-id',name:'候选人',departments:['电控组']}]};
    execFileSync(process.execPath,['scripts/provision-feishu-workbenches.mjs','-'],{cwd:root,windowsHide:true,
      env:{...process.env,...options,DATA_DIR:join(directory,'data')},input:JSON.stringify(snapshot)});
    const procurement=await meta(owner), first=await adminList(owner);
    assert.equal(procurement.manageDuties,true);
    assert.equal(Object.hasOwn(procurement,'superAdmins'),false);
    assert.equal((await pc(owner,'/super-admins','PUT',{userId:memberId})).status,404);
    assert.equal(first.status,200);
    const futureId=first.value.members.find(u=>u.name==='候选人').id;
    assert.equal(first.value.superAdmins.find(a=>a.userId===ownerId).permanent,1);
    assert.equal((await adminList(null)).status,401);
    assert.equal((await elect(owner,0)).status,400);
    assert.equal((await elect(owner,ownerId,'DELETE')).status,403);
    assert.equal((await request(server,'/api/admin/users',{cookie:former})).status,403);
    for (const actor of [former,member,lead]) {
      assert.equal((await adminList(actor)).status,403);
      assert.equal((await elect(actor,formerId)).status,403);
      assert.equal((await pc(actor,'/chief','PUT',{userId:memberId})).status,403);
    }
    assert.equal((await elect(owner,futureId)).status,200);
    assert.equal((await meta(owner)).user.superAdmin,true);
    assert.equal((await meta(await login('pc-former'))).projectManager,false);
    const editOffice=(cookie,id,clubOffice)=>request(server,'/api/admin/users/'+id,{cookie,method:'PATCH',body:{clubOffice}});
    assert.equal((await editOffice(member,memberId,'项管')).status,403);
    assert.equal((await editOffice(owner,futureId,'invalid')).status,400);
    assert.equal((await editOffice(owner,futureId,'项管')).status,200);
    assert.equal((await editOffice(owner,leadId,'副社长')).status,200);
    const head=await login('pc-future');
    assert.equal((await meta(head)).user.id,futureId); assert.equal((await meta(head)).user.superAdmin,true);
    assert.equal((await request(server,'/api/admin/users',{cookie:head})).status,200);
    assert.equal((await request(server,'/api/admin/users/'+memberId,{cookie:head,method:'PATCH',body:{role:'admin'}})).status,403);
    assert.equal((await elect(head,ownerId,'DELETE')).status,403);
    assert.equal((await request(server,'/api/admin/users/'+ownerId,{cookie:head,method:'PATCH',body:{role:'reader'}})).status,403);
    const personal=await login('denied'), personalId=(await meta(personal)).user.id;
    assert.equal((await meta(personal)).user.personalOnly,true);
    assert.equal((await elect(head,personalId)).status,200);
    const duringGrant=await login('denied');
    assert.equal((await request(server,'/api/admin/users',{cookie:duringGrant})).status,200);
    assert.equal((await elect(head,personalId,'DELETE')).status,200);
    assert.equal((await meta(duringGrant)).user.personalOnly,true);
    assert.equal((await request(server,'/api/admin/users',{cookie:duringGrant})).status,401);
    const team='mechanical', other=(await pc(head,'/teams','POST',{name:'电控组'})).value.team.id;
    const assign=(actor,id,teamId,role)=>pc(actor,'/assignments','PUT',{userId:id,teamId,role});
    for (const [id,group,role] of [[memberId,team,'member'],[leadId,team,'lead'],[otherId,other,'lead']])
      assert.equal((await assign(head,id,group,role)).status,200);
    assert.equal((await pc(head,'/chief','PUT',{userId:otherId})).status,200);
    const members=(await request(server,'/api/admin/users',{cookie:owner})).value.users;
    assert.equal(members.find(u=>u.id===futureId).clubOffice,'项管');
    assert.equal(members.find(u=>u.id===leadId).clubOffice,'副社长');
    assert.equal(members.find(u=>u.id===leadId).teamLeadership,'机械组组长');
    assert.equal(members.find(u=>u.id===otherId).procurementChief,1);
    assert.equal((await meta(lead)).user.superAdmin,undefined);
    const own=(await pc(lead,'/requests','POST',{teamId:team,title:'组长的采购',items:[{category:'线材',name:'电线',quantity:2,unit:'根'}]})).value.request;
    const ownPath='/requests/'+own.id+'/actions';
    assert.deepEqual(own.leads,[members.find(u=>u.id===leadId).name]);
    assert.deepEqual(own.reviewerIds,[leadId]);
    assert.equal((await pc(lead,ownPath,'POST',{action:'submit'})).status,200);
    assert.ok((await pc(lead,'/inbox')).value.requests.some(r=>r.id===own.id));
    const approval = (await pc(lead,ownPath,'POST',{action:'approve'})).value.request;
    assert.equal(approval.events.at(-1).adminOverride,false);
    assert.equal(approval.events.at(-1).actorName,members.find(u=>u.id===leadId).name);
    assert.ok((await pc(outsider,'/inbox')).value.requests.some(r=>r.id===own.id));
    const draft=(await pc(member,'/requests','POST',{teamId:team,title:'本组物料',items:[{category:'线材',name:'线',quantity:1,unit:'件'}]})).value.request;
    assert.deepEqual(draft.leads,[members.find(u=>u.id===leadId).name]);
    assert.equal(draft.adminReview,false);
    const path='/requests/'+draft.id, act=(actor,action)=>pc(actor,path+'/actions','POST',{action});
    assert.equal((await pc(outsider,path)).status,404);
    assert.equal((await pc(lead,path,'PATCH',{title:'已核对'})).value.request.title,'已核对');
    assert.equal((await pc(lead,path,'PATCH',{teamId:other})).status,403);
    assert.equal((await assign(lead,memberId,other,'lead')).status,403);
    assert.equal((await act(lead,'submit')).status,200);
    assert.equal((await act(head,'approve')).value.request.events.at(-1).adminOverride,true);
    assert.equal((await act(lead,'chiefApprove')).status,403);
    assert.equal((await act(head,'chiefApprove')).status,200);
    assert.equal((await act(lead,'receive')).status,200);
    assert.equal((await elect(owner,futureId,'DELETE')).status,200);
    assert.equal((await request(server,'/api/admin/users',{cookie:head})).status,403);
    assert.equal((await elect(head,futureId)).status,403);
    assert.equal((await meta(await login('pc-setup'))).user.superAdmin,true);
  } finally {await server.stop();await rm(directory,{recursive:true,force:true});}
});

test('CLI 归属随完整名单更新，未归组可存草稿，组长与总负责人由管理员独立指定',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-cli-routing-'));
  await mkdir(join(directory,'files'));
  const options={...configured, AUTH_PROVIDER:'feishu',FEISHU_PERSONAL_WORKSPACES:'true',
    FEISHU_PROCUREMENT_GROUP_SOURCE:'cli',FEISHU_ADMIN_OPEN_IDS:'ou_pc-admin',WORKSPACE_FILES_DIR:join(directory,'files')};
  const server=await launch(directory,options,true);
  const path='/api/procurement';
  const call=(cookie,suffix,method='GET',body)=>request(server,path+suffix,{cookie,method,body});
  try {
    const [admin,applicant,lead,chief]=await Promise.all(['pc-admin','pc-a','pc-lead','pc-chief'].map(async code=>(await loginOAuth(server,code)).cookie));
    const meta=async cookie=>(await call(cookie,'/meta')).value;
    const user=(await meta(applicant)).user;
    const draft=await call(applicant,'/requests','POST',{title:'采购线缆',items:[{category:'线材',name:'线缆',quantity:5,unit:'米'}]});
    assert.equal(draft.status,201);
    const key='/requests/'+draft.value.request.id;
    const action=(cookie,action,extra={})=>call(cookie,key+'/actions','POST',{action,...extra});
    assert.equal((await action(applicant,'submit')).status,409);
    const db=new DatabaseSync(join(directory,'data','gitpolar.sqlite'));
    const subject=db.prepare('SELECT open_id,tenant_key FROM personal_workspaces WHERE user_id=?').get(user.id);
    db.close();
    const snapshot=departments=>({tenant_key:subject.tenant_key,complete:true,members:[
      {open_id:subject.open_id,union_id:'pc-a',name:'申请人',departments},
      {open_id:'membership-spare',union_id:'membership-spare',name:'其他组员',departments:['硬件组']}]});
    const sync=rows=>execFileSync(process.execPath,['scripts/provision-feishu-workbenches.mjs','-'],{cwd:root,
      env:{...process.env,...options,DATA_DIR:join(directory,'data')},input:JSON.stringify(rows),windowsHide:true});
    sync(snapshot(['电控组']));
    const info=await meta(applicant), team=info.teams.find(t=>t.name==='电控组').id,other=info.teams.find(t=>t.name==='硬件组').id;
    assert.deepEqual(info.membership.teamIds,[team]);
    assert.equal((await action(applicant,'submit',{teamId:other})).status,403);
    assert.equal((await call(admin,'/assignments','PUT',{teamId:team,userId:(await meta(lead)).user.id,role:'lead'})).status,200);
    assert.equal((await action(applicant,'submit')).status,200);
    assert.equal((await action(lead,'approve')).status,409);
    assert.equal((await call(admin,'/chief','PUT',{userId:(await meta(chief)).user.id})).status,200);
    assert.equal((await action(lead,'approve')).status,200);
    assert.deepEqual((await call(chief,'/inbox')).value.requests.map(r=>r.id),[draft.value.request.id]);
    sync(snapshot(['硬件组']));
    assert.deepEqual((await meta(applicant)).membership.teamIds,[other]);
    const last=snapshot([]);last.members.shift();sync(last);
    assert.deepEqual((await meta(applicant)).membership.teamIds,[]);
  } finally {await server.stop();await rm(directory,{recursive:true,force:true});}
});

test('飞书车组、站内两级待办与跨组采购表', {timeout:60000}, async () => {
  const directory=await mkdtemp(join(tmpdir(),'gitpolar-purchase-roster-'));
  const opts={...configured,AUTH_PROVIDER:'feishu',FEISHU_ADMIN_OPEN_IDS:'ou_pc-admin',FEISHU_PROCUREMENT_ROSTER_BASE_TOKEN:'pc-base',FEISHU_PROCUREMENT_ROSTER_TABLE_ID:'pc-roster',TEST_PC_CHIEF:'pc-chief'};
  let server=await launch(directory,opts,true);
  const path='/api/procurement';
  const read=(endpoint,cookie)=>request(server,path+endpoint,{cookie});
  const post=(endpoint,cookie,body)=>request(server,path+endpoint,{cookie,body,method:'POST'});
  try {
    const cookies={};
    for(const code of ['pc-a','pc-b','pc-lead','pc-other','pc-chief','pc-admin']) cookies[code]=(await loginOAuth(server,code)).cookie;
    const [a,b,lead,leadB,chief,admin]=Object.values(cookies);
    const meta=async cookie=>(await read('/meta',cookie)).value;
    const teamA=(await meta(a)).membership.teamIds[0],teamB=(await meta(b)).membership.teamIds[0];
    assert.ok(teamA && teamB && teamA!==teamB);
    const appoint = async cookie => request(server,path+'/chief',{method:'PUT',cookie:admin,body:{userId:(await meta(cookie)).user.id}});
    assert.equal((await meta(chief)).procurementChief,false);
    assert.equal((await appoint(chief)).status,200);
    const assign=async(cookie,teamId,role)=>{
      const userId=(await meta(cookie)).user.id;
      const response=await request(server,path+'/assignments',{method:'PUT',cookie:admin,body:{userId,teamId,role}});
      assert.equal(response.status,200);
    };
    const make=(cookie,teamId,title)=>post('/requests',cookie,{teamId,title,items:[{kind:'standard',name:'螺钉',quantity:3,unit:'个',url:'https://example.com/item',unitPriceCents:123}]});
    const act=(cookie,id,action)=>post('/requests/'+id+'/actions',cookie,{action,orderReference:'TEST-1'});
    const inbox=async cookie=>(await read('/inbox',cookie)).value.requests.map(r=>r.id);
    assert.equal((await make(a,teamB,'错组')).status,403);
    const first=(await make(a,teamA,'甲批次')).value.request.id,second=(await make(b,teamB,'乙批次')).value.request.id;
    assert.equal((await act(a,first,'submit')).status,409);
    await assign(lead,teamA,'lead');await assign(leadB,teamB,'lead');
    await make(a,teamA,'私人草稿');
    assert.equal((await act(a,first,'submit')).status,200);
    assert.equal((await act(b,second,'submit')).status,200);
    assert.deepEqual(await inbox(lead),[first]);assert.deepEqual(await inbox(leadB),[second]);assert.deepEqual(await inbox(chief),[]);
    assert.equal((await read('/requests/'+first,leadB)).status,404);
    assert.equal((await read('/reports',a)).status,403);
    assert.equal((await act(a,first,'approve')).status,403);
    assert.equal((await act(admin,first,'approve')).status,403);
    assert.equal((await act(lead,first,'approve')).status,200);
    assert.equal((await act(lead,first,'approve')).status,409);
    assert.deepEqual(await inbox(chief),[first]);assert.deepEqual(await inbox(lead),[]);
    const reports=(await read('/reports',chief)).value.requests;
    assert.deepEqual(new Set(reports.map(row=>row.id)),new Set([first,second]));
    assert.ok(reports.every(row=>row.totalCents===369));
    for(const format of ['xlsx','docx']){
      const endpoint=path+'/reports/export?teamId='+teamA+'&format='+format;
      const file=await fetch(server.origin+endpoint,{headers:{Cookie:chief}});
      assert.equal(file.status,200);assert.ok(file.headers.get('Content-Disposition').includes(format));
      const parts=unzipSync(new Uint8Array(await file.arrayBuffer()));
      const xml=Object.entries(parts).filter(([name])=>name.endsWith('.xml')).map(([,v])=>strFromU8(v)).join('');
      assert.match(xml,/甲批次/);assert.match(xml,/螺钉/);assert.match(xml,/3\.69/);assert.doesNotMatch(xml,/乙批次|私人草稿/);
      assert.equal((await fetch(server.origin+endpoint,{headers:{Cookie:lead}})).status,200);
      assert.deepEqual((await read('/reports?teamId='+teamB,lead)).value.requests,[]);
    }
    assert.equal((await act(chief,first,'order')).status,200);assert.deepEqual(await inbox(chief),[]);
    await assign(lead,teamA,'member');assert.equal((await read('/requests/'+first,lead)).status,404);
    await server.stop();server=await launch(directory,{...opts,TEST_PC_CHIEF:'pc-a'},true);
    assert.equal((await meta(chief)).procurementChief,true);assert.equal((await meta(a)).procurementChief,false);
    assert.equal((await appoint(a)).status,200);
    await server.stop();server=await launch(directory,{...opts,TEST_PC_DUPLICATE:'yes'},true);
    assert.equal((await meta(chief)).procurementChief,false);assert.equal((await read('/reports',chief)).status,403);
  } finally { await server.stop(); await rm(directory,{recursive:true,force:true,maxRetries:3}); }
});

test('Feishu remembers a browser across restarts, renews legacy sessions, and honors logout', {timeout:30000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-remember-browser-'));
  const options = {...configured, AUTH_PROVIDER:'feishu'};
  const year = 365 * 24 * 60 * 60;
  let server = await launch(directory, options, true);
  const database = new DatabaseSync(join(directory, 'data', 'gitpolar.sqlite'));
  try {
    const signed = await loginOAuth(server, 'member');
    const initial = signed.setCookies.find(value => value.startsWith('gitpolar_session='));
    assert.ok(initial);
    assert.match(initial, /; HttpOnly/);
    assert.match(initial, /; SameSite=Lax/);
    assert.match(initial, new RegExp(`; Max-Age=${year}(?:;|$)`));
    const remembered = initial.split(';')[0];
    const who = cookie => request(server, '/api/session', {cookie});
    const id = (await who(remembered)).value.user.id;
    const secondBrowser = (await loginOAuth(server, 'member')).cookie;
    const digest = createHash('sha256').update(remembered.slice(remembered.indexOf('=') + 1)).digest('hex');
    const age = expires => database.prepare('UPDATE sessions SET expires=? WHERE hash=?').run(expires, digest);
    const expiry = () => database.prepare('SELECT expires FROM sessions WHERE hash=?').get(digest)?.expires;

    // An existing browser still holds a valid cookie issued under the old 12-hour policy.
    age(Date.now() + 12 * 60 * 60 * 1000);
    await server.stop();
    server = await launch(directory, options, true);
    const visits = await Promise.all([who(remembered), who(remembered)]);
    const renewed = expiry();
    assert.ok(renewed > Date.now() + (year - 60) * 1000);
    for (const visit of visits) {
      assert.equal(visit.value.user.id, id);
      assert.equal(visit.cookie, remembered);
      const maxAge = Number(/Max-Age=(\d+)/.exec(visit.setCookies[0])[1]);
      assert.ok(maxAge >= year - 5 && maxAge <= year);
    }
    assert.equal((await who(remembered)).cookie, remembered);
    assert.equal(expiry(), renewed);
    assert.equal((await who(undefined)).setCookies.length, 0);

    const logout = await request(server, '/api/logout', {method:'POST', cookie:remembered});
    assert.equal(logout.status, 204);
    assert.match(logout.setCookies[0], /Max-Age=0(?:;|$)/);
    assert.equal(expiry(), undefined);
    assert.equal((await who(remembered)).value.user, null);
    assert.equal((await who(secondBrowser)).value.user.id, id);

    database.prepare('UPDATE sessions SET expires=?').run(Date.now() - 1000);
    const expired = await who(secondBrowser);
    assert.equal(expired.value.user, null);
    assert.equal(expired.setCookies.length, 0);
  } finally {
    database.close();
    await server.stop();
    await rm(directory, {recursive:true, force:true});
  }
});

test('direct-port aliases bounce Feishu OAuth to registered portless callback origins', {timeout:30000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-feishu-alias-'));
  const domain = 'http://gitpolar.10-24-4-208.sslip.io', ip = 'http://10.24.4.208';
  let server = await launch(dir, {
    ...configured,
    AUTH_PROVIDER: 'feishu',
    FEISHU_LOGIN_APP_ID: 'website-id',
    FEISHU_LOGIN_APP_SECRET: 'website-secret',
    APP_ORIGIN: domain,
    APP_ORIGIN_ALIASES: `${ip},${ip}:4317,${domain}:4317`,
    TEST_EXPECT_REDIRECT_URI: 'http://10.24.4.208/auth/feishu/callback',
  }, true);
  let port = Number(new URL(server.origin).port);
  const atHost = (host, path, {cookie} = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({hostname: '127.0.0.1', port, path, method: 'GET', headers: {host, ...(cookie ? {Cookie: cookie} : {})}}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let value; try { value = JSON.parse(text); } catch { value = text; }
        resolve({status: res.statusCode, value, location: res.headers.location, cookie: res.headers['set-cookie']?.[0]?.split(';')[0]});
      });
    });
    req.on('error', reject);
    req.end();
  });
  try {
    // Loopback probe (configure-feishu-login.py) still gets accounts.feishu.cn on the first hop.
    const loopbackSession = await atHost('127.0.0.1:' + port, '/api/session');
    const loopbackBegin = await atHost('127.0.0.1:' + port, '/auth/feishu');
    assert.equal(loopbackBegin.status, 302);
    const loopbackAuth = new URL(loopbackBegin.location);
    assert.equal(loopbackAuth.origin, 'https://accounts.feishu.cn');
    assert.equal(loopbackAuth.searchParams.get('redirect_uri'), loopbackSession.value.feishuCallbackUrl);

    const directSession = await atHost('10.24.4.208:4317', '/api/session');
    assert.equal(directSession.value.origin, 'http://10.24.4.208:4317');
    assert.equal(directSession.value.feishuLoginUrl, 'http://10.24.4.208/auth/feishu');
    assert.equal(directSession.value.feishuCallbackUrl, 'http://10.24.4.208/auth/feishu/callback');

    const bounced = await atHost('10.24.4.208:4317', '/auth/feishu?returnTo=%2F%23%2Fworkbench');
    assert.equal(bounced.status, 302);
    assert.equal(bounced.location, 'http://10.24.4.208/auth/feishu?returnTo=%2F%23%2Fworkbench');
    assert.equal(bounced.cookie, undefined);

    const domainBounced = await atHost('gitpolar.10-24-4-208.sslip.io:4317', '/auth/feishu?returnTo=%2Fprocurement%2F');
    assert.equal(domainBounced.status, 302);
    assert.equal(domainBounced.location, 'http://gitpolar.10-24-4-208.sslip.io/auth/feishu?returnTo=%2Fprocurement%2F');

    const begin = await atHost('10.24.4.208', '/auth/feishu?returnTo=%2F%23%2Fworkbench');
    assert.equal(begin.status, 302);
    const authorize = new URL(begin.location);
    assert.equal(authorize.origin, 'https://accounts.feishu.cn');
    assert.equal(authorize.searchParams.get('redirect_uri'), 'http://10.24.4.208/auth/feishu/callback');
    const state = authorize.searchParams.get('state');
    // Callback arriving on the wrong port cannot consume the state cookie.
    const wrongPortCallback = await atHost('10.24.4.208:4317', '/auth/feishu/callback?' + new URLSearchParams({code: 'member', state}), {cookie: begin.cookie});
    assert.equal(wrongPortCallback.location, '/login/?auth=failed&returnTo=%2F%23%2Fworkbench');

    const finished = await atHost('10.24.4.208', '/auth/feishu/callback?' + new URLSearchParams({code: 'member', state}), {cookie: begin.cookie});
    assert.equal(finished.status, 302);
    assert.equal(finished.location, '/#/workbench');
    const authedOnDirectPort = await atHost('10.24.4.208:4317', '/api/session', {cookie: finished.cookie});
    assert.equal(authedOnDirectPort.value.user?.role, 'writer');

    // Explicit FEISHU_LOGIN_ORIGINS pins callbacks and blocks cross-host link=1 ambiguity.
    await server.stop();
    server = await launch(dir, {
      ...configured,
      AUTH_PROVIDER: 'feishu',
      FEISHU_LOGIN_APP_ID: 'website-id',
      FEISHU_LOGIN_APP_SECRET: 'website-secret',
      APP_ORIGIN: domain,
      APP_ORIGIN_ALIASES: `${ip},http://alias-only.gitpolar.test`,
      FEISHU_LOGIN_ORIGINS: ip,
    }, true);
    port = Number(new URL(server.origin).port);
    const pinnedLoopback = await atHost('127.0.0.1:' + port, '/auth/feishu');
    assert.equal(new URL(pinnedLoopback.location).origin, 'https://accounts.feishu.cn');
    assert.equal(new URL(pinnedLoopback.location).searchParams.get('redirect_uri'), 'http://10.24.4.208/auth/feishu/callback');
    const crossHostLink = await atHost('alias-only.gitpolar.test', '/auth/feishu?link=1', {cookie: finished.cookie});
    assert.equal(crossHostLink.status, 409);
  } finally {
    await server.stop();
    await rm(dir, {recursive: true, force: true});
  }
});

test('LAN dual-scheme callback succeeds, transient user_info 5xx retries, and token errors record safe diagnostics', {timeout:30000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-feishu-diag-'));
  const httpOrigin = 'http://gitpolar.10-24-4-208.sslip.io';
  const httpsOrigin = 'https://gitpolar.10-24-4-208.sslip.io';
  const preload = join(dir, 'mock-feishu-diag.mjs');
  await writeFile(preload, `
    let userInfoCalls = 0;
    globalThis.fetch = async (url, options = {}) => {
      const address = new URL(url);
      const body = options.body ? JSON.parse(options.body) : {};
      const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
      if (address.href === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
        if (body.code === 'bad-token-code') {
          return json({ code: 20071, error: 'invalid_request', error_description: 'redirect_uri mismatch' }, 400);
        }
        return json({ access_token: 'tok_' + body.code, expires_in: 7200 });
      }
      if (address.pathname === '/open-apis/authen/v1/user_info') {
        userInfoCalls += 1;
        if (options.headers?.Authorization === 'Bearer tok_flaky-admin' && userInfoCalls === 1) {
          return json({ code: 500, msg: 'temporary upstream error' }, 502);
        }
        return json({ code: 0, data: { open_id: 'ou_diag_admin', tenant_key: 'team-tenant', name: '诊断管理员' } });
      }
      throw new Error('Unexpected fetch: ' + address.href);
    };
  `);
  const server = await launch(dir, {
    ...configured,
    AUTH_PROVIDER: 'feishu',
    FEISHU_LOGIN_APP_ID: 'website-id',
    FEISHU_LOGIN_APP_SECRET: 'website-secret-do-not-leak',
    FEISHU_ADMIN_OPEN_IDS: 'ou_diag_admin',
    APP_ORIGIN: httpOrigin,
    APP_ORIGIN_ALIASES: httpsOrigin,
    FEISHU_LOGIN_ORIGINS: httpOrigin,
  }, preload);
  const port = Number(new URL(server.origin).port);
  const atHost = (host, path, { cookie, proto } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: {
        host,
        ...(proto ? { 'x-forwarded-proto': proto } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let value; try { value = JSON.parse(text); } catch { value = text; }
        resolve({ status: res.statusCode, value, location: res.headers.location, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] });
      });
    });
    req.on('error', reject);
    req.end();
  });
  try {
    // 1. Token exchange error redirects with returnTo and records safe diagnostics (no secret leaked).
    const start1 = await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu?returnTo=%2Fprocurement%2F', { proto: 'http' });
    const state1 = new URL(start1.location).searchParams.get('state');
    const failed = await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu/callback?' + new URLSearchParams({ code: 'bad-token-code', state: state1 }), { cookie: start1.cookie, proto: 'http' });
    assert.equal(failed.status, 302);
    assert.equal(failed.location, '/login/?auth=failed&returnTo=%2Fprocurement%2F');

    // 2. Same-hostname HTTPS-upgraded callback succeeds on HTTP-shared LAN hostname, and user_info 502 retries once.
    const start2 = await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu?returnTo=%2Fprocurement%2F', { proto: 'http' });
    const state2 = new URL(start2.location).searchParams.get('state');
    const ok = await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu/callback?' + new URLSearchParams({ code: 'flaky-admin', state: state2 }), { cookie: start2.cookie, proto: 'https' });
    assert.equal(ok.status, 302);
    assert.equal(ok.location, '/procurement/');
    assert.ok(ok.cookie?.startsWith('gitpolar_session='));

    // Successful login clears previous failure diagnostic in admin overview.
    const overviewOk = await atHost('gitpolar.10-24-4-208.sslip.io', '/api/admin/overview', { cookie: ok.cookie, proto: 'http' });
    assert.equal(overviewOk.status, 200);
    const oauthOk = overviewOk.value.diagnostics.find(d => d.id === 'oauth');
    assert.equal(oauthOk.status, 'ok');

    // Trigger failure again while logged in as admin to inspect diagnostic payload directly.
    const start3 = await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu?returnTo=%2Fprocurement%2F', { proto: 'http' });
    const state3 = new URL(start3.location).searchParams.get('state');
    await atHost('gitpolar.10-24-4-208.sslip.io', '/auth/feishu/callback?' + new URLSearchParams({ code: 'bad-token-code', state: state3 }), { cookie: start3.cookie, proto: 'http' });
    const overviewFail = await atHost('gitpolar.10-24-4-208.sslip.io', '/api/admin/overview', { cookie: ok.cookie, proto: 'http' });
    const oauthFail = overviewFail.value.diagnostics.find(d => d.id === 'oauth');
    assert.equal(oauthFail.status, 'warning');
    assert.match(oauthFail.detail, /token-exchange/);
    assert.match(oauthFail.detail, /20071/);
    assert.doesNotMatch(oauthFail.detail, /website-secret-do-not-leak/);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
