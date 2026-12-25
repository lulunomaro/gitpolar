/**
 * @file       workflow.mjs
 * @brief      不可变审计事件、站内/飞书通知触发、申请单 CRUD/回收站/定期清理、单物料退回、撤回、发票增删、多级审批状态机与自动审批注册。
 */

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { fail } from '../auth.mjs';
import { db, now } from '../store.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { afterCommitOnce } from '../core/tx.mjs';
import { createNotification, getUserDisplayName } from '../notifications.mjs';
import { activeLine, orderable, quoteJoin, revisionSource } from '../procurement-quotes.mjs';
import {
  cancelPendingNotificationsForRequestTx,
  enqueueCncLeadApprovedNotificationsTx,
  enqueueSubmissionNotificationsTx,
  kickProcurementNotifications,
} from '../procurement-notify.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveProcurementHandlerAutoApprover,
  resolveProcurementLeadAutoApprover,
} from '../auto-approval.mjs';
import { reconcileSyncedPackages, syncRequestOrderParcel } from '../procurement-logistics.mjs';
import {
  invoiceExtensions,
  invoiceMimes,
  invoiceStates,
  maxInvoicesPerRequest,
  procurementChannels,
  transaction,
  trashCleanupIntervalMs,
  trashRetentionMs,
  unreferencedFileGraceMs,
} from './schema.mjs';
import {
  applicantTeam,
  canDeleteInvoiceRow,
  canManageRequestInvoices,
  integer,
  isChief,
  isCncManager,
  leadsTeam,
  manualChiefs,
  manualCncManagers,
  myRoles,
  normalizeCncChannel,
  normalizeProcurementChannel,
  reviewLeads,
  text,
} from './roles.mjs';
import {
  clearNonReturnedQuoteLines,
  fileReferencedSql,
  flushPendingFileDeletes,
  replaceItems,
  replaceRequestImages,
  retainedRequestFiles,
} from './files.mjs';
import {
  canAddRejectNote,
  canManageTrashedRequest,
  checkTrashable,
  detail,
  requestHeader,
} from './queries.mjs';

export function emitProcurementEventNotifications(
  requestId,
  action,
  actor,
  note,
  at,
  notifyOptions = {},
) {
  if (notifyOptions.skipNotify) return;
  const reqRow = db
    .prepare(`
      SELECT r.id, r.title, r.request_kind AS requestKind, r.procurement_channel AS procurementChannel, r.cnc_channel AS cncChannel, r.team_id AS teamId, t.name AS teamName, r.applicant_id AS applicantId,
             COALESCE(NULLIF(u.display_name,''), u.username) AS applicantName
      FROM pc_requests r
      JOIN pc_teams t ON t.id = r.team_id
      JOIN users u ON u.id = r.applicant_id
      WHERE r.id = ?
    `)
    .get(requestId);
  if (!reqRow) return;

  const isCnc = reqRow.requestKind === 'cnc';
  const kindLabel = isCnc ? 'CNC 加工单' : '采购单';
  const channel = isCnc ? '' : reqRow.procurementChannel || '';
  const cncChannel = isCnc ? reqRow.cncChannel || '' : '';
  const channelShort = isCnc
    ? cncChannel === 'quanzhou'
      ? '发铨洲6.8优先'
      : cncChannel === 'inhouse'
        ? '找李然加工'
        : ''
    : channel === 'public_account'
      ? '走公账'
      : channel === 'agency'
        ? '走公司代理'
        : '';
  const channelTag = channelShort ? ` · ${channelShort}` : '';
  const channelDesc = isCnc
    ? cncChannel === 'quanzhou'
      ? ' · 发铨洲加工（优先6.8活动）'
      : cncChannel === 'inhouse'
        ? ' · 找李然加工（队内自加工）'
        : ''
    : channel === 'public_account'
      ? ' · 走公账（后续需提供发票）'
      : channel === 'agency'
        ? ' · 走公司代理'
        : '';
  const actorName = getUserDisplayName(actor);
  const reqLink = `/procurement/#request/${encodeURIComponent(requestId)}`;
  const meta = {
    requestId,
    action,
    requestKind: reqRow.requestKind || 'procurement',
    procurementChannel: channel,
    cncChannel,
    teamId: reqRow.teamId,
    teamName: reqRow.teamName,
  };

  if (action === 'submit') {
    const leads = new Set(
      db
        .prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?')
        .all(reqRow.teamId)
        .map((r) => r.user_id),
    );
    const handlers = new Set(
      db
        .prepare(isCnc ? 'SELECT user_id FROM pc_effective_cnc_managers' : 'SELECT user_id FROM pc_effective_chiefs')
        .all()
        .map((r) => r.user_id),
    );
    const allApprovers = [...new Set([...leads, ...handlers])];
    for (const uid of allApprovers) {
      const isL = leads.has(uid);
      const isH = handlers.has(uid);
      const title = isCnc
        ? isL && isH
          ? `【待组长/CNC审批${channelTag}】${reqRow.title}`
          : isL
            ? `【待组长初审 · CNC${channelTag}】${reqRow.title}`
            : `【新 CNC 加工单提交${channelTag}】${reqRow.title}`
        : isL && isH
          ? `【待组长/采购审批${channelTag}】${reqRow.title}`
          : isL
            ? `【待组长初审${channelTag}】${reqRow.title}`
            : `【新采购单提交${channelTag}】${reqRow.title}`;
      const desc = isL
        ? `${reqRow.teamName}${channelDesc} · 申请人：${reqRow.applicantName}，请前往完成初审${note ? ' · ' + note : ''}`
        : isCnc
          ? `${reqRow.teamName}${channelDesc} · 申请人：${reqRow.applicantName}（待组长批后流转至 CNC 负责人审批加工）${note ? ' · ' + note : ''}`
          : `${reqRow.teamName}${channelDesc} · 申请人：${reqRow.applicantName}（待组长初审后流转至采购审批）${note ? ' · ' + note : ''}`;
      createNotification({
        recipients: [uid],
        category: 'procurement_approval',
        eventType: isCnc ? 'cnc_submit' : 'procurement_submit',
        title,
        body: desc,
        linkUrl: reqLink,
        actor,
        meta,
        at,
      });
    }
    return;
  }

  if (action === 'approve') {
    const handlers = db
      .prepare(isCnc ? 'SELECT user_id FROM pc_effective_cnc_managers' : 'SELECT user_id FROM pc_effective_chiefs')
      .all()
      .map((r) => r.user_id);
    const handlerSet = new Set(handlers);
    if (handlers.length && !notifyOptions.skipHandlerNotify) {
      createNotification({
        recipients: handlers,
        category: 'procurement_approval',
        eventType: isCnc ? 'cnc_lead_approved' : 'procurement_lead_approved',
        title: isCnc ? `【待 CNC 负责人审批】${reqRow.title}` : `【待采购审批${channelTag}】${reqRow.title}`,
        body: isCnc
          ? `${reqRow.teamName}组长 ${actorName} 已审批通过（申请人：${reqRow.applicantName}），请前往审批并安排 CNC 加工${note ? ' · ' + note : ''}`
          : `${reqRow.teamName}组长 ${actorName} 已初审通过${channelDesc}（申请人：${reqRow.applicantName}），请前往审批或下单${note ? ' · ' + note : ''}`,
        linkUrl: reqLink,
        actor,
        meta,
        at,
      });
    }
    if (!handlerSet.has(reqRow.applicantId) && !notifyOptions.skipApplicantNotify) {
      createNotification({
        recipients: [reqRow.applicantId],
        category: 'procurement_progress',
        eventType: isCnc ? 'cnc_lead_approved' : 'procurement_lead_approved',
        title: `你的${kindLabel}「${reqRow.title}」已通过组长初审`,
        body: isCnc
          ? `${actorName} 已审批通过，现已流转至 CNC 负责人审批${note ? ' · 备注：' + note : ''}`
          : `${actorName} 已初审通过${channel === 'public_account' ? '（走公账分支，后续请记得上传发票凭证）' : ''}，现已流转至采购负责人审批${note ? ' · 备注：' + note : ''}`,
        linkUrl: reqLink,
        actor,
        meta,
        at,
      });
    }
    return;
  }

  if (action === 'invoice_add') {
    const targets = [
      ...new Set([
        reqRow.applicantId,
        ...db
          .prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?')
          .all(reqRow.teamId)
          .map((r) => r.user_id),
        ...db
          .prepare('SELECT user_id FROM pc_effective_chiefs')
          .all()
          .map((r) => r.user_id),
      ]),
    ].filter((uid) => uid !== actor?.id);
    if (targets.length) {
      createNotification({
        recipients: targets,
        category: 'procurement_progress',
        eventType: 'procurement_invoice_add',
        title: `【公账发票已上传】${reqRow.title}`,
        body: `${actorName} 为「${reqRow.teamName}」走公账采购单上传了发票凭证${note ? ' · ' + note : ''}`,
        linkUrl: reqLink,
        actor,
        meta,
        at,
      });
    }
    return;
  }

  if (action === 'withdraw') {
    const approvers = [
      ...db
        .prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?')
        .all(reqRow.teamId)
        .map((r) => r.user_id),
      ...db
        .prepare(isCnc ? 'SELECT user_id FROM pc_effective_cnc_managers' : 'SELECT user_id FROM pc_effective_chiefs')
        .all()
        .map((r) => r.user_id),
    ];
    const approverSet = new Set(approvers);
    createNotification({
      recipients: approvers,
      category: 'procurement_approval',
      eventType: 'procurement_withdrawn',
      title: `${kindLabel}「${reqRow.title}」已撤回`,
      body: `${actorName} 已将「${reqRow.teamName}」${kindLabel}撤回为草稿${note ? ' · ' + note : ''}`,
      linkUrl: reqLink,
      actor,
      meta,
      at,
    });
    if (!approverSet.has(reqRow.applicantId)) {
      createNotification({
        recipients: [reqRow.applicantId],
        category: 'procurement_progress',
        eventType: 'procurement_withdrawn',
        title: `你的${kindLabel}「${reqRow.title}」已被撤回为草稿`,
        body: `${actorName} 撤回了该${kindLabel}${note ? ' · ' + note : ''}`,
        linkUrl: reqLink,
        actor,
        meta,
        at,
      });
    }
    return;
  }

  if (action === 'item_return' || action === 'quote_return') {
    const isChildRevision = Boolean(
      db.prepare('SELECT 1 FROM pc_item_returns WHERE revision_id=? LIMIT 1').get(requestId) ||
        db.prepare('SELECT 1 FROM pc_quote_lines WHERE revision_id=? LIMIT 1').get(requestId),
    );
    if (isChildRevision) return;
  }

  const progressMap = {
    reject: { title: `你的${kindLabel}「${reqRow.title}」被组长退回修改`, prefix: `${actorName} 退回了该${kindLabel}` },
    chiefApprove: {
      title: `你的采购单「${reqRow.title}」已通过采购审批`,
      prefix: `${actorName} 已完成采购二审并进入下单阶段`,
    },
    chiefReject: {
      title: `你的采购单「${reqRow.title}」被采购负责人退回修改`,
      prefix: `${actorName} 退回了该采购单`,
    },
    cncApprove: {
      title: `你的 CNC 加工单「${reqRow.title}」已通过 CNC 审批并开始加工`,
      prefix: `${actorName} 已审批通过并进入加工中`,
    },
    cncReject: {
      title: `你的 CNC 加工单「${reqRow.title}」被 CNC 负责人退回修改`,
      prefix: `${actorName} 退回了该 CNC 加工单`,
    },
    cncComplete: {
      title: `你的 CNC 加工单「${reqRow.title}」已加工完成，等待拍照入库`,
      prefix: `${actorName} 已完成加工并转入待入库`,
      link: '/warehouse/#pending',
    },
    cncProcessingReject: {
      title: `你的 CNC 加工单「${reqRow.title}」加工阶段被退回修改`,
      prefix: `${actorName} 退回了该 CNC 加工单`,
    },
    reject_note: {
      title: `你的退回${kindLabel}「${reqRow.title}」新增备注`,
      prefix: `${actorName} 在退回单中补充备注`,
    },
    order: { title: `你的采购单「${reqRow.title}」已确认下单`, prefix: `${actorName} 已完成下单采购` },
    orderReject: {
      title: `你的采购单「${reqRow.title}」下单前被退回修改`,
      prefix: `${actorName} 退回了该采购单`,
    },
    receive: {
      title: `你的采购单「${reqRow.title}」已标记到货`,
      prefix: `${actorName} 已登记到货，可前往入库管理验收`,
    },
    stockItem: {
      title: `你的${isCnc ? 'CNC 加工件' : '采购件'}已验收入库 · ${reqRow.title}`,
      prefix: `${actorName} 完成了单项物料拍照入库`,
      link: '/warehouse/',
    },
    stock: {
      title: `你的${kindLabel}「${reqRow.title}」已全部入库`,
      prefix: `${actorName} 完成了整单验收入库`,
      link: '/warehouse/',
    },
    item_return: {
      title: `你的${kindLabel}「${reqRow.title}」有货品被单独退回修订`,
      prefix: `${actorName} 退回了部分物料，请修改修订单后重提`,
    },
    quote_prepare: {
      title: `你的采购单「${reqRow.title}」已送交报价`,
      prefix: `${actorName} 已提交报价批次`,
    },
    quote_result: {
      title: `你的采购单「${reqRow.title}」收到报价回执`,
      prefix: `${actorName} 更新了报价结果`,
    },
    quote_return: {
      title: `你的采购单「${reqRow.title}」有零件报价退回修订`,
      prefix: `${actorName} 退回了需修订的零件`,
    },
    quote_cancel: {
      title: `你的采购单「${reqRow.title}」报价已取消`,
      prefix: `${actorName} 取消了报价`,
    },
    parcel_add: {
      title: `你的采购单「${reqRow.title}」新增物流包裹`,
      prefix: `${actorName} 登记了快递物流信息`,
    },
    parcel_update: {
      title: `你的采购单「${reqRow.title}」物流状态更新`,
      prefix: `${actorName} 更新了包裹物流信息`,
    },
    parcel_remove: {
      title: `你的采购单「${reqRow.title}」物流包裹已调整`,
      prefix: `${actorName} 移除了包裹记录`,
    },
    trash: {
      title: `你的${kindLabel}「${reqRow.title}」已移入回收站`,
      prefix: `${actorName} 将该${kindLabel}移入回收站`,
    },
    restore: {
      title: `你的${kindLabel}「${reqRow.title}」已从回收站恢复`,
      prefix: `${actorName} 恢复了该${kindLabel}`,
    },
    superseded: {
      title: `你的${kindLabel}「${reqRow.title}」已被修订单替代`,
      prefix: `${actorName} 处理了全部退回货品的替代`,
    },
    edit: { title: `你的${kindLabel}「${reqRow.title}」被修改`, prefix: `${actorName} 编辑了你的申请` },
    invoice_remove: {
      title: `你的公账采购单「${reqRow.title}」移除了发票凭证`,
      prefix: `${actorName} 删除了一条发票附件`,
    },
  };

  const spec = progressMap[action];
  if (!spec) return;
  createNotification({
    recipients: [reqRow.applicantId],
    category: 'procurement_progress',
    eventType: `procurement_${action}`,
    title: spec.title,
    body: note ? `${spec.prefix} · ${note}` : spec.prefix,
    linkUrl: spec.link || reqLink,
    actor,
    meta,
    at,
  });
}

export function logEvent(requestId, action, actor, note, adminOverride, at, notifyOptions = {}) {
  const res = db
    .prepare(`INSERT INTO pc_events(request_id,action,actor_id,actor_name,note,admin_override,created_at)
      VALUES(?,?,?,?,?,?,?)`)
    .run(requestId, action, actor.id, actor.name || actor.username, note, Number(adminOverride), at);
  emitProcurementEventNotifications(requestId, action, actor, note, at, notifyOptions);
  return Number(res.lastInsertRowid);
}

function moveRequestToTrashTx(
  user,
  request,
  { trashType = 'withdraw', reason = '', supersededById = null, at = now() } = {},
) {
  const actorName = user.name || user.username;
  db.prepare(`UPDATE pc_requests
    SET trashed_at=?, trashed_by=?, trashed_by_name=?, trash_type=?, trash_reason=?, superseded_by_id=?, updated_at=?
    WHERE id=?`).run(at, user.id, actorName, trashType, reason, supersededById, at, request.id);
  const override = request.applicantId !== user.id;
  const action = trashType === 'superseded' ? 'superseded' : 'trash';
  const note =
    reason || (trashType === 'superseded' ? '已被新采购单顶掉并移入回收站' : '撤销采购单并移入回收站');
  logEvent(request.id, action, user, note, override, at);
  cancelPendingNotificationsForRequestTx(request.id, '采购单已移入回收站，取消未送达通知。');
  reconcileSyncedPackages();
}

export function createRequest(user, input) {
  const requestKind =
    input.requestKind == null || input.requestKind === ''
      ? 'procurement'
      : text(input.requestKind, '申请类型', 32, true);
  if (!['procurement', 'cnc'].includes(requestKind)) fail(400, '未知的申请类型。');
  const teamId = applicantTeam(user, text(input.teamId, '所属组', 64), false, requestKind);
  const title = text(input.title, '标题', 200, true);
  const notes = text(input.notes, '申请说明', 4000);
  const supersedesId = text(input.supersedesRequestId, '待顶掉的原采购单', 64);
  const supersedesUpdatedAt = text(input.supersedesUpdatedAt, '原采购单版本', 64);
  let targetOld = null;
  let extraRetained = null;
  if (supersedesId) {
    targetOld = requestHeader(user, supersedesId);
    const check = checkTrashable(user, targetOld);
    if (!check.ok) fail(check.status, check.message);
    if ((targetOld.requestKind || 'procurement') !== requestKind) {
      fail(400, '不能跨类型顶掉采购单与 CNC 加工单。');
    }
    if (teamId !== targetOld.teamId) {
      fail(400, '顶掉原申请单时不能更改所属组；如需跨组申请，请先撤销原单后重新发起。');
    }
    if (supersedesUpdatedAt && targetOld.updatedAt !== supersedesUpdatedAt) {
      fail(409, '原申请单在你编辑期间已发生变化，请刷新查看最新内容后再重新提交。');
    }
    extraRetained = retainedRequestFiles(targetOld.id);
  }
  const excludeDraftId = targetOld?.id || '';
  const channelFallback =
    requestKind === 'cnc' ? '' : targetOld ? targetOld.procurementChannel || 'agency' : 'agency';
  const procurementChannel = normalizeProcurementChannel(input.procurementChannel, {
    requestKind,
    fallback: channelFallback,
    allowEmpty: true,
  });
  const cncChannelFallback =
    requestKind === 'cnc' ? (targetOld ? targetOld.cncChannel || 'quanzhou' : 'quanzhou') : '';
  const cncChannel = normalizeCncChannel(input.cncChannel, {
    requestKind,
    fallback: cncChannelFallback,
    allowEmpty: true,
  });
  const id = randomUUID();
  const at = now();
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,procurement_channel,cnc_channel,created_at,updated_at)
    VALUES(?,?,?,?,?,'draft',?,?,?,?,?)`).run(
    id,
    title,
    teamId,
    user.id,
    notes,
    requestKind,
    procurementChannel,
    cncChannel,
    at,
    at,
  );
  replaceItems(id, input.items, user, user.id, extraRetained, excludeDraftId);
  if (input.imageFileIds !== undefined) {
    replaceRequestImages(
      id,
      input.imageFileIds,
      user,
      user.id,
      extraRetained || new Set(),
      excludeDraftId,
    );
  }
  logEvent(id, 'create', user, targetOld ? '修改重提并顶掉原申请单' : '', false, at);
  if (input.submitImmediately === true) {
    act(
      user,
      id,
      {
        action: 'submit',
        teamId,
        ...(procurementChannel ? { procurementChannel } : {}),
        ...(cncChannel ? { cncChannel } : {}),
      },
      { supersededTitle: targetOld?.title || '' },
    );
  }
  if (targetOld) {
    moveRequestToTrashTx(user, targetOld, {
      trashType: 'superseded',
      reason: '已被新申请单顶掉',
      supersededById: id,
      at,
    });
  }
  return { request: detail(user, id) };
}

export function editRequest(user, id, input) {
  const request = requestHeader(user, id);
  if (
    request.applicantId !== user.id &&
    !isFullSiteAdmin(user) &&
    !leadsTeam(user.id, request.teamId)
  ) {
    fail(403, '只有申请人、本组组长和网站管理员可以编辑申请。');
  }
  if (!['draft', 'rejected'].includes(request.state)) fail(409, '只有草稿或退回的申请可以编辑。');
  if (
    !['title', 'notes', 'items', 'teamId', 'imageFileIds', 'procurementChannel', 'cncChannel'].some(
      (key) => Object.hasOwn(input, key),
    )
  ) {
    fail(400, '请提供要修改的标题、分支、加工方式、说明、附图或明细。');
  }
  const title = input.title === undefined ? request.title : text(input.title, '标题', 200, true);
  const notes = input.notes === undefined ? request.notes : text(input.notes, '申请说明', 4000);
  const procurementChannel = Object.hasOwn(input, 'procurementChannel')
    ? normalizeProcurementChannel(input.procurementChannel, {
        requestKind: request.requestKind || 'procurement',
        allowEmpty: true,
      })
    : (request.requestKind || 'procurement') === 'cnc'
      ? ''
      : request.procurementChannel || '';
  const cncChannel = Object.hasOwn(input, 'cncChannel')
    ? normalizeCncChannel(input.cncChannel, {
        requestKind: request.requestKind || 'procurement',
        allowEmpty: true,
      })
    : (request.requestKind || 'procurement') === 'cnc'
      ? request.cncChannel || ''
      : '';
  let teamId = request.teamId;
  if (input.teamId !== undefined && input.teamId !== teamId) {
    if (request.applicantId !== user.id && !isFullSiteAdmin(user)) {
      fail(403, '只有申请人和管理员可以修改申请归属。');
    }
    teamId = applicantTeam(
      user,
      text(input.teamId, '所属组', 64),
      false,
      request.requestKind || 'procurement',
    );
  }
  const retainedBefore = retainedRequestFiles(id);
  if (
    input.items !== undefined &&
    revisionSource(id) &&
    (!Array.isArray(input.items) ||
      input.items.length !== 1 ||
      input.items[0]?.kind !== 'machining' ||
      !input.items[0].fileId)
  ) {
    fail(400, '修订单仅包含被退回的一个 STEP 零件。');
  }
  if (input.items !== undefined) {
    replaceItems(id, input.items, user, request.applicantId, retainedBefore);
  }
  if (input.imageFileIds !== undefined) {
    replaceRequestImages(id, input.imageFileIds, user, request.applicantId, retainedBefore);
  }
  const at = now();
  db.prepare(
    'UPDATE pc_requests SET title=?,notes=?,team_id=?,procurement_channel=?,cnc_channel=?,updated_at=? WHERE id=?',
  ).run(title, notes, teamId, procurementChannel, cncChannel, at, id);
  logEvent(id, 'edit', user, '', request.applicantId !== user.id, at);
  return { request: detail(user, id) };
}

export function trashRequest(user, id, input = {}) {
  const request = requestHeader(user, id, { allowTrashed: true });
  const check = checkTrashable(user, request);
  if (!check.ok) fail(check.status, check.message);
  const reason = text(input?.reason, '撤销原因', 500);
  const at = now();
  moveRequestToTrashTx(user, request, { trashType: 'withdraw', reason, supersededById: null, at });
  return { request: detail(user, id, { allowTrashed: true }) };
}

export function restoreRequest(user, id, input = {}) {
  const request = requestHeader(user, id, { allowTrashed: true });
  if (!request.trashedAt) fail(409, '该采购单不在回收站中。');
  if (!canManageTrashedRequest(user, request)) fail(403, '当前账号无权恢复该采购单。');
  const trashedMs = Date.parse(request.trashedAt);
  if (Number.isFinite(trashedMs) && Date.now() >= trashedMs + trashRetentionMs) {
    fail(410, '该回收站采购单已超过 30 天保留期，无法恢复。');
  }
  const activeCount = db
    .prepare(`SELECT COUNT(*) AS n FROM pc_items i WHERE i.request_id=? AND ${activeLine}`)
    .get(id).n;
  if (activeCount === 0) {
    fail(409, '该采购单所有明细均已退回并生成修订采购单，无有效物料可恢复，请直接处理对应的修订采购单。');
  }
  const note = text(input?.note, '恢复说明', 500);
  const at = now();
  const activeReplacement =
    request.trashType === 'superseded' && request.supersededById
      ? db.prepare('SELECT id FROM pc_requests WHERE id=? AND trashed_at IS NULL').get(request.supersededById)
      : null;
  const restoredAsDraft = Boolean(activeReplacement && request.state !== 'draft');
  if (restoredAsDraft) {
    clearNonReturnedQuoteLines(id);
    db.prepare(`UPDATE pc_requests
      SET state='draft', order_reference='', tracking_number='', supplier='',
          trashed_at=NULL, trashed_by=NULL, trashed_by_name='', trash_type='', trash_reason='', superseded_by_id=NULL, updated_at=?
      WHERE id=?`).run(at, id);
  } else {
    db.prepare(`UPDATE pc_requests
      SET trashed_at=NULL, trashed_by=NULL, trashed_by_name='', trash_type='', trash_reason='', superseded_by_id=NULL, updated_at=?
      WHERE id=?`).run(at, id);
  }
  const eventNote = restoredAsDraft
    ? note
      ? `${note} · 因替代新单仍在进行中，已恢复为草稿以便核对`
      : '从回收站恢复为草稿（替代新单仍在进行中，避免重复审批）'
    : note || '从回收站恢复采购单';
  logEvent(id, 'restore', user, eventNote, request.applicantId !== user.id, at);
  reconcileSyncedPackages();
  return { request: detail(user, id), restoredAsDraft };
}

function hasLivingRevisionChildren(requestId) {
  return (
    Boolean(
      db
        .prepare(`SELECT 1 FROM pc_quote_lines l
          JOIN pc_items i ON i.id=l.item_id
          JOIN pc_requests child ON child.id=l.revision_id
          WHERE i.request_id=? AND l.revision_id IS NOT NULL AND child.trashed_at IS NULL LIMIT 1`)
        .get(requestId),
    ) ||
    Boolean(
      db
        .prepare(`SELECT 1 FROM pc_item_returns ir
          JOIN pc_requests child ON child.id=ir.revision_id
          WHERE ir.request_id=? AND ir.revision_id IS NOT NULL AND child.trashed_at IS NULL LIMIT 1`)
        .get(requestId),
    )
  );
}

function permanentlyDeleteTrashedRequestTx(requestId) {
  const row = db.prepare('SELECT id, trashed_at AS trashedAt FROM pc_requests WHERE id=?').get(requestId);
  if (!row || !row.trashedAt) return [];
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(requestId)) {
    fail(409, '该采购单已有入库记录，无法彻底删除。');
  }
  if (hasLivingRevisionChildren(requestId)) {
    fail(409, '该采购单关联的修订采购单仍在有效流程中，请先处理或清理对应修订单后再彻底删除原单。');
  }
  const candidateFiles = new Set();
  for (const r of db
    .prepare('SELECT file_id,drawing_file_id,archive_file_id FROM pc_items WHERE request_id=?')
    .all(requestId)) {
    if (r.file_id) candidateFiles.add(r.file_id);
    if (r.drawing_file_id) candidateFiles.add(r.drawing_file_id);
    if (r.archive_file_id) candidateFiles.add(r.archive_file_id);
  }
  for (const r of db
    .prepare('SELECT im.file_id FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id WHERE i.request_id=?')
    .all(requestId)) {
    candidateFiles.add(r.file_id);
  }
  for (const r of db.prepare('SELECT file_id FROM pc_request_images WHERE request_id=?').all(requestId)) {
    candidateFiles.add(r.file_id);
  }
  for (const r of db.prepare('SELECT file_id FROM pc_request_invoices WHERE request_id=?').all(requestId)) {
    candidateFiles.add(r.file_id);
  }
  for (const r of db
    .prepare('SELECT file_id,drawing_file_id FROM pc_revision_history WHERE request_id=?')
    .all(requestId)) {
    if (r.file_id) candidateFiles.add(r.file_id);
    if (r.drawing_file_id) candidateFiles.add(r.drawing_file_id);
  }
  const affectedBatches = db
    .prepare(`SELECT DISTINCT batch_id FROM pc_quote_lines
      WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)`)
    .all(requestId)
    .map((r) => r.batch_id);
  db.prepare('UPDATE pc_quote_lines SET revision_id=NULL WHERE revision_id=?').run(requestId);
  db.prepare('UPDATE pc_item_returns SET revision_id=NULL WHERE revision_id=?').run(requestId);
  db.prepare('UPDATE pc_requests SET superseded_by_id=NULL WHERE superseded_by_id=?').run(requestId);
  db.prepare('DELETE FROM pc_item_returns WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_quote_lines WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)').run(
    requestId,
  );
  for (const batchId of affectedBatches) {
    if (!db.prepare('SELECT 1 FROM pc_quote_lines WHERE batch_id=? LIMIT 1').get(batchId)) {
      db.prepare('DELETE FROM pc_quotes WHERE id=?').run(batchId);
    }
  }
  db.prepare('DELETE FROM pc_revision_history WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_events WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_parcels WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_request_invoices WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_request_images WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_item_images WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)').run(
    requestId,
  );
  db.prepare('DELETE FROM pc_items WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_requests WHERE id=?').run(requestId);

  const orphanIds = [];
  const stillReferenced = db.prepare(fileReferencedSql);
  const deleteFileRow = db.prepare('DELETE FROM pc_files WHERE id=?');
  const queueDelete = db.prepare(
    'INSERT OR IGNORE INTO pc_pending_file_deletes(file_id,created_at) VALUES(?,?)',
  );
  const at = now();
  for (const fid of candidateFiles) {
    if (!stillReferenced.get({ $id: fid })) {
      deleteFileRow.run(fid);
      queueDelete.run(fid, at);
      orphanIds.push(fid);
    }
  }
  reconcileSyncedPackages();
  return orphanIds;
}

export async function deleteTrashedRequest(user, id) {
  const orphanIds = transaction(() => {
    const request = requestHeader(user, id, { allowTrashed: true });
    if (!request.trashedAt) fail(409, '请先将采购单撤销移入回收站，再执行彻底删除。');
    if (!canManageTrashedRequest(user, request)) fail(403, '当前账号无权删除该回收站采购单。');
    return permanentlyDeleteTrashedRequestTx(id);
  });
  await flushPendingFileDeletes(orphanIds);
  return { deleted: true, id };
}

export async function purgeExpiredTrashedRequests(nowMs = Date.now()) {
  const cutoff = new Date(nowMs - trashRetentionMs).toISOString();
  const unreferencedCutoff = new Date(nowMs - unreferencedFileGraceMs).toISOString();
  const { purgedCount, orphanIds } = transaction(() => {
    const expiredRows = db
      .prepare(`SELECT id FROM pc_requests r
        WHERE r.trashed_at IS NOT NULL AND r.trashed_at<=?
          AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.request_id=r.id)
          AND NOT EXISTS (SELECT 1 FROM pc_quote_lines l JOIN pc_items i ON i.id=l.item_id
            JOIN pc_requests child ON child.id=l.revision_id
            WHERE i.request_id=r.id AND l.revision_id IS NOT NULL AND child.trashed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM pc_item_returns ir JOIN pc_requests child ON child.id=ir.revision_id
            WHERE ir.request_id=r.id AND ir.revision_id IS NOT NULL AND child.trashed_at IS NULL)
        ORDER BY r.trashed_at ASC`)
      .all(cutoff);
    const collected = [];
    for (const row of expiredRows) {
      collected.push(...permanentlyDeleteTrashedRequestTx(row.id));
    }
    const staleFiles = db
      .prepare(`SELECT f.id FROM pc_files f
        WHERE f.created_at<=?
          AND NOT EXISTS (SELECT 1 FROM pc_items i WHERE i.file_id=f.id OR i.drawing_file_id=f.id OR i.archive_file_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM pc_item_images im WHERE im.file_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM pc_request_images ri WHERE ri.file_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM pc_request_invoices inv WHERE inv.file_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM pc_revision_history h WHERE h.file_id=f.id OR h.drawing_file_id=f.id)
        LIMIT 500`)
      .all(unreferencedCutoff);
    if (staleFiles.length) {
      const deleteFileRow = db.prepare('DELETE FROM pc_files WHERE id=?');
      const queueDelete = db.prepare(
        'INSERT OR IGNORE INTO pc_pending_file_deletes(file_id,created_at) VALUES(?,?)',
      );
      const at = now();
      for (const f of staleFiles) {
        deleteFileRow.run(f.id);
        queueDelete.run(f.id, at);
        collected.push(f.id);
      }
    }
    return { purgedCount: expiredRows.length, orphanIds: collected };
  });
  await flushPendingFileDeletes(orphanIds);
  return { purgedCount, orphanFileCount: orphanIds.length };
}

export function startProcurementTrashCleanup() {
  purgeExpiredTrashedRequests().catch((error) =>
    console.error('procurement trash cleanup:', error.message),
  );
  const timer = setInterval(() => {
    purgeExpiredTrashedRequests().catch((error) =>
      console.error('procurement trash cleanup:', error.message),
    );
  }, trashCleanupIntervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

const transitions = {
  submit: { from: ['draft', 'rejected'], to: 'submitted', by: 'applicant' },
  approve: { from: ['submitted'], to: 'approved', by: 'lead' },
  reject: { from: ['submitted'], to: 'rejected', by: 'lead' },
  order: { from: ['approved'], to: 'ordered', by: 'buyer' },
  chiefApprove: { from: ['approved'], to: 'ordered', by: 'buyer' },
  chiefReject: { from: ['approved'], to: 'rejected', by: 'buyer' },
  orderReject: { from: ['ordered'], to: 'rejected', by: 'orderReturner' },
  receive: { from: ['ordered'], to: 'received', by: 'applicant' },
  cncApprove: { from: ['approved'], to: 'ordered', by: 'cnc' },
  cncReject: { from: ['approved'], to: 'rejected', by: 'cnc' },
  cncComplete: { from: ['ordered'], to: 'received', by: 'cnc' },
  cncProcessingReject: { from: ['ordered'], to: 'rejected', by: 'cncReturner' },
};

const procurementOnlyActions = new Set([
  'order',
  'chiefApprove',
  'chiefReject',
  'orderReject',
  'receive',
]);
const cncOnlyActions = new Set([
  'cncApprove',
  'cncReject',
  'cncComplete',
  'cncProcessingReject',
]);

function responsible(user, request, role) {
  if (role === 'applicant') return request.applicantId === user.id;
  if (role === 'buyer') return isChief(user);
  if (role === 'cnc') return isCncManager(user);
  if (role === 'lead') return leadsTeam(user.id, request.teamId);
  if (role === 'orderReturner') {
    return isChief(user) || leadsTeam(user.id, request.teamId) || isFullSiteAdmin(user);
  }
  if (role === 'cncReturner') {
    return isCncManager(user) || leadsTeam(user.id, request.teamId) || isFullSiteAdmin(user);
  }
  return myRoles(user).some((a) => a.role === role);
}

export function returnItem(user, id, input) {
  const parent = requestHeader(user, id);
  const isCnc = parent.requestKind === 'cnc';
  if (!['submitted', 'approved', 'ordered'].includes(parent.state)) {
    fail(
      409,
      isCnc
        ? '只有待组长批、待 CNC 负责人批或加工中的 CNC 申请可以单独退回零件。'
        : '只有待组长审批、待采购审批或未下单状态的申请可以单独退回货品。',
    );
  }
  const projectAdmin = isFullSiteAdmin(user);
  let override = false;
  if (parent.state === 'submitted') {
    const isLead = leadsTeam(user.id, parent.teamId);
    override = !isLead;
    if (override && parent.applicantId === user.id) {
      fail(403, '只有本组正式任命的组长可以审核本人的申请。');
    }
    if (override && !user.superAdmin) fail(403, '当前账号无权在此阶段单独退回此货品。');
  } else if (parent.state === 'approved') {
    const handler = isCnc ? isCncManager(user) : isChief(user);
    override = !handler;
    if (override && !user.superAdmin) fail(403, '当前账号无权在此阶段单独退回此货品。');
  } else if (parent.state === 'ordered') {
    const isLead = leadsTeam(user.id, parent.teamId);
    const handler = isCnc ? isCncManager(user) : isChief(user);
    if (!handler && !isLead && !projectAdmin && !user.superAdmin) {
      fail(403, '当前账号无权在此阶段单独退回此货品。');
    }
    override = !handler && !isLead;
    if (
      !isCnc &&
      (db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(id) ||
        parent.orderReference ||
        parent.trackingNumber)
    ) {
      fail(409, '仅「未下单」状态的采购单可单独退回货品；若厂家取消订单，请先移除关联包裹后再退回。');
    }
  }
  const itemId = text(input.itemId, '货品 ID', 64, true);
  const reason = text(input.reason ?? input.note, '单件退回原因', 2000, true);
  const item = db
    .prepare(`SELECT i.*,
      EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') AS quoteReturned,
      EXISTS(SELECT 1 FROM pc_item_returns r WHERE r.item_id=i.id) AS itemReturned
      FROM pc_items i WHERE i.id=? AND i.request_id=?`)
    .get(itemId, id);
  if (!item) fail(404, '找不到这张申请中的货品。');
  if (item.quoteReturned || item.itemReturned) fail(409, '这个货品已经单独退回。');
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE item_id=? LIMIT 1').get(item.id)) {
    fail(409, '这个货品已经拍照入库，无法退回。');
  }
  if (
    !isCnc &&
    db
      .prepare("SELECT 1 FROM pc_quote_lines WHERE item_id=? AND state IN ('pending','issue') LIMIT 1")
      .get(item.id)
  ) {
    fail(409, '这个货品正在铨洲报价核对中，请先在报价批次中处理或撤销送报。');
  }
  const revisionId = randomUUID();
  const revisionItemId = randomUUID();
  const at = now();
  const title = ('修订 · ' + item.name).slice(0, 200);
  const parentChannel = isCnc ? '' : parent.procurementChannel || '';
  const parentCncChannel = isCnc ? parent.cncChannel || '' : '';
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,request_kind,procurement_channel,cnc_channel,created_at,updated_at)
    VALUES(?,?,?,?,?,'rejected',?,?,?,?,?)`).run(
    revisionId,
    title,
    parent.teamId,
    parent.applicantId,
    parent.notes || '',
    parent.requestKind || 'procurement',
    parentChannel,
    parentCncChannel,
    at,
    at,
  );
  db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note)
    SELECT ?,?,0,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note FROM pc_items WHERE id=?`).run(
    revisionItemId,
    revisionId,
    item.id,
  );
  db.prepare(
    'INSERT INTO pc_item_images(item_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_item_images WHERE item_id=? ORDER BY ordinal',
  ).run(revisionItemId, item.id);
  db.prepare(`INSERT INTO pc_item_returns(item_id,request_id,revision_id,reason,source_state,actor_id,actor_name,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(
    item.id,
    id,
    revisionId,
    reason,
    parent.state,
    user.id,
    user.name || user.username,
    at,
  );
  db.prepare('UPDATE pc_requests SET updated_at=? WHERE id=?').run(at, id);
  logEvent(id, 'item_return', user, `${item.name} · ${reason}`, override, at);
  logEvent(revisionId, 'item_return', user, reason, override, at);
  const hasRemaining = db
    .prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`)
    .get(id);
  const hasReceipts = db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id);
  let parentSuperseded = false;
  if (!hasRemaining && !hasReceipts) {
    db.prepare(
      'INSERT OR IGNORE INTO pc_request_images(request_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_request_images WHERE request_id=? ORDER BY ordinal',
    ).run(revisionId, id);
    db.prepare(`UPDATE pc_requests
      SET trashed_at=?, trashed_by=?, trashed_by_name=?, trash_type='superseded', trash_reason='全部货品已单独退回并生成修订单替代', superseded_by_id=?, updated_at=?
      WHERE id=? AND trashed_at IS NULL`).run(
      at,
      user.id,
      user.name || user.username,
      revisionId,
      at,
      id,
    );
    logEvent(
      id,
      'superseded',
      user,
      '全部货品已单独退回并由修订单替代，自动移入回收站',
      parent.applicantId !== user.id,
      at,
    );
    parentSuperseded = true;
    reconcileSyncedPackages();
  } else if (parent.state === 'ordered' && !isCnc && hasReceipts) {
    const remainingUnstocked = db
      .prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine}
        AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.item_id=i.id) LIMIT 1`)
      .get(id);
    if (!remainingUnstocked) {
      db.prepare("UPDATE pc_requests SET state='stocked',updated_at=? WHERE id=?").run(at, id);
      logEvent(id, 'stock', user, '其余有效物料均已入库，本单自动完成入库', false, at);
    }
    reconcileSyncedPackages();
  }
  return {
    request: detail(user, id, { allowTrashed: true }),
    itemReturn: {
      itemId: item.id,
      revisionId,
      reason,
      sourceState: parent.state,
      parentSuperseded,
    },
  };
}

export function withdrawRequest(user, id, input) {
  const request = requestHeader(user, id);
  const isCnc = request.requestKind === 'cnc';
  const isOwner = request.applicantId === user.id;
  if (!isOwner && !user.superAdmin) {
    fail(403, '只有申请人本人可以主动撤回自己的申请。');
  }
  if (['draft', 'rejected'].includes(request.state)) {
    fail(409, '当前申请已处于可编辑状态，请直接点击「编辑申请」。');
  }
  if (!['submitted', 'approved'].includes(request.state)) {
    fail(
      409,
      isCnc
        ? 'CNC 负责人已开始加工，无法主动撤回；如需调整请联系 CNC 负责人或本组组长。'
        : '采购已确认购买，无法主动撤回；如需调整请联系采购负责人或本组组长。',
    );
  }
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id)) {
    fail(409, '该申请已有物料入库，无法撤回。');
  }
  if (!db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id)) {
    fail(409, '该申请单的有效货品均已单独退回，请直接处理对应的修订单。');
  }
  if (
    !isCnc &&
    db
      .prepare(
        "SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? AND q.state IN ('pending','issue') LIMIT 1",
      )
      .get(id)
  ) {
    fail(409, '该采购单有零件正在铨洲报价核对中，请先联系采购撤销报价后再撤回。');
  }
  const note = text(input.note ?? input.reason, '撤回说明', 2000);
  const at = now();
  clearNonReturnedQuoteLines(id);
  const priorLabel =
    request.state === 'approved' ? (isCnc ? '待 CNC 负责人批' : '待采购审批') : '待组长审批';
  const eventNote = note || `在「${priorLabel}」阶段主动撤回为草稿，准备重新修改`;
  db.prepare("UPDATE pc_requests SET state='draft',updated_at=? WHERE id=?").run(at, id);
  cancelPendingNotificationsForRequestTx(id, '申请单已主动撤回为草稿，取消本轮未送达通知。');
  reconcileSyncedPackages();
  logEvent(id, 'withdraw', user, eventNote, !isOwner, at);
  return { request: detail(user, id) };
}

export function addRejectNote(user, id, input) {
  const request = requestHeader(user, id);
  if (request.state !== 'rejected') {
    fail(409, '只有已退回状态的申请单可以补充退回备注。');
  }
  if (!canAddRejectNote(user, request)) {
    fail(403, '只有本组组长、对应负责人或管理员可以在退回单中填写备注。');
  }
  const note = text(input.note ?? input.reason, '退回备注', 2000, true);
  const at = now();
  const isDirectRole =
    leadsTeam(user.id, request.teamId) ||
    (request.requestKind === 'cnc' ? isCncManager(user) : isChief(user));
  db.prepare('UPDATE pc_requests SET updated_at=? WHERE id=?').run(at, id);
  logEvent(id, 'reject_note', user, note, !isDirectRole, at);
  return { request: detail(user, id) };
}

export function addInvoice(user, requestId, input) {
  const request = requestHeader(user, requestId);
  if ((request.requestKind || 'procurement') === 'cnc' || request.procurementChannel !== 'public_account') {
    fail(409, '只有「走公账」分支的采购申请需要上传公账发票。');
  }
  if (!invoiceStates.has(request.state)) {
    fail(409, '请待组长审批通过进入后续流程后再上传公账发票。');
  }
  if (!canManageRequestInvoices(user, request)) {
    fail(403, '当前账号无权为该公账采购单上传发票凭证。');
  }
  const existingCount = db
    .prepare('SELECT COUNT(*) AS n FROM pc_request_invoices WHERE request_id=?')
    .get(requestId).n;
  if (existingCount >= maxInvoicesPerRequest) {
    fail(409, `每张公账采购单最多上传 ${maxInvoicesPerRequest} 份发票凭证。`);
  }
  const fileId = text(input.fileId, '发票附件 ID', 64, true);
  const file = db
    .prepare('SELECT id,owner_id,name,size,mime_type AS mimeType FROM pc_files WHERE id=?')
    .get(fileId);
  if (!file || (file.owner_id !== user.id && !isFullSiteAdmin(user))) {
    fail(404, '找不到可用于本单的发票附件。');
  }
  const ext = extname(file.name).toLowerCase();
  if (!invoiceMimes.has(file.mimeType) || !invoiceExtensions.includes(ext)) {
    fail(400, '发票附件仅支持已校验的 PDF、PNG、JPG、WebP、OFD 或 XML 文件。');
  }
  const boundOtherInvoice = db
    .prepare('SELECT 1 FROM pc_request_invoices WHERE file_id=? LIMIT 1')
    .get(fileId);
  if (boundOtherInvoice) fail(409, '该发票文件已关联到其他记录，请重新上传。');
  const boundOtherDraft =
    db
      .prepare(`SELECT 1 FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id JOIN pc_requests r ON r.id=i.request_id
        WHERE im.file_id=? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`)
      .get(fileId, user.id) ||
    db
      .prepare(`SELECT 1 FROM pc_request_images ri JOIN pc_requests r ON r.id=ri.request_id
        WHERE ri.file_id=? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`)
      .get(fileId, user.id);
  if (boundOtherDraft) fail(409, '此附件已用于其他申请人的草稿。');

  const invoiceNo = text(input.invoiceNo, '发票号码', 80);
  const amountCents = integer(input.amountCents ?? 0, '发票金额（分）', 0, 100_000_000_000);
  const note = text(input.note, '发票备注', 500);
  const id = randomUUID();
  const at = now();
  const uploaderName = user.name || user.username;
  db.prepare(`INSERT INTO pc_request_invoices(id,request_id,file_id,invoice_no,amount_cents,note,uploader_id,uploader_name,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    id,
    requestId,
    fileId,
    invoiceNo,
    amountCents,
    note,
    user.id,
    uploaderName,
    at,
  );
  db.prepare('UPDATE pc_requests SET updated_at=? WHERE id=?').run(at, requestId);
  const summaryParts = [
    file.name,
    invoiceNo ? `发票号 ${invoiceNo}` : '',
    amountCents > 0 ? `¥${(amountCents / 100).toFixed(2)}` : '',
    note,
  ].filter(Boolean);
  const isOverride =
    request.applicantId !== user.id && !leadsTeam(user.id, request.teamId) && !isChief(user);
  logEvent(requestId, 'invoice_add', user, summaryParts.join(' · '), isOverride, at);
  const updatedRequest = detail(user, requestId);
  const savedInvoice = updatedRequest.invoices.find((inv) => inv.id === id) || null;
  return { invoice: savedInvoice, request: updatedRequest };
}

export async function deleteInvoiceAction(user, requestId, invoiceId) {
  const cleanInvoiceId = text(invoiceId, '发票记录 ID', 64, true);
  const { orphanIds, updatedRequest } = transaction(() => {
    const request = requestHeader(user, requestId);
    if ((request.requestKind || 'procurement') === 'cnc' || request.procurementChannel !== 'public_account') {
      fail(409, '该申请单不是走公账分支。');
    }
    if (!invoiceStates.has(request.state)) {
      fail(409, '当前状态不可修改发票凭证。');
    }
    const existing = db
      .prepare(`SELECT inv.id,inv.file_id AS fileId,inv.invoice_no AS invoiceNo,inv.uploader_id AS uploaderId,f.name AS fileName
        FROM pc_request_invoices inv JOIN pc_files f ON f.id=inv.file_id
        WHERE inv.id=? AND inv.request_id=?`)
      .get(cleanInvoiceId, requestId);
    if (!existing) fail(404, '找不到该发票凭证记录。');
    if (!canDeleteInvoiceRow(user, request, existing)) {
      fail(403, '仅上传人、本组组长、采购负责人或管理员可删除该发票凭证。');
    }
    const at = now();
    db.prepare('DELETE FROM pc_request_invoices WHERE id=? AND request_id=?').run(
      cleanInvoiceId,
      requestId,
    );
    db.prepare('UPDATE pc_requests SET updated_at=? WHERE id=?').run(at, requestId);
    const noteParts = [existing.fileName, existing.invoiceNo ? `发票号 ${existing.invoiceNo}` : ''].filter(
      Boolean,
    );
    const isOverride =
      existing.uploaderId !== user.id && !leadsTeam(user.id, request.teamId) && !isChief(user);
    logEvent(requestId, 'invoice_remove', user, noteParts.join(' · '), isOverride, at);
    const orphans = [];
    if (!db.prepare(fileReferencedSql).get({ $id: existing.fileId })) {
      db.prepare('DELETE FROM pc_files WHERE id=?').run(existing.fileId);
      db.prepare('INSERT OR IGNORE INTO pc_pending_file_deletes(file_id,created_at) VALUES(?,?)').run(
        existing.fileId,
        at,
      );
      orphans.push(existing.fileId);
    }
    return { orphanIds: orphans, updatedRequest: detail(user, requestId) };
  });
  await flushPendingFileDeletes(orphanIds);
  return { deleted: true, id: cleanInvoiceId, request: updatedRequest };
}

function hasActiveRequestItem(requestId) {
  return Boolean(
    db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(requestId),
  );
}

function isOrderableQuiet(requestId) {
  const rows = db
    .prepare(`SELECT i.id, ql.state FROM pc_items i ${quoteJoin} WHERE i.request_id=? AND ${activeLine}`)
    .all(requestId);
  return rows.length > 0 && !rows.some((row) => ['pending', 'issue'].includes(row.state));
}

function matchProcurementLeadAutoApprover(requestId, teamId, isCnc, applicantId) {
  if (!hasActiveRequestItem(requestId)) return null;
  if (isCnc ? !manualCncManagers().length : !manualChiefs().length) return null;
  return resolveProcurementLeadAutoApprover({
    teamId,
    requestKind: isCnc ? 'cnc' : 'procurement',
    applicantId,
  });
}

function matchProcurementHandlerAutoApprover(requestId, isCnc) {
  if (isCnc) {
    if (!hasActiveRequestItem(requestId)) return null;
  } else if (!isOrderableQuiet(requestId)) {
    return null;
  }
  return resolveProcurementHandlerAutoApprover({
    requestKind: isCnc ? 'cnc' : 'procurement',
  });
}

export function act(user, id, input, options = {}) {
  const request = requestHeader(user, id);
  const isCnc = request.requestKind === 'cnc';
  const action = input.action;
  if (action === 'returnItem') return returnItem(user, id, input);
  if (action === 'withdraw') return withdrawRequest(user, id, input);
  if (action === 'addRejectNote') return addRejectNote(user, id, input);
  if (action === 'stock') fail(409, '请在入库管理中选择物料并提交验收照片。');
  if (typeof action !== 'string' || !Object.hasOwn(transitions, action)) fail(400, '未知采购操作。');
  if (isCnc && procurementOnlyActions.has(action)) {
    fail(409, 'CNC 加工单请由 CNC 负责人按 CNC 流程审批与加工。');
  }
  if (!isCnc && cncOnlyActions.has(action)) fail(409, '该申请不是 CNC 加工单。');
  const { from, to, by } = transitions[action];
  const override = !responsible(user, request, by);
  if (override && by === 'lead' && request.applicantId === user.id) {
    fail(403, '只有本组正式任命的组长可以审核本人的申请。');
  }
  if (override && !user.superAdmin) {
    const teamDelegate = by === 'applicant' && leadsTeam(user.id, request.teamId);
    const legacyReceipt = action === 'receive' && isFullSiteAdmin(user);
    if (!teamDelegate && !legacyReceipt) fail(403, '当前账号无权对这份申请执行该操作。');
  }
  if (!from.includes(request.state)) fail(409, '申请状态已变化，请刷新后查看。');
  let effectiveTeamId = request.teamId;
  if (action === 'submit') {
    const requested = text(input.teamId ?? request.teamId, '所属组', 64);
    if (override && !user.superAdmin && requested !== request.teamId) {
      fail(403, '代办只能提交原车组的申请。');
    }
    const teamId = applicantTeam(user, requested, true, request.requestKind || 'procurement');
    if (!reviewLeads(teamId).length) {
      fail(409, '请管理员先为该组指定审核组长，再提交申请。');
    }
    if (teamId !== request.teamId) db.prepare('UPDATE pc_requests SET team_id=? WHERE id=?').run(teamId, id);
    effectiveTeamId = teamId;
    if (!isCnc) {
      const nextChannel = Object.hasOwn(input, 'procurementChannel')
        ? normalizeProcurementChannel(input.procurementChannel, {
            requestKind: 'procurement',
            allowEmpty: false,
          })
        : request.procurementChannel || '';
      if (!procurementChannels.includes(nextChannel)) {
        fail(400, '请先选择采购分支（走公司代理或走公账）后再提交组长审批。');
      }
      if (nextChannel !== request.procurementChannel) {
        db.prepare('UPDATE pc_requests SET procurement_channel=? WHERE id=?').run(nextChannel, id);
        request.procurementChannel = nextChannel;
      }
    } else if (Object.hasOwn(input, 'cncChannel')) {
      const nextCncChannel = normalizeCncChannel(input.cncChannel, {
        requestKind: 'cnc',
        allowEmpty: false,
      });
      if (nextCncChannel !== request.cncChannel) {
        db.prepare('UPDATE pc_requests SET cnc_channel=? WHERE id=?').run(nextCncChannel, id);
        request.cncChannel = nextCncChannel;
      }
    }
  }
  if (action === 'approve') {
    if (isCnc) {
      if (!manualCncManagers().length) {
        fail(
          409,
          '请管理员先在「后台管理 → 职务管理」或「负责人设置」指定 CNC 负责人，申请仍在组长待办中。',
        );
      }
    } else if (!manualChiefs().length) {
      fail(409, '请管理员先在「负责人设置」指定采购总负责人，申请仍在组长待办中。');
    }
    if (!db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id)) {
      fail(409, '本单有效货品均已单独退回，无需再审批通过。');
    }
  }
  if (
    action === 'chiefReject' &&
    db.prepare('SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? LIMIT 1').get(id)
  ) {
    fail(409, '有送报历史的申请请在铨洲报价中按零件退回。');
  }
  if (action === 'orderReject') {
    if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id)) {
      fail(409, '该申请已有物料拍照入库，无法退回修改。');
    }
    if (
      db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(id) ||
      request.orderReference ||
      request.trackingNumber
    ) {
      fail(409, '仅「未下单」状态的采购单可退回给申请人；若厂家取消订单，请先移除关联包裹后再退回。');
    }
  }
  if (action === 'cncApprove' || action === 'cncComplete') {
    if (!db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id)) {
      fail(409, '本单有效零件均已单独退回，无需继续流转。');
    }
  }
  if (action === 'cncProcessingReject') {
    if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id)) {
      fail(409, '该 CNC 申请已有零件拍照入库，无法退回修改。');
    }
  }
  const rejected = ['reject', 'chiefReject', 'orderReject', 'cncReject', 'cncProcessingReject'].includes(
    action,
  );
  const note = text(input.note, rejected ? '退回原因' : '操作备注', 2000, rejected);
  const at = now();
  if (action === 'submit' && revisionSource(id)) {
    const fix = text(request.notes, '修复说明', 4000, true);
    const part = detail(user, id).items[0];
    db.prepare(
      'INSERT INTO pc_revision_history(request_id,file_id,drawing_file_id,snapshot,note,created_at) VALUES(?,?,?,?,?,?)',
    ).run(
      id,
      part.fileId,
      part.drawingFileId,
      JSON.stringify({
        quantity: part.quantity,
        category: part.category,
        process: part.process,
        material: part.material,
        spec: part.spec,
        note: part.note || '',
        threads: part.threads,
        plainHoles: part.plainHoles,
      }),
      fix,
      at,
    );
  }
  if (action === 'order' || action === 'chiefApprove') {
    orderable(id);
    const reference = text(input.orderReference, '订单编号', 200, action === 'order');
    const supplier = text(input.supplier, '供应商', 200);
    const tracking = text(input.trackingNumber, '物流单号', 200);
    db.prepare('UPDATE pc_requests SET order_reference=?,supplier=?,tracking_number=? WHERE id=?').run(
      reference,
      supplier,
      tracking,
      id,
    );
    syncRequestOrderParcel(
      id,
      user.id,
      { orderReference: reference, supplier, trackingNumber: tracking, trusted: true },
      at,
    );
  }
  if (action === 'orderReject') {
    clearNonReturnedQuoteLines(id);
    db.prepare("UPDATE pc_requests SET order_reference='',supplier='',tracking_number='' WHERE id=?").run(id);
  }
  if (action === 'receive') {
    syncRequestOrderParcel(id, user.id, { markArrived: true, trusted: true }, at);
  }
  db.prepare('UPDATE pc_requests SET state=?,updated_at=? WHERE id=?').run(to, at, id);
  reconcileSyncedPackages();

  const autoLead =
    action === 'submit' && !options.skipAutoApprove
      ? matchProcurementLeadAutoApprover(id, effectiveTeamId, isCnc, request.applicantId)
      : null;
  const autoHandler =
    (action === 'approve' || (action === 'submit' && autoLead)) && !options.skipAutoApprove
      ? matchProcurementHandlerAutoApprover(id, isCnc)
      : null;

  const notifyOptions =
    action === 'submit' && autoLead
      ? { skipNotify: true }
      : action === 'approve' && autoHandler
        ? { skipHandlerNotify: true, skipApplicantNotify: true }
        : {};
  const eventId = logEvent(id, action, user, note, override, at, notifyOptions);
  if (rejected) {
    cancelPendingNotificationsForRequestTx(id, '申请单已退回修改，取消本轮未送达通知。');
  }
  if (action === 'submit') {
    if (!autoLead) {
      const queued = enqueueSubmissionNotificationsTx({
        requestId: id,
        submitEventId: eventId,
        actor: user,
        submitNote: note,
        supersededTitle: options.supersededTitle || '',
        at,
      });
      if (queued > 0) afterCommitOnce('procurement-notify', kickProcurementNotifications);
    } else if (!isCnc && !autoHandler) {
      const queued = enqueueSubmissionNotificationsTx({
        requestId: id,
        submitEventId: eventId,
        actor: user,
        submitNote: note,
        supersededTitle: options.supersededTitle || '',
        at,
        skipLeadOnly: true,
      });
      if (queued > 0) afterCommitOnce('procurement-notify', kickProcurementNotifications);
    } else if (autoHandler) {
      cancelPendingNotificationsForRequestTx(id, '申请单已通过自动审批完成流转，取消待审提醒。');
    }
  } else if (action === 'approve' && isCnc) {
    if (!autoHandler) {
      const queued = enqueueCncLeadApprovedNotificationsTx({
        requestId: id,
        approveEventId: eventId,
        actor: user,
        approveNote: note,
        at,
      });
      if (queued > 0) afterCommitOnce('procurement-notify', kickProcurementNotifications);
    } else {
      cancelPendingNotificationsForRequestTx(
        id,
        'CNC 加工单已通过自动审批并开始加工，取消待审提醒。',
      );
    }
  } else if ((action === 'chiefApprove' || action === 'cncApprove') && options.isAutoApprove) {
    cancelPendingNotificationsForRequestTx(id, '申请单已通过自动审批，取消待审提醒。');
  }

  if (action === 'submit' && autoLead) {
    const autoLeadNote = formatAutoApprovalNote(
      autoLead.note,
      isCnc ? '已按组长自动审批规则通过 CNC 初审' : '已按组长自动审批规则通过采购初审',
    );
    act(autoLead.user, id, { action: 'approve', note: autoLeadNote }, { isAutoApprove: true });
  } else if (action === 'approve' && autoHandler) {
    const autoHandlerNote = formatAutoApprovalNote(
      autoHandler.note,
      isCnc ? '已按 CNC 负责人自动审批规则通过并开始加工' : '已按采购负责人自动审批规则通过终审',
    );
    act(
      autoHandler.user,
      id,
      { action: isCnc ? 'cncApprove' : 'chiefApprove', note: autoHandlerNote },
      { isAutoApprove: true, skipAutoApprove: true },
    );
  }
  return { request: detail(user, id) };
}

function applyPendingProcurementLead(approver, scopeId, customNote, isCnc) {
  const kind = isCnc ? 'cnc' : 'procurement';
  return transaction(() => {
    const rows =
      scopeId === '*'
        ? db
            .prepare(
              "SELECT id, team_id AS teamId, applicant_id AS applicantId FROM pc_requests WHERE trashed_at IS NULL AND request_kind=? AND state='submitted' ORDER BY created_at ASC, id ASC",
            )
            .all(kind)
        : db
            .prepare(
              "SELECT id, team_id AS teamId, applicant_id AS applicantId FROM pc_requests WHERE trashed_at IS NULL AND request_kind=? AND state='submitted' AND team_id=? ORDER BY created_at ASC, id ASC",
            )
            .all(kind, scopeId);
    let approvedCount = 0;
    let skippedCount = 0;
    const autoNote = formatAutoApprovalNote(
      customNote,
      isCnc ? '已按组长自动审批规则通过 CNC 初审' : '已按组长自动审批规则通过采购初审',
    );
    for (const row of rows) {
      const isLead = leadsTeam(approver.id, row.teamId);
      const isOverride = !isLead;
      if (isOverride && (!approver.superAdmin || row.applicantId === approver.id)) {
        skippedCount++;
        continue;
      }
      if (!hasActiveRequestItem(row.id) || (isCnc ? !manualCncManagers().length : !manualChiefs().length)) {
        skippedCount++;
        continue;
      }
      act(approver, row.id, { action: 'approve', note: autoNote }, { isAutoApprove: true });
      approvedCount++;
    }
    return { approvedCount, skippedCount };
  }, true);
}

function applyPendingProcurementHandler(approver, customNote, isCnc) {
  const kind = isCnc ? 'cnc' : 'procurement';
  return transaction(() => {
    const isFormal = isCnc ? isCncManager(approver) : isChief(approver);
    if (!isFormal && !approver.superAdmin) return { approvedCount: 0, skippedCount: 0 };
    const rows = db
      .prepare(
        "SELECT id FROM pc_requests WHERE trashed_at IS NULL AND request_kind=? AND state='approved' ORDER BY created_at ASC, id ASC",
      )
      .all(kind);
    let approvedCount = 0;
    let skippedCount = 0;
    const autoNote = formatAutoApprovalNote(
      customNote,
      isCnc ? '已按 CNC 负责人自动审批规则通过并开始加工' : '已按采购负责人自动审批规则通过终审',
    );
    for (const row of rows) {
      if (isCnc ? !hasActiveRequestItem(row.id) : !isOrderableQuiet(row.id)) {
        skippedCount++;
        continue;
      }
      act(
        approver,
        row.id,
        { action: isCnc ? 'cncApprove' : 'chiefApprove', note: autoNote },
        { isAutoApprove: true, skipAutoApprove: true },
      );
      approvedCount++;
    }
    return { approvedCount, skippedCount };
  }, true);
}

let autoApprovalRegistered = false;

export function registerProcurementAutoApprovalHandlers() {
  if (autoApprovalRegistered) return;
  autoApprovalRegistered = true;
  registerAutoApprovalHandler('procurement_lead', {
    applyPending: (approver, scopeId, note) =>
      applyPendingProcurementLead(approver, scopeId, note, false),
  });
  registerAutoApprovalHandler('cnc_lead', {
    applyPending: (approver, scopeId, note) =>
      applyPendingProcurementLead(approver, scopeId, note, true),
  });
  registerAutoApprovalHandler('procurement_chief', {
    applyPending: (approver, _scopeId, note) =>
      applyPendingProcurementHandler(approver, note, false),
  });
  registerAutoApprovalHandler('cnc_manager', {
    applyPending: (approver, _scopeId, note) =>
      applyPendingProcurementHandler(approver, note, true),
  });
}
