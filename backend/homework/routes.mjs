/**
 * @file       routes.mjs
 * @brief      作业中心声明式 HTTP 路由（Center / Submissions / HomeworkAdmin）与直调领域服务（Layer 5）。
 */

import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { db, now } from '../store.mjs';
import { body, fail, json } from '../auth.mjs';
import { homeworkFilesRoot } from '../config.mjs';
import { createNotification } from '../notifications.mjs';
import {
  cancelPendingHomeworkFeishuForUsersTx,
  cancelPendingHomeworkFeishuTx,
  enqueueHomeworkFeishuNotificationsTx,
  getHomeworkFeishuStatus,
  kickHomeworkNotifications,
  retryHomeworkNotifications,
} from '../homework-notify.mjs';
import { afterCommitOnce, runTx } from '../core/tx.mjs';
import { createRouter } from '../core/router.mjs';
import {
  BLOCKED_UPLOAD_EXTENSIONS,
  extractFileExt,
  isAllowedUploadExt,
  parseMultipartUploadToFile,
  streamStoredFile,
} from '../core/upload.mjs';
import {
  FILE_PRESETS,
  INLINE_IMAGE_MIMES,
  INLINE_VIDEO_MIMES,
  MAX_HOMEWORK_ASSET_BYTES,
  MAX_HOMEWORK_FILE_BYTES,
  MAX_SUBMISSION_FILE_COUNT,
  MAX_SUBMISSION_TOTAL_FILE_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  QUESTION_TYPES,
  REVIEW_STATUS_LABELS,
  TEXT_PREVIEW_EXTS,
  TRACK_PRESETS,
  ensureHomeworkSchema,
} from './schema.mjs';
import {
  canCreateHomework,
  canManageHomework,
  canViewOrSubmitHomework,
  classifyFileMeta,
  displayNameOf,
  getExpectedMembersForHomework,
  getHomeworkTargetUserIds,
  listAssignableMembersForManager,
  listCanonicalTeams,
  parseJson,
  replaceHomeworkTargetsInsideTx,
  requireHomeworkUser,
  roundScore,
  trackLabelFor,
  userSummaryMap,
} from './access.mjs';
import {
  assertHomeworkManageableInsideTx,
  assertSubmissionWritableInsideTx,
  createHomeworkWithOptionalQuestions,
  hydrateAsset,
  hydrateHomeworkQuestions,
  hydrateHomeworkSummary,
  hydrateQuestion,
  hydrateSubmissionPayload,
  insertHomeworkQuestionInsideTx,
  logHomeworkEvent,
  normalizeQuestionConfig,
  notifyHomeworkPublishedInsideTx,
  recalculateSubmissionScoresInsideTx,
  resolveQuestionAllowedExtensions,
  saveHomeworkSubmissionAnswer,
  startHomeworkSubmission,
  validateHomeworkMetaInput,
  withdrawHomeworkSubmission,
} from './submissions.mjs';
import {
  approveHomeworkSubmission,
  approveHomeworkSubmissionsBatch,
  buildPermissionsSnapshot,
  cancelHomeworkGradingAssignment,
  cancelHomeworkTasksInsideTx,
  createHomeworkGradingAssignment,
  getHomeworkGradingAssignmentsOverview,
  gradeHomeworkSubmissionByManager,
  hasAnyAssignedHomeworkTask,
  hasAssignedGradingItem,
  hydrateGradingTaskWorkspace,
  listMyGradingTasks,
  pruneOpenAssignmentsForQuestionInsideTx,
  registerHomeworkAutoApprovalHandler,
  submitGradingTaskItems,
  submitHomeworkSubmission,
} from './grading.mjs';
import { sendHomeworkStatsCsv, streamSubmissionsZip } from './export.mjs';

ensureHomeworkSchema();
registerHomeworkAutoApprovalHandler();

/* -------------------- Lookup & Authorization Guards -------------------- */

function loadHomeworkOrFail(homeworkId) {
  const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(homeworkId);
  if (!hwRow) fail(404, '找不到该作业。');
  return hwRow;
}

function loadManagedHomeworkOrFail(user, homeworkId, forbiddenMessage) {
  const hwRow = loadHomeworkOrFail(homeworkId);
  if (!canManageHomework(user, hwRow)) fail(403, forbiddenMessage);
  return hwRow;
}

function loadAuthorizedSubmission(user, submissionId, { requireOwner = false } = {}) {
  const subRow = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(submissionId);
  if (!subRow) fail(404, '找不到该作业提交记录。');
  const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(subRow.homework_id);
  if (!hwRow) fail(404, '找不到所属作业。');
  const isOwner = subRow.user_id === user.id;
  const isManager = canManageHomework(user, hwRow);
  if (!isOwner && !isManager) fail(403, '无权访问他人的作业提交记录。');
  if (requireOwner && !isOwner) fail(403, '只有作业提交者本人可以修改作答内容。');
  return { subRow, hwRow, isOwner, isManager };
}

function loadAuthorizedGradingAssignment(user, assignmentId) {
  const assignmentRow = db
    .prepare('SELECT * FROM homework_grading_assignments WHERE id=?')
    .get(assignmentId);
  if (!assignmentRow) fail(404, '找不到该作业批改任务。');
  const hwRow = db.prepare('SELECT * FROM homeworks WHERE id=?').get(assignmentRow.homework_id);
  if (!hwRow) fail(404, '找不到所属作业。');
  const isAssignee = assignmentRow.assignee_id === user.id;
  const isManager = canManageHomework(user, hwRow);
  if (!isAssignee && !isManager) fail(403, '无权访问他人的作业批改任务。');
  if (assignmentRow.status === 'cancelled' && !isManager) {
    fail(410, '该作业批改任务已被组长撤回。');
  }
  return { assignmentRow, hwRow, isAssignee, isManager };
}

function loadManagedSubmissionOrFail(user, homeworkId, submissionId) {
  const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权执行作业审批或批改操作。');
  const targetSub = db
    .prepare('SELECT * FROM homework_submissions WHERE id=? AND homework_id=?')
    .get(submissionId, hwRow.id);
  if (!targetSub) fail(404, '找不到该成员的作业提交记录。');
  return { hwRow, targetSub };
}

/* -------------------- Shared Upload & Streaming Helpers -------------------- */

function streamHomeworkFile(req, res, filePath, originalName, query) {
  const inline = query.get('inline') === '1' || query.get('inline') === 'true';
  const previewText = query.get('preview') === 'text';
  return streamStoredFile(req, res, filePath, originalName, {
    inline,
    previewText,
    maxTextPreviewBytes: MAX_TEXT_PREVIEW_BYTES,
    inlineImageMimes: INLINE_IMAGE_MIMES,
    inlineVideoMimes: INLINE_VIDEO_MIMES,
    textPreviewExts: TEXT_PREVIEW_EXTS,
  });
}

async function handleReferenceAssetUpload(req, res, user, hwRow, questionRow = null) {
  await mkdir(join(homeworkFilesRoot, 'assets', hwRow.id), { recursive: true });
  const assetId = randomUUID();
  const tmpPath = join(homeworkFilesRoot, 'assets', hwRow.id, `.tmp-${assetId}`);
  const parsed = await parseMultipartUploadToFile(req, tmpPath, {
    maxFileBytes: MAX_HOMEWORK_ASSET_BYTES,
    allowedFields: new Set(),
  });
  if (BLOCKED_UPLOAD_EXTENSIONS.has(extname(parsed.fileName.toLowerCase()))) {
    await rm(tmpPath, { force: true }).catch(() => {});
    fail(
      400,
      questionRow
        ? '不允许上传可执行程序作为题目附件，请打包为 ZIP。'
        : '不允许上传可执行程序作为作业附件，请打包为 ZIP。',
    );
  }
  const ext = extractFileExt(parsed.fileName);
  const storageName = `assets/${hwRow.id}/${assetId}.bin`;
  const finalPath = join(homeworkFilesRoot, storageName);
  let committed = false;
  try {
    await rename(tmpPath, finalPath);
    const at = now();
    runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      let targetQuestionId = null;
      if (questionRow) {
        const curQ = db
          .prepare('SELECT id FROM homework_questions WHERE id=? AND homework_id=?')
          .get(questionRow.id, latest.id);
        if (!curQ) fail(404, '找不到该题目。');
        targetQuestionId = curQ.id;
      }
      db.prepare(`
        INSERT INTO homework_assets(id, homework_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        assetId,
        latest.id,
        targetQuestionId,
        parsed.fileName,
        ext,
        parsed.mimeType,
        parsed.sizeBytes,
        parsed.sha256,
        storageName,
        user.id,
        at,
      );
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
    });
    committed = true;
    return json(
      res,
      {
        asset: hydrateAsset({
          id: assetId,
          homework_id: hwRow.id,
          question_id: questionRow ? questionRow.id : null,
          original_name: parsed.fileName,
          size_bytes: parsed.sizeBytes,
          ext,
          created_at: at,
        }),
      },
      201,
    );
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (!committed) await rm(finalPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function handleSubmissionFileUpload(req, res, user, subRow, hwRow) {
  const latestHwPre = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
  assertSubmissionWritableInsideTx(subRow.id, latestHwPre);

  await mkdir(join(homeworkFilesRoot, 'submissions', subRow.id), { recursive: true });
  const fileId = randomUUID();
  const tmpPath = join(homeworkFilesRoot, 'submissions', subRow.id, `.tmp-${fileId}`);
  const parsed = await parseMultipartUploadToFile(req, tmpPath, {
    maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
    allowedFields: new Set(['questionId']),
  });
  const qid = String(parsed.fields.questionId || '').trim();
  const qRow = db
    .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
    .get(qid, hwRow.id);
  if (!qRow) {
    await rm(tmpPath, { force: true }).catch(() => {});
    fail(404, '找不到对应的作业文件提交项。');
  }
  const cfg = parseJson(qRow.config_json, {}, `homework_questions.config_json(${qRow.id})`);
  const { allowedExtensions: allowedExts } = resolveQuestionAllowedExtensions(cfg);
  const maxFiles = Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10));

  if (!isAllowedUploadExt(parsed.fileName, allowedExts)) {
    await rm(tmpPath, { force: true }).catch(() => {});
    const extHint = allowedExts.length
      ? `（允许：${allowedExts.slice(0, 12).join(' ')}${allowedExts.length > 12 ? ' 等' : ''}）`
      : '（禁止上传可执行脚本或程序，请打包为 ZIP）';
    fail(400, `文件格式不受支持${extHint}。`);
  }

  const ext = extractFileExt(parsed.fileName);
  const storageName = `submissions/${subRow.id}/${fileId}.bin`;
  const finalPath = join(homeworkFilesRoot, storageName);
  let committed = false;
  try {
    await rename(tmpPath, finalPath);
    const at = now();
    runTx(() => {
      const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
      assertSubmissionWritableInsideTx(subRow.id, latestHw);
      const qFilesCnt = Number(
        db
          .prepare('SELECT COUNT(*) AS c FROM homework_submission_files WHERE submission_id=? AND question_id=?')
          .get(subRow.id, qRow.id)?.c || 0,
      );
      if (qFilesCnt >= maxFiles) fail(400, `本交付项最多上传 ${maxFiles} 个文件。`);
      const totals = db
        .prepare(
          'SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM homework_submission_files WHERE submission_id=?',
        )
        .get(subRow.id);
      if (Number(totals?.c || 0) >= MAX_SUBMISSION_FILE_COUNT) {
        fail(400, `单次作业最多上传 ${MAX_SUBMISSION_FILE_COUNT} 个文件。`);
      }
      if (
        Number.isFinite(MAX_SUBMISSION_TOTAL_FILE_BYTES) &&
        MAX_SUBMISSION_TOTAL_FILE_BYTES > 0 &&
        Number(totals?.total_bytes || 0) + parsed.sizeBytes > MAX_SUBMISSION_TOTAL_FILE_BYTES
      ) {
        const maxTotalMb = Math.round(MAX_SUBMISSION_TOTAL_FILE_BYTES / 1024 / 1024);
        fail(413, `单次作业附件总大小不能超过 ${maxTotalMb} MiB。`);
      }
      db.prepare(`
        INSERT INTO homework_submission_files(id, submission_id, question_id, user_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        fileId,
        subRow.id,
        qRow.id,
        user.id,
        parsed.fileName,
        ext,
        parsed.mimeType,
        parsed.sizeBytes,
        parsed.sha256,
        storageName,
        at,
      );
      db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(at, subRow.id);
      logHomeworkEvent(
        subRow.id,
        hwRow.id,
        user.id,
        'file_uploaded',
        `上传作业文件 ${parsed.fileName} (${parsed.sizeBytes} B)`,
      );
    });
    committed = true;
    const fileUrl = `/api/homework/files/${encodeURIComponent(fileId)}`;
    return json(
      res,
      {
        file: {
          id: fileId,
          questionId: qRow.id,
          name: parsed.fileName,
          ext,
          sizeBytes: parsed.sizeBytes,
          sha256: parsed.sha256,
          url: fileUrl,
          ...classifyFileMeta(parsed.fileName, fileUrl),
          createdAt: at,
        },
      },
      201,
    );
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (!committed) await rm(finalPath, { force: true }).catch(() => {});
    throw error;
  }
}

/* -------------------- Direct Domain Service (HTTP + MCP Zero-Stream) -------------------- */

export const homeworkService = {
  runtime() {
    return {
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      limits: {
        maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
        maxSubmissionTotalFileBytes: MAX_SUBMISSION_TOTAL_FILE_BYTES,
        maxSubmissionFileCount: MAX_SUBMISSION_FILE_COUNT,
        maxAssetBytes: MAX_HOMEWORK_ASSET_BYTES,
      },
    };
  },

  lobby(user, { track = '', status = '' } = {}) {
    const trackFilter = String(track || '');
    const statusFilter = String(status || '');
    const allHomeworks = db
      .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC, created_at DESC')
      .all();
    const mySubs = db.prepare('SELECT * FROM homework_submissions WHERE user_id=?').all(user.id);
    const subByHw = new Map(mySubs.map((s) => [s.homework_id, s]));
    const myGradingTasks = listMyGradingTasks(user);

    const visible = [];
    const managedSummaries = [];
    for (const hw of allHomeworks) {
      const manage = canManageHomework(user, hw);
      const canSee = manage || canViewOrSubmitHomework(user, hw);
      if (!canSee) continue;
      const summary = hydrateHomeworkSummary(hw, user, subByHw.get(hw.id) || null);
      if (manage) managedSummaries.push(summary);
      if (!statusFilter && hw.status === 'draft') continue;
      if (trackFilter && trackFilter !== 'all' && hw.track !== trackFilter) continue;
      if (statusFilter && hw.status !== statusFilter) continue;
      visible.push(summary);
    }

    return {
      homeworks: visible,
      myGradingTasks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      assignableMembers: canCreateHomework(user) ? listAssignableMembersForManager(user) : [],
      permissions: buildPermissionsSnapshot(user, managedSummaries, myGradingTasks),
    };
  },

  create(user, input = {}) {
    if (!canCreateHomework(user)) fail(403, '只有管理员或各组组长可以创建和发布作业。');
    const created = createHomeworkWithOptionalQuestions(user, input);
    return {
      homework: hydrateHomeworkSummary(created, user, null),
      questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
    };
  },

  importHomework(user, input = {}) {
    if (!canCreateHomework(user)) fail(403, '只有管理员或各组组长可以导入作业。');
    const created = createHomeworkWithOptionalQuestions(user, input);
    return {
      homework: hydrateHomeworkSummary(created, user, null),
      questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
    };
  },

  publishCenter(user) {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业发布管理。');
    const allHomeworks = db
      .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC, created_at DESC')
      .all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      filePresets: FILE_PRESETS,
      assignableMembers: listAssignableMembersForManager(user),
      permissions: buildPermissionsSnapshot(user, managedHomeworks, myGradingTasks),
    };
  },

  approvalCenter(user) {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业审批。');
    const allHomeworks = db
      .prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC")
      .all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db
      .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC')
      .all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    };
  },

  gradingCenter(user) {
    const canManageAny = canCreateHomework(user);
    const myGradingTasks = listMyGradingTasks(user);
    if (!canManageAny && myGradingTasks.length === 0) {
      fail(403, '在组长下发作业批改任务前，只有管理员和组长才能进入作业批改。');
    }
    if (!canManageAny) {
      return {
        roleMode: 'grader',
        managedHomeworks: [],
        myGradingTasks,
      };
    }
    const allHomeworks = db
      .prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC")
      .all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db
      .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC')
      .all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    return {
      roleMode: 'manager',
      managedHomeworks,
      myGradingTasks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    };
  },

  statsCenter(user) {
    if (!canCreateHomework(user)) fail(403, '只有管理员和组长才能进入作业统计。');
    const allHomeworks = db
      .prepare("SELECT * FROM homeworks WHERE status <> 'draft' ORDER BY updated_at DESC, created_at DESC")
      .all();
    const managedHomeworks = allHomeworks
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const allManaged = db
      .prepare('SELECT * FROM homeworks ORDER BY updated_at DESC')
      .all()
      .filter((h) => canManageHomework(user, h))
      .map((h) => hydrateHomeworkSummary(h, user, null));
    const myGradingTasks = listMyGradingTasks(user);
    return {
      managedHomeworks,
      teams: listCanonicalTeams(),
      tracks: TRACK_PRESETS,
      permissions: buildPermissionsSnapshot(user, allManaged, myGradingTasks),
    };
  },

  myGradingTasks(user) {
    return { tasks: listMyGradingTasks(user) };
  },

  gradingTaskDetail(user, assignmentId) {
    const { assignmentRow, hwRow } = loadAuthorizedGradingAssignment(user, assignmentId);
    const freshAssign = db
      .prepare('SELECT * FROM homework_grading_assignments WHERE id=?')
      .get(assignmentRow.id);
    const freshHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(assignmentRow.homework_id);
    if (!freshAssign || !freshHw) fail(404, '找不到该作业批改任务。');
    return hydrateGradingTaskWorkspace(freshAssign, freshHw, user);
  },

  submitTaskGrades(user, assignmentId, input = {}) {
    const { assignmentRow, hwRow } = loadAuthorizedGradingAssignment(user, assignmentId);
    return submitGradingTaskItems(user, assignmentRow, hwRow, input);
  },

  getSubmissionWorkspace(user, submissionId) {
    const { subRow, hwRow, isOwner, isManager } = loadAuthorizedSubmission(user, submissionId);
    return hydrateSubmissionPayload(subRow, hwRow, user, { managerMode: !isOwner && isManager });
  },

  saveAnswer(user, submissionId, questionId, input = {}) {
    const { subRow, hwRow } = loadAuthorizedSubmission(user, submissionId, { requireOwner: true });
    return saveHomeworkSubmissionAnswer(subRow, hwRow, questionId, input);
  },

  async deleteSubmissionFile(user, submissionId, fileId) {
    const { subRow, hwRow } = loadAuthorizedSubmission(user, submissionId, { requireOwner: true });
    const storageName = runTx(() => {
      const latestHw = db.prepare('SELECT * FROM homeworks WHERE id=?').get(hwRow.id);
      assertSubmissionWritableInsideTx(subRow.id, latestHw);
      const f = db
        .prepare('SELECT * FROM homework_submission_files WHERE id=? AND submission_id=?')
        .get(fileId, subRow.id);
      if (!f) fail(404, '找不到要删除的附件。');
      db.prepare('DELETE FROM homework_submission_files WHERE id=?').run(f.id);
      db.prepare('UPDATE homework_submissions SET updated_at=? WHERE id=?').run(now(), subRow.id);
      logHomeworkEvent(
        subRow.id,
        hwRow.id,
        user.id,
        'file_deleted',
        `删除作业文件 ${f.original_name}`,
      );
      return f.storage_name;
    });
    await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
    return { ok: true };
  },

  submitSubmission(user, submissionId, input = {}) {
    const { subRow, hwRow } = loadAuthorizedSubmission(user, submissionId, { requireOwner: true });
    return submitHomeworkSubmission(user, subRow, hwRow, input);
  },

  withdrawSubmission(user, submissionId) {
    const { subRow, hwRow } = loadAuthorizedSubmission(user, submissionId, { requireOwner: true });
    return withdrawHomeworkSubmission(user, subRow, hwRow);
  },

  detail(user, homeworkId) {
    const hwRow = loadHomeworkOrFail(homeworkId);
    const isManager = canManageHomework(user, hwRow);
    if (!isManager && !canViewOrSubmitHomework(user, hwRow)) {
      fail(403, '你无权查看该组别的作业。');
    }
    const mySub =
      db
        .prepare('SELECT * FROM homework_submissions WHERE homework_id=? AND user_id=?')
        .get(hwRow.id, user.id) || null;
    const hwAssets = db
      .prepare(
        'SELECT * FROM homework_assets WHERE homework_id=? AND question_id IS NULL ORDER BY created_at ASC',
      )
      .all(hwRow.id)
      .map(hydrateAsset);
    return {
      homework: hydrateHomeworkSummary(hwRow, user, mySub),
      homeworkAssets: hwAssets,
      questions: hydrateHomeworkQuestions(hwRow.id, { managerMode: isManager }),
      ...(isManager ? { assignableMembers: listAssignableMembersForManager(user) } : {}),
    };
  },

  update(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '只有管理员或本组组长可以编辑该作业。');
    const notifyAddedMembers = input.notifyAddedMembers !== false;
    let addedNotifyCount = 0;
    const updated = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const prevExpectedIds = new Set(getExpectedMembersForHomework(latest).map((m) => m.id));
      const meta = validateHomeworkMetaInput(input, user, latest);
      const at = now();
      db.prepare(`
        UPDATE homeworks SET
          title=?, description=?, team_id=?, track=?, scope=?, due_at=?,
          allow_late=?, allow_resubmit=?, show_score_after_grade=?, show_answer_after_grade=?,
          allowed_languages_json=?, updated_at=?
        WHERE id=?
      `).run(
        meta.title,
        meta.description,
        meta.teamId,
        meta.track,
        meta.scope,
        meta.dueAt,
        meta.allowLate,
        meta.allowResubmit,
        meta.showScoreAfterGrade,
        meta.showAnswerAfterGrade,
        meta.allowedLanguagesJson,
        at,
        latest.id,
      );
      replaceHomeworkTargetsInsideTx(latest.id, meta.targetUserIds, at);
      const fresh = db.prepare('SELECT * FROM homeworks WHERE id=?').get(latest.id);
      if (fresh.status === 'published') {
        const nextExpected = getExpectedMembersForHomework(fresh);
        const nextExpectedSet = new Set(nextExpected.map((m) => m.id));
        const removedIds = [...prevExpectedIds].filter((id) => !nextExpectedSet.has(id));
        if (removedIds.length) {
          cancelPendingHomeworkFeishuForUsersTx(
            fresh.id,
            removedIds,
            '成员已移出本次作业接收名单，取消待发飞书通知。',
          );
        }
        if (notifyAddedMembers) {
          const submittedSet = new Set(
            db
              .prepare("SELECT user_id FROM homework_submissions WHERE homework_id=? AND status='submitted'")
              .all(fresh.id)
              .map((r) => r.user_id),
          );
          const addedIds = nextExpected
            .map((m) => m.id)
            .filter((id) => id !== user.id && !prevExpectedIds.has(id) && !submittedSet.has(id));
          if (addedIds.length) {
            addedNotifyCount = addedIds.length;
            notifyHomeworkPublishedInsideTx(fresh, user, at, { recipientIds: addedIds });
          }
        }
      }
      return fresh;
    });
    return { homework: hydrateHomeworkSummary(updated, user, null), addedNotifyCount };
  },

  async deleteHomework(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '只有管理员或本组组长可以删除该作业。');
    const { assetPaths, subIds } = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const aPaths = db
        .prepare('SELECT storage_name FROM homework_assets WHERE homework_id=?')
        .all(latest.id)
        .map((r) => r.storage_name);
      const sIds = db
        .prepare('SELECT id FROM homework_submissions WHERE homework_id=?')
        .all(latest.id)
        .map((r) => r.id);
      cancelHomeworkTasksInsideTx(latest.id);
      db.prepare('DELETE FROM homeworks WHERE id=?').run(latest.id);
      return { assetPaths: aPaths, subIds: sIds };
    });
    await rm(join(homeworkFilesRoot, 'assets', hwRow.id), { recursive: true, force: true }).catch(() => {});
    for (const p of assetPaths) await rm(join(homeworkFilesRoot, p), { force: true }).catch(() => {});
    for (const sid of subIds) {
      await rm(join(homeworkFilesRoot, 'submissions', sid), { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true };
  },

  setStatus(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以更改作业发布状态。',
    );
    const nextStatus = String(input.status || '').trim();
    if (!['draft', 'published', 'closed'].includes(nextStatus)) {
      fail(400, '无效的作业状态（仅支持 draft / published / closed）。');
    }
    const notifyMembers = input.notifyMembers !== false;
    const updated = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      if (nextStatus === 'published') {
        const qCnt = Number(
          db.prepare('SELECT COUNT(*) AS c FROM homework_questions WHERE homework_id=?').get(latest.id)
            ?.c || 0,
        );
        if (qCnt === 0) fail(400, '请至少添加一个文件提交项后再发布作业。');
      }
      const at = now();
      const wasDraft = latest.status === 'draft';
      const publishedAt =
        nextStatus === 'published' ? latest.published_at || at : latest.published_at;
      db.prepare('UPDATE homeworks SET status=?, published_at=?, updated_at=? WHERE id=?').run(
        nextStatus,
        publishedAt,
        at,
        latest.id,
      );
      const fresh = db.prepare('SELECT * FROM homeworks WHERE id=?').get(latest.id);
      if (nextStatus === 'published' && wasDraft && notifyMembers) {
        notifyHomeworkPublishedInsideTx(fresh, user, at);
      } else if (nextStatus !== 'published') {
        cancelPendingHomeworkFeishuTx(
          latest.id,
          nextStatus === 'closed'
            ? '作业已关闭，已取消未发出的飞书通知。'
            : '作业已退回草稿，已取消未发出的飞书通知。',
        );
      }
      return fresh;
    });
    return { homework: hydrateHomeworkSummary(updated, user, null) };
  },

  feishuRemind(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以发送作业飞书提醒。',
    );
    const { enqueued, missingCount } = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      if (latest.status !== 'published') {
        fail(409, '仅已发布进行中的作业可以向未提交成员发送提醒。');
      }
      const expected = getExpectedMembersForHomework(latest);
      const submittedIds = new Set(
        db
          .prepare("SELECT user_id FROM homework_submissions WHERE homework_id=? AND status='submitted'")
          .all(latest.id)
          .map((r) => r.user_id),
      );
      const recipients = expected
        .map((m) => m.id)
        .filter((id) => id !== user.id && !submittedIds.has(id));
      if (!recipients.length) return { enqueued: 0, missingCount: 0 };
      const at = now();
      const teamLabel = trackLabelFor(latest.track, latest.team_id);
      const actorName = displayNameOf(user.id);
      const dueText = latest.due_at
        ? `，截止时间：${new Date(latest.due_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`
        : '';
      createNotification({
        recipients,
        category: 'task',
        eventType: 'homework_reminded',
        title: `作业提交提醒：《${latest.title}》`,
        body: `${actorName} 提醒你尽快完成【${teamLabel}】作业《${latest.title}》${dueText}，请前往作业中心上传提交文件。`,
        linkUrl: `/homework/#/work/${encodeURIComponent(latest.id)}`,
        actor: user,
        excludeActor: true,
        meta: { homeworkId: latest.id, track: latest.track, teamId: latest.team_id },
        at,
      });
      const deliverables = db
        .prepare(
          'SELECT title, points, required FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC',
        )
        .all(latest.id);
      const totalPoints = roundScore(deliverables.reduce((acc, q) => acc + Number(q.points || 0), 0));
      const count = enqueueHomeworkFeishuNotificationsTx({
        hwRow: latest,
        actorName,
        teamLabel,
        recipients,
        deliverables,
        totalPoints,
        kind: 'remind',
        batchId: `remind:${randomUUID()}`,
        at,
      });
      if (count > 0) {
        afterCommitOnce('homework-notify', kickHomeworkNotifications);
      }
      return { enqueued: count, missingCount: recipients.length };
    });
    return {
      ok: true,
      enqueued,
      missingCount,
      feishuNotify: getHomeworkFeishuStatus(hwRow.id),
    };
  },

  async feishuRetry(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以重试作业飞书通知。',
    );
    const feishuNotify = await retryHomeworkNotifications(hwRow.id);
    return { ok: true, feishuNotify };
  },

  async duplicate(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权复制该作业。');
    const copyTitle = String(input.title || `${hwRow.title}（副本）`).trim().slice(0, 160);
    const { created, copyQueue } = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const newId = randomUUID();
      const at = now();
      db.prepare(`
        INSERT INTO homeworks(
          id, title, description, team_id, track, scope, status, due_at,
          allow_late, allow_resubmit, show_score_after_grade, show_answer_after_grade,
          allowed_languages_json, published_at, created_by, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      `).run(
        newId,
        copyTitle,
        latest.description,
        latest.team_id,
        latest.track,
        latest.scope,
        latest.due_at,
        latest.allow_late,
        latest.allow_resubmit,
        latest.show_score_after_grade,
        latest.show_answer_after_grade,
        latest.allowed_languages_json,
        user.id,
        at,
        at,
      );
      replaceHomeworkTargetsInsideTx(newId, getHomeworkTargetUserIds(latest.id), at);
      const qRows = db
        .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
        .all(latest.id);
      const qIdMap = new Map();
      for (const q of qRows) {
        const newQId = randomUUID();
        qIdMap.set(q.id, newQId);
        db.prepare(`
          INSERT INTO homework_questions(id, homework_id, sort_order, type, title, prompt, points, required, config_json, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          newQId,
          newId,
          q.sort_order,
          q.type,
          q.title,
          q.prompt,
          q.points,
          q.required,
          q.config_json,
          at,
          at,
        );
      }
      const assets = db.prepare('SELECT * FROM homework_assets WHERE homework_id=?').all(latest.id);
      const queue = [];
      for (const a of assets) {
        const newAssetId = randomUUID();
        const newStorage = `assets/${newId}/${newAssetId}.bin`;
        const newQId = a.question_id ? qIdMap.get(a.question_id) || null : null;
        db.prepare(`
          INSERT INTO homework_assets(id, homework_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          newAssetId,
          newId,
          newQId,
          a.original_name,
          a.ext,
          a.mime_type,
          a.size_bytes,
          a.sha256,
          newStorage,
          user.id,
          at,
        );
        queue.push({
          src: join(homeworkFilesRoot, a.storage_name),
          dst: join(homeworkFilesRoot, newStorage),
          dir: join(homeworkFilesRoot, 'assets', newId),
        });
      }
      return { created: db.prepare('SELECT * FROM homeworks WHERE id=?').get(newId), copyQueue: queue };
    });
    for (const item of copyQueue) {
      await mkdir(item.dir, { recursive: true });
      await copyFile(item.src, item.dst).catch((err) => {
        if (err?.code !== 'ENOENT') {
          console.warn('[homework] duplicate asset copy failed:', item.src, err?.message || err);
        }
      });
    }
    return {
      homework: hydrateHomeworkSummary(created, user, null),
      questions: hydrateHomeworkQuestions(created.id, { managerMode: true }),
    };
  },

  exportHomework(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权导出该作业。');
    const qRows = db
      .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
      .all(hwRow.id);
    const targetUserIds = getHomeworkTargetUserIds(hwRow.id);
    return {
      title: hwRow.title,
      description: hwRow.description,
      track: hwRow.track,
      teamId: hwRow.team_id,
      scope: hwRow.scope,
      targetMode:
        targetUserIds.length > 0 ? 'selected' : hwRow.scope === 'team_only' ? 'group' : 'all',
      targetUserIds,
      dueAt: hwRow.due_at || null,
      allowLate: Boolean(hwRow.allow_late),
      allowResubmit: Boolean(hwRow.allow_resubmit),
      showScoreAfterGrade: Boolean(hwRow.show_score_after_grade),
      questions: qRows.map((q) => ({
        sortOrder: q.sort_order,
        type: 'file_upload',
        title: q.title,
        prompt: q.prompt,
        points: roundScore(q.points),
        required: Boolean(q.required),
        config: parseJson(q.config_json, {}, `homework_questions.config_json(${q.id})`),
      })),
    };
  },

  async deleteHomeworkAsset(user, homeworkId, assetId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权删除作业参考资料。');
    const storageName = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const row = db
        .prepare('SELECT * FROM homework_assets WHERE id=? AND homework_id=? AND question_id IS NULL')
        .get(assetId, latest.id);
      if (!row) fail(404, '找不到该参考附件。');
      db.prepare('DELETE FROM homework_assets WHERE id=?').run(row.id);
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
      return row.storage_name;
    });
    await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
    return { ok: true };
  },

  addQuestion(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以添加作业题目。',
    );
    const inserted = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const maxOrder = Number(
        db
          .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM homework_questions WHERE homework_id=?')
          .get(latest.id)?.m || 0,
      );
      const q = insertHomeworkQuestionInsideTx(latest.id, latest.track, input, maxOrder + 1);
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
      return q;
    });
    return { question: hydrateQuestion(inserted, { managerMode: true }) };
  },

  reorderQuestions(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权调整题目顺序。');
    const ids = Array.isArray(input.questionIds) ? input.questionIds : [];
    runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const stmt = db.prepare(
        'UPDATE homework_questions SET sort_order=?, updated_at=? WHERE id=? AND homework_id=?',
      );
      const at = now();
      ids.forEach((qid, idx) => stmt.run(idx + 1, at, qid, latest.id));
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
    });
    return { ok: true };
  },

  async deleteQuestionAsset(user, homeworkId, questionId, assetId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权删除题目附件。');
    const storageName = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const row = db
        .prepare('SELECT * FROM homework_assets WHERE id=? AND question_id=? AND homework_id=?')
        .get(assetId, questionId, latest.id);
      if (!row) fail(404, '找不到该附件。');
      db.prepare('DELETE FROM homework_assets WHERE id=?').run(row.id);
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(now(), latest.id);
      return row.storage_name;
    });
    await rm(join(homeworkFilesRoot, storageName), { force: true }).catch(() => {});
    return { ok: true };
  },

  updateQuestion(user, homeworkId, questionId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权编辑或删除题目。');
    const existingQ = db
      .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
      .get(questionId, hwRow.id);
    if (!existingQ) fail(404, '找不到该题目。');
    const { updatedQ, assets } = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const curQ = db
        .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
        .get(existingQ.id, latest.id);
      if (!curQ) fail(404, '找不到该题目。');
      const type = input.type !== undefined ? String(input.type).trim() : 'file_upload';
      if (!QUESTION_TYPES.has(type)) {
        fail(400, '作业系统仅支持文件提交交付项，不支持在线答题或在线编程题。');
      }
      const title = String(input.title ?? curQ.title).trim();
      if (!title || title.length > 200) fail(400, '请输入 1–200 字的文件交付项名称。');
      const prompt = String(input.prompt ?? curQ.prompt).trim().slice(0, 20000);
      const points = roundScore(Math.min(1000, Math.max(0, Number(input.points ?? curQ.points))));
      const required = input.required !== undefined ? (input.required ? 1 : 0) : curQ.required;
      const sortOrder =
        input.sortOrder !== undefined ? Math.round(Number(input.sortOrder)) : curQ.sort_order;
      const config =
        input.config !== undefined
          ? normalizeQuestionConfig(type, input.config, latest.track)
          : parseJson(curQ.config_json, {}, `homework_questions.config_json(${curQ.id})`);
      const at = now();
      db.prepare(`
        UPDATE homework_questions
        SET sort_order=?, type=?, title=?, prompt=?, points=?, required=?, config_json=?, updated_at=?
        WHERE id=?
      `).run(sortOrder, type, title, prompt, points, required, JSON.stringify(config), at, curQ.id);
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
      return {
        updatedQ: db.prepare('SELECT * FROM homework_questions WHERE id=?').get(curQ.id),
        assets: db
          .prepare('SELECT * FROM homework_assets WHERE question_id=? ORDER BY created_at ASC')
          .all(curQ.id),
      };
    });
    return { question: hydrateQuestion(updatedQ, { managerMode: true, assets }) };
  },

  async deleteQuestion(user, homeworkId, questionId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权编辑或删除题目。');
    const existingQ = db
      .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
      .get(questionId, hwRow.id);
    if (!existingQ) fail(404, '找不到该题目。');
    const assets = runTx(() => {
      const latest = assertHomeworkManageableInsideTx(user, hwRow.id);
      const curQ = db
        .prepare('SELECT id FROM homework_questions WHERE id=? AND homework_id=?')
        .get(existingQ.id, latest.id);
      if (!curQ) fail(404, '找不到该题目。');
      const at = now();
      pruneOpenAssignmentsForQuestionInsideTx(curQ.id, latest, user.id, at);
      const list = db.prepare('SELECT storage_name FROM homework_assets WHERE question_id=?').all(curQ.id);
      db.prepare('DELETE FROM homework_questions WHERE id=?').run(curQ.id);
      db.prepare('UPDATE homeworks SET updated_at=? WHERE id=?').run(at, latest.id);
      const subIds = db
        .prepare('SELECT id FROM homework_submissions WHERE homework_id=?')
        .all(latest.id)
        .map((r) => r.id);
      for (const sid of subIds) recalculateSubmissionScoresInsideTx(sid, latest.id);
      return list;
    });
    for (const f of assets) {
      await rm(join(homeworkFilesRoot, f.storage_name), { force: true }).catch(() => {});
    }
    return { ok: true };
  },

  startSubmission(user, homeworkId) {
    const hwRow = loadHomeworkOrFail(homeworkId);
    return startHomeworkSubmission(user, hwRow);
  },

  submissionsList(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以查看全员提交与统计数据。',
    );
    const subRows = db
      .prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY submitted_at DESC, updated_at DESC')
      .all(hwRow.id);
    const uMap = userSummaryMap(subRows.map((s) => s.user_id));
    const fileCounts = new Map(
      db
        .prepare(
          'SELECT submission_id, COUNT(*) AS cnt FROM homework_submission_files WHERE submission_id IN (SELECT id FROM homework_submissions WHERE homework_id=?) GROUP BY submission_id',
        )
        .all(hwRow.id)
        .map((r) => [r.submission_id, Number(r.cnt)]),
    );
    const qStats = db
      .prepare('SELECT COALESCE(SUM(points), 0) AS total_points FROM homework_questions WHERE homework_id=?')
      .get(hwRow.id);
    const totalPoints = roundScore(qStats?.total_points || 0);

    const submittedUserIds = new Set(
      subRows.filter((s) => s.status === 'submitted').map((s) => s.user_id),
    );
    const draftUserMap = new Map(
      subRows.filter((s) => s.status === 'draft').map((s) => [s.user_id, s]),
    );
    const expectedMembers = getExpectedMembersForHomework(hwRow);
    const missingMembers = expectedMembers
      .filter((m) => !submittedUserIds.has(m.id))
      .map((m) => ({
        ...m,
        hasDraft: draftUserMap.has(m.id),
        draftUpdatedAt: draftUserMap.get(m.id)?.updated_at || null,
      }));

    const submissions = subRows.map((s) => ({
      id: s.id,
      homeworkId: s.homework_id,
      userId: s.user_id,
      student: uMap.get(s.user_id) || {
        id: s.user_id,
        username: `user${s.user_id}`,
        name: displayNameOf(s.user_id),
        groupNames: [],
      },
      revision: s.revision,
      status: s.status,
      isLate: Boolean(s.is_late),
      submittedAt: s.submitted_at,
      reviewStatus: s.review_status,
      reviewStatusLabel: REVIEW_STATUS_LABELS[s.review_status] || s.review_status,
      reviewApprovedBy: s.review_approved_by || null,
      reviewApproverName: s.review_approved_by ? displayNameOf(s.review_approved_by) : '',
      reviewApprovedAt: s.review_approved_at || null,
      reviewNote: s.review_note || '',
      autoScore: roundScore(s.auto_score),
      manualScore: roundScore(s.manual_score),
      totalScore: roundScore(s.total_score),
      gradingStatus: s.grading_status,
      gradedBy: s.graded_by || null,
      gradedByName: s.graded_by ? displayNameOf(s.graded_by) : '',
      gradedAt: s.graded_at || null,
      graderComment: s.grader_comment || '',
      fileCount: fileCounts.get(s.id) || 0,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    }));

    const dist = [
      { key: 'excellent', label: '优秀 (≥90%)', count: 0 },
      { key: 'good', label: '良好 (80-89%)', count: 0 },
      { key: 'medium', label: '中等 (70-79%)', count: 0 },
      { key: 'pass', label: '及格 (60-69%)', count: 0 },
      { key: 'fail', label: '待提高 (<60%)', count: 0 },
    ];
    const approvedSubmitted = submissions.filter(
      (s) => s.status === 'submitted' && s.reviewStatus === 'approved',
    );
    for (const s of approvedSubmitted) {
      const pct = totalPoints > 0 ? (s.totalScore / totalPoints) * 100 : 100;
      if (pct >= 90) dist[0].count++;
      else if (pct >= 80) dist[1].count++;
      else if (pct >= 70) dist[2].count++;
      else if (pct >= 60) dist[3].count++;
      else dist[4].count++;
    }

    return {
      homework: hydrateHomeworkSummary(hwRow, user, null),
      submissions,
      expectedMembers,
      missingMembers,
      scoreDistribution: dist,
    };
  },

  approveBatch(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以批量审批作业。',
    );
    return approveHomeworkSubmissionsBatch(user, hwRow, input);
  },

  gradingAssignments(user, homeworkId) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以管理作业批改任务。',
    );
    return getHomeworkGradingAssignmentsOverview(user, hwRow);
  },

  assignGradingTask(user, homeworkId, input = {}) {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以管理作业批改任务。',
    );
    return createHomeworkGradingAssignment(user, hwRow, input);
  },

  cancelGradingTask(user, homeworkId, assignmentId) {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权撤回作业批改任务。');
    return cancelHomeworkGradingAssignment(user, hwRow, assignmentId);
  },

  managerSubmissionDetail(user, homeworkId, submissionId) {
    const { hwRow, targetSub } = loadManagedSubmissionOrFail(user, homeworkId, submissionId);
    const fresh = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(targetSub.id);
    return hydrateSubmissionPayload(fresh, hwRow, user, { managerMode: true });
  },

  submissionDetail(user, { homeworkId = '', submissionId } = {}) {
    if (homeworkId) {
      return this.managerSubmissionDetail(user, homeworkId, submissionId);
    }
    return this.getSubmissionWorkspace(user, submissionId);
  },

  approveSubmission(user, homeworkId, submissionId, input = {}) {
    const { hwRow, targetSub } = loadManagedSubmissionOrFail(user, homeworkId, submissionId);
    return approveHomeworkSubmission(user, hwRow, targetSub, input);
  },

  gradeSubmission(user, homeworkId, submissionId, input = {}) {
    const { hwRow, targetSub } = loadManagedSubmissionOrFail(user, homeworkId, submissionId);
    return gradeHomeworkSubmissionByManager(user, hwRow, targetSub, input);
  },
};

/* -------------------- 1. Center & Grader Task Routes -------------------- */

function registerCenterRoutes(router) {
  router.get('/runtime', (_req, res) => json(res, homeworkService.runtime()));

  router.get('/', (_req, res, _p, { user, query }) =>
    json(
      res,
      homeworkService.lobby(user, {
        track: query.get('track') || '',
        status: query.get('status') || '',
      }),
    ),
  );

  router.post('/', async (req, res, _p, { user }) => {
    const input = await body(req, 4 * 1024 * 1024);
    return json(res, homeworkService.create(user, input), 201);
  });

  router.post('/import', async (req, res, _p, { user }) => {
    const input = await body(req, 4 * 1024 * 1024);
    return json(res, homeworkService.importHomework(user, input), 201);
  });

  router.get('/publish-center', (_req, res, _p, { user }) =>
    json(res, homeworkService.publishCenter(user)),
  );

  router.get('/approval-center', (_req, res, _p, { user }) =>
    json(res, homeworkService.approvalCenter(user)),
  );

  router.get('/grading-center', (_req, res, _p, { user }) =>
    json(res, homeworkService.gradingCenter(user)),
  );

  router.get('/stats-center', (_req, res, _p, { user }) =>
    json(res, homeworkService.statsCenter(user)),
  );

  router.on(['GET', 'HEAD'], '/files/:fileId([a-f0-9-]+)', (req, res, { fileId }, { user, query }) => {
    const fileRow = db.prepare('SELECT * FROM homework_submission_files WHERE id=?').get(fileId);
    if (!fileRow) fail(404, '找不到该作业提交文件。');
    const sub = db.prepare('SELECT * FROM homework_submissions WHERE id=?').get(fileRow.submission_id);
    const hw = sub && db.prepare('SELECT * FROM homeworks WHERE id=?').get(sub.homework_id);
    if (!sub || !hw) fail(404, '找不到所属作业记录。');
    if (
      sub.user_id !== user.id &&
      !canManageHomework(user, hw) &&
      !hasAssignedGradingItem(user.id, sub.id, fileRow.question_id)
    ) {
      fail(403, '无权访问该成员的作业附件。');
    }
    return streamHomeworkFile(
      req,
      res,
      join(homeworkFilesRoot, fileRow.storage_name),
      fileRow.original_name,
      query,
    );
  });

  router.get('/grading-tasks', (_req, res, _p, { user }) =>
    json(res, homeworkService.myGradingTasks(user)),
  );

  router.get('/grading-tasks/:assignmentId([a-f0-9-]+)', (_req, res, { assignmentId }, { user }) =>
    json(res, homeworkService.gradingTaskDetail(user, assignmentId)),
  );

  router.put(
    '/grading-tasks/:assignmentId([a-f0-9-]+)/grade',
    async (req, res, { assignmentId }, { user }) => {
      const input = await body(req, 1024 * 1024);
      return json(res, homeworkService.submitTaskGrades(user, assignmentId, input));
    },
  );
}

/* -------------------- 2. Student Submission Workspace Routes -------------------- */

function registerSubmissionRoutes(router) {
  router.get('/submissions/:submissionId([a-f0-9-]+)', (_req, res, { submissionId }, { user }) =>
    json(res, homeworkService.getSubmissionWorkspace(user, submissionId)),
  );

  router.put(
    '/submissions/:submissionId([a-f0-9-]+)/answers/:questionId([a-f0-9-]+)',
    async (req, res, { submissionId, questionId }, { user }) => {
      const input = await body(req, 512 * 1024);
      return json(res, homeworkService.saveAnswer(user, submissionId, questionId, input));
    },
  );

  router.post(
    '/submissions/:submissionId([a-f0-9-]+)/files',
    async (req, res, { submissionId }, { user }) => {
      const { subRow, hwRow } = loadAuthorizedSubmission(user, submissionId, { requireOwner: true });
      return handleSubmissionFileUpload(req, res, user, subRow, hwRow);
    },
  );

  router.delete(
    '/submissions/:submissionId([a-f0-9-]+)/files/:fileId([a-f0-9-]+)',
    async (_req, res, { submissionId, fileId }, { user }) =>
      json(res, await homeworkService.deleteSubmissionFile(user, submissionId, fileId)),
  );

  router.post(
    '/submissions/:submissionId([a-f0-9-]+)/submit',
    async (req, res, { submissionId }, { user }) => {
      const input = await body(req, 2 * 1024 * 1024);
      return json(res, homeworkService.submitSubmission(user, submissionId, input));
    },
  );

  router.post(
    '/submissions/:submissionId([a-f0-9-]+)/withdraw',
    (_req, res, { submissionId }, { user }) =>
      json(res, homeworkService.withdrawSubmission(user, submissionId)),
  );
}

/* -------------------- 3. Single Homework & Admin Routes -------------------- */

function registerHomeworkAdminRoutes(router) {
  router.get('/:homeworkId([a-f0-9-]+)', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.detail(user, homeworkId)),
  );

  router.patch('/:homeworkId([a-f0-9-]+)', async (req, res, { homeworkId }, { user }) => {
    const input = await body(req);
    return json(res, homeworkService.update(user, homeworkId, input));
  });

  router.delete('/:homeworkId([a-f0-9-]+)', async (_req, res, { homeworkId }, { user }) =>
    json(res, await homeworkService.deleteHomework(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/status', async (req, res, { homeworkId }, { user }) => {
    const input = await body(req);
    return json(res, homeworkService.setStatus(user, homeworkId, input));
  });

  router.post('/:homeworkId([a-f0-9-]+)/feishu-remind', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.feishuRemind(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/feishu-retry', async (_req, res, { homeworkId }, { user }) =>
    json(res, await homeworkService.feishuRetry(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/duplicate', async (req, res, { homeworkId }, { user }) => {
    const input = await body(req);
    return json(res, await homeworkService.duplicate(user, homeworkId, input), 201);
  });

  router.get('/:homeworkId([a-f0-9-]+)/export', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.exportHomework(user, homeworkId)),
  );

  router.on(
    ['GET', 'HEAD'],
    '/:homeworkId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    (req, res, { homeworkId, assetId }, { user, query }) => {
      const hwRow = loadHomeworkOrFail(homeworkId);
      const isManager = canManageHomework(user, hwRow);
      const assetRow = db
        .prepare('SELECT * FROM homework_assets WHERE id=? AND homework_id=?')
        .get(assetId, hwRow.id);
      if (!assetRow) fail(404, '找不到作业参考附件。');
      if (
        !isManager &&
        !canViewOrSubmitHomework(user, hwRow) &&
        !hasAnyAssignedHomeworkTask(user.id, hwRow.id)
      ) {
        fail(403, '无权访问该作业参考附件。');
      }
      return streamHomeworkFile(
        req,
        res,
        join(homeworkFilesRoot, assetRow.storage_name),
        assetRow.original_name,
        query,
      );
    },
  );

  router.post('/:homeworkId([a-f0-9-]+)/assets', async (req, res, { homeworkId }, { user }) => {
    const hwRow = loadManagedHomeworkOrFail(
      user,
      homeworkId,
      '只有管理员或本组组长可以上传作业参考资料。',
    );
    return handleReferenceAssetUpload(req, res, user, hwRow, null);
  });

  router.delete(
    '/:homeworkId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    async (_req, res, { homeworkId, assetId }, { user }) =>
      json(res, await homeworkService.deleteHomeworkAsset(user, homeworkId, assetId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/questions', async (req, res, { homeworkId }, { user }) => {
    const input = await body(req, 1024 * 1024);
    return json(res, homeworkService.addQuestion(user, homeworkId, input), 201);
  });

  router.post(
    '/:homeworkId([a-f0-9-]+)/questions/reorder',
    async (req, res, { homeworkId }, { user }) => {
      const input = await body(req);
      return json(res, homeworkService.reorderQuestions(user, homeworkId, input));
    },
  );

  router.post(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)/assets',
    async (req, res, { homeworkId, questionId }, { user }) => {
      const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权上传题目参考附件。');
      const q = db
        .prepare('SELECT * FROM homework_questions WHERE id=? AND homework_id=?')
        .get(questionId, hwRow.id);
      if (!q) fail(404, '找不到该题目。');
      return handleReferenceAssetUpload(req, res, user, hwRow, q);
    },
  );

  router.delete(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    async (_req, res, { homeworkId, questionId, assetId }, { user }) =>
      json(res, await homeworkService.deleteQuestionAsset(user, homeworkId, questionId, assetId)),
  );

  router.patch(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)',
    async (req, res, { homeworkId, questionId }, { user }) => {
      const input = await body(req, 1024 * 1024);
      return json(res, homeworkService.updateQuestion(user, homeworkId, questionId, input));
    },
  );

  router.delete(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)',
    async (_req, res, { homeworkId, questionId }, { user }) =>
      json(res, await homeworkService.deleteQuestion(user, homeworkId, questionId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/start', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.startSubmission(user, homeworkId)),
  );

  router.get('/:homeworkId([a-f0-9-]+)/submissions', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.submissionsList(user, homeworkId)),
  );

  router.post(
    '/:homeworkId([a-f0-9-]+)/submissions/approve-batch',
    async (req, res, { homeworkId }, { user }) => {
      const input = await body(req);
      return json(res, homeworkService.approveBatch(user, homeworkId, input));
    },
  );

  router.get('/:homeworkId([a-f0-9-]+)/grading-assignments', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.gradingAssignments(user, homeworkId)),
  );

  router.post(
    '/:homeworkId([a-f0-9-]+)/grading-assignments',
    async (req, res, { homeworkId }, { user }) => {
      const input = await body(req, 1024 * 1024);
      return json(res, homeworkService.assignGradingTask(user, homeworkId, input), 201);
    },
  );

  router.delete(
    '/:homeworkId([a-f0-9-]+)/grading-assignments/:assignmentId([a-f0-9-]+)',
    (_req, res, { homeworkId, assignmentId }, { user }) =>
      json(res, homeworkService.cancelGradingTask(user, homeworkId, assignmentId)),
  );

  router.get(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/detail',
    (_req, res, { homeworkId, submissionId }, { user }) =>
      json(res, homeworkService.managerSubmissionDetail(user, homeworkId, submissionId)),
  );

  router.post(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/approve',
    async (req, res, { homeworkId, submissionId }, { user }) => {
      const input = await body(req);
      return json(res, homeworkService.approveSubmission(user, homeworkId, submissionId, input));
    },
  );

  router.put(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/grade',
    async (req, res, { homeworkId, submissionId }, { user }) => {
      const input = await body(req);
      return json(res, homeworkService.gradeSubmission(user, homeworkId, submissionId, input));
    },
  );

  router.get(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/files.zip',
    (_req, res, { homeworkId, submissionId }, { user }) => {
      const { hwRow, targetSub } = loadManagedSubmissionOrFail(user, homeworkId, submissionId);
      return streamSubmissionsZip(res, hwRow, [targetSub]);
    },
  );

  router.get('/:homeworkId([a-f0-9-]+)/submissions.zip', (_req, res, { homeworkId }, { user }) => {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权打包下载全员作业附件。');
    const rows = db
      .prepare(
        "SELECT * FROM homework_submissions WHERE homework_id=? AND status='submitted' ORDER BY submitted_at ASC",
      )
      .all(hwRow.id);
    return streamSubmissionsZip(res, hwRow, rows);
  });

  router.get('/:homeworkId([a-f0-9-]+)/stats.csv', (_req, res, { homeworkId }, { user }) => {
    const hwRow = loadManagedHomeworkOrFail(user, homeworkId, '无权导出作业统计表。');
    return sendHomeworkStatsCsv(res, hwRow);
  });
}

const homeworkRouter = createRouter({ prefix: '/api/homework' });
registerCenterRoutes(homeworkRouter);
registerSubmissionRoutes(homeworkRouter);
registerHomeworkAdminRoutes(homeworkRouter);

/**
 * @brief      作业中心顶层 HTTP API 分发入口（/api/homework*）。
 */
export async function homeworkApi(req, res, pathname, params) {
  const method = req.method || 'GET';
  const mutate = !['GET', 'HEAD'].includes(method);
  const user = requireHomeworkUser(req, mutate);
  const query =
    params instanceof URLSearchParams
      ? params
      : new URLSearchParams(req.url?.split('?')[1] || '');

  const matched = await homeworkRouter.dispatch(req, res, pathname, { user, query });
  if (!matched) {
    fail(404, '未找到对应的作业接口。');
  }
}
