/**
 * @file       access.mjs
 * @brief      在线考试权限判定、准入时间窗口校验、分组映射与基础格式化工具。
 */

import { db, getAccountAccess, listAccountAccess } from '../store.mjs';
import { authenticate, fail, requireOrigin } from '../auth.mjs';
import { authProvider } from '../config.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { safeJsonParse } from '../core/json.mjs';
import {
  getOrgUserTeamIds,
  leadsOrgTeam,
  sortTeamRows,
  userLedOrgTeamIds,
} from '../org-duties.mjs';
import { TRACK_PRESETS } from './schema.mjs';

export function parseJson(raw, fallback, context = 'exams') {
  return safeJsonParse(raw, fallback, context);
}

export function roundScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

export function addMinutesIso(baseIso, minutes) {
  const baseMs = Date.parse(baseIso) || Date.now();
  return new Date(baseMs + Math.max(1, Number(minutes) || 1) * 60_000).toISOString();
}

export function isGitpolarAndroidRequest(req) {
  const ua = String(req?.headers?.['user-agent'] || '');
  return /GitpolarAndroid\//i.test(ua);
}

export function capDeadlineIso(stageDeadlineIso, hardDeadlineIso) {
  if (!stageDeadlineIso) return hardDeadlineIso || null;
  if (!hardDeadlineIso) return stageDeadlineIso;
  const stageMs = Date.parse(stageDeadlineIso);
  const hardMs = Date.parse(hardDeadlineIso);
  if (!Number.isFinite(stageMs)) return hardDeadlineIso;
  if (!Number.isFinite(hardMs)) return stageDeadlineIso;
  return hardMs < stageMs ? new Date(hardMs).toISOString() : stageDeadlineIso;
}

export function computeExamEntryState(examRow, nowMs = Date.now()) {
  const startIso = examRow?.entry_start_at || null;
  const endIso = examRow?.entry_end_at || null;
  if (!startIso || !endIso) return 'unlimited';
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'unlimited';
  if (nowMs < startMs) return 'upcoming';
  if (nowMs >= endMs) return 'closed';
  return 'open';
}

export function normalizeExamEntryWindow(input = {}, existing = null) {
  if (
    input.unlimitedEntryTime === true
    || (input.entryStartAt === null && input.entryEndAt === null)
    || (input.entryStartAt === '' && input.entryEndAt === '')
  ) {
    return { entryStartAt: null, entryEndAt: null };
  }
  const hasStartKey = input.entryStartAt !== undefined;
  const hasEndKey = input.entryEndAt !== undefined;
  if (hasStartKey || hasEndKey || input.unlimitedEntryTime === false) {
    const rawStart = hasStartKey ? input.entryStartAt : existing?.entry_start_at;
    const rawEnd = hasEndKey ? input.entryEndAt : existing?.entry_end_at;
    if (!rawStart || !rawEnd) {
      fail(400, '请同时选择准入开始时间与准入结束时间，或勾选「不限准入时间」。');
    }
    const startMs = Date.parse(String(rawStart).trim());
    const endMs = Date.parse(String(rawEnd).trim());
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      fail(400, '准入时间格式无效，请重新选择具体日期与时间。');
    }
    if (endMs <= startMs) {
      fail(400, '准入结束时间必须晚于准入开始时间。');
    }
    if (endMs - startMs < 60_000) {
      fail(400, '准入时间段至少需要 1 分钟。');
    }
    if (endMs - startMs > 366 * 24 * 60 * 60_000) {
      fail(400, '准入时间段跨度不能超过 366 天。');
    }
    return {
      entryStartAt: new Date(startMs).toISOString(),
      entryEndAt: new Date(endMs).toISOString(),
    };
  }
  const existingStart = existing?.entry_start_at || null;
  const existingEnd = existing?.entry_end_at || null;
  return (existingStart && existingEnd)
    ? { entryStartAt: existingStart, entryEndAt: existingEnd }
    : { entryStartAt: null, entryEndAt: null };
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

export function canManageAllExams(user) {
  return Boolean(user && !user.personalOnly && isFullSiteAdmin(user));
}

export function canCreateExam(user) {
  if (!user || user.personalOnly) return false;
  if (canManageAllExams(user)) return true;
  return userLedOrgTeamIds(user.id).length > 0;
}

export function canManageExam(user, exam) {
  if (!user || user.personalOnly || !exam) return false;
  if (canManageAllExams(user)) return true;
  // Authorize strictly by current leadership duty so former leaders lose management rights.
  // Unbound exams (no team_id and track 'all') are strictly full-site-admin only.
  const boundTeamId = exam.team_id || defaultTeamForTrack(exam.track);
  if (!boundTeamId) return false;
  return leadsOrgTeam(user.id, boundTeamId);
}

export function hasNonCancelledGradingAssignment(userId, examId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM exam_grading_assignments
    WHERE assignee_id = ? AND exam_id = ? AND status <> 'cancelled'
    LIMIT 1
  `).get(userId, examId));
}

export function canTakeExam(user, exam) {
  if (!user || !exam) return false;
  if (canManageExam(user, exam)) return true;
  if (exam.status !== 'published') return false;
  if (hasNonCancelledGradingAssignment(user.id, exam.id)) return false;
  if (exam.scope === 'all') return true;
  if (!exam.team_id) return false;
  const userTeams = getOrgUserTeamIds(user.id);
  return userTeams.includes(exam.team_id);
}

export function isReachableGraderAccount(acc) {
  if (!acc?.user?.id || acc.user.personalOnly) return false;
  if (authProvider !== 'feishu') return true;
  if (acc.directoryRemoved && !acc.user.superAdmin && !acc.feishuBound) return false;
  return Boolean(acc.feishuTeam || acc.directoryEligible || acc.directoryPending || acc.user.superAdmin);
}

export function getExamApprovalRecipientIds(examRow) {
  const ids = new Set();
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  if (boundTeamId) {
    const leadRows = db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(boundTeamId);
    for (const r of leadRows) {
      const acc = getAccountAccess(r.user_id);
      if (isReachableGraderAccount(acc)) ids.add(acc.user.id);
    }
  }
  if (examRow.created_by) {
    const creatorAcc = getAccountAccess(examRow.created_by);
    if (isReachableGraderAccount(creatorAcc) && canManageExam(creatorAcc.user, examRow)) {
      ids.add(creatorAcc.user.id);
    }
  }
  if (!ids.size) {
    for (const acc of listAccountAccess()) {
      if (isReachableGraderAccount(acc) && canManageAllExams(acc.user)) {
        ids.add(acc.user.id);
      }
    }
  }
  return [...ids];
}

export function assertExamActor(user) {
  const rawId = user && typeof user === 'object' ? user.id : undefined;
  const uid = (rawId !== null && rawId !== '' && typeof rawId !== 'boolean' && !Array.isArray(rawId))
    ? Number(rawId)
    : NaN;
  if (!user || typeof user !== 'object' || !Number.isSafeInteger(uid) || uid <= 0) {
    fail(401, '请先登录 gitpolar 后再进入在线考试系统。');
  }
  if (user.agency) {
    fail(403, '公司采购代理账号仅可访问采购业务接口。');
  }
  return user;
}

export function requireExamUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user) fail(401, '请先登录 gitpolar 后再进入在线考试系统。');
  assertExamActor(auth.user);
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

export async function readFlexibleJson(req, max = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) fail(413, '请求内容过大。');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    fail(400, '请求内容不是有效的 JSON。');
  }
}
