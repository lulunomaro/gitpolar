/**
 * @file       routes.mjs
 * @brief      作业中心薄声明式 HTTP 路由表与文件上传/流式下载适配器（Layer 5）。
 */

import { rm } from 'node:fs/promises';
import { body, fail, json } from '../auth.mjs';
import { createRouter } from '../core/router.mjs';
import { parseMultipartUploadToFile, streamStoredFile } from '../core/upload.mjs';
import {
  INLINE_IMAGE_MIMES,
  INLINE_VIDEO_MIMES,
  MAX_HOMEWORK_ASSET_BYTES,
  MAX_HOMEWORK_FILE_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  TEXT_PREVIEW_EXTS,
} from './schema.mjs';
import { requireHomeworkUser } from './access.mjs';
import { sendHomeworkStatsCsv, streamSubmissionsZip } from './export.mjs';
import {
  commitReferenceAssetUpload,
  commitSubmissionFileUpload,
  homeworkService,
  prepareReferenceAssetUpload,
  prepareSubmissionFileUpload,
  resolveHomeworkAssetDownload,
  resolveStatsCsvExport,
  resolveSubmissionFileDownload,
  resolveSubmissionZipExport,
} from './service.mjs';

/* -------------------- HTTP Upload & Stream Adapters -------------------- */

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

async function uploadReferenceAsset(req, res, user, homeworkId, questionId = null) {
  const prepared = await prepareReferenceAssetUpload(user, homeworkId, questionId);
  try {
    const parsed = await parseMultipartUploadToFile(req, prepared.tmpPath, {
      maxFileBytes: MAX_HOMEWORK_ASSET_BYTES,
      allowedFields: new Set(),
    });
    const result = await commitReferenceAssetUpload(user, { ...prepared, parsed });
    return json(res, result, 201);
  } catch (error) {
    await rm(prepared.tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function uploadSubmissionFile(req, res, user, submissionId) {
  const prepared = await prepareSubmissionFileUpload(user, submissionId);
  try {
    const parsed = await parseMultipartUploadToFile(req, prepared.tmpPath, {
      maxFileBytes: MAX_HOMEWORK_FILE_BYTES,
      allowedFields: new Set(['questionId']),
    });
    const result = await commitSubmissionFileUpload(user, { ...prepared, parsed });
    return json(res, result, 201);
  } catch (error) {
    await rm(prepared.tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/* -------------------- 1. Center & Grader Task Routes -------------------- */

function registerCenterRoutes(router) {
  router.get('/runtime', (_req, res, _p, { user }) => json(res, homeworkService.runtime(user)));

  router.get('/', (_req, res, _p, { user, query }) =>
    json(res, homeworkService.lobby(user, {
      track: query.get('track') || '',
      status: query.get('status') || '',
    })),
  );

  router.post('/', async (req, res, _p, { user }) =>
    json(res, homeworkService.create(user, await body(req, 4 * 1024 * 1024)), 201),
  );

  router.post('/import', async (req, res, _p, { user }) =>
    json(res, homeworkService.importHomework(user, await body(req, 4 * 1024 * 1024)), 201),
  );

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
    const { filePath, originalName } = resolveSubmissionFileDownload(user, fileId);
    return streamHomeworkFile(req, res, filePath, originalName, query);
  });

  router.get('/grading-tasks', (_req, res, _p, { user }) =>
    json(res, homeworkService.myGradingTasks(user)),
  );

  router.get('/grading-tasks/:assignmentId([a-f0-9-]+)', (_req, res, { assignmentId }, { user }) =>
    json(res, homeworkService.gradingTaskDetail(user, assignmentId)),
  );

  router.put('/grading-tasks/:assignmentId([a-f0-9-]+)/grade', async (req, res, { assignmentId }, { user }) =>
    json(res, homeworkService.submitTaskGrades(user, assignmentId, await body(req, 1024 * 1024))),
  );
}

/* -------------------- 2. Student Submission Workspace Routes -------------------- */

function registerSubmissionRoutes(router) {
  router.get('/submissions/:submissionId([a-f0-9-]+)', (_req, res, { submissionId }, { user }) =>
    json(res, homeworkService.getSubmissionWorkspace(user, submissionId)),
  );

  router.put(
    '/submissions/:submissionId([a-f0-9-]+)/answers/:questionId([a-f0-9-]+)',
    async (req, res, { submissionId, questionId }, { user }) =>
      json(res, homeworkService.saveAnswer(user, submissionId, questionId, await body(req, 512 * 1024))),
  );

  router.post('/submissions/:submissionId([a-f0-9-]+)/files', (req, res, { submissionId }, { user }) =>
    uploadSubmissionFile(req, res, user, submissionId),
  );

  router.delete(
    '/submissions/:submissionId([a-f0-9-]+)/files/:fileId([a-f0-9-]+)',
    async (_req, res, { submissionId, fileId }, { user }) =>
      json(res, await homeworkService.deleteSubmissionFile(user, submissionId, fileId)),
  );

  router.post('/submissions/:submissionId([a-f0-9-]+)/submit', async (req, res, { submissionId }, { user }) =>
    json(res, homeworkService.submitSubmission(user, submissionId, await body(req, 2 * 1024 * 1024))),
  );

  router.post('/submissions/:submissionId([a-f0-9-]+)/withdraw', (_req, res, { submissionId }, { user }) =>
    json(res, homeworkService.withdrawSubmission(user, submissionId)),
  );
}

/* -------------------- 3. Single Homework & Admin Routes -------------------- */

function registerHomeworkAdminRoutes(router) {
  router.get('/:homeworkId([a-f0-9-]+)', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.detail(user, homeworkId)),
  );

  router.patch('/:homeworkId([a-f0-9-]+)', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.update(user, homeworkId, await body(req))),
  );

  router.delete('/:homeworkId([a-f0-9-]+)', async (_req, res, { homeworkId }, { user }) =>
    json(res, await homeworkService.deleteHomework(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/status', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.setStatus(user, homeworkId, await body(req))),
  );

  router.post('/:homeworkId([a-f0-9-]+)/feishu-remind', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.feishuRemind(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/feishu-retry', async (_req, res, { homeworkId }, { user }) =>
    json(res, await homeworkService.feishuRetry(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/duplicate', async (req, res, { homeworkId }, { user }) =>
    json(res, await homeworkService.duplicate(user, homeworkId, await body(req)), 201),
  );

  router.get('/:homeworkId([a-f0-9-]+)/export', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.exportHomework(user, homeworkId)),
  );

  router.on(
    ['GET', 'HEAD'],
    '/:homeworkId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    (req, res, { homeworkId, assetId }, { user, query }) => {
      const { filePath, originalName } = resolveHomeworkAssetDownload(user, homeworkId, assetId);
      return streamHomeworkFile(req, res, filePath, originalName, query);
    },
  );

  router.post('/:homeworkId([a-f0-9-]+)/assets', (req, res, { homeworkId }, { user }) =>
    uploadReferenceAsset(req, res, user, homeworkId, null),
  );

  router.delete(
    '/:homeworkId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    async (_req, res, { homeworkId, assetId }, { user }) =>
      json(res, await homeworkService.deleteHomeworkAsset(user, homeworkId, assetId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/questions', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.addQuestion(user, homeworkId, await body(req, 1024 * 1024)), 201),
  );

  router.post('/:homeworkId([a-f0-9-]+)/questions/reorder', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.reorderQuestions(user, homeworkId, await body(req))),
  );

  router.post(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)/assets',
    (req, res, { homeworkId, questionId }, { user }) =>
      uploadReferenceAsset(req, res, user, homeworkId, questionId),
  );

  router.delete(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)/assets/:assetId([a-f0-9-]+)',
    async (_req, res, { homeworkId, questionId, assetId }, { user }) =>
      json(res, await homeworkService.deleteQuestionAsset(user, homeworkId, questionId, assetId)),
  );

  router.patch(
    '/:homeworkId([a-f0-9-]+)/questions/:questionId([a-f0-9-]+)',
    async (req, res, { homeworkId, questionId }, { user }) =>
      json(res, homeworkService.updateQuestion(user, homeworkId, questionId, await body(req, 1024 * 1024))),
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

  router.post('/:homeworkId([a-f0-9-]+)/submissions/approve-batch', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.approveBatch(user, homeworkId, await body(req))),
  );

  router.get('/:homeworkId([a-f0-9-]+)/grading-assignments', (_req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.gradingAssignments(user, homeworkId)),
  );

  router.post('/:homeworkId([a-f0-9-]+)/grading-assignments', async (req, res, { homeworkId }, { user }) =>
    json(res, homeworkService.assignGradingTask(user, homeworkId, await body(req, 1024 * 1024)), 201),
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
    async (req, res, { homeworkId, submissionId }, { user }) =>
      json(res, homeworkService.approveSubmission(user, homeworkId, submissionId, await body(req))),
  );

  router.put(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/grade',
    async (req, res, { homeworkId, submissionId }, { user }) =>
      json(res, homeworkService.gradeSubmission(user, homeworkId, submissionId, await body(req))),
  );

  router.get(
    '/:homeworkId([a-f0-9-]+)/submissions/:submissionId([a-f0-9-]+)/files.zip',
    (_req, res, { homeworkId, submissionId }, { user }) => {
      const { hwRow, subRows } = resolveSubmissionZipExport(user, homeworkId, submissionId);
      return streamSubmissionsZip(res, hwRow, subRows);
    },
  );

  router.get('/:homeworkId([a-f0-9-]+)/submissions.zip', (_req, res, { homeworkId }, { user }) => {
    const { hwRow, subRows } = resolveSubmissionZipExport(user, homeworkId);
    return streamSubmissionsZip(res, hwRow, subRows);
  });

  router.get('/:homeworkId([a-f0-9-]+)/stats.csv', (_req, res, { homeworkId }, { user }) =>
    sendHomeworkStatsCsv(res, resolveStatsCsvExport(user, homeworkId)),
  );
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

export { homeworkService };
