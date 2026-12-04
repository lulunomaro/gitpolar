import { createHash } from 'node:crypto';
import { db, getAccountAccess, now } from './store.mjs';
import { fail } from './auth.mjs';

const directoryRow = (tenant, union) => db.prepare(`SELECT d.user_id,d.pending,w.open_id
  FROM feishu_directory_members d JOIN personal_workspaces w ON w.user_id=d.user_id AND w.tenant_key=d.tenant_key
  WHERE d.tenant_key=? AND d.union_id=?`).get(tenant,union);

function owner(tenant, openId) {
  return db.prepare(`SELECT user_id FROM feishu_identities WHERE tenant_key=? AND open_id=?
    UNION SELECT user_id FROM personal_workspaces WHERE tenant_key=? AND open_id=?`).get(tenant,openId,tenant,openId);
}

// 仅处理从未登录的预建账号。飞书首次同时证明旧 open_id 和通讯录 union_id 时，沿用已有账号和文件。
export function claimDirectorySubject(tenant, union, openId) {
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
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE chief_user_id=?').run(target,reserved);
  db.prepare('UPDATE site_permission_setup SET user_id=? WHERE user_id=?').run(target,reserved);
  if (db.prepare('SELECT 1 FROM site_super_admins WHERE user_id=?').get(reserved)) {
    db.prepare(`INSERT OR IGNORE INTO site_super_admins(user_id,previous_role)
      SELECT id,CASE WHEN role='admin' THEN 'writer' ELSE role END FROM users WHERE id=?`).run(target);
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(target);
  }
  db.prepare(`UPDATE users SET club_office=(SELECT club_office FROM users WHERE id=?)
    WHERE id=? AND club_office=''`).run(reserved,target);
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
  db.exec('BEGIN IMMEDIATE');
  try {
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
    db.exec('COMMIT');
    return {members:members.length,created,workspaces};
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
