/**
 * @file       queries.mjs
 * @brief      采购回收站元数据、退回意见提取、申请单富化、待办/报表/列表/工作台/详情/库存及库存配对查询。
 */

import { fail } from '../auth.mjs';
import { db } from '../store.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { isProjectManagerDuty } from '../org-duties.mjs';
import { categories, knownCategory } from '../procurement-categories.mjs';
import { makeProcurementReport, reportTypes } from '../procurement-reports.mjs';
import { matchInventoryBatch } from '../procurement-inventory-match.mjs';
import {
  activeLine,
  itemReturnFields,
  itemReturnJoin,
  quoteFields,
  quoteJoin,
  revisionSource,
} from '../procurement-quotes.mjs';
import {
  attachLogisticsToDetail,
  attachLogisticsToRequests,
  attachLogisticsToWorkbenchItems,
} from '../procurement-logistics.mjs';
import {
  SQL_IN_CHUNK,
  TRASH_RETENTION_DAYS,
  categorySql,
  cncChannels,
  states,
  trashRetentionMs,
} from './schema.mjs';
import {
  canDeleteInvoiceRow,
  canManageRequestInvoices,
  canViewRequestLogistics,
  chiefNamesText,
  cncManagerNamesText,
  integer,
  isChief,
  isCncManager,
  leadsTeam,
  myRoles,
  pendingBindings,
  pendingWhere,
  reviewLeads,
  scope,
  summaryFrom,
  text,
  visible,
  visibleScope,
  visibleTrashed,
} from './roles.mjs';
import { loadItemImagesMap, loadRequestImagesMap, loadRequestInvoicesMap } from './files.mjs';

const rejectActionSql =
  "('reject','chiefReject','orderReject','cncReject','cncProcessingReject','item_return')";
const rejectNoteActionSql =
  "('reject','chiefReject','orderReject','cncReject','cncProcessingReject','item_return','reject_note')";

const summaryFields = (lineFilter = '', catFilter = lineFilter) => `r.id,r.title,r.notes,r.request_kind AS requestKind,r.procurement_channel AS procurementChannel,r.cnc_channel AS cncChannel,r.team_id AS teamId,t.name AS teamName,r.state,
  r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
  r.created_at AS createdAt,r.updated_at AS updatedAt,
  r.trashed_at AS trashedAt,r.trashed_by AS trashedBy,r.trashed_by_name AS trashedByName,
  r.trash_type AS trashType,r.trash_reason AS trashReason,r.superseded_by_id AS supersededById,
  (SELECT COALESCE(SUM(i.quantity*i.unit_price_cents),0) FROM pc_items i WHERE i.request_id=r.id${catFilter} AND ${activeLine}) AS totalCents,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${catFilter} AND ${activeLine}) AS activeItemCount,
  (SELECT COUNT(*) FROM pc_items i JOIN pc_stock_receipts s ON s.item_id=i.id WHERE i.request_id=r.id${catFilter} AND ${activeLine}) AS stockedItemCount,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${catFilter} AND (EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') OR EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id))) AS returnedItemCount,
  (SELECT COUNT(*) FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id AND q.state IN ('pending','issue') WHERE i.request_id=r.id${catFilter}) AS quotePendingCount,
  (SELECT COUNT(*) FROM pc_request_invoices inv WHERE inv.request_id=r.id) AS invoiceCount,
  (SELECT COALESCE(SUM(inv.amount_cents),0) FROM pc_request_invoices inv WHERE inv.request_id=r.id) AS invoiceTotalCents,
  (SELECT e.action FROM pc_events e WHERE e.request_id=r.id AND e.action IN ${rejectActionSql} ORDER BY e.id DESC LIMIT 1) AS lastEventAction,
  (SELECT e.actor_name FROM pc_events e WHERE e.request_id=r.id AND e.action IN ${rejectNoteActionSql} ORDER BY e.id DESC LIMIT 1) AS lastEventActor,
  (SELECT e.note FROM pc_events e WHERE e.request_id=r.id AND e.action IN ${rejectNoteActionSql} ORDER BY e.id DESC LIMIT 1) AS lastEventNote,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${lineFilter}) AS itemCount`;

const itemSummaryFields = (bindings) => {
  const cat = bindings.$category ? ' AND ' + categorySql('i') + '=$category' : '';
  return summaryFields(' AND ' + activeLine + cat, cat);
};

export function attachTrashMetadata(row, user = null, nowMs = Date.now()) {
  if (row.trashedAt) {
    const trashedMs = Date.parse(row.trashedAt);
    const expiresMs = Number.isFinite(trashedMs) ? trashedMs + trashRetentionMs : nowMs + trashRetentionMs;
    row.expiresAt = new Date(expiresMs).toISOString();
    row.remainingDays = Math.max(0, Math.ceil((expiresMs - nowMs) / (24 * 60 * 60 * 1000)));
    if (row.supersededById && user) {
      const replacement = db
        .prepare(`SELECT r.id, r.title FROM pc_requests r WHERE r.id=$id AND ${visibleScope}`)
        .get({ ...scope(user), $id: row.supersededById });
      if (replacement) {
        row.supersededById = replacement.id;
        row.supersededByTitle = replacement.title;
      } else {
        row.supersededById = null;
        row.supersededByTitle = null;
      }
    } else if (!row.supersededById) {
      row.supersededById = null;
      row.supersededByTitle = null;
    }
  } else {
    row.trashedAt = null;
    row.trashedBy = null;
    row.trashedByName = '';
    row.trashType = '';
    row.trashReason = '';
    row.supersededById = null;
    row.supersededByTitle = null;
    row.expiresAt = null;
    row.remainingDays = null;
  }
  return row;
}

export function canManageTrashedRequest(user, request) {
  if (!user || !request) return false;
  const isCnc = request.requestKind === 'cnc';
  return (
    request.applicantId === user.id ||
    leadsTeam(user.id, request.teamId) ||
    (isCnc ? isCncManager(user) : isChief(user)) ||
    isFullSiteAdmin(user)
  );
}

export function checkTrashable(user, request) {
  if (!user || !request) return { ok: false, status: 404, message: '找不到采购申请。' };
  if (request.trashedAt) return { ok: false, status: 409, message: '该采购单已在回收站中。' };
  if (
    request.state === 'stocked' ||
    db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(request.id)
  ) {
    return { ok: false, status: 409, message: '该采购单已有物料拍照入库，无法移入回收站。' };
  }
  const isCnc = request.requestKind === 'cnc';
  if (request.state === 'received') {
    return {
      ok: false,
      status: 409,
      message: isCnc ? '该 CNC 加工单已加工完成待入库，无法移入回收站。' : '该采购单已确认到货，无法移入回收站。',
    };
  }
  const isOwner = request.applicantId === user.id;
  const isLead = leadsTeam(user.id, request.teamId);
  const isChiefUser = isChief(user);
  const isCncUser = isCncManager(user);
  const isHandler = isCnc ? isCncUser : isChiefUser;
  const isAdmin = isFullSiteAdmin(user);
  if (request.state === 'ordered') {
    if (!isHandler && !isLead && !isAdmin) {
      return {
        ok: false,
        status: 403,
        message: isCnc
          ? '仅车组组长、CNC 负责人或管理员可撤销加工中的 CNC 单。'
          : '仅车组组长、采购负责人或管理员可撤销已审批放行的采购单。',
      };
    }
    if (!isCnc) {
      const orderRef =
        request.orderReference ??
        db.prepare('SELECT order_reference FROM pc_requests WHERE id=?').get(request.id)?.order_reference ??
        '';
      const tracking =
        request.trackingNumber ??
        db.prepare('SELECT tracking_number FROM pc_requests WHERE id=?').get(request.id)?.tracking_number ??
        '';
      if (
        db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(request.id) ||
        orderRef ||
        tracking
      ) {
        return {
          ok: false,
          status: 409,
          message: '该采购单已关联订单或快递包裹，请先移除关联包裹后再撤销。',
        };
      }
    }
    return { ok: true };
  }
  if (request.state === 'approved') {
    if (!isOwner && !isLead && !isHandler && !isAdmin) {
      return { ok: false, status: 403, message: '当前账号无权撤销该申请单。' };
    }
    if (
      !isCnc &&
      db
        .prepare(
          "SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? AND q.state IN ('pending','issue') LIMIT 1",
        )
        .get(request.id)
    ) {
      return {
        ok: false,
        status: 409,
        message: '该采购单存在进行中的铨洲报价，请先撤销报价后再移入回收站。',
      };
    }
    return { ok: true };
  }
  if (request.state === 'draft') {
    if (!isOwner && !isLead && !isAdmin) {
      return { ok: false, status: 403, message: '只有申请人、本组组长和管理员可以撤销草稿。' };
    }
    return { ok: true };
  }
  if (!isOwner && !isLead && !isHandler && !isAdmin) {
    return { ok: false, status: 403, message: '当前账号无权撤销该申请单。' };
  }
  return { ok: true };
}

export function listRevocableRequests(user) {
  const rows = db
    .prepare(`SELECT r.id,r.title,r.state,r.request_kind AS requestKind,r.procurement_channel AS procurementChannel,r.cnc_channel AS cncChannel,r.team_id AS teamId,t.name AS teamName,
      r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
      r.order_reference AS orderReference,r.tracking_number AS trackingNumber,r.created_at AS createdAt,r.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id) AS itemCount
      ${summaryFrom}
      WHERE r.trashed_at IS NULL AND r.applicant_id=$uid AND r.state IN ('draft','rejected','submitted','approved')
      ORDER BY r.updated_at DESC,r.rowid DESC LIMIT 30`)
    .all({ $uid: user.id });
  return rows
    .filter((row) => checkTrashable(user, row).ok)
    .map(
      ({
        id,
        title,
        state,
        requestKind,
        procurementChannel,
        cncChannel,
        teamId,
        teamName,
        itemCount,
        createdAt,
        updatedAt,
      }) => ({
        id,
        title,
        state,
        requestKind: requestKind || 'procurement',
        procurementChannel: (requestKind || 'procurement') === 'cnc' ? '' : procurementChannel || '',
        cncChannel: (requestKind || 'procurement') === 'cnc' ? cncChannel || '' : '',
        teamId,
        teamName,
        itemCount,
        createdAt,
        updatedAt,
      }),
    );
}

function queryStockSummary(stmt, ...args) {
  const entries = stmt.all(...args);
  return {
    stockActors: entries.map((e) => e.name).filter(Boolean),
    lastStockedAt: entries.reduce(
      (latest, e) => (!latest || (e.lastAt && e.lastAt > latest) ? e.lastAt : latest),
      null,
    ),
  };
}

export function canAddRejectNote(user, request) {
  if (!user || !request || request.trashedAt || request.state !== 'rejected') return false;
  if (isFullSiteAdmin(user) || isProjectManagerDuty(user)) return true;
  if (leadsTeam(user.id, request.teamId)) return true;
  if (request.requestKind === 'cnc') return isCncManager(user);
  return isChief(user);
}

const rejectionTriggerActions = new Set([
  'reject',
  'chiefReject',
  'orderReject',
  'cncReject',
  'cncProcessingReject',
  'item_return',
  'quote_return',
]);

export function extractRejectionNotes(events = [], state = '') {
  if (state !== 'rejected' || !Array.isArray(events) || !events.length) return [];
  let startIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (rejectionTriggerActions.has(events[i].action)) {
      startIdx = i;
      break;
    }
  }
  const slice = startIdx >= 0 ? events.slice(startIdx) : events;
  return slice
    .filter(
      (ev) =>
        (rejectionTriggerActions.has(ev.action) || ev.action === 'reject_note') &&
        String(ev.note || '').trim(),
    )
    .map((ev) => ({
      id: ev.id,
      action: ev.action,
      actorName: ev.actorName,
      note: ev.note,
      createdAt: ev.createdAt,
      isSupplement: ev.action === 'reject_note',
    }));
}

export function enrichRequests(rows, withPreview = false, category = '', user = null) {
  if (!rows.length) return rows;
  const leadsByTeam = new Map();
  const chiefName = chiefNamesText();
  const cncManagerName = cncManagerNamesText();
  const catClause = category ? ` AND ${categorySql('i')}=?` : '';
  const catArgs = category ? [category] : [];
  const stockActorsStmt = db.prepare(`SELECT s.actor_name AS name, MAX(s.created_at) AS lastAt
    FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
    WHERE s.request_id=? AND ${activeLine}${catClause} GROUP BY s.actor_name ORDER BY MIN(s.created_at), MIN(s.rowid)`);
  const previewActiveStmt = withPreview
    ? db.prepare(`SELECT i.id,i.name,i.kind,i.quantity,i.unit,i.note,i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,${categorySql('i')} AS category,
        (SELECT im.file_id FROM pc_item_images im WHERE im.item_id=i.id ORDER BY im.ordinal LIMIT 1) AS coverImageId
        FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=? AND ${activeLine}${catClause} ORDER BY i.ordinal LIMIT 4`)
    : null;
  const previewAllStmt = withPreview
    ? db.prepare(`SELECT i.id,i.name,i.kind,i.quantity,i.unit,i.note,i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,${categorySql('i')} AS category,
        (SELECT im.file_id FROM pc_item_images im WHERE im.item_id=i.id ORDER BY im.ordinal LIMIT 1) AS coverImageId
        FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=?${catClause} ORDER BY i.ordinal LIMIT 4`)
    : null;
  const firstStepActiveStmt = withPreview
    ? db.prepare(`SELECT i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,i.name FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=? AND i.file_id IS NOT NULL AND ${activeLine}${catClause} ORDER BY i.ordinal LIMIT 1`)
    : null;
  const firstStepAllStmt = withPreview
    ? db.prepare(`SELECT i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,i.name FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=? AND i.file_id IS NOT NULL${catClause} ORDER BY i.ordinal LIMIT 1`)
    : null;
  const firstItemImageActiveStmt = withPreview
    ? db.prepare(`SELECT im.file_id AS id,f.name,i.name AS itemName FROM pc_items i JOIN pc_item_images im ON im.item_id=i.id JOIN pc_files f ON f.id=im.file_id
        WHERE i.request_id=? AND ${activeLine}${catClause} ORDER BY i.ordinal, im.ordinal LIMIT 1`)
    : null;
  const firstItemImageAllStmt = withPreview
    ? db.prepare(`SELECT im.file_id AS id,f.name,i.name AS itemName FROM pc_items i JOIN pc_item_images im ON im.item_id=i.id JOIN pc_files f ON f.id=im.file_id
        WHERE i.request_id=?${catClause} ORDER BY i.ordinal, im.ordinal LIMIT 1`)
    : null;
  const reqImagesMap = loadRequestImagesMap(rows.map((r) => r.id));
  const returnedFromMap = new Map();
  const itemNotesMap = new Map();
  if (rows.length) {
    const reqIds = rows.map((r) => r.id);
    for (let start = 0; start < reqIds.length; start += SQL_IN_CHUNK) {
      const chunk = reqIds.slice(start, start + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      for (const rf of db
        .prepare(`SELECT ir.revision_id AS revisionId,ir.item_id AS itemId,ir.reason,ir.source_state AS sourceState,
          ir.actor_name AS actorName,ir.created_at AS createdAt,ir.request_id AS requestId,p.title AS requestTitle
          FROM pc_item_returns ir JOIN pc_requests p ON p.id=ir.request_id WHERE ir.revision_id IN (${placeholders})`)
        .all(...chunk)) {
        returnedFromMap.set(rf.revisionId, rf);
      }
      for (const noteRow of db
        .prepare(`SELECT i.request_id AS requestId,i.id AS itemId,i.name,i.note,(${activeLine}) AS isActive
          FROM pc_items i WHERE i.request_id IN (${placeholders}) AND i.note<>''${catClause} ORDER BY i.ordinal`)
        .all(...chunk, ...catArgs)) {
        let list = itemNotesMap.get(noteRow.requestId);
        if (!list) {
          list = [];
          itemNotesMap.set(noteRow.requestId, list);
        }
        list.push(noteRow);
      }
    }
  }
  const nowMs = Date.now();
  for (const row of rows) {
    if (!leadsByTeam.has(row.teamId)) leadsByTeam.set(row.teamId, reviewLeads(row.teamId));
    const teamLeads = leadsByTeam.get(row.teamId);
    row.reviewerIds = teamLeads.map((lead) => lead.id);
    row.leads = teamLeads.map((lead) => lead.name);
    row.chiefName = chiefName;
    row.cncManagerName = cncManagerName;
    row.requestKind = row.requestKind || 'procurement';
    row.procurementChannel = row.requestKind === 'cnc' ? '' : row.procurementChannel || '';
    row.cncChannel = row.requestKind === 'cnc' ? row.cncChannel || '' : '';
    row.invoiceCount = Number(row.invoiceCount || 0);
    row.invoiceTotalCents = Number(row.invoiceTotalCents || 0);
    row.invoiceRequired = row.requestKind !== 'cnc' && row.procurementChannel === 'public_account';
    row.returnedFrom = returnedFromMap.get(row.id) || null;
    const rawItemNotes = itemNotesMap.get(row.id) || [];
    const preferActiveNotes = !row.trashedAt && Number(row.activeItemCount) > 0;
    const activeNotes = preferActiveNotes ? rawItemNotes.filter((n) => n.isActive) : rawItemNotes;
    const activePreviews =
      previewActiveStmt && preferActiveNotes ? previewActiveStmt.all(row.id, ...catArgs) : null;
    const useActive = Boolean(preferActiveNotes && (!previewActiveStmt || activePreviews.length > 0));
    row.itemNotes = (useActive ? activeNotes : rawItemNotes).map(({ itemId, name, note }) => ({
      itemId,
      name,
      note,
    }));
    const reqImgs = reqImagesMap.get(row.id) || [];
    row.images = reqImgs;
    row.imageFileIds = reqImgs.map((img) => img.id);
    if (Number(row.stockedItemCount) > 0) {
      Object.assign(row, queryStockSummary(stockActorsStmt, row.id, ...catArgs));
    } else {
      row.stockActors = [];
      row.lastStockedAt = null;
    }
    if (previewActiveStmt) {
      const previewRows = useActive ? activePreviews : previewAllStmt.all(row.id, ...catArgs);
      const sStmt = useActive ? firstStepActiveStmt : firstStepAllStmt;
      const iStmt = useActive ? firstItemImageActiveStmt : firstItemImageAllStmt;
      row.previewItems = previewRows.map((p) => ({
        ...p,
        hasThumb: Boolean(p.hasThumb),
      }));
      const firstStep = sStmt.get(row.id, ...catArgs);
      row.coverStep = firstStep
        ? { fileId: firstStep.fileId, hasThumb: Boolean(firstStep.hasThumb), name: firstStep.name }
        : null;
      const firstItemImg = iStmt.get(row.id, ...catArgs);
      row.coverImage = firstItemImg
        ? { id: firstItemImg.id, name: firstItemImg.name, url: `/api/procurement/files/${firstItemImg.id}` }
        : reqImgs[0]
          ? { id: reqImgs[0].id, name: reqImgs[0].name, url: reqImgs[0].url }
          : null;
    }
    attachTrashMetadata(row, user, nowMs);
  }
  return attachLogisticsToRequests(
    rows,
    user ? (row) => canViewRequestLogistics(user, row) : null,
  );
}

export function pendingRequests(user) {
  return enrichRequests(
    db
      .prepare('SELECT ' + summaryFields() + ' ' + summaryFrom + pendingWhere + ' ORDER BY r.updated_at,r.id')
      .all(...pendingBindings(user, isChief(user), isCncManager(user))),
    true,
    '',
    user,
  );
}

export function reportFilter(user, params) {
  const { where, bindings } = requestFilter(user, params);
  let reportWhere =
    where +
    ` AND r.state<>'draft' AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine}${bindings.$category ? ' AND ' + categorySql('i') + '=$category' : ''})`;
  if (!isChief(user) && !isProjectManagerDuty(user)) {
    const isLead = myRoles(user).some((r) => r.role === 'lead');
    const isCnc = isCncManager(user);
    if (!isLead && !isCnc) {
      fail(403, '采购汇总仅向车组组长、采购总负责人、CNC 负责人和网站管理员开放。');
    }
    if (isLead && isCnc) {
      reportWhere +=
        " AND (r.request_kind='cnc' OR EXISTS (SELECT 1 FROM pc_effective_team_leads l WHERE l.user_id=$uid AND l.team_id=r.team_id))";
    } else if (isLead) {
      reportWhere +=
        ' AND EXISTS (SELECT 1 FROM pc_effective_team_leads l WHERE l.user_id=$uid AND l.team_id=r.team_id)';
    } else {
      reportWhere += " AND r.request_kind='cnc'";
    }
  }
  return { where: reportWhere, bindings };
}

export function reportRequests(user, params) {
  const { where, bindings } = reportFilter(user, params);
  return enrichRequests(
    db
      .prepare(
        'SELECT ' +
          itemSummaryFields(bindings) +
          ' ' +
          summaryFrom +
          ' WHERE ' +
          where +
          ' ORDER BY t.name,r.created_at DESC,r.id',
      )
      .all(bindings),
    true,
    bindings.$category || '',
    user,
  );
}

export function reportItems(user, params) {
  const { where, bindings } = reportFilter(user, params);
  return db
    .prepare(
      `SELECT r.id AS requestId,r.title,r.notes,r.request_kind AS requestKind,r.procurement_channel AS procurementChannel,r.cnc_channel AS cncChannel,r.created_at AS createdAt,r.state,t.name AS teamName,
      (SELECT COUNT(*) FROM pc_request_invoices inv WHERE inv.request_id=r.id) AS invoiceCount,
      (SELECT COALESCE(SUM(inv.amount_cents),0) FROM pc_request_invoices inv WHERE inv.request_id=r.id) AS invoiceTotalCents,
      COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,i.id AS itemId,i.name,i.spec,i.note,i.quantity,i.unit,
      i.unit_price_cents AS unitPriceCents,i.url,i.material,i.process,i.vendor,${categorySql('i')} AS category,
      sr.actor_name AS receivedBy,sr.created_at AS receivedAt,sr.location AS stockLocation ` +
        summaryFrom +
        ' JOIN pc_items i ON i.request_id=r.id LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id WHERE ' +
        where +
        ' AND ' +
        activeLine +
        (bindings.$category ? ' AND ' + categorySql('i') + '=$category' : '') +
        ' ORDER BY r.created_at DESC,r.id,i.ordinal',
    )
    .all(bindings);
}

export async function exportReport(res, user, params) {
  const format = params.get('format');
  if (!Object.hasOwn(reportTypes, format)) fail(400, '请选择 Excel 或 Word 格式。');
  const rows = reportItems(user, params);
  const data = await makeProcurementReport(format, rows);
  res.writeHead(200, {
    'Content-Type': reportTypes[format],
    'Content-Disposition':
      'attachment; filename=procurement.' +
      format +
      "; filename*=UTF-8''" +
      encodeURIComponent('采购汇总表.' + format),
    'Cache-Control': 'private, no-store',
  });
  res.end(data);
}

export function requestFilter(user, params) {
  const conditions = [visible];
  const bindings = scope(user);
  if (params.get('teamId')) {
    conditions.push('r.team_id=$teamId');
    bindings.$teamId = text(params.get('teamId'), '车组', 64, true);
  }
  const requestKind = params.get('requestKind');
  if (requestKind) {
    if (!['procurement', 'cnc'].includes(requestKind)) fail(400, '未知申请类型。');
    conditions.push('r.request_kind=$requestKind');
    bindings.$requestKind = requestKind;
  }
  const procurementChannel = params.get('procurementChannel');
  if (procurementChannel) {
    if (procurementChannel === 'agency' || procurementChannel === 'public_account') {
      conditions.push("r.request_kind='procurement' AND r.procurement_channel=$procurementChannel");
      bindings.$procurementChannel = procurementChannel;
    } else if (procurementChannel === 'invoice_pending') {
      conditions.push(
        "r.request_kind='procurement' AND r.procurement_channel='public_account' AND r.state IN ('approved','ordered','received','stocked') AND NOT EXISTS (SELECT 1 FROM pc_request_invoices inv WHERE inv.request_id=r.id)",
      );
    } else if (procurementChannel === 'invoice_uploaded') {
      conditions.push(
        "r.request_kind='procurement' AND r.procurement_channel='public_account' AND EXISTS (SELECT 1 FROM pc_request_invoices inv WHERE inv.request_id=r.id)",
      );
    } else {
      fail(400, '未知采购分支筛选条件。');
    }
  }
  const cncChannel = params.get('cncChannel');
  if (cncChannel) {
    if (!cncChannels.includes(cncChannel)) fail(400, '未知 CNC 加工方式筛选条件。');
    conditions.push("r.request_kind='cnc' AND r.cnc_channel=$cncChannel");
    bindings.$cncChannel = cncChannel;
  }
  const state = params.get('state');
  if (state) {
    if (state === 'machining') {
      conditions.push("r.request_kind='cnc' AND r.state='ordered'");
    } else {
      if (!states.includes(state)) fail(400, '未知申请状态。');
      conditions.push('r.state=$state');
      bindings.$state = state;
    }
  }
  if (params.get('mine') === '1') conditions.push('r.applicant_id=$uid');
  const query = text(params.get('q'), '搜索词', 200);
  const parcelVisible = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR EXISTS (SELECT 1 FROM pc_effective_team_leads la WHERE la.user_id=$uid AND la.team_id=r.team_id))`;
  if (query) {
    conditions.push(`(instr(lower(r.title),lower($q)) OR instr(lower(r.notes),lower($q)) OR instr(lower(r.id),lower($q)) OR instr(lower(t.name),lower($q))
      OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q))
      OR EXISTS (SELECT 1 FROM pc_stock_receipts sr WHERE sr.request_id=r.id AND instr(lower(sr.actor_name),lower($q)))
      OR EXISTS (SELECT 1 FROM pc_request_invoices inv WHERE inv.request_id=r.id AND (instr(lower(inv.invoice_no),lower($q)) OR instr(lower(inv.note),lower($q))))
      OR EXISTS (SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q))))
      OR (${parcelVisible} AND EXISTS (SELECT 1 FROM pc_parcels p WHERE p.request_id=r.id AND (instr(lower(p.tracking_number),lower($q)) OR instr(lower(p.order_reference),lower($q)) OR instr(lower(p.pickup_code),lower($q)) OR instr(lower(p.pickup_station),lower($q))))))`);
    bindings.$q = query;
  }
  for (const [key, operator] of [
    ['from', '>='],
    ['to', '<='],
    ['date', '='],
  ]) {
    const value = params.get(key);
    if (!value) continue;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + 'T00:00:00Z')) ||
      new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value
    ) {
      fail(400, '日期须为有效的 YYYY-MM-DD。');
    }
    conditions.push("date(r.created_at,'+8 hours')" + operator + '$' + key);
    bindings['$' + key] = value;
  }
  if (params.get('applicant')) {
    conditions.push('r.applicant_id=$applicant');
    bindings.$applicant = integer(Number(params.get('applicant')), '提交人', 1);
  }
  if (params.get('category')) {
    bindings.$category =
      knownCategory(params.get('category')) || text(params.get('category'), '采购类别', 100);
    conditions.push(
      `EXISTS(SELECT 1 FROM pc_items f WHERE f.request_id=r.id AND ${categorySql('f')}=$category)`,
    );
  }
  return { where: conditions.join(' AND '), bindings };
}

export function listRequests(user, params) {
  const { where, bindings } = requestFilter(user, params);
  const rows = db
    .prepare(
      'SELECT ' +
        summaryFields() +
        ' ' +
        summaryFrom +
        ' WHERE ' +
        where +
        ' ORDER BY r.created_at DESC,r.rowid DESC',
    )
    .all(bindings);
  return enrichRequests(rows, true, '', user);
}

export function listTrashRequests(user, params) {
  const conditions = [visibleTrashed];
  const bindings = scope(user);
  if (params.get('mine') === '1') conditions.push('r.applicant_id=$uid');
  const trashType = params.get('type') || '';
  if (trashType) {
    if (!['withdraw', 'superseded'].includes(trashType)) fail(400, '未知的回收站分类。');
    conditions.push('r.trash_type=$trashType');
    bindings.$trashType = trashType;
  }
  const query = text(params.get('q'), '搜索词', 200);
  if (query) {
    conditions.push(`(instr(lower(r.title),lower($q)) OR instr(lower(r.notes),lower($q)) OR instr(lower(r.id),lower($q)) OR instr(lower(t.name),lower($q))
      OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q))
      OR instr(lower(r.trash_reason),lower($q)) OR instr(lower(r.trashed_by_name),lower($q))
      OR EXISTS (SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q)))))`);
    bindings.$q = query;
  }
  const rows = db
    .prepare(
      'SELECT ' +
        summaryFields() +
        ' ' +
        summaryFrom +
        ' WHERE ' +
        conditions.join(' AND ') +
        ' ORDER BY r.trashed_at DESC,r.rowid DESC',
    )
    .all(bindings);
  const enriched = enrichRequests(rows, true, '', user);
  const totalCount = db
    .prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`)
    .get(scope(user)).count;
  return { requests: enriched, count: totalCount, retentionDays: TRASH_RETENTION_DAYS };
}

export function workbench(user, params) {
  const { where, bindings } = requestFilter(user, params);
  const category = categorySql('i');
  const parcelVisible = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR EXISTS (SELECT 1 FROM pc_effective_team_leads la WHERE la.user_id=$uid AND la.team_id=r.team_id))`;
  const rowSearch = bindings.$q
    ? ` AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q)) OR instr(lower(r.title),lower($q)) OR instr(lower(r.notes),lower($q)) OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q)) OR instr(lower(COALESCE(sr.actor_name,'')),lower($q)) OR (${parcelVisible} AND EXISTS (SELECT 1 FROM pc_parcels p WHERE p.request_id=r.id AND (instr(lower(p.tracking_number),lower($q)) OR instr(lower(p.order_reference),lower($q)) OR instr(lower(p.pickup_code),lower($q)) OR instr(lower(p.pickup_station),lower($q))))))`
    : '';
  const itemWhere = where + (params.get('category') ? ' AND ' + category + '=$category' : '') + rowSearch;
  const offset = integer(Number(params.get('offset') || 0), '分页起点', 0);
  const limit = integer(Number(params.get('limit') || 100), '每页数量', 1, 500);
  const from =
    summaryFrom +
    ' JOIN pc_items i ON i.request_id=r.id' +
    quoteJoin +
    itemReturnJoin +
    ' LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id LEFT JOIN pc_files mf ON mf.id=i.file_id';
  const requests = listRequests(user, params);
  const reqMap = new Map(requests.map((r) => [r.id, r]));
  const chiefName = chiefNamesText();
  const cncManagerName = cncManagerNamesText();
  const leadsByTeam = new Map();
  const rawItems = db
    .prepare(
      'SELECT i.id,i.request_id AS requestId,i.ordinal,i.kind,i.discipline,i.vendor,i.name,i.spec,i.note,i.quantity,i.unit,i.unit_price_cents AS unitPriceCents,i.url,i.material,i.process,i.meta,json_array_length(i.threads) AS threadsCount,json_array_length(i.plain_holes) AS plainHolesCount,i.file_id AS fileId,i.drawing_file_id AS drawingFileId,i.archive_file_id AS archiveFileId,mf.dimensions AS fileDimensions,COALESCE(mf.has_thumb,0) AS hasThumb,sr.id AS receiptId,sr.created_at AS receivedAt,sr.actor_name AS receivedBy,sr.location AS stockLocation,(EXISTS(SELECT 1 FROM warehouse_photo_files wpf WHERE wpf.receipt_id=sr.id) OR EXISTS(SELECT 1 FROM warehouse_photos wp WHERE wp.receipt_id=sr.id)) AS hasReceiptPhoto,' +
        quoteFields +
        ',' +
        itemReturnFields +
        ',' +
        category +
        " AS category,r.title AS requestTitle,r.notes AS requestNotes,r.request_kind AS requestKind,r.procurement_channel AS procurementChannel,r.cnc_channel AS cncChannel,r.state,r.team_id AS teamId,r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,t.name AS teamName,r.created_at AS createdAt " +
        from +
        ' WHERE ' +
        itemWhere +
        ' ORDER BY r.created_at DESC,r.rowid DESC,i.ordinal LIMIT $limit OFFSET $offset',
    )
    .all({ ...bindings, $limit: limit, $offset: offset });
  const itemImagesMap = loadItemImagesMap(rawItems.map((it) => it.id));
  const items = rawItems.map((item) => {
    const parent = reqMap.get(item.requestId);
    let leads = parent?.leads;
    if (!leads) {
      if (!leadsByTeam.has(item.teamId)) {
        leadsByTeam.set(
          item.teamId,
          reviewLeads(item.teamId).map((l) => l.name),
        );
      }
      leads = leadsByTeam.get(item.teamId);
    }
    const imgs = itemImagesMap.get(item.id) || [];
    const reqKind = item.requestKind || 'procurement';
    const procChannel = reqKind === 'cnc' ? '' : item.procurementChannel || '';
    const cncChan = reqKind === 'cnc' ? item.cncChannel || '' : '';
    return {
      ...item,
      requestKind: reqKind,
      procurementChannel: procChannel,
      cncChannel: cncChan,
      invoiceCount: parent?.invoiceCount ?? 0,
      invoiceTotalCents: parent?.invoiceTotalCents ?? 0,
      invoiceRequired: reqKind !== 'cnc' && procChannel === 'public_account',
      meta: safeJsonParse(item.meta, {}, 'pc_items.meta'),
      images: imgs,
      imageFileIds: imgs.map((img) => img.id),
      requestImages: parent?.images || [],
      leads,
      chiefName,
      cncManagerName,
      lastEventAction: parent?.lastEventAction || '',
      lastEventActor: parent?.lastEventActor || '',
      lastEventNote: parent?.lastEventNote || '',
      stockedItemCount: parent?.stockedItemCount ?? 0,
      activeItemCount: parent?.activeItemCount ?? 1,
      hasThumb: Boolean(item.hasThumb),
      hasReceiptPhoto: Boolean(item.hasReceiptPhoto),
    };
  });
  attachLogisticsToWorkbenchItems(items, reqMap, (row) => canViewRequestLogistics(user, row));
  const total = db.prepare('SELECT COUNT(*) AS n ' + from + ' WHERE ' + itemWhere).get(bindings).n;
  const tree = db
    .prepare(
      "SELECT date(r.created_at,'+8 hours') AS date,r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,COUNT(*) AS requestCount,SUM((SELECT COUNT(*) FROM pc_items s WHERE s.request_id=r.id)) AS itemCount " +
        summaryFrom +
        ' WHERE ' +
        visible +
        ' GROUP BY date,r.applicant_id ORDER BY date DESC,applicantName',
    )
    .all(scope(user));
  const facetParams = new URLSearchParams(params);
  facetParams.delete('category');
  const facets = requestFilter(user, facetParams);
  const categoryCounts = db
    .prepare(
      'SELECT ' +
        category +
        ' AS name,COUNT(*) AS count ' +
        from +
        ' WHERE ' +
        facets.where +
        rowSearch +
        ' GROUP BY 1 ORDER BY 1',
    )
    .all(facets.bindings);
  const trashCount = db
    .prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`)
    .get(scope(user)).count;
  return {
    requests,
    items,
    total,
    offset,
    limit,
    tree,
    categories: categoryCounts,
    trashCount,
  };
}

export function requestHeader(user, id, { allowTrashed = false } = {}) {
  const predicate = allowTrashed ? visibleScope : visible;
  const request = db
    .prepare(
      `SELECT ${summaryFields()},r.order_reference AS orderReference,
      r.tracking_number AS trackingNumber,r.supplier ${summaryFrom} WHERE r.id=$id AND ${predicate}`,
    )
    .get({ ...scope(user), $id: id });
  if (!request) fail(404, '找不到可访问的采购申请。');
  return request;
}

export function detail(user, id, { allowTrashed = false } = {}) {
  const request = requestHeader(user, id, { allowTrashed });
  const reviewers = reviewLeads(request.teamId);
  request.requestKind = request.requestKind || 'procurement';
  request.procurementChannel = request.requestKind === 'cnc' ? '' : request.procurementChannel || '';
  request.cncChannel = request.requestKind === 'cnc' ? request.cncChannel || '' : '';
  request.invoiceRequired =
    request.requestKind !== 'cnc' && request.procurementChannel === 'public_account';
  request.leads = reviewers.map((row) => row.name);
  request.reviewerIds = reviewers.map((row) => row.id);
  request.chiefName = chiefNamesText();
  request.cncManagerName = cncManagerNamesText();
  request.adminReview = false;
  const rawItems = db
    .prepare(`SELECT i.id,i.kind,i.discipline,i.vendor,i.name,i.spec,i.note,i.quantity,i.unit,i.unit_price_cents AS unitPriceCents,
      i.url,i.material,i.process,${categorySql('i')} AS category,i.file_id AS fileId,i.drawing_file_id AS drawingFileId,i.archive_file_id AS archiveFileId,
      i.threads,i.plain_holes AS plainHoles,i.meta,
      f.name AS fileName,d.name AS drawingFileName,a.name AS archiveFileName,
      ${quoteFields},${itemReturnFields} FROM pc_items i ${quoteJoin}${itemReturnJoin}
      LEFT JOIN pc_files f ON f.id=i.file_id LEFT JOIN pc_files d ON d.id=i.drawing_file_id LEFT JOIN pc_files a ON a.id=i.archive_file_id
      WHERE i.request_id=? ORDER BY i.ordinal`)
    .all(id);
  const itemImagesMap = loadItemImagesMap(rawItems.map((it) => it.id));
  request.items = rawItems.map((item) => {
    const imgs = itemImagesMap.get(item.id) || [];
    return {
      ...item,
      threads: safeJsonParse(item.threads, [], 'pc_items.threads'),
      plainHoles: safeJsonParse(item.plainHoles, [], 'pc_items.plain_holes'),
      meta: safeJsonParse(item.meta, {}, 'pc_items.meta'),
      images: imgs,
      imageFileIds: imgs.map((img) => img.id),
    };
  });
  const reqImgs = loadRequestImagesMap([id]).get(id) || [];
  request.images = reqImgs;
  request.imageFileIds = reqImgs.map((img) => img.id);
  const reqInvoices = (loadRequestInvoicesMap([id]).get(id) || []).map((inv) => ({
    ...inv,
    canDelete: canDeleteInvoiceRow(user, request, inv),
  }));
  request.invoices = reqInvoices;
  request.invoiceCount = reqInvoices.length;
  request.invoiceTotalCents = reqInvoices.reduce((sum, inv) => sum + Number(inv.amountCents || 0), 0);
  request.canManageInvoices = canManageRequestInvoices(user, request);
  request.itemReceipts = Object.fromEntries(
    db
      .prepare(`SELECT sr.item_id AS itemId,sr.id AS receiptId,sr.created_at AS receivedAt,sr.actor_name AS receivedBy,sr.location AS stockLocation,
        (EXISTS(SELECT 1 FROM warehouse_photo_files wpf WHERE wpf.receipt_id=sr.id) OR EXISTS(SELECT 1 FROM warehouse_photos wp WHERE wp.receipt_id=sr.id)) AS hasPhoto
        FROM pc_stock_receipts sr WHERE sr.request_id=?`)
      .all(id)
      .map((r) => [r.itemId, { ...r, hasPhoto: Boolean(r.hasPhoto) }]),
  );
  if (Number(request.stockedItemCount) > 0) {
    const stockActorsStmt = db.prepare(`SELECT s.actor_name AS name, MAX(s.created_at) AS lastAt
      FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
      WHERE s.request_id=? AND ${activeLine} GROUP BY s.actor_name ORDER BY MIN(s.created_at), MIN(s.rowid)`);
    Object.assign(request, queryStockSummary(stockActorsStmt, id));
  } else {
    request.stockActors = [];
    request.lastStockedAt = null;
  }
  const fileIds = [...new Set(request.items.map((it) => it.fileId).filter(Boolean))];
  request.fileMeta = {};
  for (const fid of fileIds) {
    const fRow = db.prepare('SELECT dimensions,has_thumb AS hasThumb FROM pc_files WHERE id=?').get(fid);
    request.fileMeta[fid] = {
      hasThumb: Boolean(fRow?.hasThumb),
      dimensions: fRow?.dimensions || '',
    };
  }
  const sanitizeParentNotes = (src) => {
    if (!src) return null;
    const { parentState, parentApplicantId, parentTeamId, ...rest } = src;
    const canSee =
      parentState !== 'draft' ||
      parentApplicantId === user.id ||
      isProjectManagerDuty(user) ||
      leadsTeam(user.id, parentTeamId);
    return { ...rest, parentNotes: canSee ? rest.parentNotes || '' : '' };
  };
  request.revisionOf = sanitizeParentNotes(revisionSource(id));
  request.returnedFrom = sanitizeParentNotes(
    db
      .prepare(`SELECT ir.item_id AS itemId,ir.reason,ir.source_state AS sourceState,ir.actor_name AS actorName,
        ir.created_at AS createdAt,ir.request_id AS requestId,p.title AS requestTitle,
        p.state AS parentState,p.applicant_id AS parentApplicantId,p.team_id AS parentTeamId,p.notes AS parentNotes
        FROM pc_item_returns ir JOIN pc_requests p ON p.id=ir.request_id WHERE ir.revision_id=?`)
      .get(id),
  );
  request.revisions = db
    .prepare(`SELECT h.file_id AS fileId,h.drawing_file_id AS drawingFileId,h.snapshot,h.note,h.created_at AS createdAt
      FROM pc_revision_history h WHERE h.request_id=? ORDER BY h.id`)
    .all(id)
    .map((row) => ({ ...row, snapshot: safeJsonParse(row.snapshot, {}, 'pc_revision_history.snapshot') }));
  const canSeeLogistics = canViewRequestLogistics(user, request);
  if (!canSeeLogistics) {
    request.orderReference = '';
    request.trackingNumber = '';
  }
  const rawEvents = db
    .prepare(`SELECT id,action,actor_name AS actorName,note,created_at AS createdAt,admin_override AS adminOverride
      FROM pc_events WHERE request_id=? ORDER BY id`)
    .all(id);
  request.events = rawEvents
    .filter((event) => canSeeLogistics || !['parcel_add', 'parcel_update', 'parcel_remove'].includes(event.action))
    .map((event) => ({ ...event, adminOverride: Boolean(event.adminOverride) }));
  request.rejectionNotes = extractRejectionNotes(request.events, request.state);
  request.canAddRejectNote = canAddRejectNote(user, request);
  attachTrashMetadata(request, user);
  return attachLogisticsToDetail(request, canSeeLogistics);
}

export function inventory(params) {
  const query = text(params.get('q'), '搜索词', 200);
  const kind = params.get('kind') || '';
  if (kind && !['standard', 'machining'].includes(kind)) fail(400, '未知库存类别。');
  const category = params.get('category') || '';
  if (category && !categories.includes(category)) fail(400, '未知的采购类别。');
  const bindings = { $q: query, $kind: kind, $category: category };
  const filter = "($kind='' OR kind=$kind) AND ($category='' OR category=$category)";
  const specOrLocation =
    'instr(lower(spec),lower($q)) OR instr(lower(location),lower($q)) OR instr(lower(unit),lower($q))';
  const items = db
    .prepare(`SELECT id,kind,category,name,spec,unit,quantity,location,updated_at AS updatedAt FROM pc_inventory
      WHERE ${filter} AND ($q='' OR instr(lower(name),lower($q)) OR ${specOrLocation})
      ORDER BY name,spec,location,unit,id`)
    .all(bindings);
  const receipts = db
    .prepare(`SELECT * FROM (
      SELECT s.id,s.request_id AS requestId,r.title AS requestTitle,r.notes AS requestNotes,t.name AS teamName,
        s.kind,${categorySql('i')} AS category,s.item_name AS itemName,s.spec,i.note,s.unit,
        s.quantity,s.location,s.actor_name AS actorName,s.created_at AS createdAt,s.feishu_status AS feishuStatus
      FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
      JOIN pc_requests r ON r.id=s.request_id JOIN pc_teams t ON t.id=r.team_id)
      WHERE ${filter} AND ($q='' OR instr(lower(itemName),lower($q)) OR instr(lower(requestId),lower($q))
        OR instr(lower(actorName),lower($q)) OR instr(lower(teamName),lower($q))
        OR instr(lower(note),lower($q)) OR instr(lower(requestNotes),lower($q)) OR ${specOrLocation})
      ORDER BY createdAt DESC,id DESC`)
    .all(bindings);
  return { items, receipts };
}

export function matchInventoryForProcurement(input) {
  if (!Array.isArray(input.items)) fail(400, '请提供待配对的采购物料列表。');
  if (input.items.length > 1000) fail(400, '单次最多配对 1000 条物料。');
  const excludeRequestId =
    typeof input.excludeRequestId === 'string' ? input.excludeRequestId.trim().slice(0, 80) : '';
  const queryItems = input.items.map((raw, idx) => {
    const it = raw && typeof raw === 'object' ? raw : {};
    return {
      key: typeof it.key === 'string' && it.key ? it.key.slice(0, 120) : String(idx),
      name: String(it.name ?? '').slice(0, 240),
      spec: String(it.spec ?? '').slice(0, 600),
      category: String(it.category ?? '').slice(0, 60),
      material: String(it.material ?? '').slice(0, 200),
      unit: String(it.unit ?? '').slice(0, 40),
      lcscCode: String(it.lcscCode ?? it.meta?.lcscCode ?? '').slice(0, 40),
      package: String(it.package ?? it.meta?.package ?? '').slice(0, 80),
    };
  });
  if (!queryItems.length) return { results: [], matchedCount: 0, exactCount: 0 };

  const stockRows = db
    .prepare(`
      SELECT id, kind, category, name, spec, unit, quantity, location, updated_at AS updatedAt
      FROM pc_inventory
      WHERE quantity > 0
      ORDER BY quantity DESC, updated_at DESC
    `)
    .all();

  const transitRows = db
    .prepare(`
      SELECT i.id, i.request_id AS requestId, i.kind, i.name, i.spec, i.material, i.unit, i.quantity,
        r.title AS requestTitle, r.state, t.name AS teamName,
        COALESCE(NULLIF(u.display_name, ''), u.username) AS applicantName
      FROM pc_items i
      JOIN pc_requests r ON r.id = i.request_id
      JOIN pc_teams t ON t.id = r.team_id
      JOIN users u ON u.id = r.applicant_id
      WHERE r.trashed_at IS NULL
        AND r.state IN ('approved', 'ordered', 'received')
        AND ${activeLine}
        AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.item_id = i.id)
        AND ($excludeId = '' OR r.id <> $excludeId)
      ORDER BY r.updated_at DESC, i.ordinal ASC
      LIMIT 1500
    `)
    .all({ $excludeId: excludeRequestId });

  return matchInventoryBatch(queryItems, stockRows, transitRows);
}
