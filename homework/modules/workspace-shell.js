import {
  SHELL_TAB_ORDER,
  esc,
  getAppRoot,
  icon,
  nav,
  state,
  toast,
} from './state.js';

export const TRACK_TO_TEAM_NAME = {
  mechanical: '机械组',
  embedded: '电控组',
  algorithm: '算法组',
  hardware: '硬件组',
  media: '宣运组',
};

export const TEAM_NAME_TO_TRACK = Object.fromEntries(
  Object.entries(TRACK_TO_TEAM_NAME).map(([k, v]) => [v, k]),
);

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
      <div class="hw-skeleton-box" style="height:40px;margin-bottom:14px"></div>
      <div class="hw-skeleton-grid">
        <div class="hw-skeleton-box" style="height:210px"></div>
        <div class="hw-skeleton-box" style="height:210px"></div>
      </div>
    `;
  }
  return `
    <div class="hw-skeleton-box" style="height:48px;margin-bottom:14px"></div>
    <div class="hw-skeleton-kpis">
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
      <div class="hw-skeleton-box" style="height:72px"></div>
    </div>
    <div class="hw-skeleton-box" style="height:230px"></div>
  `;
}

export function setStageContent(stage, html, animate = true, dir = state.stageDir) {
  if (!stage) return;
  if (animate) {
    stage.classList.remove('is-enter-right', 'is-enter-left', 'is-enter-fade');
    stage.innerHTML = html;
    void stage.offsetWidth;
    const cls = dir === 'from-right' ? 'is-enter-right' : (dir === 'from-left' ? 'is-enter-left' : 'is-enter-fade');
    stage.classList.add(cls);
  } else {
    stage.innerHTML = html;
  }
}

export function runSafeNav(
  fn,
  fallbackTab = '',
  { rootEl = getAppRoot(), currentView = null, onErrorToast = toast } = {},
) {
  return Promise.resolve()
    .then(() => fn())
    .catch((err) => {
      onErrorToast?.(err?.message || '页面切换异常，请重试');
      if (fallbackTab && rootEl && typeof rootEl.querySelectorAll === 'function') {
        const activeView = currentView ?? state.view;
        rootEl.querySelectorAll('.hw-nav-tab').forEach((btn) => {
          btn.setAttribute('aria-selected', String(btn.dataset?.kind === activeView));
        });
      }
    });
}

export function mountWorkspaceShell(activeTab, permissions, actionsHtml = '') {
  const app = getAppRoot();
  if (!app) return null;
  if (permissions) state.shellPermissions = permissions;
  const perms = permissions || state.shellPermissions || {};
  const canAccessPublish = Boolean(perms.canAccessPublish ?? perms.canManageAny);
  const canAccessApproval = Boolean(perms.canAccessApproval ?? perms.canManageAny);
  const canAccessGrading = Boolean(perms.canAccessGrading);
  const canAccessStats = Boolean(perms.canAccessStats ?? perms.canManageAny);
  const showTabs = canAccessPublish || canAccessApproval || canAccessGrading || canAccessStats;
  const approvalPending = Number(perms.approvalPendingCount || 0);
  const gradingPending = Number(perms.gradingPendingCount || 0);

  const tabDefs = [{ kind: 'list', label: '作业', iconName: 'book', count: 0, tone: '' }];
  if (canAccessPublish) {
    tabDefs.push({ kind: 'publish', label: '发布', iconName: 'pencil', count: 0, tone: '' });
  }
  if (canAccessApproval) {
    tabDefs.push({
      kind: 'approval',
      label: '审批',
      iconName: 'shield-check',
      count: approvalPending,
      tone: approvalPending > 0 ? 'is-alert' : '',
    });
  }
  if (canAccessGrading) {
    tabDefs.push({
      kind: 'grading',
      label: '批改',
      iconName: 'tasklist',
      count: gradingPending,
      tone: gradingPending > 0 ? 'is-accent' : '',
    });
  }
  if (canAccessStats) {
    tabDefs.push({ kind: 'stats', label: '统计', iconName: 'graph', count: 0, tone: '' });
  }
  const tabsSignature = showTabs ? tabDefs.map((t) => t.kind).join(',') : 'none';

  let shell = app.querySelector('[data-hw-shell]');
  if (!shell || shell.dataset.tabsSig !== tabsSignature) {
    app.innerHTML = `
      <div class="hw-shell" data-hw-shell data-tabs-sig="${esc(tabsSignature)}">
        <header class="hw-page-head${showTabs ? '' : ' no-tabs'}">
          <div class="hw-page-title-wrap">
            <h1>${icon('pencil')}作业中心</h1>
          </div>
          <div class="hw-page-actions" id="hw-shell-actions">${actionsHtml}</div>
        </header>
        ${showTabs ? `
          <nav class="hw-nav-tabs" role="tablist" aria-label="作业功能分区">
            ${tabDefs.map((t) => `
              <button type="button" role="tab" class="hw-nav-tab" data-kind="${esc(t.kind)}" aria-selected="${String(activeTab === t.kind)}">
                ${icon(t.iconName)}<span>${esc(t.label)}</span>${t.count > 0 ? `<span class="hw-nav-counter ${t.tone}" data-tab-counter="${esc(t.kind)}">${t.count}</span>` : `<span class="hw-nav-counter" data-tab-counter="${esc(t.kind)}" hidden>0</span>`}
              </button>
            `).join('')}
          </nav>
        ` : ''}
        <div class="hw-stage" id="homework-stage"></div>
      </div>
    `;
    shell = app.querySelector('[data-hw-shell]');
    shell.querySelectorAll('.hw-nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.kind;
        if (target === 'list' && state.view !== 'list') void runSafeNav(() => nav.openLobby(), 'list');
        else if (target === 'publish' && state.view !== 'publish') void runSafeNav(() => nav.openPublish(), 'publish');
        else if (target === 'approval' && state.view !== 'approval') void runSafeNav(() => nav.openApproval(), 'approval');
        else if (target === 'grading' && state.view !== 'grading') void runSafeNav(() => nav.openGrading(), 'grading');
        else if (target === 'stats' && state.view !== 'stats') void runSafeNav(() => nav.openStats(), 'stats');
      });
    });
  } else {
    const actionsEl = shell.querySelector('#hw-shell-actions');
    if (actionsEl) actionsEl.innerHTML = actionsHtml;
    const tabsByKind = new Map(tabDefs.map((t) => [t.kind, t]));
    shell.querySelectorAll('.hw-nav-tab').forEach((btn) => {
      const k = btn.dataset.kind;
      btn.setAttribute('aria-selected', String(k === activeTab));
      const def = tabsByKind.get(k);
      const badge = btn.querySelector('[data-tab-counter]');
      if (badge && def) {
        if (def.count > 0) {
          badge.hidden = false;
          badge.textContent = String(def.count);
          badge.className = `hw-nav-counter ${def.tone}`;
        } else {
          badge.hidden = true;
        }
      }
    });
  }
  return shell.querySelector('#homework-stage');
}

export function resolveGroupList(tracks = [], items = []) {
  const counts = new Map();
  for (const item of items) {
    const k = item.track || 'all';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return tracks.map((t) => ({
    ...t,
    count: t.id === 'all' ? items.length : (counts.get(t.id) || 0),
  }));
}

export function findTeamIdForTrack(track, teams = []) {
  const wantName = TRACK_TO_TEAM_NAME[track];
  if (!wantName) return '';
  return teams.find((t) => t.name === wantName)?.id || '';
}

export function findTrackForTeamId(teamId, teams = []) {
  if (!teamId) return 'all';
  const team = teams.find((t) => t.id === teamId);
  return (team && TEAM_NAME_TO_TRACK[team.name]) || 'all';
}

export function getGroupLabel(tracks = [], groupKey = 'all') {
  if (!groupKey || groupKey === 'all') return '全部';
  return tracks.find((t) => t.id === groupKey)?.label || groupKey;
}

export function shouldShowGroupBar(permissions, groupTabs = []) {
  if (permissions?.canManageAll) return true;
  const nonAllWithItems = groupTabs.filter((t) => t.id !== 'all' && t.count > 0).length;
  const ledCount = Array.isArray(permissions?.ledTeamIds) ? permissions.ledTeamIds.length : 0;
  return nonAllWithItems > 1 || ledCount > 1;
}

export function getManagedTrackOptions(tracks, teams, permissions) {
  if (permissions?.canManageAll) return { tracks, teams };
  const ledSet = new Set(permissions?.ledTeamIds || []);
  const allowedTeams = teams.filter((t) => ledSet.has(t.id));
  const allowedTrackIds = new Set(allowedTeams.map((t) => TEAM_NAME_TO_TRACK[t.name]).filter(Boolean));
  const allowedTracks = tracks.filter((t) => allowedTrackIds.has(t.id));
  return {
    tracks: allowedTracks.length ? allowedTracks : tracks.filter((t) => t.id !== 'all'),
    teams: allowedTeams,
  };
}

export function bindTrackTeamSync(form, teams = [], { syncScope = false, onChange = null } = {}) {
  if (!form) return;
  const trackSel = form.querySelector('[name="track"]');
  const teamSel = form.querySelector('[name="teamId"]');
  const modeSel = form.querySelector('[name="targetMode"]');
  if (!trackSel || !teamSel) return;

  trackSel.addEventListener('change', () => {
    if (trackSel.value === 'all') {
      if ([...teamSel.options].some((o) => o.value === '')) teamSel.value = '';
      if (modeSel && modeSel.value === 'group') modeSel.value = 'all';
      else if (syncScope && modeSel && modeSel.value !== 'selected') modeSel.value = 'all';
      onChange?.();
      return;
    }
    const matchId = findTeamIdForTrack(trackSel.value, teams);
    if (matchId && [...teamSel.options].some((o) => o.value === matchId)) {
      teamSel.value = matchId;
      if (syncScope && modeSel && modeSel.value !== 'selected') modeSel.value = 'group';
    }
    onChange?.();
  });

  teamSel.addEventListener('change', () => {
    if (!teamSel.value) {
      if ([...trackSel.options].some((o) => o.value === 'all')) trackSel.value = 'all';
      if (modeSel && modeSel.value === 'group') modeSel.value = 'all';
      onChange?.();
      return;
    }
    const matchedTrack = findTrackForTeamId(teamSel.value, teams);
    if (matchedTrack !== 'all' && [...trackSel.options].some((o) => o.value === matchedTrack)) {
      trackSel.value = matchedTrack;
    }
    if (syncScope && modeSel && modeSel.value === 'all') modeSel.value = 'group';
    onChange?.();
  });
}

export function renderTargetPickerBoxHtml() {
  return `
    <div class="hw-target-picker" data-target-picker-box hidden>
      <div class="hw-target-picker-head">
        <div class="hw-target-picker-title">
          <strong>${icon('people')}指定接收组员</strong>
          <span class="hw-badge tone-blue" data-tp-count>已选 0 人</span>
        </div>
        <div class="hw-target-picker-tools">
          <input type="search" class="hw-input hw-tp-search" data-tp-search placeholder="搜索姓名 / 用户名…">
          <button type="button" class="hw-btn hw-btn-sm" data-tp-select-members>全选组员</button>
          <button type="button" class="hw-btn hw-btn-sm" data-tp-select-all hidden>全选含组长</button>
          <button type="button" class="hw-btn hw-btn-sm" data-tp-clear>清空</button>
        </div>
      </div>
      <div class="hw-target-picker-grid" data-tp-grid></div>
      <div data-tp-hint></div>
    </div>
  `;
}

export function mountTargetMemberPicker(form, { members = [], teams = [], initialSelectedIds = [] } = {}) {
  const box = form?.querySelector('[data-target-picker-box]');
  const modeSel = form?.querySelector('[name="targetMode"]');
  const teamSel = form?.querySelector('[name="teamId"]');
  const grid = box?.querySelector('[data-tp-grid]');
  const countBadge = box?.querySelector('[data-tp-count]');
  const hintEl = box?.querySelector('[data-tp-hint]');
  const searchInput = box?.querySelector('[data-tp-search]');
  const selectMembersBtn = box?.querySelector('[data-tp-select-members]');
  const selectAllBtn = box?.querySelector('[data-tp-select-all]');
  const clearBtn = box?.querySelector('[data-tp-clear]');

  const selectedIds = new Set(
    (initialSelectedIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  let searchQuery = '';

  const getCurrentTeamId = () => String(teamSel?.value || '').trim();
  const getCurrentMode = () => String(modeSel?.value || (getCurrentTeamId() ? 'group' : 'all'));

  const isLeaderInScope = (m, teamId) => (
    teamId
      ? (Array.isArray(m.ledTeamIds) && m.ledTeamIds.includes(teamId))
      : Boolean(m.isSuperAdmin)
  );

  const getCandidates = () => {
    const teamId = getCurrentTeamId();
    const list = teamId
      ? members.filter((m) => Array.isArray(m.teamIds) && m.teamIds.includes(teamId))
      : members.slice();
    list.sort((a, b) => (
      Number(isLeaderInScope(a, teamId)) - Number(isLeaderInScope(b, teamId))
      || a.name.localeCompare(b.name, 'zh-CN')
      || a.id - b.id
    ));
    return list;
  };

  const syncGroupOptionState = () => {
    if (!modeSel) return;
    const teamId = getCurrentTeamId();
    const groupOpt = [...modeSel.options].find((o) => o.value === 'group');
    if (groupOpt) {
      groupOpt.disabled = !teamId;
      if (!teamId && modeSel.value === 'group') modeSel.value = 'all';
    }
  };

  const updateSummary = (candidates) => {
    const teamId = getCurrentTeamId();
    const chosen = candidates.filter((m) => selectedIds.has(m.id));
    if (countBadge) {
      countBadge.textContent = `已选 ${chosen.length} / ${candidates.length} 人`;
      countBadge.className = `hw-badge ${chosen.length > 0 ? 'tone-blue' : 'tone-amber'}`;
    }
    if (hintEl) {
      if (!candidates.length) {
        hintEl.innerHTML = `<span class="hw-tp-warn">${teamId ? '当前组织分组暂无可选成员，请先在组织架构添加成员，或切换为其他分组 / 全队通用。' : '当前暂无可选成员。'}</span>`;
      } else if (!chosen.length) {
        hintEl.innerHTML = '<span class="hw-tp-warn">请至少勾选 1 位组员；未勾选的成员不会看到本次作业，也不会收到站内或飞书通知。</span>';
      } else {
        const preview = chosen.slice(0, 6).map((m) => m.name).join('、') + (chosen.length > 6 ? ` 等 ${chosen.length} 人` : '');
        hintEl.innerHTML = `<span class="hw-muted">已选：<strong>${esc(preview)}</strong> — 仅已选成员可在「作业」页查看并提交本次作业，发布通知与飞书提醒也仅发送给已选成员。</span>`;
      }
    }
  };

  const render = () => {
    if (!box || !grid) return;
    syncGroupOptionState();
    const mode = getCurrentMode();
    box.hidden = mode !== 'selected';
    if (mode !== 'selected') return;

    const teamId = getCurrentTeamId();
    const candidates = getCandidates();
    const candidateIdSet = new Set(candidates.map((m) => m.id));
    for (const id of [...selectedIds]) {
      if (!candidateIdSet.has(id)) selectedIds.delete(id);
    }

    const hasLeaders = candidates.some((m) => isLeaderInScope(m, teamId));
    if (selectAllBtn) selectAllBtn.hidden = !hasLeaders;

    const q = searchQuery.trim().toLowerCase();
    const visible = q
      ? candidates.filter((m) => `${m.name} ${m.username} ${(m.groupNames || []).join(' ')}`.toLowerCase().includes(q))
      : candidates;

    if (!visible.length) {
      grid.innerHTML = `<div class="hw-muted" style="grid-column:1 / -1;padding:10px 4px">${candidates.length ? '没有匹配搜索条件的成员。' : '当前组别暂无可选成员。'}</div>`;
    } else {
      grid.innerHTML = visible.map((m) => {
        const checked = selectedIds.has(m.id);
        const leaderFlag = isLeaderInScope(m, teamId);
        const extraTag = leaderFlag
          ? `<span class="hw-badge tone-amber">${teamId ? '组长' : '管理员'}</span>`
          : (!teamId && m.groupNames?.length ? `<span class="hw-badge">${esc(m.groupNames[0])}</span>` : '');
        return `
          <label class="hw-member-chip${checked ? ' is-selected' : ''}" data-tp-chip="${m.id}">
            <input type="checkbox" data-tp-user="${m.id}" ${checked ? 'checked' : ''}>
            <span class="hw-member-chip-main">
              <span class="hw-member-chip-name">${esc(m.name)}</span>
              <span class="hw-member-chip-sub">@${esc(m.username)}</span>
            </span>
            ${extraTag}
          </label>
        `;
      }).join('');
      grid.querySelectorAll('[data-tp-user]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const uid = Number(cb.dataset.tpUser);
          if (cb.checked) selectedIds.add(uid);
          else selectedIds.delete(uid);
          cb.closest('.hw-member-chip')?.classList.toggle('is-selected', cb.checked);
          updateSummary(candidates);
        });
      });
    }
    updateSummary(candidates);
  };

  modeSel?.addEventListener('change', render);
  searchInput?.addEventListener('input', () => {
    searchQuery = searchInput.value || '';
    render();
  });
  selectMembersBtn?.addEventListener('click', () => {
    const teamId = getCurrentTeamId();
    const candidates = getCandidates();
    const nonLeaders = candidates.filter((m) => !isLeaderInScope(m, teamId));
    const list = nonLeaders.length ? nonLeaders : candidates;
    for (const m of list) selectedIds.add(m.id);
    render();
  });
  selectAllBtn?.addEventListener('click', () => {
    for (const m of getCandidates()) selectedIds.add(m.id);
    render();
  });
  clearBtn?.addEventListener('click', () => {
    selectedIds.clear();
    render();
  });

  render();

  const getValue = () => {
    syncGroupOptionState();
    const teamId = getCurrentTeamId();
    const mode = getCurrentMode();
    const candidates = getCandidates();
    const candidateIdSet = new Set(candidates.map((m) => m.id));
    if (mode === 'selected') {
      const validSelected = candidates.filter((m) => selectedIds.has(m.id));
      return {
        targetMode: 'selected',
        scope: teamId ? 'team_only' : 'all',
        targetUserIds: validSelected.map((m) => m.id),
        selectedMembers: validSelected,
        candidateCount: candidates.length,
      };
    }
    for (const id of [...selectedIds]) {
      if (!candidateIdSet.has(id)) selectedIds.delete(id);
    }
    if (mode === 'group' && teamId) {
      return {
        targetMode: 'group',
        scope: 'team_only',
        targetUserIds: [],
        selectedMembers: [],
        candidateCount: candidates.length,
      };
    }
    return {
      targetMode: 'all',
      scope: 'all',
      targetUserIds: [],
      selectedMembers: [],
      candidateCount: candidates.length,
    };
  };

  return {
    refresh: render,
    getValue,
    validate() {
      const v = getValue();
      if (v.targetMode === 'selected' && !v.targetUserIds.length) {
        toast('请至少勾选一位接收作业的组员。');
        return false;
      }
      return true;
    },
    describeAudience() {
      const v = getValue();
      const teamId = getCurrentTeamId();
      const teamName = teams.find((t) => t.id === teamId)?.name || '本组';
      if (v.targetMode === 'selected') {
        const names = v.selectedMembers.slice(0, 6).map((m) => m.name).join('、')
          + (v.selectedMembers.length > 6 ? ` 等 ${v.selectedMembers.length} 人` : '');
        return `自定义指定 ${v.selectedMembers.length} 位组员（${names}）`;
      }
      if (v.targetMode === 'group') {
        return `${teamName}全部成员`;
      }
      return '全队所有成员';
    },
  };
}
