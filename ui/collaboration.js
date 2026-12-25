import { esc } from './core/escape.js';

const enc = encodeURIComponent;

function translateLabel(value, win) {
  const fn = win?.GitpolarLabel;
  return typeof fn === 'function' ? fn(value) : value;
}

const option = (value, text = value, selected = '') =>
  `<option value="${esc(value)}"${String(value) === String(selected) ? ' selected' : ''}>${esc(text)}</option>`;
const field = (labelText, control) => `<label class="field">${esc(labelText)}${control}</label>`;
const input = (name, placeholder = '', value = '', extra = 'required') =>
  `<input class="form-input" name="${esc(name)}" placeholder="${esc(placeholder)}" value="${esc(value)}" ${extra}>`;
const textarea = (name, placeholder, required = false) =>
  `<textarea class="form-input" name="${name}" rows="3" maxlength="6000" placeholder="${esc(placeholder)}"${required ? ' required' : ''}></textarea>`;
const select = (name, options, extra = '') =>
  `<select class="select" name="${name}" ${extra}>${options}</select>`;
const submitButton = (text, primary = false) =>
  `<button type="submit" class="button${primary ? ' primary' : ''}">${esc(text)}</button>`;
const collabForm = (type, repo, content, attrs = '') =>
  `<form data-collab-form="${type}" data-repo="${esc(repo?.name || '')}" ${attrs}>${content}</form>`;
const heading = (title, extra = '') =>
  `<header class="gh-feed-head"><h1>${esc(title)}</h1>${extra}</header>`;
const box = (body) => `<section class="panel co-box">${body}</section>`;
const empty = (title, detail = '') =>
  `<div class="gh-empty"><h2>${esc(title)}</h2>${detail ? `<p>${esc(detail)}</p>` : ''}</div>`;
const link = (target, text) => `<a href="${esc(target)}">${esc(text)}</a>`;

export function createCollaboration(env = {}) {
  const getWin = () => (env.window !== undefined ? env.window : globalThis.window);
  const getDoc = () => (env.document !== undefined ? env.document : globalThis.document);
  const getLoc = () => (env.location !== undefined ? env.location : globalThis.location);

  const cache = new Map();
  let context = null;

  const label = (value) => translateLabel(value, getWin());
  const icon = (key, size = 16) => context.icon(key, size);
  const url = (r, suffix) => `repos/${enc(r.name)}/${suffix}`;
  const href = (r, area) => context.repoHref(r.name, area);
  const canWrite = () => Boolean(context?.session?.user && context.session.user.role !== 'reader');
  const badge = (state) => `<span class="co-state ${esc(state)}">${esc(label(state))}</span>`;

  function load(c, key, render) {
    context = c;
    if (!cache.has(key)) {
      const entry = { pending: true };
      cache.set(key, entry);
      c.api(key)
        .then((data) => Object.assign(entry, { data, pending: false }))
        .catch((e) => Object.assign(entry, { error: e.message, pending: false }))
        .finally(() => {
          const loc = getLoc();
          if (cache.get(key) === entry && (!loc || loc.hash === c.hash)) c.rerender();
        });
    }
    const value = cache.get(key);
    if (value.pending) return '<p class="co-loading" role="status">正在加载…</p>';
    if (value.error) return box(empty('无法打开此页面', value.error));
    return render(value.data);
  }

  function timeline(list) {
    return list
      .map(
        (p) =>
          `<article class="co-comment"><header>${context.avatar(p.author, 'small')} ${link('#/users/' + enc(p.author), p.author)} <span>${esc(label(p.event))} · ${esc(p.createdAt?.slice(0, 16).replace('T', ' '))}</span>${p.oid ? `<code>${esc(p.oid.slice(0, 7))}</code>` : ''}</header>${p.path ? `<small>${esc(p.path)}${p.line ? ' · 第 ' + p.line + ' 行' : ''}</small>` : ''}${p.body ? `<p>${esc(p.body)}</p>` : ''}</article>`,
      )
      .join('');
  }

  function issue(c, repo, n) {
    return load(c, url(repo, 'issues/' + enc(n)), (i) => {
      const id = `data-number="${i.number}"`;
      const canTriage = Boolean(canWrite() || context.canWriteRepo?.(repo));
      const canToggle = canTriage || (context.session?.user && i.author === context.session.user.username);
      const assigneeOptions = Array.from(new Set([...(i.members || []), ...(i.assignees || [])])).sort();
      const compValue = i.completion || 'todo';
      const compChoices = [
        ['todo', '待处理'],
        ['in_progress', '处理中'],
        ['done', '已完成'],
        ['deferred', '暂不处理'],
      ];
      const compForm = canToggle
        ? collabForm(
            'issue-completion',
            repo,
            field('完成情况', select('completion', compChoices.map(([val, lbl]) => option(val, lbl, compValue)).join(''))) +
              submitButton('更新完成情况'),
            id,
          )
        : `<p>${esc(label(compValue))}</p>`;
      return `<div class="co-page"><header class="gh-feed-head"><h1 class="detail-title">${esc(i.title)} #${i.number}</h1></header><div>${badge(i.state)} ${badge(compValue)} ${esc(i.author)} 创建了这个问题</div><div class="co-columns"><section>${box(`<p class="co-body">${esc(i.body || '暂无描述。')}</p>`)}${timeline(i.posts)}${context.session?.user ? collabForm('issue-comment', repo, field('添加评论', textarea('body', '写评论', true)) + submitButton('评论', true), id) : ''}${canToggle ? collabForm('issue-state', repo, submitButton(i.state === 'open' ? '关闭问题' : '重新打开问题'), `${id} data-state="${i.state === 'open' ? 'closed' : 'open'}"`) : ''}</section><aside>${box(`<h3>完成情况</h3>${compForm}<h3>负责人</h3><p>${i.assignees.map((a) => link('#/users/' + enc(a), a)).join(', ') || '尚未指派'}</p><h3>标签</h3><p>${i.labels.map((l) => `<span class="label">${esc(l.name)}</span>`).join(' ') || '暂无'}</p>`)}${canTriage ? `<details class="co-details"><summary>编辑标签和负责人</summary>${collabForm('issue-meta', repo, field('负责人', select('assignees', assigneeOptions.map((m) => `<option ${i.assignees.includes(m) ? 'selected' : ''} value="${esc(m)}">${esc(m)}</option>`).join(''), 'multiple')) + field('标签', select('labels', i.availableLabels.map((l) => `<option ${i.labels.some((x) => x.id === l.id) ? 'selected' : ''} value="${l.id}">${esc(l.name)}</option>`).join(''), 'multiple')) + submitButton('保存标签和负责人'), id)}${canWrite() ? collabForm('new-label', repo, field('新建标签', input('name', '缺陷')) + field('颜色', '<input type="color" name="color" value="#0969da">') + submitButton('创建标签')) : ''}</details>` : ''}</aside></div></div>`;
    });
  }

  function newPull(c, repo) {
    return load(c, url(repo, 'forks'), ({ network }) => {
      const loc = getLoc();
      const q = new URLSearchParams((loc?.hash || '').split('?')[1]);
      if (!c.canContribute()) return box(empty('此账号只有读取权限', ''));
      const sources = c.repos.filter((r) => c.canWriteRepo(r) && network.some((f) => f.name === r.name));
      if (!sources.length) return box(link(href(repo, 'forks'), '创建派生仓库'));
      const source = sources.find((r) => r.name === q.get('source')) || sources.find((r) => r.name === repo.name) || sources[0];
      const branches = (r) => r.branchList || [];
      return `<div class="co-page">${heading('发起合并请求')}${box(
        collabForm(
          'new-pull',
          repo,
          `<div class="co-refs">${field(
            '目标分支',
            select(
              'base',
              branches(repo)
                .map((b) => option(b.name, b.name, q.get('base') || repo.defaultBranch))
                .join(''),
            ),
          )}<span>←</span>${field('源仓库', select('source', sources.map((r) => option(r.name, r.name, source.name)).join(''), 'data-source-picker'))}${field(
            '源分支',
            select(
              'head',
              branches(source)
                .map((b) =>
                  option(
                    b.name,
                    b.name,
                    q.get('head') || branches(source).find((x) => x.name !== repo.defaultBranch)?.name,
                  ),
                )
                .join(''),
            ),
          )}</div>${field('标题', input('title', '标题', '', 'required maxlength="160"'))}${field('描述', textarea('body', '描述本次更改'))}${submitButton('创建合并请求', true)}`,
        ),
      )}</div>`;
    });
  }

  function pull(c, repo, n, q) {
    const path = q.get('path') || '';
    const tab = q.get('tab') || 'conversation';
    return load(
      c,
      url(repo, 'pulls/' + enc(n) + (path ? '?' + new URLSearchParams({ path }) : '')),
      (p) => {
        const base = href(repo, 'pulls') + '/' + p.number;
        const id = `data-number="${p.number}" data-head="${esc(p.head_oid)}" data-base="${esc(p.base_oid)}"`;
        const can = canWrite();
        const open = p.state === 'open';
        const review = can && open && c.session.user.id !== p.author_id;
        let content = '';
        if (tab === 'files') {
          content =
            box(
              p.files
                .map(
                  (f) =>
                    `<div class="co-row"><code>${esc(label(f.status))}</code>${link(base + '?' + new URLSearchParams({ tab: 'files', path: f.path }), f.path)}</div>`,
                )
                .join('') || empty('没有已更改的文件', ''),
            ) +
            (path
              ? box(
                  `<h3>${esc(path)}</h3><pre class="co-diff">${esc(p.patch || '没有文本差异')}</pre>${can ? collabForm('pull-inline', repo, field('行号（选填）', '<input name="line" type="number" min="1">') + field('文件评论', textarea('body', '评论此文件', true)) + submitButton('添加文件评论'), `${id} data-path="${esc(path)}"`) : ''}`,
                )
              : '');
        } else if (tab === 'commits') {
          content = box(
            p.commits
              .map(
                (commit) =>
                  `<div class="co-row"><strong>${esc(commit.title)}</strong><span>${esc(commit.author)}</span><code>${esc(commit.oid.slice(0, 7))}</code></div>`,
              )
              .join('') || empty('没有新提交', ''),
          );
        } else {
          content =
            box(`<p class="co-body">${esc(p.body || '暂无描述。')}</p>`) +
            timeline(p.posts) +
            (can
              ? collabForm(
                  'pull-comment',
                  repo,
                  field('添加评论', textarea('body', '写评论', true)) + submitButton('评论'),
                  id,
                )
              : '') +
            (review
              ? box(
                  collabForm(
                    'pull-review',
                    repo,
                    field(
                      '提交评审',
                      select('decision', option('approve', '通过') + option('changes', '要求修改')),
                    ) +
                      field('评审意见', textarea('body', '填写评审意见')) +
                      submitButton('提交评审'),
                    id,
                  ),
                )
              : '') +
            (open
              ? box(
                  `<h3>${p.branchesPresent ? (p.reviews.changes ? '已要求修改' : p.reviews.required && !p.reviews.approved ? '等待评审' : '合并此请求') : '源分支或目标分支已删除'}</h3><p>${link(href(repo, 'compare') + '?' + new URLSearchParams({ base: p.base_oid, head: p.head_oid }), '比较文件和 CAD 装配体')}</p>${can ? `<div class="co-actions">${collabForm('pull-merge', repo, `<button class="button primary"${!p.branchesPresent || p.reviews.changes || (p.reviews.required && !p.reviews.approved) ? ' disabled' : ''}>合并此请求</button>`, id)}${collabForm('pull-close', repo, submitButton('关闭合并请求'), id)}</div>` : ''}`,
                )
              : p.state === 'closed' && can
                ? collabForm('pull-reopen', repo, submitButton('重新打开合并请求'), id)
                : '');
        }
        if (tab === 'conversation' && can && open && p.branchesPresent) {
          const results = repo.branchList.filter((b) => b.name !== p.base && b.oid !== p.base_oid);
          const choices =
            option('', '选择已保存合图结果的分支') +
            results
              .map((b) => `<option value="${esc(b.name)}" data-oid="${esc(b.oid)}">${esc(b.name)} · ${esc(b.oid.slice(0, 7))}</option>`)
              .join('');
          content += `<details class="co-details"><summary>确认手动解决冲突的装配体</summary>${collabForm('pull-resolve', repo, field('结果分支', select('resolutionBranch', choices, 'required')) + field('合图说明', textarea('body', '说明保留了两个分支中的哪些零件', true)) + submitButton('使用此版本完成合并'), id)}</details>`;
        }
        const tabs = [
          ['conversation', '讨论', p.posts.length],
          ['commits', '提交记录', p.commits.length],
          ['files', '文件更改', p.files.length],
        ];
        return `<div class="co-page">${heading(p.title + ' #' + p.number)}<p>${badge(p.state)} ${esc(p.author)} 请求将 <code>${esc(p.source)}:${esc(p.head)}</code> 合并到 <code>${esc(p.base)}</code></p><nav class="co-tabs">${tabs.map(([v, t, count]) => `<a ${tab === v ? 'aria-current="page"' : ''} href="${base}?tab=${v}">${t} <span class="count">${count}</span></a>`).join('')}</nav>${content}</div>`;
      },
    );
  }

  function forks(c, r) {
    const suffix = '-' + (c.session.user?.username ?? '').slice(0, 46);
    const defaultName = Array.from(r.name).slice(0, 48 - suffix.length).join('') + suffix;
    return load(
      c,
      url(r, 'forks'),
      ({ network }) =>
        `<div class="co-page">${heading('派生仓库')}${box(network.map((f) => `<div class="co-row">${icon('repo-forked')}${link(c.repoHref(f.name), f.name)} <small>${esc(f.owner)}${f.parent ? ' · 派生自 ' + esc(f.parent) : ' · 上游仓库'}</small></div>`).join(''))}${c.canContribute() ? box(collabForm('fork', r, field('仓库名称', input('name', '新派生仓库名称', defaultName, `required pattern="${c.repoNamePattern.source}" title="${esc(c.repoNameHint)}"`)) + submitButton('创建派生仓库', true))) : ''}</div>`,
    );
  }

  function manageBranches(c, r) {
    return load(
      c,
      url(r, 'branches'),
      (data) =>
        `<div class="co-page">${heading('分支')}${box(data.branches.map((b) => `<div class="co-row">${icon('git-branch')}${link(c.repoHref(r.name, 'code', b.name), b.name)}<code>${esc(b.oid.slice(0, 7))}</code>${b.name === data.defaultBranch ? '<span class="label">默认</span>' : c.canWriteRepo(r) ? collabForm('branch-delete', r, submitButton('删除分支'), `data-branch="${esc(b.name)}" data-oid="${esc(b.oid)}"`) : ''}</div>`).join(''))}${c.canWriteRepo(r) ? box(collabForm('branch-create', r, field('新分支名称', input('name', '分支名称')) + field('源分支', select('from', data.branches.map((b) => option(b.name, b.name, data.defaultBranch)).join(''))) + submitButton('创建分支', true))) : ''}</div>`,
    );
  }

  function projects(c, r, q) {
    return load(c, url(r, 'projects'), ({ projects: projectList }) => {
      const saved = projectList.flatMap((p) => p.views).find((v) => String(v.id) === q.get('saved'));
      const view = saved?.layout || q.get('view') || 'board';
      const linkBase = href(r, 'projects');
      const showItem = (p, item) =>
        `<article class="co-item"><strong>${item.kind === 'draft' ? esc(item.displayTitle) : link(href(r, item.kind) + '/' + item.number, item.displayTitle + ' #' + item.number)}</strong><small>${esc(label(item.kind))} · ${esc(label(item.priority) || '未设置优先级')} ${esc(item.due)}</small>${canWrite() ? `<details><summary>编辑字段</summary>${collabForm('project-edit', r, field('状态', select('status', ['Todo', 'In progress', 'Done'].map((s) => option(s, label(s), item.status)).join(''))) + field('优先级', select('priority', ['', 'High', 'Medium', 'Low'].map((s) => option(s, label(s) || '无', item.priority)).join(''))) + field('截止日期', `<input type="date" name="due" value="${esc(item.due)}">`) + p.fields.map((f) => field(f.name, input('custom-' + f.id, '', item.values[f.id] || '', `type="${f.type}"`))).join('') + submitButton('保存事项'), `data-project="${p.id}" data-item="${item.id}"`)}</details>` : ''}</article>`;
      return `<div class="co-page">${heading('项目')}<nav class="co-tabs">${['board', 'table', 'roadmap'].map((v) => `<a href="${linkBase}?view=${v}" ${v === view ? 'aria-current="page"' : ''}>${label(v)}</a>`).join('')}</nav>${
        projectList
          .filter((p) => !saved || p.id === saved.project_id || p.views.some((v) => v.id === saved.id))
          .map((p) => ({
            ...p,
            items: p.items.filter((i) => !saved?.status || i.status === saved.status),
          }))
          .map((p) =>
            box(
              `<h2>${esc(p.title)}</h2><nav class="co-tabs">${p.views.map((v) => link(linkBase + '?saved=' + v.id, v.name)).join('')}</nav>${
                view === 'board'
                  ? `<div class="co-board">${['Todo', 'In progress', 'Done']
                      .map(
                        (s) =>
                          `<section><h3>${label(s)} <span class="count">${p.items.filter((i) => i.status === s).length}</span></h3>${p.items
                            .filter((i) => i.status === s)
                            .map((i) => showItem(p, i))
                            .join('')}</section>`,
                      )
                      .join('')}</div>`
                  : view === 'roadmap'
                    ? p.items
                        .filter((i) => i.due)
                        .sort((a, b) => a.due.localeCompare(b.due))
                        .map((i) => `<div class="co-row"><time>${esc(i.due)}</time>${showItem(p, i)}</div>`)
                        .join('') || '<p>暂无已排期的事项。</p>'
                    : p.items
                        .map((i) => `<div class="co-row"><span>${esc(label(i.status))}</span>${showItem(p, i)}</div>`)
                        .join('')
              }${canWrite() ? collabForm('project-add', r, field('事项类型', select('kind', option('draft', '草稿') + option('issues', '问题') + option('pulls', '合并请求'))) + field('标题或问题、合并请求编号', input('item', '标题或编号')) + submitButton('添加事项'), `data-project="${p.id}"`) + `<details><summary>自定义项目</summary>${collabForm('project-field', r, field('字段名称', input('name', '字段名称')) + field('字段类型', select('type', ['text', 'date', 'number'].map((t) => option(t, label(t))).join(''))) + submitButton('创建字段'), `data-project="${p.id}"`)}${collabForm('project-view', r, field('视图名称', input('name', '视图名称')) + field('布局', select('layout', ['board', 'table', 'roadmap'].map((t) => option(t, label(t))).join(''))) + field('按状态筛选', select('status', ['', 'Todo', 'In progress', 'Done'].map((t) => option(t, label(t) || '全部')).join(''))) + submitButton('保存视图'), `data-project="${p.id}"`)}</details>` : ''}`,
            ),
          )
          .join('') || box(empty('暂无项目', ''))
      }${canWrite() ? collabForm('project-create', r, field('项目名称', input('title', '新项目')) + submitButton('创建项目', true)) : ''}</div>`;
    });
  }

  function actions(c, r, q) {
    const branch = q.get('branch') || r.defaultBranch;
    return load(
      c,
      url(r, 'actions?' + new URLSearchParams({ branch })),
      (a) =>
        `<div class="co-page">${heading('自动化')}${box(`<h2>运行工作流</h2>${canWrite() && !r.empty ? collabForm('run', r, field('分支', select('branch', r.branchList.map((b) => option(b.name, b.name, a.branch)).join(''), 'data-run-branch')) + field('工作流', select('workflow', a.workflows.map((w) => option(w, label(w))).join(''))) + submitButton('运行工作流', true)) : '<p>没有可运行的分支。</p>'}<p>${a.auto ? '已启用自动检查' : '手动触发'} · ${link(href(r, 'settings'), '仓库设置')}</p>`)}${box(`<h2>工作流运行记录</h2>${a.runs.map((run) => `<details class="co-run"><summary>${badge(run.state)} <strong>${esc(label(run.workflow))}</strong> #${run.id} · ${esc(run.branch)} <code>${esc(run.oid.slice(0, 7))}</code></summary><pre class="co-diff">${esc(run.log || '正在等待输出…')}</pre></details>`).join('') || empty('暂无工作流运行记录', '')}`)}</div>`,
    );
  }

  function security(c, r) {
    return load(
      c,
      url(r, 'security'),
      (s) =>
        `<div class="co-page">${heading('安全与质量')}${s.policy ? box(link(c.repoHref(r.name, 'code', s.ref, s.policy), '安全策略')) : ''}${box(`<h2>代码扫描告警</h2>${s.alerts.map((a) => `<article class="co-item"><h3>${esc(a.tool === 'gitpolar' ? label(a.message) : a.message)}</h3><p>${badge(a.state)} ${esc(a.tool)} · ${esc(a.rule)} · ${link(c.repoHref(r.name, 'code', a.oid, a.path), a.path + ':' + a.line)}</p>${canWrite() && a.state !== 'fixed' ? collabForm('alert', r, submitButton(a.state === 'dismissed' ? '重新打开告警' : '忽略告警'), `data-id="${a.id}" data-state="${a.state === 'dismissed' ? 'open' : 'dismissed'}"`) : ''}</article>`).join('') || '<p>暂无告警记录。</p>'}${canWrite() && !r.empty ? collabForm('scan', r, field('扫描分支', select('branch', r.branchList.map((b) => option(b.name, b.name, r.defaultBranch)).join(''))) + submitButton('运行代码扫描', true)) + `<details><summary>导入 SARIF 报告</summary>${collabForm('sarif', r, field('分支', select('branch', r.branchList.map((b) => option(b.name, b.name, r.defaultBranch)).join(''))) + field('SARIF 2.1.0 报告', '<input name="file" type="file" accept=".json,.sarif,application/json" required>') + submitButton('导入扫描结果'))}</details>` : ''}`)}${box(`<h2>私密漏洞报告</h2>${s.reports.map((p) => `<details><summary>${badge(p.state)} ${esc(p.title)}</summary><p class="co-body">${esc(p.body)}</p><small>${esc(p.author)}</small>${s.manage ? collabForm('private-report-state', r, submitButton(p.state === 'open' ? '将报告标为已解决' : '重新打开报告'), `data-id="${p.id}" data-state="${p.state === 'open' ? 'resolved' : 'open'}"`) : ''}</details>`).join('')}${canWrite() ? `<details><summary>报告漏洞</summary>${collabForm('private-report', r, field('标题', input('title', '报告标题')) + field('报告', textarea('body', '仅报告人和仓库维护者可见', true)) + submitButton('提交私密报告'))}</details>` : ''}`)}</div>`,
    );
  }

  function packages(c, r) {
    return load(
      c,
      url(r, 'packages'),
      (data) =>
        `<div class="co-page">${heading('软件包')}${box(data.packages.map((p) => `<div class="co-row"><strong>${esc(p.name)}</strong><code>${esc(p.version)}</code>${link('/api/' + url(r, 'raw?') + new URLSearchParams({ ref: p.oid, path: p.path, download: '1' }), p.path)}<small>${esc(p.author)} · ${p.size} B</small></div>`).join('') || empty('暂无已发布的软件包', ''))}${canWrite() && !r.empty ? box(collabForm('publish', r, field('软件包名称', input('name', '名称')) + field('版本', input('version', '1.0.0')) + field('分支或标签', input('ref', 'Git 引用', r.defaultBranch)) + field('仓库文件', input('path', 'dist/file.zip')) + submitButton('发布软件包', true))) : ''}</div>`,
    );
  }

  function rules(c, r) {
    return load(c, url(r, 'rules'), (v) =>
      box(
        `<h2>合并请求与工作流</h2>${collabForm('rules', r, `<label><input name="requireReview" type="checkbox" ${v.requireReview ? 'checked' : ''} ${v.canManage ? '' : 'disabled'}> 合并前，当前版本必须至少获得一次评审通过</label><label><input name="auto" type="checkbox" ${v.auto ? 'checked' : ''} ${v.canManage ? '' : 'disabled'}> 推送或提交合并请求时运行检查</label>${v.canManage ? submitButton('保存规则') : ''}`)}`,
      ),
    );
  }

  const noticeLink = (n) =>
    n.kind === 'album'
      ? '/albums/?' + new URLSearchParams({ repo: n.repo, pull: n.number }) + '#/pulls'
      : '#/repos/' + enc(n.repo) + '/' + n.kind + '/' + n.number;

  const syncNotificationDots = (items) => {
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    doc.querySelectorAll('.notification-dot').forEach((dot) => {
      dot.hidden = !Array.isArray(items) || !items.some((n) => n.unread);
    });
  };

  function inbox(c, settings = false) {
    return load(c, 'inbox', (v) => {
      syncNotificationDots(v.items);
      if (settings) {
        return `<h1 class="gh-settings-title">通知</h1>${collabForm('inbox-settings', null, `<label><input type="checkbox" name="watching" ${v.settings.watching ? 'checked' : ''}> 我关注的仓库</label><label><input type="checkbox" name="participating" ${v.settings.participating ? 'checked' : ''}> 我参与、被指派或被提及的事项</label>` + submitButton('保存偏好设置'))}${link('#/notifications', '打开收件箱')}`;
      }
      const loc = getLoc();
      const all = new URLSearchParams((loc?.hash || '').split('?')[1]).get('filter') === 'all';
      return `<div class="co-page">${heading('通知', collabForm('read-all', null, submitButton('全部标为已读')))}<nav class="co-tabs">${link('#/notifications', '未读（' + v.items.filter((n) => n.unread).length + '）')}${link('#/notifications?filter=all', '全部通知')}</nav>${box(
        v.items
          .filter((n) => all || n.unread)
          .map(
            (n) =>
              `<article class="co-row"><span>${icon(n.kind === 'issues' ? 'issue-opened' : 'git-pull-request')}</span><div><small>${esc(n.repo)} #${n.number} · ${esc(label(n.reason))}</small><p><a data-notice="${n.id}" href="${esc(noticeLink(n))}">${esc(n.title)}</a></p></div>${collabForm('notice', null, submitButton(n.unread ? '标为已读' : '标为未读'), `data-id="${n.id}" data-action-name="${n.unread ? 'read' : 'unread'}"`)}</article>`,
          )
          .join('') || empty('已看完所有通知', ''),
      )}</div>`;
    });
  }

  function repoPage(c, r, area, id, q) {
    context = c;
    if (area === 'issues' && id) return issue(c, r, id);
    if (area === 'pulls' && r.kind !== 'album' && id) {
      return id === 'new' ? newPull(c, r) : pull(c, r, id, q);
    }
    switch (area) {
      case 'forks':
        return forks(c, r);
      case 'branches':
        return manageBranches(c, r);
      case 'projects':
        return projects(c, r, q);
      case 'actions':
        return actions(c, r, q);
      case 'security':
        return security(c, r);
      case 'packages':
        return packages(c, r);
      default:
        return null;
    }
  }

  async function submit(f) {
    const win = getWin();
    const loc = getLoc();
    const data = new FormData(f);
    const v = Object.fromEntries(data);
    const type = f.dataset.collabForm;
    const r = context.repos.find((repo) => repo.name === f.dataset.repo);
    const d = f.dataset;
    const submitBtn = f.querySelector('[type=submit],button');
    if (submitBtn) submitBtn.disabled = true;

    let path;
    let body = v;
    let method = 'POST';
    let redirect = '';
    const n = d.number;

    if (type.startsWith('issue-')) {
      path = 'issues/' + n;
      if (type === 'issue-comment') body = { action: 'comment', body: v.body };
      if (type === 'issue-state') body = { action: 'state', state: d.state };
      if (type === 'issue-completion') body = { action: 'completion', completion: v.completion };
      if (type === 'issue-meta') {
        body = {
          action: 'metadata',
          assignees: data.getAll('assignees'),
          labels: data.getAll('labels').map(Number),
        };
      }
    } else if (type.startsWith('pull-')) {
      const action =
        type === 'pull-review' ? v.decision : type === 'pull-inline' ? 'comment' : type.slice(5);
      path = 'pulls/' + n + '/' + action;
      body = {
        ...(action === 'resolve'
          ? {
              resolutionBranch: v.resolutionBranch,
              resolutionOid: f.elements.resolutionBranch.selectedOptions[0]?.dataset.oid,
            }
          : {}),
        body: v.body || '',
        headOid: d.head,
        baseOid: d.base,
        ...(d.path ? { path: d.path, line: v.line ? Number(v.line) : null } : {}),
      };
    } else {
      switch (type) {
        case 'new-pull':
          body = { ...v, reuse: true };
          path = 'pulls';
          break;
        case 'new-label':
          path = 'labels';
          body = { name: v.name, color: v.color.slice(1) };
          break;
        case 'fork':
          path = 'forks';
          break;
        case 'branch-create':
          path = 'branches';
          break;
        case 'branch-delete':
          if (typeof win?.confirm === 'function' && !win.confirm('删除分支 ' + d.branch + '?')) {
            if (submitBtn) submitBtn.disabled = false;
            return;
          }
          path = 'branches';
          method = 'DELETE';
          body = { name: d.branch, expectedOid: d.oid };
          break;
        case 'project-create':
          path = 'projects';
          break;
        case 'project-add':
          path = 'projects/' + d.project + '/items';
          body = { kind: v.kind, title: v.item, number: Number(v.item) };
          break;
        case 'project-edit':
          path = 'projects/' + d.project + '/items/' + d.item;
          body = {
            ...v,
            values: Object.fromEntries(
              Object.entries(v)
                .filter(([k]) => k.startsWith('custom-'))
                .map(([k, x]) => [k.slice(7), x]),
            ),
          };
          break;
        case 'project-view':
        case 'project-field':
          path = 'projects/' + d.project + '/items';
          body = { ...v, action: type.slice(8) };
          break;
        case 'run':
          path = 'actions/runs';
          break;
        case 'scan':
          path = 'actions/runs';
          body = { branch: v.branch, workflow: '代码扫描' };
          redirect = href(r, 'actions');
          break;
        case 'alert':
          path = 'security/alerts/' + d.id;
          body = { state: d.state };
          break;
        case 'private-report':
          path = 'security/reports';
          break;
        case 'private-report-state':
          path = 'security/reports/' + d.id;
          body = { state: d.state };
          break;
        case 'sarif':
          path = 'security/sarif';
          body = {
            branch: v.branch,
            oid: r.branchList.find((b) => b.name === v.branch)?.oid,
            report: JSON.parse(await v.file.text()),
          };
          break;
        case 'rules':
          path = 'rules';
          method = 'PUT';
          body = { auto: Boolean(v.auto), requireReview: Boolean(v.requireReview) };
          break;
        case 'publish':
          path = 'packages';
          break;
        case 'notice':
          method = 'PUT';
          path = 'inbox';
          body = { action: d.actionName, id: Number(d.id) };
          break;
        case 'read-all':
          method = 'PUT';
          path = 'inbox';
          body = { action: 'read-all' };
          break;
        case 'inbox-settings':
          method = 'PUT';
          path = 'inbox';
          body = { action: 'settings', watching: Boolean(v.watching), participating: Boolean(v.participating) };
          break;
        default:
          throw Error('未知操作。');
      }
    }

    const result = await context.api(r ? url(r, path) : path, { method, body });
    if (type === 'new-pull') redirect = href(r, 'pulls') + '/' + result.number;
    if (type === 'fork') redirect = context.repoHref(result.name);
    f.reset();
    f.removeAttribute('data-dirty');
    cache.clear();
    await context.refresh({ force: true });
    if (redirect && loc) loc.hash = redirect;
    else context.rerender();
    context.notify('已保存');
  }

  const onSubmit = (event) => {
    const f = event.target?.closest?.('[data-collab-form]');
    if (!f || !context) return;
    event.preventDefault();
    submit(f).catch((e) => {
      context.notify(e.message);
      const doc = getDoc();
      let message = f.querySelector('[role=alert]');
      if (!message && doc?.createElement) {
        message = doc.createElement('p');
        message.setAttribute('role', 'alert');
        f.append(message);
      }
      if (message) message.textContent = e.message;
      const b = f.querySelector('button');
      if (b) b.disabled = false;
    });
  };

  const onInput = (event) => {
    event.target?.closest?.('[data-collab-form]')?.setAttribute('data-dirty', 'true');
  };

  const onChange = (event) => {
    const el = event.target;
    if (!el || !context) return;
    if (el.matches?.('[data-source-picker]')) {
      const r = context.repos.find((repo) => repo.name === el.value);
      const head = el.form.elements.head;
      head.replaceChildren(...(r?.branchList || []).map((b) => new Option(b.name, b.name)));
      head.value =
        r?.branchList.find((b) => b.name !== el.form.elements.base.value)?.name ||
        r?.defaultBranch ||
        '';
    }
    if (el.matches?.('[data-run-branch]')) {
      const loc = getLoc();
      if (loc) {
        loc.hash = (loc.hash || '').split('?')[0] + '?' + new URLSearchParams({ branch: el.value });
      }
    }
  };

  const onClick = (event) => {
    const a = event.target?.closest?.('a[data-notice]');
    if (!a || !context || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const dest = a.href;
    const noticeId = Number(a.dataset.notice);
    const loc = getLoc();
    context
      .api('inbox', { method: 'PUT', body: { action: 'read', id: noticeId } })
      .then(() => {
        const items = cache.get('inbox')?.data?.items;
        if (Array.isArray(items)) {
          syncNotificationDots(items.filter((n) => n.unread && n.id !== noticeId));
        }
        cache.delete('inbox');
        loc?.assign?.(dest);
      })
      .catch((e) => context.notify(e.message));
  };

  const doc = getDoc();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('submit', onSubmit);
    doc.addEventListener('input', onInput);
    doc.addEventListener('change', onChange);
    doc.addEventListener('click', onClick);
  }

  return {
    repoPage,
    rules,
    inbox,
    invalidate() {
      cache.clear();
    },
    dispose() {
      cache.clear();
      context = null;
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('submit', onSubmit);
        doc.removeEventListener('input', onInput);
        doc.removeEventListener('change', onChange);
        doc.removeEventListener('click', onClick);
      }
    },
  };
}

const defaultCollab =
  typeof window !== 'undefined' && typeof document !== 'undefined'
    ? createCollaboration()
    : null;

if (defaultCollab && typeof window !== 'undefined') {
  window.GitpolarCollab = defaultCollab;
}

export const repoPage = (...args) => defaultCollab?.repoPage(...args);
export const rules = (...args) => defaultCollab?.rules(...args);
export const inbox = (...args) => defaultCollab?.inbox(...args);
export const invalidate = () => defaultCollab?.invalidate();
export default defaultCollab;
