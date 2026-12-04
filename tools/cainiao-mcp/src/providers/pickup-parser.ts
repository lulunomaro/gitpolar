import { createHash } from "node:crypto";
import {
  FULFILLMENT_STAGE_LABELS,
  type FulfillmentStage,
  type PackageEvent,
  type PackageRecord,
  type PackageSource,
  type PackageStatus
} from "../domain/types.js";

export interface PickupDetails {
  pickupCode?: string;
  pickupStation?: string;
  carrier?: string;
  trackingNumber?: string;
}

const CARRIER_NAMES = [
  "顺丰速运", "顺丰快递", "顺丰",
  "中通快递", "中通快运", "中通",
  "圆通速递", "圆通快递", "圆通",
  "申通快递", "申通",
  "韵达快递", "韵达速递", "韵达",
  "极兔速递", "极兔快递", "极兔",
  "邮政快递包裹", "中国邮政", "EMS", "邮政",
  "京东快递", "京东物流", "京东",
  "德邦快递", "德邦物流", "德邦",
  "菜鸟速递", "丹鸟", "跨越速运"
];

export function extractPickupDetails(rawText: string): PickupDetails {
  const text = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!text) return {};

  let pickupCode: string | undefined;
  const codePatterns = [
    /(?:取件码|提货码|取货码|出库码)[:：\s]*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})/,
    /凭\s*(?:取件码|提货码|取货码)?\s*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})\s*(?:到|前往|至|取|领)/,
    /【菜鸟驿站】.*?凭\s*([A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+){0,3})/,
    /(?:驿站|代收|快递柜|丰巢|待取件|货架).*?\b([A-Za-z]?\d{1,3}-\d{1,3}-\d{3,6})\b/,
    /\b([A-Za-z]?\d{1,3}-\d{1,3}-\d{3,6})\b.*?(?:驿站|代收|取件|待取)/
  ];
  for (const pattern of codePatterns) {
    const match = text.match(pattern)?.[1]?.trim();
    if (match && /\d/.test(match) && match.length >= 3 && match.length <= 24) {
      pickupCode = match;
      break;
    }
  }

  const headingToStation = /(?:发往|寄往|运往|送往)[^，。；\n]{0,20}(?:驿站|代收点|网点)/.test(text);
  let pickupStation: string | undefined;
  if (!headingToStation || pickupCode) {
    const stationPatterns = [
      /(?:已到|到达|存放在|送至|放入|前往|到)\s*【?([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,34}?(?:菜鸟驿站|妈妈驿站|兔喜生活|兔喜快递超市|丰巢(?:智能柜|快递柜)?|快递柜|代收点|服务站|驿站)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,16}店)?)】?/,
      /([\u4e00-\u9fa5A-Za-z0-9（）()·\-]{2,28}?(?:菜鸟驿站|妈妈驿站|兔喜生活|丰巢智能柜|丰巢快递柜)(?:[\u4e00-\u9fa5A-Za-z0-9（）()·\-]{0,14}店)?)/
    ];
    for (const pattern of stationPatterns) {
      const raw = text.match(pattern)?.[1]?.trim();
      if (raw) {
        pickupStation = raw.replace(/^(?:您的|快件|包裹|快递)+/, "").trim();
        break;
      }
    }
    if (!pickupStation && text.includes("【菜鸟驿站】")) {
      pickupStation = "菜鸟驿站";
    }
  }

  let carrier: string | undefined;
  for (const name of CARRIER_NAMES) {
    if (text.includes(name)) {
      carrier = name;
      break;
    }
  }

  let trackingNumber: string | undefined;
  const waybillMatch =
    text.match(/(?:运单号|快递单号|单号)[:：\s]*([A-Za-z]{0,4}\d{9,20})/)?.[1] ??
    text.match(/\b((?:SF|YT|ZT|ST|YD|JT|JD|JDVA|JDVB|DB|EMS)\d{9,18})\b/i)?.[1];
  if (waybillMatch) {
    trackingNumber = waybillMatch.toUpperCase();
  }

  return { pickupCode, pickupStation, carrier, trackingNumber };
}

export function toFulfillmentStage(rawText: string, pickupCode?: string): FulfillmentStage {
  const text = String(rawText ?? "").trim().toLowerCase();
  if (pickupCode) {
    return "arrived";
  }

  // Guard against "发往某某菜鸟驿站" being misclassified as arrived before arrival
  const headingToStation = /(?:发往|寄往|运往|送往)[^，。；\n]{0,20}(?:驿站|代收点|网点)/.test(text);
  if (
    !headingToStation &&
    containsAny(text, [
      "待取件",
      "请凭",
      "取件码",
      "提货码",
      "已代收",
      "驿站代收",
      "已到达驿站",
      "已到驿站",
      "已存放",
      "快件已存放在",
      "已投递",
      "待取",
      "已签收",
      "已收货",
      "已取件",
      "交易成功",
      "已完成",
      "delivered",
      "arrived at station",
      "ready for pickup"
    ])
  ) {
    return "arrived";
  }
  if (!headingToStation && /(?:已到|到达)[^，。；\n]{0,24}(?:菜鸟驿站|驿站|丰巢|快递柜|代收点)/.test(text)) {
    return "arrived";
  }

  if (
    containsAny(text, [
      "运输中",
      "派送中",
      "正在派送",
      "正在为您派件",
      "快件已发车",
      "离开",
      "发往",
      "转运中心",
      "分拨中心",
      "到达【",
      "快件已到达",
      "in transit",
      "out for delivery"
    ])
  ) {
    return "in_transit";
  }

  if (
    containsAny(text, [
      "卖家已发货",
      "已发货",
      "已揽收",
      "揽收成功",
      "包裹正在等待揽收",
      "快递员已揽件",
      "已交寄",
      "shipped",
      "picked up"
    ])
  ) {
    return "shipped";
  }

  if (
    containsAny(text, [
      "等待卖家发货",
      "待发货",
      "仓库处理中",
      "正在出库",
      "备货中",
      "待出库",
      "pending shipment"
    ])
  ) {
    return "pending_shipment";
  }

  return "ordered";
}

export function stageToLegacyStatus(stage: FulfillmentStage, rawText = ""): PackageStatus {
  const lower = rawText.toLowerCase();
  if (containsAny(lower, ["异常", "失败", "滞留", "退回", "exception", "failed"])) {
    return "exception";
  }
  switch (stage) {
    case "arrived":
      return "delivered";
    case "in_transit":
      return containsAny(lower, ["派送中", "正在派送", "正在为您派件", "out for delivery"])
        ? "out_for_delivery"
        : "in_transit";
    case "shipped":
      return "in_transit";
    case "pending_shipment":
    case "ordered":
      return "pending_shipment";
  }
}

export function enrichPackageRecord(record: PackageRecord): PackageRecord {
  const combinedText = [
    record.lastEvent,
    record.pickupStation,
    ...(record.events?.map((e) => e.description) ?? []),
    typeof record.raw === "object" && record.raw !== null && "statusText" in record.raw
      ? String((record.raw as { statusText?: unknown }).statusText ?? "")
      : ""
  ]
    .filter(Boolean)
    .join(" ");

  const extracted = extractPickupDetails(combinedText);
  const pickupCode = record.pickupCode || extracted.pickupCode;
  const pickupStation = record.pickupStation || extracted.pickupStation;
  const carrier = record.carrier || extracted.carrier;
  const trackingNumber = record.trackingNumber || extracted.trackingNumber;
  const statusFallback: FulfillmentStage =
    record.status === "delivered"
      ? "arrived"
      : record.status === "in_transit" || record.status === "out_for_delivery"
        ? "in_transit"
        : record.status === "pending_shipment"
          ? "pending_shipment"
          : "ordered";
  const stage = record.stage ?? (combinedText.trim() ? toFulfillmentStage(combinedText, pickupCode) : (pickupCode ? "arrived" : statusFallback));

  return {
    ...record,
    carrier: carrier || undefined,
    trackingNumber: trackingNumber || undefined,
    pickupCode: pickupCode || undefined,
    pickupStation: pickupStation || undefined,
    stage,
    stageLabel: FULFILLMENT_STAGE_LABELS[stage],
    status: record.status === "unknown" ? stageToLegacyStatus(stage, combinedText) : record.status
  };
}

export function parseSmsToPackageRecord(text: string, now = new Date()): PackageRecord {
  const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
  const details = extractPickupDetails(cleaned);
  const stage = toFulfillmentStage(cleaned, details.pickupCode);
  const idSeed = details.trackingNumber || `${details.pickupStation ?? "station"}:${details.pickupCode ?? cleaned}`;
  const hash = createHash("sha1").update(idSeed).digest("hex").slice(0, 12);

  return enrichPackageRecord({
    id: `cainiao-sms-${hash}`,
    source: "cainiao",
    title: details.pickupStation
      ? `${details.carrier ?? "快递"}包裹（${details.pickupStation}）`
      : `${details.carrier ?? "菜鸟驿站"}包裹`,
    status: stageToLegacyStatus(stage, cleaned),
    stage,
    stageLabel: FULFILLMENT_STAGE_LABELS[stage],
    pickupCode: details.pickupCode,
    pickupStation: details.pickupStation,
    carrier: details.carrier,
    trackingNumber: details.trackingNumber,
    lastEvent: cleaned,
    lastUpdatedAt: now.toISOString(),
    deliveredAt: stage === "arrived" ? now.toISOString() : undefined,
    events: [{ time: now.toISOString(), description: cleaned }]
  });
}

export function extractPlatformItemIdFromUrl(rawUrl: string): string | undefined {
  const s = String(rawUrl ?? "").trim();
  if (!s) return undefined;
  try {
    const u = new URL(s, "https://item.taobao.com");
    const host = u.hostname.toLowerCase();
    if (host.includes("taobao.com") || host.includes("tmall.com")) {
      const id = u.searchParams.get("id") || u.searchParams.get("item_id") || u.searchParams.get("itemId");
      if (id && /^\d{6,24}$/.test(id)) return `tb:${id}`;
    }
    if (host.includes("jd.com") || host.includes("3.cn")) {
      const m = u.pathname.match(/\/(\d{5,20})\.html/i) || s.match(/sku=(\d{5,20})/i);
      if (m?.[1]) return `jd:${m[1]}`;
    }
    if (host.includes("1688.com")) {
      const m = u.pathname.match(/\/offer\/(\d{6,24})\.html/i);
      if (m?.[1]) return `1688:${m[1]}`;
    }
    if (host.includes("szlcsc.com")) {
      const cCode = s.match(/\b(C\d{4,12})\b/i)?.[1];
      if (cCode) return `lcsc:${cCode.toUpperCase()}`;
      const m = u.pathname.match(/\/(\d{4,16})\.html/i);
      if (m?.[1]) return `lcsc-id:${m[1]}`;
    }
  } catch {
    // Fallback regex below
  }
  const tbMatch = s.match(/[?&](?:id|item_id|itemId)=(\d{6,24})\b/);
  if (tbMatch?.[1] && /(?:taobao|tmall)/i.test(s)) return `tb:${tbMatch[1]}`;
  const jdMatch = s.match(/jd\.com\/(?:product\/)?(\d{5,20})\.html/i);
  if (jdMatch?.[1]) return `jd:${jdMatch[1]}`;
  const aliMatch = s.match(/1688\.com\/offer\/(\d{6,24})\.html/i);
  if (aliMatch?.[1]) return `1688:${aliMatch[1]}`;
  return undefined;
}

/**
 * Extract structured package/order records from intercepted Taobao / Cainiao MTOP or JSONP payloads.
 */
export function parseInterceptedPayloads(payloads: unknown[], defaultSource: PackageSource): PackageRecord[] {
  const byKey = new Map<string, PackageRecord>();

  function mergeRecord(candidate: PackageRecord) {
    if (candidate.closed) return;
    const enriched = enrichPackageRecord(candidate);
    const key = enriched.trackingNumber
      ? `waybill:${enriched.trackingNumber.toUpperCase()}`
      : enriched.pickupCode
        ? `pickup:${enriched.orderId ?? ""}:${enriched.pickupStation ?? ""}:${enriched.pickupCode}`
        : enriched.orderId
          ? `order:${enriched.orderId}`
          : enriched.id;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, enriched);
      return;
    }
    const stageRank: Record<FulfillmentStage, number> = {
      ordered: 1,
      pending_shipment: 2,
      shipped: 3,
      in_transit: 4,
      arrived: 5
    };
    const nextStage =
      stageRank[enriched.stage ?? "ordered"] >= stageRank[prev.stage ?? "ordered"]
        ? (enriched.stage ?? prev.stage ?? "ordered")
        : (prev.stage ?? "ordered");
    const mergedItemTitles = [...new Set([...(prev.itemTitles ?? []), ...(enriched.itemTitles ?? [])])];
    const mergedPlatformIds = [...new Set([...(prev.platformItemIds ?? []), ...(enriched.platformItemIds ?? [])])];
    byKey.set(key, enrichPackageRecord({
      ...prev,
      ...Object.fromEntries(Object.entries(enriched).filter(([, v]) => v !== undefined && v !== "" && v !== "Unknown package")),
      title: prev.title && prev.title !== "Unknown package" ? prev.title : enriched.title,
      pickupCode: enriched.pickupCode || prev.pickupCode,
      pickupStation: enriched.pickupStation || prev.pickupStation,
      trackingNumber: enriched.trackingNumber || prev.trackingNumber,
      orderId: enriched.orderId || prev.orderId,
      carrier: enriched.carrier || prev.carrier,
      seller: enriched.seller || prev.seller,
      itemTitles: mergedItemTitles.length ? mergedItemTitles : undefined,
      platformItemIds: mergedPlatformIds.length ? mergedPlatformIds : undefined,
      stage: nextStage,
      stageLabel: FULFILLMENT_STAGE_LABELS[nextStage],
      events: enriched.events.length >= prev.events.length ? enriched.events : prev.events
    }));
  }

  function visit(node: unknown, depth = 0) {
    if (!node || typeof node !== "object" || depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;

    // 1. Taobao bought-list mainOrders item
    if (Array.isArray(obj.mainOrders)) {
      for (const rawOrder of obj.mainOrders) {
        if (!rawOrder || typeof rawOrder !== "object") continue;
        const order = rawOrder as Record<string, any>;
        const orderId = str(order.id || order.orderId || order.bizOrderId);
        const statusText = str(order.statusInfo?.text || order.extra?.statusText || order.orderStatus);
        if (/交易关闭|已取消|订单关闭/.test(statusText) && !order.logisticsInfo?.mailNo && !order.mailNo) {
          continue;
        }
        const seller = str(order.seller?.shopName || order.seller?.nick);
        const subOrders = Array.isArray(order.subOrders) ? order.subOrders : [];
        const itemTitles = subOrders
          .map((sub: any) => str(sub?.itemInfo?.title || sub?.title))
          .filter((t: string) => Boolean(t) && !t.includes("保险服务") && !t.includes("运费险"));
        const platformItemIds = [
          ...new Set(
            subOrders
              .flatMap((sub: any) => {
                const rawId = str(sub?.itemInfo?.id || sub?.itemInfo?.itemId || sub?.itemInfo?.auctionId || sub?.itemId);
                const rawUrl = str(sub?.itemInfo?.itemUrl || sub?.itemUrl);
                const out: string[] = [];
                if (rawId && /^\d{6,24}$/.test(rawId)) out.push(`tb:${rawId}`);
                const fromUrl = rawUrl ? extractPlatformItemIdFromUrl(rawUrl) : undefined;
                if (fromUrl) out.push(fromUrl);
                return out;
              })
              .filter(Boolean)
          )
        ];
        const title = itemTitles[0] || str(order.title) || (orderId ? `淘宝订单 ${orderId}` : "");
        if (!orderId && !title) continue;
        const traceText = str(
          order.statusInfo?.operations?.map((op: any) => op?.text).join(" ") ||
          order.logisticsInfo?.lastDetail ||
          statusText
        );
        const stage = toFulfillmentStage(`${statusText} ${traceText}`);
        const mailNo = str(order.logisticsInfo?.mailNo || order.mailNo);
        mergeRecord({
          id: mailNo ? `taobao-${mailNo.toUpperCase()}` : orderId ? `taobao-${orderId}` : `taobao-${hashId(title)}`,
          source: "taobao",
          title: title || "淘宝采购包裹",
          seller: seller || undefined,
          itemTitles: itemTitles.length ? itemTitles : undefined,
          platformItemIds: platformItemIds.length ? platformItemIds : undefined,
          orderId: orderId || undefined,
          trackingNumber: mailNo || undefined,
          carrier: str(order.logisticsInfo?.cpName || order.cpName) || undefined,
          status: stageToLegacyStatus(stage, statusText),
          stage,
          stageLabel: FULFILLMENT_STAGE_LABELS[stage],
          lastEvent: str(order.logisticsInfo?.lastDetail) || statusText || undefined,
          lastUpdatedAt: str(order.orderInfo?.createTime || order.createTime) || undefined,
          events: statusText ? [{ description: statusText }] : []
        });
      }
    }

    // 1b. Taobao transit_step.do response ({ orderId, expressId, expressName, address: [{ place, time }] })
    const transitExpressId = str(obj.expressId);
    if (transitExpressId && Array.isArray(obj.address)) {
      const transitOrderId = str(obj.orderId || obj.bizOrderId);
      const transitCarrier = str(obj.expressName);
      const transitEvents: PackageEvent[] = (obj.address as any[])
        .map((tr: any) => ({
          time: str(tr?.time) || undefined,
          description: str(tr?.place || tr?.message || tr?.desc)
        }))
        .filter((e: PackageEvent) => Boolean(e.description));
      const latestDesc = transitEvents[0]?.description || "";
      const pickup = extractPickupDetails(latestDesc);
      const transitStage = toFulfillmentStage(latestDesc, pickup.pickupCode);
      mergeRecord({
        id: `taobao-${transitExpressId.toUpperCase()}`,
        source: "taobao",
        title: `包裹 ${transitExpressId}`,
        orderId: transitOrderId || undefined,
        trackingNumber: transitExpressId.toUpperCase(),
        carrier: transitCarrier || pickup.carrier || undefined,
        pickupCode: pickup.pickupCode,
        pickupStation: pickup.pickupStation,
        status: stageToLegacyStatus(transitStage, latestDesc),
        stage: transitStage,
        stageLabel: FULFILLMENT_STAGE_LABELS[transitStage],
        lastEvent: latestDesc || undefined,
        lastUpdatedAt: transitEvents[0]?.time,
        deliveredAt: transitStage === "arrived" ? transitEvents[0]?.time : undefined,
        events: transitEvents
      });
    }

    // 2. Cainiao Guoguo / MTOP logistics package object
    const mailNo = str(obj.mailNo || obj.waybillCode || obj.trackingNumber || obj.logisticCode || obj.outSid);
    const pickupCode = str(
      obj.gotCode ||
      obj.pickupCode ||
      obj.fetchCode ||
      obj.deliveryCode ||
      obj.takeCode ||
      (obj.stationInfo as any)?.gotCode ||
      (obj.cabinetInfo as any)?.gotCode ||
      (obj.deliveryInfo as any)?.gotCode
    );
    const stationName = str(
      obj.stationName ||
      obj.sinceName ||
      obj.cabinetName ||
      (obj.stationInfo as any)?.stationName ||
      (obj.stationInfo as any)?.name ||
      (obj.stationInfo as any)?.address ||
      (obj.deliveryInfo as any)?.stationName
    );
    if (mailNo || pickupCode) {
      const orderId = str(obj.orderId || obj.tbOrderId || obj.bizOrderId || obj.tradeId);
      const carrier = str(obj.cpName || obj.partnerName || obj.expressName || obj.companyName || obj.logisticsCompanyName);
      const statusDesc = str(obj.statusDesc || obj.logisticsStatusDesc || obj.statusText || obj.packageStatusDesc || obj.stateDesc);
      const rawItems = Array.isArray(obj.itemList)
        ? obj.itemList
        : Array.isArray(obj.goodsList)
          ? obj.goodsList
          : [];
      const itemTitles = rawItems
        .map((it: any) => str(it?.title || it?.goodsName || it?.itemName))
        .filter(Boolean);
      const platformItemIds = [
        ...new Set(
          rawItems
            .flatMap((it: any) => {
              const rawId = str(it?.itemId || it?.auctionId || it?.id);
              const rawUrl = str(it?.itemUrl || it?.url);
              const out: string[] = [];
              if (rawId && /^\d{6,24}$/.test(rawId)) out.push(`tb:${rawId}`);
              const fromUrl = rawUrl ? extractPlatformItemIdFromUrl(rawUrl) : undefined;
              if (fromUrl) out.push(fromUrl);
              return out;
            })
            .filter(Boolean)
        )
      ];
      const itemTitle = str(
        obj.itemTitle ||
        obj.goodsName ||
        itemTitles[0] ||
        obj.title
      );
      const rawTraces = Array.isArray(obj.transitList)
        ? obj.transitList
        : Array.isArray(obj.traceList)
          ? obj.traceList
          : Array.isArray(obj.logisticsTraceList)
            ? obj.logisticsTraceList
            : [];
      const events: PackageEvent[] = rawTraces
        .map((tr: any) => ({
          time: str(tr?.time || tr?.statusTime || tr?.acceptTime) || undefined,
          description: str(tr?.message || tr?.desc || tr?.statusDesc || tr?.context || tr?.acceptStation)
        }))
        .filter((e: PackageEvent) => Boolean(e.description));
      const lastEvent = str(obj.lastLogisticDetail || obj.latestTrace || events[0]?.description || statusDesc);
      const combined = `${statusDesc} ${lastEvent} ${stationName}`;
      const stage = toFulfillmentStage(combined, pickupCode || undefined);
      const recordId = mailNo
        ? `${defaultSource}-${mailNo.toUpperCase()}`
        : pickupCode
          ? `${defaultSource}-${orderId || "pkg"}-pk-${hashId(`${stationName}:${pickupCode}`)}`
          : `${defaultSource}-${hashId(orderId || itemTitle)}`;

      mergeRecord({
        id: recordId,
        source: defaultSource,
        title: itemTitle || (carrier && mailNo ? `${carrier} ${mailNo}` : `包裹 ${mailNo || orderId}`),
        itemTitles: itemTitles.length ? itemTitles : itemTitle ? [itemTitle] : undefined,
        platformItemIds: platformItemIds.length ? platformItemIds : undefined,
        orderId: orderId || undefined,
        trackingNumber: mailNo || undefined,
        carrier: carrier || undefined,
        pickupCode: pickupCode || undefined,
        pickupStation: stationName || undefined,
        status: stageToLegacyStatus(stage, combined),
        stage,
        stageLabel: FULFILLMENT_STAGE_LABELS[stage],
        lastEvent: lastEvent || undefined,
        lastUpdatedAt: events[0]?.time || str(obj.gmtModified || obj.updateTime) || undefined,
        deliveredAt: stage === "arrived" ? (events[0]?.time || new Date().toISOString()) : undefined,
        events
      });
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") visit(value, depth + 1);
    }
  }

  for (const payload of payloads) {
    visit(payload, 0);
  }

  // Merge order-only placeholders (e.g. mainOrders without mailNo) into concrete waybill/pickup records sharing the same orderId
  const concreteByOrder = new Map<string, string[]>();
  for (const [k, rec] of byKey.entries()) {
    if (!k.startsWith("order:") && rec.orderId) {
      const list = concreteByOrder.get(rec.orderId) ?? [];
      list.push(k);
      concreteByOrder.set(rec.orderId, list);
    }
  }
  for (const [orderId, concreteKeys] of concreteByOrder.entries()) {
    const placeholder = byKey.get(`order:${orderId}`);
    if (!placeholder) continue;
    for (const ck of concreteKeys) {
      const cur = byKey.get(ck);
      if (!cur) continue;
      const genericTitle = !cur.title || cur.title === "Unknown package" || cur.title.startsWith("包裹 ") || cur.title.startsWith("订单 ");
      const mergedTitles = [...new Set([...(placeholder.itemTitles ?? []), ...(cur.itemTitles ?? [])])];
      const mergedIds = [...new Set([...(placeholder.platformItemIds ?? []), ...(cur.platformItemIds ?? [])])];
      byKey.set(ck, enrichPackageRecord({
        ...cur,
        title: genericTitle && placeholder.title ? placeholder.title : cur.title,
        seller: cur.seller || placeholder.seller,
        itemTitles: mergedTitles.length ? mergedTitles : undefined,
        platformItemIds: mergedIds.length ? mergedIds : undefined
      }));
    }
    byKey.delete(`order:${orderId}`);
  }

  return [...byKey.values()];
}

export function tryParseJsonOrJsonp(bodyText: string): unknown | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const jsonpMatch = trimmed.match(/^[a-zA-Z0-9_$]+\s*\(\s*([\s\S]*)\s*\)\s*;?$/);
  if (jsonpMatch?.[1]) {
    try {
      return JSON.parse(jsonpMatch[1]);
    } catch {
      return null;
    }
  }
  return null;
}

function str(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function hashId(seed: string): string {
  return createHash("sha1").update(seed || "pkg").digest("hex").slice(0, 12);
}

function containsAny(text: string, needles: string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}
