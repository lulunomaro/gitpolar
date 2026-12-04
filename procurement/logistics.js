import { ORDER_FLOW_STAGES } from './progress.js';

const carriersList = ['顺丰速运', '圆通速递', '中通快递', '申通快递', '韵达快递', '极兔速递', '京东快递', '中国邮政', '德邦快递', '菜鸟速递', '丹鸟', '跨越速运'];

const carrierKeywordRules = [
  [['顺丰速运', '顺丰快递', '顺丰'], '顺丰速运'],
  [['圆通速递', '圆通快递', '圆通'], '圆通速递'],
  [['中通快递', '中通快运', '中通'], '中通快递'],
  [['申通快递', '申通'], '申通快递'],
  [['韵达快递', '韵达速递', '韵达'], '韵达快递'],
  [['极兔速递', '极兔快递', '极兔'], '极兔速递'],
  [['京东快递', '京东物流', '京东'], '京东快递'],
  [['邮政快递包裹', '中国邮政', 'EMS', '邮政'], '中国邮政'],
  [['德邦快递', '德邦物流', '德邦'], '德邦快递'],
  [['菜鸟速递'], '菜鸟速递'],
  [['丹鸟'], '丹鸟'],
  [['跨越速运'], '跨越速运'],
];

export function canViewLogistics(row, meta) {
  if (!row || !meta?.user) return false;
  if (meta.user.superAdmin || meta.projectManager || meta.procurementChief || meta.cainiaoManager) return true;
  if (String(row.applicantId) === String(meta.user.id)) return true;
  if (meta.myRoles?.some(r => r.role === 'lead' && r.teamId === row.teamId)) return true;
  return false;
}

export function canManageLogistics(row, meta) {
  if (!canViewLogistics(row, meta) || !['ordered', 'received'].includes(row.state)) return false;
  return true;
}

export function parseSmsClientPreview(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  let codeMatch = '';
  const codePatterns = [
    /(?:取件码|提货码|取货码|出库码)[:：\s]*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})/,
    /凭\s*(?:取件码|提货码|取货码)?\s*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})\s*(?:到|前往|至|取|领)/,
    /【菜鸟驿站】.*?凭\s*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})/,
    /(?:驿站|代收|快递柜|丰巢|待取件|货架).*?\b([A-Za-z]?\d{1,3}-\d{1,3}-\d{3,6})\b/,
    /\b([A-Za-z]?\d{1,3}-\d{1,3}-\d{3,6})\b.*?(?:驿站|代收|取件|待取)/,
  ];
  for (const pattern of codePatterns) {
    const m = s.match(pattern)?.[1]?.trim();
    if (m && /\d/.test(m) && m.length >= 3 && m.length <= 24) {
      codeMatch = m;
      break;
    }
  }
  const headingToStation = /(?:发往|寄往|运往|送往)[^，。；\n]{0,20}(?:驿站|代收点|网点)/.test(s);
  const stationMatch = headingToStation && !codeMatch
    ? ''
    : (s.match(/(?:已到|到达|存放在|送至|放入|前往|到)\s*【?([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,34}?(?:菜鸟驿站|妈妈驿站|兔喜生活|丰巢(?:智能柜|快递柜)?|快递柜|代收点|服务站|驿站)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,16}店)?)】?/)?.[1] ||
       s.match(/([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,28}?(?:菜鸟驿站|妈妈驿站|兔喜生活|丰巢智能柜|丰巢快递柜)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,14}店)?)/)?.[1] ||
       (s.includes('【菜鸟驿站】') ? '菜鸟驿站' : ''));
  let carrier = '';
  for (const [keywords, canonical] of carrierKeywordRules) {
    if (keywords.some(k => s.includes(k))) {
      carrier = canonical;
      break;
    }
  }
  const trackingNumber =
    s.match(/(?:运单号|快递单号|单号)[:：\s]*([A-Za-z]{0,4}\d{9,20})/)?.[1]?.toUpperCase() ||
    s.match(/\b((?:SF|YT|ZT|ST|YD|JT|JD|JDVA|JDVB|DB|EMS)\d{9,18})\b/i)?.[1]?.toUpperCase() ||
    '';
  const stage = codeMatch || stationMatch
    ? 'arrived'
    : (headingToStation || /运输中|派送中|发往|离开/.test(s))
      ? 'in_transit'
      : /卖家已发货|已发货|已揽收/.test(s)
        ? 'shipped'
        : /等待卖家发货|待发货/.test(s)
          ? 'pending_shipment'
          : '';
  return {
    pickupCode: codeMatch,
    pickupStation: stationMatch ? stationMatch.replace(/^(?:您的|快件|包裹|快递)+/, '').trim() : '',
    carrier,
    trackingNumber,
    stage,
  };
}

function stageTone(stage) {
  if (stage === 'arrived') return 'green';
  if (stage === 'in_transit' || stage === 'shipped') return 'blue';
  if (stage === 'pending_shipment' || stage === 'unplaced') return 'amber';
  return '';
}

export function renderParcelStageStepper(currentStage, { esc }) {
  const activeIdx = ORDER_FLOW_STAGES.findIndex(([k]) => k === currentStage);
  return `<div class="pc-parcel-steps" role="list" aria-label="包裹发货状态">
    ${ORDER_FLOW_STAGES.map(([key, label], idx) => {
      const cls = idx < activeIdx ? 'done' : idx === activeIdx ? 'current' : '';
      return `<span role="listitem" class="pc-parcel-step ${cls}" data-stage="${esc(key)}"><i></i>${esc(label)}</span>`;
    }).join('')}
  </div>`;
}

function renderParcelEventsDetails(events, { esc }) {
  if (!Array.isArray(events) || events.length === 0) return '';
  return `<details class="pc-parcel-events">
    <summary class="text-btn">查看完整快递轨迹（${events.length} 条）</summary>
    <ol class="pc-parcel-trace-list">
      ${events.map(ev => `<li>${ev.time ? `<span class="muted">${esc(ev.time)}</span> ` : ''}<span>${esc(ev.description)}</span></li>`).join('')}
    </ol>
  </details>`;
}

export function renderRequestLogisticsPanel(row, meta, { esc, icon, time, editingParcelId = '' }) {
  if (!canViewLogistics(row, meta)) return '';
  const showPanel = ['approved', 'ordered', 'received', 'stocked'].includes(row.state) || (row.parcels && row.parcels.length > 0);
  if (!showPanel) return '';

  const canManage = canManageLogistics(row, meta);
  const canUseMcp = Boolean(meta?.cainiaoManager) && ['ordered', 'received'].includes(row.state);
  const parcels = row.parcels || [];
  const itemMap = new Map((row.items || []).map(it => [it.id, it]));
  const activeItems = (row.items || []).filter(it => it.quoteState !== 'returned' && !it.returnReason);

  const headActions = canUseMcp
    ? `<div class="buttons">
        <button type="button" class="btn compact" data-do="mcp-sync-inline">${icon('refresh')}同步最新菜鸟物流</button>
        <a class="btn compact" href="#permissions">菜鸟同步设置</a>
      </div>`
    : '';

  const parcelCards = parcels.length
    ? `<div class="pc-parcel-list">${parcels.map((p, idx) => {
        const isEditing = editingParcelId === p.id;
        const isStockedDone = Boolean(p.allStocked || row.state === 'stocked');
        const coveredNames = p.itemIds.length
          ? p.itemIds.map(id => itemMap.get(id)?.name).filter(Boolean)
          : [];
        const scopeLabel = p.itemIds.length
          ? `关联明细（${p.itemIds.length} 项）：${coveredNames.join('、')}`
          : '整单关联（覆盖本单全部有效物料）';

        const quickStageSelect = canManage
          ? `<label class="pc-stage-quick"><span>状态</span><select data-parcel-quick-stage="${esc(p.id)}" aria-label="切换发货状态">
              ${ORDER_FLOW_STAGES.map(([k, lbl]) => `<option value="${esc(k)}"${k === p.stage ? ' selected' : ''}>${esc(lbl)}</option>`).join('')}
            </select></label>`
          : '';

        const pickupBanner = p.stage === 'arrived' && (p.pickupCode || p.pickupStation)
          ? (isStockedDone
              ? `<div class="pc-parcel-meta"><span class="badge green">已领件拍照入库</span>${p.pickupStation ? `<span>驿站记录：${esc(p.pickupStation)}</span>` : ''}</div>`
              : `<div class="pc-parcel-pickup-box">
                  <div>
                    <span class="pc-pickup-tag">菜鸟驿站已到货</span>
                    ${p.pickupCode ? `<strong class="pc-pickup-code-big">取件码：${esc(p.pickupCode)}</strong>` : '<strong>包裹已到达代收点 / 已签收</strong>'}
                    ${p.pickupStation ? `<span class="pc-pickup-station">📍 ${esc(p.pickupStation)}</span>` : ''}
                  </div>
                  ${p.pickupCode ? `<button type="button" class="btn compact" data-copy-code="${esc(p.pickupCode)}">${icon('copy')}复制取件码</button>` : ''}
                </div>`)
          : '';

        const editForm = isEditing && canManage
          ? renderParcelForm(row, p, activeItems, { esc, icon })
          : '';

        return `<article class="pc-parcel-card" data-stage="${esc(p.stage)}">
          <div class="pc-parcel-head">
            <div class="pc-parcel-title">
              <span class="badge ${stageTone(p.stage)}">${esc(p.stageLabel)}</span>
              <strong>${esc(p.title || p.carrier || `包裹 #${idx + 1}`)}</strong>
              ${p.carrier && p.title ? `<span class="pc-inline-kv">${esc(p.carrier)}</span>` : ''}
              ${p.trackingNumber ? `<span class="pc-inline-kv">运单 ${esc(p.trackingNumber)}</span>` : ''}
              ${p.orderReference ? `<span class="pc-inline-kv">订单 ${esc(p.orderReference)}</span>` : ''}
              ${p.supplier ? `<span class="muted">· ${esc(p.supplier)}</span>` : ''}
            </div>
            <div class="buttons">
              ${quickStageSelect}
              ${canManage ? `<button type="button" class="text-btn" data-do="${isEditing ? 'parcel-cancel-edit' : 'parcel-edit'}" data-parcel-id="${esc(p.id)}">${isEditing ? '取消编辑' : '编辑/补单号'}</button>` : ''}
              ${canManage ? `<button type="button" class="text-btn danger-text" data-do="parcel-delete" data-parcel-id="${esc(p.id)}">移除</button>` : ''}
            </div>
          </div>
          ${renderParcelStageStepper(p.stage, { esc })}
          ${pickupBanner}
          <div class="pc-parcel-meta">
            <span>${esc(scopeLabel)}</span>
            ${p.lastEvent ? `<span>最新动态：${esc(p.lastEvent)}</span>` : ''}
            <span>更新于 ${esc(time(p.updatedAt))}</span>
          </div>
          ${renderParcelEventsDetails(p.events, { esc })}
          ${editForm}
        </article>`;
      }).join('')}</div>`
    : `<p class="muted">${['ordered', 'received'].includes(row.state) ? '当前处于「未下单」状态：下单后菜鸟驿站负责人扫码同步会自动关联本单快递与取件码，也可在下方补充订单号或粘贴取件短信；若厂家不给做，组长或采购负责人可在右侧退回给发起人。' : '采购审批通过后进入「未下单」，下单后自动从菜鸟同步展示「已下单 → 待发货 → 已发货 → 运输中 → 到货（取件码）」。'}</p>`;

  const addSection = canManage
    ? `<details class="pc-parcel-add">
        <summary>${icon('plus')}补充订单号 / 粘贴菜鸟驿站取件短信自动识别</summary>
        ${renderParcelForm(row, null, activeItems, { esc, icon })}
      </details>`
    : '';

  return `<section class="panel pc-logistics-panel" id="logistics-panel">
    <div class="panel-head">
      <h2>${icon('truck')}订单发货与菜鸟驿站物流（${parcels.length} 个包裹）</h2>
      ${headActions}
    </div>
    <div class="panel-body stack">
      ${parcelCards}
      ${addSection}
    </div>
  </section>`;
}

function renderParcelForm(row, parcel, activeItems, { esc, icon }) {
  const p = parcel || { stage: 'ordered', itemIds: [] };
  const selectedIds = new Set(p.itemIds || []);
  const itemCheckboxes = activeItems.length > 1
    ? `<div class="field full">
        <span>此包裹包含的物料（不勾选默认代表整单全部物料）</span>
        <div class="pc-chip-group">
          ${activeItems.map(it => `<label class="pc-chip"><input type="checkbox" name="parcelItemId" value="${esc(it.id)}"${selectedIds.has(it.id) ? ' checked' : ''}><span>${esc(it.name)} ×${esc(it.quantity)}</span></label>`).join('')}
        </div>
      </div>`
    : '';

  return `<form class="pc-parcel-form" data-parcel-form="${esc(parcel?.id || 'new')}" data-request-id="${esc(row.id)}">
    <div class="fields">
      <label class="field full">
        <span>粘贴菜鸟驿站短信 / 物流动态（选填，粘贴后自动提取取件码、驿站、快递公司与运单号）</span>
        <textarea name="smsText" rows="2" maxlength="1000" placeholder="例如：【菜鸟驿站】您的顺丰包裹(SF1528394012345)已到深圳北理莫斯科大学菜鸟驿站，请凭3-2-1048前往取件">${esc('')}</textarea>
      </label>
      <label class="field">
        <span>订单发货状态</span>
        <select name="stage">
          ${ORDER_FLOW_STAGES.map(([k, lbl]) => `<option value="${esc(k)}"${k === p.stage ? ' selected' : ''}>${esc(lbl)}</option>`).join('')}
        </select>
      </label>
      <label class="field">
        <span>取件码（到货时填写或自动同步）</span>
        <input name="pickupCode" maxlength="48" value="${esc(p.pickupCode || '')}" placeholder="如 3-2-1048 / A2-509">
      </label>
      <label class="field">
        <span>菜鸟驿站 / 快递柜位置</span>
        <input name="pickupStation" maxlength="200" value="${esc(p.pickupStation || '')}" placeholder="如 学校生活区菜鸟驿站">
      </label>
      <label class="field">
        <span>快递公司</span>
        <input name="carrier" list="dl-logistics-carriers" maxlength="80" value="${esc(p.carrier || '')}" placeholder="顺丰 / 圆通 / 中通…">
        <datalist id="dl-logistics-carriers">${carriersList.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
      </label>
      <label class="field">
        <span>快递运单号</span>
        <input name="trackingNumber" maxlength="120" value="${esc(p.trackingNumber || '')}" placeholder="如 SF1234567890">
      </label>
      <label class="field">
        <span>电商订单号（淘宝 / 京东 / 立创等）</span>
        <input name="orderReference" maxlength="120" value="${esc(p.orderReference || '')}" placeholder="填订单号后可与菜鸟自动配对">
      </label>
      <label class="field">
        <span>包裹名称 / 拆单备注（选填）</span>
        <input name="title" maxlength="200" value="${esc(p.title || '')}" placeholder="如 第一包：主控芯片与阻容">
      </label>
      <label class="field">
        <span>店铺 / 供应商（选填）</span>
        <input name="supplier" maxlength="120" value="${esc(p.supplier || '')}" placeholder="如 优信电子 / 立创商城">
      </label>
      ${itemCheckboxes}
    </div>
    <div class="form-foot">
      <small>提示：菜鸟驿站负责人扫码登录后会自动全量同步并按订单号、运单号、商品链接匹配；无站内采购记录的包裹将自动隐藏。</small>
      <div class="buttons">
        ${parcel ? `<button type="button" class="btn" data-do="parcel-cancel-edit">取消</button>` : ''}
        <button class="btn primary" type="submit">${icon('check')}${parcel ? '保存包裹更新' : '保存包裹'}</button>
      </div>
    </div>
  </form>`;
}

export function renderQrSessionWidget(qrSession, { esc, icon }) {
  if (!qrSession) return '';
  const providerTitle = qrSession.provider === 'jd'
    ? '京东账号扫码登录'
    : qrSession.provider === 'taobao'
      ? '淘宝账号扫码登录'
      : '菜鸟驿站 / 淘宝账号扫码登录';
  const statusPill = qrSession.status === 'scanned'
    ? '<span class="badge green">已扫描 · 请在手机上确认</span>'
    : qrSession.status === 'expired'
      ? '<span class="badge amber">二维码已过期</span>'
      : qrSession.status === 'authenticated'
        ? '<span class="badge green">登录成功 · 自动全量同步中</span>'
        : '<span class="badge blue">等待手机扫码…</span>';

  return `<div class="pc-qr-card" data-qr-status="${esc(qrSession.status || 'waiting_scan')}">
    ${qrSession.qrDataUrl ? `<div class="pc-qr-img-wrap"><img class="pc-mcp-qr-live" src="${esc(qrSession.qrDataUrl)}" alt="菜鸟驿站扫码登录二维码"></div>` : ''}
    <div class="pc-qr-info">
      <div class="pc-track-Headline"><strong>${esc(providerTitle)}</strong>${statusPill}</div>
      <p class="muted">${esc(qrSession.message || '请使用手机淘宝或菜鸟 App 扫描左侧二维码登录。')}</p>
      <p class="subline">扫码并在手机确认后，服务端会自动在后台全量同步所有快递并匹配站内采购单（无需采购逐件查看，未发起采购的件自动隐藏）。</p>
      <div class="buttons">
        <button type="button" class="btn compact primary" data-do="qr-login-start" data-provider="${esc(qrSession.provider || 'cainiao')}">${icon('refresh')}刷新二维码</button>
        <button type="button" class="btn compact" data-do="qr-login-cancel">关闭二维码</button>
      </div>
    </div>
  </div>`;
}

function renderMatchedExpressRows(packages, { esc, time, reqHash = id => `#request/${encodeURIComponent(id)}` }) {
  return `<div class="table-wrap"><table>
    <thead><tr><th>快递包裹 / 最新物流动态</th><th>对应采购单 / 车组与发起人</th><th>发货状态与驿站取件码</th><th>运单号 / 订单号</th></tr></thead>
    <tbody>${packages.map(pkg => `<tr>
      <td>
        <strong>${esc(pkg.title)}</strong>
        <div class="subline">${[pkg.seller, pkg.lastEvent].filter(Boolean).map(esc).join(' · ')}</div>
        ${pkg.events?.length > 1 ? renderParcelEventsDetails(pkg.events, { esc }) : ''}
      </td>
      <td>
        <div><a href="${esc(reqHash(pkg.requestId))}"><strong>${esc(pkg.requestTitle || '查看采购单')}</strong></a></div>
        <div class="subline">${esc(pkg.teamName || '未分组')} · 发起人 ${esc(pkg.applicantName || '—')}</div>
      </td>
      <td>
        <div class="pc-track-Headline">
          <span class="badge ${stageTone(pkg.stage)}">${esc(pkg.stageLabel)}</span>
          ${pkg.pickupCode && pkg.requestState !== 'stocked' ? `<span class="pc-pickup-pill">取件码 <b>${esc(pkg.pickupCode)}</b></span><button type="button" class="btn compact" data-copy-code="${esc(pkg.pickupCode)}">复制</button>` : ''}
        </div>
        ${pkg.pickupStation ? `<div class="subline">📍 ${esc(pkg.pickupStation)}</div>` : ''}
      </td>
      <td class="num">
        ${pkg.trackingNumber ? `<div><strong>${esc(pkg.carrier ? pkg.carrier + ' ' : '')}${esc(pkg.trackingNumber)}</strong></div>` : ''}
        ${pkg.orderId ? `<div class="subline">订单 ${esc(pkg.orderId)}</div>` : ''}
        <div class="subline">${esc(time(pkg.updatedAt || pkg.syncedAt))}</div>
      </td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

export function renderChiefCainiaoRestrictedPanel({ status = null, cainiaoManagers = [], chiefs = [], esc, icon, time = v => String(v || '') }) {
  const managerList = cainiaoManagers.length ? cainiaoManagers : chiefs;
  const managerText = cainiaoManagers.length ? managerList.map(c => c.name).join('、') : '暂未指定';
  const syncMeta = status
    ? `<div class="subline">当前全站已关联采购快递：<b>${esc(status.packageCount)}</b> 件 · 到货待取：<b>${esc(status.arrivedCount)}</b> 件 · 最近同步：${esc(status.lastSyncedAt ? time(status.lastSyncedAt) : '尚未同步')}（菜鸟中无网站发起记录的包裹已自动隐藏）</div>`
    : '';
  return `<section class="panel" id="cainiao-chief-panel">
    <div class="panel-head">
      <h2>${icon('truck')}菜鸟驿站登录与自动全量同步</h2>
      <div class="buttons">
        ${status?.hasSavedSession ? '<span class="badge green">驿站会话已授权 · 自动同步中</span>' : '<span class="badge amber">仅菜鸟驿站负责人扫码登录</span>'}
        <a class="btn compact primary" href="#progress">${icon('truck')}查看全部采购流程与快递</a>
      </div>
    </div>
    <div class="panel-body stack">
      <p class="muted">菜鸟驿站已与采购负责人解绑独立：菜鸟 / 淘宝 / 京东扫码登录由已任命的「菜鸟驿站负责人」（<strong>${esc(managerText)}</strong>）独立操作；登录后自动全量同步所有快递，无需人工逐件核对。管理员、采购负责人与菜鸟驿站负责人均可直接在「流程进度」查看全队全部已发起采购的快递与取件码。</p>
      ${syncMeta}
    </div>
  </section>`;
}

export function renderChiefCainiaoPanel({ status, qrSession, managerName, chiefName, esc, icon, time }) {
  const displayName = managerName || chiefName || '';
  const authBadge = status.syncInProgress
    ? '<span class="badge blue">正在后台全量同步包裹…</span>'
    : status.hasSavedSession
      ? '<span class="badge green">已授权 · 自动全量同步已开启</span>'
      : '<span class="badge amber">待扫码登录</span>';
  const mcpBadge = status.configured
    ? `<span class="badge">${esc(status.label)}</span>`
    : `<span class="badge amber">短信 / 客户端推送模式</span>`;

  const activeQr = qrSession || status.activeQrSession || null;
  const authSummary = status.lastAuthenticatedAt
    ? `上次扫码授权：${esc(time(status.lastAuthenticatedAt))}`
    : status.hasSavedSession
      ? '已检测到有效登录会话'
      : '尚未登录菜鸟 / 淘宝账号';

  return `<section class="panel" id="cainiao-chief-panel">
    <div class="panel-head">
      <h2>${icon('truck')}菜鸟驿站登录与订单同步${displayName ? ` · ${esc(displayName)}` : ''}</h2>
      <div class="buttons">${authBadge}${mcpBadge}</div>
    </div>
    <div class="panel-body stack">
      <div class="pc-chief-mcp-bar">
        <div class="pc-chief-mcp-meta">
          <p class="muted">菜鸟驿站负责人扫码登录后，系统自动全量同步菜鸟 / 淘宝 / 京东全部包裹并自动关联站内采购单，<strong>无需逐件查看或手动绑定</strong>。发起人可见本人采购进度与快递，组长可见本组，管理员、采购负责人与菜鸟驿站负责人可见全部；菜鸟中有但网站无对应发起记录的包裹将同步后自动隐藏。</p>
          <div class="subline">已关联站内采购包裹：<b>${esc(status.packageCount)}</b> 件 · 到货待取：<b>${esc(status.arrivedCount)}</b> 件 · ${authSummary} · 最近同步：${esc(status.lastSyncedAt ? time(status.lastSyncedAt) : '尚未同步')}</div>
          ${status.lastSyncError ? `<div class="subline">最近同步提示：${esc(status.lastSyncError)}</div>` : ''}
        </div>
        <div class="actions">
          <button type="button" class="btn primary" data-do="qr-login-start" data-provider="cainiao">扫码登录菜鸟 / 淘宝</button>
          <button type="button" class="btn" data-do="qr-login-start" data-provider="jd">扫码登录京东</button>
          <button type="button" class="btn" data-do="mcp-sync">${icon('refresh')}立即全量同步</button>
          <a class="btn" href="#progress">查看流程与快递进度</a>
        </div>
      </div>
      <div id="cainiao-qr-slot">${activeQr ? renderQrSessionWidget(activeQr, { esc, icon }) : ''}</div>
      <form id="mcp-sms-ingest-form" class="pc-sms-bar">
        <input name="smsText" maxlength="500" required placeholder="快捷录入：粘贴【菜鸟驿站】取件短信（自动识别取件码、驿站、运单号并匹配站内采购单，无对应采购单自动隐藏）">
        <button class="btn" type="submit">${icon('plus')}解析短信同步</button>
      </form>
    </div>
  </section>`;
}

export function renderCainiaoMcpPage({ status, packages, meta, loginResult, qrSession, esc, icon, time }) {
  const isCainiaoUser = Boolean(meta?.cainiaoManager);
  const isChiefUser = Boolean(meta?.procurementChief);
  const isAdmin = Boolean(meta?.user?.superAdmin || meta?.projectManager);
  const isLead = Boolean(meta?.myRoles?.some(r => r.role === 'lead'));
  const scopeHint = isAdmin || isChiefUser || isCainiaoUser
    ? '当前权限：管理员 / 采购负责人 / 菜鸟驿站负责人 · 显示全部已关联站内采购单的快递（无站内发起记录的包裹已自动隐藏）'
    : isLead
      ? '当前权限：车组组长 · 显示本组内及本人发起采购的快递信息'
      : '当前权限：采购发起人 · 显示本人发起采购的快递信息';

  const activeQr = isCainiaoUser
    ? (qrSession || status?.activeQrSession || (loginResult?.qrDataUrl ? loginResult : null))
    : null;

  const chiefSyncPanel = isCainiaoUser && status
    ? `<section class="panel">
        <div class="panel-head">
          <h2>${icon('truck')}菜鸟驿站账号扫码登录与自动全量同步</h2>
          <span class="badge ${status.hasSavedSession ? 'green' : 'blue'}">${status.hasSavedSession ? '已授权 · 自动同步开启' : '待扫码授权'}</span>
        </div>
        <div class="panel-body stack">
          <div class="subline">已关联采购快递：<b>${esc(status.packageCount)}</b> 件 · 到站待取：<b>${esc(status.arrivedCount)}</b> 件 · 最近同步：${esc(status.lastSyncedAt ? time(status.lastSyncedAt) : '尚未同步')}</div>
          <div id="cainiao-qr-slot">${activeQr ? renderQrSessionWidget(activeQr, { esc, icon }) : ''}</div>
          <form id="mcp-sms-ingest-form" class="pc-sms-bar">
            <input name="smsText" maxlength="500" required placeholder="快捷录入：直接粘贴【菜鸟驿站】取件短信（自动匹配对应采购单，无对应发起记录自动隐藏）">
            <button class="btn" type="submit">${icon('plus')}解析短信同步</button>
          </form>
        </div>
      </section>`
    : '';

  const pkgList = packages.length
    ? renderMatchedExpressRows(packages, { esc, time })
    : `<div class="empty">${icon('truck')}<h2>当前范围内暂无已关联的采购快递</h2><p>菜鸟驿站负责人扫码登录菜鸟后会自动全量同步并匹配已发起采购单；菜鸟中存在但网站上无对应发起记录的包裹已自动隐藏。</p></div>`;

  const topActions = isCainiaoUser
    ? `<div class="actions">
        <button type="button" class="btn primary" data-do="qr-login-start" data-provider="cainiao">扫码登录菜鸟 / 淘宝</button>
        <button type="button" class="btn" data-do="qr-login-start" data-provider="jd">扫码登录京东</button>
        <button type="button" class="btn" data-do="mcp-sync">${icon('refresh')}立即全量同步</button>
      </div>`
    : `<div class="actions"><a class="btn primary" href="#progress">${icon('truck')}前往流程进度看板</a></div>`;

  return `<div class="breadcrumb"><a href="#progress">${icon('back')} 返回采购流程进度</a></div>
    <div class="heading">
      <div>
        <h1>采购快递同步汇总</h1>
        <p>${esc(scopeHint)}</p>
      </div>
      ${topActions}
    </div>
    <div class="stack">
      ${chiefSyncPanel}
      <section class="panel">
        <div class="panel-head"><h2>${icon('list')}已匹配采购快递列表（${packages.length}）</h2><span class="muted">自动关联站内采购单</span></div>
        ${pkgList}
      </section>
    </div>`;
}
