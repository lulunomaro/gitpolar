/**
 * @file       grading.mjs
 * @brief      作业审批、批改任务派发与核销、任务单状态同步及个人自动审批注册（Layer 3，仅依赖 ./schema、./access、./submissions）。
 */

import { randomUUID } from 'node:crypto';
import { db, getAccountAccess, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { userLedOrgTeamIds } from '../org-duties.mjs';
import { createNotification } from '../notifications.mjs';
import {
  cancelHomeworkGradingTaskInsideTx,
  createHomeworkGradingTaskInsideTx,
  syncHomeworkGradingTaskInsideTx,
} from '../tasks.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveHomeworkAutoApprover,
} from '../auto-approval.mjs';
import { GRADING_MODE_LABELS, REVIEW_STATUS_LABELS } from './schema.mjs';
import {
  canCreateHomework,
  canManageAllHomeworks,
  canManageHomework,
  classifyFileMeta,
  defaultTeamForTrack,
  displayNameOf,
  getHomeworkApprovalRecipientIds,
  isReachableAccount,
  listEligibleGradersForHomework,
  parseJson,
  roundScore,
  trackLabelFor,
  userSummaryMap,
} from './access.mjs';
import {
  assertHomeworkManageableInsideTx,
  assertSubmissionWritableInsideTx,
  hydrateHomeworkSummary,
  hydrateQuestion,
  hydrateSubmissionPayload,
  isAutoGradedQuestion,
  logHomeworkEvent,
  recalculateSubmissionScoresInsideTx,
  upsertAnswerInsideTx,
  validateManualScore,
} from './submissions.mjs';

export function hasAssignedGradingItem(userId, submissionId, questionId) {
  return Boolean(
    db
      .prepare(`
        SELECT 1
        FROM homework_grading_assignment_items i
        JOIN homework_grading_assignments a ON a.id = i.assignment_id
        JOIN homework_submissions s ON s.id = i.submission_id
        WHERE a.assignee_id = ?
          AND a.status <> 'cancelled'
          AND s.status = 'submitted'
          AND s.review_status = 'approved'
          AND i.submission_id = ?
          AND i.question_id = ?
        LIMIT 1
      `)
      .get(userId, submissionId, questionId),
  );
}

export function hasAnyAssignedHomeworkTask(userId, homeworkId) {
  return Boolean(
    db
      .prepare(`
        SELECT 1
        FROM homework_grading_assignments
        WHERE assignee_id = ? AND homework_id = ? AND status <> 'cancelled'
        LIMIT 1
      `)
      .get(userId, homeworkId),
  );
}

export function cancelHomeworkTasksInsideTx(homeworkId) {
  const rows = db
    .prepare('SELECT id, task_id FROM homework_grading_assignments WHERE homework_id=?')
    .all(homeworkId);
  for (const r of rows) {
    if (r.task_id) cancelHomeworkGradingTaskInsideTx({ taskId: r.task_id });
    db.prepare("UPDATE user_notifications SET link_url='/homework/' WHERE link_url=?").run(
      `/homework/#/grading-task/${encodeURIComponent(r.id)}`,
    );
  }
  const enc = encodeURIComponent(homeworkId);
  db.prepare("UPDATE user_notifications SET link_url='/homework/' WHERE link_url IN (?, ?, ?, ?)").run(
    `/homework/#/work/${enc}`,
    `/homework/#/approval/${enc}`,
    `/homework/#/grading/${enc}`,
    `/homework/#/stats/${enc}`,
  );
}

export function finalizeAssignmentCompletionInsideTx(
  assignmentRow,
  hwRow,
  actorId,
  totalItems,
  at = now(),
) {
  const wasCompleted = assignmentRow.status === 'completed';
  db.prepare(
    "UPDATE homework_grading_assignments SET status='completed', completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?",
  ).run(at, at, assignmentRow.id);
  syncHomeworkGradingTaskInsideTx({ taskId: assignmentRow.task_id, actorId, completed: true, at });
  if (!wasCompleted) {
    const actorName = displayNameOf(actorId);
    createNotification({
      recipients: [assignmentRow.assigned_by],
      category: 'task',
      eventType: 'homework_grading_completed',
      title: `作业批改任务已完成：${assignmentRow.title}`,
      body: `${actorName} 已完成《${hwRow.title}》的作业批改任务（共 ${totalItems} 项），关联任务已自动结单。`,
      linkUrl: `/homework/#/grading/${encodeURIComponent(hwRow.id)}`,
      actor: actorId,
      excludeActor: false,
      meta: {
        homeworkId: hwRow.id,
        assignmentId: assignmentRow.id,
        taskNumber: assignmentRow.task_number,
      },
      at,
    });
  }
}

export function reconcileOpenAssignmentsAfterPruneInsideTx(
  assignmentIds,
  hwRow,
  actorId,
  cancelReason,
  at = now(),
) {
  for (const aid of assignmentIds) {
    const a = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(aid);
    if (!a || a.status !== 'open') continue;
    const stats = db
      .prepare(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
        FROM homework_grading_assignment_items WHERE assignment_id=?
      `)
      .get(aid);
    const total = Number(stats?.total || 0);
    const remaining = Number(stats?.remaining || 0);
    if (total === 0) {
      db.prepare("UPDATE homework_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(
        at,
        aid,
      );
      cancelHomeworkGradingTaskInsideTx({ taskId: a.task_id });
      createNotification({
        recipients: [a.assignee_id],
        category: 'task',
        eventType: 'homework_grading_cancelled',
        title: `作业批改任务已自动撤回：${a.title}`,
        body: `${cancelReason}，关联作业批改任务已取消。`,
        linkUrl: '/homework/',
        actor: actorId,
        excludeActor: false,
        meta: { homeworkId: hwRow.id, assignmentId: aid },
        at,
      });
    } else if (remaining === 0) {
      finalizeAssignmentCompletionInsideTx(a, hwRow, actorId, total, at);
    }
  }
}

export function pruneOpenAssignmentsForSubmissionInsideTx(
  submissionId,
  hwRow,
  actorId,
  reasonText,
  at = now(),
) {
  const affected = db
    .prepare(`
      SELECT DISTINCT i.assignment_id
      FROM homework_grading_assignment_items i
      JOIN homework_grading_assignments a ON a.id = i.assignment_id
      WHERE a.status = 'open' AND i.submission_id = ?
    `)
    .all(submissionId)
    .map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare(
    'DELETE FROM homework_grading_assignment_items WHERE assignment_id=? AND submission_id=?',
  );
  for (const aid of affected) delStmt.run(aid, submissionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, hwRow, actorId, reasonText, at);
}

export function pruneOpenAssignmentsForQuestionInsideTx(questionId, hwRow, actorId, at = now()) {
  const affected = db
    .prepare(`
      SELECT DISTINCT i.assignment_id
      FROM homework_grading_assignment_items i
      JOIN homework_grading_assignments a ON a.id = i.assignment_id
      WHERE a.status = 'open' AND i.question_id = ?
    `)
    .all(questionId)
    .map((r) => r.assignment_id);
  if (!affected.length) return;
  const delStmt = db.prepare(
    'DELETE FROM homework_grading_assignment_items WHERE assignment_id=? AND question_id=?',
  );
  for (const aid of affected) delStmt.run(aid, questionId);
  reconcileOpenAssignmentsAfterPruneInsideTx(affected, hwRow, actorId, '原分配作业题目已被删除', at);
}

export function syncSubmissionGradingCompletionInsideTx(submissionId, hwRow, actorId, at = now()) {
  const curSub = db
    .prepare('SELECT id, user_id, status, review_status, grading_status FROM homework_submissions WHERE id=?')
    .get(submissionId);
  if (!curSub) return;
  recalculateSubmissionScoresInsideTx(submissionId, hwRow.id);
  if (curSub.status !== 'submitted' || curSub.review_status !== 'approved') return;

  const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(hwRow.id);
  const answers = db
    .prepare('SELECT question_id, manual_score FROM homework_answers WHERE submission_id=?')
    .all(submissionId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const manualQuestions = questions.filter((q) => !isAutoGradedQuestion(q));
  const allManualScored = manualQuestions.every((q) => {
    const a = ansMap.get(q.id);
    return Boolean(a && a.manual_score !== null && a.manual_score !== undefined);
  });
  const ungradedOpenItems = Number(
    db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM homework_grading_assignment_items i
        JOIN homework_grading_assignments a ON a.id = i.assignment_id
        WHERE i.submission_id = ? AND a.status <> 'cancelled' AND i.graded_at IS NULL
      `)
      .get(submissionId)?.cnt || 0,
  );

  if (allManualScored && ungradedOpenItems === 0) {
    const wasGraded = curSub.grading_status === 'graded';
    db.prepare(`
      UPDATE homework_submissions
      SET grading_status='graded', graded_by=?, graded_at=?, updated_at=?
      WHERE id=?
    `).run(actorId, at, at, submissionId);
    if (!wasGraded && hwRow.show_score_after_grade && curSub.user_id !== actorId) {
      const latest = db.prepare('SELECT total_score FROM homework_submissions WHERE id=?').get(submissionId);
      createNotification({
        recipients: [curSub.user_id],
        category: 'task',
        eventType: 'homework_graded',
        title: `作业已批改：《${hwRow.title}》`,
        body: `你的作业《${hwRow.title}》已完成批改，当前得分 ${roundScore(latest?.total_score || 0)} 分，可点击查看详细评分与评语。`,
        linkUrl: `/homework/#/work/${encodeURIComponent(hwRow.id)}`,
        actor: actorId,
        excludeActor: true,
        meta: { homeworkId: hwRow.id, submissionId },
        at,
      });
    }
  } else {
    db.prepare(`
      UPDATE homework_submissions
      SET grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
      WHERE id=? AND grading_status='graded'
    `).run(at, submissionId);
  }
}

export function hydrateGradingAssignmentSummary(row) {
  const items = db
    .prepare(`
      SELECT i.submission_id, i.question_id, i.graded_at,
             s.user_id AS student_id,
             q.title AS question_title, q.sort_order AS question_sort
      FROM homework_grading_assignment_items i
      JOIN homework_submissions s ON s.id = i.submission_id
      JOIN homework_questions q ON q.id = i.question_id
      WHERE i.assignment_id = ?
      ORDER BY q.sort_order ASC, s.submitted_at ASC
    `)
    .all(row.id);

  const submissionIds = [];
  const subSet = new Set();
  const questionIds = [];
  const qSet = new Set();
  const studentNames = [];
  const questionTitles = [];
  let completedCount = 0;

  for (const it of items) {
    if (it.graded_at) completedCount++;
    if (!subSet.has(it.submission_id)) {
      subSet.add(it.submission_id);
      submissionIds.push(it.submission_id);
      studentNames.push(displayNameOf(it.student_id));
    }
    if (!qSet.has(it.question_id)) {
      qSet.add(it.question_id);
      questionIds.push(it.question_id);
      questionTitles.push(it.question_title);
    }
  }

  return {
    id: row.id,
    homeworkId: row.homework_id,
    homeworkTitle: row.hw_title || '',
    trackLabel: row.hw_track ? trackLabelFor(row.hw_track, row.hw_team_id || '') : '',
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
    submissionCount: submissionIds.length,
    questionCount: questionIds.length,
    submissionIds,
    questionIds,
    studentNames,
    questionTitles,
    linkUrl: `/homework/#/grading-task/${encodeURIComponent(row.id)}`,
  };
}

export function listMyGradingTasks(user) {
  if (!user?.id) return [];
  const rows = db
    .prepare(`
      SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
      FROM homework_grading_assignments a
      JOIN homeworks h ON h.id = a.homework_id
      WHERE a.assignee_id = ? AND a.status <> 'cancelled'
      ORDER BY (a.status = 'open') DESC, COALESCE(NULLIF(a.due_date, ''), '9999-12-31') ASC, a.created_at DESC
    `)
    .all(user.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

export function listHomeworkGradingAssignments(hwRow) {
  const rows = db
    .prepare(`
      SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
      FROM homework_grading_assignments a
      JOIN homeworks h ON h.id = a.homework_id
      WHERE a.homework_id = ? AND a.status <> 'cancelled'
      ORDER BY (a.status = 'open') DESC, a.created_at DESC
    `)
    .all(hwRow.id);
  return rows.map(hydrateGradingAssignmentSummary);
}

export function hydrateGradingTaskWorkspace(assignmentRow, hwRow, user) {
  const summary = hydrateGradingAssignmentSummary({
    ...assignmentRow,
    hw_title: hwRow.title,
    hw_track: hwRow.track,
    hw_team_id: hwRow.team_id,
  });
  const rawItems = db
    .prepare(`
      SELECT i.submission_id, i.question_id, i.graded_at, i.graded_by
      FROM homework_grading_assignment_items i
      JOIN homework_questions q ON q.id = i.question_id
      JOIN homework_submissions s ON s.id = i.submission_id
      WHERE i.assignment_id = ?
      ORDER BY q.sort_order ASC, s.submitted_at ASC
    `)
    .all(assignmentRow.id);

  const subIds = [...new Set(rawItems.map((r) => r.submission_id))];
  const qIds = [...new Set(rawItems.map((r) => r.question_id))];
  const qMap = new Map();
  for (const qid of qIds) {
    const qRow = db.prepare('SELECT * FROM homework_questions WHERE id=?').get(qid);
    if (!qRow) continue;
    const assets = db
      .prepare('SELECT * FROM homework_assets WHERE question_id=? ORDER BY created_at ASC')
      .all(qid);
    qMap.set(qid, hydrateQuestion(qRow, { graderMode: true, assets }));
  }

  const subMap = new Map();
  for (const sid of subIds) {
    const sRow = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(sid);
    if (sRow) subMap.set(sid, sRow);
  }
  const uMap = userSummaryMap([...subMap.values()].map((s) => s.user_id));

  const items = [];
  for (const r of rawItems) {
    const q = qMap.get(r.question_id);
    const sub = subMap.get(r.submission_id);
    if (!q || !sub) continue;
    const ans = db
      .prepare('SELECT * FROM homework_answers WHERE submission_id=? AND question_id=?')
      .get(sub.id, q.id);
    const files = db
      .prepare(
        'SELECT * FROM homework_submission_files WHERE submission_id=? AND question_id=? ORDER BY created_at ASC',
      )
      .all(sub.id, q.id)
      .map((f) => {
        const fileUrl = `/api/homework/files/${encodeURIComponent(f.id)}`;
        return {
          id: f.id,
          name: f.original_name,
          ext: f.ext,
          sizeBytes: f.size_bytes,
          url: fileUrl,
          ...classifyFileMeta(f.original_name, fileUrl),
          createdAt: f.created_at,
        };
      });
    items.push({
      submissionId: sub.id,
      questionId: q.id,
      student: uMap.get(sub.user_id) || {
        id: sub.user_id,
        username: `user${sub.user_id}`,
        name: displayNameOf(sub.user_id),
        groupNames: [],
      },
      revision: sub.revision,
      isLate: Boolean(sub.is_late),
      submittedAt: sub.submitted_at,
      question: q,
      answer: ans ? parseJson(ans.answer_json, {}, `homework_answers.answer_json(${sub.id}:${q.id})`) : {},
      files,
      manualScore:
        ans && ans.manual_score !== null && ans.manual_score !== undefined
          ? roundScore(ans.manual_score)
          : null,
      graderNote: ans?.grader_note || '',
      itemGradedAt: r.graded_at || null,
      itemGradedByName: r.graded_by ? displayNameOf(r.graded_by) : '',
    });
  }

  return {
    assignment: summary,
    homework: {
      id: hwRow.id,
      title: hwRow.title,
      description: hwRow.description,
      track: hwRow.track,
      trackLabel: trackLabelFor(hwRow.track, hwRow.team_id),
      dueAt: hwRow.due_at || null,
    },
    canGrade:
      assignmentRow.status !== 'cancelled' &&
      (assignmentRow.assignee_id === user.id || canManageHomework(user, hwRow)),
    isManager: canManageHomework(user, hwRow),
    items,
  };
}

export function buildPermissionsSnapshot(user, managedSummaries = null, myGradingTasks = null) {
  const canManageAny = canCreateHomework(user);
  const tasks = myGradingTasks || listMyGradingTasks(user);
  const openGradingTasksCount = tasks.filter((t) => t.status === 'open').length;

  let pendingApprovalTotal = 0;
  let ungradedApprovedTotal = 0;
  if (canManageAny) {
    const list =
      managedSummaries ||
      db
        .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC')
        .all()
        .filter((h) => canManageHomework(user, h))
        .map((h) => hydrateHomeworkSummary(h, user, null));
    for (const s of list) {
      pendingApprovalTotal += Number(s.stats?.pendingApproval || 0);
      ungradedApprovedTotal += Number(s.stats?.ungradedApproved || 0);
    }
  }

  return {
    canCreate: canManageAny,
    canManageAll: canManageAllHomeworks(user),
    canManageAny,
    canAccessPublish: canManageAny,
    canAccessApproval: canManageAny,
    canAccessGrading: canManageAny || tasks.length > 0,
    canAccessStats: canManageAny,
    hasAssignedGradingTasks: tasks.length > 0,
    approvalPendingCount: canManageAny ? pendingApprovalTotal : 0,
    ungradedApprovedTotal: canManageAny ? ungradedApprovedTotal : 0,
    openGradingTasksCount,
    gradingPendingCount: (canManageAny ? ungradedApprovedTotal : 0) + openGradingTasksCount,
    ledTeamIds: userLedOrgTeamIds(user.id),
  };
}

export function submitHomeworkSubmission(user, subRow, hwRow, input = {}) {
  const drafts = input?.drafts && typeof input.drafts === 'object' ? input.drafts : null;
  const at = now();
  const nowMs = Date.now();

  const finalSub = runTx(() => {
    const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
    const cur = assertSubmissionWritableInsideTx(subRow.id, latestHw);
    const dueMs = latestHw.due_at ? Date.parse(latestHw.due_at) : null;
    const isLate = Boolean(dueMs && nowMs > dueMs);
    if (isLate && !latestHw.allow_late) {
      fail(409, '该作业已超过截止时间，且未开放逾期补交。');
    }
    if (drafts) {
      const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(latestHw.id);
      const qById = new Map(questions.map((q) => [q.id, q]));
      for (const [qid, payload] of Object.entries(drafts)) {
        const q = qById.get(qid);
        if (!q) continue;
        upsertAnswerInsideTx(subRow.id, q, payload, at);
      }
    }
    const wasSubmittedBefore = Boolean(cur.submitted_at);
    const nextRevision = wasSubmittedBefore ? Number(cur.revision || 1) + 1 : 1;
    const submitAt = now();
    db.prepare(`
      UPDATE homework_submissions
      SET status='submitted', revision=?, is_late=?, submitted_at=?,
          review_status='pending_approval', review_approved_by=NULL, review_approved_at=NULL, review_note='',
          grading_status='pending', graded_by=NULL, graded_at=NULL, updated_at=?
      WHERE id=?
    `).run(nextRevision, Number(isLate), submitAt, submitAt, cur.id);

    pruneOpenAssignmentsForSubmissionInsideTx(
      cur.id,
      latestHw,
      user.id,
      `${displayNameOf(user.id)} 重新提交了作业`,
      submitAt,
    );
    recalculateSubmissionScoresInsideTx(cur.id, latestHw.id);

    const stuName = displayNameOf(user.id);
    const revLabel =
      nextRevision > 1
        ? `（第 ${nextRevision} 次重交${isLate ? ' · 逾期' : ''}）`
        : isLate
          ? '（逾期补交）'
          : '';
    logHomeworkEvent(cur.id, latestHw.id, user.id, 'submitted', `${stuName} 提交了作业${revLabel}`);

    const boundTeamId = latestHw.team_id || defaultTeamForTrack(latestHw.track);
    const autoApprover = resolveHomeworkAutoApprover({ teamId: boundTeamId });
    if (autoApprover?.user?.id && canManageHomework(autoApprover.user, latestHw)) {
      const autoNote = formatAutoApprovalNote(autoApprover.note, '已按个人自动审批规则通过该作业');
      db.prepare(`
        UPDATE homework_submissions
        SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
        WHERE id=?
      `).run(autoApprover.user.id, submitAt, autoNote, submitAt, cur.id);
      logHomeworkEvent(
        cur.id,
        latestHw.id,
        autoApprover.user.id,
        'review_approved',
        `${displayNameOf(autoApprover.user.id)} 自动审批通过了该作业：${autoNote}`,
      );
      syncSubmissionGradingCompletionInsideTx(cur.id, latestHw, autoApprover.user.id, submitAt);
    } else {
      const recipients = getHomeworkApprovalRecipientIds(latestHw).filter((id) => id !== user.id);
      if (recipients.length) {
        createNotification({
          recipients,
          category: 'task',
          eventType: 'homework_pending_approval',
          title: `待审批作业：${stuName} 已提交《${latestHw.title}》`,
          body: `成员 ${stuName} 已提交作业《${latestHw.title}》${revLabel}，请前往「作业 → 审批」核验通过后再下发批改任务。`,
          linkUrl: `/homework/#/approval/${encodeURIComponent(latestHw.id)}`,
          actor: user,
          excludeActor: true,
          meta: { homeworkId: latestHw.id, submissionId: cur.id, revision: nextRevision, isLate },
          at: submitAt,
        });
      }
    }
    return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
  });

  return hydrateSubmissionPayload(finalSub, hwRow, user, { managerMode: false });
}

export function submitGradingTaskItems(user, assignmentRow, hwRow, input = {}) {
  if (assignmentRow.status === 'cancelled') fail(409, '该批改任务已被撤回，无法继续评分。');
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (!rawItems.length) fail(400, '请提供至少一项批改评分内容。');

  const updatedAssign = runTx(() => {
    const curAssign = db
      .prepare('SELECT * FROM homework_grading_assignments WHERE id=?')
      .get(assignmentRow.id);
    if (!curAssign || curAssign.status === 'cancelled') {
      fail(409, '该批改任务已被撤回，请刷新页面。');
    }
    const assignedRows = db
      .prepare(
        'SELECT submission_id, question_id FROM homework_grading_assignment_items WHERE assignment_id=?',
      )
      .all(curAssign.id);
    const allowedKeys = new Set(assignedRows.map((r) => `${r.submission_id}:${r.question_id}`));
    const qRows = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(hwRow.id);
    const qMap = new Map(qRows.map((q) => [q.id, q]));
    const at = now();

    const upsertAnswer = db.prepare(`
      INSERT INTO homework_answers(submission_id, question_id, answer_json, manual_score, grader_note, graded_by, graded_at, updated_at)
      VALUES(?, ?, '{}', ?, ?, ?, ?, ?)
      ON CONFLICT(submission_id, question_id) DO UPDATE SET
        manual_score = excluded.manual_score,
        grader_note = excluded.grader_note,
        graded_by = excluded.graded_by,
        graded_at = excluded.graded_at,
        updated_at = excluded.updated_at
    `);
    const markItem = db.prepare(`
      UPDATE homework_grading_assignment_items
      SET graded_at=?, graded_by=?
      WHERE assignment_id=? AND submission_id=? AND question_id=?
    `);

    const touchedSubs = new Set();
    for (const it of rawItems) {
      const sid = String(it?.submissionId || '').trim();
      const qid = String(it?.questionId || '').trim();
      if (!allowedKeys.has(`${sid}:${qid}`)) {
        fail(403, '存在未分配给你的作业份数或题目，无权评分。');
      }
      const subCur = db
        .prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?')
        .get(sid, hwRow.id);
      if (!subCur || subCur.status !== 'submitted' || subCur.review_status !== 'approved') {
        fail(409, '存在已被驳回或未审批通过的作业，无法评分。');
      }
      const q = qMap.get(qid);
      if (!q) continue;
      const scoreVal = validateManualScore(it.score, q);
      const noteVal = String(it.note ?? '').trim().slice(0, 1000);
      upsertAnswer.run(
        sid,
        q.id,
        scoreVal,
        noteVal,
        scoreVal !== null ? user.id : null,
        scoreVal !== null ? at : null,
        at,
      );
      markItem.run(
        scoreVal !== null ? at : null,
        scoreVal !== null ? user.id : null,
        curAssign.id,
        sid,
        q.id,
      );
      touchedSubs.add(sid);
    }

    const graderName = displayNameOf(user.id);
    for (const sid of touchedSubs) {
      syncSubmissionGradingCompletionInsideTx(sid, hwRow, user.id, at);
      logHomeworkEvent(sid, hwRow.id, user.id, 'item_graded', `${graderName} 更新了作业批改评分`);
    }

    const stats = db
      .prepare(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
        FROM homework_grading_assignment_items WHERE assignment_id=?
      `)
      .get(curAssign.id);
    const total = Number(stats?.total || 0);
    const remaining = Number(stats?.remaining || 0);
    if (total > 0 && remaining === 0) {
      finalizeAssignmentCompletionInsideTx(curAssign, hwRow, user.id, total, at);
    } else {
      db.prepare(
        "UPDATE homework_grading_assignments SET status='open', completed_at=NULL, updated_at=? WHERE id=?",
      ).run(at, curAssign.id);
      syncHomeworkGradingTaskInsideTx({
        taskId: curAssign.task_id,
        actorId: user.id,
        completed: false,
        at,
      });
    }
    return db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(curAssign.id);
  });

  return hydrateGradingTaskWorkspace(updatedAssign, hwRow, user);
}

export function getHomeworkGradingAssignmentsOverview(user, hwRow) {
  const approvedRows = db
    .prepare(
      "SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' AND review_status='approved' ORDER BY submitted_at ASC",
    )
    .all(hwRow.id);
  const uMap = userSummaryMap(approvedRows.map((r) => r.user_id));
  const qRows = db
    .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
    .all(hwRow.id);
  const existingAssignments = listHomeworkGradingAssignments(hwRow);

  const pairAssignees = {};
  const pairRows = db
    .prepare(`
      SELECT i.submission_id, i.question_id, a.assignee_id, a.status, i.graded_at
      FROM homework_grading_assignment_items i
      JOIN homework_grading_assignments a ON a.id = i.assignment_id
      WHERE a.homework_id = ? AND a.status <> 'cancelled'
    `)
    .all(hwRow.id);
  for (const pr of pairRows) {
    const key = `${pr.submission_id}:${pr.question_id}`;
    if (!pairAssignees[key]) pairAssignees[key] = [];
    pairAssignees[key].push({
      assigneeId: pr.assignee_id,
      assigneeName: displayNameOf(pr.assignee_id),
      graded: Boolean(pr.graded_at),
    });
  }

  return {
    assignments: existingAssignments,
    eligibleGraders: listEligibleGradersForHomework(user, hwRow),
    approvedSubmissions: approvedRows.map((s) => ({
      id: s.id,
      userId: s.user_id,
      student: uMap.get(s.user_id) || {
        id: s.user_id,
        username: `user${s.user_id}`,
        name: displayNameOf(s.user_id),
        groupNames: [],
      },
      revision: s.revision,
      isLate: Boolean(s.is_late),
      submittedAt: s.submitted_at,
      gradingStatus: s.grading_status,
      autoScore: roundScore(s.auto_score),
      manualScore: roundScore(s.manual_score),
      totalScore: roundScore(s.total_score),
    })),
    questions: qRows.map((q) => ({
      id: q.id,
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

export function createHomeworkGradingAssignment(user, hwRow, input = {}) {
  const assigneeId = Number(input.assigneeId);
  if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
    fail(400, '请选择要下发作业批改任务的成员。');
  }
  const assigneeAcc = getAccountAccess(assigneeId);
  if (!assigneeAcc?.user) fail(404, '所选批改人账号不存在。');
  if (!isReachableAccount(assigneeAcc)) fail(400, '所选账号不可作为作业批改任务执行人。');

  const eligible = listEligibleGradersForHomework(user, hwRow);
  if (!eligible.some((g) => g.id === assigneeId)) {
    fail(403, '组长只能将作业批改任务下发给本组成员，跨组指派需要管理员权限。');
  }

  const mode = ['by_question', 'by_submission', 'mixed'].includes(input.mode) ? input.mode : '';
  if (!mode) fail(400, '请指定批改分配方式（按提交项分配 / 按份分配 / 混合精确指定）。');

  const note = String(input.note || '').trim().slice(0, 1000);
  const priority = ['urgent', 'high', 'medium', 'low'].includes(input.priority)
    ? input.priority
    : 'medium';
  const dueDate = String(input.dueDate || '').trim();
  const dueTime = String(input.dueTime || '23:59').trim();
  const customTitle = String(input.title || '').trim().slice(0, 160);
  const includeAutoGraded = Boolean(input.includeAutoGraded);

  const qRows = db
    .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
    .all(hwRow.id);
  if (!qRows.length) fail(409, '该作业尚未添加任何题目。');
  const qMap = new Map(qRows.map((q) => [q.id, q]));
  const manualDefaultQIds = qRows.filter((q) => !isAutoGradedQuestion(q)).map((q) => q.id);

  const createdSummary = runTx(() => {
    const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
    const allSubs = db
      .prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY submitted_at ASC')
      .all(latestHw.id);
    const subMap = new Map(allSubs.map((s) => [s.id, s]));
    const approvedSubs = allSubs.filter(
      (s) => s.status === 'submitted' && s.review_status === 'approved',
    );

    const assertApprovedSub = (sid) => {
      const s = subMap.get(sid);
      if (!s) fail(404, '所选作业提交不存在。');
      if (s.status !== 'submitted') fail(409, '所选作业尚未提交，无法下发批改任务。');
      if (s.review_status !== 'approved') {
        fail(409, '存在尚未通过组长审批的作业，请先在「审批」页通过后再下发批改任务。');
      }
      return s;
    };

    const rawSubIds = Array.isArray(input.submissionIds)
      ? [...new Set(input.submissionIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    const rawQuestionIds = Array.isArray(input.questionIds)
      ? [...new Set(input.questionIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    const rawPairs = Array.isArray(input.pairs) ? input.pairs : [];

    const resolvedPairs = [];
    const pairSet = new Set();
    const addPair = (sid, qid) => {
      const key = `${sid}:${qid}`;
      if (pairSet.has(key)) return;
      pairSet.add(key);
      resolvedPairs.push({ submissionId: sid, questionId: qid });
    };

    if (rawPairs.length > 0) {
      for (const p of rawPairs) {
        const sid = String(p?.submissionId || '').trim();
        const qid = String(p?.questionId || '').trim();
        assertApprovedSub(sid);
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
        addPair(sid, qid);
      }
    } else if (mode === 'by_question') {
      if (!rawQuestionIds.length) fail(400, '按提交项分配时请至少选择一个文件提交项。');
      for (const qid of rawQuestionIds) {
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
      }
      const targetSubs = rawSubIds.length ? rawSubIds.map(assertApprovedSub) : approvedSubs;
      if (!targetSubs.length) fail(409, '当前暂无已审批通过的作业，请先审批后再下发批改任务。');
      for (const s of targetSubs) {
        for (const qid of rawQuestionIds) addPair(s.id, qid);
      }
    } else if (mode === 'by_submission') {
      if (!rawSubIds.length) fail(400, '按份分配时请至少选择一份已审批作业。');
      const targetSubs = rawSubIds.map(assertApprovedSub);
      let targetQIds = [];
      if (rawQuestionIds.length) {
        for (const qid of rawQuestionIds) {
          if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
        }
        targetQIds = rawQuestionIds;
      } else if (includeAutoGraded || !manualDefaultQIds.length) {
        targetQIds = qRows.map((q) => q.id);
      } else {
        targetQIds = manualDefaultQIds;
      }
      for (const s of targetSubs) {
        for (const qid of targetQIds) addPair(s.id, qid);
      }
    } else {
      if (!rawSubIds.length || !rawQuestionIds.length) {
        fail(400, '混合指定模式请同时选择提交份数与题目，或直接勾选具体的「成员 × 题目」单元格。');
      }
      const targetSubs = rawSubIds.map(assertApprovedSub);
      for (const qid of rawQuestionIds) {
        if (!qMap.has(qid)) fail(404, '所选题目不存在于该作业中。');
      }
      for (const s of targetSubs) {
        for (const qid of rawQuestionIds) addPair(s.id, qid);
      }
    }

    if (!resolvedPairs.length) fail(400, '未解析出任何有效的批改评分项。');
    if (resolvedPairs.length > 2000) fail(400, '单次下发的批改项不能超过 2000 项，请拆分派发。');

    const assigneeCanManage = canManageHomework(assigneeAcc.user, latestHw);
    if (!assigneeCanManage) {
      const selfPair = resolvedPairs.find((p) => subMap.get(p.submissionId)?.user_id === assigneeId);
      if (selfPair) {
        fail(
          400,
          '为保证批改公正，不能将本人提交的作业分配给本人批改（请改用「混合精确指定」排除本人作业或更换批改人）。',
        );
      }
    }

    const existingPairStmt = db.prepare(`
      SELECT a.assignee_id
      FROM homework_grading_assignment_items i
      JOIN homework_grading_assignments a ON a.id = i.assignment_id
      WHERE a.homework_id = ? AND a.status <> 'cancelled' AND i.submission_id = ? AND i.question_id = ?
      LIMIT 1
    `);
    for (const p of resolvedPairs) {
      const conflict = existingPairStmt.get(latestHw.id, p.submissionId, p.questionId);
      if (conflict) {
        const stuName = displayNameOf(subMap.get(p.submissionId).user_id);
        const qTitle = qMap.get(p.questionId).title;
        fail(
          409,
          `「${stuName} - ${qTitle}」已分配给 ${displayNameOf(conflict.assignee_id)} 批改，请先撤回原任务或在混合模式中取消勾选该项。`,
        );
      }
    }

    const uniqueSubIds = [...new Set(resolvedPairs.map((p) => p.submissionId))];
    const uniqueQIds = [...new Set(resolvedPairs.map((p) => p.questionId))];
    const modeLabel = GRADING_MODE_LABELS[mode] || mode;
    const scopeText =
      mode === 'by_question'
        ? `${uniqueQIds.length} 道题 / ${uniqueSubIds.length} 份作业`
        : mode === 'by_submission'
          ? `${uniqueSubIds.length} 份作业（${uniqueQIds.length} 道题）`
          : `${uniqueSubIds.length} 份 × ${uniqueQIds.length} 题，共 ${resolvedPairs.length} 项`;
    const finalTitle = customTitle || `[批改] ${latestHw.title}（${scopeText}）`.slice(0, 160);
    const taskDescription = [
      `作业名称：${latestHw.title}`,
      `分配方式：${modeLabel}（涉及 ${uniqueSubIds.length} 份作业、${uniqueQIds.length} 道题目，共 ${resolvedPairs.length} 个评分项）`,
      '请点击「前往作业批改工作台」查看分配给你的具体作业内容与组长备注，全部批改完成后本任务单将自动结单。',
    ].join('\n');

    const assignmentId = randomUUID();
    const at = now();
    const linkUrl = `/homework/#/grading-task/${encodeURIComponent(assignmentId)}`;
    const taskInfo = createHomeworkGradingTaskInsideTx({
      teamId: latestHw.team_id || defaultTeamForTrack(latestHw.track),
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
      INSERT INTO homework_grading_assignments(
        id, homework_id, assignee_id, assigned_by, mode, title, note,
        priority, due_date, due_time, task_id, task_number, status, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `).run(
      assignmentId,
      latestHw.id,
      assigneeId,
      user.id,
      mode,
      finalTitle,
      note,
      priority,
      taskInfo.dueDate,
      taskInfo.dueTime,
      taskInfo.taskId,
      taskInfo.taskNumber,
      at,
      at,
    );

    const insertItem = db.prepare(`
      INSERT INTO homework_grading_assignment_items(assignment_id, submission_id, question_id)
      VALUES(?, ?, ?)
    `);
    for (const p of resolvedPairs) insertItem.run(assignmentId, p.submissionId, p.questionId);

    const assigneeName = displayNameOf(assigneeId);
    const leaderName = displayNameOf(user.id);
    for (const sid of uniqueSubIds) {
      syncSubmissionGradingCompletionInsideTx(sid, latestHw, user.id, at);
      logHomeworkEvent(
        sid,
        latestHw.id,
        user.id,
        'grading_assigned',
        `${leaderName} 将作业批改任务（${modeLabel}）指派给 ${assigneeName}（任务 #${taskInfo.taskNumber}）`,
      );
    }

    createNotification({
      recipients: [assigneeId],
      category: 'task',
      eventType: 'homework_grading_assigned',
      title: `你收到新的作业批改任务：${finalTitle}`,
      body: `${leaderName} 向你下发了《${latestHw.title}》作业批改任务（${modeLabel}，共 ${resolvedPairs.length} 项，已同步创建任务 #${taskInfo.taskNumber}，DDL：${taskInfo.dueDate} ${taskInfo.dueTime}）。`,
      linkUrl,
      actor: user,
      excludeActor: false,
      meta: { homeworkId: latestHw.id, assignmentId, taskNumber: taskInfo.taskNumber, mode },
      at,
    });

    const row = db
      .prepare(`
        SELECT a.*, h.title AS hw_title, h.track AS hw_track, h.team_id AS hw_team_id
        FROM homework_grading_assignments a
        JOIN homeworks h ON h.id = a.homework_id
        WHERE a.id = ?
      `)
      .get(assignmentId);
    return hydrateGradingAssignmentSummary(row);
  });

  return { assignment: createdSummary };
}

export function cancelHomeworkGradingAssignment(user, hwRow, assignmentId) {
  const existingAssign = db
    .prepare('SELECT * FROM homework_grading_assignments WHERE id=? AND homework_id=?')
    .get(assignmentId, hwRow.id);
  if (!existingAssign) fail(404, '找不到该作业批改任务。');
  runTx(() => {
    const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
    const at = now();
    const coveredSubIds = db
      .prepare('SELECT DISTINCT submission_id FROM homework_grading_assignment_items WHERE assignment_id=?')
      .all(existingAssign.id)
      .map((r) => r.submission_id);
    db.prepare("UPDATE homework_grading_assignments SET status='cancelled', updated_at=? WHERE id=?").run(
      at,
      existingAssign.id,
    );
    cancelHomeworkGradingTaskInsideTx({ taskId: existingAssign.task_id });
    for (const sid of coveredSubIds) {
      syncSubmissionGradingCompletionInsideTx(sid, latestHw, user.id, at);
    }
    createNotification({
      recipients: [existingAssign.assignee_id],
      category: 'task',
      eventType: 'homework_grading_cancelled',
      title: `作业批改任务已撤回：${existingAssign.title}`,
      body: `${displayNameOf(user.id)} 撤回了你负责的《${latestHw.title}》作业批改任务，对应任务单已同步移除。`,
      linkUrl: '/homework/',
      actor: user,
      excludeActor: false,
      meta: { homeworkId: latestHw.id, assignmentId: existingAssign.id },
      at,
    });
  });
  return { ok: true };
}

export function approveHomeworkSubmissionsBatch(user, hwRow, input = {}) {
  const rawIds = Array.isArray(input.submissionIds)
    ? input.submissionIds.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  const note = String(input.note || '').trim().slice(0, 500);
  const approvedIds = runTx(() => {
    const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
    const candidates = rawIds.length
      ? rawIds
          .map((id) =>
            db
              .prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?')
              .get(id, latest.id),
          )
          .filter(Boolean)
      : db
          .prepare(
            "SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' AND review_status IN ('pending_approval','none')",
          )
          .all(latest.id);
    const at = now();
    const approverName = displayNameOf(user.id);
    const done = [];
    for (const s of candidates) {
      if (s.status !== 'submitted') continue;
      if (s.review_status === 'approved') continue;
      db.prepare(`
        UPDATE homework_submissions
        SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
        WHERE id=?
      `).run(user.id, at, note, at, s.id);
      logHomeworkEvent(
        s.id,
        latest.id,
        user.id,
        'review_approved',
        `${approverName} 批量审批通过了该作业${note ? `：${note}` : ''}`,
      );
      syncSubmissionGradingCompletionInsideTx(s.id, latest, user.id, at);
      done.push(s.id);
    }
    return done;
  });
  return { ok: true, approvedCount: approvedIds.length, approvedIds };
}

export function approveHomeworkSubmission(user, hwRow, targetSub, input = {}) {
  if (targetSub.status !== 'submitted') {
    fail(409, '成员尚未提交作业，请在提交后再进行审批。');
  }
  const decision = input.decision === 'rejected' ? 'rejected' : 'approved';
  const note = String(input.note || '').trim().slice(0, 500);
  const updated = runTx(() => {
    const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
    const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
    if (!cur || cur.status !== 'submitted') fail(409, '作业提交状态已变化，请刷新后重试。');
    const at = now();
    db.prepare(`
      UPDATE homework_submissions
      SET review_status=?, review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
      WHERE id=?
    `).run(decision, user.id, at, note, at, cur.id);
    const approverName = displayNameOf(user.id);
    if (decision === 'rejected') {
      pruneOpenAssignmentsForSubmissionInsideTx(
        cur.id,
        latestHw,
        user.id,
        `${approverName} 驳回了该成员作业`,
        at,
      );
      db.prepare(
        "UPDATE homework_submissions SET grading_status='pending', graded_by=NULL, graded_at=NULL WHERE id=?",
      ).run(cur.id);
      logHomeworkEvent(
        cur.id,
        latestHw.id,
        user.id,
        'review_rejected',
        `${approverName} 驳回了该作业${note ? `：${note}` : ''}`,
      );
      if (cur.user_id !== user.id) {
        createNotification({
          recipients: [cur.user_id],
          category: 'task',
          eventType: 'homework_rejected',
          title: `作业被驳回，请修改重交：《${latestHw.title}》`,
          body: `${approverName} 驳回了你提交的作业《${latestHw.title}》${note ? `，原因：${note}` : ''}。${latestHw.allow_resubmit ? '请修改完成后重新提交。' : ''}`,
          linkUrl: `/homework/#/work/${encodeURIComponent(latestHw.id)}`,
          actor: user,
          excludeActor: true,
          meta: { homeworkId: latestHw.id, submissionId: cur.id },
          at,
        });
      }
    } else {
      logHomeworkEvent(
        cur.id,
        latestHw.id,
        user.id,
        'review_approved',
        `${approverName} 审批通过了该作业${note ? `：${note}` : ''}`,
      );
      syncSubmissionGradingCompletionInsideTx(cur.id, latestHw, user.id, at);
    }
    return db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
  });
  return {
    ok: true,
    submission: {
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

export function gradeHomeworkSubmissionByManager(user, hwRow, targetSub, input = {}) {
  if (targetSub.status !== 'submitted') fail(409, '成员尚未提交作业，无法保存批改成绩。');
  const scores = input.scores && typeof input.scores === 'object' ? input.scores : {};
  const notes = input.notes && typeof input.notes === 'object' ? input.notes : {};
  const graderComment = String(input.graderComment ?? targetSub.grader_comment ?? '')
    .trim()
    .slice(0, 2000);
  const markGraded = input.markGraded !== false;

  const updated = runTx(() => {
    const latestHw = assertHomeworkManageableInsideTx(user, hwRow.id);
    const cur = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
    if (!cur || cur.status !== 'submitted') fail(409, '作业提交状态已变更，请刷新后重试。');
    if (cur.review_status !== 'approved') {
      fail(
        409,
        cur.review_status === 'rejected'
          ? '该作业已被驳回，请先在「审批」中通过后再进行批改打分。'
          : '该作业尚未审批通过，请先在「审批」中通过后再进行批改打分。',
      );
    }
    const questions = db.prepare('SELECT * FROM homework_questions WHERE homework_id=?').all(latestHw.id);
    const qMap = new Map(questions.map((q) => [q.id, q]));
    const at = now();

    const upsertScore = db.prepare(`
      INSERT INTO homework_answers(submission_id, question_id, answer_json, manual_score, grader_note, graded_by, graded_at, updated_at)
      VALUES(?, ?, '{}', ?, ?, ?, ?, ?)
      ON CONFLICT(submission_id, question_id) DO UPDATE SET
        manual_score = excluded.manual_score,
        grader_note = excluded.grader_note,
        graded_by = excluded.graded_by,
        graded_at = excluded.graded_at,
        updated_at = excluded.updated_at
    `);
    const syncOpenItemStmt = db.prepare(`
      UPDATE homework_grading_assignment_items
      SET graded_at=?, graded_by=?
      WHERE submission_id=? AND question_id=? AND assignment_id IN (
        SELECT id FROM homework_grading_assignments WHERE homework_id=? AND status='open'
      )
    `);
    for (const [qid, rawScore] of Object.entries(scores)) {
      const q = qMap.get(qid);
      if (!q) continue;
      const scoreVal = validateManualScore(rawScore, q);
      const noteVal = String(notes[qid] ?? '').trim().slice(0, 1000);
      upsertScore.run(
        cur.id,
        q.id,
        scoreVal,
        noteVal,
        scoreVal !== null ? user.id : null,
        scoreVal !== null ? at : null,
        at,
      );
      if (scoreVal !== null) syncOpenItemStmt.run(at, user.id, cur.id, q.id, latestHw.id);
    }
    for (const [qid, rawNote] of Object.entries(notes)) {
      if (Object.hasOwn(scores, qid)) continue;
      const q = qMap.get(qid);
      if (!q) continue;
      db.prepare('UPDATE homework_answers SET grader_note=?, updated_at=? WHERE submission_id=? AND question_id=?').run(
        String(rawNote ?? '').trim().slice(0, 1000),
        at,
        cur.id,
        q.id,
      );
    }

    const affectedOpenAssigns = db
      .prepare(`
        SELECT DISTINCT a.id
        FROM homework_grading_assignments a
        JOIN homework_grading_assignment_items i ON i.assignment_id = a.id
        WHERE a.homework_id = ? AND a.status = 'open' AND i.submission_id = ?
      `)
      .all(latestHw.id, cur.id)
      .map((r) => r.id);
    if (markGraded && affectedOpenAssigns.length) {
      db.prepare(`
        UPDATE homework_grading_assignment_items
        SET graded_at = COALESCE(graded_at, ?), graded_by = COALESCE(graded_by, ?)
        WHERE submission_id = ? AND assignment_id IN (
          SELECT id FROM homework_grading_assignments WHERE homework_id = ? AND status = 'open'
        )
      `).run(at, user.id, cur.id, latestHw.id);
    }
    for (const aid of affectedOpenAssigns) {
      const aRow = db.prepare('SELECT * FROM homework_grading_assignments WHERE id=?').get(aid);
      if (!aRow || aRow.status !== 'open') continue;
      const st = db
        .prepare(`
          SELECT COUNT(*) AS total, SUM(CASE WHEN graded_at IS NULL THEN 1 ELSE 0 END) AS remaining
          FROM homework_grading_assignment_items WHERE assignment_id=?
        `)
        .get(aid);
      if (Number(st?.total || 0) > 0 && Number(st?.remaining || 0) === 0) {
        finalizeAssignmentCompletionInsideTx(aRow, latestHw, user.id, Number(st.total), at);
      }
    }

    const wasGraded = cur.grading_status === 'graded';
    recalculateSubmissionScoresInsideTx(cur.id, latestHw.id);
    db.prepare(`
      UPDATE homework_submissions
      SET grading_status=?, graded_by=?, graded_at=?, grader_comment=?, updated_at=?
      WHERE id=?
    `).run(
      markGraded ? 'graded' : 'pending',
      markGraded ? user.id : null,
      markGraded ? at : null,
      graderComment,
      at,
      cur.id,
    );
    logHomeworkEvent(cur.id, latestHw.id, user.id, 'graded', `${displayNameOf(user.id)} 更新了作业批改评分`);
    const fresh = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(cur.id);
    if (markGraded && !wasGraded && latestHw.show_score_after_grade && fresh.user_id !== user.id) {
      createNotification({
        recipients: [fresh.user_id],
        category: 'task',
        eventType: 'homework_graded',
        title: `作业已批改：《${latestHw.title}》`,
        body: `${displayNameOf(user.id)} 完成了你提交的作业《${latestHw.title}》批改，得分 ${roundScore(fresh.total_score)} 分${graderComment ? `，评语：${graderComment.slice(0, 80)}` : ''}。`,
        linkUrl: `/homework/#/work/${encodeURIComponent(latestHw.id)}`,
        actor: user,
        excludeActor: true,
        meta: { homeworkId: latestHw.id, submissionId: fresh.id },
        at,
      });
    }
    return fresh;
  });
  return hydrateSubmissionPayload(updated, hwRow, user, { managerMode: true });
}

let autoApprovalRegistered = false;

/**
 * @brief      幂等注册作业提交自动审批处理器。
 */
export function registerHomeworkAutoApprovalHandler() {
  if (autoApprovalRegistered) return;
  registerAutoApprovalHandler('homework_submission', {
    applyPending: (approver, scopeId, customNote) =>
      runTx(() => {
        const rows = db
          .prepare(`
            SELECT id, homework_id, review_status
            FROM homework_submissions
            WHERE status = 'submitted' AND review_status IN ('pending_approval', 'none')
            ORDER BY submitted_at ASC, id ASC
          `)
          .all();
        const hwCache = new Map();
        const at = now();
        const approverName = displayNameOf(approver.id);
        const autoNote = formatAutoApprovalNote(customNote, '已按个人自动审批规则通过该作业');
        const updateStmt = db.prepare(`
          UPDATE homework_submissions
          SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
          WHERE id=?
        `);
        let approvedCount = 0;
        let skippedCount = 0;
        for (const row of rows) {
          let hwRow = hwCache.get(row.homework_id);
          if (!hwRow) {
            hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(row.homework_id);
            if (hwRow) hwCache.set(row.homework_id, hwRow);
          }
          if (!hwRow) continue;
          const boundTeamId = hwRow.team_id || defaultTeamForTrack(hwRow.track);
          if (scopeId !== '*' && boundTeamId !== scopeId) continue;
          if (!canManageHomework(approver, hwRow)) {
            skippedCount++;
            continue;
          }
          updateStmt.run(approver.id, at, autoNote, at, row.id);
          logHomeworkEvent(
            row.id,
            hwRow.id,
            approver.id,
            'review_approved',
            `${approverName} 自动审批通过了该作业：${autoNote}`,
          );
          syncSubmissionGradingCompletionInsideTx(row.id, hwRow, approver.id, at);
          approvedCount++;
        }
        return { approvedCount, skippedCount };
      }),
  });
  autoApprovalRegistered = true;
}
