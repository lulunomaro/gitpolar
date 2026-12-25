import {
  api, cancelPendingLoads, consumePendingDeepLinkTaskNumber, nextLoadTicket,
  pageScope, readHashState, state, toast, writeHashState,
} from './modules/state.js';
import {
  applyFilterAction, renderContentToolbar, renderLoadError,
  renderPageHeader, renderScopeBanner, renderSidebar, renderSignInGate,
} from './modules/view-sidebar.js';
import { renderListView } from './modules/view-list.js';
import { applyCalendarAction, renderCalendarView, selectCalendarDate } from './modules/view-calendar.js';
import { applyGanttAction, jumpGanttTo, renderGanttView, syncGanttAutoScroll } from './modules/view-gantt.js';
import { createTaskModals } from './modules/modals.js';

const app = document.querySelector('#task-app');
const dialog = document.querySelector('#task-dialog');
const modals = createTaskModals({ dialog, reloadTasks: refreshTasks, scope: pageScope });

function renderPage() {
  const data = state.payload;
  if (!data || !app) return;

  const activeBodyHtml = state.display === 'calendar'
    ? renderCalendarView(data)
    : state.display === 'gantt'
      ? renderGanttView(data)
      : renderListView(data);

  app.innerHTML = `
    ${renderPageHeader(data)}
    <div class="task-layout">
      <aside class="task-sidebar">${renderSidebar(data)}</aside>
      <section class="task-content">
        ${renderContentToolbar(data)}
        ${renderScopeBanner(data)}
        ${activeBodyHtml}
      </section>
    </div>
  `;
  syncGanttAutoScroll(app, data);
}

async function refreshTasks() {
  const ticket = nextLoadTicket();
  const params = new URLSearchParams();
  params.set('dimension', state.dimension);
  params.set('bucket', state.bucket);
  params.set('sort', state.sort);
  if (state.teamId) params.set('teamId', state.teamId);
  if (state.dimension === 'personal') params.set('userId', String(state.userId || 'me'));
  if (state.priority) params.set('priority', state.priority);
  if (state.q) params.set('q', state.q);

  try {
    const data = await api('?' + params.toString(), { signal: ticket.signal });
    if (!ticket.isCurrent()) return;
    state.payload = data;
    if (!state.calendarMonth) state.calendarMonth = data.currentMonth;
    if (!state.selectedDate || !state.selectedDate.startsWith(state.calendarMonth)) {
      state.selectedDate = data.today.startsWith(state.calendarMonth) ? data.today : `${state.calendarMonth}-01`;
    }
    writeHashState();
    renderPage();
    const deepLinkNum = consumePendingDeepLinkTaskNumber();
    if (deepLinkNum) void modals.openDetailModal(deepLinkNum);
  } catch (error) {
    if (ticket.signal.aborted) return;
    if (error.status === 401) {
      if (app) app.innerHTML = renderSignInGate();
      return;
    }
    if ((error.status === 403 || error.status === 404) && (state.teamId || state.userId !== 'me')) {
      state.teamId = '';
      state.userId = 'me';
      writeHashState();
      void refreshTasks();
      return;
    }
    if (app) app.innerHTML = renderLoadError(error.message);
  }
}

async function runButtonMutation(btn, requestFn, successMsg) {
  btn.disabled = true;
  try {
    const res = await requestFn();
    const msg = typeof successMsg === 'function' ? successMsg(res) : successMsg;
    if (msg) toast(msg);
    await refreshTasks();
  } catch (error) {
    toast(error.message);
    btn.disabled = false;
  }
}

pageScope.on(app, 'click', async event => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const { action } = btn.dataset;
  const data = state.payload;
  if (action === 'reload') { void refreshTasks(); return; }
  if (!data) return;

  if (applyFilterAction(action, btn.dataset, data)) {
    void refreshTasks();
    return;
  }
  if (action === 'set-display') {
    const nextDisp = btn.dataset.display;
    if (nextDisp && nextDisp !== state.display) {
      state.display = nextDisp;
      writeHashState();
      renderPage();
    }
    return;
  }
  if (applyGanttAction(action, btn.dataset, data) || applyCalendarAction(action, btn.dataset, data)) {
    writeHashState();
    renderPage();
    return;
  }
  if (action === 'gantt-jump-task') {
    event.stopPropagation();
    if (jumpGanttTo(btn.dataset.date || '', Number(btn.dataset.spanDays || 0))) {
      writeHashState();
      renderPage();
    }
    return;
  }
  if (action === 'select-cal-date') {
    if (!event.target.closest('button') && selectCalendarDate(btn.dataset.date)) {
      writeHashState();
      renderPage();
    }
    return;
  }
  if (action === 'quick-create-on-date') {
    event.stopPropagation();
    const dt = btn.dataset.date || data.today;
    state.selectedDate = dt;
    modals.openTaskFormModal({ formKind: 'create', initialMode: data.user.canAssign ? 'assign' : 'propose', presetDate: dt });
    return;
  }
  if (action === 'open-propose' || action === 'open-assign') {
    modals.openTaskFormModal({ formKind: 'create', initialMode: action === 'open-assign' ? 'assign' : 'propose', presetDate: btn.dataset.date || '' });
    return;
  }
  if (action === 'open-roster') { modals.openRosterModal(); return; }
  if (action === 'open-feishu-sync') { modals.openFeishuSyncModal(); return; }

  const number = Number(btn.dataset.number);
  if (action === 'open-detail' && number) { event.stopPropagation(); void modals.openDetailModal(number); return; }
  const targetTask = number ? data.tasks.find(t => t.number === number) : null;
  if (action === 'open-edit' && targetTask) { modals.openTaskFormModal({ formKind: 'edit', task: targetTask }); return; }
  if (action === 'open-review' && targetTask) { modals.openTaskFormModal({ formKind: 'review', task: targetTask }); return; }
  if (action === 'open-resubmit' && targetTask) { modals.openTaskFormModal({ formKind: 'resubmit', task: targetTask }); return; }

  if (action === 'open-reject' && targetTask) {
    const reason = window.prompt(`驳回任务 #${targetTask.number}「${targetTask.title}」的原因（可选）：`, '');
    if (reason !== null) {
      await runButtonMutation(
        btn,
        () => api(`/${targetTask.number}`, { method: 'POST', data: { action: 'review', decision: 'reject', note: reason, expectedUpdatedAt: targetTask.updatedAt } }),
        `已驳回任务 #${targetTask.number}`,
      );
    }
    return;
  }
  if (action === 'quick-approve' && targetTask) {
    await runButtonMutation(
      btn,
      () => api(`/${targetTask.number}`, { method: 'POST', data: { action: 'review', decision: 'approve', expectedUpdatedAt: targetTask.updatedAt } }),
      `已审核通过并下达任务 #${targetTask.number}`,
    );
    return;
  }
  if (action === 'complete-whole' && number) {
    const done = btn.dataset.done === '1';
    await runButtonMutation(
      btn,
      () => api(`/${number}`, { method: 'POST', data: { action: 'complete', done, ...(targetTask ? { expectedUpdatedAt: targetTask.updatedAt } : {}) } }),
      done ? `任务 #${number} 已归入「已完成任务」` : `任务 #${number} 已移回「未完成任务」`,
    );
    return;
  }
  if (action === 'toggle-my-done' && number) {
    const done = btn.dataset.done === '1';
    await runButtonMutation(
      btn,
      () => api(`/${number}`, { method: 'POST', data: { action: 'toggle_my_done', done, ...(targetTask ? { expectedUpdatedAt: targetTask.updatedAt } : {}) } }),
      ({ task: updated }) => updated.status === 'completed'
        ? `全部人员均已完成，任务 #${number} 已归入「已完成任务」！`
        : (done ? `已标记你在 #${number} 中的个人部分完成 (${updated.completedAssigneeCount}/${updated.totalAssigneeCount})` : `已撤回你在 #${number} 中的完成标记`),
    );
  }
});

pageScope.on(app, 'keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const ganttHit = event.target.closest('.task-gantt-bar-hit[data-action="open-detail"]');
  if (ganttHit && event.target === ganttHit) {
    event.preventDefault();
    const num = Number(ganttHit.dataset.number);
    if (num) void modals.openDetailModal(num);
    return;
  }
  const ganttJump = event.target.closest('.task-gantt-bar-hit[data-action="gantt-jump-task"]');
  if (ganttJump && event.target === ganttJump) {
    event.preventDefault();
    if (jumpGanttTo(ganttJump.dataset.date || '', Number(ganttJump.dataset.spanDays || 0))) {
      writeHashState();
      renderPage();
    }
    return;
  }
  const calCell = event.target.closest('[data-action="select-cal-date"]');
  if (calCell && event.target === calCell) {
    event.preventDefault();
    if (selectCalendarDate(calCell.dataset.date)) {
      writeHashState();
      renderPage();
    }
  }
});

pageScope.on(app, 'submit', event => {
  const form = event.target.closest('#task-search-form');
  if (!form) return;
  event.preventDefault();
  state.q = form.elements.q.value.trim();
  void refreshTasks();
});

pageScope.on(app, 'change', event => {
  const el = event.target;
  if (el.id === 'task-filter-priority') { state.priority = el.value; void refreshTasks(); }
  else if (el.id === 'task-filter-sort') { state.sort = el.value || 'due'; void refreshTasks(); }
  else if (el.id === 'task-filter-team') { state.teamId = el.value; void refreshTasks(); }
  else if (el.id === 'task-cal-month-picker' && /^\d{4}-\d{2}$/.test(el.value)) {
    state.calendarMonth = el.value;
    state.selectedDate = `${el.value}-01`;
    writeHashState();
    renderPage();
  }
});

pageScope.on(window, 'hashchange', () => { readHashState(); void refreshTasks(); });
pageScope.on(window, 'pagehide', () => cancelPendingLoads());

readHashState();
void refreshTasks();
