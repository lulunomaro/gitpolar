import { icons } from './icons.js';

export const workspaceLinks = [
  ['/#/repos', 'repo', '仓库'],
  ['/issues/', 'issue-opened', 'Issue'],
  ['/albums/', 'book', '相册'],
  ['/procurement/', 'project', '采购'],
  ['/warehouse/', 'inbox', '入库管理'],
  ['/firmware/', 'terminal', '上位机'],
  ['/serial/', 'graph', 'standrobot串口'],
  ['/links/', 'globe', '网址导航'],
  ['/#/files', 'file', '个人文件'],
  ['/admin/', 'gear', '管理后台'],
];

export function shellIcon(name) {
  const [height, width, path] = icons[name] || icons.info;
  return `<svg class="gp-icon" width="16" height="16" viewBox="0 0 ${width} ${height}" aria-hidden="true">${path}</svg>`;
}

export function allowedLink(href, session) {
  if (href === '/admin/') return session?.user?.role === 'admin' && !session.user.personalOnly;
  if (!session?.user?.personalOnly) return true;
  if (['/procurement/', '/warehouse/'].includes(href)) return session.capabilities?.procurement;
  return ['/#/workbench', '/#/profile', '/#/profile/repositories', '/#/files', '/links/', '/issues/'].includes(href) || href.startsWith('/#/settings/');
}

// 进入标签或窗口变窄时只滚动导航，正文与键盘焦点保持在原处。
function revealTab(nav, link) {
  if (!link || !nav.clientWidth || nav.scrollWidth <= nav.clientWidth) return;
  const row = nav.getBoundingClientRect(), tab = link.getBoundingClientRect();
  if (tab.left < row.left) nav.scrollLeft += tab.left - row.left;
  else if (tab.right > row.right) nav.scrollLeft += tab.right - row.right;
}
const tabResize = new ResizeObserver(entries => {
  for (const {target} of entries) revealTab(target, target.querySelector('a[aria-current="page"]'));
});

export function selectTabLink(nav, link) {
  const previous = nav.querySelector('a[aria-current="page"]');
  if (previous === link) return;
  previous?.removeAttribute('aria-current');
  if (link) {
    link.setAttribute('aria-current', 'page');
    tabResize.observe(nav);
    revealTab(nav, link);
  }
}

export function renderWorkspaceTabs(nav, currentHref, session) {
  nav.hidden = !session;
  if (nav.hidden) return;
  if (!nav.firstElementChild) {
    nav.innerHTML = workspaceLinks.map(([href, symbol, title]) =>
      `<a href="${href}">${shellIcon(symbol)}${title}</a>`).join('');
  }
  for (const link of nav.children) link.hidden = !allowedLink(link.getAttribute('href'), session);
  selectTabLink(nav, Array.from(nav.children).find(link => !link.hidden && link.getAttribute('href') === currentHref));
}
