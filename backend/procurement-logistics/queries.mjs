import { activeLine } from '../procurement-quotes.mjs';
import { fail } from '../auth.mjs';
import { db } from '../store.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { isProjectManagerDuty } from '../org-duties.mjs';
import { logisticsStages, logisticsStageLabels, stageRank, SQL_IN_CHUNK } from './schema.mjs';

export function isAdminUser(user) {
  return Boolean(user && (isProjectManagerDuty(user) || isFullSiteAdmin(user)));
}

export function createLogisticsAuthz({ isChief, isCncManager = () => false, isCainiaoManager = () => false, leadsTeam }) {
  function requireCainiaoManager(user) {
    if (!isCainiaoManager(user)) {
      fail(403, '只有已任命的菜鸟驿站负责人可以扫码登录和触发菜鸟驿站同步。');
    }
  }

  /**
   * 快递信息与流程进度可见性唯一判定：
   * 1. 采购发起人本人可见；
   * 2. 本车组组长可见组内全部；
   * 3. 网站管理员与超级管理员可见全部；
   * 4. 采购负责人与菜鸟驿站负责人可见全部已发起采购（及本人/本组草稿）；
   * 5. CNC 负责人可见全部非草稿 CNC 加工单。
   */
  function canViewRequestLogistics(user, request) {
    if (!user || !request) return false;
    if (isAdminUser(user)) return true;
    if ((isChief(user) || isCainiaoManager(user)) && request.state !== 'draft') return true;
    if (isCncManager(user) && request.requestKind === 'cnc' && request.state !== 'draft') return true;
    if (Number(request.applicantId) === Number(user.id)) return true;
    if (request.teamId && leadsTeam(user.id, request.teamId)) return true;
    return false;
  }

  function canManageRequestParcels(user, request) {
    if (isAdminUser(user) || isChief(user) || isCainiaoManager(user)) return true;
    if (Number(request.applicantId) === Number(user.id) || leadsTeam(user.id, request.teamId)) return true;
    return false;
  }

  return {
    requireCainiaoManager,
    canViewRequestLogistics,
    canManageRequestParcels,
  };
}

export function loadParcelsForRequests(requestIds) {
  if (!requestIds.length) return new Map();
  const rows = [];
  for (let start = 0; start < requestIds.length; start += SQL_IN_CHUNK) {
    const chunk = requestIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT id, request_id AS requestId, mcp_package_id AS mcpPackageId,
      order_reference AS orderReference, tracking_number AS trackingNumber, carrier, supplier, title,
      stage, pickup_code AS pickupCode, pickup_station AS pickupStation, last_event AS lastEvent,
      events_json AS eventsJson, created_at AS createdAt, updated_at AS updatedAt
      FROM pc_parcels WHERE request_id IN (${placeholders}) ORDER BY created_at, rowid`).all(...chunk)) {
      rows.push(r);
    }
  }

  const parcelIds = rows.map(r => r.id);
  const itemLinks = new Map();
  for (let start = 0; start < parcelIds.length; start += SQL_IN_CHUNK) {
    const chunk = parcelIds.slice(start, start + SQL_IN_CHUNK);
    const pHolders = chunk.map(() => '?').join(',');
    for (const link of db.prepare(`SELECT parcel_id AS parcelId, item_id AS itemId FROM pc_parcel_items WHERE parcel_id IN (${pHolders}) ORDER BY rowid`).all(...chunk)) {
      if (!itemLinks.has(link.parcelId)) itemLinks.set(link.parcelId, []);
      itemLinks.get(link.parcelId).push(link.itemId);
    }
  }

  const byReq = new Map(requestIds.map(id => [id, []]));
  for (const row of rows) {
    const parcel = {
      id: row.id,
      requestId: row.requestId,
      mcpPackageId: row.mcpPackageId || null,
      orderReference: row.orderReference,
      trackingNumber: row.trackingNumber,
      carrier: row.carrier,
      supplier: row.supplier,
      title: row.title,
      stage: row.stage,
      stageLabel: logisticsStageLabels[row.stage] || row.stage,
      pickupCode: row.pickupCode,
      pickupStation: row.pickupStation,
      lastEvent: row.lastEvent,
      events: (() => {
        const parsed = safeJsonParse(row.eventsJson, [], 'pc_parcels.events_json');
        return Array.isArray(parsed) ? parsed : [];
      })(),
      itemIds: itemLinks.get(row.id) || [],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    byReq.get(row.requestId)?.push(parcel);
  }
  return byReq;
}

export function loadActiveAndStockedItemsForRequests(requestIds) {
  const activeByReq = new Map(requestIds.map(id => [id, []]));
  const stockedByReq = new Map(requestIds.map(id => [id, new Set()]));
  if (!requestIds.length) return { activeByReq, stockedByReq };
  for (let start = 0; start < requestIds.length; start += SQL_IN_CHUNK) {
    const chunk = requestIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const activeRows = db.prepare(`SELECT i.id, i.request_id AS requestId FROM pc_items i WHERE i.request_id IN (${placeholders}) AND ${activeLine} ORDER BY i.ordinal`).all(...chunk);
    for (const r of activeRows) activeByReq.get(r.requestId)?.push(r.id);
    const stockedRows = db.prepare(`SELECT s.item_id AS itemId, s.request_id AS requestId FROM pc_stock_receipts s WHERE s.request_id IN (${placeholders})`).all(...chunk);
    for (const s of stockedRows) stockedByReq.get(s.requestId)?.add(s.itemId);
  }
  return { activeByReq, stockedByReq };
}

export function annotateParcelsStockStatus(requestState, parcels, activeItemIds, stockedItemIds) {
  for (const p of parcels) {
    const covered = p.itemIds.length ? p.itemIds : activeItemIds;
    p.allStocked = requestState === 'stocked' || (covered.length > 0 && covered.every(id => stockedItemIds.has(id)));
  }
  return parcels;
}

export function buildRequestLogistics(requestState, parcels, activeItemIds = [], stockedItemIds = new Set()) {
  const activeOrderPhase = ['ordered', 'received', 'stocked'].includes(requestState);
  const counts = { ordered: 0, pending_shipment: 0, shipped: 0, in_transit: 0, arrived: 0 };
  for (const p of parcels) {
    if (Object.hasOwn(counts, p.stage)) counts[p.stage]++;
  }

  // 仅对尚未全部入库的包裹保留待取件提示
  const pickupList = requestState === 'stocked'
    ? []
    : parcels
        .filter(p => {
          if (p.stage !== 'arrived' || (!p.pickupCode && !p.pickupStation)) return false;
          const covered = p.itemIds.length ? p.itemIds : activeItemIds;
          if (covered.length && covered.every(id => stockedItemIds.has(id))) return false;
          return true;
        })
        .map(p => ({
          parcelId: p.id,
          pickupCode: p.pickupCode,
          pickupStation: p.pickupStation,
          carrier: p.carrier,
          trackingNumber: p.trackingNumber,
          title: p.title,
          lastEvent: p.lastEvent,
          itemIds: p.itemIds,
        }));

  if (!activeOrderPhase && !parcels.length) {
    return {
      active: false,
      stage: null,
      stageLabel: '待审批下单',
      stageIndex: -1,
      partial: false,
      parcelCount: 0,
      arrivedParcelCount: 0,
      unassignedItemCount: 0,
      counts,
      pickupList: [],
    };
  }

  let unassignedItemCount = 0;
  if (activeItemIds.length && parcels.length) {
    const hasWholeOrderParcel = parcels.some(p => p.itemIds.length === 0);
    if (!hasWholeOrderParcel) {
      const covered = new Set(parcels.flatMap(p => p.itemIds));
      for (const itemId of activeItemIds) {
        if (!covered.has(itemId) && !stockedItemIds.has(itemId)) unassignedItemCount++;
      }
    }
  }

  let stage = 'unplaced';
  let partial = false;
  if (requestState === 'stocked') {
    stage = 'arrived';
  } else if (parcels.length === 0) {
    if (requestState === 'received' || (stockedItemIds.size > 0 && activeItemIds.length > 0 && activeItemIds.every(id => stockedItemIds.has(id)))) {
      stage = 'arrived';
    } else {
      stage = 'unplaced';
    }
  } else {
    const ranks = parcels.map(p => stageRank[p.stage] ?? 0);
    const maxRank = Math.max(...ranks);
    const minRank = Math.min(...ranks);
    stage = logisticsStages[maxRank] || 'ordered';
    if (minRank !== maxRank || unassignedItemCount > 0) {
      partial = true;
    }
  }

  return {
    active: true,
    stage,
    stageLabel: logisticsStageLabels[stage] || stage,
    stageIndex: stageRank[stage] ?? -1,
    partial,
    parcelCount: parcels.length,
    arrivedParcelCount: counts.arrived,
    unassignedItemCount,
    counts,
    pickupList,
  };
}

export function buildItemLogisticsMap(requestState, parcels, items, itemReceipts = {}) {
  const activeOrderPhase = ['ordered', 'received', 'stocked'].includes(requestState);
  const out = {};
  for (const item of items) {
    const receipt = itemReceipts[item.id];
    const applicable = parcels.filter(p => p.itemIds.length === 0 || p.itemIds.includes(item.id));
    if (!activeOrderPhase && !applicable.length) {
      out[item.id] = null;
      continue;
    }
    const pickups = receipt?.receiptId || requestState === 'stocked'
      ? []
      : applicable
          .filter(p => p.stage === 'arrived' && (p.pickupCode || p.pickupStation))
          .map(p => ({
            parcelId: p.id,
            pickupCode: p.pickupCode,
            pickupStation: p.pickupStation,
            carrier: p.carrier,
            trackingNumber: p.trackingNumber,
          }));
    let stage = 'unplaced';
    let partial = false;
    let unassigned = false;
    if (receipt?.receiptId || requestState === 'stocked') {
      stage = 'arrived';
    } else if (!applicable.length) {
      if (requestState === 'received' && parcels.length === 0) {
        stage = 'arrived';
      } else {
        stage = 'unplaced';
        unassigned = parcels.length > 0;
      }
    } else {
      const ranks = applicable.map(p => stageRank[p.stage] ?? 0);
      const maxRank = Math.max(...ranks);
      const minRank = Math.min(...ranks);
      stage = logisticsStages[maxRank] || 'ordered';
      partial = minRank !== maxRank;
    }
    const latest = applicable.at(-1) || null;
    out[item.id] = {
      stage,
      stageLabel: logisticsStageLabels[stage] || stage,
      stageIndex: stageRank[stage] ?? -1,
      partial,
      unassigned,
      parcelCount: applicable.length,
      arrivedCount: applicable.filter(p => p.stage === 'arrived').length,
      carrier: latest?.carrier || '',
      trackingNumber: latest?.trackingNumber || '',
      orderReference: latest?.orderReference || '',
      lastEvent: latest?.lastEvent || '',
      pickups,
    };
  }
  return out;
}

export function attachLogisticsToRequests(rows, canViewFn = null) {
  if (!rows.length) return rows;
  const reqIds = rows.filter(r => r.requestKind !== 'cnc').map(r => r.id);
  const byReq = loadParcelsForRequests(reqIds);
  const { activeByReq, stockedByReq } = loadActiveAndStockedItemsForRequests(reqIds);
  for (const row of rows) {
    if (row.requestKind === 'cnc') {
      row.logistics = buildRequestLogistics('approved', [], [], new Set());
      continue;
    }
    const allowed = canViewFn ? canViewFn(row) : true;
    const parcels = allowed ? annotateParcelsStockStatus(row.state, byReq.get(row.id) || [], activeByReq.get(row.id) || [], stockedByReq.get(row.id) || new Set()) : [];
    const activeIds = activeByReq.get(row.id) || [];
    const stockedIds = stockedByReq.get(row.id) || new Set();
    row.logistics = allowed
      ? buildRequestLogistics(row.state, parcels, activeIds, stockedIds)
      : buildRequestLogistics('approved', [], activeIds, stockedIds);
  }
  return rows;
}

export function attachLogisticsToDetail(request, allowed = true) {
  const activeItemIds = request.items.filter(it => it.quoteState !== 'returned' && !it.returnReason).map(it => it.id);
  const stockedIds = new Set(Object.keys(request.itemReceipts || {}));
  if (!allowed || request.requestKind === 'cnc') {
    request.parcels = [];
    request.logistics = buildRequestLogistics('approved', [], activeItemIds, stockedIds);
    request.itemLogistics = buildItemLogisticsMap('approved', [], request.items, {});
    return request;
  }
  const byReq = loadParcelsForRequests([request.id]);
  const parcels = annotateParcelsStockStatus(request.state, byReq.get(request.id) || [], activeItemIds, stockedIds);
  request.parcels = parcels;
  request.logistics = buildRequestLogistics(request.state, parcels, activeItemIds, stockedIds);
  request.itemLogistics = buildItemLogisticsMap(request.state, parcels, request.items, request.itemReceipts || {});
  return request;
}

export function attachLogisticsToWorkbenchItems(items, reqMap, canViewFn = null) {
  if (!items.length) return items;
  const reqIds = [...new Set(items.filter(it => it.requestKind !== 'cnc').map(it => it.requestId))];
  const byReq = loadParcelsForRequests(reqIds);
  for (const item of items) {
    const parent = reqMap.get(item.requestId);
    if (item.requestKind === 'cnc' || parent?.requestKind === 'cnc') {
      item.itemLogistics = null;
      item.requestLogistics = buildRequestLogistics('approved', []);
      continue;
    }
    const allowed = canViewFn ? canViewFn(parent || item) : true;
    if (!allowed) {
      item.itemLogistics = null;
      item.requestLogistics = buildRequestLogistics('approved', []);
      continue;
    }
    const parcels = byReq.get(item.requestId) || [];
    const map = buildItemLogisticsMap(item.state, parcels, [item], item.receiptId ? { [item.id]: { receiptId: item.receiptId } } : {});
    item.itemLogistics = map[item.id] || null;
    item.requestLogistics = parent?.logistics || buildRequestLogistics(item.state, parcels);
  }
  return items;
}

/**
 * 入库管理待入库列表物流脱敏：
 * 严格遵循“谁发起谁看、组长看本组、管理员与采购负责人看全部”，同组其他成员、外组人员及纯库管不可见他人快递信息。
 */
export function attachLogisticsToWarehousePending(pendingRows, user, { isChiefUser = false, isCainiaoUser = false, leadTeamIds = new Set() } = {}) {
  if (!pendingRows.length) return pendingRows;
  const reqIds = [...new Set(pendingRows.filter(r => r.requestKind !== 'cnc').map(r => r.requestId))];
  const byReq = loadParcelsForRequests(reqIds);
  const reqOwners = reqIds.length ? new Map(
    db.prepare(`SELECT id, applicant_id AS applicantId, team_id AS teamId, state FROM pc_requests WHERE id IN (${reqIds.map(() => '?').join(',')})`)
      .all(...reqIds)
      .map(r => [r.id, r])
  ) : new Map();
  const fullViewer = Boolean(isAdminUser(user) || isChiefUser || isCainiaoUser);

  for (const row of pendingRows) {
    if (row.requestKind === 'cnc') {
      row.logistics = null;
      continue;
    }
    const reqMeta = reqOwners.get(row.requestId);
    const canSeeExpress = Boolean(
      fullViewer ||
      (reqMeta && (Number(reqMeta.applicantId) === Number(user.id) || leadTeamIds.has(reqMeta.teamId)))
    );
    if (!canSeeExpress) {
      row.logistics = null;
      continue;
    }
    const parcels = byReq.get(row.requestId) || [];
    const map = buildItemLogisticsMap(reqMeta?.state || 'ordered', parcels, [row], {});
    const info = map[row.id];
    if (!info) {
      row.logistics = null;
      continue;
    }
    row.logistics = {
      stage: info.stage,
      stageLabel: info.stageLabel,
      stageIndex: info.stageIndex,
      partial: info.partial,
      carrier: info.carrier,
      trackingNumber: info.trackingNumber,
      lastEvent: info.lastEvent,
      pickups: info.pickups,
    };
  }
  return pendingRows;
}
