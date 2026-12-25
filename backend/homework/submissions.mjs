/**
 * @file       submissions.mjs
 * @brief      作业交付项配置与素材水合、提交/撤回状态机、计分统计汇总及发布通知入队（Layer 2，仅依赖 ./schema 与 ./access）。
 */

import { randomUUID } from 'node:crypto';
import { db, getAccountAccess, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { afterCommitOnce, runTx } from '../core/tx.mjs';
import { normalizeExtensionList } from '../core/upload.mjs';
import {
  getOrgUserGroupNames,
  getOrgUserTeamIds,
  leadsOrgTeam,
  userLedOrgTeamIds,
} from '../org-duties.mjs';
import { createNotification } from '../notifications.mjs';
import {
  enqueueHomeworkFeishuNotificationsTx,
  getHomeworkFeishuStatus,
  kickHomeworkNotifications,
} from '../homework-notify.mjs';
import {
  FILE_PRESETS,
  MAX_HOMEWORK_FILE_BYTES,
  MAX_SUBMISSION_FILE_COUNT,
  MAX_SUBMISSION_TOTAL_FILE_BYTES,
  QUESTION_TYPES,
  REVIEW_STATUS_LABELS,
  TRACK_PRESETS,
} from './schema.mjs';
import {
  canManageAllHomeworks,
  canManageHomework,
  canViewOrSubmitHomework,
  classifyFileMeta,
  defaultTeamForTrack,
  displayNameOf,
  getExpectedMembersForHomework,
  getHomeworkTargetMembers,
  getHomeworkTargetUserIds,
  isReachableAccount,
  normalizeDueAt,
  parseJson,
  replaceHomeworkTargetsInsideTx,
  roundScore,
  trackForTeamId,
  trackLabelFor,
} from './access.mjs';

export function normalizeQuestionConfig(type, rawConfig = {}, _fallbackTrack = 'all') {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (type !== 'file_upload') {
    fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
  }
  const preset = FILE_PRESETS[cfg.preset] ? cfg.preset : 'all';
  const allowedExtensions = normalizeExtensionList(cfg.allowedExtensions, FILE_PRESETS, preset);
  return {
    preset,
    allowedExtensions,
    maxFiles: Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10)),
    requireNote: Boolean(cfg.requireNote),
    gradingRubric: String(cfg.gradingRubric || '').trim(),
  };
}

export function hydrateAsset(a) {
  const url = `/api/homework/${encodeURIComponent(a.homework_id)}/assets/${encodeURIComponent(a.id)}`;
  return {
    id: a.id,
    homeworkId: a.homework_id,
    questionId: a.question_id || null,
    name: a.original_name,
    sizeBytes: a.size_bytes,
    ext: a.ext,
    url,
    ...classifyFileMeta(a.original_name, url),
    createdAt: a.created_at,
  };
}

export function resolveQuestionAllowedExtensions(config = {}) {
  const preset = FILE_PRESETS[config?.preset] ? config.preset : 'all';
  const allowedExtensions = Array.isArray(config?.allowedExtensions)
    ? config.allowedExtensions
    : preset === 'any'
      ? []
      : FILE_PRESETS[preset]?.extensions || FILE_PRESETS.all.extensions;
  return { preset, allowedExtensions };
}

export function hydrateQuestion(row, { managerMode = false, graderMode = false, assets = [] } = {}) {
  const config = parseJson(row.config_json, {}, `homework_questions.config_json(${row.id})`);
  const { preset, allowedExtensions } = resolveQuestionAllowedExtensions(config);
  const normalizedCfg = {
    preset,
    allowedExtensions,
    maxFiles: config.maxFiles || 10,
    requireNote: Boolean(config.requireNote),
    ...(managerMode || graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
  };
  return {
    id: row.id,
    homeworkId: row.homework_id,
    sortOrder: row.sort_order,
    type: 'file_upload',
    title: row.title,
    prompt: row.prompt,
    points: roundScore(row.points),
    required: Boolean(row.required),
    assets: assets.map(hydrateAsset),
    config: normalizedCfg,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isAutoGradedQuestion() {
  return false;
}

export function validateManualScore(raw, questionRow) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  const maxPts = roundScore(questionRow.points);
  if (!Number.isFinite(n) || n < 0 || n > maxPts) {
    fail(400, `交付项「${questionRow.title}」的得分必须在 0 到 ${maxPts} 之间。`);
  }
  return roundScore(n);
}

export function logHomeworkEvent(submissionId, homeworkId, userId, eventType, detail = '') {
  db.prepare(`
    INSERT INTO homework_events(submission_id, homework_id, user_id, event_type, detail, created_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `).run(submissionId, homeworkId, userId, eventType, String(detail || '').slice(0, 500), now());
}

export function assertSubmissionWritableInsideTx(submissionId, hwRow) {
  const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(submissionId);
  if (!cur) fail(404, '找不到该作业提交记录。');
  if (!hwRow) fail(404, '找不到所属作业。');
  if (hwRow.status === 'closed') {
    fail(409, '该作业已关闭，无法继续修改或提交。');
  }
  if (hwRow.status === 'draft') {
    fail(409, '该作业尚未发布。');
  }
  if (cur.status === 'submitted') {
    if (cur.review_status === 'rejected' && hwRow.allow_resubmit) {
      return cur;
    }
    fail(
      409,
      cur.review_status === 'approved'
        ? '作业已审批通过，无法再修改。'
        : '作业已提交，如需修改请先点击「撤回修改」。',
    );
  }
  return cur;
}

export function upsertAnswerInsideTx(submissionId, questionRow, payload, at) {
  const safePayload =
    payload && typeof payload === 'object'
      ? { text: String(payload.text ?? '').slice(0, 20000) }
      : {};
  const nextJson = JSON.stringify(safePayload);
  const existing = db
    .prepare('SELECT 1 FROM homework_answers WHERE submission_id=? AND question_id=?')
    .get(submissionId, questionRow.id);

  if (existing) {
    db.prepare(`
      UPDATE homework_answers
      SET answer_json=?, code_result_json=NULL, auto_score=0, updated_at=?
      WHERE submission_id=? AND question_id=?
    `).run(nextJson, at, submissionId, questionRow.id);
  } else {
    db.prepare(`
      INSERT INTO homework_answers(submission_id, question_id, answer_json, code_result_json, auto_score, updated_at)
      VALUES(?, ?, ?, NULL, 0, ?)
    `).run(submissionId, questionRow.id, nextJson, at);
  }
}

export function recalculateSubmissionScoresInsideTx(submissionId, homeworkId) {
  const questions = db.prepare('SELECT id FROM homework_questions WHERE homework_id=?').all(homeworkId);
  const answers = db
    .prepare('SELECT question_id, manual_score FROM homework_answers WHERE submission_id=?')
    .all(submissionId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));

  let manualTotal = 0;
  for (const q of questions) {
    const aRow = ansMap.get(q.id);
    if (aRow && aRow.manual_score !== null && aRow.manual_score !== undefined) {
      manualTotal += Number(aRow.manual_score) || 0;
    }
  }

  manualTotal = roundScore(manualTotal);
  const sub = db.prepare('SELECT grading_status FROM homework_submissions WHERE id=?').get(submissionId);
  const nextGradingStatus = sub?.grading_status === 'graded' ? 'graded' : 'pending';

  db.prepare(`
    UPDATE homework_submissions
    SET auto_score=0, manual_score=?, total_score=?, grading_status=?, updated_at=?
    WHERE id=?
  `).run(manualTotal, manualTotal, nextGradingStatus, now(), submissionId);

  return {
    autoScore: 0,
    manualScore: manualTotal,
    totalScore: manualTotal,
    gradingStatus: nextGradingStatus,
  };
}

export function computeHomeworkStats(hwRow, totalPoints) {
  const subs = db.prepare('SELECT * FROM homework_submissions WHERE homework_id=?').all(hwRow.id);
  const expectedMembers = getExpectedMembersForHomework(hwRow);
  const expectedSet = new Set(expectedMembers.map((m) => m.id));
  const submittedSubs = subs.filter((s) => s.status === 'submitted');
  for (const s of submittedSubs) expectedSet.add(s.user_id);

  let onTime = 0;
  let late = 0;
  let pendingApproval = 0;
  let approved = 0;
  let rejected = 0;
  let graded = 0;
  let ungradedApproved = 0;
  const approvedScores = [];
  const gradedScores = [];

  for (const s of submittedSubs) {
    if (s.is_late) late++;
    else onTime++;
    const rev = s.review_status || 'pending_approval';
    if (rev === 'pending_approval' || rev === 'none') pendingApproval++;
    else if (rev === 'approved') {
      approved++;
      approvedScores.push(roundScore(s.total_score));
      if (s.grading_status === 'graded') {
        graded++;
        gradedScores.push(roundScore(s.total_score));
      } else {
        ungradedApproved++;
      }
    } else if (rev === 'rejected') {
      rejected++;
    }
  }

  const draftCount = subs.filter((s) => s.status === 'draft').length;
  const expectedCount = expectedSet.size;
  const submittedCount = submittedSubs.length;
  const missingCount = Math.max(0, expectedCount - submittedCount);
  const submitRate = expectedCount > 0 ? Math.round((submittedCount / expectedCount) * 1000) / 10 : 0;
  const scoreSource = gradedScores.length ? gradedScores : approvedScores;
  const avgScore = scoreSource.length
    ? roundScore(scoreSource.reduce((a, b) => a + b, 0) / scoreSource.length)
    : null;
  const maxScore = scoreSource.length ? Math.max(...scoreSource) : null;
  const minScore = scoreSource.length ? Math.min(...scoreSource) : null;
  const passThreshold = totalPoints > 0 ? totalPoints * 0.6 : 0;
  const passCount = scoreSource.filter((sc) => sc >= passThreshold).length;
  const passRate = scoreSource.length ? Math.round((passCount / scoreSource.length) * 1000) / 10 : null;

  return {
    expectedCount,
    submittedCount,
    draftCount,
    missingCount,
    submitRate,
    onTime,
    late,
    pendingApproval,
    approved,
    rejected,
    graded,
    ungradedApproved,
    avgScore,
    maxScore,
    minScore,
    passRate,
  };
}

export function hydrateHomeworkSummary(hwRow, user, mySubmission = null) {
  const qStats = db
    .prepare(`
      SELECT COUNT(*) AS cnt,
             COALESCE(SUM(points), 0) AS total_points
      FROM homework_questions WHERE homework_id=?
    `)
    .get(hwRow.id);
  const totalPoints = roundScore(qStats?.total_points || 0);
  const manage = canManageHomework(user, hwRow);
  const assetCount = Number(
    db
      .prepare('SELECT COUNT(*) AS cnt FROM homework_assets WHERE homework_id=? AND question_id IS NULL')
      .get(hwRow.id)?.cnt || 0,
  );
  const dueMs = hwRow.due_at ? Date.parse(hwRow.due_at) : null;
  const isPastDue = Boolean(dueMs && Date.now() > dueMs);

  let mySubPayload = null;
  if (mySubmission) {
    const canSeeScore = Boolean(
      manage || (hwRow.show_score_after_grade && mySubmission.grading_status === 'graded'),
    );
    mySubPayload = {
      id: mySubmission.id,
      revision: mySubmission.revision,
      status: mySubmission.status,
      isLate: Boolean(mySubmission.is_late),
      submittedAt: mySubmission.submitted_at,
      reviewStatus: mySubmission.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[mySubmission.review_status] || mySubmission.review_status,
      reviewNote: mySubmission.review_note || '',
      gradingStatus: mySubmission.grading_status,
      graderComment: canSeeScore ? mySubmission.grader_comment || '' : '',
      totalScore: canSeeScore ? roundScore(mySubmission.total_score) : null,
      manualScore: canSeeScore ? roundScore(mySubmission.manual_score) : null,
      updatedAt: mySubmission.updated_at,
    };
  }

  const targetUserIds = getHomeworkTargetUserIds(hwRow.id);
  const targetMode = targetUserIds.length > 0 ? 'selected' : hwRow.scope === 'team_only' ? 'group' : 'all';

  return {
    id: hwRow.id,
    title: hwRow.title,
    description: hwRow.description,
    teamId: hwRow.team_id || '',
    track: hwRow.track,
    trackLabel: trackLabelFor(hwRow.track, hwRow.team_id),
    scope: hwRow.scope,
    targetMode,
    targetCount: targetUserIds.length,
    status: hwRow.status,
    dueAt: hwRow.due_at || null,
    isPastDue,
    allowLate: Boolean(hwRow.allow_late),
    allowResubmit: Boolean(hwRow.allow_resubmit),
    showScoreAfterGrade: Boolean(hwRow.show_score_after_grade),
    questionCount: Number(qStats?.cnt || 0),
    fileQuestionCount: Number(qStats?.cnt || 0),
    assetCount,
    totalPoints,
    creatorId: hwRow.created_by,
    creatorName: displayNameOf(hwRow.created_by),
    publishedAt: hwRow.published_at || null,
    createdAt: hwRow.created_at,
    updatedAt: hwRow.updated_at,
    canManage: manage,
    canSubmit: canViewOrSubmitHomework(user, hwRow) && hwRow.status === 'published',
    mySubmission: mySubPayload,
    ...(manage
      ? {
          targetUserIds,
          targetMembers: targetUserIds.length ? getHomeworkTargetMembers(hwRow.id) : [],
          stats: computeHomeworkStats(hwRow, totalPoints),
          feishuNotify: getHomeworkFeishuStatus(hwRow.id),
        }
      : {}),
  };
}

export function hydrateHomeworkQuestions(homeworkId, opts = {}) {
  const qRows = db
    .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
    .all(homeworkId);
  const allAssets = db
    .prepare('SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NOT NULL ORDER BY created_at ASC')
    .all(homeworkId);
  const byQ = new Map();
  for (const a of allAssets) {
    if (!byQ.has(a.question_id)) byQ.set(a.question_id, []);
    byQ.get(a.question_id).push(a);
  }
  return qRows.map((q) => hydrateQuestion(q, { ...opts, assets: byQ.get(q.id) || [] }));
}

export function hydrateSubmissionPayload(subRow, hwRow, user, { managerMode = false } = {}) {
  const isGraded = subRow.grading_status === 'graded';
  const revealScore = Boolean(managerMode || (hwRow.show_score_after_grade && isGraded));
  const questions = hydrateHomeworkQuestions(hwRow.id, { managerMode });
  const hwAssets = db
    .prepare('SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NULL ORDER BY created_at ASC')
    .all(hwRow.id)
    .map(hydrateAsset);
  const ansRows = db.prepare('SELECT * FROM homework_answers WHERE submission_id=?').all(subRow.id);
  const fileRows = db
    .prepare('SELECT * FROM homework_submission_files WHERE submission_id=? ORDER BY created_at ASC')
    .all(subRow.id);
  const events = managerMode
    ? db
        .prepare('SELECT * FROM homework_events WHERE submission_id=? ORDER BY id ASC')
        .all(subRow.id)
        .map((e) => ({
          id: e.id,
          eventType: e.event_type,
          detail: e.detail,
          actorId: e.user_id,
          actorName: displayNameOf(e.user_id),
          createdAt: e.created_at,
        }))
    : [];

  const answers = {};
  for (const a of ansRows) {
    answers[a.question_id] = {
      answer: parseJson(a.answer_json, {}, `homework_answers.answer_json(${subRow.id}:${a.question_id})`),
      manualScore:
        revealScore && a.manual_score !== null && a.manual_score !== undefined
          ? roundScore(a.manual_score)
          : null,
      graderNote: revealScore ? a.grader_note || '' : '',
      gradedBy: a.graded_by || null,
      gradedByName: a.graded_by ? displayNameOf(a.graded_by) : '',
      gradedAt: a.graded_at || null,
      updatedAt: a.updated_at,
    };
  }

  const filesByQuestion = {};
  let totalFileBytes = 0;
  for (const f of fileRows) {
    totalFileBytes += Number(f.size_bytes || 0);
    if (!filesByQuestion[f.question_id]) filesByQuestion[f.question_id] = [];
    const fileUrl = `/api/homework/files/${encodeURIComponent(f.id)}`;
    filesByQuestion[f.question_id].push({
      id: f.id,
      questionId: f.question_id,
      name: f.original_name,
      ext: f.ext,
      sizeBytes: f.size_bytes,
      sha256: f.sha256,
      url: fileUrl,
      ...classifyFileMeta(f.original_name, fileUrl),
      createdAt: f.created_at,
    });
  }

  const canEdit = Boolean(
    !managerMode &&
      subRow.user_id === user.id &&
      hwRow.status === 'published' &&
      (subRow.status === 'draft' || (subRow.review_status === 'rejected' && hwRow.allow_resubmit)),
  );
  const canWithdraw = Boolean(
    !managerMode &&
      subRow.user_id === user.id &&
      hwRow.status === 'published' &&
      hwRow.allow_resubmit &&
      subRow.status === 'submitted' &&
      subRow.review_status === 'pending_approval',
  );

  const studentAcc = getAccountAccess(subRow.user_id)?.user;
  return {
    serverNow: now(),
    homework: hydrateHomeworkSummary(hwRow, user, subRow),
    homeworkAssets: hwAssets,
    submission: {
      id: subRow.id,
      homeworkId: subRow.homework_id,
      userId: subRow.user_id,
      student: studentAcc
        ? {
            id: studentAcc.id,
            username: studentAcc.username,
            name: (studentAcc.name || studentAcc.username).trim(),
            groupNames: getOrgUserGroupNames(studentAcc.id),
          }
        : {
            id: subRow.user_id,
            username: `user${subRow.user_id}`,
            name: displayNameOf(subRow.user_id),
            groupNames: [],
          },
      revision: subRow.revision,
      status: subRow.status,
      isLate: Boolean(subRow.is_late),
      submittedAt: subRow.submitted_at,
      reviewStatus: subRow.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[subRow.review_status] || subRow.review_status,
      reviewApprovedBy: subRow.review_approved_by || null,
      reviewApproverName: subRow.review_approved_by ? displayNameOf(subRow.review_approved_by) : '',
      reviewApprovedAt: subRow.review_approved_at || null,
      reviewNote: subRow.review_note || '',
      gradingStatus: subRow.grading_status,
      gradedBy: subRow.graded_by || null,
      gradedByName: subRow.graded_by ? displayNameOf(subRow.graded_by) : '',
      gradedAt: subRow.graded_at || null,
      graderComment: revealScore ? subRow.grader_comment || '' : '',
      manualScore: revealScore ? roundScore(subRow.manual_score) : null,
      totalScore: revealScore ? roundScore(subRow.total_score) : null,
      revealScore,
      canEdit,
      canWithdraw,
      totalFileBytes,
      totalFileCount: fileRows.length,
      createdAt: subRow.created_at,
      updatedAt: subRow.updated_at,
    },
    questions,
    answers,
    filesByQuestion,
    events,
    limits: {
      maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
      maxSubmissionTotalFileBytes: MAX_SUBMISSION_TOTAL_FILE_BYTES,
      maxSubmissionFileCount: MAX_SUBMISSION_FILE_COUNT,
    },
  };
}

export function validateHomeworkMetaInput(input, user, existing = null) {
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title || title.length > 160) fail(400, '请输入 1–160 字的作业名称。');
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 12000);

  let track = String(input.track ?? existing?.track ?? 'all').trim();
  if (!TRACK_PRESETS.some((t) => t.id === track)) track = 'all';

  let teamId =
    input.teamId !== undefined ? String(input.teamId || '').trim() : existing?.team_id || '';
  if (input.track !== undefined && input.teamId === undefined) {
    teamId = track === 'all' ? '' : defaultTeamForTrack(track);
  } else if (input.teamId !== undefined && input.track === undefined) {
    track = teamId ? trackForTeamId(teamId) : 'all';
  }
  if (teamId) {
    const teamExists = db.prepare('SELECT id FROM pc_teams WHERE id=?').get(teamId);
    if (!teamExists) fail(400, '所选组织分组不存在。');
    const teamTrack = trackForTeamId(teamId);
    if (track === 'all') {
      track = teamTrack;
    } else if (teamTrack !== 'all' && teamTrack !== track) {
      fail(400, '所属组别与绑定组织分组不一致，请选择同一组别。');
    }
  } else if (track !== 'all') {
    teamId = defaultTeamForTrack(track);
  }

  if (!canManageAllHomeworks(user)) {
    const ledIds = userLedOrgTeamIds(user.id);
    if (!ledIds.length) fail(403, '只有管理员或各组组长可以发布或管理作业。');
    if (!teamId && ledIds.length === 1) {
      teamId = ledIds[0];
      track = trackForTeamId(teamId);
    }
    if (!teamId || !leadsOrgTeam(user.id, teamId)) {
      fail(403, '组长只能发布和管理自己负责组别的作业，跨组或全队无归属作业需管理员操作。');
    }
  }

  let scope =
    input.scope !== undefined ? String(input.scope) : existing?.scope || (teamId ? 'team_only' : 'all');
  const rawTargetMode = input.targetMode !== undefined ? String(input.targetMode || '').trim() : '';
  if (rawTargetMode === 'all' && input.scope === undefined) scope = 'all';
  if (rawTargetMode === 'group' && input.scope === undefined && teamId) scope = 'team_only';
  if (rawTargetMode === 'selected' && input.scope === undefined) scope = teamId ? 'team_only' : 'all';
  if (!['all', 'team_only'].includes(scope)) scope = teamId ? 'team_only' : 'all';
  if (scope === 'team_only' && !teamId) scope = 'all';

  const hasTargetInput = input.targetUserIds !== undefined || input.targetMode !== undefined;
  let targetUserIds = [];
  if (hasTargetInput) {
    if (rawTargetMode === 'group' || rawTargetMode === 'all') {
      targetUserIds = [];
    } else {
      const rawList = Array.isArray(input.targetUserIds) ? input.targetUserIds : [];
      targetUserIds = [
        ...new Set(rawList.map((v) => Number(v)).filter((id) => Number.isSafeInteger(id) && id > 0)),
      ];
      if (rawTargetMode === 'selected' && targetUserIds.length === 0) {
        fail(400, '自定义指定组员时，请至少选择一位接收作业的组员。');
      }
    }
  } else if (existing?.id) {
    targetUserIds = getHomeworkTargetUserIds(existing.id);
    if (scope === 'team_only' && teamId && existing.team_id !== teamId && targetUserIds.length > 0) {
      targetUserIds = targetUserIds.filter((uid) => getOrgUserTeamIds(uid).includes(teamId));
    }
  }

  if (targetUserIds.length > 0) {
    const fullAccess = canManageAllHomeworks(user);
    for (const uid of targetUserIds) {
      const acc = getAccountAccess(uid);
      if (!isReachableAccount(acc)) {
        fail(400, '所选接收成员包含无效或未启用的账号，请刷新成员列表后重试。');
      }
      if (!fullAccess) {
        if (!teamId || !getOrgUserTeamIds(uid).includes(teamId)) {
          fail(403, '组长只能选择本组内的成员作为作业接收人。');
        }
      } else if (scope === 'team_only' && teamId && !getOrgUserTeamIds(uid).includes(teamId)) {
        fail(400, '指定成员必须属于当前绑定的组织分组（如需跨组指定请将所属组别设为「全部」）。');
      }
    }
  }

  const parsedDue = normalizeDueAt(input.dueAt, input.dueDate, input.dueTime);
  const dueAt = parsedDue !== undefined ? parsedDue : existing?.due_at || null;

  const allowLate = input.allowLate !== undefined ? (input.allowLate ? 1 : 0) : existing?.allow_late ?? 1;
  const allowResubmit =
    input.allowResubmit !== undefined ? (input.allowResubmit ? 1 : 0) : existing?.allow_resubmit ?? 1;
  const showScoreAfterGrade =
    input.showScoreAfterGrade !== undefined
      ? input.showScoreAfterGrade
        ? 1
        : 0
      : existing?.show_score_after_grade ?? 1;
  const showAnswerAfterGrade = 0;

  return {
    title,
    description,
    teamId,
    track,
    scope,
    targetUserIds,
    dueAt,
    allowLate,
    allowResubmit,
    showScoreAfterGrade,
    showAnswerAfterGrade,
    allowedLanguagesJson: '[]',
  };
}

export function insertHomeworkQuestionInsideTx(homeworkId, track, rawQ, sortOrder) {
  const type = String(rawQ?.type || 'file_upload').trim();
  if (!QUESTION_TYPES.has(type)) {
    fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
  }
  const title = String(rawQ?.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的文件交付项名称。');
  const prompt = String(rawQ?.prompt || '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(rawQ?.points ?? 100))));
  const required = rawQ?.required === false ? 0 : 1;
  const config = normalizeQuestionConfig(type, rawQ?.config, track);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO homework_questions(id, homework_id, sort_order, type, title, prompt, points, required, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, homeworkId, sortOrder, type, title, prompt, points, required, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM homework_questions WHERE id=?').get(id);
}

export function notifyHomeworkPublishedInsideTx(hwRow, actor, at = now(), { recipientIds = null } = {}) {
  const rawIds = Array.isArray(recipientIds)
    ? recipientIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : getExpectedMembersForHomework(hwRow).map((m) => m.id);
  const recipients = [...new Set(rawIds)].filter((id) => id !== actor.id);
  if (!recipients.length) return 0;
  const teamLabel = trackLabelFor(hwRow.track, hwRow.team_id);
  const actorName = displayNameOf(actor.id);
  const dueText = hwRow.due_at
    ? `，截止时间：${new Date(hwRow.due_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`
    : '';
  createNotification({
    recipients,
    category: 'task',
    eventType: 'homework_published',
    title: `新作业发布：《${hwRow.title}》`,
    body: `${actorName} 发布了【${teamLabel}】作业《${hwRow.title}》${dueText}，请按时前往作业中心上传提交文件。`,
    linkUrl: `/homework/#/work/${encodeURIComponent(hwRow.id)}`,
    actor,
    excludeActor: true,
    meta: { homeworkId: hwRow.id, track: hwRow.track, teamId: hwRow.team_id },
    at,
  });
  const deliverables = db
    .prepare(
      'SELECT title, points, required FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC',
    )
    .all(hwRow.id);
  const totalPoints = roundScore(deliverables.reduce((acc, q) => acc + Number(q.points || 0), 0));
  const queued = enqueueHomeworkFeishuNotificationsTx({
    hwRow,
    actorName,
    teamLabel,
    recipients,
    deliverables,
    totalPoints,
    kind: 'published',
    batchId: Array.isArray(recipientIds) ? `assign:${hwRow.id}:${randomUUID()}` : `publish:${hwRow.id}`,
    at,
  });
  if (queued > 0) {
    afterCommitOnce('homework-notify', kickHomeworkNotifications);
  }
  return queued;
}

export function createHomeworkWithOptionalQuestions(user, input = {}) {
  const meta = validateHomeworkMetaInput(input, user, null);
  const rawQuestions = Array.isArray(input.questions) && input.questions.length ? input.questions : null;
  const wantPublish = input.status === 'published';
  const notifyMembers = input.notifyMembers !== false;

  const builtQuestions = [];
  if (rawQuestions) {
    builtQuestions.push(...rawQuestions);
  } else {
    const presetKey = FILE_PRESETS[input.filePreset] ? input.filePreset : 'all';
    const maxFiles = Math.min(20, Math.max(1, Number(input.maxFiles) || 10));
    builtQuestions.push({
      type: 'file_upload',
      title: '作业文件提交',
      prompt: '请按作业要求上传相关文件（支持图片、视频、SolidWorks / CAD 文件、C / C++ 文件、Python 文件、文档及压缩包等），并可在下方填写提交说明。',
      points: 100,
      required: true,
      config: {
        preset: presetKey,
        allowedExtensions: input.allowedExtensions !== undefined ? input.allowedExtensions : undefined,
        maxFiles,
        requireNote: false,
        gradingRubric: '按完成度、工程规范与文件清晰度综合评分。',
      },
    });
  }

  return runTx(() => {
    const id = randomUUID();
    const at = now();
    const status = wantPublish ? 'published' : 'draft';
    db.prepare(`
      INSERT INTO homeworks(
        id, title, description, team_id, track, scope, status, due_at,
        allow_late, allow_resubmit, show_score_after_grade, show_answer_after_grade,
        allowed_languages_json, published_at, created_by, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      meta.title,
      meta.description,
      meta.teamId,
      meta.track,
      meta.scope,
      status,
      meta.dueAt,
      meta.allowLate,
      meta.allowResubmit,
      meta.showScoreAfterGrade,
      meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson,
      wantPublish ? at : null,
      user.id,
      at,
      at,
    );
    replaceHomeworkTargetsInsideTx(id, meta.targetUserIds, at);
    builtQuestions.forEach((q, idx) => {
      insertHomeworkQuestionInsideTx(id, meta.track, q, idx + 1);
    });
    const row = db.prepare('SELECT * FROM homeworks WHERE id=?').get(id);
    if (wantPublish && notifyMembers) {
      notifyHomeworkPublishedInsideTx(row, user, at);
    }
    return row;
  });
}

export function assertHomeworkManageableInsideTx(user, homeworkId) {
  const latest = db.prepare('SELECT * FROM homeworks WHERE id=?').get(homeworkId);
  if (!latest) fail(404, '找不到该作业。');
  if (!canManageHomework(user, latest)) fail(403, '作业归属或组长权限已变更，无权执行该操作。');
  return latest;
}

export function startHomeworkSubmission(user, hwRow) {
  const isManager = canManageHomework(user, hwRow);
  if (!canViewOrSubmitHomework(user, hwRow)) fail(403, '你无权参加该组别的作业。');
  if (hwRow.status === 'draft' && !isManager) fail(403, '该作业尚未发布。');
  const submission = runTx(() => {
    const existing = db
      .prepare('SELECT * FROM homework_submissions WHERE homework_id=? AND user_id=?')
      .get(hwRow.id, user.id);
    if (existing) return existing;
    if (hwRow.status === 'closed') fail(409, '该作业已关闭，未提交记录无法新建作答。');
    const subId = randomUUID();
    const at = now();
    db.prepare(`
      INSERT INTO homework_submissions(id, homework_id, user_id, revision, status, is_late, review_status, grading_status, created_at, updated_at)
      VALUES(?, ?, ?, 1, 'draft', 0, 'none', 'pending', ?, ?)
    `).run(subId, hwRow.id, user.id, at, at);
    logHomeworkEvent(subId, hwRow.id, user.id, 'started', `${displayNameOf(user.id)} 开始作答作业`);
    return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(subId);
  });
  return hydrateSubmissionPayload(submission, hwRow, user, { managerMode: false });
}

export function saveHomeworkSubmissionAnswer(subRow, hwRow, questionId, input = {}) {
  const qRow = db
    .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
    .get(questionId, hwRow.id);
  if (!qRow) fail(404, '找不到该文件交付项。');
  const answerPayload = input?.answer && typeof input.answer === 'object' ? input.answer : input;
  const at = now();
  runTx(() => {
    const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
    assertSubmissionWritableInsideTx(subRow.id, latestHw);
    upsertAnswerInsideTx(subRow.id, qRow, answerPayload, at);
    db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(at, subRow.id);
  });
  return { ok: true, savedAt: at };
}

export function withdrawHomeworkSubmission(user, subRow, hwRow) {
  const updated = runTx(() => {
    const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
    if (!latestHw || latestHw.status !== 'published') fail(409, '该作业已关闭，无法撤回修改。');
    if (!latestHw.allow_resubmit) fail(409, '该作业不允许撤回重交。');
    const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(subRow.id);
    if (!cur || cur.status !== 'submitted') fail(409, '当前未处于已提交状态。');
    if (cur.review_status === 'approved') fail(409, '作业已被组长审批通过，无法撤回修改。');
    const at = now();
    db.prepare(`
      UPDATE homework_submissions
      SET status='draft', review_status='none', updated_at=?
      WHERE id=?
    `).run(at, cur.id);
    logHomeworkEvent(cur.id, latestHw.id, user.id, 'withdrawn', `${displayNameOf(user.id)} 撤回作业修改`);
    return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
  });
  return hydrateSubmissionPayload(updated, hwRow, user, { managerMode: false });
}
