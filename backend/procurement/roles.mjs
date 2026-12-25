/**
 * @file       roles.mjs
 * @brief      采购账号解析、车组与职责角色判断、总监/CNC负责人/菜鸟管理员/组长配置与工作区导航元数据。
 */

import { randomUUID } from 'node:crypto';
import { namespace } from '../config.mjs';
import { authenticate, fail, requireOrigin } from '../auth.mjs';
import { db, now } from '../store.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { rosterEnabled } from '../procurement-roster.mjs';
import { canManageDuties, requireRoleMember, roleMemberList } from '../team-permissions.mjs';
import { createNotification, getUserDisplayName } from '../notifications.mjs';
import {
  canAccessDutiesAdmin,
  getOrgUserTeamIds,
  isProjectManagerDuty,
  sortTeamRows,
} from '../org-duties.mjs';
import { isActiveAgencyAccount } from '../agency.mjs';
import { activeLine } from '../procurement-quotes.mjs';
import {
  isAdminUser,
  logisticsStageLabels,
  logisticsStages,
  reconcileSyncedPackages,
} from '../procurement-logistics.mjs';
import {
  TRASH_RETENTION_DAYS,
  cncChannels,
  invoiceStates,
  procurementChannelLabels,
  procurementChannels,
  roles,
  states,
} from './schema.mjs';

export function account(req, { recordUsage = true } = {}) {
  const auth = authenticate(req, { includePersonal: true, recordUsage });
  if (!auth?.user) fail(401, '请先登录 gitpolar。');
  if (req.method !== 'GET' && !auth.token) requireOrigin(req);
  const membership = auth.user.agency
    ? { teamIds: [], available: true, notice: '' }
    : req.procurementIdentity?.id === auth.user.id
      ? req.procurementIdentity.membership
      : null;
  return { ...auth.user, membership };
}

export function managerOnly(user) {
  if (!canManageDuties(user)) fail(403, '只有超级管理员可以设置车组和采购职责。');
}

export function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${label}须为对象。`);
  return value;
}

export function text(value, label, limit, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(400, `${label}须为文本。`);
  const result = value.trim();
  if (result.length > limit || (required && !result) || result.includes('\0')) fail(400, `${label}无效。`);
  return result;
}

export function integer(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(400, `${label}超出范围或不是整数。`);
  }
  return value;
}

export function teamExists(teamId) {
  if (!db.prepare('SELECT 1 FROM pc_teams WHERE id=?').get(teamId)) fail(404, '找不到采购团队。');
}

export function myRoles(user) {
  const storekeepers = db
    .prepare("SELECT team_id AS teamId,role FROM pc_assignments WHERE user_id=? AND role='storekeeper' ORDER BY team_id")
    .all(user.id);
  const effLeads = db
    .prepare('SELECT team_id AS teamId FROM pc_effective_team_leads WHERE user_id=? ORDER BY team_id')
    .all(user.id)
    .map((r) => ({ teamId: r.teamId, role: 'lead' }));
  const leadSet = new Set(effLeads.map((r) => r.teamId));
  const keeperSet = new Set(storekeepers.map((r) => r.teamId));
  const excluded = new Set(
    db
      .prepare('SELECT team_id FROM org_team_exclusions WHERE user_id=?')
      .all(user.id)
      .map((r) => r.team_id),
  );
  const memberIds = new Set();
  for (const tid of getOrgUserTeamIds(user.id)) {
    if (!excluded.has(tid) && (rosterEnabled || (!leadSet.has(tid) && !keeperSet.has(tid)))) {
      memberIds.add(tid);
    }
  }
  if (rosterEnabled) {
    for (const tid of user.membership?.teamIds || []) {
      if (tid && !excluded.has(tid)) memberIds.add(tid);
    }
  }
  return [
    ...[...memberIds].map((teamId) => ({ teamId, role: 'member' })),
    ...effLeads,
    ...storekeepers,
  ];
}

// 普通组员只能发本组采购；组长和管理员可向任意车组发起采购，未显式指定车组时优先沿用本人所属组。
export function canSubmitAnyTeam(user, userRoles = myRoles(user)) {
  return Boolean(
    user.superAdmin ||
      isProjectManagerDuty(user) ||
      userRoles.some((r) => r.role === 'lead') ||
      db.prepare('SELECT 1 FROM org_team_leaders WHERE user_id=? LIMIT 1').get(user.id),
  );
}

export function applicantTeam(user, requested, submitting = false, requestKind = 'procurement') {
  const userRoles = myRoles(user);
  const ownTeams = [
    ...new Set(
      userRoles
        .filter((r) => !rosterEnabled || ['member', 'lead'].includes(r.role))
        .map((r) => r.teamId),
    ),
  ];
  const anyTeam = canSubmitAnyTeam(user, userRoles) || (requestKind === 'cnc' && ownTeams.length === 0);
  const allowedTeams = anyTeam
    ? db
        .prepare("SELECT id FROM pc_teams WHERE id<>''")
        .all()
        .map((t) => t.id)
    : ownTeams;
  if (requested && !allowedTeams.includes(requested)) {
    fail(
      403,
      anyTeam ? '找不到目标采购车组。' : '组员只能提交本组申请，跨组申请请由组长或管理员发起。',
    );
  }
  if (requested) return requested;
  if (allowedTeams.length === 1) return allowedTeams[0];
  if (ownTeams.length === 1) return ownTeams[0];
  if (submitting) {
    fail(
      409,
      allowedTeams.length
        ? requestKind === 'cnc'
          ? '请选择负责审批该 CNC 单的车组。'
          : '请选择要提交采购的车组。'
        : user.membership?.notice || '尚未匹配到所属组，请联系管理员核对成员归属。',
    );
  }
  return '';
}

export function manualChiefs() {
  return db
    .prepare(`SELECT u.id AS userId, u.username, COALESCE(NULLIF(u.display_name,''),u.username) AS name
      FROM pc_effective_chiefs c JOIN users u ON u.id=c.user_id
      ORDER BY name, u.id`)
    .all();
}

export function manualChief() {
  return manualChiefs()[0] || null;
}

export function chiefNamesText() {
  return manualChiefs()
    .map((c) => c.name)
    .join('、');
}

export function manualCncManagers() {
  return db
    .prepare(`SELECT u.id AS userId, u.username, COALESCE(NULLIF(u.display_name,''),u.username) AS name
      FROM pc_effective_cnc_managers c JOIN users u ON u.id=c.user_id
      ORDER BY name, u.id`)
    .all();
}

export function cncManagerNamesText() {
  return manualCncManagers()
    .map((c) => c.name)
    .join('、');
}

export function isCncManager(user) {
  if (!user?.id) return false;
  return Boolean(db.prepare('SELECT 1 FROM pc_effective_cnc_managers WHERE user_id=? LIMIT 1').get(user.id));
}

function syncLegacyChiefRouting() {
  const first = db
    .prepare(`SELECT u.id AS userId
      FROM org_buyers c JOIN users u ON u.id=c.user_id
      ORDER BY COALESCE(NULLIF(u.display_name,''),u.username), u.id LIMIT 1`)
    .get();
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE id=1').run(first ? first.userId : null);
}

export function leadsTeam(userId, teamId) {
  return Boolean(
    db.prepare('SELECT 1 FROM pc_effective_team_leads WHERE user_id=? AND team_id=? LIMIT 1').get(userId, teamId),
  );
}

export function reviewLeads(teamId) {
  return db
    .prepare(`SELECT u.id,COALESCE(NULLIF(u.display_name,''),u.username) AS name
      FROM pc_effective_team_leads a JOIN users u ON u.id=a.user_id WHERE a.team_id=?
      ORDER BY name,u.id`)
    .all(teamId);
}

export function isChief(user) {
  if (!user?.id) return false;
  if (user.agency && isActiveAgencyAccount(user.id)) return true;
  return Boolean(db.prepare('SELECT 1 FROM pc_effective_chiefs WHERE user_id=? LIMIT 1').get(user.id));
}

export function setChief(user, input) {
  managerOnly(user);
  const id = input.userId === null ? null : integer(input.userId, '账号 ID', 1);
  if (id !== null) requireRoleMember(id);
  if (Object.hasOwn(input, 'previousUserId')) {
    const prev = input.previousUserId;
    if (
      prev === null
        ? manualChiefs().length > 0
        : !db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(prev)
    ) {
      fail(409, '采购总负责人已变更，请刷新后再操作。');
    }
  }
  const prevIds = db
    .prepare('SELECT user_id FROM pc_chiefs')
    .all()
    .map((r) => r.user_id);
  db.prepare('DELETE FROM pc_chiefs').run();
  if (id !== null) {
    db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(id, now());
  }
  syncLegacyChiefRouting();
  const nextIds = id !== null ? [id] : [];
  const added = nextIds.filter((uid) => !prevIds.includes(uid));
  const removed = prevIds.filter((uid) => !nextIds.includes(uid));
  if (added.length) {
    createNotification({
      recipients: added,
      category: 'duty',
      eventType: 'duty_procurement_chief_added',
      title: '你被任命为全队采购负责人',
      body: `${getUserDisplayName(user)} 将你设为全队采购负责人，负责采购审批、核价与下单`,
      linkUrl: '/procurement/#inbox',
      actor: user,
    });
  }
  if (removed.length) {
    createNotification({
      recipients: removed,
      category: 'duty',
      eventType: 'duty_procurement_chief_removed',
      title: '你的全队采购负责人职务已调整',
      body: `${getUserDisplayName(user)} 移除了你的全队采购负责人职务`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { chief: manualChief(), chiefs: manualChiefs() };
}

export function addChief(user, input) {
  managerOnly(user);
  const id = integer(input.userId, '账号 ID', 1);
  requireRoleMember(id);
  if (db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(id)) {
    fail(409, '这位成员已经是全队采购负责人。');
  }
  db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(id, now());
  syncLegacyChiefRouting();
  createNotification({
    recipients: [id],
    category: 'duty',
    eventType: 'duty_procurement_chief_added',
    title: '你被任命为全队采购负责人',
    body: `${getUserDisplayName(user)} 任命你为全队采购负责人`,
    linkUrl: '/procurement/#inbox',
    actor: user,
  });
  return { chief: manualChief(), chiefs: manualChiefs() };
}

export function changeChief(user, input) {
  managerOnly(user);
  const previousUserId = integer(input.previousUserId, '原负责人 ID', 1);
  const userId = integer(input.userId, '新负责人 ID', 1);
  requireRoleMember(userId);
  if (!db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(previousUserId)) {
    fail(409, '原采购负责人任命已变更，请刷新后再操作。');
  }
  if (previousUserId !== userId) {
    if (db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(userId)) {
      fail(409, '这位成员已经是全队采购负责人。');
    }
    db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(previousUserId);
    db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(userId, now());
    syncLegacyChiefRouting();
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_procurement_chief_added',
      title: '你被任命为全队采购负责人',
      body: `${getUserDisplayName(user)} 将全队采购负责人职务交接给你`,
      linkUrl: '/procurement/#inbox',
      actor: user,
    });
    createNotification({
      recipients: [previousUserId],
      category: 'duty',
      eventType: 'duty_procurement_chief_removed',
      title: '你的全队采购负责人职务已移交',
      body: `${getUserDisplayName(user)} 将全队采购负责人职务调整为 ${getUserDisplayName(userId)}`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { chief: manualChief(), chiefs: manualChiefs() };
}

export function removeChief(user, input) {
  managerOnly(user);
  const userId = integer(input.userId, '账号 ID', 1);
  const removed = db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(userId).changes > 0;
  syncLegacyChiefRouting();
  if (removed) {
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_procurement_chief_removed',
      title: '你的全队采购负责人职务已移除',
      body: `${getUserDisplayName(user)} 移除了你的全队采购负责人职务`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { removed, chief: manualChief(), chiefs: manualChiefs() };
}

export function manualCainiaoManagers() {
  return db
    .prepare(`SELECT u.id AS userId, u.username, COALESCE(NULLIF(u.display_name,''),u.username) AS name
      FROM pc_cainiao_managers c JOIN users u ON u.id=c.user_id
      ORDER BY name, u.id`)
    .all();
}

function manualCainiaoManager() {
  return manualCainiaoManagers()[0] || null;
}

export function isCainiaoManager(user) {
  if (!user?.id) return false;
  return Boolean(db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=? LIMIT 1').get(user.id));
}

export function setCainiaoManager(user, input) {
  managerOnly(user);
  const id = input.userId === null ? null : integer(input.userId, '账号 ID', 1);
  if (id !== null) requireRoleMember(id);
  if (Object.hasOwn(input, 'previousUserId')) {
    const prev = input.previousUserId;
    if (
      prev === null
        ? manualCainiaoManagers().length > 0
        : !db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(prev)
    ) {
      fail(409, '菜鸟驿站负责人任命已变更，请刷新后再操作。');
    }
  }
  const prevIds = db
    .prepare('SELECT user_id FROM pc_cainiao_managers')
    .all()
    .map((r) => r.user_id);
  db.prepare('DELETE FROM pc_cainiao_managers').run();
  if (id !== null) {
    db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(id, now());
  }
  reconcileSyncedPackages();
  const nextIds = id !== null ? [id] : [];
  const added = nextIds.filter((uid) => !prevIds.includes(uid));
  const removed = prevIds.filter((uid) => !nextIds.includes(uid));
  if (added.length) {
    createNotification({
      recipients: added,
      category: 'duty',
      eventType: 'duty_cainiao_added',
      title: '你被任命为菜鸟驿站负责人',
      body: `${getUserDisplayName(user)} 将你设为菜鸟驿站物流同步负责人`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  if (removed.length) {
    createNotification({
      recipients: removed,
      category: 'duty',
      eventType: 'duty_cainiao_removed',
      title: '你的菜鸟驿站负责人职务已移除',
      body: `${getUserDisplayName(user)} 移除了你的菜鸟驿站负责人职务`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers() };
}

export function addCainiaoManager(user, input) {
  managerOnly(user);
  const id = integer(input.userId, '账号 ID', 1);
  requireRoleMember(id);
  if (db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(id)) {
    fail(409, '这位成员已经是菜鸟驿站负责人。');
  }
  db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(id, now());
  reconcileSyncedPackages();
  createNotification({
    recipients: [id],
    category: 'duty',
    eventType: 'duty_cainiao_added',
    title: '你被任命为菜鸟驿站负责人',
    body: `${getUserDisplayName(user)} 任命你为菜鸟驿站物流负责人`,
    linkUrl: '/procurement/',
    actor: user,
  });
  return { cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers() };
}

export function changeCainiaoManager(user, input) {
  managerOnly(user);
  const previousUserId = integer(input.previousUserId, '原负责人 ID', 1);
  const userId = integer(input.userId, '新负责人 ID', 1);
  requireRoleMember(userId);
  if (!db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(previousUserId)) {
    fail(409, '原菜鸟驿站负责人任命已变更，请刷新后再操作。');
  }
  if (previousUserId !== userId) {
    if (db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(userId)) {
      fail(409, '这位成员已经是菜鸟驿站负责人。');
    }
    db.prepare('DELETE FROM pc_cainiao_managers WHERE user_id=?').run(previousUserId);
    db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(userId, now());
    reconcileSyncedPackages();
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_cainiao_added',
      title: '你被任命为菜鸟驿站负责人',
      body: `${getUserDisplayName(user)} 将菜鸟驿站负责人职务交接给你`,
      linkUrl: '/procurement/',
      actor: user,
    });
    createNotification({
      recipients: [previousUserId],
      category: 'duty',
      eventType: 'duty_cainiao_removed',
      title: '你的菜鸟驿站负责人职务已移交',
      body: `${getUserDisplayName(user)} 将菜鸟驿站负责人调整为 ${getUserDisplayName(userId)}`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers() };
}

export function removeCainiaoManager(user, input) {
  managerOnly(user);
  const userId = integer(input.userId, '账号 ID', 1);
  const removed = db.prepare('DELETE FROM pc_cainiao_managers WHERE user_id=?').run(userId).changes > 0;
  if (removed) {
    reconcileSyncedPackages();
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_cainiao_removed',
      title: '你的菜鸟驿站负责人职务已移除',
      body: `${getUserDisplayName(user)} 移除了你的菜鸟驿站负责人职务`,
      linkUrl: '/procurement/',
      actor: user,
    });
  }
  return { removed, cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers() };
}

export function canManageWarehouse(user) {
  if (!user) return false;
  if (user.agency) return false;
  return (
    isFullSiteAdmin(user) ||
    Boolean(
      db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(user.id),
    )
  );
}

export function canViewNotificationStatus(user) {
  if (!user) return false;
  return Boolean(
    canManageDuties(user) ||
      isProjectManagerDuty(user) ||
      isChief(user) ||
      isCncManager(user) ||
      canManageWarehouse(user) ||
      db.prepare('SELECT 1 FROM pc_effective_team_leads WHERE user_id=? LIMIT 1').get(user.id),
  );
}

export function canQuote(user) {
  return isChief(user) || isProjectManagerDuty(user) || Boolean(user?.superAdmin);
}

export function canViewRequestLogistics(user, request) {
  if (!user || !request) return false;
  if (isAdminUser(user)) return true;
  if ((isChief(user) || isCainiaoManager(user)) && request.state !== 'draft') return true;
  if (isCncManager(user) && request.requestKind === 'cnc' && request.state !== 'draft') return true;
  if (Number(request.applicantId) === Number(user.id)) return true;
  if (request.teamId && leadsTeam(user.id, request.teamId)) return true;
  return false;
}

export function normalizeProcurementChannel(
  raw,
  { requestKind = 'procurement', fallback = '', allowEmpty = true } = {},
) {
  if (requestKind === 'cnc') return '';
  if (raw === undefined || raw === null) return fallback;
  const value = text(raw, '采购分支', 32);
  if (!value) {
    if (allowEmpty) return '';
    fail(400, '请先选择采购分支（走公司代理或走公账）。');
  }
  if (!procurementChannels.includes(value)) {
    fail(400, '未知的采购分支，请选择「走公司代理」或「走公账」。');
  }
  return value;
}

export function normalizeCncChannel(
  raw,
  { requestKind = 'procurement', fallback = '', allowEmpty = true } = {},
) {
  if (requestKind !== 'cnc') return '';
  if (raw === undefined || raw === null) return fallback;
  const value = text(raw, 'CNC 加工方式', 32);
  if (!value) {
    if (allowEmpty) return '';
    fail(400, '请选择 CNC 加工方式（发铨洲加工或找李然加工）。');
  }
  if (!cncChannels.includes(value)) {
    fail(400, '未知的 CNC 加工方式，请选择「发铨洲加工」或「找李然加工」。');
  }
  return value;
}

export function canManageRequestInvoices(user, request) {
  if (!user || !request || request.trashedAt) return false;
  if ((request.requestKind || 'procurement') === 'cnc' || request.procurementChannel !== 'public_account') {
    return false;
  }
  if (!invoiceStates.has(request.state)) return false;
  return Boolean(
    request.applicantId === user.id ||
      leadsTeam(user.id, request.teamId) ||
      isChief(user) ||
      isProjectManagerDuty(user) ||
      isFullSiteAdmin(user),
  );
}

export function canDeleteInvoiceRow(user, request, invoice) {
  if (!user || !request || !invoice || request.trashedAt) return false;
  if ((request.requestKind || 'procurement') === 'cnc' || request.procurementChannel !== 'public_account') {
    return false;
  }
  if (!invoiceStates.has(request.state)) return false;
  return Boolean(
    invoice.uploaderId === user.id ||
      leadsTeam(user.id, request.teamId) ||
      isChief(user) ||
      isProjectManagerDuty(user) ||
      isFullSiteAdmin(user),
  );
}

// The same predicate governs request lists, details, transitions and attached-file downloads.
export const visibleScope = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR ($cnc=1 AND r.request_kind='cnc' AND r.state<>'draft') OR EXISTS (
  SELECT 1 FROM pc_effective_team_leads a WHERE a.user_id=$uid AND a.team_id=r.team_id
) OR EXISTS (
  SELECT 1 FROM pc_assignments a WHERE a.user_id=$uid AND a.role='storekeeper' AND r.state IN ('approved','ordered','received','stocked')
))`;
export const visible = `(r.trashed_at IS NULL AND ${visibleScope})`;
export const visibleTrashed = `(r.trashed_at IS NOT NULL AND ${visibleScope})`;
export const scope = (user) => ({
  $uid: user.id,
  $pm: Number(isProjectManagerDuty(user)),
  $chief: Number(isChief(user)),
  $cnc: Number(isCncManager(user)),
  $cainiao: Number(isCainiaoManager(user)),
});
export const summaryFrom = 'FROM pc_requests r JOIN pc_teams t ON t.id=r.team_id JOIN users u ON u.id=r.applicant_id';

export const pendingWhere = ` WHERE r.trashed_at IS NULL AND (
    (r.state='submitted' AND ((r.applicant_id<>? AND ?=1) OR EXISTS (
      SELECT 1 FROM pc_effective_team_leads a WHERE a.user_id=? AND a.team_id=r.team_id))
      AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine}))
    OR (r.request_kind<>'cnc' AND r.state='approved' AND ?=1 AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine}))
    OR (r.request_kind='cnc' AND r.state IN ('approved','ordered') AND ?=1 AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine})))`;

export const pendingBindings = (user, chief, cnc = isCncManager(user)) => [
  user.id,
  Number(Boolean(user.superAdmin)),
  user.id,
  Number(chief || Boolean(user.superAdmin)),
  Number(cnc || Boolean(user.superAdmin)),
];

// 两个工作区只共享当前账号的导航权限与待办数。
export function procurementNavigation(
  user,
  userRoles = myRoles(user),
  chief = isChief(user),
  cainiao = isCainiaoManager(user),
  cnc = isCncManager(user),
) {
  const pendingCount = db
    .prepare('SELECT COUNT(*) AS count FROM pc_requests r' + pendingWhere)
    .get(...pendingBindings(user, chief, cnc)).count;
  const trashCount = db
    .prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`)
    .get(scope(user)).count;
  return {
    namespace,
    user: { id: user.id, username: user.username },
    pendingCount,
    trashCount,
    manageDuties: canManageDuties(user),
    canAccessAdmin: canAccessDutiesAdmin(user),
    procurementChief: Boolean(chief),
    cncManager: Boolean(cnc),
    cainiaoManager: Boolean(cainiao),
    canViewReports:
      chief || cnc || isProjectManagerDuty(user) || userRoles.some((row) => row.role === 'lead'),
  };
}

export function meta(user, { onCainiaoVisit = null, resolveRevocableRequests = null } = {}) {
  const projectManager = isProjectManagerDuty(user);
  const userRoles = myRoles(user);
  const procurementChief = isChief(user);
  const cncManager = isCncManager(user);
  const cainiaoManager = isCainiaoManager(user);
  if (cainiaoManager && onCainiaoVisit) onCainiaoVisit(user);
  const navigation = procurementNavigation(user, userRoles, procurementChief, cainiaoManager, cncManager);
  const effectiveLeadRows = db
    .prepare(`SELECT a.user_id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name,
      a.team_id AS teamId,t.name AS teamName,'lead' AS role
      FROM pc_effective_team_leads a JOIN users u ON u.id=a.user_id JOIN pc_teams t ON t.id=a.team_id
      ORDER BY t.name,name,u.id`)
    .all();
  const keeperRows = db
    .prepare(`SELECT a.user_id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name,
      a.team_id AS teamId,t.name AS teamName,a.role
      FROM pc_assignments a JOIN users u ON u.id=a.user_id JOIN pc_teams t ON t.id=a.team_id
      WHERE a.role='storekeeper' ORDER BY t.name,u.username`)
    .all();
  const memberRows = !rosterEnabled
    ? db
        .prepare(`SELECT a.user_id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name,
          a.team_id AS teamId,t.name AS teamName,a.role
          FROM pc_assignments a JOIN users u ON u.id=a.user_id JOIN pc_teams t ON t.id=a.team_id
          WHERE a.role='member' AND a.team_id<>'' ORDER BY t.name,u.username`)
        .all()
    : [];
  const assignments = [...effectiveLeadRows, ...keeperRows, ...memberRows];
  const leads = effectiveLeadRows;
  const chiefs = manualChiefs();
  const cncManagers = manualCncManagers();
  const cainiaoManagers = manualCainiaoManagers();
  const teams = sortTeamRows(db.prepare("SELECT id,name FROM pc_teams WHERE id<>''").all());
  const dutySources = navigation.manageDuties
    ? {
        adminTeamLeaders: db
          .prepare(`SELECT l.team_id AS teamId,u.id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name
            FROM org_team_leaders l JOIN users u ON u.id=l.user_id
            WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=u.id AND d.listed=0)
            ORDER BY name,u.id`)
          .all(),
        teamOverrideIds: db
          .prepare(`SELECT DISTINCT o.team_id AS teamId
            FROM pc_team_approver_overrides o
            JOIN pc_team_approvers a ON a.team_id=o.team_id
            WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=a.user_id AND d.listed=0)`)
          .all()
          .map((r) => r.teamId),
        adminBuyers: db
          .prepare(`SELECT u.id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name
            FROM org_buyers b JOIN users u ON u.id=b.user_id
            WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=u.id AND d.listed=0)
            ORDER BY name,u.id`)
          .all(),
        chiefOverrideEnabled: Boolean(
          db
            .prepare(`SELECT 1 FROM pc_chief_override o
              WHERE o.id=1 AND o.enabled=1 AND EXISTS (
                SELECT 1 FROM pc_chief_approvers a
                WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=a.user_id AND d.listed=0)
              )`)
            .get(),
        ),
        adminCncManagers: db
          .prepare(`SELECT u.id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name
            FROM org_cnc_managers c JOIN users u ON u.id=c.user_id
            WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=u.id AND d.listed=0)
            ORDER BY name,u.id`)
          .all(),
        cncOverrideEnabled: Boolean(
          db
            .prepare(`SELECT 1 FROM pc_cnc_override o
              WHERE o.id=1 AND o.enabled=1 AND EXISTS (
                SELECT 1 FROM pc_cnc_approvers a
                WHERE NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=a.user_id AND d.listed=0)
              )`)
            .get(),
        ),
      }
    : null;
  const isOrgLeader = Boolean(
    !user.personalOnly &&
      !user.agency &&
      db
        .prepare(`SELECT 1 FROM org_team_leaders l
          WHERE l.user_id=? AND NOT EXISTS (SELECT 1 FROM feishu_directory_members d WHERE d.user_id=l.user_id AND d.listed=0)
          LIMIT 1`)
        .get(user.id),
  );
  return {
    ...navigation,
    user,
    projectManager,
    isOrgLeader,
    teams,
    assignments: navigation.manageDuties ? assignments : assignments.filter((a) => a.userId === user.id),
    myRoles: userRoles,
    states,
    procurementChannels: [
      { id: 'agency', label: '走公司代理' },
      { id: 'public_account', label: '走公账' },
    ],
    procurementChannelLabels,
    logisticsStages,
    logisticsStageLabels,
    rosterEnabled,
    membership: user.membership,
    procurementChief,
    chief: chiefs[0] || null,
    chiefs,
    cncManager,
    cncPrincipal: cncManagers[0] || null,
    cncManagers,
    cainiaoManager,
    cainiaoPrincipal: cainiaoManagers[0] || null,
    cainiaoManagers,
    leads: leads.map(({ teamId, userId, name, username }) => ({ teamId, userId, name, username })),
    dutySources,
    canSeeInventory: Boolean(user.agency || !user.personalOnly || canManageWarehouse(user)),
    revocableRequests: resolveRevocableRequests ? resolveRevocableRequests(user) : [],
    trashRetentionDays: TRASH_RETENTION_DAYS,
    users: navigation.manageDuties ? roleMemberList() : [],
  };
}

export function createTeam(user, input) {
  managerOnly(user);
  if (rosterEnabled) fail(409, '分组来自飞书，请在通讯录或人员表中维护。');
  const id = input.id == null ? randomUUID() : text(input.id, '团队 ID', 64, true);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) fail(400, '团队 ID 请使用小写字母、数字、短横线或下划线。');
  const name = text(input.name, '团队名称', 100, true);
  if (db.prepare('SELECT 1 FROM pc_teams WHERE id=? OR name=?').get(id, name)) {
    fail(409, '团队 ID 或名称已存在。');
  }
  db.prepare('INSERT INTO pc_teams(id,name) VALUES(?,?)').run(id, name);
  return { team: { id, name } };
}

export function assign(user, input) {
  managerOnly(user);
  const teamId = text(input.teamId, '团队 ID', 64, true);
  const userId = integer(input.userId, '账号 ID', 1);
  if (!roles.includes(input.role)) fail(400, '未知采购角色。');
  teamExists(teamId);
  if (input.role === 'buyer') {
    setChief(user, input);
    return { ok: true };
  }
  requireRoleMember(userId);
  if (Object.hasOwn(input, 'previousRole')) {
    const current =
      db
        .prepare(
          "SELECT role FROM pc_assignments WHERE user_id=? AND team_id=? AND role IN ('lead','storekeeper') ORDER BY role LIMIT 1",
        )
        .get(userId, teamId)?.role ?? null;
    if (current !== input.previousRole && current !== input.role) {
      fail(409, '此人在该车组的职责已变更，请刷新后再操作。');
    }
  }
  const beforeRole =
    db.prepare('SELECT role FROM pc_assignments WHERE user_id=? AND team_id=?').get(userId, teamId)?.role ||
    null;
  db.prepare(`INSERT INTO pc_assignments(user_id,team_id,role) VALUES(?,?,?)
    ON CONFLICT(user_id,team_id) DO UPDATE SET role=excluded.role`).run(userId, teamId, input.role);
  if (beforeRole !== input.role) {
    const teamName = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId)?.name || teamId;
    const roleLabel =
      { lead: '组长', storekeeper: '入库仓管员', member: '组员', buyer: '采购员' }[input.role] || input.role;
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_team_role_assigned',
      title: `你被指派为「${teamName}」${roleLabel}`,
      body: `${getUserDisplayName(user)} 将你在「${teamName}」的职务设为「${roleLabel}」`,
      linkUrl: input.role === 'storekeeper' ? '/warehouse/' : '/procurement/',
      actor: user,
      meta: { teamId, teamName, role: input.role },
    });
  }
  return { ok: true };
}

export function removeAssignment(user, input) {
  managerOnly(user);
  const userId = integer(input.userId, '账号 ID', 1);
  const teamId = text(input.teamId, '团队 ID', 64, true);
  if (!['lead', 'storekeeper'].includes(input.role)) fail(400, '请选择要删除的组长或库管职责。');
  // 按原职责删除，避免旧页面误删管理员后来为此人设置的新职责。
  const result = db
    .prepare('DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role=?')
    .run(userId, teamId, input.role);
  if (result.changes > 0) {
    const teamName = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId)?.name || teamId;
    const roleLabel = input.role === 'lead' ? '组长' : '入库仓管员';
    createNotification({
      recipients: [userId],
      category: 'duty',
      eventType: 'duty_team_role_removed',
      title: `你的「${teamName}」${roleLabel}职务已移除`,
      body: `${getUserDisplayName(user)} 移除了你在「${teamName}」的${roleLabel}职务`,
      linkUrl: '/procurement/',
      actor: user,
      meta: { teamId, teamName, role: input.role },
    });
  }
  return { removed: result.changes > 0 };
}

// 旧任命撤销与新任命写入共用采购写事务，交接失败时保留原负责人。
export function changeTeamLeader(user, input) {
  const oldDuty = { teamId: input.previousTeamId, userId: input.previousUserId, role: 'lead' };
  if (!removeAssignment(user, oldDuty).removed) fail(409, '这条任命已经变更，请刷新名单。');
  const teamId = text(input.teamId, '团队 ID', 64, true);
  const userId = integer(input.userId, '账号 ID', 1);
  if (leadsTeam(userId, teamId)) {
    fail(409, '这位成员已经是该车组的负责人。');
  }
  return assign(user, { teamId, userId, role: 'lead', previousRole: input.previousRole ?? null });
}
