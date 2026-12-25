import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addDaysYmd,
  buildCalendarDays,
  daysBetweenDates,
  formatDueText,
  formatScheduleText,
  isValidYmd,
  readHashState,
  shiftMonth,
  state,
  writeHashState,
} from '../tasks/modules/state.js';
import {
  applyGanttAction,
  computeGanttWindow,
  jumpGanttTo,
  normalizeGanttTaskRange,
  renderGanttHeaderRow,
  renderGanttTaskRow,
  renderGanttView,
} from '../tasks/modules/view-gantt.js';
import { buildStaticAssetMap } from '../backend/http/static-manifest.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const TASKS_DIR = join(REPO_ROOT, 'tasks');
const INLINE_ATTR_FORBIDDEN_RE = /\s(?:style|on[a-z]+)\s*=/i;

async function collectJsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results.sort();
}

test('tasks/state.js date, calendar, and hash helpers handle leap years, month shifts, and invalid inputs', () => {
  assert.equal(isValidYmd('2026-12-25'), true);
  assert.equal(isValidYmd('2028-02-29'), true);
  assert.equal(isValidYmd('2026-02-29'), false);
  assert.equal(isValidYmd('2026-04-31'), false);
  assert.equal(isValidYmd(''), false);
  assert.equal(isValidYmd(null), false);

  assert.equal(daysBetweenDates('2026-12-25', '2027-01-05'), 11);
  assert.equal(daysBetweenDates('2027-01-05', '2026-12-25'), -11);
  assert.equal(daysBetweenDates('invalid', '2026-12-25'), 0);

  assert.equal(addDaysYmd('2026-12-28', 5), '2027-01-02');
  assert.equal(addDaysYmd('2028-02-28', 1), '2028-02-29');
  assert.equal(addDaysYmd('2028-02-28', 2), '2028-03-01');
  assert.equal(addDaysYmd('', 3), '');

  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2027-01', -1), '2026-12');

  const cal = buildCalendarDays('2026-12');
  assert.equal(cal.year, 2026);
  assert.equal(cal.month, 12);
  assert.equal(cal.ym, '2026-12');
  assert.equal(cal.cells.length % 7, 0);
  // 2026-12-01 is Tuesday -> Monday 2026-11-30 is first cell
  assert.equal(cal.cells[0].date, '2026-11-30');
  assert.equal(cal.cells[0].inMonth, false);
  assert.equal(cal.cells[1].date, '2026-12-01');
  assert.equal(cal.cells[1].inMonth, true);

  const mockLoc = { hash: '#dimension=group&display=gantt&bucket=completed&ganttSpan=30&ganttStart=2026-12-20' };
  let replacedHash = '';
  const mockHist = { replaceState(_s, _t, url) { replacedHash = url; } };
  readHashState(mockLoc);
  assert.equal(state.dimension, 'group');
  assert.equal(state.display, 'gantt');
  assert.equal(state.bucket, 'completed');
  assert.equal(state.ganttSpan, '30');
  assert.equal(state.ganttStart, '2026-12-20');

  state.ganttSpan = '14';
  writeHashState(mockLoc, mockHist);
  assert.match(replacedHash, /ganttSpan=14/);

  // Reset shared state back to defaults
  Object.assign(state, {
    dimension: 'personal',
    display: 'list',
    bucket: 'incomplete',
    teamId: '',
    userId: 'me',
    priority: '',
    sort: 'due',
    q: '',
    calendarMonth: '',
    selectedDate: '',
    ganttSpan: 'auto',
    ganttStart: '',
    ganttAutoDays: 0,
  });
});

test('computeGanttWindow calculates empty, short, medium, >84-day, and fixed-span time windows accurately', () => {
  const today = '2026-12-15';

  // 1. Empty tasks -> 16 days starting today - 2, colW = 44
  const emptyWin = computeGanttWindow([], today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(emptyWin.startDate, '2026-12-13');
  assert.equal(emptyWin.endDate, '2026-12-28');
  assert.equal(emptyWin.totalDays, 16);
  assert.equal(emptyWin.colW, 44);
  assert.equal(emptyWin.svgWidth, 16 * 44);
  assert.equal(emptyWin.days.filter(d => d.isToday).length, 1);
  assert.equal(emptyWin.days.find(d => d.isToday).date, today);

  // 2. Tasks + today within <= 84 days -> covers [min(today, minStart)-2, max(today, maxEnd)+4]
  const mediumTasks = [
    { number: 1, startDate: '2026-12-10', dueDate: '2026-12-20' },
    { number: 2, startDate: '2026-12-18', dueDate: '2027-01-10' },
  ];
  const mediumWin = computeGanttWindow(mediumTasks, today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(mediumWin.startDate, '2026-12-08');
  assert.equal(mediumWin.endDate, '2027-01-14');
  assert.equal(mediumWin.totalDays, 38);
  assert.equal(mediumWin.colW, 36); // 26 < 38 <= 48

  // 3. Historical cluster far from today (>84 days if today included, <=84 days for tasks themselves)
  const historicalTasks = [
    { number: 3, startDate: '2026-06-05', dueDate: '2026-06-25' },
  ];
  const histWin = computeGanttWindow(historicalTasks, today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(histWin.startDate, '2026-06-03');
  assert.equal(histWin.endDate, '2026-06-29');
  assert.equal(histWin.totalDays, 27);
  assert.equal(histWin.days.some(d => d.isToday), false);

  // 4. Long task span (>84 days) ending recently before today:
  //    incomplete bucket anchors to today + 4; completed bucket anchors to maxTaskEnd + 4
  const longOverdueTasks = [
    { number: 4, startDate: '2026-08-01', dueDate: '2026-12-05' },
  ];
  const longOpenWin = computeGanttWindow(longOverdueTasks, today, {
    bucket: 'incomplete',
    ganttSpan: 'auto',
    ganttStart: '',
  });
  assert.equal(longOpenWin.totalDays, 84);
  assert.equal(longOpenWin.colW, 30); // > 48
  assert.equal(longOpenWin.endDate, '2026-12-19'); // today + 4

  const longCompletedWin = computeGanttWindow(longOverdueTasks, today, {
    bucket: 'completed',
    ganttSpan: 'auto',
    ganttStart: '',
  });
  assert.equal(longCompletedWin.totalDays, 84);
  assert.equal(longCompletedWin.endDate, '2026-12-09'); // maxTaskEnd + 4

  // 5. Long future-spanning task (>84 days) starting near today -> anchors start at min(minStart, today) - 3
  const longFutureTasks = [
    { number: 5, startDate: '2026-12-12', dueDate: '2027-04-20' },
  ];
  const longFutureWin = computeGanttWindow(longFutureTasks, today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(longFutureWin.totalDays, 84);
  assert.equal(longFutureWin.startDate, '2026-12-09');

  // 6. Long straddling task (starts < today - 14 and ends > today + 21) -> centers at today - 42
  const straddlingTasks = [
    { number: 6, startDate: '2026-10-01', dueDate: '2027-03-01' },
  ];
  const straddlingWin = computeGanttWindow(straddlingTasks, today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(straddlingWin.totalDays, 84);
  assert.equal(straddlingWin.startDate, addDaysYmd(today, -42));

  // 7. Explicit fixed spans ('14', '30', '60') & panned auto span
  const fixed30 = computeGanttWindow(mediumTasks, today, {
    ganttSpan: '30',
    ganttStart: '2026-12-20',
  });
  assert.equal(fixed30.startDate, '2026-12-20');
  assert.equal(fixed30.endDate, '2027-01-18');
  assert.equal(fixed30.totalDays, 30);

  const pannedAuto = computeGanttWindow(mediumTasks, today, {
    ganttSpan: 'auto',
    ganttStart: '2026-12-01',
    ganttAutoDays: 24,
  });
  assert.equal(pannedAuto.startDate, '2026-12-01');
  assert.equal(pannedAuto.totalDays, 24);

  // 8. applyGanttAction & jumpGanttTo state transitions
  Object.assign(state, { ganttSpan: 'auto', ganttStart: '', ganttAutoDays: 0 });
  assert.equal(jumpGanttTo('2026-12-05', 38), true);
  assert.equal(state.ganttStart, '2026-12-05');
  assert.equal(state.ganttAutoDays, 38);
  assert.equal(applyGanttAction('gantt-shift', { delta: '7', anchor: '2026-12-05', spanDays: '38' }, { today, tasks: mediumTasks }), true);
  assert.equal(state.ganttStart, '2026-12-12');
  assert.equal(applyGanttAction('set-gantt-span', { span: '14' }, { today, tasks: mediumTasks }), true);
  assert.equal(state.ganttSpan, '14');
  assert.equal(applyGanttAction('gantt-today', {}, { today, tasks: historicalTasks }), true);
  assert.equal(state.ganttStart, '2026-12-12'); // today - 3 for fixed span
  Object.assign(state, { ganttSpan: 'auto', ganttStart: '', ganttAutoDays: 0 });
});

test('computeGanttWindow and renderGanttHeaderRow build contiguous cross-month and cross-year segments', () => {
  const win = computeGanttWindow(
    [{ number: 10, startDate: '2026-12-28', dueDate: '2027-02-03' }],
    '2026-12-31',
    { ganttSpan: 'auto', ganttStart: '' },
  );

  // Window: 2026-12-26 .. 2027-02-07 (spans Dec 2026, Jan 2027, Feb 2027)
  assert.equal(win.startDate, '2026-12-26');
  assert.equal(win.endDate, '2027-02-07');
  assert.equal(win.monthSegments.length, 3);
  assert.deepEqual(
    win.monthSegments.map(s => ({ label: s.label, year: s.year, month: s.month, startIndex: s.startIndex, span: s.span })),
    [
      { label: '2026年12月', year: 2026, month: 12, startIndex: 0, span: 6 },
      { label: '2027年01月', year: 2027, month: 1, startIndex: 6, span: 31 },
      { label: '2027年02月', year: 2027, month: 2, startIndex: 37, span: 7 },
    ],
  );
  const spanSum = win.monthSegments.reduce((acc, seg) => acc + seg.span, 0);
  assert.equal(spanSum, win.totalDays);

  // Verify weekend detection across year boundary (2026-12-26 is Saturday, 2026-12-27 is Sunday, 2026-12-28 is Monday)
  assert.equal(win.days[0].date, '2026-12-26');
  assert.equal(win.days[0].weekdayShort, '六');
  assert.equal(win.days[0].isWeekend, true);
  assert.equal(win.days[1].weekdayShort, '日');
  assert.equal(win.days[1].isWeekend, true);
  assert.equal(win.days[2].weekdayShort, '一');
  assert.equal(win.days[2].isWeekend, false);

  const headerHtml = renderGanttHeaderRow(win);
  assert.match(headerHtml, /2026年12月/);
  assert.match(headerHtml, /2027年01月/);
  assert.match(headerHtml, /2027年02月/);
  assert.doesNotMatch(headerHtml, INLINE_ATTR_FORBIDDEN_RE);
});

test('Gantt range normalizer and renderer tolerate missing dueDate, missing dates, and inverted start/due dates', () => {
  const today = '2026-12-15';

  // Case 1: Missing dueDate, valid startDate
  const missingDueTask = {
    number: 21,
    title: '仅有立项开始日期的待排期任务',
    priority: 'high',
    priorityLabel: '高',
    status: 'open',
    teamId: 'mechanical',
    teamName: '机械组',
    startDate: '2026-12-18',
    dueDate: '',
    assignees: [{ userId: 1, name: '成员甲', completed: false }],
  };
  const r1 = normalizeGanttTaskRange(missingDueTask, today);
  assert.deepEqual(r1, {
    start: '2026-12-18',
    end: '2026-12-18',
    durationDays: 1,
    hasDate: true,
    inverted: false,
    missingDue: true,
  });
  assert.match(formatDueText(missingDueTask), /未设截止日期/);
  assert.match(formatScheduleText(missingDueTask), /未设截止日期/);

  // Case 2: Neither startDate nor dueDate
  const undatedTask = {
    number: 22,
    title: '完全无日期草稿任务',
    priority: 'low',
    priorityLabel: '低',
    status: 'open',
    teamId: 'mechanical',
    teamName: '机械组',
    startDate: null,
    dueDate: undefined,
    assignees: [{ userId: 1, name: '成员甲', completed: false }],
  };
  const r2 = normalizeGanttTaskRange(undatedTask, today);
  assert.equal(r2.hasDate, false);
  assert.equal(r2.start, today);
  assert.equal(r2.end, today);
  assert.equal(r2.durationDays, 1);

  // Case 3: Inverted startDate > dueDate
  const invertedTask = {
    number: 23,
    title: '外部导入起止反转的容错任务',
    priority: 'urgent',
    priorityLabel: '紧急',
    status: 'open',
    teamId: 'mechanical',
    teamName: '机械组',
    startDate: '2026-12-22',
    dueDate: '2026-12-12',
    isMultiAssignee: true,
    completedAssigneeCount: 1,
    totalAssigneeCount: 2,
    assignees: [
      { userId: 1, name: '成员甲', completed: true },
      { userId: 2, name: '成员乙', completed: false },
    ],
  };
  const r3 = normalizeGanttTaskRange(invertedTask, today);
  assert.deepEqual(r3, {
    start: '2026-12-12',
    end: '2026-12-22',
    durationDays: 11,
    hasDate: true,
    inverted: true,
    missingDue: false,
  });
  assert.match(formatScheduleText(invertedTask), /2026-12-12 至 2026-12-22（11 天）/);

  const edgeTasks = [missingDueTask, undatedTask, invertedTask];
  const win = computeGanttWindow(edgeTasks, today, { ganttSpan: 'auto', ganttStart: '' });
  assert.equal(win.startDate, '2026-12-10'); // min(2026-12-12, today) - 2
  assert.equal(win.endDate, '2026-12-26');   // max(2026-12-22, today) + 4

  const dataFixture = {
    today,
    selectedTeamId: 'mechanical',
    selectedUserId: 1,
    teams: [{ id: 'mechanical', name: '机械组', leaders: [] }],
    members: [{ id: 1, name: '成员甲', teams: [{ id: 'mechanical', name: '机械组' }] }],
    user: { id: 1, isAdmin: false },
    tasks: edgeTasks,
  };

  for (let i = 0; i < edgeTasks.length; i += 1) {
    const rowHtml = renderGanttTaskRow(edgeTasks[i], win, dataFixture, i + 1);
    assert.ok(rowHtml.includes(`#${edgeTasks[i].number}`));
    assert.doesNotMatch(rowHtml, INLINE_ATTR_FORBIDDEN_RE);
  }

  const fullBoardHtml = renderGanttView(dataFixture);
  assert.match(fullBoardHtml, /gantt-bar-progress/);
  assert.match(fullBoardHtml, /12-12~12-22 · 11天/);
  assert.doesNotMatch(fullBoardHtml, INLINE_ATTR_FORBIDDEN_RE);
});

test('all tasks/**/*.js modules use relative ESM imports and strictly contain zero inline style/event attributes', async () => {
  const jsFiles = await collectJsFiles(TASKS_DIR);
  const relPaths = jsFiles.map(f => relative(REPO_ROOT, f).replace(/\\/g, '/'));

  assert.deepEqual(relPaths, [
    'tasks/app.js',
    'tasks/modules/modals.js',
    'tasks/modules/state.js',
    'tasks/modules/view-calendar.js',
    'tasks/modules/view-gantt.js',
    'tasks/modules/view-list.js',
    'tasks/modules/view-sidebar.js',
  ]);

  const graph = new Map();
  for (const file of jsFiles) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/');
    const source = await readFile(file, 'utf8');

    assert.doesNotMatch(
      source,
      INLINE_ATTR_FORBIDDEN_RE,
      `inline style or event attribute pattern forbidden in ${rel}`,
    );

    assert.doesNotMatch(
      source,
      /\bfrom\s+['"]\//,
      `root-absolute ESM import forbidden in ${rel}; use relative path`,
    );

    const deps = [];
    for (const m of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.match(spec, /^\.\.?\//, `non-relative import "${spec}" in ${rel}`);
      const targetAbs = resolve(file, '..', spec);
      const targetRel = relative(REPO_ROOT, targetAbs).replace(/\\/g, '/');
      if (targetRel.startsWith('tasks/')) deps.push(targetRel);
    }
    graph.set(rel, deps);
  }

  // Verify strictly acyclic DAG among tasks/**/*.js
  const visiting = new Set();
  const visited = new Set();
  const dfs = node => {
    assert.equal(visiting.has(node), false, `cycle detected at ${node}`);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) dfs(dep);
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of graph.keys()) dfs(node);

  // Verify static asset manifest auto-registers all tasks modules
  const assetMap = buildStaticAssetMap();
  for (const rel of relPaths) {
    assert.equal(assetMap.has('/' + rel), true, `static manifest missing /${rel}`);
  }
});
