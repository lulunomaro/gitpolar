import { randomUUID } from 'node:crypto';
import { db, getAccountAccess, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { requireRoleMember } from '../team-permissions.mjs';
import { rosterEnabled } from '../config.mjs';
import { createNotification, getUserDisplayName } from '../notifications.mjs';
import { hasTable, hasRelation, syncOrgTeamsFromDirectory } from './schema.mjs';
import {
  isDirectoryRemoved,
  canManageAllDuties,
  leadsOrgTeam,
  isOrgProjectManager,
  isOrgBuyer,
  isOrgCncManager,
  getOrgUserTeamIds,
} from './queries.mjs';

export function parsePositiveInt(val, label) {
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < 1) fail(400, `${label}无效。`);
  return n;
}

export function parseRequiredText(val, label, maxLen) {
  if (typeof val !== 'string') fail(400, `${label}无效。`);
  const s = val.trim();
  if (!s || s.length > maxLen || s.includes('\0')) fail(400, `${label}无效。`);
  return s;
}

function syncLegacyChiefRoutingFromOrg() {
  const first = db.prepare(`
    SELECT u.id AS userId
    FROM org_buyers b
    JOIN users u ON u.id = b.user_id
    ORDER BY COALESCE(NULLIF(u.display_name,''), u.username), u.id
    LIMIT 1
  `).get();
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE id=1').run(first ? first.userId : null);
}

function hasAnyAssignedDuty(userId) {
  syncOrgTeamsFromDirectory();
  if (getOrgUserTeamIds(userId).length > 0) return true;
  if (isOrgBuyer(userId) || isOrgCncManager(userId) || isOrgProjectManager(userId)) return true;
  if (db.prepare("SELECT 1 FROM users WHERE id=? AND club_office<>'' LIMIT 1").get(userId)) return true;
  if (hasTable('pc_cainiao_managers') && db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=? LIMIT 1').get(userId)) return true;
  if (hasTable('pc_assignments') && db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(userId)) return true;
  for (const viewName of ['pc_effective_team_leads', 'pc_effective_chiefs', 'pc_effective_cnc_managers', 'task_effective_team_leads']) {
    if (hasRelation(viewName) && db.prepare(`SELECT 1 FROM ${viewName} WHERE user_id=? LIMIT 1`).get(userId)) return true;
  }
  return false;
}

function requireAssignableMember(userId, expectUnassigned = false) {
  requireRoleMember(userId);
  if (isDirectoryRemoved(userId)) {
    fail(409, '该成员已移出飞书通讯录，无法分配职务。');
  }
  if (getAccountAccess(userId)?.user?.personalOnly) {
    fail(409, '个人工作台账号无法分配团队职务。');
  }
  if (expectUnassigned && hasAnyAssignedDuty(userId)) {
    fail(409, '该成员已被分配其他职务，请刷新后查看最新状态。');
  }
}

export function mutateAdminDuties(actor, input) {
  if (!actor || actor.personalOnly) fail(403, '个人工作台账号无权修改团队职务。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || '').trim();
  const expectUnassigned = input.expectUnassigned === true;
  const canEditAll = canManageAllDuties(actor);

  return runTx(() => {
    const at = now();

    if (action === 'create_team') {
      if (!canEditAll) fail(403, '只有管理员可以新建组别。');
      if (rosterEnabled) fail(409, '当前组别由飞书同步维护。');
      const name = parseRequiredText(input.name, '组别名称', 100);
      const rawId = input.id != null && String(input.id).trim() ? String(input.id).trim() : randomUUID();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawId)) {
        fail(400, '组别标识只能包含小写字母、数字、短横线或下划线。');
      }
      if (db.prepare('SELECT 1 FROM pc_teams WHERE id=? OR name=?').get(rawId, name)) {
        fail(409, '该组别已存在。');
      }
      db.prepare('INSERT INTO pc_teams(id, name) VALUES(?, ?)').run(rawId, name);
      return { ok: true, team: { id: rawId, name } };
    }

    if (action === 'add_leader' || action === 'remove_leader') {
      if (!canEditAll) fail(403, '只有管理员可以指定或移除组长。');
      const teamId = parseRequiredText(input.teamId, '组别', 64);
      const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
      if (!teamRow) fail(404, '找不到目标组别。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_leader') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_team_leaders WHERE team_id=? AND user_id=?').get(teamId, userId));
        const wasExplicitMember = Boolean(db.prepare('SELECT 1 FROM org_team_members WHERE team_id=? AND user_id=?').get(teamId, userId));
        db.prepare('INSERT OR IGNORE INTO org_team_leaders(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        db.prepare('DELETE FROM org_team_exclusions WHERE team_id=? AND user_id=?').run(teamId, userId);
        const existingPcRole = db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role;
        if (existingPcRole !== 'storekeeper') {
          db.prepare(`
            INSERT INTO pc_assignments(user_id, team_id, role) VALUES(?, ?, 'lead')
            ON CONFLICT(user_id, team_id) DO UPDATE SET role='lead'
          `).run(userId, teamId);
        }
        if (wasExplicitMember) {
          db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        }
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_leader_added',
            title: `你被任命为「${teamRow.name}」组长`,
            body: `${actorName} 任命你担任「${teamRow.name}」组长（可管理本组任务、采购初审及成员，且建群无数量限制）`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_team_leaders WHERE team_id=? AND user_id=?').run(teamId, userId).changes > 0;
        db.prepare("DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role='lead'").run(userId, teamId);
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_leader_removed',
            title: `你的「${teamRow.name}」组长职务已移除`,
            body: `${actorName} 移除了你的「${teamRow.name}」组长职务`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_member' || action === 'remove_member') {
      const teamId = parseRequiredText(input.teamId, '组别', 64);
      const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
      if (!teamRow) fail(404, '找不到目标组别。');
      if (!canEditAll && !leadsOrgTeam(actor?.id, teamId)) {
        fail(403, '只有管理员或本组组长可以指定本组组员。');
      }
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_member') {
        requireAssignableMember(userId, expectUnassigned);
        const alreadyIn = getOrgUserTeamIds(userId).includes(teamId);
        db.prepare('INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        db.prepare('DELETE FROM org_team_exclusions WHERE team_id=? AND user_id=?').run(teamId, userId);
        const existingPcRole = db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role;
        if (!existingPcRole) {
          db.prepare("INSERT OR IGNORE INTO pc_assignments(user_id, team_id, role) VALUES(?, ?, 'member')").run(userId, teamId);
        }
        if (!alreadyIn) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_member_added',
            title: `你已加入「${teamRow.name}」`,
            body: `${actorName} 将你分配至「${teamRow.name}」组员名单`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      } else {
        if (leadsOrgTeam(userId, teamId)) {
          fail(409, '请先移除组长身份，再移出本组。');
        }
        const wasIn = getOrgUserTeamIds(userId).includes(teamId);
        db.prepare('DELETE FROM org_team_members WHERE team_id=? AND user_id=?').run(teamId, userId);
        if (hasTable('task_team_members')) {
          db.prepare('DELETE FROM task_team_members WHERE team_id=? AND user_id=?').run(teamId, userId);
        }
        db.prepare("DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role='member'").run(userId, teamId);
        db.prepare('INSERT OR IGNORE INTO org_team_exclusions(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
        if (wasIn) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_team_member_removed',
            title: `你已被移出「${teamRow.name}」`,
            body: `${actorName} 将你从「${teamRow.name}」组员名单中移除`,
            linkUrl: '/tasks/',
            actor,
            meta: { teamId, teamName: teamRow.name },
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_buyer' || action === 'remove_buyer') {
      if (!canEditAll) fail(403, '只有管理员可以指定采购职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_buyer') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_buyers WHERE user_id=?').get(userId));
        db.prepare('INSERT OR IGNORE INTO org_buyers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        if (hasTable('pc_chiefs')) {
          db.prepare('INSERT OR IGNORE INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(userId, at);
        }
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_buyer_added',
            title: '你被任命为采购负责人',
            body: `${actorName} 将你指派为采购负责人`,
            linkUrl: '/procurement/#inbox',
            actor,
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_buyers WHERE user_id=?').run(userId).changes > 0;
        if (hasTable('pc_chiefs')) {
          db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(userId);
        }
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_buyer_removed',
            title: '你的采购负责人职务已移除',
            body: `${actorName} 移除了你的采购负责人职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      syncLegacyChiefRoutingFromOrg();
      return { ok: true };
    }

    if (action === 'add_cnc' || action === 'remove_cnc') {
      if (!canEditAll) fail(403, '只有管理员可以指定 CNC 职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_cnc') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = Boolean(db.prepare('SELECT 1 FROM org_cnc_managers WHERE user_id=?').get(userId));
        db.prepare('INSERT OR IGNORE INTO org_cnc_managers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_cnc_added',
            title: '你被任命为 CNC 负责人',
            body: `${actorName} 将你指派为 CNC 负责人，负责 CNC 加工审批与加工推进`,
            linkUrl: '/procurement/#inbox',
            actor,
            at,
          });
        }
      } else {
        const removed = db.prepare('DELETE FROM org_cnc_managers WHERE user_id=?').run(userId).changes > 0;
        if (removed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_cnc_removed',
            title: '你的 CNC 负责人职务已移除',
            body: `${actorName} 移除了你的 CNC 负责人职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      return { ok: true };
    }

    if (action === 'add_pm' || action === 'remove_pm') {
      if (!canEditAll) fail(403, '只有管理员可以指定项管职务。');
      const userId = parsePositiveInt(input.userId, '账号编号');
      const actorName = getUserDisplayName(actor);
      if (action === 'add_pm') {
        requireAssignableMember(userId, expectUnassigned);
        const existed = isOrgProjectManager(userId);
        db.prepare('INSERT OR IGNORE INTO org_project_managers(user_id, created_at) VALUES(?, ?)').run(userId, at);
        db.prepare("UPDATE users SET club_office='项管' WHERE id=? AND club_office=''").run(userId);
        if (!existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_pm_added',
            title: '你被任命为项管（项目管理员）',
            body: `${actorName} 将你指派为项管职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      } else {
        const existed = isOrgProjectManager(userId);
        db.prepare('DELETE FROM org_project_managers WHERE user_id=?').run(userId);
        db.prepare("UPDATE users SET club_office='' WHERE id=? AND club_office='项管'").run(userId);
        if (existed) {
          createNotification({
            recipients: [userId],
            category: 'duty',
            eventType: 'duty_pm_removed',
            title: '你的项管职务已移除',
            body: `${actorName} 移除了你的项管职务`,
            linkUrl: '/procurement/',
            actor,
            at,
          });
        }
      }
      return { ok: true };
    }

    fail(400, '不支持的职务操作。');
  });
}
