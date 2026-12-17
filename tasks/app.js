import {
  isDialogBackdropClick,
  markDialogOpened,
  shellIcon as icon,
  trackDialogBackdropPointer,
} from '/ui/navigation.js';

const app = document.querySelector('#task-app');
const dialog = document.querySelector('#task-dialog');
trackDialogBackdropPointer(dialog);
const toastEl = document.querySelector('#task-toast');

const esc = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const EVENT_LABELS = {
  proposed: '提交了任务申请（待组长审核）',
  assigned: '直接下达了任务',
  approved: '审核通过并下达任务',
  rejected: '驳回了任务申请',
  resubmitted: '修改后重新提交审核',
  edited: '更改了任务信息',
  completed: '标记整单任务为已完成',
  reopened: '将任务重新标为未完成',
  member_done: '完成了个人负责部分',
  member_undone: '撤回了个人完成标记',
  feishu_synced: '同步了飞书立项信息',
};

const state = {
  dimension: 'personal', // 'personal' | 'group'
  display: 'list',       // 'list' | 'calendar' | 'gantt'
  bucket: 'incomplete',  // 'incomplete' | 'completed' | 'pending'
  teamId: '',            // '' | 'all' | teamId
  userId: 'me',          // 'me' | 'all' | number
  priority: '',
  sort: 'due',
  q: '',
  calendarMonth: '',     // 'YYYY-MM'
  selectedDate: '',      // 'YYYY-MM-DD'
  ganttSpan: 'auto',     // 'auto' | '14' | '30' | '60'
  ganttStart: '',        // '' | 'YYYY-MM-DD'
  ganttAutoDays: 0,      // 保留平移前的自适应跨度天数
  payload: null,
};

let abortCtrl = null;
let loadSeq = 0;
let toastTimer = null;
let activeModal = null;

function toast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3400);
}

function formatDateTime(iso) {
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

function formatDueText(task) {
  return task.dueTime && task.dueTime !== '23:59'
    ? `${task.dueDate} ${task.dueTime}`
    : `${task.dueDate} 23:59`;
}

function formatScheduleText(task) {
  const due = formatDueText(task);
  if (task.startDate && task.startDate !== task.dueDate) {
    return `${task.startDate} 至 ${due}（${task.durationDays || (daysBetweenDates(task.startDate, task.dueDate) + 1)} 天）`;
  }
  return due;
}

function daysBetweenDates(fromYmd, toYmd) {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86400000);
}

function addDaysYmd(baseYmd, deltaDays) {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

function renderDdlBadge(task, today) {
  if (task.status === 'completed') {
    return `<span class="task-badge status-completed">已完成</span>`;
  }
  if (task.status !== 'open') return '';
  if (task.isOverdue) {
    const lateDays = Math.max(0, daysBetweenDates(task.dueDate, today));
    return `<span class="task-badge ddl-overdue">${lateDays > 0 ? `已逾期 ${lateDays} 天` : '已逾截止时刻'}</span>`;
  }
  const diff = daysBetweenDates(today, task.dueDate);
  if (diff === 0) return `<span class="task-badge ddl-today">今日截止</span>`;
  if (diff === 1) return `<span class="task-badge ddl-today">明日截止</span>`;
  if (diff <= 3) return `<span class="task-badge ddl-soon">剩 ${diff} 天</span>`;
  return '';
}

function renderRichText(raw) {
  const source = String(raw || '').trim();
  if (!source) return '<p class="task-field-hint">暂无补充说明。</p>';
  return source
    .split(/\n{2,}/)
    .map(block => {
      const lines = block.split('\n').map(line => {
        let out = '';
        const re = /(`[^`\n]+`|https?:\/\/[^\s<>"')]+)/g;
        let last = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          if (m.index > last) out += esc(line.slice(last, m.index));
          const tok = m[0];
          if (tok.startsWith('`')) {
            out += `<code>${esc(tok.slice(1, -1))}</code>`;
          } else {
            const clean = tok.replace(/[.,;:!?。，；：！？]+$/, '');
            const trail = tok.slice(clean.length);
            out += `<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>${esc(trail)}`;
          }
          last = m.index + tok.length;
        }
        if (last < line.length) out += esc(line.slice(last));
        return out;
      });
      return `<p>${lines.join('<br>')}</p>`;
    })
    .join('');
}

function shiftMonth(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  if (!m) return ym;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${mo}`;
}

function buildCalendarDays(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  const nowDt = new Date();
  const year = m ? Number(m[1]) : nowDt.getFullYear();
  const monthIdx = m ? Number(m[2]) - 1 : nowDt.getMonth();

  const firstOfMonth = new Date(Date.UTC(year, monthIdx, 1));
  // 转换为周一=0..周日=6
  const startOffset = (firstOfMonth.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;

  const cells = [];
  for (let i = 0; i < totalCells; i++) {
    const dt = new Date(Date.UTC(year, monthIdx, 1 - startOffset + i));
    const cy = dt.getUTCFullYear();
    const cm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const cd = String(dt.getUTCDate()).padStart(2, '0');
    cells.push({
      date: `${cy}-${cm}-${cd}`,
      day: dt.getUTCDate(),
      inMonth: dt.getUTCMonth() === monthIdx && cy === year,
    });
  }
  return {
    year,
    month: monthIdx + 1,
    ym: `${year}-${String(monthIdx + 1).padStart(2, '0')}`,
    cells,
  };
}

function isValidYmd(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

let pendingDeepLinkTaskNumber = null;

function readHashState() {
  const raw = location.hash.replace(/^#\/?/, '');
  if (!raw) return;
  const taskMatch = /^task\/(\d+)$/.exec(raw);
  if (taskMatch) {
    pendingDeepLinkTaskNumber = Number(taskMatch[1]);
    return;
  }
  const params = new URLSearchParams(raw);
  const dim = params.get('dimension');
  if (dim === 'personal' || dim === 'group') state.dimension = dim;
  const disp = params.get('display');
  if (disp === 'list' || disp === 'calendar' || disp === 'gantt') state.display = disp;
  const bkt = params.get('bucket');
  if (bkt === 'incomplete' || bkt === 'completed' || bkt === 'pending') state.bucket = bkt;
  if (params.has('teamId')) state.teamId = params.get('teamId') || '';
  if (params.has('userId')) state.userId = params.get('userId') || 'me';
  if (params.has('priority')) state.priority = params.get('priority') || '';
  if (params.has('sort')) state.sort = params.get('sort') || 'due';
  if (params.has('q')) state.q = params.get('q') || '';
  const month = params.get('month');
  if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) state.calendarMonth = month;
  const selDate = params.get('date');
  if (selDate && isValidYmd(selDate)) state.selectedDate = selDate;
  const gSpan = params.get('ganttSpan');
  if (gSpan && ['auto', '14', '30', '60'].includes(gSpan)) state.ganttSpan = gSpan;
  const gStart = params.get('ganttStart');
  state.ganttStart = (gStart && isValidYmd(gStart)) ? gStart : '';
}

function writeHashState() {
  const params = new URLSearchParams();
  params.set('dimension', state.dimension);
  params.set('display', state.display);
  params.set('bucket', state.bucket);
  if (state.teamId) params.set('teamId', state.teamId);
  if (state.dimension === 'personal' && state.userId && state.userId !== 'me') {
    params.set('userId', String(state.userId));
  }
  if (state.priority) params.set('priority', state.priority);
  if (state.sort && state.sort !== 'due') params.set('sort', state.sort);
  if (state.q) params.set('q', state.q);
  if (state.display === 'calendar' && state.calendarMonth) params.set('month', state.calendarMonth);
  if (state.display === 'calendar' && state.selectedDate) params.set('date', state.selectedDate);
  if (state.display === 'gantt' && state.ganttSpan && state.ganttSpan !== 'auto') {
    params.set('ganttSpan', state.ganttSpan);
  }
  if (state.display === 'gantt' && state.ganttStart) {
    params.set('ganttStart', state.ganttStart);
  }
  const nextHash = '#' + params.toString();
  if (location.hash !== nextHash) {
    history.replaceState(null, '', nextHash);
  }
}

async function api(path = '', options = {}) {
  const res = await fetch('/api/tasks' + path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    ...(options.data !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.data) }
      : {}),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {}
  if (!res.ok) {
    const err = new Error(payload?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

function renderSignInGate() {
  const returnTo = encodeURIComponent(location.pathname + location.search + location.hash);
  app.innerHTML = `
    <div class="task-empty">
      ${icon('lock')}
      <h3>请先登录 gitpolar</h3>
      <p>登录后可查看所在组及个人的任务表，提报任务给组长审核或下达组内任务。</p>
      <a class="task-btn primary" href="/login/?returnTo=${returnTo}">前往登录</a>
    </div>
  `;
}

async function refreshTasks() {
  abortCtrl?.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  const seq = ++loadSeq;

  const params = new URLSearchParams();
  params.set('dimension', state.dimension);
  params.set('bucket', state.bucket);
  params.set('sort', state.sort);
  if (state.teamId) params.set('teamId', state.teamId);
  if (state.dimension === 'personal') {
    params.set('userId', String(state.userId || 'me'));
  }
  if (state.priority) params.set('priority', state.priority);
  if (state.q) params.set('q', state.q);

  try {
    const data = await api('?' + params.toString(), { signal: ctrl.signal });
    if (seq !== loadSeq) return;
    state.payload = data;
    if (!state.calendarMonth) state.calendarMonth = data.currentMonth;
    if (!state.selectedDate || !state.selectedDate.startsWith(state.calendarMonth)) {
      state.selectedDate = data.today.startsWith(state.calendarMonth)
        ? data.today
        : `${state.calendarMonth}-01`;
    }
    writeHashState();
    renderPage();
    if (pendingDeepLinkTaskNumber) {
      const targetNum = pendingDeepLinkTaskNumber;
      pendingDeepLinkTaskNumber = null;
      void openDetailModal(targetNum);
    }
  } catch (error) {
    if (ctrl.signal.aborted) return;
    if (error.status === 401) {
      renderSignInGate();
      return;
    }
    // 若参数越界（如切换角色后原 teamId/userId 无权限），重置筛选重试一次
    if ((error.status === 403 || error.status === 404) && (state.teamId || state.userId !== 'me')) {
      state.teamId = '';
      state.userId = 'me';
      writeHashState();
      refreshTasks();
      return;
    }
    app.innerHTML = `
      <div class="task-empty">
        ${icon('info')}
        <h3>加载任务失败</h3>
        <p>${esc(error.message)}</p>
        <button type="button" class="task-btn" data-action="reload">重试</button>
      </div>
    `;
  }
}

function renderRoleIdentity(data) {
  const badges = [];
  if (data.user.isAdmin) {
    badges.push('<span class="task-badge admin">管理员</span>');
  }
  for (const team of data.teams) {
    if (team.isLeader) {
      badges.push(`<span class="task-badge leader">${esc(team.name)} · 组长</span>`);
    } else if (team.isMember) {
      badges.push(`<span class="task-badge team">${esc(team.name)} · 组员</span>`);
    }
  }
  if (!badges.length) {
    badges.push('<span class="task-badge">暂未归属组别（请联系管理员分配组别）</span>');
  }
  return badges.join('');
}

function renderSidebar(data) {
  const { mySummary } = data;
  const kpiHtml = `
    <section class="task-card" aria-label="我的任务概览">
      <div class="task-card-head">
        <span>我的任务速览</span>
        <span>@${esc(data.user.username)}</span>
      </div>
      <div class="task-kpi-grid">
        <button type="button" class="task-kpi-cell" data-action="quick-my-incomplete">
          <strong>${mySummary.assignedIncomplete}</strong>
          <span>我的未完成</span>
        </button>
        <button type="button" class="task-kpi-cell is-done" data-action="quick-my-completed">
          <strong>${mySummary.assignedCompleted}</strong>
          <span>我的已完成</span>
        </button>
        <button type="button" class="task-kpi-cell ${mySummary.assignedOverdue > 0 ? 'is-alert' : ''}" data-action="quick-my-incomplete">
          <strong>${mySummary.assignedOverdue}</strong>
          <span>我的已逾期</span>
        </button>
        <button type="button" class="task-kpi-cell ${mySummary.toReviewCount > 0 ? 'is-review' : ''}" data-action="quick-pending">
          <strong>${mySummary.toReviewCount > 0 ? mySummary.toReviewCount : mySummary.myProposedPending}</strong>
          <span>${data.user.canAssign ? '待我审核' : '我提报待审'}</span>
        </button>
      </div>
    </section>
  `;

  if (state.dimension === 'group') {
    const items = [];
    if (data.teams.length > 1) {
      const totalOpen = data.teams.reduce((s, t) => s + t.stats.incomplete, 0);
      const totalDone = data.teams.reduce((s, t) => s + t.stats.completed, 0);
      const isAll = data.selectedTeamId === 'all';
      items.push(`
        <li>
          <button type="button" class="task-nav-btn" data-action="select-team" data-team-id="all" data-kind="team:all"${isAll ? ' aria-current="page"' : ''}>
            <span class="task-nav-icon">${icon('people')}</span>
            <span class="task-nav-main">
              <span class="task-nav-title">${data.user.isAdmin ? '全部组别汇总' : '我所在的全部组'}</span>
              <span class="task-nav-sub">共 ${data.teams.length} 个组别分表</span>
            </span>
            <span class="task-nav-counts">
              <span class="task-pill-count active" title="未完成">${totalOpen}</span>
              <span class="task-pill-count done" title="已完成">${totalDone}</span>
            </span>
          </button>
        </li>
      `);
    }
    for (const team of data.teams) {
      const active = data.selectedTeamId === team.id;
      const leaderText = team.leaders.length
        ? '组长：' + team.leaders.map(l => l.name).join('、')
        : '暂未任命组长';
      items.push(`
        <li>
          <button type="button" class="task-nav-btn" data-action="select-team" data-team-id="${esc(team.id)}" data-kind="team:${esc(team.id)}"${active ? ' aria-current="page"' : ''}>
            <span class="task-nav-icon">${icon('people')}</span>
            <span class="task-nav-main">
              <span class="task-nav-title">${esc(team.name)}</span>
              <span class="task-nav-sub">${esc(leaderText)}</span>
            </span>
            <span class="task-nav-counts">
              <span class="task-pill-count active" title="未完成">${team.stats.incomplete}</span>
              <span class="task-pill-count done" title="已完成">${team.stats.completed}</span>
              ${team.stats.pendingReview > 0 ? `<span class="task-pill-count warn" title="待审">${team.stats.pendingReview}</span>` : ''}
            </span>
          </button>
        </li>
      `);
    }
    return `
      ${kpiHtml}
      <section class="task-card" aria-label="组别选择">
        <div class="task-card-head">
          <span>组别任务表</span>
          <span>未完 / 已完</span>
        </div>
        ${items.length ? `<ul class="task-nav-list">${items.join('')}</ul>` : `<div class="task-loading">暂无可见组别</div>`}
      </section>
    `;
  }

  // state.dimension === 'personal'
  const selectedUid = data.selectedUserId;
  const filteredMembers = state.teamId && state.teamId !== 'all'
    ? data.members.filter(m => m.teams.some(t => t.id === state.teamId))
    : data.members;

  const memberItems = [];
  const meMember = data.members.find(m => m.id === data.user.id);
  const meActive = selectedUid === data.user.id;
  memberItems.push(`
    <li>
      <button type="button" class="task-nav-btn" data-action="select-user" data-user-id="me" data-kind="user:me"${meActive ? ' aria-current="page"' : ''}>
        <span class="task-nav-icon">${icon('person')}</span>
        <span class="task-nav-main">
          <span class="task-nav-title">我的个人任务（本人）</span>
          <span class="task-nav-sub">${esc(data.user.name)}</span>
        </span>
        <span class="task-nav-counts">
          <span class="task-pill-count active" title="未完成">${meMember ? meMember.stats.incomplete : mySummary.assignedIncomplete}</span>
          <span class="task-pill-count done" title="已完成">${meMember ? meMember.stats.completed : mySummary.assignedCompleted}</span>
        </span>
      </button>
    </li>
  `);

  if (filteredMembers.length > 1) {
    const isAllPeople = selectedUid === 'all';
    memberItems.push(`
      <li>
        <button type="button" class="task-nav-btn" data-action="select-user" data-user-id="all" data-kind="user:all"${isAllPeople ? ' aria-current="page"' : ''}>
          <span class="task-nav-icon">${icon('people')}</span>
          <span class="task-nav-main">
            <span class="task-nav-title">${data.user.isAdmin ? '按个人分表（全员）' : '按个人分表（本组全员）'}</span>
            <span class="task-nav-sub">共 ${filteredMembers.length} 位成员</span>
          </span>
        </button>
      </li>
    `);
  }

  for (const m of filteredMembers) {
    if (m.id === data.user.id) continue;
    const isSel = selectedUid === m.id;
    const teamText = m.teams.length ? m.teams.map(t => t.name).join('、') : '未分组';
    const roleTag = m.leadTeamIds?.length ? ' · 组长' : '';
    memberItems.push(`
      <li>
        <button type="button" class="task-nav-btn" data-action="select-user" data-user-id="${m.id}" data-kind="user:${m.id}"${isSel ? ' aria-current="page"' : ''}>
          <span class="task-nav-icon">${icon('person')}</span>
          <span class="task-nav-main">
            <span class="task-nav-title">${esc(m.name)}</span>
            <span class="task-nav-sub">${esc(teamText + roleTag)}</span>
          </span>
          <span class="task-nav-counts">
            <span class="task-pill-count active" title="未完成">${m.stats.incomplete}</span>
            <span class="task-pill-count done" title="已完成">${m.stats.completed}</span>
          </span>
        </button>
      </li>
    `);
  }

  return `
    ${kpiHtml}
    <section class="task-card" aria-label="成员个人任务表选择">
      <div class="task-card-head">
        <span>个人任务表</span>
        <span>未完 / 已完</span>
      </div>
      <ul class="task-nav-list">${memberItems.join('')}</ul>
    </section>
  `;
}

function renderTaskRow(task, data) {
  const assigneeChips = task.assignees.map(a => {
    const classes = ['task-person-chip'];
    if (a.completed) classes.push('is-done');
    if (a.userId === data.user.id) classes.push('is-me');
    const check = a.completed ? '✓ ' : '';
    return `<span class="${classes.join(' ')}">${check}${esc(a.name)}</span>`;
  }).join('');

  const multiTag = task.isMultiAssignee
    ? `<span class="task-badge">多人 (${task.completedAssigneeCount}/${task.totalAssigneeCount})</span>`
    : `<span class="task-badge">单人</span>`;

  const actions = [];
  if (task.status === 'pending_review' && task.canReview) {
    actions.push(`<button type="button" class="task-btn primary compact" data-action="quick-approve" data-number="${task.number}">${icon('check')}通过并下达</button>`);
    actions.push(`<button type="button" class="task-btn compact" data-action="open-review" data-number="${task.number}">调整并审核</button>`);
    actions.push(`<button type="button" class="task-btn danger compact" data-action="open-reject" data-number="${task.number}">驳回</button>`);
  }
  if (task.status === 'open') {
    if (task.isMultiAssignee && task.canToggleMyPart) {
      actions.push(
        `<button type="button" class="task-btn ${task.myCompleted ? '' : 'primary'} compact" data-action="toggle-my-done" data-number="${task.number}" data-done="${task.myCompleted ? '0' : '1'}">${icon('check')}${task.myCompleted ? '撤回我的完成' : '完成我的部分'}</button>`
      );
    }
    if (task.canCompleteWhole) {
      actions.push(
        `<button type="button" class="task-btn ${task.isMultiAssignee ? '' : 'primary'} compact" data-action="complete-whole" data-number="${task.number}" data-done="1">${icon('check-circle')}${task.isMultiAssignee ? '整单完成' : '标记完成'}</button>`
      );
    }
  }
  if (task.status === 'completed') {
    if (task.canCompleteWhole) {
      actions.push(
        `<button type="button" class="task-btn compact" data-action="complete-whole" data-number="${task.number}" data-done="0">移回未完成</button>`
      );
    } else if (task.isMultiAssignee && task.canToggleMyPart && task.myCompleted) {
      actions.push(
        `<button type="button" class="task-btn compact" data-action="toggle-my-done" data-number="${task.number}" data-done="0">撤回我的完成</button>`
      );
    }
  }
  if (task.canResubmit) {
    actions.push(`<button type="button" class="task-btn propose compact" data-action="open-resubmit" data-number="${task.number}">修改重提</button>`);
  }
  if (task.canEdit) {
    actions.push(`<button type="button" class="task-btn compact" data-action="open-edit" data-number="${task.number}">${icon('pencil')}更改</button>`);
  }
  actions.push(`<button type="button" class="task-btn compact" data-action="open-detail" data-number="${task.number}">详情</button>`);

  const rowClasses = ['task-row'];
  if (task.isOverdue) rowClasses.push('is-overdue');
  if (task.status === 'completed') rowClasses.push('is-completed');

  const reviewBanner = task.status === 'rejected' && task.reviewNote
    ? `<div class="task-review-note">驳回说明：${esc(task.reviewNote)}（审核人：${esc(task.reviewedByName || '组长')}）</div>`
    : '';

  const leaderHint = task.status === 'pending_review'
    ? `<span class="task-meta-item">待审组长：${esc(
        task.targetLeaderName || (task.teamLeaders.length ? task.teamLeaders.map(l => l.name).join('、') : '待任命组长（管理员可审）')
      )}</span>`
    : '';

  return `
    <li class="${rowClasses.join(' ')}">
      <div class="task-row-body">
        <div class="task-row-top">
          <span class="task-number">#${task.number}</span>
          <span class="task-badge priority-${esc(task.priority)}">优先级：${esc(task.priorityLabel)}</span>
          <span class="task-badge team">${esc(task.teamName)}</span>
          ${multiTag}
          ${task.externalSource === 'feishu_project' ? '<span class="task-badge leader">飞书立项</span>' : ''}
          ${task.externalSource === 'exam_grading' ? '<span class="task-badge leader">在线阅卷</span>' : ''}
          ${task.externalSource === 'homework_grading' ? '<span class="task-badge leader">作业批改</span>' : ''}
          ${task.status !== 'open' ? `<span class="task-badge status-${esc(task.status)}">${esc(task.statusLabel)}</span>` : ''}
          ${renderDdlBadge(task, data.today)}
          ${task.adminOverride ? '<span class="task-badge admin">管理员越权</span>' : ''}
          <button type="button" class="task-title-btn" data-action="open-detail" data-number="${task.number}">${esc(task.title)}</button>
        </div>
        ${task.description ? `<p class="task-desc-preview">${esc(task.description)}</p>` : ''}
        ${reviewBanner}
        <div class="task-meta-grid">
          <span class="task-meta-item">
            <strong>执行人：</strong>
            <span class="task-assignee-chips">${assigneeChips}</span>
          </span>
          <span class="task-meta-item">${icon('clock')}<strong>${task.startDate && task.startDate !== task.dueDate ? '起止：' : 'DDL：'}</strong>${esc(formatScheduleText(task))}</span>
          <span class="task-meta-item">${task.externalSource === 'feishu_project' ? '同步人' : (task.sourceKind === 'proposed' ? '提报人' : '下达人')}：${esc(task.creatorName)}</span>
          ${leaderHint}
          ${task.status === 'completed' && task.completedAt ? `<span class="task-meta-item">完成时间：${esc(formatDateTime(task.completedAt))}</span>` : ''}
        </div>
      </div>
      <div class="task-row-actions">
        ${task.externalSource === 'exam_grading' && (task.isAssignee || task.canEdit) && task.externalUrl && task.externalUrl.startsWith('/exams/') ? `<a class="task-btn compact primary" href="${esc(task.externalUrl)}">前往阅卷</a>` : ''}
        ${task.externalSource === 'homework_grading' && (task.isAssignee || task.canEdit) && task.externalUrl && task.externalUrl.startsWith('/homework/') ? `<a class="task-btn compact primary" href="${esc(task.externalUrl)}">前往批改</a>` : ''}
        ${actions.join('')}
      </div>
    </li>
  `;
}

function renderEmptyListState(data) {
  const bucketText = state.bucket === 'incomplete'
    ? '暂无未完成任务'
    : state.bucket === 'completed'
      ? '暂无已完成任务'
      : '暂无待审核或已驳回的任务记录';
  const hint = !data.teams.length && !data.user.isAdmin
    ? '你的账号暂未关联到具体组别，请联系管理员分配所属组后再查看或提报本组任务。'
    : state.bucket === 'incomplete'
      ? '所有未完成的任务将在此收录；你可以通过右上角「提任务」给组长审核，组长或管理员可直接「下任务」。'
      : state.bucket === 'completed'
        ? '已完成的任务会与未完成任务分开单独归档在此处。'
        : '组员提报给组长审核的任务申请会显示在此处，审核通过后自动进入「未完成任务」。';
  return `
    <div class="task-empty">
      ${icon('tasklist')}
      <h3>${bucketText}</h3>
      <p>${hint}</p>
    </div>
  `;
}

function renderListView(data) {
  const { tasks } = data;
  if (!tasks.length) return renderEmptyListState(data);

  // 组别任务表：当查看全部组别（且可见组 > 1）时按组别分表呈现
  if (state.dimension === 'group' && data.selectedTeamId === 'all' && data.teams.length > 1) {
    const sections = [];
    for (const team of data.teams) {
      const teamTasks = tasks.filter(t => t.teamId === team.id);
      if (!teamTasks.length) continue;
      const leaderNames = team.leaders.length ? team.leaders.map(l => l.name).join('、') : '暂未设置组长';
      sections.push(`
        <section class="task-group-box" aria-label="${esc(team.name)}任务表">
          <header class="task-group-head">
            <h2>${icon('people')}${esc(team.name)} <span class="task-badge">${teamTasks.length} 项</span></h2>
            <div class="task-group-meta">
              <span>组长：${esc(leaderNames)}</span>
              <button type="button" class="task-btn compact" data-action="select-team" data-team-id="${esc(team.id)}">仅看该组</button>
            </div>
          </header>
          <ul class="task-list">${teamTasks.map(t => renderTaskRow(t, data)).join('')}</ul>
        </section>
      `);
    }
    if (sections.length) return `<div class="task-section-stack">${sections.join('')}</div>`;
  }

  // 个人任务表：当选择「按个人分表（全员）」时按每位成员展示其个人任务表
  if (state.dimension === 'personal' && data.selectedUserId === 'all') {
    const sections = [];
    const targetMembers = state.teamId && state.teamId !== 'all'
      ? data.members.filter(m => m.teams.some(t => t.id === state.teamId))
      : data.members;

    for (const member of targetMembers) {
      const personTasks = tasks.filter(t => t.assignees.some(a => a.userId === member.id));
      if (!personTasks.length) continue;
      const teamLabel = member.teams.map(t => t.name).join('、');
      sections.push(`
        <section class="task-group-box" aria-label="${esc(member.name)}的个人任务表">
          <header class="task-group-head">
            <h2>${icon('person')}${esc(member.name)} 的个人任务表 <span class="task-badge">${personTasks.length} 项</span></h2>
            <div class="task-group-meta">
              ${teamLabel ? `<span>所属组：${esc(teamLabel)}</span>` : ''}
              <button type="button" class="task-btn compact" data-action="select-user" data-user-id="${member.id}">单独查看</button>
            </div>
          </header>
          <ul class="task-list">${personTasks.map(t => renderTaskRow(t, data)).join('')}</ul>
        </section>
      `);
    }
    if (sections.length) return `<div class="task-section-stack">${sections.join('')}</div>`;
  }

  return `
    <section class="task-group-box">
      <ul class="task-list">${tasks.map(t => renderTaskRow(t, data)).join('')}</ul>
    </section>
  `;
}

function renderCalendarView(data) {
  const cal = buildCalendarDays(state.calendarMonth || data.currentMonth);
  const byDate = new Map();
  for (const task of data.tasks) {
    if (!byDate.has(task.dueDate)) byDate.set(task.dueDate, []);
    byDate.get(task.dueDate).push(task);
  }
  for (const list of byDate.values()) {
    list.sort((a, b) => a.priorityRank - b.priorityRank || a.dueAt.localeCompare(b.dueAt) || a.number - b.number);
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
  const monthTaskCount = data.tasks.filter(t => t.dueDate.startsWith(cal.ym)).length;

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

function computeGanttWindow(tasks, today) {
  let startDate = '';
  let endDate = '';

  const computeAutoWindow = () => {
    if (!tasks.length) {
      const s = addDaysYmd(today, -2);
      return { s, days: 16 };
    }
    let minTaskStart = tasks[0].startDate || tasks[0].dueDate;
    let maxTaskEnd = tasks[0].dueDate;
    for (const t of tasks) {
      const s = t.startDate || t.dueDate;
      if (s < minTaskStart) minTaskStart = s;
      if (t.dueDate > maxTaskEnd) maxTaskEnd = t.dueDate;
    }

    // 若把今天纳入跨度后总天数不超过 84 天，则同时覆盖全部任务与今天；否则优先聚焦任务密集区间
    const minWithToday = today < minTaskStart ? today : minTaskStart;
    const maxWithToday = today > maxTaskEnd ? today : maxTaskEnd;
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
    const nearOrBeforeToday = maxTaskEnd <= addDaysYmd(today, 21);
    if (nearOrBeforeToday) {
      const anchorEnd = (state.bucket !== 'completed' && maxTaskEnd < today && daysBetweenDates(maxTaskEnd, today) <= 30)
        ? today
        : maxTaskEnd;
      const e = addDaysYmd(anchorEnd, 4);
      return { s: addDaysYmd(e, -83), days: 84 };
    }
    if (minTaskStart >= addDaysYmd(today, -14)) {
      const anchorStart = minTaskStart < today ? minTaskStart : today;
      return { s: addDaysYmd(anchorStart, -3), days: 84 };
    }
    return { s: addDaysYmd(today, -42), days: 84 };
  };

  const validAnchor = state.ganttStart && isValidYmd(state.ganttStart) ? state.ganttStart : '';
  if (state.ganttSpan !== 'auto') {
    const spanDays = Number(state.ganttSpan) || 14;
    startDate = validAnchor || addDaysYmd(today, -2);
    endDate = addDaysYmd(startDate, spanDays - 1);
  } else if (validAnchor) {
    const autoBase = computeAutoWindow();
    const keepDays = state.ganttAutoDays >= 7 ? state.ganttAutoDays : autoBase.days;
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

  for (let i = 0; i < totalDays; i++) {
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
      isToday: ymd === today,
    });
    const prevSeg = monthSegments[monthSegments.length - 1];
    if (prevSeg && prevSeg.label === ymLabel) {
      prevSeg.span++;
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

function renderGanttHeaderRow(win) {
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

function renderGanttTaskRow(task, win, data, rowSeq) {
  const { colW, svgWidth, totalDays, days } = win;
  const rowH = 54;
  const tStart = task.startDate || task.dueDate;
  const tEnd = task.dueDate;
  const dur = task.durationDays || Math.max(1, daysBetweenDates(tStart, tEnd) + 1);
  const names = task.assignees.length > 2
    ? `${task.assignees[0].name}、${task.assignees[1].name}等${task.assignees.length}人`
    : task.assignees.map(a => a.name).join('、');
  const showTeamTag = state.dimension === 'personal' || data.selectedTeamId === 'all';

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
      `priority-${esc(task.priority)}`,
      `status-${esc(task.status)}`,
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
          <i class="task-cal-dot ${esc(task.priority)}" title="优先级：${esc(task.priorityLabel)}"></i>
          <span class="task-number">#${task.number}</span>
          ${task.externalSource === 'feishu_project' ? '<span class="task-badge leader">立项</span>' : ''}
          <button type="button" class="task-gantt-title-btn" data-action="open-detail" data-number="${task.number}" title="${esc(task.title)}">${esc(task.title)}</button>
        </div>
        <div class="task-gantt-meta-sub">
          <span class="task-gantt-people" title="${esc((showTeamTag ? `[${task.teamName}] ` : '') + names)}">
            ${showTeamTag ? `<strong>[${esc(task.teamName)}]</strong> ` : ''}${esc(names)}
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

function renderGanttView(data) {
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
        bodyBlocks.push(renderGanttTaskRow(t, win, data, ++rowSeq));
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
        bodyBlocks.push(renderGanttTaskRow(t, win, data, ++rowSeq));
      }
    }
  } else {
    for (const t of tasks) {
      bodyBlocks.push(renderGanttTaskRow(t, win, data, ++rowSeq));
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

function renderScopeBanner(data) {
  const bucketLabel = state.bucket === 'incomplete'
    ? '未完成任务'
    : state.bucket === 'completed'
      ? '已完成任务'
      : '待组长审核 / 提报审批';
  const viewLabel = state.display === 'calendar'
    ? '日历显示'
    : state.display === 'gantt'
      ? '甘特图显示'
      : '列表显示 (List)';

  if (state.dimension === 'group') {
    const team = data.selectedTeamId !== 'all'
      ? data.teams.find(t => t.id === data.selectedTeamId)
      : null;
    const title = team ? `${team.name} · 组别任务表` : (data.user.isAdmin ? '全部组别 · 组别任务表' : '我所在的组 · 组别任务表');
    const leaderDesc = team
      ? (team.leaders.length ? `本组组长：${team.leaders.map(l => l.name).join('、')}` : '暂未设置组长')
      : `可见 ${data.teams.length} 个组别`;
    return `
      <div class="task-scope-banner">
        <div class="task-scope-banner-title">
          ${icon('people')}
          <span>${esc(title)}</span>
          <span class="task-badge">${esc(bucketLabel)}</span>
          <span class="task-badge">${esc(viewLabel)}</span>
        </div>
        <span class="task-scope-banner-meta">${esc(leaderDesc)} · 当前共 ${data.tasks.length} 项</span>
      </div>
    `;
  }

  let personTitle = '我的个人任务表';
  if (data.selectedUserId === 'all') {
    personTitle = data.user.isAdmin ? '全员 · 个人任务分表' : '本组全员 · 个人任务分表';
  } else if (data.selectedUserId !== data.user.id) {
    const found = data.members.find(m => m.id === data.selectedUserId);
    personTitle = `${found ? found.name : '成员'} · 个人任务表`;
  }
  return `
    <div class="task-scope-banner">
      <div class="task-scope-banner-title">
        ${icon('person')}
        <span>${esc(personTitle)}</span>
        <span class="task-badge">${esc(bucketLabel)}</span>
        <span class="task-badge">${esc(viewLabel)}</span>
      </div>
      <span class="task-scope-banner-meta">当前共 ${data.tasks.length} 项</span>
    </div>
  `;
}

function renderPage() {
  const data = state.payload;
  if (!data) return;

  const showTeamSelectInToolbar = state.dimension === 'personal' && data.teams.length > 1;
  const syncInfo = data.feishuProjectSync;

  app.innerHTML = `
    <header class="task-head">
      <div class="task-head-copy">
        <div class="task-head-title-row">
          <h1>${icon('tasklist')}任务</h1>
          <div class="task-role-badges">${renderRoleIdentity(data)}</div>
        </div>
      </div>
      <div class="task-head-actions">
        ${data.user.canAssign ? `<button type="button" class="task-btn" data-action="open-feishu-sync" title="${esc(syncInfo?.lastSyncedAt ? `上次同步：${formatDateTime(syncInfo.lastSyncedAt)}（${syncInfo.lastSyncSummary}）` : '从飞书立项表或文档同步任务')}">${icon('sync')}同步飞书立项${syncInfo?.syncedCount ? ` (${syncInfo.syncedCount})` : ''}</button>` : ''}
        ${data.user.canManageRoster ? `<button type="button" class="task-btn" data-action="open-roster">${icon('gear')}负责人设置</button>` : ''}
        ${data.user.canPropose ? `<button type="button" class="task-btn propose" data-action="open-propose">${icon('paper-airplane')}提任务</button>` : ''}
        ${data.user.canAssign ? `<button type="button" class="task-btn primary" data-action="open-assign">${icon('plus')}下任务</button>` : ''}
      </div>
    </header>

    <section class="task-switch-bar" aria-label="任务表维度与显示方式切换">
      <div class="task-switch-group">
        <span class="task-switch-label">任务表类型</span>
        <div class="task-segmented" role="group" aria-label="选择个人或组别任务表">
          <button type="button" data-action="set-dimension" data-dimension="personal" aria-pressed="${state.dimension === 'personal' ? 'true' : 'false'}">
            ${icon('person')}个人任务表
          </button>
          <button type="button" data-action="set-dimension" data-dimension="group" aria-pressed="${state.dimension === 'group' ? 'true' : 'false'}">
            ${icon('people')}组别任务表
          </button>
        </div>
      </div>

      <div class="task-switch-group">
        <span class="task-switch-label">显示方式</span>
        <div class="task-segmented" role="group" aria-label="选择列表、日历或甘特图显示">
          <button type="button" data-action="set-display" data-display="list" aria-pressed="${state.display === 'list' ? 'true' : 'false'}">
            ${icon('list-unordered')}列表显示 (List)
          </button>
          <button type="button" data-action="set-display" data-display="calendar" aria-pressed="${state.display === 'calendar' ? 'true' : 'false'}">
            ${icon('calendar')}日历显示
          </button>
          <button type="button" data-action="set-display" data-display="gantt" aria-pressed="${state.display === 'gantt' ? 'true' : 'false'}">
            ${icon('gantt')}甘特图显示
          </button>
        </div>
      </div>
    </section>

    <div class="task-layout">
      <aside class="task-sidebar">
        ${renderSidebar(data)}
      </aside>

      <section class="task-content">
        <div class="task-bucket-tabs" role="tablist" aria-label="已完成与未完成任务分开收录">
          <button type="button" role="tab" class="task-bucket-tab bucket-incomplete" data-action="set-bucket" data-bucket="incomplete" data-kind="incomplete" aria-selected="${state.bucket === 'incomplete' ? 'true' : 'false'}">
            ${icon('circle')}未完成任务
            <span class="task-pill-count active">${data.bucketCounts.incomplete}</span>
            ${data.bucketCounts.overdue > 0 ? `<span class="task-badge ddl-overdue">逾期 ${data.bucketCounts.overdue}</span>` : ''}
          </button>
          <button type="button" role="tab" class="task-bucket-tab bucket-completed" data-action="set-bucket" data-bucket="completed" data-kind="completed" aria-selected="${state.bucket === 'completed' ? 'true' : 'false'}">
            ${icon('check-circle')}已完成任务
            <span class="task-pill-count done">${data.bucketCounts.completed}</span>
          </button>
          <button type="button" role="tab" class="task-bucket-tab bucket-pending" data-action="set-bucket" data-bucket="pending" data-kind="pending" aria-selected="${state.bucket === 'pending' ? 'true' : 'false'}">
            ${icon('clock')}待组长审核
            <span class="task-pill-count ${data.bucketCounts.pendingReview > 0 ? 'warn' : ''}">${data.bucketCounts.pending}</span>
          </button>
        </div>

        <div class="task-toolbar">
          <form class="task-search-form" id="task-search-form">
            <input type="search" class="task-input" name="q" value="${esc(state.q)}" placeholder="搜索事项内容、执行人、组别或 #编号…" aria-label="搜索任务">
            <button type="submit" class="task-btn">${icon('search')}搜索</button>
            ${state.q ? '<button type="button" class="task-btn" data-action="clear-search">清空</button>' : ''}
          </form>

          <div class="task-filters-right">
            ${showTeamSelectInToolbar ? `
              <select class="task-select" id="task-filter-team" aria-label="按组别筛选">
                <option value="all" ${(!state.teamId || state.teamId === 'all') ? 'selected' : ''}>全部可见组别</option>
                ${data.teams.map(t => `<option value="${esc(t.id)}" ${state.teamId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
              </select>
            ` : ''}
            <select class="task-select" id="task-filter-priority" aria-label="按优先级筛选">
              <option value="" ${!state.priority ? 'selected' : ''}>全部优先级</option>
              ${data.priorities.map(p => `<option value="${esc(p.id)}" ${state.priority === p.id ? 'selected' : ''}>优先级：${esc(p.label)}</option>`).join('')}
            </select>
            ${state.display !== 'calendar' ? `
              <select class="task-select" id="task-filter-sort" aria-label="任务排序方式">
                <option value="due" ${state.sort === 'due' ? 'selected' : ''}>按截止时间 DDL 排序</option>
                <option value="priority" ${state.sort === 'priority' ? 'selected' : ''}>按优先级从高到低</option>
                <option value="newest" ${state.sort === 'newest' ? 'selected' : ''}>按最新创建</option>
                <option value="updated" ${state.sort === 'updated' ? 'selected' : ''}>按最近更新</option>
              </select>
            ` : ''}
          </div>
        </div>

        ${renderScopeBanner(data)}
        ${state.display === 'calendar'
          ? renderCalendarView(data)
          : state.display === 'gantt'
            ? renderGanttView(data)
            : renderListView(data)}
      </section>
    </div>
  `;

  if (state.display === 'gantt' && data.tasks.length) {
    const scrollEl = app.querySelector('.task-gantt-scroll');
    const metaEl = app.querySelector('.task-gantt-meta-head');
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
}

function closeModal() {
  activeModal = null;
  if (dialog?.open) dialog.close();
}

function getCandidateUsersForTeam(data, teamId, crossTeamOverride = false) {
  if (crossTeamOverride && data.user.isAdmin && data.allUsers.length) {
    return data.allUsers.map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      sub: u.departments || '',
    }));
  }
  const team = data.teams.find(t => t.id === teamId);
  if (!team) return [];
  return team.members.map(m => ({
    userId: m.userId,
    username: m.username,
    name: m.name,
    sub: m.isLeader ? '组长' : '',
  }));
}

function openTaskFormModal({ formKind, initialMode = 'propose', task = null, presetDate = '' }) {
  const data = state.payload;
  if (!data) return;

  // formKind: 'create' | 'edit' | 'review' | 'resubmit'
  let mode = initialMode;
  if (formKind === 'create') {
    if (mode === 'assign' && !data.user.canAssign) mode = 'propose';
    if (mode === 'propose' && !data.user.canPropose && data.user.canAssign) mode = 'assign';
  }

  const getAllowedTeams = curMode => {
    if (data.user.isAdmin) return data.teams;
    if (formKind === 'create' && curMode === 'assign') {
      return data.teams.filter(t => t.isLeader);
    }
    if (formKind === 'edit' || formKind === 'review') {
      return data.teams.filter(t => t.id === task.teamId);
    }
    return data.teams.filter(t => t.isMember);
  };

  let allowedTeams = getAllowedTeams(mode);
  if (!allowedTeams.length) {
    toast(mode === 'assign' ? '你不是任何组的组长，请使用「提任务」提交给本组组长审。' : '你的账号暂未归属任何组别，请联系管理员分配。');
    return;
  }

  const defaultTeamId = task
    ? task.teamId
    : (state.teamId && state.teamId !== 'all' && allowedTeams.some(t => t.id === state.teamId)
      ? state.teamId
      : allowedTeams[0].id);

  const formState = {
    formKind,
    mode,
    teamId: defaultTeamId,
    targetLeaderId: task?.targetLeaderId ? String(task.targetLeaderId) : '',
    selectedUserIds: new Set(
      task
        ? task.assignees.map(a => a.userId)
        : (mode === 'propose' ? [data.user.id] : [])
    ),
    memberQuery: '',
    crossTeamAll: Boolean(
      task && data.user.isAdmin && task.assignees.some(a => {
        const tm = data.teams.find(t => t.id === defaultTeamId);
        return tm && !tm.members.some(m => m.userId === a.userId);
      })
    ),
    title: task ? task.title : '',
    description: task ? task.description : '',
    priority: task ? task.priority : 'medium',
    startDate: task ? (task.startDate || task.dueDate) : (presetDate && presetDate < data.today ? presetDate : data.today),
    dueDate: task ? task.dueDate : (presetDate || data.today),
    dueTime: task ? task.dueTime : '23:59',
    reviewNote: '',
    error: '',
    submitting: false,
  };

  // 确保新建默认执行人在可选列表内
  const ensureValidDefaultSelection = () => {
    const candidates = getCandidateUsersForTeam(data, formState.teamId, formState.crossTeamAll);
    const validSet = new Set(candidates.map(c => c.userId));
    for (const id of [...formState.selectedUserIds]) {
      if (!validSet.has(id)) formState.selectedUserIds.delete(id);
    }
  };
  if (!task) ensureValidDefaultSelection();

  activeModal = { type: 'form', formState, task };

  const renderFormModal = () => {
    allowedTeams = getAllowedTeams(formState.mode);
    if (!allowedTeams.some(t => t.id === formState.teamId) && allowedTeams.length) {
      formState.teamId = allowedTeams[0].id;
      if (!task) ensureValidDefaultSelection();
    }
    const currentTeam = data.teams.find(t => t.id === formState.teamId);
    const candidates = getCandidateUsersForTeam(data, formState.teamId, formState.crossTeamAll);
    const q = formState.memberQuery.trim().toLowerCase();
    const filteredCandidates = q
      ? candidates.filter(c => `${c.name} ${c.username} ${c.sub}`.toLowerCase().includes(q))
      : candidates;

    const selectedCount = formState.selectedUserIds.size;
    const modalTitle = formKind === 'edit'
      ? `更改任务 #${task.number}`
      : formKind === 'review'
        ? `审核任务 #${task.number}`
        : formKind === 'resubmit'
          ? `修改并重新提审 #${task.number}`
          : (formState.mode === 'assign' ? '下任务' : '提任务');

    const canSwitchCreateMode = formKind === 'create' && data.user.canPropose && data.user.canAssign;
    const isCrossGroupOverride = data.user.isAdmin && currentTeam && (
      formState.mode === 'assign' ? !currentTeam.isLeader : !currentTeam.isMember
    );

    const leaderInfoHtml = currentTeam
      ? (currentTeam.leaders.length
        ? `本组组长：${currentTeam.leaders.map(l => esc(l.name)).join('、')}`
        : '本组暂未设置组长（管理员可代审）')
      : '';

    dialog.innerHTML = `
      <form id="task-modal-form" method="dialog" novalidate>
        <header class="task-modal-head">
          <h2 id="task-dialog-title">${icon('tasklist')}${esc(modalTitle)}</h2>
          <button type="button" class="task-btn icon-only" data-modal-action="close" aria-label="关闭弹窗">${icon('x')}</button>
        </header>
        <div class="task-modal-body">
          ${formState.error ? `<div class="task-form-error" role="alert">${esc(formState.error)}</div>` : ''}

          ${canSwitchCreateMode ? `
            <div class="task-field">
              <span class="task-field-label">安排方式</span>
              <div class="task-segmented">
                <button type="button" data-modal-action="switch-mode" data-mode="propose" aria-pressed="${formState.mode === 'propose' ? 'true' : 'false'}">
                  ${icon('paper-airplane')}提任务
                </button>
                <button type="button" data-modal-action="switch-mode" data-mode="assign" aria-pressed="${formState.mode === 'assign' ? 'true' : 'false'}">
                  ${icon('plus')}下任务
                </button>
              </div>
            </div>
          ` : ''}

          <div class="task-row-2col">
            <label class="task-field">
              <span class="task-field-label">
                <span>所属组别</span>
                ${isCrossGroupOverride ? '<span class="task-badge admin">管理员越权</span>' : ''}
              </span>
              <select class="task-select" name="teamId" ${(formKind === 'review' || formKind === 'resubmit' || (formKind === 'edit' && !data.user.isAdmin)) ? 'disabled' : ''}>
                ${allowedTeams.map(t => `<option value="${esc(t.id)}" ${t.id === formState.teamId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
              </select>
              <span class="task-field-hint">${leaderInfoHtml}</span>
            </label>

            ${(formKind === 'create' && formState.mode === 'propose' && currentTeam && currentTeam.leaders.length > 1) ? `
              <label class="task-field">
                <span class="task-field-label">指定审核组长（可选）</span>
                <select class="task-select" name="targetLeaderId">
                  <option value="">本组任一组长均可审核</option>
                  ${currentTeam.leaders.map(l => `<option value="${l.userId}" ${String(l.userId) === formState.targetLeaderId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
                </select>
              </label>
            ` : `
              <label class="task-field">
                <span class="task-field-label">优先级</span>
                <select class="task-select" name="priority">
                  ${data.priorities.map(p => `<option value="${esc(p.id)}" ${formState.priority === p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
                </select>
              </label>
            `}
          </div>

          ${(formKind === 'create' && formState.mode === 'propose' && currentTeam && currentTeam.leaders.length > 1) ? `
            <label class="task-field">
              <span class="task-field-label">优先级</span>
              <select class="task-select" name="priority">
                ${data.priorities.map(p => `<option value="${esc(p.id)}" ${formState.priority === p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
              </select>
            </label>
          ` : ''}

          <div class="task-field">
            <div class="task-field-label">
              <span>执行人员（单人或多人）</span>
              <span class="task-badge ${selectedCount > 0 ? 'leader' : ''}" id="task-selected-count-badge">
                ${selectedCount === 0 ? '未选择人员' : selectedCount === 1 ? '已选 1 人（单人任务）' : `已选 ${selectedCount} 人（多人任务）`}
              </span>
            </div>
            <div class="task-member-picker">
              <div class="task-member-picker-bar">
                <input type="search" class="task-input" id="task-member-search" value="${esc(formState.memberQuery)}" placeholder="搜索成员姓名或账号…">
                <div class="task-member-picker-tools">
                  ${candidates.some(c => c.userId === data.user.id) ? `<button type="button" class="task-btn compact" data-modal-action="pick-self">选我自己</button>` : ''}
                  <button type="button" class="task-btn compact" data-modal-action="pick-all">${formState.crossTeamAll ? '全选候选(限60)' : '全选当前组'}</button>
                  <button type="button" class="task-btn compact" data-modal-action="pick-none">清空</button>
                  ${data.user.isAdmin ? `
                    <label class="task-btn compact">
                      <input type="checkbox" id="task-cross-team-toggle" ${formState.crossTeamAll ? 'checked' : ''}>
                      越权选全站成员
                    </label>
                  ` : ''}
                </div>
              </div>
              <div class="task-member-grid" id="task-member-grid">
                ${filteredCandidates.length ? filteredCandidates.map(c => {
                  const checked = formState.selectedUserIds.has(c.userId);
                  return `
                    <label class="task-member-option ${checked ? 'is-checked' : ''}">
                      <input type="checkbox" data-assignee-id="${c.userId}" ${checked ? 'checked' : ''}>
                      <span class="task-member-option-text" title="${esc(`${c.name} (@${c.username}) ${c.sub}`)}">
                        ${esc(c.name)}${c.sub ? ` · ${esc(c.sub)}` : ''}
                      </span>
                    </label>
                  `;
                }).join('') : '<div class="task-field-hint">没有匹配的成员</div>'}
              </div>
            </div>
          </div>

          <label class="task-field">
            <span class="task-field-label">
              <span>任务标题</span>
            </span>
            <input type="text" class="task-input" name="title" maxlength="160" required value="${esc(formState.title)}" placeholder="例如：完成步兵云台 Pitch 轴电机联调与限位标定">
          </label>

          <label class="task-field">
            <span class="task-field-label">
              <span>任务说明</span>
            </span>
            <textarea class="task-textarea" name="description" maxlength="6000" placeholder="补充验收标准、协作分工或相关资料链接…">${esc(formState.description)}</textarea>
          </label>

          <div class="task-row-3col">
            <label class="task-field">
              <span class="task-field-label">开始日期</span>
              <input type="date" class="task-input" name="startDate" required value="${esc(formState.startDate)}">
            </label>
            <label class="task-field">
              <span class="task-field-label">截止日期（DDL）</span>
              <input type="date" class="task-input" name="dueDate" required value="${esc(formState.dueDate)}">
            </label>
            <label class="task-field">
              <span class="task-field-label">截止时刻</span>
              <input type="time" class="task-input" name="dueTime" required value="${esc(formState.dueTime)}">
            </label>
          </div>

          ${formKind === 'review' ? `
            <label class="task-field">
              <span class="task-field-label">审核意见 / 批注（驳回时建议填写原因）</span>
              <input type="text" class="task-input" name="reviewNote" maxlength="1000" value="${esc(formState.reviewNote)}" placeholder="可选：填写审批说明或修改原因…">
            </label>
          ` : ''}
        </div>
        <footer class="task-modal-foot">
          ${(formKind === 'edit' && task?.canDelete) ? `<button type="button" class="task-btn danger" data-modal-action="delete-task" ${formState.submitting ? 'disabled' : ''}>删除任务</button>` : '<span></span>'}
          <div class="task-modal-foot-right">
            <button type="button" class="task-btn" data-modal-action="close" ${formState.submitting ? 'disabled' : ''}>取消</button>
            ${formKind === 'review' ? `
              <button type="button" class="task-btn danger" data-modal-action="submit-reject" ${formState.submitting ? 'disabled' : ''}>驳回申请</button>
              <button type="submit" class="task-btn primary" ${formState.submitting ? 'disabled' : ''}>通过并下达任务</button>
            ` : `
              <button type="submit" class="task-btn primary" ${formState.submitting ? 'disabled' : ''}>
                ${formKind === 'edit'
                  ? '保存更改'
                  : formKind === 'resubmit'
                    ? '重新提交组长审核'
                    : (formState.mode === 'assign' ? '立即下达任务' : '提交组长审核')}
              </button>
            `}
          </div>
        </footer>
      </form>
    `;
  };

  activeModal.rerender = renderFormModal;
  renderFormModal();
  markDialogOpened(dialog);
}

function syncFormDomToState(formState) {
  const form = dialog.querySelector('#task-modal-form');
  if (!form) return;
  if (form.elements.teamId && !form.elements.teamId.disabled) {
    formState.teamId = form.elements.teamId.value;
  }
  if (form.elements.targetLeaderId) {
    formState.targetLeaderId = form.elements.targetLeaderId.value;
  }
  if (form.elements.priority) {
    formState.priority = form.elements.priority.value;
  }
  if (form.elements.title) {
    formState.title = form.elements.title.value;
  }
  if (form.elements.description) {
    formState.description = form.elements.description.value;
  }
  if (form.elements.startDate) {
    formState.startDate = form.elements.startDate.value;
  }
  if (form.elements.dueDate) {
    formState.dueDate = form.elements.dueDate.value;
  }
  if (form.elements.dueTime) {
    formState.dueTime = form.elements.dueTime.value;
  }
  if (form.elements.reviewNote) {
    formState.reviewNote = form.elements.reviewNote.value;
  }
}

async function openDetailModal(number) {
  dialog.innerHTML = `
    <header class="task-modal-head">
      <h2 id="task-dialog-title">任务 #${number}</h2>
      <button type="button" class="task-btn icon-only" data-modal-action="close" aria-label="关闭弹窗">${icon('x')}</button>
    </header>
    <div class="task-modal-body"><p class="task-loading">正在读取任务详情…</p></div>
  `;
  markDialogOpened(dialog);

  try {
    const { task } = await api(`/${number}`);
    activeModal = { type: 'detail', task };
    const data = state.payload;

    const assigneeList = task.assignees.map(a => {
      const doneText = a.completed ? ` · ✓ 已完成（${formatDateTime(a.completedAt)}）` : ' · 待完成';
      return `<span class="task-person-chip ${a.completed ? 'is-done' : ''}">${esc(a.name)}${esc(doneText)}</span>`;
    }).join('');

    const eventsHtml = (task.events || []).map(ev => `
      <li>
        <span><strong>${esc(ev.actorName)}</strong> ${esc(EVENT_LABELS[ev.event] || ev.event)}${ev.detail ? `（${esc(ev.detail)}）` : ''}</span>
        <span class="task-field-hint">${esc(formatDateTime(ev.createdAt))}</span>
      </li>
    `).join('');

    dialog.innerHTML = `
      <header class="task-modal-head">
        <h2 id="task-dialog-title">
          <span class="task-number">#${task.number}</span>
          <span>${esc(task.title)}</span>
        </h2>
        <button type="button" class="task-btn icon-only" data-modal-action="close" aria-label="关闭">${icon('x')}</button>
      </header>
      <div class="task-modal-body">
        <div class="task-row-top">
          <span class="task-badge status-${esc(task.status)}">${esc(task.statusLabel)}</span>
          <span class="task-badge priority-${esc(task.priority)}">优先级：${esc(task.priorityLabel)}</span>
          <span class="task-badge team">${esc(task.teamName)}</span>
          <span class="task-badge">${task.isMultiAssignee ? `多人协作 (${task.completedAssigneeCount}/${task.totalAssigneeCount})` : '单人任务'}</span>
          ${task.externalSource === 'feishu_project' ? '<span class="task-badge leader">飞书立项同步</span>' : ''}
          ${task.externalSource === 'exam_grading' ? '<span class="task-badge leader">在线考试阅卷</span>' : ''}
          ${task.externalSource === 'homework_grading' ? '<span class="task-badge leader">作业批改任务</span>' : ''}
          ${data ? renderDdlBadge(task, data.today) : ''}
          ${task.adminOverride ? '<span class="task-badge admin">管理员越权</span>' : ''}
        </div>

        <div class="task-detail-box">
          <div><strong>任务周期 / DDL：</strong>${esc(formatScheduleText(task))}</div>
          <div><strong>${task.externalSource === 'feishu_project' ? '同步操作人' : (task.sourceKind === 'proposed' ? '提报人' : '下达人')}：</strong>${esc(task.creatorName)}（创建于 ${esc(formatDateTime(task.createdAt))}）</div>
          ${task.externalUrl && task.externalUrl.startsWith('https://') ? `<div><strong>飞书源链接：</strong><a href="${esc(task.externalUrl)}" target="_blank" rel="noopener noreferrer">打开飞书立项原页面</a></div>` : ''}
          ${task.externalSource === 'exam_grading' && (task.isAssignee || task.canEdit) && task.externalUrl && task.externalUrl.startsWith('/exams/') ? `<div><strong>在线阅卷入口：</strong><a href="${esc(task.externalUrl)}">立即前往在线阅卷工作台 →</a></div>` : ''}
          ${task.externalSource === 'homework_grading' && (task.isAssignee || task.canEdit) && task.externalUrl && task.externalUrl.startsWith('/homework/') ? `<div><strong>作业批改入口：</strong><a href="${esc(task.externalUrl)}">立即前往作业批改工作台 →</a></div>` : ''}
          ${task.reviewedByName ? `<div><strong>审核人：</strong>${esc(task.reviewedByName)}（${esc(formatDateTime(task.reviewedAt))}）${task.reviewNote ? ` · 备注：${esc(task.reviewNote)}` : ''}</div>` : ''}
          ${task.completedAt ? `<div><strong>完成归档：</strong>${esc(task.completedByName || '系统')} 于 ${esc(formatDateTime(task.completedAt))}</div>` : ''}
        </div>

        <div class="task-field">
          <span class="task-field-label">执行人员明细</span>
          <div class="task-chip-wrap">${assigneeList}</div>
        </div>

        <div class="task-field">
          <span class="task-field-label">任务说明</span>
          <div class="task-detail-box task-detail-desc">${renderRichText(task.description)}</div>
        </div>

        ${eventsHtml ? `
          <div class="task-field">
            <span class="task-field-label">流转记录</span>
            <ul class="task-timeline">${eventsHtml}</ul>
          </div>
        ` : ''}
      </div>
      <footer class="task-modal-foot">
        ${task.canDelete ? `<button type="button" class="task-btn danger" data-modal-action="detail-delete">删除</button>` : '<span></span>'}
        <div class="task-modal-foot-right">
          ${task.canReview ? `<button type="button" class="task-btn primary" data-modal-action="detail-to-review">审核此任务</button>` : ''}
          ${task.canResubmit ? `<button type="button" class="task-btn propose" data-modal-action="detail-to-resubmit">修改并重新提审</button>` : ''}
          ${task.canEdit ? `<button type="button" class="task-btn" data-modal-action="detail-to-edit">${icon('pencil')}更改人员/内容/优先级/DDL</button>` : ''}
          <button type="button" class="task-btn" data-modal-action="close">关闭</button>
        </div>
      </footer>
    `;
  } catch (error) {
    closeModal();
    toast(error.message);
  }
}

function openRosterModal() {
  const data = state.payload;
  if (!data || !data.user.canManageRoster) return;

  const editableTeams = data.user.isAdmin ? data.teams : data.teams.filter(t => t.canManageMembers);
  activeModal = { type: 'roster', selectedTeamId: editableTeams[0]?.id || data.teams[0]?.id || '' };

  const renderRoster = () => {
    const curData = state.payload;
    const isAdmin = curData.user.isAdmin;
    const teams = isAdmin ? curData.teams : curData.teams.filter(t => t.canManageMembers);
    if (!teams.some(t => t.id === activeModal.selectedTeamId)) {
      activeModal.selectedTeamId = teams[0]?.id || '';
    }
    const curTeam = teams.find(t => t.id === activeModal.selectedTeamId) || null;
    const leaderIds = new Set((curTeam?.leaders || []).map(l => l.userId));
    const memberIds = new Set((curTeam?.members || []).map(m => m.userId));
    const isOver = Boolean(curTeam?.leaderOverridden);

    dialog.innerHTML = `
      <header class="task-modal-head">
        <h2 id="task-dialog-title">${icon('gear')}负责人设置</h2>
        <div class="task-modal-foot-right">
          <a class="task-btn compact" href="/admin/#duties">职务管理</a>
          <button type="button" class="task-btn icon-only" data-modal-action="close" aria-label="关闭弹窗">${icon('x')}</button>
        </div>
      </header>
      <div class="task-modal-body">
        ${teams.length > 1 ? `
          <label class="task-field">
            <span class="task-field-label">组别</span>
            <select class="task-select" id="roster-team-select">
              ${teams.map(t => `<option value="${esc(t.id)}" ${t.id === activeModal.selectedTeamId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </label>
        ` : ''}

        ${curTeam ? `
          <div class="task-roster-section">
            <div class="task-field-label">
              <span>${esc(curTeam.name)} · 任务负责人</span>
              <span class="task-badge">${isOver ? '单独指定' : '管理后台'}</span>
            </div>
            <div class="task-chip-wrap">
              ${curTeam.leaders.length
                ? curTeam.leaders.map(l => `
                  <span class="task-removable-chip">
                    <span>${esc(l.name)}</span>
                    ${(isAdmin && isOver) ? `<button type="button" data-roster-op="remove_leader_override" data-user-id="${l.userId}" title="移除">×</button>` : ''}
                  </span>
                `).join('')
                : '<span class="task-field-hint">未指定</span>'}
            </div>
            ${isAdmin ? `
              <div class="task-search-form">
                <select class="task-select" id="roster-add-leader-select">
                  <option value="">选择成员…</option>
                  ${curData.allUsers.filter(u => !isOver || !leaderIds.has(u.id)).map(u => `<option value="${u.id}">${esc(u.name)} (@${esc(u.username)})${u.departments ? ` · ${esc(u.departments)}` : ''}</option>`).join('')}
                </select>
                <button type="button" class="task-btn primary compact" data-roster-op="${isOver ? 'add_leader_override' : 'set_leader_override'}">${isOver ? '添加' : '单独指定'}</button>
                ${isOver ? '<button type="button" class="task-btn compact" data-roster-op="reset_leader_override">恢复默认</button>' : ''}
              </div>
            ` : ''}
          </div>

          <div class="task-roster-section">
            <div class="task-field-label">
              <span>${esc(curTeam.name)} · 组员（${curTeam.members.length}）</span>
            </div>
            <div class="task-chip-wrap">
              ${curTeam.members.length
                ? curTeam.members.map(m => `
                  <span class="task-removable-chip">
                    <span>${esc(m.name)}${m.isLeader ? '（组长）' : ''}</span>
                    ${!m.isLeader ? `<button type="button" data-roster-op="remove_member" data-user-id="${m.userId}" title="移出本组">×</button>` : ''}
                  </span>
                `).join('')
                : '<span class="task-field-hint">暂无组员</span>'}
            </div>
            <div class="task-search-form">
              <select class="task-select" id="roster-add-member-select">
                <option value="">选择成员…</option>
                ${curData.allUsers.filter(u => !memberIds.has(u.id)).map(u => `<option value="${u.id}">${esc(u.name)} (@${esc(u.username)})${u.departments ? ` · ${esc(u.departments)}` : ''}</option>`).join('')}
              </select>
              <button type="button" class="task-btn compact" data-roster-op="add_member">指定组员</button>
            </div>
          </div>
        ` : ''}
      </div>
      <footer class="task-modal-foot">
        <span></span>
        <div class="task-modal-foot-right">
          <button type="button" class="task-btn" data-modal-action="close">关闭</button>
        </div>
      </footer>
    `;
  };

  activeModal.rerender = renderRoster;
  renderRoster();
  markDialogOpened(dialog);
}

function openFeishuSyncModal() {
  const data = state.payload;
  if (!data || !data.user.canAssign) return;

  const syncInfo = data.feishuProjectSync || {};
  const allowedTeams = data.user.isAdmin ? data.teams : data.teams.filter(t => t.isLeader);
  const syncState = {
    sourceUrl: syncInfo.sourceUrl || '',
    tableId: syncInfo.tableId || '',
    defaultTeamId: syncInfo.defaultTeamId || (allowedTeams.length === 1 ? allowedTeams[0].id : ''),
    tsvText: '',
    error: '',
    resultMsg: '',
    submitting: false,
  };

  activeModal = { type: 'feishu-sync', syncState };

  const renderSyncModal = () => {
    const curSync = state.payload?.feishuProjectSync || syncInfo;
    dialog.innerHTML = `
      <form id="feishu-sync-form" method="dialog" novalidate>
        <header class="task-modal-head">
          <h2 id="task-dialog-title">${icon('sync')}同步飞书立项到任务中心</h2>
          <button type="button" class="task-btn icon-only" data-modal-action="close" aria-label="关闭弹窗">${icon('x')}</button>
        </header>
        <div class="task-modal-body">
          ${syncState.error ? `<div class="task-form-error" role="alert">${esc(syncState.error)}</div>` : ''}
          ${syncState.resultMsg ? `<div class="task-form-success" role="status">${esc(syncState.resultMsg)}</div>` : ''}

          <div class="task-detail-box">
            <div>
              <strong>同步状态：</strong>
              ${curSync.syncedCount ? `当前已纳管 <strong>${curSync.syncedCount}</strong> 项飞书立项任务` : '尚未同步过飞书立项记录'}
            </div>
            ${curSync.lastSyncedAt ? `<div><strong>最近同步：</strong>${esc(formatDateTime(curSync.lastSyncedAt))}（${esc(curSync.lastSyncSummary)}）</div>` : ''}
            <div class="task-field-hint">支持按唯一立项标识幂等同步（新增立项自动创建、已有立项自动更新标题/人员/起止日期，不会重复创建）。</div>
          </div>

          <label class="task-field">
            <span class="task-field-label">
              <span>方式一：飞书立项链接（多维表格 / 知识库 / 文档 / 电子表格）</span>
              <span class="task-field-hint">${data.user.isAdmin ? '支持 /base/、/wiki/、/docx/、/sheets/' : '全局立项源由管理员统一配置'}</span>
            </span>
            <input type="url" class="task-input" name="sourceUrl" value="${esc(syncState.sourceUrl)}" ${data.user.isAdmin ? '' : 'readonly'} placeholder="${data.user.isAdmin ? 'https://xxx.feishu.cn/wiki/... 或 https://xxx.feishu.cn/base/...' : '管理员尚未配置全局飞书立项链接，可使用下方方式二粘贴表格同步'}">
          </label>

          <div class="task-row-2col">
            <label class="task-field">
              <span class="task-field-label">
                <span>默认归属组别</span>
                <span class="task-field-hint">无组别列时兜底</span>
              </span>
              <select class="task-select" name="defaultTeamId">
                ${data.user.isAdmin ? `<option value="" ${!syncState.defaultTeamId ? 'selected' : ''}>按立项组别列或负责人所在组自动识别</option>` : ''}
                ${allowedTeams.map(t => `<option value="${esc(t.id)}" ${t.id === syncState.defaultTeamId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
              </select>
            </label>

            <label class="task-field">
              <span class="task-field-label">
                <span>指定多维表格数据表 ID（可选）</span>
                <span class="task-field-hint">${data.user.isAdmin ? '留空自动识别立项表' : '跟随管理员配置'}</span>
              </span>
              <input type="text" class="task-input" name="tableId" value="${esc(syncState.tableId)}" ${data.user.isAdmin ? '' : 'readonly'} placeholder="例如 tblXXXXXXXXXXXX">
            </label>
          </div>

          <label class="task-field">
            <span class="task-field-label">
              <span>方式二（免应用文档权限）：直接粘贴飞书立项表格内容</span>
              <span class="task-field-hint">支持飞书框选复制（含表头）</span>
            </span>
            <textarea class="task-textarea" name="tsvText" placeholder="可选：若飞书文档暂未给 gitpolar 应用开通阅读权限，可直接在飞书立项表中连同表头框选复制（Ctrl+C）并粘贴到此处（例如：项目名称\t组别\t负责人\t立项日期\t截止日期\t优先级）…">${esc(syncState.tsvText)}</textarea>
          </label>
        </div>
        <footer class="task-modal-foot">
          ${data.user.isAdmin ? `<button type="button" class="task-btn" data-modal-action="save-feishu-config" ${syncState.submitting ? 'disabled' : ''}>仅保存链接配置</button>` : '<span></span>'}
          <div class="task-modal-foot-right">
            <button type="button" class="task-btn" data-modal-action="close" ${syncState.submitting ? 'disabled' : ''}>关闭</button>
            <button type="submit" class="task-btn primary" ${syncState.submitting ? 'disabled' : ''}>
              ${icon('sync')}${syncState.submitting ? '正在同步…' : '立即同步飞书立项'}
            </button>
          </div>
        </footer>
      </form>
    `;
  };

  activeModal.rerender = renderSyncModal;
  renderSyncModal();
  markDialogOpened(dialog);
}

// 页面主事件委托
app?.addEventListener('click', async event => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const data = state.payload;

  if (action === 'reload') {
    refreshTasks();
    return;
  }
  if (!data) return;

  if (action === 'set-dimension') {
    const nextDim = btn.dataset.dimension;
    if (nextDim && nextDim !== state.dimension) {
      state.dimension = nextDim;
      if (nextDim === 'personal') {
        state.teamId = '';
        if (!state.userId) state.userId = 'me';
      } else {
        state.teamId = data.teams.length === 1 ? data.teams[0].id : 'all';
      }
      refreshTasks();
    }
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

  if (action === 'set-bucket') {
    const nextBkt = btn.dataset.bucket;
    if (nextBkt && nextBkt !== state.bucket) {
      state.bucket = nextBkt;
      refreshTasks();
    }
    return;
  }

  if (action === 'select-team') {
    state.dimension = 'group';
    state.teamId = btn.dataset.teamId || 'all';
    refreshTasks();
    return;
  }

  if (action === 'select-user') {
    state.dimension = 'personal';
    const rawUid = btn.dataset.userId || 'me';
    state.userId = rawUid === 'me' || rawUid === 'all' ? rawUid : Number(rawUid);
    refreshTasks();
    return;
  }

  if (action === 'quick-my-incomplete') {
    state.dimension = 'personal';
    state.userId = 'me';
    state.teamId = '';
    state.priority = '';
    state.q = '';
    state.bucket = 'incomplete';
    refreshTasks();
    return;
  }

  if (action === 'quick-my-completed') {
    state.dimension = 'personal';
    state.userId = 'me';
    state.teamId = '';
    state.priority = '';
    state.q = '';
    state.bucket = 'completed';
    refreshTasks();
    return;
  }

  if (action === 'quick-pending') {
    state.priority = '';
    state.q = '';
    state.bucket = 'pending';
    if (data.user.canAssign) {
      state.dimension = 'group';
      state.teamId = data.teams.length === 1 ? data.teams[0].id : 'all';
    } else {
      state.dimension = 'personal';
      state.userId = 'me';
      state.teamId = '';
    }
    refreshTasks();
    return;
  }

  if (action === 'clear-search') {
    state.q = '';
    refreshTasks();
    return;
  }

  if (action === 'open-propose') {
    openTaskFormModal({ formKind: 'create', initialMode: 'propose', presetDate: btn.dataset.date || '' });
    return;
  }

  if (action === 'open-assign') {
    openTaskFormModal({ formKind: 'create', initialMode: 'assign', presetDate: btn.dataset.date || '' });
    return;
  }

  if (action === 'open-roster') {
    openRosterModal();
    return;
  }

  if (action === 'open-feishu-sync') {
    openFeishuSyncModal();
    return;
  }

  if (action === 'set-gantt-span') {
    const nextSpan = btn.dataset.span || 'auto';
    if (nextSpan !== state.ganttSpan) {
      state.ganttSpan = nextSpan;
      if (nextSpan === 'auto') {
        state.ganttStart = '';
        state.ganttAutoDays = 0;
      }
      writeHashState();
      renderPage();
    }
    return;
  }

  if (action === 'gantt-shift') {
    const delta = Number(btn.dataset.delta || 0);
    const anchor = btn.dataset.anchor || state.ganttStart || data.today;
    const spanDays = Number(btn.dataset.spanDays || 0);
    if (delta && isValidYmd(anchor)) {
      if (state.ganttSpan === 'auto' && spanDays >= 7) {
        state.ganttAutoDays = spanDays;
      }
      state.ganttStart = addDaysYmd(anchor, delta);
      writeHashState();
      renderPage();
    }
    return;
  }

  if (action === 'gantt-jump-task') {
    event.stopPropagation();
    const jumpDate = btn.dataset.date || '';
    const spanDays = Number(btn.dataset.spanDays || 0);
    if (isValidYmd(jumpDate)) {
      if (state.ganttSpan === 'auto' && spanDays >= 7) {
        state.ganttAutoDays = spanDays;
      }
      state.ganttStart = jumpDate;
      writeHashState();
      renderPage();
    }
    return;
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
    writeHashState();
    renderPage();
    return;
  }

  if (action === 'quick-create-on-date') {
    event.stopPropagation();
    const dt = btn.dataset.date || data.today;
    state.selectedDate = dt;
    openTaskFormModal({
      formKind: 'create',
      initialMode: data.user.canAssign ? 'assign' : 'propose',
      presetDate: dt,
    });
    return;
  }

  if (action === 'select-cal-date') {
    if (event.target.closest('button')) return;
    const dt = btn.dataset.date;
    if (dt) {
      state.selectedDate = dt;
      if (!dt.startsWith(state.calendarMonth)) {
        state.calendarMonth = dt.slice(0, 7);
      }
      writeHashState();
      renderPage();
    }
    return;
  }

  if (action === 'cal-prev-month') {
    state.calendarMonth = shiftMonth(state.calendarMonth || data.currentMonth, -1);
    state.selectedDate = `${state.calendarMonth}-01`;
    writeHashState();
    renderPage();
    return;
  }

  if (action === 'cal-next-month') {
    state.calendarMonth = shiftMonth(state.calendarMonth || data.currentMonth, 1);
    state.selectedDate = `${state.calendarMonth}-01`;
    writeHashState();
    renderPage();
    return;
  }

  if (action === 'cal-today') {
    state.calendarMonth = data.currentMonth;
    state.selectedDate = data.today;
    writeHashState();
    renderPage();
    return;
  }

  const number = Number(btn.dataset.number);
  if (action === 'open-detail' && number) {
    event.stopPropagation();
    openDetailModal(number);
    return;
  }

  const targetTask = number ? data.tasks.find(t => t.number === number) : null;

  if (action === 'open-edit' && targetTask) {
    openTaskFormModal({ formKind: 'edit', task: targetTask });
    return;
  }

  if (action === 'open-review' && targetTask) {
    openTaskFormModal({ formKind: 'review', task: targetTask });
    return;
  }

  if (action === 'open-resubmit' && targetTask) {
    openTaskFormModal({ formKind: 'resubmit', task: targetTask });
    return;
  }

  if (action === 'open-reject' && targetTask) {
    const reason = window.prompt(`驳回任务 #${targetTask.number}「${targetTask.title}」的原因（可选）：`, '');
    if (reason === null) return;
    btn.disabled = true;
    try {
      await api(`/${targetTask.number}`, {
        method: 'POST',
        data: { action: 'review', decision: 'reject', note: reason, expectedUpdatedAt: targetTask.updatedAt },
      });
      toast(`已驳回任务 #${targetTask.number}`);
      await refreshTasks();
    } catch (error) {
      toast(error.message);
      btn.disabled = false;
    }
    return;
  }

  if (action === 'quick-approve' && targetTask) {
    btn.disabled = true;
    try {
      await api(`/${targetTask.number}`, {
        method: 'POST',
        data: { action: 'review', decision: 'approve', expectedUpdatedAt: targetTask.updatedAt },
      });
      toast(`已审核通过并下达任务 #${targetTask.number}`);
      await refreshTasks();
    } catch (error) {
      toast(error.message);
      btn.disabled = false;
    }
    return;
  }

  if (action === 'complete-whole' && number) {
    const done = btn.dataset.done === '1';
    btn.disabled = true;
    try {
      await api(`/${number}`, {
        method: 'POST',
        data: { action: 'complete', done, ...(targetTask ? { expectedUpdatedAt: targetTask.updatedAt } : {}) },
      });
      toast(done ? `任务 #${number} 已归入「已完成任务」` : `任务 #${number} 已移回「未完成任务」`);
      await refreshTasks();
    } catch (error) {
      toast(error.message);
      btn.disabled = false;
    }
    return;
  }

  if (action === 'toggle-my-done' && number) {
    const done = btn.dataset.done === '1';
    btn.disabled = true;
    try {
      const { task: updated } = await api(`/${number}`, {
        method: 'POST',
        data: { action: 'toggle_my_done', done, ...(targetTask ? { expectedUpdatedAt: targetTask.updatedAt } : {}) },
      });
      toast(
        updated.status === 'completed'
          ? `全部人员均已完成，任务 #${number} 已归入「已完成任务」！`
          : (done ? `已标记你在 #${number} 中的个人部分完成 (${updated.completedAssigneeCount}/${updated.totalAssigneeCount})` : `已撤回你在 #${number} 中的完成标记`)
      );
      await refreshTasks();
    } catch (error) {
      toast(error.message);
      btn.disabled = false;
    }
  }
});

app?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const ganttHit = event.target.closest('.task-gantt-bar-hit[data-action="open-detail"]');
  if (ganttHit && event.target === ganttHit) {
    event.preventDefault();
    const num = Number(ganttHit.dataset.number);
    if (num) openDetailModal(num);
    return;
  }
  const ganttJump = event.target.closest('.task-gantt-bar-hit[data-action="gantt-jump-task"]');
  if (ganttJump && event.target === ganttJump) {
    event.preventDefault();
    const jumpDate = ganttJump.dataset.date || '';
    const spanDays = Number(ganttJump.dataset.spanDays || 0);
    if (isValidYmd(jumpDate)) {
      if (state.ganttSpan === 'auto' && spanDays >= 7) state.ganttAutoDays = spanDays;
      state.ganttStart = jumpDate;
      writeHashState();
      renderPage();
    }
    return;
  }
  const calCell = event.target.closest('[data-action="select-cal-date"]');
  if (calCell && event.target === calCell) {
    event.preventDefault();
    const dt = calCell.dataset.date;
    if (dt) {
      state.selectedDate = dt;
      if (!dt.startsWith(state.calendarMonth)) state.calendarMonth = dt.slice(0, 7);
      writeHashState();
      renderPage();
    }
  }
});

app?.addEventListener('submit', event => {
  const form = event.target.closest('#task-search-form');
  if (!form) return;
  event.preventDefault();
  state.q = form.elements.q.value.trim();
  refreshTasks();
});

app?.addEventListener('change', event => {
  const el = event.target;
  if (el.id === 'task-filter-priority') {
    state.priority = el.value;
    refreshTasks();
  } else if (el.id === 'task-filter-sort') {
    state.sort = el.value || 'due';
    refreshTasks();
  } else if (el.id === 'task-filter-team') {
    state.teamId = el.value;
    refreshTasks();
  } else if (el.id === 'task-cal-month-picker' && /^\d{4}-\d{2}$/.test(el.value)) {
    state.calendarMonth = el.value;
    state.selectedDate = `${el.value}-01`;
    writeHashState();
    renderPage();
  }
});

// 弹窗事件委托（仅只读详情弹窗允许真实背景遮罩点击关闭，创建/编辑/名册/飞书同步表单禁止遮罩误关）
dialog?.addEventListener('click', async event => {
  if (activeModal?.type === 'detail' && isDialogBackdropClick(dialog, event)) {
    closeModal();
    return;
  }

  const rosterBtn = event.target.closest('[data-roster-op]');
  if (rosterBtn && activeModal?.type === 'roster') {
    const op = rosterBtn.dataset.rosterOp;
    const teamId = activeModal.selectedTeamId;
    let userId = Number(rosterBtn.dataset.userId || 0);
    if (op === 'add_leader' || op === 'set_leader_override' || op === 'add_leader_override') {
      userId = Number(dialog.querySelector('#roster-add-leader-select')?.value || 0);
    } else if (op === 'add_member') {
      userId = Number(dialog.querySelector('#roster-add-member-select')?.value || 0);
    }
    if (!teamId || (op !== 'reset_leader_override' && !userId)) {
      toast('请先选择要操作的成员。');
      return;
    }
    rosterBtn.disabled = true;
    try {
      await api('/roster', { method: 'POST', data: { action: op, teamId, ...(userId ? { userId } : {}) } });
      await refreshTasks();
      activeModal?.rerender?.();
      toast('已更新。');
    } catch (error) {
      toast(error.message);
      rosterBtn.disabled = false;
    }
    return;
  }

  const btn = event.target.closest('[data-modal-action]');
  if (!btn) return;
  const action = btn.dataset.modalAction;

  if (action === 'close') {
    closeModal();
    return;
  }

  if (activeModal?.type === 'feishu-sync' && action === 'save-feishu-config') {
    const syncForm = dialog.querySelector('#feishu-sync-form');
    const { syncState } = activeModal;
    if (syncForm) {
      syncState.sourceUrl = syncForm.elements.sourceUrl?.value.trim() || '';
      syncState.tableId = syncForm.elements.tableId?.value.trim() || '';
      syncState.defaultTeamId = syncForm.elements.defaultTeamId?.value || '';
      syncState.tsvText = syncForm.elements.tsvText?.value || '';
    }
    syncState.submitting = true;
    syncState.error = '';
    syncState.resultMsg = '';
    activeModal.rerender();
    try {
      await api('/feishu-projects', {
        method: 'POST',
        data: {
          sourceUrl: syncState.sourceUrl,
          tableId: syncState.tableId,
          defaultTeamId: syncState.defaultTeamId,
        },
      });
      await refreshTasks();
      syncState.submitting = false;
      syncState.resultMsg = '飞书立项同步配置已保存。';
      activeModal.rerender();
    } catch (error) {
      syncState.submitting = false;
      syncState.error = error.message;
      activeModal.rerender();
    }
    return;
  }

  if (activeModal?.type === 'detail') {
    const detailTask = activeModal.task;
    if (action === 'detail-to-edit') {
      openTaskFormModal({ formKind: 'edit', task: detailTask });
    } else if (action === 'detail-to-review') {
      openTaskFormModal({ formKind: 'review', task: detailTask });
    } else if (action === 'detail-to-resubmit') {
      openTaskFormModal({ formKind: 'resubmit', task: detailTask });
    } else if (action === 'detail-delete') {
      if (!window.confirm(`确认删除任务 #${detailTask.number}「${detailTask.title}」吗？`)) return;
      btn.disabled = true;
      try {
        await api(`/${detailTask.number}`, { method: 'DELETE' });
        closeModal();
        toast(`已删除任务 #${detailTask.number}`);
        await refreshTasks();
      } catch (error) {
        toast(error.message);
        btn.disabled = false;
      }
    }
    return;
  }

  if (activeModal?.type !== 'form') return;
  const { formState, task } = activeModal;
  syncFormDomToState(formState);

  if (action === 'switch-mode') {
    const nextMode = btn.dataset.mode;
    if (nextMode && nextMode !== formState.mode) {
      formState.mode = nextMode;
      formState.error = '';
      activeModal.rerender();
    }
    return;
  }

  if (action === 'pick-self') {
    formState.selectedUserIds.add(state.payload.user.id);
    activeModal.rerender();
    return;
  }

  if (action === 'pick-all') {
    const list = getCandidateUsersForTeam(state.payload, formState.teamId, formState.crossTeamAll);
    for (const c of list.slice(0, 60)) formState.selectedUserIds.add(c.userId);
    activeModal.rerender();
    return;
  }

  if (action === 'pick-none') {
    formState.selectedUserIds.clear();
    activeModal.rerender();
    return;
  }

  if (action === 'delete-task' && task) {
    if (!window.confirm(`确认删除任务 #${task.number}「${task.title}」吗？`)) return;
    formState.submitting = true;
    activeModal.rerender();
    try {
      await api(`/${task.number}`, { method: 'DELETE' });
      closeModal();
      toast(`已删除任务 #${task.number}`);
      await refreshTasks();
    } catch (error) {
      formState.submitting = false;
      formState.error = error.message;
      activeModal.rerender();
    }
    return;
  }

  if (action === 'submit-reject' && task) {
    formState.submitting = true;
    formState.error = '';
    activeModal.rerender();
    try {
      await api(`/${task.number}`, {
        method: 'POST',
        data: {
          action: 'review',
          decision: 'reject',
          note: formState.reviewNote,
        },
      });
      closeModal();
      toast(`已驳回任务 #${task.number}`);
      await refreshTasks();
    } catch (error) {
      formState.submitting = false;
      formState.error = error.message;
      activeModal.rerender();
    }
  }
});

dialog?.addEventListener('change', event => {
  const el = event.target;
  if (activeModal?.type === 'roster' && el.id === 'roster-team-select') {
    activeModal.selectedTeamId = el.value;
    activeModal.rerender();
    return;
  }

  if (activeModal?.type !== 'form') return;
  const { formState } = activeModal;

  if (el.name === 'teamId') {
    syncFormDomToState(formState);
    if (!formState.crossTeamAll) {
      const allowedSet = new Set(getCandidateUsersForTeam(state.payload, formState.teamId, false).map(c => c.userId));
      for (const uid of [...formState.selectedUserIds]) {
        if (!allowedSet.has(uid)) formState.selectedUserIds.delete(uid);
      }
    }
    activeModal.rerender();
    return;
  }

  if (el.id === 'task-cross-team-toggle') {
    syncFormDomToState(formState);
    formState.crossTeamAll = el.checked;
    if (!el.checked) {
      const allowedSet = new Set(getCandidateUsersForTeam(state.payload, formState.teamId, false).map(c => c.userId));
      for (const uid of [...formState.selectedUserIds]) {
        if (!allowedSet.has(uid)) formState.selectedUserIds.delete(uid);
      }
    }
    activeModal.rerender();
    return;
  }

  if (el.name === 'startDate' || el.name === 'dueDate') {
    syncFormDomToState(formState);
    if (el.name === 'startDate' && formState.startDate && formState.dueDate && formState.startDate > formState.dueDate) {
      formState.dueDate = formState.startDate;
      const dueEl = dialog.querySelector('input[name="dueDate"]');
      if (dueEl) dueEl.value = formState.dueDate;
    } else if (el.name === 'dueDate' && formState.startDate && formState.dueDate && formState.dueDate < formState.startDate) {
      formState.startDate = formState.dueDate;
      const startEl = dialog.querySelector('input[name="startDate"]');
      if (startEl) startEl.value = formState.startDate;
    }
    return;
  }

  if (el.dataset.assigneeId) {
    const uid = Number(el.dataset.assigneeId);
    if (el.checked) formState.selectedUserIds.add(uid);
    else formState.selectedUserIds.delete(uid);
    el.closest('.task-member-option')?.classList.toggle('is-checked', el.checked);
    const badge = dialog.querySelector('#task-selected-count-badge');
    if (badge) {
      const cnt = formState.selectedUserIds.size;
      badge.textContent = cnt === 0 ? '未选择人员' : cnt === 1 ? '已选 1 人（单人任务）' : `已选 ${cnt} 人（多人任务）`;
      badge.classList.toggle('leader', cnt > 0);
    }
  }
});

dialog?.addEventListener('input', event => {
  const el = event.target;
  if (activeModal?.type !== 'form') return;
  if (el.id === 'task-member-search') {
    const { formState } = activeModal;
    formState.memberQuery = el.value;
    const candidates = getCandidateUsersForTeam(state.payload, formState.teamId, formState.crossTeamAll);
    const q = formState.memberQuery.trim().toLowerCase();
    const filtered = q
      ? candidates.filter(c => `${c.name} ${c.username} ${c.sub}`.toLowerCase().includes(q))
      : candidates;
    const grid = dialog.querySelector('#task-member-grid');
    if (grid) {
      grid.innerHTML = filtered.length ? filtered.map(c => {
        const checked = formState.selectedUserIds.has(c.userId);
        return `
          <label class="task-member-option ${checked ? 'is-checked' : ''}">
            <input type="checkbox" data-assignee-id="${c.userId}" ${checked ? 'checked' : ''}>
            <span class="task-member-option-text" title="${esc(`${c.name} (@${c.username}) ${c.sub}`)}">
              ${esc(c.name)}${c.sub ? ` · ${esc(c.sub)}` : ''}
            </span>
          </label>
        `;
      }).join('') : '<div class="task-field-hint">没有匹配的成员</div>';
    }
  }
});

dialog?.addEventListener('submit', async event => {
  const syncForm = event.target.closest('#feishu-sync-form');
  if (syncForm && activeModal?.type === 'feishu-sync') {
    event.preventDefault();
    const { syncState } = activeModal;
    if (syncState.submitting) return;
    syncState.sourceUrl = syncForm.elements.sourceUrl?.value.trim() || '';
    syncState.tableId = syncForm.elements.tableId?.value.trim() || '';
    syncState.defaultTeamId = syncForm.elements.defaultTeamId?.value || '';
    syncState.tsvText = syncForm.elements.tsvText?.value || '';

    syncState.submitting = true;
    syncState.error = '';
    syncState.resultMsg = '';
    activeModal.rerender();
    try {
      const isAdminUser = Boolean(state.payload?.user?.isAdmin);
      const res = await api('/feishu-projects/sync', {
        method: 'POST',
        data: {
          ...(isAdminUser ? { sourceUrl: syncState.sourceUrl, tableId: syncState.tableId } : {}),
          defaultTeamId: syncState.defaultTeamId,
          ...(syncState.tsvText.trim() ? { tsvText: syncState.tsvText } : {}),
        },
      });
      await refreshTasks();
      syncState.submitting = false;
      syncState.tsvText = '';
      syncState.resultMsg = `同步成功：${res.summary}`;
      toast(`飞书立项同步完成（${res.summary}）`);
      activeModal.rerender();
    } catch (error) {
      syncState.submitting = false;
      syncState.error = error.message;
      activeModal?.rerender?.();
    }
    return;
  }

  const form = event.target.closest('#task-modal-form');
  if (!form || activeModal?.type !== 'form') return;
  event.preventDefault();
  const { formState, task } = activeModal;
  if (formState.submitting) return;
  syncFormDomToState(formState);

  if (!formState.title.trim()) {
    formState.error = '请填写任务标题。';
    activeModal.rerender();
    return;
  }
  if (!formState.selectedUserIds.size) {
    formState.error = '请至少选择一位任务执行人员（单人或多人）。';
    activeModal.rerender();
    return;
  }
  if (!formState.dueDate) {
    formState.error = '请选择截止日期（DDL）。';
    activeModal.rerender();
    return;
  }
  if (formState.startDate && formState.startDate > formState.dueDate) {
    formState.error = '开始日期不能晚于截止日期（DDL）。';
    activeModal.rerender();
    return;
  }

  formState.submitting = true;
  formState.error = '';
  activeModal.rerender();

  const payload = {
    teamId: formState.teamId,
    assigneeIds: [...formState.selectedUserIds],
    title: formState.title.trim(),
    description: formState.description.trim(),
    priority: formState.priority,
    startDate: formState.startDate || formState.dueDate,
    dueDate: formState.dueDate,
    dueTime: formState.dueTime || '23:59',
  };

  try {
    if (formState.formKind === 'create') {
      payload.mode = formState.mode;
      if (formState.mode === 'propose' && formState.targetLeaderId) {
        payload.targetLeaderId = Number(formState.targetLeaderId);
      }
      const { task: created } = await api('', { method: 'POST', data: payload });
      closeModal();
      if (formState.mode === 'propose') {
        if (created.status === 'open') {
          state.bucket = 'incomplete';
          toast(`任务 #${created.number} 已自动审核通过并生效`);
        } else {
          state.bucket = 'pending';
          toast(`任务 #${created.number} 已提交本组组长审核`);
        }
      } else {
        state.bucket = 'incomplete';
        toast(`任务 #${created.number} 已下达`);
      }
      await refreshTasks();
    } else if (formState.formKind === 'edit' && task) {
      await api(`/${task.number}`, {
        method: 'PATCH',
        data: {
          action: 'edit',
          expectedUpdatedAt: task.updatedAt,
          ...payload,
        },
      });
      closeModal();
      toast(`已保存任务 #${task.number} 的更改`);
      await refreshTasks();
    } else if (formState.formKind === 'review' && task) {
      await api(`/${task.number}`, {
        method: 'POST',
        data: {
          action: 'review',
          decision: 'approve',
          expectedUpdatedAt: task.updatedAt,
          note: formState.reviewNote,
          ...payload,
        },
      });
      closeModal();
      state.bucket = 'incomplete';
      toast(`已审核通过并下达任务 #${task.number}`);
      await refreshTasks();
    } else if (formState.formKind === 'resubmit' && task) {
      const { task: resubmitted } = await api(`/${task.number}`, {
        method: 'POST',
        data: {
          action: 'resubmit',
          expectedUpdatedAt: task.updatedAt,
          ...payload,
        },
      });
      closeModal();
      if (resubmitted?.status === 'open') {
        state.bucket = 'incomplete';
        toast(`任务 #${task.number} 已自动审核通过并生效`);
      } else {
        toast(`任务 #${task.number} 已重新提交组长审核`);
      }
      await refreshTasks();
    }
  } catch (error) {
    formState.submitting = false;
    formState.error = error.message;
    activeModal?.rerender?.();
  }
});

window.addEventListener('hashchange', () => {
  readHashState();
  refreshTasks();
});

readHashState();
refreshTasks();
