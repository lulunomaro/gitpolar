/**
 * Repository index filters, code/README/CAD/Office previews,
 * auxiliary repository pages, and local ZIP export.
 */

import { esc } from '../core/escape.js';
import { empty, languageBadge, starButton } from './nav.js';
import {
  CAD_LABELS,
  cadKind,
  formatBytes,
  icon,
  labelFor,
  relativeTime,
} from './store.js';

export function createRepoFilterController(store) {
  const reducedMotionQuery =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const pickerCloseTimers = new WeakMap();

  function cancelPickerClose(picker) {
    const timer = pickerCloseTimers.get(picker);
    if (timer) {
      clearTimeout(timer);
      pickerCloseTimers.delete(picker);
    }
    picker.classList.remove('is-closing');
  }

  function closeFilterPicker(picker, { restoreFocus = false, immediate = false } = {}) {
    if (!picker || !picker.open) return;
    cancelPickerClose(picker);
    const summary = picker.querySelector('summary');
    summary?.setAttribute('aria-expanded', 'false');
    if (immediate || reducedMotionQuery.matches) {
      picker.open = false;
      if (restoreFocus) summary?.focus();
      return;
    }
    picker.classList.add('is-closing');
    const timer = setTimeout(() => {
      pickerCloseTimers.delete(picker);
      picker.classList.remove('is-closing');
      picker.open = false;
      if (restoreFocus) summary?.focus();
    }, 125);
    pickerCloseTimers.set(picker, timer);
  }

  function repoFilterPicker({ id, inputId, kind, heading, defaultLabel, ariaLabel, leadingIcon = '', alignEnd = false, items }) {
    const options = items
      .map(
        (item, idx) =>
          `${idx === 1 ? '<div class="repo-filter-sep" role="separator"></div>' : ''}<button type="button" class="repo-filter-option" role="menuitemradio" aria-checked="${item.value === ''}" data-repo-filter="${kind}" data-value="${esc(item.value)}" data-label="${esc(item.label)}">${icon('check', 14, 'repo-filter-check')}<span class="repo-filter-option-text">${esc(item.label)}</span><span class="repo-filter-option-count">${item.count}</span></button>`,
      )
      .join('');
    return `<details class="repo-filter-picker${alignEnd ? ' is-end' : ''}" id="${id}" data-filter-kind="${kind}"><input type="hidden" id="${inputId}" value=""><summary class="button repo-filter-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(ariaLabel)}">${leadingIcon ? icon(leadingIcon, 14, 'repo-filter-icon') : ''}<span class="repo-filter-label">${esc(defaultLabel)}</span>${icon('chevron-down', 12, 'repo-filter-caret')}</summary><div class="repo-filter-panel" role="menu" aria-label="${esc(ariaLabel)}"><div class="repo-filter-panel-head">${esc(heading)}</div><div class="repo-filter-options">${options}</div></div></details>`;
  }

  function syncRepoFilterUI(picker, value) {
    if (!picker) return false;
    const options = Array.from(picker.querySelectorAll('.repo-filter-option'));
    const match = options.find((opt) => opt.dataset.value === value);
    if (!match) return false;
    const input = picker.querySelector('input[type="hidden"]');
    if (input) input.value = value;
    options.forEach((opt) => opt.setAttribute('aria-checked', String(opt === match)));
    const label = picker.querySelector('.repo-filter-label');
    if (label) label.textContent = match.dataset.label || '';
    const trigger = picker.querySelector('.repo-filter-trigger');
    if (trigger) trigger.dataset.active = String(Boolean(value));
    return true;
  }

  function repoRow(repo) {
    return `<li class="repo-row"><div class="repo-row-main"><h2><a href="${store.repoHref(repo.name)}">${esc(repo.name)}</a><span class="label">${esc(labelFor(repo.visibility) || '公开')}</span>${repo.group ? `<span class="label repo-group-label">${esc(repo.group)}</span>` : ''}</h2><p>${esc(repo.description)}</p><div class="repo-metadata">${languageBadge(repo)}${store.onServer && repo.parent ? `<a class="button" href="${store.repoHref(repo.parent)}">派生自 ${esc(repo.parent)}</a>` : ''}${store.onServer && repo.kind === 'album' ? `<a href="/albums/?repo=${encodeURIComponent(repo.name)}">${icon('book')}打开相册</a><span>拥有者 ${esc(repo.creator?.name || repo.creator?.username || '')}</span>` : ''}<span>${icon('star')}${store.onServer ? repo.starCount : store.starred.includes(repo.name) ? 1 : 0}</span><span>更新于${esc(repo.updated)}</span></div></div>${starButton(store, repo)}</li>`;
  }

  function repoIndex() {
    const groups = store.allRepoGroups();
    const languages = [...new Set(store.repos.map((r) => r.language))];
    const groupItems = [
      { value: '', label: '全部分组', count: store.repos.length },
      ...groups.map((group) => ({ value: group, label: group, count: store.repos.filter((r) => (r.group || '') === group).length })),
    ];
    const languageItems = [
      { value: '', label: '全部语言', count: store.repos.length },
      ...languages.map((lang) => ({ value: lang, label: labelFor(lang), count: store.repos.filter((r) => r.language === lang).length })),
    ];
    return `<section class="repo-index"><header class="page-head"><h1>仓库 <span class="count" id="repo-count">${store.repos.length}</span></h1>${store.canContribute() ? `<button class="button primary" data-action="new-repo">${icon('repo')}新建</button>` : ''}</header>
      <div class="filters repo-filters">${repoFilterPicker({ id: 'group-picker', inputId: 'group-filter', kind: 'group', heading: '按所属组筛选', defaultLabel: '全部分组', ariaLabel: '所属组', leadingIcon: 'people', items: groupItems })}<input class="form-input" type="search" id="repo-filter" aria-label="查找仓库" placeholder="查找仓库…">${repoFilterPicker({ id: 'language-picker', inputId: 'language-filter', kind: 'language', heading: '按语言筛选', defaultLabel: '全部语言', ariaLabel: '语言', alignEnd: true, items: languageItems })}</div>
      <ul class="list" id="repo-results">${store.repos.map(repoRow).join('')}</ul></section>`;
  }

  function filterRepos(animate = false) {
    const filterInput = document.querySelector('#repo-filter');
    const groupInput = document.querySelector('#group-filter');
    const languageInput = document.querySelector('#language-filter');
    const results = document.querySelector('#repo-results');
    if (!filterInput || !results) return;
    const needle = filterInput.value.trim().toLowerCase();
    const group = groupInput ? groupInput.value : '';
    const language = languageInput ? languageInput.value : '';
    const matched = store.repos.filter(
      (r) =>
        (!group || (r.group || '') === group) &&
        (!language || r.language === language) &&
        `${r.name} ${r.description} ${r.group || ''}`.toLowerCase().includes(needle),
    );
    const countEl = document.querySelector('#repo-count');
    if (countEl) {
      const nextCount = String(matched.length);
      if (countEl.textContent !== nextCount) {
        countEl.textContent = nextCount;
        if (!reducedMotionQuery.matches && typeof countEl.animate === 'function') {
          countEl.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], {
            duration: 220,
            easing: 'cubic-bezier(.2,.82,.26,1.18)',
          });
        }
      }
    }
    results.classList.remove('repo-results-anim');
    results.innerHTML =
      matched.map(repoRow).join('') ||
      `<li class="empty">${group && !needle && !language ? `「${esc(group)}」暂无仓库。` : '未找到仓库。'}</li>`;
    if (animate && !reducedMotionQuery.matches) {
      void results.offsetWidth;
      results.classList.add('repo-results-anim');
    }
  }

  return { cancelPickerClose, closeFilterPicker, syncRepoFilterUI, repoIndex, repoRow, filterRepos };
}

export function ensureBrowse(store, repo, query, onReady) {
  const ref = query.get('branch') || repo.defaultBranch;
  const path = query.get('path') || '';
  const tip = repo.branchList.find((b) => b.name === ref)?.oid || (/^[0-9a-f]{40}$/.test(ref) ? ref : null);
  const key = JSON.stringify([repo.name, ref, path, tip || 'empty']);
  if (store.browseCache.has(key)) {
    repo.live = store.browseCache.get(key);
    return true;
  }
  const placeholder = { loading: true, ref, path, oid: tip, entries: [], branches: repo.branchList, tags: repo.tagList };
  store.browseCache.set(key, placeholder);
  repo.live = placeholder;
  const hash = location.hash;
  store
    .api('repos/' + repo.name + '/browse?' + new URLSearchParams({ ref, path }))
    .then((data) => {
      store.browseCache.set(key, data);
      if (location.hash === hash) onReady();
    })
    .catch((error) => {
      store.browseCache.set(key, { ...placeholder, loading: false, error: error.message, status: error.status });
      if (location.hash === hash) onReady();
    });
  return true;
}

export function lockControls(store, repo, path, ref, locks, context = 'file') {
  const lock = locks.find((l) => l.path === path);
  const common = `data-repo="${esc(repo.name)}" data-path="${esc(path)}" data-branch="${esc(ref)}" data-context="${context}"`;
  if (!store.canWriteRepo(repo)) {
    return lock ? `<span class="lock-status">${icon('lock')}${esc(lock.owner)}</span>` : '<span class="muted">只读</span>';
  }
  if (!lock) return `<button class="button small" data-action="lock-file" ${common}>${icon('lock')}锁定文件</button>`;
  if (lock.owner === store.session.user.username) {
    return `<button class="button small" data-action="unlock-file" data-lock="${lock.id}" ${common}>${icon('lock')}解锁我的文件</button>`;
  }
  return `<span class="lock-status">${icon('lock')}${esc(lock.owner)}</span>${store.session.user.role === 'admin' ? `<button class="button small" data-action="confirm-unlock" data-lock="${lock.id}" data-owner="${esc(lock.owner)}" ${common}>强制解锁</button>` : ''}`;
}

function inlineMarkdown(text) {
  return esc(text).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

export function markdown(text) {
  const lines = String(text ?? '').split('\n');
  let output = '';
  let paragraph = [];
  let code = [];
  let inCode = false;
  let inList = false;
  const flush = () => {
    if (paragraph.length) {
      output += `<p>${inlineMarkdown(paragraph.join(' '))}</p>`;
      paragraph = [];
    }
  };
  const closeList = () => {
    if (inList) {
      output += '</ul>';
      inList = false;
    }
  };
  for (const line of lines) {
    if (line.startsWith('```')) {
      flush();
      closeList();
      if (inCode) {
        output += `<pre><code>${esc(code.join('\n'))}</code></pre>`;
        code = [];
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      flush();
      closeList();
      output += `<h${heading[1].length}>${inlineMarkdown(heading[2])}</h${heading[1].length}>`;
    } else if (/^- /.test(line)) {
      flush();
      if (!inList) output += '<ul>';
      inList = true;
      output += `<li>${inlineMarkdown(line.slice(2))}</li>`;
    } else if (!line.trim()) {
      flush();
      closeList();
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  flush();
  closeList();
  if (inCode) output += `<pre><code>${esc(code.join('\n'))}</code></pre>`;
  return output;
}

export function renderReadme(store, file, repo, branch) {
  const editable = !store.onServer || (store.canWriteRepo(repo) && repo.branchList.some((b) => b.name === branch));
  return `<section class="panel readme" id="readme" aria-label="项目说明"><div class="readme-tabs"><strong>${icon('book')}项目说明</strong>${store.onServer ? '' : `<span class="muted">${icon('shield')}MIT 许可证</span>`}${editable ? '<button class="button icon-button ghost" data-action="edit-readme" data-repo="' + esc(repo.name) + '" data-branch="' + esc(branch) + '" aria-label="编辑项目说明">' + icon('pencil') + '</button>' : ''}</div><div class="markdown">${markdown(file.text)}</div></section>`;
}

export function codePreview(file, repo, branch) {
  const lines = file.text.split('\n');
  return `<section class="panel" aria-label="源文件"><header class="code-heading">${icon('code')}<strong>代码</strong><span>${lines.length} 行 · ${new TextEncoder().encode(file.text).length} 字节</span><button class="button small" data-action="raw" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}" data-path="${esc(file.path)}">原始文件</button><button class="button icon-button small" data-action="copy-file" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}" data-path="${esc(file.path)}" aria-label="复制文件内容">${icon('copy')}</button></header><pre class="code-body" tabindex="0">${lines.map((line, i) => `<span class="code-line"><span class="line-number" aria-hidden="true">${i + 1}</span><code>${esc(line)}</code></span>`).join('')}</pre></section>`;
}

export function liveCodeMenu(store, repo, ref) {
  const clone = `${location.origin}/${store.session.namespace}/${encodeURIComponent(repo.name)}.git`;
  return `<details class="code-dropdown"><summary class="button primary">${icon('code')}代码${icon('chevron-down', 12)}</summary><div class="code-dropdown-panel"><div class="code-dropdown-title">${icon('code')}克隆</div><div class="code-dropdown-body"><div class="code-tabs"><strong>${location.protocol === 'https:' ? 'HTTPS' : 'HTTP'}</strong></div><div class="copy-field"><input class="form-input mono" readonly aria-label="仓库地址" value="${esc(clone)}"><button class="button" data-action="copy-value" aria-label="复制仓库地址">${icon('copy')}</button></div><p class="dialog-note setup-note">用户名：${esc(store.session.user.username)}</p></div><a class="download-row" download href="${esc(store.archiveUrl(repo, ref))}">${icon('download')}下载 ZIP 压缩包</a></div></details>`;
}

export function codeMenu(store, repo) {
  if (store.onServer) return liveCodeMenu(store, repo, repo.live?.ref || repo.defaultBranch);
  const url = new URL(store.repoHref(repo.name), location.href).href;
  return `<details class="code-dropdown"><summary class="button primary">${icon('code')}代码${icon('chevron-down', 12)}</summary><div class="code-dropdown-panel"><div class="code-dropdown-title">${icon('code')}本地</div><div class="code-dropdown-body"><h3>打开此仓库</h3><div class="code-tabs"><strong>本地地址</strong></div><div class="copy-field"><input class="form-input mono" readonly aria-label="仓库地址" value="${esc(url)}"><button class="button" data-action="copy-value" aria-label="复制仓库地址">${icon('copy')}</button></div></div><button class="download-row" data-action="download" data-repo="${esc(repo.name)}">${icon('download')}下载 ZIP 压缩包</button></div></details>`;
}

export function liveFilePage(store, repo, { repositoryNavigation, isGithub }) {
  const data = repo.live;
  const ref = data.ref || repo.defaultBranch;
  const snapshot = data.oid || ref;
  const url = `${location.origin}/${store.session.namespace}/${encodeURIComponent(repo.name)}.git`;
  const officeUrl = (path, branch, create = false) =>
    '/office/?' +
    new URLSearchParams({
      repo: repo.name,
      path,
      ref: data.oid || '0'.repeat(40),
      ...(branch ? { branch } : {}),
      ...(create ? { new: '1' } : {}),
    });
  const newWord = (dir = '') =>
    store.canWriteRepo(repo) && repo.kind !== 'album'
      ? `<a class="button" href="${esc(officeUrl(dir, ref, true))}">新建 Word</a>`
      : '';
  function uploadEntry() {
    if (!store.canContribute() || data.loading || data.error || data.file || data.missing) return '';
    if (repo.kind === 'album') return `<a class="button" href="/albums/?repo=${encodeURIComponent(repo.name)}#/pulls">相册投稿</a>`;
    const own = store.canWriteRepo(repo);
    if (data.empty && !own) return '';
    return `<button class="button" data-action="repo-upload" data-repo="${esc(repo.name)}" data-branch="${esc(ref)}" data-path="${esc(data.path || '')}" data-head="${esc(data.oid || '0'.repeat(40))}">${own ? '上传文件' : '上传文件并提 PR'}</button>`;
  }
  if (data.empty) {
    return `<section class="panel markdown"><h2>快速开始</h2>${uploadEntry()} ${newWord()}<pre><code>git clone ${esc(url)} ${esc(repo.name)}\ncd ${esc(repo.name)}\ngit add .\ngit commit -m "初始提交"\ngit push -u origin main</code></pre></section>`;
  }
  const isBranch = data.branches.some((b) => b.name === ref);
  const compareLink = `<a class="button" href="${esc(repositoryNavigation.branchCompareHref(repo, data, data.file || data.missing ? data.path : ''))}">${icon('git-pull-request')}比较</a>`;
  const cadButton = `<button class="button" data-action="cad-project" data-repo="${esc(repo.name)}" data-branch="${esc(snapshot)}">${icon('file-directory-fill')}SolidWorks</button>`;
  const github = isGithub();
  const navigationTools = github
    ? `<button class="button gh-go-file" data-action="find-file" data-repo="${esc(repo.name)}" data-branch="${esc(ref)}" aria-label="查找文件">${icon('search')}<span>查找文件</span><kbd>t</kbd></button><details class="gh-list-filter gh-repo-tools"><summary class="button icon-button" aria-label="更多仓库工具">${icon('kebab-horizontal')}</summary><nav aria-label="仓库工具">${compareLink}<a href="${store.repoHref(repo.name, 'graph')}">${icon('git-branch')}提交图</a>${cadButton}</nav></details>`
    : compareLink + cadButton;
  const toolbar = `<div class="file-toolbar">${repositoryNavigation.controls(repo, data)}<div class="toolbar-end">${navigationTools}${isBranch ? uploadEntry() : ''}${store.canWriteRepo(repo) && isBranch && (repo.kind !== 'album' || store.session.user.role !== 'reader') ? `<button class="button" data-action="add-file" data-repo="${esc(repo.name)}" data-branch="${esc(ref)}">新建文本文件</button>` : ''}${isBranch && !data.file && !data.missing ? newWord(data.path) : ''}${liveCodeMenu(store, repo, snapshot)}</div></div>`;
  const tagName = ref.startsWith('refs/tags/') ? ref.slice(10) : '';
  const version = !isBranch
    ? `<div class="version-banner">${icon('git-commit')}${tagName ? '当前标签 <strong>' + esc(tagName) + '</strong>' : '当前版本'} <code>${esc(snapshot.slice(0, 7))}</code><a href="${store.repoHref(repo.name, 'code', repo.defaultBranch, data.path)}">返回 ${esc(repo.defaultBranch)}</a></div>`
    : '';
  const paths = data.path.split('/').filter(Boolean);
  const breadcrumb = data.path
    ? `<nav class="file-crumb"><a href="${store.repoHref(repo.name, 'code', ref)}">${esc(repo.name)}</a>${paths.map((p, i) => `<span>/</span><a href="${store.repoHref(repo.name, 'code', ref, paths.slice(0, i + 1).join('/'))}">${esc(p)}</a>`).join('')}</nav>`
    : '';
  if (data.loading) return toolbar + version + breadcrumb + '<div class="panel empty" role="status">正在读取此版本的文件…</div>';
  if (data.error) return toolbar + breadcrumb + empty('无法加载仓库', data.error);
  if (data.missing) {
    return (
      toolbar +
      version +
      breadcrumb +
      `<section class="panel empty missing-file">${icon('file', 32)}<h2>此分支中没有这个文件或目录</h2><p><strong>${esc(data.ref)}</strong> · <code>${esc(snapshot.slice(0, 7))}</code></p><p>${esc(data.path)}</p><a class="button" href="${esc(store.repoHref(repo.name, 'code', ref))}">返回此分支根目录</a></section>`
    );
  }
  const historyButton = (path) =>
    `<a class="button small" href="${esc('#/repos/' + repo.name + '/graph?' + new URLSearchParams({ path, commit: snapshot }))}">提交图</a><a class="button small" href="${esc('#/repos/' + repo.name + '/compare?' + new URLSearchParams({ head: snapshot, path }))}">比较</a><button class="button small" data-action="file-history" data-repo="${esc(repo.name)}" data-branch="${esc(snapshot)}" data-path="${esc(path)}">${icon('history')}历史记录</button>`;
  if (data.file) {
    const file = data.file;
    const kind = cadKind(file.path);
    const lock = (data.locks || []).find((l) => l.path === file.path);
    const viewer = /\.(sldasm|sldprt|step|stp|stl)$/i.test(file.path)
      ? '<div class="cad-viewer" data-cad-viewer data-repo="' + esc(repo.name) + '" data-ref="' + esc(snapshot) + '" data-path="' + esc(file.path) + '"></div>'
      : '';
    const fileHistory = `<div class="file-version-bar"><span>${icon('git-commit')}${esc(snapshot.slice(0, 7))}</span>${historyButton(file.path)}</div>`;
    if (/\.(pptx?|ppsx?|odp)$/i.test(file.path)) {
      return `${toolbar}${version}${breadcrumb}<section class="panel"><div class="code-heading">${icon('file')}<strong>${esc(file.name)}</strong></div>${fileHistory}<gitpolar-slides data-repo="${esc(repo.name)}" data-ref="${esc(snapshot)}" data-path="${esc(file.path)}"></gitpolar-slides></section>`;
    }
    if (/\.docx?$/i.test(file.path)) {
      const edit = isBranch && store.canWriteRepo(repo) && repo.kind !== 'album' && (!lock || lock.owner === store.session.user.username);
      return `${toolbar}${version}${breadcrumb}<section class="panel">${fileHistory}<div class="gp-office-card"><h3>${icon('file')} ${esc(file.name)}</h3><a class="button primary" href="${esc(officeUrl(file.path, isBranch && (edit || /\.docx$/i.test(file.path)) ? ref : ''))}">${edit ? (/\.doc$/i.test(file.path) ? '转为 DOCX 编辑' : '协作编辑 Word') : '查看 Word'}</a><a class="button" href="${esc(store.rawUrl(repo, snapshot, file.path))}">下载原件</a></div></section>`;
    }
    if (file.binary) {
      return `${toolbar}${version}${breadcrumb}<section class="panel"><div class="code-heading">${icon('file')}<strong>${esc(file.name)}</strong><span>${formatBytes(file.size)}${file.lfs ? ' · Git LFS' : ''}</span></div>${fileHistory}<div class="cad-file-preview"><span class="label">${kind ? 'SolidWorks · ' + CAD_LABELS[kind] : '二进制文件'}</span>${icon(kind === 'assembly' ? 'file-directory-fill' : 'file', 48)}<h2>${esc(file.name)}</h2>${viewer}${file.lfs && !file.lfsAvailable ? '<p>LFS 原始文件缺失</p>' : ''}<div class="cad-file-actions">${!file.lfs || file.lfsAvailable ? `<a class="button primary" href="${esc(store.rawUrl(repo, snapshot, file.path))}">${icon('download')}下载文件</a>` : ''}${lockControls(store, repo, file.path, snapshot, data.locks || [])}</div><p class="cad-lock-note">${lock ? '锁定人： ' + esc(lock.owner) + ' · ' + esc(relativeTime(lock.locked_at)) : '未锁定'}</p>${kind ? `<div class="cad-project-note"><a class="button" download href="${esc(store.archiveUrl(repo, snapshot))}">${icon('download')}下载工程 · ${esc(snapshot.slice(0, 7))}</a></div>` : ''}</div></section>`;
    }
    return toolbar + version + breadcrumb + fileHistory + codePreview(file, repo, ref);
  }
  const parent = data.path
    ? `<li><a class="file-row" href="${esc(store.repoHref(repo.name, 'code', ref, paths.slice(0, -1).join('/')))}"><span class="file-name">${icon('arrow-left')}..</span></a></li>`
    : '';
  const commit = data.commit;
  const summary = github
    ? `${store.avatar(commit.author, 'small')}<strong>${esc(commit.authorName || commit.author)}</strong><a class="summary-message" href="${esc('#/repos/' + repo.name + '/graph?' + new URLSearchParams({ commit: snapshot }))}">${esc(commit.message)}</a><code class="summary-hash">${esc(commit.hash)}</code><time class="summary-date" datetime="${esc(commit.date)}">${esc(relativeTime(commit.date))}</time><button class="button small ghost" data-action="file-history" data-repo="${esc(repo.name)}" data-branch="${esc(snapshot)}" data-path="">${icon('history')}<strong>${data.commitCount ?? ''}</strong> 提交记录</button>`
    : `${store.avatar(commit.author, 'small')}<strong>${esc(commit.authorName || commit.author)}</strong><span class="summary-message">${esc(commit.message)}</span><span class="summary-hash">${esc(commit.hash)}</span>${historyButton('')}`;
  const tableHead = github ? '<li class="file-table-heading"><span>名称</span><span>最近提交说明</span><span>最近提交时间</span></li>' : '';
  const entries = [...data.entries].sort(
    (a, b) => Number(b.type === 'tree') - Number(a.type === 'tree') || a.name.localeCompare(b.name),
  );
  return `${toolbar}${version}${breadcrumb}<section class="panel" aria-label="仓库文件"><div class="file-summary">${summary}</div><ul class="list file-list">${tableHead}${parent}${entries.map((e) => `<li><a class="file-row" href="${esc(store.repoHref(repo.name, 'code', ref, e.path))}"><span class="file-name">${icon(e.type === 'tree' ? 'file-directory-fill' : 'file', 16, e.type === 'tree' ? 'folder' : '')}${esc(e.name)}${data.locks.some((l) => l.path === e.path) ? icon('lock', 12) : ''}</span><span class="file-note">${esc(e.lastCommit.message)}</span><span class="file-age">${relativeTime(e.lastCommit.date)}</span></a></li>`).join('')}</ul></section>${data.readme?.text ? renderReadme(store, data.readme, repo, ref) : ''}`;
}

export function filePage(store, repo, query, deps) {
  if (store.onServer) return liveFilePage(store, repo, deps);
  const branches = ['main', ...Object.keys(repo.branches)];
  const branch = branches.includes(query.get('branch')) ? query.get('branch') : 'main';
  const path = query.get('path') || '';
  const files = store.filesFor(repo, branch);
  const commit = repo.branches[branch]?.commit ?? repo.commit;
  const found = files.find((f) => f.path === path);
  const prefix = path ? path + '/' : '';
  const entries = new Map();
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const [name, ...tail] = file.path.slice(prefix.length).split('/');
    entries.set(name, { name, folder: tail.length > 0, note: file.note });
  }
  const ordered = [...entries.values()].sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
  const toolbar = `<div class="file-toolbar"><label class="branch-select">${icon('git-branch')}<select id="branch-select" aria-label="选择分支" data-repo="${esc(repo.name)}">${branches.map((b) => `<option${b === branch ? ' selected' : ''}>${esc(b)}</option>`).join('')}</select></label><span class="branch-meta">${icon('git-branch')}<strong>${branches.length}</strong> 分支</span><span class="branch-meta">${icon('tag')}<strong>0</strong> 标签</span>
    <div class="toolbar-end"><button class="button go-file" data-action="find-file" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}" aria-label="查找文件">${icon('search')}<span>查找文件</span><kbd>t</kbd></button><button class="button" data-action="add-file" data-repo="${esc(repo.name)}" data-branch="${esc(branch)}">添加文件${icon('chevron-down', 12)}</button>${codeMenu(store, repo)}</div></div>`;
  const crumbs = [`<a href="${store.repoHref(repo.name, 'code', branch)}">${esc(repo.name)}</a>`];
  path
    .split('/')
    .filter(Boolean)
    .forEach((segment, i, parts) =>
      crumbs.push(
        i === parts.length - 1
          ? `<span>${esc(segment)}</span>`
          : `<a href="${esc(store.repoHref(repo.name, 'code', branch, parts.slice(0, i + 1).join('/')))}">${esc(segment)}</a>`,
      ),
    );
  const breadcrumb = path ? `<nav class="file-crumb" aria-label="文件路径">${crumbs.join('<span class="muted">/</span>')}</nav>` : '';
  if (found) return toolbar + breadcrumb + codePreview(found, repo, branch);
  if (!ordered.length) return toolbar + empty('未找到路径', '');
  const parent = path
    ? `<li><a class="file-row" href="${esc(store.repoHref(repo.name, 'code', branch, path.split('/').slice(0, -1).join('/')))}"><span class="file-name">${icon('arrow-left')}..</span></a></li>`
    : '';
  const readme = !path && files.find((f) => f.path === 'README.md');
  return `${toolbar}${breadcrumb}<section class="panel" aria-label="仓库文件">
    <div class="file-summary">${store.avatar(commit.author, 'small')}<strong>${esc(commit.authorName || commit.author)}</strong><span class="summary-message">${esc(commit.message)}</span>${icon('check', 14, 'muted')}<span class="summary-hash">${esc(commit.hash)}</span><span class="commit-time">${esc(repo.updated)}</span><span class="commit-history">${icon('history')}历史记录</span></div>
    <ul class="list file-list">${parent}${ordered.map((entry) => `<li><a class="file-row" href="${esc(store.repoHref(repo.name, 'code', branch, prefix + entry.name))}"><span class="file-name">${icon(entry.folder ? 'file-directory-fill' : 'file', 16, entry.folder ? 'folder' : '')}${esc(entry.name)}</span><span class="file-note">${esc(entry.note)}</span><span class="file-age">${esc(repo.updated)}</span></a></li>`).join('')}</ul></section>
    ${readme ? renderReadme(store, readme, repo, branch) : ''}`;
}

export function liveRepoAbout(store, repo) {
  const data = repo.live || {};
  const locks = data.locks || [];
  const commit = data.commit || repo.commit;
  const ref = data.ref || repo.defaultBranch;
  const latest = data.oid && data.oid !== repo.commit.oid ? '当前提交' : '最近提交';
  return (
    '<aside class="repo-about"><section class="about-section"><div class="section-head"><h2>关于</h2><a class="icon-link" href="' +
    store.repoHref(repo.name, 'settings') +
    '" aria-label="编辑仓库详情">' +
    icon('gear') +
    '</a></div><p>' +
    esc(repo.description || '暂无描述。') +
    '</p><div class="topic-tags"><span class="topic">' +
    esc(store.session.namespace) +
    '</span><span class="topic">Git</span><span class="topic">Git LFS</span></div><div class="about-links">' +
    (repo.group ? '<span>' + icon('people') + '所属组：' + esc(repo.group) + '</span>' : '') +
    '<span>' +
    icon('lock') +
    '团队内部仓库</span><span>' +
    icon('star') +
    repo.starCount +
    ' 次收藏</span><span>' +
    icon('git-branch') +
    repo.branchList.length +
    ' 个分支</span></div></section><section class="about-section"><h2>' +
    latest +
    '</h2><p>' +
    (commit.author ? store.avatar(commit.author) + ' ' + esc(commit.authorName || commit.author) : '暂无提交') +
    '</p><small>' +
    esc(commit.message) +
    '</small></section><section class="about-section"><h2>文件锁 <span class="count">' +
    locks.length +
    '</span></h2>' +
    (locks.length
      ? locks
          .map(
            (l) =>
              '<div class="lock-entry"><p>' +
              icon('lock') +
              '<a href="' +
              esc(store.repoHref(repo.name, 'code', ref, l.path)) +
              '">' +
              esc(l.path) +
              '</a></p><small>' +
              esc(l.owner) +
              '</small></div>',
          )
          .join('')
      : '<small>当前没有已锁定的文件</small>') +
    '</section></aside>'
  );
}

export function repoAbout(store, repo) {
  if (store.onServer) return liveRepoAbout(store, repo);
  const name = esc(repo.name);
  const single = repo.language !== 'JavaScript';
  return `<aside class="repo-about" aria-label="仓库信息">
    <section class="about-section"><div class="section-head"><h2>关于</h2><a class="icon-link" href="${store.repoHref(repo.name, 'settings')}" aria-label="编辑仓库详情">${icon('gear')}</a></div><p>${esc(repo.description)}</p><div class="topic-tags"><span class="topic">机器人</span><span class="topic">仿真</span><span class="topic">polar-lab</span></div><div class="about-links">
      <a href="${store.repoHref(repo.name)}" data-action="readme" data-repo="${name}">${icon('book')}项目说明</a><a href="${store.repoHref(repo.name, 'code', 'main', 'LICENSE')}">${icon('shield')}MIT 许可证</a><a href="${store.repoHref(repo.name, 'insights')}">${icon('graph')}动态</a><span>${icon('star')}<strong>${store.onServer ? repo.starCount : store.starred.includes(repo.name) ? 1 : 0}</strong> 次收藏</span><span>${icon('eye')}<strong>${store.watched.includes(repo.name) ? 1 : 0}</strong> 人关注</span><span>${icon('repo-forked')}<strong>0</strong> 个派生仓库</span></div></section>
    <section class="about-section"><h2>发行版</h2><small>暂无已发布的版本</small></section><section class="about-section"><h2>软件包</h2><small>暂无已发布的软件包</small></section>
    <section class="about-section"><h2>贡献者 <span class="count">3</span></h2><a class="contributors" href="${store.repoHref(repo.name, 'insights')}" aria-label="查看贡献者">${['linan', 'yuchen', 'momo'].map((n) => store.avatar(n, 'large')).join('')}</a></section>
    <section class="about-section"><h2>编程语言</h2><div class="language-bar${single ? ' language-single lang-' + repo.language.toLowerCase() : ''}">${single ? '' : '<span class="language-primary"></span><span class="language-secondary"></span><span class="language-other"></span>'}</div><div class="language-legend">${languageBadge(repo)}${single ? '<span class="muted">100.0%</span>' : '<span class="muted">78.0%</span><span><i class="lang-css"></i>CSS <span class="muted">14.0%</span></span><span><i class="lang-html"></i>HTML <span class="muted">8.0%</span></span>'}</div></section>
  </aside>`;
}

export function auxiliaryPage(store, repo, tab, { githubApp, collab, getGithubContext }) {
  if (store.onServer && githubApp?.isGithub() && ['actions', 'security', 'wiki', 'insights'].includes(tab)) {
    return githubApp.repositoryOverview(getGithubContext(), repo, tab);
  }
  if (tab === 'actions') return `<header class="page-head"><h1>所有工作流</h1></header>${empty('开始使用自动化工作流', '', 'play')}`;
  if (tab === 'projects') {
    const items = store.tickets.filter((t) => t.repo === repo.name);
    return `<header class="page-head"><h1>项目</h1><span class="label">仓库看板</span></header><div class="project-board">${[
      ['待处理', (t) => t.kind === 'issues' && t.state === 'open'],
      ['进行中', (t) => t.kind === 'pulls' && t.state === 'open'],
      ['已完成', (t) => t.state === 'closed'],
    ]
      .map(
        ([name, test]) =>
          `<section class="project-column"><h3>${name} <span class="count">${items.filter(test).length}</span></h3>${items.filter(test).map((t) => `<a class="project-card" href="${store.ticketHref(t)}"><small>${esc(repo.name)} #${t.id}</small>${esc(t.title)}</a>`).join('')}</section>`,
      )
      .join('')}</div>`;
  }
  if (tab === 'wiki') {
    return `<header class="page-head"><h1>${esc(repo.name)} 知识库</h1></header><section class="panel markdown"><h1>首页</h1><p>${esc(repo.description)}</p><h2>文档</h2><ul>${store.filesFor(repo).filter((f) => f.path.endsWith('.md')).map((f) => `<li><a href="${store.repoHref(repo.name, 'code', 'main', f.path)}">${esc(f.path)}</a></li>`).join('')}</ul></section>`;
  }
  if (tab === 'security') {
    return `<header class="page-head"><h1>安全概览</h1></header><div class="panel"><div class="workflow-row">${icon('shield')}<div><strong>安全策略</strong><small>未配置</small></div></div><div class="workflow-row">${icon('lock')}<div><strong>私密漏洞报告</strong><small>未配置</small></div></div><div class="workflow-row">${icon('code-square')}<div><strong>代码扫描</strong><small>未配置</small></div></div></div>`;
  }
  if (tab === 'insights') {
    const items = store.tickets.filter((t) => t.repo === repo.name);
    const authors = [...new Set([repo.commit.author, ...items.map((t) => t.author)])];
    return `<header class="page-head"><h1>活跃度</h1><span class="label">仓库概览</span></header><div class="insight-grid">${[
      ['已合并的请求', items.filter((t) => t.kind === 'pulls' && t.state === 'closed').length],
      ['未关闭的问题', items.filter((t) => t.kind === 'issues' && t.state === 'open').length],
      ['文件', store.filesFor(repo).length],
    ]
      .map(([label, count]) => `<div class="panel insight-card"><span class="muted">${label}</span><strong>${count}</strong></div>`)
      .join('')}</div><section class="panel readme"><div class="markdown"><h2>贡献者</h2>${authors.map((author) => `<p>${store.avatar(author)} <strong>${esc(author)}</strong></p>`).join('')}</div></section>`;
  }
  const rules = store.onServer ? collab?.rules(getGithubContext(), repo) || '' : '';
  const settingsGroupField = store.onServer
    ? (() => {
        const current = repo.group || '';
        if (store.isRepoGroupAdmin()) {
          const options = [...new Set([...store.selectableRepoGroups, ...(current ? [current] : [])])];
          return `<label class="field">所属组<select name="group" class="select" data-initial-group="${esc(current)}"><option value=""${!current ? ' selected' : ''}>未分组（公共）</option>${options.map((g) => `<option value="${esc(g)}"${g === current ? ' selected' : ''}>${esc(g)}</option>`).join('')}</select></label>`;
        }
        if (store.canManageRepo(repo) && store.currentUserGroups.length > 1 && current && store.currentUserGroups.includes(current)) {
          return `<label class="field">所属组<select name="group" class="select" data-initial-group="${esc(current)}">${store.currentUserGroups.map((g) => `<option value="${esc(g)}"${g === current ? ' selected' : ''}>${esc(g)}</option>`).join('')}</select></label>`;
        }
        return `<label class="field">所属组<input value="${esc(current || '未分组')}" readonly></label>`;
      })()
    : '';
  return `<div class="settings-layout"><nav class="settings-nav" aria-label="仓库设置"><a class="active" href="${store.repoHref(repo.name, 'settings')}">${icon('gear')}常规</a><a href="${store.repoHref(repo.name, 'security')}">${icon('shield')}安全</a><a href="${store.repoHref(repo.name, 'actions')}">${icon('play')}自动化</a></nav><section class="settings-main"><h2>常规</h2>${rules}<form id="settings-form" data-repo="${esc(repo.name)}"><label class="field">仓库名称<input value="${esc(repo.name)}" readonly></label>${settingsGroupField}<label class="field">描述<textarea name="description" rows="3" maxlength="240">${esc(repo.description)}</textarea></label><div class="dialog-actions"><button class="button primary" type="submit">保存更改</button></div></form></section></div>`;
}

export function repoPage(store, repo, tab, query, ticket, id, deps) {
  const { repositoryNavigation, githubApp, collab, getGithubContext, renderTicketPage, renderTicketDetail } = deps;
  const name = esc(repo.name);
  const watch = store.watched.includes(repo.name);
  const files = tab === 'code' ? `<div class="repo-files">${filePage(store, repo, query, deps)}</div>` : '';
  const codeLayout =
    tab === 'code' ? (store.onServer && query.get('path') ? files : `<div class="repo-layout">${files}${repoAbout(store, repo)}</div>`) : '';
  const collabHtml = store.onServer ? collab?.repoPage(getGithubContext(), repo, tab, id, query) : null;
  const content =
    collabHtml ??
    (tab === 'code'
      ? store.onServer
        ? repositoryNavigation.workspace(repo, codeLayout)
        : codeLayout
      : ticket
        ? renderTicketDetail(store, ticket)
        : id
          ? empty('页面未找到', '')
          : ['issues', 'pulls'].includes(tab)
            ? renderTicketPage(store, tab, repo.name, deps)
            : auxiliaryPage(store, repo, tab, deps));

  return `<header class="repo-heading" data-repo-tab="${esc(tab)}"><div class="repo-identity">${githubApp?.isGithub() ? store.avatar(repo.owner, 'large org') : icon('repo')}<h1><a href="#/repos">${store.namespaceLabel()}</a><span class="muted"> / </span><a class="repo-heading-name" href="${store.repoHref(repo.name)}">${name}</a></h1><span class="label">${esc(labelFor(repo.visibility) || '公开')}</span>${repo.group ? `<span class="label repo-group-label">${esc(repo.group)}</span>` : ''}</div>
    <div class="repo-heading-actions">
      ${store.onServer && repo.parent ? `<a class="button" href="${store.repoHref(repo.parent)}">派生自 ${esc(repo.parent)}</a>` : ''}${store.onServer && repo.kind === 'album' ? `<a class="button primary" href="/albums/?${esc(new URLSearchParams({ repo: repo.name, ref: query.get('branch') || repo.defaultBranch }))}">${icon('book')}可视化相册</a>` : ''}
      ${store.onServer ? `<a class="button" href="${store.repoHref(repo.name, 'packages')}">软件包</a>` : ''}
      <button class="button" data-action="pin" data-repo="${name}" aria-pressed="${store.pinned.includes(repo.name)}">${icon('pin')}${store.pinned.includes(repo.name) ? '已置顶' : '置顶'}</button>
      <button class="button" data-action="watch" data-repo="${name}" aria-pressed="${watch}">${icon('eye')}${watch ? '取消关注' : '关注'}<span class="count">${store.onServer ? repo.watchCount || 0 : watch ? 1 : 0}</span>${icon('chevron-down', 12)}</button>
      ${repo.kind !== 'album' ? `<button class="button" data-action="fork" data-repo="${name}">${icon('repo-forked')}派生<span class="count">${repo.forkCount || 0}</span></button>` : ''}
      ${starButton(store, repo)}
    </div></header>${content}`;
}

export function download(name, bytes, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadZip(store, repo, branch = 'main') {
  const encode = (value) => new TextEncoder().encode(value);
  const chunks = [];
  const directory = [];
  let offset = 0;
  const crc = (bytes) => {
    let sum = 0xffffffff;
    for (const byte of bytes) {
      sum ^= byte;
      for (let bit = 0; bit < 8; bit++) sum = (sum >>> 1) ^ (0xedb88320 & -(sum & 1));
    }
    return (sum ^ 0xffffffff) >>> 0;
  };
  for (const file of store.filesFor(repo, branch)) {
    const name = encode(`${repo.name}-${branch.replaceAll('/', '-')}/${file.path}`);
    const body = encode(file.text);
    const checksum = crc(body);
    const header = new Uint8Array(30 + name.length);
    const h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x0800, true);
    h.setUint16(12, 33, true);
    h.setUint32(14, checksum, true);
    h.setUint32(18, body.length, true);
    h.setUint32(22, body.length, true);
    h.setUint16(26, name.length, true);
    header.set(name, 30);
    const entry = new Uint8Array(46 + name.length);
    const d = new DataView(entry.buffer);
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(4, 20, true);
    d.setUint16(6, 20, true);
    d.setUint16(8, 0x0800, true);
    d.setUint16(14, 33, true);
    d.setUint32(16, checksum, true);
    d.setUint32(20, body.length, true);
    d.setUint32(24, body.length, true);
    d.setUint16(28, name.length, true);
    d.setUint32(42, offset, true);
    entry.set(name, 46);
    chunks.push(header, body);
    directory.push(entry);
    offset += header.length + body.length;
  }
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, directory.length, true);
  e.setUint16(10, directory.length, true);
  e.setUint32(
    12,
    directory.reduce((sum, entry) => sum + entry.length, 0),
    true,
  );
  e.setUint32(16, offset, true);
  download(`${repo.name}.zip`, new Blob([...chunks, ...directory, end]), 'application/zip');
}
