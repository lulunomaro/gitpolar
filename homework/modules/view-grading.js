import {
  EVENT_TYPE_LABELS,
  GRADING_MODE_META,
  REVIEW_STATUS_META,
  api,
  beginRoute,
  bindFilePreviewEvents,
  closeModal,
  defaultDueDateYmd,
  esc,
  formatDateTime,
  getAppRoot,
  icon,
  nav,
  openConfirmModal,
  openModal,
  renderSubmissionFilesHtml,
  state,
  syncHash,
  toast,
} from './state.js';
import {
  computeStageDir,
  getGroupLabel,
  mountWorkspaceShell,
  renderStageSkeleton,
  resolveGroupList,
  setStageContent,
  shouldShowGroupBar,
} from './workspace-shell.js';

export async function openGrading(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = beginRoute();
  const prevView = state.view;
  state.stageDir = computeStageDir('grading');
  state.view = 'grading';
  if (groupKey !== null) state.gradingGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/grading/${encodeURIComponent(selectedHomeworkId)}` : '#/grading';
  syncHash(initialHash);

  if (state.shellPermissions && prevView !== 'grading') {
    const stage = mountWorkspaceShell('grading', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/grading-center');
    if (seq !== state.navSeq) return;
    state.gradingCenter = center;
    if (center.roleMode === 'manager') {
      const managed = center.managedHomeworks || [];
      if (selectedHomeworkId) {
        const target = managed.find((h) => h.id === selectedHomeworkId);
        if (target && state.gradingGroupFilter !== 'all' && target.track !== state.gradingGroupFilter) {
          state.gradingGroupFilter = target.track || 'all';
        }
      }
      const filtered = state.gradingGroupFilter === 'all'
        ? managed
        : managed.filter((h) => h.track === state.gradingGroupFilter);
      const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
        ? selectedHomeworkId
        : (filtered.find((h) => Number(h.stats?.ungradedApproved || 0) > 0)?.id || filtered[0]?.id || '');
      const finalHash = pickId ? `#/grading/${encodeURIComponent(pickId)}` : '#/grading';
      syncHash(finalHash);
      if (pickId) {
        const [submissionsData, assignmentsData] = await Promise.all([
          api(`/${encodeURIComponent(pickId)}/submissions`),
          api(`/${encodeURIComponent(pickId)}/grading-assignments`),
        ]);
        if (seq !== state.navSeq) return;
        state.gradingData = { homework: submissionsData.homework, submissionsData, assignmentsData };
      } else {
        state.gradingData = null;
      }
    } else {
      state.gradingData = null;
    }
    renderGrading(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await nav.openLobby();
  }
}

export async function openGrade(homeworkId, submissionId, returnTo = 'stats') {
  const seq = beginRoute();
  state.view = 'grade';
  state.gradeReturnTo = returnTo;
  syncHash(`#/grade/${encodeURIComponent(homeworkId)}/${encodeURIComponent(submissionId)}`);
  const app = getAppRoot();
  if (app) app.innerHTML = `<p class="hw-loading" role="status">正在加载作业详情与批改面板…</p>`;
  try {
    const data = await api(`/${encodeURIComponent(homeworkId)}/submissions/${encodeURIComponent(submissionId)}/detail`);
    if (seq !== state.navSeq) return;
    state.grade = data;
    renderGrade();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await nav.openStats(homeworkId);
  }
}

export async function openGradingTask(assignmentId) {
  const seq = beginRoute();
  state.view = 'gradingTask';
  state.gradingTaskId = assignmentId;
  syncHash(`#/grading-task/${encodeURIComponent(assignmentId)}`);
  const app = getAppRoot();
  if (app) app.innerHTML = `<p class="hw-loading" role="status">正在加载作业批改工作台…</p>`;
  try {
    const data = await api(`/grading-tasks/${encodeURIComponent(assignmentId)}`);
    if (seq !== state.navSeq) return;
    state.gradingTask = data;
    state.gradingDrafts = {};
    for (const item of data.items || []) {
      state.gradingDrafts[`${item.submissionId}::${item.questionId}`] = {
        score: item.manualScore !== null && item.manualScore !== undefined ? String(item.manualScore) : '',
        note: item.graderNote || '',
      };
    }
    renderGradingTask();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openGrading();
  }
}

function renderMyGradingTasksSection(tasks, title = '分配给我的作业批改任务') {
  if (!tasks?.length) return '';
  return `
    <section class="hw-panel">
      <div class="hw-panel-head">
        <strong>${icon('tasklist')}${esc(title)}（${tasks.length}）</strong>
        <a class="hw-btn hw-btn-sm" href="/tasks/">前往任务中心查看</a>
      </div>
      <div class="hw-panel-body">
        <div class="hw-grid">
          ${tasks.map((t) => {
            const pct = t.totalCount > 0 ? Math.round((t.completedCount / t.totalCount) * 100) : 0;
            const mMeta = GRADING_MODE_META[t.mode] || { label: t.modeLabel, tone: 'muted' };
            return `
              <article class="hw-card">
                <div class="hw-card-head">
                  <div>
                    <div class="hw-card-title">${esc(t.title)}</div>
                    <div class="hw-muted">作业：${esc(t.homeworkTitle)} · 派发人：${esc(t.assignedByName)}</div>
                  </div>
                  <span class="hw-badge tone-${t.status === 'completed' ? 'green' : 'amber'}">${t.status === 'completed' ? '已完成' : '待批改'}</span>
                </div>
                <div class="hw-card-meta">
                  ${t.trackLabel ? `<span class="hw-badge tone-purple">${esc(t.trackLabel)}</span>` : ''}
                  <span class="hw-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                  <span class="hw-badge">${t.submissionCount} 份 · ${t.questionCount} 个交付项 · ${t.totalCount} 项</span>
                  ${t.dueDate ? `<span class="hw-badge">DDL ${esc(t.dueDate)} ${esc(t.dueTime)}</span>` : ''}
                </div>
                ${t.note ? `<div class="hw-muted">组长备注：${esc(t.note)}</div>` : ''}
                <div>
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                    <span>批改进度</span>
                    <strong>${t.completedCount} / ${t.totalCount} (${pct}%)</strong>
                  </div>
                  <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
                </div>
                <div class="hw-card-actions">
                  <button type="button" class="hw-btn hw-btn-primary" data-open-gtask="${esc(t.id)}">${t.status === 'completed' ? '查看 / 复核评分' : '进入批改工作台'}</button>
                  ${t.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(t.taskUrl)}">任务 #${t.taskNumber}</a>` : ''}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      </div>
    </section>
  `;
}

export function renderGrading(animate = true) {
  const app = getAppRoot();
  const center = state.gradingCenter;
  if (!center) return openGrading();
  if (!app) return;
  const myTasks = center.myGradingTasks || [];

  // Grader-only view for regular members unlocked by leader dispatch
  if (center.roleMode !== 'manager') {
    const openCount = myTasks.filter((t) => t.status === 'open').length;
    const perms = {
      canAccessPublish: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessStats: false,
      gradingPendingCount: openCount,
    };
    const stage = mountWorkspaceShell('grading', perms, `<button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>`);
    if (!stage) return;
    setStageContent(stage, myTasks.length
      ? renderMyGradingTasksSection(myTasks)
      : '<div class="hw-empty"><p>当前暂无待处理的作业批改任务。</p></div>', animate);
    app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => void openGrading());
    stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => void openGradingTask(b.dataset.openGtask); });
    return;
  }

  const managed = center.managedHomeworks || [];
  const activeGroup = state.gradingGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const data = state.gradingData && filteredManaged.some((h) => h.id === state.gradingData.homework?.id)
    ? state.gradingData
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选批改作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-gr-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredManaged.length || !data) {
    const stage = mountWorkspaceShell('grading', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>`);
    if (!stage) return;
    const emptyTitle = activeGroup === 'all' ? '暂无可管理的作业批改记录' : `${groupLabel}暂无可管理的作业批改记录`;
    const emptyDesc = activeGroup === 'all'
      ? '发布作业并在「审批」通过成员提交后，可在此灵活下发批改任务给本组成员。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。可前往「发布」为${groupLabel}发布作业，或切换上方组别查看其他组。`;
    setStageContent(stage, `
      ${renderMyGradingTasksSection(myTasks)}
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-goto-publish">前往发布作业</button>
      </div>
    `, animate);
    app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => void openGrading('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-goto-publish')?.addEventListener('click', () => void nav.openPublish('', { groupKey: activeGroup }));
    stage.querySelectorAll('[data-gr-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.grGroup !== activeGroup) void openGrading('', { groupKey: b.dataset.grGroup, animate: false });
      };
    });
    stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => void openGradingTask(b.dataset.openGtask); });
    return;
  }

  const { homework: hw, submissionsData, assignmentsData } = data;
  const submitted = (submissionsData.submissions || []).filter((s) => s.status === 'submitted');
  const pendingApprovalCount = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none').length;
  const approvedSubs = submitted.filter((s) => s.reviewStatus === 'approved');
  const gradedCount = approvedSubs.filter((s) => s.gradingStatus === 'graded').length;
  const assignments = assignmentsData?.assignments || [];
  const totalAssignedItems = assignments.reduce((acc, a) => acc + Number(a.totalCount || 0), 0);
  const completedAssignedItems = assignments.reduce((acc, a) => acc + Number(a.completedCount || 0), 0);

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-grading-refresh">${icon('sync')}刷新</button>
    <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-dispatch-btn">${icon('people')}下发批改任务${approvedSubs.length ? ` (${approvedSubs.length} 份已审)` : ''}</button>
  `;
  const stage = mountWorkspaceShell('grading', center.permissions, actionsHtml);
  if (!stage) return;

  const stageHtml = `
    ${renderMyGradingTasksSection(myTasks)}

    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要管理批改的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const ungraded = Number(h.stats?.ungradedApproved || 0);
        return `
          <button type="button" class="hw-selector-btn" data-switch-gr="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            ${ungraded > 0 ? `<span class="hw-badge tone-blue">待批 ${ungraded}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-green"><span class="hw-muted">已审批可批改</span><strong>${approvedSubs.length}</strong></div>
      <div class="hw-kpi tone-purple"><span class="hw-muted">已下发批改任务</span><strong>${assignments.length}</strong></div>
      <div class="hw-kpi tone-blue"><span class="hw-muted">任务批改项进度</span><strong>${completedAssignedItems} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${totalAssignedItems}</span></strong></div>
      <button type="button" class="hw-kpi tone-green is-clickable" id="hw-kpi-stats">
        <span class="hw-muted">已完成批改（查看统计 →）</span>
        <strong>${gradedCount} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${approvedSubs.length}</span></strong>
      </button>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="hw-kpi tone-amber is-clickable" id="hw-kpi-approval">
          <span class="hw-muted">待审批（需先审批 →）</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="hw-kpi"><span class="hw-muted">待批改份数</span><strong>${approvedSubs.length - gradedCount}</strong></div>`}
    </div>

    ${approvedSubs.length === 0 ? `
      <div class="hw-banner tone-amber">
        <span><strong>当前暂无已审批作业：</strong>请先在「审批」页通过成员提交${pendingApprovalCount ? `（当前有 ${pendingApprovalCount} 份待审）` : ''}，随后即可在此下发作业批改任务。</span>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-jump-approval">${icon('shield-check')}前往审批 →</button>
      </div>
    ` : ''}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}已下发的作业批改任务（${assignments.length}）</strong>
          <span class="hw-muted">支持按份 / 按提交项 / 混合精确指定，派发后自动同步至组员「任务」与「通知」</span>
        </div>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-dispatch-btn-2">${icon('plus')}下发批改任务</button>
      </div>
      <div class="hw-panel-body">
        ${assignments.length ? `
          <div class="hw-table-wrap">
            <table class="hw-table">
              <thead>
                <tr>
                  <th>批改任务</th>
                  <th>批改人</th>
                  <th>分配方式与范围</th>
                  <th>进度 / DDL</th>
                  <th>关联任务</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${assignments.map((asgn) => {
                  const mMeta = GRADING_MODE_META[asgn.mode] || { label: asgn.modeLabel, tone: 'muted' };
                  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;
                  const stuSummary = asgn.studentNames.slice(0, 4).join('、') + (asgn.studentNames.length > 4 ? ` 等${asgn.studentNames.length}人` : '');
                  const qSummary = asgn.questionTitles.slice(0, 3).join('、') + (asgn.questionTitles.length > 3 ? ` 等${asgn.questionTitles.length}项` : '');
                  return `
                    <tr>
                      <td><strong>${esc(asgn.title)}</strong>${asgn.note ? `<div class="hw-muted" style="font-size:12px">备注：${esc(asgn.note)}</div>` : ''}</td>
                      <td><strong>${esc(asgn.assigneeName)}</strong><div class="hw-muted" style="font-size:11.5px">派发人：${esc(asgn.assignedByName)}</div></td>
                      <td>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:3px">
                          <span class="hw-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                          <span class="hw-badge">${asgn.submissionCount} 份 · ${asgn.questionCount} 个交付项 · ${asgn.totalCount} 项</span>
                        </div>
                        <div class="hw-muted" style="font-size:12px">成员：${esc(stuSummary)}</div>
                        <div class="hw-muted" style="font-size:12px">交付项：${esc(qSummary)}</div>
                      </td>
                      <td style="min-width:140px">
                        <div style="font-size:12px;margin-bottom:4px"><strong>${asgn.completedCount} / ${asgn.totalCount}</strong> (${pct}%)</div>
                        <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
                        ${asgn.dueDate ? `<div class="hw-muted" style="font-size:11px;margin-top:4px">DDL：${esc(asgn.dueDate)} ${esc(asgn.dueTime || '')}</div>` : ''}
                      </td>
                      <td>${asgn.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(asgn.taskUrl)}">任务 #${asgn.taskNumber}</a>` : '<span class="hw-muted">—</span>'}</td>
                      <td><span class="hw-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '批改中'}</span></td>
                      <td>
                        <div style="display:flex;gap:6px;flex-wrap:wrap">
                          <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-open-gtask="${esc(asgn.id)}">查看工作台</button>
                          <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-cancel-assign="${esc(asgn.id)}" data-assign-title="${esc(asgn.title)}">撤回</button>
                        </div>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : '<p class="hw-muted">尚未下发作业批改任务。点击「下发批改任务」即可指派本组成员按份、按交付项或混合批改。</p>'}
      </div>
    </section>

    ${approvedSubs.length ? `
      <section class="hw-panel">
        <div class="hw-panel-head">
          <strong>已审批提交列表（组长可直接批改或复核）</strong>
          <span class="hw-muted">满分 ${hw.totalPoints} 分</span>
        </div>
        <div class="hw-panel-body" style="padding:0">
          <div class="hw-table-wrap" style="border:0;border-radius:0">
            <table class="hw-table">
              <thead><tr><th>成员</th><th>提交时间</th><th>文件数</th><th>总分</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                ${approvedSubs.map((s) => `
                  <tr>
                    <td><strong>${esc(s.student.name)}</strong> <span class="hw-muted">@${esc(s.student.username)}</span></td>
                    <td>${formatDateTime(s.submittedAt)} ${s.isLate ? '<span class="hw-badge tone-amber">逾期</span>' : ''}</td>
                    <td><span class="hw-badge tone-blue">${s.fileCount} 个文件</span></td>
                    <td><strong>${s.totalScore}</strong> / ${hw.totalPoints}</td>
                    <td><span class="hw-badge tone-${s.gradingStatus === 'graded' ? 'green' : 'amber'}">${s.gradingStatus === 'graded' ? '已批改' : '待批改'}</span></td>
                    <td>
                      <div style="display:flex;gap:6px">
                        <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-direct-grade="${esc(s.id)}">直接批改</button>
                        <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
                      </div>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    ` : ''}
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelector('#hw-grading-refresh')?.addEventListener('click', () => void openGrading(hw.id));
  const openDispatch = () => showDispatchGradingModal(hw, assignmentsData);
  app.querySelector('#hw-dispatch-btn')?.addEventListener('click', openDispatch);
  stage.querySelector('#hw-dispatch-btn-2')?.addEventListener('click', openDispatch);
  stage.querySelector('#hw-kpi-stats')?.addEventListener('click', () => void nav.openStats(hw.id));
  stage.querySelector('#hw-kpi-approval')?.addEventListener('click', () => void nav.openApproval(hw.id));
  stage.querySelector('#hw-jump-approval')?.addEventListener('click', () => void nav.openApproval(hw.id));
  stage.querySelectorAll('[data-gr-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.grGroup !== activeGroup) void openGrading('', { groupKey: b.dataset.grGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-gr]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchGr !== hw.id) void openGrading(b.dataset.switchGr, { animate: false }); };
  });
  stage.querySelectorAll('[data-open-gtask]').forEach((b) => { b.onclick = () => void openGradingTask(b.dataset.openGtask); });
  stage.querySelectorAll('[data-direct-grade]').forEach((b) => { b.onclick = () => void openGrade(hw.id, b.dataset.directGrade, 'grading'); });
  stage.querySelectorAll('[data-cancel-assign]').forEach((b) => {
    b.onclick = () => openConfirmModal({
      title: '撤回作业批改任务？',
      messageHtml: `<p>确认撤回「<strong>${esc(b.dataset.assignTitle)}</strong>」？关联的「任务」单将同步移除并通知对应成员（已保存的得分保留）。</p>`,
      confirmText: '确认撤回',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/grading-assignments/${encodeURIComponent(b.dataset.cancelAssign)}`, { method: 'DELETE' });
        toast('已撤回作业批改任务');
        await openGrading(hw.id);
      },
    });
  });
}

export function showDispatchGradingModal(hw, data) {
  const approvedSubs = data?.approvedSubmissions || [];
  const questions = data?.questions || [];
  const graders = data?.eligibleGraders || [];
  const pairAssignees = data?.pairAssignees || {};

  if (!approvedSubs.length) {
    toast('当前暂无已审批通过的作业，请先在「审批」页审批通过后再下发批改任务。');
    return;
  }
  if (!graders.length) {
    toast('当前没有可指派的本组成员。');
    return;
  }

  let mode = 'by_submission';
  const selectedQIds = new Set(questions.filter((q) => q.isManualDefault).map((q) => q.id));
  if (!selectedQIds.size && questions[0]) selectedQIds.add(questions[0].id);
  const selectedSubIds = new Set(approvedSubs.map((s) => s.id));
  const selectedPairs = new Set();

  openModal({
    title: `下发作业批改任务 · ${hw.title}`,
    wide: true,
    bodyHtml: `
      <form id="hw-dispatch-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-form-grid">
          <div class="hw-field">
            <label>指派批改人（本组成员）</label>
            <select class="hw-select" name="assigneeId" id="hw-disp-assignee">
              ${graders.map((g) => `<option value="${g.id}">${esc(g.name)} (@${esc(g.username)})${g.isLeader ? ' · 组长' : ''}${g.groupNames?.length ? ` · ${esc(g.groupNames.join('/'))}` : ''}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>分配方式</label>
            <select class="hw-select" name="mode" id="hw-disp-mode">
              <option value="by_submission" selected>按份分配（指定某成员改指定几份作业）</option>
              <option value="by_question">按提交项分配（指定某成员改指定几个交付项）</option>
              <option value="mixed">混合精确指定（矩阵逐格勾选「成员 × 交付项」）</option>
            </select>
          </div>
          <div class="hw-field">
            <label>优先级</label>
            <select class="hw-select" name="priority">
              <option value="medium" selected>普通</option>
              <option value="high">高优先级</option>
              <option value="urgent">紧急</option>
              <option value="low">低优先级</option>
            </select>
          </div>
          <div class="hw-field">
            <label>批改截止日期 (DDL)</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(defaultDueDateYmd(3))}">
          </div>
          <div class="hw-field">
            <label>批改截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="23:59">
          </div>
          <div class="hw-field">
            <label>自定义任务标题（选填）</label>
            <input class="hw-input" name="title" maxlength="160" placeholder="留空自动生成">
          </div>
        </div>
        <div class="hw-field">
          <label>批改备注与评分提醒（选填）</label>
          <input class="hw-input" name="note" maxlength="500" placeholder="例如：重点检查原理图规范与代码注释完整性">
        </div>
        <div id="hw-disp-scope-host"></div>
      </form>
    `,
    footerHtml: `
      <span class="hw-muted" id="hw-disp-summary" style="margin-right:auto"></span>
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-disp-submit">${icon('check')}确认下发任务</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
      const assigneeSel = root.querySelector('#hw-disp-assignee');
      const modeSel = root.querySelector('#hw-disp-mode');
      const scopeHost = root.querySelector('#hw-disp-scope-host');
      const summaryEl = root.querySelector('#hw-disp-summary');

      const syncMatrixFromSets = () => {
        selectedPairs.clear();
        const aid = Number(assigneeSel.value);
        const assigneeObj = graders.find((g) => g.id === aid);
        const allowSelf = Boolean(assigneeObj?.isLeader);
        for (const s of approvedSubs) {
          if (!selectedSubIds.has(s.id)) continue;
          if (!allowSelf && s.userId === aid) continue;
          for (const q of questions) {
            if (!selectedQIds.has(q.id)) continue;
            const key = `${s.id}:${q.id}`;
            if ((pairAssignees[key] || []).length > 0) continue;
            selectedPairs.add(key);
          }
        }
      };

      const updateSummary = () => {
        if (mode === 'by_submission') {
          summaryEl.textContent = `已选 ${selectedSubIds.size} 份作业，派发后将自动同步到「任务」与「通知」`;
        } else if (mode === 'by_question') {
          summaryEl.textContent = `已选 ${selectedQIds.size} 个交付项 × ${approvedSubs.length} 份已审批作业`;
        } else {
          summaryEl.textContent = `已精确勾选 ${selectedPairs.size} 个批改项`;
        }
      };

      const renderScope = () => {
        const aid = Number(assigneeSel.value);
        const assigneeObj = graders.find((g) => g.id === aid);
        const allowSelf = Boolean(assigneeObj?.isLeader);

        if (mode === 'by_submission') {
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:10px">
              <div>
                <strong style="font-size:13px">选择要批改的作业份数（已审批 ${approvedSubs.length} 份）</strong>
                <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                  ${approvedSubs.map((s) => {
                    const isSelf = !allowSelf && s.userId === aid;
                    if (isSelf) selectedSubIds.delete(s.id);
                    return `
                      <label class="hw-check" style="padding:5px 10px;border:1px solid var(--hw-line);border-radius:6px;${isSelf ? 'opacity:0.45' : ''}">
                        <input type="checkbox" data-disp-sub="${esc(s.id)}" ${selectedSubIds.has(s.id) && !isSelf ? 'checked' : ''} ${isSelf ? 'disabled' : ''}>
                        <span>${esc(s.student.name)}${isSelf ? '（本人不可自评）' : ''}</span>
                      </label>
                    `;
                  }).join('')}
                </div>
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-sub]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedSubIds.add(cb.dataset.dispSub);
              else selectedSubIds.delete(cb.dataset.dispSub);
              updateSummary();
            };
          });
        } else if (mode === 'by_question') {
          const eligibleSubs = approvedSubs.filter((s) => allowSelf || s.userId !== aid);
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:8px">
              <strong style="font-size:13px">选择要批改的文件交付项（覆盖 ${eligibleSubs.length} 份已审批作业${eligibleSubs.length < approvedSubs.length ? '，已自动排除批改人本人提交' : ''}）</strong>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                ${questions.map((q, i) => `
                  <label class="hw-check" style="padding:5px 10px;border:1px solid var(--hw-line);border-radius:6px">
                    <input type="checkbox" data-disp-q="${esc(q.id)}" ${selectedQIds.has(q.id) ? 'checked' : ''}>
                    <span>#${i + 1} ${esc(q.title)} (${q.points}分)</span>
                  </label>
                `).join('')}
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-q]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedQIds.add(cb.dataset.dispQ);
              else selectedQIds.delete(cb.dataset.dispQ);
              updateSummary();
            };
          });
        } else {
          syncMatrixFromSets();
          scopeHost.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:8px">
              <strong style="font-size:13px">精确勾选「成员 × 交付项」批改项（已分配项或本人提交自动置灰防冲突）</strong>
              <div class="hw-matrix-wrap">
                <table class="hw-matrix-table">
                  <thead>
                    <tr>
                      <th>成员 \\ 交付项</th>
                      ${questions.map((q, i) => `<th>#${i + 1} ${esc(q.title.slice(0, 12))}</th>`).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${approvedSubs.map((s) => `
                      <tr>
                        <td><strong>${esc(s.student.name)}</strong></td>
                        ${questions.map((q) => {
                          const key = `${s.id}:${q.id}`;
                          const existing = pairAssignees[key] || [];
                          const isSelf = !allowSelf && s.userId === aid;
                          return `
                            <td>
                              ${existing.length
                                ? `<span class="hw-muted" title="已指派给 ${esc(existing.map((e) => e.assigneeName).join('、'))}">${esc(existing[0].assigneeName)}</span>`
                                : (isSelf
                                  ? '<span class="hw-muted">本人</span>'
                                  : `<input type="checkbox" data-disp-pair="${esc(key)}" ${selectedPairs.has(key) ? 'checked' : ''}>`)}
                            </td>
                          `;
                        }).join('')}
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          `;
          scopeHost.querySelectorAll('[data-disp-pair]').forEach((cb) => {
            cb.onchange = () => {
              if (cb.checked) selectedPairs.add(cb.dataset.dispPair);
              else selectedPairs.delete(cb.dataset.dispPair);
              updateSummary();
            };
          });
        }
        updateSummary();
      };

      modeSel.onchange = () => { mode = modeSel.value; renderScope(); };
      assigneeSel.onchange = () => renderScope();
      renderScope();

      root.querySelector('#hw-disp-submit')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-dispatch-form');
        const fd = new FormData(form);
        const payload = {
          assigneeId: Number(fd.get('assigneeId')),
          mode,
          title: String(fd.get('title') || '').trim(),
          note: String(fd.get('note') || '').trim(),
          priority: String(fd.get('priority') || 'medium'),
          dueDate: String(fd.get('dueDate') || '').trim(),
          dueTime: String(fd.get('dueTime') || '23:59').trim(),
        };
        if (mode === 'by_submission') {
          payload.submissionIds = [...selectedSubIds];
        } else if (mode === 'by_question') {
          payload.questionIds = [...selectedQIds];
          const aid = Number(fd.get('assigneeId'));
          const assigneeObj = graders.find((g) => g.id === aid);
          if (!assigneeObj?.isLeader) {
            payload.submissionIds = approvedSubs.filter((s) => s.userId !== aid).map((s) => s.id);
          }
        } else {
          payload.pairs = [...selectedPairs].map((k) => {
            const [submissionId, questionId] = k.split(':');
            return { submissionId, questionId };
          });
        }
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api(`/${encodeURIComponent(hw.id)}/grading-assignments`, { method: 'POST', data: payload });
          closeModal();
          toast(`已下发作业批改任务给 ${res.assignment.assigneeName}（关联任务 #${res.assignment.taskNumber}）`, 4200);
          await openGrading(hw.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

function renderAnswerPreviewHtml(q, ans, files) {
  const parts = [];
  parts.push(renderSubmissionFilesHtml(files, { canDelete: false, emptyText: '（未上传文件）' }));
  if (ans?.text) {
    parts.push(`
      <div style="margin-top:8px">
        <div class="hw-muted" style="font-size:12px;margin-bottom:4px">成员提交说明：</div>
        <pre class="hw-pre">${esc(ans.text)}</pre>
      </div>
    `);
  }
  return parts.join('');
}

export function renderGradingTask() {
  const app = getAppRoot();
  const data = state.gradingTask;
  if (!app || !data) return;
  const { assignment: asgn, homework: hw, items = [], canGrade } = data;
  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;

  const grouped = new Map();
  for (const it of items) {
    const key = state.gradingGroupBy === 'question' ? it.questionId : it.submissionId;
    const label = state.gradingGroupBy === 'question'
      ? `${it.question.title}（满分 ${it.question.points} 分）`
      : `${it.student.name} (@${it.student.username})${it.isLate ? ' · 逾期' : ''}`;
    if (!grouped.has(key)) grouped.set(key, { label, items: [] });
    grouped.get(key).items.push(it);
  }

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-gt-back">${icon('arrow-left')}返回批改中心</button>
        <h1>${esc(asgn.title)}</h1>
        <span class="hw-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '批改中'}</span>
      </div>
      <div class="hw-page-actions">
        <div class="hw-filter-bar">
          <button type="button" class="hw-pill" data-gt-group="question" aria-pressed="${String(state.gradingGroupBy === 'question')}">按交付项分组</button>
          <button type="button" class="hw-pill" data-gt-group="submission" aria-pressed="${String(state.gradingGroupBy === 'submission')}">按成员分组</button>
        </div>
        ${canGrade ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-gt-save-all">${icon('check')}一键保存全部评分</button>` : ''}
      </div>
    </div>

    <div class="hw-banner tone-blue">
      <div>
        <strong>作业：</strong>${esc(hw.title)} · <strong>派发人：</strong>${esc(asgn.assignedByName)} · <strong>批改进度：</strong>${asgn.completedCount}/${asgn.totalCount} (${pct}%)
        ${asgn.note ? `<div style="margin-top:4px"><strong>组长备注：</strong>${esc(asgn.note)}</div>` : ''}
      </div>
      ${asgn.taskNumber ? `<a class="hw-btn hw-btn-sm" href="${esc(asgn.taskUrl)}">关联任务 #${asgn.taskNumber}</a>` : ''}
    </div>

    ${[...grouped.values()].map((bucket) => `
      <div style="margin-bottom:20px">
        <h3 style="font-size:15px;margin-bottom:10px">${esc(bucket.label)}</h3>
        ${bucket.items.map((it) => {
          const dk = `${it.submissionId}::${it.questionId}`;
          const draft = state.gradingDrafts[dk] || { score: '', note: '' };
          return `
            <div class="hw-grade-card">
              <div class="hw-grade-card-head">
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  <strong>${esc(it.student.name)}</strong>
                  <span class="hw-muted">@${esc(it.student.username)}</span>
                  <span class="hw-badge tone-blue">${esc(it.question.title)}</span>
                  <span class="hw-badge tone-purple">满分 ${it.question.points} 分</span>
                  ${it.itemGradedAt ? '<span class="hw-badge tone-green">已评分</span>' : '<span class="hw-badge tone-amber">待评分</span>'}
                </div>
                <span class="hw-muted">提交于 ${formatDateTime(it.submittedAt)}</span>
              </div>
              <div class="hw-grade-card-body">
                ${it.question.config?.gradingRubric ? `<div class="hw-muted"><strong>评分标准：</strong>${esc(it.question.config.gradingRubric)}</div>` : ''}
                ${renderAnswerPreviewHtml(it.question, it.answer, it.files)}
                <div class="hw-grade-controls">
                  <div class="hw-field" style="width:140px">
                    <label>得分（0 ~ ${it.question.points}）</label>
                    <input class="hw-input" type="number" min="0" max="${it.question.points}" step="0.5" data-gt-score="${esc(dk)}" value="${esc(draft.score)}" ${canGrade ? '' : 'disabled'}>
                  </div>
                  <div class="hw-field" style="flex:1;min-width:220px">
                    <label>评语（选填）</label>
                    <input class="hw-input" data-gt-note="${esc(dk)}" value="${esc(draft.note)}" placeholder="给提交者的改进建议或扣分说明…" ${canGrade ? '' : 'disabled'}>
                  </div>
                  ${canGrade ? `<button type="button" class="hw-btn hw-btn-primary" data-gt-save-one="${esc(dk)}">保存本项</button>` : ''}
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `).join('')}
  `;

  bindFilePreviewEvents(app);
  app.querySelector('#hw-gt-back')?.addEventListener('click', () => void openGrading(hw.id));
  app.querySelectorAll('[data-gt-group]').forEach((b) => {
    b.onclick = () => { state.gradingGroupBy = b.dataset.gtGroup; renderGradingTask(); };
  });
  app.querySelectorAll('[data-gt-score]').forEach((inp) => {
    inp.oninput = () => {
      if (!state.gradingDrafts[inp.dataset.gtScore]) state.gradingDrafts[inp.dataset.gtScore] = { score: '', note: '' };
      state.gradingDrafts[inp.dataset.gtScore].score = inp.value;
    };
  });
  app.querySelectorAll('[data-gt-note]').forEach((inp) => {
    inp.oninput = () => {
      if (!state.gradingDrafts[inp.dataset.gtNote]) state.gradingDrafts[inp.dataset.gtNote] = { score: '', note: '' };
      state.gradingDrafts[inp.dataset.gtNote].note = inp.value;
    };
  });

  const saveItems = async (keys) => {
    const payloadItems = keys.map((k) => {
      const [submissionId, questionId] = k.split('::');
      const d = state.gradingDrafts[k] || { score: '', note: '' };
      return { submissionId, questionId, score: d.score === '' ? null : Number(d.score), note: d.note };
    });
    try {
      const updated = await api(`/grading-tasks/${encodeURIComponent(asgn.id)}/grade`, {
        method: 'PUT',
        data: { items: payloadItems },
      });
      state.gradingTask = updated;
      for (const item of updated.items || []) {
        state.gradingDrafts[`${item.submissionId}::${item.questionId}`] = {
          score: item.manualScore !== null && item.manualScore !== undefined ? String(item.manualScore) : '',
          note: item.graderNote || '',
        };
      }
      toast(updated.assignment.status === 'completed' ? '全部批改项已完成！任务已自动结单' : '评分已保存');
      renderGradingTask();
    } catch (err) { toast(err.message); }
  };

  app.querySelectorAll('[data-gt-save-one]').forEach((b) => {
    b.onclick = () => void saveItems([b.dataset.gtSaveOne]);
  });
  app.querySelector('#hw-gt-save-all')?.addEventListener('click', () => {
    const keys = items.map((it) => `${it.submissionId}::${it.questionId}`);
    void saveItems(keys);
  });
}

export function renderGrade() {
  const app = getAppRoot();
  const data = state.grade;
  if (!app || !data) return;
  const { homework: hw, submission: sub, questions = [], answers = {}, filesByQuestion = {}, events = [] } = data;
  const canGradeNow = sub.status === 'submitted' && sub.reviewStatus === 'approved';

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-grade-back">${icon('arrow-left')}返回</button>
        <h1>${esc(sub.student.name)} · ${esc(hw.title)}</h1>
        <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
        <span class="hw-badge tone-${(REVIEW_STATUS_META[sub.reviewStatus] || REVIEW_STATUS_META.none).tone}">${esc(sub.reviewStatusLabel)}</span>
      </div>
      <div class="hw-page-actions">
        <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(sub.id)}/files.zip" download>${icon('download')}下载附件 ZIP</a>
        ${canGradeNow ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-grade-save">${icon('check')}保存评分并标记已批改</button>` : ''}
      </div>
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi"><span class="hw-muted">提交时间</span><strong style="font-size:15px">${formatDateTime(sub.submittedAt)}</strong></div>
      <div class="hw-kpi"><span class="hw-muted">上传文件数</span><strong>${sub.totalFileCount ?? 0}</strong></div>
      <div class="hw-kpi tone-blue"><span class="hw-muted">当前总分（满分 ${hw.totalPoints}）</span><strong>${sub.totalScore ?? 0}</strong></div>
    </div>

    ${!canGradeNow ? `<div class="hw-banner tone-amber"><span>当前提交尚未审批通过（${esc(sub.reviewStatusLabel)}），请先在「审批」页通过后再保存批改得分。</span></div>` : ''}

    <form id="hw-full-grade-form">
      ${questions.map((q, idx) => {
        const rec = answers[q.id];
        const curScore = rec?.manualScore !== null && rec?.manualScore !== undefined ? rec.manualScore : '';
        return `
          <div class="hw-grade-card">
            <div class="hw-grade-card-head">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="hw-badge">#${idx + 1}</span>
                <span class="hw-badge tone-blue">文件提交</span>
                <strong>${esc(q.title)}</strong>
                <span class="hw-badge tone-purple">满分 ${q.points}</span>
              </div>
              <span class="hw-muted">${(filesByQuestion[q.id] || []).length} 个文件</span>
            </div>
            <div class="hw-grade-card-body">
              ${q.prompt ? `<div class="hw-muted" style="white-space:pre-wrap">${esc(q.prompt)}</div>` : ''}
              ${renderAnswerPreviewHtml(q, rec?.answer, filesByQuestion[q.id] || [])}
              <div class="hw-grade-controls">
                <div class="hw-field" style="width:150px">
                  <label>得分 (0 ~ ${q.points})</label>
                  <input class="hw-input" type="number" min="0" max="${q.points}" step="0.5" data-fg-score="${esc(q.id)}" value="${esc(curScore)}" placeholder="输入得分" ${canGradeNow ? '' : 'disabled'}>
                </div>
                <div class="hw-field" style="flex:1;min-width:220px">
                  <label>本项评语</label>
                  <input class="hw-input" data-fg-note="${esc(q.id)}" value="${esc(rec?.graderNote || '')}" ${canGradeNow ? '' : 'disabled'}>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join('')}

      <div class="hw-panel">
        <div class="hw-panel-head"><strong>整体批改总评</strong></div>
        <div class="hw-panel-body">
          <textarea class="hw-textarea" id="hw-fg-comment" placeholder="填写本次作业综合评价与建议…" ${canGradeNow ? '' : 'disabled'}>${esc(sub.graderComment || '')}</textarea>
        </div>
      </div>
    </form>

    ${events.length ? `
      <div class="hw-panel">
        <div class="hw-panel-head"><strong>操作时间线（${events.length}）</strong></div>
        <div class="hw-panel-body">
          ${events.map((ev) => `<div class="hw-muted">${formatDateTime(ev.createdAt)} · <strong>${esc(EVENT_TYPE_LABELS[ev.eventType] || ev.eventType)}</strong> · ${esc(ev.detail)}</div>`).join('')}
        </div>
      </div>
    ` : ''}
  `;

  bindFilePreviewEvents(app);
  app.querySelector('#hw-grade-back')?.addEventListener('click', () => {
    if (state.gradeReturnTo === 'approval') void nav.openApproval(hw.id);
    else if (state.gradeReturnTo === 'grading') void openGrading(hw.id);
    else void nav.openStats(hw.id);
  });

  app.querySelector('#hw-grade-save')?.addEventListener('click', async (e) => {
    const scores = {};
    const notes = {};
    app.querySelectorAll('[data-fg-score]').forEach((inp) => {
      if (inp.value !== '') scores[inp.dataset.fgScore] = Number(inp.value);
    });
    app.querySelectorAll('[data-fg-note]').forEach((inp) => {
      notes[inp.dataset.fgNote] = inp.value;
    });
    const graderComment = app.querySelector('#hw-fg-comment')?.value || '';
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const updated = await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(sub.id)}/grade`, {
        method: 'PUT',
        data: { scores, notes, graderComment, markGraded: true },
      });
      state.grade = updated;
      toast('评分已保存并标记为已批改');
      renderGrade();
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });
}
