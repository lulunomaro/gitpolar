import { createHash, randomUUID } from 'node:crypto';
import { itemCategory } from './procurement-categories.mjs';
import { activeLine, itemReturnFields, itemReturnJoin, quoteFields, quoteJoin } from './procurement-quotes.mjs';
import { fail } from './auth.mjs';
import { db, getUser, now } from './store.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';
import { safeJsonParse } from './core/json.mjs';
import { ensureColumn, runMigrationOnce } from './core/migrations.mjs';
import { isProjectManagerDuty } from './org-duties.mjs';
import { createNotification } from './notifications.mjs';
import {
  callCainiaoMcpTool,
  launchInteractiveLoginIfAvailable,
  readLoginScreenshot,
  resolveMcpRuntime
} from './cainiao-mcp-client.mjs';
import {
  closeWebQrSession,
  getActiveQrSummary,
  pollWebQrLogin,
  readSavedAuthMetaSync,
  startWebQrLogin
} from './cainiao-web-login.mjs';

export const logisticsStages = ['ordered', 'pending_shipment', 'shipped', 'in_transit', 'arrived'];

export const logisticsStageLabels = {
  unplaced: '未下单',
  ordered: '已下单',
  pending_shipment: '待发货',
  shipped: '已发货',
  in_transit: '运输中',
  arrived: '到货',
};

const stageRank = {
  ordered: 0,
  pending_shipment: 1,
  shipped: 2,
  in_transit: 3,
  arrived: 4,
};

const carrierNames = [
  '顺丰速运', '顺丰快递', '顺丰',
  '中通快递', '中通快运', '中通',
  '圆通速递', '圆通快递', '圆通',
  '申通快递', '申通',
  '韵达快递', '韵达速递', '韵达',
  '极兔速递', '极兔快递', '极兔',
  '邮政快递包裹', '中国邮政', 'EMS', '邮政',
  '京东快递', '京东物流', '京东',
  '德邦快递', '德邦物流', '德邦',
  '菜鸟速递', '丹鸟', '跨越速运',
];

const genericItemNames = new Set([
  '螺钉', '螺丝', '螺母', '垫圈', '垫片', '铜柱', '内六角螺钉', '机米螺丝',
  '电阻', '贴片电阻', '电容', '贴片电容', '电感', '二极管', '三极管',
  '排针', '排母', '端子', '接插件', '连接器', '线材', '硅胶线', '导线', '电源线',
  '标准件', '加工件', '定制件', '零件', '配件', '耗材', '材料', '辅料', '测试', '样品', '其他',
]);

db.exec(`
  CREATE TABLE IF NOT EXISTS pc_mcp_packages (
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source TEXT NOT NULL,
    order_id TEXT NOT NULL DEFAULT '',
    tracking_number TEXT NOT NULL DEFAULT '',
    carrier TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    seller TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL CHECK(stage IN ('ordered','pending_shipment','shipped','in_transit','arrived')),
    pickup_code TEXT NOT NULL DEFAULT '',
    pickup_station TEXT NOT NULL DEFAULT '',
    last_event TEXT NOT NULL DEFAULT '',
    events_json TEXT NOT NULL DEFAULT '[]',
    item_titles_json TEXT NOT NULL DEFAULT '[]',
    platform_item_ids_json TEXT NOT NULL DEFAULT '[]',
    closed INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY(owner_id, id)
  );
  CREATE INDEX IF NOT EXISTS pc_mcp_packages_owner ON pc_mcp_packages(owner_id, synced_at DESC);

  CREATE TABLE IF NOT EXISTS pc_parcels (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
    mcp_owner_id INTEGER,
    mcp_package_id TEXT,
    order_reference TEXT NOT NULL DEFAULT '',
    tracking_number TEXT NOT NULL DEFAULT '',
    carrier TEXT NOT NULL DEFAULT '',
    supplier TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL CHECK(stage IN ('ordered','pending_shipment','shipped','in_transit','arrived')),
    pickup_code TEXT NOT NULL DEFAULT '',
    pickup_station TEXT NOT NULL DEFAULT '',
    last_event TEXT NOT NULL DEFAULT '',
    events_json TEXT NOT NULL DEFAULT '[]',
    trusted_match INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pc_parcels_request ON pc_parcels(request_id, created_at);
  CREATE INDEX IF NOT EXISTS pc_parcels_tracking ON pc_parcels(tracking_number) WHERE tracking_number <> '';
  CREATE INDEX IF NOT EXISTS pc_parcels_order_ref ON pc_parcels(order_reference) WHERE order_reference <> '';

  CREATE TABLE IF NOT EXISTS pc_parcel_items (
    parcel_id TEXT NOT NULL REFERENCES pc_parcels(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES pc_items(id) ON DELETE CASCADE,
    PRIMARY KEY(parcel_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS pc_parcel_items_item ON pc_parcel_items(item_id);
`);

ensureColumn('pc_mcp_packages', 'hidden', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('pc_mcp_packages', 'item_titles_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('pc_mcp_packages', 'platform_item_ids_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('pc_mcp_packages', 'closed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('pc_parcels', 'trusted_match', 'INTEGER NOT NULL DEFAULT 0');

// 为已有由采购负责人、菜鸟驿站负责人或管理员创建的包裹补齐可信匹配标记（仅版本化执行一次）
runMigrationOnce('pc_parcels_trusted_match_v1', () => {
  db.exec(`
    UPDATE pc_parcels SET trusted_match = 1
    WHERE trusted_match = 0 AND (
      mcp_package_id IS NOT NULL
      OR created_by IN (SELECT user_id FROM pc_effective_chiefs)
      OR created_by IN (SELECT user_id FROM pc_cainiao_managers)
      OR created_by IN (SELECT id FROM users WHERE role = 'admin')
    )
  `);
});

export function isAdminUser(user) {
  return Boolean(user && (isProjectManagerDuty(user) || isFullSiteAdmin(user)));
}

function cleanText(value, label, limit, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string' && typeof value !== 'number') fail(400, `${label}须为文本。`);
  const result = String(value).trim();
  if (result.length > limit || (required && !result) || result.includes('\0')) fail(400, `${label}无效。`);
  return result;
}

export function extractPlatformItemIdsFromText(rawText) {
  const s = String(rawText ?? '').trim();
  if (!s) return [];
  const found = new Set();
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host.includes('taobao.com') || host.includes('tmall.com')) {
      const id = u.searchParams.get('id') || u.searchParams.get('item_id') || u.searchParams.get('itemId');
      if (id && /^\d{6,24}$/.test(id)) found.add(`tb:${id}`);
    } else if (host.includes('jd.com') || host.includes('3.cn')) {
      const m = u.pathname.match(/\/(\d{5,20})\.html/i) || s.match(/sku=(\d{5,20})/i);
      if (m?.[1]) found.add(`jd:${m[1]}`);
    } else if (host.includes('1688.com')) {
      const m = u.pathname.match(/\/offer\/(\d{6,24})\.html/i);
      if (m?.[1]) found.add(`1688:${m[1]}`);
    } else if (host.includes('szlcsc.com')) {
      const cCode = s.match(/\b(C\d{4,12})\b/i)?.[1];
      if (cCode) found.add(`lcsc:${cCode.toUpperCase()}`);
      const m = u.pathname.match(/\/(\d{4,16})\.html/i);
      if (m?.[1]) found.add(`lcsc-id:${m[1]}`);
    }
  } catch {
    // 非完整 URL 时继续做编号提取
  }
  for (const m of s.matchAll(/\b(C\d{5,12})\b/gi)) {
    found.add(`lcsc:${m[1].toUpperCase()}`);
  }
  return [...found];
}

function splitReferenceTokens(raw) {
  const s = String(raw ?? '')
    .replace(/(?:订单号|订单编号|运单号|快递单号|物流单号|单号)[:：\s]*/g, ' ')
    .trim();
  if (!s) return [];
  return [...new Set(
    s.split(/[,，;；|/\\\s]+/)
      .map(tok => tok.trim())
      .filter(tok => tok.length >= 4)
  )];
}

function isGenericPackageTitle(title) {
  const t = String(title ?? '').trim();
  if (!t) return true;
  if (/^(?:unknown package|菜鸟包裹|淘宝采购包裹|菜鸟驿站短信包裹)$/i.test(t)) return true;
  if (/^(?:包裹|订单|淘宝订单|快递包裹)\s*[A-Za-z0-9_-]*$/i.test(t)) return true;
  for (const c of carrierNames) {
    if (t === c || new RegExp(`^${c}\\s*[A-Za-z0-9_-]*$`, 'i').test(t) || t.endsWith('包裹）')) {
      if (/包裹/.test(t) || /^[A-Za-z0-9\s\u4e00-\u9fa5]{2,8}\s+[A-Za-z0-9]{8,}$/.test(t)) return true;
    }
  }
  return false;
}

function normalizeMatchKey(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[\s\-_·•()（）【】\[\]{}<>《》"'“”‘’、，,。.:：;；/\\+*×]+/g, '');
}

function isMeaningfulItemName(rawName) {
  const trimmed = String(rawName ?? '').trim();
  if (!trimmed || genericItemNames.has(trimmed)) return false;
  const norm = normalizeMatchKey(trimmed);
  if (norm.length < 4) return false;
  if (genericItemNames.has(norm)) return false;
  return true;
}

export function extractPickupFromText(rawText) {
  const s = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return { pickupCode: '', pickupStation: '', carrier: '', trackingNumber: '', stage: null };

  let pickupCode = '';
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
      pickupCode = m;
      break;
    }
  }

  const headingToStation = /(?:发往|寄往|运往|送往)[^，。；\n]{0,20}(?:驿站|代收点|网点)/.test(s);
  let pickupStation = '';
  if (!headingToStation || pickupCode) {
    const stationPatterns = [
      /(?:已到|到达|存放在|送至|放入|前往|到)\s*【?([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,34}?(?:菜鸟驿站|妈妈驿站|兔喜生活|兔喜快递超市|丰巢(?:智能柜|快递柜)?|快递柜|代收点|服务站|驿站)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,16}店)?)】?/,
      /([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,28}?(?:菜鸟驿站|妈妈驿站|兔喜生活|丰巢智能柜|丰巢快递柜)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,14}店)?)/,
    ];
    for (const pattern of stationPatterns) {
      const m = s.match(pattern)?.[1]?.trim();
      if (m) {
        pickupStation = m.replace(/^(?:您的|快件|包裹|快递)+/, '').trim();
        break;
      }
    }
    if (!pickupStation && s.includes('【菜鸟驿站】')) pickupStation = '菜鸟驿站';
  }

  let carrier = '';
  for (const c of carrierNames) {
    if (s.includes(c)) { carrier = c; break; }
  }

  const waybill =
    s.match(/(?:运单号|快递单号|单号)[:：\s]*([A-Za-z]{0,4}\d{9,20})/)?.[1] ||
    s.match(/\b((?:SF|YT|ZT|ST|YD|JT|JD|JDVA|JDVB|DB|EMS)\d{9,18})\b/i)?.[1] ||
    '';

  const stage = inferLogisticsStage(s, pickupCode);
  return {
    pickupCode,
    pickupStation,
    carrier,
    trackingNumber: waybill ? waybill.toUpperCase() : '',
    stage,
  };
}

export function inferLogisticsStage(rawText, pickupCode = '', fallback = 'ordered') {
  if (pickupCode) return 'arrived';
  const s = String(rawText ?? '').trim().toLowerCase();
  if (!s) return fallback;

  const headingToStation = /(?:发往|寄往|运往|送往)[^，。；\n]{0,20}(?:驿站|代收点|网点)/.test(s);
  if (
    !headingToStation &&
    (['待取件', '请凭', '取件码', '提货码', '已代收', '驿站代收', '已到达驿站', '已到驿站', '已存放', '快件已存放在', '已投递', '已签收', '已收货', '已取件', '交易成功', 'delivered', 'arrived'].some(k => s.includes(k)) ||
      /(?:已到|到达)[^，。；\n]{0,24}(?:菜鸟驿站|驿站|丰巢|快递柜|代收点)/.test(s))
  ) {
    return 'arrived';
  }
  if (['运输中', '派送中', '正在派送', '正在为您派件', '快件已发车', '离开', '发往', '转运中心', '分拨中心', '到达【', '快件已到达', 'in_transit', 'out_for_delivery'].some(k => s.includes(k))) {
    return 'in_transit';
  }
  if (['卖家已发货', '已发货', '已揽收', '揽收成功', '包裹正在等待揽收', '快递员已揽件', 'shipped'].some(k => s.includes(k))) {
    return 'shipped';
  }
  if (['等待卖家发货', '待发货', '仓库处理中', '正在出库', '备货中', '待出库', 'pending_shipment'].some(k => s.includes(k))) {
    return 'pending_shipment';
  }
  if (['买家已付款', '等待买家付款', '已下单', 'ordered'].some(k => s.includes(k))) {
    return 'ordered';
  }
  return fallback;
}

function normalizeMcpPackageInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const source = ['cainiao', 'taobao', 'jd', 'manual'].includes(raw.source) ? raw.source : 'cainiao';
  const orderId = cleanText(raw.orderId || raw.order_id, '订单号', 120);
  const trackingNumber = cleanText(raw.trackingNumber || raw.tracking_number, '运单号', 120);
  const title = cleanText(raw.title, '包裹标题', 300) || (trackingNumber ? `包裹 ${trackingNumber}` : orderId ? `订单 ${orderId}` : '菜鸟包裹');
  const seller = cleanText(raw.seller, '商家', 200);
  const lastEvent = cleanText(raw.lastEvent || raw.last_event, '最新轨迹', 1000);
  const events = Array.isArray(raw.events)
    ? raw.events.slice(0, 50).map(ev => ({
        time: cleanText(ev?.time, '时间', 80),
        description: cleanText(ev?.description, '轨迹', 500),
      })).filter(ev => ev.description)
    : [];
  const itemTitles = Array.isArray(raw.itemTitles || raw.item_titles)
    ? (raw.itemTitles || raw.item_titles).slice(0, 30).map(t => cleanText(t, '商品标题', 300)).filter(Boolean)
    : [];
  const rawPlatformIds = Array.isArray(raw.platformItemIds || raw.platform_item_ids)
    ? (raw.platformItemIds || raw.platform_item_ids).slice(0, 40).map(t => cleanText(t, '商品编号', 80)).filter(Boolean)
    : [];
  if (raw.packageUrl) {
    for (const pid of extractPlatformItemIdsFromText(raw.packageUrl)) {
      if (!rawPlatformIds.includes(pid)) rawPlatformIds.push(pid);
    }
  }

  const combined = [lastEvent, raw.status, ...events.map(e => e.description)].filter(Boolean).join(' ');
  const parsed = extractPickupFromText(combined);
  const pickupCode = cleanText(raw.pickupCode || raw.pickup_code || parsed.pickupCode, '取件码', 48);
  const pickupStation = cleanText(raw.pickupStation || raw.pickup_station || parsed.pickupStation, '菜鸟驿站', 200);
  const carrier = cleanText(raw.carrier || parsed.carrier, '快递公司', 80);
  const finalTracking = trackingNumber || parsed.trackingNumber;
  const closed = Boolean(raw.closed || (/交易关闭|已取消|订单关闭/.test(combined) && !finalTracking && !pickupCode));
  const fallbackStage = raw.status === 'delivered'
    ? 'arrived'
    : raw.status === 'in_transit' || raw.status === 'out_for_delivery'
      ? 'in_transit'
      : raw.status === 'pending_shipment'
        ? 'pending_shipment'
        : 'ordered';
  const stage = logisticsStages.includes(raw.stage)
    ? raw.stage
    : inferLogisticsStage(combined, pickupCode, fallbackStage);

  const rawId = cleanText(raw.id, '包裹 ID', 160);
  const seed = [orderId, finalTracking, pickupCode, pickupStation, title, lastEvent].join(':');
  const id = rawId || `${source}-${createHash('sha1').update(seed).digest('hex').slice(0, 12)}`;
  const updatedAt = cleanText(raw.lastUpdatedAt || raw.updatedAt || raw.deliveredAt, '更新时间', 80) || now();

  return {
    id,
    source,
    orderId,
    trackingNumber: finalTracking,
    carrier,
    title,
    seller,
    stage,
    pickupCode,
    pickupStation,
    lastEvent,
    eventsJson: JSON.stringify(events),
    itemTitlesJson: JSON.stringify(itemTitles),
    platformItemIdsJson: JSON.stringify([...new Set(rawPlatformIds)]),
    closed: closed ? 1 : 0,
    updatedAt,
  };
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

      const at = now();

      const notifyParcelProgress = (requestId, parcelId, nextStage, pkgObj, { fallbackCarrier = '', fallbackTracking = '', gotNewPickup = false, stageAdvanced = false } = {}) => {
        if (!stageAdvanced && !gotNewPickup) return;
        const parentReq = reqById.get(requestId);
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
          at,
        });
      };

      for (const pkg of packages) {
        const currentParcels = db.prepare(`
          SELECT * FROM pc_parcels WHERE request_id IN (${reqPlaceholders}) ORDER BY created_at, rowid
        `).all(...reqIds);
        const trustedParcels = currentParcels.filter(p => Number(p.trusted_match) === 1 || p.mcp_package_id != null);

        // 1. 已明确绑定该 MCP 包裹 ID 的业务包裹
        let targets = currentParcels.filter(p => p.mcp_owner_id === pkg.owner_id && p.mcp_package_id === pkg.id);

        // 2. 可信运单号精确匹配（支持跨采购负责人同步，以及淘宝已发货 -> 菜鸟到站取件码自动升级）
        if (!targets.length && pkg.tracking_number) {
          const waybillLower = pkg.tracking_number.toLowerCase();
          targets = trustedParcels.filter(p =>
            p.tracking_number && p.tracking_number.toLowerCase() === waybillLower
          );
          if (!targets.length) {
            const matchingReqs = candidateReqs.filter(r =>
              splitReferenceTokens(r.tracking_number).some(tok => tok.toLowerCase() === waybillLower) &&
              !currentParcels.some(p => p.request_id === r.id && p.tracking_number && p.tracking_number.toLowerCase() === waybillLower)
            );
            for (const r of matchingReqs) {
              const newId = randomUUID();
              const parcelTitle = isGenericPackageTitle(pkg.title) ? '' : pkg.title;
              insertParcelStmt.run(
                newId, r.id, pkg.owner_id, pkg.id,
                pkg.order_id || r.order_reference, pkg.tracking_number,
                pkg.carrier, pkg.seller || r.supplier, parcelTitle, pkg.stage,
                pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
                pkg.owner_id, at, at
              );
              notifyParcelProgress(r.id, newId, pkg.stage, pkg, {
                fallbackTracking: r.tracking_number,
                gotNewPickup: Boolean(pkg.pickup_code),
                stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
              });
              matchedParcels++;
            }
            if (matchingReqs.length) continue;
          }
        }

        // 3. 可信订单号匹配（支持纯订单占位原地升级为真实运单，以及同订单多运单/多取件码自动拆包）
        if (!targets.length && pkg.order_id) {
          const sameOrderParcels = trustedParcels.filter(p =>
            splitReferenceTokens(p.order_reference).includes(pkg.order_id)
          );
          const placeholder = sameOrderParcels.find(p => !p.tracking_number && !p.pickup_code);
          if (placeholder) {
            targets = [placeholder];
          } else if (sameOrderParcels.length > 0 && (pkg.tracking_number || pkg.pickup_code)) {
            const alreadyRepresented = pkg.tracking_number
              ? sameOrderParcels.some(p => p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
              : sameOrderParcels.some(p => p.pickup_code === pkg.pickup_code && (p.pickup_station || '') === (pkg.pickup_station || ''));
            if (!alreadyRepresented) {
              const targetReqId = sameOrderParcels[0].request_id;
              const newId = randomUUID();
              insertParcelStmt.run(
                newId, targetReqId, pkg.owner_id, pkg.id,
                pkg.order_id, pkg.tracking_number,
                pkg.carrier, pkg.seller || sameOrderParcels[0].supplier, pkg.title, pkg.stage,
                pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
                pkg.owner_id, at, at
              );
              notifyParcelProgress(targetReqId, newId, pkg.stage, pkg, {
                gotNewPickup: Boolean(pkg.pickup_code),
                stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
              });
              matchedParcels++;
              continue;
            } else {
              targets = pkg.tracking_number
                ? sameOrderParcels.filter(p => p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
                : sameOrderParcels.filter(p => p.pickup_code === pkg.pickup_code && (p.pickup_station || '') === (pkg.pickup_station || ''));
            }
          } else if (sameOrderParcels.length === 0) {
            const orderReqs = candidateReqs.filter(r =>
              splitReferenceTokens(r.order_reference).includes(pkg.order_id) &&
              (!r.tracking_number || !pkg.tracking_number || splitReferenceTokens(r.tracking_number).some(t => t.toLowerCase() === pkg.tracking_number.toLowerCase()))
            );
            for (const r of orderReqs) {
              const newId = randomUUID();
              insertParcelStmt.run(
                newId, r.id, pkg.owner_id, pkg.id,
                pkg.order_id, pkg.tracking_number || r.tracking_number,
                pkg.carrier, pkg.seller || r.supplier, pkg.title, pkg.stage,
                pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
                pkg.owner_id, at, at
              );
              notifyParcelProgress(r.id, newId, pkg.stage, pkg, {
                fallbackTracking: r.tracking_number,
                gotNewPickup: Boolean(pkg.pickup_code),
                stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
              });
              matchedParcels++;
            }
            if (orderReqs.length) continue;
          }
        }

        // 4. 购买链接平台商品 ID（tb:/jd:/1688:/lcsc:）精确匹配（仅在无订单号冲突且唯一命中未入库采购单时自动归属）
        if (!targets.length) {
          const parsedPlatformIds = safeJsonParse(pkg.platform_item_ids_json, [], 'pc_mcp_packages.platform_item_ids_json');
          const pkgPlatformIds = Array.isArray(parsedPlatformIds) ? parsedPlatformIds : [];
          if (pkgPlatformIds.length > 0) {
            const matchedByReq = new Map();
            for (const pid of pkgPlatformIds) {
              for (const itemEntry of (platformIdToEntries.get(pid) || [])) {
                if (itemEntry.isStocked) continue;
                const parentReq = reqById.get(itemEntry.requestId);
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
            if (chosenReqIds.length === 1) {
              const targetReq = reqById.get(chosenReqIds[0]);
              const matchedItemSet = matchedByReq.get(targetReq.id);
              const allReqItems = itemsByReq.get(targetReq.id) || [];
              const existingSameWaybill = pkg.tracking_number
                ? currentParcels.find(p => p.request_id === targetReq.id && p.tracking_number && p.tracking_number.toLowerCase() === pkg.tracking_number.toLowerCase())
                : null;
              if (existingSameWaybill) {
                targets = [existingSameWaybill];
              } else {
                const newId = randomUUID();
                insertParcelStmt.run(
                  newId, targetReq.id, pkg.owner_id, pkg.id,
                  pkg.order_id, pkg.tracking_number,
                  pkg.carrier, pkg.seller || targetReq.supplier, pkg.title, pkg.stage,
                  pkg.pickup_code, pkg.pickup_station, pkg.last_event, pkg.events_json,
                  pkg.owner_id, at, at
                );
                if (matchedItemSet.size > 0 && matchedItemSet.size < allReqItems.length) {
                  for (const itemId of matchedItemSet) insertParcelItemStmt.run(newId, itemId);
                }
                notifyParcelProgress(targetReq.id, newId, pkg.stage, pkg, {
                  gotNewPickup: Boolean(pkg.pickup_code),
                  stageAdvanced: ['shipped', 'in_transit', 'arrived'].includes(pkg.stage),
                });
                matchedParcels++;
                continue;
              }
            }
          }
        }

        // 更新命中的既有业务包裹（含轨迹事件增量刷新）
        for (const p of targets) {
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
          if (!changed) continue;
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
            at, p.id
          );
          const stageAdvanced = nextStage !== p.stage && ['shipped', 'in_transit', 'arrived'].includes(nextStage);
          const gotNewPickup = Boolean(pkg.pickup_code && pkg.pickup_code !== p.pickup_code);
          notifyParcelProgress(p.request_id, p.id, nextStage, pkg, {
            fallbackCarrier: p.carrier,
            fallbackTracking: p.tracking_number,
            gotNewPickup,
            stageAdvanced,
          });
          matchedParcels++;
        }
      }
    }
  }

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

const SQL_IN_CHUNK = 500;

function loadParcelsForRequests(requestIds) {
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

function loadActiveAndStockedItemsForRequests(requestIds) {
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

function annotateParcelsStockStatus(requestState, parcels, activeItemIds, stockedItemIds) {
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

// 进程内按浏览器配置目录互斥串行化，防止多来源或并发同步争用 Chromium Profile 锁
const activeFullSyncPromises = new Map();
const profileLocks = new Map();
const syncStateByUser = new Map();

export function createLogisticsController({ isChief, isCncManager = () => false, isCainiaoManager = () => false, leadsTeam, canManageWarehouse, requestHeader, detail, listRequests, logEvent, loadItemImagesMap = () => new Map(), runTransaction }) {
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

  function ingestPackages(user, rawPackages) {
    requireCainiaoManager(user);
    if (!Array.isArray(rawPackages)) fail(400, 'packages 须为数组。');
    if (rawPackages.length > 5000) fail(400, '单次最多同步 5000 个包裹。');
    const syncedAt = now();
    const upsert = db.prepare(`INSERT INTO pc_mcp_packages(
      owner_id, id, source, order_id, tracking_number, carrier, title, seller,
      stage, pickup_code, pickup_station, last_event, events_json,
      item_titles_json, platform_item_ids_json, closed, hidden, updated_at, synced_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(owner_id, id) DO UPDATE SET
      source=excluded.source,
      order_id=CASE WHEN excluded.order_id<>'' THEN excluded.order_id ELSE pc_mcp_packages.order_id END,
      tracking_number=CASE WHEN excluded.tracking_number<>'' THEN excluded.tracking_number ELSE pc_mcp_packages.tracking_number END,
      carrier=CASE WHEN excluded.carrier<>'' THEN excluded.carrier ELSE pc_mcp_packages.carrier END,
      title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE pc_mcp_packages.title END,
      seller=CASE WHEN excluded.seller<>'' THEN excluded.seller ELSE pc_mcp_packages.seller END,
      stage=excluded.stage,
      pickup_code=CASE WHEN excluded.pickup_code<>'' THEN excluded.pickup_code ELSE pc_mcp_packages.pickup_code END,
      pickup_station=CASE WHEN excluded.pickup_station<>'' THEN excluded.pickup_station ELSE pc_mcp_packages.pickup_station END,
      last_event=CASE WHEN excluded.last_event<>'' THEN excluded.last_event ELSE pc_mcp_packages.last_event END,
      events_json=CASE WHEN excluded.events_json<>'[]' THEN excluded.events_json ELSE pc_mcp_packages.events_json END,
      item_titles_json=CASE WHEN excluded.item_titles_json<>'[]' THEN excluded.item_titles_json ELSE pc_mcp_packages.item_titles_json END,
      platform_item_ids_json=CASE WHEN excluded.platform_item_ids_json<>'[]' THEN excluded.platform_item_ids_json ELSE pc_mcp_packages.platform_item_ids_json END,
      closed=excluded.closed,
      updated_at=excluded.updated_at,
      synced_at=excluded.synced_at`);

    let ingested = 0;
    for (const raw of rawPackages) {
      const norm = normalizeMcpPackageInput(raw);
      if (!norm) continue;
      upsert.run(
        user.id, norm.id, norm.source, norm.orderId, norm.trackingNumber, norm.carrier,
        norm.title, norm.seller, norm.stage, norm.pickupCode, norm.pickupStation,
        norm.lastEvent, norm.eventsJson, norm.itemTitlesJson, norm.platformItemIdsJson,
        norm.closed, norm.updatedAt, syncedAt
      );
      ingested++;
    }
    const matchedParcels = reconcileSyncedPackages();
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN hidden = 0 THEN 1 ELSE 0 END) AS visibleCount,
        SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenCount
      FROM pc_mcp_packages WHERE owner_id = ?
    `).get(user.id);
    return {
      ingested,
      matchedParcels,
      visibleCount: Number(counts?.visibleCount || 0),
      hiddenCount: Number(counts?.hiddenCount || 0),
      syncedAt,
    };
  }

  function mcpStatus(user) {
    if (!isCainiaoManager(user) && !isChief(user) && !isAdminUser(user)) {
      fail(403, '只有菜鸟驿站负责人、采购负责人或管理员可以查看菜鸟同步连接状态。');
    }
    const cainiaoUser = isCainiaoManager(user);
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    const managerIds = cainiaoUser
      ? [user.id]
      : db.prepare('SELECT user_id FROM pc_cainiao_managers ORDER BY created_at, user_id').all().map(r => r.user_id);
    const savedAuth = cainiaoUser
      ? readSavedAuthMetaSync(runtime.userDir)
      : (() => {
          for (const mid of managerIds) {
            const rt = resolveMcpRuntime({ id: mid }, { allowShared: true });
            const meta = readSavedAuthMetaSync(rt.userDir);
            if (meta.hasSavedSession) return meta;
          }
          return { hasSavedSession: false, lastAuthenticatedAt: null, lastProvider: null };
        })();

    // 统计口径仅计入已匹配站内采购单的可见快递包裹；无对应站内发起记录的包裹隐藏不计入业务展示数
    const matchedStats = db.prepare(`
      SELECT
        COUNT(DISTINCT p.id) AS matchedTotal,
        COUNT(DISTINCT CASE
          WHEN p.stage = 'arrived' AND r.state IN ('ordered', 'received') AND EXISTS (
            SELECT 1 FROM pc_items i
            WHERE i.request_id = r.id AND ${activeLine}
              AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts sr WHERE sr.item_id = i.id)
              AND (
                NOT EXISTS (SELECT 1 FROM pc_parcel_items pi WHERE pi.parcel_id = p.id)
                OR EXISTS (SELECT 1 FROM pc_parcel_items pi WHERE pi.parcel_id = p.id AND pi.item_id = i.id)
              )
          ) THEN p.id
          ELSE NULL
        END) AS arrivedPending
      FROM pc_parcels p
      JOIN pc_requests r ON r.id = p.request_id
      WHERE r.trashed_at IS NULL AND r.request_kind <> 'cnc' AND r.state <> 'draft' AND p.mcp_package_id IS NOT NULL
    `).get();

    const rawStats = cainiaoUser
      ? db.prepare(`
          SELECT
            SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenTotal,
            MAX(synced_at) AS lastSyncedAt
          FROM pc_mcp_packages WHERE owner_id = ?
        `).get(user.id)
      : db.prepare(`
          SELECT
            SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenTotal,
            MAX(synced_at) AS lastSyncedAt
          FROM pc_mcp_packages WHERE owner_id IN (SELECT user_id FROM pc_cainiao_managers)
        `).get();

    const state = cainiaoUser
      ? (syncStateByUser.get(user.id) || null)
      : (managerIds.map(mid => syncStateByUser.get(mid)).find(Boolean) || null);
    const anySyncing = cainiaoUser
      ? activeFullSyncPromises.has(user.id) || profileLocks.has(runtime.userDir || `user:${user.id}`)
      : profileLocks.size > 0;

    return {
      configured: runtime.configured,
      transport: runtime.transport,
      canOperate: cainiaoUser && runtime.canOperate,
      canLogin: cainiaoUser,
      label: runtime.label,
      hasSavedSession: savedAuth.hasSavedSession,
      lastAuthenticatedAt: savedAuth.lastAuthenticatedAt,
      lastProvider: savedAuth.lastProvider,
      activeQrSession: cainiaoUser ? getActiveQrSummary(user.id) : null,
      syncInProgress: anySyncing,
      lastSyncError: state?.error || null,
      packageCount: Number(matchedStats?.matchedTotal || 0),
      arrivedCount: Number(matchedStats?.arrivedPending || 0),
      hiddenCount: Number(rawStats?.hiddenTotal || 0),
      lastSyncedAt: rawStats?.lastSyncedAt || state?.syncedAt || null,
    };
  }

  /**
   * 查询已从菜鸟同步并关联到站内采购单的快递信息（未匹配站内发起记录的包裹一律隐藏）：
   * - 发起人：仅见本人发起的采购快递
   * - 组长：见本组内（及本人发起）的采购快递
   * - 管理员与采购负责人：见全部已关联的采购快递
   */
  function listVisibleCainiaoPackages(user, params) {
    const stage = params.get('stage') || '';
    if (stage && !logisticsStages.includes(stage)) fail(400, '未知物流阶段。');
    const q = cleanText(params.get('q'), '搜索词', 200);
    const rawLimit = params.get('limit') ? Number(params.get('limit')) : 500;
    const rawOffset = params.get('offset') ? Number(params.get('offset')) : 0;
    const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 1000 ? rawLimit : 500;
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    // 先在 SQL 层完成严格角色权限过滤（发起人/本组组长/采购负责人/管理员），再稳定排序分页
    const rows = db.prepare(`
      SELECT
        p.id AS parcelId,
        p.request_id AS requestId,
        p.mcp_package_id AS mcpPackageId,
        COALESCE(m.source, 'cainiao') AS source,
        COALESCE(NULLIF(p.order_reference, ''), m.order_id, '') AS orderId,
        COALESCE(NULLIF(p.tracking_number, ''), m.tracking_number, '') AS trackingNumber,
        COALESCE(NULLIF(p.carrier, ''), m.carrier, '') AS carrier,
        COALESCE(NULLIF(p.title, ''), NULLIF(m.title, ''), r.title) AS title,
        COALESCE(NULLIF(p.supplier, ''), m.seller, '') AS seller,
        p.stage,
        p.pickup_code AS pickupCode,
        p.pickup_station AS pickupStation,
        p.last_event AS lastEvent,
        p.events_json AS eventsJson,
        p.updated_at AS updatedAt,
        COALESCE(m.synced_at, p.updated_at) AS syncedAt,
        r.title AS requestTitle,
        r.state AS requestState,
        r.team_id AS teamId,
        t.name AS teamName,
        r.applicant_id AS applicantId,
        COALESCE(NULLIF(u.display_name, ''), u.username) AS applicantName
      FROM pc_parcels p
      JOIN pc_requests r ON r.id = p.request_id
      JOIN pc_teams t ON t.id = r.team_id
      JOIN users u ON u.id = r.applicant_id
      LEFT JOIN pc_mcp_packages m ON m.owner_id = p.mcp_owner_id AND m.id = p.mcp_package_id
      WHERE r.trashed_at IS NULL AND r.state <> 'draft'
        AND (
          r.applicant_id = $uid
          OR $pm = 1
          OR $chief = 1
          OR $cainiao = 1
          OR EXISTS (
            SELECT 1 FROM pc_effective_team_leads la
            WHERE la.user_id = $uid AND la.team_id = r.team_id
          )
        )
        AND (p.mcp_package_id IS NOT NULL OR p.tracking_number <> '' OR p.pickup_code <> '')
        AND (m.hidden IS NULL OR m.hidden = 0)
        AND ($stage = '' OR p.stage = $stage)
        AND (
          $q = ''
          OR instr(lower(p.title), lower($q))
          OR instr(lower(r.title), lower($q))
          OR instr(lower(p.tracking_number), lower($q))
          OR instr(lower(p.order_reference), lower($q))
          OR instr(lower(p.pickup_code), lower($q))
          OR instr(lower(p.pickup_station), lower($q))
          OR instr(lower(p.supplier), lower($q))
          OR instr(lower(u.display_name), lower($q))
          OR instr(lower(u.username), lower($q))
          OR instr(lower(t.name), lower($q))
        )
      ORDER BY p.updated_at DESC, p.created_at DESC, p.rowid DESC
      LIMIT $limit OFFSET $offset
    `).all({
      $uid: user.id,
      $pm: Number(isAdminUser(user)),
      $chief: Number(isChief(user)),
      $cainiao: Number(isCainiaoManager(user)),
      $stage: stage,
      $q: q,
      $limit: limit,
      $offset: offset,
    });

    return {
      packages: rows.map(r => ({
        id: r.mcpPackageId || r.parcelId,
        parcelId: r.parcelId,
        requestId: r.requestId,
        requestTitle: r.requestTitle,
        requestState: r.requestState,
        teamId: r.teamId,
        teamName: r.teamName,
        applicantId: r.applicantId,
        applicantName: r.applicantName,
        source: r.source,
        orderId: r.orderId,
        trackingNumber: r.trackingNumber,
        carrier: r.carrier,
        title: r.title,
        seller: r.seller,
        stage: r.stage,
        stageLabel: logisticsStageLabels[r.stage] || r.stage,
        pickupCode: r.pickupCode,
        pickupStation: r.pickupStation,
        lastEvent: r.lastEvent,
        events: (() => {
          const parsed = safeJsonParse(r.eventsJson, [], 'pc_parcels.events_json');
          return Array.isArray(parsed) ? parsed : [];
        })(),
        updatedAt: r.updatedAt,
        syncedAt: r.syncedAt,
      })),
    };
  }

  async function runSerializedMcpSync(user, input = {}, txRunner = runTransaction) {
    if (!user?.id || !isCainiaoManager(user)) {
      fail(403, '只有已任命的菜鸟驿站负责人可以触发菜鸟包裹同步。');
    }
    const source = input?.source && ['cainiao', 'taobao', 'jd'].includes(input.source) ? input.source : undefined;
    if (!source && activeFullSyncPromises.has(user.id)) {
      return activeFullSyncPromises.get(user.id);
    }

    const runtime = resolveMcpRuntime(user, { allowShared: true });
    const lockKey = runtime.userDir || `user:${user.id}`;
    const prevLock = profileLocks.get(lockKey) || Promise.resolve();

    const execute = (async () => {
      await prevLock.catch(() => {});
      const allowShared = true;
      try {
        await closeWebQrSession(user.id);
        const syncRes = await callCainiaoMcpTool(user, 'sync_packages', source ? { source } : {}, { allowShared, timeoutMs: 120_000 });
        const providers = Array.isArray(syncRes?.providers) ? syncRes.providers : [];
        const warnings = providers.flatMap(p => Array.isArray(p?.warnings) ? p.warnings : []).filter(Boolean);
        const freshSyncedCount = Number(syncRes?.syncedPackageCount || 0);
        const browserCaptureAttempted = providers.length > 0;
        const captureCompletelyEmptyWithWarnings = browserCaptureAttempted && freshSyncedCount === 0 && warnings.length > 0;

        const commitFn = txRunner || (fn => fn());
        if (captureCompletelyEmptyWithWarnings) {
          // 实时抓取全部未返回包裹且存在登录过期等告警时，不虚刷旧缓存的 synced_at，仅对账既有缓存并上报告警
          const matchedParcels = commitFn(() => reconcileSyncedPackages());
          const counts = db.prepare(`
            SELECT
              SUM(CASE WHEN hidden = 0 THEN 1 ELSE 0 END) AS visibleCount,
              SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) AS hiddenCount,
              MAX(synced_at) AS lastSyncedAt
            FROM pc_mcp_packages WHERE owner_id = ?
          `).get(user.id);
          syncStateByUser.set(user.id, { syncedAt: counts?.lastSyncedAt || null, error: warnings[0] });
          return {
            ingested: 0,
            freshSyncedCount: 0,
            matchedParcels,
            visibleCount: Number(counts?.visibleCount || 0),
            hiddenCount: Number(counts?.hiddenCount || 0),
            syncedAt: counts?.lastSyncedAt || null,
            providers,
            warnings,
          };
        }

        const listRes = await callCainiaoMcpTool(user, 'get_my_packages', { ...(source ? { source } : {}), includeDelivered: true }, { allowShared, timeoutMs: 30_000 });
        const packages = Array.isArray(listRes?.packages) ? listRes.packages : Array.isArray(syncRes?.packages) ? syncRes.packages : [];
        const saved = commitFn(() => ingestPackages(user, packages));
        syncStateByUser.set(user.id, { syncedAt: saved.syncedAt, error: warnings[0] || null });
        return {
          ...saved,
          freshSyncedCount: freshSyncedCount || saved.ingested,
          providers,
          warnings,
        };
      } catch (err) {
        const lastRow = db.prepare('SELECT MAX(synced_at) AS lastAt FROM pc_mcp_packages WHERE owner_id=?').get(user.id);
        syncStateByUser.set(user.id, { syncedAt: lastRow?.lastAt || null, error: err.message || '同步失败' });
        throw err;
      }
    })();

    profileLocks.set(lockKey, execute);
    execute.finally(() => {
      if (profileLocks.get(lockKey) === execute) {
        profileLocks.delete(lockKey);
      }
    }).catch(() => {});

    if (!source) {
      activeFullSyncPromises.set(user.id, execute);
      execute.finally(() => {
        if (activeFullSyncPromises.get(user.id) === execute) {
          activeFullSyncPromises.delete(user.id);
        }
      }).catch(() => {});
    }
    return execute;
  }

  function triggerBackgroundSyncForUserId(userId) {
    // 自动化模拟二维码单测中由测试按需验证同步返回，避免子进程退出时仍有未结后台任务
    if (process.env.CAINIAO_QR_TEST_MOCK === '1' && process.env.CAINIAO_QR_TEST_AUTO_SYNC !== '1') {
      return;
    }
    const user = getUser(userId);
    if (!user || !isCainiaoManager(user)) return;
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured) return;
    runSerializedMcpSync(user, {}, runTransaction).catch(() => {});
  }

  async function triggerMcpLogin(user, input) {
    requireCainiaoManager(user);
    const provider = ['cainiao', 'taobao', 'jd'].includes(input?.provider) ? input.provider : 'cainiao';
    const allowShared = true;
    const runtime = resolveMcpRuntime(user, { allowShared });
    if (runtime.configured && !runtime.canOperate) {
      fail(403, '当前共享菜鸟 MCP 通道仅限菜鸟驿站负责人触发登录。');
    }
    const launchedDesktop = await launchInteractiveLoginIfAvailable(runtime, provider);
    if (launchedDesktop) {
      const urls = {
        cainiao: 'https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html',
        taobao: 'https://login.taobao.com/member/login.jhtml',
        jd: 'https://passport.jd.com/new/login.aspx',
      };
      return {
        provider,
        interactiveWindow: true,
        loginUrl: urls[provider],
        message: '已在本机打开可见 Chrome 登录窗口，请用手机淘宝或菜鸟扫码完成登录，完成后关闭该窗口即可自动或点击同步全部包裹。',
        qrDataUrl: null,
      };
    }

    if (runtime.bundled && runtime.userDir) {
      return startWebQrLogin(user.id, runtime, provider, {
        onAuthenticated: uid => triggerBackgroundSyncForUserId(uid),
      });
    }

    const toolName = provider === 'taobao' ? 'login_taobao' : provider === 'jd' ? 'login_jd' : 'login_cainiao';
    const res = await callCainiaoMcpTool(user, toolName, {}, { allowShared, timeoutMs: 45_000 });
    const qrDataUrl = runtime.userDir ? await readLoginScreenshot(res?.screenshotPath, runtime.userDir) : null;
    return {
      provider,
      interactiveWindow: false,
      loginUrl: res?.loginUrl || '',
      message: res?.message || '请使用淘宝或菜鸟 App 扫码登录菜鸟驿站账号；授权后系统将自动全量同步并匹配采购包裹。',
      qrDataUrl,
    };
  }

  async function startQrSession(user, input) {
    requireCainiaoManager(user);
    const provider = ['cainiao', 'taobao', 'jd'].includes(input?.provider) ? input.provider : 'cainiao';
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured) {
      fail(503, '服务器尚未就绪内置菜鸟 MCP 运行时。');
    }
    return startWebQrLogin(user.id, runtime, provider, {
      onAuthenticated: uid => triggerBackgroundSyncForUserId(uid),
    });
  }

  async function pollQrSession(user) {
    requireCainiaoManager(user);
    return pollWebQrLogin(user.id, { consumeRecent: true });
  }

  async function cancelQrSession(user) {
    requireCainiaoManager(user);
    const closed = await closeWebQrSession(user.id);
    return { closed };
  }

  async function syncFromMcp(user, input, runTx) {
    requireCainiaoManager(user);
    return runSerializedMcpSync(user, input, runTx || runTransaction);
  }

  function maybeAutoSyncOnVisit(user) {
    if (process.env.NODE_ENV === 'test' || process.env.CAINIAO_QR_TEST_MOCK === '1') return;
    if (!user?.id || !isCainiaoManager(user) || activeFullSyncPromises.has(user.id)) return;
    const runtime = resolveMcpRuntime(user, { allowShared: true });
    if (!runtime.configured || !runtime.userDir) return;
    const lockKey = runtime.userDir || `user:${user.id}`;
    if (profileLocks.has(lockKey) || getActiveQrSummary(user.id)) return;
    const savedAuth = readSavedAuthMetaSync(runtime.userDir);
    if (!savedAuth.hasSavedSession) return;
    const lastRow = db.prepare('SELECT MAX(synced_at) AS lastAt FROM pc_mcp_packages WHERE owner_id=?').get(user.id);
    const lastMs = lastRow?.lastAt ? Date.parse(lastRow.lastAt) : 0;
    const recentAttemptMs = syncStateByUser.get(user.id)?.syncedAt ? Date.parse(syncStateByUser.get(user.id).syncedAt) : 0;
    const latestActivity = Math.max(lastMs || 0, recentAttemptMs || 0);
    // 距离上次自动/手动同步超过 5 分钟时，菜鸟驿站负责人访问工作区自动静默刷新全量包裹
    if (!latestActivity || Date.now() - latestActivity >= 5 * 60_000) {
      runSerializedMcpSync(user, {}, runTransaction).catch(() => {});
    }
  }

  function startBackgroundAutoSyncLoop() {
    if (process.env.NODE_ENV === 'test' && process.env.CAINIAO_AUTO_SYNC !== 'true') {
      return () => {};
    }
    const intervalMs = Math.max(60_000, Number(process.env.CAINIAO_AUTO_SYNC_INTERVAL_MS || 10 * 60_000));
    const timer = setInterval(() => {
      try {
        const hasActiveReqs = db.prepare("SELECT 1 FROM pc_requests WHERE trashed_at IS NULL AND state IN ('submitted','approved','ordered','received') LIMIT 1").get();
        if (!hasActiveReqs) return;
        const managers = db.prepare('SELECT user_id FROM pc_cainiao_managers ORDER BY user_id').all();
        for (const { user_id: mid } of managers) {
          if (activeFullSyncPromises.has(mid) || getActiveQrSummary(mid)) continue;
          const mgrUser = getUser(mid);
          if (!mgrUser) continue;
          const runtime = resolveMcpRuntime(mgrUser, { allowShared: true });
          if (!runtime.configured || !runtime.userDir) continue;
          if (profileLocks.has(runtime.userDir)) continue;
          const savedAuth = readSavedAuthMetaSync(runtime.userDir);
          if (!savedAuth.hasSavedSession) continue;
          runSerializedMcpSync(mgrUser, {}, runTransaction).catch(err => {
            console.error('[cainiao-auto-sync]', err?.message || err);
          });
        }
      } catch (err) {
        // 定时后台同步容错，不影响主服务请求
        console.error('[cainiao-auto-sync]', err?.message || err);
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  function requireOrderableParcelState(reqRow) {
    if (reqRow.requestKind === 'cnc') {
      fail(409, 'CNC 加工单走队内加工流程，无需登记快递包裹。');
    }
    if (!['ordered', 'received'].includes(reqRow.state)) {
      fail(409, reqRow.state === 'stocked' ? '该采购单已全部入库归档，无法继续变更物流包裹。' : '请先完成采购审批下单后再登记或修改快递包裹。');
    }
  }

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
    const noteParts = [
      logisticsStageLabels[saved.stage] || saved.stage,
      saved.tracking_number || saved.order_reference,
      saved.pickup_code ? `取件码 ${saved.pickup_code}` : '',
      saved.pickup_station,
    ].filter(Boolean);
    logEvent(requestId, 'parcel_add', user, noteParts.join(' · '), false, at);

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
    const noteParts = [
      logisticsStageLabels[refreshed.stage] || refreshed.stage,
      refreshed.tracking_number || refreshed.order_reference,
      refreshed.pickup_code ? `取件码 ${refreshed.pickup_code}` : '',
      refreshed.pickup_station,
    ].filter(Boolean);
    logEvent(requestId, 'parcel_update', user, noteParts.join(' · '), false, at);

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

  function arrivedPickupRequests(user) {
    const allVisible = listRequests(user, new URLSearchParams());
    return allVisible.filter(r =>
      r.requestKind !== 'cnc' &&
      canViewRequestLogistics(user, r) &&
      ['ordered', 'received'].includes(r.state) &&
      r.logistics?.pickupList?.length > 0
    );
  }

  function classifyRequestFlowStage(row) {
    if (['draft', 'rejected', 'submitted', 'approved', 'stocked'].includes(row.state)) {
      return row.state;
    }
    if (row.requestKind === 'cnc') {
      return row.state === 'ordered' ? 'machining' : 'pending_stock';
    }
    return row.logistics?.stage || 'unplaced';
  }

  function progressOverview(user, params) {
    const validFlowStages = new Set(['draft', 'submitted', 'approved', 'machining', 'pending_stock', 'unplaced', 'ordered', 'pending_shipment', 'shipped', 'in_transit', 'arrived', 'stocked', 'rejected']);
    const stageFilter = params.get('stage') || '';
    if (stageFilter && !validFlowStages.has(stageFilter)) fail(400, '未知的流程进度阶段。');
    const hideStocked = params.get('hideStocked') === '1';

    const baseParams = new URLSearchParams();
    for (const k of ['teamId', 'mine', 'q', 'requestKind', 'procurementChannel']) {
      if (params.get(k)) baseParams.set(k, params.get(k));
    }

    // 严格按“发起人看本人、组长看本组、管理员与采购负责人看全部、CNC负责人看全部CNC”过滤流程进度
    const baseRequests = listRequests(user, baseParams).filter(r => canViewRequestLogistics(user, r));
    const reqIds = baseRequests.map(r => r.id);
    const parcelsByReq = loadParcelsForRequests(reqIds.filter(id => baseRequests.find(r => r.id === id)?.requestKind !== 'cnc'));

    const itemsByReq = new Map(reqIds.map(id => [id, []]));
    const receiptsByReq = new Map(reqIds.map(id => [id, {}]));
    if (reqIds.length) {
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
    }

    const stageCounts = {
      total: baseRequests.length,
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
          const coveredNames = (p.itemIds?.length ? p.itemIds.map(id => itemNameById.get(id)).filter(Boolean) : items.filter(it => it.quoteState !== 'returned' && !it.returnReason).map(it => it.name)).slice(0, 4);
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
    canViewRequestLogistics,
    mcpStatus,
    listMyMcpPackages: listVisibleCainiaoPackages,
    listVisibleCainiaoPackages,
    ingestPackages,
    triggerMcpLogin,
    startQrSession,
    pollQrSession,
    cancelQrSession,
    syncFromMcp,
    maybeAutoSyncOnVisit,
    maybeAutoSyncChiefOnVisit: maybeAutoSyncOnVisit,
    startBackgroundAutoSyncLoop,
    addParcel,
    updateParcel,
    removeParcel,
    arrivedPickupRequests,
    progressOverview,
  };
}
