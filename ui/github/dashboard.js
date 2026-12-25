/**
 * GitHub preset home dashboard view (sidebar repositories, activity feed, right-side insights).
 */

import {
  canTeam,
  empty,
  getAlbumPulls,
  getHashQuery,
  panel,
  profileHref,
  pullHref,
  recentRepos,
  translateLabel,
} from './cache.js';

function repoActor(c, r) {
  const author = r.empty
    ? r.creator?.name || r.creator?.username || r.owner
    : r.commit?.authorName || r.commit?.author || r.owner;
  const known = r.empty ? r.creator?.username : r.commit?.username;
  const body = `${c.avatar(known || r.commit?.author || author, 'large')}<strong>${c.escape(author)}</strong>`;
  return known
    ? `<a class="gh-actor" href="${profileHref(c, '', known)}">${body}</a>`
    : `<span class="gh-actor">${body}</span>`;
}

export function renderDashboard(c, cache, env = {}) {
  const win = env.window !== undefined ? env.window : globalThis.window;
  const loc = env.location !== undefined ? env.location : globalThis.location;
  const label = (v) => translateLabel(v, win);

  cache.current = c;
  const followingView = getHashQuery(loc).get('feed') === 'following';
  const user = c.session?.user || { username: 'polar-lab', name: 'polar-lab' };
  const all = recentRepos(c);
  const mine = c.onServer ? all.filter((r) => r.creator_id === user.id) : all;
  const people =
    followingView && c.onServer && canTeam(c)
      ? cache.load(c, 'request', user.username + '/following', 'profiles/' + encodeURIComponent(user.username) + '/following')
      : { data: { users: [] } };
  const followed = new Set((people.data?.users || []).map((u) => u.username));
  const requests = getAlbumPulls(c, cache);
  const open = requests.filter((p) => p.state === 'open');
  const feed = cache.feed;
  const feedItems = [];

  if (feed === 'all' || feed === 'repos') {
    for (const r of all.filter(
      (repo) =>
        !followingView ||
        followed.has(repo.empty ? repo.creator?.username : repo.commit?.username) ||
        followed.has(repo.creator?.username),
    )) {
      feedItems.push({
        date: r.updatedAt || '',
        html: `<article class="gh-feed-card"><header>${repoActor(c, r)}<span>${r.empty ? '创建了仓库' : '推送到了'} <a href="${c.repoHref(r.name)}">${c.escape(r.owner)}/${c.escape(r.name)}</a></span><small>${c.escape(r.updated)}</small></header>${panel(`<div class="gh-feed-title"><a href="${c.repoHref(r.name)}">${c.icon('repo')}${c.escape(r.owner)} / <strong>${c.escape(r.name)}</strong></a>${c.starButton(r)}</div><p>${c.escape(r.description || '')}</p>${r.empty ? '<p class="muted">暂无提交</p>' : `<div class="gh-commit-line">${c.icon('git-commit')}<a href="${c.repoHref(r.name, 'graph')}">${c.escape(r.commit?.message || '')}</a><code>${c.escape(r.commit?.hash || '')}</code></div>`}<footer><span>${c.icon('git-branch')}${c.escape(r.defaultBranch || 'main')}</span><span>${c.icon('star')} ${r.starCount || 0}</span>${r.kind === 'album' ? `<a href="/albums/?repo=${encodeURIComponent(r.name)}">打开相册 →</a>` : ''}</footer>`)}</article>`,
      });
    }
  }
  if (feed === 'all' || feed === 'issues') {
    for (const t of c.tickets.filter((item) => !followingView || followed.has(item.author)).slice(0, 12)) {
      feedItems.push({
        date: t.createdAt || t.updatedAt || '',
        html: `<article class="gh-feed-card"><header>${c.avatar(t.author, 'large')}<strong>${c.escape(t.author)}</strong><span>创建了问题，所在仓库为 <a href="${c.repoHref(t.repo)}">${c.escape(t.repo)}</a></span></header>${panel(`<div class="gh-feed-title"><a href="${c.repoHref(t.repo, 'issues')}/${t.id}">${c.icon('issue-opened')} ${c.escape(t.title)} <span class="muted">#${t.id}</span></a></div><p>${c.escape(t.body?.slice(0, 180) || '')}</p>`)}</article>`,
      });
    }
  }
  if (feed === 'all' || feed === 'pulls') {
    for (const p of requests.filter((item) => !followingView || followed.has(item.author)).slice(0, 15)) {
      feedItems.push({
        date: p.createdAt,
        html: `<article class="gh-feed-card"><header>${c.avatar(p.author, 'large')}<strong>${c.escape(p.author)}</strong><span>创建了合并请求</span><small>${p.createdAt.slice(0, 10)}</small></header>${panel(`<div class="gh-feed-title"><a href="${pullHref(c, p)}">${c.icon('git-pull-request')} ${c.escape(p.title)} #${p.number}</a><span class="label">${c.escape(label(p.state))}</span></div><p>${c.escape(p.repo)} · ${p.album ? `${p.added} 张新照片 · ${p.edited} 张整理` : `${c.escape(p.head)} → ${c.escape(p.base)}`}</p>`)}</article>`,
      });
    }
  }
  feedItems.sort((a, b) => b.date.localeCompare(a.date));

  return `<div class="gh-dashboard"><aside class="gh-dashboard-sidebar"><a class="gh-sidebar-account" href="${profileHref(c)}">${c.avatar(user.username, 'large')}<strong>${c.escape(user.name || user.username)}</strong>${c.icon('chevron-down')}</a><div class="section-head"><h2>我的仓库</h2>${c.canContribute() ? `<button class="button primary small" data-action="new-repo">${c.icon('repo')}新建</button>` : ''}</div><label class="gh-side-search"><input id="gh-side-search" class="form-input" type="search" placeholder="查找仓库…" aria-label="查找仓库"></label><div id="gh-side-repos">${
    mine
      .map(
        (r, index) =>
          `<a href="${c.repoHref(r.name)}"${index >= 7 ? ' hidden' : ''}>${c.avatar(r.owner, 'small')}<span>${c.escape(r.owner)}/${c.escape(r.name)}</span></a>`,
      )
      .join('') || '<p class="muted">尚未创建仓库。</p>'
  }</div><a class="gh-show-more" href="#/profile/repositories">查看我的全部仓库</a><section class="gh-side-section"><h2>最近动态</h2>${
    c.tickets
      .slice(0, 3)
      .map(
        (t) =>
          `<a class="gh-recent" href="${c.repoHref(t.repo, 'issues')}/${t.id}">${c.icon('issue-opened')}<span>${c.escape(t.title)}<small>${c.escape(t.repo)} #${t.id}</small></span></a>`,
      )
      .join('') || '<p class="muted">暂无动态</p>'
  }</section></aside><main class="gh-home-feed"><div class="gh-feed-head"><h1>首页</h1><label class="button gh-feed-filter">${c.icon('filter')}<select id="gh-feed-filter" aria-label="筛选动态"><option value="all">筛选</option><option value="repos"${feed === 'repos' ? ' selected' : ''}>仓库</option><option value="issues"${feed === 'issues' ? ' selected' : ''}>问题</option><option value="pulls"${feed === 'pulls' ? ' selected' : ''}>合并请求</option></select></label></div><nav class="gh-home-tabs" aria-label="动态列表"><a href="#/" ${!followingView ? 'aria-current="page"' : ''}>为你推荐</a><a href="#/?feed=following" ${followingView ? 'aria-current="page"' : ''}>我的关注</a></nav><div class="gh-feed-items">${people.loading ? '<p class="gh-loading" role="status">正在加载动态…</p>' : people.error ? panel(empty(c, '无法加载动态', people.error)) : feedItems.map((f) => f.html).join('') || panel(empty(c, followingView ? '关注的人暂无新动态' : '暂无动态', ''))}</div><footer class="gh-site-foot"><img src="/assets/gitpolar-logo.png" width="24" height="24" alt="">© 2026 gitpolar <a href="#/settings/appearance">外观</a><a href="#/repos">仓库</a></footer></main><aside class="gh-dashboard-right"><section class="gh-right-box"><h2>最近更改</h2><ul class="gh-change-timeline">${
    all
      .slice(0, 5)
      .map(
        (r) =>
          `<li><time>${c.escape(r.updated)}</time><a href="${c.repoHref(r.name, 'graph')}">${c.escape(r.commit?.message || r.name)}</a><small>${c.escape(r.name)}</small></li>`,
      )
      .join('') || '<li>暂无更改</li>'
  }</ul></section><section class="gh-right-box"><h2>${canTeam(c) ? '团队工作区' : '我的工作区'}</h2><div class="gh-workspace-counts"><a href="#/repos"><strong>${c.repos.length}</strong> 个仓库</a><a href="#/issues"><strong>${c.tickets.filter((t) => t.state === 'open').length}</strong> 个未关闭的问题</a><a href="#/pulls"><strong>${open.length}</strong> 合并请求</a></div></section><section class="gh-right-box"><h2>浏览仓库</h2>${all
    .filter((r) => !r.starred && r.creator_id !== user.id)
    .sort((a, b) => (b.starCount || 0) - (a.starCount || 0))
    .slice(0, 3)
    .map(
      (r) =>
        `<div class="gh-explore-repo"><a href="${c.repoHref(r.name)}">${c.escape(r.owner)}/${c.escape(r.name)}</a><p>${c.escape(r.description || '')}</p><small>${c.icon('star')} ${r.starCount || 0} · ${c.escape(label(r.language) || '文件')}</small></div>`,
    )
    .join('') || '<p class="muted">暂无更多可浏览的仓库</p>'}</section></aside></div>`;
}
