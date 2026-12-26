import { db, listAccountAccess } from '../store.mjs';
import { fail } from '../auth.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { canManageDuties, roleMemberList } from '../team-permissions.mjs';
import { rosterEnabled } from '../config.mjs';
import {
  hasTable,
  hasRelation,
  parseDepartments,
  sortTeamRows,
  syncOrgTeamsFromDirectory,
} from './schema.mjs';

export { isFullSiteAdmin };

export function isDirectoryRemoved(userId) {
  if (!hasTable('feishu_directory_members')) return false;
  const row = db.prepare('SELECT listed FROM feishu_directory_members WHERE user_id=?').get(userId);
  return Boolean(row && row.listed === 0);
}

export function canManageAllDuties(user) {
  return Boolean(user && canManageDuties(user));
}

export function userLedOrgTeamIds(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return [];
  const rows = db.prepare(`
    SELECT t.id, t.name
    FROM org_team_leaders l
    JOIN pc_teams t ON t.id = l.team_id
    WHERE l.user_id = ? AND t.id <> ''
  `).all(userId);
  return sortTeamRows(rows).map(r => r.id);
}

export function leadsOrgTeam(userId, teamId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || !teamId || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_team_leaders WHERE team_id=? AND user_id=? LIMIT 1').get(teamId, userId));
}

export function canAccessDutiesAdmin(user) {
  if (!user || user.personalOnly || user.bitLearner) return false;
  if (isFullSiteAdmin(user) || canManageAllDuties(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

export function isOrgProjectManager(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(
    db.prepare('SELECT 1 FROM org_project_managers WHERE user_id=? LIMIT 1').get(userId) ||
    db.prepare("SELECT 1 FROM users WHERE id=? AND club_office='项管' LIMIT 1").get(userId)
  );
}

export function isProjectManagerDuty(user) {
  if (!user || user.personalOnly) return false;
  return isFullSiteAdmin(user) || isOrgProjectManager(user.id);
}

export function isOrgBuyer(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_buyers WHERE user_id=? LIMIT 1').get(userId));
}

export function isOrgCncManager(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM org_cnc_managers WHERE user_id=? LIMIT 1').get(userId));
}

/**
 * 统一从管理后台读取用户所属组（默认以管理后台指定与移除为准，兼容飞书通讯录未排除归属）。
 */
export function getOrgUserTeams(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || isDirectoryRemoved(userId)) return [];
  const teams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
  if (!teams.length) return [];
  const teamByName = new Map(teams.map(t => [t.name, t.id]));
  const excluded = new Set(
    db.prepare('SELECT team_id FROM org_team_exclusions WHERE user_id=?').all(userId).map(r => r.team_id)
  );
  const joined = new Set();

  for (const r of db.prepare('SELECT team_id FROM org_team_leaders WHERE user_id=?').all(userId)) {
    joined.add(r.team_id);
  }
  for (const r of db.prepare('SELECT team_id FROM org_team_members WHERE user_id=?').all(userId)) {
    joined.add(r.team_id);
  }
  if (hasTable('feishu_directory_members')) {
    const dir = db.prepare('SELECT departments, listed FROM feishu_directory_members WHERE user_id=?').get(userId);
    if (dir && dir.listed === 1) {
      for (const deptName of parseDepartments(dir.departments)) {
        const tid = teamByName.get(deptName);
        if (tid && !excluded.has(tid)) joined.add(tid);
      }
    }
  }
  return teams.filter(t => joined.has(t.id));
}

export function getOrgUserTeamIds(userId) {
  return getOrgUserTeams(userId).map(t => t.id);
}

export function getOrgUserGroupNames(userId) {
  return getOrgUserTeams(userId).map(t => t.name);
}

export function getAdminDutiesPayload(actor) {
  syncOrgTeamsFromDirectory();
  const fullAdmin = canManageAllDuties(actor) || isFullSiteAdmin(actor);
  const canEditAll = canManageAllDuties(actor);
  const myLedIds = new Set(userLedOrgTeamIds(actor.id));
  if (!fullAdmin && !myLedIds.size) {
    fail(403, '需要管理员或组长权限。');
  }

  const allTeams = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
  const visibleTeams = fullAdmin ? allTeams : allTeams.filter(t => myLedIds.has(t.id));
  const teamByName = new Map(allTeams.map(t => [t.name, t.id]));

  const rawMembers = roleMemberList();
  const memberById = new Map();
  for (const m of rawMembers) {
    memberById.set(m.id, {
      id: m.id,
      username: m.username,
      name: (m.name && m.name.trim()) ? m.name.trim() : m.username,
      departments: m.departments || '',
      clubOffice: m.clubOffice || '',
      directoryPending: Boolean(m.directoryPending),
    });
  }

  const dirRows = hasTable('feishu_directory_members')
    ? db.prepare('SELECT user_id AS userId, departments, listed FROM feishu_directory_members').all()
    : [];
  const dirMap = new Map(dirRows.map(r => [r.userId, {
    listed: r.listed === 1,
    depts: r.listed === 1 ? parseDepartments(r.departments) : [],
  }]));
  const removedUserSet = new Set(dirRows.filter(r => r.listed === 0).map(r => r.userId));

  const leaderRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_leaders').all();
  const explicitMemberRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_members').all();
  const exclusionRows = db.prepare('SELECT team_id AS teamId, user_id AS userId FROM org_team_exclusions').all();

  const excludedPairs = new Set(exclusionRows.map(r => `${r.teamId}:${r.userId}`));
  const explicitPairs = new Set(explicitMemberRows.map(r => `${r.teamId}:${r.userId}`));
  const leadersByTeam = new Map(allTeams.map(t => [t.id, new Set()]));
  const membersByTeam = new Map(allTeams.map(t => [t.id, new Set()]));

  for (const r of leaderRows) {
    if (removedUserSet.has(r.userId) || !leadersByTeam.has(r.teamId) || !memberById.has(r.userId)) continue;
    leadersByTeam.get(r.teamId).add(r.userId);
    membersByTeam.get(r.teamId).add(r.userId);
  }
  for (const r of explicitMemberRows) {
    if (removedUserSet.has(r.userId) || !membersByTeam.has(r.teamId) || !memberById.has(r.userId)) continue;
    membersByTeam.get(r.teamId).add(r.userId);
  }
  for (const userId of memberById.keys()) {
    if (removedUserSet.has(userId)) continue;
    const d = dirMap.get(userId);
    if (d?.listed && d.depts.length) {
      for (const deptName of d.depts) {
        const tid = teamByName.get(deptName);
        if (tid && !excludedPairs.has(`${tid}:${userId}`)) {
          membersByTeam.get(tid)?.add(userId);
        }
      }
    }
  }

  const sortUsers = ids => [...ids]
    .map(uid => memberById.get(uid))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const teamsPayload = visibleTeams.map(team => {
    const lSet = leadersByTeam.get(team.id) || new Set();
    const mSet = membersByTeam.get(team.id) || new Set();
    const canManageThisTeamMembers = canEditAll || myLedIds.has(team.id);
    return {
      id: team.id,
      name: team.name,
      canManageLeaders: canEditAll,
      canManageMembers: canManageThisTeamMembers,
      leaders: sortUsers(lSet).map(u => ({
        userId: u.id,
        username: u.username,
        name: u.name,
        departments: u.departments,
      })),
      members: sortUsers(mSet).map(u => ({
        userId: u.id,
        username: u.username,
        name: u.name,
        departments: u.departments,
        isLeader: lSet.has(u.id),
        isExplicit: explicitPairs.has(`${team.id}:${u.id}`),
      })),
    };
  });

  const buyerIds = new Set(
    db.prepare('SELECT user_id AS userId FROM org_buyers').all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );
  const cncIds = new Set(
    db.prepare('SELECT user_id AS userId FROM org_cnc_managers').all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );
  const pmIds = new Set(
    db.prepare(`
      SELECT user_id AS userId FROM org_project_managers
      UNION
      SELECT id AS userId FROM users WHERE club_office='项管'
    `).all()
      .map(r => r.userId)
      .filter(uid => !removedUserSet.has(uid) && memberById.has(uid))
  );

  const personalOnlyUserIds = new Set(
    listAccountAccess()
      .filter(a => a.user?.personalOnly)
      .map(a => a.user.id)
  );
  const activeMembers = [...memberById.values()]
    .filter(u => !removedUserSet.has(u.id) && !personalOnlyUserIds.has(u.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));

  const candidates = activeMembers.map(u => ({
    id: u.id,
    username: u.username,
    name: u.name,
    departments: u.departments,
    directoryPending: u.directoryPending,
  }));

  const assignedUserIds = new Set([...buyerIds, ...cncIds, ...pmIds]);
  for (const lSet of leadersByTeam.values()) {
    for (const uid of lSet) assignedUserIds.add(uid);
  }
  for (const mSet of membersByTeam.values()) {
    for (const uid of mSet) assignedUserIds.add(uid);
  }
  for (const u of activeMembers) {
    if (u.clubOffice) assignedUserIds.add(u.id);
  }
  if (hasTable('pc_cainiao_managers')) {
    for (const r of db.prepare('SELECT user_id AS userId FROM pc_cainiao_managers').all()) {
      if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
    }
  }
  if (hasTable('pc_assignments')) {
    for (const r of db.prepare("SELECT user_id AS userId FROM pc_assignments WHERE role='storekeeper'").all()) {
      if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
    }
  }
  for (const viewName of ['pc_effective_team_leads', 'pc_effective_chiefs', 'pc_effective_cnc_managers', 'task_effective_team_leads']) {
    if (hasRelation(viewName)) {
      for (const r of db.prepare(`SELECT user_id AS userId FROM ${viewName}`).all()) {
        if (!removedUserSet.has(r.userId) && memberById.has(r.userId)) assignedUserIds.add(r.userId);
      }
    }
  }

  const unassigned = activeMembers
    .filter(u => !assignedUserIds.has(u.id))
    .map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
      directoryPending: u.directoryPending,
    }));

  return {
    canManageAll: canEditAll,
    isLeaderOnly: !fullAdmin,
    rosterEnabled,
    teams: teamsPayload,
    buyers: fullAdmin ? sortUsers(buyerIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    cncManagers: fullAdmin ? sortUsers(cncIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    projectManagers: fullAdmin ? sortUsers(pmIds).map(u => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      departments: u.departments,
    })) : [],
    unassigned,
    candidates,
  };
}
