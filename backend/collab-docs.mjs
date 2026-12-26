/**
 * @file       collab-docs.mjs
 * @brief      在线协作文档与各组经验知识库薄门面：初始化权威表结构，100% 向后兼容原有导出并暴露零流直调 collabDocsService。
 */

import {
  COLLAB_DOC_TEMPLATES,
  MAX_COLLAB_IMAGE_BYTES,
  PUBLIC_SPACE_NAME,
  SPACE_CATEGORY_PRESETS,
  VEHICLE_TAG_PRESETS,
  ensureCollabDocsSchema,
  transferCollabDocsOnClaim,
} from './collab-docs/schema.mjs';
import { collabDocsService } from './collab-docs/service.mjs';
import { collabDocsApi } from './collab-docs/routes.mjs';

ensureCollabDocsSchema();

export {
  PUBLIC_SPACE_NAME,
  MAX_COLLAB_IMAGE_BYTES,
  SPACE_CATEGORY_PRESETS,
  VEHICLE_TAG_PRESETS,
  COLLAB_DOC_TEMPLATES,
  transferCollabDocsOnClaim,
  collabDocsService,
  collabDocsApi,
};
