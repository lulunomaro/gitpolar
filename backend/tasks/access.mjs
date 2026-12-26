/**
 * @file       access.mjs
 * @brief      任务中心权限判定、组织快照构建、请求上下文认证与车组名册维护（Layer 2，仅依赖 ./schema）。
 */

import { createHash } from 'node:crypto';
import { db } from '../store.mjs';
import { authenticate, fail, requireOrigin } from '../auth.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { hasTable } from '../core/migrations.mjs';
import { runTx } from '../core/tx.mjs';
import { procurementMembership, rosterEnabled } from '../procurement-roster.mjs';
import { canManageDuties, roleMemberList } from '../team-permissions.mjs';
import {
  leadsOrgTeam,
  mutateAdminDuties,
  mutateTaskLeaderOverride,
  syncOrgTeamsFromDirectory,
} from '../org-duties.mjs';
import { parseDepartmentList } from '../repo-groups.mjs';
import { CANONICAL_GROUP_ORDER, parseTextField } from './schema.mjs';

export const isTaskAdmin = isFullSiteAdmin;

export function sortTeamRows(rows) {
  const rank = (name) => {
    const idx = CANONICAL_GROUP_ORDER.indexOf(name);
    return idx === -1 ? CANONICAL_GROUP_ORDER.length : idx;
  };
  return [...rows].sort(
    (a, b) =>
      rank(a.name) - rank(b.name) ||
      a.name.localeCompare(b.name, 'zh-CN') ||
      a.id.localeCompare(b.id),
  );
}

export function ensureTeamByName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed.length > 100) return null;
  const id = 'fs-' + createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  const existing = db
    .prepare('SELECT id FROM pc_teams WHERE id=? OR name=? ORDER BY (id=?) DESC LIMIT 1')
    .get(id, trimmed, id);
  if (existing) return existing.id;
  db.prepare('INSERT INTO pc_teams(id, name) VALUES(?, ?)').run(id, trimmed);
  return id;
}

export function syncDirectoryTeams() {
  syncOrgTeamsFromDirectory();
}

export function displayNameSql(alias = 'u') {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

export function buildOrgSnapshot(currentUser, dynamicTeamIds = null, allowSync = true) {
  if (allowSync) syncDirectoryTeams();
  const teams = sortTeamRows(
    db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all(),
  );
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const teamByName = new Map(teams.map((t) => [t.name, t.id]));

  const rawMembers = roleMemberList();
  const memberById = new Map();
  for (const m of rawMembers) {
    memberById.set(m.id, {
      id: m.id,
      username: m.username,
      name: m.name && m.name.trim() ? m.name.trim() : m.username,
      role: m.role,
      clubOffice: m.clubOffice || '',
      departments: m.departments || '',
      directoryPending: Boolean(m.directoryPending),
    });
  }
  if (currentUser && !memberById.has(currentUser.id)) {
    const row = db
      .prepare(
        `SELECT id, username, ${displayNameSql('users')} AS name, role, club_office AS clubOffice FROM users WHERE id=?`,
      )
      .get(currentUser.id);
    if (row) {
      memberById.set(row.id, {
        id: row.id,
        username: row.username,
        name: row.name,
        role: row.role,
        clubOffice: row.clubOffice || '',
        departments: '',
        directoryPending: false,
      });
    }
  }

  const directoryRows = hasTable('feishu_directory_members')
    ? db
        .prepare('SELECT user_id AS userId, departments, listed FROM feishu_directory_members')
        .all()
    : [];
  const directoryMap = new Map(
    directoryRows.map((r) => [
      r.userId,
      {
        listed: r.listed === 1,
        depts: r.listed === 1 ? parseDepartmentList(r.departments) : [],
      },
    ]),
  );

  const effectiveLeadRows = db
    .prepare("SELECT user_id AS userId, team_id AS teamId FROM task_effective_team_leads WHERE team_id<>''")
    .all();
  const orgLeaderRows = db
    .prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_leaders WHERE team_id<>''")
    .all();
  const orgMemberRows = db
    .prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_members WHERE team_id<>''")
    .all();
  const orgExclusionRows = db
    .prepare("SELECT user_id AS userId, team_id AS teamId FROM org_team_exclusions WHERE team_id<>''")
    .all();
  const manualRows = db
    .prepare("SELECT user_id AS userId, team_id AS teamId FROM task_team_members WHERE team_id<>''")
    .all();
  const leaderOverrideRows = db
    .prepare(`
      SELECT DISTINCT o.team_id AS teamId
      FROM task_team_leader_overrides o
      JOIN task_team_leaders a ON a.team_id = o.team_id
      WHERE o.team_id <> ''
        AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id = a.user_id AND d.listed = 0)
    `)
    .all();
  const leaderOverrideTeamSet = new Set(leaderOverrideRows.map((r) => r.teamId));

  const excludedPairSet = new Set(orgExclusionRows.map((r) => `${r.teamId}:${r.userId}`));
  const manualPairSet = new Set([
    ...manualRows.map((r) => `${r.teamId}:${r.userId}`),
    ...orgMemberRows.map((r) => `${r.teamId}:${r.userId}`),
  ]);

  const isDirectoryRemoved = (userId) => {
    const info = directoryMap.get(userId);
    return Boolean(info && !info.listed);
  };

  const leadsByTeam = new Map(teams.map((t) => [t.id, new Set()]));
  const membersByTeam = new Map(teams.map((t) => [t.id, new Set()]));
  const leadTeamsByUser = new Map();
  const memberTeamsByUser = new Map();

  const addLead = (userId, teamId) => {
    if (isDirectoryRemoved(userId)) return;
    if (!teamById.has(teamId) || !memberById.has(userId)) return;
    leadsByTeam.get(teamId).add(userId);
    membersByTeam.get(teamId).add(userId);
    if (!leadTeamsByUser.has(userId)) leadTeamsByUser.set(userId, new Set());
    leadTeamsByUser.get(userId).add(teamId);
    if (!memberTeamsByUser.has(userId)) memberTeamsByUser.set(userId, new Set());
    memberTeamsByUser.get(userId).add(teamId);
  };

  const addMember = (userId, teamId) => {
    if (isDirectoryRemoved(userId)) return;
    if (!teamById.has(teamId) || !memberById.has(userId)) return;
    membersByTeam.get(teamId).add(userId);
    if (!memberTeamsByUser.has(userId)) memberTeamsByUser.set(userId, new Set());
    memberTeamsByUser.get(userId).add(teamId);
  };

  for (const row of effectiveLeadRows) {
    addLead(row.userId, row.teamId);
  }

  for (const row of orgLeaderRows) {
    addMember(row.userId, row.teamId);
  }

  for (const row of orgMemberRows) {
    addMember(row.userId, row.teamId);
  }

  for (const userId of memberById.keys()) {
    const dirInfo = directoryMap.get(userId);
    if (dirInfo?.listed && dirInfo.depts.length > 0) {
      for (const deptName of dirInfo.depts) {
        const tid = teamByName.get(deptName);
        if (tid && !excludedPairSet.has(`${tid}:${userId}`)) addMember(userId, tid);
      }
    }
  }

  for (const row of manualRows) {
    addMember(row.userId, row.teamId);
  }

  if (currentUser && Array.isArray(dynamicTeamIds)) {
    for (const tid of dynamicTeamIds) {
      if (!excludedPairSet.has(`${tid}:${currentUser.id}`)) addMember(currentUser.id, tid);
    }
  }

  const sortTeamIds = (ids) => teams.filter((t) => ids.has(t.id)).map((t) => t.id);
  const sortUsers = (ids) =>
    [...ids]
      .map((uid) => memberById.get(uid))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const admin = isTaskAdmin(currentUser);
  const myLeadTeamIds = currentUser ? sortTeamIds(leadTeamsByUser.get(currentUser.id) || new Set()) : [];
  const myMemberTeamIds = currentUser ? sortTeamIds(memberTeamsByUser.get(currentUser.id) || new Set()) : [];
  const visibleTeamIds = admin ? teams.map((t) => t.id) : myMemberTeamIds;
  const visibleTeamSet = new Set(visibleTeamIds);

  return {
    teams,
    teamById,
    teamByName,
    memberById,
    leadsByTeam,
    membersByTeam,
    manualPairSet,
    leaderOverrideTeamSet,
    leadTeamsByUser,
    memberTeamsByUser,
    sortTeamIds,
    sortUsers,
    admin,
    myLeadTeamIds,
    myLeadTeamSet: new Set(myLeadTeamIds),
    myMemberTeamIds,
    myMemberTeamSet: new Set(myMemberTeamIds),
    visibleTeamIds,
    visibleTeamSet,
  };
}

async function resolveDynamicTeamIds(user) {
  let dynamicTeamIds = null;
  if (rosterEnabled && process.env.FEISHU_PROCUREMENT_GROUP_SOURCE?.trim() !== 'cli') {
    try {
      const membership = await procurementMembership(user);
      if (Array.isArray(membership?.teamIds) && membership.teamIds.length) {
        dynamicTeamIds = membership.teamIds;
      }
    } catch (err) {
      console.warn('[tasks] procurementMembership lookup failed:', err?.message || err);
    }
  }
  return dynamicTeamIds;
}

export async function resolveTaskActorContext(user) {
  if (!user || typeof user !== 'object' || !user.id) fail(401, '请先登录后再访问任务中心。');
  if (user.agency) fail(403, '公司代理账号仅可访问采购工作区工具。');
  const dynamicTeamIds = await resolveDynamicTeamIds(user);
  syncDirectoryTeams();
  const org = buildOrgSnapshot(user, dynamicTeamIds, false);
  return { user, org, dynamicTeamIds };
}

export async function requireTaskContext(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录后再访问任务中心。');
  if (mutate && !auth.token) requireOrigin(req);
  return resolveTaskActorContext(auth.user);
}

export function isDirectAssigneeOfTask(taskId, userId) {
  return Boolean(
    db.prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND user_id=? LIMIT 1').get(taskId, userId),
  );
}

export function validateAssigneesForTeam(org, teamId, assigneeIds, allowAdminOverride) {
  const teamMemberIds = org.membersByTeam.get(teamId) || new Set();
  let usedOverride = false;
  for (const uid of assigneeIds) {
    if (!org.memberById.has(uid)) {
      const existsInUsers = db.prepare('SELECT 1 FROM users WHERE id=?').get(uid);
      if (!existsInUsers) fail(404, '所选任务执行人不存在。');
    }
    if (!teamMemberIds.has(uid)) {
      if (!allowAdminOverride) {
        fail(403, '只能选择本组组员或本组组长作为任务执行人，跨组指派需要管理员权限。');
      }
      usedOverride = true;
    }
  }
  return usedOverride;
}

export function updateRoster(user, org, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const op = String(input.action || '').trim();
  const isAdmin = org.admin || canManageDuties(user);

  if (['set_leader_override', 'add_leader_override', 'remove_leader_override', 'reset_leader_override'].includes(op)) {
    if (!isAdmin) fail(403, '只有管理员可以单独指定任务负责人。');
    return runTx(() => mutateTaskLeaderOverride(user, input));
  }

  if (op === 'create_team') {
    if (!isAdmin) fail(403, '只有管理员可以维护组别。');
    return mutateAdminDuties(user, { action: 'create_team', name: input.name, id: input.id });
  }

  if (op === 'add_leader' || op === 'remove_leader') {
    if (!isAdmin) fail(403, '只有管理员可以维护组长名单。');
    if (op === 'add_leader') {
      const teamId = parseTextField(input.teamId, '组别', 64, true);
      const userId = Number(input.userId);
      const existingRole = db
        .prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?')
        .get(userId, teamId)?.role;
      if (existingRole === 'storekeeper' && !input.confirmReplaceStorekeeper) {
        fail(409, '该成员在本组已有库管职责，如需改为组长请在采购负责人设置中确认替换。');
      }
    }
    return mutateAdminDuties(user, { action: op, teamId: input.teamId, userId: input.userId });
  }

  if (op === 'add_member' || op === 'remove_member') {
    if (user.personalOnly) fail(403, '个人工作台账号无权修改组员名单。');
    const teamId = parseTextField(input.teamId, '组别', 64, true);
    if (!isAdmin && !leadsOrgTeam(user.id, teamId)) {
      fail(403, '只有管理员或本组组长可以维护本组组员名单。');
    }
    return mutateAdminDuties(user, { action: op, teamId, userId: input.userId });
  }

  fail(400, '不支持的组别人员维护操作。');
}
