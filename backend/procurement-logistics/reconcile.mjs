import { randomUUID } from 'node:crypto';
import { activeLine } from '../procurement-quotes.mjs';
import { db, now } from '../store.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { createNotification } from '../notifications.mjs';
import { logisticsStageLabels, stageRank } from './schema.mjs';
import {
  extractPlatformItemIdsFromText,
  isGenericPackageTitle,
  isMeaningfulItemName,
  normalizeMatchKey,
  splitReferenceTokens,
} from './parser.mjs';

function buildCandidateRequestContext(candidateReqs) {
  const reqIds = candidateReqs.map(r => r.id);
  const reqPlaceholders = reqIds.map(() => '?').join(',');
  const reqById = new Map(candidateReqs.map(r => [r.id, r]));

  // 预索引候选采购单的有效物料（购买链接平台 ID + 规范化物料名）
  const activeItems = db.prepare(`
    SELECT i.id, i.request_id AS requestId, i.name, i.spec, i.vendor, i.url, i.meta,
      EXISTS(SELECT 1 FROM pc_stock_receipts s WHERE s.item_id = i.id) AS isStocked
    FROM pc_items i
    WHERE i.request_id IN (${reqPlaceholders}) AND ${activeLine}
    ORDER BY i.ordinal
  `).all(...reqIds);

  const itemsByReq = new Map(reqIds.map(id => [id, []]));
  const platformIdToEntries = new Map();
  for (const it of activeItems) {
    const parsedMeta = safeJsonParse(it.meta, {}, 'pc_items.meta');
    const metaObj = parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta) ? parsedMeta : {};
    const pids = new Set([
      ...extractPlatformItemIdsFromText(it.url),
      ...extractPlatformItemIdsFromText(metaObj.lcscCode || ''),
    ]);
    const enrichedItem = {
      ...it,
      isStocked: Boolean(it.isStocked),
      platformIds: [...pids],
      normName: isMeaningfulItemName(it.name) ? normalizeMatchKey(it.name) : '',
    };
    itemsByReq.get(it.requestId)?.push(enrichedItem);
    for (const pid of pids) {
      if (!platformIdToEntries.has(pid)) platformIdToEntries.set(pid, []);
      platformIdToEntries.get(pid).push(enrichedItem);
    }
  }

  const insertParcelStmt = db.prepare(`
    INSERT INTO pc_parcels(
      id, request_id, mcp_owner_id, mcp_package_id, order_reference, tracking_number,
      carrier, supplier, title, stage, pickup_code, pickup_station, last_event, events_json,
      trusted_match, created_by, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)
  `);
  const insertParcelItemStmt = db.prepare('INSERT OR IGNORE INTO pc_parcel_items(parcel_id, item_id) VALUES(?,?)');

  return {
    candidateReqs,
    reqIds,
    reqPlaceholders,
    reqById,
    itemsByReq,
    platformIdToEntries,
    insertParcelStmt,
    insertParcelItemStmt,
    at: now(),
  };
}

function notifyParcelProgress(ctx, requestId, parcelId, nextStage, pkgObj, {
  fallbackCarrier = '',
  fallbackTracking = '',
  gotNewPickup = false,
  stageAdvanced = false,
} = {}) {
  if (!stageAdvanced && !gotNewPickup) return;
  const parentReq = ctx.reqById.get(requestId);
  if (!parentReq?.applicant_id) return;
  const stageLabel = logisticsStageLabels[nextStage] || nextStage;
  const details = [
    pkgObj.carrier || fallbackCarrier,
    pkgObj.tracking_number || fallbackTracking,
    pkgObj.pickup_station ? `驿站：${pkgObj.pickup_station}` : '',
    pkgObj.pickup_code ? `取件码：${pkgObj.pickup_code}` : '',
    pkgObj.last_event || '',
  ].filter(Boolean).join(' · ');
  createNotification({
    recipients: [parentReq.applicant_id],
    category: 'procurement_progress',
    eventType: gotNewPickup ? 'procurement_parcel_pickup' : 'procurement_parcel_stage',
    title: gotNewPickup
      ? `你的采购件已到站出取件码 · ${parentReq.title}`
      : `你的采购件物流更新（${stageLabel}）· ${parentReq.title}`,
    body: details || `包裹状态已更新为「${stageLabel}」`,
    linkUrl: `/procurement/#request/${encodeURIComponent(parentReq.id)}`,
    actor: null,
    excludeActor: false,
    meta: { requestId: parentReq.id, parcelId, stage: nextStage },
    at: ctx.at,
  });
}

function matchPackageByTracking(pkg, ctx, currentParcels, trustedParcels) {
  const waybillLower = pkg.tracking_number.toLowerCase();
  const targets = trustedParcels.filter(p =>
    p.tracking_number && p.tracking_number.toLowerCase() === waybillLower
  );
  if (targets.length) {
    return { insertedCount: 0, targets };
  }
  const matchingReqs = ctx.candidateReqs.filter(r =>
    splitReferenceTokens(r.tracking_number).some(tok => tok.toLowerCase() === waybillLower) &&
    !currentParcels.some(p => p.request_id === r.id && p.tracking_number && p.tracking_number.toLowerCase() === waybillLower)
  );
  let insertedCount = 0;
  for (const r of matchingReqs) {
    const newId = randomUUID();
    const parcelTitle = isGenericPackageTitle(pkg.title) ? '' : pkg.title;
    ctx.insertParcelStmt.run(
      newId, r.id, pkg.owner_id, pkg.id,
      pkg.order_id || r.order_reference, pkg.tracking_number,
      pkg.carrier, pkg.seller || r.supplier, parcelTitle, pkg.stage,
      pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
      pkg.owner_id, ctx.at, ctx.at
    );
    notifyParcelProgress(ctx, r.id, newId, pkg.stage, pkg, {
      fallbackTracking: r.tracking_number,
      gotNewPickup: Boolean(pkg.pickup_code),
      stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
    });
    insertedCount++;
  }
  return { insertedCount, targets: [] };
}

function matchPackageByOrder(pkg, ctx, trustedParcels) {
  const sameOrderParcels = trustedParcels.filter(p =>
    splitReferenceTokens(p.order_reference).includes(pkg.order_id)
  );
  const placeholder = sameOrderParcels.find(p => !p.tracking_number && !p.pickup_code);
  if (placeholder) {
    return { insertedCount: 0, targets: [placeholder] };
  }
  if (sameOrderParcels.length > 0 && (pkg.tracking_number || pkg.pickup_code)) {
    const alreadyRepresented = pkg.tracking_number
      ? sameOrderParcels.some(p => p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
      : sameOrderParcels.some(p => p.pickup_code === pkg.pickup_code && (p.pickup_station || '') === (pkg.pickup_station || ''));
    if (!alreadyRepresented) {
      const targetReqId = sameOrderParcels[0].request_id;
      const newId = randomUUID();
      ctx.insertParcelStmt.run(
        newId, targetReqId, pkg.owner_id, pkg.id,
        pkg.order_id, pkg.tracking_number,
        pkg.carrier, pkg.seller || sameOrderParcels[0].supplier, pkg.title, pkg.stage,
        pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
        pkg.owner_id, ctx.at, ctx.at
      );
      notifyParcelProgress(ctx, targetReqId, newId, pkg.stage, pkg, {
        gotNewPickup: Boolean(pkg.pickup_code),
        stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
      });
      return { insertedCount: 1, targets: [] };
    }
    const targets = pkg.tracking_number
      ? sameOrderParcels.filter(p => p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
      : sameOrderParcels.filter(p => p.pickup_code === pkg.pickup_code && (p.pickup_station || '') === (pkg.pickup_station || ''));
    return { insertedCount: 0, targets };
  }
  if (sameOrderParcels.length === 0) {
    const orderReqs = ctx.candidateReqs.filter(r =>
      splitReferenceTokens(r.order_reference).includes(pkg.order_id) &&
      (!r.tracking_number || !pkg.tracking_number || splitReferenceTokens(r.tracking_number).some(t => t.toLowerCase() === pkg.tracking_number.toLowerCase()))
    );
    let insertedCount = 0;
    for (const r of orderReqs) {
      const newId = randomUUID();
      ctx.insertParcelStmt.run(
        newId, r.id, pkg.owner_id, pkg.id,
        pkg.order_id, pkg.tracking_number || r.tracking_number,
        pkg.carrier, pkg.seller || r.supplier, pkg.title, pkg.stage,
        pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
        pkg.owner_id, ctx.at, ctx.at
      );
      notifyParcelProgress(ctx, r.id, newId, pkg.stage, pkg, {
        fallbackTracking: r.tracking_number,
        gotNewPickup: Boolean(pkg.pickup_code),
        stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
      });
      insertedCount++;
    }
    return { insertedCount, targets: [] };
  }
  return { insertedCount: 0, targets: [] };
}

function matchPackageByPlatformItems(pkg, ctx, currentParcels) {
  const parsedPlatformIds = safeJsonParse(pkg.platform_item_ids_json, [], 'pc_mcp_packages.platform_item_ids_json');
  const pkgPlatformIds = Array.isArray(parsedPlatformIds) ? parsedPlatformIds : [];
  if (!pkgPlatformIds.length) {
    return { insertedCount: 0, targets: [] };
  }

  const matchedByReq = new Map();
  for (const pid of pkgPlatformIds) {
    for (const itemEntry of (ctx.platformIdToEntries.get(pid) || [])) {
      if (itemEntry.isStocked) continue;
      const parentReq = ctx.reqById.get(itemEntry.requestId);
      if (!parentReq || !['ordered', 'received'].includes(parentReq.state)) continue;
      // 若申请头或既有可信包裹已登记不同订单号，严禁跨订单挂靠
      if (parentReq.order_reference && (!pkg.order_id || !splitReferenceTokens(parentReq.order_reference).includes(pkg.order_id))) {
        continue;
      }
      const reqParcels = currentParcels.filter(p => p.request_id === parentReq.id && Number(p.trusted_match) === 1);
      const hasConflictingBoundOrder = reqParcels.some(p =>
        p.order_reference &&
        (!pkg.order_id || !splitReferenceTokens(p.order_reference).includes(pkg.order_id)) &&
        (p.item_ids_all || !db.prepare('SELECT 1 FROM pc_parcel_items WHERE parcel_id=? LIMIT 1').get(p.id) ||
          db.prepare('SELECT 1 FROM pc_parcel_items WHERE parcel_id=? AND item_id=? LIMIT 1').get(p.id, itemEntry.id))
      );
      if (hasConflictingBoundOrder) continue;
      if (!matchedByReq.has(parentReq.id)) matchedByReq.set(parentReq.id, new Set());
      matchedByReq.get(parentReq.id).add(itemEntry.id);
    }
  }

  const chosenReqIds = [...matchedByReq.keys()];
  if (chosenReqIds.length !== 1) {
    return { insertedCount: 0, targets: [] };
  }

  const targetReq = ctx.reqById.get(chosenReqIds[0]);
  const matchedItemSet = matchedByReq.get(targetReq.id);
  const allReqItems = ctx.itemsByReq.get(targetReq.id) || [];
  const existingSameWaybill = pkg.tracking_number
    ? currentParcels.find(p => p.request_id === targetReq.id && p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
    : null;
  if (existingSameWaybill) {
    return { insertedCount: 0, targets: [existingSameWaybill] };
  }

  const newId = randomUUID();
  ctx.insertParcelStmt.run(
    newId, targetReq.id, pkg.owner_id, pkg.id,
    pkg.order_id, pkg.tracking_number,
    pkg.carrier, pkg.seller || targetReq.supplier, pkg.title, pkg.stage,
    pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
    pkg.owner_id, ctx.at, ctx.at
  );
  if (matchedItemSet.size > 0 && matchedItemSet.size < allReqItems.length) {
    for (const itemId of matchedItemSet) ctx.insertParcelItemStmt.run(newId, itemId);
  }
  notifyParcelProgress(ctx, targetReq.id, newId, pkg.stage, pkg, {
    gotNewPickup: Boolean(pkg.pickup_code),
    stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
  });
  return { insertedCount: 1, targets: [] };
}

function updateMatchedParcel(p, pkg, ctx) {
  const nextStage = stageRank[pkg.stage] >= stageRank[p.stage] ? pkg.stage : p.stage;
  const adoptPkgId = !p.mcp_package_id || stageRank[pkg.stage] > stageRank[p.stage] || Boolean(pkg.pickup_code && !p.pickup_code) || Boolean(pkg.tracking_number && !p.tracking_number);
  const nextMcpOwnerId = adoptPkgId ? pkg.owner_id : (p.mcp_owner_id ?? pkg.owner_id);
  const nextMcpPkgId = adoptPkgId ? pkg.id : p.mcp_package_id;
  const nextEventsJson = pkg.events_json !== '[]' && (
    p.events_json === '[]' ||
    stageRank[pkg.stage] >= stageRank[p.stage] ||
    pkg.events_json.length > (p.events_json || '').length
  )
    ? pkg.events_json
    : p.events_json;
  const changed =
    nextMcpOwnerId !== p.mcp_owner_id ||
    nextMcpPkgId !== p.mcp_package_id ||
    nextStage !== p.stage ||
    (pkg.pickup_code && pkg.pickup_code !== p.pickup_code) ||
    (pkg.pickup_station && pkg.pickup_station !== p.pickup_station) ||
    (pkg.last_event && pkg.last_event !== p.last_event && stageRank[pkg.stage] >= stageRank[p.stage]) ||
    nextEventsJson !== p.events_json ||
    (pkg.tracking_number && !p.tracking_number) ||
    (pkg.order_id && !p.order_reference) ||
    (pkg.carrier && pkg.carrier !== p.carrier);
  if (!changed) return false;

  const cleanTitle = isGenericPackageTitle(pkg.title) ? p.title : (p.title || pkg.title);
  db.prepare(`UPDATE pc_parcels SET
    mcp_owner_id=?, mcp_package_id=?, trusted_match=1,
    tracking_number=CASE WHEN tracking_number='' THEN ? ELSE tracking_number END,
    order_reference=CASE WHEN order_reference='' THEN ? ELSE order_reference END,
    carrier=CASE WHEN ?<>'' THEN ? ELSE carrier END,
    supplier=CASE WHEN supplier='' AND ?<>'' THEN ? ELSE supplier END,
    title=?,
    stage=?,
    pickup_code=CASE WHEN ?<>'' THEN ? ELSE pickup_code END,
    pickup_station=CASE WHEN ?<>'' THEN ? ELSE pickup_station END,
    last_event=CASE WHEN ?<>'' AND ? >= ? THEN ? ELSE last_event END,
    events_json=?,
    updated_at=?
    WHERE id=?`).run(
    nextMcpOwnerId, nextMcpPkgId,
    pkg.tracking_number, pkg.order_id,
    pkg.carrier, pkg.carrier,
    pkg.seller, pkg.seller,
    cleanTitle,
    nextStage,
    pkg.pickup_code, pkg.pickup_code,
    pkg.pickup_station, pkg.pickup_station,
    pkg.last_event, stageRank[pkg.stage] ?? 0, stageRank[p.stage] ?? 0, pkg.last_event,
    nextEventsJson,
    ctx.at, p.id
  );
  const stageAdvanced = nextStage !== p.stage && ['shipped', 'in_transit', 'arrived'].includes(nextStage);
  const gotNewPickup = Boolean(pkg.pickup_code && pkg.pickup_code !== p.pickup_code);
  notifyParcelProgress(ctx, p.request_id, p.id, nextStage, pkg, {
    fallbackCarrier: p.carrier,
    fallbackTracking: p.tracking_number,
    gotNewPickup,
    stageAdvanced,
  });
  return true;
}

function refreshMcpPackagesHiddenFlag() {
  // 核心隐藏不变量：菜鸟中有但网站上没有对应已发起采购单的包裹，一律标记 hidden = 1 隐藏
  db.prepare(`
    UPDATE pc_mcp_packages SET hidden = CASE
      WHEN closed = 0 AND EXISTS (
        SELECT 1 FROM pc_parcels p
        JOIN pc_requests r ON r.id = p.request_id
        WHERE p.mcp_owner_id = pc_mcp_packages.owner_id
          AND p.mcp_package_id = pc_mcp_packages.id
          AND r.trashed_at IS NULL
          AND r.state <> 'draft'
      ) THEN 0
      ELSE 1
    END
  `).run();
}

/**
 * 统一自动匹配与隐藏引擎：
 * 1. 将菜鸟/淘宝/京东同步包裹按运单号、订单号（支持拆包与占位升级）、购买链接商品 ID、唯一商品名自动关联到已发起采购单；
 * 2. 菜鸟中存在但网站上没有任何对应采购发起记录的包裹，保持落库并自动标记 hidden = 1（所有业务视图与列表全部隐藏）；
 * 3. 若后续网站补提或更新了对应采购单，无需重新扫码即可自动浮现关联。
 */
export function reconcileSyncedPackages() {
  const packages = db.prepare(`
    SELECT * FROM pc_mcp_packages
    WHERE closed = 0
      AND (
        owner_id IN (SELECT user_id FROM pc_cainiao_managers)
        OR EXISTS (SELECT 1 FROM pc_parcels p WHERE p.mcp_owner_id = pc_mcp_packages.owner_id AND p.mcp_package_id = pc_mcp_packages.id)
      )
    ORDER BY
      CASE stage WHEN 'arrived' THEN 4 WHEN 'in_transit' THEN 3 WHEN 'shipped' THEN 2 WHEN 'pending_shipment' THEN 1 ELSE 0 END DESC,
      (pickup_code <> '') DESC,
      updated_at DESC,
      rowid ASC
  `).all();

  let matchedParcels = 0;

  if (packages.length) {
    const candidateReqs = db.prepare(`
      SELECT id, title, state, order_reference, tracking_number, supplier, applicant_id, created_at
      FROM pc_requests
      WHERE trashed_at IS NULL AND request_kind <> 'cnc' AND state IN ('ordered', 'received', 'approved', 'submitted')
      ORDER BY
        CASE state WHEN 'ordered' THEN 0 WHEN 'received' THEN 1 WHEN 'approved' THEN 2 ELSE 3 END ASC,
        created_at DESC,
        rowid DESC
    `).all();

    if (candidateReqs.length) {
      const ctx = buildCandidateRequestContext(candidateReqs);

      for (const pkg of packages) {
        const currentParcels = db.prepare(`
          SELECT * FROM pc_parcels WHERE request_id IN (${ctx.reqPlaceholders}) ORDER BY created_at, rowid
        `).all(...ctx.reqIds);
        const trustedParcels = currentParcels.filter(p => Number(p.trusted_match) === 1 || p.mcp_package_id != null);

        // 1. 已明确绑定该 MCP 包裹 ID 的业务包裹
        let targets = currentParcels.filter(p => p.mcp_owner_id === pkg.owner_id && p.mcp_package_id === pkg.id);

        // 2. 可信运单号精确匹配（支持跨采购负责人同步，以及淘宝已发货 -> 菜鸟到站取件码自动升级）
        if (!targets.length && pkg.tracking_number) {
          const res = matchPackageByTracking(pkg, ctx, currentParcels, trustedParcels);
          if (res.insertedCount > 0) {
            matchedParcels += res.insertedCount;
            continue;
          }
          targets = res.targets;
        }

        // 3. 可信订单号匹配（支持纯订单占位原地升级为真实运单，以及同订单多运单/多取件码自动拆包）
        if (!targets.length && pkg.order_id) {
          const res = matchPackageByOrder(pkg, ctx, trustedParcels);
          if (res.insertedCount > 0) {
            matchedParcels += res.insertedCount;
            continue;
          }
          targets = res.targets;
        }

        // 4. 购买链接平台商品 ID（tb:/jd:/1688:/lcsc:）精确匹配（仅在无订单号冲突且唯一命中未入库采购单时自动归属）
        if (!targets.length) {
          const res = matchPackageByPlatformItems(pkg, ctx, currentParcels);
          if (res.insertedCount > 0) {
            matchedParcels += res.insertedCount;
            continue;
          }
          targets = res.targets;
        }

        // 更新命中的既有业务包裹（含轨迹事件增量刷新）
        for (const p of targets) {
          if (updateMatchedParcel(p, pkg, ctx)) {
            matchedParcels++;
          }
        }
      }
    }
  }

  refreshMcpPackagesHiddenFlag();
  return matchedParcels;
}

export function syncRequestOrderParcel(requestId, actorId, { orderReference = '', supplier = '', trackingNumber = '', markArrived = false, trusted = true }, at) {
  const existing = db.prepare('SELECT * FROM pc_parcels WHERE request_id=? ORDER BY created_at, rowid').all(requestId);
  if (markArrived) {
    if (existing.length) {
      db.prepare("UPDATE pc_parcels SET stage='arrived', updated_at=? WHERE request_id=? AND stage<>'arrived'").run(at, requestId);
    } else {
      const reqRow = db.prepare('SELECT order_reference, tracking_number, supplier, title FROM pc_requests WHERE id=?').get(requestId);
      if (reqRow && (reqRow.order_reference || reqRow.tracking_number)) {
        db.prepare(`INSERT INTO pc_parcels(id,request_id,order_reference,tracking_number,supplier,title,stage,trusted_match,created_by,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'arrived',1,?,?,?)`).run(
          randomUUID(), requestId, reqRow.order_reference || '', reqRow.tracking_number || '', reqRow.supplier || '', reqRow.title || '', actorId, at, at
        );
      }
    }
    reconcileSyncedPackages();
    return;
  }

  const orderTokens = splitReferenceTokens(orderReference);
  const trackingTokens = splitReferenceTokens(trackingNumber);
  const primaryOrder = orderTokens[0] || orderReference;
  const primaryTracking = trackingTokens[0] || trackingNumber;

  if (primaryOrder || primaryTracking) {
    const initialStage = primaryTracking ? 'shipped' : 'ordered';
    if (!existing.length) {
      const id = randomUUID();
      db.prepare(`INSERT INTO pc_parcels(id,request_id,order_reference,tracking_number,supplier,stage,trusted_match,created_by,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        id, requestId, primaryOrder, primaryTracking, supplier, initialStage, trusted ? 1 : 0, actorId, at, at
      );
    } else if (existing.length === 1 && !existing[0].mcp_package_id) {
      const nextStage = primaryTracking && existing[0].stage === 'ordered' ? 'shipped' : existing[0].stage;
      db.prepare(`UPDATE pc_parcels SET
        order_reference=CASE WHEN ?<>'' THEN ? ELSE order_reference END,
        tracking_number=CASE WHEN ?<>'' THEN ? ELSE tracking_number END,
        supplier=CASE WHEN ?<>'' THEN ? ELSE supplier END,
        trusted_match=CASE WHEN ?=1 THEN 1 ELSE trusted_match END,
        stage=?, updated_at=? WHERE id=?`)
        .run(primaryOrder, primaryOrder, primaryTracking, primaryTracking, supplier, supplier, trusted ? 1 : 0, nextStage, at, existing[0].id);
    }
  }
}
