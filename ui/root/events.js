/**
 * Delegated root shell DOM event handlers (actions, filters, forms, keyboard shortcuts).
 * Registered through ../core/lifecycle.js createScope() for deterministic teardown.
 */

import { esc } from '../core/escape.js';
import { createScope } from '../core/lifecycle.js';
import { clearCachedSession } from '../navigation.js';
import { download, downloadZip } from './repo-views.js';
import { icon, parseRoute, writePrefValue } from './store.js';
import { filterTickets, sidebarRepos, uploadPersonalFiles } from './tickets-views.js';

export function bindRootEvents({
  store,
  view,
  dialog,
  rail,
  dialogs,
  repoFilters,
  liveSync,
  render,
  getSessionReady,
}) {
  const scope = createScope();

  scope.on(document, 'click', (event) => {
    if (event.target.closest('.skip-link')) {
      event.preventDefault();
      view.focus();
      return;
    }
    if (event.target.closest('.drawer a')) dialogs.setMenu(false);
    if (event.target.closest('.search-hit,.account-menu a,.version-link')) dialog.close();
    document.querySelectorAll('.code-dropdown[open]').forEach((details) => {
      if (!details.contains(event.target)) details.open = false;
    });

    const filterSummary = event.target.closest('.repo-filter-picker > summary');
    if (filterSummary) {
      const picker = filterSummary.parentElement;
      document.querySelectorAll('.repo-filter-picker[open]').forEach((other) => {
        if (other !== picker) repoFilters.closeFilterPicker(other);
      });
      if (picker.open && !picker.classList.contains('is-closing')) {
        event.preventDefault();
        repoFilters.closeFilterPicker(picker);
      } else if (picker.classList.contains('is-closing')) {
        event.preventDefault();
        repoFilters.cancelPickerClose(picker);
        picker.open = true;
        filterSummary.setAttribute('aria-expanded', 'true');
      }
      return;
    }

    const filterOption = event.target.closest('.repo-filter-option');
    if (filterOption) {
      const picker = filterOption.closest('.repo-filter-picker');
      const nextValue = filterOption.dataset.value || '';
      const prevValue = picker?.querySelector('input[type="hidden"]')?.value || '';
      repoFilters.syncRepoFilterUI(picker, nextValue);
      repoFilters.closeFilterPicker(picker, { restoreFocus: true });
      repoFilters.filterRepos(nextValue !== prevValue);
      return;
    }

    document.querySelectorAll('.repo-filter-picker[open]').forEach((picker) => {
      if (!picker.contains(event.target)) repoFilters.closeFilterPicker(picker);
    });

    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action, repo: name, branch = 'main', path } = button.dataset;
    const repo = store.repos.find((r) => r.name === name);

    switch (action) {
      case 'upload-personal-file':
        document.querySelector('#personal-file')?.click();
        break;
      case 'upload-personal-folder':
        document.querySelector('#personal-folder')?.click();
        break;
      case 'live-login':
        dialogs.localLogin();
        break;
      case 'retry-live':
        liveSync.refreshLive({ force: true }).catch((e) => dialogs.notify(e.message));
        break;
      case 'access-tokens':
        dialogs.tokenMenu();
        break;
      case 'procurement':
        if (store.onServer) location.assign('/procurement/');
        break;
      case 'feishu-login':
        if (store.session?.feishuLoginUrl) {
          clearCachedSession();
          location.assign(store.session.feishuLoginUrl);
        }
        break;
      case 'feishu-link':
        if (store.session?.feishuLoginUrl) location.assign('/auth/feishu?link=1');
        break;
      case 'admin':
        if (store.onServer && store.canOpenAdmin()) location.assign('/admin/');
        break;
      case 'manage-users':
        dialogs.manageUsers();
        break;
      case 'revoke-token':
        store
          .api('tokens/' + button.dataset.token, { method: 'DELETE' })
          .then(dialogs.tokenMenu)
          .catch((e) => dialogs.notify(e.message));
        break;
      case 'search':
        dialogs.search();
        break;
      case 'cad-project':
        dialogs.showCadProject(repo, branch);
        break;
      case 'cad-guide':
        dialogs.cadGuide(repo, branch);
        break;
      case 'lock-file':
      case 'unlock-file':
        dialogs.changeFileLock(button);
        break;
      case 'confirm-unlock':
        dialogs.confirmUnlock(button);
        break;
      case 'file-history':
        dialogs.showFileHistory(repo, branch, path || '');
        break;
      case 'more-history':
        dialogs.showFileHistory(repo, branch, path || '', button.dataset.cursor);
        break;
      case 'find-file':
        dialogs.search('', { repo, branch });
        break;
      case 'new-repo':
        dialogs.newRepo();
        break;
      case 'new-issue':
        dialogs.newIssue(repo);
        break;
      case 'compare':
        dialogs.compare(repo);
        break;
      case 'login':
        dialogs.login(getSessionReady());
        break;
      case 'account':
        dialogs.showAccount();
        break;
      case 'logout':
        dialogs.logout();
        break;
      case 'theme':
        window.GitpolarAppearance.save({ colorMode: store.theme === 'light' ? 'dark' : 'light' })
          .then(dialogs.showAccount)
          .catch((e) => dialogs.notify(e.message));
        break;
      case 'close':
        dialog.close();
        break;
      case 'star':
        if (store.onServer) {
          store
            .api(`repos/${name}/preferences`, {
              method: 'POST',
              body: { kind: 'star', enabled: !store.starred.includes(name) },
            })
            .then(() => liveSync.refreshLive({ force: true }))
            .catch((e) => dialogs.notify(e.message));
          break;
        }
        store.starred = store.starred.includes(name)
          ? store.starred.filter((n) => n !== name)
          : [...store.starred, name];
        writePrefValue('starred', store.starred, store.storageOptions);
        render();
        break;
      case 'watch':
        if (store.onServer) {
          store
            .api(`repos/${name}/preferences`, {
              method: 'POST',
              body: { kind: 'watch', enabled: !store.watched.includes(name) },
            })
            .then(() => liveSync.refreshLive({ force: true }))
            .catch((e) => dialogs.notify(e.message));
          break;
        }
        store.watched = store.watched.includes(name)
          ? store.watched.filter((n) => n !== name)
          : [...store.watched, name];
        writePrefValue('watched', store.watched, store.storageOptions);
        render();
        break;
      case 'pin':
        store.pinned = store.pinned.includes(name)
          ? store.pinned.filter((n) => n !== name)
          : [...store.pinned, name];
        writePrefValue(store.onServer ? 'pinned:' + store.session.user.id : 'pinned', store.pinned, store.storageOptions);
        render();
        dialogs.notify(store.pinned.includes(name) ? '仓库已置顶。' : '已取消置顶。');
        break;
      case 'share':
        dialogs.copyText(new URL(store.repoHref(name), location.href).href);
        break;
      case 'copy-value':
        dialogs.copyText(button.parentElement.querySelector('input').value);
        break;
      case 'copy-file':
        dialogs.copyText(store.filesFor(repo, branch).find((f) => f.path === path).text);
        break;
      case 'raw':
        if (store.onServer) {
          location.assign(`/api/repos/${name}/raw?${new URLSearchParams({ ref: branch, path, download: '1' })}`);
          break;
        }
        {
          const file = store.filesFor(repo, branch).find((f) => f.path === path);
          download(file.path.split('/').at(-1), file.text);
          break;
        }
      case 'download':
        if (store.onServer) {
          location.assign(
            `/api/repos/${name}/archive?${new URLSearchParams({ ref: repo.live?.oid || repo.defaultBranch })}`,
          );
          break;
        }
        downloadZip(store, repo, document.querySelector('#branch-select')?.value || 'main');
        break;
      case 'repo-upload':
        import('../repository-uploads.js')
          .then(({ showUpload }) =>
            showUpload({
              repo,
              branch,
              directory: path,
              expectedHead: button.dataset.head,
              propose: !store.canWriteRepo(repo),
              limits: store.session.uploadLimits,
              api: store.api,
              openDialog: dialogs.openDialog,
              dialog,
              escape: esc,
              repoHref: (n, t, b, p) => store.repoHref(n, t, b, p),
              notify: dialogs.notify,
              refresh: async () => {
                store.browseCache.clear();
                await liveSync.refreshLive({ force: true });
              },
            }),
          )
          .catch((e) => dialogs.notify(e.message));
        break;
      case 'add-file':
        dialogs.editFile(repo, branch);
        break;
      case 'edit-readme':
        dialogs.editFile(repo, branch, 'README.md');
        break;
      case 'ticket-state':
        store.ticketState = button.dataset.state;
        filterTickets(store);
        break;
      case 'fork':
        if (store.onServer) {
          location.hash = store.repoHref(name, 'forks');
          break;
        }
        dialogs.openDialog(
          '新建派生仓库',
          `<p class="dialog-note">未启用仓库派生</p><div class="dialog-actions"><button class="button primary" data-action="download" data-repo="${esc(name)}">${icon('download')}下载 ZIP 压缩包</button></div>`,
        );
        break;
      case 'feed-filter':
        dialogs.openDialog(
          '筛选动态',
          `<label class="field">动态类型<select id="feed-filter" class="select"><option value="all"${store.feedKind === 'all' ? ' selected' : ''}>全部动态</option><option value="issues"${store.feedKind === 'issues' ? ' selected' : ''}>问题</option><option value="pulls"${store.feedKind === 'pulls' ? ' selected' : ''}>合并请求</option></select></label><div class="dialog-actions"><button class="button primary" data-action="apply-feed">应用</button></div>`,
        );
        break;
      case 'apply-feed':
        store.feedKind = document.querySelector('#feed-filter').value;
        dialog.close();
        render();
        break;
      case 'notifications':
        if (store.onServer) {
          location.assign('/notifications/');
          break;
        }
        dialogs.openDialog(
          '通知',
          `<div class="search-results">${store.tickets
            .filter((t) => t.state === 'open')
            .slice(0, 5)
            .map(
              (t) =>
                `<a class="search-hit" href="${store.ticketHref(t)}">${icon(t.kind === 'issues' ? 'issue-opened' : 'git-pull-request')}<span>${esc(t.title)}<small>${store.namespaceLabel()}/${esc(t.repo)} #${t.id}</small></span></a>`,
            )
            .join('')}</div>`,
        );
        break;
      case 'copilot':
        dialogs.openDialog(
          'GitHub Copilot',
          `<p class="dialog-note">此本地预览尚未连接 Copilot。</p><div class="dialog-actions"><a class="button" href="https://github.com/copilot" target="_blank" rel="noopener">打开 GitHub Copilot ${icon('link')}</a></div>`,
        );
        break;
      case 'readme':
        event.preventDefault();
        history.pushState(null, '', store.repoHref(name));
        render();
        document.querySelector('#readme')?.scrollIntoView({ block: 'start' });
        break;
    }
  });

  scope.on(document, 'input', (event) => {
    if (event.target.id === 'cad-filter') dialogs.filterCadFiles();
    if (event.target.id === 'search-query') dialogs.searchResults(event.target.value);
    if (event.target.id === 'repo-filter') repoFilters.filterRepos();
    if (event.target.id === 'ticket-filter') filterTickets(store);
    if (event.target.id === 'sidebar-search') {
      document.querySelector('#sidebar-repos').innerHTML = sidebarRepos(
        store,
        store.workbenchRepos().filter((r) => r.name.toLowerCase().includes(event.target.value.toLowerCase())),
      );
    }
  });

  scope.on(
    document,
    'toggle',
    (event) => {
      if (!event.target.matches?.('.repo-filter-picker')) return;
      const picker = event.target;
      const summary = picker.querySelector('summary');
      if (picker.open) {
        repoFilters.cancelPickerClose(picker);
        summary?.setAttribute('aria-expanded', 'true');
        document.querySelectorAll('.repo-filter-picker[open]').forEach((other) => {
          if (other !== picker) repoFilters.closeFilterPicker(other);
        });
      } else {
        summary?.setAttribute('aria-expanded', 'false');
      }
    },
    true,
  );

  scope.on(document, 'change', (event) => {
    const id = event.target.id;
    if (id === 'cad-kind') dialogs.filterCadFiles();
    if (id === 'personal-file' || id === 'personal-folder') {
      uploadPersonalFiles(store, event.target.files, {
        render,
        refreshLive: liveSync.refreshLive,
        notify: dialogs.notify,
      });
    }
    if (id === 'branch-select') {
      location.hash = store.repoHref(
        event.target.dataset.repo,
        'code',
        event.target.value,
        parseRoute().query.get('path') || '',
      );
    }
    if (id === 'group-filter') {
      repoFilters.syncRepoFilterUI(document.querySelector('#group-picker'), event.target.value);
      repoFilters.filterRepos(true);
    }
    if (id === 'language-filter') {
      repoFilters.syncRepoFilterUI(document.querySelector('#language-picker'), event.target.value);
      repoFilters.filterRepos(true);
    }
  });

  scope.on(document, 'submit', (event) => {
    const form = event.target;
    if (
      !['new-repo-form', 'new-issue-form', 'file-form', 'settings-form', 'local-login-form', 'token-form', 'user-form'].includes(
        form.id,
      )
    ) {
      return;
    }
    event.preventDefault();
    if (form.id === 'local-login-form') return void dialogs.submitLocalLogin(form);
    if (form.id === 'token-form') return void dialogs.createAccessToken(form);
    if (form.id === 'user-form') return void dialogs.submitUser(form);
    if (form.id === 'new-repo-form') return void dialogs.createRepo(form);
    if (form.id === 'new-issue-form') return void dialogs.createIssue(form);
    if (form.id === 'file-form') return void dialogs.saveFile(form);
    if (store.onServer) {
      const data = new FormData(form);
      const payload = { description: data.get('description').trim() };
      const groupSelect = form.querySelector('select[name="group"]');
      if (groupSelect && groupSelect.value.trim() !== (groupSelect.dataset.initialGroup || '')) {
        payload.group = groupSelect.value.trim();
      }
      store
        .api('repos/' + form.dataset.repo, { method: 'PATCH', body: payload })
        .then(() => liveSync.refreshLive({ force: true }))
        .then(() => dialogs.notify('仓库详情已保存到服务器。'))
        .catch((e) => dialogs.notify(e.message));
      return;
    }
    const repo = store.repos.find((r) => r.name === form.dataset.repo);
    repo.description = new FormData(form).get('description').trim();
    writePrefValue(`details:${repo.name}`, { description: repo.description }, store.storageOptions);
    dialogs.notify('仓库详情已保存在当前浏览器中。');
  });

  scope.on(document, 'keydown', (event) => {
    const typing = event.target.matches?.('input,textarea,select,[contenteditable="true"]');
    if (
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') ||
      (event.key === '/' && !typing && !dialog.open && !rail.open)
    ) {
      event.preventDefault();
      dialogs.search();
    }
    if (event.key === 't' && !typing && !dialog.open && !rail.open) {
      const { parts, query } = parseRoute();
      const repo = store.repos.find((r) => r.name === parts[1]);
      if (repo) {
        event.preventDefault();
        dialogs.search('', { repo, branch: query.get('branch') || 'main' });
      }
    }
    if (event.key === 'Enter' && event.target.id === 'search-query') {
      event.preventDefault();
      dialog.querySelector('.search-hit')?.click();
    }
    if (event.key === 'Escape') {
      document.querySelectorAll('.code-dropdown[open]').forEach((details) => {
        details.open = false;
      });
      const openPicker =
        event.target.closest?.('.repo-filter-picker[open]') || document.querySelector('.repo-filter-picker[open]');
      if (openPicker) {
        event.preventDefault();
        repoFilters.closeFilterPicker(openPicker, { restoreFocus: true });
      }
    }
    if (event.key === 'ArrowDown' && event.target.matches?.('.repo-filter-picker > summary')) {
      event.preventDefault();
      const picker = event.target.parentElement;
      repoFilters.cancelPickerClose(picker);
      picker.open = true;
      event.target.setAttribute('aria-expanded', 'true');
      (
        picker.querySelector('.repo-filter-option[aria-checked="true"]') ||
        picker.querySelector('.repo-filter-option')
      )?.focus();
    }
    const filterPanel = event.target.closest?.('.repo-filter-panel');
    if (filterPanel && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const options = Array.from(filterPanel.querySelectorAll('.repo-filter-option'));
      if (options.length) {
        event.preventDefault();
        const index = options.indexOf(event.target);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? options.length - 1
              : index < 0
                ? event.key === 'ArrowDown'
                  ? 0
                  : options.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }
    }
  });

  return { dispose: () => scope.dispose() };
}
