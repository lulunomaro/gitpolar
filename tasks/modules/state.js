import { esc } from '../../ui/core/escape.js';
import { createScope } from '../../ui/core/lifecycle.js';

export const WEEKDAYS = Object.freeze(['周一', '周二', '周三', '周四', '周五', '周六', '周日']);

export const EVENT_LABELS = Object.freeze({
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
});

export const state = {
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

export const pageScope = createScope();

let requestScope = null;
let loadSeq = 0;
let cancelToastTimer = null;
let pendingDeepLinkTaskNumber = null;

export function nextLoadTicket() {
  requestScope?.dispose();
  requestScope = createScope();
  const ctrl = requestScope.abortController();
  const seq = ++loadSeq;
  return {
    seq,
    signal: ctrl.signal,
    isCurrent: () => seq === loadSeq && !ctrl.signal.aborted,
  };
}

export function cancelPendingLoads() {
  requestScope?.dispose();
  requestScope = null;
}

pageScope.add(() => cancelPendingLoads());

export function toast(message, doc = globalThis.document) {
  const toastEl = doc?.querySelector?.('#task-toast');
  if (!toastEl) return;
  toastEl.textContent = String(message ?? '');
  toastEl.hidden = false;
  cancelToastTimer?.();
  cancelToastTimer = pageScope.setTimeout(() => {
    toastEl.hidden = true;
    cancelToastTimer = null;
  }, 3400);
}

export function todayYmd(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

export function isValidYmd(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function daysBetweenDates(fromYmd, toYmd) {
  if (!isValidYmd(fromYmd) || !isValidYmd(toYmd)) return 0;
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86400000);
}

export function addDaysYmd(baseYmd, deltaDays) {
  if (!isValidYmd(baseYmd)) return '';
  const [y, m, d] = baseYmd.split('-').map(Number);
  const delta = Number.isFinite(Number(deltaDays)) ? Math.trunc(Number(deltaDays)) : 0;
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

export function shiftMonth(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  if (!m) return ym;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${mo}`;
}

export function buildCalendarDays(ym) {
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
  for (let i = 0; i < totalCells; i += 1) {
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

export function formatDateTime(iso) {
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

export function formatDueText(task) {
  if (!isValidYmd(task?.dueDate)) {
    return isValidYmd(task?.startDate) ? `${task.startDate}（未设截止日期）` : '未设截止日期';
  }
  return task.dueTime && task.dueTime !== '23:59'
    ? `${task.dueDate} ${task.dueTime}`
    : `${task.dueDate} 23:59`;
}

export function formatScheduleText(task) {
  if (!isValidYmd(task?.dueDate)) {
    return formatDueText(task);
  }
  const due = formatDueText(task);
  if (isValidYmd(task.startDate) && task.startDate !== task.dueDate) {
    if (task.startDate <= task.dueDate) {
      const span = (Number.isFinite(task.durationDays) && task.durationDays > 0)
        ? task.durationDays
        : (daysBetweenDates(task.startDate, task.dueDate) + 1);
      return `${task.startDate} 至 ${due}（${span} 天）`;
    }
    const span = daysBetweenDates(task.dueDate, task.startDate) + 1;
    return `${task.dueDate} 至 ${task.startDate}（${span} 天）`;
  }
  return due;
}

export function renderDdlBadge(task, today) {
  if (task.status === 'completed') {
    return '<span class="task-badge status-completed">已完成</span>';
  }
  if (task.status !== 'open' || !isValidYmd(task.dueDate) || !isValidYmd(today)) return '';
  if (task.isOverdue) {
    const lateDays = Math.max(0, daysBetweenDates(task.dueDate, today));
    return `<span class="task-badge ddl-overdue">${lateDays > 0 ? `已逾期 ${lateDays} 天` : '已逾截止时刻'}</span>`;
  }
  const diff = daysBetweenDates(today, task.dueDate);
  if (diff === 0) return '<span class="task-badge ddl-today">今日截止</span>';
  if (diff === 1) return '<span class="task-badge ddl-today">明日截止</span>';
  if (diff <= 3) return `<span class="task-badge ddl-soon">剩 ${diff} 天</span>`;
  return '';
}

export function renderRichText(raw) {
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

export function consumePendingDeepLinkTaskNumber() {
  const targetNum = pendingDeepLinkTaskNumber;
  pendingDeepLinkTaskNumber = null;
  return targetNum;
}

export function readHashState(loc = globalThis.location) {
  if (!loc) return;
  const raw = String(loc.hash || '').replace(/^#\/?/, '');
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

export function writeHashState(loc = globalThis.location, hist = globalThis.history) {
  if (!loc || !hist || typeof hist.replaceState !== 'function') return;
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
  if (loc.hash !== nextHash) {
    hist.replaceState(null, '', nextHash);
  }
}

export async function api(path = '', options = {}, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl('/api/tasks' + path, {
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
