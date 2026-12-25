import {
  REVIEW_STATUS_META,
  api,
  beginRoute,
  esc,
  formatDateTime,
  getAppRoot,
  icon,
  nav,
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

export async function openStats(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = beginRoute();
  const prevView = state.view;
  state.stageDir = computeStageDir('stats');
  state.view = 'stats';
  if (groupKey !== null) state.statsGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/stats/${encodeURIComponent(selectedHomeworkId)}` : '#/stats';
  syncHash(initialHash);

  if (state.shellPermissions && prevView !== 'stats') {
    const stage = mountWorkspaceShell('stats', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/stats-center');
    if (seq !== state.navSeq) return;
    state.statsCenter = center;
    const managed = center.managedHomeworks || [];
    if (state.statsGroupFilter === null) {
      if (!center.permissions?.canManageAll && managed.length) {
        state.statsGroupFilter = managed[0].track || 'all';
      } else {
        state.statsGroupFilter = 'all';
      }
    }
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.statsGroupFilter !== 'all' && target.track !== state.statsGroupFilter) {
        state.statsGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.statsGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.statsGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered[0]?.id || '');
    const finalHash = pickId ? `#/stats/${encodeURIComponent(pickId)}` : '#/stats';
    syncHash(finalHash);
    if (pickId) {
      const data = await api(`/${encodeURIComponent(pickId)}/submissions`);
      if (seq !== state.navSeq) return;
      state.statsData = data;
    } else {
      state.statsData = null;
    }
    renderStats(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await nav.openLobby();
  }
}

export function renderStats(animate = true) {
  const app = getAppRoot();
  const center = state.statsCenter;
  if (!center) return openStats();
  if (!app) return;
  const managed = center.managedHomeworks || [];
  const tracks = center.tracks || [];
  const activeGroup = state.statsGroupFilter || 'all';
  const groupTabs = resolveGroupList(tracks, managed);
  const filteredHomeworks = activeGroup === 'all' ? managed : managed.filter((h) => h.track === activeGroup);
  const data = state.statsData && filteredHomeworks.some((h) => h.id === state.statsData.homework?.id)
    ? state.statsData
    : null;
  const groupLabel = getGroupLabel(tracks, activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);

  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:14px" role="group" aria-label="按组别统计筛选">
      <span class="hw-selector-label">作业组别</span>
      ${groupTabs.map((g) => `
        <button type="button" class="hw-pill" data-stats-group="${esc(g.id)}" aria-pressed="${String(activeGroup === g.id)}">
          <span>${esc(g.label)}</span>
          ${g.count > 0 ? `<span class="hw-pill-count">${g.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  if (!managed.length || !filteredHomeworks.length || !data) {
    const stage = mountWorkspaceShell('stats', center.permissions, `<button type="button" class="hw-btn hw-btn-sm" id="hw-stats-refresh">${icon('sync')}刷新</button>`);
    if (!stage) return;
    const emptyTitle = activeGroup === 'all' ? '当前暂无可统计的已发布作业' : `${groupLabel}暂无可统计的已发布作业`;
    const emptyDesc = activeGroup === 'all'
      ? '发布作业后，此处将按组别汇总提交率、未提交名单、逾期情况、分数分布与成绩排名。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。发布${groupLabel}作业后将在此汇总提交率与成绩分布。`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <button type="button" class="hw-btn hw-btn-primary" id="hw-stats-goto-pub">前往发布作业</button>
      </div>
    `, animate);
    stage.querySelectorAll('[data-stats-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.statsGroup !== activeGroup) void openStats('', { groupKey: b.dataset.statsGroup, animate: false });
      };
    });
    app.querySelector('#hw-stats-refresh')?.addEventListener('click', () => void openStats('', { groupKey: activeGroup, animate: false }));
    stage.querySelector('#hw-stats-goto-pub')?.addEventListener('click', () => void nav.openPublish('', { groupKey: activeGroup }));
    return;
  }

  const { homework: hw, submissions = [], missingMembers = [], scoreDistribution = [] } = data;
  const stats = hw.stats || {};
  const submitted = submissions.filter((s) => s.status === 'submitted');
  const approvedSubs = submitted.filter((s) => s.reviewStatus === 'approved');
  const gradedSubs = approvedSubs.filter((s) => s.gradingStatus === 'graded');
  const pendingGradeSubs = approvedSubs.filter((s) => s.gradingStatus !== 'graded');
  const pendingAppSubs = submitted.filter((s) => s.reviewStatus === 'pending_approval' || s.reviewStatus === 'none');
  const rejectedSubs = submitted.filter((s) => s.reviewStatus === 'rejected');

  // Dense ranking among approved submissions
  const rankById = new Map();
  const ranked = [...approvedSubs].sort(
    (a, b) => Number(b.totalScore || 0) - Number(a.totalScore || 0)
      || String(a.submittedAt || '').localeCompare(String(b.submittedAt || '')),
  );
  let curRank = 0;
  let prevScore = null;
  ranked.forEach((s, i) => {
    const sc = Number(s.totalScore || 0);
    if (prevScore === null || sc < prevScore) { curRank = i + 1; prevScore = sc; }
    rankById.set(s.id, curRank);
  });

  // Unified rows: submitted + missing
  const allMemberRows = [
    ...submitted.map((s) => ({ kind: 'submitted', sub: s, student: s.student })),
    ...missingMembers.map((m) => ({ kind: 'missing', sub: null, student: m, hasDraft: m.hasDraft })),
  ];

  const buildMemberTableRows = () => {
    const q = state.statsQuery.trim().toLowerCase();
    const rows = allMemberRows.filter((r) => {
      if (q) {
        const hay = `${r.student.name} ${r.student.username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const f = state.statsMemberFilter;
      if (f === 'submitted') return r.kind === 'submitted';
      if (f === 'graded') return r.kind === 'submitted' && r.sub.gradingStatus === 'graded';
      if (f === 'pending_grade') return r.kind === 'submitted' && r.sub.reviewStatus === 'approved' && r.sub.gradingStatus !== 'graded';
      if (f === 'pending_approval') return r.kind === 'submitted' && (r.sub.reviewStatus === 'pending_approval' || r.sub.reviewStatus === 'none');
      if (f === 'rejected') return r.kind === 'submitted' && r.sub.reviewStatus === 'rejected';
      if (f === 'missing') return r.kind === 'missing';
      return true;
    });

    rows.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'submitted' ? -1 : 1;
      if (a.kind === 'missing') return a.student.name.localeCompare(b.student.name, 'zh-CN');
      if (state.statsSort === 'score_desc') return Number(b.sub.totalScore || 0) - Number(a.sub.totalScore || 0);
      if (state.statsSort === 'submitted_desc') return String(b.sub.submittedAt || '').localeCompare(String(a.sub.submittedAt || ''));
      return a.student.name.localeCompare(b.student.name, 'zh-CN');
    });

    if (!rows.length) {
      return '<tr><td colspan="7" style="text-align:center;padding:34px" class="hw-muted">当前筛选条件下没有匹配记录。</td></tr>';
    }
    return rows.map((r) => {
      if (r.kind === 'missing') {
        return `
          <tr style="opacity:0.78">
            <td><span class="hw-muted">—</span></td>
            <td><strong>${esc(r.student.name)}</strong><div class="hw-muted" style="font-size:12px">@${esc(r.student.username)}</div></td>
            <td><span class="hw-badge tone-red">${r.hasDraft ? '仅保存草稿' : '未提交'}</span></td>
            <td class="hw-muted">—</td>
            <td class="hw-muted">—</td>
            <td><span class="hw-badge">未提交</span></td>
            <td class="hw-muted">—</td>
          </tr>
        `;
      }
      const s = r.sub;
      const rank = rankById.get(s.id);
      const rankCls = rank === 1 ? ' is-top1' : (rank === 2 ? ' is-top2' : (rank === 3 ? ' is-top3' : ''));
      const pct = hw.totalPoints > 0 ? Math.min(100, Math.round((Number(s.totalScore || 0) / hw.totalPoints) * 100)) : 0;
      const revMeta = REVIEW_STATUS_META[s.reviewStatus] || REVIEW_STATUS_META.pending_approval;
      return `
        <tr>
          <td>${rank ? `<span class="hw-rank-pill${rankCls}">#${rank}</span>` : '<span class="hw-muted">—</span>'}</td>
          <td>
            <strong>${esc(s.student.name)}</strong>
            <div class="hw-muted" style="font-size:12px">@${esc(s.student.username)}${s.revision > 1 ? ` · 第 ${s.revision} 次` : ''}</div>
          </td>
          <td>
            <div>${formatDateTime(s.submittedAt)}</div>
            ${s.isLate ? '<span class="hw-badge tone-amber">逾期</span>' : '<span class="hw-badge tone-green">按时</span>'}
          </td>
          <td><span class="hw-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span></td>
          <td style="min-width:150px">
            <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px">
              <strong>${s.totalScore}</strong>
              <span class="hw-muted">/ ${hw.totalPoints} (${pct}%)</span>
            </div>
            <div class="hw-progress-bar"><div class="hw-progress-fill" style="width:${pct}%"></div></div>
          </td>
          <td><span class="hw-badge tone-${s.gradingStatus === 'graded' ? 'green' : 'amber'}">${s.gradingStatus === 'graded' ? '已批改' : '待批改'}</span></td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="hw-btn hw-btn-sm hw-btn-blue" data-stats-grade="${esc(s.id)}">批改 / 复核</button>
              <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions/${encodeURIComponent(s.id)}/files.zip" download>ZIP</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  };

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" id="hw-stats-refresh">${icon('sync')}刷新</button>
    <a class="hw-btn hw-btn-sm hw-btn-primary" href="/api/homework/${encodeURIComponent(hw.id)}/stats.csv" download>${icon('download')}导出统计 CSV</a>
    <a class="hw-btn hw-btn-sm" href="/api/homework/${encodeURIComponent(hw.id)}/submissions.zip" download>${icon('download')}全员附件 ZIP</a>
  `;
  const stage = mountWorkspaceShell('stats', center.permissions, actionsHtml);
  if (!stage) return;
  const distTotal = Math.max(1, approvedSubs.length);

  const stageHtml = `
    ${groupBarHtml}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <strong>${icon('table')}组别作业统计总览（${filteredHomeworks.length} 份作业，点击行切换详情）</strong>
      </div>
      <div class="hw-panel-body" style="padding:0">
        <div class="hw-table-wrap" style="border:0;border-radius:0">
          <table class="hw-table">
            <thead>
              <tr><th>作业名称</th><th>组别</th><th>截止时间</th><th>提交率（已交/应交）</th><th>逾期</th><th>待审</th><th>已批</th><th>平均分</th></tr>
            </thead>
            <tbody>
              ${filteredHomeworks.map((item) => {
                const st = item.stats || {};
                const selected = item.id === hw.id;
                return `
                  <tr class="${selected ? 'is-selected' : ''}" data-pick-stats-hw="${esc(item.id)}" style="cursor:pointer">
                    <td><strong>${esc(item.title)}</strong></td>
                    <td><span class="hw-badge tone-purple">${esc(item.trackLabel)}</span></td>
                    <td class="hw-muted">${item.dueAt ? formatDateTime(item.dueAt) : '不限时'}</td>
                    <td style="min-width:150px">
                      <div style="font-size:12px;margin-bottom:3px"><strong>${st.submittedCount ?? 0} / ${st.expectedCount ?? 0}</strong> (${st.submitRate ?? 0}%)</div>
                      <div class="hw-progress-bar"><div class="hw-progress-fill tone-blue" style="width:${Math.min(100, st.submitRate ?? 0)}%"></div></div>
                    </td>
                    <td>${st.late ?? 0}</td>
                    <td>${st.pendingApproval > 0 ? `<strong style="color:var(--hw-amber)">${st.pendingApproval}</strong>` : 0}</td>
                    <td>${st.graded ?? 0} / ${st.approved ?? 0}</td>
                    <td><strong>${st.avgScore ?? '—'}</strong> <span class="hw-muted">/ ${item.totalPoints}</span></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <div class="hw-kpi-row">
      <div class="hw-kpi tone-blue">
        <span class="hw-muted">提交率（已交 / 应交）</span>
        <strong>${stats.submitRate ?? 0}% <span class="hw-muted" style="font-size:13px;font-weight:500">(${stats.submittedCount ?? 0}/${stats.expectedCount ?? 0})</span></strong>
      </div>
      <div class="hw-kpi ${missingMembers.length > 0 ? 'tone-red' : 'tone-green'}">
        <span class="hw-muted">按时 / 逾期 / 未交</span>
        <strong>${stats.onTime ?? 0} / ${stats.late ?? 0} / ${missingMembers.length}</strong>
      </div>
      <div class="hw-kpi tone-green">
        <span class="hw-muted">已完成批改 / 已审批</span>
        <strong>${gradedSubs.length} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${approvedSubs.length}</span></strong>
      </div>
      <div class="hw-kpi tone-purple">
        <span class="hw-muted">平均分（满分 ${hw.totalPoints}）</span>
        <strong>${stats.avgScore ?? '—'}${stats.passRate !== null && stats.passRate !== undefined ? ` <span class="hw-muted" style="font-size:12px;font-weight:500">及格率 ${stats.passRate}%</span>` : ''}</strong>
      </div>
      <div class="hw-kpi">
        <span class="hw-muted">最高分 / 最低分</span>
        <strong>${stats.maxScore ?? '—'} <span class="hw-muted" style="font-size:13px;font-weight:500">/ ${stats.minScore ?? '—'}</span></strong>
      </div>
    </div>

    ${approvedSubs.length > 0 ? `
      <section class="hw-panel">
        <div class="hw-panel-head"><strong>成绩分布（已审批 ${approvedSubs.length} 份）</strong></div>
        <div class="hw-panel-body">
          <div class="hw-dist-grid">
            ${scoreDistribution.map((b) => {
              const p = Math.round((b.count / distTotal) * 100);
              return `
                <div class="hw-dist-item">
                  <div class="hw-dist-head"><span>${esc(b.label)}</span><strong>${b.count} 人 (${p}%)</strong></div>
                  <div class="hw-progress-bar"><div class="hw-progress-fill tone-blue" style="width:${p}%"></div></div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </section>
    ` : ''}

    <section class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('graph')}成员提交与成绩明细 · ${esc(hw.title)}</strong>
          ${hw.targetMode === 'selected' ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">指定 ${hw.targetCount} 人</span>` : ''}
        </div>
        <div class="hw-stats-toolbar">
          <div class="hw-filter-bar">
            ${[
              ['all', `全部 (${allMemberRows.length})`],
              ['submitted', `已提交 (${submitted.length})`],
              ['graded', `已批改 (${gradedSubs.length})`],
              ['pending_grade', `待批改 (${pendingGradeSubs.length})`],
              ['pending_approval', `待审批 (${pendingAppSubs.length})`],
              ['rejected', `已驳回 (${rejectedSubs.length})`],
              ['missing', `未提交 (${missingMembers.length})`],
            ].map(([k, label]) => `
              <button type="button" class="hw-pill" data-stats-filter="${k}" aria-pressed="${String(state.statsMemberFilter === k)}">${label}</button>
            `).join('')}
          </div>
          <select class="hw-select" id="hw-stats-sort" style="width:auto">
            <option value="score_desc" ${state.statsSort === 'score_desc' ? 'selected' : ''}>按总分从高到低</option>
            <option value="submitted_desc" ${state.statsSort === 'submitted_desc' ? 'selected' : ''}>按提交时间</option>
            <option value="name_asc" ${state.statsSort === 'name_asc' ? 'selected' : ''}>按姓名排序</option>
          </select>
          <input type="search" class="hw-input hw-stats-search" id="hw-stats-search" value="${esc(state.statsQuery)}" placeholder="搜索姓名 / 用户名…">
        </div>
      </div>
      <div class="hw-panel-body" style="padding:0">
        <div class="hw-table-wrap" style="border:0;border-radius:0">
          <table class="hw-table">
            <thead>
              <tr><th>排名</th><th>成员</th><th>提交情况</th><th>审批状态</th><th>总分 / 得分率</th><th>批改状态</th><th>操作</th></tr>
            </thead>
            <tbody id="hw-stats-tbody">${buildMemberTableRows()}</tbody>
          </table>
        </div>
      </div>
    </section>
  `;

  setStageContent(stage, stageHtml, animate);
  const bindRowBtns = () => {
    stage.querySelectorAll('[data-stats-grade]').forEach((b) => {
      b.onclick = () => void nav.openGrade(hw.id, b.dataset.statsGrade, 'stats');
    });
  };
  const refreshRows = () => {
    const tbody = stage.querySelector('#hw-stats-tbody');
    if (tbody) { tbody.innerHTML = buildMemberTableRows(); bindRowBtns(); }
  };
  bindRowBtns();

  app.querySelector('#hw-stats-refresh')?.addEventListener('click', () => void openStats(hw.id, { groupKey: activeGroup, animate: false }));
  stage.querySelectorAll('[data-stats-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.statsGroup !== activeGroup) void openStats('', { groupKey: b.dataset.statsGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-pick-stats-hw]').forEach((tr) => {
    tr.onclick = () => { if (tr.dataset.pickStatsHw !== hw.id) void openStats(tr.dataset.pickStatsHw, { groupKey: activeGroup, animate: false }); };
  });
  stage.querySelectorAll('[data-stats-filter]').forEach((b) => {
    b.onclick = () => {
      state.statsMemberFilter = b.dataset.statsFilter;
      stage.querySelectorAll('[data-stats-filter]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.statsFilter === state.statsMemberFilter)));
      refreshRows();
    };
  });
  stage.querySelector('#hw-stats-sort')?.addEventListener('change', (e) => { state.statsSort = e.target.value; refreshRows(); });
  stage.querySelector('#hw-stats-search')?.addEventListener('input', (e) => { state.statsQuery = e.target.value; refreshRows(); });
}
