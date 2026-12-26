/**
 * @file       access.mjs
 * @brief      作业系统权限判定、目标成员管理、截止时间校验与文件元数据分类（Layer 1，仅依赖 ./schema.mjs）。
 */

import { db, getAccountAccess, listAccountAccess, now } from '../store.mjs';
import { authenticate, fail, requireOrigin } from '../auth.mjs';
import { authProvider } from '../config.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { extractFileExt } from '../core/upload.mjs';
import {
  getOrgUserGroupNames,
  getOrgUserTeamIds,
  leadsOrgTeam,
  sortTeamRows,
  userLedOrgTeamIds,
} from '../org-duties.mjs';
import {
  ARCHIVE_EXTENSIONS,
  C_EMBEDDED_EXTENSIONS,
  DOC_DESIGN_EXTENSIONS,
  HARDWARE_EDA_EXTENSIONS,
  IMAGE_EXTENSIONS,
  INLINE_IMAGE_MIMES,
  INLINE_VIDEO_MIMES,
  PYTHON_SCRIPT_EXTENSIONS,
  SW_CAD_EXTENSIONS,
  TEXT_PREVIEW_EXTS,
  TRACK_PRESETS,
  VIDEO_EXTENSIONS,
} from './schema.mjs';

export function parseJson(raw, fallback, context = 'homework') {
  return safeJsonParse(raw, fallback, context);
}

export function roundScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

export function displayNameOf(userId) {
  const acc = getAccountAccess(userId)?.user;
  if (!acc) return `用户#${userId}`;
  return (acc.name || acc.username || `用户#${userId}`).trim();
}

export function userSummaryMap(userIds) {
  const ids = [...new Set(userIds.filter((id) => Number.isFinite(Number(id))))];
  const out = new Map();
  for (const id of ids) {
    const acc = getAccountAccess(id)?.user;
    if (acc) {
      out.set(id, {
        id: acc.id,
        username: acc.username,
        name: (acc.name || acc.username).trim(),
        groupNames: getOrgUserGroupNames(acc.id),
      });
    }
  }
  return out;
}

export function listCanonicalTeams() {
  const rows = db.prepare("SELECT id, name FROM pc_teams WHERE id <> '' AND name <> ''").all();
  return sortTeamRows(rows);
}

export function trackLabelFor(track, teamId) {
  if (teamId) {
    const row = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId);
    if (row?.name) return row.name;
  }
  const preset = TRACK_PRESETS.find((t) => t.id === track);
  return preset ? preset.label : '全部';
}

export function defaultTeamForTrack(track) {
  const map = {
    mechanical: '机械组',
    embedded: '电控组',
    algorithm: '算法组',
    hardware: '硬件组',
    media: '宣运组',
  };
  const name = map[track];
  if (!name) return '';
  const row = db.prepare('SELECT id FROM pc_teams WHERE name=?').get(name);
  return row?.id || '';
}

export function trackForTeamId(teamId) {
  if (!teamId) return 'all';
  const row = db.prepare('SELECT name FROM pc_teams WHERE id=?').get(teamId);
  const name = row?.name || '';
  const map = {
    '机械组': 'mechanical',
    '电控组': 'embedded',
    '算法组': 'algorithm',
    '硬件组': 'hardware',
    '宣运组': 'media',
  };
  return map[name] || 'all';
}

export function canManageAllHomeworks(user) {
  return Boolean(user && !user.personalOnly && isFullSiteAdmin(user));
}

export function canCreateHomework(user) {
  if (!user || user.personalOnly) return false;
  if (canManageAllHomeworks(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

export function canManageHomework(user, hw) {
  if (!user || user.personalOnly || !hw) return false;
  if (canManageAllHomeworks(user)) return true;
  const boundTeamId = hw.team_id || defaultTeamForTrack(hw.track);
  if (!boundTeamId) return false;
  return leadsOrgTeam(user.id, boundTeamId);
}

export function isReachableAccount(acc) {
  if (!acc?.user?.id || acc.user.personalOnly) return false;
  if (authProvider !== 'feishu') return true;
  if (acc.directoryRemoved && !acc.user.superAdmin && !acc.feishuBound) return false;
  return Boolean(acc.feishuTeam || acc.directoryEligible || acc.directoryPending || acc.user.superAdmin);
}

export function getHomeworkTargetUserIds(homeworkId) {
  if (!homeworkId) return [];
  return db
    .prepare('SELECT user_id FROM homework_targets WHERE homework_id=? ORDER BY user_id ASC')
    .all(homeworkId)
    .map((r) => Number(r.user_id))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

export function getHomeworkTargetMembers(homeworkId) {
  const ids = getHomeworkTargetUserIds(homeworkId);
  if (!ids.length) return [];
  const uMap = userSummaryMap(ids);
  return ids
    .map((id) => uMap.get(id) || { id, username: `user${id}`, name: displayNameOf(id), groupNames: [] })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
}

export function replaceHomeworkTargetsInsideTx(homeworkId, targetUserIds = [], at = now()) {
  db.prepare('DELETE FROM homework_targets WHERE homework_id=?').run(homeworkId);
  const uniqueIds = [
    ...new Set((targetUserIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];
  if (!uniqueIds.length) return;
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO homework_targets(homework_id, user_id, created_at) VALUES(?, ?, ?)',
  );
  for (const uid of uniqueIds) {
    stmt.run(homeworkId, uid, at);
  }
}

export function listAssignableMembersForManager(user) {
  if (!canCreateHomework(user)) return [];
  const fullAccess = canManageAllHomeworks(user);
  const ledSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    const ledTeamIds = userLedOrgTeamIds(u.id);
    if (!fullAccess) {
      const inLedTeam = teamIds.some((tid) => ledSet.has(tid));
      if (!inLedTeam) continue;
    }
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      teamIds,
      ledTeamIds,
      groupNames: getOrgUserGroupNames(u.id),
      isSuperAdmin: Boolean(isFullSiteAdmin(u)),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  return out;
}

export function canViewOrSubmitHomework(user, hw) {
  if (!user || !hw) return false;
  if (canManageHomework(user, hw)) return true;
  if (hw.status === 'draft') return false;
  const targetIds = getHomeworkTargetUserIds(hw.id);
  if (targetIds.length > 0) {
    return targetIds.includes(user.id);
  }
  if (hw.scope === 'all') return true;
  const boundTeamId = hw.team_id || defaultTeamForTrack(hw.track);
  if (!boundTeamId) return false;
  return getOrgUserTeamIds(user.id).includes(boundTeamId);
}

export function assertHomeworkActor(user) {
  const id =
    user &&
    typeof user === 'object' &&
    user.id !== null &&
    user.id !== '' &&
    typeof user.id !== 'boolean'
      ? Number(user.id)
      : NaN;
  if (!user || typeof user !== 'object' || !Number.isSafeInteger(id) || id <= 0) {
    fail(401, '请先登录 gitpolar 后再进入作业中心。');
  }
  if (user.agency) {
    fail(403, '代办账号无权访问作业中心。');
  }
  return user;
}

export function requireHomeworkUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  assertHomeworkActor(auth?.user);
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

export function normalizeDueAt(rawDueAt, rawDueDate, rawDueTime) {
  if (rawDueAt !== undefined) {
    const s = String(rawDueAt || '').trim();
    if (!s) return null;
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) fail(400, '截止时间格式无效。');
    return new Date(ms).toISOString();
  }
  if (rawDueDate !== undefined) {
    const d = String(rawDueDate || '').trim();
    if (!d) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) fail(400, '截止日期格式应为 YYYY-MM-DD。');
    const t = String(rawDueTime || '23:59').trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)) fail(400, '截止时间格式应为 HH:MM。');
    const iso = `${d}T${t}:00+08:00`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) fail(400, '截止日期时间无效。');
    return new Date(ms).toISOString();
  }
  return undefined;
}

export function classifyFileMeta(filename, baseUrl) {
  const ext = extractFileExt(filename);
  let category = 'other';
  if (IMAGE_EXTENSIONS.includes(ext)) category = 'image';
  else if (VIDEO_EXTENSIONS.includes(ext)) category = 'video';
  else if (SW_CAD_EXTENSIONS.includes(ext)) category = 'cad';
  else if (C_EMBEDDED_EXTENSIONS.includes(ext)) category = 'c';
  else if (PYTHON_SCRIPT_EXTENSIONS.includes(ext)) category = 'python';
  else if (HARDWARE_EDA_EXTENSIONS.includes(ext)) category = 'hardware';
  else if (ARCHIVE_EXTENSIONS.includes(ext)) category = 'archive';
  else if (DOC_DESIGN_EXTENSIONS.includes(ext)) category = 'doc';

  let previewKind = 'none';
  let previewUrl = null;
  if (INLINE_IMAGE_MIMES.has(ext)) {
    previewKind = 'image';
    previewUrl = `${baseUrl}?inline=1`;
  } else if (INLINE_VIDEO_MIMES.has(ext)) {
    previewKind = 'video';
    previewUrl = `${baseUrl}?inline=1`;
  } else if (TEXT_PREVIEW_EXTS.has(ext)) {
    previewKind = 'text';
    previewUrl = `${baseUrl}?preview=text`;
  }
  return { category, previewKind, previewUrl };
}

export function getExpectedMembersForHomework(hwRow) {
  const targetIds = getHomeworkTargetUserIds(hwRow.id);
  if (targetIds.length > 0) {
    const targetSet = new Set(targetIds);
    const accounts = listAccountAccess().filter(isReachableAccount);
    const members = [];
    for (const acc of accounts) {
      const u = acc.user;
      if (!targetSet.has(u.id)) continue;
      members.push({
        id: u.id,
        username: u.username,
        name: (u.name || u.username).trim(),
        groupNames: getOrgUserGroupNames(u.id),
      });
    }
    members.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
    return members;
  }

  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  const accounts = listAccountAccess().filter(isReachableAccount);
  const leaderSet = new Set(
    boundTeamId
      ? db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId).map((r) => r.user_id)
      : [],
  );
  const members = [];
  for (const acc of accounts) {
    const u = acc.user;
    if (boundTeamId) {
      const tids = getOrgUserTeamIds(u.id);
      if (!tids.includes(boundTeamId)) continue;
      if (leaderSet.has(u.id)) continue;
    } else if (isFullSiteAdmin(u)) {
      continue;
    }
    members.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      groupNames: getOrgUserGroupNames(u.id),
    });
  }
  members.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  return members;
}

export function getHomeworkApprovalRecipientIds(hwRow) {
  const ids = new Set();
  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  if (boundTeamId) {
    const leadRows = db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId);
    for (const r of leadRows) {
      const acc = getAccountAccess(r.user_id);
      if (isReachableAccount(acc)) ids.add(acc.user.id);
    }
  }
  if (hwRow.created_by) {
    const creatorAcc = getAccountAccess(hwRow.created_by);
    if (isReachableAccount(creatorAcc) && canManageHomework(creatorAcc.user, hwRow)) {
      ids.add(creatorAcc.user.id);
    }
  }
  if (!ids.size) {
    for (const acc of listAccountAccess()) {
      if (isReachableAccount(acc) && canManageAllHomeworks(acc.user)) {
        ids.add(acc.user.id);
      }
    }
  }
  return [...ids];
}

export function listEligibleGradersForHomework(user, hwRow) {
  const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
  const fullAccess = canManageAllHomeworks(user);
  const ledTeamSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    if (!fullAccess) {
      const allowedForTeam = boundTeamId
        ? teamIds.includes(boundTeamId) || (u.id === user.id && leadsOrgTeam(user.id, boundTeamId))
        : teamIds.some((tid) => ledTeamSet.has(tid)) || u.id === user.id;
      if (!allowedForTeam) continue;
    }
    const inHomeworkTeam = Boolean(boundTeamId && teamIds.includes(boundTeamId));
    const groupNames = getOrgUserGroupNames(u.id);
    const isLeader = boundTeamId ? leadsOrgTeam(u.id, boundTeamId) : userLedOrgTeamIds(u.id).length > 0;
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      role: u.role,
      teamIds,
      groupNames,
      inHomeworkTeam,
      isLeader,
    });
  }
  out.sort(
    (a, b) =>
      Number(b.inHomeworkTeam) - Number(a.inHomeworkTeam) ||
      Number(b.isLeader) - Number(a.isLeader) ||
      a.name.localeCompare(b.name, 'zh-CN') ||
      a.id - b.id,
  );
  return out;
}
