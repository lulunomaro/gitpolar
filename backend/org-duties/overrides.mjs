import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { requireRoleMember } from '../team-permissions.mjs';
import { createNotification, getUserDisplayName } from '../notifications.mjs';
import { canManageAllDuties } from './queries.mjs';
import { parsePositiveInt, parseRequiredText } from './mutations.mjs';

export function mutateProcurementApproverOverride(actor, input) {
  if (!canManageAllDuties(actor)) fail(403, '只有管理员可以单独指定采购审批人。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const scope = String(input.scope || '').trim();
  const action = String(input.action || '').trim();
  const at = now();

  if (scope === 'team') {
    const teamId = parseRequiredText(input.teamId, '车组', 64);
    const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
    if (!teamRow) fail(404, '找不到目标车组。');
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
    const notifyTeamDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_team_approver_added',
          title: `你被指定为「${teamRow.name}」采购初审人`,
          body: `${actorName} 将你设为「${teamRow.name}」的采购审批组长`,
          linkUrl: '/procurement/#inbox',
          actor,
          meta: { teamId, teamName: teamRow.name },
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_team_approver_removed',
          title: `你的「${teamRow.name}」采购初审职务已调整`,
          body: `${actorName} 调整了「${teamRow.name}」的采购审批人名单`,
          linkUrl: '/procurement/',
          actor,
          meta: { teamId, teamName: teamRow.name },
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_team_approvers WHERE team_id=?').run(teamId);
      db.prepare('DELETE FROM pc_team_approver_overrides WHERE team_id=?').run(teamId);
      notifyTeamDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const alreadyOverridden = Boolean(db.prepare('SELECT 1 FROM pc_team_approver_overrides WHERE team_id=?').get(teamId));
      if (action === 'set' || !alreadyOverridden) {
        if (action === 'set') db.prepare('DELETE FROM pc_team_approvers WHERE team_id=?').run(teamId);
        db.prepare(`
          INSERT INTO pc_team_approver_overrides(team_id, updated_at) VALUES(?, ?)
          ON CONFLICT(team_id) DO UPDATE SET updated_at=excluded.updated_at
        `).run(teamId, at);
      } else {
        db.prepare('UPDATE pc_team_approver_overrides SET updated_at=? WHERE team_id=?').run(at, teamId);
      }
      db.prepare('INSERT OR IGNORE INTO pc_team_approvers(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
      notifyTeamDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_team_approvers WHERE team_id=? AND user_id=?').run(teamId, userId);
      const remaining = db.prepare('SELECT 1 FROM pc_team_approvers WHERE team_id=? LIMIT 1').get(teamId);
      if (!remaining) {
        db.prepare('DELETE FROM pc_team_approver_overrides WHERE team_id=?').run(teamId);
      }
      notifyTeamDiff();
      return { ok: true };
    }
    fail(400, '不支持的车组审批操作。');
  }

  if (scope === 'chief') {
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_chiefs').all().map(r => r.user_id));
    const notifyChiefDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_chiefs').all().map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_chief_approver_added',
          title: '你被指定为采购终审负责人',
          body: `${actorName} 将你设为采购终审审批人`,
          linkUrl: '/procurement/#inbox',
          actor,
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_chief_approver_removed',
          title: '你的采购终审负责人职务已调整',
          body: `${actorName} 调整了采购终审审批人名单`,
          linkUrl: '/procurement/',
          actor,
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_chief_approvers').run();
      db.prepare('UPDATE pc_chief_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      notifyChiefDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const enabled = Boolean(db.prepare('SELECT enabled FROM pc_chief_override WHERE id=1').get()?.enabled);
      if (action === 'set' || !enabled) {
        if (action === 'set') db.prepare('DELETE FROM pc_chief_approvers').run();
        db.prepare('UPDATE pc_chief_override SET enabled=1, updated_at=? WHERE id=1').run(at);
      } else {
        db.prepare('UPDATE pc_chief_override SET updated_at=? WHERE id=1').run(at);
      }
      db.prepare('INSERT OR IGNORE INTO pc_chief_approvers(user_id, created_at) VALUES(?, ?)').run(userId, at);
      notifyChiefDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_chief_approvers WHERE user_id=?').run(userId);
      const remaining = db.prepare('SELECT 1 FROM pc_chief_approvers LIMIT 1').get();
      if (!remaining) {
        db.prepare('UPDATE pc_chief_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      }
      notifyChiefDiff();
      return { ok: true };
    }
    fail(400, '不支持的采购审批操作。');
  }

  if (scope === 'cnc') {
    const prevEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_cnc_managers').all().map(r => r.user_id));
    const notifyCncDiff = () => {
      const nextEffective = new Set(db.prepare('SELECT user_id FROM pc_effective_cnc_managers').all().map(r => r.user_id));
      const added = [...nextEffective].filter(id => !prevEffective.has(id));
      const removed = [...prevEffective].filter(id => !nextEffective.has(id));
      const actorName = getUserDisplayName(actor);
      if (added.length) {
        createNotification({
          recipients: added,
          category: 'duty',
          eventType: 'duty_pc_cnc_approver_added',
          title: '你被指定为 CNC 审批负责人',
          body: `${actorName} 将你设为 CNC 加工审批与加工负责人`,
          linkUrl: '/procurement/#inbox',
          actor,
          at,
        });
      }
      if (removed.length) {
        createNotification({
          recipients: removed,
          category: 'duty',
          eventType: 'duty_pc_cnc_approver_removed',
          title: '你的 CNC 审批负责人职务已调整',
          body: `${actorName} 调整了 CNC 审批负责人名单`,
          linkUrl: '/procurement/',
          actor,
          at,
        });
      }
    };
    if (action === 'reset') {
      db.prepare('DELETE FROM pc_cnc_approvers').run();
      db.prepare('UPDATE pc_cnc_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      notifyCncDiff();
      return { ok: true };
    }
    if (action === 'set' || action === 'add') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      requireRoleMember(userId);
      const enabled = Boolean(db.prepare('SELECT enabled FROM pc_cnc_override WHERE id=1').get()?.enabled);
      if (action === 'set' || !enabled) {
        if (action === 'set') db.prepare('DELETE FROM pc_cnc_approvers').run();
        db.prepare('UPDATE pc_cnc_override SET enabled=1, updated_at=? WHERE id=1').run(at);
      } else {
        db.prepare('UPDATE pc_cnc_override SET updated_at=? WHERE id=1').run(at);
      }
      db.prepare('INSERT OR IGNORE INTO pc_cnc_approvers(user_id, created_at) VALUES(?, ?)').run(userId, at);
      notifyCncDiff();
      return { ok: true };
    }
    if (action === 'remove') {
      const userId = parsePositiveInt(input.userId, '账号编号');
      db.prepare('DELETE FROM pc_cnc_approvers WHERE user_id=?').run(userId);
      const remaining = db.prepare('SELECT 1 FROM pc_cnc_approvers LIMIT 1').get();
      if (!remaining) {
        db.prepare('UPDATE pc_cnc_override SET enabled=0, updated_at=? WHERE id=1').run(at);
      }
      notifyCncDiff();
      return { ok: true };
    }
    fail(400, '不支持的 CNC 审批操作。');
  }

  fail(400, '不支持的单独指定范围。');
}

export function mutateTaskLeaderOverride(actor, input) {
  if (!canManageAllDuties(actor) && !isFullSiteAdmin(actor)) fail(403, '只有管理员可以单独指定任务负责人。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const teamId = parseRequiredText(input.teamId, '组别', 64);
  const teamRow = db.prepare("SELECT name FROM pc_teams WHERE id=? AND id<>''").get(teamId);
  if (!teamRow) fail(404, '找不到目标组别。');
  const action = String(input.action || '').trim();
  const at = now();
  const prevEffective = new Set(db.prepare('SELECT user_id FROM task_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
  const notifyTaskLeadDiff = () => {
    const nextEffective = new Set(db.prepare('SELECT user_id FROM task_effective_team_leads WHERE team_id=?').all(teamId).map(r => r.user_id));
    const added = [...nextEffective].filter(id => !prevEffective.has(id));
    const removed = [...prevEffective].filter(id => !nextEffective.has(id));
    const actorName = getUserDisplayName(actor);
    if (added.length) {
      createNotification({
        recipients: added,
        category: 'duty',
        eventType: 'duty_task_leader_added',
        title: `你被指定为「${teamRow.name}」任务负责人`,
        body: `${actorName} 将你设为「${teamRow.name}」的任务审核与下达负责人`,
        linkUrl: '/tasks/',
        actor,
        meta: { teamId, teamName: teamRow.name },
        at,
      });
    }
    if (removed.length) {
      createNotification({
        recipients: removed,
        category: 'duty',
        eventType: 'duty_task_leader_removed',
        title: `你的「${teamRow.name}」任务负责人职务已调整`,
        body: `${actorName} 调整了「${teamRow.name}」的任务负责人名单`,
        linkUrl: '/tasks/',
        actor,
        meta: { teamId, teamName: teamRow.name },
        at,
      });
    }
  };

  if (action === 'reset_leader_override') {
    db.prepare('DELETE FROM task_team_leaders WHERE team_id=?').run(teamId);
    db.prepare('DELETE FROM task_team_leader_overrides WHERE team_id=?').run(teamId);
    notifyTaskLeadDiff();
    return { ok: true };
  }
  if (action === 'set_leader_override' || action === 'add_leader_override') {
    const userId = parsePositiveInt(input.userId, '账号编号');
    requireRoleMember(userId);
    const alreadyOverridden = Boolean(db.prepare('SELECT 1 FROM task_team_leader_overrides WHERE team_id=?').get(teamId));
    if (action === 'set_leader_override' || !alreadyOverridden) {
      if (action === 'set_leader_override') db.prepare('DELETE FROM task_team_leaders WHERE team_id=?').run(teamId);
      db.prepare(`
        INSERT INTO task_team_leader_overrides(team_id, updated_at) VALUES(?, ?)
        ON CONFLICT(team_id) DO UPDATE SET updated_at=excluded.updated_at
      `).run(teamId, at);
    } else {
      db.prepare('UPDATE task_team_leader_overrides SET updated_at=? WHERE team_id=?').run(at, teamId);
    }
    db.prepare('INSERT OR IGNORE INTO task_team_leaders(team_id, user_id, created_at) VALUES(?, ?, ?)').run(teamId, userId, at);
    notifyTaskLeadDiff();
    return { ok: true };
  }
  if (action === 'remove_leader_override') {
    const userId = parsePositiveInt(input.userId, '账号编号');
    db.prepare('DELETE FROM task_team_leaders WHERE team_id=? AND user_id=?').run(teamId, userId);
    const remaining = db.prepare('SELECT 1 FROM task_team_leaders WHERE team_id=? LIMIT 1').get(teamId);
    if (!remaining) {
      db.prepare('DELETE FROM task_team_leader_overrides WHERE team_id=?').run(teamId);
    }
    notifyTaskLeadDiff();
    return { ok: true };
  }
  fail(400, '不支持的任务负责人单独指定操作。');
}
