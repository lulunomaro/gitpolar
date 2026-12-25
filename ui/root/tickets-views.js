/**
 * Workspace dashboard, personal files workbench, and classic Issue/PR ticket views.
 */

import { esc } from '../core/escape.js';
import { languageBadge, starButton } from './nav.js';
import { REPO_TABS, formatBytes, icon } from './store.js';

export function personalFiles(store) {
  if (!store.workbench) {
    return `<p class="workspace-empty">${esc(store.backendError || '正在读取个人文件…')}</p>`;
  }
  const rows = store.workbench.files.map(
    (file) =>
      `<li><a href="/api/workbench/files/${encodeURIComponent(file.id)}" download>${esc(file.path)}</a><small>${esc(formatBytes(file.size))}</small></li>`,
  );
  return `<section class="personal-files" aria-label="我的文件"><header><h2>我的文件</h2><div class="private-file-actions">
    <button class="button primary" data-action="upload-personal-file" ${store.uploadingFiles ? 'disabled' : ''}>上传文件</button>
    <button class="button" data-action="upload-personal-folder" ${store.uploadingFiles ? 'disabled' : ''}>上传文件夹</button></div></header>
    <input id="personal-file" type="file" multiple hidden><input id="personal-folder" type="file" webkitdirectory multiple hidden>
    <p id="personal-progress" role="status"></p>
    ${rows.length ? `<ul>${rows.join('')}</ul>` : '<p class="muted">暂无个人文件</p>'}</section>`;
}

export function personalDashboard(store) {
  const name = esc(store.session.user.name || store.session.user.username);
  const team = store.session.user.personalOnly ? '' : '<a class="button" href="#/">团队首页</a>';
  return `<section class="home-main private-home" aria-labelledby="workbench-title">
    <header class="workspace-pane-head"><h1 id="workbench-title">${name}的工作台</h1>
    ${team ? `<nav class="private-file-actions" aria-label="工作台快捷入口">${team}</nav>` : ''}</header>${personalFiles(store)}</section>`;
}

export async function uploadPersonalFiles(store, selected, { render, refreshLive, notify }) {
  if (store.uploadingFiles || !selected?.length || !store.workbench) return;
  const existing = new Map(store.workbench.files.map((file) => [file.path, file.id]));
  const files = Array.from(selected, (file) => ({
    file,
    path: (file.webkitRelativePath || file.name).normalize('NFC'),
  }));
  const duplicates = files.filter((item) => existing.has(item.path)).length;
  if (duplicates && !window.confirm(`覆盖工作台中的 ${duplicates} 个同名文件？`)) return;
  const owner = store.session.user.id;
  store.uploadingFiles = true;
  render();
  let completed = 0;
  try {
    for (const { file, path } of files) {
      const progress = document.querySelector('#personal-progress');
      if (progress) progress.textContent = `正在上传 ${completed + 1}/${files.length} · ${path}`;
      const headers = { 'X-Gitpolar-Workspace': String(owner) };
      if (existing.has(path)) headers['If-Match'] = '"' + existing.get(path) + '"';
      else headers['If-None-Match'] = '*';
      const response = await fetch('/api/workbench/files?' + new URLSearchParams({ path }), {
        method: 'PUT',
        headers,
        body: file,
        credentials: 'same-origin',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '上传失败，请重试。');
      existing.set(path, result.id);
      completed++;
    }
    notify(`已保存 ${completed} 个个人文件`);
  } catch (error) {
    notify(`已保存 ${completed}/${files.length} 个文件。${error.message}`);
  } finally {
    store.uploadingFiles = false;
    await refreshLive({ force: true });
  }
}

export function sidebarRepos(store, items) {
  return (
    items
      .slice(0, 12)
      .map(
        (repo) => `<a class="sidebar-repo" href="${store.repoHref(repo.name)}">
    <span class="repo-tile">${icon('repo', 19)}</span><span class="repo-row-text"><strong>${esc(repo.name)}</strong><small>${esc(repo.description || repo.defaultBranch || '')}</small></span></a>`,
      )
      .join('') || '<p class="workspace-list-empty">没有匹配的仓库</p>'
  );
}

export function liveFeedCard(store, repo) {
  return `<article class="feed-card"><div class="feed-card-header">${store.avatar(repo.commit.author || store.session.namespace, 'large')}<div><p><strong>${esc(repo.commit.authorName || repo.commit.author || store.session.namespace)}</strong> ${repo.empty ? 'created' : '推送到了'} <strong>${esc(repo.owner)}/${esc(repo.name)}</strong></p><time>${esc(repo.updated)}</time></div></div><div class="feed-repo"><div class="feed-repo-heading"><a href="${store.repoHref(repo.name)}">${esc(repo.owner)} / ${esc(repo.name)}</a>${starButton(store, repo)}</div><p>${esc(repo.description)}</p><div class="repo-metadata"><span>${icon('git-branch')}${esc(repo.defaultBranch)}</span><span class="mono">${esc(repo.commit.hash)}</span></div><div class="feed-ticket">${icon('git-commit')}<a href="${store.repoHref(repo.name)}">${esc(repo.commit.message)}</a></div></div></article>`;
}

export function feedCard(store, event) {
  const ticket = store.tickets.find((t) => t.repo === event.repo && t.kind === event.kind && t.id === event.id);
  const repo = store.repos.find((r) => r.name === event.repo);
  if (!ticket || !repo) return '';
  const verb =
    event.kind === 'issues'
      ? '创建了问题，所在仓库为'
      : ticket.state === 'closed'
        ? '合并了请求，所在仓库为'
        : '创建了合并请求，所在仓库为';
  return `<article class="feed-card">
    <div class="feed-card-header">${store.avatar(ticket.author, 'large')}<div><p><strong>${esc(ticket.author)}</strong> ${verb} <strong>${store.namespaceLabel()}/${esc(repo.name)}</strong></p><time>${esc(ticket.updated)}</time></div><button class="button icon-button ghost" data-action="share" data-repo="${esc(repo.name)}" aria-label="分享 ${esc(repo.name)}">${icon('kebab-horizontal')}</button></div>
    <div class="feed-repo"><div class="feed-repo-heading"><a href="${store.repoHref(repo.name)}">${store.namespaceLabel()} / ${esc(repo.name)}</a>${starButton(store, repo)}</div><p>${esc(repo.description)}</p><div class="repo-metadata">${languageBadge(repo)}<span>${icon('git-branch')}main</span></div>
      <div class="feed-ticket">${icon(ticket.kind === 'issues' ? 'issue-opened' : 'git-pull-request')}<div><a href="${store.ticketHref(ticket)}">${esc(ticket.title)} <span class="muted">#${ticket.id}</span></a><p>${esc(ticket.body.slice(0, 75))}</p></div></div>
    </div>
  </article>`;
}

export function dashboard(store) {
  const canCreate = store.canContribute();
  const personalRepos = store.workbenchRepos();
  const events = store.onServer
    ? store.tickets.filter((ticket) => ticket.author === store.session.user.username)
    : store.activity;
  const cards = events
    .filter((item) => store.feedKind === 'all' || item.kind === store.feedKind)
    .map((item) => feedCard(store, item));
  if (store.onServer && store.feedKind === 'all') {
    const followedRepos = store.repos.filter(
      (repo) => repo.creator_id === store.session.user.id || repo.starred || repo.watched || store.pinned.includes(repo.name),
    );
    cards.push(...followedRepos.map((repo) => liveFeedCard(store, repo)));
  }
  const heading = store.onServer ? esc(store.session.user.name || store.session.user.username) + '的工作台' : '工作区动态';
  if (store.session?.user?.personalOnly) {
    return `<section class="home-main private-home" aria-labelledby="workbench-title"><header class="workspace-pane-head"><h1 id="workbench-title">${heading}</h1>${store.session.capabilities?.procurement ? '<a class="button" href="/procurement/">采购申请与待办</a>' : ''}</header>${personalFiles(store)}</section>`;
  }
  const emptyFeed = store.repos.length
    ? '<p class="workspace-empty">暂无动态</p>'
    : `<div class="workspace-empty">${icon('repo', 32)}<h3>暂无代码仓库</h3>${canCreate ? '<button class="button primary" data-action="new-repo">创建第一个仓库</button>' : ''}</div>`;
  return `<div class="home-layout">
    <aside class="home-sidebar" aria-label="代码仓库">
      <header class="workspace-pane-head"><h1>${store.onServer ? '我的仓库' : '代码仓库'}</h1>${canCreate ? `<button type="button" class="button icon-button ghost" data-action="new-repo" aria-label="新建仓库" title="新建仓库">${icon('plus')}</button>` : ''}</header>
      <label class="workspace-list-search">${icon('search')}<input id="sidebar-search" type="search" aria-label="筛选仓库" placeholder="筛选仓库"></label>
      <div class="workspace-repos" id="sidebar-repos">${sidebarRepos(store, personalRepos)}</div>
      <a class="sidebar-more" href="${store.onServer ? '#/profile/repositories' : '#/repos'}">${store.onServer ? '查看我的全部仓库' : '查看全部仓库'} ${icon('chevron-right', 14)}</a>
    </aside>
    <section class="home-main" aria-labelledby="workbench-title">
      <header class="workspace-pane-head"><h2 id="workbench-title">${heading}</h2><button class="button small" data-action="feed-filter">${icon('filter')}筛选${store.feedKind === 'all' ? '' : ' · 1'}</button></header>
      ${store.workbench ? personalFiles(store) : ''}
      <div class="workspace-timeline" id="activity-feed">${cards.join('') || emptyFeed}</div>
    </section>
  </div>`;
}

export function ticketRows(store, items) {
  return (
    items
      .map(
        (t) =>
          `<li class="ticket-item"><a class="ticket-row${t.state === 'closed' ? ' is-closed' : ''}" href="${store.ticketHref(t)}">${icon(t.kind === 'issues' ? (t.state === 'closed' ? 'issue-closed' : 'issue-opened') : t.state === 'closed' ? 'git-merge' : 'git-pull-request')}<div><strong class="ticket-title">${esc(t.title)}</strong>${!store.onServer && t.id === 23 ? '<span class="issue-label">缺陷</span>' : ''}<div class="ticket-meta">${esc(t.repo)} #${t.id} · 由 ${esc(t.author)} 于${esc(t.updated)}创建</div></div><span class="ticket-comments">${icon('comment')}0</span></a></li>`,
      )
      .join('') || '<li class="empty">没有符合搜索条件的结果。</li>'
  );
}

export function ticketPage(store, kind, repoName = '', { githubApp, getGithubContext } = {}) {
  if (store.onServer && kind === 'issues' && githubApp?.isGithub()) {
    return githubApp.issuePage(getGithubContext(), repoName);
  }
  if (store.onServer && kind === 'pulls' && githubApp) {
    return githubApp.pullPage(getGithubContext(), repoName);
  }
  const items = store.tickets.filter((t) => t.kind === kind && (!repoName || t.repo === repoName));
  const open = items.filter((t) => t.state === 'open').length;
  const closed = items.length - open;
  return `${repoName ? '' : `<header class="page-head"><h1>${REPO_TABS[kind][0]}</h1></header>`}
    <section id="ticket-section" data-kind="${kind}" data-repo="${esc(repoName)}">
      <div class="filters"><input type="search" class="form-input" id="ticket-filter" aria-label="搜索${kind === 'issues' ? '问题' : '合并请求'}" placeholder="搜索全部${kind === 'issues' ? '问题' : '合并请求'}…"><button class="button primary" data-action="${kind === 'issues' ? 'new-issue' : 'compare'}" data-repo="${esc(repoName || store.repos[0]?.name || '')}">${kind === 'issues' ? '新建问题' : '新建合并请求'}</button></div>
      <div class="panel"><header class="ticket-header"><div class="ticket-states"><button class="ticket-state${store.ticketState === 'open' ? ' active' : ''}" data-action="ticket-state" data-state="open">${icon(kind === 'issues' ? 'issue-opened' : 'git-pull-request')}${open} 个未关闭</button><button class="ticket-state${store.ticketState === 'closed' ? ' active' : ''}" data-action="ticket-state" data-state="closed">${icon('check')}${closed} 个已关闭</button></div><span class="muted">最新优先</span></header><ul class="list" id="ticket-results">${ticketRows(store, items.filter((t) => t.state === store.ticketState))}</ul></div>
    </section>`;
}

export function filterTickets(store) {
  const section = document.querySelector('#ticket-section');
  if (!section) return;
  const { repo, kind } = section.dataset;
  const needle = document.querySelector('#ticket-filter').value.toLowerCase();
  const matched = store.tickets.filter(
    (t) =>
      t.kind === kind &&
      (!repo || t.repo === repo) &&
      t.state === store.ticketState &&
      `${t.title} #${t.id} ${t.repo}`.toLowerCase().includes(needle),
  );
  document.querySelector('#ticket-results').innerHTML = ticketRows(store, matched);
  section.querySelectorAll('.ticket-state').forEach((button) =>
    button.classList.toggle('active', button.dataset.state === store.ticketState),
  );
}

export function ticketDetail(store, ticket) {
  const closed = ticket.state === 'closed';
  return `<h1 class="detail-title">${esc(ticket.title)} <span>#${ticket.id}</span></h1><div class="detail-meta"><span class="state-pill${closed ? ' closed' : ''}">${icon(closed ? 'check' : 'issue-opened')}${closed ? (ticket.kind === 'pulls' ? '已合并' : '已关闭') : '未关闭'}</span><span><strong>${esc(ticket.author)}</strong> 于${esc(ticket.updated)}创建了此${ticket.kind === 'issues' ? '问题' : '合并请求'} · 0 条评论</span></div>
    <div class="comment-layout">${store.avatar(ticket.author, 'large')}<article class="comment-box"><header class="comment-heading"><strong>${esc(ticket.author)}</strong> 于${esc(ticket.updated)}评论</header><div class="comment-content">${esc(ticket.body)}</div>${ticket.branch ? `<div class="comment-content"><a class="button small" href="${store.repoHref(ticket.repo, 'code', ticket.branch)}">${icon('git-branch')}${esc(ticket.branch)}</a></div>` : ''}</article>
    <aside class="detail-side"><div><h3>负责人</h3>尚未指派</div><div><h3>标签</h3>${!store.onServer && ticket.id === 23 ? '<span class="issue-label">缺陷</span>' : '暂无'}</div><div><h3>项目</h3>暂无</div><div><h3>里程碑</h3>未设置里程碑</div><div><h3>开发</h3>${ticket.branch ? esc(ticket.branch) : '暂无分支或合并请求'}</div></aside></div>`;
}
