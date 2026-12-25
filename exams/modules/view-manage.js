import {
  disarmWrittenGuard,
  disposeActiveEditor,
  stopRoomTimers,
} from './room-runtime.js';
import {
  api,
  ATTEMPT_STATUS_META,
  closeModal,
  DEFAULT_SCORE_TRACKS,
  defaultDueDateYmd,
  esc,
  EVENT_TYPE_LABELS,
  formatBytes,
  formatDateTime,
  getAppEl,
  getModalRootEl,
  GRADING_MODE_META,
  icon,
  nav,
  openConfirmModal,
  openModal,
  QUESTION_TYPE_LABELS,
  REVIEW_STATUS_META,
  state,
  TEAM_NAME_TO_TRACK,
  toast,
} from './state.js';
import { renderCodeOutputPanel } from './view-room.js';
import {
  computeStageDir,
  mountWorkspaceShell,
  renderStageSkeleton,
  setStageContent,
} from './workspace-shell.js';

export function resolveTeamGroupKey(teamId, teams = [], tracks = []) {
  if (!teamId) return '';
  const trackList = tracks?.length ? tracks : DEFAULT_SCORE_TRACKS;
  const team = teams.find((t) => t.id === teamId);
  if (team) {
    if (TEAM_NAME_TO_TRACK[team.name]) return TEAM_NAME_TO_TRACK[team.name];
    if (trackList.some((t) => t.id === team.id && t.id !== 'all')) return team.id;
    return `team:${team.id}`;
  }
  if (trackList.some((t) => t.id === teamId && t.id !== 'all')) return teamId;
  return `team:${teamId}`;
}

export function resolveExamGroup(exam, teams = [], tracks = []) {
  if (!exam) return { key: 'all', label: '全部' };
  const trackList = tracks?.length ? tracks : DEFAULT_SCORE_TRACKS;
  if (exam.teamId) {
    const team = teams.find((t) => t.id === exam.teamId);
    if (team) {
      const mapped = TEAM_NAME_TO_TRACK[team.name];
      if (mapped) return { key: mapped, label: team.name };
      if (trackList.some((t) => t.id === team.id && t.id !== 'all')) return { key: team.id, label: team.name };
      return { key: `team:${team.id}`, label: team.name };
    }
    if (trackList.some((t) => t.id === exam.teamId && t.id !== 'all')) {
      const found = trackList.find((t) => t.id === exam.teamId);
      return { key: found.id, label: found.label };
    }
  }
  if (exam.track && exam.track !== 'all') {
    const preset = trackList.find((t) => t.id === exam.track);
    return { key: exam.track, label: preset?.label || exam.trackLabel || exam.track };
  }
  return { key: 'all', label: '全队 / 综合' };
}

export function buildScoresGroupTabs(center) {
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  const teams = center?.teams || [];
  const exams = center?.managedExams || [];
  const ledKeys = new Set(
    (center?.permissions?.ledTeamIds || [])
      .map((tid) => resolveTeamGroupKey(tid, teams, tracks))
      .filter(Boolean),
  );
  const countByKey = new Map();
  for (const ex of exams) {
    const { key } = resolveExamGroup(ex, teams, tracks);
    countByKey.set(key, (countByKey.get(key) || 0) + 1);
  }
  const tabs = tracks.map((t) => ({
    key: t.id,
    label: t.label,
    count: t.id === 'all' ? exams.length : (countByKey.get(t.id) || 0),
    isLed: t.id !== 'all' && ledKeys.has(t.id),
  }));
  const seen = new Set(tabs.map((t) => t.key));
  for (const ex of exams) {
    const g = resolveExamGroup(ex, teams, tracks);
    if (!seen.has(g.key)) {
      seen.add(g.key);
      tabs.push({
        key: g.key,
        label: g.label,
        count: countByKey.get(g.key) || 0,
        isLed: ledKeys.has(g.key),
      });
    }
  }
  for (const tid of center?.permissions?.ledTeamIds || []) {
    const key = resolveTeamGroupKey(tid, teams, tracks);
    if (key && !seen.has(key)) {
      seen.add(key);
      const team = teams.find((t) => t.id === tid);
      tabs.push({
        key,
        label: team?.name || tid,
        count: countByKey.get(key) || 0,
        isLed: true,
      });
    }
  }
  return tabs;
}

export function filterScoresExamsByGroup(center, groupKey) {
  const exams = center?.managedExams || [];
  if (!groupKey || groupKey === 'all') return exams;
  const teams = center?.teams || [];
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  return exams.filter((ex) => resolveExamGroup(ex, teams, tracks).key === groupKey);
}

export function resolveActiveScoresGroup(center, requestedExamId = '') {
  const tabs = buildScoresGroupTabs(center);
  const validKeys = new Set(tabs.map((t) => t.key));
  const teams = center?.teams || [];
  const tracks = center?.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;

  if (requestedExamId) {
    const target = (center?.managedExams || []).find((e) => e.id === requestedExamId);
    if (target) {
      const targetKey = resolveExamGroup(target, teams, tracks).key;
      if (state.scoresGroupFilter && validKeys.has(state.scoresGroupFilter)) {
        if (state.scoresGroupFilter === 'all' || state.scoresGroupFilter === targetKey) {
          return state.scoresGroupFilter;
        }
      }
      return validKeys.has(targetKey) ? targetKey : 'all';
    }
  }

  if (state.scoresGroupFilter && validKeys.has(state.scoresGroupFilter)) {
    return state.scoresGroupFilter;
  }

  // Group leaders default to their own led group; full-site admins default to 'all'.
  if (!center?.permissions?.canManageAll) {
    const ledKeys = (center?.permissions?.ledTeamIds || [])
      .map((tid) => resolveTeamGroupKey(tid, teams, tracks))
      .filter((k) => k && validKeys.has(k));
    if (ledKeys.length) {
      const withExams = ledKeys.find((k) => filterScoresExamsByGroup(center, k).length > 0);
      return withExams || ledKeys[0];
    }
  }
  return 'all';
}

export async function openApproval(selectedExamId = '', showHistory = false) {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'approval';
  const prevSelectedId = state.approvalCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('approval') : 'fade';
  state.view = 'approval';
  const targetHash = selectedExamId ? `#/approval/${encodeURIComponent(selectedExamId)}` : '#/approval';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.approvalCenter
    && (!selectedExamId || state.approvalData?.exam?.id === selectedExamId)
    && (!state.approvalData || state.approvalData.showHistory === showHistory),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderApproval(true);
    } else if (state.shellPermissions?.canAccessApproval) {
      const stage = mountWorkspaceShell('approval', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else if (app) {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/approval-center');
    if (seq !== state.navSeq) return;
    state.approvalCenter = center;
    state.shellPermissions = center.permissions;
    if (center.managedExams.length > 0) {
      let chosenId = selectedExamId || prevSelectedId || '';
      if (chosenId && !center.managedExams.some((e) => e.id === chosenId)) {
        toast('你无权审批该场考试，已切换至你负责的考试。');
        chosenId = '';
      }
      if (!chosenId) {
        const withPending = center.managedExams.find((e) => Number(e.stats?.pendingApproval || 0) > 0);
        chosenId = (withPending || center.managedExams[0]).id;
      }
      state.approvalCenter.selectedExamId = chosenId;
      const data = await api(`/${encodeURIComponent(chosenId)}/attempts${showHistory ? '?history=1' : ''}`);
      if (seq !== state.navSeq) return;
      state.approvalData = { ...data, showHistory };
    } else {
      if (selectedExamId) history.replaceState(null, '', '#/approval');
      state.approvalData = null;
    }
    const switchedExam = !switchingTab && Boolean(selectedExamId && prevSelectedId && selectedExamId !== prevSelectedId);
    renderApproval(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403 && app) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问考卷审批</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员和组长才能进入考卷审批。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => nav.openLobby());
      return;
    }
    throw err;
  }
}

export async function openGrading(selectedExamId = '') {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'grading';
  const prevSelectedId = state.gradingCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('grading') : 'fade';
  state.view = 'grading';
  const targetHash = selectedExamId ? `#/grading/${encodeURIComponent(selectedExamId)}` : '#/grading';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.gradingCenter
    && (!selectedExamId || state.gradingData?.exam?.id === selectedExamId),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderGrading(true);
    } else if (state.shellPermissions?.canAccessGrading) {
      const stage = mountWorkspaceShell('grading', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else if (app) {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/grading-center');
    if (seq !== state.navSeq) return;
    state.gradingCenter = center;
    const openCount = (center.myGradingTasks || []).filter((t) => t.status === 'open').length;
    state.shellPermissions = center.permissions || {
      canAccessAuthor: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessScores: false,
      approvalPendingCount: 0,
      gradingPendingCount: openCount,
    };
    if (center.roleMode === 'manager' && center.managedExams.length > 0) {
      let chosenId = selectedExamId || prevSelectedId || '';
      if (chosenId && !center.managedExams.some((e) => e.id === chosenId)) {
        toast('你无权管理该场考试的阅卷，已切换至你负责的考试。');
        chosenId = '';
      }
      if (!chosenId) {
        const withUngraded = center.managedExams.find((e) => Number(e.stats?.ungradedApproved || 0) > 0 || Number(e.stats?.approved || 0) > 0);
        chosenId = (withUngraded || center.managedExams[0]).id;
      }
      state.gradingCenter.selectedExamId = chosenId;
      const [attemptsData, assignmentsData] = await Promise.all([
        api(`/${encodeURIComponent(chosenId)}/attempts`),
        api(`/${encodeURIComponent(chosenId)}/grading-assignments`),
      ]);
      if (seq !== state.navSeq) return;
      state.gradingData = { ...attemptsData, assignmentsData };
    } else {
      if (selectedExamId) history.replaceState(null, '', '#/grading');
      state.gradingData = null;
    }
    const switchedExam = !switchingTab && Boolean(selectedExamId && prevSelectedId && selectedExamId !== prevSelectedId);
    renderGrading(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403 && app) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问阅卷中心</strong></p>
          <p class="exam-muted">${esc(err.message || '在组长下发阅卷任务前，只有管理员和组长才能进入阅卷中心。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => nav.openLobby());
      return;
    }
    throw err;
  }
}

export async function openScores(selectedExamId = '', { groupKey = null } = {}) {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  if (groupKey !== null) {
    state.scoresGroupFilter = groupKey;
  }
  const switchingTab = state.view !== 'scores';
  const prevSelectedId = state.scoresCenter?.selectedExamId || '';
  state.stageDir = switchingTab ? computeStageDir('scores') : 'fade';
  state.view = 'scores';
  const targetHash = selectedExamId ? `#/scores/${encodeURIComponent(selectedExamId)}` : '#/scores';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const canPaintCached = Boolean(
    state.scoresCenter
    && (!selectedExamId || state.scoresData?.exam?.id === selectedExamId),
  );
  if (switchingTab) {
    if (canPaintCached) {
      renderScores(true);
    } else if (state.shellPermissions?.canAccessScores ?? state.shellPermissions?.canManageAny) {
      const stage = mountWorkspaceShell('scores', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else if (app) {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/scores-center');
    if (seq !== state.navSeq) return;
    state.scoresCenter = center;
    state.shellPermissions = center.permissions;
    const explicitMissing = Boolean(selectedExamId && !center.managedExams.some((e) => e.id === selectedExamId));
    if (explicitMissing) {
      toast('你无权查看该场考试的成绩汇总，已切换至你负责的考试。');
    }
    const effectiveSelected = explicitMissing ? '' : selectedExamId;
    state.scoresGroupFilter = resolveActiveScoresGroup(center, effectiveSelected);
    const filteredExams = filterScoresExamsByGroup(center, state.scoresGroupFilter);

    if (filteredExams.length > 0) {
      let chosenId = effectiveSelected || prevSelectedId || '';
      if (chosenId && !filteredExams.some((e) => e.id === chosenId)) {
        chosenId = '';
      }
      if (!chosenId) {
        const withApproved = filteredExams.find((e) => Number(e.stats?.approved || 0) > 0);
        chosenId = (withApproved || filteredExams[0]).id;
      }
      state.scoresCenter.selectedExamId = chosenId;
      const nextHash = `#/scores/${encodeURIComponent(chosenId)}`;
      if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
      const attemptsData = await api(`/${encodeURIComponent(chosenId)}/attempts`);
      if (seq !== state.navSeq) return;
      state.scoresData = attemptsData;
    } else {
      state.scoresCenter.selectedExamId = '';
      if (location.hash !== '#/scores') history.replaceState(null, '', '#/scores');
      state.scoresData = null;
    }
    const switchedExam = !switchingTab && Boolean(effectiveSelected && prevSelectedId && effectiveSelected !== prevSelectedId);
    renderScores(!canPaintCached || switchedExam);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403 && app) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问成绩汇总</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员和组长才能进入成绩汇总。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => nav.openLobby());
      return;
    }
    throw err;
  }
}

export async function openGrade(examId, attemptId, returnTo = 'scores') {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'grade';
  state.gradeReturnTo = returnTo;
  history.replaceState(null, '', `#/grade/${encodeURIComponent(examId)}/${encodeURIComponent(attemptId)}`);
  if (app) app.innerHTML = '<p class="exam-loading" role="status">正在载入考生答卷详情…</p>';
  try {
    const data = await api(`/${encodeURIComponent(examId)}/attempts/${encodeURIComponent(attemptId)}/detail`);
    if (seq !== state.navSeq) return;
    state.grade = data;
    nav.render();
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403 && app) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无权访问考生答卷详情</strong></p>
          <p class="exam-muted">${esc(err.message || '只有管理员或本组组长可以查看整卷详情。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => nav.openLobby());
      return;
    }
    throw err;
  }
}

export async function openGradingTask(assignmentId) {
  const app = getAppEl();
  ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'gradingTask';
  history.replaceState(null, '', `#/grading-task/${encodeURIComponent(assignmentId)}`);
  if (app) app.innerHTML = '<p class="exam-loading" role="status">正在载入在线阅卷工作台…</p>';
  try {
    const data = await api(`/grading-tasks/${encodeURIComponent(assignmentId)}`);
    if (state.gradingTaskId !== assignmentId) {
      state.gradingTaskId = assignmentId;
      state.gradingDrafts = {};
    }
    state.gradingTask = data;
    state.gradingGroupBy = data.assignment?.mode === 'by_attempt' ? 'attempt' : 'question';
    nav.render();
  } catch (err) {
    if ((err.status === 403 || err.status === 410 || err.status === 404) && app) {
      app.innerHTML = `
        <div class="exam-empty">
          <p><strong>无法进入该阅卷工作台</strong></p>
          <p class="exam-muted">${esc(err.message || '该阅卷任务不存在、已被撤回或未分配给你。')}</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
        </div>
      `;
      app.querySelector('#exam-denied-back')?.addEventListener('click', () => nav.openLobby());
      return;
    }
    throw err;
  }
}

export function renderMyGradingTasksSection(myGradingTasks, { title = '分配给我的阅卷任务' } = {}) {
  if (!myGradingTasks?.length) return '';
  const openCount = myGradingTasks.filter((t) => t.status === 'open').length;
  return `
    <section class="exam-my-grading-box">
      <div class="exam-my-grading-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}${esc(title)}</strong>
          ${openCount > 0
            ? `<span class="exam-badge tone-amber">${openCount} 项待完成</span>`
            : `<span class="exam-badge tone-green">全部已完成</span>`}
        </div>
        <a class="exam-btn exam-btn-sm" href="/tasks/">前往任务中心查看全部</a>
      </div>
      <div class="exam-my-grading-list">
        ${myGradingTasks.map((t, idx) => {
          const mMeta = GRADING_MODE_META[t.mode] || { label: t.modeLabel || t.mode, tone: 'muted' };
          const pct = t.totalCount > 0 ? Math.round((t.completedCount / t.totalCount) * 100) : 0;
          return `
            <article class="exam-grading-task-card exam-stagger-item" style="--ex-idx:${idx}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
                <strong style="font-size:14px;line-height:1.38">${esc(t.title)}</strong>
                <span class="exam-badge tone-${t.status === 'completed' ? 'green' : 'amber'}">${t.status === 'completed' ? '已完成' : '待阅卷'}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                <span class="exam-badge">${t.attemptCount} 份卷 · ${t.questionCount} 道题</span>
                ${t.taskNumber ? `<a class="exam-badge tone-blue" href="${esc(t.taskUrl)}">任务 #${t.taskNumber}</a>` : ''}
              </div>
              <div class="exam-muted" style="font-size:12px">
                派发人：${esc(t.assignedByName)} · 进度：<strong>${t.completedCount} / ${t.totalCount}</strong> 项${t.dueDate ? ` · DDL：${esc(t.dueDate)} ${esc(t.dueTime || '')}` : ''}
              </div>
              <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:2px">
                <button type="button" class="exam-btn exam-btn-sm ${t.status === 'completed' ? '' : 'exam-btn-blue'}" data-open-grading-task="${esc(t.id)}">${t.status === 'completed' ? '查看 / 复核评分' : '进入阅卷工作台 →'}</button>
              </div>
            </article>
          `;
        }).join('')}
      </div>
    </section>
  `;
}

// ---------------------------------------------------------------------------
// View 5A: Exam Approval Center (考卷审批 — STRICTLY Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
export function renderApproval(animate = true) {
  const app = getAppEl();
  const center = state.approvalCenter;
  if (!center) return openApproval();
  if (!app) return;

  const managedExams = center.managedExams || [];
  const data = state.approvalData;

  if (!managedExams.length || !data) {
    const stage = mountWorkspaceShell('approval', center.permissions, '');
    setStageContent(stage, `
      <div class="exam-empty">
        <p><strong>暂无可审批的考试</strong></p>
        <p class="exam-muted">你负责的分组目前还没有已创建的考试。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页创建考试</button>
      </div>
    `, animate);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => nav.openLobby());
    return;
  }

  const { exam, attempts, showHistory } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const count = (fn) => activeOnly.filter(fn).length;
  const pendingApprovalAttempts = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status) && (a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none'));
  const pendingApprovalCount = pendingApprovalAttempts.length;
  const approvedCount = count((a) => ['submitted', 'terminated_violation'].includes(a.status) && a.reviewStatus === 'approved');
  const inProgressCount = count((a) => a.status === 'written' || a.status === 'practical');

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-approval-refresh">${icon('sync')}刷新</button>
    ${pendingApprovalCount > 0 ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-approve-all">${icon('check')}一键审批全部待审 (${pendingApprovalCount})</button>` : ''}
    ${exam.hasSourcePaper ? `<button type="button" class="exam-btn exam-btn-sm" data-open-paper="${esc(exam.paperId)}">${icon('pencil')}编辑源试卷</button>` : ''}
  `;

  const stage = mountWorkspaceShell('approval', center.permissions, actionsHtml);
  const stageHtml = `
    <div class="exam-selector-bar" role="group" aria-label="选择要审批的考试">
      <span class="exam-selector-label">选择考试</span>
      ${managedExams.map((ex) => {
        const selected = ex.id === exam.id;
        const pend = Number(ex.stats?.pendingApproval || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-approval-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
            <span>${esc(ex.title)}</span>
            <span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>
            ${pend > 0 ? `<span class="exam-badge tone-amber">待审 ${pend}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-kpi-row">
      <div class="exam-kpi"><span class="exam-muted">当前参考人数</span><strong>${activeOnly.length}</strong></div>
      <div class="exam-kpi"><span class="exam-muted">考试进行中（笔试 / 实机）</span><strong>${inProgressCount} <span class="exam-muted" style="font-size:12px;font-weight:400">(${count((a) => a.status === 'written')} / ${count((a) => a.status === 'practical')})</span></strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">已交卷（含切屏）</span><strong>${count((a) => ['submitted', 'terminated_violation'].includes(a.status))}</strong></div>
      <div class="exam-kpi tone-amber"><span class="exam-muted">待组长审批</span><strong>${pendingApprovalCount}</strong></div>
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批通过</span><strong>${approvedCount}</strong></div>
    </div>

    ${approvedCount > 0 ? `
      <div class="exam-handoff-banner tone-green">
        <span><strong>审批进度：</strong>本场考试已有 <strong>${approvedCount}</strong> 份考卷审批通过${pendingApprovalCount > 0 ? `（另有 ${pendingApprovalCount} 份待审）` : ''}，可前往「阅卷中心」下发阅卷任务给组员。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-goto-grading">${icon('tasklist')}前往阅卷中心派发任务 →</button>
      </div>
    ` : `
      <div class="exam-handoff-banner tone-blue">
        <span><strong>考卷审批说明：</strong>考生交卷后进入待审批状态，组长核验违纪记录与实机附件无异常后点击<strong>「审批通过」</strong>，即可在「阅卷中心」分配给组员改卷。</span>
      </div>
    `}

    <div style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <label class="exam-check"><input type="checkbox" id="exam-show-history" ${showHistory ? 'checked' : ''}>显示已重置的历史作答记录</label>
      <span class="exam-muted">本卷满分 ${exam.totalPoints} 分</span>
    </div>

    <div class="exam-table-wrap">
      <table class="exam-table">
        <thead>
          <tr>
            <th>考生</th>
            <th>考试状态</th>
            <th>违纪与实机附件</th>
            <th>客观自动分</th>
            <th>审批状态</th>
            <th>审批与监考操作</th>
          </tr>
        </thead>
        <tbody>
          ${attempts.length ? attempts.map((a) => {
            const meta = ATTEMPT_STATUS_META[a.status] || { label: a.status, tone: 'muted' };
            const isTerminal = ['submitted', 'terminated_violation'].includes(a.status);
            const revKey = isTerminal ? (a.reviewStatus || 'pending_approval') : 'none';
            const revMeta = REVIEW_STATUS_META[revKey] || REVIEW_STATUS_META.none;
            return `
              <tr style="${a.isActive ? '' : 'opacity:0.58'}">
                <td>
                  <strong>${esc(a.candidate.name)}</strong>
                  <div class="exam-muted" style="font-size:12px">@${esc(a.candidate.username)}${a.attemptNumber > 1 ? ` · 第 ${a.attemptNumber} 次` : ''}${!a.isActive ? '（已重置）' : ''}</div>
                </td>
                <td>
                  <span class="exam-badge tone-${meta.tone}">${esc(meta.label)}</span>
                  <div class="exam-muted" style="font-size:11px;margin-top:3px">${a.submittedAt ? `交卷 ${formatDateTime(a.submittedAt)}` : (a.writtenSubmittedAt ? `笔试冻结 ${formatDateTime(a.writtenSubmittedAt)}` : '')}</div>
                </td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
                    ${a.violationCount > 0 ? `<span class="exam-badge tone-red">违纪 ${a.violationCount} 次</span>` : '<span class="exam-muted">无违纪</span>'}
                    ${a.fileCount > 0 ? `<span class="exam-badge tone-blue">${a.fileCount} 附件</span>` : ''}
                  </div>
                  ${a.terminatedReason ? `<div class="exam-muted" style="font-size:11px;margin-top:2px">${esc(a.terminatedReason)}</div>` : ''}
                </td>
                <td style="font-variant-numeric:tabular-nums"><strong>${a.autoScore}</strong> <span class="exam-muted">/ ${exam.totalPoints}</span></td>
                <td>
                  <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">
                    <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
                    ${a.reviewApproverName ? `<span class="exam-muted" style="font-size:11px">${esc(a.reviewApproverName)}${a.reviewNote ? `：${esc(a.reviewNote)}` : ''}</span>` : ''}
                  </div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    ${a.isActive && isTerminal && revKey !== 'approved' ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-approve-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">审批通过</button>` : ''}
                    ${a.isActive && isTerminal && revKey !== 'rejected' ? `<button type="button" class="exam-btn exam-btn-sm" data-reject-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">驳回</button>` : ''}
                    <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-inspect-attempt="${esc(a.id)}">查看答卷</button>
                    <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(a.id)}/files.zip" download>ZIP</a>
                    ${a.isActive ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-reset-attempt="${esc(a.id)}" data-candidate-name="${esc(a.candidate.name)}">重置重考</button>` : ''}
                  </div>
                </td>
              </tr>
            `;
          }).join('') : '<tr><td colspan="6" style="text-align:center;padding:36px" class="exam-muted">暂无考生参加本场考试。</td></tr>'}
        </tbody>
      </table>
    </div>
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelector('#exam-approval-refresh')?.addEventListener('click', () => openApproval(exam.id, showHistory));
  app.querySelector('[data-open-paper]')?.addEventListener('click', (e) => nav.openBuilder(e.currentTarget.dataset.openPaper));
  stage.querySelector('#exam-goto-grading')?.addEventListener('click', () => openGrading(exam.id));
  stage.querySelectorAll('[data-switch-approval-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchApprovalExam !== exam.id) {
        void openApproval(btn.dataset.switchApprovalExam, false);
      }
    };
  });
  stage.querySelector('#exam-show-history')?.addEventListener('change', (e) => openApproval(exam.id, e.target.checked));

  app.querySelector('#exam-approve-all')?.addEventListener('click', () => {
    openConfirmModal({
      title: `一键审批全部 ${pendingApprovalCount} 份待审考卷？`,
      messageHtml: `
        <p style="margin-bottom:8px">审批通过后，这 <strong>${pendingApprovalCount}</strong> 份已交卷的考卷即可在「阅卷中心」下发阅卷任务。</p>
        <div class="exam-field">
          <label>审批备注（选填）</label>
          <input class="exam-input" id="exam-batch-approve-note" placeholder="例如：考场纪律核验正常，准予阅卷">
        </div>
      `,
      confirmText: '全部审批通过',
      confirmClass: 'exam-btn-primary',
      async onConfirm() {
        const note = getModalRootEl()?.querySelector('#exam-batch-approve-note')?.value || '';
        const res = await api(`/${encodeURIComponent(exam.id)}/attempts/approve-batch`, {
          method: 'POST',
          data: { attemptIds: pendingApprovalAttempts.map((a) => a.id), note },
        });
        toast(`已批量审批通过 ${res.approvedCount} 份考卷！现在可前往「阅卷中心」派发阅卷任务。`);
        await openApproval(exam.id, showHistory);
      },
    });
  });

  stage.querySelectorAll('[data-approve-attempt]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.approveAttempt)}/approve`, {
          method: 'POST',
          data: { decision: 'approved' },
        });
        toast(`已审批通过「${btn.dataset.candidateName}」的考卷`);
        await openApproval(exam.id, showHistory);
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });

  stage.querySelectorAll('[data-reject-attempt]').forEach((btn) => {
    btn.onclick = () => {
      openConfirmModal({
        title: `驳回考生「${btn.dataset.candidateName}」的考卷？`,
        messageHtml: `
          <p style="margin-bottom:8px">驳回后该考卷将无法下发阅卷任务（若已包含在未完成的阅卷任务中将自动移出）；如需让该考生重考，可随后点击「重置重考」。</p>
          <div class="exam-field">
            <label>驳回原因（选填）</label>
            <input class="exam-input" id="exam-reject-note" placeholder="例如：疑似违纪待核实 / 文件提交损坏需重考">
          </div>
        `,
        confirmText: '确认驳回',
        confirmClass: 'exam-btn-danger',
        async onConfirm() {
          const note = getModalRootEl()?.querySelector('#exam-reject-note')?.value || '';
          await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.rejectAttempt)}/approve`, {
            method: 'POST',
            data: { decision: 'rejected', note },
          });
          toast(`已驳回「${btn.dataset.candidateName}」的考卷`);
          await openApproval(exam.id, showHistory);
        },
      });
    };
  });

  stage.querySelectorAll('[data-inspect-attempt]').forEach((btn) => {
    btn.onclick = () => openGrade(exam.id, btn.dataset.inspectAttempt, 'approval');
  });
  stage.querySelectorAll('[data-reset-attempt]').forEach((btn) => {
    btn.onclick = () => openConfirmModal({
      title: `重置考生「${btn.dataset.candidateName}」的考卷？`,
      messageHtml: '<p>原考卷将归档保留在历史记录中，该考生可以立即重新开始本场考试（适用于误触切屏或设备故障）。</p>',
      confirmText: '确认重置',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(btn.dataset.resetAttempt)}/reset`, { method: 'POST', data: {} });
        toast('已重置，该考生现在可以重新开考');
        await openApproval(exam.id, showHistory);
      },
    });
  });
}

// ---------------------------------------------------------------------------
// View 5B: Grading Center (阅卷中心 — Admin/Leaders manage & dispatch; Graders see own tasks ONLY)
// ---------------------------------------------------------------------------
export function renderGrading(animate = true) {
  const app = getAppEl();
  const center = state.gradingCenter;
  if (!center) return openGrading();
  if (!app) return;

  const myTasks = center.myGradingTasks || [];

  // Regular member who unlocked this tab ONLY via leader-dispatched grading tasks:
  // strictly show ONLY their own assigned grading tasks (never any approval or dispatch controls!).
  if (center.roleMode !== 'manager') {
    const openCount = myTasks.filter((t) => t.status === 'open').length;
    const graderPerms = {
      canAccessAuthor: false,
      canAccessApproval: false,
      canAccessGrading: true,
      canAccessScores: false,
      approvalPendingCount: 0,
      gradingPendingCount: openCount,
    };
    const actionsHtml = `
      <button type="button" class="exam-btn exam-btn-sm" id="exam-grading-refresh">${icon('sync')}刷新</button>
      <a class="exam-btn exam-btn-sm" href="/tasks/">前往任务中心</a>
    `;
    const stage = mountWorkspaceShell('grading', graderPerms, actionsHtml);
    setStageContent(stage, myTasks.length
      ? renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })
      : `<div class="exam-empty"><p>当前暂无待处理的阅卷任务。</p></div>`, animate);
    app.querySelector('#exam-grading-refresh')?.addEventListener('click', () => openGrading());
    stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
      btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
    });
    return;
  }

  const managedExams = center.managedExams || [];
  const data = state.gradingData;

  if (!managedExams.length || !data) {
    const stage = mountWorkspaceShell('grading', center.permissions, '');
    setStageContent(stage, `
      ${renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })}
      <div class="exam-empty">
        <p><strong>暂无可管理的阅卷记录</strong></p>
        <p class="exam-muted">创建考试并在「考卷审批」通过考生答卷后，可在此派发阅卷任务并汇总成绩。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页</button>
      </div>
    `, animate);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => nav.openLobby());
    stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
      btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
    });
    return;
  }

  const { exam, attempts, assignmentsData } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const terminalOnly = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status));
  const pendingApprovalCount = terminalOnly.filter((a) => a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none').length;
  const approvedAttempts = terminalOnly.filter((a) => a.reviewStatus === 'approved');
  const gradedCount = approvedAttempts.filter((a) => a.gradingStatus === 'graded').length;
  const ungradedApprovedCount = approvedAttempts.filter((a) => a.gradingStatus === 'pending').length;
  const assignments = assignmentsData?.assignments || [];
  const totalAssignedItems = assignments.reduce((acc, a) => acc + Number(a.totalCount || 0), 0);
  const completedAssignedItems = assignments.reduce((acc, a) => acc + Number(a.completedCount || 0), 0);

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-grading-refresh">${icon('sync')}刷新</button>
    <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-dispatch-grading">${icon('people')}下发阅卷任务${approvedAttempts.length > 0 ? ` (${approvedAttempts.length} 份已审)` : ''}</button>
  `;

  const stage = mountWorkspaceShell('grading', center.permissions, actionsHtml);
  const stageHtml = `
    ${renderMyGradingTasksSection(myTasks, { title: '分配给我的阅卷任务' })}

    <div class="exam-selector-bar" role="group" aria-label="选择要阅卷管理的考试">
      <span class="exam-selector-label">选择考试</span>
      ${managedExams.map((ex) => {
        const selected = ex.id === exam.id;
        const ungraded = Number(ex.stats?.ungradedApproved || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-grading-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
            <span>${esc(ex.title)}</span>
            <span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>
            ${ungraded > 0 ? `<span class="exam-badge tone-blue">待阅 ${ungraded}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-kpi-row">
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批可阅卷</span><strong>${approvedAttempts.length}</strong></div>
      <div class="exam-kpi tone-purple"><span class="exam-muted">已下发阅卷任务</span><strong>${assignments.length}</strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">任务批改项进度</span><strong>${completedAssignedItems} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${totalAssignedItems}</span></strong></div>
      <button type="button" class="exam-kpi tone-green is-clickable" id="exam-kpi-goto-scores" title="前往成绩汇总查看排名与导出">
        <span class="exam-muted">已完成评卷（查看成绩 →）</span>
        <strong>${gradedCount} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${approvedAttempts.length}</span></strong>
      </button>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="exam-kpi tone-amber is-clickable" id="exam-kpi-goto-approval" title="点击前往考卷审批">
          <span class="exam-muted">待审批（需先审批 →）</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="exam-kpi"><span class="exam-muted">待阅已审考卷</span><strong>${ungradedApprovedCount}</strong></div>`}
    </div>

    ${approvedAttempts.length === 0 ? `
      <div class="exam-handoff-banner tone-amber">
        <span><strong>当前暂无已审批考卷：</strong>需先由组长在「考卷审批」页核验并通过考卷${pendingApprovalCount > 0 ? `（当前有 ${pendingApprovalCount} 份待审批）` : ''}，之后即可在此灵活下发阅卷任务给组员。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-goto-approval-from-grading">${icon('shield-check')}前往考卷审批 →</button>
      </div>
    ` : `
      <div class="exam-handoff-banner tone-blue">
        <span><strong>阅卷进度提示：</strong>全部评卷结果与排名汇总已独立收口至「成绩汇总」页，可随时查看总分排名、逐份复核或导出 CSV / ZIP。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-goto-scores-from-grading">${icon('graph')}前往成绩汇总 →</button>
      </div>
    `}

    <section class="exam-panel">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('tasklist')}已下发的阅卷任务（${assignments.length}）</strong>
          <span class="exam-muted">支持按题 / 按卷 / 混合精确指定，派发后自动进入组员「任务」与「通知」</span>
        </div>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-dispatch-grading-2">${icon('plus')}下发新阅卷任务</button>
      </div>
      <div class="exam-panel-body">
        ${assignments.length ? `
          <div class="exam-table-wrap">
            <table class="exam-table">
              <thead>
                <tr>
                  <th>阅卷任务</th>
                  <th>阅卷人</th>
                  <th>分配方式与范围</th>
                  <th>进度 / DDL</th>
                  <th>关联任务</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${assignments.map((asgn) => {
                  const mMeta = GRADING_MODE_META[asgn.mode] || { label: asgn.modeLabel || asgn.mode, tone: 'muted' };
                  const pct = asgn.totalCount > 0 ? Math.round((asgn.completedCount / asgn.totalCount) * 100) : 0;
                  const candSummary = asgn.candidateNames.slice(0, 4).join('、') + (asgn.candidateNames.length > 4 ? ` 等${asgn.candidateNames.length}人` : '');
                  const qSummary = asgn.questionTitles.slice(0, 3).join('、') + (asgn.questionTitles.length > 3 ? ` 等${asgn.questionTitles.length}题` : '');
                  return `
                    <tr>
                      <td>
                        <strong>${esc(asgn.title)}</strong>
                        ${asgn.note ? `<div class="exam-muted" style="font-size:12px">备注：${esc(asgn.note)}</div>` : ''}
                      </td>
                      <td>
                        <strong>${esc(asgn.assigneeName)}</strong>
                        <div class="exam-muted" style="font-size:11px">派发人：${esc(asgn.assignedByName)}</div>
                      </td>
                      <td>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:3px">
                          <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
                          <span class="exam-badge">${asgn.attemptCount} 份卷 · ${asgn.questionCount} 道题 · ${asgn.totalCount} 项</span>
                        </div>
                        <div class="exam-muted" style="font-size:12px">考生：${esc(candSummary)}</div>
                        <div class="exam-muted" style="font-size:12px">题目：${esc(qSummary)}</div>
                      </td>
                      <td style="min-width:150px">
                        <div style="font-size:12px;margin-bottom:4px;font-variant-numeric:tabular-nums"><strong>${asgn.completedCount} / ${asgn.totalCount}</strong> (${pct}%)</div>
                        <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
                        ${asgn.dueDate ? `<div class="exam-muted" style="font-size:11px;margin-top:4px">DDL：${esc(asgn.dueDate)} ${esc(asgn.dueTime || '')}</div>` : ''}
                      </td>
                      <td>
                        ${asgn.taskNumber ? `<a class="exam-btn exam-btn-sm" href="${esc(asgn.taskUrl)}">任务 #${asgn.taskNumber}</a>` : '<span class="exam-muted">—</span>'}
                      </td>
                      <td>
                        <span class="exam-badge tone-${asgn.status === 'completed' ? 'green' : 'amber'}">${asgn.status === 'completed' ? '已完成' : '阅卷中'}</span>
                      </td>
                      <td>
                        <div style="display:flex;gap:6px;flex-wrap:wrap">
                          <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-open-grading-task="${esc(asgn.id)}">查看工作台</button>
                          <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-cancel-assign="${esc(asgn.id)}" data-assign-title="${esc(asgn.title)}">撤回</button>
                        </div>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<p class="exam-muted">尚未下发阅卷任务。点击右上角「下发阅卷任务」即可指定组员按题、按卷或混合批改。</p>`}
      </div>
    </section>
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelector('#exam-grading-refresh')?.addEventListener('click', () => openGrading(exam.id));
  const openDispatch = () => showDispatchGradingModal(exam, assignmentsData);
  app.querySelector('#exam-dispatch-grading')?.addEventListener('click', openDispatch);
  stage.querySelector('#exam-dispatch-grading-2')?.addEventListener('click', openDispatch);
  stage.querySelector('#exam-kpi-goto-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-goto-approval-from-grading')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-kpi-goto-scores')?.addEventListener('click', () => openScores(exam.id));
  stage.querySelector('#exam-goto-scores-from-grading')?.addEventListener('click', () => openScores(exam.id));
  stage.querySelectorAll('[data-switch-grading-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchGradingExam !== exam.id) {
        void openGrading(btn.dataset.switchGradingExam);
      }
    };
  });
  stage.querySelectorAll('[data-open-grading-task]').forEach((btn) => {
    btn.onclick = () => openGradingTask(btn.dataset.openGradingTask);
  });
  stage.querySelectorAll('[data-cancel-assign]').forEach((btn) => {
    btn.onclick = () => openConfirmModal({
      title: `撤回阅卷任务？`,
      messageHtml: `<p>确认撤回「<strong>${esc(btn.dataset.assignTitle)}</strong>」？关联的「任务」记录将被移除并通知对应组员（已保存的题目得分会保留）。</p>`,
      confirmText: '确认撤回',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(exam.id)}/grading-assignments/${encodeURIComponent(btn.dataset.cancelAssign)}`, { method: 'DELETE' });
        toast('已撤回该阅卷任务');
        await openGrading(exam.id);
      },
    });
  });
}

// ---------------------------------------------------------------------------
// View 5C: Scores Summary Center (成绩汇总 — STRICTLY Admin & Group Leaders ONLY)
// ---------------------------------------------------------------------------
export function renderScores(animate = true) {
  const app = getAppEl();
  const center = state.scoresCenter;
  if (!center) return openScores();
  if (!app) return;

  const managedExams = center.managedExams || [];
  const teams = center.teams || [];
  const tracks = center.tracks?.length ? center.tracks : DEFAULT_SCORE_TRACKS;
  const groupTabs = buildScoresGroupTabs(center);
  const activeGroup = state.scoresGroupFilter || resolveActiveScoresGroup(center);
  const activeGroupMeta = groupTabs.find((g) => g.key === activeGroup) || { key: 'all', label: '全部', count: managedExams.length };
  const filteredExams = filterScoresExamsByGroup(center, activeGroup);
  const data = state.scoresData;

  const groupBarHtml = `
    <div class="exam-scores-group-bar" role="group" aria-label="按考试组别分组筛选">
      <span class="exam-selector-label">考试组别</span>
      <div class="exam-scores-group-pills">
        ${groupTabs.map((g) => `
          <button type="button" class="exam-pill" data-scores-group="${esc(g.key)}" aria-pressed="${String(activeGroup === g.key)}">
            <span>${esc(g.label)}</span>
            ${g.count > 0 ? `<span class="exam-pill-count">${g.count}</span>` : ''}
            ${g.isLed && !center.permissions?.canManageAll ? `<span class="exam-pill-led">本组</span>` : ''}
          </button>
        `).join('')}
      </div>
    </div>
  `;

  const bindGroupBarEvents = (stage) => {
    stage.querySelectorAll('[data-scores-group]').forEach((btn) => {
      btn.onclick = () => {
        const nextGroup = btn.dataset.scoresGroup;
        if (nextGroup === activeGroup) return;
        state.scoresGroupFilter = nextGroup;
        const nextFiltered = filterScoresExamsByGroup(center, nextGroup);
        if (!nextFiltered.length) {
          state.scoresCenter.selectedExamId = '';
          state.scoresData = null;
          if (location.hash !== '#/scores') history.replaceState(null, '', '#/scores');
          renderScores(false);
          return;
        }
        if (state.scoresData?.exam?.id && nextFiltered.some((e) => e.id === state.scoresData.exam.id)) {
          state.scoresCenter.selectedExamId = state.scoresData.exam.id;
          renderScores(false);
          return;
        }
        const best = nextFiltered.find((e) => Number(e.stats?.approved || 0) > 0) || nextFiltered[0];
        void openScores(best.id, { groupKey: nextGroup });
      };
    });
  };

  if (!managedExams.length) {
    const stage = mountWorkspaceShell('scores', center.permissions, '');
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="exam-empty">
        <p><strong>暂无可汇总成绩的考试</strong></p>
        <p class="exam-muted">发布考试并在「考卷审批」通过考生答卷后，可在此按组别查看总分排名、复核评卷并导出成绩表。</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-goto-publish">前往考试发布页</button>
      </div>
    `, animate);
    bindGroupBarEvents(stage);
    stage.querySelector('#exam-goto-publish')?.addEventListener('click', () => nav.openLobby());
    return;
  }

  if (!filteredExams.length || !data || !filteredExams.some((e) => e.id === data.exam?.id)) {
    const stage = mountWorkspaceShell('scores', center.permissions, `<button type="button" class="exam-btn exam-btn-sm" id="exam-scores-refresh">${icon('sync')}刷新</button>`);
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="exam-empty">
        <p><strong>「${esc(activeGroupMeta.label)}」暂无可汇总成绩的考试</strong></p>
        <p class="exam-muted">${center.permissions?.canManageAll ? '当前组别下尚未发布考试，可切换其他组别或查看全部组别成绩。' : '当前仅展示你负责组别的考试成绩，可切换至你负责的组别或查看全部。'}</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-scores-show-all">查看全部可管理考试 (${managedExams.length})</button>
      </div>
    `, animate);
    bindGroupBarEvents(stage);
    app.querySelector('#exam-scores-refresh')?.addEventListener('click', () => openScores('', { groupKey: activeGroup }));
    stage.querySelector('#exam-scores-show-all')?.addEventListener('click', () => {
      const best = managedExams.find((e) => Number(e.stats?.approved || 0) > 0) || managedExams[0];
      void openScores(best?.id || '', { groupKey: 'all' });
    });
    return;
  }

  const { exam, attempts } = data;
  const activeOnly = attempts.filter((a) => a.isActive);
  const terminalOnly = activeOnly.filter((a) => ['submitted', 'terminated_violation'].includes(a.status));
  const pendingApprovalCount = terminalOnly.filter((a) => a.reviewStatus === 'pending_approval' || a.reviewStatus === 'none').length;
  const approvedAttempts = terminalOnly.filter((a) => a.reviewStatus === 'approved');
  const gradedAttempts = approvedAttempts.filter((a) => a.gradingStatus === 'graded');
  const ungradedApprovedCount = approvedAttempts.length - gradedAttempts.length;

  const scoresList = approvedAttempts.map((a) => Number(a.totalScore || 0));
  const avgScore = scoresList.length ? (scoresList.reduce((s, v) => s + v, 0) / scoresList.length).toFixed(1) : '—';
  const maxScore = scoresList.length ? Math.max(...scoresList) : '—';
  const minScore = scoresList.length ? Math.min(...scoresList) : '—';

  // Build grouped exam selector buckets in canonical tab order
  const bucketMap = new Map();
  for (const ex of filteredExams) {
    const g = resolveExamGroup(ex, teams, tracks);
    if (!bucketMap.has(g.key)) bucketMap.set(g.key, { key: g.key, label: g.label, exams: [] });
    bucketMap.get(g.key).exams.push(ex);
  }
  const tabOrder = new Map(groupTabs.map((t, i) => [t.key, i]));
  const groupedBuckets = [...bucketMap.values()].sort((a, b) => (
    (tabOrder.get(a.key) ?? 999) - (tabOrder.get(b.key) ?? 999)
  ));

  const renderExamSelectorButton = (ex, showGroupBadge) => {
    const selected = ex.id === exam.id;
    const appCnt = Number(ex.stats?.approved || 0);
    const ungraded = Number(ex.stats?.ungradedApproved || 0);
    const doneCnt = Math.max(0, appCnt - ungraded);
    return `
      <button type="button" class="exam-selector-btn" data-switch-scores-exam="${esc(ex.id)}" aria-pressed="${String(selected)}">
        <span>${esc(ex.title)}</span>
        ${showGroupBadge ? `<span class="exam-badge tone-purple">${esc(ex.trackLabel)}</span>` : ''}
        ${appCnt > 0 ? `<span class="exam-badge tone-green">已评 ${doneCnt}/${appCnt}</span>` : ''}
      </button>
    `;
  };

  const examSelectorHtml = activeGroup === 'all' && groupedBuckets.length > 1
    ? `
      <div class="exam-selector-groups" role="group" aria-label="按组别选择要查看成绩汇总的考试">
        ${groupedBuckets.map((bucket) => `
          <div class="exam-selector-group-row">
            <span class="exam-selector-group-tag">${esc(bucket.label)}<em>${bucket.exams.length}</em></span>
            <div class="exam-selector-group-items">
              ${bucket.exams.map((ex) => renderExamSelectorButton(ex, false)).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `
    : `
      <div class="exam-selector-bar" role="group" aria-label="选择要查看成绩汇总的考试">
        <span class="exam-selector-label">${activeGroup === 'all' ? '选择考试' : `${esc(activeGroupMeta.label)}考试`}</span>
        ${filteredExams.map((ex) => renderExamSelectorButton(ex, activeGroup === 'all')).join('')}
      </div>
    `;

  // Compute dense rank by totalScore desc among all approved attempts
  const rankById = new Map();
  const sortedForRank = [...approvedAttempts].sort((a, b) => (
    Number(b.totalScore || 0) - Number(a.totalScore || 0)
    || Number(b.autoScore || 0) - Number(a.autoScore || 0)
    || String(a.submittedAt || '').localeCompare(String(b.submittedAt || ''))
  ));
  let curRank = 0;
  let prevScore = null;
  sortedForRank.forEach((a, idx) => {
    const sc = Number(a.totalScore || 0);
    if (prevScore === null || sc < prevScore) {
      curRank = idx + 1;
      prevScore = sc;
    }
    rankById.set(a.id, curRank);
  });

  const buildRowsHtml = () => {
    const q = state.scoresQuery.trim().toLowerCase();
    let list = approvedAttempts.filter((a) => {
      if (state.scoresFilter === 'graded' && a.gradingStatus !== 'graded') return false;
      if (state.scoresFilter === 'pending' && a.gradingStatus === 'graded') return false;
      if (q) {
        const hay = `${a.candidate.name} ${a.candidate.username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (state.scoresSort === 'score_desc') {
      list.sort((a, b) => (
        Number(b.totalScore || 0) - Number(a.totalScore || 0)
        || Number(b.autoScore || 0) - Number(a.autoScore || 0)
        || String(a.submittedAt || '').localeCompare(String(b.submittedAt || ''))
      ));
    } else if (state.scoresSort === 'submitted_desc') {
      list.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
    } else if (state.scoresSort === 'name_asc') {
      list.sort((a, b) => String(a.candidate.name || '').localeCompare(String(b.candidate.name || ''), 'zh-CN'));
    }
    if (!list.length) {
      return `<tr><td colspan="7" style="text-align:center;padding:34px" class="exam-muted">${approvedAttempts.length ? '当前筛选条件下没有匹配的考生。' : '暂无已审批通过的考卷。'}</td></tr>`;
    }
    return list.map((a) => {
      const rank = rankById.get(a.id) || '—';
      const pct = exam.totalPoints > 0 ? Math.min(100, Math.max(0, Math.round((Number(a.totalScore || 0) / exam.totalPoints) * 100))) : 0;
      const rankCls = rank === 1 ? ' is-top1' : (rank === 2 ? ' is-top2' : (rank === 3 ? ' is-top3' : ''));
      return `
        <tr>
          <td><span class="exam-rank-pill${rankCls}">#${rank}</span></td>
          <td>
            <strong>${esc(a.candidate.name)}</strong>
            <div class="exam-muted" style="font-size:12px">@${esc(a.candidate.username)}${a.attemptNumber > 1 ? ` · 第 ${a.attemptNumber} 次` : ''}</div>
          </td>
          <td style="font-variant-numeric:tabular-nums">${a.autoScore}</td>
          <td style="font-variant-numeric:tabular-nums">${a.manualScore}</td>
          <td style="min-width:155px">
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:4px;font-variant-numeric:tabular-nums">
              <strong style="font-size:14px">${a.totalScore}</strong>
              <span class="exam-muted" style="font-size:11.5px">/ ${exam.totalPoints} (${pct}%)</span>
            </div>
            <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
          </td>
          <td>
            <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
              <span class="exam-badge ${a.gradingStatus === 'graded' ? 'tone-green' : 'tone-amber'}">${a.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
              ${a.reviewApproverName ? `<span class="exam-muted" style="font-size:11px">审批：${esc(a.reviewApproverName)}</span>` : ''}
            </div>
          </td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" data-grade-attempt="${esc(a.id)}">整卷评卷</button>
              <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(a.id)}/files.zip" download>实机 ZIP</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  };

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" id="exam-scores-refresh">${icon('sync')}刷新</button>
    <a class="exam-btn exam-btn-sm exam-btn-primary" href="/api/exams/${encodeURIComponent(exam.id)}/grades.csv" download>${icon('download')}导出成绩 CSV</a>
    <a class="exam-btn exam-btn-sm" href="/api/exams/${encodeURIComponent(exam.id)}/submissions.zip" download>${icon('download')}全员实机 ZIP</a>
  `;

  const stage = mountWorkspaceShell('scores', center.permissions, actionsHtml);
  const stageHtml = `
    ${groupBarHtml}
    ${examSelectorHtml}

    <div class="exam-kpi-row">
      <div class="exam-kpi tone-green"><span class="exam-muted">已审批考卷</span><strong>${approvedAttempts.length}</strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">已完成评卷</span><strong>${gradedAttempts.length} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${approvedAttempts.length}</span></strong></div>
      <div class="exam-kpi tone-blue"><span class="exam-muted">平均总分（满分 ${exam.totalPoints}）</span><strong>${avgScore}</strong></div>
      <div class="exam-kpi tone-purple"><span class="exam-muted">最高分 / 最低分</span><strong>${maxScore} <span class="exam-muted" style="font-size:13px;font-weight:500">/ ${minScore}</span></strong></div>
      ${pendingApprovalCount > 0 ? `
        <button type="button" class="exam-kpi tone-amber is-clickable" id="exam-scores-goto-approval" title="前往考卷审批">
          <span class="exam-muted">尚有待审批考卷 →</span>
          <strong>${pendingApprovalCount}</strong>
        </button>
      ` : `<div class="exam-kpi ${ungradedApprovedCount > 0 ? 'tone-amber' : 'tone-green'}"><span class="exam-muted">待完成评卷</span><strong>${ungradedApprovedCount}</strong></div>`}
    </div>

    ${approvedAttempts.length === 0 ? `
      <div class="exam-handoff-banner tone-amber">
        <span><strong>当前暂无可统计成绩：</strong>需先在「考卷审批」通过考卷${pendingApprovalCount > 0 ? `（当前有 ${pendingApprovalCount} 份待审）` : ''}，再在「阅卷中心」下发或完成评分。</span>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-scores-jump-approval">${icon('shield-check')}前往考卷审批 →</button>
      </div>
    ` : ''}

    <section class="exam-panel">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('graph')}成绩汇总与排名（${approvedAttempts.length}）</strong>
          <span class="exam-muted">满分 ${exam.totalPoints} 分 · 仅统计已审批通过的考卷，组长可直接点击「整卷评卷」复核打分</span>
        </div>
        <div class="exam-scores-toolbar">
          <div class="exam-scores-pills" role="group" aria-label="按阅卷状态筛选">
            <button type="button" class="exam-pill" data-scores-filter="all" aria-pressed="${String(state.scoresFilter === 'all')}">全部 (${approvedAttempts.length})</button>
            <button type="button" class="exam-pill" data-scores-filter="graded" aria-pressed="${String(state.scoresFilter === 'graded')}">已阅卷 (${gradedAttempts.length})</button>
            <button type="button" class="exam-pill" data-scores-filter="pending" aria-pressed="${String(state.scoresFilter === 'pending')}">待阅卷 (${ungradedApprovedCount})</button>
          </div>
          <select class="exam-select exam-scores-sort" id="exam-scores-sort" aria-label="排序方式">
            <option value="score_desc" ${state.scoresSort === 'score_desc' ? 'selected' : ''}>按总分从高到低</option>
            <option value="submitted_desc" ${state.scoresSort === 'submitted_desc' ? 'selected' : ''}>按交卷时间</option>
            <option value="name_asc" ${state.scoresSort === 'name_asc' ? 'selected' : ''}>按姓名排序</option>
          </select>
          <input type="search" class="exam-input exam-scores-search" id="exam-scores-search" value="${esc(state.scoresQuery)}" placeholder="搜索考生姓名 / 用户名…">
        </div>
      </div>
      <div class="exam-panel-body" style="padding:0">
        <div class="exam-table-wrap" style="border:0;border-radius:0;box-shadow:none">
          <table class="exam-table">
            <thead>
              <tr>
                <th>排名</th>
                <th>考生</th>
                <th>客观分</th>
                <th>主观分</th>
                <th>总分 / 得分率</th>
                <th>阅卷状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="exam-scores-tbody">
              ${buildRowsHtml()}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
  setStageContent(stage, stageHtml, animate);

  const bindRowButtons = () => {
    stage.querySelectorAll('[data-grade-attempt]').forEach((btn) => {
      btn.onclick = () => openGrade(exam.id, btn.dataset.gradeAttempt, 'scores');
    });
  };
  const refreshRowsOnly = () => {
    const tbody = stage.querySelector('#exam-scores-tbody');
    if (tbody) {
      tbody.innerHTML = buildRowsHtml();
      bindRowButtons();
    }
  };
  bindRowButtons();
  bindGroupBarEvents(stage);

  app.querySelector('#exam-scores-refresh')?.addEventListener('click', () => openScores(exam.id, { groupKey: activeGroup }));
  stage.querySelector('#exam-scores-goto-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelector('#exam-scores-jump-approval')?.addEventListener('click', () => openApproval(exam.id));
  stage.querySelectorAll('[data-switch-scores-exam]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchScoresExam !== exam.id) {
        void openScores(btn.dataset.switchScoresExam, { groupKey: activeGroup });
      }
    };
  });
  stage.querySelectorAll('[data-scores-filter]').forEach((btn) => {
    btn.onclick = () => {
      state.scoresFilter = btn.dataset.scoresFilter;
      stage.querySelectorAll('[data-scores-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.scoresFilter === state.scoresFilter)));
      refreshRowsOnly();
    };
  });
  stage.querySelector('#exam-scores-sort')?.addEventListener('change', (e) => {
    state.scoresSort = e.target.value;
    refreshRowsOnly();
  });
  stage.querySelector('#exam-scores-search')?.addEventListener('input', (e) => {
    state.scoresQuery = e.target.value;
    refreshRowsOnly();
  });
}

export function showDispatchGradingModal(exam, data) {
  const approvedAttempts = data?.approvedAttempts || [];
  const questions = data?.questions || [];
  const eligibleGraders = data?.eligibleGraders || [];
  const pairAssignees = data?.pairAssignees || {};

  if (!approvedAttempts.length) {
    toast('当前没有已审批通过的考卷，请先对已交卷考卷点击「审批通过」或「一键审批」。', 4500);
    return;
  }
  if (!eligibleGraders.length) {
    toast('当前没有可指派的组员账号。', 4000);
    return;
  }
  if (!questions.length) {
    toast('本场考试暂无题目。', 4000);
    return;
  }

  const inTeamGraders = eligibleGraders.filter((g) => g.inExamTeam);
  const otherGraders = eligibleGraders.filter((g) => !g.inExamTeam);
  const manualDefaultIds = questions.filter((q) => q.isManualDefault).map((q) => q.id);
  const defaultQSet = new Set(manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id));

  let mode = 'by_question'; // 'by_question' | 'by_attempt' | 'mixed'
  let mixedView = 'cross'; // 'cross' | 'matrix'
  let matrixInitialized = false;
  let matrixDirty = false;
  let byAttemptIncludeAuto = false;
  const selectedQIds = new Set(defaultQSet);
  const selectedAttemptIds = new Set(approvedAttempts.map((a) => a.id));
  const selectedMatrixPairs = new Set();
  for (const a of approvedAttempts) {
    for (const qid of defaultQSet) {
      if (!(pairAssignees[`${a.id}:${qid}`]?.length)) {
        selectedMatrixPairs.add(`${a.id}:${qid}`);
      }
    }
  }

  const graderOptionHtml = (g) => {
    const tags = [];
    if (g.isLeader) tags.push('组长');
    if (g.groupNames?.length) tags.push(g.groupNames.join('/'));
    return `<option value="${g.id}">${esc(g.name)} (@${esc(g.username)})${tags.length ? ` · ${esc(tags.join(' · '))}` : ''}</option>`;
  };

  openModal({
    title: `下发阅卷任务 · ${exam.title}`,
    wide: true,
    allowBackdropClose: false,
    bodyHtml: `
      <div class="exam-form-grid">
        <div class="exam-field">
          <label for="dg-assignee">指定阅卷组员 *</label>
          <select id="dg-assignee" class="exam-select">
            ${inTeamGraders.length ? `<optgroup label="本组成员（优先）">${inTeamGraders.map(graderOptionHtml).join('')}</optgroup>` : ''}
            ${otherGraders.length ? `<optgroup label="其他团队成员">${otherGraders.map(graderOptionHtml).join('')}</optgroup>` : ''}
          </select>
        </div>
        <div class="exam-field">
          <label for="dg-priority">任务优先级</label>
          <select id="dg-priority" class="exam-select">
            <option value="high">高优先级</option>
            <option value="medium" selected>普通</option>
            <option value="urgent">紧急</option>
            <option value="low">低优先级</option>
          </select>
        </div>
        <div class="exam-field">
          <label for="dg-due-date">截止日期 DDL</label>
          <div style="display:flex;gap:6px">
            <input id="dg-due-date" class="exam-input" type="date" value="${defaultDueDateYmd(3)}">
            <input id="dg-due-time" class="exam-input" type="time" value="23:59" style="width:110px">
          </div>
        </div>
      </div>

      <div class="exam-field">
        <label>选择分配方式</label>
        <div class="exam-mode-tabs" role="tablist">
          <button type="button" class="exam-mode-tab" data-dg-mode="by_question" data-kind="by_question" aria-selected="true">
            <strong>① 按题分配（改指定几道题）</strong>
            <span>该组员批改所选题目的全部 ${approvedAttempts.length} 份已审考卷</span>
          </button>
          <button type="button" class="exam-mode-tab" data-dg-mode="by_attempt" data-kind="by_attempt" aria-selected="false">
            <strong>② 按卷分配（改指定几份卷）</strong>
            <span>该组员批改所选考生的整份主观/实机题</span>
          </button>
          <button type="button" class="exam-mode-tab" data-dg-mode="mixed" data-kind="mixed" aria-selected="false">
            <strong>③ 混合精确指定（几人 × 几题）</strong>
            <span>支持交叉选择或逐格勾选任意 (考生, 题目)</span>
          </button>
        </div>
      </div>

      <div id="dg-selector-host"></div>

      <div class="exam-form-grid">
        <div class="exam-field">
          <label for="dg-title">任务标题（留空则自动生成）</label>
          <input id="dg-title" class="exam-input" placeholder="例如：[阅卷] 电控招新第 1、3 题批改">
        </div>
        <div class="exam-field">
          <label for="dg-note">组长备注 / 评分标准补充（选填）</label>
          <input id="dg-note" class="exam-input" placeholder="例如：重点检查指针越界与位操作逻辑，按步骤给分">
        </div>
      </div>

      <div id="dg-summary-host"></div>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="dg-submit">确认下发阅卷任务（同步写入任务与通知）</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      const assigneeSel = root.querySelector('#dg-assignee');
      const selectorHost = root.querySelector('#dg-selector-host');
      const summaryHost = root.querySelector('#dg-summary-host');
      const submitBtn = root.querySelector('#dg-submit');

      const getSelectedAssigneeId = () => Number(assigneeSel?.value || 0);

      const computeResolved = () => {
        const assigneeId = getSelectedAssigneeId();
        let pairs = [];
        if (mode === 'by_question') {
          for (const a of approvedAttempts) {
            for (const q of questions) {
              if (selectedQIds.has(q.id)) pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        } else if (mode === 'by_attempt') {
          const targetQs = byAttemptIncludeAuto || !manualDefaultIds.length
            ? questions
            : questions.filter((q) => q.isManualDefault);
          for (const a of approvedAttempts) {
            if (!selectedAttemptIds.has(a.id)) continue;
            for (const q of targetQs) {
              pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        } else if (mixedView === 'matrix') {
          for (const a of approvedAttempts) {
            for (const q of questions) {
              if (selectedMatrixPairs.has(`${a.id}:${q.id}`)) {
                pairs.push({ attemptId: a.id, questionId: q.id });
              }
            }
          }
        } else {
          for (const a of approvedAttempts) {
            if (!selectedAttemptIds.has(a.id)) continue;
            for (const q of questions) {
              if (selectedQIds.has(q.id)) pairs.push({ attemptId: a.id, questionId: q.id });
            }
          }
        }
        const aIds = [...new Set(pairs.map((p) => p.attemptId))];
        const qIds = [...new Set(pairs.map((p) => p.questionId))];
        const selfIncluded = approvedAttempts.some((a) => a.userId === assigneeId && aIds.includes(a.id));
        const conflictCount = pairs.filter((p) => (pairAssignees[`${p.attemptId}:${p.questionId}`]?.length || 0) > 0).length;
        return { pairs, aIds, qIds, selfIncluded, conflictCount, assigneeId };
      };

      const renderSummary = () => {
        const { pairs, aIds, qIds, selfIncluded, conflictCount } = computeResolved();
        submitBtn.disabled = pairs.length === 0 || conflictCount > 0;
        summaryHost.innerHTML = `
          <div class="exam-dispatch-summary">
            <span>预计派发：<strong>${aIds.length}</strong> 份考卷 · <strong>${qIds.length}</strong> 道题目 · 共 <strong>${pairs.length}</strong> 个评分项</span>
            <span class="exam-muted">下发后将自动进入该组员的「任务中心」与「消息通知」</span>
          </div>
          ${conflictCount > 0 ? `<div class="exam-phase-banner tone-red" style="margin:8px 0 0"><span>有 <strong>${conflictCount}</strong> 项「考卷 × 题目」此前已分配给他人阅卷（为避免多人覆盖分数，请先撤回原任务，或在「混合精确指定 → 逐格精确矩阵勾选」中点击「仅勾尚未派发格」）。</span></div>` : ''}
          ${selfIncluded ? `<div class="exam-phase-banner tone-amber" style="margin:8px 0 0"><span>提醒：当前选中范围包含该阅卷人本人参加的考卷。若该成员不是本场考试组长/管理员，系统会阻止自评，请改用「混合精确指定」取消勾选其本人考卷或更换阅卷人。</span></div>` : ''}
        `;
      };

      const renderQuestionListHtml = () => `
        <div class="exam-pick-box">
          <div class="exam-pick-head">
            <strong>选择题目（已选 ${selectedQIds.size} / ${questions.length}）</strong>
            <div style="display:flex;gap:4px;flex-wrap:wrap">
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="manual">仅主观/实机题</button>
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="all">全选</button>
              <button type="button" class="exam-btn exam-btn-sm" data-q-preset="none">清空</button>
            </div>
          </div>
          <div class="exam-pick-list">
            ${questions.map((q, i) => `
              <label class="exam-pick-item">
                <input type="checkbox" data-dg-q="${esc(q.id)}" ${selectedQIds.has(q.id) ? 'checked' : ''}>
                <div style="display:flex;flex-direction:column;gap:2px">
                  <div>
                    <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
                    <strong>${i + 1}. ${esc(q.title)}</strong>
                    <span class="exam-muted">(${q.points}分${q.isAutoGraded ? ' · 自动判分' : ' · 需人工阅卷'})</span>
                  </div>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      `;

      const renderAttemptListHtml = () => {
        const assigneeId = getSelectedAssigneeId();
        return `
          <div class="exam-pick-box">
            <div class="exam-pick-head">
              <strong>选择已审批考卷（已选 ${selectedAttemptIds.size} / ${approvedAttempts.length}）</strong>
              <div style="display:flex;gap:4px;flex-wrap:wrap">
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="all">全选</button>
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="pending">仅待阅卷</button>
                <button type="button" class="exam-btn exam-btn-sm" data-a-preset="none">清空</button>
              </div>
            </div>
            <div class="exam-pick-list">
              ${approvedAttempts.map((a) => {
                const isSelf = a.userId === assigneeId;
                return `
                  <label class="exam-pick-item${isSelf ? ' is-self' : ''}">
                    <input type="checkbox" data-dg-a="${esc(a.id)}" ${selectedAttemptIds.has(a.id) ? 'checked' : ''}>
                    <div style="display:flex;flex-direction:column;gap:2px">
                      <div>
                        <strong>${esc(a.candidate.name)}</strong> <span class="exam-muted">@${esc(a.candidate.username)}</span>
                        ${isSelf ? '<span class="exam-badge tone-amber">阅卷人本人</span>' : ''}
                        <span class="exam-badge ${a.gradingStatus === 'graded' ? 'tone-green' : 'tone-amber'}">${a.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
                      </div>
                      <div class="exam-muted" style="font-size:11px">当前得分：${a.autoScore} + ${a.manualScore} = ${a.totalScore}</div>
                    </div>
                  </label>
                `;
              }).join('')}
            </div>
          </div>
        `;
      };

      const renderSelector = () => {
        if (mode === 'by_question') {
          selectorHost.innerHTML = `
            ${renderQuestionListHtml()}
            <div class="exam-muted" style="margin-top:8px;font-size:12px">
              将应用于当前全部 <strong>${approvedAttempts.length}</strong> 份已审批考卷：${esc(approvedAttempts.slice(0, 10).map((a) => a.candidate.name).join('、'))}${approvedAttempts.length > 10 ? ` 等 ${approvedAttempts.length} 人` : ''}
            </div>
          `;
        } else if (mode === 'by_attempt') {
          selectorHost.innerHTML = `
            ${renderAttemptListHtml()}
            <div style="margin-top:10px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
              <label class="exam-check">
                <input type="checkbox" id="dg-include-auto" ${byAttemptIncludeAuto ? 'checked' : ''}>
                包含客观/自动判分题（默认仅批改主观题与实机题：共 ${manualDefaultIds.length || questions.length} 题；勾选后批改全部 ${questions.length} 题）
              </label>
            </div>
          `;
        } else {
          selectorHost.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
              <div style="display:flex;gap:6px">
                <button type="button" class="exam-pill" data-mixed-view="cross" aria-pressed="${String(mixedView === 'cross')}">批量交叉选择（选人 × 选题）</button>
                <button type="button" class="exam-pill" data-mixed-view="matrix" aria-pressed="${String(mixedView === 'matrix')}">逐格精确矩阵勾选</button>
              </div>
              ${mixedView === 'matrix' ? `
                <div style="display:flex;gap:4px;flex-wrap:wrap">
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="sync-cross">用交叉选择覆盖矩阵</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="manual">勾选全部主观/实机格</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="unassigned">仅勾尚未派发格</button>
                  <button type="button" class="exam-btn exam-btn-sm" data-m-preset="none">清空矩阵</button>
                </div>
              ` : ''}
            </div>
            ${mixedView === 'cross' ? `
              <div class="exam-dispatch-dual">
                ${renderAttemptListHtml()}
                ${renderQuestionListHtml()}
              </div>
            ` : `
              <div class="exam-matrix-wrap">
                <table class="exam-matrix-table">
                  <thead>
                    <tr>
                      <th>考生 \\ 题目（点击行/列标题可整行/整列切换）</th>
                      ${questions.map((q, qi) => `
                        <th style="cursor:pointer;min-width:92px" data-matrix-col="${esc(q.id)}" title="${esc(q.title)}">
                          <div>Q${qi + 1} (${q.points}分)</div>
                          <div class="exam-muted" style="font-size:10px;font-weight:400;max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(q.title)}</div>
                        </th>
                      `).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${approvedAttempts.map((a) => `
                      <tr>
                        <td style="cursor:pointer" data-matrix-row="${esc(a.id)}">
                          <strong>${esc(a.candidate.name)}</strong>
                          <div class="exam-muted" style="font-size:10px">@${esc(a.candidate.username)}</div>
                        </td>
                        ${questions.map((q) => {
                          const key = `${a.id}:${q.id}`;
                          const checked = selectedMatrixPairs.has(key);
                          const existing = pairAssignees[key] || [];
                          const hintTitle = existing.length ? `已派发给：${existing.map((e) => `${e.assigneeName}${e.graded ? '(已评)' : ''}`).join('、')}` : '';
                          return `
                            <td class="exam-matrix-cell${checked ? ' checked' : ''}${existing.length ? ' assigned-hint' : ''}" data-matrix-cell="${esc(key)}" title="${esc(hintTitle)}">
                              <input type="checkbox" ${checked ? 'checked' : ''} tabindex="-1">
                              ${existing.length ? `<div class="exam-muted" style="font-size:10px">${esc(existing[0].assigneeName.slice(0, 3))}</div>` : ''}
                            </td>
                          `;
                        }).join('')}
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
              <div class="exam-muted" style="font-size:11px;margin-top:6px">提示：单元格底部带紫色横线表示该「考生 × 题目」此前已派发过（鼠标悬停可看已指派人）。</div>
            `}
          `;
        }

        // Bind dynamic selector events
        selectorHost.querySelectorAll('[data-dg-q]').forEach((cb) => {
          cb.onchange = () => {
            if (cb.checked) selectedQIds.add(cb.dataset.dgQ);
            else selectedQIds.delete(cb.dataset.dgQ);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-dg-a]').forEach((cb) => {
          cb.onchange = () => {
            if (cb.checked) selectedAttemptIds.add(cb.dataset.dgA);
            else selectedAttemptIds.delete(cb.dataset.dgA);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-q-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.qPreset;
            selectedQIds.clear();
            if (p === 'manual') (manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id)).forEach((id) => selectedQIds.add(id));
            else if (p === 'all') questions.forEach((q) => selectedQIds.add(q.id));
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-a-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.aPreset;
            selectedAttemptIds.clear();
            if (p === 'all') approvedAttempts.forEach((a) => selectedAttemptIds.add(a.id));
            else if (p === 'pending') approvedAttempts.filter((a) => a.gradingStatus !== 'graded').forEach((a) => selectedAttemptIds.add(a.id));
            renderSelector();
          };
        });
        selectorHost.querySelector('#dg-include-auto')?.addEventListener('change', (e) => {
          byAttemptIncludeAuto = e.target.checked;
          renderSummary();
        });
        selectorHost.querySelectorAll('[data-mixed-view]').forEach((btn) => {
          btn.onclick = () => {
            const nextView = btn.dataset.mixedView;
            // Only seed matrix from cross-selection on the FIRST visit when matrix hasn't been manually edited.
            if (nextView === 'matrix' && !matrixInitialized && !matrixDirty) {
              selectedMatrixPairs.clear();
              for (const aid of selectedAttemptIds) {
                for (const qid of selectedQIds) selectedMatrixPairs.add(`${aid}:${qid}`);
              }
              matrixInitialized = true;
            }
            mixedView = nextView;
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-m-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = btn.dataset.mPreset;
            matrixInitialized = true;
            matrixDirty = true;
            selectedMatrixPairs.clear();
            if (p === 'sync-cross') {
              for (const aid of selectedAttemptIds) for (const qid of selectedQIds) selectedMatrixPairs.add(`${aid}:${qid}`);
            } else if (p === 'manual') {
              const qList = manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id);
              for (const a of approvedAttempts) for (const qid of qList) selectedMatrixPairs.add(`${a.id}:${qid}`);
            } else if (p === 'unassigned') {
              const qList = manualDefaultIds.length ? manualDefaultIds : questions.map((q) => q.id);
              for (const a of approvedAttempts) {
                for (const qid of qList) {
                  const key = `${a.id}:${qid}`;
                  if (!(pairAssignees[key]?.length)) selectedMatrixPairs.add(key);
                }
              }
            }
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-cell]').forEach((cell) => {
          cell.onclick = (e) => {
            e.preventDefault();
            matrixInitialized = true;
            matrixDirty = true;
            const key = cell.dataset.matrixCell;
            if (selectedMatrixPairs.has(key)) selectedMatrixPairs.delete(key);
            else selectedMatrixPairs.add(key);
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-row]').forEach((td) => {
          td.onclick = () => {
            matrixInitialized = true;
            matrixDirty = true;
            const aid = td.dataset.matrixRow;
            const allChecked = questions.every((q) => selectedMatrixPairs.has(`${aid}:${q.id}`));
            for (const q of questions) {
              const key = `${aid}:${q.id}`;
              if (allChecked) selectedMatrixPairs.delete(key);
              else selectedMatrixPairs.add(key);
            }
            renderSelector();
          };
        });
        selectorHost.querySelectorAll('[data-matrix-col]').forEach((th) => {
          th.onclick = () => {
            matrixInitialized = true;
            matrixDirty = true;
            const qid = th.dataset.matrixCol;
            const allChecked = approvedAttempts.every((a) => selectedMatrixPairs.has(`${a.id}:${qid}`));
            for (const a of approvedAttempts) {
              const key = `${a.id}:${qid}`;
              if (allChecked) selectedMatrixPairs.delete(key);
              else selectedMatrixPairs.add(key);
            }
            renderSelector();
          };
        });

        renderSummary();
      };

      root.querySelectorAll('[data-dg-mode]').forEach((tab) => {
        tab.onclick = () => {
          mode = tab.dataset.dgMode;
          root.querySelectorAll('[data-dg-mode]').forEach((b) => b.setAttribute('aria-selected', String(b === tab)));
          renderSelector();
        };
      });
      assigneeSel?.addEventListener('change', () => renderSelector());

      submitBtn?.addEventListener('click', async () => {
        const resolved = computeResolved();
        if (!resolved.pairs.length) return toast('请至少选择一项要分配的阅卷内容。');
        submitBtn.disabled = true;
        try {
          const payload = {
            assigneeId: resolved.assigneeId,
            mode,
            priority: root.querySelector('#dg-priority')?.value || 'medium',
            dueDate: root.querySelector('#dg-due-date')?.value || '',
            dueTime: root.querySelector('#dg-due-time')?.value || '23:59',
            title: root.querySelector('#dg-title')?.value || '',
            note: root.querySelector('#dg-note')?.value || '',
          };
          if (mode === 'by_question') {
            payload.questionIds = [...selectedQIds];
            payload.attemptIds = approvedAttempts.map((a) => a.id);
          } else if (mode === 'by_attempt') {
            payload.attemptIds = [...selectedAttemptIds];
            payload.includeAutoGraded = byAttemptIncludeAuto;
          } else if (mixedView === 'matrix') {
            payload.pairs = resolved.pairs;
          } else {
            payload.attemptIds = [...selectedAttemptIds];
            payload.questionIds = [...selectedQIds];
          }

          const res = await api(`/${encodeURIComponent(exam.id)}/grading-assignments`, {
            method: 'POST',
            data: payload,
          });
          closeModal();
          toast(`阅卷任务已下发给 ${res.assignment.assigneeName}（已创建任务 #${res.assignment.taskNumber} 并发送通知）！`, 4800);
          await openGrading(exam.id);
        } catch (err) {
          toast(err.message || '下发失败');
          submitBtn.disabled = false;
        }
      });

      renderSelector();
    },
  });
}

export function renderAnswerPreviewHtml(q, ans, codeResult, qFiles) {
  let ansPreview = '<span class="exam-muted">（未作答）</span>';
  if (q.type === 'single_choice') ansPreview = ans?.selected ? `<strong>选择：${esc(ans.selected)}</strong>` : ansPreview;
  else if (q.type === 'multiple_choice') ansPreview = Array.isArray(ans?.selected) && ans.selected.length ? `<strong>选择：${esc(ans.selected.join(', '))}</strong>` : ansPreview;
  else if (q.type === 'true_false') ansPreview = (ans?.selected === true || ans?.selected === false) ? `<strong>${ans.selected ? '正确（对）' : '错误（错）'}</strong>` : ansPreview;
  else if (q.type === 'fill_blank') ansPreview = Array.isArray(ans?.blanks) ? ans.blanks.map((v, i) => `空${i + 1}: <code>${esc(v || '')}</code>`).join(' · ') : ansPreview;
  else if (q.type === 'short_answer') ansPreview = ans?.text ? `<pre class="exam-pre">${esc(ans.text)}</pre>` : ansPreview;
  else if (q.type === 'code') {
    ansPreview = `
      <div class="exam-muted" style="margin-bottom:4px">语言：${esc(ans?.language || '—')}</div>
      <pre class="exam-pre">${esc(ans?.code || '（未编写代码）')}</pre>
      ${codeResult ? `<div style="margin-top:8px">${renderCodeOutputPanel(null, null, codeResult, 'judge')}</div>` : ''}
    `;
  } else if (q.type === 'file_upload') {
    ansPreview = `
      <div class="exam-file-list">
        ${qFiles?.length ? qFiles.map((f) => `
          <div class="exam-file-row">
            <span><strong>${esc(f.originalName)}</strong> <span class="exam-muted">(${formatBytes(f.sizeBytes)})</span></span>
            <a class="exam-btn exam-btn-sm" href="${esc(f.url)}" download>${icon('download')}下载文件</a>
          </div>
        `).join('') : '<span class="exam-muted">未上传文件</span>'}
      </div>
      ${ans?.note ? `<div style="margin-top:8px"><span class="exam-muted">考生补充说明：</span><pre class="exam-pre">${esc(ans.note)}</pre></div>` : ''}
    `;
  }
  return ansPreview;
}

// ---------------------------------------------------------------------------
// View 6: Single Candidate Grading Detail (Manager Direct View)
// ---------------------------------------------------------------------------
export function renderGrade() {
  const app = getAppEl();
  const g = state.grade;
  if (!g) return nav.openLobby();
  if (!app) return;
  const { exam, attempt, writtenQuestions, practicalQuestions, answers, files, events } = g;
  const allQs = [...writtenQuestions, ...practicalQuestions];
  const stMeta = ATTEMPT_STATUS_META[attempt.status] || { label: attempt.status, tone: 'muted' };
  const isTerminal = ['submitted', 'terminated_violation'].includes(attempt.status);
  const revKey = isTerminal ? (attempt.reviewStatus || 'pending_approval') : 'none';
  const revMeta = REVIEW_STATUS_META[revKey] || REVIEW_STATUS_META.none;
  const canEditScores = isTerminal && attempt.isActive !== false && revKey === 'approved' && state.gradeReturnTo !== 'approval';
  const isInspectOnly = !canEditScores;

  app.innerHTML = `
    <header class="exam-head">
      <div class="exam-head-title">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" class="exam-btn exam-btn-sm" id="exam-back-proctor">${icon('arrow-left')}${state.gradeReturnTo === 'approval' ? '返回考卷审批' : (state.gradeReturnTo === 'scores' ? '返回成绩汇总' : '返回阅卷中心')}</button>
          <span class="exam-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span class="exam-badge">${attempt.gradingStatus === 'graded' ? '已阅卷' : '待阅卷'}</span>
        </div>
        <h1>${isInspectOnly ? '核查答卷' : '整卷评卷'}：${esc(attempt.candidate.name)} (@${esc(attempt.candidate.username)})</h1>
        <p class="exam-muted">${esc(exam.title)} · 客观分 ${attempt.autoScore} + 主观分 ${attempt.manualScore} = <strong>${attempt.totalScore}</strong> / ${exam.totalPoints}</p>
      </div>
      <div class="exam-head-actions">
        <a class="exam-btn" href="/api/exams/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/files.zip" download>${icon('download')}下载全部代码与附件 (ZIP)</a>
        ${isInspectOnly ? `
          ${isTerminal && revKey !== 'approved' ? `<button type="button" class="exam-btn exam-btn-primary" id="exam-detail-approve">${icon('check')}审批通过</button>` : ''}
          ${isTerminal && revKey !== 'rejected' ? `<button type="button" class="exam-btn" id="exam-detail-reject">驳回考卷</button>` : ''}
          ${isTerminal && revKey === 'approved' ? `<button type="button" class="exam-btn exam-btn-blue" id="exam-detail-enter-grade">${icon('tasklist')}前往评卷模式 →</button>` : ''}
        ` : `<button type="button" class="exam-btn exam-btn-primary" id="exam-save-grade">保存阅卷结果</button>`}
      </div>
    </header>

    ${isInspectOnly ? `
      <div class="exam-handoff-banner ${revKey === 'approved' ? 'tone-green' : 'tone-amber'}">
        <span>${revKey === 'approved'
          ? '<strong>当前为考卷审批核查视图（只读）：</strong>该考卷已审批通过，如需评分请点击右上角「前往评卷模式」或返回「阅卷中心」下发任务。'
          : '<strong>先审批、后阅卷：</strong>当前考卷尚未审批通过，暂不开放评分输入。请核验违纪时间线与答题/附件情况后，点击右上角「审批通过」或「驳回考卷」。'}</span>
      </div>
    ` : ''}

    <div class="exam-panel" style="margin-bottom:18px">
      <div class="exam-panel-head"><strong>监考与审批时间线（共 ${events.length} 条）</strong><span class="exam-muted">违纪次数：${attempt.violationCount} ${attempt.terminatedReason ? `· ${esc(attempt.terminatedReason)}` : ''}</span></div>
      <div class="exam-panel-body">
        <div class="exam-timeline">
          ${events.map((ev) => `
            <div class="exam-timeline-row ${ev.eventType.startsWith('violation_') ? 'violation' : ''}">
              <span class="exam-muted" style="white-space:nowrap">${formatDateTime(ev.createdAt)}</span>
              <strong>${esc(EVENT_TYPE_LABELS[ev.eventType] || ev.eventType)}</strong>
              <span>${esc(ev.detail)}</span>
            </div>
          `).join('') || '<span class="exam-muted">暂无记录</span>'}
        </div>
      </div>
    </div>

    <form id="exam-grade-form" style="display:flex;flex-direction:column;gap:14px">
      ${allQs.map((q, idx) => {
        const rec = answers[q.id];
        const ans = rec?.answer || {};
        const qFiles = files.filter((f) => f.questionId === q.id);
        const ansPreview = renderAnswerPreviewHtml(q, ans, rec?.codeResult || null, qFiles);
        const manualVal = rec?.manualScore !== null && rec?.manualScore !== undefined ? rec.manualScore : '';
        return `
          <div class="exam-panel">
            <div class="exam-panel-head">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
                <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
                <strong>${idx + 1}. ${esc(q.title)}</strong>
              </div>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                ${rec?.graderName ? `<span class="exam-badge tone-blue">评分人：${esc(rec.graderName)}</span>` : ''}
                <span class="exam-badge tone-purple">满分 ${q.points} · 自动分 ${rec?.autoScore ?? 0}${manualVal !== '' ? ` · 人工分 ${manualVal}` : ''}</span>
              </div>
            </div>
            <div class="exam-panel-body">
              ${ansPreview}
              ${(q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
                <div class="exam-stage-box" style="font-size:12px">
                  ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
                  ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
                  ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
                  ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
                </div>
              ` : ''}
              ${canEditScores ? `
                <div class="exam-form-grid">
                  <div class="exam-field">
                    <label>人工打分（留空则沿用自动分 ${rec?.autoScore ?? 0}，范围 0–${q.points}）</label>
                    <input class="exam-input" type="number" step="0.5" min="0" max="${q.points}" data-score-q="${esc(q.id)}" value="${esc(manualVal)}" placeholder="留空沿用自动分">
                  </div>
                  <div class="exam-field" style="grid-column:span 2">
                    <label>单题评语（选填）</label>
                    <input class="exam-input" data-note-q="${esc(q.id)}" value="${esc(rec?.graderNote || '')}" placeholder="填写本题扣分原因或点评…">
                  </div>
                </div>
              ` : (rec?.graderNote ? `<div class="exam-muted" style="font-size:12px">评语：${esc(rec.graderNote)}</div>` : '')}
            </div>
          </div>
        `;
      }).join('')}

      ${canEditScores ? `
        <div class="exam-panel">
          <div class="exam-panel-head"><strong>整卷总评</strong></div>
          <div class="exam-panel-body">
            <textarea id="exam-grader-comment" class="exam-textarea" style="min-height:80px" placeholder="填写对考生的总体评价与建议…">${esc(attempt.graderComment || '')}</textarea>
            <div style="display:flex;justify-content:flex-end">
              <button type="button" class="exam-btn exam-btn-primary" id="exam-save-grade-bottom">保存阅卷结果并标记已阅卷</button>
            </div>
          </div>
        </div>
      ` : ''}
    </form>
  `;

  app.querySelector('#exam-back-proctor')?.addEventListener('click', () => (
    state.gradeReturnTo === 'approval'
      ? openApproval(exam.id)
      : (state.gradeReturnTo === 'scores' ? openScores(exam.id) : openGrading(exam.id))
  ));
  app.querySelector('#exam-detail-enter-grade')?.addEventListener('click', () => {
    state.gradeReturnTo = 'grading';
    renderGrade();
  });
  app.querySelector('#exam-detail-approve')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const actionSeq = state.navSeq;
    btn.disabled = true;
    try {
      await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/approve`, {
        method: 'POST',
        data: { decision: 'approved' },
      });
      if (actionSeq !== state.navSeq) return;
      toast(`已审批通过「${attempt.candidate.name}」的考卷`);
      await openGrade(exam.id, attempt.id, state.gradeReturnTo);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });
  app.querySelector('#exam-detail-reject')?.addEventListener('click', () => {
    const actionSeq = state.navSeq;
    openConfirmModal({
      title: `驳回考生「${attempt.candidate.name}」的考卷？`,
      messageHtml: `
        <p style="margin-bottom:8px">驳回后该考卷将无法阅卷或下发任务。</p>
        <div class="exam-field">
          <label>驳回原因（选填）</label>
          <input class="exam-input" id="exam-detail-reject-note" placeholder="填写驳回原因…">
        </div>
      `,
      confirmText: '确认驳回',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        const note = getModalRootEl()?.querySelector('#exam-detail-reject-note')?.value || '';
        await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/approve`, {
          method: 'POST',
          data: { decision: 'rejected', note },
        });
        if (actionSeq !== state.navSeq) return;
        toast(`已驳回「${attempt.candidate.name}」的考卷`);
        await openGrade(exam.id, attempt.id, state.gradeReturnTo);
      },
    });
  });

  const saveGrade = async () => {
    const saveSeq = state.navSeq;
    const scores = {};
    const notes = {};
    app.querySelectorAll('[data-score-q]').forEach((input) => {
      const val = input.value.trim();
      scores[input.dataset.scoreQ] = val === '' ? null : Number(val);
    });
    app.querySelectorAll('[data-note-q]').forEach((input) => {
      notes[input.dataset.noteQ] = input.value.trim();
    });
    const graderComment = app.querySelector('#exam-grader-comment')?.value || '';
    try {
      const updated = await api(`/${encodeURIComponent(exam.id)}/attempts/${encodeURIComponent(attempt.id)}/grade`, {
        method: 'PUT',
        data: { scores, notes, graderComment, markGraded: true },
      });
      if (saveSeq !== state.navSeq) return;
      state.grade = updated;
      nav.render();
      toast('阅卷成绩已保存！');
    } catch (err) {
      if (saveSeq !== state.navSeq) return;
      toast(err.message);
    }
  };
  app.querySelector('#exam-save-grade')?.addEventListener('click', saveGrade);
  app.querySelector('#exam-save-grade-bottom')?.addEventListener('click', saveGrade);
}

// ---------------------------------------------------------------------------
// View 7: Assigned Grader Workspace (#/grading-task/:assignmentId)
// ---------------------------------------------------------------------------
export function renderGradingTask() {
  const app = getAppEl();
  const data = state.gradingTask;
  if (!data) return nav.openLobby();
  if (!app) return;
  const { assignment, exam, attempts, questions, items } = data;
  const attemptMap = new Map(attempts.map((a) => [a.id, a]));
  const questionMap = new Map(questions.map((q) => [q.id, q]));
  const mMeta = GRADING_MODE_META[assignment.mode] || { label: assignment.modeLabel || assignment.mode, tone: 'muted' };
  const pct = assignment.totalCount > 0 ? Math.round((assignment.completedCount / assignment.totalCount) * 100) : 0;
  const isDone = assignment.status === 'completed';

  const renderItemCard = (it, groupMode) => {
    const att = attemptMap.get(it.attemptId);
    const q = questionMap.get(it.questionId);
    if (!att || !q) return '';
    const itemKey = `${it.attemptId}::${it.questionId}`;
    const draft = state.gradingDrafts[itemKey];
    const manualVal = draft?.score !== undefined
      ? draft.score
      : (it.manualScore !== null && it.manualScore !== undefined ? String(it.manualScore) : '');
    const noteVal = draft?.note !== undefined ? draft.note : (it.graderNote || '');
    const ansPreview = renderAnswerPreviewHtml(q, it.answer, it.codeResult, it.files);
    return `
      <div class="exam-panel exam-grader-item${it.gradedAt ? ' is-graded' : ''}" data-gt-item="${esc(itemKey)}">
        <div class="exam-panel-head">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            ${groupMode === 'question' ? `
              <strong>考生：${esc(att.candidate.name)}</strong>
              <span class="exam-muted">@${esc(att.candidate.username)}</span>
            ` : `
              <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
              <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
              <strong>${esc(q.title)}</strong>
            `}
            ${att.violationCount > 0 ? `<span class="exam-badge tone-red">违纪 ${att.violationCount} 次</span>` : ''}
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <span class="exam-badge tone-purple">满分 ${q.points}${it.autoScore ? ` · 自动分 ${it.autoScore}` : ''}</span>
            <span class="exam-badge ${it.gradedAt ? 'tone-green' : 'tone-amber'}">${it.gradedAt ? `${icon('check')}已评分` : '待评分'}</span>
          </div>
        </div>
        <div class="exam-panel-body">
          ${groupMode === 'attempt' && q.prompt ? `<div class="exam-q-prompt" style="font-size:13px">${esc(q.prompt)}</div>` : ''}
          ${groupMode === 'attempt' && q.assets?.length ? `
            <div class="exam-assets-list">
              <strong style="font-size:12px">题目参考素材：</strong>
              ${q.assets.map((a) => `<a class="exam-btn exam-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)}</a>`).join('')}
            </div>
          ` : ''}
          ${ansPreview}
          ${groupMode === 'attempt' && (q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
            <div class="exam-stage-box" style="font-size:12px">
              ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
              ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
              ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
              ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
            </div>
          ` : ''}
          <div class="exam-form-grid" style="align-items:end">
            <div class="exam-field">
              <label>得分（范围 0 – ${q.points}）</label>
              <div style="display:flex;gap:6px">
                <input class="exam-input" type="number" step="0.5" min="0" max="${q.points}" data-gt-score="${esc(itemKey)}" value="${esc(manualVal)}" placeholder="请输入 0–${q.points}">
                <button type="button" class="exam-btn exam-btn-sm" data-gt-quick="${esc(itemKey)}" data-quick-val="${q.points}">满分</button>
                <button type="button" class="exam-btn exam-btn-sm" data-gt-quick="${esc(itemKey)}" data-quick-val="0">0分</button>
              </div>
            </div>
            <div class="exam-field">
              <label>评语 / 扣分说明（选填）</label>
              <input class="exam-input" data-gt-note="${esc(itemKey)}" value="${esc(noteVal)}" placeholder="填写本题评语…">
            </div>
            <div class="exam-field" style="align-items:flex-end">
              <button type="button" class="exam-btn exam-btn-blue" data-gt-save-one="${esc(itemKey)}">保存此项</button>
            </div>
          </div>
        </div>
      </div>
    `;
  };

  let groupsHtml = '';
  if (state.gradingGroupBy === 'question') {
    groupsHtml = questions.map((q, qi) => {
      const qItems = items.filter((it) => it.questionId === q.id);
      const qDone = qItems.filter((it) => it.gradedAt).length;
      return `
        <section class="exam-grader-group">
          <div class="exam-grader-group-head">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${q.section === 'practical' ? 'tone-green' : 'tone-amber'}">${q.section === 'practical' ? '实机' : '笔试'}</span>
              <span class="exam-badge">${esc(QUESTION_TYPE_LABELS[q.type])}</span>
              <strong>题目 ${qi + 1}：${esc(q.title)}（满分 ${q.points} 分）</strong>
            </div>
            <span class="exam-badge ${qDone === qItems.length ? 'tone-green' : 'tone-amber'}">本题进度：${qDone} / ${qItems.length}</span>
          </div>
          ${q.prompt ? `<div class="exam-stage-box" style="font-size:13px"><strong>题干：</strong><div style="white-space:pre-wrap">${esc(q.prompt)}</div></div>` : ''}
          ${q.assets?.length ? `
            <div class="exam-assets-list">
              <strong style="font-size:12px">题目参考素材：</strong>
              ${q.assets.map((a) => `<a class="exam-btn exam-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)}</a>`).join('')}
            </div>
          ` : ''}
          ${(q.config?.referenceAnswer || q.config?.gradingRubric || q.config?.correctAnswer !== undefined || q.config?.correctAnswers) ? `
            <div class="exam-stage-box" style="font-size:12px">
              ${q.config.correctAnswer !== undefined ? `<div><strong>标准答案：</strong>${esc(String(q.config.correctAnswer))}</div>` : ''}
              ${q.config.correctAnswers ? `<div><strong>标准答案：</strong>${esc(q.config.correctAnswers.join(', '))}</div>` : ''}
              ${q.config.referenceAnswer ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(q.config.referenceAnswer)}</span></div>` : ''}
              ${q.config.gradingRubric ? `<div><strong>评分要点：</strong>${esc(q.config.gradingRubric)}</div>` : ''}
            </div>
          ` : ''}
          ${qItems.map((it) => renderItemCard(it, 'question')).join('')}
        </section>
      `;
    }).join('');
  } else {
    groupsHtml = attempts.map((att) => {
      const aItems = items.filter((it) => it.attemptId === att.id);
      const aDone = aItems.filter((it) => it.gradedAt).length;
      return `
        <section class="exam-grader-group">
          <div class="exam-grader-group-head">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <strong>考生：${esc(att.candidate.name)}</strong>
              <span class="exam-muted">@${esc(att.candidate.username)}</span>
              <span class="exam-badge">${aItems.length} 道待评题目</span>
            </div>
            <span class="exam-badge ${aDone === aItems.length ? 'tone-green' : 'tone-amber'}">本卷进度：${aDone} / ${aItems.length}</span>
          </div>
          ${aItems.map((it) => renderItemCard(it, 'attempt')).join('')}
        </section>
      `;
    }).join('');
  }

  app.innerHTML = `
    <header class="exam-head">
      <div class="exam-head-title">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" class="exam-btn exam-btn-sm" data-back-grading="${esc(assignment.canManage ? exam.id : '')}">${icon('arrow-left')}返回阅卷中心</button>
          <button type="button" class="exam-btn exam-btn-sm" data-back-lobby>考试发布</button>
          <span class="exam-badge tone-${mMeta.tone}">${esc(mMeta.label)}</span>
          <span class="exam-badge tone-${isDone ? 'green' : 'amber'}">${isDone ? '已完成' : '待阅卷'}</span>
          ${assignment.taskNumber ? `<a class="exam-badge tone-blue" href="${esc(assignment.taskUrl)}">关联任务 #${assignment.taskNumber}</a>` : ''}
        </div>
        <h1>${esc(assignment.title)}</h1>
        <p class="exam-muted">考核：${esc(exam.title)} · 阅卷人：${esc(assignment.assigneeName)} · 派发人：${esc(assignment.assignedByName)} · 进度：<strong>${assignment.completedCount} / ${assignment.totalCount}</strong> (${pct}%)${assignment.dueDate ? ` · DDL：${esc(assignment.dueDate)} ${esc(assignment.dueTime || '')}` : ''}</p>
      </div>
      <div class="exam-head-actions">
        <button type="button" class="exam-pill" data-gt-group="question" aria-pressed="${String(state.gradingGroupBy === 'question')}">按题目逐份批改</button>
        <button type="button" class="exam-pill" data-gt-group="attempt" aria-pressed="${String(state.gradingGroupBy === 'attempt')}">按考生逐题批改</button>
        <button type="button" class="exam-btn exam-btn-primary" id="gt-save-all">保存全部已填评分</button>
      </div>
    </header>

    <div style="margin-bottom:14px">
      <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${pct}%"></div></div>
    </div>

    ${isDone ? `
      <div class="exam-phase-banner tone-green">
        <span><strong>🎉 本阅卷任务全部 ${assignment.totalCount} 项评分已完成！</strong>关联任务${assignment.taskNumber ? ` #${assignment.taskNumber}` : ''} 已自动标记完成并通知组长（${esc(assignment.assignedByName)}）。如需微调分数仍可修改保存。</span>
      </div>
    ` : ''}

    ${assignment.note ? `
      <div class="exam-phase-banner tone-blue">
        <span><strong>组长备注：</strong>${esc(assignment.note)}</span>
      </div>
    ` : ''}

    ${groupsHtml || '<div class="exam-empty"><p>当前阅卷任务没有待评分项。</p></div>'}

    ${items.length ? `
      <div style="display:flex;justify-content:flex-end;margin-top:14px">
        <button type="button" class="exam-btn exam-btn-primary" id="gt-save-all-bottom">保存全部已填评分</button>
      </div>
    ` : ''}
  `;

  app.querySelector('[data-back-lobby]')?.addEventListener('click', () => nav.openLobby());
  app.querySelector('[data-back-grading]')?.addEventListener('click', (e) => openGrading(e.currentTarget.dataset.backGrading || ''));
  app.querySelectorAll('[data-gt-group]').forEach((btn) => {
    btn.onclick = () => {
      state.gradingGroupBy = btn.dataset.gtGroup;
      nav.render();
    };
  });

  const syncItemDraft = (key) => {
    const scoreEl = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`);
    const noteEl = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`);
    state.gradingDrafts[key] = {
      score: scoreEl ? scoreEl.value : '',
      note: noteEl ? noteEl.value : '',
    };
  };

  app.querySelectorAll('[data-gt-score]').forEach((input) => {
    input.addEventListener('input', () => syncItemDraft(input.dataset.gtScore));
  });
  app.querySelectorAll('[data-gt-note]').forEach((input) => {
    input.addEventListener('input', () => syncItemDraft(input.dataset.gtNote));
  });

  app.querySelectorAll('[data-gt-quick]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.gtQuick;
      const input = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`);
      if (input) {
        input.value = btn.dataset.quickVal;
        syncItemDraft(key);
      }
    };
  });

  const submitGradingItems = async (payloadItems) => {
    if (!payloadItems.length) return toast('请先输入分数后再保存。');
    const prevDone = state.gradingTask?.assignment?.status === 'completed';
    const nextData = await api(`/grading-tasks/${encodeURIComponent(assignment.id)}/grade`, {
      method: 'PUT',
      data: { items: payloadItems },
    });
    for (const saved of payloadItems) {
      delete state.gradingDrafts[`${saved.attemptId}::${saved.questionId}`];
    }
    state.gradingTask = nextData;
    nav.render();
    if (!prevDone && nextData.assignment?.status === 'completed') {
      toast('全部评分已完成！关联任务已自动结单并通知组长。', 4800);
    } else {
      toast(`已保存 ${payloadItems.length} 项评分（进度 ${nextData.assignment.completedCount}/${nextData.assignment.totalCount}）`);
    }
  };

  app.querySelectorAll('[data-gt-save-one]').forEach((btn) => {
    btn.onclick = async () => {
      const key = btn.dataset.gtSaveOne;
      const [attemptId, questionId] = key.split('::');
      const scoreStr = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      const graderNote = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      if (scoreStr === '') return toast('请输入本题得分后再保存。');
      btn.disabled = true;
      try {
        await submitGradingItems([{ attemptId, questionId, manualScore: Number(scoreStr), graderNote }]);
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });

  const saveAll = async (e) => {
    const btn = e.currentTarget;
    const batch = [];
    for (const it of items) {
      const key = `${it.attemptId}::${it.questionId}`;
      const scoreStr = app.querySelector(`[data-gt-score="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      const graderNote = app.querySelector(`[data-gt-note="${CSS.escape(key)}"]`)?.value?.trim() ?? '';
      if (scoreStr !== '') {
        batch.push({ attemptId: it.attemptId, questionId: it.questionId, manualScore: Number(scoreStr), graderNote });
      }
    }
    if (!batch.length) return toast('请先至少填写一项得分。');
    if (btn) btn.disabled = true;
    try {
      await submitGradingItems(batch);
    } catch (err) {
      toast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  app.querySelector('#gt-save-all')?.addEventListener('click', saveAll);
  app.querySelector('#gt-save-all-bottom')?.addEventListener('click', saveAll);
}
