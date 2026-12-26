/**
 * @file       service.mjs
 * @brief      在线考试系统核心业务服务（examsService）：统一账号门禁、中心聚合、试卷/考试/题目/作答/审批/阅卷零流直调编排。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { examFilesRoot } from '../config.mjs';
import { runTx } from '../core/tx.mjs';
import {
  BLOCKED_UPLOAD_EXTENSIONS,
  extractFileExt,
  parseMultipartUploadToFile,
} from '../core/upload.mjs';
import { userLedOrgTeamIds } from '../org-duties.mjs';
import { getPublicRunnerCapabilities } from '../exam-runner.mjs';
import {
  FILE_PRESETS,
  MAX_ATTEMPT_FILE_COUNT,
  MAX_ATTEMPT_TOTAL_FILE_BYTES,
  MAX_EXAM_FILE_BYTES,
  MAX_QUESTION_ASSET_BYTES,
  QUESTION_TYPES,
  REVIEW_STATUS_LABELS,
  TRACK_PRESETS,
} from './schema.mjs';
import {
  addMinutesIso,
  assertExamActor,
  canCreateExam,
  canManageAllExams,
  canManageExam,
  canTakeExam,
  capDeadlineIso,
  displayNameOf,
  listCanonicalTeams,
  parseJson,
  roundScore,
  userSummaryMap,
} from './access.mjs';
import {
  hydrateQuestion,
  normalizeQuestionConfig,
} from './questions.mjs';
import {
  assertExamManageableInsideTx,
  createExamWithOptionalQuestions,
  deleteAttemptSubmissionFile,
  executeAttemptCodeAction,
  finishAttemptWrittenStage,
  hydrateAttemptPayload,
  hydrateExamSummary,
  insertQuestionInsideTx,
  loadAttemptContext,
  loadExamOrFail,
  loadManagedExam,
  reconcileAndJudgeAttempt,
  reconcileAttemptDeadlines,
  recordAttemptHeartbeat,
  recordAttemptViolation,
  saveAttemptAnswer,
  startExamAttempt,
  submitExamAttempt,
  uploadAttemptSubmissionFile,
  validateExamMetaInput,
} from './attempts.mjs';
import {
  assertPaperManageableInsideTx,
  buildPaperExportPayload,
  createPaperWithOptionalQuestions,
  deletePaperRecord,
  hydratePaperQuestions,
  hydratePaperSummary,
  insertPaperQuestionInsideTx,
  loadManagedPaper,
  publishExamFromPaper,
  saveExamAsPaper as saveExamAsPaperRecord,
  updatePaperRecord,
} from './papers.mjs';
import {
  approveExamAttemptsBatch,
  approveSingleExamAttempt,
  buildExamGradingAssignmentsOverview,
  cancelExamGradingAssignment,
  cancelExamTasksInsideTx,
  createExamGradingAssignment,
  gradeExamAttemptAsManager,
  hasAssignedGradingItem,
  hasAssignedGradingQuestion,
  hydrateGradingTaskWorkspace,
  listMyGradingTasks,
  pruneOpenAssignmentsForQuestionInsideTx,
  resetExamAttemptAsManager,
  submitGradingTaskGrades,
  syncAttemptGradingCompletionInsideTx,
} from './grading.mjs';

export function buildSearchParams(paramsOrQuery) {
  if (paramsOrQuery instanceof URLSearchParams) return paramsOrQuery;
  const out = new URLSearchParams();
  if (paramsOrQuery && typeof paramsOrQuery === 'object') {
    for (const [k, v] of Object.entries(paramsOrQuery)) {
      if (v !== undefined && v !== null && v !== '') {
        out.set(k, String(v));
      }
    }
  }
  return out;
}

function readOptionString(options, key) {
  if (options instanceof URLSearchParams) return options.get(key) || '';
  if (options && typeof options === 'object' && options[key] !== undefined && options[key] !== null) {
    return String(options[key]);
  }
  return '';
}

function readOptionFlag(options, key) {
  if (typeof options === 'boolean') return options;
  if (options instanceof URLSearchParams) {
    const val = options.get(key);
    return val === '1' || val === 'true';
  }
  if (options && typeof options === 'object') {
    const val = options[key];
    return val === true || val === 1 || val === '1' || val === 'true';
  }
  return false;
}

function buildManagerCenterData(user, { includeManagedExams = true } = {}) {
  const managedExams = [];
  let pendingApprovalTotal = 0;
  let ungradedApprovedTotal = 0;
  const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
  for (const exam of allExams) {
    if (!canManageExam(user, exam)) continue;
    const summary = hydrateExamSummary(exam, user, null);
    pendingApprovalTotal += Number(summary.stats?.pendingApproval || 0);
    ungradedApprovedTotal += Number(summary.stats?.ungradedApproved || 0);
    if (includeManagedExams) managedExams.push(summary);
  }
  const myGradingTasks = listMyGradingTasks(user);
  const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
  return {
    managedExams,
    myGradingTasks,
    permissions: {
      canCreate: true,
      canManageAll: canManageAllExams(user),
      canManageAny: true,
      canAccessAuthor: true,
      canAccessApproval: true,
      canAccessGrading: true,
      canAccessScores: true,
      canAccessReview: true,
      hasAssignedGradingTasks: myGradingTasks.length > 0,
      pendingApprovalTotal,
      ungradedApprovedTotal,
      openGradingTasksCount,
      approvalPendingCount: pendingApprovalTotal,
      gradingPendingCount: ungradedApprovedTotal + openGradingTasksCount,
      reviewPendingCount: pendingApprovalTotal + openGradingTasksCount,
      ledTeamIds: userLedOrgTeamIds(user.id),
    },
  };
}

function loadGradingTaskContext(user, assignmentId) {
  const assignmentRow = db.prepare('SELECT * FROM exam_grading_assignments WHERE id=?').get(assignmentId);
  if (!assignmentRow) fail(404, '找不到该阅卷任务。');
  const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(assignmentRow.exam_id);
  if (!examRow) fail(404, '找不到所属考试。');
  const isAssignee = assignmentRow.assignee_id === user.id;
  const isManager = canManageExam(user, examRow);
  if (!isAssignee && !isManager) fail(403, '无权访问他人的阅卷任务。');
  if (assignmentRow.status === 'cancelled' && !isManager) {
    fail(410, '该阅卷任务已被组长撤回。');
  }
  return { assignmentRow, examRow };
}

function loadManagedAttemptTarget(user, examId, attemptId) {
  const examRow = loadManagedExam(user, examId, '无权执行监考或阅卷操作。');
  const targetAttempt = db.prepare('SELECT * FROM exam_attempts WHERE id=? AND exam_id=?').get(attemptId, examRow.id);
  if (!targetAttempt) fail(404, '找不到该考生记录。');
  return { examRow, targetAttempt };
}

// ---------------------------------------------------------------------------
// Unified Question & Asset Owner Specifications (Exam vs Independent Paper)
// ---------------------------------------------------------------------------
const PAPER_QUESTION_SPEC = {
  ownerTable: 'exam_papers',
  questionTable: 'exam_paper_questions',
  assetTable: 'exam_paper_assets',
  ownerFk: 'paper_id',
  assetSubdir: 'paper-assets',
  assetUrlPrefix: (paperId) => `/api/exams/papers/${encodeURIComponent(paperId)}/assets`,
  insertQuestion: insertPaperQuestionInsideTx,
  touchOwnerOnAssetChange: true,
  messages: {
    editQuestion: '只有管理员或本组组长可以管理该试卷。',
    reorderQuestions: '只有管理员或本组组长可以管理该试卷。',
    uploadAsset: '只有管理员或本组组长可以管理该试卷。',
    deleteAsset: '只有管理员或本组组长可以管理该试卷。',
  },
  loadOwnerForManage: (user, paperId) => loadManagedPaper(user, paperId),
  recheckOwnerInsideTx: (user, paperId) => assertPaperManageableInsideTx(user, paperId),
  authorizeAssetDownload: (user, paperId, assetId) => {
    const paperRow = loadManagedPaper(user, paperId);
    const assetRow = db.prepare('SELECT * FROM exam_paper_assets WHERE id=? AND paper_id=?').get(assetId, paperRow.id);
    if (!assetRow) fail(404, '找不到题目参考附件。');
    return assetRow;
  },
};

const EXAM_QUESTION_SPEC = {
  ownerTable: 'exams',
  questionTable: 'exam_questions',
  assetTable: 'exam_question_assets',
  ownerFk: 'exam_id',
  assetSubdir: 'assets',
  assetUrlPrefix: (examId) => `/api/exams/${encodeURIComponent(examId)}/assets`,
  insertQuestion: insertQuestionInsideTx,
  touchOwnerOnAssetChange: false,
  messages: {
    editQuestion: '无权编辑该考试题目。',
    reorderQuestions: '无权调整题目顺序。',
    uploadAsset: '无权上传题目参考附件。',
    deleteAsset: '无权删除题目参考附件。',
  },
  loadOwnerForManage: (user, examId, msg) => loadManagedExam(user, examId, msg),
  recheckOwnerInsideTx: (user, examId, msg) => assertExamManageableInsideTx(user, examId, msg),
  authorizeAssetDownload: (user, examId, assetId) => {
    const examRow = loadExamOrFail(examId);
    const isManager = canManageExam(user, examRow);
    const assetRow = db.prepare('SELECT * FROM exam_question_assets WHERE id=? AND exam_id=?').get(assetId, examRow.id);
    if (!assetRow) fail(404, '找不到题目参考附件。');
    const isAssignedGrader = !isManager && hasAssignedGradingQuestion(user.id, examRow.id, assetRow.question_id);
    if (!isManager && !isAssignedGrader) {
      const myAttempt = db
        .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1')
        .get(examRow.id, user.id);
      const q = db.prepare('SELECT section FROM exam_questions WHERE id=?').get(assetRow.question_id);
      if (!myAttempt || !q) fail(403, '请先开考后再下载题目素材。');
      const reconciled = reconcileAttemptDeadlines(myAttempt, examRow);
      if (q.section === 'practical' && !reconciled.practical_started_at) {
        fail(403, '请完成笔试进入实机阶段后再下载实机素材。');
      }
    }
    return assetRow;
  },
  collectExtraDeleteFiles: (questionId) =>
    db.prepare('SELECT storage_name FROM exam_submission_files WHERE question_id=?').all(questionId),
  beforeDeleteQuestionInsideTx: (latestExam, questionId, user, at) => {
    const activeAttemptIds = db
      .prepare('SELECT id FROM exam_attempts WHERE exam_id=? AND is_active=1')
      .all(latestExam.id)
      .map((r) => r.id);
    pruneOpenAssignmentsForQuestionInsideTx(questionId, latestExam, user.id, at);
    return activeAttemptIds;
  },
  afterDeleteQuestionInsideTx: (latestExam, activeAttemptIds, user, at) => {
    for (const aid of activeAttemptIds) {
      syncAttemptGradingCompletionInsideTx(aid, latestExam, user.id, at);
    }
  },
};

function resolveQuestionOwnerSpec(ownerId, options = {}) {
  const explicit = options?.targetType || options?.ownerType || (options?.isPaper === true ? 'paper' : (options?.isPaper === false ? 'exam' : ''));
  if (explicit === 'paper') return PAPER_QUESTION_SPEC;
  if (explicit === 'exam') return EXAM_QUESTION_SPEC;
  if (ownerId && !db.prepare('SELECT 1 FROM exams WHERE id=?').get(ownerId)) {
    if (db.prepare('SELECT 1 FROM exam_papers WHERE id=?').get(ownerId)) {
      return PAPER_QUESTION_SPEC;
    }
  }
  return EXAM_QUESTION_SPEC;
}

// ---------------------------------------------------------------------------
// HTTP-Bridge Helpers (Multipart Upload / File & Stream Download Prechecks)
// ---------------------------------------------------------------------------
export async function startExamAttemptForHttp(user, examId, { isAndroid = false } = {}) {
  assertExamActor(user);
  return startExamAttempt(user, examId, { isAndroid: Boolean(isAndroid) });
}

export async function uploadQuestionAssetFromHttp(user, ownerId, questionId, req, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.uploadAsset);
  const q = db
    .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
    .get(questionId, ownerRow.id);
  if (!q) fail(404, '找不到该题目。');

  await mkdir(join(examFilesRoot, spec.assetSubdir, ownerRow.id), { recursive: true });
  const assetId = randomUUID();
  const tmpPath = join(examFilesRoot, spec.assetSubdir, ownerRow.id, `.tmp-${assetId}`);
  const parsed = await parseMultipartUploadToFile(req, tmpPath, {
    maxFileBytes: MAX_QUESTION_ASSET_BYTES,
    allowedFields: new Set(),
  });
  const ext = extractFileExt(parsed.fileName);
  if (BLOCKED_UPLOAD_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
    await rm(tmpPath, { force: true }).catch(() => {});
    fail(400, '不允许上传可执行程序作为题目附件，请打包为 ZIP。');
  }

  const storageName = `${spec.assetSubdir}/${ownerRow.id}/${assetId}.bin`;
  const finalPath = join(examFilesRoot, storageName);
  let committed = false;
  try {
    await rename(tmpPath, finalPath);
    const at = now();
    runTx(() => {
      const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.uploadAsset);
      const latestQ = db
        .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
        .get(q.id, latestOwner.id);
      if (!latestQ) fail(404, '找不到该题目。');
      db.prepare(`
        INSERT INTO ${spec.assetTable}(id, ${spec.ownerFk}, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        assetId, latestOwner.id, latestQ.id, parsed.fileName, ext,
        parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, user.id, at,
      );
      if (spec.touchOwnerOnAssetChange) {
        db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
      }
    });
    committed = true;
    return {
      asset: {
        id: assetId,
        name: parsed.fileName,
        sizeBytes: parsed.sizeBytes,
        ext,
        url: `${spec.assetUrlPrefix(ownerRow.id)}/${encodeURIComponent(assetId)}`,
        createdAt: at,
      },
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (!committed) {
      await rm(finalPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function uploadAttemptFileFromHttp(user, attemptId, req) {
  assertExamActor(user);
  return uploadAttemptSubmissionFile(user, attemptId, req);
}

export function resolveQuestionAssetDownload(user, ownerId, assetId, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const assetRow = spec.authorizeAssetDownload(user, ownerId, assetId);
  return {
    filePath: join(examFilesRoot, assetRow.storage_name),
    originalName: assetRow.original_name,
  };
}

export function resolveSubmissionFileDownload(user, fileId) {
  assertExamActor(user);
  const fileRow = db.prepare('SELECT * FROM exam_submission_files WHERE id=?').get(fileId);
  if (!fileRow) fail(404, '找不到该提交文件。');
  const attempt = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fileRow.attempt_id);
  const exam = attempt && db.prepare('SELECT * FROM exams WHERE id=?').get(attempt.exam_id);
  if (!attempt || !exam) fail(404, '找不到所属考试记录。');
  if (
    attempt.user_id !== user.id
    && !canManageExam(user, exam)
    && !hasAssignedGradingItem(user.id, attempt.id, fileRow.question_id)
  ) {
    fail(403, '无权下载该考生的提交文件。');
  }
  return {
    filePath: join(examFilesRoot, fileRow.storage_name),
    originalName: fileRow.original_name,
  };
}

export function resolveAttemptZipDownload(user, examId, attemptId) {
  assertExamActor(user);
  const { examRow, targetAttempt } = loadManagedAttemptTarget(user, examId, attemptId);
  return { examRow, attempts: [targetAttempt] };
}

export function resolveExamSubmissionsZipDownload(user, examId) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权打包下载全部考生实机文件。');
  const attempts = db
    .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC')
    .all(examRow.id);
  return { examRow, attempts };
}

export function resolveExamGradesCsvDownload(user, examId) {
  assertExamActor(user);
  return loadManagedExam(user, examId, '无权导出成绩表。');
}

export function rejectUnsupportedPapersRootMethod(user) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
  fail(404, '未找到对应的考试接口。');
}

export function rejectUnmatchedPaperSubRoute(user, paperId) {
  assertExamActor(user);
  loadManagedPaper(user, paperId);
  fail(404, '找不到请求的试卷接口。');
}

// ---------------------------------------------------------------------------
// Direct Service Methods (Every Method Strictly Enforces assertExamActor)
// ---------------------------------------------------------------------------
function runtime(user) {
  assertExamActor(user);
  return {
    runner: getPublicRunnerCapabilities(),
    tracks: TRACK_PRESETS,
    filePresets: FILE_PRESETS,
    limits: {
      maxFileBytes: MAX_EXAM_FILE_BYTES,
      maxAttemptTotalFileBytes: MAX_ATTEMPT_TOTAL_FILE_BYTES,
      maxAttemptFileCount: MAX_ATTEMPT_FILE_COUNT,
      maxQuestionAssetBytes: MAX_QUESTION_ASSET_BYTES,
    },
  };
}

function lobby(user, query = {}) {
  assertExamActor(user);
  const trackFilter = readOptionString(query, 'track');
  const statusFilter = readOptionString(query, 'status');
  const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
  const myAttempts = db.prepare('SELECT * FROM exam_attempts WHERE user_id=? AND is_active=1').all(user.id);
  const attemptByExam = new Map(myAttempts.map((a) => [a.exam_id, a]));
  const gradingTasks = listMyGradingTasks(user);
  const canManageAny = canCreateExam(user);

  const visible = [];
  let pendingApprovalTotal = 0;
  let ungradedApprovedTotal = 0;
  for (const exam of allExams) {
    const manage = canManageExam(user, exam);
    if (!manage && !canTakeExam(user, exam)) continue;
    const summary = hydrateExamSummary(exam, user, attemptByExam.get(exam.id) || null);
    if (manage && summary.stats) {
      pendingApprovalTotal += Number(summary.stats.pendingApproval || 0);
      ungradedApprovedTotal += Number(summary.stats.ungradedApproved || 0);
    }
    if (trackFilter && trackFilter !== 'all' && exam.track !== trackFilter) continue;
    if (statusFilter && exam.status !== statusFilter) continue;
    visible.push(summary);
  }

  const openGradingTasksCount = gradingTasks.filter((t) => t.status === 'open').length;
  const approvalPendingCount = canManageAny ? pendingApprovalTotal : 0;
  const gradingPendingCount = (canManageAny ? ungradedApprovedTotal : 0) + openGradingTasksCount;
  return {
    serverNow: now(),
    exams: visible,
    myGradingTasks: gradingTasks,
    teams: listCanonicalTeams(),
    tracks: TRACK_PRESETS,
    filePresets: FILE_PRESETS,
    runner: getPublicRunnerCapabilities(),
    permissions: {
      canCreate: canManageAny,
      canManageAll: canManageAllExams(user),
      canManageAny,
      canAccessAuthor: canManageAny,
      canAccessApproval: canManageAny,
      canAccessGrading: canManageAny || gradingTasks.length > 0,
      canAccessScores: canManageAny,
      canAccessReview: canManageAny || gradingTasks.length > 0,
      hasAssignedGradingTasks: gradingTasks.length > 0,
      pendingApprovalTotal: approvalPendingCount,
      ungradedApprovedTotal: canManageAny ? ungradedApprovedTotal : 0,
      openGradingTasksCount,
      approvalPendingCount,
      gradingPendingCount,
      reviewPendingCount: approvalPendingCount + openGradingTasksCount,
      ledTeamIds: userLedOrgTeamIds(user.id),
    },
  };
}

function examDetail(user, examId, options = {}) {
  assertExamActor(user);
  const examRow = loadExamOrFail(examId);
  const isManager = canManageExam(user, examRow);
  const wantsManage = readOptionFlag(options, 'manage');
  if (wantsManage && !isManager) fail(403, '只有管理员或本组组长可以编辑该试卷。');
  const manage = wantsManage && isManager;
  if (!manage && !canTakeExam(user, examRow)) fail(403, '当前账号无权查看该考试。');

  const myAttempt = db
    .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1')
    .get(examRow.id, user.id);
  const summary = hydrateExamSummary(examRow, user, myAttempt || null);
  if (!manage) {
    return { serverNow: now(), exam: summary };
  }
  const qRows = db
    .prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
    .all(examRow.id);
  const assetRows = db
    .prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC')
    .all(examRow.id);
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }
  return {
    serverNow: now(),
    exam: summary,
    questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true, assets: assetsByQ.get(q.id) || [] })),
  };
}

function examExport(user, examId) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权导出该试卷。');
  const qRows = db
    .prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
    .all(examRow.id);
  return {
    title: examRow.title,
    description: examRow.description,
    track: examRow.track,
    teamId: examRow.team_id,
    scope: examRow.scope,
    writtenDurationMin: examRow.written_duration_min,
    hasPractical: Boolean(examRow.has_practical),
    practicalDurationMin: examRow.practical_duration_min,
    maxViolations: examRow.max_violations,
    graceMs: examRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(examRow.show_answer_after_grade),
    allowedLanguages: parseJson(examRow.allowed_languages_json, ['c', 'python'], 'exams.allowed_languages'),
    entryStartAt: examRow.entry_start_at || null,
    entryEndAt: examRow.entry_end_at || null,
    questions: qRows.map((q) => ({
      section: q.section,
      sortOrder: q.sort_order,
      type: q.type,
      title: q.title,
      prompt: q.prompt,
      points: roundScore(q.points),
      config: parseJson(q.config_json, {}, 'exams.question.config'),
    })),
  };
}

function authorCenter(user) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入编写试题。');
  const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
  const papers = allPapers
    .filter((paper) => canManageExam(user, paper))
    .map((paper) => hydratePaperSummary(paper, user));
  const { permissions } = buildManagerCenterData(user, { includeManagedExams: false });
  return {
    papers,
    teams: listCanonicalTeams(),
    tracks: TRACK_PRESETS,
    filePresets: FILE_PRESETS,
    permissions,
  };
}

function listPapers(user) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
  const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
  const papers = allPapers
    .filter((p) => canManageExam(user, p))
    .map((p) => hydratePaperSummary(p, user));
  return { papers, teams: listCanonicalTeams(), tracks: TRACK_PRESETS, filePresets: FILE_PRESETS };
}

function paperDetail(user, paperId) {
  assertExamActor(user);
  const paperRow = loadManagedPaper(user, paperId);
  return {
    paper: hydratePaperSummary(paperRow, user),
    questions: hydratePaperQuestions(paperRow.id),
  };
}

function paperExport(user, paperId) {
  assertExamActor(user);
  return buildPaperExportPayload(user, paperId);
}

function approvalCenter(user) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入考卷审批。');
  const { managedExams, permissions } = buildManagerCenterData(user);
  return {
    managedExams,
    teams: listCanonicalTeams(),
    tracks: TRACK_PRESETS,
    permissions,
  };
}

function gradingCenter(user) {
  assertExamActor(user);
  const canManageAny = canCreateExam(user);
  if (!canManageAny) {
    const gradingTasks = listMyGradingTasks(user);
    if (gradingTasks.length === 0) {
      fail(403, '在组长下发阅卷任务前，只有管理员和组长才能进入阅卷中心。');
    }
    return {
      roleMode: 'grader',
      managedExams: [],
      myGradingTasks: gradingTasks,
    };
  }
  const { managedExams, myGradingTasks: gradingTasks, permissions } = buildManagerCenterData(user);
  return {
    roleMode: 'manager',
    managedExams,
    myGradingTasks: gradingTasks,
    permissions,
  };
}

function myGradingTasks(user) {
  assertExamActor(user);
  return { tasks: listMyGradingTasks(user) };
}

async function gradingTaskDetail(user, assignmentId) {
  assertExamActor(user);
  const { assignmentRow, examRow } = loadGradingTaskContext(user, assignmentId);
  const attemptIds = db
    .prepare('SELECT DISTINCT attempt_id FROM exam_grading_assignment_items WHERE assignment_id=?')
    .all(assignmentRow.id)
    .map((r) => r.attempt_id);
  for (const aid of attemptIds) {
    const aRow = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(aid);
    if (aRow) await reconcileAndJudgeAttempt(aRow, examRow);
  }
  const { assignmentRow: freshAssignment, examRow: freshExam } = loadGradingTaskContext(user, assignmentRow.id);
  return hydrateGradingTaskWorkspace(freshAssignment, freshExam, user);
}

function scoresCenter(user) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入成绩汇总。');
  const { managedExams, permissions } = buildManagerCenterData(user);
  return {
    managedExams,
    teams: listCanonicalTeams(),
    tracks: TRACK_PRESETS,
    permissions,
  };
}

function attemptsList(user, examId, options = {}) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权查看监考与阅卷列表。');
  const includeHistory = readOptionFlag(options, 'history');
  const rows = db.prepare(`
    SELECT * FROM exam_attempts
    WHERE exam_id=? ${includeHistory ? '' : 'AND is_active=1'}
    ORDER BY is_active DESC, updated_at DESC
  `).all(examRow.id);
  const reconciled = rows.map((r) => reconcileAttemptDeadlines(r, examRow));
  const users = userSummaryMap(reconciled.map((r) => r.user_id));
  const fileCounts = new Map(
    db.prepare('SELECT attempt_id, COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE exam_id=?) GROUP BY attempt_id')
      .all(examRow.id)
      .map((r) => [r.attempt_id, Number(r.cnt)]),
  );
  const assignCounts = new Map(
    db.prepare(`
      SELECT i.attempt_id, COUNT(DISTINCT i.assignment_id) AS cnt
      FROM exam_grading_assignment_items i
      JOIN exam_grading_assignments a ON a.id = i.assignment_id
      WHERE a.exam_id = ? AND a.status <> 'cancelled'
      GROUP BY i.attempt_id
    `).all(examRow.id).map((r) => [r.attempt_id, Number(r.cnt)]),
  );
  return {
    exam: hydrateExamSummary(examRow, user),
    attempts: reconciled.map((a) => ({
      id: a.id,
      userId: a.user_id,
      candidate: users.get(a.user_id) || { id: a.user_id, username: `user${a.user_id}`, name: displayNameOf(a.user_id) },
      attemptNumber: a.attempt_number,
      isActive: Boolean(a.is_active),
      status: a.status,
      reviewStatus: a.review_status || 'none',
      reviewStatusLabel: REVIEW_STATUS_LABELS[a.review_status || 'none'] || '',
      reviewApprovedBy: a.review_approved_by || null,
      reviewApproverName: a.review_approved_by ? displayNameOf(a.review_approved_by) : '',
      reviewApprovedAt: a.review_approved_at || null,
      reviewNote: a.review_note || '',
      writtenFrozen: Boolean(a.written_frozen),
      startedAt: a.started_at,
      writtenSubmittedAt: a.written_submitted_at,
      practicalStartedAt: a.practical_started_at,
      submittedAt: a.submitted_at,
      violationCount: a.violation_count,
      terminatedReason: a.terminated_reason,
      fileCount: fileCounts.get(a.id) || 0,
      gradingAssignmentsCount: assignCounts.get(a.id) || 0,
      autoScore: roundScore(a.auto_score),
      manualScore: roundScore(a.manual_score),
      totalScore: roundScore(a.total_score),
      gradingStatus: a.grading_status,
      graderName: a.graded_by ? displayNameOf(a.graded_by) : '',
      gradedAt: a.graded_at,
      graderComment: a.grader_comment,
      lastHeartbeatAt: a.last_heartbeat_at,
    })),
  };
}

async function attemptDetail(user, attemptId, options = {}) {
  assertExamActor(user);
  const { attemptRow, examRow, isManager } = loadAttemptContext(user, attemptId);
  const managerMode = isManager && readOptionFlag(options, 'manage');
  const fresh = await reconcileAndJudgeAttempt(attemptRow, examRow);
  return hydrateAttemptPayload(fresh, examRow, user, { managerMode });
}

async function managerAttemptDetail(user, examId, attemptId) {
  assertExamActor(user);
  const { examRow, targetAttempt } = loadManagedAttemptTarget(user, examId, attemptId);
  const judged = await reconcileAndJudgeAttempt(targetAttempt, examRow);
  return hydrateAttemptPayload(judged, examRow, user, { managerMode: true });
}

function gradingAssignments(user, examId) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '只有管理员或本组组长可以管理阅卷任务。');
  return buildExamGradingAssignmentsOverview(user, examRow);
}

function createExam(user, input = {}, { isAndroid = false } = {}) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以创建考试。');
  if (isAndroid && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
    fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
  }
  const created = createExamWithOptionalQuestions(user, input || {});
  return { exam: hydrateExamSummary(created, user) };
}

function importExam(user, input = {}) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
  const created = createExamWithOptionalQuestions(user, input || {});
  const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC').all(created.id);
  return {
    exam: hydrateExamSummary(created, user),
    questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true })),
  };
}

function updateExam(user, examId, input = {}, { isAndroid = false } = {}) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权修改该考试设置。');
  if (
    isAndroid
    && (input?.entryStartAt !== undefined || input?.entryEndAt !== undefined || input?.unlimitedEntryTime !== undefined)
  ) {
    fail(403, 'App 端暂未同步准入时间配置，请前往电脑网页端操作。');
  }
  const meta = validateExamMetaInput(input || {}, user, examRow);
  const updated = runTx(() => {
    assertExamManageableInsideTx(user, examRow.id, '无权修改该考试设置。');
    const at = now();
    db.prepare(`
      UPDATE exams SET
        title=?, description=?, team_id=?, track=?, scope=?, status=?,
        written_duration_min=?, has_practical=?, practical_duration_min=?,
        max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
        allowed_languages_json=?, entry_start_at=?, entry_end_at=?, updated_at=?
      WHERE id=?
    `).run(
      meta.title, meta.description, meta.teamId, meta.track, meta.scope, meta.status,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, meta.entryStartAt, meta.entryEndAt, at, examRow.id,
    );
    const activeAttempts = db.prepare(`
      SELECT * FROM exam_attempts
      WHERE exam_id=? AND is_active=1 AND status IN ('written', 'practical')
    `).all(examRow.id);
    for (const att of activeAttempts) {
      if (att.status === 'written' && att.started_at) {
        const nextWrittenDeadline = capDeadlineIso(addMinutesIso(att.started_at, meta.writtenDurationMin), meta.entryEndAt);
        db.prepare('UPDATE exam_attempts SET written_deadline_at=?, updated_at=? WHERE id=?')
          .run(nextWrittenDeadline, at, att.id);
      } else if (att.status === 'practical' && att.practical_started_at) {
        const nextPracticalDeadline = capDeadlineIso(addMinutesIso(att.practical_started_at, meta.practicalDurationMin), meta.entryEndAt);
        db.prepare('UPDATE exam_attempts SET practical_deadline_at=?, updated_at=? WHERE id=?')
          .run(nextPracticalDeadline, at, att.id);
      }
    }
    return db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
  });
  const activeAfterPatch = db.prepare(`
    SELECT * FROM exam_attempts
    WHERE exam_id=? AND is_active=1 AND status IN ('written', 'practical')
  `).all(updated.id);
  for (const att of activeAfterPatch) {
    reconcileAttemptDeadlines(att, updated);
  }
  return { exam: hydrateExamSummary(updated, user) };
}

async function deleteExam(user, examId) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权删除该考试。');
  const { attemptIds, assetPaths } = runTx(() => {
    assertExamManageableInsideTx(user, examRow.id, '考试归属或组长权限已变更，无权删除该考试。');
    const aIds = db.prepare('SELECT id FROM exam_attempts WHERE exam_id=?').all(examRow.id).map((r) => r.id);
    const pList = db.prepare('SELECT storage_name FROM exam_question_assets WHERE exam_id=?').all(examRow.id).map((r) => r.storage_name);
    cancelExamTasksInsideTx(examRow.id);
    db.prepare('DELETE FROM exams WHERE id=?').run(examRow.id);
    return { attemptIds: aIds, assetPaths: pList };
  });
  for (const aid of attemptIds) {
    await rm(join(examFilesRoot, aid), { recursive: true, force: true }).catch(() => {});
  }
  for (const storageName of assetPaths) {
    await rm(join(examFilesRoot, storageName), { force: true }).catch(() => {});
  }
  await rm(join(examFilesRoot, 'assets', examRow.id), { recursive: true, force: true }).catch(() => {});
  return { ok: true };
}

async function saveExamAsPaper(user, examId, input = {}) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权将该考试保存为试卷。');
  const paper = await saveExamAsPaperRecord(user, examRow, input || {});
  return { paper };
}

function createPaper(user, input = {}) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
  const created = createPaperWithOptionalQuestions(user, input || {});
  return { paper: hydratePaperSummary(created, user) };
}

function importPaper(user, input = {}) {
  assertExamActor(user);
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
  const created = createPaperWithOptionalQuestions(user, input || {});
  return {
    paper: hydratePaperSummary(created, user),
    questions: hydratePaperQuestions(created.id),
  };
}

function updatePaper(user, paperId, input = {}) {
  assertExamActor(user);
  return updatePaperRecord(user, paperId, input || {});
}

async function deletePaper(user, paperId) {
  assertExamActor(user);
  return deletePaperRecord(user, paperId);
}

async function publishPaper(user, paperId, input = {}, { isAndroid = false } = {}) {
  assertExamActor(user);
  const paperRow = loadManagedPaper(user, paperId);
  if (isAndroid && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
    fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
  }
  return publishExamFromPaper(user, paperRow, input || {});
}

function addQuestion(user, ownerId, input = {}, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.editQuestion);
  const payload = input && typeof input === 'object' ? input : {};
  const section = payload.section === 'practical' ? 'practical' : 'written';
  const inserted = runTx(() => {
    const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.editQuestion);
    const maxOrder = db
      .prepare(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${spec.questionTable} WHERE ${spec.ownerFk}=? AND section=?`)
      .get(latestOwner.id, section).m;
    const q = spec.insertQuestion(latestOwner.id, latestOwner.track, payload, Number(maxOrder) + 1);
    db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(now(), latestOwner.id);
    return q;
  });
  return {
    question: hydrateQuestion(inserted, {
      managerMode: true,
      assetUrlPrefix: spec.assetUrlPrefix(ownerRow.id),
    }),
  };
}

function updateQuestion(user, ownerId, questionId, input = {}, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.editQuestion);
  const existingQ = db
    .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
    .get(questionId, ownerRow.id);
  if (!existingQ) fail(404, '找不到该题目。');
  const payload = input && typeof input === 'object' ? input : {};

  const { updatedQ, assets } = runTx(() => {
    const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.editQuestion);
    const curQ = db
      .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
      .get(existingQ.id, latestOwner.id);
    if (!curQ) fail(404, '找不到该题目。');
    const section = payload.section !== undefined ? (payload.section === 'practical' ? 'practical' : 'written') : curQ.section;
    const type = payload.type !== undefined ? String(payload.type).trim() : curQ.type;
    if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
    if (section === 'written' && type === 'file_upload') fail(400, '文件提交题仅支持放在实机阶段。');
    const title = String(payload.title ?? curQ.title).trim();
    if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
    const prompt = String(payload.prompt ?? curQ.prompt).trim().slice(0, 20000);
    const points = roundScore(Math.min(1000, Math.max(0, Number(payload.points ?? curQ.points))));
    const sortOrder = payload.sortOrder !== undefined ? Math.round(Number(payload.sortOrder)) : curQ.sort_order;
    const config = payload.config !== undefined
      ? normalizeQuestionConfig(type, payload.config, latestOwner.track)
      : parseJson(curQ.config_json, {}, 'exams.question.config');
    const at = now();
    db.prepare(`
      UPDATE ${spec.questionTable}
      SET section=?, sort_order=?, type=?, title=?, prompt=?, points=?, config_json=?, updated_at=?
      WHERE id=?
    `).run(section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, curQ.id);
    db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
    return {
      updatedQ: db.prepare(`SELECT * FROM ${spec.questionTable} WHERE id=?`).get(curQ.id),
      assets: db.prepare(`SELECT * FROM ${spec.assetTable} WHERE question_id=? ORDER BY created_at ASC`).all(curQ.id),
    };
  });

  return {
    question: hydrateQuestion(updatedQ, {
      managerMode: true,
      assets,
      assetUrlPrefix: spec.assetUrlPrefix(ownerRow.id),
    }),
  };
}

async function deleteQuestion(user, ownerId, questionId, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.editQuestion);
  const existingQ = db
    .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
    .get(questionId, ownerRow.id);
  if (!existingQ) fail(404, '找不到该题目。');

  const filesToDelete = runTx(() => {
    const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.editQuestion);
    const curQ = db
      .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
      .get(existingQ.id, latestOwner.id);
    if (!curQ) fail(404, '找不到该题目。');
    const assetFiles = db.prepare(`SELECT storage_name FROM ${spec.assetTable} WHERE question_id=?`).all(curQ.id);
    const extraFiles = spec.collectExtraDeleteFiles ? spec.collectExtraDeleteFiles(curQ.id) : [];
    const at = now();
    const hookCtx = spec.beforeDeleteQuestionInsideTx
      ? spec.beforeDeleteQuestionInsideTx(latestOwner, curQ.id, user, at)
      : null;
    db.prepare(`DELETE FROM ${spec.questionTable} WHERE id=?`).run(curQ.id);
    db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
    if (spec.afterDeleteQuestionInsideTx) {
      spec.afterDeleteQuestionInsideTx(latestOwner, hookCtx, user, at);
    }
    return [...assetFiles, ...extraFiles];
  });

  for (const f of filesToDelete) {
    await rm(join(examFilesRoot, f.storage_name), { force: true }).catch((err) => {
      console.warn('[exams] cleanup deleted question file failed:', f.storage_name, err?.message || err);
    });
  }
  return { ok: true };
}

function reorderQuestions(user, ownerId, input = {}, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.reorderQuestions);
  const payload = Array.isArray(input)
    ? { section: options?.section, questionIds: input }
    : (input && typeof input === 'object' ? input : {});
  const section = payload.section === 'practical' ? 'practical' : 'written';
  const ids = Array.isArray(payload.questionIds) ? payload.questionIds : [];
  runTx(() => {
    const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.reorderQuestions);
    const stmt = db.prepare(`UPDATE ${spec.questionTable} SET sort_order=?, updated_at=? WHERE id=? AND ${spec.ownerFk}=? AND section=?`);
    const at = now();
    ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, latestOwner.id, section));
    db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
  });
  return { ok: true };
}

async function deleteQuestionAsset(user, ownerId, questionId, assetId, options = {}) {
  assertExamActor(user);
  const spec = resolveQuestionOwnerSpec(ownerId, options);
  const ownerRow = spec.loadOwnerForManage(user, ownerId, spec.messages.deleteAsset);
  const deletedStorage = runTx(() => {
    const latestOwner = spec.recheckOwnerInsideTx(user, ownerRow.id, spec.messages.deleteAsset);
    const assetRow = db
      .prepare(`SELECT * FROM ${spec.assetTable} WHERE id=? AND question_id=? AND ${spec.ownerFk}=?`)
      .get(assetId, questionId, latestOwner.id);
    if (!assetRow) fail(404, '找不到该附件。');
    db.prepare(`DELETE FROM ${spec.assetTable} WHERE id=?`).run(assetRow.id);
    if (spec.touchOwnerOnAssetChange) {
      db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(now(), latestOwner.id);
    }
    return assetRow.storage_name;
  });
  await rm(join(examFilesRoot, deletedStorage), { force: true }).catch(() => {});
  return { ok: true };
}

async function startAttempt(user, examId, { isAndroid = false } = {}) {
  assertExamActor(user);
  const { payload } = await startExamAttempt(user, examId, { isAndroid: Boolean(isAndroid) });
  return payload;
}

async function heartbeat(user, attemptId) {
  assertExamActor(user);
  return recordAttemptHeartbeat(user, attemptId);
}

function saveAnswer(user, attemptId, questionId, input = {}) {
  assertExamActor(user);
  return saveAttemptAnswer(user, attemptId, questionId, input);
}

async function compileCodeMethod(user, attemptId, input = {}) {
  assertExamActor(user);
  return executeAttemptCodeAction(user, attemptId, 'compile', input);
}

async function runCodeMethod(user, attemptId, input = {}) {
  assertExamActor(user);
  return executeAttemptCodeAction(user, attemptId, 'run', input);
}

async function judgeCodeMethod(user, attemptId, input = {}) {
  assertExamActor(user);
  return executeAttemptCodeAction(user, attemptId, 'judge', input);
}

async function reportViolation(user, attemptId, input = {}) {
  assertExamActor(user);
  return recordAttemptViolation(user, attemptId, input);
}

async function finishWritten(user, attemptId, input = {}) {
  assertExamActor(user);
  return finishAttemptWrittenStage(user, attemptId, input);
}

async function deleteAttemptFile(user, attemptId, fileId) {
  assertExamActor(user);
  return deleteAttemptSubmissionFile(user, attemptId, fileId);
}

async function submitAttempt(user, attemptId, input = {}) {
  assertExamActor(user);
  return submitExamAttempt(user, attemptId, input);
}

async function approveBatch(user, examId, input = {}) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '只有管理员或本组组长可以审批考卷。');
  return approveExamAttemptsBatch(user, examRow, input || {});
}

async function approveAttempt(user, examId, attemptId, input = {}) {
  assertExamActor(user);
  const { examRow, targetAttempt } = loadManagedAttemptTarget(user, examId, attemptId);
  return approveSingleExamAttempt(user, examRow, targetAttempt, input || {});
}

async function gradeAttempt(user, examId, attemptId, input = {}) {
  assertExamActor(user);
  const { examRow, targetAttempt } = loadManagedAttemptTarget(user, examId, attemptId);
  return gradeExamAttemptAsManager(user, examRow, targetAttempt, input || {});
}

function resetAttempt(user, examId, attemptId) {
  assertExamActor(user);
  const { examRow, targetAttempt } = loadManagedAttemptTarget(user, examId, attemptId);
  resetExamAttemptAsManager(user, examRow, targetAttempt);
  return { ok: true };
}

function assignGradingTask(user, examId, input = {}) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '只有管理员或本组组长可以管理阅卷任务。');
  const createdSummary = createExamGradingAssignment(user, examRow, input || {});
  return { assignment: createdSummary };
}

function cancelGradingTask(user, examId, assignmentId) {
  assertExamActor(user);
  const examRow = loadManagedExam(user, examId, '无权撤回阅卷任务。');
  const existingAssign = db
    .prepare('SELECT * FROM exam_grading_assignments WHERE id=? AND exam_id=?')
    .get(assignmentId, examRow.id);
  if (!existingAssign) fail(404, '找不到该阅卷任务。');
  cancelExamGradingAssignment(user, examRow, existingAssign);
  return { ok: true };
}

function submitTaskGrades(user, assignmentId, input = {}) {
  assertExamActor(user);
  const { assignmentRow, examRow } = loadGradingTaskContext(user, assignmentId);
  return submitGradingTaskGrades(user, assignmentRow, examRow, input || {});
}

export const examsService = Object.freeze({
  runtime,
  lobby,
  examDetail,
  examExport,
  authorCenter,
  listPapers,
  paperDetail,
  paperExport,
  approvalCenter,
  gradingCenter,
  myGradingTasks,
  gradingTaskDetail,
  scoresCenter,
  attemptsList,
  attemptDetail,
  managerAttemptDetail,
  gradingAssignments,
  createExam,
  importExam,
  updateExam,
  deleteExam,
  saveExamAsPaper,
  createPaper,
  importPaper,
  updatePaper,
  deletePaper,
  publishPaper,
  addQuestion,
  updateQuestion,
  deleteQuestion,
  reorderQuestions,
  deleteQuestionAsset,
  startAttempt,
  heartbeat,
  saveAnswer,
  compileCode: compileCodeMethod,
  runCode: runCodeMethod,
  judgeCode: judgeCodeMethod,
  reportViolation,
  finishWritten,
  deleteAttemptFile,
  submitAttempt,
  approveBatch,
  approveAttempt,
  gradeAttempt,
  resetAttempt,
  assignGradingTask,
  cancelGradingTask,
  submitTaskGrades,
});
