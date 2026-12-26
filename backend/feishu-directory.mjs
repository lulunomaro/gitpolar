import { createHash } from 'node:crypto';
import { db, getAccountAccess, now } from './store.mjs';
import { fail } from './auth.mjs';
import { transferNotificationsOnClaim } from './notifications.mjs';
import { transferDevIssuesOnClaim } from './dev-issues/schema.mjs';
import { transferSiteIssuesOnClaim } from './site-issues.mjs';
import { transferCollabDocsOnClaim } from './collab-docs/schema.mjs';
import { ensureOrgCoreTables } from './core/schema-org.mjs';
import { runTx } from './core/tx.mjs';

ensureOrgCoreTables();

const directoryRow = (tenant, union) => db.prepare(`SELECT d.user_id,d.pending,w.open_id
  FROM feishu_directory_members d JOIN personal_workspaces w ON w.user_id=d.user_id AND w.tenant_key=d.tenant_key
  WHERE d.tenant_key=? AND d.union_id=?`).get(tenant,union);

function owner(tenant, openId) {
  return db.prepare(`SELECT user_id FROM feishu_identities WHERE tenant_key=? AND open_id=?
    UNION SELECT user_id FROM personal_workspaces WHERE tenant_key=? AND open_id=?`).get(tenant,openId,tenant,openId);
}

// 仅处理从未登录的预建账号。飞书首次同时证明旧 open_id 和通讯录 union_id 时，沿用已有账号和文件。
export function claimDirectorySubject(tenant, union, openId) {
  ensureOrgCoreTables();
  const entry = directoryRow(tenant,union);
  if (!entry) return openId;
  const existing = owner(tenant,openId);
  if (!existing || existing.user_id === entry.user_id) return entry.open_id;
  if (!entry.pending) fail(409,'这两个飞书身份已分别绑定不同账号。');
  const target = existing.user_id, reserved = entry.user_id;
  const used = db.prepare(`SELECT 1 FROM feishu_identities WHERE user_id=?
    UNION ALL SELECT 1 FROM sessions WHERE user_id=? UNION ALL SELECT 1 FROM workspace_files WHERE user_id=?`).get(reserved,reserved,reserved);
  if (used) fail(409,'该预建工作台已经被使用。');
  // A role decision made on the reservation follows the person when their old workspace is claimed.
  const reservation = getAccountAccess(reserved), prior = getAccountAccess(target);
  if (reservation.explicitReadOnly && !prior.user.superAdmin && prior.user.role !== 'admin') {
    db.prepare("UPDATE users SET role='reader',feishu_read_only=1 WHERE id=?").run(target);
  } else if (!reservation.user.superAdmin && !prior.explicitReadOnly && prior.user.role === 'reader' && ['admin','writer'].includes(reservation.user.role)) {
    db.prepare('UPDATE users SET role=? WHERE id=?').run(reservation.user.role,target);
  }
  db.prepare(`INSERT INTO pc_assignments(user_id,team_id,role)
    SELECT ?,team_id,role FROM pc_assignments WHERE user_id=?
    ON CONFLICT(user_id,team_id) DO UPDATE SET role=excluded.role WHERE excluded.role<>'member'`).run(target,reserved);
  db.prepare('INSERT OR IGNORE INTO pc_chiefs(user_id,created_at) SELECT ?,created_at FROM pc_chiefs WHERE user_id=?').run(target,reserved);
  db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(reserved);
  db.prepare('INSERT OR IGNORE INTO pc_cainiao_managers(user_id,created_at) SELECT ?,created_at FROM pc_cainiao_managers WHERE user_id=?').run(target,reserved);
  db.prepare('DELETE FROM pc_cainiao_managers WHERE user_id=?').run(reserved);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pc_feishu_notifications'").get()) {
    const conflicts = db.prepare(`
      SELECT r.id AS reservedRowId, r.submit_event_id AS eventId, r.recipient_roles AS reservedRoles,
             r.status AS reservedStatus, r.app_id AS reservedAppId,
             r.receive_id_type AS reservedIdType, r.receive_id AS reservedReceiveId,
             r.feishu_message_id AS reservedMsgId, r.sent_at AS reservedSentAt,
             t.id AS targetRowId, t.recipient_roles AS targetRoles, t.status AS targetStatus
      FROM pc_feishu_notifications r
      JOIN pc_feishu_notifications t
        ON t.submit_event_id = r.submit_event_id AND t.recipient_user_id = ?
      WHERE r.recipient_user_id = ?
    `).all(target, reserved);
    for (const c of conflicts) {
      const mergedRoles = [...new Set([...String(c.targetRoles || '').split(','), ...String(c.reservedRoles || '').split(',')].filter(Boolean))].join(',');
      if (c.reservedStatus === 'sent' && c.targetStatus !== 'sent') {
        db.prepare(`
          UPDATE pc_feishu_notifications
          SET recipient_roles = ?, status = 'sent', app_id = ?, receive_id_type = ?,
              receive_id = ?, feishu_message_id = ?, last_error = NULL, sent_at = ?,
              lease_token = NULL, lease_until = 0
          WHERE id = ?
        `).run(mergedRoles, c.reservedAppId, c.reservedIdType, c.reservedReceiveId, c.reservedMsgId, c.reservedSentAt, c.targetRowId);
      } else {
        db.prepare('UPDATE pc_feishu_notifications SET recipient_roles = ? WHERE id = ?').run(mergedRoles, c.targetRowId);
      }
      db.prepare('DELETE FROM pc_feishu_notifications WHERE id = ?').run(c.reservedRowId);
    }
    db.prepare(`
      UPDATE pc_feishu_notifications
      SET recipient_user_id = ?,
          status = CASE WHEN status = 'sending' THEN 'pending' ELSE status END,
          lease_token = NULL,
          lease_until = 0
      WHERE recipient_user_id = ?
    `).run(target, reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='homework_feishu_notifications'").get()) {
    const hwConflicts = db.prepare(`
      SELECT r.id AS reservedRowId, r.status AS reservedStatus, r.app_id AS reservedAppId,
             r.receive_id_type AS reservedIdType, r.receive_id AS reservedReceiveId,
             r.feishu_message_id AS reservedMsgId, r.sent_at AS reservedSentAt,
             t.id AS targetRowId, t.status AS targetStatus
      FROM homework_feishu_notifications r
      JOIN homework_feishu_notifications t
        ON t.batch_id = r.batch_id AND t.recipient_user_id = ?
      WHERE r.recipient_user_id = ?
    `).all(target, reserved);
    for (const c of hwConflicts) {
      if (c.reservedStatus === 'sent' && c.targetStatus !== 'sent') {
        db.prepare(`
          UPDATE homework_feishu_notifications
          SET status = 'sent', app_id = ?, receive_id_type = ?,
              receive_id = ?, feishu_message_id = ?, last_error = NULL, sent_at = ?,
              lease_token = NULL, lease_until = 0
          WHERE id = ?
        `).run(c.reservedAppId, c.reservedIdType, c.reservedReceiveId, c.reservedMsgId, c.reservedSentAt, c.targetRowId);
      }
      db.prepare('DELETE FROM homework_feishu_notifications WHERE id = ?').run(c.reservedRowId);
    }
    db.prepare(`
      UPDATE homework_feishu_notifications
      SET recipient_user_id = ?,
          status = CASE WHEN status = 'sending' THEN 'pending' ELSE status END,
          lease_token = NULL,
          lease_until = 0
      WHERE recipient_user_id = ?
    `).run(target, reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='homework_targets'").get()) {
    db.prepare('INSERT OR IGNORE INTO homework_targets(homework_id,user_id,created_at) SELECT homework_id,?,created_at FROM homework_targets WHERE user_id=?').run(target, reserved);
    db.prepare('DELETE FROM homework_targets WHERE user_id=?').run(reserved);
  }
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE chief_user_id=?').run(target,reserved);
  db.prepare('UPDATE site_permission_setup SET user_id=? WHERE user_id=?').run(target,reserved);
  if (db.prepare('SELECT 1 FROM site_super_admins WHERE user_id=?').get(reserved)) {
    db.prepare(`INSERT OR IGNORE INTO site_super_admins(user_id,previous_role)
      SELECT id,CASE WHEN role='admin' THEN 'writer' ELSE role END FROM users WHERE id=?`).run(target);
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(target);
  }
  db.prepare(`UPDATE users SET club_office=(SELECT club_office FROM users WHERE id=?)
    WHERE id=? AND club_office=''`).run(reserved,target);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_team_members'").get()) {
    db.prepare('INSERT OR IGNORE INTO task_team_members(team_id,user_id,created_at) SELECT team_id,?,created_at FROM task_team_members WHERE user_id=?').run(target,reserved);
    db.prepare('DELETE FROM task_team_members WHERE user_id=?').run(reserved);
  }
  for (const tbl of ['org_team_leaders', 'org_team_members', 'org_team_exclusions', 'pc_team_approvers', 'task_team_leaders']) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(tbl)) {
      db.prepare(`INSERT OR IGNORE INTO ${tbl}(team_id,user_id,created_at) SELECT team_id,?,created_at FROM ${tbl} WHERE user_id=?`).run(target,reserved);
      db.prepare(`DELETE FROM ${tbl} WHERE user_id=?`).run(reserved);
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='org_team_exclusions'").get()) {
    db.prepare(`
      DELETE FROM org_team_exclusions
      WHERE user_id = ?
        AND (
          EXISTS (SELECT 1 FROM org_team_members m WHERE m.team_id = org_team_exclusions.team_id AND m.user_id = ?)
          OR EXISTS (SELECT 1 FROM org_team_leaders l WHERE l.team_id = org_team_exclusions.team_id AND l.user_id = ?)
        )
    `).run(target, target, target);
  }
  for (const tbl of ['org_buyers', 'org_cnc_managers', 'org_project_managers', 'pc_chief_approvers', 'pc_cnc_approvers']) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(tbl)) {
      db.prepare(`INSERT OR IGNORE INTO ${tbl}(user_id,created_at) SELECT ?,created_at FROM ${tbl} WHERE user_id=?`).run(target,reserved);
      db.prepare(`DELETE FROM ${tbl} WHERE user_id=?`).run(reserved);
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tasks'").get()) {
    db.prepare('UPDATE tasks SET creator_id=? WHERE creator_id=?').run(target,reserved);
    db.prepare('UPDATE tasks SET target_leader_id=? WHERE target_leader_id=?').run(target,reserved);
    db.prepare('UPDATE tasks SET reviewed_by=? WHERE reviewed_by=?').run(target,reserved);
    db.prepare('UPDATE tasks SET completed_by=? WHERE completed_by=?').run(target,reserved);
    const affectedTaskIds = db.prepare('SELECT task_id FROM task_assignees WHERE user_id=?').all(reserved).map(r => r.task_id);
    db.prepare(`
      UPDATE task_assignees
      SET completed_at = COALESCE(completed_at, (SELECT r.completed_at FROM task_assignees r WHERE r.task_id=task_assignees.task_id AND r.user_id=?))
      WHERE user_id=? AND EXISTS (SELECT 1 FROM task_assignees r WHERE r.task_id=task_assignees.task_id AND r.user_id=?)
    `).run(reserved,target,reserved);
    db.prepare('DELETE FROM task_assignees WHERE user_id=? AND EXISTS (SELECT 1 FROM task_assignees t WHERE t.task_id=task_assignees.task_id AND t.user_id=?)').run(reserved,target);
    db.prepare('UPDATE task_assignees SET user_id=? WHERE user_id=?').run(target,reserved);
    for (const tid of affectedTaskIds) {
      const pending = db.prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND completed_at IS NULL LIMIT 1').get(tid);
      if (!pending) {
        const at = now();
        db.prepare("UPDATE tasks SET status='completed', completed_by=COALESCE(completed_by, ?), completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=? AND status='open'")
          .run(target,at,at,tid);
      }
    }
    db.prepare('UPDATE task_events SET actor_id=? WHERE actor_id=?').run(target,reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_feishu_sync_settings'").get()) {
    db.prepare('UPDATE task_feishu_sync_settings SET updated_by=? WHERE updated_by=?').run(target,reserved);
  }
  transferNotificationsOnClaim(reserved, target);
  transferDevIssuesOnClaim(reserved, target);
  transferSiteIssuesOnClaim(reserved, target);
  transferCollabDocsOnClaim(reserved, target);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='issue_assignees'").get()) {
    db.prepare('INSERT OR IGNORE INTO issue_assignees(issue_id,user_id) SELECT issue_id,? FROM issue_assignees WHERE user_id=?').run(target,reserved);
    db.prepare('DELETE FROM issue_assignees WHERE user_id=?').run(reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='collab_inbox'").get()) {
    db.prepare(`INSERT OR IGNORE INTO collab_inbox(user_id,repo_id,kind,number,title,reason,unread,updated_at)
      SELECT ?,repo_id,kind,number,title,reason,unread,updated_at FROM collab_inbox WHERE user_id=?`).run(target,reserved);
    db.prepare('DELETE FROM collab_inbox WHERE user_id=?').run(reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inbox_settings'").get()) {
    db.prepare('INSERT OR IGNORE INTO inbox_settings(user_id,watching,participating) SELECT ?,watching,participating FROM inbox_settings WHERE user_id=?').run(target,reserved);
    db.prepare('DELETE FROM inbox_settings WHERE user_id=?').run(reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preferences'").get()) {
    db.prepare('INSERT OR IGNORE INTO preferences(user_id,repo_id,kind) SELECT ?,repo_id,kind FROM preferences WHERE user_id=?').run(target,reserved);
    db.prepare('DELETE FROM preferences WHERE user_id=?').run(reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='exam_grading_assignments'").get()) {
    db.prepare('UPDATE exam_grading_assignments SET assignee_id=? WHERE assignee_id=?').run(target,reserved);
    db.prepare('UPDATE exam_grading_assignments SET assigned_by=? WHERE assigned_by=?').run(target,reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='homework_grading_assignments'").get()) {
    db.prepare('UPDATE homework_grading_assignments SET assignee_id=? WHERE assignee_id=?').run(target,reserved);
    db.prepare('UPDATE homework_grading_assignments SET assigned_by=? WHERE assigned_by=?').run(target,reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pc_feishu_notifications'").get()) {
    db.prepare('UPDATE OR IGNORE pc_feishu_notifications SET recipient_user_id=? WHERE recipient_user_id=?').run(target,reserved);
    db.prepare('DELETE FROM pc_feishu_notifications WHERE recipient_user_id=?').run(reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='homework_feishu_notifications'").get()) {
    db.prepare('UPDATE OR IGNORE homework_feishu_notifications SET recipient_user_id=? WHERE recipient_user_id=?').run(target,reserved);
    db.prepare('DELETE FROM homework_feishu_notifications WHERE recipient_user_id=?').run(reserved);
  }
  db.prepare('DELETE FROM pc_assignments WHERE user_id=?').run(reserved);
  db.prepare('UPDATE feishu_directory_members SET user_id=?,pending=0 WHERE user_id=?').run(target,reserved);
  db.prepare('DELETE FROM personal_workspaces WHERE user_id=?').run(reserved);
  db.prepare('DELETE FROM users WHERE id=?').run(reserved);
  return openId;
}

export function markDirectoryLogin(userId) {
  db.prepare('UPDATE feishu_directory_members SET pending=0 WHERE user_id=? AND pending=1').run(userId);
}

// 预建账号和工作台，首次飞书验证后领取。分组与是否仍在通讯录分别记录。
export function provisionDirectory({tenant_key:tenant,members,complete=false}) {
  if (typeof tenant !== 'string' || !tenant || !Array.isArray(members) || (!members.length && complete !== true)) throw new Error('飞书通讯录快照缺少租户或成员。');
  const allowed = (process.env.FEISHU_ALLOWED_TENANTS || '').split(',').map(s=>s.trim());
  if (!allowed.includes(tenant) && !db.prepare(`SELECT 1 FROM feishu_identities WHERE tenant_key=?
    UNION ALL SELECT 1 FROM feishu_trusted_tenants WHERE tenant_key=?`).get(tenant,tenant)) throw new Error('通讯录租户与本站团队不匹配。');
  const opens = new Set(), unions = new Set();
  let created = 0;
  ensureOrgCoreTables();
  return runTx(() => {
    // 完整 CLI 快照须撤回已离开可见通讯录者的分组。部分预建名单只更新列出的人。
    if (complete === true) db.prepare("UPDATE feishu_directory_members SET listed=0,departments='' WHERE tenant_key=?").run(tenant);
    for (const member of members) {
      const {open_id:sourceOpen,union_id:union,name,departments} = member;
      if (![sourceOpen,union,name].every(v=>typeof v==='string' && v.trim() && v.length<=256) ||
          !Array.isArray(departments) || !departments.every(v=>typeof v==='string' && v.length<=128) ||
          opens.has(sourceOpen) || unions.has(union)) throw new Error('飞书通讯录含有无效或重复的身份。');
      opens.add(sourceOpen); unions.add(union);
      const known = db.prepare('SELECT open_id FROM feishu_login_subjects WHERE tenant_key=? AND union_id=?').get(tenant,union);
      const entry = directoryRow(tenant,union);
      const canonical = known?.open_id || entry?.open_id || sourceOpen;
      const subject = db.prepare('SELECT union_id FROM feishu_login_subjects WHERE tenant_key=? AND open_id=?').get(tenant,canonical);
      if (subject && subject.union_id !== union) throw new Error('通讯录与已验证的飞书身份不匹配。');
      const existing = owner(tenant,canonical);
      if (entry && existing?.user_id!==entry.user_id) throw new Error('飞书身份绑定不一致。');
      let userId = existing?.user_id;
      if (!userId) {
        const username='fs-'+createHash('sha256').update(canonical).digest('hex').slice(0,20);
        userId=Number(db.prepare("INSERT INTO users(username,display_name,role,created_at) VALUES(?,?,'reader',?)")
          .run(username,name.trim().slice(0,100),now()).lastInsertRowid);
        created++;
      }
      if (entry?.pending) db.prepare('UPDATE users SET display_name=? WHERE id=?').run(name.trim().slice(0,100),userId);
      db.prepare('INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO NOTHING')
        .run(userId,canonical,tenant,now());
      db.prepare(`INSERT INTO feishu_directory_members(tenant_key,union_id,user_id,departments,pending) VALUES(?,?,?,?,?)
        ON CONFLICT(tenant_key,union_id) DO UPDATE SET listed=1,departments=excluded.departments`)
        .run(tenant,union,userId,departments.join('、'),existing ? 0 : 1);
    }
    // 升级前已有的飞书站点账号也保留自己的工作台，包括目前不在此份通讯录中的人。
    db.prepare(`INSERT INTO personal_workspaces(user_id,open_id,tenant_key,created_at)
      SELECT user_id,open_id,tenant_key,? FROM feishu_identities WHERE tenant_key=?
      ON CONFLICT(user_id) DO NOTHING`).run(now(),tenant);
    const workspaces=db.prepare('SELECT user_id FROM personal_workspaces WHERE tenant_key=? ORDER BY user_id').all(tenant).map(row=>row.user_id);
    return {members:members.length,created,workspaces};
  });
}
