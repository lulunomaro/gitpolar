import { createHash } from 'node:crypto';
import { fail } from '../auth.mjs';
import { now } from '../store.mjs';
import { logisticsStages } from './schema.mjs';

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

export function cleanText(value, label, limit, required = false) {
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

export function splitReferenceTokens(raw) {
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

export function isGenericPackageTitle(title) {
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

export function normalizeMatchKey(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[\s\-_·•()（）【】\[\]{}<>《》"'“”‘’、，,。.:：;；/\\+*×]+/g, '');
}

export function isMeaningfulItemName(rawName) {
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

export function normalizeMcpPackageInput(raw) {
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
