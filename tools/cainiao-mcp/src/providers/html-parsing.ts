import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import type { Cheerio, CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import {
  FULFILLMENT_STAGE_LABELS,
  type PackageEvent,
  type PackageRecord,
  type PackageSource,
  type PackageStatus
} from "../domain/types.js";
import {
  enrichPackageRecord,
  extractPickupDetails,
  extractPlatformItemIdFromUrl,
  toFulfillmentStage
} from "./pickup-parser.js";

const CARD_SELECTORS = [
  "[data-package-card]",
  "[data-parcel-card]",
  "[id^='shopOrderContainer_']",
  ".package-card",
  ".parcel-card",
  ".order-card",
  ".trade-bought-list-order-container",
  ".logistics-card",
  "[class*='packageItem']",
  "[class*='parcelItem']",
  "[class*='express-item']"
].join(",");

export function parsePackageCards(html: string, source: PackageSource): PackageRecord[] {
  const $ = cheerio.load(html);
  const records: PackageRecord[] = [];

  $(CARD_SELECTORS).each((_, element) => {
    const card = $(element);
    const fullText = collapseWhitespace(card.text());
    const title = textOf($, card, [
      "[data-title]",
      ".package-title",
      ".parcel-title",
      ".order-title",
      "[class^='titleText--']",
      "[class*=' titleText--']",
      "[class*='goodsName']",
      "[class*='itemTitle']"
    ]);
    const statusText = textOf($, card, [
      "[data-status]",
      ".package-status",
      ".parcel-status",
      ".order-status",
      "[class^='shopInfoStatus--']",
      "[class*=' shopInfoStatus--']",
      "[class*='statusDesc']"
    ]);
    const explicitPickupCode = textOf($, card, [
      "[data-pickup-code]",
      ".pickup-code",
      ".got-code",
      "[class*='pickupCode']",
      "[class*='gotCode']",
      "[class*='takeCode']"
    ]);
    const explicitStation = textOf($, card, [
      "[data-pickup-station]",
      ".pickup-station",
      ".station-name",
      "[class*='stationName']"
    ]);
    const trackingNumber = textOf($, card, [
      "[data-tracking-number]",
      ".tracking-number",
      ".mail-no",
      ".waybill-code",
      "[class*='mailNo']"
    ]);
    const carrier = textOf($, card, ["[data-carrier]", ".package-carrier", ".carrier", "[class*='cpName']"]);
    const seller = textOf($, card, ["[data-seller]", ".seller-name", "[class^='shopInfoName--']", "[class*=' shopInfoName--']"]);
    const orderId =
      card.attr("data-order-id") ??
      orderIdFromContainerId(card.attr("id")) ??
      extractOrderId(
        textOf($, card, [
          "[data-order-id]",
          ".order-id",
          "[class^='shopInfoOrderId--']",
          "[class*=' shopInfoOrderId--']"
        ]) || fullText
      );
    const packageUrl = attrOf($, card, ["[data-package-url]", "a[href*='logistics']", "a[href*='track']", "a[href*='wuliu']"], "href");
    const lastUpdatedAt =
      attrOf($, card, ["[data-last-updated]", ".last-updated", "time"], "datetime") ??
      textOf($, card, [
        "[data-last-updated]",
        ".last-updated",
        "[class^='shopInfoOrderTime--']",
        "[class*=' shopInfoOrderTime--']"
      ]);

    const pickupDetails = extractPickupDetails(`${explicitPickupCode} ${explicitStation} ${statusText} ${fullText}`);
    const pickupCode = explicitPickupCode || pickupDetails.pickupCode;
    const pickupStation = explicitStation || pickupDetails.pickupStation;
    const finalTracking = trackingNumber || pickupDetails.trackingNumber || "";
    if (/交易关闭|已取消|订单关闭/.test(statusText) && !finalTracking && !pickupCode) {
      return;
    }
    const platformItemIds: string[] = [];
    card.find("a[href]").each((__, link) => {
      const href = $(link).attr("href");
      const pid = href ? extractPlatformItemIdFromUrl(href) : undefined;
      if (pid && !platformItemIds.includes(pid)) platformItemIds.push(pid);
    });
    const status = toPackageStatus(`${statusText} ${fullText}`);
    const stage = toFulfillmentStage(`${statusText} ${fullText}`, pickupCode);
    const events = parseEvents($, card, status);
    const deliveredAt = status === "delivered" || stage === "arrived" ? events[0]?.time ?? lastUpdatedAt : undefined;
    const computedId =
      card.attr("data-id") ??
      (finalTracking
        ? `${source}-${finalTracking.toUpperCase()}`
        : pickupCode
          ? `${source}-${orderId || "pkg"}-pk-${stablePackageId(source, orderId, pickupCode, pickupStation || "")}`
          : orderId
            ? `${source}-${orderId}`
            : stablePackageId(source, orderId, finalTracking, title));

    records.push(
      enrichPackageRecord({
        id: computedId,
        source,
        title: title || "Unknown package",
        platformItemIds: platformItemIds.length ? platformItemIds : undefined,
        status,
        stage,
        stageLabel: FULFILLMENT_STAGE_LABELS[stage],
        pickupCode: pickupCode || undefined,
        pickupStation: pickupStation || undefined,
        seller: seller || undefined,
        trackingNumber: finalTracking || undefined,
        carrier: carrier || pickupDetails.carrier || undefined,
        orderId: orderId || undefined,
        packageUrl: packageUrl || undefined,
        lastEvent: events[0]?.description || statusText || undefined,
        lastUpdatedAt: lastUpdatedAt || events[0]?.time,
        deliveredAt,
        events,
        raw: {
          statusText
        }
      })
    );
  });

  return records;
}

export function toPackageStatus(text: string): PackageStatus {
  const normalized = text.trim().toLowerCase();

  if (containsAny(normalized, ["待发货", "等待卖家发货", "买家已付款", "已下单", "pending shipment"])) {
    return "pending_shipment";
  }

  if (containsAny(normalized, ["待取件", "取件码", "提货码", "已代收", "已到驿站", "已到达驿站", "已签收", "已收货", "交易成功", "已完成", "delivered", "signed"])) {
    return "delivered";
  }

  if (containsAny(normalized, ["派送中", "正在派送", "out for delivery"])) {
    return "out_for_delivery";
  }

  if (containsAny(normalized, ["异常", "失败", "滞留", "exception", "failed"])) {
    return "exception";
  }

  if (containsAny(normalized, ["运输", "已发货", "卖家已发货", "已揽收", "transit", "shipped", "picked up"])) {
    return "in_transit";
  }

  return "unknown";
}

function parseEvents($: CheerioAPI, card: Cheerio<AnyNode>, status: PackageStatus): PackageEvent[] {
  const events: PackageEvent[] = [];

  card.find("[data-event], .event, .trace-item, .logistics-event").each((_, element) => {
    const event = $(element);
    const description = collapseWhitespace(event.text());
    if (!description) {
      return;
    }

    events.push({
      time: event.attr("data-time") ?? event.find("time").attr("datetime") ?? undefined,
      description
    });
  });

  if (events.length === 0) {
    const description = extractInlineLogisticsEvent(collapseWhitespace(card.text()), status);
    if (description) {
      events.push({ description });
    }
  }

  return events;
}

function textOf($: CheerioAPI, root: Cheerio<AnyNode>, selectors: string[]): string {
  for (const selector of selectors) {
    const node = root.find(selector).first();
    if (node.length > 0) {
      const text = collapseWhitespace(node.text());
      if (text) {
        return text;
      }
    }
  }

  return "";
}

function attrOf(
  $: CheerioAPI,
  root: Cheerio<AnyNode>,
  selectors: string[],
  attribute: string
): string | undefined {
  for (const selector of selectors) {
    const node = root.find(selector).first();
    const value = node.attr(attribute);
    if (value) {
      return value;
    }
  }

  return undefined;
}

function containsAny(text: string, needles: string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function orderIdFromContainerId(id: string | undefined): string | undefined {
  return id?.match(/^shopOrderContainer_(\d+)$/)?.[1];
}

function extractOrderId(text: string): string | undefined {
  return text.match(/订单号[:：]?\s*(\d+)/)?.[1];
}

function extractInlineLogisticsEvent(text: string, status: PackageStatus): string | undefined {
  const patterns = [
    /(?:【菜鸟驿站】|待取件|取件码)[^实付确认再买查看延长加入申请评价]+/,
    /已签收[^实付确认再买查看延长加入申请评价]+/,
    /运输中预计[^实付确认再买查看延长加入申请评价]+/,
    /运输中/,
    /待发货[^实付确认再买查看延长加入申请评价]+/,
    /卖家已发货/
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern)?.[0]?.trim();
    if (match) {
      return match;
    }
  }

  if (status === "in_transit") {
    return "卖家已发货";
  }

  return undefined;
}

function stablePackageId(
  source: PackageSource,
  orderId: string | undefined,
  trackingNumber: string,
  title: string
): string {
  const material = [source, orderId, trackingNumber, title].filter(Boolean).join(":");
  const hash = createHash("sha1").update(material || `${source}:unknown`).digest("hex").slice(0, 12);
  return `${source}-${hash}`;
}
