/**
 * @file       procurement.mjs
 * @brief      采购审批、CNC 加工与库存子系统门面入口（初始化权威 Schema 与自动审批，完整保留全部 17 个既有导出）。
 */

import { TRASH_RETENTION_DAYS, ensureProcurementSchema, transaction } from './procurement/schema.mjs';
import {
  account,
  canManageWarehouse,
  canViewNotificationStatus,
  isCainiaoManager,
  isChief,
  isCncManager,
  myRoles,
  procurementNavigation,
} from './procurement/roles.mjs';
import { loadItemImagesMap } from './procurement/files.mjs';
import {
  logEvent,
  purgeExpiredTrashedRequests,
  registerProcurementAutoApprovalHandlers,
  startProcurementTrashCleanup,
} from './procurement/workflow.mjs';
import { procurementApi, procurementService, startCainiaoAutoSync } from './procurement/routes.mjs';

ensureProcurementSchema();
registerProcurementAutoApprovalHandlers();

export {
  TRASH_RETENTION_DAYS,
  account,
  canManageWarehouse,
  canViewNotificationStatus,
  isCainiaoManager,
  isChief,
  isCncManager,
  loadItemImagesMap,
  logEvent,
  myRoles,
  procurementApi,
  procurementNavigation,
  procurementService,
  purgeExpiredTrashedRequests,
  startCainiaoAutoSync,
  startProcurementTrashCleanup,
  transaction,
};
