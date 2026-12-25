/**
 * @file       tasks.mjs
 * @brief      任务中心门面入口：初始化权威表结构与自动审批钩子，100% 原样转发全部公开导出。
 */

import { TASK_PRIORITIES, TASK_STATUS_LABELS, ensureTasksSchema } from './tasks/schema.mjs';
import { isTaskAdmin } from './tasks/access.mjs';
import {
  cancelExamGradingTaskInsideTx,
  cancelHomeworkGradingTaskInsideTx,
  createExamGradingTaskInsideTx,
  createHomeworkGradingTaskInsideTx,
  registerTaskAutoApprovalHandler,
  syncExamGradingTaskInsideTx,
  syncHomeworkGradingTaskInsideTx,
} from './tasks/workflow.mjs';
import { parseFeishuProjectSourceUrl, parsePastedFeishuTable } from './tasks/feishu-sync.mjs';
import { tasksApi, tasksService } from './tasks/routes.mjs';

ensureTasksSchema();
registerTaskAutoApprovalHandler();

export {
  TASK_PRIORITIES,
  TASK_STATUS_LABELS,
  cancelExamGradingTaskInsideTx,
  cancelHomeworkGradingTaskInsideTx,
  createExamGradingTaskInsideTx,
  createHomeworkGradingTaskInsideTx,
  isTaskAdmin,
  parseFeishuProjectSourceUrl,
  parsePastedFeishuTable,
  syncExamGradingTaskInsideTx,
  syncHomeworkGradingTaskInsideTx,
  tasksApi,
  tasksService,
};
