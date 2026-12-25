import { esc } from '../../ui/core/escape.js';
import { shellIcon as icon } from '../../ui/navigation.js';
import {
  WEEKDAYS,
  addDaysYmd,
  daysBetweenDates,
  formatScheduleText,
  isValidYmd,
  state,
  todayYmd,
} from './state.js';
import { renderEmptyListState } from './view-list.js';

/**
 * Normalize a task's [start, end] range for Gantt layout, safely tolerating
 * missing dueDate, missing startDate, or inverted startDate > dueDate.
 */
export function normalizeGanttTaskRange(task, fallbackDate = '') {
  const safeFallback = isValidYmd(fallbackDate) ? fallbackDate : todayYmd();
  const rawStart = isValidYmd(task?.startDate) ? task.startDate : '';
  const rawDue = isValidYmd(task?.dueDate) ? task.dueDate : '';

  if (rawStart && rawDue) {
    if (rawStart <= rawDue) {
      const explicitDur = Number(task?.durationDays);
      const durationDays = Number.isFinite(explicitDur) && explicitDur > 0
        ? Math.round(explicitDur)
        : (daysBetweenDates(rawStart, rawDue) + 1);
      return {
        start: rawStart,
        end: rawDue,
        durationDays,
        hasDate: true,
        inverted: false,
        missingDue: false,
      };
    }
    return {
      start: rawDue,
      end: rawStart,
      durationDays: daysBetweenDates(rawDue, rawStart) + 1,
      hasDate: true,
      inverted: true,
      missingDue: false,
    };
  }

  if (rawStart) {
    return {
      start: rawStart,
      end: rawStart,
      durationDays: 1,
      hasDate: true,
      inverted: false,
      missingDue: true,
    };
  }

  if (rawDue) {
    return {
      start: rawDue,
      end: rawDue,
      durationDays: 1,
      hasDate: true,
      inverted: false,
      missingDue: false,
    };
  }

  return {
    start: safeFallback,
    end: safeFallback,
    durationDays: 1,
    hasDate: false,
    inverted: false,
    missingDue: true,
  };
}

export function computeGanttWindow(tasks = [], today = '', viewOptions = null) {
  const safeToday = isValidYmd(today) ? today : todayYmd();
  const safeTasks = Array.isArray(tasks) ? tasks : [];
  const cfg = viewOptions || state;
  const bucket = cfg.bucket ?? state.bucket ?? 'incomplete';
  const ganttSpan = cfg.ganttSpan ?? state.ganttSpan ?? 'auto';
  const ganttStart = cfg.ganttStart ?? state.ganttStart ?? '';
  const ganttAutoDays = Number(cfg.ganttAutoDays ?? state.ganttAutoDays ?? 0);

  const datedRanges = safeTasks
    .map(t => normalizeGanttTaskRange(t, safeToday))
    .filter(r => r.hasDate);

  const computeAutoWindow = () => {
    if (!datedRanges.length) {
      const s = addDaysYmd(safeToday, -2);
      return { s, days: 16 };
    }
    let minTaskStart = datedRanges[0].start;
    let maxTaskEnd = datedRanges[0].end;
    for (const r of datedRanges) {
      if (r.start < minTaskStart) minTaskStart = r.start;
      if (r.end > maxTaskEnd) maxTaskEnd = r.end;
    }

    // 若把今天纳入跨度后总天数不超过 84 天，则同时覆盖全部任务与今天；否则优先聚焦任务密集区间
    const minWithToday = safeToday < minTaskStart ? safeToday : minTaskStart;
    const maxWithToday = safeToday > maxTaskEnd ? safeToday : maxTaskEnd;
    const spanWithToday = daysBetweenDates(addDaysYmd(minWithToday, -2), addDaysYmd(maxWithToday, 4)) + 1;
    if (spanWithToday <= 84) {
      const s = addDaysYmd(minWithToday, -2);
      return { s, days: Math.max(16, spanWithToday) };
    }

    const rawTaskSpan = daysBetweenDates(addDaysYmd(minTaskStart, -2), addDaysYmd(maxTaskEnd, 4)) + 1;
    if (rawTaskSpan <= 84) {
      const s = addDaysYmd(minTaskStart, -2);
      return { s, days: Math.max(16, rawTaskSpan) };
    }

    // 任务总跨度超过 84 天时：按最新截止任务与今天位置智能锚定 84 天窗口
    const nearOrBeforeToday = maxTaskEnd <= addDaysYmd(safeToday, 21);
    if (nearOrBeforeToday) {
      const anchorEnd = (bucket !== 'completed' && maxTaskEnd < safeToday && daysBetweenDates(maxTaskEnd, safeToday) <= 30)
        ? safeToday
        : maxTaskEnd;
      const e = addDaysYmd(anchorEnd, 4);
      return { s: addDaysYmd(e, -83), days: 84 };
    }
    if (minTaskStart >= addDaysYmd(safeToday, -14)) {
      const anchorStart = minTaskStart < safeToday ? minTaskStart : safeToday;
      return { s: addDaysYmd(anchorStart, -3), days: 84 };
    }
    return { s: addDaysYmd(safeToday, -42), days: 84 };
  };

  let startDate = '';
  let endDate = '';
  const validAnchor = ganttStart && isValidYmd(ganttStart) ? ganttStart : '';

  if (ganttSpan !== 'auto') {
    const parsedSpan = Number(ganttSpan);
    const spanDays = Number.isFinite(parsedSpan) && parsedSpan > 0 ? Math.max(7, Math.round(parsedSpan)) : 14;
    startDate = validAnchor || addDaysYmd(safeToday, -2);
    endDate = addDaysYmd(startDate, spanDays - 1);
  } else if (validAnchor) {
    const autoBase = computeAutoWindow();
    const keepDays = ganttAutoDays >= 7 ? ganttAutoDays : autoBase.days;
    startDate = validAnchor;
    endDate = addDaysYmd(startDate, keepDays - 1);
  } else {
    const autoBase = computeAutoWindow();
    startDate = autoBase.s;
    endDate = addDaysYmd(startDate, autoBase.days - 1);
  }

  const totalDays = Math.max(7, daysBetweenDates(startDate, endDate) + 1);
  const colW = totalDays > 48 ? 30 : totalDays > 26 ? 36 : 44;
  const days = [];
  const monthSegments = [];

  for (let i = 0; i < totalDays; i += 1) {
    const ymd = addDaysYmd(startDate, i);
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const wdIdx = (dt.getUTCDay() + 6) % 7;
    const ymLabel = `${y}年${String(m).padStart(2, '0')}月`;
    const isWeekend = wdIdx >= 5;
    days.push({
      index: i,
      date: ymd,
      dayLabel: String(d).padStart(2, '0'),
      weekdayShort: WEEKDAYS[wdIdx].slice(1),
      isWeekend,
      isToday: ymd === safeToday,
    });
    const prevSeg = monthSegments[monthSegments.length - 1];
    if (prevSeg && prevSeg.label === ymLabel) {
      prevSeg.span += 1;
    } else {
      monthSegments.push({ label: ymLabel, year: y, month: m, startIndex: i, span: 1 });
    }
  }

  return {
    startDate,
    endDate,
    totalDays,
    colW,
    svgWidth: totalDays * colW,
    days,
    monthSegments,
  };
}

export function renderGanttHeaderRow(win) {
  const { colW, svgWidth, days, monthSegments } = win;
  const rowH = 52;

  const monthSvg = monthSegments.map(seg => {
    const x = seg.startIndex * colW;
    const w = seg.span * colW;
    const displayLabel = w >= 88
      ? seg.label
      : w >= 48
        ? `${String(seg.year).slice(2)}/${String(seg.month).padStart(2, '0')}`
        : `${seg.month}月`;
    const textX = w < 48 ? w / 2 : 8;
    const anchor = w < 48 ? 'middle' : 'start';
    return `
      <g>
        <title>${esc(seg.label)}</title>
        <rect x="${x}" y="0" width="${w}" height="23" class="gantt-head-month-bg"></rect>
        <svg x="${x}" y="0" width="${w}" height="23">
          <text x="${textX}" y="15.5" text-anchor="${anchor}" class="gantt-head-month-text">${esc(displayLabel)}</text>
        </svg>
        <line x1="${x + w}" y1="0" x2="${x + w}" y2="23" class="gantt-grid-line-strong"></line>
      </g>
    `;
  }).join('');

  const daySvg = days.map(day => {
    const x = day.index * colW;
    const cx = x + colW / 2;
    const bgClass = day.isToday
      ? 'gantt-head-today-bg'
      : day.isWeekend
        ? 'gantt-head-weekend-bg'
        : 'gantt-head-day-bg';
    const textClass = day.isToday
      ? 'gantt-head-day-text is-today'
      : day.isWeekend
        ? 'gantt-head-day-text is-weekend'
        : 'gantt-head-day-text';
    return `
      <rect x="${x}" y="23" width="${colW}" height="${rowH - 23}" class="${bgClass}"></rect>
      <line x1="${x + colW}" y1="23" x2="${x + colW}" y2="${rowH}" class="gantt-grid-line"></line>
      <text x="${cx}" y="36" text-anchor="middle" class="${textClass}">${day.dayLabel}</text>
      <text x="${cx}" y="47.5" text-anchor="middle" class="gantt-head-wd-text ${day.isToday ? 'is-today' : ''}">${day.isToday ? '今' : day.weekdayShort}</text>
    `;
  }).join('');

  return `
    <div class="task-gantt-header-row">
      <div class="task-gantt-meta-head">
        <span>任务事项 / 执行人</span>
        <span>起止与工期</span>
      </div>
      <div class="task-gantt-track-head">
        <svg class="task-gantt-svg" width="${svgWidth}" height="${rowH}" viewBox="0 0 ${svgWidth} ${rowH}" aria-hidden="true">
          ${monthSvg}
          <line x1="0" y1="23" x2="${svgWidth}" y2="23" class="gantt-grid-line-strong"></line>
          ${daySvg}
        </svg>
      </div>
    </div>
  `;
}

export function renderGanttTaskRow(task, win, data, rowSeq) {
  const { colW, svgWidth, totalDays, days } = win;
  const rowH = 54;
  const range = normalizeGanttTaskRange(task, data?.today);
  const tStart = range.start;
  const tEnd = range.end;
  const dur = range.durationDays;
  const assignees = Array.isArray(task.assignees) ? task.assignees : [];
  const names = assignees.length > 2
    ? `${assignees[0].name}、${assignees[1].name}等${assignees.length}人`
    : assignees.map(a => a.name).join('、');
  const showTeamTag = state.dimension === 'personal' || data?.selectedTeamId === 'all';

  const bgGrid = days.map(day => {
    const x = day.index * colW;
    const rectHtml = day.isToday
      ? `<rect x="${x}" y="0" width="${colW}" height="${rowH}" class="gantt-col-today"></rect>`
      : day.isWeekend
        ? `<rect x="${x}" y="0" width="${colW}" height="${rowH}" class="gantt-col-weekend"></rect>`
        : '';
    return `${rectHtml}<line x1="${x + colW}" y1="0" x2="${x + colW}" y2="${rowH}" class="gantt-grid-line"></line>`;
  }).join('');

  const todayDay = days.find(d => d.isToday);
  const todayLine = todayDay
    ? `<line x1="${todayDay.index * colW + colW / 2}" y1="0" x2="${todayDay.index * colW + colW / 2}" y2="${rowH}" class="gantt-today-line"></line>`
    : '';

  const rawStartIdx = daysBetweenDates(win.startDate, tStart);
  const rawEndIdx = daysBetweenDates(win.startDate, tEnd);
  let barSvg = '';

  if (rawEndIdx >= 0 && rawStartIdx <= totalDays - 1) {
    const clippedLeft = rawStartIdx < 0;
    const clippedRight = rawEndIdx > totalDays - 1;
    const visStart = Math.max(0, rawStartIdx);
    const visEnd = Math.min(totalDays - 1, rawEndIdx);
    const barX = visStart * colW + (clippedLeft ? 0 : 4);
    const barW = Math.max(18, (visEnd - visStart + 1) * colW - (clippedLeft ? 0 : 4) - (clippedRight ? 0 : 4));
    const barY = 12;
    const barH = 30;
    const rx = (clippedLeft || clippedRight) ? 3 : 6;
    const clipId = `gantt-bar-clip-${rowSeq}`;

    const ratio = task.status === 'completed'
      ? 1
      : (task.totalAssigneeCount > 0 ? task.completedAssigneeCount / task.totalAssigneeCount : 0);
    const progressW = ratio > 0 && ratio < 1 ? Math.max(8, Math.round(barW * ratio)) : 0;

    const barClasses = [
      'gantt-bar',
      `priority-${esc(task.priority || 'medium')}`,
      `status-${esc(task.status || 'open')}`,
    ];
    if (task.isOverdue) barClasses.push('is-overdue');

    const prefixArrow = clippedLeft ? '◀ ' : '';
    const suffixArrow = clippedRight ? ' ▶' : '';
    const progressTag = task.isMultiAssignee ? ` [${task.completedAssigneeCount}/${task.totalAssigneeCount}]` : '';
    const barSummary = `${prefixArrow}${names}${progressTag} · ${tStart.slice(5)}~${tEnd.slice(5)} (${dur}天)${suffixArrow}`;
    const insideFits = barW >= 132;
    const outsideRightFits = barX + barW + 170 <= svgWidth;

    const textSvg = insideFits
      ? `<text x="${barX + 9}" y="31" clip-path="url(#${clipId})" class="gantt-bar-text is-inside">${esc(barSummary)}</text>`
      : outsideRightFits
        ? `<text x="${barX + barW + 8}" y="31" class="gantt-bar-text is-outside">${esc(barSummary)}</text>`
        : `<text x="${Math.max(6, barX - 8)}" y="31" text-anchor="end" class="gantt-bar-text is-outside">${esc(barSummary)}</text>`;

    barSvg = `
      <defs>
        <clipPath id="${clipId}">
          <rect x="${barX + 4}" y="${barY}" width="${Math.max(8, barW - 8)}" height="${barH}" rx="${rx}"></rect>
        </clipPath>
      </defs>
      <g class="task-gantt-bar-hit" data-action="open-detail" data-number="${task.number}" role="button" tabindex="0" aria-label="${esc(`查看任务 #${task.number} ${task.title}`)}">
        <title>${esc(`#${task.number} ${task.title} | 执行人：${names} | 周期：${formatScheduleText(task)}`)}</title>
        <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="${rx}" class="${barClasses.join(' ')}"></rect>
        ${progressW > 0 ? `<rect x="${barX}" y="${barY}" width="${progressW}" height="${barH}" rx="${rx}" class="gantt-bar-progress"></rect>` : ''}
        ${textSvg}
      </g>
    `;
  } else {
    const isBefore = rawEndIdx < 0;
    const hintX = isBefore ? 8 : svgWidth - 8;
    const anchor = isBefore ? 'start' : 'end';
    const jumpAnchor = addDaysYmd(tStart, -2);
    const label = isBefore ? `◀ 位于 ${tStart}~${tEnd}（点击定位）` : `位于 ${tStart}~${tEnd}（点击定位） ▶`;
    barSvg = `
      <g class="task-gantt-bar-hit" data-action="gantt-jump-task" data-date="${esc(jumpAnchor)}" data-span-days="${totalDays}" role="button" tabindex="0" aria-label="${esc(`定位到任务 #${task.number} 所在日期 ${tStart}`)}">
        <title>${esc(`点击将甘特图定位到 ${tStart}~${tEnd}`)}</title>
        <text x="${hintX}" y="31" text-anchor="${anchor}" class="gantt-bar-offscreen">${esc(label)}</text>
      </g>
    `;
  }

  return `
    <div class="task-gantt-row ${task.isOverdue ? 'is-overdue' : ''} ${task.status === 'completed' ? 'is-completed' : ''}">
      <div class="task-gantt-meta">
        <div class="task-gantt-meta-top">
          <i class="task-cal-dot ${esc(task.priority || 'medium')}" title="优先级：${esc(task.priorityLabel || '')}"></i>
          <span class="task-number">#${task.number}</span>
          ${task.externalSource === 'feishu_project' ? '<span class="task-badge leader">立项</span>' : ''}
          <button type="button" class="task-gantt-title-btn" data-action="open-detail" data-number="${task.number}" title="${esc(task.title)}">${esc(task.title)}</button>
        </div>
        <div class="task-gantt-meta-sub">
          <span class="task-gantt-people" title="${esc((showTeamTag && task.teamName ? `[${task.teamName}] ` : '') + names)}">
            ${showTeamTag && task.teamName ? `<strong>[${esc(task.teamName)}]</strong> ` : ''}${esc(names)}
          </span>
          <span class="task-gantt-span-tag">${esc(`${tStart.slice(5)}~${tEnd.slice(5)} · ${dur}天`)}</span>
        </div>
      </div>
      <div class="task-gantt-track">
        <svg class="task-gantt-svg" width="${svgWidth}" height="${rowH}" viewBox="0 0 ${svgWidth} ${rowH}">
          ${bgGrid}
          ${todayLine}
          ${barSvg}
        </svg>
      </div>
    </div>
  `;
}

export function renderGanttView(data) {
  const { tasks, today } = data;
  if (!tasks.length) return renderEmptyListState(data);

  const win = computeGanttWindow(tasks, today);
  let rowSeq = 0;
  const bodyBlocks = [];

  if (state.dimension === 'group' && data.selectedTeamId === 'all' && data.teams.length > 1) {
    for (const team of data.teams) {
      const teamTasks = tasks.filter(t => t.teamId === team.id);
      if (!teamTasks.length) continue;
      bodyBlocks.push(`
        <div class="task-gantt-section-row">
          <div class="task-gantt-section-label">
            ${icon('people')}<strong>${esc(team.name)}</strong>
            <span class="task-badge">${teamTasks.length} 项</span>
          </div>
          <div class="task-gantt-section-fill"></div>
        </div>
      `);
      for (const t of teamTasks) {
        rowSeq += 1;
        bodyBlocks.push(renderGanttTaskRow(t, win, data, rowSeq));
      }
    }
  } else if (state.dimension === 'personal' && data.selectedUserId === 'all') {
    const targetMembers = state.teamId && state.teamId !== 'all'
      ? data.members.filter(m => m.teams.some(t => t.id === state.teamId))
      : data.members;
    for (const member of targetMembers) {
      const personTasks = tasks.filter(t => t.assignees.some(a => a.userId === member.id));
      if (!personTasks.length) continue;
      bodyBlocks.push(`
        <div class="task-gantt-section-row">
          <div class="task-gantt-section-label">
            ${icon('person')}<strong>${esc(member.name)} 的个人任务</strong>
            <span class="task-badge">${personTasks.length} 项</span>
          </div>
          <div class="task-gantt-section-fill"></div>
        </div>
      `);
      for (const t of personTasks) {
        rowSeq += 1;
        bodyBlocks.push(renderGanttTaskRow(t, win, data, rowSeq));
      }
    }
  } else {
    for (const t of tasks) {
      rowSeq += 1;
      bodyBlocks.push(renderGanttTaskRow(t, win, data, rowSeq));
    }
  }

  return `
    <section class="task-gantt-card" aria-label="任务甘特图视图">
      <header class="task-cal-toolbar">
        <div class="task-cal-nav">
          <button type="button" class="task-btn compact" data-action="gantt-shift" data-delta="-7" data-anchor="${win.startDate}" data-span-days="${win.totalDays}">${icon('arrow-left')}前移 1 周</button>
          <span class="task-gantt-range-title">${esc(win.startDate)} 至 ${esc(win.endDate)}（共 ${win.totalDays} 天）</span>
          <button type="button" class="task-btn compact" data-action="gantt-shift" data-delta="7" data-anchor="${win.startDate}" data-span-days="${win.totalDays}">后移 1 周${icon('arrow-right')}</button>
          <button type="button" class="task-btn compact" data-action="gantt-today">回到今天</button>
        </div>
        <div class="task-gantt-controls">
          <div class="task-segmented compact" role="group" aria-label="甘特图时间跨度">
            <button type="button" data-action="set-gantt-span" data-span="auto" aria-pressed="${state.ganttSpan === 'auto' ? 'true' : 'false'}">自适应</button>
            <button type="button" data-action="set-gantt-span" data-span="14" aria-pressed="${state.ganttSpan === '14' ? 'true' : 'false'}">2 周</button>
            <button type="button" data-action="set-gantt-span" data-span="30" aria-pressed="${state.ganttSpan === '30' ? 'true' : 'false'}">30 天</button>
            <button type="button" data-action="set-gantt-span" data-span="60" aria-pressed="${state.ganttSpan === '60' ? 'true' : 'false'}">60 天</button>
          </div>
          <div class="task-cal-legend">
            <span><i class="task-cal-dot urgent"></i>紧急</span>
            <span><i class="task-cal-dot high"></i>高</span>
            <span><i class="task-cal-dot medium"></i>中</span>
            <span><i class="task-cal-dot low"></i>低</span>
          </div>
        </div>
      </header>
      <div class="task-gantt-scroll">
        <div class="task-gantt-board">
          ${renderGanttHeaderRow(win)}
          ${bodyBlocks.join('')}
        </div>
      </div>
    </section>
  `;
}

export function jumpGanttTo(jumpDate, spanDays = 0) {
  if (!isValidYmd(jumpDate)) return false;
  if (state.ganttSpan === 'auto' && spanDays >= 7) {
    state.ganttAutoDays = spanDays;
  }
  state.ganttStart = jumpDate;
  return true;
}

export function applyGanttAction(action, dataset, data) {
  if (action === 'set-gantt-span') {
    const nextSpan = dataset.span || 'auto';
    if (nextSpan === state.ganttSpan) return false;
    state.ganttSpan = nextSpan;
    if (nextSpan === 'auto') {
      state.ganttStart = '';
      state.ganttAutoDays = 0;
    }
    return true;
  }
  if (action === 'gantt-shift') {
    const delta = Number(dataset.delta || 0);
    const anchor = dataset.anchor || state.ganttStart || data.today;
    if (!delta || !isValidYmd(anchor)) return false;
    return jumpGanttTo(addDaysYmd(anchor, delta), Number(dataset.spanDays || 0));
  }
  if (action === 'gantt-today') {
    if (state.ganttSpan !== 'auto') {
      state.ganttStart = addDaysYmd(data.today, -3);
    } else {
      state.ganttStart = '';
      state.ganttAutoDays = 0;
      const probeWin = computeGanttWindow(data.tasks, data.today);
      if (data.today < probeWin.startDate || data.today > probeWin.endDate) {
        state.ganttAutoDays = probeWin.totalDays;
        state.ganttStart = addDaysYmd(data.today, -7);
      }
    }
    return true;
  }
  return false;
}

export function syncGanttAutoScroll(rootEl, data) {
  if (!rootEl || state.display !== 'gantt' || !data?.tasks?.length) return;
  const scrollEl = rootEl.querySelector('.task-gantt-scroll');
  const metaEl = rootEl.querySelector('.task-gantt-meta-head');
  if (scrollEl && state.ganttSpan === 'auto' && !state.ganttStart) {
    const win = computeGanttWindow(data.tasks, data.today);
    const metaWidth = metaEl ? metaEl.offsetWidth : 280;
    const trackViewport = Math.max(240, scrollEl.clientWidth - metaWidth);
    const todayItem = win.days.find(d => d.isToday);
    if (todayItem) {
      const todayPx = todayItem.index * win.colW + win.colW / 2;
      scrollEl.scrollLeft = Math.max(0, Math.round(todayPx - trackViewport * 0.72));
    } else if (win.endDate < data.today) {
      scrollEl.scrollLeft = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
    }
  }
}
