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

    // 5. Settings is NOT in top workspaceLinks, and allowedLink permits /#/settings across roles
    assert.equal(nav.workspaceLinks.some(([href, , title]) => href.includes('settings') || title === '设置'), false);
    assert.equal(nav.allowedLink('/#/settings', { user: { role: 'writer', personalOnly: false } }), true);
    assert.equal(nav.allowedLink('/#/settings', { user: { role: 'reader', personalOnly: true } }), true);
    assert.equal(nav.allowedLink('/#/settings', { user: { role: 'reader', personalOnly: true, agency: true } }), true);
  } finally {
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation); else delete globalThis.location;
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession); else delete globalThis.sessionStorage;
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal); else delete globalThis.localStorage;
  }
});

test('standalone Settings sits below left-drawer bottom hr, strips profile items, and toggles Android Dock', async () => {
  const [indexHtml, shellJs, { createGithubApp }] = await Promise.all([
    readFile(new URL('index.html', root), 'utf8'),
    readFile(new URL('ui/shell.js', root), 'utf8'),
    import('../ui/github-app.js'),
  ]);

  // Left navigation drawer bottom <hr> placement on root index.html & subpage ui/shell.js
  assert.match(indexHtml, /<hr class="rail-divider">\s*<nav class="workspace-settings-nav"[^>]*><a href="#\/settings">/);
  assert.match(indexHtml, /<hr class="drawer-divider">\s*<nav class="drawer-settings-nav"[^>]*><a href="#\/settings">/);
  assert.match(shellJs, /<hr><nav>\$\{allowed\('\/#\/settings'\)\s*\?\s*go\('\/#\/settings','gear','设置'\)\s*:\s*''\}<\/nav><footer>/);
  assert.equal(shellJs.includes("'/#' + '/profile/auto-approval'") || shellJs.includes("'/#/profile/auto-approval'"), false);

  // Import ui/github-app.js as native ESM with injected DOM/Window environment and test rendering + Dock switch handler
  const docListeners = new Map();
  let dockEnabled = true;
  const toasts = [];
  let rerenders = 0;
  let openedNotif = 0;
  let openedBattery = 0;
  const mockLocation = { hash: '#/settings', origin: 'http://127.0.0.1:8080', replace(next) { this.hash = next; } };
  const mockDocument = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const mockWindow = {
    addEventListener() {},
    removeEventListener() {},
    GitpolarLabel: (x) => x,
    GitpolarAppearance: { current: { preset: 'github', colorMode: 'light' }, async save() {} },
    GitpolarCollab: { inbox: () => '<div>inbox</div>' },
    GitpolarAndroid: {
      getInfo: () => JSON.stringify({
        versionName: '1.0.6',
        versionCode: 7,
        dockEnabled,
        bgPushEnabled: true,
        notificationsEnabled: true,
        batteryUnrestricted: false,
        oemBrand: '小米 / 澎湃OS',
        pushConnected: true,
        pushStatus: 'SSE 已连接',
      }),
      setDockEnabled(next) { dockEnabled = Boolean(next); },
      setBgPushEnabled() {},
      openNotificationSettings() { openedNotif += 1; },
      openBatterySettings() { openedBattery += 1; },
    },
  };
  const gh = createGithubApp({
    window: mockWindow,
    document: mockDocument,
    location: mockLocation,
    navigator: {},
  });
  assert.ok(gh);

  try {
    const ctx = {
      onServer: false,
      session: { namespace: 'polar-lab', user: { id: 1, username: 'polar', name: 'Polar', personalOnly: false }, capabilities: { autoApproval: true } },
      repos: [],
      tickets: [],
      codePulls: [],
      pinned: [],
      icon: (name) => `<i data-i="${name}"></i>`,
      avatar: (u) => `<span>${u}</span>`,
      escape: (v) => String(v ?? ''),
      repoHref: (r) => `#/repos/${r}`,
      starButton: () => '',
      canContribute: () => true,
      notify: (msg) => toasts.push(msg),
      rerender: () => { rerenders++; },
    };

    // 1. Personal Profile (#/profile) no longer contains 自动审批, 外观设置, 开发者设置, or Android controls
    const profileHtml = gh.profilePage(ctx, 'polar', 'overview');
    assert.equal(profileHtml.includes('自动审批'), false);
    assert.equal(profileHtml.includes('app-toggle-push'), false);
    assert.equal(profileHtml.includes('href="#/profile/edit"'), true);

    // 2. Personal Profile edit (#/profile/edit) renders profile form without auto-approval callout
    const profileEditHtml = gh.profilePage(ctx, 'polar', 'edit');
    assert.equal(profileEditHtml.includes('id="gh-profile-form"'), true);
    assert.equal(profileEditHtml.includes('gh-aa-callout'), false);

    // 3. Standalone Settings (#/settings) consolidates 外观设置, 开发者设置, 自动审批, and 应用与 Dock 栏
    const settingsHtml = gh.settings(ctx, 'appearance');
    assert.equal(settingsHtml.includes('外观设置'), true);
    assert.equal(settingsHtml.includes('开发者设置'), true);
    assert.equal(settingsHtml.includes('自动审批'), true);
    assert.equal(settingsHtml.includes('应用与 Dock 栏'), true);
    assert.equal(settingsHtml.includes('data-gh-action="app-toggle-dock"'), true);
    assert.equal(settingsHtml.includes('aria-checked="true"'), true);

    // 4. Clicking app-toggle-dock toggles native window.GitpolarAndroid.setDockEnabled(false) and updates state
    const appPanelBefore = gh.settings(ctx, 'app');
    assert.match(appPanelBefore, /aria-checked="true"[^>]*data-gh-action="app-toggle-dock"/);
    const fakeSwitchBtn = {
      dataset: { ghAction: 'app-toggle-dock' },
      disabled: false,
      getAttribute(k) { return k === 'aria-checked' ? (dockEnabled ? 'true' : 'false') : null; },
      closest(sel) { return sel === '[data-gh-action]' ? this : null; },
    };
    for (const handler of docListeners.get('click') || []) {
      await handler({ target: fakeSwitchBtn });
    }
    assert.equal(dockEnabled, false);
    assert.ok(rerenders >= 1);
    assert.ok(toasts.some((m) => m.includes('已隐藏底部 Dock 栏')));
    const appPanelAfter = gh.settings(ctx, 'app');
    assert.match(appPanelAfter, /aria-checked="false"[^>]*data-gh-action="app-toggle-dock"/);

    // 5. Notification Settings (#/settings/notifications) renders 3 switches + 1 background lock tip and dispatches jumps & cloud toggle
    let savedFeishuPref = null;
    const serverCtx = {
      ...ctx,
      onServer: true,
      async api(path, opts) {
        if (path === 'notifications/settings' && (!opts || !opts.method || opts.method === 'GET')) {
          return { ok: true, feishuNotifyEnabled: savedFeishuPref ?? true, feishuBound: true, feishuBotConfigured: true };
        }
        if (path === 'notifications/settings' && opts?.method === 'PUT') {
          savedFeishuPref = Boolean(opts.body.feishuNotifyEnabled);
          return { ok: true, feishuNotifyEnabled: savedFeishuPref, feishuBound: true, feishuBotConfigured: true };
        }
        return {};
      },
    };
    gh.settings(serverCtx, 'notifications');
    await new Promise((r) => setTimeout(r, 15));
    const notifHtml = gh.settings(serverCtx, 'notifications');
    assert.equal(notifHtml.includes('通知开关'), true);
    assert.equal(notifHtml.includes('data-gh-action="notif-jump-permission"'), true);
    assert.equal(notifHtml.includes('后台电源耗电管理（允许一切后台行为）'), true);
    assert.equal(notifHtml.includes('data-gh-action="notif-jump-battery"'), true);
    assert.equal(notifHtml.includes('接收飞书通知'), true);
    assert.equal(notifHtml.includes('data-gh-action="notif-toggle-feishu"'), true);
    assert.equal(notifHtml.includes('后台锁定提示'), true);
    assert.equal(notifHtml.includes('is-current-oem'), true);
    assert.equal(/\sstyle\s*=/i.test(notifHtml), false, 'notification settings must stay strict-CSP clean with zero inline style=');

    const clickAction = async (ghAction, ariaChecked = 'true') => {
      const btn = {
        dataset: { ghAction },
        disabled: false,
        getAttribute(k) { return k === 'aria-checked' ? ariaChecked : null; },
        closest(sel) { return sel === '[data-gh-action]' ? this : null; },
      };
      for (const handler of docListeners.get('click') || []) {
        await handler({ target: btn });
      }
    };
    await clickAction('notif-jump-permission', 'true');
    assert.equal(openedNotif, 1);
    await clickAction('notif-jump-battery', 'false');
    assert.equal(openedBattery, 1);
    await clickAction('notif-toggle-feishu', 'true');
    assert.equal(savedFeishuPref, false);

    // 6. Even in plain web browser (no window.GitpolarAndroid), 外观设置 still displays the Dock bar setting row
    delete mockWindow.GitpolarAndroid;
    const webAppearanceHtml = gh.settings(ctx, 'appearance');
    assert.equal(webAppearanceHtml.includes('底部悬浮 Dock 栏'), true);
    assert.equal(webAppearanceHtml.includes('data-gh-action="app-toggle-dock"'), true);
  } finally {
    gh.dispose();
  }
});

test('root live-sync defers DOM commits while editing without dropping updates and coalesces forced post-write refreshes', async () => {
  const [{ createRootStore }, { createLiveSync, isUserEditing }] = await Promise.all([
    import('../ui/root/store.js'),
    import('../ui/root/live-sync.js'),
  ]);

  let editingInView = false;
  let dirtyForm = false;
  const docListeners = new Map();
  const winListeners = new Map();
  const makeEmitter = (map) => ({
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    emit(type, evt = {}) {
      for (const fn of [...(map.get(type) || [])]) fn(evt);
    },
  });
  const docEmitter = makeEmitter(docListeners);
  const winEmitter = makeEmitter(winListeners);

  const activeInput = {
    matches: (sel) => sel.includes('input'),
    closest: (sel) => (sel === '#view' && editingInView ? {} : null),
  };
  const mockDoc = {
    hidden: false,
    body: {},
    get activeElement() { return editingInView ? activeInput : this.body; },
    querySelector: (sel) => (dirtyForm && sel.includes('data-dirty') ? {} : null),
    querySelectorAll: () => [],
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener,
  };
  const mockWin = {
    addEventListener: winEmitter.addEventListener,
    removeEventListener: winEmitter.removeEventListener,
  };
  const mockLoc = { hash: '#/repos', pathname: '/', search: '' };

  let sseInstance = null;
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sseInstance = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, evt = {}) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(evt);
    }
    close() { this.closed = true; }
  }

  let repoVersion = 1;
  let releaseFirstRepos = null;
  let reposCalls = 0;
  const store = createRootStore({
    onServer: true,
    storageOptions: { storage: null },
    api: async (path) => {
      if (path === 'session') return { namespace: 'polar-lab', user: { id: 1, username: 'polar', name: 'Polar', role: 'writer', personalOnly: false }, capabilities: {} };
      if (path === 'repos') {
        reposCalls += 1;
        const callIndex = reposCalls;
        if (callIndex === 2) {
          await new Promise((r) => { releaseFirstRepos = r; });
        }
        return { repos: [{ name: `repo-v${repoVersion}`, description: '', updated: '2026-12-25T00:00:00Z' }], groups: [], selectableGroups: [], userGroups: [], groupEnforced: false };
      }
      if (path === 'issues') return { issues: [] };
      if (path === 'pulls') return { pulls: [] };
      if (path === 'notifications/summary') return { totalUnread: 0 };
      return {};
    },
  });

  let renders = 0;
  let cadRefreshes = 0;
  let notifySubscribed = 0;
  const liveSync = createLiveSync({
    store,
    onRender: () => { renders += 1; },
    onAccountUpdate: () => {},
    onCadLocksRefresh: () => { cadRefreshes += 1; },
    onInvalidateExternal: () => {},
    onNotify: () => {},
    env: {
      window: mockWin,
      document: mockDoc,
      location: mockLoc,
      EventSource: FakeEventSource,
      subscribeNotifications: () => { notifySubscribed += 1; return () => {}; },
      applyNotificationDot: () => 0,
      renderWorkspaceTabs: () => {},
      writeCachedSession: () => {},
      clearCachedSession: () => {},
    },
  });

  try {
    // 1. Initial load renders immediately & opens repository SSE + unified notify subscription
    await liveSync.refreshLive({ force: true, reason: 'init' });
    assert.equal(renders, 1);
    assert.equal(store.repos[0].name, 'repo-v1');
    assert.equal(notifySubscribed, 1);
    assert.ok(sseInstance);

    // 2. While user is editing inside #view, SSE 'repository' still clears browseCache & fetches fresh state + CAD locks,
    //    but defers DOM render until focusout instead of swallowing the update!
    editingInView = true;
    assert.equal(isUserEditing(mockDoc), true);
    store.browseCache.set('stale-key', { old: true });
    repoVersion = 2;

    sseInstance.emit('repository');
    assert.equal(store.browseCache.size, 0, 'repository SSE must immediately invalidate browseCache even while editing');
    assert.equal(cadRefreshes, 1, 'repository SSE must immediately refresh CAD locks');

    // 3. While SSE refresh (call #2) is in flight, a post-write force refresh arrives with newer server state (repo-v3).
    //    Coalesced Single-Flight MUST queue a trailing refresh so caller awaits repo-v3 instead of stale repo-v2!
    while (!releaseFirstRepos) await new Promise((r) => setTimeout(r, 2));
    repoVersion = 3;
    const forcedPromise = liveSync.refreshLive({ force: true });
    releaseFirstRepos();
    await forcedPromise;
    assert.equal(reposCalls, 3, 'forced post-write refresh must trigger a trailing cycle');
    assert.equal(store.repos[0].name, 'repo-v3', 'store must hold post-write state instead of stale in-flight snapshot');

    // 4. Another SSE while editing defers DOM commit (renders stays unchanged), then focusout flushes cleanly.
    const rendersBeforeSse = renders;
    repoVersion = 4;
    sseInstance.emit('repository');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.repos[0].name, 'repo-v4', 'memory store updated immediately during editing');
    assert.equal(renders, rendersBeforeSse, 'DOM render deferred while user is actively editing in #view');
    assert.equal(liveSync.isPendingRender(), true);

    editingInView = false;
    docEmitter.emit('focusout');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(renders, rendersBeforeSse + 1, 'focusout cleanly flushes deferred render');
    assert.equal(liveSync.isPendingRender(), false);

    // 5. Dirty form also defers SSE renders without hardcoded selectors
    dirtyForm = true;
    assert.equal(isUserEditing(mockDoc), true);
    const rendersBeforeDirty = renders;
    sseInstance.emit('repository');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(renders, rendersBeforeDirty);
    assert.equal(liveSync.isPendingRender(), true);

    dirtyForm = false;
    docEmitter.emit('submit');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(renders, rendersBeforeDirty + 1);
    assert.equal(liveSync.isPendingRender(), false);
  } finally {
    liveSync.dispose();
  }
});
