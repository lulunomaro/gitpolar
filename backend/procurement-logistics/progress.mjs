import { itemCategory } from '../procurement-categories.mjs';
import { itemReturnFields, itemReturnJoin, quoteFields, quoteJoin } from '../procurement-quotes.mjs';
import { fail } from '../auth.mjs';
import { db } from '../store.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { logisticsStages, SQL_IN_CHUNK } from './schema.mjs';
import {
  annotateParcelsStockStatus,
  buildItemLogisticsMap,
  isAdminUser,
  loadParcelsForRequests,
} from './queries.mjs';

const VALID_FLOW_STAGES = new Set([
  'draft', 'submitted', 'approved', 'machining', 'pending_stock',
  'unplaced', 'ordered', 'pending_shipment', 'shipped', 'in_transit',
  'arrived', 'stocked', 'rejected',
]);

function classifyRequestFlowStage(row) {
  if (['draft', 'rejected', 'submitted', 'approved', 'stocked'].includes(row.state)) {
    return row.state;
  }
  if (row.requestKind === 'cnc') {
    return row.state === 'ordered' ? 'machining' : 'pending_stock';
  }
  return row.logistics?.stage || 'unplaced';
}

function loadOverviewItemsAndReceipts(reqIds, loadItemImagesMap) {
  const itemsByReq = new Map(reqIds.map(id => [id, []]));
  const receiptsByReq = new Map(reqIds.map(id => [id, {}]));
  if (!reqIds.length) return { itemsByReq, receiptsByReq };

  const rawItems = [];
  for (let start = 0; start < reqIds.length; start += SQL_IN_CHUNK) {
    const chunk = reqIds.slice(start, start + SQL_IN_CHUNK);
    const holders = chunk.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT i.id, i.request_id AS requestId, i.ordinal, i.kind, i.discipline,
      i.vendor, i.name, i.spec, i.note, i.quantity, i.unit, i.unit_price_cents AS unitPriceCents, i.url,
      i.material, i.process, i.category, i.meta, i.file_id AS fileId, i.drawing_file_id AS drawingFileId,
      i.archive_file_id AS archiveFileId, mf.dimensions AS fileDimensions, COALESCE(mf.has_thumb,0) AS hasThumb,
      sr.id AS receiptId, sr.created_at AS receivedAt, sr.actor_name AS receivedBy, sr.location AS stockLocation,
      (EXISTS(SELECT 1 FROM warehouse_photo_files wpf WHERE wpf.receipt_id=sr.id) OR EXISTS(SELECT 1 FROM warehouse_photos wp WHERE wp.receipt_id=sr.id)) AS hasReceiptPhoto,
      ${quoteFields}, ${itemReturnFields}
      FROM pc_items i
      ${quoteJoin}
      ${itemReturnJoin}
      LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id
      LEFT JOIN pc_files mf ON mf.id=i.file_id
      WHERE i.request_id IN (${holders})
      ORDER BY i.ordinal`).all(...chunk)) {
      rawItems.push(r);
    }
  }

  const itemImagesMap = loadItemImagesMap(rawItems.map(r => r.id));
  for (const raw of rawItems) {
    const imgs = itemImagesMap.get(raw.id) || [];
    const parsedRawMeta = safeJsonParse(raw.meta, {}, 'pc_items.meta');
    const item = {
      ...raw,
      category: itemCategory(raw),
      meta: parsedRawMeta && typeof parsedRawMeta === 'object' && !Array.isArray(parsedRawMeta) ? parsedRawMeta : {},
      images: imgs,
      imageFileIds: imgs.map(img => img.id),
      hasThumb: Boolean(raw.hasThumb),
      hasReceiptPhoto: Boolean(raw.hasReceiptPhoto),
    };
    itemsByReq.get(raw.requestId)?.push(item);
    if (raw.receiptId) {
      const map = receiptsByReq.get(raw.requestId);
      if (map) {
        map[raw.id] = {
          receiptId: raw.receiptId,
          receivedAt: raw.receivedAt,
          receivedBy: raw.receivedBy,
          stockLocation: raw.stockLocation,
          location: raw.stockLocation,
          hasPhoto: Boolean(raw.hasReceiptPhoto),
        };
      }
    }
  }

  return { itemsByReq, receiptsByReq };
}

function createInitialStageCounts(total) {
  return {
    total,
    activeTotal: 0,
    cncTotal: 0,
    procurementTotal: 0,
    agencyTotal: 0,
    publicAccountTotal: 0,
    invoicePendingCount: 0,
    draft: 0,
    submitted: 0,
    approved: 0,
    machining: 0,
    pending_stock: 0,
    unplaced: 0,
    ordered: 0,
    pending_shipment: 0,
    shipped: 0,
    in_transit: 0,
    arrived: 0,
    stocked: 0,
    rejected: 0,
    arrivedPickupCount: 0,
  };
}

function enrichRequestsAndSummarizeOverview(baseRequests, parcelsByReq, itemsByReq, receiptsByReq) {
  const stageCounts = createInitialStageCounts(baseRequests.length);
  const arrivedPickups = [];

  for (const row of baseRequests) {
    const isCnc = row.requestKind === 'cnc';
    if (isCnc) stageCounts.cncTotal++;
    else {
      stageCounts.procurementTotal++;
      if (row.procurementChannel === 'agency') stageCounts.agencyTotal++;
      else if (row.procurementChannel === 'public_account') {
        stageCounts.publicAccountTotal++;
        if (['approved', 'ordered', 'received', 'stocked'].includes(row.state) && Number(row.invoiceCount || 0) === 0) {
          stageCounts.invoicePendingCount++;
        }
      }
    }
    const items = itemsByReq.get(row.id) || [];
    const itemReceipts = receiptsByReq.get(row.id) || {};
    const activeIds = items.filter(it => it.quoteState !== 'returned' && !it.returnReason).map(it => it.id);
    const stockedIds = new Set(Object.keys(itemReceipts));
    const parcels = isCnc ? [] : annotateParcelsStockStatus(row.state, parcelsByReq.get(row.id) || [], activeIds, stockedIds);
    row.parcels = parcels;
    row.items = items;
    row.itemReceipts = itemReceipts;
    row.itemLogistics = isCnc ? buildItemLogisticsMap('approved', [], items, {}) : buildItemLogisticsMap(row.state, parcels, items, itemReceipts);
    row.flowStage = classifyRequestFlowStage(row);

    if (!isCnc && ['ordered', 'received'].includes(row.state) && parcels.length > 0) {
      const matchedStages = new Set([row.flowStage, ...parcels.map(p => p.stage)]);
      for (const st of matchedStages) {
        if (Object.hasOwn(stageCounts, st)) stageCounts[st]++;
      }
    } else if (Object.hasOwn(stageCounts, row.flowStage)) {
      stageCounts[row.flowStage]++;
    }

    if (row.state !== 'stocked') {
      stageCounts.activeTotal++;
    }

    if (!isCnc && ['ordered', 'received'].includes(row.state) && row.logistics?.pickupList?.length) {
      const itemNameById = new Map(items.map(it => [it.id, it.name]));
      for (const p of row.logistics.pickupList) {
        stageCounts.arrivedPickupCount++;
        const coveredNames = (p.itemIds?.length
          ? p.itemIds.map(id => itemNameById.get(id)).filter(Boolean)
          : items.filter(it => it.quoteState !== 'returned' && !it.returnReason).map(it => it.name)
        ).slice(0, 4);
        arrivedPickups.push({
          ...p,
          requestId: row.id,
          requestTitle: row.title,
          teamName: row.teamName,
          applicantName: row.applicantName,
          coveredItems: coveredNames,
        });
      }
    }
  }

  return { stageCounts, arrivedPickups };
}

export function createProgressService({
  isChief,
  isCainiaoManager,
  canViewRequestLogistics,
  listRequests,
  loadItemImagesMap,
  mcpStatus,
}) {
  function arrivedPickupRequests(user) {
    const allVisible = listRequests(user, new URLSearchParams());
    return allVisible.filter(r =>
      r.requestKind !== 'cnc' &&
      canViewRequestLogistics(user, r) &&
      ['ordered', 'received'].includes(r.state) &&
      r.logistics?.pickupList?.length > 0
    );
  }

  function progressOverview(user, params) {
    const stageFilter = params.get('stage') || '';
    if (stageFilter && !VALID_FLOW_STAGES.has(stageFilter)) fail(400, '未知的流程进度阶段。');
    const hideStocked = params.get('hideStocked') === '1';

    const baseParams = new URLSearchParams();
    for (const k of ['teamId', 'mine', 'q', 'requestKind', 'procurementChannel']) {
      if (params.get(k)) baseParams.set(k, params.get(k));
    }

    // 严格按“发起人看本人、组长看本组、管理员与采购负责人看全部、CNC负责人看全部CNC”过滤流程进度
    const baseRequests = listRequests(user, baseParams).filter(r => canViewRequestLogistics(user, r));
    const reqIds = baseRequests.map(r => r.id);
    const nonCncReqIds = baseRequests.filter(r => r.requestKind !== 'cnc').map(r => r.id);
    const parcelsByReq = loadParcelsForRequests(nonCncReqIds);
    const { itemsByReq, receiptsByReq } = loadOverviewItemsAndReceipts(reqIds, loadItemImagesMap);
    const { stageCounts, arrivedPickups } = enrichRequestsAndSummarizeOverview(
      baseRequests,
      parcelsByReq,
      itemsByReq,
      receiptsByReq
    );

    const filtered = baseRequests.filter(row => {
      if (hideStocked && row.state === 'stocked' && stageFilter !== 'stocked') return false;
      if (!stageFilter) return true;
      if (row.flowStage === stageFilter) return true;
      if (row.requestKind !== 'cnc' && ['ordered', 'received'].includes(row.state) && logisticsStages.includes(stageFilter)) {
        return row.parcels.some(p => p.stage === stageFilter);
      }
      return false;
    });

    return {
      stageCounts,
      arrivedPickups,
      requests: filtered,
      mcpStatus: (isCainiaoManager(user) || isChief(user) || isAdminUser(user)) ? mcpStatus(user) : null,
    };
  }

  return {
    arrivedPickupRequests,
    progressOverview,
  };
}
