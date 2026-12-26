import { randomUUID } from 'node:crypto';
import { activeLine } from '../procurement-quotes.mjs';
import { fail } from '../auth.mjs';
import { db, now } from '../store.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { logisticsStages, logisticsStageLabels } from './schema.mjs';
import { cleanText, extractPickupFromText, isGenericPackageTitle } from './parser.mjs';
import { reconcileSyncedPackages } from './reconcile.mjs';
import { isAdminUser } from './queries.mjs';

function validateParcelItemIds(requestId, itemIds) {
  if (itemIds == null) return [];
  if (!Array.isArray(itemIds)) fail(400, '关联明细须为数组。');
  const unique = [...new Set(itemIds.map(id => cleanText(id, '明细 ID', 64, true)))];
  if (!unique.length) return [];
  const valid = new Set(
    db.prepare(`SELECT i.id FROM pc_items i WHERE i.request_id=? AND ${activeLine}`).all(requestId).map(r => r.id)
  );
  for (const id of unique) {
    if (!valid.has(id)) fail(400, '只能关联本采购单内的有效物料明细。');
  }
  return unique;
}

function requireOrderableParcelState(reqRow) {
  if (reqRow.requestKind === 'cnc') {
    fail(409, 'CNC 加工单走队内加工流程，无需登记快递包裹。');
  }
  if (!['ordered', 'received'].includes(reqRow.state)) {
    fail(409, reqRow.state === 'stocked' ? '该采购单已全部入库归档，无法继续变更物流包裹。' : '请先完成采购审批下单后再登记或修改快递包裹。');
  }
}

function formatParcelEventNote(row) {
  return [
    logisticsStageLabels[row.stage] || row.stage,
    row.tracking_number || row.order_reference,
    row.pickup_code ? `取件码 ${row.pickup_code}` : '',
    row.pickup_station,
  ].filter(Boolean).join(' · ');
}

export function createParcelService({
  isChief,
  isCainiaoManager,
  requireCainiaoManager,
  canManageRequestParcels,
  requestHeader,
  detail,
  logEvent,
}) {
  function addParcel(user, requestId, input) {
    const reqRow = requestHeader(user, requestId);
    if (!canManageRequestParcels(user, reqRow)) fail(403, '当前账号无权维护该采购单的订单与物流信息。');
    requireOrderableParcelState(reqRow);

    let mcpPkg = null;
    const mcpPackageId = cleanText(input.mcpPackageId, '菜鸟包裹 ID', 160);
    if (mcpPackageId) {
      requireCainiaoManager(user);
      mcpPkg = db.prepare('SELECT * FROM pc_mcp_packages WHERE owner_id=? AND id=?').get(user.id, mcpPackageId);
      if (!mcpPkg) fail(404, '找不到你本人同步的该条菜鸟包裹记录。');
    }

    const smsText = cleanText(input.smsText, '取件通知或轨迹文本', 1000);
    const parsedSms = smsText ? extractPickupFromText(smsText) : null;

    const orderReference = cleanText(input.orderReference ?? mcpPkg?.order_id ?? '', '订单编号', 200);
    const trackingNumber = cleanText(input.trackingNumber ?? mcpPkg?.tracking_number ?? parsedSms?.trackingNumber ?? '', '快递单号', 200);
    const carrier = cleanText(input.carrier ?? mcpPkg?.carrier ?? parsedSms?.carrier ?? '', '快递公司', 80);
    const supplier = cleanText(input.supplier ?? mcpPkg?.seller ?? reqRow.supplier ?? '', '商家或供应商', 200);
    const title = cleanText(input.title ?? (mcpPkg && !isGenericPackageTitle(mcpPkg.title) ? mcpPkg.title : '') ?? '', '包裹备注名称', 200);
    const pickupCode = cleanText(input.pickupCode ?? mcpPkg?.pickup_code ?? parsedSms?.pickupCode ?? '', '取件码', 48);
    const pickupStation = cleanText(input.pickupStation ?? mcpPkg?.pickup_station ?? parsedSms?.pickupStation ?? '', '驿站或取件点', 200);
    const lastEvent = cleanText(input.lastEvent ?? mcpPkg?.last_event ?? smsText ?? '', '最新物流动态', 1000);

    let stage = input.stage ? cleanText(input.stage, '发货状态', 40, true) : '';
    if (stage && !logisticsStages.includes(stage)) fail(400, '未知的订单发货状态。');
    if (!stage) {
      stage = pickupCode
        ? 'arrived'
        : mcpPkg?.stage || parsedSms?.stage || (trackingNumber ? 'shipped' : 'ordered');
    }
    if (pickupCode && stage !== 'arrived') stage = 'arrived';

    if (!orderReference && !trackingNumber && !pickupCode && !title && !mcpPkg) {
      fail(400, '请至少填写订单号、快递单号、包裹名称或取件码中的一项。');
    }

    const itemIds = validateParcelItemIds(requestId, input.itemIds);
    const id = randomUUID();
    const at = now();
    const eventsJson = mcpPkg?.events_json || (lastEvent ? JSON.stringify([{ time: at, description: lastEvent }]) : '[]');
    // 仅采购负责人、菜鸟驿站负责人或管理员填写的订单/运单作为跨账号自动关联凭据，防止普通成员自填单号探测私人包裹
    const trustedMatch = Boolean(mcpPkg || isChief(user) || isCainiaoManager(user) || isAdminUser(user)) ? 1 : 0;

    db.prepare(`INSERT INTO pc_parcels(
      id, request_id, mcp_owner_id, mcp_package_id, order_reference, tracking_number,
      carrier, supplier, title, stage, pickup_code, pickup_station, last_event, events_json,
      trusted_match, created_by, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, requestId, mcpPkg ? user.id : null, mcpPkg ? mcpPkg.id : null,
      orderReference, trackingNumber, carrier, supplier, title, stage,
      pickupCode, pickupStation, lastEvent, eventsJson, trustedMatch, user.id, at, at
    );

    const insertLink = db.prepare('INSERT INTO pc_parcel_items(parcel_id, item_id) VALUES(?,?)');
    for (const itemId of itemIds) insertLink.run(id, itemId);

    reconcileSyncedPackages();

    const saved = db.prepare('SELECT stage, pickup_code, pickup_station, tracking_number, order_reference FROM pc_parcels WHERE id=?').get(id);
    logEvent(requestId, 'parcel_add', user, formatParcelEventNote(saved), false, at);

    return { request: detail(user, requestId) };
  }

  function updateParcel(user, requestId, parcelId, input) {
    const reqRow = requestHeader(user, requestId);
    if (!canManageRequestParcels(user, reqRow)) fail(403, '当前账号无权维护该采购单的订单与物流信息。');
    requireOrderableParcelState(reqRow);
    const existing = db.prepare('SELECT * FROM pc_parcels WHERE id=? AND request_id=?').get(parcelId, requestId);
    if (!existing) fail(404, '找不到该快递包裹记录。');

    const smsText = input.smsText !== undefined ? cleanText(input.smsText, '取件通知或轨迹文本', 1000) : '';
    const parsedSms = smsText ? extractPickupFromText(smsText) : null;

    const orderReference = input.orderReference !== undefined ? cleanText(input.orderReference, '订单编号', 200) : existing.order_reference;
    const trackingNumber = input.trackingNumber !== undefined ? cleanText(input.trackingNumber, '快递单号', 200) : (parsedSms?.trackingNumber || existing.tracking_number);
    const carrier = input.carrier !== undefined ? cleanText(input.carrier, '快递公司', 80) : (parsedSms?.carrier || existing.carrier);
    const supplier = input.supplier !== undefined ? cleanText(input.supplier, '商家或供应商', 200) : existing.supplier;
    const title = input.title !== undefined ? cleanText(input.title, '包裹备注名称', 200) : existing.title;
    const pickupCode = input.pickupCode !== undefined ? cleanText(input.pickupCode, '取件码', 48) : (parsedSms?.pickupCode || existing.pickup_code);
    const pickupStation = input.pickupStation !== undefined ? cleanText(input.pickupStation, '驿站或取件点', 200) : (parsedSms?.pickupStation || existing.pickup_station);
    const lastEvent = input.lastEvent !== undefined ? cleanText(input.lastEvent, '最新物流动态', 1000) : (smsText || existing.last_event);

    let stage = input.stage !== undefined ? cleanText(input.stage, '发货状态', 40, true) : (parsedSms?.stage || existing.stage);
    if (!logisticsStages.includes(stage)) fail(400, '未知的订单发货状态。');
    if (pickupCode && input.stage === undefined) stage = 'arrived';

    const at = now();
    let eventsJson = existing.events_json;
    if (lastEvent && lastEvent !== existing.last_event) {
      const parsedPrev = safeJsonParse(existing.events_json, [], 'pc_parcels.events_json');
      const prevEvents = Array.isArray(parsedPrev) ? [...parsedPrev] : [];
      prevEvents.unshift({ time: at, description: lastEvent });
      eventsJson = JSON.stringify(prevEvents.slice(0, 50));
    }

    const identifierChanged = (
      trackingNumber !== existing.tracking_number ||
      orderReference !== existing.order_reference
    );
    const isTrustedActor = Boolean(isChief(user) || isCainiaoManager(user) || isAdminUser(user));
    if (existing.mcp_package_id && identifierChanged && !isTrustedActor) {
      fail(403, '已由菜鸟自动同步关联的快递单号仅限菜鸟驿站负责人、采购负责人或管理员修改。');
    }
    // 非采购负责人/管理员修改手工包裹的订单号或运单号时，清除可信标记，杜绝越权关联采购私人件
    const trustedMatch = isTrustedActor
      ? 1
      : (identifierChanged ? 0 : Number(existing.trusted_match || 0));
    const resetBinding = Boolean(existing.mcp_package_id && identifierChanged);

    db.prepare(`UPDATE pc_parcels SET
      mcp_owner_id=?, mcp_package_id=?, trusted_match=?,
      order_reference=?, tracking_number=?, carrier=?, supplier=?, title=?,
      stage=?, pickup_code=?, pickup_station=?, last_event=?, events_json=?, updated_at=?
      WHERE id=? AND request_id=?`).run(
      resetBinding ? null : existing.mcp_owner_id,
      resetBinding ? null : existing.mcp_package_id,
      trustedMatch,
      orderReference, trackingNumber, carrier, supplier, title,
      stage, pickupCode, pickupStation, lastEvent, eventsJson, at,
      parcelId, requestId
    );

    if (input.itemIds !== undefined) {
      const itemIds = validateParcelItemIds(requestId, input.itemIds);
      db.prepare('DELETE FROM pc_parcel_items WHERE parcel_id=?').run(parcelId);
      const insertLink = db.prepare('INSERT INTO pc_parcel_items(parcel_id, item_id) VALUES(?,?)');
      for (const itemId of itemIds) insertLink.run(parcelId, itemId);
    }

    reconcileSyncedPackages();

    const refreshed = db.prepare('SELECT stage, pickup_code, pickup_station, tracking_number, order_reference FROM pc_parcels WHERE id=?').get(parcelId);
    logEvent(requestId, 'parcel_update', user, formatParcelEventNote(refreshed), false, at);

    return { request: detail(user, requestId) };
  }

  function removeParcel(user, requestId, parcelId) {
    const reqRow = requestHeader(user, requestId);
    if (!canManageRequestParcels(user, reqRow)) fail(403, '当前账号无权维护该采购单的订单与物流信息。');
    requireOrderableParcelState(reqRow);
    const existing = db.prepare('SELECT mcp_package_id, tracking_number, order_reference, title FROM pc_parcels WHERE id=? AND request_id=?').get(parcelId, requestId);
    if (!existing) fail(404, '找不到该快递包裹记录。');
    if (existing.mcp_package_id && !isChief(user) && !isCainiaoManager(user) && !isAdminUser(user)) {
      fail(403, '已由菜鸟自动同步关联的快递包裹仅限菜鸟驿站负责人、采购负责人或管理员移除。');
    }
    const at = now();
    db.prepare('DELETE FROM pc_parcels WHERE id=? AND request_id=?').run(parcelId, requestId);
    if (!db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(requestId)) {
      db.prepare("UPDATE pc_requests SET order_reference='', tracking_number='', updated_at=? WHERE id=?").run(at, requestId);
    }
    reconcileSyncedPackages();
    logEvent(requestId, 'parcel_remove', user, existing.tracking_number || existing.order_reference || existing.title || '移除包裹', false, at);
    return { request: detail(user, requestId) };
  }

  return {
    addParcel,
    updateParcel,
    removeParcel,
  };
}
