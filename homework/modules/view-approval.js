import {
  REVIEW_STATUS_META,
  api,
  beginRoute,
  esc,
  formatDateTime,
  getAppRoot,
  getModalRoot,
  icon,
  nav,
  openConfirmModal,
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

export async function openApproval(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = beginRoute();
  const prevView = state.view;
  state.stageDir = computeStageDir('approval');
  state.view = 'approval';
  if (groupKey !== null) state.approvalGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/approval/${encodeURIComponent(selectedHomeworkId)}` : '#/approval';
  syncHash(initialHash);

  if (state.shellPermissions && prevView !== 'approval') {
    const stage = mountWorkspaceShell('approval', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/approval-center');
    if (seq !== state.navSeq) return;
    state.approvalCenter = center;
    const managed = center.managedHomeworks || [];
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.approvalGroupFilter !== 'all' && target.track !== state.approvalGroupFilter) {
        state.approvalGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.approvalGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.approvalGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered.find((h) => Number(h.stats?.pendingApproval || 0) > 0)?.id || filtered[0]?.id || '');
    const finalHash = pickId ? `#/approval/${encodeURIComponent(pickId)}` : '#/approval';
    syncHash(finalHash);
    if (pickId) {
      const data = await api(`/${encodeURIComponent(pickId)}/submissions`);
      if (seq !== state.navSeq) return;
      state.approvalData = data;
    } else {
      state.approvalData = null;
    }
    renderApproval(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await nav.openLobby();
  }
}

export function renderApproval(animate = true) {
  const app = getAppRoot();
  const center = state.approvalCenter;
  if (!center) return openApproval();
  if (!app) return;
  const managed = center.managedHomeworks || [];
  const activeGroup = state.approvalGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const data = state.approvalData && filteredManaged.some((h) => h.id === state.approvalData.homework?.id)
    ? state.approvalData
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选审批作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-app-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredManaged.length || !data) {
    const stage = mountWorkspaceShell('approval', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-approval-refresh">${icon('sync')}刷新</button>`);
    if (!stage) return;
    const emptyTitle = activeGroup === 'all' ? '暂无可审批的已发布作业' : `${groupLabel}暂无可审批的已发布作业`;
    const emptyDesc = activeGroup === 'all'
      ? '请先在「发布」页创建并发布作业，成员提交后将在此处进入审批流程。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。可前往「发布」为${groupLabel}发布作业，或切换上方组别查看其他组。`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-goto-publish">前往发布作业</button>
      </div>
    `, animate);
    app.querySelector('#hw-approval-refresh')?.addEventListener('click', () => void openApproval('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-goto-publish')?.addEventListener('click', () => void nav.openPublish('', { groupKey: activeGroup }));
    stage.querySelectorAll('[data-app-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.appGroup !== activeGroup) void openApproval('', { groupKey: b.dataset.appGroup, animate: false });
      };
    });
    return;
  }

  const { homework: hw, submissions = [] } = data;
  const submitted = submissions.filter((s) => s.status === 'submitted');
  const pendingSubs = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none');
  const approvedCount = submitted.filter((s) => s.reviewStatus === 'approved').length;
  const rejectedCount = submitted.filter((s) => s.reviewStatus === 'rejected').length;
  const lateCount = submitted.filter((s) => s.isLate).length;

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-approval-refresh">${icon('sync')}刷新</button>
    ${pendingSubs.length > 0 ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-approve-all">${icon('check')}一键审批全部待审 (${pendingSubs.length})</button>` : ''}
  `;
  const stage = mountWorkspaceShell('approval', center.permissions, actionsHtml);
  if (!stage) return;

  const stageHtml = `
    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要审批的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const pend = Number(h.stats?.pendingApproval || 0);
        return `
          <button type="button" class="hw-selector-btn" data-switch-app="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            ${pend > 0 ? `<span class="hw-badge tone-amber">待审 ${pend}</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-blue"><span class="hw-muted">已提交人数</span><strong>${submitted.length}</strong></div>
      <div class="hw-kpi tone-amber"><span class="hw-muted">待组长审批</span><strong>${pendingSubs.length}</strong></div>
      <div class="hw-kpi tone-green"><span class="hw-muted">已审批通过</span><strong>${approvedCount}</strong></div>
      <div class="hw-kpi tone-red"><span class="hw-muted">已驳回待重交</span><strong>${rejectedCount}</strong></div>
      <div class="hw-kpi"><span class="hw-muted">逾期补交</span><strong>${lateCount}</strong></div>
    </div>

    ${approvedCount > 0 ? `
      <div class="hw-banner tone-green">
        <span><strong>审批进度：</strong>本作业已有 <strong>${approvedCount}</strong> 份提交审批通过${pendingSubs.length ? `（另有 ${pendingSubs.length} 份待审）` : ''}，可前往「批改」下发作业批改任务给组员。</span>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-goto-grading">${icon('tasklist')}前往批改派发任务 →</button>
      </div>
    ` : `
      <div class="hw-banner tone-blue">
        <span><strong>审批说明：</strong>成员提交作业后自动进入待审批状态。组长核验提交完整性无误后点击「审批通过」，即可进入「批改」下发批改任务；若附件缺失或格式不符可「驳回重做」。</span>
      </div>
    `}

    <div class="hw-table-wrap">
      <table class="hw-table">
        <thead>
          <tr>
            <th>提交成员</th>
            <th>提交时间与时效</th>
            <th>提交文件</th>
            <th>审批状态</th>
            <th>审批操作</th>
          </tr>
        </thead>
        <tbody>
          ${submitted.length ? submitted.map((s) => {
            const revMeta = REVIEW_STATUS_META[s.reviewStatus] || REVIEW_STATUS_META.pending_approval;
            return `
              <tr>
                <td>
                  <strong>${esc(s.student.name)}</strong>
                  <div class="hw-muted" style="font-size:12px">@${esc(s.student.username)}${s.revision > 1 ? ` · 第 ${s.revision} 次重交` : ''}</div>
                </td>
                <td>
                  <div>${formatDateTime(s.submittedAt)}</div>
                  <div style="margin-top:3px">${s.isLate ? '<span class="hw-badge tone-amber">逾期补交</span>' : '<span class="hw-badge tone-green">按时提交</span>'}</div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                    <span class="hw-badge tone-blue">${s.fileCount} 个文件</span>
                  </div>
                </td>
                <td>
                  <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
                    <span class="hw-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
                    ${s.reviewApproverName ? `<span class="hw-muted" style="font-size:11.5px">${esc(s.reviewApproverName)}${s.reviewNote ? `：${esc(s.reviewNote)}` : ''}</span>` : ''}
                  </div>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    ${s.reviewStatus !== 'approved' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" data-approve-sub="${esc(s.id)}" data-stu="${esc(s.student.name)}">审批通过</button>` : ''}
                    ${s.reviewStatus !== 'rejected' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-reject-sub="${esc(s.id)}" data-stu="${esc(s.student.name)}">驳回重做</button>` : ''}
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-inspect-sub="${esc(s.id)}">查看详情</button>
                    <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
                  </div>
                </td>
              </tr>
            `;
          }).join('') : '<tr><td colspan="5" style="text-align:center;padding:34px" class="hw-muted">暂无已提交的作业。</td></tr>'}
        </tbody>
      </table>
    </div>
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelector('#hw-approval-refresh')?.addEventListener('click', () => void openApproval(hw.id));
  stage.querySelector('#hw-goto-grading')?.addEventListener('click', () => void nav.openGrading(hw.id));
  stage.querySelectorAll('[data-app-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.appGroup !== activeGroup) void openApproval('', { groupKey: b.dataset.appGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-app]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchApp !== hw.id) void openApproval(b.dataset.switchApp, { animate: false }); };
  });

  app.querySelector('#hw-approve-all')?.addEventListener('click', () => {
    openConfirmModal({
      title: `一键审批全部 ${pendingSubs.length} 份待审作业？`,
      messageHtml: `
        <p style="margin-bottom:8px">审批通过后即可在「批改」页下发批改任务给组员。</p>
        <div class="hw-field"><label>审批备注（选填）</label><input class="hw-input" id="hw-batch-note" placeholder="例如：提交材料完整，准予批改"></div>
      `,
      confirmText: '全部审批通过',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const note = getModalRoot()?.querySelector('#hw-batch-note')?.value || '';
        const res = await api(`/${encodeURIComponent(hw.id)}/submissions/approve-batch`, {
          method: 'POST',
          data: { submissionIds: pendingSubs.map((s) => s.id), note },
        });
        toast(`已批量审批通过 ${res.approvedCount} 份作业`);
        await openApproval(hw.id);
      },
    });
  });

  stage.querySelectorAll('[data-approve-sub]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(b.dataset.approveSub)}/approve`, {
          method: 'POST',
          data: { decision: 'approved' },
        });
        toast(`已审批通过「${b.dataset.stu}」的作业`);
        await openApproval(hw.id);
      } catch (err) {
        toast(err.message);
        b.disabled = false;
      }
    };
  });

  stage.querySelectorAll('[data-reject-sub]').forEach((b) => {
    b.onclick = () => openConfirmModal({
      title: `驳回「${b.dataset.stu}」的作业？`,
      messageHtml: `
        <p style="margin-bottom:8px">驳回后将发送通知提醒该成员修改重交，并自动移除未完成的批改任务项。</p>
        <div class="hw-field"><label>驳回原因（建议填写，方便成员修改）</label><input class="hw-input" id="hw-reject-note" placeholder="例如：缺少工程截图或原理图文件，请补充后重交"></div>
      `,
      confirmText: '确认驳回',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        const note = getModalRoot()?.querySelector('#hw-reject-note')?.value || '';
        await api(`/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(b.dataset.rejectSub)}/approve`, {
          method: 'POST',
          data: { decision: 'rejected', note },
        });
        toast(`已驳回「${b.dataset.stu}」的作业`);
        await openApproval(hw.id);
      },
    });
  });

  stage.querySelectorAll('[data-inspect-sub]').forEach((b) => {
    b.onclick = () => void nav.openGrade(hw.id, b.dataset.inspectSub, 'approval');
  });
}
