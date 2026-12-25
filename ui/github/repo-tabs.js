/**
 * GitHub preset repository tabs: Issues list, Pull Requests list, Wiki/Insights overview, and Personal Files.
 */

import {
  canTeam,
  empty,
  getAlbumPulls,
  getHashQuery,
  panel,
  profileHref,
  pullHref,
  translateLabel,
} from './cache.js';

const queryFields = [
  ['is', '类型', { issue: '问题', pr: '合并请求', open: '未关闭', closed: '已关闭', merged: '已合并' }],
  ['state', '状态', { open: '未关闭', closed: '已关闭', merged: '已合并' }],
  ['author', '作者', { '@me': '我' }],
  ['assignee', '负责人', { '@me': '我' }],
  ['label', '标签', {}],
  ['created', '创建时间', { '>week': '近一周' }],
  ['sort', '排序', { 'created-desc': '最新优先', 'created-asc': '最早优先' }],
];

// URL preserves canonical query syntax; search input accepts both Chinese and English qualifiers.
export function queryText(query, chinese) {
  return String(query ?? '').replace(/([^\s:：]+)[:：]([^\s]+)/g, (token, name, value) => {
    const field = queryFields.find(([key, caption]) => name === key || name === caption);
    if (!field) return token;
    const [key, caption, values] = field;
    const choice = Object.entries(values).find(([id, text]) => value === id || value === text);
    return chinese ? caption + '：' + (choice?.[1] ?? value) : key + ':' + (choice?.[0] ?? value);
  });
}

function listQuery(kind, repoName = '', loc = globalThis.location) {
  const params = getHashQuery(loc);
  const q = params.has('q') ? queryText(params.get('q'), false) : `is:${kind === 'issues' ? 'issue' : 'pr'} state:open`;
  const parts = q.trim().split(/\s+/).filter(Boolean);
  const state = parts.find((t) => /^(state|is):(open|closed|merged)$/.test(t))?.split(':')[1] || '';
  const author = parts.find((t) => t.startsWith('author:'))?.slice(7);
  const assignee = parts.find((t) => t.startsWith('assignee:'))?.slice(9);
  const label = parts.find((t) => t.startsWith('label:'))?.slice(6);
  const sort = parts.find((t) => t.startsWith('sort:'))?.slice(5) || 'created-desc';
  const terms = parts
    .filter((t) => !/^(is|state|author|assignee|label|sort|created):/.test(t))
    .map((t) => t.toLowerCase());
  const href = repoName ? '#/repos/' + encodeURIComponent(repoName) + '/' + kind : '#/' + kind;
  const link = (token, value) => {
    const next = parts.filter(
      (t) => !t.startsWith(token + ':') && !(token === 'state' && /^is:(open|closed|merged)$/.test(t)),
    );
    if (value) next.push(token + ':' + value);
    return (
      href +
      '?' +
      new URLSearchParams({
        q: next.join(' '),
        ...(params.get('density') === 'compact' ? { density: 'compact' } : {}),
      })
    );
  };
  return {
    q,
    state,
    author,
    assignee,
    label,
    sort,
    terms,
    href,
    link,
    compact: params.get('density') === 'compact',
    recent: parts.includes('created:>week'),
  };
}

export function renderIssuePage(c, cache, repoName = '', env = {}) {
  const loc = env.location !== undefined ? env.location : globalThis.location;
  cache.current = c;
  const query = listQuery('issues', repoName, loc);
  const me = c.session?.user?.username;
  const items = c.tickets.filter((t) => t.kind === 'issues' && (!repoName || t.repo === repoName));
  const author = query.author === '@me' ? me : query.author;
  const filtered = items.filter(
    (t) =>
      (!query.state || t.state === query.state) &&
      (!author || t.author === author) &&
      (!query.assignee || t.assignees?.includes(query.assignee === '@me' ? me : query.assignee)) &&
      (!query.label || t.labels?.some((l) => l.toLowerCase() === query.label.toLowerCase())) &&
      (!query.recent || new Date(t.updatedAt || t.createdAt) >= Date.now() - 7 * 86400000) &&
      query.terms.every((word) => `${t.title} #${t.id} ${t.repo}`.toLowerCase().includes(word)),
  );
  filtered.sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || '') * (query.sort === 'created-asc' ? 1 : -1));
  const count = (state) => items.filter((t) => t.state === state).length;
  const authors = Array.from(new Set(items.map((t) => t.author))).sort();
  const authorMenu = `<details class="gh-list-filter"><summary>作者 ${c.icon('chevron-down', 12)}</summary><nav aria-label="按作者筛选"><a href="${c.escape(query.link('author', ''))}">所有人</a>${authors.map((name) => `<a href="${c.escape(query.link('author', name))}">${c.avatar(name, 'small')}${c.escape(name)}</a>`).join('')}</nav></details>`;
  const created = query.href + '?' + new URLSearchParams({ q: 'is:issue state:open author:@me' });
  const recent = query.href + '?' + new URLSearchParams({ q: 'is:issue created:>week sort:created-desc' });

  return `<div class="gh-issues-layout"><aside class="gh-issue-sidebar"><nav aria-label="问题筛选条件"><a href="${query.href}" ${!query.author && !query.assignee && !query.recent ? 'aria-current="page"' : ''}>${c.icon('issue-opened')}问题</a><a href="${created}" ${query.author === '@me' ? 'aria-current="page"' : ''}>${c.icon('person')}我创建的</a><a href="${query.href}?q=is%3Aissue%20state%3Aopen%20assignee%3A%40me" ${query.assignee === '@me' ? 'aria-current="page"' : ''}>${c.icon('check-circle')}指派给我</a><a href="${recent}" ${query.recent ? 'aria-current="page"' : ''}>${c.icon('history')}最近动态</a>${c.onServer ? `<a href="/issues/${repoName ? '#list?repo=' + encodeURIComponent(repoName) : ''}">${c.icon('globe')}独立 Issue 中心</a>` : ''}</nav>${repoName ? `<hr><nav>${[['projects', 'project', '项目'], ['wiki', 'book', '文档']].map(([key, symbol, title]) => `<a href="${c.repoHref(repoName, key)}">${c.icon(symbol)}${title}</a>`).join('')}</nav>` : ''}</aside><section class="gh-issues-main"><header class="gh-feed-head"><h1>问题</h1>${c.repos.length && c.session?.user ? `<button class="button primary" data-action="new-issue" data-repo="${c.escape(repoName)}">新建问题</button>` : ''}</header><form id="gh-list-search" class="gh-list-search" data-href="${query.href}"><input class="form-input" type="search" name="q" aria-label="搜索问题" value="${c.escape(queryText(query.q, true))}"><button class="button" type="submit" aria-label="搜索问题">${c.icon('search')}</button></form><section class="gh-box${query.compact ? ' gh-compact-list' : ''}"><header class="gh-list-controls"><nav aria-label="按状态筛选问题"><a href="${c.escape(query.link('state', 'open'))}" ${query.state === 'open' ? 'aria-current="page"' : ''}>未关闭 <span class="count">${count('open')}</span></a><a href="${c.escape(query.link('state', 'closed'))}" ${query.state === 'closed' ? 'aria-current="page"' : ''}>已关闭 <span class="count">${count('closed')}</span></a></nav><div>${authorMenu}<label class="gh-list-sort">排序<select id="gh-list-sort" aria-label="问题排序"><option value="created-desc"${query.sort !== 'created-asc' ? ' selected' : ''}>最新优先</option><option value="created-asc"${query.sort === 'created-asc' ? ' selected' : ''}>最早优先</option></select></label><a class="gh-density" aria-label="${query.compact ? '宽松' : '紧凑'}显示密度" href="${c.escape(query.href + '?' + new URLSearchParams({ q: query.q, density: query.compact ? 'comfortable' : 'compact' }))}">${c.icon('three-bars')}</a></div></header><ul class="list gh-issue-list" aria-label="问题">${filtered.map((t) => `<li><span class="gh-issue-symbol ${t.state}">${c.icon(t.state === 'closed' ? 'issue-closed' : 'issue-opened', 16)}</span><div><h2><a href="${c.repoHref(t.repo, 'issues')}/${t.id}">${c.escape(t.title)}</a> ${(t.labels || []).map((l) => `<a class="label" href="${c.escape(query.link('label', l))}">${c.escape(l)}</a>`).join(' ')}</h2><p>${repoName ? '' : c.escape(t.repo)}#${t.id} · <a href="${profileHref(c, '', t.author)}">${c.escape(t.author)}</a> 创建于${c.escape(t.updated)}</p></div></li>`).join('') || `<li class="gh-list-empty">${empty(c, '未找到结果', '', 'issue-opened')}</li>`}</ul></section></section></div>`;
}

export function renderPullPage(c, cache, repoName = '', env = {}) {
  const win = env.window !== undefined ? env.window : globalThis.window;
  const loc = env.location !== undefined ? env.location : globalThis.location;
  const label = (v) => translateLabel(v, win);

  cache.current = c;
  const repo = c.repos.find((r) => r.name === repoName);
  const requests = getAlbumPulls(c, cache).filter((p) => !repoName || p.repo === repoName);
  const query = listQuery('pulls', repoName, loc);
  const author = query.author === '@me' ? c.session?.user?.username : query.author;
  const filtered = requests.filter(
    (p) =>
      (!query.state || (query.state === 'closed' ? p.state !== 'open' : p.state === query.state)) &&
      (!author || p.author === author) &&
      query.terms.every((word) => `${p.title} ${p.repo} #${p.number}`.toLowerCase().includes(word)),
  );
  return `<div class="gh-pulls-page"><header class="gh-feed-head"><h1>合并请求</h1>${repo?.kind === 'album' ? `<a class="button primary" href="/albums/?repo=${encodeURIComponent(repoName)}#/pulls">相册投稿</a>` : c.canContribute() ? (repo ? `<a class="button primary" href="${c.repoHref(repo.name, 'pulls')}/new">新建合并请求</a>` : `<details class="gh-list-filter"><summary class="button primary">新建合并请求</summary><nav>${c.repos.map((r) => `<a href="${r.kind === 'album' ? '/albums/?repo=' + encodeURIComponent(r.name) + '#/pulls' : c.repoHref(r.name, 'pulls') + '/new'}">${c.escape(r.name)}</a>`).join('')}</nav></details>`) : ''}</header><form id="gh-list-search" class="gh-list-search" data-href="${query.href}"><input class="form-input" type="search" name="q" aria-label="搜索合并请求" value="${c.escape(queryText(query.q, true))}"><button class="button" type="submit" aria-label="搜索合并请求">${c.icon('search')}</button></form>${panel(`<header class="gh-list-controls"><nav aria-label="按状态筛选合并请求"><a href="${c.escape(query.link('state', 'open'))}" ${query.state === 'open' ? 'aria-current="page"' : ''}>${c.icon('git-pull-request')} ${requests.filter((p) => p.state === 'open').length} 个未关闭</a><a href="${c.escape(query.link('state', 'closed'))}" ${query.state === 'closed' ? 'aria-current="page"' : ''}>${requests.filter((p) => p.state !== 'open').length} 个已关闭</a></nav></header>${filtered.length ? filtered.map((p) => `<a class="gh-pull-row" href="${pullHref(c, p)}"><span class="gh-pull-symbol ${p.state}">${c.icon(p.state === 'merged' ? 'git-merge' : 'git-pull-request', 20)}</span><span><strong>${c.escape(p.title)}</strong><small>${c.escape(p.repo)} #${p.number} · ${c.escape(p.author)} · ${p.createdAt.slice(0, 10)}</small></span><span class="label">${c.escape(label(p.state))}</span></a>`).join('') : empty(c, '没有符合条件的合并请求', '', 'git-pull-request')}`)}</div>`;
}

export function renderRepositoryOverview(c, cache, repo, tab) {
  cache.current = c;
  const ref = repo.defaultBranch;
  if (repo.empty) return empty(c, '仓库为空', '');
  const result = cache.load(
    c,
    'request',
    'files:' + repo.name + ':' + repo.commit.oid,
    'repos/' + repo.name + '/files?' + new URLSearchParams({ ref }),
  );
  if (result.loading) return '<p class="gh-loading" role="status">正在加载仓库…</p>';
  if (result.error) return panel(empty(c, '无法加载仓库', result.error));
  const files = result.data.files;
  const fileLink = (path) => c.repoHref(repo.name, 'code', ref, path);
  if (tab === 'wiki') {
    return `<header class="page-head"><h1>文档</h1></header>${panel(`<div class="markdown"><h2>${c.escape(repo.name)}</h2><p>${c.escape(repo.description)}</p><ul>${files.filter((f) => /\.md$/i.test(f.path)).map((f) => `<li><a href="${c.escape(fileLink(f.path))}">${c.escape(f.path)}</a></li>`).join('') || '<li>尚未提交 Markdown 文档。</li>'}</ul></div>`)}`;
  }
  const issues = c.tickets.filter((t) => t.repo === repo.name);
  return `<header class="page-head"><h1>活跃度</h1></header><div class="insight-grid">${[
    ['已合并的请求', getAlbumPulls(c, cache).filter((p) => p.repo === repo.name && p.state === 'merged').length],
    ['未关闭的问题', issues.filter((t) => t.state === 'open').length],
    ['已关闭的问题', issues.filter((t) => t.state === 'closed').length],
    ['文件', files.length],
    ['分支', repo.branchList.length],
  ]
    .map(([title, n]) => `<div class="panel insight-card"><span class="muted">${title}</span><strong>${n}</strong></div>`)
    .join('')}</div><section class="panel markdown"><h2>最新动态</h2><p><a href="${c.repoHref(repo.name, 'graph')}">${c.escape(repo.commit.message)}</a></p><p>${c.escape(repo.commit.authorName || repo.commit.author)} · ${c.escape(repo.updated)}</p><a class="button" href="${c.repoHref(repo.name, 'graph')}">查看提交图</a></section>`;
}

export function renderFilesPage(c, cache) {
  cache.current = c;
  return `<section class="gh-files"><div class="page-head"><div><h1>个人文件</h1><p>${c.escape(c.session?.user?.name || c.session?.user?.username || '')}</p></div></div>${c.workbench ? c.personalFiles() : empty(c, '个人文件不可用', '', 'file')}</section>`;
}

export function getPullCount(c, cache, repo) {
  if (!c.onServer || !canTeam(c)) return null;
  if (repo.kind !== 'album') {
    return (c.codePulls || []).filter((p) => p.repo === repo.name && p.state === 'open').length;
  }
  cache.current = c;
  const result = cache.load(c, 'request', repo.name, 'repos/' + repo.name + '/album/pulls');
  return result.data?.pulls.filter((p) => p.state === 'open').length ?? null;
}
