/**
 * @file       routes.mjs
 * @brief      在线考试系统薄声明式 HTTP 路由表（Center / Papers / Attempts / ExamAdmin 四组），全部业务下沉至 examsService。
 */

import { body, fail, json } from '../auth.mjs';
import { createRouter } from '../core/router.mjs';
import { streamStoredFile } from '../core/upload.mjs';
import {
  isGitpolarAndroidRequest,
  readFlexibleJson,
  requireExamUser,
} from './access.mjs';
import { sendExamGradesCsv, streamAttemptZip } from './export.mjs';
import {
  buildSearchParams,
  examsService,
  rejectUnmatchedPaperSubRoute,
  rejectUnsupportedPapersRootMethod,
  resolveAttemptZipDownload,
  resolveExamGradesCsvDownload,
  resolveExamSubmissionsZipDownload,
  resolveQuestionAssetDownload,
  resolveSubmissionFileDownload,
  startExamAttemptForHttp,
  uploadAttemptFileFromHttp,
  uploadQuestionAssetFromHttp,
} from './service.mjs';

export { examsService };

const HEX_ID = '([a-f0-9-]+)';
const ALL_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

// ---------------------------------------------------------------------------
// 1. Center, Lobby, File Download & Assigned Grading Task Routes
// ---------------------------------------------------------------------------
function registerCenterRoutes(router) {
  router.get('/runtime', (_req, res, _p, ctx) =>
    json(res, examsService.runtime(ctx.user)));

  router.get('/', (_req, res, _p, ctx) =>
    json(res, examsService.lobby(ctx.user, ctx.params)));

  router.post('/', async (req, res, _p, ctx) =>
    json(res, examsService.createExam(ctx.user, await body(req, 4 * 1024 * 1024), {
      isAndroid: isGitpolarAndroidRequest(req),
    }), 201));

  router.get('/author-center', (_req, res, _p, ctx) =>
    json(res, examsService.authorCenter(ctx.user)));

  router.get('/approval-center', (_req, res, _p, ctx) =>
    json(res, examsService.approvalCenter(ctx.user)));

  const handleGradingCenter = (_req, res, _p, ctx) =>
    json(res, examsService.gradingCenter(ctx.user));
  router.get('/grading-center', handleGradingCenter);
  router.get('/review-center', handleGradingCenter);

  router.get('/scores-center', (_req, res, _p, ctx) =>
    json(res, examsService.scoresCenter(ctx.user)));

  router.post('/import', async (req, res, _p, ctx) =>
    json(res, examsService.importExam(ctx.user, await body(req, 4 * 1024 * 1024)), 201));

  router.on(['GET', 'HEAD'], `/files/:fileId${HEX_ID}`, async (req, res, p, ctx) => {
    const target = resolveSubmissionFileDownload(ctx.user, p.fileId);
    return streamStoredFile(req, res, target.filePath, target.originalName);
  });

  router.get('/grading-tasks', (_req, res, _p, ctx) =>
    json(res, examsService.myGradingTasks(ctx.user)));

  router.get(`/grading-tasks/:assignmentId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.gradingTaskDetail(ctx.user, p.assignmentId)));

  router.put(`/grading-tasks/:assignmentId${HEX_ID}/grade`, async (req, res, p, ctx) =>
    json(res, examsService.submitTaskGrades(ctx.user, p.assignmentId, await body(req, 1024 * 1024))));
}

// ---------------------------------------------------------------------------
// 2. Independent Paper Library Routes (/api/exams/papers*)
// ---------------------------------------------------------------------------
function registerPaperRoutes(router) {
  router.get('/papers', (_req, res, _p, ctx) =>
    json(res, examsService.listPapers(ctx.user)));

  router.post('/papers', async (req, res, _p, ctx) =>
    json(res, examsService.createPaper(ctx.user, await body(req, 4 * 1024 * 1024)), 201));

  router.on(['PUT', 'PATCH', 'DELETE', 'HEAD'], '/papers', (_req, _res, _p, ctx) =>
    rejectUnsupportedPapersRootMethod(ctx.user));

  router.post('/papers/import', async (req, res, _p, ctx) =>
    json(res, examsService.importPaper(ctx.user, await body(req, 4 * 1024 * 1024)), 201));

  router.get(`/papers/:paperId${HEX_ID}`, (_req, res, p, ctx) =>
    json(res, examsService.paperDetail(ctx.user, p.paperId)));

  router.patch(`/papers/:paperId${HEX_ID}`, async (req, res, p, ctx) =>
    json(res, examsService.updatePaper(ctx.user, p.paperId, await body(req))));

  router.delete(`/papers/:paperId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deletePaper(ctx.user, p.paperId)));

  router.get(`/papers/:paperId${HEX_ID}/export`, (_req, res, p, ctx) =>
    json(res, examsService.paperExport(ctx.user, p.paperId)));

  router.post(`/papers/:paperId${HEX_ID}/publish`, async (req, res, p, ctx) =>
    json(res, await examsService.publishPaper(ctx.user, p.paperId, await body(req), {
      isAndroid: isGitpolarAndroidRequest(req),
    }), 201));

  router.on(['GET', 'HEAD'], `/papers/:paperId${HEX_ID}/assets/:assetId${HEX_ID}`, async (req, res, p, ctx) => {
    const target = resolveQuestionAssetDownload(ctx.user, p.paperId, p.assetId, { targetType: 'paper' });
    return streamStoredFile(req, res, target.filePath, target.originalName);
  });

  router.post(`/papers/:paperId${HEX_ID}/questions`, async (req, res, p, ctx) =>
    json(res, examsService.addQuestion(ctx.user, p.paperId, await body(req, 1024 * 1024), { targetType: 'paper' }), 201));

  router.post(`/papers/:paperId${HEX_ID}/questions/reorder`, async (req, res, p, ctx) =>
    json(res, examsService.reorderQuestions(ctx.user, p.paperId, await body(req), { targetType: 'paper' })));

  router.post(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}/assets`, async (req, res, p, ctx) =>
    json(res, await uploadQuestionAssetFromHttp(ctx.user, p.paperId, p.questionId, req, { targetType: 'paper' }), 201));

  router.delete(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}/assets/:assetId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteQuestionAsset(ctx.user, p.paperId, p.questionId, p.assetId, { targetType: 'paper' })));

  router.patch(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}`, async (req, res, p, ctx) =>
    json(res, examsService.updateQuestion(ctx.user, p.paperId, p.questionId, await body(req, 1024 * 1024), { targetType: 'paper' })));

  router.delete(`/papers/:paperId${HEX_ID}/questions/:questionId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteQuestion(ctx.user, p.paperId, p.questionId, { targetType: 'paper' })));

  const unmatchedPaperSubRoute = (_req, _res, p, ctx) =>
    rejectUnmatchedPaperSubRoute(ctx.user, p.paperId);
  router.on(['POST', 'PUT', 'HEAD'], `/papers/:paperId${HEX_ID}`, unmatchedPaperSubRoute);
  router.on(ALL_HTTP_METHODS, `/papers/:paperId${HEX_ID}/:unmatched*`, unmatchedPaperSubRoute);
}

// ---------------------------------------------------------------------------
// 3. Candidate Attempt Routes (/api/exams/attempts/:attemptId*)
// ---------------------------------------------------------------------------
function registerAttemptRoutes(router) {
  router.get(`/attempts/:attemptId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.attemptDetail(ctx.user, p.attemptId, ctx.params)));

  router.post(`/attempts/:attemptId${HEX_ID}/heartbeat`, async (_req, res, p, ctx) =>
    json(res, await examsService.heartbeat(ctx.user, p.attemptId)));

  router.put(`/attempts/:attemptId${HEX_ID}/answers/:questionId${HEX_ID}`, async (req, res, p, ctx) =>
    json(res, examsService.saveAnswer(ctx.user, p.attemptId, p.questionId, await body(req, 512 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/code/compile`, async (req, res, p, ctx) =>
    json(res, await examsService.compileCode(ctx.user, p.attemptId, await body(req, 512 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/code/run`, async (req, res, p, ctx) =>
    json(res, await examsService.runCode(ctx.user, p.attemptId, await body(req, 512 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/code/judge`, async (req, res, p, ctx) =>
    json(res, await examsService.judgeCode(ctx.user, p.attemptId, await body(req, 512 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/violation`, async (req, res, p, ctx) =>
    json(res, await examsService.reportViolation(ctx.user, p.attemptId, await readFlexibleJson(req, 1024 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/finish-written`, async (req, res, p, ctx) =>
    json(res, await examsService.finishWritten(ctx.user, p.attemptId, await body(req, 1024 * 1024))));

  router.post(`/attempts/:attemptId${HEX_ID}/files`, async (req, res, p, ctx) =>
    json(res, await uploadAttemptFileFromHttp(ctx.user, p.attemptId, req), 201));

  router.delete(`/attempts/:attemptId${HEX_ID}/files/:fileId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteAttemptFile(ctx.user, p.attemptId, p.fileId)));

  router.post(`/attempts/:attemptId${HEX_ID}/submit`, async (req, res, p, ctx) =>
    json(res, await examsService.submitAttempt(ctx.user, p.attemptId, await body(req, 1024 * 1024))));
}

// ---------------------------------------------------------------------------
// 4. Exam-Scoped Administration, Start, Approval, Grading & Export Routes
// ---------------------------------------------------------------------------
function registerExamAdminRoutes(router) {
  router.get(`/:examId${HEX_ID}`, (_req, res, p, ctx) =>
    json(res, examsService.examDetail(ctx.user, p.examId, ctx.params)));

  router.patch(`/:examId${HEX_ID}`, async (req, res, p, ctx) =>
    json(res, examsService.updateExam(ctx.user, p.examId, await body(req), {
      isAndroid: isGitpolarAndroidRequest(req),
    })));

  router.delete(`/:examId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteExam(ctx.user, p.examId)));

  router.post(`/:examId${HEX_ID}/save-as-paper`, async (req, res, p, ctx) =>
    json(res, await examsService.saveExamAsPaper(ctx.user, p.examId, await body(req)), 201));

  router.get(`/:examId${HEX_ID}/export`, (_req, res, p, ctx) =>
    json(res, examsService.examExport(ctx.user, p.examId)));

  router.post(`/:examId${HEX_ID}/start`, async (req, res, p, ctx) => {
    const { payload, created } = await startExamAttemptForHttp(ctx.user, p.examId, {
      isAndroid: isGitpolarAndroidRequest(req),
    });
    return json(res, payload, created ? 201 : 200);
  });

  router.on(['GET', 'HEAD'], `/:examId${HEX_ID}/assets/:assetId${HEX_ID}`, async (req, res, p, ctx) => {
    const target = resolveQuestionAssetDownload(ctx.user, p.examId, p.assetId, { targetType: 'exam' });
    return streamStoredFile(req, res, target.filePath, target.originalName);
  });

  router.post(`/:examId${HEX_ID}/questions`, async (req, res, p, ctx) =>
    json(res, examsService.addQuestion(ctx.user, p.examId, await body(req, 1024 * 1024), { targetType: 'exam' }), 201));

  router.post(`/:examId${HEX_ID}/questions/reorder`, async (req, res, p, ctx) =>
    json(res, examsService.reorderQuestions(ctx.user, p.examId, await body(req), { targetType: 'exam' })));

  router.post(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}/assets`, async (req, res, p, ctx) =>
    json(res, await uploadQuestionAssetFromHttp(ctx.user, p.examId, p.questionId, req, { targetType: 'exam' }), 201));

  router.delete(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}/assets/:assetId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteQuestionAsset(ctx.user, p.examId, p.questionId, p.assetId, { targetType: 'exam' })));

  router.patch(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}`, async (req, res, p, ctx) =>
    json(res, examsService.updateQuestion(ctx.user, p.examId, p.questionId, await body(req, 1024 * 1024), { targetType: 'exam' })));

  router.delete(`/:examId${HEX_ID}/questions/:questionId${HEX_ID}`, async (_req, res, p, ctx) =>
    json(res, await examsService.deleteQuestion(ctx.user, p.examId, p.questionId, { targetType: 'exam' })));

  router.get(`/:examId${HEX_ID}/attempts`, (_req, res, p, ctx) =>
    json(res, examsService.attemptsList(ctx.user, p.examId, ctx.params)));

  router.post(`/:examId${HEX_ID}/attempts/approve-batch`, async (req, res, p, ctx) =>
    json(res, await examsService.approveBatch(ctx.user, p.examId, await body(req))));

  router.get(`/:examId${HEX_ID}/grading-assignments`, (_req, res, p, ctx) =>
    json(res, examsService.gradingAssignments(ctx.user, p.examId)));

  router.post(`/:examId${HEX_ID}/grading-assignments`, async (req, res, p, ctx) =>
    json(res, examsService.assignGradingTask(ctx.user, p.examId, await body(req, 1024 * 1024)), 201));

  router.delete(`/:examId${HEX_ID}/grading-assignments/:assignmentId${HEX_ID}`, (_req, res, p, ctx) =>
    json(res, examsService.cancelGradingTask(ctx.user, p.examId, p.assignmentId)));

  router.get(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/detail`, async (_req, res, p, ctx) =>
    json(res, await examsService.managerAttemptDetail(ctx.user, p.examId, p.attemptId)));

  router.post(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/approve`, async (req, res, p, ctx) =>
    json(res, await examsService.approveAttempt(ctx.user, p.examId, p.attemptId, await body(req))));

  router.put(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/grade`, async (req, res, p, ctx) =>
    json(res, await examsService.gradeAttempt(ctx.user, p.examId, p.attemptId, await body(req))));

  router.post(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/reset`, (_req, res, p, ctx) =>
    json(res, examsService.resetAttempt(ctx.user, p.examId, p.attemptId)));

  router.get(`/:examId${HEX_ID}/attempts/:attemptId${HEX_ID}/files.zip`, async (_req, res, p, ctx) => {
    const { examRow, attempts } = resolveAttemptZipDownload(ctx.user, p.examId, p.attemptId);
    return streamAttemptZip(res, examRow, attempts);
  });

  router.get(`/:examId${HEX_ID}/submissions.zip`, async (_req, res, p, ctx) => {
    const { examRow, attempts } = resolveExamSubmissionsZipDownload(ctx.user, p.examId);
    return streamAttemptZip(res, examRow, attempts);
  });

  router.get(`/:examId${HEX_ID}/grades.csv`, (_req, res, p, ctx) => {
    const examRow = resolveExamGradesCsvDownload(ctx.user, p.examId);
    sendExamGradesCsv(res, examRow);
  });
}

const examsRouter = createRouter({ prefix: '/api/exams', methodNotAllowed: false });
registerCenterRoutes(examsRouter);
registerPaperRoutes(examsRouter);
registerAttemptRoutes(examsRouter);
registerExamAdminRoutes(examsRouter);

export async function examsApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireExamUser(req, mutate);
  if (pathname === '/api/exams/') {
    fail(404, '未找到对应的考试接口。');
  }
  const handled = await examsRouter.dispatch(req, res, pathname, {
    user,
    params: buildSearchParams(params),
  });
  if (!handled) {
    fail(404, '未找到对应的考试接口。');
  }
}
