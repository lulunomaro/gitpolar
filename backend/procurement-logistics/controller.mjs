import { createLogisticsAuthz } from './queries.mjs';
import { createMcpSyncService } from './mcp-sync.mjs';
import { createParcelService } from './parcels.mjs';
import { createProgressService } from './progress.mjs';

export function createLogisticsController({
  isChief,
  isCncManager = () => false,
  isCainiaoManager = () => false,
  leadsTeam,
  canManageWarehouse,
  requestHeader,
  detail,
  listRequests,
  logEvent,
  loadItemImagesMap = () => new Map(),
  runTransaction,
}) {
  void canManageWarehouse;

  const authz = createLogisticsAuthz({
    isChief,
    isCncManager,
    isCainiaoManager,
    leadsTeam,
  });

  const mcpSync = createMcpSyncService({
    isChief,
    isCainiaoManager,
    requireCainiaoManager: authz.requireCainiaoManager,
    runTransaction,
  });

  const parcels = createParcelService({
    isChief,
    isCainiaoManager,
    requireCainiaoManager: authz.requireCainiaoManager,
    canManageRequestParcels: authz.canManageRequestParcels,
    requestHeader,
    detail,
    logEvent,
  });

  const progress = createProgressService({
    isChief,
    isCainiaoManager,
    canViewRequestLogistics: authz.canViewRequestLogistics,
    listRequests,
    loadItemImagesMap,
    mcpStatus: mcpSync.mcpStatus,
  });

  return {
    canViewRequestLogistics: authz.canViewRequestLogistics,
    mcpStatus: mcpSync.mcpStatus,
    listMyMcpPackages: mcpSync.listVisibleCainiaoPackages,
    listVisibleCainiaoPackages: mcpSync.listVisibleCainiaoPackages,
    ingestPackages: mcpSync.ingestPackages,
    triggerMcpLogin: mcpSync.triggerMcpLogin,
    startQrSession: mcpSync.startQrSession,
    pollQrSession: mcpSync.pollQrSession,
    cancelQrSession: mcpSync.cancelQrSession,
    syncFromMcp: mcpSync.syncFromMcp,
    maybeAutoSyncOnVisit: mcpSync.maybeAutoSyncOnVisit,
    maybeAutoSyncChiefOnVisit: mcpSync.maybeAutoSyncOnVisit,
    startBackgroundAutoSyncLoop: mcpSync.startBackgroundAutoSyncLoop,
    addParcel: parcels.addParcel,
    updateParcel: parcels.updateParcel,
    removeParcel: parcels.removeParcel,
    arrivedPickupRequests: progress.arrivedPickupRequests,
    progressOverview: progress.progressOverview,
  };
}
