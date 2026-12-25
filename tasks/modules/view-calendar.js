import { esc } from '../../ui/core/escape.js';
import { shellIcon as icon } from '../../ui/navigation.js';
import {
  WEEKDAYS,
  buildCalendarDays,
  formatDueText,
  shiftMonth,
  state,
} from './state.js';
import { renderTaskRow } from './view-list.js';

export function selectCalendarDate(dt) {
  if (!dt) return false;
  state.selectedDate = dt;
  if (!dt.startsWith(state.calendarMonth)) {
    state.calendarMonth = dt.slice(0, 7);
  }
  return true;
}

export function applyCalendarAction(action, dataset, data) {
  if (action === 'cal-prev-month' || action === 'cal-next-month') {
    state.calendarMonth = shiftMonth(
      state.calendarMonth || data.currentMonth,
      action === 'cal-prev-month' ? -1 : 1,
    );
    state.selectedDate = `${state.calendarMonth}-01`;
    return true;
  }
  if (action === 'cal-today') {
    state.calendarMonth = data.currentMonth;
    state.selectedDate = data.today;
    return true;
  }
  return false;
}

export function renderCalendarView(data) {
  const cal = buildCalendarDays(state.calendarMonth || data.currentMonth);
  const byDate = new Map();
  for (const task of data.tasks) {
    const anchorDate = task.dueDate || task.startDate;
    if (!anchorDate) continue;
    if (!byDate.has(anchorDate)) byDate.set(anchorDate, []);
    byDate.get(anchorDate).push(task);
  }
  for (const list of byDate.values()) {
    list.sort((a, b) => a.priorityRank - b.priorityRank || String(a.dueAt || '').localeCompare(String(b.dueAt || '')) || a.number - b.number);
  }

  const canCreate = data.user.canAssign || data.user.canPropose;
  const weekdayCells = WEEKDAYS.map(w => `<div class="task-cal-weekday">${w}</div>`).join('');

  const dayCells = cal.cells.map(cell => {
    const dayTasks = byDate.get(cell.date) || [];
    const classes = ['task-cal-cell'];
    if (!cell.inMonth) classes.push('is-outside');
    if (cell.date === data.today) classes.push('is-today');
    if (cell.date === state.selectedDate) classes.push('is-selected');

    const visiblePills = dayTasks.slice(0, 3).map(task => {
      const pillClasses = ['task-cal-pill', `priority-${task.priority}`];
      if (task.status === 'completed') pillClasses.push('is-done');
      const names = task.assignees.length > 2
        ? `${task.assignees[0].name}等${task.assignees.length}人`
        : task.assignees.map(a => a.name).join('、');
      const subPrefix = state.dimension === 'group' && data.selectedTeamId === 'all'
        ? `[${task.teamName}] `
        : '';
      const timeSuffix = task.dueTime && task.dueTime !== '23:59' ? ` · ${task.dueTime}` : '';
      return `
        <button type="button" class="${pillClasses.join(' ')}" data-action="open-detail" data-number="${task.number}" title="${esc(`#${task.number} ${task.title} (${names}) DDL: ${formatDueText(task)}`)}">
          <span class="task-cal-pill-title">${esc(task.title)}</span>
          <span class="task-cal-pill-sub">${esc(subPrefix + names + timeSuffix)}</span>
        </button>
      `;
    }).join('');

    const moreHtml = dayTasks.length > 3
      ? `<span class="task-cal-more">+还有 ${dayTasks.length - 3} 项任务</span>`
      : '';

    return `
      <div class="${classes.join(' ')}" tabindex="0" role="button" aria-label="${cell.date}，共 ${dayTasks.length} 项任务" data-action="select-cal-date" data-date="${cell.date}">
        <div class="task-cal-day-bar">
          <span class="task-cal-day-num">
            <span>${cell.day}</span>
            ${cell.date === data.today ? '<span class="task-cal-today-tag">今</span>' : ''}
            ${dayTasks.length ? `<span class="task-pill-count">${dayTasks.length}</span>` : ''}
          </span>
          ${canCreate ? `<button type="button" class="task-cal-quick-add" data-action="quick-create-on-date" data-date="${cell.date}" title="在此日期安排或提报任务" aria-label="在 ${cell.date} 新建任务">+</button>` : ''}
        </div>
        <div class="task-cal-items">
          ${visiblePills}
          ${moreHtml}
        </div>
      </div>
    `;
  }).join('');

  const selectedDayTasks = state.selectedDate ? (byDate.get(state.selectedDate) || []) : [];
  const monthTaskCount = data.tasks.filter(t => String(t.dueDate || t.startDate || '').startsWith(cal.ym)).length;

  return `
    <div class="task-calendar-wrap">
      <section class="task-cal-card" aria-label="任务日历视图">
        <header class="task-cal-toolbar">
          <div class="task-cal-nav">
            <button type="button" class="task-btn compact" data-action="cal-prev-month" aria-label="上个月">${icon('arrow-left')}上月</button>
            <span class="task-cal-month-title">${cal.year} 年 ${cal.month} 月</span>
            <button type="button" class="task-btn compact" data-action="cal-next-month" aria-label="下个月">下月${icon('arrow-right')}</button>
            <input type="month" class="task-input" id="task-cal-month-picker" value="${esc(cal.ym)}" aria-label="选择年月">
            <button type="button" class="task-btn compact" data-action="cal-today">回到今天</button>
          </div>
          <div class="task-cal-legend">
            <span>本月共 <strong>${monthTaskCount}</strong> 项</span>
            <span><i class="task-cal-dot urgent"></i>紧急</span>
            <span><i class="task-cal-dot high"></i>高</span>
            <span><i class="task-cal-dot medium"></i>中</span>
            <span><i class="task-cal-dot low"></i>低</span>
          </div>
        </header>
        <div class="task-cal-scroll">
          <div class="task-cal-grid">
            ${weekdayCells}
            ${dayCells}
          </div>
        </div>
      </section>

      <section class="task-group-box" aria-label="选中日期任务清单">
        <header class="task-group-head">
          <h2>${icon('calendar')}${esc(state.selectedDate || data.today)} 截止的任务 <span class="task-badge">${selectedDayTasks.length} 项</span></h2>
          <div class="task-group-meta">
            ${data.user.canPropose ? `<button type="button" class="task-btn propose compact" data-action="open-propose" data-date="${esc(state.selectedDate || data.today)}">${icon('plus')}按此 DDL 提任务</button>` : ''}
            ${data.user.canAssign ? `<button type="button" class="task-btn primary compact" data-action="open-assign" data-date="${esc(state.selectedDate || data.today)}">${icon('plus')}按此 DDL 下任务</button>` : ''}
          </div>
        </header>
        ${selectedDayTasks.length
          ? `<ul class="task-list">${selectedDayTasks.map(t => renderTaskRow(t, data)).join('')}</ul>`
          : `<div class="task-loading">该日期（${esc(state.selectedDate || data.today)}）在当前筛选下没有截止的任务。</div>`}
      </section>
    </div>
  `;
}
