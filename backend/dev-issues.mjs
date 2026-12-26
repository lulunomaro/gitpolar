/**
 * @file       dev-issues.mjs
 * @brief      开发问题汇总薄门面入口：确保表结构初始化并 100% 向后兼容重导出原有符号与零流直调 devIssuesService。
 */

import {
  CROSS_GROUP_NAME,
  DEFAULT_FALLBACK_TYPES,
  GROUP_TYPE_PRESETS,
  MAX_COMMENT_IMAGES,
  MAX_DEV_ISSUE_IMAGE_BYTES,
  MAX_PROBLEM_IMAGES,
  MAX_REFERENCES,
  MAX_SOLUTION_IMAGES,
  ensureDevIssuesSchema,
  transferDevIssuesOnClaim,
} from './dev-issues/schema.mjs';
import {
  devIssuesService,
  listAvailableDevGroups,
  normalizeOccurredAt,
  normalizeReferences,
} from './dev-issues/service.mjs';
import { devIssuesApi } from './dev-issues/routes.mjs';

ensureDevIssuesSchema();

export {
  CROSS_GROUP_NAME,
  DEFAULT_FALLBACK_TYPES,
  GROUP_TYPE_PRESETS,
  MAX_COMMENT_IMAGES,
  MAX_DEV_ISSUE_IMAGE_BYTES,
  MAX_PROBLEM_IMAGES,
  MAX_REFERENCES,
  MAX_SOLUTION_IMAGES,
  devIssuesApi,
  devIssuesService,
  ensureDevIssuesSchema,
  listAvailableDevGroups,
  normalizeOccurredAt,
  normalizeReferences,
  transferDevIssuesOnClaim,
};
