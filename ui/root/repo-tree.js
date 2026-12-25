/**
 * Repository file directory tree, branch/tag switcher, and branch management dialogs.
 */

import { esc } from '../core/escape.js';
import { createScope } from '../core/lifecycle.js';
import { icon, relativeTime } from './store.js';

export function createRepositoryNavigation({ store, dialog, openDialog, notify, refreshLive, isGithub }) {
  const directories = new Map();
  const preferences = new Map();
  const scope = createScope();
  let active = null;
  let branchState = null;
  let branchRequest = 0;

  const compareHref = (repo, head, filePath = '', base = '') =>
    '#/repos/' +
    encodeURIComponent(repo.name) +
    '/compare?' +
    new URLSearchParams({ head, ...(base ? { base } : {}), ...(filePath ? { path: filePath } : {}) });

  const stateFor = (repo) => {
    if (!preferences.has(repo.name)) {
      preferences.set(repo.name, { expanded: new Set(), scroll: 0, collapsed: false, userSet: false });
    }
    const state = preferences.get(repo.name);
    if (!state.userSet) state.collapsed = Boolean(isGithub() && !repo.live?.path);
    return state;
  };

  const cacheKey = (ctx, folder) => JSON.stringify([ctx.repo.name, ctx.oid, folder]);

  function dispose() {
    if (active) {
      active.state.scroll = active.scroll.scrollTop;
      active = null;
    }
  }

  function branchCompareHref(repo, data, currentPath = '') {
    const ref = data.ref || repo.defaultBranch;
    const peer = (data.branches || repo.branchList || []).find((b) => b.name !== repo.defaultBranch);
    if (ref === repo.defaultBranch && peer) return compareHref(repo, peer.oid, currentPath, data.oid || ref);
    return compareHref(repo, data.oid || ref, currentPath, ref !== repo.defaultBranch ? repo.defaultBranch : '');
  }

  function controls(repo, data) {
    const ref = data.ref || repo.defaultBranch;
    const currentPath = data.path || '';
    const refs = data.branches || repo.branchList || [];
    const tagList = data.tags || repo.tagList || [];
    const isBranch = refs.some((b) => b.name === ref);
    const isTag = tagList.some((t) => 'refs/tags/' + t.name === ref);
    const label = isTag ? ref.slice(10) : isBranch ? ref : ref.slice(0, 7);
    const activeKind = isTag ? 'tags' : 'branches';
    const options = (items, kind) =>
      items
        .map((b) => {
          const value = kind === 'tags' ? 'refs/tags/' + b.name : b.name;
          const selected = value === ref;
          return `<a class="branch-option" role="menuitemradio" aria-checked="${selected}" data-branch-name="${esc(b.name)}" data-ref-kind="${kind}" href="${esc(store.repoHref(repo.name, 'code', value, currentPath))}"${selected ? ' aria-current="true"' : ''}${kind !== activeKind ? ' hidden' : ''}>${icon(selected ? 'check' : kind === 'tags' ? 'tag' : 'git-branch')}<span>${esc(b.name)}</span>${kind === 'branches' && b.name === repo.defaultBranch ? '<span class="label">默认</span>' : ''}</a>`;
        })
        .join('');
    const attributes = `data-repo="${esc(repo.name)}" data-ref="${esc(ref)}" data-path="${esc(currentPath)}"`;
    return `<button class="button tree-visibility" data-nav-action="toggle-sidebar" aria-label="显示或隐藏文件目录树" aria-expanded="${!stateFor(repo).collapsed}">${icon('three-bars')}<span>文件</span></button><details class="branch-picker"><summary class="button" title="${esc(label)}" aria-expanded="false" aria-label="切换分支或标签：${esc(label)}">${icon(isTag ? 'tag' : isBranch ? 'git-branch' : 'git-commit')}<span>${esc(label)}</span>${icon('chevron-down', 12)}</summary><div class="branch-picker-panel" data-ref-tab="${activeKind}"><div class="branch-picker-heading"><span>切换分支或标签</span><button type="button" data-nav-action="close-picker" aria-label="取消">${icon('x')}</button></div><div class="branch-picker-search"><input class="form-input" type="search" data-branch-filter aria-label="${isTag ? '查找标签' : '查找分支'}" placeholder="${isTag ? '查找标签…' : '查找分支…'}" autocomplete="off"></div><div class="branch-picker-tabs" role="tablist" aria-label="引用类型"><button type="button" role="tab" data-nav-action="ref-tab" data-kind="branches" aria-selected="${!isTag}" tabindex="${isTag ? -1 : 0}">分支</button><button type="button" role="tab" data-nav-action="ref-tab" data-kind="tags" aria-selected="${isTag}" tabindex="${isTag ? 0 : -1}">标签</button></div><nav class="branch-picker-list" role="menu" aria-label="分支和标签">${options(refs, 'branches')}${options(tagList, 'tags')}<p class="branch-no-results"${(isTag ? tagList : refs).length ? ' hidden' : ''}>${isTag ? '未找到标签。' : '未找到分支。'}</p></nav><div class="branch-picker-footer"><button data-nav-action="branches" data-ref-footer="branches" ${attributes}${isTag ? ' hidden' : ''}>查看全部分支</button><button data-nav-action="tags" data-ref-footer="tags" ${attributes}${isTag ? '' : ' hidden'}>查看全部标签</button>${store.canWriteRepo(repo) ? `<button data-nav-action="new-branch" data-repo="${esc(repo.name)}" data-ref="${esc(data.oid || ref)}" data-path="${esc(currentPath)}">${icon('plus')}新建分支</button>` : ''}</div></div></details><button class="branch-count" data-nav-action="branches" ${attributes}>${icon('git-branch')}<strong>${refs.length}</strong><span>分支</span></button><button class="branch-count" data-nav-action="tags" ${attributes}>${icon('tag')}<strong>${tagList.length}</strong><span>标签</span></button>`;
  }

  function filterRefs(panel) {
    const query = panel.querySelector('[data-branch-filter]').value.toLowerCase();
    const kind = panel.dataset.refTab;
    let matches = 0;
    panel.querySelectorAll('[data-branch-name]').forEach((link) => {
      link.hidden = link.dataset.refKind !== kind || !link.dataset.branchName.toLowerCase().includes(query);
      if (!link.hidden) matches++;
    });
    const emptyEl = panel.querySelector('.branch-no-results');
    emptyEl.hidden = matches > 0;
    emptyEl.textContent = kind === 'tags' ? '未找到标签。' : '未找到分支。';
  }

  async function showTags(repo, currentPath = '') {
    const request = ++branchRequest;
    openDialog('标签', '<p role="status">正在加载标签…</p>', 'is-branches');
    try {
      const data = await store.api('repos/' + repo.name + '/branches');
      if (request !== branchRequest || !dialog.open || !dialog.classList.contains('is-branches')) return;
      openDialog(
        '标签',
        `<div class="branch-manager-list">${data.tags.length ? data.tags.map((t) => `<article class="branch-list-row"><div class="branch-list-info">${icon('tag')}<div><a class="branch-browse" href="${esc(store.repoHref(repo.name, 'code', 'refs/tags/' + t.name, currentPath))}">${esc(t.name)}</a><p>${esc(t.message)}<small>${esc(relativeTime(t.date))} · <code>${t.oid.slice(0, 7)}</code></small></p></div></div><a class="button small" download href="${esc(store.archiveUrl(repo, t.oid))}">ZIP</a></article>`).join('') : '<p class="empty">这个仓库还没有推送过标签。</p>'}</div>`,
        'is-branches',
      );
    } catch (error) {
      notify(error.message);
    }
  }

  function workspace(repo, content) {
    const data = repo.live;
    const state = stateFor(repo);
    if (!data?.oid || data.empty) return content;
    return `<div class="repo-workspace${state.collapsed ? ' tree-collapsed' : ''}"><aside class="repo-tree" aria-label="仓库文件导航"><div class="repo-tree-heading"><strong>文件</strong><button class="button icon-button ghost" data-nav-action="collapse-tree" aria-label="折叠所有目录" title="折叠所有目录">${icon('file-directory-fill')}</button></div><button class="button repo-tree-find" data-action="find-file" data-repo="${esc(repo.name)}" data-branch="${esc(data.ref)}">${icon('search')}查找文件<kbd>t</kbd></button><div class="repo-tree-version" title="${esc(data.oid)}">${icon('git-branch')}<span>${esc(data.ref)}</span><code>${esc(data.oid.slice(0, 7))}</code></div><nav class="repo-tree-scroll" aria-label="文件目录树"><div data-repo-tree role="status">正在读取目录…</div></nav></aside><div class="repo-workspace-main">${content}</div></div>`;
  }

  function directory(ctx, folder) {
    const key = cacheKey(ctx, folder);
    if (!directories.has(key)) {
      const record = { loading: true };
      directories.set(key, record);
      store
        .api('repos/' + ctx.repo.name + '/tree?' + new URLSearchParams({ ref: ctx.oid, path: folder }))
        .then((data) => {
          record.entries = data.entries;
        })
        .catch((error) => {
          record.error = error.message;
        })
        .finally(() => {
          record.loading = false;
          if (active === ctx) draw(ctx);
        });
    }
    return directories.get(key);
  }

  function nodes(ctx, folder, depth) {
    const record = directory(ctx, folder);
    if (record.loading) return '<li class="repo-tree-status" role="status">正在加载…</li>';
    if (record.error) {
      return `<li class="repo-tree-status">${esc(record.error)} <button data-nav-action="retry-tree" data-path="${esc(folder)}">重试</button></li>`;
    }
    const entries = [...record.entries].sort(
      (a, b) => Number(b.type === 'tree') - Number(a.type === 'tree') || a.name.localeCompare(b.name),
    );
    const selectedIndex = entries.findIndex((entry) => entry.path === ctx.path || ctx.path.startsWith(entry.path + '/'));
    const limit = Math.max(ctx.limits.get(folder) || 100, Math.ceil((selectedIndex + 1) / 100) * 100);
    if (!entries.length) return '<li class="repo-tree-status">空目录</li>';
    return (
      entries
        .slice(0, limit)
        .map((entry) => {
          const isDir = entry.type === 'tree';
          const expanded = isDir && ctx.state.expanded.has(entry.path);
          const selected = entry.path === ctx.path;
          return `<li><div class="repo-tree-row${selected ? ' is-current' : ''}">${isDir ? `<button class="repo-tree-toggle" data-nav-action="toggle-directory" data-path="${esc(entry.path)}" aria-label="${expanded ? '折叠' : '展开'} ${esc(entry.path)}" aria-expanded="${expanded}">${icon(expanded ? 'chevron-down' : 'chevron-right', 12)}</button>` : '<span class="repo-tree-spacer"></span>'}<a class="repo-tree-link" href="${esc(store.repoHref(ctx.repo.name, 'code', ctx.ref, entry.path))}" title="${esc(entry.path)}"${selected ? ' aria-current="page"' : ''}>${icon(isDir ? 'file-directory-fill' : 'file', 16, isDir ? 'folder' : '')}<span>${esc(entry.name)}</span>${/\.sldasm$/i.test(entry.name) ? '<small>ASM</small>' : /\.sldprt$/i.test(entry.name) ? '<small>PRT</small>' : ''}</a></div>${expanded ? `<ul>${nodes(ctx, entry.path, depth + 1)}</ul>` : ''}</li>`;
        })
        .join('') +
      (entries.length > limit
        ? `<li><button class="repo-tree-more" data-nav-action="more-tree" data-path="${esc(folder)}">再显示 ${Math.min(100, entries.length - limit)} 项 · 还有 ${entries.length - limit} 项</button></li>`
        : '')
    );
  }

  function draw(ctx) {
    const scrollTop = ctx.scroll.scrollTop;
    ctx.target.innerHTML = `<ul class="repo-tree-list"><li><a class="repo-tree-root${!ctx.path ? ' is-current' : ''}" href="${esc(store.repoHref(ctx.repo.name, 'code', ctx.ref))}"${!ctx.path ? ' aria-current="page"' : ''}>${icon('repo')}<span>${esc(ctx.repo.name)}</span></a></li>${nodes(ctx, '', 0)}</ul>`;
    ctx.target.removeAttribute('role');
    ctx.scroll.scrollTop = scrollTop;
    const selected = ctx.target.querySelector('[aria-current="page"]');
    if (selected && !ctx.revealed) {
      const a = selected.getBoundingClientRect();
      const b = ctx.scroll.getBoundingClientRect();
      if (a.bottom > b.bottom || a.top < b.top) ctx.scroll.scrollTop += a.top - b.top - 80;
      ctx.revealed = true;
    }
  }

  function mount(repo) {
    const target = document.querySelector('[data-repo-tree]');
    if (!target) return;
    const data = repo.live;
    const state = stateFor(repo);
    const segments = data.path.split('/').filter(Boolean);
    const ancestorCount = data.file || data.missing || data.loading ? segments.length - 1 : segments.length;
    for (let i = 1; i <= ancestorCount; i++) state.expanded.add(segments.slice(0, i).join('/'));
    const ctx = {
      repo,
      ref: data.ref,
      oid: data.oid,
      path: data.path,
      state,
      target,
      scroll: target.closest('.repo-tree-scroll'),
      limits: new Map(),
      revealed: false,
    };
    active = ctx;
    if (!data.file && !data.missing && !data.loading && !data.error) {
      directories.set(cacheKey(ctx, data.path), { entries: data.entries });
    }
    ctx.scroll.scrollTop = state.scroll;
    draw(ctx);
  }

  function branchRows() {
    const { repo, branches, defaultBranch, ref, path: currentPath } = branchState;
    const comparePath = repo.live?.file || repo.live?.missing ? currentPath : '';
    return branches
      .map(
        (b) =>
          `<div class="branch-list-row" data-branch-row="${esc(b.name)}"><div class="branch-list-info">${icon('git-branch')}<div><a class="branch-browse" href="${esc(store.repoHref(repo.name, 'code', b.name, currentPath))}">${esc(b.name)}</a>${b.name === defaultBranch ? '<span class="label">默认</span>' : ''}${b.name === ref ? '<span class="label">当前</span>' : ''}<p><code>${esc(b.oid.slice(0, 7))}</code> ${esc(b.message || '')}<small>${esc(b.author || '')} · ${esc(relativeTime(b.date))}</small></p></div></div><div class="branch-row-actions"><a class="button small branch-browse" href="${esc(store.repoHref(repo.name, 'code', b.name, currentPath))}">浏览文件</a><a class="button small branch-browse" href="${esc(branchCompareHref(repo, { ref: b.name, oid: b.oid, branches }, comparePath))}">比较</a>${store.canWriteRepo(repo) && b.name !== defaultBranch ? `<button class="button small danger" data-nav-action="confirm-delete-branch" data-name="${esc(b.name)}" data-oid="${b.oid}">删除</button>` : ''}</div></div>`,
      )
      .join('');
  }

  async function showBranches(repo, ref = repo.defaultBranch, currentPath = '') {
    const request = ++branchRequest;
    openDialog('分支', '<p role="status">正在读取分支…</p>', 'is-branches');
    try {
      const data = await store.api('repos/' + repo.name + '/branches');
      if (request !== branchRequest || !dialog.open || !dialog.classList.contains('is-branches')) return;
      branchState = { ...data, repo, ref, path: currentPath };
      openDialog(
        '分支',
        `<div class="branch-manager-toolbar"><input class="form-input" type="search" data-branch-manager-filter aria-label="搜索所有分支" placeholder="查找分支…">${store.canWriteRepo(repo) ? `<button class="button primary" data-nav-action="new-branch" data-repo="${esc(repo.name)}" data-ref="${esc(ref)}" data-path="${esc(currentPath)}">${icon('plus')}新建分支</button>` : ''}</div>${currentPath ? `<p class="dialog-note branch-path-note"><strong>${esc(currentPath)}</strong></p>` : ''}<div class="branch-manager-list">${branchRows()}</div><p class="branch-no-results" hidden>没有匹配的分支。</p>`,
        'is-branches',
      );
    } catch (error) {
      notify(error.message);
    }
  }

  function newBranch(repo, from, currentPath) {
    const branches = repo.branchList || [];
    const source = branches.find((b) => b.name === from);
    const snapshot = source?.oid || from;
    openDialog(
      '新建分支',
      `<form id="branch-form" data-repo="${esc(repo.name)}" data-path="${esc(currentPath)}"><label class="field">分支名称<input name="name" autofocus required maxlength="255" placeholder="feature/底盘优化" autocomplete="off"></label><label class="field">起始版本<select name="from" class="select">${!branches.some((b) => b.oid === snapshot) ? `<option value="${esc(snapshot)}">当前提交 · ${esc(snapshot.slice(0, 7))}</option>` : ''}${branches.map((b) => `<option value="${b.oid}"${b.oid === snapshot ? ' selected' : ''}>${esc(b.name)} · ${b.oid.slice(0, 7)}</option>`).join('')}</select></label><p class="field-error" data-branch-error role="alert" hidden></p><div class="dialog-actions"><button class="button primary" type="submit">创建分支</button></div></form>`,
      'is-branches',
    );
  }

  if (typeof document !== 'undefined') {
    scope.on(document, 'click', (event) => {
      document.querySelectorAll('.branch-picker[open]').forEach((picker) => {
        if (!picker.contains(event.target)) picker.open = false;
      });
      if (event.target.closest('.branch-browse')) dialog.close();
      const button = event.target.closest('[data-nav-action]');
      if (!button) return;
      const { navAction, repo: name, ref, path: currentPath = '', name: branchName, oid } = button.dataset;
      const repo = store.repos.find((r) => r.name === name);
      if (navAction === 'toggle-sidebar' && active) {
        active.state.userSet = true;
        const workspaceEl = active.target.closest('.repo-workspace');
        if (matchMedia('(max-width: 900px)').matches) {
          workspaceEl.classList.toggle('tree-open');
          button.setAttribute('aria-expanded', workspaceEl.classList.contains('tree-open'));
        } else {
          active.state.collapsed = !active.state.collapsed;
          workspaceEl.classList.toggle('tree-collapsed', active.state.collapsed);
          button.setAttribute('aria-expanded', !active.state.collapsed);
        }
      }
      if (navAction === 'collapse-tree' && active) {
        active.state.expanded.clear();
        draw(active);
      }
      if (navAction === 'toggle-directory' && active) {
        const expanded = active.state.expanded;
        if (expanded.has(currentPath)) expanded.delete(currentPath);
        else expanded.add(currentPath);
        draw(active);
        active.target.querySelectorAll('[data-nav-action="toggle-directory"]').forEach((b) => {
          if (b.dataset.path === currentPath) b.focus({ preventScroll: true });
        });
      }
      if (navAction === 'retry-tree' && active) {
        directories.delete(cacheKey(active, currentPath));
        draw(active);
      }
      if (navAction === 'more-tree' && active) {
        active.limits.set(currentPath, (active.limits.get(currentPath) || 100) + 100);
        draw(active);
      }
      if (navAction === 'close-picker') {
        const picker = button.closest('.branch-picker');
        picker.open = false;
        picker.querySelector('summary')?.focus();
      }
      if (navAction === 'ref-tab') {
        const panel = button.closest('.branch-picker-panel');
        panel.dataset.refTab = button.dataset.kind;
        panel.querySelectorAll('[role=tab]').forEach((t) => {
          t.setAttribute('aria-selected', String(t === button));
          t.tabIndex = t === button ? 0 : -1;
        });
        const input = panel.querySelector('[data-branch-filter]');
        input.value = '';
        input.placeholder = button.dataset.kind === 'tags' ? '查找标签…' : '查找分支…';
        input.setAttribute('aria-label', button.dataset.kind === 'tags' ? '查找标签' : '查找分支');
        panel.querySelectorAll('[data-ref-footer]').forEach((f) => {
          f.hidden = f.dataset.refFooter !== button.dataset.kind;
        });
        filterRefs(panel);
      }
      if (navAction === 'tags' && repo) showTags(repo, currentPath);
      if (navAction === 'branches' && repo) {
        if (isGithub()) location.hash = store.repoHref(repo.name, 'branches');
        else showBranches(repo, ref, currentPath);
      }
      if (navAction === 'new-branch' && repo) newBranch(repo, ref || repo.defaultBranch, currentPath);
      if (navAction === 'confirm-delete-branch' && branchState) {
        openDialog(
          '删除分支',
          `<p>删除分支 <strong>${esc(branchName)}</strong>？</p><div class="dialog-actions"><button class="button danger" data-nav-action="delete-branch" data-name="${esc(branchName)}" data-oid="${esc(oid)}">确认删除分支</button></div>`,
          'is-branches',
        );
      }
      if (navAction === 'delete-branch' && branchState) {
        const state = branchState;
        button.disabled = true;
        store
          .api('repos/' + state.repo.name + '/branches', {
            method: 'DELETE',
            body: { name: branchName, expectedOid: oid },
          })
          .then(async () => {
            store.browseCache.clear();
            await refreshLive({ force: true });
            if (state.ref === branchName) {
              location.hash = store.repoHref(state.repo.name, 'code', state.defaultBranch, state.path);
            }
            await showBranches(
              store.repos.find((r) => r.name === state.repo.name),
              state.ref === branchName ? state.defaultBranch : state.ref,
              state.path,
            );
            notify('分支已删除。');
          })
          .catch((error) => {
            button.disabled = false;
            notify(error.message);
          });
      }
    });

    scope.on(
      document,
      'toggle',
      (event) => {
        if (event.target.matches?.('.branch-picker')) {
          event.target.querySelector('summary')?.setAttribute('aria-expanded', String(event.target.open));
          if (event.target.open) event.target.querySelector('input')?.focus();
        }
      },
      true,
    );

    scope.on(document, 'input', (event) => {
      if (event.target.matches?.('[data-branch-filter]')) {
        filterRefs(event.target.closest('.branch-picker-panel'));
      }
      if (event.target.matches?.('[data-branch-manager-filter]')) {
        const query = event.target.value.toLowerCase();
        let matches = 0;
        dialog.querySelectorAll('[data-branch-row]').forEach((row) => {
          row.hidden = !row.dataset.branchRow.toLowerCase().includes(query);
          if (!row.hidden) matches++;
        });
        const noResults = dialog.querySelector('.branch-no-results');
        if (noResults) noResults.hidden = matches > 0;
      }
    });

    scope.on(document, 'keydown', (event) => {
      if (event.key === 'Escape') {
        document.querySelectorAll('.branch-picker[open]').forEach((p) => {
          p.open = false;
          p.querySelector('summary')?.focus();
        });
      }
      const panel = event.target.closest?.('.branch-picker-panel');
      if (!panel) return;
      const options = Array.from(panel.querySelectorAll('.branch-option:not([hidden])'));
      if (event.key === 'Enter' && event.target.matches?.('[data-branch-filter]')) {
        event.preventDefault();
        options[0]?.click();
      }
      if (['ArrowDown', 'ArrowUp'].includes(event.key) && !event.target.matches?.('[role=tab]')) {
        event.preventDefault();
        const index = options.indexOf(event.target);
        const next =
          index < 0
            ? event.key === 'ArrowDown'
              ? 0
              : options.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }
      if (['ArrowLeft', 'ArrowRight'].includes(event.key) && event.target.matches?.('[role=tab]')) {
        event.preventDefault();
        const other = panel.querySelector('[role=tab][aria-selected=false]');
        other?.click();
        other?.focus();
      }
    });

    scope.on(document, 'submit', async (event) => {
      const form = event.target;
      if (form.id !== 'branch-form') return;
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      const error = form.querySelector('[data-branch-error]');
      const values = new FormData(form);
      submit.disabled = true;
      error.hidden = true;
      try {
        const branch = await store.api('repos/' + form.dataset.repo + '/branches', {
          method: 'POST',
          body: { name: values.get('name').trim(), from: values.get('from') },
        });
        store.browseCache.clear();
        dialog.close();
        await refreshLive({ force: true });
        location.hash = store.repoHref(form.dataset.repo, 'code', branch.name, form.dataset.path);
        notify('分支 ' + branch.name + ' 已创建。');
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
        submit.disabled = false;
      }
    });
  }

  return {
    controls,
    workspace,
    mount,
    dispose,
    compareHref,
    branchCompareHref,
    showBranches,
    destroy: () => scope.dispose(),
  };
}
