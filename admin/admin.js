import { statePanel } from './modules/format.js';
import { $, getPage, getModal, getModalContent, sections, state, filters, isSelf, isFullAdminSession, canUseAdminConsole, selectedSection, clearAdminSession, api, errorMessage, toast, setAccount, gate, handleAccess, closeMobileNav } from './modules/state.js';
import { openDialog, closeDialog, copyLine, copyPreBlock } from './modules/dialog.js';
import { installAdminCombos } from './modules/combos.js';
import { renderOverview, renderDeployment } from './modules/view-storage.js';
import { focusDutyUnassignedAfterAssign, renderDuties, syncAssignDutyFields, submitDutyInlineForm, clickDutyOpButton, handleDutyPageInput, handleDutyPageAction, buildDutyDialogRequest } from './modules/view-duties.js';
import { renderSuperAdmins, renderList, updateRows, showCreateUser, updateEditButton, showPassword, showRevoke, renderBitLearners, showCreateBitLearner, showBatchBitLearners, renderAgencyAccounts, generatedAgencyPassword, showCreateAgency, handleAccountPageInput, handleAccountPageAction, handleAccountDialogResult, buildAccountDialogRequest } from './modules/view-accounts.js';
import { renderMcpTokensPage, syncAdminUserMcpScopesForSelectedUser, applyAdminUserMcpPreset, showCreateUserMcpToken, showCreateMcpToken, renderAppSync, showCreateAppSyncFeature, showCreateAppSyncToken, handleIntegrationPageAction, handleIntegrationDialogResult, buildIntegrationDialogRequest } from './modules/view-integrations.js';

const sectionRenderers = {
  overview: renderOverview, 'app-sync': renderAppSync, deployment: renderDeployment,
  'super-admins': renderSuperAdmins, duties: renderDuties, 'bit-learners': renderBitLearners,
  'agency-accounts': renderAgencyAccounts, 'mcp-tokens': renderMcpTokensPage,
};

export async function start() {
  const retry = $('#retry-session');
  if (retry) retry.disabled = true;
  try {
    const session = await api('/api/session');
    state.session = session;
    state.strictFeishu = session.authProvider === 'feishu';
    if (!session.user) { gate(session.setupRequired && !state.strictFeishu ? 'setup' : 'signIn'); return; }
    if (!canUseAdminConsole(session)) { gate('denied'); return; }
    const fullAdmin = isFullAdminSession(session);
    const superAdmin = Boolean(session.user.superAdmin);
    setAccount(session.user);
    for (const sec of ['overview', 'app-sync', 'repositories', 'users', 'locks', 'deployment']) {
      const el = $(`[data-section="${sec}"]`);
      if (el) el.hidden = !fullAdmin;
    }
    const superEl = $('[data-section="super-admins"]');
    if (superEl) superEl.hidden = !fullAdmin || !superAdmin;
    for (const sec of ['bit-learners', 'agency-accounts', 'mcp-tokens']) {
      const el = $(`[data-section="${sec}"]`);
      if (el) el.hidden = !superAdmin;
    }
    const sysGroup = $('[data-section="deployment"]')?.closest('.nav-group');
    if (sysGroup) sysGroup.hidden = !fullAdmin;
    $('#workspace-name').textContent = session.namespace;
    $('#gate').hidden = true;
    $('#workspace').hidden = false;
    await loadSection();
  } catch (error) {
    state.session = null;
    if (!handleAccess(error)) gate('offline', errorMessage(error));
  }
}

function toggleHeadingActions(key) {
  const fullAdmin = isFullAdminSession(state.session);
  const superAdmin = Boolean(state.session?.user?.superAdmin);
  const rules = [
    ['#new-user', key === 'users' && !state.strictFeishu && fullAdmin],
    ['#batch-bit-learners', key === 'bit-learners' && superAdmin],
    ['#new-bit-learner', key === 'bit-learners' && superAdmin],
    ['#new-agency', key === 'agency-accounts' && superAdmin],
    ['#new-mcp-token', key === 'mcp-tokens' && superAdmin],
    ['#new-user-mcp-token', key === 'mcp-tokens' && superAdmin],
    ['#new-app-sync-token', key === 'app-sync' && fullAdmin],
    ['#new-app-sync-feature', key === 'app-sync' && fullAdmin],
  ];
  for (const [sel, visible] of rules) {
    const el = $(sel);
    if (el) { el.hidden = !visible; el.disabled = true; }
  }
}

export async function loadSection({ refresh = false, focus = false } = {}) {
  if (!canUseAdminConsole(state.session)) return;
  const page = getPage();
  const modal = getModal();
  const key = selectedSection();
  const section = sections.get(key);
  state.request?.abort();
  const controller = new AbortController();
  state.request = controller;
  state.section = key;
  state.data = null;
  if (modal?.open && !state.saving) closeDialog();
  closeMobileNav();
  for (const link of document.querySelectorAll('[data-section]')) {
    if (link.dataset.section === key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('#page-title').textContent = section.title;
  $('#page-description').textContent = '';
  $('#page-description').hidden = true;
  $('#mobile-section').textContent = section.title;
  toggleHeadingActions(key);
  $('#refresh').disabled = true;
  $('#refresh').classList.add('refreshing');
  document.title = `${section.title} · 管理后台 · gitpolar`;
  page.setAttribute('aria-busy', 'true');
  page.innerHTML = `<div class="loading"><span class="spinner" aria-hidden="true"></span>正在读取${section.title}…</div>`;
  if (focus) $('#page-title').focus({ preventScroll: true });
  try {
    const params = refresh && ['overview', 'repositories', 'app-sync'].includes(section.endpoint) ? '?refresh=1' : '';
    const running = key === 'deployment'
      ? api('/api/runtime', { signal: controller.signal }).then((v) => v, (err) => ({ unavailable: true, legacy: err.status === 404 }))
      : null;
    const data = await api(`/api/admin/${section.endpoint}${params}`, { signal: controller.signal });
    if (running) data.runtime = await running;
    if (state.request !== controller) return;
    if (state.strictFeishu && section.endpoint === 'overview') {
      data.diagnostics = data.diagnostics.filter((item) => !/github (?:oauth|login)|本地登录|local login/i.test(item.title));
    }
    state.data = data;
    if (sectionRenderers[key]) sectionRenderers[key](data);
    else renderList(key, data);
    for (const btn of document.querySelectorAll('.heading-actions button:not(#refresh)')) btn.disabled = btn.hidden;
    $('#announce').textContent = `${section.title}已${refresh ? '刷新' : '加载'}。`;
  } catch (error) {
    if (state.request !== controller || controller.signal.aborted || handleAccess(error)) return;
    state.data = null;
    page.innerHTML = statePanel('warning', '读取失败', errorMessage(error), '<button type="button" class="button" data-action="retry">重新加载</button>');
    $('#announce').textContent = `${section.title}读取失败。`;
  } finally {
    if (state.request === controller) {
      page.setAttribute('aria-busy', 'false');
      $('#refresh').disabled = false;
      $('#refresh').classList.remove('refreshing');
    }
  }
}

async function submitDialog(event) {
  event.preventDefault();
  const modalContent = getModalContent();
  const page = getPage();
  const dialog = state.dialog;
  const submit = $('#dialog-submit');
  if (!dialog || !submit || submit.disabled || state.saving) return;
  const { kind, record } = dialog;
  if (state.strictFeishu && (kind === 'create' || kind === 'password')) return;
  const values = new FormData(event.target);
  const spec = kind === 'logout'
    ? { path: '/api/logout', options: { method: 'POST' }, success: '已退出登录。' }
    : buildDutyDialogRequest(kind, record, values)
      || buildAccountDialogRequest(kind, record, values)
      || buildIntegrationDialogRequest(kind, record, values);
  if (!spec || spec.abort) return;
  if (spec.error) {
    const errEl = $('#form-error');
    errEl.textContent = spec.error;
    errEl.hidden = false;
    if (spec.focus) $(spec.focus)?.focus();
    return;
  }
  const reqToken = state.request;
  state.saving = true;
  const originalLabel = submit.textContent;
  const activeControls = [...modalContent.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled')];
  for (const control of activeControls) control.disabled = true;
  $('#form-error').hidden = true;
  event.target.setAttribute('aria-busy', 'true');
  submit.textContent = '正在处理…';
  try {
    const result = await api(spec.path, spec.options);
    const self = record && isSelf(record);
    const editedSection = state.section;
    const createdPassword = (kind === 'agency-create' || kind === 'learner-create') ? String(values.get('password') || '') : '';
    closeDialog();
    if (kind === 'assign-duty') {
      if (state.section === 'duties') {
        if (spec.options.body.teamId) state.dutyTeamId = spec.options.body.teamId;
        if (state.request !== reqToken) { toast(spec.success); await loadSection({ refresh: true }); }
        else { state.data = result; renderDuties(result); toast(spec.success); }
        if (state.section === 'duties') focusDutyUnassignedAfterAssign();
      }
      return;
    }
    if (kind === 'logout' || (self && ['password', 'credentials'].includes(kind))) {
      state.session = null;
      clearAdminSession();
      gate('signIn', kind === 'logout' ? spec.success : kind === 'password' ? '密码已重置。请使用新密码重新登录。' : '你的会话和访问令牌已撤销，请重新登录。');
      return;
    }
    if (self && (kind === 'edit' || kind === 'remove-super-admin')) {
      await start();
      if (!canUseAdminConsole(state.session)) return;
    } else {
      await loadSection({ refresh: true });
    }
    handleAccountDialogResult(kind, result, createdPassword);
    handleIntegrationDialogResult(kind, result);
    if ($('#workspace').hidden) return;
    toast(spec.success);
    if (state.section === editedSection) {
      const rowButton = ['edit', 'password', 'credentials'].includes(kind)
        && [...page.querySelectorAll('[data-action="user"]')].find((b) => b.dataset.id === String(record.id));
      (rowButton || (kind === 'create' ? $('#new-user') : $('#page-title'))).focus({ preventScroll: true });
    }
  } catch (error) {
    if (kind === 'assign-duty') {
      if (error.status === 401) { handleAccess(error); return; }
      if (state.dialog !== dialog) return;
      if ((error.status === 403 && !/origin/i.test(error.message)) || error.status === 409) {
        closeDialog();
        toast(errorMessage(error));
        if (state.section === 'duties') await loadSection({ refresh: true });
        return;
      }
    } else if (handleAccess(error) || state.dialog !== dialog) return;
    const fieldError = $('#form-error');
    fieldError.textContent = errorMessage(error);
    fieldError.hidden = false;
    for (const control of activeControls) control.disabled = false;
    event.target.setAttribute('aria-busy', 'false');
    submit.textContent = originalLabel;
    submit.focus();
  } finally {
    state.saving = false;
  }
}

function initAdminConsole() {
  const page = getPage();
  const modal = getModal();
  const modalContent = getModalContent();
  if (!page || !modal || !modalContent) return;
  modalContent.addEventListener('submit', submitDialog);
  modalContent.addEventListener('input', updateEditButton);
  modalContent.addEventListener('change', (event) => {
    updateEditButton();
    if (event.target.id === 'assign-duty-action') syncAssignDutyFields();
    if (event.target.id === 'user-mcp-bind-user') syncAdminUserMcpScopesForSelectedUser();
  });
  modalContent.addEventListener('click', (event) => {
    const button = event.target.closest('[data-dialog]');
    if (!button || state.saving) return;
    const d = button.dataset.dialog;
    if (d === 'close') closeDialog();
    else if (d === 'password') showPassword(state.dialog.record);
    else if (d === 'credentials') showRevoke(state.dialog.record);
    else if (d === 'copy') void copyLine(button);
    else if (d === 'copy-pre') void copyPreBlock(button);
    else if (d === 'user-mcp-preset') applyAdminUserMcpPreset(button.dataset.preset || 'recommended');
    else if (d === 'generate-agency-password') {
      const input = modalContent.querySelector('input[name="password"]');
      if (input) { input.value = generatedAgencyPassword(); input.focus(); }
    }
  });
  modal.addEventListener('cancel', (event) => { event.preventDefault(); if (!state.saving) closeDialog(); });
  page.addEventListener('input', (event) => { if (!handleAccountPageInput(event.target)) handleDutyPageInput(event.target); });
  page.addEventListener('change', (event) => { if (event.target.id === 'list-filter') { filters[state.section].value = event.target.value; updateRows(); } });
  page.addEventListener('submit', (event) => {
    const dutyForm = event.target.closest('[data-duty-form]');
    if (!dutyForm || state.section !== 'duties' || !state.data) return;
    event.preventDefault();
    submitDutyInlineForm(dutyForm, { reloadSection: () => loadSection({ refresh: true }) });
  });
  page.addEventListener('click', (event) => {
    const dutyBtn = event.target.closest('[data-duty-op]');
    if (dutyBtn && state.section === 'duties' && state.data) { clickDutyOpButton(dutyBtn, { reloadSection: () => loadSection({ refresh: true }) }); return; }
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action, id } = button.dataset;
    if (action === 'retry') { void loadSection({ refresh: true, focus: true }); return; }
    if (action === 'copy') { void copyLine(button); return; }
    if (action === 'copy-pre') { void copyPreBlock(button); return; }
    if (!handleDutyPageAction(action, button) && !handleAccountPageAction(action, id)) handleIntegrationPageAction(action, id, button);
  });
  $('#gate-panel')?.addEventListener('click', (event) => { if (event.target.closest('#retry-session')) void start(); });
  $('#refresh')?.addEventListener('click', () => loadSection({ refresh: true }));
  for (const [sel, handler] of [
    ['#new-user', showCreateUser], ['#batch-bit-learners', showBatchBitLearners],
    ['#new-bit-learner', showCreateBitLearner], ['#new-agency', showCreateAgency],
    ['#new-mcp-token', showCreateMcpToken], ['#new-user-mcp-token', showCreateUserMcpToken],
    ['#new-app-sync-token', showCreateAppSyncToken], ['#new-app-sync-feature', showCreateAppSyncFeature],
  ]) $(sel)?.addEventListener('click', handler);
  $('#logout')?.addEventListener('click', () => openDialog('logout', null, '退出 gitpolar？', '', '退出登录', { focus: '#dialog-cancel' }));
  $('#mobile-nav')?.addEventListener('click', (event) => {
    const open = event.currentTarget.getAttribute('aria-expanded') !== 'true';
    event.currentTarget.setAttribute('aria-expanded', String(open));
    $('#section-nav')?.classList.toggle('open', open);
  });
  $('#section-nav')?.addEventListener('click', (event) => {
    if (event.target.closest('[aria-current="page"]')) { closeMobileNav(); $('#page-title')?.focus({ preventScroll: true }); }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.open && $('#section-nav')?.classList.contains('open')) { closeMobileNav(); $('#mobile-nav')?.focus(); }
  });
  $('.skip-link')?.addEventListener('click', (event) => {
    event.preventDefault();
    ($('#workspace')?.hidden ? $('#gate-panel h1') : $('#content'))?.focus();
  });
  window.addEventListener('hashchange', () => loadSection({ focus: true }));
  window.addEventListener('pageshow', (event) => { if (event.persisted) void start(); });
  installAdminCombos(document);
  void start();
}

initAdminConsole();
