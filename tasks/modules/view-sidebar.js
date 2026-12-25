import { esc } from '../../ui/core/escape.js';
import { shellIcon as icon } from '../../ui/navigation.js';
import { formatDateTime, state } from './state.js';

export function renderSignInGate(loc = globalThis.location) {
  const returnTo = encodeURIComponent((loc?.pathname || '/tasks/') + (loc?.search || '') + (loc?.hash || ''));
  return `
    <div class="task-empty">
      ${icon('lock')}
      <h3>请先登录 gitpolar</h3>
      <p>登录后可查看所在组及个人的任务表，提报任务给组长审核或下达组内任务。</p>
      <a class="task-btn primary" href="/login/?returnTo=${returnTo}">前往登录</a>
    </div>
  `;
}

export function renderLoadError(message) {
  return `
    <div class="task-empty">
      ${icon('info')}
      <h3>加载任务失败</h3>
      <p>${esc(message)}</p>
      <button type="button" class="task-btn" data-action="reload">重试</button>
    </div>
  `;
}

export function applyFilterAction(action, dataset, data) {
  if (action === 'set-dimension') {
    const nextDim = dataset.dimension;
    if (!nextDim || nextDim === state.dimension) return false;
    state.dimension = nextDim;
    state.teamId = nextDim === 'personal' ? '' : (data.teams.length === 1 ? data.teams[0].id : 'all');
    if (nextDim === 'personal' && !state.userId) state.userId = 'me';
    return true;
  }
  if (action === 'set-bucket') {
    const nextBkt = dataset.bucket;
    if (!nextBkt || nextBkt === state.bucket) return false;
    state.bucket = nextBkt;
    return true;
  }
  if (action === 'select-team') {
    state.dimension = 'group';
    state.teamId = dataset.teamId || 'all';
    return true;
  }
  if (action === 'select-user') {
    state.dimension = 'personal';
    const rawUid = dataset.userId || 'me';
    state.userId = rawUid === 'me' || rawUid === 'all' ? rawUid : Number(rawUid);
    return true;
  }
  if (action === 'quick-my-incomplete' || action === 'quick-my-completed') {
    Object.assign(state, {
      dimension: 'personal',
      userId: 'me',
      teamId: '',
      priority: '',
      q: '',
      bucket: action === 'quick-my-completed' ? 'completed' : 'incomplete',
    });
    return true;
  }
  if (action === 'quick-pending') {
    Object.assign(state, { priority: '', q: '', bucket: 'pending' });
    if (data.user.canAssign) {
      state.dimension = 'group';
      state.teamId = data.teams.length === 1 ? data.teams[0].id : 'all';
    } else {
      Object.assign(state, { dimension: 'personal', userId: 'me', teamId: '' });
    }
    return true;
  }
  if (action === 'clear-search') {
    state.q = '';
    return true;
  }
  return false;
}

export function renderRoleIdentity(data) {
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

export function renderPageHeader(data) {
  const syncInfo = data.feishuProjectSync;
  return `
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
  `;
}

export function renderSidebar(data) {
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
        ${items.length ? `<ul class="task-nav-list">${items.join('')}</ul>` : '<div class="task-loading">暂无可见组别</div>'}
      </section>
    `;
  }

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

export function renderContentToolbar(data) {
  const showTeamSelectInToolbar = state.dimension === 'personal' && data.teams.length > 1;
  return `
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
  `;
}

export function renderScopeBanner(data) {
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
