/**
 * @file       attempts.mjs
 * @brief      作答状态机、草稿保存与交卷、超时自动收卷扫描（sweepExpiredActiveAttempts）、考试与题目创建及数据投影。
 */

import { randomUUID } from 'node:crypto';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { createNotification } from '../notifications.mjs';
import { formatAutoApprovalNote, resolveExamAutoApprover } from '../auto-approval.mjs';
import { userLedOrgTeamIds } from '../org-duties.mjs';
import { judgeCode, normalizeLanguage } from '../exam-runner.mjs';
import { isScaffoldCodeAnswered } from '../exam-scaffold.mjs';
import { QUESTION_TYPES, REVIEW_STATUS_LABELS, TRACK_PRESETS } from './schema.mjs';
import {
  addMinutesIso,
  canManageAllExams,
  canManageExam,
  canTakeExam,
  capDeadlineIso,
  computeExamEntryState,
  defaultTeamForTrack,
  displayNameOf,
  getExamApprovalRecipientIds,
  normalizeExamEntryWindow,
  parseJson,
  roundScore,
  trackLabelFor,
  userSummaryMap,
} from './access.mjs';
import {
  computeCodeScore,
  computeCodeSubmissionHash,
  gradeObjectiveQuestion,
  hydrateQuestion,
  isAutoGradedQuestion,
  normalizeQuestionConfig,
  sanitizeCodeResultForCandidate,
  validateCodeScaffold,
} from './questions.mjs';

export function logExamEvent(attemptId, examId, userId, phase, eventType, detail = '') {
  db.prepare(`
    INSERT INTO exam_events(attempt_id, exam_id, user_id, phase, event_type, detail, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `).run(attemptId, examId, userId, phase, eventType, String(detail || '').slice(0, 500), now());
}

export function notifyExamPendingApprovalInsideTx(examRow, attemptId, candidateId, reasonNote = '', at = now()) {
  const boundTeamId = examRow.team_id || defaultTeamForTrack(examRow.track);
  const autoApprover = resolveExamAutoApprover({ teamId: boundTeamId });
  if (autoApprover?.user?.id && canManageExam(autoApprover.user, examRow)) {
    const cur = db.prepare('SELECT id, status, review_status FROM exam_attempts WHERE id=?').get(attemptId);
    if (cur && (cur.review_status === 'pending_approval' || cur.review_status === 'none')) {
      const autoNote = formatAutoApprovalNote(autoApprover.note, '已按个人自动审批规则通过该考卷');
      db.prepare(`
        UPDATE exam_attempts
        SET review_status='approved', review_approved_by=?, review_approved_at=?, review_note=?, updated_at=?
        WHERE id=?
      `).run(autoApprover.user.id, at, autoNote, at, cur.id);
      logExamEvent(
        cur.id,
        examRow.id,
        autoApprover.user.id,
        cur.status,
        'review_approved',
        `${displayNameOf(autoApprover.user.id)} 自动审批通过了该考卷：${autoNote}`,
      );
      return;
    }
  }
  const recipients = getExamApprovalRecipientIds(examRow);
  if (!recipients.length) return;
  const candidateName = displayNameOf(candidateId);
  const detail = reasonNote ? `（${reasonNote}）` : '';
  createNotification({
    recipients,
    category: 'task',
    eventType: 'exam_pending_approval',
    title: `待审批考卷：${candidateName} 已完成《${examRow.title}》`,
    body: `考生 ${candidateName} 已交卷${detail}，请组长前往考卷审批页核验考卷，审批通过后再前往阅卷中心下发任务。`,
    linkUrl: `/exams/#/approval/${encodeURIComponent(examRow.id)}`,
    actor: candidateId,
    excludeActor: false,
    meta: { examId: examRow.id, attemptId },
    at,
  });
}

// Re-validates active flag, stage, freeze state and deadline atomically inside a write transaction.
export function assertAttemptWritableInsideTx(attemptId, examRow, requiredSection) {
  const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptId);
  if (!cur || !cur.is_active) {
    fail(409, '该场考卷已被重置或已失效，请刷新页面重新进入。');
  }
  const nowMs = Date.now();
  if (examRow?.entry_end_at && nowMs >= Date.parse(examRow.entry_end_at)) {
    fail(409, '本场考试准入截止时间已到，系统已自动强制收卷。');
  }
  if (cur.status === 'written' && cur.written_deadline_at && nowMs > Date.parse(cur.written_deadline_at)) {
    fail(409, '笔试时间已截止，请刷新页面查看最新状态。');
  }
  if (cur.status === 'practical' && cur.practical_deadline_at && nowMs > Date.parse(cur.practical_deadline_at)) {
    fail(409, '实机时间已截止，考试将自动交卷。');
  }
  if (['submitted', 'terminated_violation'].includes(cur.status)) {
    fail(409, '考试已结束，无法继续修改。');
  }
  if (requiredSection === 'written' && (cur.written_frozen || cur.status !== 'written')) {
    fail(409, '笔试部分已冻结，无法修改笔试答案。');
  }
  if (requiredSection === 'practical' && cur.status !== 'practical') {
    fail(409, '请先完成笔试并进入实机阶段后再操作实机题目。');
  }
  return cur;
}

export function upsertAnswerInsideTx(attemptId, questionRow, payload, at) {
  const nextJson = JSON.stringify(payload ?? {});
  const existing = db
    .prepare('SELECT answer_json, code_result_json, frozen FROM exam_answers WHERE attempt_id=? AND question_id=?')
    .get(attemptId, questionRow.id);
  if (existing?.frozen) return false;

  let keepCodeResult = existing?.code_result_json || null;
  let resetAuto = false;
  if (questionRow.type === 'code') {
    const cfg = parseJson(questionRow.config_json, {}, 'exams.question.config');
    const code = typeof payload?.code === 'string' ? payload.code : '';
    const lang = normalizeLanguage(payload?.language || cfg.allowedLanguages?.[0] || 'c');
    const existingResult = keepCodeResult ? parseJson(keepCodeResult, null, 'exams.answer.code_result') : null;
    const expectedHash = code.trim() && lang ? computeCodeSubmissionHash(lang, code, cfg) : '';
    if (!expectedHash || existingResult?.codeHash !== expectedHash) {
      keepCodeResult = null;
      resetAuto = true;
    }
  }

  if (existing) {
    db.prepare(`
      UPDATE exam_answers
      SET answer_json=?, code_result_json=?, auto_score=CASE WHEN ? THEN 0 ELSE auto_score END, updated_at=?
      WHERE attempt_id=? AND question_id=? AND frozen=0
    `).run(nextJson, keepCodeResult, Number(resetAuto), at, attemptId, questionRow.id);
  } else {
    db.prepare(`
      INSERT INTO exam_answers(attempt_id, question_id, section, answer_json, code_result_json, auto_score, updated_at)
      VALUES(?, ?, ?, ?, ?, 0, ?)
    `).run(attemptId, questionRow.id, questionRow.section, nextJson, keepCodeResult, at);
  }
  return true;
}

export function saveDraftMapInsideTx(attempt, examId, drafts, allowedSection) {
  if (!drafts || typeof drafts !== 'object') return;
  const at = now();
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examId);
  const byId = new Map(questions.map((q) => [q.id, q]));
  for (const [qid, payload] of Object.entries(drafts)) {
    const q = byId.get(qid);
    if (!q) continue;
    if (allowedSection && q.section !== allowedSection) continue;
    if (q.section === 'written' && attempt.written_frozen) continue;
    if (q.type === 'code' && payload && typeof payload === 'object') {
      const cfg = parseJson(q.config_json, {}, 'exams.question.config');
      const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
      const lang = normalizeLanguage(payload.language || allowedLangs[0] || 'c');
      const code = typeof payload.code === 'string' ? payload.code : '';
      if (!lang || !allowedLangs.includes(lang)) continue;
      if (code && !validateCodeScaffold(cfg, lang, code, { allowEmpty: true }).valid) continue;
    }
    upsertAnswerInsideTx(attempt.id, q, payload, at);
  }
}

export function recalculateAttemptScoresInsideTx(attemptId, examId, { markAutoOnlyGraded = false } = {}) {
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=?').all(examId);
  const answers = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attemptId);
  const ansMap = new Map(answers.map((a) => [a.question_id, a]));
  const updateAuto = db.prepare('UPDATE exam_answers SET auto_score=? WHERE attempt_id=? AND question_id=?');

  let autoTotal = 0;
  let manualTotal = 0;
  let hasManualQuestions = false;

  for (const q of questions) {
    const aRow = ansMap.get(q.id);
    const ansObj = aRow ? parseJson(aRow.answer_json, {}, 'exams.answer.payload') : {};
    const codeResult = aRow?.code_result_json ? parseJson(aRow.code_result_json, null, 'exams.answer.code_result') : null;
    const isAuto = isAutoGradedQuestion(q);
    if (!isAuto) hasManualQuestions = true;

    let autoScore = 0;
    if (isAuto) {
      autoScore = gradeObjectiveQuestion(q, ansObj, codeResult);
      if (aRow) {
        updateAuto.run(autoScore, attemptId, q.id);
      }
    }
    if (aRow && aRow.manual_score !== null && aRow.manual_score !== undefined) {
      manualTotal += Number(aRow.manual_score) || 0;
    } else if (isAuto) {
      autoTotal += autoScore;
    }
  }

  autoTotal = roundScore(autoTotal);
  manualTotal = roundScore(manualTotal);
  const total = roundScore(autoTotal + manualTotal);

  const attempt = db.prepare('SELECT grading_status FROM exam_attempts WHERE id=?').get(attemptId);
  const nextGradingStatus = attempt?.grading_status === 'graded'
    ? 'graded'
    : (markAutoOnlyGraded && !hasManualQuestions ? 'graded' : 'pending');

  db.prepare(`
    UPDATE exam_attempts
    SET auto_score=?, manual_score=?, total_score=?, grading_status=?, updated_at=?
    WHERE id=?
  `).run(autoTotal, manualTotal, total, nextGradingStatus, now(), attemptId);

  return { autoScore: autoTotal, manualScore: manualTotal, totalScore: total, gradingStatus: nextGradingStatus };
}

export async function autoJudgeFrozenCodeQuestions(attemptId, examId, sectionFilter) {
  const questions = db.prepare(`
    SELECT * FROM exam_questions
    WHERE exam_id=? AND type='code' ${sectionFilter ? 'AND section=?' : ''}
  `).all(...(sectionFilter ? [examId, sectionFilter] : [examId]));

  let updatedAny = false;
  for (const q of questions) {
    const cfg = parseJson(q.config_json, {}, 'exams.question.config');
    if (!Array.isArray(cfg.testCases) || !cfg.testCases.length) continue;
    const aRow = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=? AND question_id=?').get(attemptId, q.id);
    if (!aRow) continue;
    const ans = parseJson(aRow.answer_json, {}, 'exams.answer.payload');
    const code = typeof ans.code === 'string' ? ans.code : '';
    const lang = normalizeLanguage(ans.language || cfg.allowedLanguages?.[0] || 'c');
    const template = typeof cfg.starterCode?.[lang] === 'string' ? cfg.starterCode[lang] : '';
    if (!code.trim() || !lang || !isScaffoldCodeAnswered(template, code)) {
      if (aRow.code_result_json || Number(aRow.auto_score) !== 0) {
        db.prepare('UPDATE exam_answers SET code_result_json=NULL, auto_score=0, updated_at=? WHERE attempt_id=? AND question_id=?')
          .run(now(), attemptId, q.id);
        updatedAny = true;
      }
      continue;
    }
    const existing = aRow.code_result_json ? parseJson(aRow.code_result_json, null, 'exams.answer.code_result') : null;
    const codeHash = computeCodeSubmissionHash(lang, code, cfg);
    const isTransientExisting = ['BUSY', 'UNAVAILABLE'].includes(existing?.status);
    if (existing?.codeHash === codeHash && !isTransientExisting) continue;

    const scaffoldCheck = validateCodeScaffold(cfg, lang, code);
    if (!scaffoldCheck.valid) {
      const invalidPayload = {
        ok: false,
        language: lang,
        status: 'INVALID',
        compiled: false,
        compileOutput: scaffoldCheck.error,
        compileDurationMs: 0,
        passedCount: 0,
        totalCount: cfg.testCases.length,
        cases: [],
        codeHash,
        judgedAt: now(),
      };
      db.prepare(`
        UPDATE exam_answers
        SET code_result_json=?, auto_score=0, updated_at=?
        WHERE attempt_id=? AND question_id=? AND answer_json=?
      `).run(JSON.stringify(invalidPayload), now(), attemptId, q.id, aRow.answer_json);
      updatedAny = true;
      continue;
    }

    const judged = await judgeCode({
      language: lang,
      code,
      testCases: cfg.testCases,
      timeLimitMs: cfg.timeLimitMs,
      memoryLimitMb: cfg.memoryLimitMb,
    });
    const isTransient = !judged.ok && ['BUSY', 'UNAVAILABLE'].includes(judged.status);
    const payload = { ...judged, codeHash: isTransient ? null : codeHash, judgedAt: now() };
    const autoScore = computeCodeScore(q, judged);
    // Only write if the frozen snapshot has not changed since we started judging.
    db.prepare(`
      UPDATE exam_answers
      SET code_result_json=?, auto_score=?, updated_at=?
      WHERE attempt_id=? AND question_id=? AND answer_json=?
    `).run(JSON.stringify(payload), autoScore, now(), attemptId, q.id, aRow.answer_json);
    updatedAny = true;
  }
  return updatedAny;
}

export function reconcileAttemptDeadlines(attempt, exam) {
  if (!attempt || !exam || !attempt.is_active) return attempt;
  const nowMs = Date.now();
  const hardEndMs = exam.entry_end_at ? Date.parse(exam.entry_end_at) : NaN;
  if (
    ['written', 'practical'].includes(attempt.status)
    && Number.isFinite(hardEndMs)
    && nowMs >= hardEndMs
  ) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || !['written', 'practical'].includes(fresh.status)) return fresh;
      const at = now();
      const hardEndIso = new Date(hardEndMs).toISOString();
      const prevPhase = fresh.status;
      db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
      db.prepare(`
        UPDATE exam_attempts
        SET status='submitted',
            review_status='pending_approval',
            written_frozen=1,
            written_submitted_at=COALESCE(written_submitted_at, ?),
            submitted_at=?,
            updated_at=?
        WHERE id=?
      `).run(hardEndIso, hardEndIso, at, fresh.id);
      logExamEvent(fresh.id, exam.id, fresh.user_id, prevPhase, 'auto_submitted_hard_deadline', '到达考试准入窗口结束时刻，系统已强制自动交卷');
      recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
      notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '到达准入截止时刻强制自动交卷', at);
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  if (attempt.status === 'written' && attempt.written_deadline_at && nowMs > Date.parse(attempt.written_deadline_at)) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || fresh.status !== 'written') return fresh;
      const at = now();
      db.prepare("UPDATE exam_answers SET frozen=1 WHERE attempt_id=? AND section='written'").run(fresh.id);
      if (exam.has_practical) {
        // Extend practical deadline deterministically from written_deadline_at so refresh timing never shifts deadlines.
        const practicalStart = fresh.written_deadline_at;
        const practicalDeadline = capDeadlineIso(addMinutesIso(practicalStart, exam.practical_duration_min), exam.entry_end_at);
        if (nowMs > Date.parse(practicalDeadline)) {
          db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
          db.prepare(`
            UPDATE exam_attempts
            SET status='submitted', review_status='pending_approval', written_frozen=1, written_submitted_at=?,
                practical_started_at=?, practical_deadline_at=?, submitted_at=?, updated_at=?
            WHERE id=?
          `).run(practicalStart, practicalStart, practicalDeadline, practicalDeadline, at, fresh.id);
          logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_submitted_timeout', '笔试与实机总时长均已截止，系统已自动交卷');
          recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
          notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '笔试与实机总时长截止自动交卷', at);
        } else {
          db.prepare(`
            UPDATE exam_attempts
            SET status='practical', written_frozen=1, written_submitted_at=?,
                practical_started_at=?, practical_deadline_at=?, updated_at=?
            WHERE id=?
          `).run(practicalStart, practicalStart, practicalDeadline, at, fresh.id);
          logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_written_timeout', '笔试时间到，已自动冻结笔试并进入实机阶段');
          recalculateAttemptScoresInsideTx(fresh.id, exam.id);
        }
      } else {
        db.prepare(`
          UPDATE exam_attempts
          SET status='submitted', review_status='pending_approval', written_frozen=1, written_submitted_at=?, submitted_at=?, updated_at=?
          WHERE id=?
        `).run(fresh.written_deadline_at, fresh.written_deadline_at, at, fresh.id);
        logExamEvent(fresh.id, exam.id, fresh.user_id, 'written', 'auto_submitted_timeout', '笔试时间到，已自动交卷');
        recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
        notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '笔试时间截止自动交卷', at);
      }
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  if (attempt.status === 'practical' && attempt.practical_deadline_at && nowMs > Date.parse(attempt.practical_deadline_at)) {
    return runTx(() => {
      const fresh = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attempt.id);
      if (!fresh || !fresh.is_active || fresh.status !== 'practical') return fresh;
      const at = now();
      db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(fresh.id);
      db.prepare(`
        UPDATE exam_attempts
        SET status='submitted', review_status='pending_approval', written_frozen=1, submitted_at=?, updated_at=?
        WHERE id=?
      `).run(fresh.practical_deadline_at, at, fresh.id);
      logExamEvent(fresh.id, exam.id, fresh.user_id, 'practical', 'auto_submitted_timeout', '实机时间到，系统已自动最终交卷');
      recalculateAttemptScoresInsideTx(fresh.id, exam.id, { markAutoOnlyGraded: true });
      notifyExamPendingApprovalInsideTx(exam, fresh.id, fresh.user_id, '实机时间截止自动交卷', at);
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
  }
  return attempt;
}

function isDatabaseClosedError(err) {
  const msg = String(err?.message || err || '');
  return /database is not open|database is closed/i.test(msg);
}

// Periodically sweep overdue active attempts so leaders receive pending-approval notifications promptly even if nobody visits.
export function sweepExpiredActiveAttempts() {
  try {
    const nowIso = now();
    const rows = db.prepare(`
      SELECT a.*
      FROM exam_attempts a
      JOIN exams e ON e.id = a.exam_id
      WHERE a.is_active = 1 AND (
        (a.status IN ('written', 'practical') AND e.entry_end_at IS NOT NULL AND e.entry_end_at <= ?)
        OR (a.status = 'written' AND a.written_deadline_at IS NOT NULL AND a.written_deadline_at < ?)
        OR (a.status = 'practical' AND a.practical_deadline_at IS NOT NULL AND a.practical_deadline_at < ?)
      )
      LIMIT 50
    `).all(nowIso, nowIso, nowIso);
    if (!rows.length) return;
    const examCache = new Map();
    for (const a of rows) {
      let exam = examCache.get(a.exam_id);
      if (!exam) {
        exam = db.prepare('SELECT * FROM exams WHERE id=?').get(a.exam_id);
        if (exam) examCache.set(a.exam_id, exam);
      }
      if (exam) reconcileAttemptDeadlines(a, exam);
    }
  } catch (err) {
    if (!isDatabaseClosedError(err)) {
      console.error('[exams] deadline sweep failed:', err?.message || err);
    }
  }
}

let deadlineSweepTimer = null;

export function startExamDeadlineSweep(intervalMs = 30_000) {
  if (!deadlineSweepTimer) {
    deadlineSweepTimer = setInterval(sweepExpiredActiveAttempts, intervalMs);
    deadlineSweepTimer.unref?.();
  }
  return () => {
    if (deadlineSweepTimer) {
      clearInterval(deadlineSweepTimer);
      deadlineSweepTimer = null;
    }
  };
}

export async function reconcileAndJudgeAttempt(attempt, exam) {
  const reconciled = reconcileAttemptDeadlines(attempt, exam);
  if (!reconciled) return reconciled;
  const sectionsToJudge = [];
  if (reconciled.written_frozen) sectionsToJudge.push('written');
  if (['submitted', 'terminated_violation'].includes(reconciled.status) && reconciled.practical_started_at) {
    sectionsToJudge.push('practical');
  }
  let judgedAny = false;
  for (const sec of sectionsToJudge) {
    if (await autoJudgeFrozenCodeQuestions(reconciled.id, exam.id, sec)) {
      judgedAny = true;
    }
  }
  if (judgedAny) {
    runTx(() => {
      recalculateAttemptScoresInsideTx(reconciled.id, exam.id, {
        markAutoOnlyGraded: ['submitted', 'terminated_violation'].includes(reconciled.status),
      });
    });
    return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(reconciled.id);
  }
  return reconciled;
}

export function hydrateExamSummary(examRow, user, attemptRow = null) {
  const counts = db.prepare(`
    SELECT section, COUNT(*) AS count, COALESCE(SUM(points), 0) AS points
    FROM exam_questions WHERE exam_id=? GROUP BY section
  `).all(examRow.id);
  const writtenStat = counts.find((c) => c.section === 'written') || { count: 0, points: 0 };
  const practicalStat = counts.find((c) => c.section === 'practical') || { count: 0, points: 0 };
  const attemptStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='written' THEN 1 ELSE 0 END) AS in_written,
      SUM(CASE WHEN status='practical' THEN 1 ELSE 0 END) AS in_practical,
      SUM(CASE WHEN status='submitted' THEN 1 ELSE 0 END) AS submitted,
      SUM(CASE WHEN status='terminated_violation' THEN 1 ELSE 0 END) AS violated,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='pending_approval' THEN 1 ELSE 0 END) AS pending_approval,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='approved' THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND grading_status='pending' THEN 1 ELSE 0 END) AS ungraded,
      SUM(CASE WHEN status IN ('submitted','terminated_violation') AND review_status='approved' AND grading_status='pending' THEN 1 ELSE 0 END) AS ungraded_approved
    FROM exam_attempts WHERE exam_id=? AND is_active=1
  `).get(examRow.id);
  const gradingTaskStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) AS open_count
    FROM exam_grading_assignments WHERE exam_id=? AND status <> 'cancelled'
  `).get(examRow.id);

  const canManage = canManageExam(user, examRow);
  const activeAttempt = attemptRow ? reconcileAttemptDeadlines(attemptRow, examRow) : null;
  let sourcePaperId = '';
  let hasSourcePaper = false;
  if (canManage && examRow.paper_id) {
    const srcPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(examRow.paper_id);
    if (srcPaper && canManageExam(user, srcPaper)) {
      sourcePaperId = srcPaper.id;
      hasSourcePaper = true;
    }
  }

  return {
    id: examRow.id,
    title: examRow.title,
    description: examRow.description,
    teamId: examRow.team_id,
    track: examRow.track,
    trackLabel: trackLabelFor(examRow.track, examRow.team_id),
    scope: examRow.scope,
    status: examRow.status,
    ...(canManage ? { paperId: sourcePaperId, hasSourcePaper } : {}),
    writtenDurationMin: examRow.written_duration_min,
    hasPractical: Boolean(examRow.has_practical),
    practicalDurationMin: examRow.practical_duration_min,
    maxViolations: examRow.max_violations,
    graceMs: examRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(examRow.show_answer_after_grade),
    allowedLanguages: parseJson(examRow.allowed_languages_json, ['c', 'python'], 'exams.allowed_languages'),
    hasEntryWindow: Boolean(examRow.entry_start_at && examRow.entry_end_at),
    entryStartAt: examRow.entry_start_at || null,
    entryEndAt: examRow.entry_end_at || null,
    entryState: computeExamEntryState(examRow),
    writtenCount: Number(writtenStat.count || 0),
    writtenPoints: roundScore(writtenStat.points),
    practicalCount: Number(practicalStat.count || 0),
    practicalPoints: roundScore(practicalStat.points),
    totalPoints: roundScore(Number(writtenStat.points || 0) + Number(practicalStat.points || 0)),
    createdBy: examRow.created_by,
    creatorName: displayNameOf(examRow.created_by),
    createdAt: examRow.created_at,
    updatedAt: examRow.updated_at,
    canManage,
    canTake: canTakeExam(user, examRow),
    stats: canManage ? {
      total: Number(attemptStats?.total || 0),
      inWritten: Number(attemptStats?.in_written || 0),
      inPractical: Number(attemptStats?.in_practical || 0),
      submitted: Number(attemptStats?.submitted || 0),
      violated: Number(attemptStats?.violated || 0),
      pendingApproval: Number(attemptStats?.pending_approval || 0),
      approved: Number(attemptStats?.approved || 0),
      rejected: Number(attemptStats?.rejected || 0),
      ungraded: Number(attemptStats?.ungraded || 0),
      ungradedApproved: Number(attemptStats?.ungraded_approved || 0),
      gradingTasksTotal: Number(gradingTaskStats?.total || 0),
      gradingTasksOpen: Number(gradingTaskStats?.open_count || 0),
    } : undefined,
    myAttempt: activeAttempt ? {
      id: activeAttempt.id,
      status: activeAttempt.status,
      reviewStatus: activeAttempt.review_status || 'none',
      writtenFrozen: Boolean(activeAttempt.written_frozen),
      startedAt: activeAttempt.started_at,
      writtenDeadlineAt: activeAttempt.written_deadline_at ? capDeadlineIso(activeAttempt.written_deadline_at, examRow.entry_end_at) : null,
      writtenSubmittedAt: activeAttempt.written_submitted_at,
      practicalStartedAt: activeAttempt.practical_started_at,
      practicalDeadlineAt: activeAttempt.practical_deadline_at ? capDeadlineIso(activeAttempt.practical_deadline_at, examRow.entry_end_at) : null,
      hardDeadlineAt: examRow.entry_end_at || null,
      submittedAt: activeAttempt.submitted_at,
      violationCount: activeAttempt.violation_count,
      terminatedReason: activeAttempt.terminated_reason,
      gradingStatus: activeAttempt.grading_status,
      // Candidates must never see numeric scores or rankings; managers view them in Scores Summary.
      autoScore: null,
      manualScore: null,
      totalScore: null,
    } : null,
  };
}

export function hydrateAttemptPayload(attemptRow, examRow, viewer, { managerMode = false } = {}) {
  const attempt = reconcileAttemptDeadlines(attemptRow, examRow);
  const revealSolutions = Boolean(
    !managerMode
    && ['submitted', 'terminated_violation'].includes(attempt.status)
    && examRow.show_answer_after_grade
    && attempt.grading_status === 'graded',
  );
  // Strict privacy rule: candidates NEVER see numeric scores or grader comments; ONLY authorized managers in managerMode do.
  const showScores = Boolean(managerMode);

  const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(examRow.id);
  const assetRows = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(examRow.id);
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }

  const writtenQuestions = qRows
    .filter((q) => q.section === 'written')
    .map((q) => hydrateQuestion(q, { managerMode, revealSolutions, assets: assetsByQ.get(q.id) || [] }));

  // Gate practical questions strictly on practical_started_at so written-terminated candidates never see them.
  const canViewPractical = Boolean(managerMode || attempt.practical_started_at);
  const practicalQuestions = canViewPractical
    ? qRows
      .filter((q) => q.section === 'practical')
      .map((q) => hydrateQuestion(q, { managerMode, revealSolutions, assets: assetsByQ.get(q.id) || [] }))
    : [];

  const answerRows = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attempt.id);
  const answers = {};
  for (const a of answerRows) {
    const rawCodeRes = a.code_result_json ? parseJson(a.code_result_json, null, 'exams.answer.code_result') : null;
    answers[a.question_id] = {
      questionId: a.question_id,
      section: a.section,
      answer: parseJson(a.answer_json, {}, 'exams.answer.payload'),
      codeResult: managerMode ? rawCodeRes : sanitizeCodeResultForCandidate(rawCodeRes),
      autoScore: showScores ? roundScore(a.auto_score) : null,
      manualScore: showScores && a.manual_score !== null ? roundScore(a.manual_score) : null,
      graderNote: managerMode ? a.grader_note : '',
      gradedBy: managerMode ? (a.graded_by || null) : null,
      graderName: managerMode && a.graded_by ? displayNameOf(a.graded_by) : '',
      gradedAt: managerMode ? (a.graded_at || null) : null,
      frozen: Boolean(a.frozen || (a.section === 'written' && attempt.written_frozen) || ['submitted', 'terminated_violation'].includes(attempt.status)),
      updatedAt: a.updated_at,
    };
  }

  const fileRows = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? ORDER BY created_at ASC').all(attempt.id);
  const files = fileRows.map((f) => ({
    id: f.id,
    attemptId: f.attempt_id,
    questionId: f.question_id,
    originalName: f.original_name,
    ext: f.ext,
    sizeBytes: f.size_bytes,
    sha256: f.sha256,
    url: `/api/exams/files/${encodeURIComponent(f.id)}`,
    createdAt: f.created_at,
  }));

  const events = managerMode
    ? db.prepare('SELECT id, phase, event_type AS eventType, detail, created_at AS createdAt FROM exam_events WHERE attempt_id=? ORDER BY id ASC').all(attempt.id)
    : db.prepare("SELECT id, phase, event_type AS eventType, detail, created_at AS createdAt FROM exam_events WHERE attempt_id=? AND event_type LIKE 'violation_%' ORDER BY id ASC").all(attempt.id);

  const candidateMap = userSummaryMap([attempt.user_id]);
  const candidate = candidateMap.get(attempt.user_id) || {
    id: attempt.user_id,
    username: `user${attempt.user_id}`,
    name: displayNameOf(attempt.user_id),
  };

  return {
    serverNow: now(),
    exam: hydrateExamSummary(examRow, viewer, attempt),
    attempt: {
      id: attempt.id,
      examId: attempt.exam_id,
      userId: attempt.user_id,
      candidate,
      attemptNumber: attempt.attempt_number,
      isActive: Boolean(attempt.is_active),
      status: attempt.status,
      reviewStatus: attempt.review_status || 'none',
      reviewStatusLabel: REVIEW_STATUS_LABELS[attempt.review_status || 'none'] || '',
      reviewApprovedBy: managerMode ? (attempt.review_approved_by || null) : null,
      reviewApproverName: managerMode && attempt.review_approved_by ? displayNameOf(attempt.review_approved_by) : '',
      reviewApprovedAt: attempt.review_approved_at || null,
      reviewNote: managerMode ? (attempt.review_note || '') : '',
      startedAt: attempt.started_at,
      writtenDeadlineAt: attempt.written_deadline_at ? capDeadlineIso(attempt.written_deadline_at, examRow.entry_end_at) : null,
      writtenSubmittedAt: attempt.written_submitted_at,
      writtenFrozen: Boolean(attempt.written_frozen),
      practicalStartedAt: attempt.practical_started_at,
      practicalDeadlineAt: attempt.practical_deadline_at ? capDeadlineIso(attempt.practical_deadline_at, examRow.entry_end_at) : null,
      hardDeadlineAt: examRow.entry_end_at || null,
      submittedAt: attempt.submitted_at,
      terminatedReason: attempt.terminated_reason,
      violationCount: attempt.violation_count,
      lastHeartbeatAt: attempt.last_heartbeat_at,
      gradingStatus: attempt.grading_status,
      gradedBy: managerMode ? attempt.graded_by : null,
      graderName: managerMode && attempt.graded_by ? displayNameOf(attempt.graded_by) : '',
      gradedAt: managerMode ? attempt.graded_at : null,
      graderComment: managerMode ? attempt.grader_comment : '',
      autoScore: showScores ? roundScore(attempt.auto_score) : null,
      manualScore: showScores ? roundScore(attempt.manual_score) : null,
      totalScore: showScores ? roundScore(attempt.total_score) : null,
    },
    writtenQuestions,
    practicalQuestions,
    practicalQuestionCount: qRows.filter((q) => q.section === 'practical').length,
    answers,
    files,
    events,
  };
}

export function validateExamMetaInput(input, user, existing = null) {
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title || title.length > 160) fail(400, '请输入 1–160 字的考试名称。');
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 4000);
  const track = TRACK_PRESETS.some((t) => t.id === input.track)
    ? input.track
    : (existing?.track || 'all');

  let teamId = input.teamId !== undefined ? String(input.teamId || '').trim() : (existing?.team_id ?? '');
  if (teamId) {
    const teamRow = db.prepare("SELECT id FROM pc_teams WHERE id=? AND id<>''").get(teamId);
    if (!teamRow) fail(400, '所选分组不存在。');
  } else if (!existing && track !== 'all') {
    teamId = defaultTeamForTrack(track);
  }

  if (!canManageAllExams(user)) {
    const led = userLedOrgTeamIds(user.id);
    if (!led.length) fail(403, '只有管理员或各组组长可以创建和管理考试。');
    if (teamId && !led.includes(teamId)) fail(403, '组长只能创建或管理自己负责分组的考试。');
    if (!teamId) teamId = led[0];
  }

  const scope = input.scope === 'team_only' ? 'team_only' : (input.scope === 'all' ? 'all' : (existing?.scope || 'all'));
  if (scope === 'team_only' && !teamId) {
    fail(400, '选择「仅限所绑分组内成员」时必须绑定有效的组织分组。');
  }

  const status = ['draft', 'published', 'archived'].includes(input.status)
    ? input.status
    : (existing?.status || 'draft');
  const writtenDurationMin = Math.min(480, Math.max(1, Math.round(Number(input.writtenDurationMin ?? existing?.written_duration_min ?? 60))));
  const hasPractical = input.hasPractical !== undefined ? Boolean(input.hasPractical) : Boolean(existing ? existing.has_practical : true);
  const practicalDurationMin = hasPractical
    ? Math.min(720, Math.max(1, Math.round(Number(input.practicalDurationMin ?? existing?.practical_duration_min ?? 90))))
    : 0;
  const maxViolations = Math.min(10, Math.max(1, Math.round(Number(input.maxViolations ?? existing?.max_violations ?? 1))));
  const graceMs = Math.min(10000, Math.max(0, Math.round(Number(input.graceMs ?? existing?.grace_ms ?? 0))));
  // Candidate scores are strictly hidden system-wide (managers view scores in Scores Summary).
  const showScoreAfterSubmit = false;
  const showAnswerAfterGrade = input.showAnswerAfterGrade !== undefined
    ? Boolean(input.showAnswerAfterGrade)
    : Boolean(existing ? existing.show_answer_after_grade : false);
  const rawLangs = Array.isArray(input.allowedLanguages)
    ? input.allowedLanguages
    : parseJson(existing?.allowed_languages_json, ['c', 'python'], 'exams.allowed_languages');
  const allowedLanguages = [...new Set(rawLangs.map(normalizeLanguage).filter(Boolean))];
  if (!allowedLanguages.length) allowedLanguages.push('c', 'python');
  const { entryStartAt, entryEndAt } = normalizeExamEntryWindow(input, existing);

  return {
    title,
    description,
    teamId,
    track,
    scope,
    status,
    writtenDurationMin,
    hasPractical: Number(hasPractical),
    practicalDurationMin,
    maxViolations,
    graceMs,
    showScoreAfterSubmit: Number(showScoreAfterSubmit),
    showAnswerAfterGrade: Number(showAnswerAfterGrade),
    allowedLanguagesJson: JSON.stringify(allowedLanguages),
    entryStartAt,
    entryEndAt,
  };
}

export function insertQuestionInsideTx(examId, examTrack, qInput, fallbackSortOrder) {
  const section = qInput.section === 'practical' ? 'practical' : 'written';
  const type = String(qInput.type || '').trim();
  if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
  if (section === 'written' && type === 'file_upload') {
    fail(400, '文件提交题仅支持放在实机阶段（笔试阶段禁止切屏）。');
  }
  const title = String(qInput.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
  const prompt = String(qInput.prompt ?? '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(qInput.points ?? 10))));
  const sortOrder = Number.isFinite(Number(qInput.sortOrder)) ? Math.round(Number(qInput.sortOrder)) : fallbackSortOrder;
  const config = normalizeQuestionConfig(type, qInput.config, examTrack);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO exam_questions(id, exam_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, examId, section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM exam_questions WHERE id=?').get(id);
}

export function createExamWithOptionalQuestions(user, input) {
  const meta = validateExamMetaInput(input, user, null);
  const examId = randomUUID();
  const at = now();
  runTx(() => {
    db.prepare(`
      INSERT INTO exams(
        id, title, description, team_id, track, scope, status,
        written_duration_min, has_practical, practical_duration_min,
        max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
        allowed_languages_json, entry_start_at, entry_end_at, created_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      examId, meta.title, meta.description, meta.teamId, meta.track, meta.scope, meta.status,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, meta.entryStartAt, meta.entryEndAt, user.id, at, at,
    );
    const questions = Array.isArray(input.questions) ? input.questions : [];
    let writtenOrder = 1;
    let practicalOrder = 1;
    for (const q of questions) {
      const order = q?.section === 'practical' ? practicalOrder++ : writtenOrder++;
      insertQuestionInsideTx(examId, meta.track, q, order);
    }
  });
  return db.prepare('SELECT * FROM exams WHERE id=?').get(examId);
}
