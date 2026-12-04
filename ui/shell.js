import './motion.js';
import { allowedLink, renderWorkspaceTabs, selectTabLink, shellIcon as icon, workspaceLinks } from './navigation.js';
import { mountGuide } from './guide.js';
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
const page = document.body.dataset.uiPage;
const appearance = window.GitpolarAppearance;
let session;
// Use the same deterministic account image as the repository application.
function avatar(name) {
  if(session?.avatars && Object.hasOwn(session.avatars,name)) return `<span class="gp-mini-avatar "><img alt="" src="/api/profiles/${encodeURIComponent(name)}/avatar?v=${encodeURIComponent(session.avatars[name])}"></span>`;
    let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const color = ['#a05bc7', '#218b7c', '#d08940', '#587bd1', '#ce6b85'][hash % 5];
  let cells = '';
  for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
    if ((hash >>> ((y * 3 + x) % 25)) & 1) {
      cells += `<rect x="${x * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
      if (x < 2) cells += `<rect x="${(4 - x) * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
    }
  }
  return `<span class="gp-mini-avatar" aria-hidden="true"><svg viewBox="0 0 40 40"><rect width="40" height="40" fill="#f0edf3"/><g fill="${color}">${cells}</g></svg></span>`;
}
const links = [
  ['/#/workbench', 'home', '工作台'],
  ['/#/profile', 'person', '我的个人资料'],
  ['/issues/', 'issue-opened', 'Issue'],
  ['/#/pulls', 'git-pull-request', '合并请求'],
  ['/#/notifications','inbox','通知'],
  ...workspaceLinks.filter(([href]) => href !== '/issues/'),
];
const go = (href, symbol, title) => `<a href="${href === '/#/workbench' && !session?.capabilities?.personalWorkbench ? '/#/' : href}">${icon(symbol)}<span>${esc(title)}</span></a>`;
const allowed = href => allowedLink(href, session);
if (page !== 'root' && page !== 'login') {
  const shell = document.createElement('header');
  shell.className = 'gp-global';
  const repo = new URLSearchParams(location.search).get('repo');
  const currentHref = '/' + page + '/';
  const label = workspaceLinks.find(([href]) => href === currentHref)?.[2] || '工作台';
  shell.innerHTML = `<div class="gp-top"><button class="gp-icon-button" type="button" data-shell-open="navigation" aria-label="打开导航菜单" aria-expanded="false" aria-controls="gp-navigation">${icon('three-bars')}</button><a class="gp-brand" href="/#/" aria-label="gitpolar 首页"><img src="/assets/gitpolar-logo.png" width="32" height="32" alt=""><span>gitpolar</span></a><span class="gp-context">${repo ? esc(repo) : label}</span><form class="gp-search" action="/" method="get"><label>${icon('search')}<input name="q" placeholder="按 / 搜索" aria-label="搜索工作区"></label></form><a class="gp-icon-button gp-team-shortcut" href="/issues/" title="Issue" aria-label="Issue">${icon('issue-opened')}</a><a class="gp-icon-button gp-team-shortcut" href="/#/pulls" title="合并请求" aria-label="合并请求">${icon('git-pull-request')}</a><a class="gp-icon-button gp-team-shortcut" href="/#/repos" title="仓库" aria-label="仓库">${icon('repo')}</a><button class="gp-account" type="button" data-shell-open="account" aria-label="打开用户菜单" aria-expanded="false" aria-controls="gp-account">${avatar('polar-lab')}</button></div><nav class="gp-tabs gp-workspace-tabs" aria-label="工作区导航" hidden></nav>`;
  document.body.prepend(shell);
  const workspaceNav = shell.querySelector('.gp-workspace-tabs');
  if (page === 'albums' && repo) {
    const repository = '/#/repos/' + encodeURIComponent(repo);
    const album = esc(location.pathname + location.search);
    const albumNav = document.createElement('nav');
    albumNav.className = 'gp-tabs gp-album-tabs';
    albumNav.setAttribute('aria-label', '相册仓库导航');
    albumNav.innerHTML = `<a href="${repository}">${icon('code')}代码</a><a href="${repository}/graph">${icon('git-branch')}提交图</a><a href="${album}">${icon('book')}相册</a><a href="${album}#/pulls">${icon('git-pull-request')}相册投稿</a>`;
    const selectAlbumTab = () => {
      const active = location.hash === '#/pulls' ? albumNav.lastElementChild : albumNav.children[2];
      selectTabLink(albumNav, active);
    };
    shell.append(albumNav);
    selectAlbumTab();
    addEventListener('hashchange', selectAlbumTab);
  }
  mountGuide(document.querySelectorAll('.gp-top .gp-search, .top-middle .search'), () => session?.user, icon);
  const navigation = document.createElement('dialog');
  navigation.id = 'gp-navigation';
  navigation.className = 'gp-drawer';
  navigation.setAttribute('aria-label', '全站导航');
  const account = document.createElement('dialog');
  account.id = 'gp-account';
  account.className = 'gp-drawer gp-account-drawer';
  account.setAttribute('aria-label', '用户菜单');
  document.body.append(navigation, account);
  function drawMenus() {
    const user = session?.user;
    const close = `<button class="gp-icon-button" type="button" data-shell-close aria-label="关闭菜单">${icon('x')}</button>`;
    navigation.innerHTML = `<header><a class="gp-brand" href="/#/"><img src="/assets/gitpolar-logo.png" width="32" height="32" alt=""><span>gitpolar</span></a>${close}</header><nav>${links.filter(([href]) => allowed(href)).map((l) => go(...l)).join('')}</nav><hr><nav>${go('/#/profile/stars','star','我的收藏')}${go('/#/settings/appearance','gear','外观')}</nav><footer>© 2026 gitpolar</footer>`;
    account.innerHTML = `<header><span class="gp-account-identity">${avatar(user?.username || 'polar-lab')}<span><strong>${esc(user?.name || user?.username || 'gitpolar')}</strong><small>${user ? '@' + esc(user.username) : '飞书登录'}</small></span></span>${close}</header><nav>${[
      ['/#/profile','person','我的个人资料'],
      ['/#/profile/repositories','repo','我的仓库'],
      ['/#/profile/stars','star','我的收藏'],
      ['/#/files','file','我的文件'],
      ['/albums/','book','活动相册'],
      ['/procurement/','project','采购'],
      ['/warehouse/', 'inbox', '入库管理'],
      ['/firmware/','terminal','上位机'],
      ['/serial/','graph','standrobot串口'],
    ].filter(([href]) => allowed(href)).map((l) => go(...l)).join('')}</nav><hr><nav>${go('/#/settings/appearance','gear','外观')}${go('/#/settings/profile','person','设置')}${go('/#/settings/tokens','lock','个人访问令牌')}${allowed('/admin/') ? go('/admin/','gear','管理后台') : ''}</nav><hr><nav>${user ? `<button type="button" data-shell-logout>${icon('sign-out')}退出登录</button>` : go('/login/','person','使用飞书登录')}</nav><p class="gp-shell-error" role="status"></p>`;
    renderWorkspaceTabs(workspaceNav, currentHref, session);
    const albumNav = shell.querySelector('.gp-album-tabs');
    if (albumNav) albumNav.hidden = !allowed('/albums/');
    for (const a of shell.querySelectorAll('.gp-team-shortcut')) a.hidden = !allowed(a.getAttribute('href'));
    shell.querySelector('.gp-account').innerHTML = avatar(user?.username || 'polar-lab');
  }
  drawMenus();
  for (const trigger of shell.querySelectorAll('[data-shell-open]')) {
    const target = trigger.dataset.shellOpen === 'account' ? account : navigation;
    trigger.onclick = () => { target.showModal(); trigger.setAttribute('aria-expanded','true'); };
    target.addEventListener('close', () => trigger.setAttribute('aria-expanded','false'));
    target.addEventListener('click', (e) => {
      const b = target.getBoundingClientRect();
      if (e.target.closest('[data-shell-close],a') || (e.target === target && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom))) target.close();
    });
  }
  account.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-shell-logout]');
    if (!button) return;
    button.disabled = true;
    try {
      const response = await fetch('/auth/logout', {method:'POST',credentials:'same-origin'});
      if (!response.ok) throw Error('无法退出，请重试。');
      location.assign('/login/');
    } catch (error) { account.querySelector('[role=status]').textContent = error.message; button.disabled = false; }
  });
  const sessionReady = fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
    .then((r) => r.json())
    .then((data) => {
      session = data;
      drawMenus();
      return data;
    })
    .catch(() => null);
  shell.querySelector('.gp-search').onsubmit = async (e) => {
    e.preventDefault();
    const q = e.target.elements.q.value.trim();
    if (!session) await sessionReady;
    if (session?.user?.personalOnly) {
      location.assign(q ? '/issues/#list?q=' + encodeURIComponent(q) : '/issues/');
      return;
    }
    location.assign(q ? '/#/repos?q=' + encodeURIComponent(q) : '/#/repos');
  };
  addEventListener('keydown', (e) => {
    if (appearance.current.preset === 'github' && e.key === '/' && !e.target.closest('input,textarea,select,[contenteditable=true]') && !document.querySelector('dialog[open]')) {
      e.preventDefault(); shell.querySelector('.gp-search input').focus();
    }
  });
}
// Settings remain reachable when the saved workspace preset is selected.
if (page !== 'root') {
  const picker = document.createElement('details');
  picker.className = 'gp-preset-switch gp-menu';
  picker.innerHTML = `<summary aria-label="切换界面预设">${icon('gear')}<span>界面</span></summary><nav><strong>界面预设</strong><button data-preset="workspace">原版工作区</button><button data-preset="github">GitHub</button><a href="/#/settings/appearance">显示设置</a><p role="status"></p></nav>`;
  document.body.append(picker);
  for (const button of picker.querySelectorAll('button'))
    button.onclick = async () => {
      const selected = button.dataset.preset;
      try {
        await appearance.save({ preset: selected, colorMode: selected === 'workspace' ? 'dark' : 'light' });
        picker.open = false;
      } catch (e) {
        picker.querySelector('p').textContent = e.message;
      }
    };
}
addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('.gp-menu[open]')) if (!d.contains(e.target)) d.open = false;
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') for (const d of document.querySelectorAll('.gp-menu')) d.open = false;
});
