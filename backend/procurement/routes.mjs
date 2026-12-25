/**
 * @file       routes.mjs
 * @brief      采购子系统报价与物流控制器装配、声明式 HTTP 路由表（/api/procurement）与 procurementService 服务接口。
 */

import { body, fail, json } from '../auth.mjs';
import { db } from '../store.mjs';
import { createRouter } from '../core/router.mjs';
import { procurementMembership } from '../procurement-roster.mjs';
import { canManageDuties } from '../team-permissions.mjs';
import {
  isProjectManagerDuty,
  mutateProcurementApproverOverride,
  sortTeamRows,
} from '../org-duties.mjs';
import { quoteWorkflow } from '../procurement-quotes.mjs';
import {
  getProcurementNotificationStatus,
  retryProcurementNotifications,
} from '../procurement-notify.mjs';
import {
  createLogisticsController,
  extractPickupFromText,
  reconcileSyncedPackages,
} from '../procurement-logistics.mjs';
import { transaction } from './schema.mjs';
import {
  account,
  addCainiaoManager,
  addChief,
  assign,
  canManageWarehouse,
  canQuote,
  canViewNotificationStatus,
  changeCainiaoManager,
  changeChief,
  changeTeamLeader,
  createTeam,
  isCainiaoManager,
  isChief,
  isCncManager,
  leadsTeam,
  meta,
  myRoles,
  object,
  removeAssignment,
  removeCainiaoManager,
  removeChief,
  setCainiaoManager,
  setChief,
  text,
} from './roles.mjs';
import {
  bridgePackage,
  download,
  exportItems,
  importTable,
  loadItemImagesMap,
  quotePackage,
  saveThumb,
  serveThumb,
  upload,
} from './files.mjs';
import {
  detail,
  exportReport,
  inventory,
  listRequests,
  listRevocableRequests,
  listTrashRequests,
  matchInventoryForProcurement,
  pendingRequests,
  reportItems,
  reportRequests,
  requestHeader,
  workbench,
} from './queries.mjs';
import {
  act,
  addInvoice,
  createRequest,
  deleteInvoiceAction,
  deleteTrashedRequest,
  editRequest,
  logEvent,
  purgeExpiredTrashedRequests,
  restoreRequest,
  trashRequest,
} from './workflow.mjs';

const quotes = quoteWorkflow({ canQuote, requestHeader, logEvent, text });

const logistics = createLogisticsController({
  isChief,
  isCncManager,
  isCainiaoManager,
  leadsTeam,
  canManageWarehouse,
  requestHeader,
  detail,
  listRequests,
  logEvent,
  loadItemImagesMap,
  runTransaction: (fn) => transaction(fn, true),
});

export function startCainiaoAutoSync() {
  transaction(() => reconcileSyncedPackages(), true);
  return logistics.startBackgroundAutoSyncLoop();
}

function buildMeta(user) {
  return meta(user, {
    onCainiaoVisit: (actor) => logistics.maybeAutoSyncOnVisit(actor),
    resolveRevocableRequests: listRevocableRequests,
  });
}

const read = (res, fn) => json(res, transaction(fn, false));

async function write(req, res, fn, status = 200) {
  const input = object(await body(req, 8 * 1024 * 1024), '请求');
  const result = transaction(() => fn(account(req), input));
  return json(res, result, status);
}

const router = createRouter({ prefix: '/api/procurement' });

// 1. 铨洲报价与浏览器桥接包
router.post('/quotes', (req, res) =>
  write(req, res, (actor, input) => ({ batch: quotes.create(actor, input) }), 201),
);
router.get('/quote-bridge', (_req, res, _rp, ctx) => bridgePackage(res, ctx.user));
router.get('/quotes/:id([\\w-]+)', (_req, res, rp, ctx) =>
  read(res, () => ({ batch: quotes.batch(ctx.user, rp.id) })),
);
router.get('/quotes/:id([\\w-]+)/package', (_req, res, rp, ctx) =>
  quotePackage(
    res,
    transaction(() => quotes.batch(ctx.user, rp.id), false),
  ),
);
router.post('/quotes/:id([\\w-]+)/results', (req, res, rp) =>
  write(req, res, (actor, input) => ({ batch: quotes.update(actor, rp.id, input) })),
);

// 2. 工作台、进度总览、待办收件箱与回收站
router.get('/workbench', (_req, res, _rp, ctx) =>
  read(res, () => workbench(ctx.user, ctx.params)),
);
router.get('/progress-overview', (_req, res, _rp, ctx) =>
  read(res, () => logistics.progressOverview(ctx.user, ctx.params)),
);
router.get('/inbox', (_req, res, _rp, ctx) =>
  read(res, () => ({
    requests: pendingRequests(ctx.user),
    arrivedRequests: logistics.arrivedPickupRequests(ctx.user),
  })),
);
router.get('/trash', async (_req, res, _rp, ctx) => {
  await purgeExpiredTrashedRequests();
  return read(res, () => listTrashRequests(ctx.user, ctx.params));
});
router.delete('/trash/:id([\\w-]+)', async (req, res, rp) =>
  json(res, await deleteTrashedRequest(account(req), rp.id)),
);

// 3. 菜鸟驿站 MCP 同步与登录
router.get('/mcp/status', (_req, res, _rp, ctx) =>
  read(res, () => logistics.mcpStatus(ctx.user)),
);
router.get('/mcp/packages', (_req, res, _rp, ctx) =>
  read(res, () => logistics.listMyMcpPackages(ctx.user, ctx.params)),
);
router.post('/mcp/parse-sms', (req, res) =>
  write(req, res, (actor, input) => {
    if (!isCainiaoManager(actor)) {
      fail(403, '只有已任命的菜鸟驿站负责人可以使用菜鸟驿站 MCP。');
    }
    return { parsed: extractPickupFromText(text(input.text, '短信内容', 1000, true)) };
  }),
);
router.post('/mcp/ingest', (req, res) =>
  write(req, res, (actor, input) => logistics.ingestPackages(actor, input.packages)),
);
router.post('/mcp/login', async (req, res) => {
  const input = object(await body(req, 64 * 1024), '登录请求');
  return json(res, await logistics.triggerMcpLogin(account(req), input));
});
router.post('/mcp/qr-session', async (req, res) => {
  const input = object(await body(req, 64 * 1024), '扫码会话请求');
  return json(res, await logistics.startQrSession(account(req), input));
});
router.get('/mcp/qr-session', async (_req, res, _rp, ctx) =>
  json(res, await logistics.pollQrSession(ctx.user)),
);
router.delete('/mcp/qr-session', async (req, res) =>
  json(res, await logistics.cancelQrSession(account(req))),
);
router.post('/mcp/sync', async (req, res) => {
  const input = object(await body(req, 64 * 1024), '同步请求');
  return json(
    res,
    await logistics.syncFromMcp(account(req), input, (fn) => transaction(fn, true)),
  );
});

// 4. 采购单物流包裹与公账发票凭证
router.post('/requests/:reqId([\\w-]+)/parcels', (req, res, rp) =>
  write(req, res, (actor, input) => logistics.addParcel(actor, rp.reqId, input), 201),
);
router.patch('/requests/:reqId([\\w-]+)/parcels/:parcelId([\\w-]+)', (req, res, rp) =>
  write(req, res, (actor, input) =>
    logistics.updateParcel(actor, rp.reqId, rp.parcelId, input),
  ),
);
router.delete('/requests/:reqId([\\w-]+)/parcels/:parcelId([\\w-]+)', (req, res, rp) =>
  json(
    res,
    transaction(() => logistics.removeParcel(account(req), rp.reqId, rp.parcelId)),
  ),
);
router.post('/requests/:reqId([\\w-]+)/invoices', (req, res, rp) =>
  write(req, res, (actor, input) => addInvoice(actor, rp.reqId, input), 201),
);
router.delete('/requests/:reqId([\\w-]+)/invoices/:invoiceId([\\w-]+)', async (req, res, rp) =>
  json(res, await deleteInvoiceAction(account(req), rp.reqId, rp.invoiceId)),
);

// 5. 汇总报表、批量导入导出与飞书通知状态
router.get('/reports', (_req, res, _rp, ctx) =>
  read(res, () => ({
    requests: reportRequests(ctx.user, ctx.params),
    items: reportItems(ctx.user, ctx.params),
  })),
);
router.get('/reports/export', (_req, res, _rp, ctx) =>
  exportReport(res, ctx.user, ctx.params),
);
router.post('/imports', async (req, res, _rp, ctx) =>
  json(res, await importTable(req, ctx.params, ctx.user), 201),
);
router.post('/export', (req, res, _rp, ctx) => exportItems(req, res, ctx.user));
router.get('/notifications/status', (_req, res, _rp, ctx) => {
  if (!canViewNotificationStatus(ctx.user)) {
    fail(403, '仅组长、采购负责人、CNC 负责人、库管或管理员可查看飞书通知状态。');
  }
  return read(res, () => getProcurementNotificationStatus());
});
router.post('/notifications/retry', async (req, res) => {
  const actor = account(req);
  if (
    !canManageDuties(actor) &&
    !isChief(actor) &&
    !isCncManager(actor) &&
    !canManageWarehouse(actor)
  ) {
    fail(403, '仅采购负责人、CNC 负责人、库管或管理员可手动重试飞书通知。');
  }
  return json(res, await retryProcurementNotifications());
});

// 6. 元数据、职责任命与车组管理
router.get('/meta', (_req, res, _rp, ctx) => read(res, () => buildMeta(ctx.user)));
router.post('/approver-overrides', (req, res) =>
  write(req, res, mutateProcurementApproverOverride),
);
router.post('/teams', (req, res) => write(req, res, createTeam, 201));
router.put('/chief', (req, res) => write(req, res, setChief));
router.post('/chiefs', (req, res) => write(req, res, addChief, 201));
router.patch('/chiefs', (req, res) => write(req, res, changeChief));
router.delete('/chiefs', (req, res) => write(req, res, removeChief));
router.put('/cainiao-manager', (req, res) => write(req, res, setCainiaoManager));
router.post('/cainiao-managers', (req, res) => write(req, res, addCainiaoManager, 201));
router.patch('/cainiao-managers', (req, res) => write(req, res, changeCainiaoManager));
router.delete('/cainiao-managers', (req, res) => write(req, res, removeCainiaoManager));
router.put('/assignments', (req, res) => write(req, res, assign));
router.patch('/assignments', (req, res) => write(req, res, changeTeamLeader));
router.delete('/assignments', (req, res) => write(req, res, removeAssignment));

// 7. 申请单 CRUD 与状态流转
router.post('/requests', (req, res) => write(req, res, createRequest, 201));
router.get('/requests', (_req, res, _rp, ctx) =>
  read(res, () => ({ requests: listRequests(ctx.user, ctx.params) })),
);
router.post('/requests/:id([\\w-]+)/actions', (req, res, rp) =>
  write(req, res, (actor, input) => act(actor, rp.id, input)),
);
router.post('/requests/:id([\\w-]+)/trash', (req, res, rp) =>
  write(req, res, (actor, input) => trashRequest(actor, rp.id, input)),
);
router.post('/requests/:id([\\w-]+)/restore', (req, res, rp) =>
  write(req, res, (actor, input) => restoreRequest(actor, rp.id, input)),
);
router.patch('/requests/:id([\\w-]+)', (req, res, rp) =>
  write(req, res, (actor, input) => editRequest(actor, rp.id, input)),
);
router.get('/requests/:id([\\w-]+)', (_req, res, rp, ctx) => {
  const includeTrashed = ctx.params.get('includeTrashed') === '1';
  return read(res, () => ({
    request: detail(ctx.user, rp.id, { allowTrashed: includeTrashed }),
  }));
});

// 8. 附件上传、下载与缩略图
router.post('/files', async (req, res, _rp, ctx) =>
  json(res, await upload(req, ctx.params, ctx.user), 201),
);
router.get('/files/:id([\\w-]+)', (_req, res, rp, ctx) =>
  download(ctx.user, res, rp.id, ctx.params),
);
router.get('/files/:id([\\w-]+)/thumb', (_req, res, rp, ctx) =>
  serveThumb(ctx.user, res, rp.id),
);
router.put('/files/:id([\\w-]+)/thumb', async (req, res, rp, ctx) =>
  json(res, await saveThumb(req, ctx.params, ctx.user, rp.id)),
);

// 9. 库存查询与采购前智能库存配对
router.get('/inventory', (_req, res, _rp, ctx) => {
  if (ctx.user.personalOnly && !ctx.user.agency && !canManageWarehouse(ctx.user)) {
    fail(403, '此账号可访问采购申请。');
  }
  return read(res, () => inventory(ctx.params));
});
router.post('/inventory/match', async (req, res) => {
  const input = object(await body(req, 2 * 1024 * 1024), '库存配对请求');
  return read(res, () => matchInventoryForProcurement(input));
});

// `changed` is the Git repository SSE publisher. Procurement data is scoped per account.
export async function procurementApi(req, res, pathname, params, _changed) {
  const signed = account(req);
  req.procurementIdentity = {
    id: signed.id,
    membership: signed.agency
      ? { teamIds: [], available: true, notice: '' }
      : await procurementMembership(signed),
  };
  const user = account(req);
  const matched = await router.dispatch(req, res, pathname, { user, params });
  if (!matched) fail(404, '找不到采购接口。');
}

export const procurementService = {
  transaction,
  async resolveActor(user) {
    const membership = user.agency
      ? { teamIds: [], available: true, notice: '' }
      : await procurementMembership(user);
    return { ...user, membership };
  },
  meta(user) {
    const full = buildMeta(user);
    // MCP 暴露最小采购上下文，避免泄露全站用户通讯录列表。
    const { users: _omittedUsers, ...safe } = full;
    return safe;
  },
  listRequests,
  requestHeader,
  detail,
  workbench,
  pendingRequests,
  arrivedPickupRequests: (user) => logistics.arrivedPickupRequests(user),
  progressOverview: (user, params) => logistics.progressOverview(user, params),
  reportRequests,
  reportItems,
  canViewReports: (user) =>
    Boolean(
      isChief(user) ||
        isCncManager(user) ||
        isProjectManagerDuty(user) ||
        myRoles(user).some((row) => row.role === 'lead'),
    ),
  canSeeInventory: (user) =>
    Boolean(!user.personalOnly || user.agency || canManageWarehouse(user)),
  inventory,
  matchInventoryForProcurement,
  createRequest,
  editRequest,
  act,
  addInvoice,
  removeInvoice: deleteInvoiceAction,
  trashRequest,
  restoreRequest,
  canQuote,
  quotes: {
    create: (user, input) => quotes.create(user, input),
    batch: (user, id) => quotes.batch(user, id),
    update: (user, id, input) => quotes.update(user, id, input),
  },
  logistics: {
    addParcel: (user, requestId, input) => logistics.addParcel(user, requestId, input),
    updateParcel: (user, requestId, parcelId, input) =>
      logistics.updateParcel(user, requestId, parcelId, input),
    removeParcel: (user, requestId, parcelId) =>
      logistics.removeParcel(user, requestId, parcelId),
  },
  teams: () => sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>''").all()),
  itemTeamId: (itemId) =>
    db
      .prepare('SELECT r.team_id AS teamId FROM pc_items i JOIN pc_requests r ON r.id=i.request_id WHERE i.id=?')
      .get(itemId)?.teamId || null,
};
