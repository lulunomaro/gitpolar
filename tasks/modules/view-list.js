import { esc } from '../../ui/core/escape.js';
import { shellIcon as icon } from '../../ui/navigation.js';
import {
  formatDateTime,
  formatScheduleText,
  renderDdlBadge,
  state,
} from './state.js';

export function renderTaskRow(task, data) {
  const assigneeChips = task.assignees.map(a => {
    const classes = ['task-person-chip'];
    if (a.completed) classes.push('is-done');
    if (a.userId === data.user.id) classes.push('is-me');
    const check = a.completed ? '✓ ' : '';
    return `<span class="${classes.join(' ')}">${check}${esc(a.name)}</span>`;
  }).join('');

  const multiTag = task.isMultiAssignee
    ? `<span class="task-badge">多人 (${task.completedAssigneeCount}/${task.totalAssigneeCount})</span>`
    : '<span class="task-badge">单人</span>';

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

export function renderEmptyListState(data) {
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

export function renderListView(data) {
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
