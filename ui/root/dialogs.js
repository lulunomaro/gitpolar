/**
 * Root shell dialogs, drawer backdrop protection (via ../navigation.js 260ms guard),
 * account/auth flows, CAD project & lock/history dialogs, search, and CRUD modals.
 */

import { notifyAndroidLogout } from '../core/android-bridge.js';
import { writeClipboardText } from '../core/clipboard.js';
import { esc } from '../core/escape.js';
import {
  clearCachedSession,
  isDialogBackdropClick,
  markDialogOpened,
  trackDialogBackdropPointer,
} from '../navigation.js';
import { lockControls } from './repo-views.js';
import {
  CAD_LABELS,
  GITPOLAR_LOGO,
  REPO_NAME_HINT,
  REPO_NAME_PATTERN,
  formatBytes,
  icon,
  labelFor,
  localRepo,
  parseRoute,
  readPrefArray,
  relativeTime,
  writePrefValue,
} from './store.js';

export function createRootDialogs({
  store,
  dialog,
  rail,
  menu,
  toast,
  getRefreshLive,
  getRender,
  getRepositoryNavigation,
  githubApp,
}) {
  let toastTimer = null;
  let cadState = null;
  let historyState = null;
  let cadRequest = 0;

  trackDialogBackdropPointer(dialog);
  trackDialogBackdropPointer(rail);

  function notify(message) {
    if (!toast) return;
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 3600);
  }

  function setMenu(open) {
    if (open && !rail.open) markDialogOpened(rail);
    if (!open && rail.open) rail.close();
    menu?.setAttribute('aria-expanded', String(open));
  }

  function openDialog(title, body, kind = '') {
    setMenu(false);
    dialog.className = kind;
    dialog.innerHTML = `<header class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2><button class="button icon-button ghost" data-action="close" aria-label="关闭对话框">${icon('x')}</button></header><div class="dialog-body">${body}</div>`;
    markDialogOpened(dialog);
    dialog.querySelector('[autofocus]')?.focus();
  }

  async function copyText(text, message = '已复制到剪贴板') {
    const copied = await writeClipboardText(text, { host: dialog?.open ? dialog : null });
    if (copied) {
      if (message) notify(message);
      return true;
    }
    notify('当前浏览器限制了剪贴板写入，请选中文本后按 Ctrl+C 复制。');
    return false;
  }

  function liveWelcome() {
    const title = store.backendError ? '后端服务不可用' : store.session?.setupRequired ? '欢迎使用 gitpolar' : '登录 gitpolar';
    if (store.backendError && !store.session) {
      return `<section class="live-welcome panel"><img class="site-logo" src="${GITPOLAR_LOGO}" width="64" height="64" alt=""><h1>${title}</h1><p>${esc(store.backendError)}</p><button class="button primary" data-action="retry-live">重新连接</button></section>`;
    }
    return `<section class="live-welcome panel"><img class="site-logo" src="${GITPOLAR_LOGO}" width="64" height="64" alt=""><h1>${title}</h1>${store.backendError ? `<p>${esc(store.backendError)}</p>` : ''}<button class="button primary" data-action="live-login">${store.session?.authProvider === 'feishu' ? '使用飞书登录' : store.session?.setupRequired ? '初始化 gitpolar' : '登录'}</button></section>`;
  }

  function localLogin() {
    if (store.session?.authProvider === 'feishu') {
      location.assign('/login/?returnTo=' + encodeURIComponent(location.pathname + location.search + location.hash));
      return;
    }
    const setup = store.session?.setupRequired;
    openDialog(
      setup ? '初始化 gitpolar' : '登录 gitpolar',
      `<form id="local-login-form" data-setup="${Boolean(setup)}"><label class="field">用户名<input name="username" autofocus required autocomplete="username" maxlength="48" pattern="[a-z0-9][a-z0-9_-]{0,47}"></label><label class="field">密码<input name="password" type="password" required minlength="10" autocomplete="${setup ? 'new-password' : 'current-password'}"></label><p class="field-error" id="login-error" role="alert" hidden></p><div class="dialog-actions">${store.session?.loginUrl ? '<button class="button" type="button" data-action="login">使用 GitHub 登录</button>' : ''}${store.session?.feishuLoginUrl ? '<button class="button" type="button" data-action="feishu-login">使用飞书登录</button>' : ''}<button class="button primary" type="submit">${setup ? '创建管理员' : '登录'}</button></div></form>`,
    );
  }

  async function submitLocalLogin(form) {
    const values = Object.fromEntries(new FormData(form));
    try {
      clearCachedSession();
      await store.api(form.dataset.setup === 'true' ? 'setup' : 'login', { method: 'POST', body: values });
      dialog.close();
      await getRefreshLive()({ force: true });
    } catch (error) {
      const el = form.querySelector('#login-error');
      el.hidden = false;
      el.textContent = error.message;
    }
  }

  function liveAccount() {
    if (store.session?.user && githubApp?.isGithub()) {
      const user = store.session.user;
      openDialog(
        user.name || user.username,
        `<div class="account-menu gh-account-menu"><p>当前登录账号 <strong>${esc(user.name || user.username)}</strong></p><a href="#/profile">${icon('person')}我的个人资料</a><a href="/app/">${icon('download')}下载 Android App</a><a href="#/profile/repositories">${icon('repo')}我的仓库</a><a href="#/profile/stars">${icon('star')}我的收藏</a><a href="#/files">${icon('file')}我的文件</a>${store.canOpenAdmin() ? `<hr><a href="/admin/">${icon('gear')}管理后台</a>` : ''}<hr><button data-action="logout">${icon('sign-out')}退出登录</button></div>`,
        'is-account-menu',
      );
      dialog.querySelector('#dialog-title').innerHTML =
        `<span class="gh-account-identity">${store.avatar(user.username, 'large')}<span><strong>${esc(user.name || user.username)}</strong><small>@${esc(user.username)}</small></span></span>`;
      document.querySelector('.account-trigger')?.setAttribute('aria-expanded', 'true');
      return;
    }

    if (!store.session?.user) return localLogin();
    if (store.session.user.personalOnly) {
      openDialog(
        store.session.user.name || store.session.user.username,
        `<div class="account-menu"><a href="/app/">${icon('download')}下载 Android App</a><button data-action="logout">${icon('sign-out')}退出登录</button></div>`,
        'is-account-menu',
      );
      return;
    }
    openDialog(
      store.session.user.name || store.session.user.username,
      `<div class="account-menu"><a href="#/profile">${icon('person')}个人主页</a><a href="/app/">${icon('download')}下载 Android App</a><p>当前登录账号 <strong>${esc(store.session.user.name || store.session.user.username)}</strong><br><small>${esc(labelFor(store.session.user.role))} · ${esc(store.session.namespace)}</small></p>${store.session.feishuLoginUrl && store.session.authProvider !== 'feishu' ? `<button data-action="feishu-link">${icon('link')}${store.session.feishuLinked ? '飞书账号已绑定' : '绑定飞书账号'}</button>` : ''}${store.canOpenAdmin() ? `<button data-action="admin">${icon('gear')}管理后台</button>` : ''}<button data-action="logout">${icon('sign-out')}退出登录</button></div>`,
      'is-account-menu',
    );
  }

  function showAccount() {
    if (store.onServer) return liveAccount();
    openDialog(
      store.session?.user ? store.session.user.login : '我的账号',
      `<div class="account-menu"><p>${store.session?.user ? `当前登录账号 <strong>${esc(store.session.user.login)}</strong>` : '你正在浏览本地工作区预览。'}</p>
      ${store.session?.user ? `<a class="search-hit" href="#/profile/repositories">${icon('person')}我的仓库</a>` : `<button data-action="login">${icon('mark-github')}使用 GitHub 登录</button>`}
      <a class="search-hit" href="#/settings">${icon('gear')}设置 ${icon('chevron-right')}</a>
      ${store.session?.user ? `<button data-action="logout">${icon('sign-out')}退出登录</button>` : ''}</div>`,
      'is-account-menu',
    );
  }

  async function login(sessionReady) {
    await sessionReady;
    if (store.session?.authProvider === 'feishu') {
      localLogin();
      return;
    }
    if (store.session?.loginUrl) {
      location.assign(store.session.loginUrl);
      return;
    }
    openDialog(
      '使用 GitHub 登录',
      store.session?.callbackUrl
        ? `<div class="copy-field"><input class="form-input" readonly aria-label="OAuth 回调地址" value="${esc(store.session.callbackUrl)}"><button class="button" data-action="copy-value" aria-label="复制回调地址">${icon('copy')}</button></div>`
        : '<p class="dialog-note">本地服务未启动</p>',
    );
  }

  async function logout() {
    try {
      const response = await fetch('./auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error();
      notifyAndroidLogout();
      clearCachedSession();
      location.reload();
    } catch {
      notify('退出登录失败，请重试。');
    }
  }

  async function tokenMenu() {
    try {
      const data = await store.api('tokens');
      openDialog(
        'Git 访问令牌',
        `<p class="dialog-note">Git 用户名：<strong>${esc(store.session.user.username)}</strong></p><form id="token-form"><label class="field">令牌名称<input name="name" required maxlength="100" placeholder="我的工作站" autofocus></label><div class="dialog-actions"><button class="button primary" type="submit">生成令牌</button></div></form><div class="token-list">${data.tokens.map((t) => `<div class="token-row"><span><strong>${esc(t.name)}</strong><small class="muted">${esc(relativeTime(t.created_at))}</small></span><button class="button small" data-action="revoke-token" data-token="${t.id}">撤销</button></div>`).join('')}</div>`,
      );
    } catch (error) {
      notify(error.message);
    }
  }

  async function createAccessToken(form) {
    try {
      const data = await store.api('tokens', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
      openDialog(
        '请保存访问令牌',
        `<div class="copy-field"><input class="form-input mono" readonly value="${esc(data.token)}" aria-label="新访问令牌"><button class="button" data-action="copy-value" aria-label="复制令牌">${icon('copy')}</button></div><p class="dialog-note setup-note">用户名：${esc(store.session.user.username)}</p>`,
      );
    } catch (error) {
      notify(error.message);
    }
  }

  async function manageUsers() {
    try {
      const data = await store.api('users');
      openDialog(
        '管理用户',
        `<form id="user-form"><label class="field">用户名<input name="username" autofocus required maxlength="48"></label><label class="field">密码<input name="password" type="password" required minlength="10" autocomplete="new-password"></label><label class="field">角色<select name="role" class="select"><option value="writer">读写成员</option><option value="reader">只读成员</option><option value="admin">管理员</option></select></label><p class="field-error" id="user-error" hidden role="alert"></p><div class="dialog-actions"><button class="button primary" type="submit">创建用户</button></div></form><div class="token-list">${data.users.map((u) => `<div class="token-row"><strong>${esc(u.username)}</strong><span class="muted">${esc(labelFor(u.role))}</span></div>`).join('')}</div>`,
      );
    } catch (error) {
      notify(error.message);
    }
  }

  async function submitUser(form) {
    try {
      await store.api('users', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
      await manageUsers();
    } catch (error) {
      const el = form.querySelector('#user-error');
      el.hidden = false;
      el.textContent = error.message;
    }
  }

  function searchResults(query) {
    const scope = dialog.searchScope;
    const needle = query.trim().toLowerCase();
    const entries = scope
      ? (scope.files || store.filesFor(scope.repo, scope.branch)).map((f) => ({
          title: f.path,
          meta: scope.repo.name,
          href: store.repoHref(scope.repo.name, 'code', scope.branch, f.path),
          icon: 'file',
        }))
      : [
          ...(store.onServer && store.session?.user
            ? [
                { title: '我的仓库', meta: 'Your repositories', href: '#/profile/repositories', icon: 'person' },
                { title: '设置', meta: '外观设置 · 开发者设置 · 自动审批', href: '#/settings', icon: 'gear' },
              ]
            : []),
          ...store.repos.map((r) => ({
            title: `${store.namespaceLabel()}/${r.name}`,
            meta: r.description,
            href: store.repoHref(r.name),
            icon: 'repo',
          })),
          ...(needle && store.onServer
            ? store.codePulls.map((p) => ({
                title: p.title,
                meta: p.repo + ' #' + p.number,
                href: store.repoHref(p.repo, 'pulls') + '/' + p.number,
                icon: 'git-pull-request',
              }))
            : []),
          ...(needle
            ? store.tickets.map((t) => ({
                title: t.title,
                meta: `${t.repo} #${t.id}`,
                href: store.ticketHref(t),
                icon: t.kind === 'issues' ? 'issue-opened' : 'git-pull-request',
              }))
            : []),
        ];
    const matches = entries.filter((e) => `${e.title} ${e.meta}`.toLowerCase().includes(needle)).slice(0, 9);
    const host = document.querySelector('#search-results');
    if (host) {
      host.innerHTML =
        matches
          .map((e) => `<a class="search-hit" href="${esc(e.href)}">${icon(e.icon)}<span>${esc(e.title)}<small>${esc(e.meta)}</small></span></a>`)
          .join('') || '<p class="empty">未找到结果。</p>';
    }
  }

  function search(initial = '', onlyFiles = null) {
    openDialog(
      onlyFiles ? '查找文件' : '搜索或跳转…',
      `<input type="search" class="search-input" id="search-query" autofocus aria-label="搜索工作区" placeholder="${onlyFiles ? '搜索文件…' : '搜索仓库、问题和合并请求…'}"><div id="search-results" class="search-results"></div>`,
      'is-search',
    );
    dialog.searchScope = onlyFiles;
    if (store.onServer && onlyFiles) {
      store
        .api(`repos/${onlyFiles.repo.name}/files?${new URLSearchParams({ ref: onlyFiles.branch })}`)
        .then((data) => {
          onlyFiles.files = data.files;
          if (dialog.open && dialog.searchScope === onlyFiles && document.querySelector('#search-query')) {
            searchResults(document.querySelector('#search-query').value);
          }
        })
        .catch((error) => notify(error.message));
    }
    dialog.querySelector('#search-query').value = initial;
    searchResults(initial);
  }

  function newRepo() {
    if (!store.canContribute()) return;
    const activeFilterGroup = document.querySelector('#group-filter')?.value || '';
    let groupField = '';
    let creationBlocked = false;
    if (store.onServer) {
      if (store.isRepoGroupAdmin()) {
        const defaultGroup = store.selectableRepoGroups.includes(activeFilterGroup)
          ? activeFilterGroup
          : store.currentUserGroups.length === 1 && store.selectableRepoGroups.includes(store.currentUserGroups[0])
            ? store.currentUserGroups[0]
            : '';
        groupField = `<label class="field">所属组<select name="group" class="select"><option value=""${!defaultGroup ? ' selected' : ''}>未分组（公共）</option>${store.selectableRepoGroups.map((g) => `<option value="${esc(g)}"${g === defaultGroup ? ' selected' : ''}>${esc(g)}</option>`).join('')}</select></label>`;
      } else if (store.currentUserGroups.length === 1) {
        const own = store.currentUserGroups[0];
        groupField = `<label class="field">所属组<input type="hidden" name="group" value="${esc(own)}"><select class="select" disabled aria-label="所属组"><option selected>${esc(own)}</option></select></label>`;
      } else if (store.currentUserGroups.length > 1) {
        const defaultGroup = store.currentUserGroups.includes(activeFilterGroup) ? activeFilterGroup : store.currentUserGroups[0];
        groupField = `<label class="field">所属组 *<select name="group" class="select" required>${store.currentUserGroups.map((g) => `<option value="${esc(g)}"${g === defaultGroup ? ' selected' : ''}>${esc(g)}</option>`).join('')}</select></label>`;
      } else if (store.repoGroupEnforced) {
        creationBlocked = true;
        groupField = `<label class="field">所属组<input value="未归属任何组" readonly><small class="field-error">当前账号尚未归属任何组，无法创建仓库，请联系管理员分配所属组。</small></label>`;
      }
    }
    openDialog(
      '新建仓库',
      `<form id="new-repo-form"><label class="field">所有者<span>${store.onServer ? esc(store.session.user.name || store.session.user.username) : store.namespaceLabel()}</span></label>${groupField}<label class="field">仓库名称 *<input name="name" autofocus required maxlength="96" placeholder="例如：机械组培训资料"></label><label class="field">描述（选填）<textarea name="description" rows="2" maxlength="240"></textarea></label>${store.onServer ? '<label class="checkbox-field"><input type="checkbox" name="initialize" checked> 使用 README 初始化仓库</label><label class="checkbox-field"><input type="checkbox" name="cad"> SolidWorks / CAD 模板（Git LFS 和文件锁定）</label>' : ''}<p class="field-error" id="repo-error" role="alert" hidden></p><div class="dialog-actions"><button class="button" type="button" data-action="close">取消</button><button class="button primary" type="submit"${creationBlocked ? ' disabled' : ''}>创建仓库</button></div></form>`,
    );
  }

  async function createRemoteRepo(form) {
    const values = new FormData(form);
    const payload = {
      name: values.get('name').trim().toLowerCase(),
      description: values.get('description').trim(),
      initialize: values.get('initialize') === 'on',
      cad: values.get('cad') === 'on',
    };
    if (values.has('group')) payload.group = values.get('group').trim();
    try {
      const repo = await store.api('repos', { method: 'POST', body: payload });
      dialog.close();
      await getRefreshLive()({ force: true });
      location.hash = store.repoHref(repo.name);
      notify('已在服务器上创建仓库。');
    } catch (error) {
      const el = form.querySelector('#repo-error');
      el.hidden = false;
      el.textContent = error.message;
    }
  }

  function createRepo(form) {
    if (store.onServer) return createRemoteRepo(form);
    const data = new FormData(form);
    const name = data.get('name').trim().toLowerCase();
    const description = data.get('description').trim();
    if (!REPO_NAME_PATTERN.test(name) || store.repos.some((r) => r.name === name)) {
      const error = form.querySelector('#repo-error');
      error.textContent = REPO_NAME_PATTERN.test(name) ? '此仓库名称已被使用。' : REPO_NAME_HINT;
      error.hidden = false;
      return;
    }
    store.localRepos.unshift({ name, description });
    store.repos.unshift(localRepo({ name, description }));
    const saved = writePrefValue('repos', store.localRepos, store.storageOptions);
    dialog.close();
    location.hash = store.repoHref(name);
    notify(saved ? '已在当前浏览器中创建仓库。' : '仓库仅在本次会话中可用。');
  }

  function newIssue(repo) {
    const choose = !repo && store.onServer && githubApp?.isGithub();
    const targetRepo = choose ? store.repos[0] : repo;
    if (!targetRepo) return;
    openDialog(
      '新建问题',
      `<form id="new-issue-form" data-repo="${esc(targetRepo.name)}">${choose ? `<label class="field">仓库<select name="repository" required>${store.repos.map((r) => `<option value="${esc(r.name)}">${esc(r.owner)}/${esc(r.name)}</option>`).join('')}</select></label>` : `<p class="dialog-note">${store.namespaceLabel()} / ${esc(targetRepo.name)}</p>`}<label class="field">标题 *<input name="title" autofocus required maxlength="160" placeholder="标题"></label><label class="field">添加描述<textarea name="body" rows="6" maxlength="6000" placeholder="在此输入描述…"></textarea></label><p class="field-error" id="issue-error" role="alert" hidden></p><div class="dialog-actions"><button class="button" type="button" data-action="close">取消</button><button class="button primary" type="submit">创建问题</button></div></form>`,
    );
  }

  async function createRemoteIssue(form) {
    const values = Object.fromEntries(new FormData(form));
    const repoName = values.repository || form.dataset.repo;
    try {
      const result = await store.api(`repos/${repoName}/issues`, { method: 'POST', body: values });
      dialog.close();
      await getRefreshLive()({ force: true });
      location.hash = store.repoHref(repoName, 'issues') + '/' + result.number;
    } catch (error) {
      const el = form.querySelector('#issue-error');
      el.hidden = false;
      el.textContent = error.message;
    }
  }

  function createIssue(form) {
    if (store.onServer) return createRemoteIssue(form);
    const values = new FormData(form);
    const title = values.get('title').trim();
    if (!title) {
      const error = form.querySelector('#issue-error');
      error.hidden = false;
      error.textContent = '标题不能为空。';
      return;
    }
    const item = {
      repo: form.dataset.repo,
      title,
      body: values.get('body').trim(),
      kind: 'issues',
      state: 'open',
      author: store.session?.user?.login || 'local',
      updated: '刚刚',
      id: Math.max(0, ...store.tickets.filter((t) => t.repo === form.dataset.repo).map((t) => t.id)) + 1,
    };
    store.tickets.unshift(item);
    store.localTickets.unshift(item);
    writePrefValue('tickets', store.localTickets, store.storageOptions);
    dialog.close();
    store.ticketState = 'open';
    location.hash = store.ticketHref(item);
    notify('已在当前浏览器中创建问题。');
  }

  async function editRemoteFile(repo, branch, path = '') {
    try {
      const snapshot = await store.api(`repos/${repo.name}/browse?${new URLSearchParams({ ref: branch, path })}`);
      const file = snapshot.file;
      if (file?.binary) {
        notify('请使用 Git 或 Git LFS 提交 CAD 文件和二进制文件。');
        return;
      }
      openDialog(
        path ? `编辑 ${path}` : '新建文件',
        `<form id="file-form" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}" data-head="${esc(snapshot.oid || '')}"><p class="dialog-note">${esc(repo.owner)}/${esc(repo.name)} · ${esc(branch)}</p><label class="field">文件名 *<input name="path" value="${esc(path)}" autofocus required maxlength="200"${path ? ' readonly' : ''}></label><label class="field">文件内容<textarea class="mono" name="text" rows="10">${esc(file?.text || '')}</textarea></label><p class="field-error" id="file-error" hidden role="alert"></p><div class="dialog-actions"><button class="button primary" type="submit">提交更改</button></div></form>`,
      );
    } catch (error) {
      notify(error.message);
    }
  }

  function editFile(repo, branch, path = '') {
    if (store.onServer) return editRemoteFile(repo, branch, path);
    if (!repo) return;
    const current = path && store.filesFor(repo, branch).find((f) => f.path === path);
    openDialog(
      current ? `编辑 ${path}` : '新建文件',
      `<form id="file-form" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}"><p class="dialog-note">${store.namespaceLabel()} / ${esc(repo.name)} / ${esc(branch)}</p><label class="field">文件名 *<input name="path" value="${esc(path)}" autofocus required maxlength="200" placeholder="docs/example.md"${current ? ' readonly' : ''}></label><label class="field">文件内容<textarea class="mono" name="text" rows="10" maxlength="100000">${esc(current?.text ?? '')}</textarea></label><p class="field-error" id="file-error" role="alert" hidden></p><div class="dialog-actions"><button class="button" type="button" data-action="close">取消</button><button class="button primary" type="submit">保存到预览</button></div></form>`,
    );
  }

  async function saveRemoteFile(form) {
    try {
      const values = Object.fromEntries(new FormData(form));
      await store.api(`repos/${form.dataset.repo}/file`, {
        method: 'PUT',
        body: { ...values, branch: form.dataset.branch, expectedHead: form.dataset.head || null },
      });
      dialog.close();
      store.browseCache.clear();
      await getRefreshLive()({ force: true });
      location.hash = store.repoHref(form.dataset.repo, 'code', form.dataset.branch, values.path);
      getRender()();
      notify('已将提交保存到服务器。');
    } catch (error) {
      const el = form.querySelector('#file-error');
      el.hidden = false;
      el.textContent = error.message;
    }
  }

  function saveFile(form) {
    if (store.onServer) return saveRemoteFile(form);
    const repo = store.repos.find((r) => r.name === form.dataset.repo);
    const data = new FormData(form);
    const path = data.get('path').trim().replaceAll('\\', '/');
    if (
      !path ||
      path.startsWith('/') ||
      path.split('/').some((p) => !p || p === '.' || p === '..') ||
      /[<>:"|?*\x00-\x1f]/.test(path)
    ) {
      const error = form.querySelector('#file-error');
      error.textContent = '请输入相对文件路径，例如 docs/example.md。';
      error.hidden = false;
      return;
    }
    const branch = form.dataset.branch;
    const files = readPrefArray(`files:${repo.name}`, [], store.storageOptions).filter(
      (f) => !(f.path === path && f.branch === branch),
    );
    files.push({ branch, path, text: data.get('text'), note: '已在本地预览中更新' });
    const saved = writePrefValue(`files:${repo.name}`, files, store.storageOptions);
    if (!saved) {
      notify('浏览器存储不可用。请在关闭前复制文件内容。');
      return;
    }
    dialog.close();
    const target = store.repoHref(repo.name, 'code', branch, path);
    if (location.hash === target) getRender()();
    else location.hash = target;
    notify('文件已保存在当前浏览器中。');
  }

  function compare(repo) {
    if (store.onServer) {
      const { query } = parseRoute();
      location.hash = getRepositoryNavigation().compareHref(
        repo,
        query.get('branch') || repo.defaultBranch,
        repo.live?.file ? repo.live.path : '',
      );
      return;
    }
    const branches = Object.keys(repo?.branches ?? {});
    openDialog(
      '比较更改',
      branches.length
        ? `<div class="search-results">${branches.map((branch) => `<a class="search-hit" href="${store.repoHref(repo.name, 'code', branch)}">${icon('git-branch')}<span>main ← ${esc(branch)}<small>${esc(repo.branches[branch].commit.message)}</small></span></a>`).join('')}</div>`
        : '<p class="dialog-note">暂无其他分支</p>',
    );
  }

  function filterCadFiles() {
    if (!cadState || !document.querySelector('#cad-file-list')) return;
    const { repo, ref, data } = cadState;
    const query = document.querySelector('#cad-filter').value.toLowerCase();
    const kind = document.querySelector('#cad-kind').value;
    const files = data.files.filter((f) => (!kind || f.kind === kind) && f.path.toLowerCase().includes(query));
    document.querySelector('#cad-file-list').innerHTML = files.length
      ? files
          .map(
            (file) =>
              `<article class="cad-file-row"><div class="cad-file-name">${icon(file.kind === 'assembly' ? 'file-directory-fill' : 'file')}<a class="version-link" href="${esc(store.repoHref(repo.name, 'code', ref, file.path))}">${esc(file.path)}</a><small>${CAD_LABELS[file.kind]} · ${formatBytes(file.size)} · ${file.lfs ? 'Git LFS' : 'Git'}${file.available ? '' : ' · 缺少文件内容'}</small></div><div class="cad-row-actions">${lockControls(store, repo, file.path, ref, data.locks, 'cad')}<button class="button small" data-action="file-history" data-repo="${esc(repo.name)}" data-branch="${ref}" data-path="${esc(file.path)}">${icon('history')}历史记录</button>${file.available ? `<a class="button small" href="${esc(store.rawUrl(repo, ref, file.path))}" aria-label="下载 ${esc(file.path)}">${icon('download')}</a>` : ''}</div></article>`,
          )
          .join('')
      : '<p class="empty">没有符合条件的 CAD 文件。</p>';
  }

  async function showCadProject(repo, ref) {
    const request = ++cadRequest;
    openDialog('SolidWorks 工程', '<p role="status">正在检查文件和 LFS 存储…</p>', 'is-cad');
    try {
      const data = await store.api(`repos/${repo.name}/cad?${new URLSearchParams({ ref })}`);
      if (!dialog.open || !dialog.classList.contains('is-cad') || request !== cadRequest) return;
      cadState = { repo, ref: data.oid, data };
      openDialog(
        'SolidWorks 工程',
        `<p class="dialog-note">${esc(repo.name)} · <code>${data.oid.slice(0, 7)}</code> · ${data.totalFiles} 个文件 · ${formatBytes(data.totalBytes)}</p><div class="cad-counts">${['assembly', 'part', 'drawing', 'exchange'].map((kind) => `<div><strong>${data.counts[kind]}</strong><span>${CAD_LABELS[kind]}</span></div>`).join('')}</div>${data.missingLfs.length ? `<p class="field-error" role="alert">缺少以下 LFS 文件：${esc(data.missingLfs.join(', '))}</p>` : ''}${data.nativeInGit.length ? `<p class="dialog-note">${data.nativeInGit.length} 个原生 CAD 文件由普通 Git 保存</p>` : ''}<div class="cad-tools"><input class="form-input" type="search" id="cad-filter" aria-label="筛选 CAD 文件" placeholder="筛选 CAD 文件…"><select class="select" id="cad-kind" aria-label="CAD 文件类型"><option value="">全部类型</option>${Object.entries(CAD_LABELS).map(([kind, label]) => `<option value="${kind}">${label}</option>`).join('')}</select></div><div class="cad-file-list" id="cad-file-list"></div>${!data.missingLfs.length ? `<div class="dialog-actions"><a class="button primary" download href="${esc(store.archiveUrl(repo, data.oid))}">${icon('download')}下载完整工程</a></div>` : ''}`,
        'is-cad',
      );
      filterCadFiles();
    } catch (error) {
      if (dialog.classList.contains('is-cad')) {
        openDialog('SolidWorks 工程', `<p class="field-error" role="alert">${esc(error.message)}</p>`, 'is-cad');
      }
    }
  }

  async function refreshCadLocks() {
    const state = cadState;
    if (!state || !dialog.open || !dialog.classList.contains('is-cad')) return;
    const result = await store.api('repos/' + state.repo.name + '/locks');
    if (cadState === state && dialog.open && dialog.classList.contains('is-cad')) {
      state.data.locks = result.locks;
      filterCadFiles();
    }
  }

  async function changeFileLock(button) {
    const { repo: name, path, branch: ref, lock, force, context } = button.dataset;
    const repo = store.repos.find((r) => r.name === name);
    button.disabled = true;
    try {
      const locking = button.dataset.action === 'lock-file';
      await store.api(`repos/${name}/locks${locking ? '' : '/' + lock + '/unlock'}`, {
        method: 'POST',
        body: locking ? { path, ref } : { force: force === 'true' },
      });
      store.browseCache.clear();
      await getRefreshLive()({ force: true });
      if (context === 'cad' && dialog.open && dialog.classList.contains('is-cad')) {
        await refreshCadLocks();
      } else if (dialog.classList.contains('is-unlock')) {
        if (context === 'cad') await showCadProject(repo, ref);
        else dialog.close();
      }
      notify(locking ? '文件已锁定。' : '文件已解锁。');
    } catch (error) {
      button.disabled = false;
      notify(error.message);
    }
  }

  function confirmUnlock(button) {
    const d = button.dataset;
    openDialog(
      '强制解锁文件',
      `<p class="dialog-note"><strong>${esc(d.owner)}</strong> · <strong>${esc(d.path)}</strong></p><div class="dialog-actions"><button class="button" data-action="close">取消</button><button class="button danger" data-action="unlock-file" data-force="true" data-lock="${d.lock}" data-repo="${esc(d.repo)}" data-path="${esc(d.path)}" data-branch="${esc(d.branch)}" data-context="${d.context}">强制解锁</button></div>`,
      'is-unlock',
    );
  }

  async function showFileHistory(repo, ref, path = '', cursor = '0') {
    if (cursor === '0') historyState = { repo, ref, path, commits: [] };
    const state = historyState;
    openDialog(path ? '文件历史' : '提交历史', '<p role="status">正在加载版本…</p>', 'is-history');
    try {
      const data = await store.api(
        `repos/${repo.name}/history?${new URLSearchParams({ ref, path, cursor, ...(/\.(sldasm|sldprt)$/i.test(path) ? { scope: 'dependencies' } : {}) })}`,
      );
      if (!dialog.open || !dialog.classList.contains('is-history') || historyState !== state) return;
      state.ref = data.oid;
      state.commits.push(...data.commits);
      openDialog(
        path ? '文件历史' : '提交历史',
        `<p class="dialog-note">${esc(path || repo.name)}</p><div class="version-list">${state.commits.map((commit) => `<article class="version-row"><div>${icon('git-commit')}<strong>${esc(commit.message)}</strong><small>${esc(commit.authorName || commit.author)} · ${esc(new Date(commit.date).toLocaleString())} · <code>${commit.hash}</code></small></div><div class="version-actions"><a class="button small version-link" href="${esc('#/repos/' + repo.name + '/compare?' + new URLSearchParams({ base: commit.oid, head: state.ref, ...(path ? { path } : {}) }))}">与所选版本比较</a>${commit.dependencyOnly ? '<span class="label">引用零件变化</span>' : commit.previewOnly ? '<span class="label">预览或配置变化</span>' : ''}<a class="button small version-link" href="${esc(store.repoHref(repo.name, 'code', commit.oid, path))}">查看版本</a>${path ? `<a class="button small" href="${esc(store.rawUrl(repo, commit.oid, path))}">下载文件</a>` : ''}<a class="button small" download href="${esc(store.archiveUrl(repo, commit.oid))}">工程压缩包</a></div></article>`).join('') || '<p class="empty">此路径暂无提交记录。</p>'}</div>${data.nextCursor ? `<div class="dialog-actions"><button class="button" data-action="more-history" data-repo="${esc(repo.name)}" data-branch="${data.oid}" data-path="${esc(path)}" data-cursor="${data.nextCursor}">加载更早的版本</button></div>` : ''}`,
        'is-history',
      );
    } catch (error) {
      if (dialog.classList.contains('is-history')) {
        openDialog('文件历史', `<p class="field-error" role="alert">${esc(error.message)}</p>`, 'is-history');
      }
    }
  }

  function cadGuide(repo, ref) {
    const clone = `${location.origin}/${store.session.namespace}/${encodeURIComponent(repo.name)}.git`;
    openDialog(
      'SolidWorks 工程',
      `<div class="markdown cad-guide"><pre><code>git lfs install\ngit clone ${esc(clone)} ${esc(repo.name)}</code></pre></div><div class="dialog-actions"><button class="button" data-action="cad-project" data-repo="${esc(repo.name)}" data-branch="${esc(ref)}">返回工程</button></div>`,
      'is-cad-guide',
    );
  }

  function bindBackdropGuards() {
    dialog.addEventListener('close', () =>
      document.querySelector('.account-trigger')?.setAttribute('aria-expanded', 'false'),
    );
    dialog.addEventListener('click', (event) => {
      if (isDialogBackdropClick(dialog, event)) dialog.close();
    });
    menu?.addEventListener('click', () => setMenu(true));
    document.querySelector('#menu-close')?.addEventListener('click', () => setMenu(false));
    rail.addEventListener('close', () => menu?.setAttribute('aria-expanded', String(rail.open)));
    rail.addEventListener('click', (event) => {
      if (isDialogBackdropClick(rail, event)) setMenu(false);
    });
  }

  return {
    notify,
    setMenu,
    openDialog,
    copyText,
    liveWelcome,
    localLogin,
    submitLocalLogin,
    showAccount,
    login,
    logout,
    tokenMenu,
    createAccessToken,
    manageUsers,
    submitUser,
    search,
    searchResults,
    newRepo,
    createRepo,
    newIssue,
    createIssue,
    editFile,
    saveFile,
    compare,
    showCadProject,
    refreshCadLocks,
    filterCadFiles,
    changeFileLock,
    confirmUnlock,
    showFileHistory,
    cadGuide,
    bindBackdropGuards,
  };
}
