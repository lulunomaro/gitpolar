import { esc, icon, count, label, panelHeader } from './format.js';
import { $, state, getPage, getModalContent, api, errorMessage, toast, handleAccess } from './state.js';
import { openDialog } from './dialog.js';
import { renderAdminCombo } from './combos.js';

export function dutyCandidateLabel(user) {
  return [user.name || user.username, user.departments, `账号 ${user.id}`].filter(Boolean).join(' · ');
}

export function resolveDutyCandidate(candidates, rawValue) {
  const q = String(rawValue || '').trim();
  if (!q) return null;
  const exactLabel = candidates.find((m) => dutyCandidateLabel(m) === q);
  if (exactLabel) return exactLabel;
  const idMatch = /(?:^|·\s*)账号\s*(\d+)\s*$/.exec(q);
  if (idMatch) {
    const byNum = candidates.find((m) => m.id === Number(idMatch[1]));
    if (byNum) return byNum;
  }
  const lower = q.toLowerCase();
  const byUsername = candidates.find((m) => m.username.toLowerCase() === lower);
  if (byUsername) return byUsername;
  const byName = candidates.filter((m) => (m.name || '').trim() === q);
  if (byName.length === 1) return byName[0];
  return null;
}

export function renderDutyMemberChips(team) {
  const q = state.dutyMemberQuery.trim().toLowerCase();
  const filtered = q
    ? team.members.filter((m) =>
        [m.name, m.username, m.departments].some((v) => String(v || '').toLowerCase().includes(q)),
      )
    : team.members;
  if (!filtered.length) {
    return `<p class="duty-empty">${q ? '没有匹配的组员' : '暂无组员'}</p>`;
  }
  return `<div class="duty-chip-wrap">${filtered
    .map(
      (m) => `<span class="duty-chip">
    <strong>${esc(m.name)}</strong>
    ${
      m.isLeader
        ? label('组长', 'blue')
        : team.canManageMembers
          ? `<button type="button" class="duty-chip-remove" data-duty-op="remove_member" data-team-id="${esc(team.id)}" data-user-id="${m.userId}" aria-label="移出 ${esc(m.name)}">${icon('x', 12)}</button>`
          : ''
    }
  </span>`,
    )
    .join('')}</div>`;
}

function canAssignDutyFromUnassigned(data) {
  return Boolean(data.canManageAll || (data.teams || []).some((t) => t.canManageMembers || t.canManageLeaders));
}

function dutyMemberIdentity(user) {
  return [
    user.username && user.username !== user.name ? `@${user.username}` : '',
    user.directoryPending ? '待首次登录' : '',
    `账号 ${user.userId}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function renderDutyUnassignedChips(data) {
  const list = data.unassigned || [];
  const q = state.dutyUnassignedQuery.trim().toLowerCase();
  const filtered = q
    ? list.filter((u) =>
        [u.name, u.username, u.departments, String(u.userId)].some((v) => String(v || '').toLowerCase().includes(q)),
      )
    : list;
  if (!filtered.length) {
    return `<p class="duty-empty">${q ? '没有匹配的未分配成员' : '全部成员均已分配职务'}</p>`;
  }
  const canAssign = canAssignDutyFromUnassigned(data);
  return `<div class="duty-chip-wrap">${filtered
    .map((u) => {
      const tip = dutyMemberIdentity(u);
      return `<span class="duty-chip" title="${esc(tip)}">
      <strong>${esc(u.name)}</strong>
      ${u.directoryPending ? label('待登录') : ''}
      ${canAssign ? `<button type="button" class="duty-chip-add" data-action="assign-unassigned-duty" data-user-id="${u.userId}" title="为 ${esc(u.name)}（${esc(tip)}）分配职务" aria-label="为 ${esc(u.name)}（${esc(tip)}）分配职务">${icon('plus', 12)}</button>` : ''}
    </span>`;
    })
    .join('')}</div>`;
}

export function focusDutyUnassignedAfterAssign() {
  const target =
    (state.dutyUnassignedQuery.trim() && $('#duty-unassigned-query')) ||
    $('#duty-unassigned-box .duty-chip-add') ||
    $('#duty-unassigned-title') ||
    $('#page-title');
  target?.focus({ preventScroll: true });
}

export function renderDuties(data) {
  const page = getPage();
  if (!page) return;
  const teams = data.teams || [];
  if (!teams.some((t) => t.id === state.dutyTeamId)) {
    state.dutyTeamId = teams[0]?.id || '';
  }
  const curTeam = teams.find((t) => t.id === state.dutyTeamId) || null;
  const candidates = data.candidates || [];
  const unassigned = data.unassigned || [];
  if (curTeam && !curTeam.members.length) state.dutyMemberQuery = '';
  if (!unassigned.length) state.dutyUnassignedQuery = '';

  const createTeamAction =
    data.canManageAll && !data.rosterEnabled
      ? `<button type="button" class="button small" data-action="add-duty-team">${icon('plus')}新建组别</button>`
      : '';

  const teamTabs = teams.length
    ? `<div class="duty-team-tabs" role="tablist" aria-label="组别切换">${teams
        .map(
          (t) =>
            `<button type="button" role="tab" class="duty-team-tab" data-action="select-duty-team" data-team-id="${esc(t.id)}" aria-selected="${t.id === state.dutyTeamId ? 'true' : 'false'}">${esc(t.name)}<span class="quantity">${count(t.members.length)}</span></button>`,
        )
        .join('')}</div>`
    : '<p class="panel-message">暂无组别</p>';

  let teamDetail = '';
  if (curTeam) {
    const leaderSet = new Set(curTeam.leaders.map((l) => l.userId));
    const memberSet = new Set(curTeam.members.map((m) => m.userId));
    const leaderValues = candidates.filter((c) => !leaderSet.has(c.id)).map(dutyCandidateLabel);
    const memberValues = candidates.filter((c) => !memberSet.has(c.id)).map(dutyCandidateLabel);

    const leaderChips = curTeam.leaders.length
      ? `<div class="duty-chip-wrap">${curTeam.leaders
          .map(
            (l) => `<span class="duty-chip">
          <strong>${esc(l.name)}</strong>
          ${curTeam.canManageLeaders ? `<button type="button" class="duty-chip-remove" data-duty-op="remove_leader" data-team-id="${esc(curTeam.id)}" data-user-id="${l.userId}" aria-label="移除组长 ${esc(l.name)}">${icon('x', 12)}</button>` : ''}
        </span>`,
          )
          .join('')}</div>`
      : '<p class="duty-empty">未指定</p>';

    const leaderForm = curTeam.canManageLeaders
      ? `<form class="duty-inline-form" data-duty-form="add_leader" data-team-id="${esc(curTeam.id)}" autocomplete="off">
          ${renderAdminCombo({ listId: 'duty-leader-options', values: leaderValues, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">指定组长</button>
        </form>`
      : '';

    const memberForm = curTeam.canManageMembers
      ? `<form class="duty-inline-form" data-duty-form="add_member" data-team-id="${esc(curTeam.id)}" autocomplete="off">
          ${renderAdminCombo({ listId: 'duty-member-options', values: memberValues, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">指定组员</button>
        </form>`
      : '';

    teamDetail = `<div class="duty-team-body">
      <div class="duty-block">
        <div class="duty-block-head"><h3>组长</h3>${leaderForm}</div>
        ${leaderChips}
      </div>
      <div class="duty-block">
        <div class="duty-block-head">
          <h3>组员 <span class="quantity">${count(curTeam.members.length)}</span></h3>
          <div class="duty-block-tools">
            ${memberForm}
            ${curTeam.members.length > 6 || state.dutyMemberQuery.trim() ? `<label class="search-field">${icon('search')}<input id="duty-member-query" type="search" value="${esc(state.dutyMemberQuery)}" placeholder="搜索组员" autocomplete="off"></label>` : ''}
          </div>
        </div>
        <div id="duty-member-box">${renderDutyMemberChips(curTeam)}</div>
      </div>
    </div>`;
  }

  const renderOfficeCard = (title, items, opAdd, opRemove, listId, buttonText) => {
    const assigned = new Set(items.map((i) => i.userId));
    const vals = candidates.filter((c) => !assigned.has(c.id)).map(dutyCandidateLabel);
    const chips = items.length
      ? `<div class="duty-chip-wrap">${items
          .map(
            (i) => `<span class="duty-chip">
          <strong>${esc(i.name)}</strong>
          ${data.canManageAll ? `<button type="button" class="duty-chip-remove" data-duty-op="${opRemove}" data-user-id="${i.userId}" aria-label="移除 ${esc(i.name)}">${icon('x', 12)}</button>` : ''}
        </span>`,
          )
          .join('')}</div>`
      : '<p class="duty-empty">未指定</p>';
    const addForm = data.canManageAll
      ? `<form class="duty-inline-form" data-duty-form="${opAdd}" autocomplete="off">
          ${renderAdminCombo({ listId, values: vals, placeholder: '选择成员' })}
          <button type="submit" class="button small primary">${esc(buttonText)}</button>
        </form>`
      : '';
    return `<section class="panel">
      ${panelHeader('person', title, addForm)}
      <div class="duty-office-body">${chips}</div>
    </section>`;
  };

  const officeGrid = data.isLeaderOnly
    ? ''
    : `<div class="duty-office-grid">
    ${renderOfficeCard('采购', data.buyers || [], 'add_buyer', 'remove_buyer', 'duty-buyer-options', '指定采购')}
    ${renderOfficeCard('CNC', data.cncManagers || [], 'add_cnc', 'remove_cnc', 'duty-cnc-options', '指定 CNC')}
    ${renderOfficeCard('项管', data.projectManagers || [], 'add_pm', 'remove_pm', 'duty-pm-options', '指定项管')}
  </div>`;

  const unassignedSearch =
    unassigned.length > 6 || state.dutyUnassignedQuery.trim()
      ? `<label class="search-field">${icon('search')}<span class="sr-only">搜索未分配成员</span><input id="duty-unassigned-query" type="search" value="${esc(state.dutyUnassignedQuery)}" placeholder="搜索未分配成员" autocomplete="off"></label>`
      : '';
  const unassignedPanel = `<section class="panel" aria-labelledby="duty-unassigned-title">
    <div class="panel-heading">
      <h2 id="duty-unassigned-title" tabindex="-1">${icon('people')}未分配职务 <span class="quantity">${count(unassigned.length)}</span></h2>
      ${unassignedSearch}
    </div>
    <div class="duty-office-body" id="duty-unassigned-box">${renderDutyUnassignedChips(data)}</div>
  </section>`;

  page.innerHTML = `<div class="stack">
    <section class="panel">
      ${panelHeader('people', data.isLeaderOnly ? '本组组员' : '组长与组员', createTeamAction)}
      ${teamTabs}
      ${teamDetail}
    </section>
    ${officeGrid}
    ${unassignedPanel}
  </div>`;
}

export async function applyDutyMutation(payload, successMsg, triggerControl = null, { reloadSection } = {}) {
  if (state.saving) return;
  const reqToken = state.request;
  state.saving = true;
  if (triggerControl) triggerControl.disabled = true;
  try {
    const updated = await api('/api/admin/duties', { method: 'POST', body: payload });
    if (state.section !== 'duties') return;
    if (payload.teamId) state.dutyTeamId = payload.teamId;
    if (updated.team?.id) state.dutyTeamId = updated.team.id;
    if (state.request !== reqToken) {
      toast(successMsg);
      await reloadSection?.();
      return;
    }
    state.data = updated;
    renderDuties(updated);
    toast(successMsg);
  } catch (error) {
    if (error.status === 401) {
      handleAccess(error);
    } else if ((error.status === 403 && !/origin/i.test(error.message)) || error.status === 409) {
      toast(errorMessage(error));
      if (state.section === 'duties') await reloadSection?.();
    } else if (!handleAccess(error)) {
      toast(errorMessage(error));
    }
  } finally {
    state.saving = false;
    if (triggerControl?.isConnected) triggerControl.disabled = false;
  }
}

export function showAddDutyTeam() {
  openDialog(
    'add-duty-team',
    null,
    '新建组别',
    `<label class="field" for="new-team-name">组别名称<input id="new-team-name" name="teamName" type="text" maxlength="100" required autocomplete="off"></label>`,
    '创建',
    { focus: '#new-team-name' },
  );
}

export function syncAssignDutyFields() {
  if (state.dialog?.kind !== 'assign-duty') return;
  const modalContent = getModalContent();
  if (!modalContent) return;
  const actionEl = $('#assign-duty-action', modalContent) || $('input[name="dutyAction"]', modalContent);
  const teamField = $('#assign-duty-team-field', modalContent);
  const teamSelect = $('#assign-duty-team', modalContent);
  if (!actionEl || !teamField || !teamSelect) return;
  const op = actionEl.value;
  const needsTeam = op === 'add_member' || op === 'add_leader';
  teamField.hidden = !needsTeam;
  teamSelect.disabled = !needsTeam;
  if (!needsTeam) return;
  const teams = (state.data?.teams || []).filter((t) =>
    op === 'add_leader' ? t.canManageLeaders : t.canManageMembers,
  );
  const prev = teamSelect.value;
  teamSelect.innerHTML = teams.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
  if (teams.some((t) => t.id === prev)) teamSelect.value = prev;
  else if (teams.some((t) => t.id === state.dutyTeamId)) teamSelect.value = state.dutyTeamId;
  else if (teams[0]) teamSelect.value = teams[0].id;
}

export function showAssignUnassignedDuty(userId) {
  if (state.saving || state.section !== 'duties' || !state.data) return;
  const member = (state.data.unassigned || []).find((u) => u.userId === userId);
  if (!member) return;
  const teams = state.data.teams || [];
  const memberTeams = teams.filter((t) => t.canManageMembers);
  const leaderTeams = teams.filter((t) => t.canManageLeaders);
  const actions = [];
  if (memberTeams.length) actions.push(['add_member', '组员']);
  if (leaderTeams.length) actions.push(['add_leader', '组长']);
  if (state.data.canManageAll) {
    actions.push(['add_buyer', '采购']);
    actions.push(['add_cnc', 'CNC']);
    actions.push(['add_pm', '项管']);
  }
  if (!actions.length) return;
  const identity = dutyMemberIdentity(member);
  const intro =
    actions.length > 1
      ? `<p class="dialog-intro">${esc(identity)}</p>`
      : `<p class="dialog-intro">${esc(identity)} · 将分配为本组组员</p>`;
  const actionControl =
    actions.length > 1
      ? `<label class="field" for="assign-duty-action">职务类型<select id="assign-duty-action" name="dutyAction">${actions.map(([val, text]) => `<option value="${val}">${esc(text)}</option>`).join('')}</select></label>`
      : `<input type="hidden" name="dutyAction" value="${actions[0][0]}">`;
  const teamControl =
    memberTeams.length || leaderTeams.length
      ? `<label class="field" for="assign-duty-team" id="assign-duty-team-field">所属组别<select id="assign-duty-team" name="teamId"></select></label>`
      : '';
  openDialog(
    'assign-duty',
    { id: member.userId, userId: member.userId, name: member.name },
    `分配职务 · ${member.name}`,
    `${intro}${actionControl}${teamControl}`,
    '确认分配',
    { focus: actions.length > 1 ? '#assign-duty-action' : '#assign-duty-team' },
  );
  syncAssignDutyFields();
}

export function submitDutyInlineForm(dutyForm, { reloadSection } = {}) {
  const op = dutyForm.dataset.dutyForm;
  const inputEl = dutyForm.elements.member;
  const candidate = resolveDutyCandidate(state.data.candidates || [], inputEl?.value);
  if (!candidate) {
    toast('请从下拉名单中选择成员。');
    inputEl?.focus();
    return;
  }
  const payload = { action: op, userId: candidate.id };
  if (dutyForm.dataset.teamId) payload.teamId = dutyForm.dataset.teamId;
  const msgMap = {
    add_leader: `已指定 ${candidate.name} 为组长`,
    add_member: `已将 ${candidate.name} 加入本组`,
    add_buyer: `已指定 ${candidate.name} 为采购`,
    add_cnc: `已指定 ${candidate.name} 为 CNC 负责人`,
    add_pm: `已指定 ${candidate.name} 为项管`,
  };
  void applyDutyMutation(payload, msgMap[op] || '已保存', dutyForm.querySelector('button[type="submit"]'), {
    reloadSection,
  });
}

export function clickDutyOpButton(dutyBtn, { reloadSection } = {}) {
  const op = dutyBtn.dataset.dutyOp;
  const userId = Number(dutyBtn.dataset.userId);
  const payload = { action: op, userId };
  if (dutyBtn.dataset.teamId) payload.teamId = dutyBtn.dataset.teamId;
  const msgMap = {
    remove_leader: '已移除组长',
    remove_member: '已移除组员',
    remove_buyer: '已移除采购职务',
    remove_cnc: '已移除 CNC 职务',
    remove_pm: '已移除项管职务',
  };
  void applyDutyMutation(payload, msgMap[op] || '已更新', dutyBtn, { reloadSection });
}

export function handleDutyPageInput(target) {
  if (state.section !== 'duties' || !state.data) return false;
  if (target.id === 'duty-member-query') {
    state.dutyMemberQuery = target.value;
    const curTeam = (state.data.teams || []).find((t) => t.id === state.dutyTeamId);
    const box = $('#duty-member-box');
    if (curTeam && box) box.innerHTML = renderDutyMemberChips(curTeam);
    return true;
  }
  if (target.id === 'duty-unassigned-query') {
    state.dutyUnassignedQuery = target.value;
    const box = $('#duty-unassigned-box');
    if (box) box.innerHTML = renderDutyUnassignedChips(state.data);
    return true;
  }
  return false;
}

export function handleDutyPageAction(action, button) {
  switch (action) {
    case 'select-duty-team':
      state.dutyTeamId = button.dataset.teamId || '';
      state.dutyMemberQuery = '';
      renderDuties(state.data);
      return true;
    case 'add-duty-team':
      showAddDutyTeam();
      return true;
    case 'assign-unassigned-duty':
      showAssignUnassignedDuty(Number(button.dataset.userId));
      return true;
    default:
      return false;
  }
}

export function buildDutyDialogRequest(kind, record, values) {
  switch (kind) {
    case 'add-duty-team': {
      const teamName = String(values.get('teamName') || '').trim();
      if (!teamName) return { abort: true };
      return {
        path: '/api/admin/duties',
        options: { method: 'POST', body: { action: 'create_team', name: teamName } },
        success: '已创建组别。',
      };
    }
    case 'assign-duty': {
      const op = String(values.get('dutyAction') || '').trim();
      if (!['add_member', 'add_leader', 'add_buyer', 'add_cnc', 'add_pm'].includes(op)) {
        return { abort: true };
      }
      const body = { action: op, userId: record.userId, expectUnassigned: true };
      if (op === 'add_member' || op === 'add_leader') {
        const teamId = String(values.get('teamId') || '').trim();
        if (!teamId) {
          return { error: '请选择目标组别。', focus: '#assign-duty-team' };
        }
        body.teamId = teamId;
      }
      const msgMap = {
        add_leader: `已指定 ${record.name} 为组长`,
        add_member: `已将 ${record.name} 加入组员名单`,
        add_buyer: `已指定 ${record.name} 为采购`,
        add_cnc: `已指定 ${record.name} 为 CNC 负责人`,
        add_pm: `已指定 ${record.name} 为项管`,
      };
      return {
        path: '/api/admin/duties',
        options: { method: 'POST', body },
        success: msgMap[op] || '已分配职务',
      };
    }
    default:
      return null;
  }
}
