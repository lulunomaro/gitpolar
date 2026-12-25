/**
 * Root shell navigation chrome, theme application, account badge, and shared UI primitives.
 * Uses ../icons.js (via ./store.js) and ../core/escape.js — zero duplicated icon or avatar code.
 */

import { esc } from '../core/escape.js';
import { renderWorkspaceTabs } from '../navigation.js';
import {
  GITPOLAR_LOGO,
  REPO_TABS,
  ROOT_PAGES,
  icon,
  labelFor,
  parseRoute,
} from './store.js';

const navigationMarkup = new WeakMap();

function updateNavMarkup(node, markup) {
  if (!node) return;
  if (navigationMarkup.get(node) !== markup) {
    node.innerHTML = markup;
    navigationMarkup.set(node, markup);
  }
}

export function hydrateShell(store, doc = globalThis.document) {
  if (!doc) return;
  doc.querySelectorAll('[data-icon]').forEach((el) => {
    el.outerHTML = icon(el.dataset.icon, Number(el.dataset.size || 16));
  });
  const accountAvatar = doc.querySelector('#account-avatar');
  if (accountAvatar) {
    accountAvatar.innerHTML = store.avatar('polar-lab', 'large');
  }
}

export function applyTheme(store, isGithub, { win = globalThis.window, doc = globalThis.document } = {}) {
  if (!doc) return;
  if (win?.GitpolarAppearance) {
    store.theme = win.GitpolarAppearance.getTheme();
  }
  doc.documentElement.dataset.theme = store.theme;
  const meta = doc.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.content = isGithub() ? (store.theme === 'dark' ? '#010409' : '#f6f8fa') : '#465069';
  }
}

export function updateAccount(store, doc = globalThis.document) {
  if (!doc) return;
  const user = store.session?.user;
  const createTrigger = doc.querySelector('.create-trigger');
  if (createTrigger) createTrigger.hidden = !store.canContribute();
  doc.body.classList.toggle('personal-only', Boolean(user?.personalOnly));
  const localBadge = doc.querySelector('.drawer-footer .local-badge');
  if (localBadge) localBadge.textContent = 'NAS Git + LFS';
  const avatarName = user?.username || user?.login || 'polar-lab';
  const nextAvatarKey = store.avatarKey(avatarName);
  const avatarEl = doc.querySelector('#account-avatar');
  if (avatarEl && avatarEl.dataset.avatarKey !== nextAvatarKey) {
    avatarEl.innerHTML = store.avatar(avatarName, 'large');
    avatarEl.dataset.avatarKey = nextAvatarKey;
  }
  const accountTrigger = doc.querySelector('.account-trigger');
  if (accountTrigger) {
    accountTrigger.setAttribute(
      'aria-label',
      user ? `gitpolar 账号 ${user.name || user.username || user.login}` : '打开用户菜单',
    );
  }
}

export function empty(title, text = '', symbol = 'repo') {
  return `<div class="panel empty">${icon(symbol, 32)}<h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}</div>`;
}

export function footer(store) {
  return `<footer class="footer"><img class="site-logo" src="${GITPOLAR_LOGO}" width="24" height="24" alt=""><span>© 2026 gitpolar</span><a href="#/repos">仓库</a><a href="${store.onServer ? '/issues/' : '#/issues'}">Issue</a>${store.onServer ? '<a href="/tasks/">任务</a>' : ''}<span>${store.onServer ? 'NAS Git + LFS' : '本地 HTML 预览'}</span></footer>`;
}

export function languageBadge(repo) {
  return `<span><i class="language-dot lang-${String(repo.language || '').toLowerCase()}" aria-hidden="true"></i>${esc(labelFor(repo.language))}</span>`;
}

export function starButton(store, repo, small = true) {
  const active = store.starred.includes(repo.name);
  return `<button type="button" class="button${small ? ' small' : ''}" data-action="star" data-repo="${esc(repo.name)}" aria-pressed="${active}" aria-label="${active ? '取消收藏' : '收藏'} ${esc(repo.name)}">${icon(active ? 'star-fill' : 'star')}${active ? '已收藏' : '收藏'}</button>`;
}

export function renderNav(store, { repo, tab, page, githubApp, getGithubContext, doc = globalThis.document } = {}) {
  if (!doc) return;
  const sections = store.session?.user?.personalOnly ? [ROOT_PAGES[0], ROOT_PAGES[2]] : ROOT_PAGES;
  const github = Boolean(githubApp?.isGithub());
  const homePage = store.session?.capabilities?.personalWorkbench ? 'workbench' : 'home';
  const links = sections
    .map(([key, label, symbol]) => {
      if (key === 'issues' && store.onServer) {
        return `<a href="/issues/">${icon(symbol)}Issue</a>`;
      }
      const target = key === 'home' ? homePage : key;
      const caption = github ? ({ home: '工作台', repos: '仓库', issues: 'Issue', pulls: '合并请求' }[key] || label) : label;
      return `<a href="#/${target === 'home' ? '' : target}"${target === page ? ' aria-current="page"' : ''}>${icon(symbol)}${caption}</a>`;
    })
    .join('');

  const purchasing =
    store.onServer && store.session?.user
      ? `<a href="/tasks/">${icon('tasklist')}任务</a><a href="/exams/">${icon('shield-check')}在线考试</a><a href="/homework/">${icon('pencil')}作业</a><a href="/dev-issues/">${icon('light-bulb')}开发问题汇总</a><a href="/notifications/">${icon('inbox')}通知</a><a href="/procurement/">${icon('project')}采购</a><a href="/warehouse/">${icon('inbox')}入库管理</a>`
      : '';
  const tools =
    store.onServer && !store.session?.user?.personalOnly
      ? `<a href="/albums/">${icon('book')}活动相册</a><a href="/firmware/">${icon('terminal')}上位机</a>${store.canOpenAdmin() ? `<a href="/admin/">${icon('gear')}管理后台</a>` : ''}`
      : '';
  const personalLinks = `<a href="#/profile">${icon('person')}我的个人资料</a><a href="#/files">${icon('file')}个人文件</a>`;
  const utilities = store.onServer
    ? (store.session?.user?.personalOnly ? '' : `<a href="/serial/">${icon('graph')}standrobot串口</a>`) +
      `<a href="/links/">${icon('globe')}网址导航</a>`
    : '';

  doc.querySelectorAll('.workspace-nav, .drawer-nav').forEach((nav) =>
    updateNavMarkup(nav, links + personalLinks + purchasing + tools + utilities),
  );
  const settingsLink = `<a href="#/settings"${page === 'settings' ? ' aria-current="page"' : ''}>${icon('gear')}设置</a>`;
  doc.querySelectorAll('.workspace-settings-nav, .drawer-settings-nav').forEach((nav) =>
    updateNavMarkup(nav, settingsLink),
  );
  renderWorkspaceTabs(doc.querySelector('.gp-workspace-tabs'), '/#/' + page, store.session);

  const topNav = doc.querySelector('#top-nav');
  if (topNav) {
    topNav.hidden = !repo;
    updateNavMarkup(
      topNav,
      repo
        ? Object.entries(REPO_TABS)
            .map(([key, [label, symbol]]) => {
              const count =
                github && key === 'pulls'
                  ? githubApp.pullCount(getGithubContext(), repo)
                  : ['issues', 'pulls'].includes(key)
                    ? store.tickets.filter((t) => t.repo === repo.name && t.kind === key && t.state === 'open').length
                    : null;
              return `<a href="${store.repoHref(repo.name, key)}" data-repo-nav="${key}">${icon(symbol)}${github && key === 'security' ? '安全与质量' : label}${count > 0 ? `<span class="count">${count}</span>` : ''}</a>`;
            })
            .join('')
        : '',
    );
    const current = topNav.querySelector('[aria-current]');
    const next = repo && Object.hasOwn(REPO_TABS, tab) ? topNav.querySelector(`[data-repo-nav="${tab}"]`) : null;
    if (next !== current) {
      current?.removeAttribute('aria-current');
      next?.setAttribute('aria-current', 'page');
    }
  }

  updateNavMarkup(
    doc.querySelector('#pinned-nav'),
    store.repos
      .filter((r) => store.pinned.includes(r.name))
      .map((r) => `<a href="${store.repoHref(r.name)}">${store.avatar('polar-lab', 'small org')}${store.namespaceLabel()}/${esc(r.name)}</a>`)
      .join(''),
  );
  updateNavMarkup(
    doc.querySelector('#crumb'),
    repo
      ? `<a class="owner-crumb" href="#/repos">${store.namespaceLabel()}</a><span class="slash" aria-hidden="true">/</span><span>${esc(repo.name)}</span>`
      : `<span>${({ profile: '个人资料', users: parseRoute().parts[1], settings: '设置', files: '个人文件' }[page]) || (github && page === 'home' ? '工作台' : ROOT_PAGES.find((p) => p[0] === page)?.[1] ?? '工作台')}</span>`,
  );
}
