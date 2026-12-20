import { db, hasSuperAdminPolicy, siteMaintainerId } from './store.mjs';
import { fail } from './auth.mjs';
import { authProvider } from './config.mjs';
import { createNotification, getUserDisplayName } from './notifications.mjs';

// 采购职责和全站权限均可分给待首次登录的团队成员。
const roleMembers = `SELECT u.id,u.username,u.display_name AS name,u.role,u.club_office AS clubOffice,d.departments,d.pending AS directoryPending FROM users u
  LEFT JOIN feishu_directory_members d ON d.user_id=u.id
  WHERE NOT EXISTS (SELECT 1 FROM agency_accounts aa WHERE aa.user_id=u.id)
    AND NOT EXISTS (SELECT 1 FROM bit_learner_accounts bl WHERE bl.user_id=u.id) AND ` + (authProvider === 'feishu'
  ? `(EXISTS (SELECT 1 FROM feishu_identities f WHERE f.user_id=u.id)
      OR EXISTS (SELECT 1 FROM personal_workspaces p WHERE p.user_id=u.id))`
  : '1');

export function roleMemberList() {
  return db.prepare(roleMembers + ' ORDER BY d.user_id IS NULL,u.display_name,u.username').all();
}

export function requireRoleMember(userId) {
  if (!db.prepare(roleMembers + ' AND u.id=?').get(userId)) fail(404,'请从本站成员名单中选择账号。');
}

export function canManageDuties(user) {
  if (!user || user.bitLearner) return false;
  if (hasSuperAdminPolicy()) return Boolean(user.superAdmin);
  return user.role === 'admin' && !user.personalOnly;
}

export function superAdminList() {
  return db.prepare(`SELECT u.id AS userId,COALESCE(NULLIF(u.display_name,''),u.username) AS name,
    EXISTS(SELECT 1 FROM site_permission_setup o WHERE o.user_id=u.id) AS permanent
    FROM site_administrators s JOIN users u ON u.id=s.user_id ORDER BY permanent DESC,name,u.id`).all();
}

// 长期维护账号单独绑定飞书身份。增加或撤销其他任命不影响维护人。
export function setSuperAdmin(actor,userId,add) {
  if (!actor.superAdmin) fail(403,'只有超级管理员可以维护此名单。');
  if (!Number.isSafeInteger(userId) || userId < 1) fail(400,'账号编号无效。');
  requireRoleMember(userId);
  if (siteMaintainerId() === userId) {
    if (!add) fail(403,'长期维护账号的超级管理员权限不能移除。');
    return {ok:true};
  }
  if (add) {
    const inserted = db.prepare(`INSERT OR IGNORE INTO site_super_admins(user_id,previous_role)
      SELECT id,CASE WHEN role<>'admin' THEN role WHEN id IN (SELECT user_id FROM feishu_identities) THEN 'writer' ELSE 'reader' END
      FROM users WHERE id=?`).run(userId).changes > 0;
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(userId);
    if (inserted) {
      createNotification({
        recipients: [userId],
        category: 'duty',
        eventType: 'duty_super_admin_added',
        title: '你被任命为网站超级管理员',
        body: `${getUserDisplayName(actor)} 授予你全站超级管理员权限`,
        linkUrl: '/admin/',
        actor,
      });
    }
  } else {
    const removed = db.prepare('DELETE FROM site_super_admins WHERE user_id=? RETURNING previous_role').get(userId);
    if (removed) {
      if (!hasSuperAdminPolicy()) fail(409,'请先添加另一位超级管理员，再移除最后一位。');
      db.prepare('UPDATE users SET role=? WHERE id=?').run(removed.previous_role,userId);
      createNotification({
        recipients: [userId],
        category: 'duty',
        eventType: 'duty_super_admin_removed',
        title: '你的网站超级管理员权限已撤销',
        body: `${getUserDisplayName(actor)} 撤销了你的超级管理员任命`,
        linkUrl: '/#/profile',
        actor,
      });
    }
  }
  return {ok:true};
}
