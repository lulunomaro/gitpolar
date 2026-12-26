/**
 * @file       homework.mjs
 * @brief      作业中心模块门面：初始化表结构与自动审批钩子，原样转发全部公开导出。
 */

import {
  FILE_PRESETS,
  MAX_HOMEWORK_ASSET_BYTES,
  MAX_HOMEWORK_FILE_BYTES,
  MAX_SUBMISSION_FILE_COUNT,
  MAX_SUBMISSION_TOTAL_FILE_BYTES,
  TRACK_PRESETS,
  ensureHomeworkSchema,
} from './homework/schema.mjs';
import { assertHomeworkActor } from './homework/access.mjs';
import { registerHomeworkAutoApprovalHandler } from './homework/grading.mjs';
import { homeworkService } from './homework/service.mjs';
import { homeworkApi } from './homework/routes.mjs';

ensureHomeworkSchema();
registerHomeworkAutoApprovalHandler();

export {
  MAX_HOMEWORK_FILE_BYTES,
  MAX_SUBMISSION_TOTAL_FILE_BYTES,
  MAX_SUBMISSION_FILE_COUNT,
  MAX_HOMEWORK_ASSET_BYTES,
  TRACK_PRESETS,
  FILE_PRESETS,
  assertHomeworkActor,
  homeworkApi,
  homeworkService,
};
