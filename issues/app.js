import { shellIcon as icon } from '/ui/navigation.js';

const app = document.querySelector('#issue-app');
const dialog = document.querySelector('#issue-dialog');
const toastEl = document.querySelector('#issue-toast');

const esc = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const enc = encodeURIComponent;

function formatTime(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function renderInline(text) {
  let out = '';
  const pattern = /(`[^`\n]+`|https?:\/\/[^\s<>"')]+)/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      out += `<code>${esc(token.slice(1, -1))}</code>`;
    } else {
      const clean = token.replace(/[.,;:!?。，；：！？]+$/, '');
      const trail = token.slice(clean.length);
      out += `<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>${esc(trail)}`;
    }
    last = m.index + token.length;
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

function renderBody(raw) {
  const source = String(raw || '').trim();
  if (!source) return '<p class="issue-row-meta">未填写详细描述。</p>';
  const blocks = source.split(/```/);
  let html = '';
  for (let i = 0; i < blocks.length; i++) {
    const part = blocks[i];
    if (i % 2 === 1) {
      const code = part.replace(/^[^\n]*\n/, '');
      html += `<pre><code>${esc(code)}</code></pre>`;
      continue;
    }
    const paragraphs = part.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const lines = para.split('\n');
      if (lines.every(line => /^[-*]\s+/.test(line.trim()))) {
        html += `<ul>${lines.map(line => `<li>${renderInline(line.trim().replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
      } else {
        html += `<p>${lines.map(renderInline).join('<br>')}</p>`;
      }
    }
  }
  return html;
}

let toastTimer = null;
function toast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const res = await fetch('/api/issue-hub' + path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    ...(options.data !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.data) }
      : {}),
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(payload?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

const DEFAULT_COMPLETION_STATES = [
  { id: 'todo', label: '待处理' },
  { id: 'in_progress', label: '处理中' },
  { id: 'done', label: '已完成' },
  { id: 'deferred', label: '暂不处理' },
];

function completionIconName(comp) {
  switch (comp) {
    case 'done': return 'check-circle';
    case 'in_progress': return 'clock';
    case 'deferred': return 'circle';
    default: return 'circle';
  }
}

function completionBadge(item, large = false) {
  const comp = item.completion || 'todo';
  const label = item.completionLabel || (DEFAULT_COMPLETION_STATES.find(c => c.id === comp)?.label || '待处理');
  return `<span class="issue-badge comp-${esc(comp)}${large ? ' comp-large' : ''}">${icon(completionIconName(comp))}${esc(label)}</span>`;
}

const state = {
  scope: 'all', // 'all' | 'site' | 'repo'
  repo: '',
  state: 'open', // 'open' | 'closed' | 'all'
  completion: '', // '' | 'todo' | 'in_progress' | 'done' | 'deferred'
  category: '',
  mine: false,
  q: '',
  sort: 'updated',
  hub: null,
  hubDirty: true,
  detail: null,
  editing: false,
  createTarget: 'site',
  createRepo: '',
  createCategory: 'bug',
};

let abortCtrl = null;
let renderSeq = 0;
let createDialogSeq = 0;
let createSubmitting = false;

dialog?.addEventListener('close', () => {
  createDialogSeq++;
  createSubmitting = false;
});

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, qs] = raw.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = pathPart.split('/').filter(Boolean).map(p => {
    try { return decodeURIComponent(p); } catch { return p; }
  });
  if (parts[0] === 'site' && /^[1-9]\d*$/.test(parts[1] || '')) {
    return { view: 'site', number: Number(parts[1]), params };
  }
  if (parts[0] === 'repo' && parts[1] && /^[1-9]\d*$/.test(parts[2] || '')) {
    return { view: 'repo', repo: parts[1], number: Number(parts[2]), params };
  }
  return { view: 'list', params };
}

function routeMatchesIssue(route, target, repo, number) {
  if (!route) return false;
  if (target === 'site') return route.view === 'site' && route.number === number;
  return route.view === 'repo' && route.repo === repo && route.number === number;
}

function issueEndpoint(target, repo, number) {
  return target === 'site' ? `/site/${number}` : `/repo/${enc(repo)}/${number}`;
}

function issueTargetAttrs(issue) {
  return `data-issue-target="${esc(issue.target)}" data-issue-repo="${esc(issue.repo || '')}" data-issue-number="${issue.number}" data-issue-updated="${esc(issue.updatedAt || '')}"`;
}

function readIssueTarget(el) {
  if (!el) return null;
  const target = el.dataset.issueTarget;
  const repo = el.dataset.issueRepo || '';
  const number = Number(el.dataset.issueNumber);
  const updatedAt = el.dataset.issueUpdated || '';
  if (!['site', 'repo'].includes(target) || !Number.isInteger(number) || number < 1) return null;
  if (target === 'repo' && !repo) return null;
  return { target, repo, number, updatedAt };
}

function syncFiltersFromParams(params) {
  const scopeParam = params?.get('scope');
  const repoParam = (params?.get('repo') || '').trim();
  const stateParam = params?.get('state');
  const compParam = (params?.get('completion') || '').trim();
  const sortParam = params?.get('sort');
  state.repo = repoParam;
  state.scope = repoParam
    ? 'repo'
    : ['all', 'site', 'repo'].includes(scopeParam)
      ? scopeParam
      : 'all';
  state.state = ['open', 'closed', 'all'].includes(stateParam) ? stateParam : 'open';
  state.completion = ['todo', 'in_progress', 'done', 'deferred'].includes(compParam) ? compParam : '';
  state.category = state.scope === 'repo' ? '' : (params?.get('category') || '');
  state.mine = params?.get('mine') === '1';
  state.q = params?.get('q') || '';
  state.sort = ['updated', 'newest', 'oldest'].includes(sortParam) ? sortParam : 'updated';
}

function buildListHash(overrides = {}) {
  const next = {
    scope: state.scope,
    repo: state.repo,
    state: state.state,
    completion: state.completion,
    category: state.category,
    mine: state.mine,
    q: state.q,
    sort: state.sort,
    ...overrides,
  };
  const qs = new URLSearchParams();
  if (next.scope && next.scope !== 'all') qs.set('scope', next.scope);
  if (next.repo) qs.set('repo', next.repo);
  if (next.state && next.state !== 'open') qs.set('state', next.state);
  if (next.completion) qs.set('completion', next.completion);
  if (next.category) qs.set('category', next.category);
  if (next.mine) qs.set('mine', '1');
  if (next.q) qs.set('q', next.q);
  if (next.sort && next.sort !== 'updated') qs.set('sort', next.sort);
  const query = qs.toString();
  return query ? `#list?${query}` : '#list';
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function renderLoginGate() {
  const returnTo = encodeURIComponent(location.pathname + location.search + location.hash);
  app.innerHTML = `<section class="issue-gate">
    ${icon('issue-opened')}
    <h1>登录 gitpolar Issue 中心</h1>
    <a class="issue-btn primary" href="/login/?returnTo=${returnTo}">前往登录</a>
  </section>`;
}

function targetBadge(item) {
  if (item.target === 'site') {
    return `<span class="issue-badge site">${icon('globe')}网站本体</span>`;
  }
  return `<span class="issue-badge repo">${icon('repo')}${esc(item.repo)}</span>`;
}

function categoryBadge(item) {
  if (item.target !== 'site' || !item.categoryLabel) return '';
  return `<span class="issue-badge cat-${esc(item.category)}">${esc(item.categoryLabel)}</span>`;
}

function renderList(hub) {
  const { counts, scopedCounts, repos, categories, issues } = hub;
  const completionStates = hub.completionStates || DEFAULT_COMPLETION_STATES;
  const compCounts = hub.completionCounts || { todo: 0, in_progress: 0, done: 0, deferred: 0 };
  const totalInState = Object.values(compCounts).reduce((a, b) => a + Number(b || 0), 0);
  const headingTitle = state.repo
    ? `仓库 Issue · ${state.repo}`
    : state.scope === 'site'
      ? '网站本体 Issue'
      : state.mine
        ? '我提交的 Issue'
        : 'Issue 中心';

  const sidebar = `<aside class="issue-sidebar">
    <section class="issue-nav-card">
      <div class="issue-nav-title"><span>视图筛选</span></div>
      <div class="issue-nav-list">
        <button type="button" class="issue-nav-item${!state.mine && !state.repo && state.scope === 'all' ? ' active' : ''}" data-filter-scope="all" data-kind="all"${!state.mine && !state.repo && state.scope === 'all' ? ' aria-current="page"' : ''}>
          <span class="issue-nav-label">${icon('issue-opened')}<span>全部 Issue</span></span>
          <span class="issue-count">${counts.allOpen}</span>
        </button>
        <button type="button" class="issue-nav-item${!state.mine && state.scope === 'site' ? ' active' : ''}" data-filter-scope="site" data-kind="site"${!state.mine && state.scope === 'site' ? ' aria-current="page"' : ''}>
          <span class="issue-nav-label">${icon('globe')}<span>网站本体（gitpolar）</span></span>
          <span class="issue-count">${counts.siteOpen}</span>
        </button>
        <button type="button" class="issue-nav-item${!state.mine && !state.repo && state.scope === 'repo' ? ' active' : ''}" data-filter-scope="repo" data-kind="repo"${!state.mine && !state.repo && state.scope === 'repo' ? ' aria-current="page"' : ''}>
          <span class="issue-nav-label">${icon('repo')}<span>全部仓库 Issue</span></span>
          <span class="issue-count">${counts.repoOpen}</span>
        </button>
        <button type="button" class="issue-nav-item${state.mine ? ' active' : ''}" data-filter-mine="1" data-kind="mine"${state.mine ? ' aria-current="page"' : ''}>
          <span class="issue-nav-label">${icon('person')}<span>我提交的</span></span>
          <span class="issue-count">${counts.mineOpen}</span>
        </button>
      </div>
    </section>

    <section class="issue-nav-card">
      <div class="issue-nav-title"><span>按仓库筛选</span><span>${repos.length} 个仓库</span></div>
      <div class="issue-nav-list">
        ${repos.length ? repos.map(r => `
          <button type="button" class="issue-nav-item${state.repo === r.name ? ' active' : ''}" data-filter-repo="${esc(r.name)}" data-kind="repo:${esc(r.name)}"${state.repo === r.name ? ' aria-current="page"' : ''} title="${esc(r.description || r.name)}">
            <span class="issue-nav-label">${icon('repo')}<span>${esc(r.name)}</span></span>
            <span class="issue-count">${r.openCount}</span>
          </button>
        `).join('') : '<p class="issue-loading">暂无仓库</p>'}
      </div>
    </section>
  </aside>`;

  const rowsHtml = issues.length
    ? `<ul class="issue-list">${issues.map(item => {
        const href = item.target === 'site'
          ? `#site/${item.number}`
          : `#repo/${enc(item.repo)}/${item.number}`;
        const labelHtml = (item.labels || []).map(l => `<span class="issue-badge">${esc(l.name)}</span>`).join('');
        const comp = item.completion || 'todo';
        const dotIcon = comp === 'done' ? 'check-circle' : item.state === 'closed' ? 'issue-closed' : 'issue-opened';
        const dotClass = comp === 'done' ? 'done' : item.state;
        const inlineSelect = item.canMarkCompletion
          ? `<select class="issue-row-comp-select comp-${esc(comp)}" data-inline-completion ${issueTargetAttrs(item)} aria-label="标记 Issue #${item.number} 完成情况" title="标记完成情况">
              ${completionStates.map(cs => `<option value="${esc(cs.id)}"${comp === cs.id ? ' selected' : ''}>${esc(cs.label)}</option>`).join('')}
            </select>`
          : '';
        return `<li class="issue-row${comp === 'done' ? ' is-done' : ''}">
          <span class="issue-state-dot ${dotClass}" title="${item.state === 'open' ? '开放中' : '已关闭'} · ${esc(item.completionLabel || '待处理')}">${icon(dotIcon)}</span>
          <div class="issue-row-body">
            <div class="issue-row-title-line">
              ${targetBadge(item)}
              ${categoryBadge(item)}
              ${completionBadge(item)}
              <a class="issue-row-link" href="${href}">${esc(item.title)}</a>
              ${labelHtml}
            </div>
            <div class="issue-row-meta">
              <span>${item.target === 'site' ? `网站 #${item.number}` : `${esc(item.repo)} #${item.number}`}</span>
              <span>·</span>
              <span>${esc(item.authorName || item.author)} 提交于 ${esc(formatTime(item.createdAt))}</span>
              ${comp === 'done' && item.completedAt ? `<span>· ${esc(item.completedByName || '已完成')} 完成于 ${esc(formatTime(item.completedAt))}</span>` : (item.updatedAt && item.updatedAt !== item.createdAt ? `<span>· 更新于 ${esc(formatTime(item.updatedAt))}</span>` : '')}
            </div>
          </div>
          <div class="issue-row-right">
            ${inlineSelect}
            <div class="issue-row-comments">${item.commentCount > 0 ? `${icon('comment')}<span>${item.commentCount}</span>` : ''}</div>
          </div>
        </li>`;
      }).join('')}</ul>`
    : `<div class="issue-empty">
        ${icon('issue-opened')}
        <strong>当前筛选下暂无 Issue</strong>
        <button type="button" class="issue-btn primary" data-open-create="${state.repo ? 'repo' : 'default'}">${icon('plus')}新建 Issue</button>
      </div>`;

  const catSelect = state.scope !== 'repo' && !state.repo
    ? `<select id="issue-category-select" aria-label="按网站 Issue 分类筛选">
        <option value="">全部分类</option>
        ${categories.map(c => `<option value="${esc(c.id)}"${state.category === c.id ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}
      </select>`
    : '';

  const compSelect = `<select id="issue-completion-select" aria-label="按完成情况筛选">
      <option value="">全部完成情况</option>
      ${completionStates.map(c => `<option value="${esc(c.id)}"${state.completion === c.id ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}
    </select>`;

  const compBar = `<div class="issue-comp-bar" role="group" aria-label="按完成情况快速筛选">
      <span class="issue-comp-bar-label">完成情况：</span>
      <button type="button" class="issue-comp-chip${!state.completion ? ' active' : ''}" data-filter-completion="">全部 <span>${totalInState}</span></button>
      ${completionStates.map(c => `<button type="button" class="issue-comp-chip${state.completion === c.id ? ' active' : ''}" data-filter-completion="${esc(c.id)}">${icon(completionIconName(c.id))}${esc(c.label)} <span>${Number(compCounts[c.id] || 0)}</span></button>`).join('')}
    </div>`;

  const headActions = state.repo && !hub.user.personalOnly
    ? `<div class="issue-head-actions"><a class="issue-btn" href="/#/repos/${enc(state.repo)}">${icon('repo')}前往仓库</a></div>`
    : '';

  app.innerHTML = `<header class="issue-head">
      <div class="issue-head-copy">
        <h1>${icon('issue-opened')}${esc(headingTitle)}</h1>
      </div>
      ${headActions}
    </header>
    <div class="issue-layout">
      ${sidebar}
      <section class="issue-content">
        <div class="issue-toolbar">
          <form id="issue-search-form" class="issue-search-form">
            <span class="issue-search-icon">${icon('search')}</span>
            <input name="q" type="search" value="${esc(state.q)}" placeholder="搜索标题、#编号、仓库名、分类、完成情况或提交人…" aria-label="搜索 Issue">
          </form>
          ${catSelect}
          ${compSelect}
          <select id="issue-sort-select" aria-label="排序方式">
            <option value="updated"${state.sort === 'updated' ? ' selected' : ''}>最近更新</option>
            <option value="newest"${state.sort === 'newest' ? ' selected' : ''}>最新创建</option>
            <option value="oldest"${state.sort === 'oldest' ? ' selected' : ''}>最早创建</option>
          </select>
        </div>
        <section class="issue-box">
          <header class="issue-box-head">
            <div class="issue-state-tabs" role="tablist" aria-label="按状态筛选">
              <button type="button" role="tab" class="issue-state-tab${state.state === 'open' ? ' active' : ''}" data-filter-state="open" data-kind="open" aria-selected="${String(state.state === 'open')}">${icon('issue-opened')}开放中 <span class="issue-count">${scopedCounts.open}</span></button>
              <button type="button" role="tab" class="issue-state-tab${state.state === 'closed' ? ' active' : ''}" data-filter-state="closed" data-kind="closed" aria-selected="${String(state.state === 'closed')}">${icon('issue-closed')}已关闭 <span class="issue-count">${scopedCounts.closed}</span></button>
              <button type="button" role="tab" class="issue-state-tab${state.state === 'all' ? ' active' : ''}" data-filter-state="all" data-kind="all" aria-selected="${String(state.state === 'all')}">全部 <span class="issue-count">${scopedCounts.total}</span></button>
            </div>
            <div class="issue-head-actions">
              <button type="button" class="issue-btn compact" data-refresh-list>${icon('sync')}刷新</button>
              ${issues.length ? `<button type="button" class="issue-btn compact primary" data-open-create="${state.repo ? 'repo' : 'default'}">${icon('plus')}新建 Issue</button>` : ''}
            </div>
          </header>
          ${compBar}
          ${rowsHtml}
        </section>
      </section>
    </div>`;
}

function eventLabel(ev) {
  switch (ev) {
    case 'closed': return '关闭了此 Issue';
    case 'reopened': return '重新打开了此 Issue';
    case 'edited': return '编辑了此 Issue';
    case 'category': return '修改了分类';
    case 'completion': return '将完成情况标记为';
    case 'updated metadata': return '更新了标签或负责人';
    default: return ev || '更新了状态';
  }
}

function renderDetail(issue, hub) {
  const isSite = issue.target === 'site';
  const categories = hub?.categories || [];
  const completionStates = hub?.completionStates || DEFAULT_COMPLETION_STATES;
  const curComp = issue.completion || 'todo';
  const stateClass = issue.state === 'closed' ? 'state-closed' : 'state-open';
  const stateText = issue.state === 'closed' ? '已关闭' : '开放中';
  const stateIcon = issue.state === 'closed' ? 'issue-closed' : 'issue-opened';

  const targetAttrs = issueTargetAttrs(issue);
  const assigneeOptions = Array.from(new Set([...(issue.members || []), ...(issue.assignees || [])])).sort();

  const editBlock = state.editing && issue.canEdit
    ? `<section class="issue-card">
        <div class="issue-card-head"><strong>编辑 Issue</strong></div>
        <div class="issue-card-body">
          <form id="issue-edit-form" class="issue-form" ${targetAttrs}>
            <label class="issue-field">标题
              <input name="title" value="${esc(issue.title)}" maxlength="160" required>
            </label>
            ${isSite ? `<label class="issue-field">分类
              <select name="category">${categories.map(c => `<option value="${esc(c.id)}"${issue.category === c.id ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
            </label>` : ''}
            <label class="issue-field">详细描述
              <textarea name="body" maxlength="6000">${esc(issue.body || '')}</textarea>
            </label>
            <div class="issue-form-foot">
              <button type="button" class="issue-btn" data-cancel-edit>取消</button>
              <button type="submit" class="issue-btn primary">保存修改</button>
            </div>
          </form>
        </div>
      </section>`
    : `<article class="issue-card">
        <header class="issue-card-head">
          <span><strong>${esc(issue.authorName || issue.author)}</strong> 提交于 ${esc(formatTime(issue.createdAt))}</span>
          ${issue.canEdit ? '<button type="button" class="issue-btn compact" data-start-edit>编辑</button>' : ''}
        </header>
        <div class="issue-card-body">${renderBody(issue.body)}</div>
      </article>`;

  const postsHtml = (issue.posts || []).map(p => {
    if (p.event !== 'comment') {
      const evIcon = p.event === 'closed'
        ? 'issue-closed'
        : p.event === 'reopened'
          ? 'issue-opened'
          : p.event === 'completion'
            ? 'check-circle'
            : 'history';
      return `<div class="issue-event-row">
        ${icon(evIcon)}
        <span><strong>${esc(p.authorName || p.author)}</strong> ${esc(eventLabel(p.event))}${p.body ? `：${esc(p.body)}` : ''} · ${esc(formatTime(p.createdAt))}</span>
      </div>`;
    }
    return `<article class="issue-card">
      <header class="issue-card-head">
        <span><strong>${esc(p.authorName || p.author)}</strong> 评论于 ${esc(formatTime(p.createdAt))}</span>
      </header>
      <div class="issue-card-body">${renderBody(p.body)}</div>
    </article>`;
  }).join('');

  const completionBox = `<section class="issue-side-box">
      <h3>完成情况</h3>
      ${issue.canMarkCompletion
        ? `<div class="issue-comp-switch" role="group" aria-label="标记 Issue 完成情况">
            ${completionStates.map(cs => `<button type="button" class="issue-comp-btn${curComp === cs.id ? ' active' : ''}" data-mark-completion="${esc(cs.id)}" aria-pressed="${String(curComp === cs.id)}" ${targetAttrs}>${icon(completionIconName(cs.id))}${esc(cs.label)}</button>`).join('')}
          </div>`
        : `<div>${completionBadge(issue, true)}</div>`}
      ${curComp === 'done' && issue.completedAt
        ? `<div class="issue-row-meta"><span>由 <strong>${esc(issue.completedByName || issue.completedBy || '管理员')}</strong> 确认完成于 ${esc(formatTime(issue.completedAt))}</span></div>`
        : ''}
    </section>`;

  const sideMeta = `<aside class="issue-side-panel">
    ${completionBox}
    <section class="issue-side-box">
      <h3>Issue 信息</h3>
      <div class="issue-side-kv">
        <div><span>所属目标</span><strong>${isSite ? '网站本体（gitpolar）' : esc(issue.repo)}</strong></div>
        <div><span>当前状态</span><strong>${stateText}</strong></div>
        <div><span>完成进度</span><strong>${esc(issue.completionLabel || '待处理')}</strong></div>
        <div><span>提交人</span><strong>${esc(issue.authorName || issue.author)}</strong></div>
        <div><span>创建时间</span><strong>${esc(formatTime(issue.createdAt))}</strong></div>
        <div><span>最近更新</span><strong>${esc(formatTime(issue.updatedAt))}</strong></div>
        ${isSite ? `<div><span>分类</span><strong>${esc(issue.categoryLabel)}</strong></div>` : ''}
      </div>
      ${!isSite && !hub?.user?.personalOnly ? `<a class="issue-btn" href="/#/repos/${enc(issue.repo)}/issues/${issue.number}">${icon('repo')}在仓库视图中查看</a>` : ''}
    </section>
    ${!isSite ? `<section class="issue-side-box">
      <h3>标签与负责人</h3>
      <div>
        <div class="issue-row-meta">标签：${(issue.labels || []).length ? issue.labels.map(l => `<span class="issue-badge">${esc(l.name)}</span>`).join(' ') : '无'}</div>
        <div class="issue-row-meta">负责人：${(issue.assignees || []).length ? issue.assignees.map(a => esc(a)).join('、') : '未指派'}</div>
      </div>
      ${issue.canManageMetadata ? `<form id="issue-meta-form" class="issue-form" ${targetAttrs}>
        ${(issue.availableLabels || []).length ? `<div class="issue-field"><span>选择标签</span><div class="issue-check-grid">${issue.availableLabels.map(l => `<label class="issue-check-chip"><input type="checkbox" name="labels" value="${l.id}"${issue.labels.some(x => x.id === l.id) ? ' checked' : ''}>${esc(l.name)}</label>`).join('')}</div></div>` : ''}
        ${assigneeOptions.length ? `<div class="issue-field"><span>指派成员</span><div class="issue-check-grid">${assigneeOptions.map(m => `<label class="issue-check-chip"><input type="checkbox" name="assignees" value="${esc(m)}"${issue.assignees.includes(m) ? ' checked' : ''}>${esc(m)}</label>`).join('')}</div></div>` : ''}
        <button type="submit" class="issue-btn compact">保存标签与负责人</button>
      </form>` : ''}
    </section>` : ''}
  </aside>`;

  const quickDoneBtn = issue.canMarkCompletion && curComp !== 'done'
    ? `<button type="button" class="issue-btn primary" data-mark-completion="done" ${targetAttrs}>${icon('check-circle')}标为已完成</button>`
    : '';

  app.innerHTML = `<div class="issue-breadcrumb">
      <a href="${esc(buildListHash())}">${icon('arrow-left')}返回 Issue 列表</a>
      <span>/</span>
      ${targetBadge(issue)}
      ${categoryBadge(issue)}
    </div>
    <header class="issue-detail-head">
      <div class="issue-detail-top">
        <h1 class="issue-detail-title">${esc(issue.title)}<span class="issue-detail-num">#${issue.number}</span></h1>
        ${(issue.canToggleState || issue.canMarkCompletion) ? `<div class="issue-head-actions">${quickDoneBtn}${issue.canToggleState ? `<button type="button" class="issue-btn${issue.state === 'open' ? ' danger' : ' primary'}" data-toggle-state="${issue.state === 'open' ? 'closed' : 'open'}" ${targetAttrs}>${icon(issue.state === 'open' ? 'issue-closed' : 'issue-opened')}${issue.state === 'open' ? '关闭 Issue' : '重新打开'}</button>` : ''}</div>` : ''}
      </div>
      <div class="issue-detail-meta">
        <span class="issue-badge ${stateClass}">${icon(stateIcon)}${stateText}</span>
        ${completionBadge(issue, true)}
        <span>${esc(issue.authorName || issue.author)} 提交于 ${esc(formatTime(issue.createdAt))} · ${issue.commentCount} 条评论</span>
      </div>
    </header>
    <div class="issue-detail-grid">
      <div class="issue-thread">
        ${editBlock}
        ${postsHtml}
        <section class="issue-card">
          <div class="issue-card-head"><strong>添加评论</strong></div>
          <div class="issue-card-body">
            <form id="issue-comment-form" class="issue-form" ${targetAttrs}>
              <label class="issue-field">评论内容
                <textarea name="body" maxlength="6000" required placeholder="写下你的反馈、复现线索或处理进展…"></textarea>
              </label>
              <div class="issue-form-foot">
                ${issue.canMarkCompletion && issue.canToggleState && issue.state === 'open' && curComp !== 'done' ? `<button type="button" class="issue-btn" data-comment-done-close ${targetAttrs}>${icon('check-circle')}标为已完成并关闭</button>` : ''}
                ${issue.canToggleState && issue.state === 'open' ? `<button type="button" class="issue-btn danger" data-comment-close ${targetAttrs}>关闭 Issue</button>` : ''}
                ${issue.canToggleState && issue.state === 'closed' ? `<button type="button" class="issue-btn" data-toggle-state="open" ${targetAttrs}>重新打开</button>` : ''}
                <button type="submit" class="issue-btn primary">发表评论</button>
              </div>
            </form>
          </div>
        </section>
      </div>
      ${sideMeta}
    </div>`;
}

function openCreateDialog(preferred = 'default') {
  const dialogSeq = ++createDialogSeq;
  createSubmitting = false;
  const repos = state.hub?.repos || [];
  const categories = state.hub?.categories || [
    { id: 'bug', label: 'Bug 反馈' },
    { id: 'feature', label: '功能建议' },
    { id: 'ui', label: '界面体验' },
    { id: 'procurement', label: '采购与入库' },
    { id: 'feedback', label: '使用反馈' },
    { id: 'other', label: '其他' },
  ];
  let target = 'site';
  if (preferred === 'repo') target = repos.length ? 'repo' : 'site';
  else if (preferred === 'site') target = 'site';
  else if (state.repo || state.scope === 'repo') target = repos.length ? 'repo' : 'site';

  state.createTarget = target;
  state.createRepo = state.repo || state.detail?.repo || repos[0]?.name || '';
  state.createCategory = state.category || 'bug';

  function drawModal(errorMsg = '', preserved = {}) {
    if (dialogSeq !== createDialogSeq) return;
    const isSite = state.createTarget === 'site';
    const titleVal = preserved.title ?? '';
    const bodyVal = preserved.body ?? '';
    dialog.innerHTML = `<header class="issue-dialog-head">
        <h2 id="issue-dialog-title">新建 Issue</h2>
        <button type="button" class="issue-btn icon-only" data-close-dialog aria-label="关闭">${icon('x')}</button>
      </header>
      <div class="issue-dialog-body">
        <form id="issue-create-form" class="issue-form">
          <div class="issue-field">
            <span>提交目标</span>
            <div class="issue-target-switch">
              <button type="button" class="issue-target-opt${isSite ? ' active' : ''}" data-pick-target="site"${createSubmitting ? ' disabled' : ''}>
                <strong>${icon('globe')}给网站提 Issue</strong>
              </button>
              <button type="button" class="issue-target-opt${!isSite ? ' active' : ''}" data-pick-target="repo"${repos.length && !createSubmitting ? '' : ' disabled'}>
                <strong>${icon('repo')}给仓库提 Issue</strong>
              </button>
            </div>
          </div>
          ${isSite
            ? `<label class="issue-field">问题分类
                <select name="category">
                  ${categories.map(c => `<option value="${esc(c.id)}"${state.createCategory === c.id ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}
                </select>
              </label>`
            : `<label class="issue-field">目标仓库
                <select name="repo" required>
                  ${repos.map(r => `<option value="${esc(r.name)}"${state.createRepo === r.name ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}
                </select>
              </label>`}
          <label class="issue-field">标题 *
            <input name="title" value="${esc(titleVal)}" maxlength="160" required placeholder="${isSite ? '例如：采购页顶部搜索框在深色模式下样式错位' : '简明描述此仓库遇到的问题或需求'}">
          </label>
          <label class="issue-field">详细描述（选填）
            <textarea name="body" maxlength="6000" placeholder="请写明复现步骤、页面路径、预期效果或相关说明…">${esc(bodyVal)}</textarea>
          </label>
          ${errorMsg ? `<p class="issue-error" role="alert">${esc(errorMsg)}</p>` : ''}
          <div class="issue-form-foot">
            <button type="button" class="issue-btn" data-close-dialog>取消</button>
            <button type="submit" class="issue-btn primary"${createSubmitting ? ' disabled' : ''}>${icon('plus')}提交 Issue</button>
          </div>
        </form>
      </div>`;
  }

  drawModal();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('input[name="title"]')?.focus();

  dialog.onclick = event => {
    if (event.target.closest('[data-close-dialog]')) {
      dialog.close();
      return;
    }
    const pick = event.target.closest('[data-pick-target]');
    if (pick && !pick.disabled && !createSubmitting && dialogSeq === createDialogSeq) {
      const form = dialog.querySelector('#issue-create-form');
      const preserved = form ? { title: form.elements.title?.value || '', body: form.elements.body?.value || '' } : {};
      state.createTarget = pick.dataset.pickTarget;
      drawModal('', preserved);
    }
  };

  dialog.onchange = event => {
    if (event.target.name === 'repo') state.createRepo = event.target.value;
    if (event.target.name === 'category') state.createCategory = event.target.value;
  };

  dialog.onsubmit = async event => {
    if (event.target.id !== 'issue-create-form') return;
    event.preventDefault();
    if (createSubmitting || dialogSeq !== createDialogSeq) return;
    const form = event.target;
    const payload = {
      target: state.createTarget,
      title: (form.elements.title?.value || '').trim(),
      body: form.elements.body?.value || '',
      ...(state.createTarget === 'site'
        ? { category: form.elements.category?.value || 'feedback' }
        : { repo: form.elements.repo?.value || '' }),
    };
    if (!payload.title) {
      drawModal('请填写 Issue 标题。', payload);
      return;
    }
    createSubmitting = true;
    for (const btn of dialog.querySelectorAll('button[type="submit"], [data-pick-target]')) {
      btn.disabled = true;
    }
    try {
      const { issue } = await api('', { method: 'POST', data: payload });
      state.hubDirty = true;
      toast(issue.target === 'site' ? `已提交网站 Issue #${issue.number}` : `已在仓库 ${issue.repo} 中提交 Issue #${issue.number}`);
      if (dialogSeq !== createDialogSeq) return;
      createSubmitting = false;
      dialog.close();
      const nextHash = issue.target === 'site'
        ? `#site/${issue.number}`
        : `#repo/${enc(issue.repo)}/${issue.number}`;
      go(nextHash);
    } catch (error) {
      if (dialogSeq !== createDialogSeq) {
        toast(error.message);
        return;
      }
      createSubmitting = false;
      drawModal(error.message, payload);
    }
  };
}

async function ensureHub(signal) {
  const qs = new URLSearchParams();
  if (state.repo) qs.set('repo', state.repo);
  else if (state.scope && state.scope !== 'all') qs.set('scope', state.scope);
  if (state.state) qs.set('state', state.state);
  if (state.completion) qs.set('completion', state.completion);
  if (state.category) qs.set('category', state.category);
  if (state.mine) qs.set('mine', '1');
  if (state.q) qs.set('q', state.q);
  if (state.sort) qs.set('sort', state.sort);
  const hub = await api('?' + qs.toString(), { signal });
  if (!signal?.aborted) {
    state.hub = hub;
    state.hubDirty = false;
  }
  return hub;
}

async function render() {
  const seq = ++renderSeq;
  abortCtrl?.abort();
  abortCtrl = new AbortController();
  const { signal } = abortCtrl;
  const r = parseRoute();

  try {
    if (r.view === 'list') {
      state.detail = null;
      state.editing = false;
      syncFiltersFromParams(r.params);
      const hub = await ensureHub(signal);
      if (seq !== renderSeq || signal.aborted) return;
      renderList(hub);
      document.title = state.repo ? `Issue · ${state.repo} · gitpolar` : 'Issue · gitpolar';
      if (r.params.get('new')) {
        const pref = r.params.get('new');
        history.replaceState(null, '', buildListHash());
        openCreateDialog(pref === 'repo' ? 'repo' : pref === 'site' ? 'site' : 'default');
      }
      return;
    }

    state.editing = false;
    const endpoint = issueEndpoint(r.view, r.repo || '', r.number);
    const [detailRes, hub] = await Promise.all([
      api(endpoint, { signal }),
      state.hub && !state.hubDirty ? Promise.resolve(state.hub) : ensureHub(signal),
    ]);
    if (seq !== renderSeq || signal.aborted) return;
    if (!routeMatchesIssue(parseRoute(), detailRes.issue.target, detailRes.issue.repo, detailRes.issue.number)) return;
    state.detail = detailRes.issue;
    renderDetail(state.detail, hub);
    document.title = `#${state.detail.number} ${state.detail.title} · Issue · gitpolar`;
  } catch (error) {
    if (error?.name === 'AbortError' || signal.aborted || seq !== renderSeq) return;
    if (error?.status === 401) {
      renderLoginGate();
      return;
    }
    app.innerHTML = `<section class="issue-empty">
      ${icon('info')}
      <strong>加载失败</strong>
      <p>${esc(error.message || '无法加载 Issue 数据')}</p>
      <div class="issue-head-actions">
        <a class="issue-btn" href="#list">返回 Issue 列表</a>
        <button type="button" class="issue-btn primary" data-refresh-list>重试</button>
      </div>
    </section>`;
  }
}

app.addEventListener('click', async event => {
  const createBtn = event.target.closest('[data-open-create]');
  if (createBtn) {
    openCreateDialog(createBtn.dataset.openCreate);
    return;
  }
  const scopeBtn = event.target.closest('[data-filter-scope]');
  if (scopeBtn) {
    state.scope = scopeBtn.dataset.filterScope;
    state.repo = '';
    state.mine = false;
    if (state.scope === 'repo') state.category = '';
    go(buildListHash());
    return;
  }
  const mineBtn = event.target.closest('[data-filter-mine]');
  if (mineBtn) {
    state.mine = true;
    state.scope = 'all';
    state.repo = '';
    go(buildListHash());
    return;
  }
  const repoBtn = event.target.closest('[data-filter-repo]');
  if (repoBtn) {
    state.repo = repoBtn.dataset.filterRepo;
    state.scope = 'repo';
    state.mine = false;
    state.category = '';
    go(buildListHash());
    return;
  }
  const stateBtn = event.target.closest('[data-filter-state]');
  if (stateBtn) {
    state.state = stateBtn.dataset.filterState;
    go(buildListHash());
    return;
  }
  const compFilterBtn = event.target.closest('[data-filter-completion]');
  if (compFilterBtn) {
    state.completion = compFilterBtn.dataset.filterCompletion || '';
    go(buildListHash());
    return;
  }
  const markCompBtn = event.target.closest('[data-mark-completion]');
  if (markCompBtn) {
    const pinned = readIssueTarget(markCompBtn);
    if (!pinned) return;
    const nextComp = markCompBtn.dataset.markCompletion;
    if (!nextComp || state.detail?.completion === nextComp) return;
    const reqSeq = renderSeq;
    for (const btn of app.querySelectorAll('[data-mark-completion]')) btn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: { action: 'completion', completion: nextComp } });
      state.hubDirty = true;
      toast(`已将 Issue #${pinned.number} 标记为「${issue.completionLabel}」`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      for (const btn of app.querySelectorAll('[data-mark-completion]')) {
        if (btn.isConnected) btn.disabled = false;
      }
    }
    return;
  }
  const commentDoneCloseBtn = event.target.closest('[data-comment-done-close]');
  if (commentDoneCloseBtn) {
    const pinned = readIssueTarget(commentDoneCloseBtn);
    if (!pinned) return;
    const form = commentDoneCloseBtn.closest('form') || app.querySelector('#issue-comment-form');
    const note = (form?.elements.body?.value || '').trim();
    const reqSeq = renderSeq;
    commentDoneCloseBtn.disabled = true;
    const submitBtn = form?.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, {
        method: 'POST',
        data: { action: 'completion', completion: 'done', close: true, ...(note ? { body: note } : {}) },
      });
      state.hubDirty = true;
      toast(`已将 Issue #${pinned.number} 标为已完成并关闭`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (commentDoneCloseBtn.isConnected) commentDoneCloseBtn.disabled = false;
      if (submitBtn?.isConnected) submitBtn.disabled = false;
    }
    return;
  }
  if (event.target.closest('[data-refresh-list]')) {
    state.hubDirty = true;
    render();
    return;
  }
  if (event.target.closest('[data-start-edit]')) {
    if (!state.detail) return;
    state.editing = true;
    renderDetail(state.detail, state.hub);
    return;
  }
  if (event.target.closest('[data-cancel-edit]')) {
    if (!state.detail) return;
    state.editing = false;
    renderDetail(state.detail, state.hub);
    return;
  }
  const toggleBtn = event.target.closest('[data-toggle-state]');
  if (toggleBtn) {
    const pinned = readIssueTarget(toggleBtn);
    if (!pinned) return;
    const nextState = toggleBtn.dataset.toggleState;
    const reqSeq = renderSeq;
    toggleBtn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: { action: 'state', state: nextState } });
      state.hubDirty = true;
      toast(nextState === 'closed' ? `已关闭 Issue #${pinned.number}` : `已重新打开 Issue #${pinned.number}`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (toggleBtn.isConnected) toggleBtn.disabled = false;
    }
    return;
  }
  const commentCloseBtn = event.target.closest('[data-comment-close]');
  if (commentCloseBtn) {
    const pinned = readIssueTarget(commentCloseBtn);
    if (!pinned) return;
    const form = commentCloseBtn.closest('form') || app.querySelector('#issue-comment-form');
    const note = (form?.elements.body?.value || '').trim();
    const reqSeq = renderSeq;
    commentCloseBtn.disabled = true;
    const submitBtn = form?.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, {
        method: 'POST',
        data: { action: 'state', state: 'closed', ...(note ? { body: note } : {}) },
      });
      state.hubDirty = true;
      toast(`已关闭 Issue #${pinned.number}`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (commentCloseBtn.isConnected) commentCloseBtn.disabled = false;
      if (submitBtn?.isConnected) submitBtn.disabled = false;
    }
  }
});

app.addEventListener('change', async event => {
  const inlineComp = event.target.closest('[data-inline-completion]');
  if (inlineComp) {
    const pinned = readIssueTarget(inlineComp);
    if (!pinned) return;
    const nextComp = inlineComp.value;
    inlineComp.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: { action: 'completion', completion: nextComp } });
      state.hubDirty = true;
      toast(`Issue #${pinned.number} 已标记为「${issue.completionLabel}」`);
      if (parseRoute().view === 'list') {
        await render();
      }
    } catch (error) {
      toast(error.message);
      if (inlineComp.isConnected) inlineComp.disabled = false;
      if (parseRoute().view === 'list') render();
    }
    return;
  }
  if (event.target.id === 'issue-category-select') {
    state.category = event.target.value;
    go(buildListHash());
  } else if (event.target.id === 'issue-completion-select') {
    state.completion = event.target.value;
    go(buildListHash());
  } else if (event.target.id === 'issue-sort-select') {
    state.sort = event.target.value;
    go(buildListHash());
  }
});

app.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id === 'issue-search-form') {
    event.preventDefault();
    state.q = (form.elements.q?.value || '').trim();
    go(buildListHash());
    return;
  }
  if (form.id === 'issue-comment-form') {
    event.preventDefault();
    const pinned = readIssueTarget(form);
    if (!pinned) return;
    const btn = form.querySelector('button[type="submit"]');
    const commentBody = (form.elements.body?.value || '').trim();
    if (!commentBody) return;
    const reqSeq = renderSeq;
    btn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: { action: 'comment', body: commentBody } });
      state.hubDirty = true;
      toast(`已在 Issue #${pinned.number} 发布评论`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (btn.isConnected) btn.disabled = false;
    }
    return;
  }
  if (form.id === 'issue-edit-form') {
    event.preventDefault();
    const pinned = readIssueTarget(form);
    if (!pinned) return;
    const btn = form.querySelector('button[type="submit"]');
    const payload = {
      action: 'edit',
      title: (form.elements.title?.value || '').trim(),
      body: form.elements.body?.value || '',
      ...(pinned.updatedAt ? { expectedUpdatedAt: pinned.updatedAt } : {}),
      ...(pinned.target === 'site' ? { category: form.elements.category?.value } : {}),
    };
    const reqSeq = renderSeq;
    btn.disabled = true;
    try {
      const ep = issueEndpoint(pinned.target, pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: payload });
      state.hubDirty = true;
      toast(`已保存 Issue #${pinned.number} 修改`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), pinned.target, pinned.repo, pinned.number)) return;
      state.detail = issue;
      state.editing = false;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (btn.isConnected) btn.disabled = false;
    }
    return;
  }
  if (form.id === 'issue-meta-form') {
    event.preventDefault();
    const pinned = readIssueTarget(form);
    if (!pinned || pinned.target !== 'repo') return;
    const btn = form.querySelector('button[type="submit"]');
    const labels = [...form.querySelectorAll('input[name="labels"]:checked')].map(el => Number(el.value));
    const assignees = [...form.querySelectorAll('input[name="assignees"]:checked')].map(el => el.value);
    const reqSeq = renderSeq;
    btn.disabled = true;
    try {
      const ep = issueEndpoint('repo', pinned.repo, pinned.number);
      const { issue } = await api(ep, { method: 'POST', data: { action: 'metadata', labels, assignees } });
      state.hubDirty = true;
      toast(`已更新 Issue #${pinned.number} 的标签与负责人`);
      if (reqSeq !== renderSeq || !routeMatchesIssue(parseRoute(), 'repo', pinned.repo, pinned.number)) return;
      state.detail = issue;
      renderDetail(issue, state.hub);
    } catch (error) {
      toast(error.message);
      if (btn.isConnected) btn.disabled = false;
    }
  }
});

window.addEventListener('hashchange', render);
render();
