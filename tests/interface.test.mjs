import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root=new URL('../',import.meta.url);
async function checkAssetRevalidation(origin, owner) {
  const url = origin + '/cad-engine.js';
  const get = (method, headers) => fetch(url, {method, headers});
  const plain = await get('GET', {'Accept-Encoding': 'identity'});
  assert.equal(plain.status, 200);
  const source = await readFile(new URL('public/cad-engine.js', root));
  assert.deepEqual(Buffer.from(await plain.arrayBuffer()), source);
  const tag = plain.headers.get('etag');
  assert.ok(tag);
  assert.equal(plain.headers.get('vary'), 'Accept-Encoding');
  assert.equal(plain.headers.get('cache-control'), 'public, no-cache');
  const zipped = await get('GET', {'Accept-Encoding': 'gzip'});
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(zipped.headers.get('etag'), tag);
  assert.ok(Number(zipped.headers.get('content-length')) < source.length);
  assert.deepEqual(Buffer.from(await zipped.arrayBuffer()), source);
  const head = await get('HEAD', {'Accept-Encoding': 'gzip'});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), zipped.headers.get('content-length'));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const unchanged = await get('GET', {'If-None-Match': '"other", ' + tag, 'Accept-Encoding': 'gzip'});
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), tag);
  assert.equal(unchanged.headers.get('vary'), 'Accept-Encoding');
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0);
  const uncompressed = await get('HEAD', {'Accept-Encoding': '*;q=1, gzip;q=0'});
  assert.equal(uncompressed.headers.get('content-encoding'), null);
  assert.equal(Number(uncompressed.headers.get('content-length')), source.length);
  for (const [cookie, status] of [[owner, 200], ['', 401]]) {
    const response = await fetch(origin + '/api/me/appearance', {headers: {cookie, 'If-None-Match': '*'}});
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('etag'), null);
    await response.arrayBuffer();
  }
}

test('GitHub preset settings, profile edits, real contributions and follows persist per account', {timeout:45000}, async t=>{
 const dir=await mkdtemp(join(tmpdir(),'gitpolar-interface-'));
 const child=fork(new URL('./procurement-fixture.mjs',import.meta.url),[],{env:{...process.env,DATA_DIR:dir,APP_ORIGIN_ALIASES:'',FEISHU_APP_ID:'',FEISHU_APP_SECRET:'',GITHUB_CLIENT_ID:'',GITHUB_CLIENT_SECRET:''},windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
 let errors='';child.stderr.on('data',b=>errors+=b);child.stdout.resume();
 const origin=await Promise.race([once(child,'message').then(([v])=>v),once(child,'exit').then(()=>{throw Error(errors);})]);
 async function call(path,cookie='',method='GET',body,status=200,extra={}) {
  const response=await fetch(origin+path,{method,headers:{origin,cookie,...(body?{'Content-Type':'application/json'}:{}),...extra},body:body?JSON.stringify(body):undefined});
  const json=await response.json();assert.equal(response.status,status,path+' '+JSON.stringify(json));
  if(response.headers.has('set-cookie'))return response.headers.get('set-cookie').split(';')[0];
  return json;
 }
 try {
  await call('/api/me/appearance','','GET',null,401);
  const owner=await call('/api/setup','','POST',{username:'owner',password:'interface-test-password'},201);
  await checkAssetRevalidation(origin, owner);
  await call('/api/users',owner,'POST',{username:'member',password:'interface-test-password',role:'reader'},201);
  const member=await call('/api/login','','POST',{username:'member',password:'interface-test-password'});
  assert.deepEqual(await call('/api/me/appearance',member),{preset:'github',colorMode:'light'});
  await call('/api/me/appearance',member,'PUT',{preset:'workspace',colorMode:'dark'});
  assert.deepEqual(await call('/api/me/appearance',member),{preset:'workspace',colorMode:'dark'});
  assert.deepEqual(await call('/api/me/appearance',owner),{preset:'github',colorMode:'light'});
  await call('/api/me/appearance',member,'PUT',{preset:'bad',colorMode:'dark'},400);
  await call('/api/me/appearance',member,'PUT',{preset:'github',colorMode:'light'},403,{origin:'https://bad.invalid'});
  await call('/api/me/profile',member,'PATCH',{name:'机械组',bio:'CAD, code & photos',location:'实验室',website:'https://example.com/'});
  const profile=await call('/api/profiles/member',owner);assert.equal(profile.name,'机械组');assert.equal(profile.own,false);
  assert.equal((await call('/api/profiles/member',member)).own,true);
  await call('/api/me/profile',member,'PATCH',{website:'javascript:alert(1)'},400);
  await call('/api/profiles/owner?year=bad',member,'GET',null,400);
  await call('/api/profiles/unknown',member,'GET',null,404);
  await call('/api/profiles/owner/follow',member,'PUT');await call('/api/profiles/owner/follow',member,'PUT');
  assert.equal((await call('/api/profiles/owner',owner)).followers,1);
  assert.equal((await call('/api/profiles/owner',member)).isFollowing,true);
  assert.equal((await call('/api/profiles/member',member)).following,1);
  assert.equal((await call('/api/profiles/owner/followers',owner)).users[0].username,'member');
  await call('/api/profiles/member/follow',member,'PUT',null,400);
  const repo=await call('/api/repos',owner,'POST',{name:'robot-cad',description:'机器人设计版本'},201);
  await call('/api/repos/robot-cad/preferences',owner,'POST',{kind:'star',enabled:true});
  await call('/api/me/profile',owner,'PATCH',{pins:['robot-cad']});
  const active=await call('/api/profiles/owner',owner);assert.deepEqual(active.pins,['robot-cad']);assert.deepEqual(active.starred,['robot-cad']);assert.ok(active.total>=1);assert.ok(Object.values(active.days).reduce((a,b)=>a+b,0)>=1);
  await call('/api/me/profile',owner,'PATCH',{pins:['does-not-exist']},400);
  await call('/api/profiles/owner/follow',member,'DELETE');assert.equal((await call('/api/profiles/owner',owner)).followers,0);
  for(const page of ['/','/issues/','/tasks/','/exams/','/homework/','/dev-issues/','/collab-docs/','/notifications/','/albums/','/procurement/','/warehouse/','/firmware/','/serial/','/links/','/admin/','/login/']) {
   const response=await fetch(origin+page);const html=await response.text();assert.ok(html.includes('/ui/appearance.js'),page);assert.ok(html.includes('/ui/github.css'),page);assert.ok(html.includes('/ui/motion.css'),page);
   if(page!=='/login/')assert.ok(html.includes('blocking="render"')&&html.includes('/ui/shell.js'),page);
  }
  const manifest=await fetch(origin+'/ui/workspace-manifest.json').then(r=>r.json());assert.equal(manifest.id,'workspace');
  for(const file of ['github-app.js','github.css','icons.js','shell.js','motion.js','motion.css'])assert.equal((await fetch(origin+'/ui/'+file)).status,200,file);
  const shellSource=await fetch(origin+'/ui/shell.js').then(r=>r.text());
  assert.ok(shellSource.includes('href="/notifications/" title="通知" aria-label="通知"'));
  assert.ok(shellSource.includes('notification-dot'));
  assert.ok(!shellSource.includes('href="/#/repos" title="仓库" aria-label="仓库"'));
  const motionCss=await fetch(origin+'/ui/motion.css').then(r=>r.text());
  assert.match(motionCss,/@view-transition\s*\{\s*navigation:\s*auto;\s*\}/);
  assert.ok(motionCss.includes('view-transition-name: gp-header'));
  assert.ok(motionCss.includes('view-transition-name: gp-tab-indicator'));
  assert.ok(motionCss.includes(':not(.exam-focus-mode)'));
  const motionJs=await fetch(origin+'/ui/motion.js').then(r=>r.text());
  assert.ok(motionJs.includes("addEventListener('pageswap'"));
  assert.ok(motionJs.includes("addEventListener('pagereveal'"));
 } finally {if(child.exitCode===null){const done=once(child,'exit');child.send('stop');await done;}await rm(dir,{recursive:true,force:true});}
});

test('cross-page navigation direction and session cache isolation follow workspaceLinks order', async () => {
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const makeStore = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); },
    };
  };
  Object.defineProperty(globalThis, 'location', { value: new URL('http://127.0.0.1:8080/issues/'), configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: makeStore(), configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: makeStore(), configurable: true, writable: true });
  try {
    const nav = await import('../ui/navigation.js');
    assert.equal(nav.workspaceHrefForUrl('http://127.0.0.1:8080/#/repos'), '/#/repos');
    assert.equal(nav.workspaceHrefForUrl('http://127.0.0.1:8080/#/repos/demo'), '/#/repos');
    assert.equal(nav.workspaceHrefForUrl('http://127.0.0.1:8080/#/files'), '/#/files');
    assert.equal(nav.workspaceHrefForUrl('http://127.0.0.1:8080/notifications/#dm'), '/notifications/');
    assert.equal(nav.workspaceHrefForUrl('http://127.0.0.1:8080/#/'), null);
    assert.equal(nav.isExcludedTransitionUrl('http://127.0.0.1:8080/login/'), true);
    assert.equal(nav.isExcludedTransitionUrl('http://127.0.0.1:8080/issues/'), false);
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/#/repos', 'http://127.0.0.1:8080/issues/'), 'forward');
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/issues/', 'http://127.0.0.1:8080/tasks/'), 'forward');
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/tasks/', 'http://127.0.0.1:8080/notifications/'), 'forward');
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/notifications/', 'http://127.0.0.1:8080/#/files'), 'forward');
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/#/files', 'http://127.0.0.1:8080/issues/'), 'back');
    assert.equal(nav.workspaceDirection('http://127.0.0.1:8080/#/', 'http://127.0.0.1:8080/issues/'), 'fade');

    nav.writeCachedSession({
      namespace: 'polar-lab',
      user: { id: 1, username: 'admin', name: 'Admin', role: 'admin', personalOnly: false },
      avatars: { admin: 'v2' },
      capabilities: { adminConsole: true, procurement: true, personalWorkbench: false },
    });
    const cachedAdmin = nav.readCachedSession();
    assert.equal(cachedAdmin?.user?.username, 'admin');
    assert.equal(cachedAdmin?.avatars?.admin, 'v2');
    assert.ok(cachedAdmin?.visibleLinks?.includes('/admin/'));

    // Switching account in another tab invalidates stale cache.
    globalThis.localStorage.setItem('gitpolar:session-uid:v1', '2');
    assert.equal(nav.readCachedSession(), null);

    nav.writeCachedSession({
      namespace: 'polar-lab',
      user: { id: 2, username: 'reader', name: 'Reader', role: 'reader', personalOnly: true },
      avatars: {},
      capabilities: { adminConsole: false, procurement: false, personalWorkbench: true },
    });
    const cachedReader = nav.readCachedSession();
    assert.equal(cachedReader?.user?.username, 'reader');
    assert.ok(!cachedReader?.visibleLinks?.includes('/admin/'));
    assert.ok(!cachedReader?.visibleLinks?.includes('/#/repos'));
    assert.ok(cachedReader?.visibleLinks?.includes('/issues/'));

    nav.clearCachedSession();
    assert.equal(nav.readCachedSession(), null);

    // Dialog backdrop guard prevents keyboard (0,0), inside-out drag, and <260ms double-click flash-close in Edge
    const listeners = new Map();
    const fakeDialog = {
      open: false,
      addEventListener(type, fn) { listeners.set(type, fn); },
      showModal() { this.open = true; },
      getBoundingClientRect() { return { left: 200, top: 100, right: 800, bottom: 600, width: 600, height: 500 }; },
    };
    nav.markDialogOpened(fakeDialog);
    assert.equal(fakeDialog.open, true);

    // 1. Keyboard/synthetic click (detail === 0, clientX=0, clientY=0) MUST NOT count as backdrop click
    assert.equal(nav.isDialogBackdropClick(fakeDialog, { target: fakeDialog, detail: 0, clientX: 0, clientY: 0 }), false);

    // 2. Drag starting INSIDE dialog and releasing outside rect MUST NOT count as backdrop click
    listeners.get('pointerdown')({ target: {}, clientX: 300, clientY: 200 });
    assert.equal(nav.isDialogBackdropClick(fakeDialog, { target: fakeDialog, detail: 1, clientX: 50, clientY: 50 }), false);

    // 3. Immediate (< 260ms) double-click pass-through outside rect MUST NOT close dialog
    listeners.get('pointerdown')({ target: fakeDialog, clientX: 50, clientY: 50 });
    assert.equal(nav.isDialogBackdropClick(fakeDialog, { target: fakeDialog, detail: 2, clientX: 50, clientY: 50 }), false);

    // 4. Genuine outside backdrop click after 270ms closes cleanly
    await new Promise((r) => setTimeout(r, 275));
    listeners.get('pointerdown')({ target: fakeDialog, clientX: 50, clientY: 50 });
    assert.equal(nav.isDialogBackdropClick(fakeDialog, { target: fakeDialog, detail: 1, clientX: 50, clientY: 50 }), true);
  } finally {
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation); else delete globalThis.location;
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession); else delete globalThis.sessionStorage;
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal); else delete globalThis.localStorage;
  }
});
