/**
 * @file       exams.mjs
 * @brief      在线考试系统门面入口：初始化 Schema、自动审批处理器与超时收卷扫描，并完整兼容原有导出。
 */

import {
  FILE_PRESETS,
  MAX_ATTEMPT_FILE_COUNT,
  MAX_ATTEMPT_TOTAL_FILE_BYTES,
  MAX_EXAM_FILE_BYTES,
  MAX_QUESTION_ASSET_BYTES,
  TRACK_PRESETS,
  ensureExamsSchema,
} from './exams/schema.mjs';
import { startExamDeadlineSweep } from './exams/attempts.mjs';
import { registerExamAutoApprovalHandler } from './exams/grading.mjs';
import { examsService } from './exams/service.mjs';
import { examsApi } from './exams/routes.mjs';

ensureExamsSchema();
registerExamAutoApprovalHandler();
startExamDeadlineSweep();

export {
  MAX_EXAM_FILE_BYTES,
  MAX_ATTEMPT_TOTAL_FILE_BYTES,
  MAX_ATTEMPT_FILE_COUNT,
  MAX_QUESTION_ASSET_BYTES,
  TRACK_PRESETS,
  FILE_PRESETS,
  examsApi,
  examsService,
};
