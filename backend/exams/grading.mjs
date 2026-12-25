/**
 * @file       grading.mjs
 * @brief      组长考后审批、阅卷任务灵活派发、评分状态同步、工作台最小权限数据投影与自动审批处理器注册。
 */

import { randomUUID } from 'node:crypto';
import { db, getAccountAccess, listAccountAccess, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { createNotification } from '../notifications.mjs';
import {
  cancelExamGradingTaskInsideTx,
  createExamGradingTaskInsideTx,
  syncExamGradingTaskInsideTx,
} from '../tasks.mjs';
import {
  getOrgUserGroupNames,
  getOrgUserTeamIds,
  leadsOrgTeam,
  userLedOrgTeamIds,
} from '../org-duties.mjs';
import { formatAutoApprovalNote, registerAutoApprovalHandler } from '../auto-approval.mjs';
import { GRADING_MODE_LABELS, REVIEW_STATUS_LABELS } from './schema.mjs';
import {
  canManageAllExams,
  canManageExam,
  defaultTeamForTrack,
  displayNameOf,
  getExamApprovalRecipientIds,
  isReachableGraderAccount,
  parseJson,
  roundScore,
  trackLabelFor,
  userSummaryMap,
} from './access.mjs';
import {
  hydrateQuestion,
  isAutoGradedQuestion,
  sanitizeCodeResultForCandidate,
} from './questions.mjs';
import {
  hydrateAttemptPayload,
  logExamEvent,
  notifyExamPendingApprovalInsideTx,
  recalculateAttemptScoresInsideTx,
  reconcileAndJudgeAttempt,
  reconcileAttemptDeadlines,
  sweepExpiredActiveAttempts,
} from './attempts.mjs';

export {
  getExamApprovalRecipientIds,
  isReachableGraderAccount,
  notifyExamPendingApprovalInsideTx,
};

export function validateManualScore(rawScore, questionRow) {
  if (rawScore === null || rawScore === undefined || String(rawScore).trim() === '') {
    return null;
  }
  const num = Number(rawScore);
  const maxPts = Math.max(0, Number(questionRow.points) || 0);
  if (!Number.isFinite(num) || num < 0 || num > maxPts) {
    fail(400, `题目「${questionRow.title}」的得分必须在 0 到 ${roundScore(maxPts)} 之间。`);
  }
  return roundScore(num);
}

export function listEligibleGradersForExam(user, examRow) {
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  const fullAccess = canManageAllExams(user);
  const ledTeamSet = new Set(userLedOrgTeamIds(user.id));
  const accounts = listAccountAccess().filter(isReachableGraderAccount);
  const out = [];
  for (const acc of accounts) {
    const u = acc.user;
    const teamIds = getOrgUserTeamIds(u.id);
    if (!fullAccess) {
      // Strictly scope non-admin leaders to members of THIS exam's bound team (never cross-assign another team they also lead).
      const allowedForExamTeam = boundTeamId
        ? (teamIds.includes(boundTeamId) || (u.id === user.id && leadsOrgTeam(user.id, boundTeamId)))
        : (teamIds.some((tid) => ledTeamSet.has(tid)) || u.id === user.id);
      if (!allowedForExamTeam) continue;
    }
    const inExamTeam = Boolean(boundTeamId && teamIds.includes(boundTeamId));
    const groupNames = getOrgUserGroupNames(u.id);
    const isLeader = boundTeamId ? leadsOrgTeam(u.id, boundTeamId) : userLedOrgTeamIds(u.id).length > 0;
    out.push({
      id: u.id,
      username: u.username,
      name: (u.name || u.username).trim(),
      role: u.role,
      teamIds,
      groupNames,
      inExamTeam,
      isLeader,
    });
  }
  out.sort((a, b) => (
    Number(b.inExamTeam) - Number(a.inExamTeam)
    || Number(a.isLeader) - Number(b.isLeader)
    || a.name.localeCompare(b.name, 'zh-CN')
    || a.id - b.id
  ));
  return out;
}

export function hasAssignedGradingItem(userId, attemptId, questionId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    WHERE a.assignee_id = ?
      AND a.status <> 'cancelled'
      AND atp.is_active = 1
      AND atp.review_status = 'approved'
      AND atp.status IN ('submitted', 'terminated_violation')
      AND i.attempt_id = ?
      AND i.question_id = ?
    LIMIT 1
  `).get(userId, attemptId, questionId));
}

export function hasAssignedGradingQuestion(userId, examId, questionId) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    WHERE a.assignee_id = ?
      AND a.exam_id = ?
      AND a.status <> 'cancelled'
      AND atp.is_active = 1
      AND atp.review_status = 'approved'
      AND atp.status IN ('submitted', 'terminated_violation')
      AND i.question_id = ?
    LIMIT 1
  `).get(userId, examId, questionId));
}

export function cancelExamTasksInsideTx(examId) {
  const rows = db.prepare('SELECT id, task_id FROM exam_grading_assignments WHERE exam_id=?').all(examId);
  for (const r of rows) {
    if (r.task_id) cancelExamGradingTaskInsideTx({ taskId: r.task_id });
    db.prepare("UPDATE user_notifications SET link_url='/exams/' WHERE link_url=?").run(`/exams/#/grading-task/${encodeURIComponent(r.id)}`);
  }
  const enc = encodeURIComponent(examId);
  db.prepare("UPDATE user_notifications SET link_url='/exams/' WHERE link_url IN (?, ?, ?)").run(
    `/exams/#/proctor/${enc}`,
    `/exams/#/approval/${enc}`,
    `/exams/#/grading/${enc}`,
  );
}

export function finalizeAssignmentCompletionInsideTx(assignmentRow, examRow, actorId, totalItems, at = now()) {
  const wasCompleted = assignmentRow.status === 'completed';
  db.prepare("UPDATE exam_grading_assignments SET status='completed', completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?")
    .run(at, at, assignmentRow.id);
  syncExamGradingTaskInsideTx({ taskId: assignmentRow.task_id, actorId, completed: true, at });
  if (!wasCompleted) {
    const actorName = displayNameOf(actorId);
    createNotification({
      recipients: [assignmentRow.assigned_by],
      category: 'task',
      eventType: 'exam_grading_completed',
      title: `阅卷任务已完成：${assignmentRow.title}`,
      body: `${actorName} 已完成《${examRow.title}》的阅卷任务（共 ${totalItems} 项），关联任务已自动结单。`,
      linkUrl: `/exams/#/grading/${encodeURIComponent(examRow.id)}`,
      actor: actorId,
      excludeActor: false,
      meta: { examId: examRow.id, assignmentId: assignmentRow.id, taskNumber: assignmentRow.task_number },
      at,
    });
  }
}

export function reconcileOpenAssignmentsAfterPruneInsideTx(assignmentIds, examRow, actorId, cancelReason, at = now()) {
  for (const aid of assignmentIds) {
    const a = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(aid);
    if (!a || a.status !== 'open') continue;
    const stats = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
      FROM exam_grading_assignment_items WHERE assignment_id=?
    `).get(aid);
    const total = Number(stats?.total || 0);
    const remaining = Number(stats?.remaining || 0);
    if (total === 0) {
      db.prepare("UPDATE exam_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, aid);
      cancelExamGradingTaskInsideTx({ taskId: a.task_id });
      createNotification({
        recipients: [a.assignee_id],
        category: 'task',
        eventType: 'exam_grading_cancelled',
        title: `阅卷任务已自动撤回：${a.title}`,
        body: `${cancelReason}，关联阅卷任务已取消。`,
        linkUrl: '/exams/',
        actor: actorId,
        excludeActor: false,
        meta: { examId: examRow.id, assignmentId: aid },
        at,
      });
    } else if (remaining === 0) {
      finalizeAssignmentCompletionInsideTx(a, examRow, actorId, total, at);
    }
  }
}

export function pruneOpenAssignmentsForAttemptInsideTx(attemptId, examRow, actorId, reasonText, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.attempt_id = ?
  `).all(attemptId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM exam_grading_assignment_items WHERE assignment_id=? AND attempt_id=?');
  for (const aid of affected) delStmt.run(aid, attemptId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, examRow, actorId, reasonText, at);
}

export function pruneOpenAssignmentsForQuestionInsideTx(questionId, examRow, actorId, at = now()) {
  const affected = db.prepare(`
    SELECT DISTINCT i.assignment_id
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE a.status = 'open' AND i.question_id = ?
  `).all(questionId).map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare('DELETE FROM exam_grading_assignment_items WHERE assignment_id=? AND question_id=?');
  for (const aid of affected) delStmt.run(aid, questionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, examRow, actorId, '原分配题目已被删除', at);
}

export function syncAttemptGradingCompletionInsideTx(attemptId, examRow, actorId, at = now()) {
  const curAttempt = db.prepare('SELECT status, is_active FROM exam_attempts WHERE id=?').get(attemptId);
  if (!curAttempt || !curAttempt.is_active) return;
  const isTerminal = ['submitted', 'terminated_violation'].includes(curAttempt.status);
  recalculateAttemptScoresInsideTx(attemptId, examRow.id);
  if (!isTerminal) return;
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
  const answers = db.prepare('SELECT question_id, manual_score FROM exam_answers WHERE attempt_id=?').all(attemptId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const manualQuestions = questions.filter((q) => !isAutoGradedQuestion(q));
  const allManualScored = manualQuestions.every((q) => {
    const a = ansMap.get(q.id);
    return Boolean(a && a.manual_score !== null && a.manual_score !== undefined);
  });
  const ungradedOpenItems = Number(db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE i.attempt_id = ? AND a.status <> 'cancelled' AND i.graded_at IS NULL
  `).get(attemptId)?.cnt || 0);

  if (allManualScored && ungradedOpenItems === 0) {
    db.prepare(`
      UPDATE exam_attempts
      SET grading_status='graded', graded_by=?, graded_at=?, updated_at=?
      WHERE id=?
    `).run(actorId, at, at, attemptId);
  } else {
    db.prepare(`
      UPDATE exam_attempts
      SET grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
      WHERE id=? AND grading_status='graded'
    `).run(at, attemptId);
  }
}

export function hydrateGradingAssignmentSummary(row) {
  const items = db.prepare(`
    SELECT i.attempt_id, i.question_id, i.graded_at,
           atp.user_id AS candidate_id,
           q.title AS question_title, q.section AS question_section, q.sort_order AS question_sort
    FROM exam_grading_assignment_items i
    JOIN exam_attempts atp ON atp.id = i.attempt_id
    JOIN exam_questions q ON q.id = i.question_id
    WHERE i.assignment_id = ?
    ORDER BY q.section DESC, q.sort_order ASC, atp.started_at ASC
  `).all(row.id);

  const attemptIds = [];
  const attemptSet = new Set();
  const questionIds = [];
  const questionSet = new Set();
  const candidateNames = [];
  const questionTitles = [];
  let completedCount = 0;

  for (const it of items) {
    if (it.graded_at) completedCount++;
    if (!attemptSet.has(it.attempt_id)) {
      attemptSet.add(it.attempt_id);
      attemptIds.push(it.attempt_id);
      candidateNames.push(displayNameOf(it.candidate_id));
    }
    if (!questionSet.has(it.question_id)) {
      questionSet.add(it.question_id);
      questionIds.push(it.question_id);
      questionTitles.push(it.question_title);
    }
  }

  return {
    id: row.id,
    examId: row.exam_id,
    examTitle: row.exam_title || '',
    trackLabel: row.exam_track ? trackLabelFor(row.exam_track, row.exam_team_id || '') : '',
    assigneeId: row.assignee_id,
    assigneeName: displayNameOf(row.assignee_id),
    assignedBy: row.assigned_by,
    assignedByName: displayNameOf(row.assigned_by),
    mode: row.mode,
    modeLabel: GRADING_MODE_LABELS[row.mode] || row.mode,
    title: row.title,
    note: row.note || '',
    priority: row.priority || 'medium',
    dueDate: row.due_date || '',
    dueTime: row.due_time || '23:59',
    taskId: row.task_id || null,
    taskNumber: row.task_number || null,
    taskUrl: row.task_number ? `/tasks/#task/${row.task_number}` : '',
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
    totalCount: items.length,
    completedCount,
    attemptCount: attemptIds.length,
    questionCount: questionIds.length,
    attemptIds,
    questionIds,
    candidateNames,
    questionTitles,
    linkUrl: `/exams/#/grading-task/${encodeURIComponent(row.id)}`,
  };
}

export function listMyGradingTasks(user) {
  if (!user?.id) return [];
  const rows = db.prepare(`
    SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
    FROM exam_grading_assignments a
    JOIN exams e ON e.id = a.exam_id
    WHERE a.assignee_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, COALESCE(NULLIF(a.due_date, ''), '9999-12-31') ASC, a.created_at DESC
  `).all(user.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

export function listExamGradingAssignments(examRow) {
  const rows = db.prepare(`
    SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
    FROM exam_grading_assignments a
    JOIN exams e ON e.id = a.exam_id
    WHERE a.exam_id = ? AND a.status <> 'cancelled'
    ORDER BY (a.status = 'open') DESC, a.created_at DESC
  `).all(examRow.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

export function hydrateGradingTaskWorkspace(assignmentRow, examRow, viewer) {
  const isManager = canManageExam(viewer, examRow);
  const summary = hydrateGradingAssignmentSummary({
    ...assignmentRow,
    exam_title: examRow.title,
    exam_track: examRow.track,
    exam_team_id: examRow.team_id,
  });

  // For non-manager graders, strictly filter to currently active & approved terminal attempts
  // so rejected or reset attempts can NEVER be read even from completed assignments.
  const itemRows = isManager
    ? db.prepare(`
        SELECT i.attempt_id, i.question_id, i.graded_at, i.graded_by
        FROM exam_grading_assignment_items i
        WHERE i.assignment_id = ?
      `).all(assignmentRow.id)
    : db.prepare(`
        SELECT i.attempt_id, i.question_id, i.graded_at, i.graded_by
        FROM exam_grading_assignment_items i
        JOIN exam_attempts atp ON atp.id = i.attempt_id
        WHERE i.assignment_id = ?
          AND atp.is_active = 1
          AND atp.review_status = 'approved'
          AND atp.status IN ('submitted', 'terminated_violation')
      `).all(assignmentRow.id);

  const attemptIdSet = new Set(itemRows.map((r) => r.attempt_id));
  const questionIdSet = new Set(itemRows.map((r) => r.question_id));

  const attemptRows = attemptIdSet.size
    ? db.prepare(`SELECT * FROM exam_attempts WHERE exam_id=? AND id IN (${[...attemptIdSet].map(() => '?').join(',')}) ORDER BY started_at ASC`)
      .all(examRow.id, ...attemptIdSet)
    : [];
  const userMap = userSummaryMap(attemptRows.map((a) => a.user_id));

  const attempts = attemptRows.map((a) => ({
    id: a.id,
    userId: a.user_id,
    candidate: userMap.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
    attemptNumber: a.attempt_number,
    status: a.status,
    submittedAt: a.submitted_at,
    violationCount: a.violation_count,
    terminatedReason: a.terminated_reason,
    reviewStatus: a.review_status,
    gradingStatus: a.grading_status,
  }));

  const qRows = questionIdSet.size
    ? db.prepare(`SELECT * FROM exam_questions WHERE exam_id=? AND id IN (${[...questionIdSet].map(() => '?').join(',')}) ORDER BY section DESC, sort_order ASC, created_at ASC`)
      .all(examRow.id, ...questionIdSet)
    : [];
  const assetRows = questionIdSet.size
    ? db.prepare(`SELECT * FROM exam_question_assets WHERE exam_id=? AND question_id IN (${[...questionIdSet].map(() => '?').join(',')}) ORDER BY created_at ASC`)
      .all(examRow.id, ...questionIdSet)
    : [];
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }
  const questions = qRows.map((q) => hydrateQuestion(q, {
    managerMode: isManager,
    graderMode: !isManager,
    assets: assetsByQ.get(q.id) || [],
  }));

  // Load ONLY answers and submission files belonging to exact assigned (attempt_id, question_id) pairs.
  const ansStmt = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=? AND question_id=?');
  const filesStmt = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? AND question_id=? ORDER BY created_at ASC');

  const qOrderMap = new Map(qRows.map((q, idx) => [q.id, idx]));
  const aOrderMap = new Map(attemptRows.map((a, idx) => [a.id, idx]));
  const sortedItemRows = [...itemRows].sort((x, y) => (
    (qOrderMap.get(x.question_id) ?? 9999) - (qOrderMap.get(y.question_id) ?? 9999)
    || (aOrderMap.get(x.attempt_id) ?? 9999) - (aOrderMap.get(y.attempt_id) ?? 9999)
  ));

  const items = sortedItemRows.map((it) => {
    const ansRow = ansStmt.get(it.attempt_id, it.question_id);
    const fileRows = filesStmt.all(it.attempt_id, it.question_id);
    const rawCodeRes = ansRow?.code_result_json ? parseJson(ansRow.code_result_json, null, 'exams.answer.code_result') : null;
    return {
      attemptId: it.attempt_id,
      questionId: it.question_id,
      gradedAt: it.graded_at || null,
      gradedBy: it.graded_by || null,
      gradedByName: it.graded_by ? displayNameOf(it.graded_by) : '',
      answer: ansRow ? parseJson(ansRow.answer_json, {}, 'exams.answer.payload') : {},
      codeResult: isManager ? rawCodeRes : sanitizeCodeResultForCandidate(rawCodeRes),
      autoScore: ansRow ? roundScore(ansRow.auto_score) : 0,
      manualScore: ansRow && ansRow.manual_score !== null && ansRow.manual_score !== undefined ? roundScore(ansRow.manual_score) : null,
      graderNote: ansRow?.grader_note || '',
      answerGradedByName: ansRow?.graded_by ? displayNameOf(ansRow.graded_by) : '',
      answerGradedAt: ansRow?.graded_at || null,
      files: fileRows.map((f) => ({
        id: f.id,
        attemptId: f.attempt_id,
        questionId: f.question_id,
        originalName: f.original_name,
        ext: f.ext,
        sizeBytes: f.size_bytes,
        sha256: f.sha256,
        url: `/api/exams/files/${encodeURIComponent(f.id)}`,
        createdAt: f.created_at,
      })),
    };
  });

  return {
    assignment: {
      ...summary,
      isAssignee: assignmentRow.assignee_id === viewer.id,
      canManage: isManager,
    },
    exam: {
      id: examRow.id,
      title: examRow.title,
      trackLabel: trackLabelFor(examRow.track, examRow.team_id),
      hasPractical: Boolean(examRow.has_practical),
    },
    attempts,
    questions,
    items,
  };
}

export function submitGradingTaskGrades(user, assignmentRow, examRow, input = {}) {
  if (assignmentRow.status === 'cancelled') fail(409, '该阅卷任务已被撤回，无法继续提交评分。');
  const rawItems = Array.isArray(input.items) ? input.items : [];
  if (!rawItems.length) fail(400, '请提供至少一项评分内容。');

  const updatedAssignment = runTx(() => {
    const curAssign = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(assignmentRow.id);
    if (!curAssign || curAssign.status === 'cancelled') {
      fail(409, '该阅卷任务已被撤回，请刷新页面。');
    }
    const assignedRows = db
      .prepare('SELECT attempt_id, question_id FROM exam_grading_assignment_items WHERE assignment_id=?')
      .all(curAssign.id);
    const allowedKeys = new Set(assignedRows.map((r) => `${r.attempt_id}:${r.question_id}`));
    const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
    const qMap = new Map(qRows.map((q) => [q.id, q]));
    const at = now();

    const upsertAnswer = db.prepare(`
      INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, manual_score, grader_note, graded_by, graded_at, frozen, updated_at)
      VALUES(?, ?, ?, '{}', ?, ?, ?, ?, 1, ?)
      ON CONFLICT(attempt_id, question_id) DO UPDATE SET
        manual_score = excluded.manual_score,
        grader_note = excluded.grader_note,
        graded_by = excluded.graded_by,
        graded_at = excluded.graded_at,
        updated_at = excluded.updated_at
    `);
    const markItem = db.prepare(`
      UPDATE exam_grading_assignment_items
      SET graded_at=?, graded_by=?
      WHERE assignment_id=? AND attempt_id=? AND question_id=?
    `);

    const touchedAttempts = new Set();
    for (const it of rawItems) {
      const aid = String(it?.attemptId || '').trim();
      const qid = String(it?.questionId || '').trim();
      if (!allowedKeys.has(`${aid}:${qid}`)) {
        fail(403, '存在未分配给你的考卷或题目，无权评分。');
      }
      const attemptCur = db.prepare('SELECT * FROM exam_attempts WHERE id=? AND exam_id=?').get(aid, examRow.id);
      if (!attemptCur || !attemptCur.is_active || !['submitted', 'terminated_violation'].includes(attemptCur.status)) {
        fail(409, '目标考卷已重置或尚未交卷，无法评分。');
      }
      if (attemptCur.review_status !== 'approved') {
        fail(409, '目标考卷当前未处于已审批状态，无法保存评分。');
      }
      if (attemptCur.user_id === user.id && !canManageExam(user, examRow)) {
        fail(403, '当前账号已不具备管理权限，禁止批改本人考卷。');
      }
      const q = qMap.get(qid);
      if (!q) fail(404, '找不到对应题目。');

      const scoreVal = validateManualScore(it.manualScore, q);
      const noteVal = String(it.graderNote ?? '').trim().slice(0, 1000);
      const itemGradedAt = scoreVal !== null ? at : null;
      const itemGradedBy = scoreVal !== null ? user.id : null;

      upsertAnswer.run(aid, q.id, q.section, scoreVal, noteVal, itemGradedBy, itemGradedAt, at);
      markItem.run(itemGradedAt, itemGradedBy, curAssign.id, aid, q.id);
      touchedAttempts.add(aid);
    }

    const graderName = displayNameOf(user.id);
    for (const aid of touchedAttempts) {
      syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
      const aRow = db.prepare('SELECT status FROM exam_attempts WHERE id=?').get(aid);
      logExamEvent(aid, examRow.id, user.id, aRow?.status || 'submitted', 'item_graded', `${graderName} 在阅卷任务中保存了评分`);
    }

    const progress = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
      FROM exam_grading_assignment_items WHERE assignment_id=?
    `).get(curAssign.id);
    const total = Number(progress?.total || 0);
    const remaining = Number(progress?.remaining || 0);

    if (total > 0 && remaining === 0) {
      finalizeAssignmentCompletionInsideTx(curAssign, examRow, user.id, total, at);
    } else if (curAssign.status === 'completed' && remaining > 0) {
      db.prepare("UPDATE exam_grading_assignments SET status='open', completed_at=NULL, updated_at=? WHERE id=?")
        .run(at, curAssign.id);
      syncExamGradingTaskInsideTx({ taskId: curAssign.task_id, actorId: user.id, completed: false, at });
    } else {
      db.prepare('UPDATE exam_grading_assignments SET updated_at=? WHERE id=?').run(at, curAssign.id);
    }

    return db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(curAssign.id);
  });

  return hydrateGradingTaskWorkspace(updatedAssignment, examRow, user);
}

export async function approveExamAttemptsBatch(user, examRow, input = {}) {
  const note = String(input.note || '').trim().slice(0, 500);
  const hasExplicitIds = Array.isArray(input.attemptIds);
  const requestedIds = hasExplicitIds
    ? [...new Set(input.attemptIds.map((v) => String(v || '').trim()).filter(Boolean))]
    : [];
  if (hasExplicitIds && requestedIds.length === 0) {
    return { ok: true, approvedCount: 0, approvedIds: [] };
  }
  const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1').all(examRow.id);
  for (const r of activeRows) {
    if (!hasExplicitIds || requestedIds.includes(r.id)) {
      await reconcileAndJudgeAttempt(r, examRow);
    }
  }
  const result = runTx(() => {
    const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
    if (!latestExam || !canManageExam(user, latestExam)) {
      fail(403, '考试归属或组长权限已变更，无权审批该考卷。');
    }
    const at = now();
    const approverName = displayNameOf(user.id);
    const rows = db
      .prepare("SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 AND status IN ('submitted','terminated_violation')")
      .all(examRow.id);
    const rowMap = new Map(rows.map((r) => [r.id, r]));
    let targets = [];
    if (hasExplicitIds) {
      for (const aid of requestedIds) {
        const r = rowMap.get(aid);
        if (!r) fail(409, '所选考卷不存在、已被重置或尚未交卷，请刷新列表后重试。');
        if (r.review_status !== 'pending_approval' && r.review_status !== 'none') {
          fail(409, '部分所选考卷已被审批或驳回，请刷新列表后重试。');
        }
        targets.push(r);
      }
    } else {
      targets = rows.filter((r) => r.review_status === 'pending_approval' || r.review_status === 'none');
    }
    const approvedIds = [];
    const stmt = db.prepare(`
      UPDATE exam_attempts
      SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
      WHERE id=?
    `);
    for (const t of targets) {
      stmt.run(user.id, at, note || t.review_note || '', at, t.id);
      logExamEvent(t.id, examRow.id, user.id, t.status, 'review_approved', `${approverName} 审批通过了该考卷${note ? `：${note}` : ''}`);
      approvedIds.push(t.id);
    }
    return { approvedCount: approvedIds.length, approvedIds };
  });
  return { ok: true, ...result };
}

export function buildExamGradingAssignmentsOverview(user, examRow) {
  const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC').all(examRow.id);
  const reconciled = activeRows.map((r) => reconcileAttemptDeadlines(r, examRow));
  const approvedRows = reconciled.filter((r) => ['submitted', 'terminated_violation'].includes(r.status) && r.review_status === 'approved');
  const userMap = userSummaryMap(approvedRows.map((r) => r.user_id));
  const qRows = db
    .prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
    .all(examRow.id);
  const existingAssignments = listExamGradingAssignments(examRow);

  const pairAssignees = {};
  const pairRows = db.prepare(`
    SELECT i.attempt_id, i.question_id, a.assignee_id, a.status, i.graded_at
    FROM exam_grading_assignment_items i
    JOIN exam_grading_assignments a ON a.id = i.assignment_id
    WHERE a.exam_id = ? AND a.status <> 'cancelled'
  `).all(examRow.id);
  for (const pr of pairRows) {
    const key = `${pr.attempt_id}:${pr.question_id}`;
    if (!pairAssignees[key]) pairAssignees[key] = [];
    pairAssignees[key].push({
      assigneeId: pr.assignee_id,
      assigneeName: displayNameOf(pr.assignee_id),
      graded: Boolean(pr.graded_at),
    });
  }

  return {
    assignments: existingAssignments,
    eligibleGraders: listEligibleGradersForExam(user, examRow),
    approvedAttempts: approvedRows.map((a) => ({
      id: a.id,
      userId: a.user_id,
      candidate: userMap.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
      status: a.status,
      submittedAt: a.submitted_at,
      gradingStatus: a.grading_status,
      autoScore: roundScore(a.auto_score),
      manualScore: roundScore(a.manual_score),
      totalScore: roundScore(a.total_score),
    })),
    questions: qRows.map((q) => ({
      id: q.id,
      section: q.section,
      sortOrder: q.sort_order,
      type: q.type,
      title: q.title,
      points: roundScore(q.points),
      isAutoGraded: isAutoGradedQuestion(q),
      isManualDefault: !isAutoGradedQuestion(q),
    })),
    pairAssignees,
  };
}

export function createExamGradingAssignment(user, examRow, input = {}) {
  const assigneeId = Number(input.assigneeId);
  if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
    fail(400, '请选择要下发阅卷任务的成员。');
  }
  const assigneeAcc = getAccountAccess(assigneeId);
  if (!assigneeAcc?.user) fail(404, '所选阅卷人账号不存在。');
  if (!isReachableGraderAccount(assigneeAcc)) fail(400, '所选账号不可作为阅卷任务执行人。');

  const eligible = listEligibleGradersForExam(user, examRow);
  if (!eligible.some((g) => g.id === assigneeId)) {
    fail(403, '组长只能将阅卷任务下发给本组成员，跨组指派需要管理员权限。');
  }

  const mode = ['by_question', 'by_attempt', 'mixed'].includes(input.mode) ? input.mode : '';
  if (!mode) fail(400, '请指定阅卷分配方式（按题分配 / 按卷分配 / 混合精确指定）。');

  const note = String(input.note || '').trim().slice(0, 1000);
  const priority = ['urgent', 'high', 'medium', 'low'].includes(input.priority) ? input.priority : 'medium';
  const dueDate = String(input.dueDate || '').trim();
  const dueTime = String(input.dueTime || '23:59').trim();
  const customTitle = String(input.title || '').trim().slice(0, 160);
  const includeAutoGraded = Boolean(input.includeAutoGraded);

  const qRows = db
    .prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
    .all(examRow.id);
  if (!qRows.length) fail(409, '该试卷尚未添加任何题目。');
  const qMap = new Map(qRows.map((q) => [q.id, q]));
  const manualDefaultQIds = qRows.filter((q) => !isAutoGradedQuestion(q)).map((q) => q.id);

  const activeRows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1').all(examRow.id);
  for (const r of activeRows) reconcileAttemptDeadlines(r, examRow);

  return runTx(() => {
    const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
    if (!latestExam || !canManageExam(user, latestExam)) {
      fail(403, '考试归属或组长权限已变更，无权下发阅卷任务。');
    }
    const allActive = db
      .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC')
      .all(examRow.id);
    const attemptMap = new Map(allActive.map((a) => [a.id, a]));
    const approvedActive = allActive.filter(
      (a) => ['submitted', 'terminated_violation'].includes(a.status) && a.review_status === 'approved',
    );

    const assertApprovedAttempt = (aid) => {
      const a = attemptMap.get(aid);
      if (!a) fail(404, '所选考卷不存在或已被重置。');
      if (!['submitted', 'terminated_violation'].includes(a.status)) {
        fail(409, '所选考卷尚未交卷，无法下发阅卷任务。');
      }
      if (a.review_status !== 'approved') {
        fail(409, '存在尚未通过组长审批的考卷，请先审批通过后再下发阅卷任务。');
      }
      return a;
    };

    const rawAttemptIds = Array.isArray(input.attemptIds)
      ? [...new Set(input.attemptIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    const rawQuestionIds = Array.isArray(input.questionIds)
      ? [...new Set(input.questionIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    const rawPairs = Array.isArray(input.pairs) ? input.pairs : [];

    const resolvedPairs = [];
    const pairSet = new Set();
    const addPair = (aid, qid) => {
      const key = `${aid}:${qid}`;
      if (pairSet.has(key)) return;
      pairSet.add(key);
      resolvedPairs.push({ attemptId: aid, questionId: qid });
    };

    if (rawPairs.length > 0) {
      for (const p of rawPairs) {
        const aid = String(p?.attemptId || '').trim();
        const qid = String(p?.questionId || '').trim();
        assertApprovedAttempt(aid);
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
        addPair(aid, qid);
      }
    } else if (mode === 'by_question') {
      if (!rawQuestionIds.length) fail(400, '按题分配时请至少选择一道题目。');
      for (const qid of rawQuestionIds) {
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
      }
      const targetAttempts = rawAttemptIds.length
        ? rawAttemptIds.map(assertApprovedAttempt)
        : approvedActive;
      if (!targetAttempts.length) {
        fail(409, '当前暂无已审批通过的考卷，请先审批考卷后再下发阅卷任务。');
      }
      for (const a of targetAttempts) {
        for (const qid of rawQuestionIds) addPair(a.id, qid);
      }
    } else if (mode === 'by_attempt') {
      if (!rawAttemptIds.length) fail(400, '按卷分配时请至少选择一份已审批考卷。');
      const targetAttempts = rawAttemptIds.map(assertApprovedAttempt);
      let targetQIds = [];
      if (rawQuestionIds.length) {
        for (const qid of rawQuestionIds) {
          if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
        }
        targetQIds = rawQuestionIds;
      } else if (includeAutoGraded || !manualDefaultQIds.length) {
        targetQIds = qRows.map((q) => q.id);
      } else {
        targetQIds = manualDefaultQIds;
      }
      for (const a of targetAttempts) {
        for (const qid of targetQIds) addPair(a.id, qid);
      }
    } else {
      if (!rawAttemptIds.length || !rawQuestionIds.length) {
        fail(400, '混合指定模式请同时选择考卷与题目，或直接勾选具体的「考生 × 题目」单元格。');
      }
      const targetAttempts = rawAttemptIds.map(assertApprovedAttempt);
      for (const qid of rawQuestionIds) {
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该试卷中。');
      }
      for (const a of targetAttempts) {
        for (const qid of rawQuestionIds) addPair(a.id, qid);
      }
    }

    if (!resolvedPairs.length) fail(400, '未解析出任何有效的阅卷评分项。');
    if (resolvedPairs.length > 2000) fail(400, '单次下发的阅卷评分项不能超过 2000 项，请拆分派发。');

    const assigneeCanManage = canManageExam(assigneeAcc.user, examRow);
    if (!assigneeCanManage) {
      const activeInProgress = allActive.find((a) => a.user_id === assigneeId && ['written', 'practical'].includes(a.status));
      if (activeInProgress) {
        fail(409, '所选成员当前正在参加本场考试，无法同时指派为阅卷人。');
      }
      const selfPair = resolvedPairs.find((p) => attemptMap.get(p.attemptId)?.user_id === assigneeId);
      if (selfPair) {
        fail(400, '为保证考核公正，不能将考生本人的考卷分配给本人阅卷（请改用「混合精确指定」排除本人考卷或更换阅卷人）。');
      }
    }

    const existingPairStmt = db.prepare(`
      SELECT a.assignee_id
      FROM exam_grading_assignment_items i
      JOIN exam_grading_assignments a ON a.id = i.assignment_id
      WHERE a.exam_id = ? AND a.status <> 'cancelled' AND i.attempt_id = ? AND i.question_id = ?
      LIMIT 1
    `);
    for (const p of resolvedPairs) {
      const conflict = existingPairStmt.get(examRow.id, p.attemptId, p.questionId);
      if (conflict) {
        const candName = displayNameOf(attemptMap.get(p.attemptId).user_id);
        const qTitle = qMap.get(p.questionId).title;
        fail(409, `「${candName} - ${qTitle}」已分配给 ${displayNameOf(conflict.assignee_id)} 阅卷，请先撤回原任务或在混合模式中取消勾选该项。`);
      }
    }

    const uniqueAttemptIds = [...new Set(resolvedPairs.map((p) => p.attemptId))];
    const uniqueQuestionIds = [...new Set(resolvedPairs.map((p) => p.questionId))];
    const modeLabel = GRADING_MODE_LABELS[mode] || mode;

    const scopeText = mode === 'by_question'
      ? `${uniqueQuestionIds.length} 道题 / ${uniqueAttemptIds.length} 份卷`
      : mode === 'by_attempt'
        ? `${uniqueAttemptIds.length} 份考卷（${uniqueQuestionIds.length} 道题）`
        : `${uniqueAttemptIds.length} 份卷 × ${uniqueQuestionIds.length} 道题，共 ${resolvedPairs.length} 项`;
    const finalTitle = customTitle || `[阅卷] ${examRow.title}（${scopeText}）`.slice(0, 160);

    const taskDescription = [
      `考核名称：${examRow.title}`,
      `分配方式：${modeLabel}（涉及 ${uniqueAttemptIds.length} 份考卷、${uniqueQuestionIds.length} 道题目，共 ${resolvedPairs.length} 个评分项）`,
      '请点击「前往在线阅卷工作台」查看分配给你的具体考卷、题目与组长备注，全部评分完成后本任务单将自动结单。',
    ].join('\n');

    const assignmentId = randomUUID();
    const at = now();
    const linkUrl = `/exams/#/grading-task/${encodeURIComponent(assignmentId)}`;
    const taskInfo = createExamGradingTaskInsideTx({
      teamId: examRow.team_id || defaultTeamForTrack(examRow.track),
      creatorId: user.id,
      assigneeId,
      title: finalTitle,
      description: taskDescription,
      priority,
      dueDate,
      dueTime,
      assignmentId,
      linkUrl,
      at,
    });

    db.prepare(`
      INSERT INTO exam_grading_assignments(
        id, exam_id, assignee_id, assigned_by, mode, title, note,
        priority, due_date, due_time, task_id, task_number, status,
        created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `).run(
      assignmentId, examRow.id, assigneeId, user.id, mode, finalTitle, note,
      priority, taskInfo.dueDate, taskInfo.dueTime, taskInfo.taskId, taskInfo.taskNumber,
      at, at,
    );

    const insertItem = db.prepare(`
      INSERT INTO exam_grading_assignment_items(assignment_id, attempt_id, question_id)
      VALUES(?, ?, ?)
    `);
    for (const p of resolvedPairs) {
      insertItem.run(assignmentId, p.attemptId, p.questionId);
    }

    const assigneeName = displayNameOf(assigneeId);
    const leaderName = displayNameOf(user.id);
    for (const aid of uniqueAttemptIds) {
      const a = attemptMap.get(aid);
      syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
      logExamEvent(aid, examRow.id, user.id, a.status, 'grading_assigned', `${leaderName} 将阅卷任务（${modeLabel}）指派给 ${assigneeName}（任务 #${taskInfo.taskNumber}）`);
    }

    createNotification({
      recipients: [assigneeId],
      category: 'task',
      eventType: 'exam_grading_assigned',
      title: `你收到新的阅卷任务：${finalTitle}`,
      body: `${leaderName} 向你下发了《${examRow.title}》阅卷任务（${modeLabel}，共 ${resolvedPairs.length} 项，已同步创建任务 #${taskInfo.taskNumber}，DDL：${taskInfo.dueDate} ${taskInfo.dueTime}）。`,
      linkUrl,
      actor: user,
      excludeActor: false,
      meta: { examId: examRow.id, assignmentId, taskNumber: taskInfo.taskNumber, mode },
      at,
    });

    const row = db.prepare(`
      SELECT a.*, e.title AS exam_title, e.track AS exam_track, e.team_id AS exam_team_id
      FROM exam_grading_assignments a
      JOIN exams e ON e.id = a.exam_id
      WHERE a.id = ?
    `).get(assignmentId);
    return hydrateGradingAssignmentSummary(row);
  });
}

export function cancelExamGradingAssignment(user, examRow, existingAssign) {
  runTx(() => {
    const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
    if (!latestExam || !canManageExam(user, latestExam)) {
      fail(403, '考试归属或组长权限已变更，无权撤回阅卷任务。');
    }
    const at = now();
    const coveredAttemptIds = db
      .prepare('SELECT DISTINCT attempt_id FROM exam_grading_assignment_items WHERE assignment_id=?')
      .all(existingAssign.id)
      .map((r) => r.attempt_id);
    db.prepare("UPDATE exam_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(at, existingAssign.id);
    cancelExamGradingTaskInsideTx({ taskId: existingAssign.task_id });
    for (const aid of coveredAttemptIds) {
      syncAttemptGradingCompletionInsideTx(aid, examRow, user.id, at);
    }
    createNotification({
      recipients: [existingAssign.assignee_id],
      category: 'task',
      eventType: 'exam_grading_cancelled',
      title: `阅卷任务已撤回：${existingAssign.title}`,
      body: `${displayNameOf(user.id)} 撤回了你负责的《${examRow.title}》阅卷任务，对应任务单已同步移除。`,
      linkUrl: '/exams/',
      actor: user,
      excludeActor: false,
      meta: { examId: examRow.id, assignmentId: existingAssign.id },
      at,
    });
  });
}

export async function approveSingleExamAttempt(user, examRow, targetAttempt, input = {}) {
  const reconciled = await reconcileAndJudgeAttempt(targetAttempt, examRow);
  if (!reconciled.is_active) fail(409, '该场考卷已被重置失效，无法审批。');
  if (!['submitted', 'terminated_violation'].includes(reconciled.status)) {
    fail(409, '考生尚未交卷，请在交卷后再进行组长审批。');
  }
  const decision = input.decision === 'rejected' ? 'rejected' : 'approved';
  const note = String(input.note || '').trim().slice(0, 500);
  const updated = runTx(() => {
    const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
    if (!latestExam || !canManageExam(user, latestExam)) {
      fail(403, '考试归属或组长权限已变更，无权审批该考卷。');
    }
    const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
    if (!cur || !cur.is_active || !['submitted', 'terminated_violation'].includes(cur.status)) {
      fail(409, '考卷状态已变化，请刷新后重试。');
    }
    const at = now();
    db.prepare(`
      UPDATE exam_attempts
      SET review_status=?, review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
      WHERE id=?
    `).run(decision, user.id, at, note, at, cur.id);
    const approverName = displayNameOf(user.id);
    if (decision === 'rejected') {
      pruneOpenAssignmentsForAttemptInsideTx(cur.id, examRow, user.id, `${approverName} 驳回了该考生考卷`, at);
      logExamEvent(cur.id, examRow.id, user.id, cur.status, 'review_rejected', `${approverName} 驳回了该考卷${note ? `：${note}` : ''}`);
    } else {
      logExamEvent(cur.id, examRow.id, user.id, cur.status, 'review_approved', `${approverName} 审批通过了该考卷${note ? `：${note}` : ''}`);
    }
    return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(cur.id);
  });
  return {
    ok: true,
    attempt: {
      id: updated.id,
      reviewStatus: updated.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[updated.review_status] || '',
      reviewApprovedBy: updated.review_approved_by,
      reviewApproverName: updated.review_approved_by ? displayNameOf(updated.review_approved_by) : '',
      reviewApprovedAt: updated.review_approved_at,
      reviewNote: updated.review_note,
    },
  };
}

export async function gradeExamAttemptAsManager(user, examRow, targetAttempt, input = {}) {
  const reconciled = await reconcileAndJudgeAttempt(targetAttempt, examRow);
  if (!reconciled.is_active) {
    fail(409, '该场考卷已被重置失效，无法保存人工阅卷成绩。');
  }
  if (!['submitted', 'terminated_violation'].includes(reconciled.status)) {
    fail(409, '考生尚未交卷，请在交卷后再保存人工阅卷成绩。');
  }
  const scores = input.scores && typeof input.scores === 'object' ? input.scores : {};
  const notes = input.notes && typeof input.notes === 'object' ? input.notes : {};
  const graderComment = String(input.graderComment ?? reconciled.grader_comment ?? '').trim().slice(0, 2000);
  const markGraded = input.markGraded !== false;

  const updated = runTx(() => {
    const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
    if (!latestExam || !canManageExam(user, latestExam)) {
      fail(403, '考试归属或组长权限已变更，无权保存阅卷成绩。');
    }
    const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
    if (!cur || !cur.is_active || !['submitted', 'terminated_violation'].includes(cur.status)) {
      fail(409, '考生考卷状态已变更，请刷新后重试。');
    }
    if (cur.review_status !== 'approved') {
      fail(409, cur.review_status === 'rejected'
        ? '该考卷已被驳回，请先在「考卷审批」中审批通过后再进行阅卷打分。'
        : '该考卷尚未审批通过，请先在「考卷审批」中审批通过后再进行阅卷打分。');
    }
    const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examRow.id);
    const qMap = new Map(questions.map((q) => [q.id, q]));
    const at = now();

    const upsertScore = db.prepare(`
      INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, manual_score, grader_note, graded_by, graded_at, frozen, updated_at)
      VALUES(?, ?, ?, '{}', ?, ?, ?, ?, 1, ?)
      ON CONFLICT(attempt_id, question_id) DO UPDATE SET
        manual_score = excluded.manual_score,
        grader_note = excluded.grader_note,
        graded_by = excluded.graded_by,
        graded_at = excluded.graded_at,
        updated_at = excluded.updated_at
    `);
    const syncOpenItemStmt = db.prepare(`
      UPDATE exam_grading_assignment_items
      SET graded_at=?, graded_by=?
      WHERE attempt_id=? AND question_id=? AND assignment_id IN (
        SELECT id FROM exam_grading_assignments WHERE exam_id=? AND status='open'
      )
    `);
    for (const [qid, rawScore] of Object.entries(scores)) {
      const q = qMap.get(qid);
      if (!q) continue;
      const scoreVal = validateManualScore(rawScore, q);
      const noteVal = String(notes[qid] ?? '').trim().slice(0, 1000);
      upsertScore.run(cur.id, q.id, q.section, scoreVal, noteVal, scoreVal !== null ? user.id : null, scoreVal !== null ? at : null, at);
      if (scoreVal !== null) {
        syncOpenItemStmt.run(at, user.id, cur.id, q.id, examRow.id);
      }
    }
    for (const [qid, rawNote] of Object.entries(notes)) {
      if (Object.hasOwn(scores, qid)) continue;
      const q = qMap.get(qid);
      if (!q) continue;
      db.prepare('UPDATE exam_answers SET grader_note=?, updated_at=? WHERE attempt_id=? AND question_id=?')
        .run(String(rawNote ?? '').trim().slice(0, 1000), at, cur.id, q.id);
    }

    const affectedOpenAssigns = db.prepare(`
      SELECT DISTINCT a.id
      FROM exam_grading_assignments a
      JOIN exam_grading_assignment_items i ON i.assignment_id = a.id
      WHERE a.exam_id = ? AND a.status = 'open' AND i.attempt_id = ?
    `).all(examRow.id, cur.id).map((r) => r.id);
    if (markGraded && affectedOpenAssigns.length) {
      db.prepare(`
        UPDATE exam_grading_assignment_items
        SET graded_at = COALESCE(graded_at, ?), graded_by = COALESCE(graded_by, ?)
        WHERE attempt_id = ? AND assignment_id IN (
          SELECT id FROM exam_grading_assignments WHERE exam_id = ? AND status = 'open'
        )
      `).run(at, user.id, cur.id, examRow.id);
    }
    for (const aid of affectedOpenAssigns) {
      const aRow = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(aid);
      if (!aRow || aRow.status !== 'open') continue;
      const st = db.prepare(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
        FROM exam_grading_assignment_items WHERE assignment_id=?
      `).get(aid);
      if (Number(st?.total || 0) > 0 && Number(st?.remaining || 0) === 0) {
        finalizeAssignmentCompletionInsideTx(aRow, examRow, user.id, Number(st.total), at);
      }
    }

    recalculateAttemptScoresInsideTx(cur.id, examRow.id);
    db.prepare(`
      UPDATE exam_attempts
      SET grading_status=?, graded_by=?, graded_at=?, grader_comment=?, updated_at=?
      WHERE id=?
    `).run(markGraded ? 'graded' : 'pending', markGraded ? user.id : null, markGraded ? at : null, graderComment, at, cur.id);
    logExamEvent(cur.id, examRow.id, user.id, cur.status, 'graded', `${displayNameOf(user.id)} 更新了阅卷评分`);
    return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(cur.id);
  });
  return hydrateAttemptPayload(updated, examRow, user, { managerMode: true });
}

export function resetExamAttemptAsManager(user, examRow, targetAttempt) {
  runTx(() => {
    const at = now();
    db.prepare('UPDATE exam_attempts SET is_active=0, updated_at=? WHERE id=?').run(at, targetAttempt.id);
    pruneOpenAssignmentsForAttemptInsideTx(targetAttempt.id, examRow, user.id, '考生考卷已被组长重置重考', at);
    logExamEvent(targetAttempt.id, examRow.id, user.id, targetAttempt.status, 'reset', `${displayNameOf(user.id)} 重置了该考生的本次考卷，允许重新参加`);
  });
}

let autoApprovalHandlerRegistered = false;

export function registerExamAutoApprovalHandler() {
  if (autoApprovalHandlerRegistered) return;
  autoApprovalHandlerRegistered = true;
  registerAutoApprovalHandler('exam_attempt', {
    applyPending: (approver, scopeId, customNote) => {
      sweepExpiredActiveAttempts();
      return runTx(() => {
        const rows = db.prepare(`
          SELECT a.id, a.exam_id, a.status, a.review_status
          FROM exam_attempts a
          WHERE a.is_active = 1
            AND a.status IN ('submitted', 'terminated_violation')
            AND a.review_status IN ('pending_approval', 'none')
          ORDER BY a.submitted_at ASC, a.id ASC
        `).all();
        const examCache = new Map();
        const at = now();
        const approverName = displayNameOf(approver.id);
        const autoNote = formatAutoApprovalNote(customNote, '已按个人自动审批规则通过该考卷');
        const updateStmt = db.prepare(`
          UPDATE exam_attempts
          SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
          WHERE id=?
        `);
        let approvedCount = 0;
        let skippedCount = 0;
        for (const row of rows) {
          let examRow = examCache.get(row.exam_id);
          if (!examRow) {
            examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(row.exam_id);
            if (examRow) examCache.set(row.exam_id, examRow);
          }
          if (!examRow) continue;
          const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
          if (scopeId !== '*' && boundTeamId !== scopeId) continue;
          if (!canManageExam(approver, examRow)) {
            skippedCount++;
            continue;
          }
          updateStmt.run(approver.id, at, autoNote, at, row.id);
          logExamEvent(row.id, examRow.id, approver.id, row.status, 'review_approved', `${approverName} 自动审批通过了该考卷：${autoNote}`);
          approvedCount++;
        }
        return { approvedCount, skippedCount };
      });
    },
  });
}
