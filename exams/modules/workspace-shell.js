import {
  api,
  esc,
  getAppEl,
  icon,
  nav,
  openConfirmModal,
  state,
  toast,
} from './state.js';

export const SHELL_TAB_ORDER = { publish: 0, author: 1, approval: 2, grading: 3, scores: 4 };

export function clearDeletedExamCaches(examId) {
  if (state.lobby?.exams) {
    state.lobby.exams = state.lobby.exams.filter((e) => e.id !== examId);
  }
  if (state.authorCenter?.papers) {
    for (const p of state.authorCenter.papers) {
      if (Array.isArray(p.publishedExams) && p.publishedExams.some((ex) => ex.id === examId)) {
        p.publishedExams = p.publishedExams.filter((ex) => ex.id !== examId);
        p.publishedCount = p.publishedExams.length;
      }
    }
  }
  if (state.builder?.paper?.publishedExams?.some((ex) => ex.id === examId)) {
    state.builder.paper.publishedExams = state.builder.paper.publishedExams.filter((ex) => ex.id !== examId);
    state.builder.paper.publishedCount = state.builder.paper.publishedExams.length;
  }
  if (state.approvalCenter?.managedExams) {
    state.approvalCenter.managedExams = state.approvalCenter.managedExams.filter((e) => e.id !== examId);
    if (state.approvalCenter.selectedExamId === examId) state.approvalCenter.selectedExamId = '';
  }
  if (state.approvalData?.exam?.id === examId) state.approvalData = null;
  if (state.gradingCenter?.managedExams) {
    state.gradingCenter.managedExams = state.gradingCenter.managedExams.filter((e) => e.id !== examId);
    if (state.gradingCenter.selectedExamId === examId) state.gradingCenter.selectedExamId = '';
  }
  if (state.gradingData?.exam?.id === examId) state.gradingData = null;
  if (state.scoresCenter?.managedExams) {
    state.scoresCenter.managedExams = state.scoresCenter.managedExams.filter((e) => e.id !== examId);
    if (state.scoresCenter.selectedExamId === examId) state.scoresCenter.selectedExamId = '';
  }
  if (state.scoresData?.exam?.id === examId) state.scoresData = null;
}

export function clearDeletedPaperCaches(paperId) {
  if (state.authorCenter?.papers) {
    state.authorCenter.papers = state.authorCenter.papers.filter((p) => p.id !== paperId);
    if (state.authorCenter.selectedPaperId === paperId) state.authorCenter.selectedPaperId = '';
  }
  if (state.builder?.paper?.id === paperId) state.builder = null;
  if (state.lobby?.exams) {
    for (const ex of state.lobby.exams) {
      if (ex.paperId === paperId) {
        ex.paperId = '';
        ex.hasSourcePaper = false;
      }
    }
  }
}

export function confirmDeleteExam(exam, onDeleted) {
  const totalCandidates = Number(exam?.stats?.total || 0);
  openConfirmModal({
    title: `删除考试「${exam.title}」？`,
    messageHtml: `
      <p style="margin-bottom:8px">此操作将永久删除该场已发布考试的考生作答记录、上传的实机文件及关联的阅卷任务，且<strong>不可恢复</strong>。</p>
      ${exam.hasSourcePaper
        ? `<div class="exam-handoff-banner" style="margin-bottom:${totalCandidates > 0 ? '8px' : '0'}"><span><strong>试卷已独立隔离：</strong>删除本场考试不会影响「编写试题」中的源试卷与题目，你随时可以重新发布。</span></div>`
        : `<p class="exam-muted" style="margin-bottom:${totalCandidates > 0 ? '8px' : '0'}">提示：本场考试未关联试卷库中的源试卷，如需保留题目模板，可先取消并点击卡片上的「存为试卷」。</p>`}
      ${totalCandidates > 0 ? `<div class="exam-handoff-banner tone-amber" style="margin-bottom:0"><span><strong>注意：</strong>当前已有 <strong>${totalCandidates}</strong> 名考生参加过本场考试，删除后成绩与答卷将同步清空。</span></div>` : ''}
    `,
    confirmText: '确认删除考试',
    confirmClass: 'exam-btn-danger',
    async onConfirm() {
      await api(`/${encodeURIComponent(exam.id)}`, { method: 'DELETE' });
      clearDeletedExamCaches(exam.id);
      toast(exam.hasSourcePaper ? `已删除考试「${exam.title}」（源试卷保留在「编写试题」中）` : `已删除考试「${exam.title}」`);
      await onDeleted?.();
    },
  });
}

export function confirmDeletePaper(paper, onDeleted) {
  const publishedCount = Number(paper?.publishedCount || 0);
  openConfirmModal({
    title: `删除试卷「${paper.title}」？`,
    messageHtml: `
      <p style="margin-bottom:8px">此操作将永久删除试卷库中的该份试卷模板及全部题目、参考附件，且<strong>不可恢复</strong>。</p>
      ${publishedCount > 0
        ? `<div class="exam-handoff-banner" style="margin-bottom:0"><span><strong>已发布考试不受影响：</strong>此前由本试卷发布到「考试发布」的 <strong>${publishedCount}</strong> 场考试持有独立试题快照，考生答卷、审批与成绩均会完整保留。</span></div>`
        : ''}
    `,
    confirmText: '确认删除试卷',
    confirmClass: 'exam-btn-danger',
    async onConfirm() {
      await api(`/papers/${encodeURIComponent(paper.id)}`, { method: 'DELETE' });
      clearDeletedPaperCaches(paper.id);
      toast(`已删除试卷「${paper.title}」`);
      await onDeleted?.();
    },
  });
}

export function computeStageDir(nextTab) {
  const prev = SHELL_TAB_ORDER[state.lastShellTab];
  const next = SHELL_TAB_ORDER[nextTab];
  state.lastShellTab = nextTab;
  if (prev === undefined || next === undefined || prev === next) return 'fade';
  return next > prev ? 'from-right' : 'from-left';
}

export function renderStageSkeleton(kind = 'cards') {
  if (kind === 'cards') {
    return `
      <div class="exam-skeleton-box" style="height:44px;margin-bottom:16px"></div>
      <div class="exam-skeleton-grid">
        <div class="exam-skeleton-box" style="height:220px"></div>
        <div class="exam-skeleton-box" style="height:220px"></div>
      </div>
    `;
  }
  return `
    <div class="exam-skeleton-box" style="height:52px;margin-bottom:16px"></div>
    <div class="exam-skeleton-kpis">
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
      <div class="exam-skeleton-box" style="height:72px"></div>
    </div>
    <div class="exam-skeleton-box" style="height:240px"></div>
  `;
}

export function setStageContent(stage, html, animate = true, dir = state.stageDir) {
  if (!stage) return;
  stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
  stage.innerHTML = html;
  if (animate) {
    void stage.offsetWidth;
    const cls = dir === 'from-right' ? 'is-enter-right' : (dir === 'from-left' ? 'is-enter-left' : 'is-enter-fade');
    stage.classList.add(cls);
    stage.addEventListener('animationend', (ev) => {
      if (ev.target === stage) {
        stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
      }
    }, { once: true });
  }
}

export function runSafeNav(promiseFactory, activeTab = 'publish') {
  return Promise.resolve().then(promiseFactory).catch((err) => {
    const msg = err?.message || '页面加载异常，请重试';
    toast(msg, 4500);
    const app = getAppEl();
    const stage = app?.querySelector?.('#exam-stage');
    if (stage && stage.querySelector('.exam-skeleton-box')) {
      setStageContent(stage, `
        <div class="exam-empty">
          <p><strong>加载失败</strong></p>
          <p class="exam-muted">${esc(msg)}</p>
          <button type="button" class="exam-btn exam-btn-primary" data-exam-nav-retry>重新加载</button>
        </div>
      `, false);
      stage.querySelector('[data-exam-nav-retry]')?.addEventListener('click', () => {
        if (activeTab === 'author') runSafeNav(() => nav.openBuilder(), 'author');
        else if (activeTab === 'approval') runSafeNav(() => nav.openApproval(), 'approval');
        else if (activeTab === 'grading') runSafeNav(() => nav.openGrading(), 'grading');
        else if (activeTab === 'scores') runSafeNav(() => nav.openScores(), 'scores');
        else runSafeNav(() => nav.openLobby(), 'publish');
      });
    }
    return { ok: false, error: err };
  });
}

export function mountWorkspaceShell(activeTab, permissions, actionsHtml = '') {
  const app = getAppEl();
  if (!app) return null;
  if (permissions) state.shellPermissions = permissions;
  const perms = permissions || state.shellPermissions || {};
  const canAccessAuthor = Boolean(perms.canAccessAuthor ?? perms.canManageAny);
  const canAccessApproval = Boolean(perms.canAccessApproval);
  const canAccessGrading = Boolean(perms.canAccessGrading);
  const canAccessScores = Boolean(perms.canAccessScores ?? perms.canManageAny);
  const showTabs = canAccessAuthor || canAccessApproval || canAccessGrading || canAccessScores;
  const approvalPending = Number(perms.approvalPendingCount ?? perms.pendingApprovalTotal ?? 0);
  const gradingPending = Number(perms.gradingPendingCount ?? perms.openGradingTasksCount ?? 0);

  const tabDefs = [{ kind: 'publish', label: '考试发布', iconName: 'book', count: 0, tone: '' }];
  if (canAccessAuthor) {
    tabDefs.push({
      kind: 'author',
      label: '编写试题',
      iconName: 'pencil',
      count: 0,
      tone: '',
    });
  }
  if (canAccessApproval) {
    tabDefs.push({
      kind: 'approval',
      label: '考卷审批',
      iconName: 'shield-check',
      count: approvalPending,
      tone: approvalPending > 0 ? 'is-alert' : '',
    });
  }
  if (canAccessGrading) {
    tabDefs.push({
      kind: 'grading',
      label: '阅卷中心',
      iconName: 'tasklist',
      count: gradingPending,
      tone: gradingPending > 0 ? 'is-accent' : '',
    });
  }
  if (canAccessScores) {
    tabDefs.push({
      kind: 'scores',
      label: '成绩汇总',
      iconName: 'graph',
      count: 0,
      tone: '',
    });
  }
  const tabsSignature = showTabs ? tabDefs.map((t) => t.kind).join(',') : 'none';

  let shell = app.querySelector('[data-exam-shell]');
  if (!shell || shell.dataset.tabsSig !== tabsSignature) {
    app.innerHTML = `
      <div class="exam-shell" data-exam-shell data-tabs-sig="${esc(tabsSignature)}">
        <header class="exam-page-head${showTabs ? '' : ' no-tabs'}">
          <div class="exam-page-title-wrap">
            <h1>${icon('shield-check')}在线考试</h1>
          </div>
          <div class="exam-page-actions" id="exam-shell-actions">${actionsHtml}</div>
        </header>
        ${showTabs ? `
          <nav class="exam-nav-tabs" role="tablist" aria-label="在线考试功能分区">
            ${tabDefs.map((t) => `
              <button type="button" role="tab" class="exam-nav-tab" data-kind="${esc(t.kind)}" aria-selected="${String(activeTab === t.kind)}">
                ${icon(t.iconName)}<span>${esc(t.label)}</span>${t.count > 0 ? `<span class="exam-nav-counter ${t.tone}" data-tab-counter="${esc(t.kind)}">${t.count}</span>` : `<span class="exam-nav-counter" data-tab-counter="${esc(t.kind)}" hidden>0</span>`}
              </button>
            `).join('')}
          </nav>
        ` : ''}
        <div class="exam-stage" id="exam-stage"></div>
      </div>
    `;
    shell = app.querySelector('[data-exam-shell]');
    shell.querySelectorAll('.exam-nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.kind;
        if (target === 'publish' && state.view !== 'lobby') runSafeNav(() => nav.openLobby(), 'publish');
        else if (target === 'author' && state.view !== 'builder') runSafeNav(() => nav.openBuilder(), 'author');
        else if (target === 'approval' && state.view !== 'approval') runSafeNav(() => nav.openApproval(), 'approval');
        else if (target === 'grading' && state.view !== 'grading') runSafeNav(() => nav.openGrading(), 'grading');
        else if (target === 'scores' && state.view !== 'scores') runSafeNav(() => nav.openScores(), 'scores');
      });
    });
  } else {
    // Keep .exam-nav-tabs mounted in place so /ui/motion.js glides the orange underline cleanly!
    const actionsEl = shell.querySelector('#exam-shell-actions');
    if (actionsEl) actionsEl.innerHTML = actionsHtml;
    const tabsByKind = new Map(tabDefs.map((t) => [t.kind, t]));
    shell.querySelectorAll('.exam-nav-tab').forEach((btn) => {
      const k = btn.dataset.kind;
      btn.setAttribute('aria-selected', String(k === activeTab));
      const def = tabsByKind.get(k);
      const badge = btn.querySelector('[data-tab-counter]');
      if (badge && def) {
        if (def.count > 0) {
          badge.hidden = false;
          badge.textContent = String(def.count);
          badge.className = `exam-nav-counter ${def.tone}`;
        } else {
          badge.hidden = true;
        }
      }
    });
  }

  return shell.querySelector('#exam-stage');
}
