import { esc } from '../../ui/core/escape.js';
import {
  isDialogBackdropClick,
  markDialogOpened,
  shellIcon as icon,
  trackDialogBackdropPointer,
} from '../../ui/navigation.js';
import {
  EVENT_LABELS,
  api,
  formatDateTime,
  formatScheduleText,
  renderDdlBadge,
  renderRichText,
  state,
  toast,
} from './state.js';

export function getCandidateUsersForTeam(data, teamId, crossTeamOverride = false) {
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

function syncFormDomToState(dialog, formState) {
  const form = dialog?.querySelector('#task-modal-form');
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

export function createTaskModals({ dialog, reloadTasks, scope }) {
  trackDialogBackdropPointer(dialog);
  let activeModal = null;

  function closeModal() {
    activeModal = null;
    if (dialog?.open) dialog.close();
  }

  function openTaskFormModal({ formKind, initialMode = 'propose', task = null, presetDate = '' }) {
    const data = state.payload;
    if (!data || !dialog) return;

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
                    ${candidates.some(c => c.userId === data.user.id) ? '<button type="button" class="task-btn compact" data-modal-action="pick-self">选我自己</button>' : ''}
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

  async function openDetailModal(number) {
    if (!dialog) return;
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
          ${task.canDelete ? '<button type="button" class="task-btn danger" data-modal-action="detail-delete">删除</button>' : '<span></span>'}
          <div class="task-modal-foot-right">
            ${task.canReview ? '<button type="button" class="task-btn primary" data-modal-action="detail-to-review">审核此任务</button>' : ''}
            ${task.canResubmit ? '<button type="button" class="task-btn propose" data-modal-action="detail-to-resubmit">修改并重新提审</button>' : ''}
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
    if (!data || !data.user.canManageRoster || !dialog) return;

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
    if (!data || !data.user.canAssign || !dialog) return;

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

  // 弹窗事件委托（仅只读详情弹窗允许真实背景遮罩点击关闭，创建/编辑/名册/飞书同步表单禁止遮罩误关）
  scope.on(dialog, 'click', async event => {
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
        await reloadTasks();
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
        await reloadTasks();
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
          await reloadTasks();
        } catch (error) {
          toast(error.message);
          btn.disabled = false;
        }
      }
      return;
    }

    if (activeModal?.type !== 'form') return;
    const { formState, task } = activeModal;
    syncFormDomToState(dialog, formState);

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
        await reloadTasks();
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
        await reloadTasks();
      } catch (error) {
        formState.submitting = false;
        formState.error = error.message;
        activeModal.rerender();
      }
    }
  });

  scope.on(dialog, 'change', event => {
    const el = event.target;
    if (activeModal?.type === 'roster' && el.id === 'roster-team-select') {
      activeModal.selectedTeamId = el.value;
      activeModal.rerender();
      return;
    }

    if (activeModal?.type !== 'form') return;
    const { formState } = activeModal;

    if (el.name === 'teamId') {
      syncFormDomToState(dialog, formState);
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
      syncFormDomToState(dialog, formState);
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
      syncFormDomToState(dialog, formState);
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

  scope.on(dialog, 'input', event => {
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

  scope.on(dialog, 'submit', async event => {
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
        await reloadTasks();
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
    syncFormDomToState(dialog, formState);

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
        await reloadTasks();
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
        await reloadTasks();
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
        await reloadTasks();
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
        await reloadTasks();
      }
    } catch (error) {
      formState.submitting = false;
      formState.error = error.message;
      activeModal?.rerender?.();
    }
  });

  return {
    closeModal,
    openTaskFormModal,
    openDetailModal,
    openRosterModal,
    openFeishuSyncModal,
  };
}
