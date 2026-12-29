import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The login and request handlers are the production ones. Seed only the directory and login
// evidence for the synthetic account, in the database created by this test's loopback server.
export function seedVerifiedMember(directory, username) {
  const db = new DatabaseSync(join(directory,'gitpolar.sqlite'));
  try {
    const {id} = db.prepare('SELECT id FROM users WHERE username=?').get(username);
    const open = 'test-open-'+id, tenant = 'test-tenant', stamp = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE users SET feishu_read_only=0 WHERE id=?').run(id);
    db.prepare('INSERT INTO feishu_identities(open_id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run(open,tenant,id,stamp);
    db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?)').run(id,open,tenant,stamp);
    db.prepare('INSERT INTO feishu_directory_members(tenant_key,union_id,user_id,departments,pending) VALUES(?,?,?,?,0)').run(tenant,'test-union-'+id,id,'[]');
    db.exec('COMMIT');
  } finally { db.close(); }
}

export async function startMemberServer(extraEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(),'gitpolar-member-test-'));
  const env = {
    ...process.env,
    DATA_DIR:directory, WORKSPACE_NAME:'polar-lab', APP_ORIGIN_ALIASES:'', FEISHU_PERSONAL_WORKSPACES:'false',
    FEISHU_APP_ID:'',FEISHU_APP_SECRET:'', FEISHU_WAREHOUSE_AUTO_SYNC:'false', IMMICH_BASE_URL:'',
    GITHUB_CLIENT_ID:'', GITHUB_CLIENT_SECRET:'',
    LFS_MAX_BYTES:String(2*1024*1024),
    WEB_UPLOAD_MAX_FILE_BYTES:String(4*1024*1024),
    WEB_UPLOAD_MAX_TOTAL_BYTES:String(8*1024*1024),
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const child = fork(new URL('./procurement-fixture.mjs',import.meta.url), [], {silent:true,env});
  let logs = ''; child.stderr.on('data',c => logs=(logs+c).slice(-8192)); child.stdout.resume();
  const close = async () => {
    if (child.exitCode === null && child.connected) {
      const done=once(child,'exit'); child.send('stop'); await done;
    }
    await rm(directory,{recursive:true,force:true,maxRetries:5});
  };
  try {
    const origin = await Promise.race([once(child,'message').then(([url])=>url),once(child,'exit').then(()=>{throw Error(logs);})]);
    const cookies = {};
    const request = (who,path,method='GET',data,extra={}) => {
      const json = data !== undefined && !(data instanceof FormData) && !Buffer.isBuffer(data);
      return fetch(origin+path,{method,headers:{origin,...(cookies[who]?{cookie:cookies[who]}:{}),...(json?{'Content-Type':'application/json'}:{}),...extra},body:json?JSON.stringify(data):data});
    };
    const call = async (who,path,method,data,status=200,extra) => {
      const res = await request(who,path,method,data,extra), text=await res.text();
      assert.equal(res.status,status,`${method || 'GET'} ${path}: ${text.slice(0,300)}`);
      return text ? JSON.parse(text) : null;
    };
    const password='member-fixture-password';
    const owner=await request(null,'/api/setup','POST',{username:'owner',password});
    assert.equal(owner.status,201); cookies.owner=owner.headers.get('set-cookie').split(';')[0];
    for (const [username,role] of [['writer','writer'],['member','reader'],['reader','reader']]) {
      await call('owner','/api/users','POST',{username,password,role},201);
      if (username==='member') seedVerifiedMember(directory,username);
      const login=await request(null,'/api/login','POST',{username,password});
      assert.equal(login.status,200); cookies[username]=login.headers.get('set-cookie').split(';')[0];
    }
    assert.equal((await call('member','/api/session')).user.contributor,true);
    return {origin,directory,request,call,close};
  } catch (e) { await close(); throw e; }
}

if (import.meta.main) {
  const fixture = await startMemberServer();
  console.log(fixture.origin);
  process.stdin.resume(); await once(process.stdin,'end'); await fixture.close();
}
