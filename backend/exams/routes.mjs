/**
 * @file       routes.mjs
 * @brief      在线考试系统声明式 HTTP 路由（Center / Papers / Attempts / ExamAdmin 四组）与零流直调 examsService。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { db, now } from '../store.mjs';
import { body, fail, json } from '../auth.mjs';
import { examFilesRoot } from '../config.mjs';
import { runTx } from '../core/tx.mjs';
import { createRouter } from '../core/router.mjs';
import { DIRECT_PASS_THROUGH } from '../core/internal-call.mjs';
import {
  BLOCKED_UPLOAD_EXTENSIONS,
  extractFileExt,
  isAllowedUploadExt,
  parseMultipartUploadToFile,
  streamStoredFile,
} from '../core/upload.mjs';
import { userLedOrgTeamIds } from '../org-duties.mjs';
import {
  compileCode,
  getPublicRunnerCapabilities,
  judgeCode,
  normalizeLanguage,
  runCode,
} from '../exam-runner.mjs';
import { isScaffoldCodeAnswered } from '../exam-scaffold.mjs';
import {
  FILE_PRESETS,
  MAX_ATTEMPT_FILE_COUNT,
  MAX_ATTEMPT_TOTAL_FILE_BYTES,
  MAX_EXAM_FILE_BYTES,
  MAX_QUESTION_ASSET_BYTES,
  QUESTION_TYPES,
  REVIEW_STATUS_LABELS,
  TRACK_PRESETS,
  VIOLATION_REASON_LABELS,
} from './schema.mjs';
import {
  addMinutesIso,
  canCreateExam,
  canManageAllExams,
  canManageExam,
  canTakeExam,
  capDeadlineIso,
  computeExamEntryState,
  displayNameOf,
  hasNonCancelledGradingAssignment,
  isGitpolarAndroidRequest,
  listCanonicalTeams,
  parseJson,
  readFlexibleJson,
  requireExamUser,
  roundScore,
  userSummaryMap,
} from './access.mjs';
import {
  computeCodeScore,
  computeCodeSubmissionHash,
  hydrateQuestion,
  normalizeQuestionConfig,
  sanitizeCodeResultForCandidate,
  validateCodeScaffold,
} from './questions.mjs';
import {
  assertAttemptWritableInsideTx,
  autoJudgeFrozenCodeQuestions,
  createExamWithOptionalQuestions,
  hydrateAttemptPayload,
  hydrateExamSummary,
  insertQuestionInsideTx,
  logExamEvent,
  notifyExamPendingApprovalInsideTx,
  recalculateAttemptScoresInsideTx,
  reconcileAndJudgeAttempt,
  reconcileAttemptDeadlines,
  saveDraftMapInsideTx,
  upsertAnswerInsideTx,
  validateExamMetaInput,
} from './attempts.mjs';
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
import {
  assertPaperManageableInsideTx,
  createPaperWithOptionalQuestions,
  hydratePaperQuestions,
  hydratePaperSummary,
  insertPaperQuestionInsideTx,
  publishExamFromPaper,
  saveExamAsPaper,
} from './papers.mjs';
import { sendExamGradesCsv, streamAttemptZip } from './export.mjs';

const HEX_ID = '([a-f0-9-]+)';
const ALL_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

function loadExamOrFail(examId) {
  const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(examId);
  if (!examRow) fail(404, '找不到该考试。');
  return examRow;
}

function loadManagedExam(user, examId, deniedMessage) {
  const examRow = loadExamOrFail(examId);
  if (!canManageExam(user, examRow)) fail(403, deniedMessage);
  return examRow;
}

function assertExamManageableInsideTx(user, examId, deniedMessage) {
  const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examId);
  if (!latestExam) fail(404, '找不到该考试。');
  if (!canManageExam(user, latestExam)) fail(403, deniedMessage);
  return latestExam;
}

function loadManagedPaper(user, paperId) {
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以访问试卷库。');
  const paperRow = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
  if (!paperRow) fail(404, '找不到该试卷。');
  if (!canManageExam(user, paperRow)) fail(403, '只有管理员或本组组长可以管理该试卷。');
  return paperRow;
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

/**
 * @brief      共用题目与参考素材 CRUD 工厂，消除独立试卷库（exam_papers）与考试场次（exams）两套对称复制代码。
 */
function createQuestionAndAssetHandlers(spec) {
  return {
    async downloadAsset(req, res, routeParams, ctx) {
      if (ctx.direct && !res) return ctx.passThrough();
      const ownerId = routeParams[spec.ownerParam];
      const assetRow = spec.authorizeAssetDownload(ctx.user, ownerId, routeParams.assetId);
      return streamStoredFile(req, res, join(examFilesRoot, assetRow.storage_name), assetRow.original_name);
    },

    async createQuestion(_req, _res, routeParams, ctx) {
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.editQuestion);
      const input = await ctx.readJson(1024 * 1024);
      const section = input.section === 'practical' ? 'practical' : 'written';
      const inserted = runTx(() => {
        const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.editQuestion);
        const maxOrder = db
          .prepare(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${spec.questionTable} WHERE ${spec.ownerFk}=? AND section=?`)
          .get(latestOwner.id, section).m;
        const q = spec.insertQuestion(latestOwner.id, latestOwner.track, input, Number(maxOrder) + 1);
        db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(now(), latestOwner.id);
        return q;
      });
      return ctx.sendJson({
        question: hydrateQuestion(inserted, {
          managerMode: true,
          assetUrlPrefix: spec.assetUrlPrefix(ownerRow.id),
        }),
      }, 201);
    },

    async reorderQuestions(_req, _res, routeParams, ctx) {
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.reorderQuestions);
      const input = await ctx.readJson();
      const section = input.section === 'practical' ? 'practical' : 'written';
      const ids = Array.isArray(input.questionIds) ? input.questionIds : [];
      runTx(() => {
        const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.reorderQuestions);
        const stmt = db.prepare(`UPDATE ${spec.questionTable} SET sort_order=?, updated_at=? WHERE id=? AND ${spec.ownerFk}=? AND section=?`);
        const at = now();
        ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, latestOwner.id, section));
        db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
      });
      return ctx.sendJson({ ok: true });
    },

    async uploadAsset(req, _res, routeParams, ctx) {
      if (ctx.direct) fail(415, '请使用文件表单上传文件。');
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.uploadAsset);
      const q = db
        .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
        .get(routeParams.questionId, ownerRow.id);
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
          const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.uploadAsset);
          const latestQ = db
            .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
            .get(q.id, latestOwner.id);
          if (!latestQ) fail(404, '找不到该题目。');
          db.prepare(`
            INSERT INTO ${spec.assetTable}(id, ${spec.ownerFk}, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            assetId, latestOwner.id, latestQ.id, parsed.fileName, ext,
            parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, ctx.user.id, at,
          );
          if (spec.touchOwnerOnAssetChange) {
            db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
          }
        });
        committed = true;
        return ctx.sendJson({
          asset: {
            id: assetId,
            name: parsed.fileName,
            sizeBytes: parsed.sizeBytes,
            ext,
            url: `${spec.assetUrlPrefix(ownerRow.id)}/${encodeURIComponent(assetId)}`,
            createdAt: at,
          },
        }, 201);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        if (!committed) {
          await rm(finalPath, { force: true }).catch(() => {});
        }
        throw error;
      }
    },

    async deleteAsset(_req, _res, routeParams, ctx) {
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.deleteAsset);
      const deletedStorage = runTx(() => {
        const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.deleteAsset);
        const assetRow = db
          .prepare(`SELECT * FROM ${spec.assetTable} WHERE id=? AND question_id=? AND ${spec.ownerFk}=?`)
          .get(routeParams.assetId, routeParams.questionId, latestOwner.id);
        if (!assetRow) fail(404, '找不到该附件。');
        db.prepare(`DELETE FROM ${spec.assetTable} WHERE id=?`).run(assetRow.id);
        if (spec.touchOwnerOnAssetChange) {
          db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(now(), latestOwner.id);
        }
        return assetRow.storage_name;
      });
      await rm(join(examFilesRoot, deletedStorage), { force: true }).catch(() => {});
      return ctx.sendJson({ ok: true });
    },

    async updateQuestion(_req, _res, routeParams, ctx) {
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.editQuestion);
      const existingQ = db
        .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
        .get(routeParams.questionId, ownerRow.id);
      if (!existingQ) fail(404, '找不到该题目。');
      const input = await ctx.readJson(1024 * 1024);

      const { updatedQ, assets } = runTx(() => {
        const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.editQuestion);
        const curQ = db
          .prepare(`SELECT * FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
          .get(existingQ.id, latestOwner.id);
        if (!curQ) fail(404, '找不到该题目。');
        const section = input.section !== undefined ? (input.section === 'practical' ? 'practical' : 'written') : curQ.section;
        const type = input.type !== undefined ? String(input.type).trim() : curQ.type;
        if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
        if (section === 'written' && type === 'file_upload') fail(400, '文件提交题仅支持放在实机阶段。');
        const title = String(input.title ?? curQ.title).trim();
        if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
        const prompt = String(input.prompt ?? curQ.prompt).trim().slice(0, 20000);
        const points = roundScore(Math.min(1000, Math.max(0, Number(input.points ?? curQ.points))));
        const sortOrder = input.sortOrder !== undefined ? Math.round(Number(input.sortOrder)) : curQ.sort_order;
        const config = input.config !== undefined
          ? normalizeQuestionConfig(type, input.config, latestOwner.track)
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

      return ctx.sendJson({
        question: hydrateQuestion(updatedQ, {
          managerMode: true,
          assets,
          assetUrlPrefix: spec.assetUrlPrefix(ownerRow.id),
        }),
      });
    },

    async deleteQuestion(_req, _res, routeParams, ctx) {
      const ownerId = routeParams[spec.ownerParam];
      const ownerRow = spec.loadOwnerForManage(ctx.user, ownerId, spec.messages.editQuestion);
      const existingQ = db
        .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
        .get(routeParams.questionId, ownerRow.id);
      if (!existingQ) fail(404, '找不到该题目。');

      const filesToDelete = runTx(() => {
        const latestOwner = spec.recheckOwnerInsideTx(ctx.user, ownerRow.id, spec.messages.editQuestion);
        const curQ = db
          .prepare(`SELECT id FROM ${spec.questionTable} WHERE id=? AND ${spec.ownerFk}=?`)
          .get(existingQ.id, latestOwner.id);
        if (!curQ) fail(404, '找不到该题目。');
        const assetFiles = db.prepare(`SELECT storage_name FROM ${spec.assetTable} WHERE question_id=?`).all(curQ.id);
        const extraFiles = spec.collectExtraDeleteFiles ? spec.collectExtraDeleteFiles(curQ.id) : [];
        const at = now();
        const hookCtx = spec.beforeDeleteQuestionInsideTx
          ? spec.beforeDeleteQuestionInsideTx(latestOwner, curQ.id, ctx.user, at)
          : null;
        db.prepare(`DELETE FROM ${spec.questionTable} WHERE id=?`).run(curQ.id);
        db.prepare(`UPDATE ${spec.ownerTable} SET updated_at=? WHERE id=?`).run(at, latestOwner.id);
        if (spec.afterDeleteQuestionInsideTx) {
          spec.afterDeleteQuestionInsideTx(latestOwner, hookCtx, ctx.user, at);
        }
        return [...assetFiles, ...extraFiles];
      });

      for (const f of filesToDelete) {
        await rm(join(examFilesRoot, f.storage_name), { force: true }).catch((err) => {
          console.warn('[exams] cleanup deleted question file failed:', f.storage_name, err?.message || err);
        });
      }
      return ctx.sendJson({ ok: true });
    },
  };
}

const paperQA = createQuestionAndAssetHandlers({
  ownerParam: 'paperId',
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
});

const examQA = createQuestionAndAssetHandlers({
  ownerParam: 'examId',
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
});

// ---------------------------------------------------------------------------
// 1. Center, Lobby, File Download & Assigned Grading Task Routes
// ---------------------------------------------------------------------------
function registerCenterRoutes(router) {
  router.get('/runtime', (_req, _res, _p, ctx) => ctx.sendJson({
    runner: getPublicRunnerCapabilities(),
    tracks: TRACK_PRESETS,
    filePresets: FILE_PRESETS,
    limits: {
      maxFileBytes: MAX_EXAM_FILE_BYTES,
      maxAttemptTotalFileBytes: MAX_ATTEMPT_TOTAL_FILE_BYTES,
      maxAttemptFileCount: MAX_ATTEMPT_FILE_COUNT,
      maxQuestionAssetBytes: MAX_QUESTION_ASSET_BYTES,
    },
  }));

  router.get('/', (_req, _res, _p, ctx) => {
    const { user, params } = ctx;
    const trackFilter = params.get('track') || '';
    const statusFilter = params.get('status') || '';
    const allExams = db.prepare('SELECT * FROM exams ORDER BY updated_at DESC, created_at DESC').all();
    const myAttempts = db.prepare('SELECT * FROM exam_attempts WHERE user_id=? AND is_active=1').all(user.id);
    const attemptByExam = new Map(myAttempts.map((a) => [a.exam_id, a]));
    const myGradingTasks = listMyGradingTasks(user);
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

    const openGradingTasksCount = myGradingTasks.filter((t) => t.status === 'open').length;
    const approvalPendingCount = canManageAny ? pendingApprovalTotal : 0;
    const gradingPendingCount = (canManageAny ? ungradedApprovedTotal : 0) + openGradingTasksCount;
    return ctx.sendJson({
      serverNow: now(),
      exams: visible,
      myGradingTasks,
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
        canAccessGrading: canManageAny || myGradingTasks.length > 0,
        canAccessScores: canManageAny,
        canAccessReview: canManageAny || myGradingTasks.length > 0,
        hasAssignedGradingTasks: myGradingTasks.length > 0,
        pendingApprovalTotal: approvalPendingCount,
        ungradedApprovedTotal: canManageAny ? ungradedApprovedTotal : 0,
        openGradingTasksCount,
        approvalPendingCount,
        gradingPendingCount,
        reviewPendingCount: approvalPendingCount + openGradingTasksCount,
        ledTeamIds: userLedOrgTeamIds(user.id),
      },
    });
  });

  router.post('/', async (req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以创建考试。');
    const input = await ctx.readJson(4 * 1024 * 1024);
    if (isGitpolarAndroidRequest(req) && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
      fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
    }
    const created = createExamWithOptionalQuestions(user, input);
    return ctx.sendJson({ exam: hydrateExamSummary(created, user) }, 201);
  });

  router.get('/author-center', (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入编写试题。');
    const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
    const papers = allPapers
      .filter((paper) => canManageExam(user, paper))
      .map((paper) => hydratePaperSummary(paper, user));
    const { permissions } = buildManagerCenterData(user, { includeManagedExams: false });
    return ctx.sendJson({
      papers,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      permissions,
    });
  });

  router.get('/approval-center', (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入考卷审批。');
    const { managedExams, permissions } = buildManagerCenterData(user);
    return ctx.sendJson({
      managedExams,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions,
    });
  });

  const handleGradingCenter = (_req, _res, _p, ctx) => {
    const { user } = ctx;
    const canManageAny = canCreateExam(user);
    if (!canManageAny) {
      const myGradingTasks = listMyGradingTasks(user);
      if (myGradingTasks.length === 0) {
        fail(403, '在组长下发阅卷任务前，只有管理员和组长才能进入阅卷中心。');
      }
      return ctx.sendJson({
        roleMode: 'grader',
        managedExams: [],
        myGradingTasks,
      });
    }
    const { managedExams, myGradingTasks, permissions } = buildManagerCenterData(user);
    return ctx.sendJson({
      roleMode: 'manager',
      managedExams,
      myGradingTasks,
      permissions,
    });
  };
  router.get('/grading-center', handleGradingCenter);
  router.get('/review-center', handleGradingCenter);

  router.get('/scores-center', (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员和组长才能进入成绩汇总。');
    const { managedExams, permissions } = buildManagerCenterData(user);
    return ctx.sendJson({
      managedExams,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions,
    });
  });

  router.post('/import', async (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
    const input = await ctx.readJson(4 * 1024 * 1024);
    const created = createExamWithOptionalQuestions(user, input);
    const qRows = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC').all(created.id);
    return ctx.sendJson({
      exam: hydrateExamSummary(created, user),
      questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true })),
    }, 201);
  });

  router.on(['GET', 'HEAD'], `/files/:fileId${HEX_ID}`, async (req, res, routeParams, ctx) => {
    if (ctx.direct && !res) return ctx.passThrough();
    const { user } = ctx;
    const fileRow = db.prepare('SELECT * FROM exam_submission_files WHERE id=?').get(routeParams.fileId);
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
    return streamStoredFile(req, res, join(examFilesRoot, fileRow.storage_name), fileRow.original_name);
  });

  router.get('/grading-tasks', (_req, _res, _p, ctx) =>
    ctx.sendJson({ tasks: listMyGradingTasks(ctx.user) }));

  const loadGradingTaskContext = (user, assignmentId) => {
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
  };

  router.get(`/grading-tasks/:assignmentId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { assignmentRow, examRow } = loadGradingTaskContext(user, routeParams.assignmentId);
    const attemptIds = db
      .prepare('SELECT DISTINCT attempt_id FROM exam_grading_assignment_items WHERE assignment_id=?')
      .all(assignmentRow.id)
      .map((r) => r.attempt_id);
    for (const aid of attemptIds) {
      const aRow = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(aid);
      if (aRow) await reconcileAndJudgeAttempt(aRow, examRow);
    }
    const { assignmentRow: freshAssignment, examRow: freshExam } = loadGradingTaskContext(user, assignmentRow.id);
    return ctx.sendJson(hydrateGradingTaskWorkspace(freshAssignment, freshExam, user));
  });

  router.put(`/grading-tasks/:assignmentId${HEX_ID}/grade`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { assignmentRow, examRow } = loadGradingTaskContext(user, routeParams.assignmentId);
    const input = await ctx.readJson(1024 * 1024);
    return ctx.sendJson(submitGradingTaskGrades(user, assignmentRow, examRow, input));
  });
}

// ---------------------------------------------------------------------------
// 2. Independent Paper Library Routes (/api/exams/papers*)
// ---------------------------------------------------------------------------
function registerPaperRoutes(router) {
  router.get('/papers', (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
    const allPapers = db.prepare('SELECT * FROM exam_papers ORDER BY updated_at DESC, created_at DESC').all();
    const papers = allPapers.filter((p) => canManageExam(user, p)).map((p) => hydratePaperSummary(p, user));
    return ctx.sendJson({ papers, teams: listCanonicalTeams(), tracks: TRACK_PRESETS, filePresets: FILE_PRESETS });
  });

  router.post('/papers', async (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
    const input = await ctx.readJson(4 * 1024 * 1024);
    const created = createPaperWithOptionalQuestions(user, input);
    return ctx.sendJson({ paper: hydratePaperSummary(created, user) }, 201);
  });

  router.on(['PUT', 'PATCH', 'DELETE', 'HEAD'], '/papers', (_req, _res, _p, ctx) => {
    if (!canCreateExam(ctx.user)) fail(403, '只有管理员或各组组长可以管理试卷库。');
    fail(404, '未找到对应的考试接口。');
  });

  router.post('/papers/import', async (_req, _res, _p, ctx) => {
    const { user } = ctx;
    if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以导入试卷。');
    const input = await ctx.readJson(4 * 1024 * 1024);
    const created = createPaperWithOptionalQuestions(user, input);
    return ctx.sendJson({
      paper: hydratePaperSummary(created, user),
      questions: hydratePaperQuestions(created.id),
    }, 201);
  });

  router.get(`/papers/:paperId${HEX_ID}`, (_req, _res, routeParams, ctx) => {
    const paperRow = loadManagedPaper(ctx.user, routeParams.paperId);
    return ctx.sendJson({
      paper: hydratePaperSummary(paperRow, ctx.user),
      questions: hydratePaperQuestions(paperRow.id),
    });
  });

  router.patch(`/papers/:paperId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const paperRow = loadManagedPaper(user, routeParams.paperId);
    const input = await ctx.readJson();
    const meta = validateExamMetaInput({ ...input, status: 'draft' }, user, paperRow);
    const at = now();
    const updated = runTx(() => {
      const latestPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperRow.id);
      if (!latestPaper) fail(404, '找不到该试卷。');
      if (!canManageExam(user, latestPaper)) fail(403, '试卷归属或组长权限已变更，无权修改该试卷。');
      db.prepare(`
        UPDATE exam_papers SET
          title=?, description=?, team_id=?, track=?, scope=?,
          written_duration_min=?, has_practical=?, practical_duration_min=?,
          max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
          allowed_languages_json=?, updated_at=?
        WHERE id=?
      `).run(
        meta.title, meta.description, meta.teamId, meta.track, meta.scope,
        meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
        meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
        meta.allowedLanguagesJson, at, latestPaper.id,
      );
      return db.prepare('SELECT * FROM exam_papers WHERE id=?').get(latestPaper.id);
    });
    return ctx.sendJson({ paper: hydratePaperSummary(updated, user) });
  });

  router.delete(`/papers/:paperId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const paperRow = loadManagedPaper(ctx.user, routeParams.paperId);
    const assetPaths = runTx(() => {
      const latestPaper = assertPaperManageableInsideTx(ctx.user, paperRow.id);
      const pList = db
        .prepare('SELECT storage_name FROM exam_paper_assets WHERE paper_id=?')
        .all(latestPaper.id)
        .map((r) => r.storage_name);
      db.prepare('DELETE FROM exam_papers WHERE id=?').run(latestPaper.id);
      return pList;
    });
    await rm(join(examFilesRoot, 'paper-assets', paperRow.id), { recursive: true, force: true }).catch(() => {});
    for (const storageName of assetPaths) {
      await rm(join(examFilesRoot, storageName), { force: true }).catch(() => {});
    }
    return ctx.sendJson({ ok: true });
  });

  router.get(`/papers/:paperId${HEX_ID}/export`, (_req, _res, routeParams, ctx) => {
    const paperRow = loadManagedPaper(ctx.user, routeParams.paperId);
    const qRows = db
      .prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
      .all(paperRow.id);
    return ctx.sendJson({
      title: paperRow.title,
      description: paperRow.description,
      track: paperRow.track,
      teamId: paperRow.team_id,
      scope: paperRow.scope,
      writtenDurationMin: paperRow.written_duration_min,
      hasPractical: Boolean(paperRow.has_practical),
      practicalDurationMin: paperRow.practical_duration_min,
      maxViolations: paperRow.max_violations,
      graceMs: paperRow.grace_ms,
      showScoreAfterSubmit: false,
      showAnswerAfterGrade: Boolean(paperRow.show_answer_after_grade),
      allowedLanguages: parseJson(paperRow.allowed_languages_json, ['c', 'python'], 'exams.paper.allowed_languages'),
      questions: qRows.map((q) => ({
        section: q.section,
        sortOrder: q.sort_order,
        type: q.type,
        title: q.title,
        prompt: q.prompt,
        points: roundScore(q.points),
        config: parseJson(q.config_json, {}, 'exams.question.config'),
      })),
    });
  });

  router.post(`/papers/:paperId${HEX_ID}/publish`, async (req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const paperRow = loadManagedPaper(user, routeParams.paperId);
    const input = await ctx.readJson();
    if (isGitpolarAndroidRequest(req) && (input?.entryStartAt || input?.entryEndAt || input?.unlimitedEntryTime === false)) {
      fail(403, 'App 端暂未同步准入时间发布功能，请前往电脑网页端设置准入时间段。');
    }
    const published = await publishExamFromPaper(user, paperRow, input);
    return ctx.sendJson(published, 201);
  });

  router.on(['GET', 'HEAD'], `/papers/:paperId${HEX_ID}/assets/:assetId${HEX_ID}`, paperQA.downloadAsset);
  router.post(`/papers/:paperId${HEX_ID}/questions`, paperQA.createQuestion);
  router.post(`/papers/:paperId${HEX_ID}/questions/reorder`, paperQA.reorderQuestions);
  router.post(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}/assets`, paperQA.uploadAsset);
  router.delete(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}/assets/:assetId${HEX_ID}`, paperQA.deleteAsset);
  router.patch(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}`, paperQA.updateQuestion);
  router.delete(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}`, paperQA.deleteQuestion);

  // Preserve original paperMatch fallthrough semantics (auth check + '找不到请求的试卷接口。')
  const unmatchedPaperSubRoute = (_req, _res, routeParams, ctx) => {
    loadManagedPaper(ctx.user, routeParams.paperId);
    fail(404, '找不到请求的试卷接口。');
  };
  router.on(['POST', 'PUT', 'HEAD'], `/papers/:paperId${HEX_ID}`, unmatchedPaperSubRoute);
  router.on(ALL_HTTP_METHODS, `/papers/:paperId${HEX_ID}/:unmatched*`, unmatchedPaperSubRoute);
}

// ---------------------------------------------------------------------------
// 3. Candidate Attempt Routes (/api/exams/attempts/:attemptId*)
// ---------------------------------------------------------------------------
function registerAttemptRoutes(router) {
  const loadAttemptContext = (user, attemptId, { requireOwner = false } = {}) => {
    const attemptRow = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptId);
    if (!attemptRow) fail(404, '找不到该场考试记录。');
    const examRow = db.prepare('SELECT * FROM exams WHERE id=?').get(attemptRow.exam_id);
    if (!examRow) fail(404, '找不到所属考试。');
    const isOwner = attemptRow.user_id === user.id;
    const isManager = canManageExam(user, examRow);
    if (!isOwner && !isManager) fail(403, '无权访问他人考试记录。');
    if (requireOwner && !isOwner) fail(403, '只能操作本人正在进行的考卷。');
    return { attemptRow, examRow, isManager };
  };

  router.get(`/attempts/:attemptId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { attemptRow, examRow, isManager } = loadAttemptContext(ctx.user, routeParams.attemptId);
    const managerMode = isManager && ctx.params.get('manage') === '1';
    const fresh = await reconcileAndJudgeAttempt(attemptRow, examRow);
    return ctx.sendJson(hydrateAttemptPayload(fresh, examRow, ctx.user, { managerMode }));
  });

  router.post(`/attempts/:attemptId${HEX_ID}/heartbeat`, async (_req, _res, routeParams, ctx) => {
    const { attemptRow, examRow } = loadAttemptContext(ctx.user, routeParams.attemptId, { requireOwner: true });
    const fresh = await reconcileAndJudgeAttempt(attemptRow, examRow);
    if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
    const at = now();
    db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, fresh.id);
    return ctx.sendJson({
      ok: true,
      status: fresh.status,
      writtenFrozen: Boolean(fresh.written_frozen),
      serverNow: at,
      writtenDeadlineAt: fresh.written_deadline_at ? capDeadlineIso(fresh.written_deadline_at, examRow.entry_end_at) : null,
      practicalDeadlineAt: fresh.practical_deadline_at ? capDeadlineIso(fresh.practical_deadline_at, examRow.entry_end_at) : null,
      hardDeadlineAt: examRow.entry_end_at || null,
    });
  });

  router.put(`/attempts/:attemptId${HEX_ID}/answers/:questionId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { attemptRow, examRow } = loadAttemptContext(ctx.user, routeParams.attemptId, { requireOwner: true });
    const question = db
      .prepare('SELECT * FROM exam_questions WHERE id=? AND exam_id=?')
      .get(routeParams.questionId, examRow.id);
    if (!question) fail(404, '找不到该题目。');
    const input = await ctx.readJson(512 * 1024);
    const answerPayload = input.answer && typeof input.answer === 'object' ? input.answer : {};
    if (question.type === 'code') {
      const cfg = parseJson(question.config_json, {}, 'exams.question.config');
      const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
      const lang = normalizeLanguage(answerPayload.language || allowedLangs[0] || 'c');
      if (!lang || !allowedLangs.includes(lang)) {
        fail(400, `本题仅允许使用：${allowedLangs.join(' / ').toUpperCase()}`);
      }
      const code = typeof answerPayload.code === 'string' ? answerPayload.code : '';
      const scaffoldCheck = validateCodeScaffold(cfg, lang, code, { allowEmpty: true });
      if (!scaffoldCheck.valid) fail(400, scaffoldCheck.error);
    }
    const savedAt = runTx(() => {
      const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, question.section);
      const at = now();
      const written = upsertAnswerInsideTx(cur.id, question, answerPayload, at);
      if (!written) fail(409, '该题已冻结，无法修改。');
      db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
      return at;
    });
    return ctx.sendJson({ ok: true, savedAt });
  });

  const makeCodeActionHandler = (mode) => async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const input = await ctx.readJson(512 * 1024);
    const questionId = String(input.questionId || '').trim();
    const question = db
      .prepare("SELECT * FROM exam_questions WHERE id=? AND exam_id=? AND type='code'")
      .get(questionId, examRow.id);
    if (!question) fail(404, '找不到该编程题。');
    const cfg = parseJson(question.config_json, {}, 'exams.question.config');
    const allowedLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length ? cfg.allowedLanguages : ['c', 'python'];
    const lang = normalizeLanguage(input.language);
    if (!lang || !allowedLangs.includes(lang)) {
      fail(400, `本题仅允许使用：${allowedLangs.join(' / ').toUpperCase()}`);
    }
    const code = typeof input.code === 'string' ? input.code : '';
    const scaffoldCheck = validateCodeScaffold(cfg, lang, code);
    if (!scaffoldCheck.valid) fail(400, scaffoldCheck.error);

    const phaseSnapshot = runTx(() => {
      const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, question.section);
      const at = now();
      upsertAnswerInsideTx(cur.id, question, { language: lang, code }, at);
      db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
      return cur.status;
    });

    if (mode === 'compile') {
      const result = await compileCode({ language: lang, code });
      logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_compile', `${question.title} (${lang}) -> ${result.status}`);
      return ctx.sendJson({ result });
    }

    if (mode === 'run') {
      const result = await runCode({
        language: lang,
        code,
        stdin: typeof input.stdin === 'string' ? input.stdin : '',
        timeLimitMs: cfg.timeLimitMs,
        memoryLimitMb: cfg.memoryLimitMb,
      });
      logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_run', `${question.title} (${lang}) -> ${result.status}`);
      return ctx.sendJson({ result });
    }

    const testCases = Array.isArray(cfg.testCases) ? cfg.testCases : [];
    const codeHash = computeCodeSubmissionHash(lang, code, cfg);
    if (!testCases.length) {
      const result = await runCode({
        language: lang,
        code,
        stdin: cfg.sampleInput || '',
        timeLimitMs: cfg.timeLimitMs,
        memoryLimitMb: cfg.memoryLimitMb,
      });
      const stored = { ...result, codeHash, judgedAt: now(), noTestCases: true };
      runTx(() => {
        const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptRow.id);
        if (cur?.is_active && !['submitted', 'terminated_violation'].includes(cur.status) && !(question.section === 'written' && cur.written_frozen)) {
          db.prepare('UPDATE exam_answers SET code_result_json=?, updated_at=? WHERE attempt_id=? AND question_id=? AND frozen=0 AND answer_json=?')
            .run(JSON.stringify(stored), now(), cur.id, question.id, JSON.stringify({ language: lang, code }));
        }
      });
      return ctx.sendJson({ result: sanitizeCodeResultForCandidate(stored), autoScore: null });
    }

    const template = typeof cfg.starterCode?.[lang] === 'string' ? cfg.starterCode[lang] : '';
    const judged = await judgeCode({
      language: lang,
      code,
      testCases,
      timeLimitMs: cfg.timeLimitMs,
      memoryLimitMb: cfg.memoryLimitMb,
    });
    const isTransient = !judged.ok && ['BUSY', 'UNAVAILABLE'].includes(judged.status);
    const stored = { ...judged, codeHash: isTransient ? null : codeHash, judgedAt: now() };
    const autoScore = isScaffoldCodeAnswered(template, code) ? computeCodeScore(question, judged) : 0;
    runTx(() => {
      const cur = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(attemptRow.id);
      if (cur?.is_active && !['submitted', 'terminated_violation'].includes(cur.status) && !(question.section === 'written' && cur.written_frozen)) {
        db.prepare('UPDATE exam_answers SET code_result_json=?, auto_score=?, updated_at=? WHERE attempt_id=? AND question_id=? AND frozen=0 AND answer_json=?')
          .run(JSON.stringify(stored), autoScore, now(), cur.id, question.id, JSON.stringify({ language: lang, code }));
      }
    });
    logExamEvent(attemptRow.id, examRow.id, user.id, phaseSnapshot, 'code_judge', `${question.title} (${lang}) -> ${judged.status} (${judged.passedCount}/${judged.totalCount})`);
    return ctx.sendJson({
      result: sanitizeCodeResultForCandidate(stored),
      autoScore: null,
    });
  };

  router.post(`/attempts/:attemptId${HEX_ID}/code/compile`, makeCodeActionHandler('compile'));
  router.post(`/attempts/:attemptId${HEX_ID}/code/run`, makeCodeActionHandler('run'));
  router.post(`/attempts/:attemptId${HEX_ID}/code/judge`, makeCodeActionHandler('judge'));

  router.post(`/attempts/:attemptId${HEX_ID}/violation`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const input = await ctx.readFlexJson(1024 * 1024);
    const reasonKey = Object.hasOwn(VIOLATION_REASON_LABELS, input.reason) ? input.reason : 'other';
    const reasonLabel = VIOLATION_REASON_LABELS[reasonKey];
    const detailText = String(input.detail || reasonLabel).slice(0, 300);

    const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
    if (!fresh.is_active) fail(409, '该场考卷已失效或已被重置。');
    if (fresh.status !== 'written') {
      return ctx.sendJson({ ok: true, ignored: true, terminated: false, status: fresh.status });
    }

    const outcome = runTx(() => {
      const current = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
      if (!current || !current.is_active || current.status !== 'written') {
        return { ignored: true, terminated: false, status: current?.status || fresh.status };
      }
      saveDraftMapInsideTx(current, examRow.id, input.drafts, 'written');
      const nextCount = Number(current.violation_count || 0) + 1;
      const at = now();
      logExamEvent(current.id, examRow.id, user.id, 'written', `violation_${reasonKey}`, detailText);

      if (nextCount >= Math.max(1, Number(examRow.max_violations) || 1)) {
        db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(current.id);
        db.prepare(`
          UPDATE exam_attempts
          SET status='terminated_violation',
              review_status='pending_approval',
              written_frozen=1,
              written_submitted_at=COALESCE(written_submitted_at, ?),
              submitted_at=?,
              violation_count=?,
              terminated_reason=?,
              last_heartbeat_at=?,
              updated_at=?
          WHERE id=?
        `).run(at, at, nextCount, reasonLabel, at, at, current.id);
        recalculateAttemptScoresInsideTx(current.id, examRow.id, { markAutoOnlyGraded: true });
        notifyExamPendingApprovalInsideTx(examRow, current.id, user.id, `切屏强制交卷：${reasonLabel}`, at);
        return { ignored: false, terminated: true, status: 'terminated_violation', violationCount: nextCount, terminatedReason: reasonLabel };
      }

      db.prepare('UPDATE exam_attempts SET violation_count=?, last_heartbeat_at=?, updated_at=? WHERE id=?')
        .run(nextCount, at, at, current.id);
      return { ignored: false, terminated: false, status: 'written', violationCount: nextCount, terminatedReason: '' };
    });

    if (outcome.terminated) {
      await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, 'written');
      runTx(() => {
        recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: true });
      });
    }

    const updated = db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    return ctx.sendJson({
      ok: true,
      ...outcome,
      payload: outcome.terminated ? hydrateAttemptPayload(updated, examRow, user) : undefined,
    });
  });

  router.post(`/attempts/:attemptId${HEX_ID}/finish-written`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const input = await ctx.readJson(1024 * 1024);
    const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
    if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
    if (fresh.status === 'practical') {
      const judged = await reconcileAndJudgeAttempt(fresh, examRow);
      return ctx.sendJson(hydrateAttemptPayload(judged, examRow, user));
    }
    if (fresh.status !== 'written') {
      fail(409, '当前考卷不在笔试阶段。');
    }

    runTx(() => {
      const cur = assertAttemptWritableInsideTx(fresh.id, examRow, 'written');
      saveDraftMapInsideTx(cur, examRow.id, input.drafts, 'written');
      const at = now();
      db.prepare("UPDATE exam_answers SET frozen=1 WHERE attempt_id=? AND section='written'").run(cur.id);
      logExamEvent(cur.id, examRow.id, user.id, 'written', 'written_frozen', '考生提交笔试部分，笔试答案已永久冻结');

      if (examRow.has_practical) {
        const practicalDeadline = capDeadlineIso(addMinutesIso(at, examRow.practical_duration_min), examRow.entry_end_at);
        db.prepare(`
          UPDATE exam_attempts
          SET status='practical',
              written_frozen=1,
              written_submitted_at=?,
              practical_started_at=?,
              practical_deadline_at=?,
              last_heartbeat_at=?,
              updated_at=?
          WHERE id=?
        `).run(at, at, practicalDeadline, at, at, cur.id);
        logExamEvent(cur.id, examRow.id, user.id, 'practical', 'practical_entered', '进入实机阶段，已解除切屏限制');
      } else {
        db.prepare(`
          UPDATE exam_attempts
          SET status='submitted',
              review_status='pending_approval',
              written_frozen=1,
              written_submitted_at=?,
              submitted_at=?,
              last_heartbeat_at=?,
              updated_at=?
          WHERE id=?
        `).run(at, at, at, at, cur.id);
        logExamEvent(cur.id, examRow.id, user.id, 'written', 'submitted', '考生完成笔试并交卷');
        notifyExamPendingApprovalInsideTx(examRow, cur.id, user.id, '已完成笔试并交卷', at);
      }
      recalculateAttemptScoresInsideTx(cur.id, examRow.id, { markAutoOnlyGraded: !examRow.has_practical });
    });

    await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, 'written');
    const finalRow = runTx(() => {
      recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: !examRow.has_practical });
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
    return ctx.sendJson(hydrateAttemptPayload(finalRow, examRow, user));
  });

  router.post(`/attempts/:attemptId${HEX_ID}/files`, async (req, _res, routeParams, ctx) => {
    if (ctx.direct) fail(415, '请使用文件表单上传文件。');
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
    if (!fresh.is_active) fail(409, '该场考卷已被重置或失效，请刷新页面。');
    if (fresh.status !== 'practical') {
      fail(409, fresh.status === 'written'
        ? '笔试阶段禁止上传实机文件，请先完成笔试并进入实机阶段。'
        : '考试已交卷，无法继续上传文件。');
    }
    await mkdir(join(examFilesRoot, fresh.id), { recursive: true });
    const fileId = randomUUID();
    const tmpPath = join(examFilesRoot, fresh.id, `.tmp-${fileId}`);
    const parsed = await parseMultipartUploadToFile(req, tmpPath, {
      maxFileBytes: MAX_EXAM_FILE_BYTES,
      allowedFields: new Set(['questionId']),
    });

    const questionId = String(parsed.fields.questionId || '').trim();
    const question = db
      .prepare("SELECT * FROM exam_questions WHERE id=? AND exam_id=? AND section='practical'")
      .get(questionId, examRow.id);
    if (!question) {
      await rm(tmpPath, { force: true }).catch(() => {});
      fail(404, '找不到对应的实机题目。');
    }
    const cfg = parseJson(question.config_json, {}, 'exams.question.config');
    const allowedExt = question.type === 'file_upload'
      ? (cfg.allowedExtensions || FILE_PRESETS.all.extensions)
      : FILE_PRESETS.embedded.extensions;
    const maxFilesForQ = question.type === 'file_upload' ? (Number(cfg.maxFiles) || 10) : 5;
    const maxFileBytesForQ = question.type === 'file_upload'
      ? Math.min(MAX_EXAM_FILE_BYTES, (Number(cfg.maxFileMb) || 100) * 1024 * 1024)
      : MAX_EXAM_FILE_BYTES;

    if (parsed.sizeBytes > maxFileBytesForQ) {
      await rm(tmpPath, { force: true }).catch(() => {});
      fail(413, `单文件不能超过 ${Math.round(maxFileBytesForQ / 1024 / 1024)} MiB。`);
    }
    if (!isAllowedUploadExt(parsed.fileName, allowedExt)) {
      await rm(tmpPath, { force: true }).catch(() => {});
      fail(400, `不支持该文件格式（${extractFileExt(parsed.fileName) || '无扩展名'}）。本题允许格式：${allowedExt.join(' ')}`);
    }

    const storageName = `${fresh.id}/${fileId}.bin`;
    const finalPath = join(examFilesRoot, storageName);
    const ext = extractFileExt(parsed.fileName);
    let committed = false;

    try {
      await rename(tmpPath, finalPath);
      const record = runTx(() => {
        const cur = assertAttemptWritableInsideTx(fresh.id, examRow, 'practical');
        const totals = db
          .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM exam_submission_files WHERE attempt_id=?')
          .get(cur.id);
        if (Number(totals.cnt) >= MAX_ATTEMPT_FILE_COUNT) {
          fail(400, `单场考试最多上传 ${MAX_ATTEMPT_FILE_COUNT} 个实机文件。`);
        }
        if (Number(totals.bytes) + parsed.sizeBytes > MAX_ATTEMPT_TOTAL_FILE_BYTES) {
          fail(413, `实机文件总大小不能超过 ${Math.round(MAX_ATTEMPT_TOTAL_FILE_BYTES / 1024 / 1024)} MiB。`);
        }
        const qCnt = db
          .prepare('SELECT COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id=? AND question_id=?')
          .get(cur.id, question.id).cnt;
        if (Number(qCnt) >= maxFilesForQ) {
          fail(400, `本题最多上传 ${maxFilesForQ} 个文件，请先删除旧文件后再重传。`);
        }
        const at = now();
        db.prepare(`
          INSERT INTO exam_submission_files(id, attempt_id, question_id, user_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(fileId, cur.id, question.id, user.id, parsed.fileName, ext, parsed.mimeType, parsed.sizeBytes, parsed.sha256, storageName, at);
        db.prepare('UPDATE exam_attempts SET last_heartbeat_at=?, updated_at=? WHERE id=?').run(at, at, cur.id);
        logExamEvent(cur.id, examRow.id, user.id, 'practical', 'file_uploaded', `${question.title}: ${parsed.fileName} (${parsed.sizeBytes} B)`);
        return db.prepare('SELECT * FROM exam_submission_files WHERE id=?').get(fileId);
      });
      committed = true;

      return ctx.sendJson({
        file: {
          id: record.id,
          attemptId: record.attempt_id,
          questionId: record.question_id,
          originalName: record.original_name,
          ext: record.ext,
          sizeBytes: record.size_bytes,
          sha256: record.sha256,
          url: `/api/exams/files/${encodeURIComponent(record.id)}`,
          createdAt: record.created_at,
        },
      }, 201);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (!committed) {
        await rm(finalPath, { force: true }).catch(() => {});
      }
      throw error;
    }
  });

  router.delete(`/attempts/:attemptId${HEX_ID}/files/:fileId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const deletedRow = runTx(() => {
      const cur = assertAttemptWritableInsideTx(attemptRow.id, examRow, 'practical');
      const fileRow = db
        .prepare('SELECT * FROM exam_submission_files WHERE id=? AND attempt_id=?')
        .get(routeParams.fileId, cur.id);
      if (!fileRow) fail(404, '找不到该文件。');
      db.prepare('DELETE FROM exam_submission_files WHERE id=? AND attempt_id=?').run(fileRow.id, cur.id);
      logExamEvent(cur.id, examRow.id, user.id, 'practical', 'file_deleted', fileRow.original_name);
      return fileRow;
    });
    await rm(join(examFilesRoot, deletedRow.storage_name), { force: true }).catch(() => {});
    return ctx.sendJson({ ok: true });
  });

  router.post(`/attempts/:attemptId${HEX_ID}/submit`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const { attemptRow, examRow } = loadAttemptContext(user, routeParams.attemptId, { requireOwner: true });
    const input = await ctx.readJson(1024 * 1024);
    const fresh = reconcileAttemptDeadlines(attemptRow, examRow);
    if (!fresh.is_active) fail(409, '该场考卷已被管理员重置，请刷新页面。');
    if (['submitted', 'terminated_violation'].includes(fresh.status)) {
      const judged = await reconcileAndJudgeAttempt(fresh, examRow);
      return ctx.sendJson(hydrateAttemptPayload(judged, examRow, user));
    }
    if (fresh.status === 'written' && examRow.has_practical) {
      fail(409, '本场考试包含实机阶段，请先点击「完成笔试，进入实机」。');
    }

    const activeSection = fresh.status === 'practical' ? 'practical' : 'written';
    runTx(() => {
      const cur = assertAttemptWritableInsideTx(fresh.id, examRow, activeSection);
      saveDraftMapInsideTx(cur, examRow.id, input.drafts, activeSection);
      const at = now();
      db.prepare('UPDATE exam_answers SET frozen=1 WHERE attempt_id=?').run(cur.id);
      db.prepare(`
        UPDATE exam_attempts
        SET status='submitted',
            review_status='pending_approval',
            written_frozen=1,
            written_submitted_at=COALESCE(written_submitted_at, ?),
            submitted_at=?,
            last_heartbeat_at=?,
            updated_at=?
        WHERE id=?
      `).run(at, at, at, at, cur.id);
      logExamEvent(cur.id, examRow.id, user.id, cur.status, 'submitted', '考生确认最终交卷');
      recalculateAttemptScoresInsideTx(cur.id, examRow.id, { markAutoOnlyGraded: true });
      notifyExamPendingApprovalInsideTx(examRow, cur.id, user.id, '已完成全部考核并交卷', at);
    });

    await autoJudgeFrozenCodeQuestions(fresh.id, examRow.id, activeSection);
    const finalized = runTx(() => {
      recalculateAttemptScoresInsideTx(fresh.id, examRow.id, { markAutoOnlyGraded: true });
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(fresh.id);
    });
    return ctx.sendJson(hydrateAttemptPayload(finalized, examRow, user));
  });
}

// ---------------------------------------------------------------------------
// 4. Exam-Scoped Administration, Start, Approval, Grading & Export Routes
// ---------------------------------------------------------------------------
function registerExamAdminRoutes(router) {
  router.get(`/:examId${HEX_ID}`, (_req, _res, routeParams, ctx) => {
    const { user, params } = ctx;
    const examRow = loadExamOrFail(routeParams.examId);
    const isManager = canManageExam(user, examRow);
    const wantsManage = params.get('manage') === '1';
    if (wantsManage && !isManager) fail(403, '只有管理员或本组组长可以编辑该试卷。');
    const manage = wantsManage && isManager;
    if (!manage && !canTakeExam(user, examRow)) fail(403, '当前账号无权查看该考试。');

    const myAttempt = db
      .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1')
      .get(examRow.id, user.id);
    const summary = hydrateExamSummary(examRow, user, myAttempt || null);
    if (!manage) {
      return ctx.sendJson({ serverNow: now(), exam: summary });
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
    return ctx.sendJson({
      serverNow: now(),
      exam: summary,
      questions: qRows.map((q) => hydrateQuestion(q, { managerMode: true, assets: assetsByQ.get(q.id) || [] })),
    });
  });

  router.patch(`/:examId${HEX_ID}`, async (req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const examRow = loadManagedExam(user, routeParams.examId, '无权修改该考试设置。');
    const input = await ctx.readJson();
    if (
      isGitpolarAndroidRequest(req)
      && (input?.entryStartAt !== undefined || input?.entryEndAt !== undefined || input?.unlimitedEntryTime !== undefined)
    ) {
      fail(403, 'App 端暂未同步准入时间配置，请前往电脑网页端操作。');
    }
    const meta = validateExamMetaInput(input, user, examRow);
    const updated = runTx(() => {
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
    return ctx.sendJson({ exam: hydrateExamSummary(updated, user) });
  });

  router.delete(`/:examId${HEX_ID}`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const examRow = loadManagedExam(user, routeParams.examId, '无权删除该考试。');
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
    return ctx.sendJson({ ok: true });
  });

  router.post(`/:examId${HEX_ID}/save-as-paper`, async (_req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const examRow = loadManagedExam(user, routeParams.examId, '无权将该考试保存为试卷。');
    const input = await ctx.readJson();
    const paper = await saveExamAsPaper(user, examRow, input);
    return ctx.sendJson({ paper }, 201);
  });

  router.get(`/:examId${HEX_ID}/export`, (_req, _res, routeParams, ctx) => {
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '无权导出该试卷。');
    const qRows = db
      .prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
      .all(examRow.id);
    return ctx.sendJson({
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
    });
  });

  router.post(`/:examId${HEX_ID}/start`, async (req, _res, routeParams, ctx) => {
    const { user } = ctx;
    const examRow = loadExamOrFail(routeParams.examId);
    const isManager = canManageExam(user, examRow);
    if (!isManager && hasNonCancelledGradingAssignment(user.id, examRow.id)) {
      fail(403, '你已被指派为本场考试的阅卷人，无法再作为考生参加本场考试。');
    }
    if (!canTakeExam(user, examRow)) fail(403, '当前考试未发布或未对你的分组开放。');
    const hasEntryWindow = Boolean(examRow.entry_start_at && examRow.entry_end_at);
    if (hasEntryWindow && isGitpolarAndroidRequest(req)) {
      fail(403, '本场考试启用了准入时间控制，App 端暂未同步该功能，请使用电脑浏览器访问网页端参加考试。');
    }
    const existing = db
      .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1')
      .get(examRow.id, user.id);
    if (existing) {
      const fresh = await reconcileAndJudgeAttempt(existing, examRow);
      return ctx.sendJson(hydrateAttemptPayload(fresh, examRow, user));
    }
    const preEntryState = computeExamEntryState(examRow);
    if (preEntryState === 'upcoming') {
      fail(403, '尚未到达本场考试准入时间，请在准入时间段内点击开始考试。');
    }
    if (preEntryState === 'closed') {
      fail(403, '本场考试准入时间已结束，无法开始考试。');
    }
    const qCounts = db
      .prepare('SELECT section, COUNT(*) AS cnt FROM exam_questions WHERE exam_id=? GROUP BY section')
      .all(examRow.id);
    const writtenCount = Number(qCounts.find((r) => r.section === 'written')?.cnt || 0);
    const practicalCount = Number(qCounts.find((r) => r.section === 'practical')?.cnt || 0);
    if (writtenCount === 0 && (practicalCount === 0 || !examRow.has_practical)) {
      fail(409, '该试卷暂无可作答题目，暂时无法开考。');
    }

    const created = runTx(() => {
      const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
      if (!latestExam) fail(404, '找不到该考试。');
      const again = db
        .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND user_id=? AND is_active=1')
        .get(latestExam.id, user.id);
      if (again) return again;
      const at = now();
      const txEntryState = computeExamEntryState(latestExam, Date.parse(at));
      if (txEntryState === 'upcoming') {
        fail(403, '尚未到达本场考试准入时间，请在准入时间段内点击开始考试。');
      }
      if (txEntryState === 'closed') {
        fail(403, '本场考试准入时间已结束，无法开始考试。');
      }
      const maxNum = db
        .prepare('SELECT COALESCE(MAX(attempt_number), 0) AS n FROM exam_attempts WHERE exam_id=? AND user_id=?')
        .get(latestExam.id, user.id).n;
      const id = randomUUID();
      const startInPractical = writtenCount === 0 && Boolean(latestExam.has_practical);
      const status = startInPractical ? 'practical' : 'written';
      const writtenDeadline = startInPractical
        ? null
        : capDeadlineIso(addMinutesIso(at, latestExam.written_duration_min), latestExam.entry_end_at);
      const practicalDeadline = startInPractical
        ? capDeadlineIso(addMinutesIso(at, latestExam.practical_duration_min), latestExam.entry_end_at)
        : null;
      db.prepare(`
        INSERT INTO exam_attempts(
          id, exam_id, user_id, attempt_number, is_active, status,
          started_at, written_deadline_at, written_frozen,
          practical_started_at, practical_deadline_at, last_heartbeat_at, updated_at
        ) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, latestExam.id, user.id, Number(maxNum) + 1, status,
        at, writtenDeadline, Number(startInPractical),
        startInPractical ? at : null, practicalDeadline, at, at,
      );
      logExamEvent(id, latestExam.id, user.id, status, 'started', startInPractical ? '直接开始实机考试' : '进入全屏并开始笔试');
      return db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(id);
    });
    const latestExamAfterTx = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id) || examRow;
    return ctx.sendJson(hydrateAttemptPayload(created, latestExamAfterTx, user), 201);
  });

  // Shared Question & Asset CRUD routes
  router.on(['GET', 'HEAD'], `/:examId${HEX_ID}/assets/:assetId${HEX_ID}`, examQA.downloadAsset);
  router.post(`/:examId${HEX_ID}/questions`, examQA.createQuestion);
  router.post(`/:examId${HEX_ID}/questions/reorder`, examQA.reorderQuestions);
  router.post(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}/assets`, examQA.uploadAsset);
  router.delete(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}/assets/:assetId${HEX_ID}`, examQA.deleteAsset);
  router.patch(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}`, examQA.updateQuestion);
  router.delete(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}`, examQA.deleteQuestion);

  router.get(`/:examId${HEX_ID}/attempts`, (_req, _res, routeParams, ctx) => {
    const { user, params } = ctx;
    const examRow = loadManagedExam(user, routeParams.examId, '无权查看监考与阅卷列表。');
    const includeHistory = params.get('history') === '1';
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
    return ctx.sendJson({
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
    });
  });

  router.post(`/:examId${HEX_ID}/attempts/approve-batch`, async (_req, _res, routeParams, ctx) => {
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '只有管理员或本组组长可以审批考卷。');
    const input = await ctx.readJson();
    return ctx.sendJson(await approveExamAttemptsBatch(ctx.user, examRow, input));
  });

  router.get(`/:examId${HEX_ID}/grading-assignments`, (_req, _res, routeParams, ctx) => {
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '只有管理员或本组组长可以管理阅卷任务。');
    return ctx.sendJson(buildExamGradingAssignmentsOverview(ctx.user, examRow));
  });

  router.post(`/:examId${HEX_ID}/grading-assignments`, async (_req, _res, routeParams, ctx) => {
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '只有管理员或本组组长可以管理阅卷任务。');
    const input = await ctx.readJson(1024 * 1024);
    const createdSummary = createExamGradingAssignment(ctx.user, examRow, input);
    return ctx.sendJson({ assignment: createdSummary }, 201);
  });

  router.delete(`/:examId${HEX_ID}/grading-assignments/:assignmentId${HEX_ID}`, (_req, _res, routeParams, ctx) => {
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '无权撤回阅卷任务。');
    const existingAssign = db
      .prepare('SELECT * FROM exam_grading_assignments WHERE id=? AND exam_id=?')
      .get(routeParams.assignmentId, examRow.id);
    if (!existingAssign) fail(404, '找不到该阅卷任务。');
    cancelExamGradingAssignment(ctx.user, examRow, existingAssign);
    return ctx.sendJson({ ok: true });
  });

  const loadManagedAttemptTarget = (user, examId, attemptId) => {
    const examRow = loadManagedExam(user, examId, '无权执行监考或阅卷操作。');
    const targetAttempt = db.prepare('SELECT * FROM exam_attempts WHERE id=? AND exam_id=?').get(attemptId, examRow.id);
    if (!targetAttempt) fail(404, '找不到该考生记录。');
    return { examRow, targetAttempt };
  };

  router.get(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/detail`, async (_req, _res, routeParams, ctx) => {
    const { examRow, targetAttempt } = loadManagedAttemptTarget(ctx.user, routeParams.examId, routeParams.attemptId);
    const judged = await reconcileAndJudgeAttempt(targetAttempt, examRow);
    return ctx.sendJson(hydrateAttemptPayload(judged, examRow, ctx.user, { managerMode: true }));
  });

  router.post(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/approve`, async (_req, _res, routeParams, ctx) => {
    const { examRow, targetAttempt } = loadManagedAttemptTarget(ctx.user, routeParams.examId, routeParams.attemptId);
    const input = await ctx.readJson();
    return ctx.sendJson(await approveSingleExamAttempt(ctx.user, examRow, targetAttempt, input));
  });

  router.put(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/grade`, async (_req, _res, routeParams, ctx) => {
    const { examRow, targetAttempt } = loadManagedAttemptTarget(ctx.user, routeParams.examId, routeParams.attemptId);
    const input = await ctx.readJson();
    return ctx.sendJson(await gradeExamAttemptAsManager(ctx.user, examRow, targetAttempt, input));
  });

  router.post(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/reset`, (_req, _res, routeParams, ctx) => {
    const { examRow, targetAttempt } = loadManagedAttemptTarget(ctx.user, routeParams.examId, routeParams.attemptId);
    resetExamAttemptAsManager(ctx.user, examRow, targetAttempt);
    return ctx.sendJson({ ok: true });
  });

  router.get(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/files.zip`, async (_req, res, routeParams, ctx) => {
    if (ctx.direct && !res) return ctx.passThrough();
    const { examRow, targetAttempt } = loadManagedAttemptTarget(ctx.user, routeParams.examId, routeParams.attemptId);
    return streamAttemptZip(res, examRow, [targetAttempt]);
  });

  router.get(`/:examId${HEX_ID}/submissions.zip`, async (_req, res, routeParams, ctx) => {
    if (ctx.direct && !res) return ctx.passThrough();
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '无权打包下载全部考生实机文件。');
    const rows = db.prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY started_at ASC').all(examRow.id);
    return streamAttemptZip(res, examRow, rows);
  });

  router.get(`/:examId${HEX_ID}/grades.csv`, (_req, res, routeParams, ctx) => {
    if (ctx.direct && !res) return ctx.passThrough();
    const examRow = loadManagedExam(ctx.user, routeParams.examId, '无权导出成绩表。');
    sendExamGradesCsv(res, examRow);
  });
}

const examsRouter = createRouter({ prefix: '/api/exams', methodNotAllowed: false });
registerCenterRoutes(examsRouter);
registerPaperRoutes(examsRouter);
registerAttemptRoutes(examsRouter);
registerExamAdminRoutes(examsRouter);

function buildSearchParams(paramsOrQuery) {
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

export async function examsApi(req, res, pathname, params) {
  const method = req.method;
  const mutate = !['GET', 'HEAD'].includes(method);
  const user = requireExamUser(req, mutate);
  if (pathname === '/api/exams/') {
    fail(404, '未找到对应的考试接口。');
  }
  const ctx = {
    user,
    params: buildSearchParams(params),
    direct: false,
    passThrough: () => DIRECT_PASS_THROUGH,
    readJson: (maxBytes) => body(req, maxBytes),
    readFlexJson: (maxBytes) => readFlexibleJson(req, maxBytes),
    sendJson: (payload, status = 200) => json(res, payload, status),
  };
  const handled = await examsRouter.dispatch(req, res, pathname, ctx);
  if (!handled) {
    fail(404, '未找到对应的考试接口。');
  }
}

async function invokeExamsDirect({
  user,
  method = 'GET',
  pathname,
  query,
  params,
  body: inputBody,
  jsonBody,
  headers = {},
} = {}) {
  if (!user || typeof user !== 'object') {
    fail(401, '请先登录 gitpolar 后再进入在线考试系统。');
  }
  if (pathname === '/api/exams/') {
    fail(404, '未找到对应的考试接口。');
  }
  const payloadObj =
    jsonBody !== undefined
      ? jsonBody
      : inputBody !== undefined && inputBody !== null
        ? inputBody
        : {};
  const pseudoReq = {
    method: String(method || 'GET').toUpperCase(),
    url: pathname,
    headers,
  };
  let responded = false;
  let passedThrough = false;
  const ctx = {
    user,
    params: params instanceof URLSearchParams ? params : buildSearchParams(query),
    direct: true,
    result: undefined,
    statusCode: 200,
    passThrough: () => {
      passedThrough = true;
      return DIRECT_PASS_THROUGH;
    },
    readJson: async () => (payloadObj && typeof payloadObj === 'object' ? payloadObj : {}),
    readFlexJson: async () => (payloadObj && typeof payloadObj === 'object' ? payloadObj : {}),
    sendJson: (payload, status = 200) => {
      responded = true;
      ctx.statusCode = status;
      ctx.result = payload;
    },
  };
  const handled = await examsRouter.dispatch(pseudoReq, null, pathname, ctx);
  if (!handled) {
    fail(404, '未找到对应的考试接口。');
  }
  if (passedThrough) return DIRECT_PASS_THROUGH;
  return responded ? ctx.result : { ok: true };
}

export const examsService = Object.freeze({
  invoke: invokeExamsDirect,
  request(user, method, pathname, { query, jsonBody, headers } = {}) {
    return invokeExamsDirect({ user, method, pathname, query, jsonBody, headers });
  },
});
