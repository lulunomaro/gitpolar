import {
  CNC_FLOW_LABELS,
  ORDER_FLOW_STAGES,
  renderBatchNotesSummary,
  renderBatchThumb,
  renderChannelBadges,
  renderCncChannelBadges,
  renderItemProgressCell,
  renderItemSummaryBlock,
  renderVisualThumb
} from './progress.js';

export const PIPELINE_STAGE_DEFS = [
  { key: 'draft', label: '草稿待提交', phase: '审批流转', stepNo: 1 },
  { key: 'submitted', label: '待组长审批', phase: '审批流转', stepNo: 2 },
  { key: 'approved', label: '待采购 / CNC批', phase: '审批流转', stepNo: 3 },
  { key: 'unplaced', label: '未下单', phase: '订单与菜鸟物流', stepNo: 4, shipping: true },
  { key: 'ordered', label: '已下单', phase: '订单与菜鸟物流', stepNo: 5, shipping: true },
  { key: 'pending_shipment', label: '待发货', phase: '订单与菜鸟物流', stepNo: 6, shipping: true },
  { key: 'shipped', label: '已发货', phase: '订单与菜鸟物流', stepNo: 7, shipping: true },
  { key: 'in_transit', label: '运输中', phase: '订单与菜鸟物流', stepNo: 8, shipping: true },
  { key: 'arrived', label: '到货 · 取件码', phase: '订单与菜鸟物流', stepNo: 9, shipping: true },
  { key: 'stocked', label: '已拍照入库', phase: '入库归档', stepNo: 10 },
];

export const CNC_PIPELINE_STAGE_DEFS = [
  { key: 'draft', label: '发起采购', phase: 'CNC 流程', stepNo: 1 },
  { key: 'submitted', label: '组长批', phase: 'CNC 流程', stepNo: 2 },
  { key: 'approved', label: 'CNC负责人批', phase: 'CNC 流程', stepNo: 3 },
  { key: 'machining', label: '加工中', phase: 'CNC 加工', stepNo: 4, shipping: true },
  { key: 'pending_stock', label: '待入库', phase: '入库归档', stepNo: 5, shipping: true },
  { key: 'stocked', label: '已入库', phase: '入库归档', stepNo: 6 },
];

const FLOW_STEP_NODES = [
  ['draft', '提交采购'],
  ['submitted', '组长审批'],
  ['approved', '采购审批'],
  ['ordered', '已下单'],
  ['pending_shipment', '待发货'],
  ['shipped', '已发货'],
  ['in_transit', '运输中'],
  ['arrived', '到货取件'],
  ['stocked', '拍照入库'],
];

const CNC_FLOW_STEP_NODES = [
  ['draft', '发起采购'],
  ['submitted', '组长批'],
  ['approved', 'CNC负责人批'],
  ['machining', '加工中'],
  ['pending_stock', '待入库'],
  ['stocked', '已入库'],
];

function flowStepIndex(row) {
  if (row.requestKind === 'cnc') {
    if (row.state === 'draft') return 0;
    if (row.state === 'rejected') {
      if (row.lastEventAction === 'cncProcessingReject' || row.returnedFrom?.sourceState === 'ordered') return 3;
      if (row.lastEventAction === 'cncReject' || row.returnedFrom?.sourceState === 'approved') return 2;
      return 1;
    }
    if (row.state === 'submitted') return 1;
    if (row.state === 'approved') return 2;
    if (row.state === 'ordered') return 3;
    if (row.state === 'received') return 4;
    if (row.state === 'stocked') return 6;
    return 0;
  }
  if (row.state === 'draft') return 0;
  if (row.state === 'rejected') {
    if (row.lastEventAction === 'orderReject' || row.returnedFrom?.sourceState === 'ordered') return 3;
    if (row.lastEventAction === 'chiefReject' || row.returnedFrom?.sourceState === 'approved') return 2;
    return 1;
  }
  if (row.state === 'submitted') return 1;
  if (row.state === 'approved') return 2;
  if (row.state === 'stocked') return 9;
  const stg = row.logistics?.stage || 'unplaced';
  if (stg === 'unplaced') return 3;
  const stageIdx = ORDER_FLOW_STAGES.findIndex(([k]) => k === stg);
  return 3 + (stageIdx >= 0 ? stageIdx : 0);
}

function stageBadgeClass(stage) {
  if (stage === 'arrived' || stage === 'stocked' || stage === 'pending_stock') return 'green';
  if (stage === 'rejected') return 'red';
  if (stage === 'submitted' || stage === 'pending_shipment' || stage === 'unplaced') return 'amber';
  if (['approved', 'ordered', 'shipped', 'in_transit', 'machining'].includes(stage)) return 'blue';
  return '';
}

function stageDisplayLabel(row) {
  if (row.requestKind === 'cnc') {
    if (row.state === 'draft') return '草稿待提交';
    if (row.state === 'rejected') {
      if (row.lastEventAction === 'item_return' || row.returnedFrom) return '单件退回待修订';
      if (row.lastEventAction === 'cncProcessingReject') return '加工中已退回';
      if (row.lastEventAction === 'cncReject') return 'CNC负责人已退回';
      return '组长批退回';
    }
    if (row.state === 'submitted') return '待组长批';
    if (row.state === 'approved') return '待CNC负责人批';
    if (row.state === 'ordered') return '加工中';
    if (row.state === 'received') return '待入库';
    if (row.state === 'stocked') return '已入库';
  }
  if (row.state === 'draft') return '草稿待提交';
  if (row.state === 'rejected') {
    if (row.lastEventAction === 'item_return' || row.returnedFrom) return '单件退回待修订';
    return row.lastEventAction === 'orderReject' ? '未下单已退回' : '已退回修改';
  }
  if (row.state === 'submitted') return '待组长审批';
  if (row.state === 'approved') return '待采购审批';
  if (row.state === 'stocked') return '已拍照入库';
  const base = row.logistics?.stageLabel || '未下单';
  return row.logistics?.partial ? `${base}（分包进行中）` : base;
}

function renderFunnelOverview(stageCounts, filters, { esc }) {
  const activeStage = filters.stage || '';
  const allCount = filters.hideStocked ? stageCounts.activeTotal : stageCounts.total;
  const isCncOnly = filters.requestKind === 'cnc';
  const defs = isCncOnly ? CNC_PIPELINE_STAGE_DEFS : PIPELINE_STAGE_DEFS;

  const cards = defs.map(def => {
    const count = stageCounts[def.key] || 0;
    const isSelected = activeStage === def.key;
    const isArrivedHighlight = (def.key === 'arrived' || def.key === 'pending_stock') && count > 0;
    const cls = [
      'pc-funnel-node',
      def.shipping ? 'is-shipping' : '',
      isSelected ? 'is-selected' : '',
      isArrivedHighlight ? 'is-arrived-hot' : '',
      count === 0 ? 'is-zero' : '',
    ].filter(Boolean).join(' ');
    return `<button type="button" class="${cls}" data-flow-stage="${esc(def.key)}" aria-pressed="${isSelected}">
      <span class="pc-funnel-step">${String(def.stepNo).padStart(2, '0')} · ${esc(def.phase)}</span>
      <strong class="pc-funnel-num">${count}</strong>
      <span class="pc-funnel-label">${esc(def.label)}</span>
    </button>`;
  }).join('');

  const cncShortcutPills = !isCncOnly && ((stageCounts.machining || 0) > 0 || (stageCounts.pending_stock || 0) > 0)
    ? [
        (stageCounts.machining || 0) > 0 ? `<button type="button" class="btn compact ${activeStage === 'machining' ? 'primary' : ''}" data-flow-stage="machining">CNC 加工中 (${stageCounts.machining})</button>` : '',
        (stageCounts.pending_stock || 0) > 0 ? `<button type="button" class="btn compact ${activeStage === 'pending_stock' ? 'primary' : ''}" data-flow-stage="pending_stock">CNC 待入库 (${stageCounts.pending_stock})</button>` : '',
      ].filter(Boolean).join('')
    : '';

  const rejectedPill = stageCounts.rejected > 0
    ? `<button type="button" class="btn compact ${activeStage === 'rejected' ? 'danger' : ''}" data-flow-stage="rejected">已退回修改 (${stageCounts.rejected})</button>`
    : '';

  return `<section class="panel pc-funnel-panel" aria-label="${isCncOnly ? 'CNC 六阶段流程统计' : '采购总流程阶段统计'}">
    <div class="panel-head">
      <div class="pc-track-Headline">
        <h2>${isCncOnly ? 'CNC 加工六步流程看板' : '全链路总流程看板'}</h2>
      </div>
      <div class="buttons">
        <button type="button" class="btn compact ${!activeStage ? 'primary' : ''}" data-flow-stage="">全部阶段 (${allCount})</button>
        ${cncShortcutPills}
        ${rejectedPill}
      </div>
    </div>
    <div class="pc-funnel-grid${isCncOnly ? ' pc-funnel-grid-6' : ''}">${cards}</div>
  </section>`;
}

function renderArrivedPickupBoard(arrivedPickups, { esc, icon, reqHash }) {
  if (!arrivedPickups.length) return '';
  return `<section class="panel pc-pickup-board" aria-label="菜鸟驿站已到货取件码汇总">
    <div class="panel-head">
      <h2>${icon('truck')}包裹已到菜鸟驿站（${arrivedPickups.length} 件）</h2>
      <a class="btn compact primary" href="/warehouse/#pending">${icon('stock')}前往入库管理拍照</a>
    </div>
    <div class="pc-pickup-board-grid">
      ${arrivedPickups.map(p => `<div class="pc-pickup-ticket">
        <div class="pc-pickup-ticket-top">
          <div class="pc-pickup-code-hero">
            <span class="pc-pickup-tag">取件码</span>
            <strong>${esc(p.pickupCode || '已到站待取')}</strong>
            ${p.pickupCode ? `<button type="button" class="btn compact" data-copy-code="${esc(p.pickupCode)}">复制</button>` : ''}
          </div>
          <span class="badge blue">${esc(p.teamName)}</span>
        </div>
        <div class="pc-pickup-station-line">${icon('tag')}${esc(p.pickupStation || '菜鸟驿站 / 快递点')}${p.trackingNumber ? ` · ${esc(p.carrier ? p.carrier + ' ' : '')}${esc(p.trackingNumber)}` : ''}</div>
        <div class="subline">
          <a href="${esc(reqHash(p.requestId))}"><strong>${esc(p.requestTitle)}</strong></a> · 申请人 ${esc(p.applicantName)}
          ${p.coveredItems?.length ? ` · 含：${esc(p.coveredItems.join('、'))}` : ''}
        </div>
      </div>`).join('')}
    </div>
  </section>`;
}

function renderRequestStepBar(row, { esc }) {
  const idx = flowStepIndex(row);
  const rejected = row.state === 'rejected';
  if (row.requestKind === 'cnc') {
    return `<div class="pc-flow-9bar pc-flow-6bar" role="list" aria-label="CNC 加工流程进度">
      ${CNC_FLOW_STEP_NODES.map(([key, label], i) => {
        let cls = 'pending';
        if (rejected) {
          if (i < idx) cls = 'done';
          else if (i === idx) cls = 'rejected';
        } else if (idx === 6 || i < idx) {
          cls = 'done';
        } else if (i === idx) {
          cls = key === 'pending_stock' ? 'arrived' : 'current';
        }
        return `<div role="listitem" class="pc-flow-9node ${cls}">
          <span class="pc-flow-9dot">${cls === 'done' ? '✓' : i + 1}</span>
          <span class="pc-flow-9txt">${esc(label)}</span>
        </div>`;
      }).join('')}
    </div>`;
  }
  const isUnplaced = (row.state === 'ordered' && (row.logistics?.stage || 'unplaced') === 'unplaced') || (rejected && row.lastEventAction === 'orderReject');
  return `<div class="pc-flow-9bar" role="list" aria-label="本单总流程进度">
    ${FLOW_STEP_NODES.map(([key, baseLabel], i) => {
      const label = i === 3 && isUnplaced ? (rejected ? '未下单退回' : '未下单') : baseLabel;
      let cls = 'pending';
      if (rejected) {
        if (i < idx) cls = 'done';
        else if (i === idx) cls = 'rejected';
      } else if (idx === 9 || i < idx) {
        cls = 'done';
      } else if (i === idx) {
        cls = key === 'arrived' ? 'arrived' : 'current';
      }
      const isShipNode = i >= 3 && i <= 7;
      return `<div role="listitem" class="pc-flow-9node ${cls}${isShipNode ? ' is-ship' : ''}">
        <span class="pc-flow-9dot">${cls === 'done' ? '✓' : i + 1}</span>
        <span class="pc-flow-9txt">${esc(label)}</span>
      </div>`;
    }).join('')}
  </div>`;
}

function renderRequestParcelStrip(row, { esc, icon }) {
  if (row.requestKind === 'cnc') return '';
  const parcels = row.parcels || [];
  if (!parcels.length) {
    if (!['ordered', 'received', 'stocked'].includes(row.state)) return '';
    if (row.state === 'stocked') return '';
    return `<div class="pc-flow-parcel-empty subline">未下单</div>`;
  }
  const itemNameMap = new Map((row.items || []).map(it => [it.id, it.name]));
  return `<div class="pc-flow-parcels">
    ${parcels.map((p, idx) => {
      const covered = p.itemIds?.length
        ? p.itemIds.map(id => itemNameMap.get(id)).filter(Boolean).join('、')
        : '整单物料';
      const isStockedDone = Boolean(p.allStocked || row.state === 'stocked');
      return `<div class="pc-flow-parcel-row" data-stage="${esc(p.stage)}">
        <div class="pc-track-Headline">
          <span class="badge ${stageBadgeClass(p.stage)}">${esc(p.stageLabel)}</span>
          <strong>${esc(p.carrier || p.title || '包裹 #' + (idx + 1))}</strong>
          ${p.trackingNumber ? `<span class="num">${esc(p.trackingNumber)}</span>` : ''}
          ${p.orderReference ? `<span class="subline">订单 ${esc(p.orderReference)}</span>` : ''}
          <span class="subline">关联：${esc(covered)}</span>
        </div>
        <div class="pc-track-Headline">
          ${p.pickupCode && !isStockedDone
            ? `<span class="pc-pickup-pill">取件码 <b>${esc(p.pickupCode)}</b>${p.pickupStation ? ` · ${esc(p.pickupStation)}` : ''}</span>
               <button type="button" class="btn compact" data-copy-code="${esc(p.pickupCode)}">复制取件码</button>`
            : p.pickupStation && !isStockedDone
              ? `<span class="subline">${icon('tag')}${esc(p.pickupStation)}</span>`
              : ''}
          ${p.lastEvent ? `<span class="subline">${esc(p.lastEvent.slice(0, 72))}</span>` : ''}
        </div>
      </div>`;
    }).join('')}
  </div>`;
}

export function renderRequestFlowCard(row, expandedSet, { meta, esc, icon, money, time, badge, reqHash, mayEdit }) {
  const isCnc = row.requestKind === 'cnc';
  const isExpanded = expandedSet.has(row.id);
  const items = row.items || [];
  const activeCount = Number(row.activeItemCount || items.length || 0);
  const stockedCount = Number(row.stockedItemCount || 0);
  const stageText = stageDisplayLabel(row);
  const badgeTone = stageBadgeClass(row.state === 'stocked' ? 'stocked' : row.state === 'rejected' ? 'rejected' : row.flowStage);
  const canEdit = Boolean(mayEdit?.(row));
  const canWithdraw = Boolean(
    meta?.user &&
    !row.trashedAt &&
    ['submitted', 'approved'].includes(row.state) &&
    String(row.applicantId) === String(meta.user.id) &&
    activeCount > 0 &&
    Number(row.quotePendingCount || 0) === 0
  );

  const itemRowsHtml = isExpanded && items.length
    ? `<div class="table-wrap pc-flow-items-drawer"><table>
        <thead><tr><th>${isCnc ? '零件与规格' : '物料与规格'}</th><th>单件备注</th><th>数量${isCnc ? '' : ' / 预算'}</th><th>${isCnc ? 'CNC 六步流程进度' : '单件九节点全流程与取件码'}</th></tr></thead>
        <tbody>${items.map(it => `<tr${it.returnReason || it.quoteState === 'returned' ? ' class="pc-row-returned"' : ''}>
          <td><div class="pc-visual-cell">${renderVisualThumb(it, { esc, parentReq: row })}${renderItemSummaryBlock(it, { esc, badge, titleHtml: `<a class="item-name" href="${esc(reqHash(row.id))}">${esc(it.name)}</a>`, parentReq: row })}</div></td>
          <td class="pc-note-cell">${it.note ? `<div class="pc-note-text" title="${esc(it.note)}">${esc(it.note)}</div>` : '<span class="muted">—</span>'}</td>
          <td class="num"><div><strong>${esc(it.quantity)} ${esc(it.unit)}</strong></div>${isCnc ? '' : `<div class="subline">${it.unitPriceCents ? money(it.unitPriceCents) : '待核价'}</div>`}</td>
          <td>${renderItemProgressCell(it, row, { esc })}</td>
        </tr>`).join('')}</tbody>
      </table></div>`
    : '';

  const cardNotesHtml = renderBatchNotesSummary(row, { esc, maxItems: 3, includeItemNotes: !isExpanded });
  const canGoWarehouse = isCnc ? row.state === 'received' : ['ordered', 'received'].includes(row.state);

  return `<article class="panel pc-flow-card" data-flow-card="${esc(row.id)}">
    <div class="pc-flow-card-head">
      <div class="pc-visual-cell pc-flow-card-title">
        ${renderBatchThumb(row, { esc })}
        <div class="pc-item-rich">
          <div class="pc-track-Headline">
            ${isCnc ? renderCncChannelBadges(row, { esc }) : renderChannelBadges(row, { esc })}
            <a class="item-name" href="${esc(reqHash(row.id))}">${esc(row.title)}</a>
            <span class="badge ${badgeTone}">${esc(stageText)}</span>
            <span class="badge">${esc(row.teamName || '未分组')}</span>
            ${stockedCount > 0 ? `<span class="badge green">已入库 ${stockedCount}/${activeCount}</span>` : `<span class="subline">共 ${activeCount} 项</span>`}
          </div>
          <div class="subline">
            申请人：<strong>${esc(row.applicantName)}</strong>
            · 审核组长：${esc(row.leads?.join('、') || '待指定')}
            ${isCnc
              ? `· CNC负责人：${esc(row.cncManagerName || '待指定')}`
              : `· 采购总负责人：${esc(row.chiefName || '待指定')} · 预算：<strong>${row.totalCents ? money(row.totalCents) : '待核价'}</strong>`}
            · 更新于 ${esc(time(row.updatedAt))}
          </div>
        </div>
      </div>
      <div class="buttons">
        <button type="button" class="btn compact" data-flow-toggle-items="${esc(row.id)}">${isExpanded ? '收起明细' : `展开进度 (${items.length})`}</button>
        ${canEdit ? `<button type="button" class="btn compact primary" data-do="edit-flow-row" data-id="${esc(row.id)}">${icon('file')}编辑申请</button>` : ''}
        ${canWithdraw ? `<button type="button" class="btn compact" data-do="withdraw-flow-row" data-id="${esc(row.id)}" data-title="${esc(row.title)}">${icon('back')}撤回并修改</button>` : ''}
        ${canGoWarehouse ? `<a class="btn compact" href="/warehouse/#pending">${icon('stock')}拍照入库</a>` : ''}
        <a class="btn compact${canEdit ? '' : ' primary'}" href="${esc(reqHash(row.id))}">${isCnc ? '详情 / 审批' : '详情 / 物流包裹'}</a>
      </div>
    </div>
    <div class="pc-flow-card-body">
      ${cardNotesHtml ? `<div class="pc-flow-card-notes${isExpanded ? ' is-expanded' : ''}">${cardNotesHtml}</div>` : ''}
      ${renderRequestStepBar(row, { esc })}
      ${renderRequestParcelStrip(row, { esc, icon })}
      ${itemRowsHtml}
    </div>
  </article>`;
}

function renderFlatItemsView(requests, { esc, money, badge, reqHash }) {
  const flat = [];
  for (const r of requests) {
    for (const it of (r.items || [])) {
      flat.push({ it, parent: r });
    }
  }
  if (!flat.length) {
    return `<div class="panel"><div class="empty"><h2>当前筛选条件下暂无物料明细</h2></div></div>`;
  }
  return `<section class="panel"><div class="table-wrap"><table>
    <thead><tr><th>物料规格与三维预览</th><th>单件备注</th><th>所属采购单 / 申请人</th><th>数量 / 预算</th><th>单件流程追踪</th></tr></thead>
    <tbody>${flat.map(({ it, parent }) => `<tr${it.returnReason || it.quoteState === 'returned' ? ' class="pc-row-returned"' : ''}>
      <td><div class="pc-visual-cell">${renderVisualThumb(it, { esc, parentReq: parent })}${renderItemSummaryBlock(it, { esc, badge, titleHtml: `<a class="item-name" href="${esc(reqHash(parent.id))}">${esc(it.name)}</a>`, parentReq: parent })}</div></td>
      <td class="pc-note-cell">${[
        it.note ? `<div class="pc-note-text" title="${esc(it.note)}">${esc(it.note)}</div>` : '',
        parent.notes ? `<div class="pc-note-req-sub" title="申请备注：${esc(parent.notes)}">申请备注：${esc(parent.notes)}</div>` : '',
      ].filter(Boolean).join('') || '<span class="muted">—</span>'}</td>
      <td>
        <div><a href="${esc(reqHash(parent.id))}"><strong>${esc(parent.title)}</strong></a></div>
        <div class="subline">${renderChannelBadges(parent, { esc })}${esc(parent.teamName)} · ${esc(parent.applicantName)}</div>
      </td>
      <td class="num"><div><strong>${esc(it.quantity)} ${esc(it.unit)}</strong></div><div class="subline">${it.unitPriceCents ? money(it.unitPriceCents) : '待核价'}</div></td>
      <td>${renderItemProgressCell(it, parent, { esc })}</td>
    </tr>`).join('')}</tbody>
  </table></div></section>`;
}

export function renderProgressOverviewPage({
  overview,
  meta,
  filters,
  expandedIds,
  esc,
  icon,
  money,
  time,
  badge,
  option,
  reqHash,
  refreshButton,
  mayEdit,
}) {
  const { stageCounts, arrivedPickups, requests, mcpStatus } = overview;
  const isChiefUser = Boolean(meta.procurementChief);
  const isCncUser = Boolean(meta.cncManager);
  const isCainiaoUser = Boolean(meta.cainiaoManager);
  const isAdmin = Boolean(meta.user?.superAdmin || meta.projectManager);
  const myLeadTeamIds = new Set((meta.myRoles || []).filter(r => r.role === 'lead').map(r => r.teamId));
  const myMemberTeamIds = new Set((meta.myRoles || []).map(r => r.teamId));

  const visibleTeams = (meta.teams || []).filter(t => {
    if (!t.id) return false;
    if (isAdmin || isChiefUser || isCncUser || isCainiaoUser) return true;
    return myLeadTeamIds.has(t.id) || myMemberTeamIds.has(t.id);
  });

  const headerRight = [
    isCainiaoUser ? `<button type="button" class="btn primary" data-do="mcp-sync">${icon('refresh')}同步菜鸟订单与取件码</button>` : '',
    isCainiaoUser && !mcpStatus?.hasSavedSession
      ? `<a class="btn" href="#permissions">${icon('truck')}去扫码登录菜鸟驿站</a>`
      : '',
    refreshButton,
  ].filter(Boolean).join('');

  const teamSelect = visibleTeams.length > 1
    ? `<select name="teamId">
        <option value="">全部可见车组</option>
        ${visibleTeams.map(t => option(t.id, t.name, filters.teamId)).join('')}
      </select>`
    : '';

  const kindSelect = `<select name="requestKind" aria-label="申请类型">
      ${option('', '全部类型（采购 + CNC）', filters.requestKind || '')}
      ${option('procurement', '普通采购', filters.requestKind || '')}
      ${option('cnc', 'CNC 加工', filters.requestKind || '')}
    </select>`;

  const channelSelect = filters.requestKind === 'cnc'
    ? ''
    : `<select name="procurementChannel" aria-label="采购分支">
        ${option('', '全部采购分支', filters.procurementChannel || '')}
        ${option('agency', '走公司代理', filters.procurementChannel || '')}
        ${option('public_account', '走公账', filters.procurementChannel || '')}
        ${option('invoice_pending', '公账 · 待补发票', filters.procurementChannel || '')}
        ${option('invoice_uploaded', '公账 · 已传发票', filters.procurementChannel || '')}
      </select>`;

  const filterBar = `<form id="progress-filter-form" class="panel panel-body pc-flow-filter-bar">
    <label class="search-box pc-flow-search">${icon('search')}<input name="q" type="search" maxlength="200" value="${esc(filters.q || '')}" placeholder="搜索采购单、CNC单、物料名称、发票号、订单号、取件码…"></label>
    ${kindSelect}
    ${channelSelect}
    ${teamSelect}
    <label class="pc-flow-check"><input type="checkbox" name="mine" value="1"${filters.mine ? ' checked' : ''}>仅看我提交的</label>
    <label class="pc-flow-check"><input type="checkbox" name="hideStocked" value="1"${filters.hideStocked ? ' checked' : ''}>隐藏已全部入库</label>
    <div class="pc-flow-mode-switch" role="group" aria-label="进度展示维度">
      <button type="button" class="btn compact ${filters.viewMode !== 'items' ? 'primary' : ''}" data-flow-mode="requests">按申请单总流程</button>
      <button type="button" class="btn compact ${filters.viewMode === 'items' ? 'primary' : ''}" data-flow-mode="items">按单件物料明细</button>
    </div>
    <button class="btn compact" type="submit">查询</button>
    ${(filters.q || filters.teamId || filters.stage || filters.requestKind || filters.procurementChannel || filters.mine || filters.hideStocked)
      ? `<button type="button" class="btn compact" data-do="reset-progress-filters">重置筛选</button>`
      : ''}
  </form>`;

  const listContent = !requests.length
    ? `<div class="panel"><div class="empty">${icon('truck')}<h2>当前阶段暂无记录</h2><div class="actions"><button type="button" class="btn" data-do="reset-progress-filters">显示全部阶段</button><a class="btn primary" href="#submit">${icon('plus')}发起采购</a><a class="btn" href="#cnc">${icon('cube')}发起CNC</a></div></div></div>`
    : filters.viewMode === 'items'
      ? renderFlatItemsView(requests, { esc, money, badge, reqHash })
      : `<div class="stack">${requests.map(r => renderRequestFlowCard(r, expandedIds, { meta, esc, icon, money, time, badge, reqHash, mayEdit })).join('')}</div>`;

  return `<div class="heading">
      <div>
        <h1>采购流程进度</h1>
      </div>
      <div class="actions">${headerRight}</div>
    </div>
    <div class="stack">
      ${renderFunnelOverview(stageCounts, filters, { esc })}
      ${renderArrivedPickupBoard(arrivedPickups, { esc, icon, reqHash })}
      ${filterBar}
      ${listContent}
    </div>`;
}
