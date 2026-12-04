import { join } from "node:path";
import type { BrowserSession } from "../browser/browser-session-manager.js";
import type { PackageRecord } from "../domain/types.js";
import { parsePackageCards } from "./html-parsing.js";
import { enrichPackageRecord, parseInterceptedPayloads } from "./pickup-parser.js";
import type { PackageProvider, ProviderLoginResult, ProviderSyncResult } from "./provider.js";

export const CAINIAO_LOGIN_URL = "https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html";
export const CAINIAO_PACKAGES_URL = "https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html";
export const TAOBAO_WULIU_URL = "https://wuliu.taobao.com/user/order_list_new.htm";

export interface ProviderOptions {
  artifactDir: string;
  now?: () => Date;
}

export class CainiaoProvider implements PackageProvider {
  readonly source = "cainiao" as const;

  constructor(
    private readonly session: BrowserSession,
    private readonly options: ProviderOptions
  ) {}

  async login(): Promise<ProviderLoginResult> {
    const screenshotPath = join(this.options.artifactDir, "login", "cainiao-login.png");
    const capture = await this.session.capturePage(CAINIAO_LOGIN_URL, screenshotPath);

    return {
      provider: this.source,
      status: "manual_action_required",
      loginUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      message:
        "请使用淘宝或菜鸟裹裹扫码登录个人账号（如遇滑块或短信验证请本人在浏览器窗口手动完成）。"
    };
  }

  async syncPackages(): Promise<ProviderSyncResult> {
    const screenshotPath = join(this.options.artifactDir, "sync", "cainiao-packages.png");
    const capture = await this.session.capturePage(CAINIAO_PACKAGES_URL, screenshotPath, {
      scrollSteps: 80,
      tabTexts: ["待取件", "运送中", "已签收", "全部"],
      maxPayloads: 2000
    });
    const fromHtml = parsePackageCards(capture.html, this.source);
    const fromMtop = parseInterceptedPayloads(capture.capturedPayloads ?? [], this.source);
    const merged = mergePackageLists(fromMtop, fromHtml);
    const warnings: string[] = [];
    if (merged.length === 0) {
      warnings.push("未解析到菜鸟包裹记录，可能是登录态尚未完成或已过期，请先扫码登录个人账号。");
    } else if (capture.truncated) {
      warnings.push("菜鸟包裹列表较长，本次已达单轮滚动上限，部分更早历史包裹将在后续同步中继续补齐。");
    }

    return {
      provider: this.source,
      packages: merged,
      capturedUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      warnings
    };
  }
}

export function mergePackageLists(primary: PackageRecord[], secondary: PackageRecord[]): PackageRecord[] {
  const byKey = new Map<string, PackageRecord>();
  const stageRank: Record<string, number> = {
    ordered: 1,
    pending_shipment: 2,
    shipped: 3,
    in_transit: 4,
    arrived: 5
  };

  for (const item of [...primary, ...secondary]) {
    if (item.closed) continue;
    const rec = enrichPackageRecord(item);
    const key = rec.trackingNumber
      ? `waybill:${rec.trackingNumber.toUpperCase()}`
      : rec.pickupCode
        ? `pickup:${rec.orderId ?? ""}:${rec.pickupStation ?? ""}:${rec.pickupCode}`
        : rec.orderId
          ? `order:${rec.orderId}`
          : rec.id;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, rec);
    } else {
      const mergedTitles = [...new Set([...(prev.itemTitles ?? []), ...(rec.itemTitles ?? [])])];
      const mergedIds = [...new Set([...(prev.platformItemIds ?? []), ...(rec.platformItemIds ?? [])])];
      const nextStage =
        (stageRank[rec.stage ?? "ordered"] ?? 1) > (stageRank[prev.stage ?? "ordered"] ?? 1)
          ? rec.stage
          : prev.stage;
      byKey.set(
        key,
        enrichPackageRecord({
          ...prev,
          stage: nextStage,
          title: prev.title && prev.title !== "Unknown package" && !prev.title.startsWith("包裹 ") ? prev.title : rec.title,
          itemTitles: mergedTitles.length ? mergedTitles : undefined,
          platformItemIds: mergedIds.length ? mergedIds : undefined,
          pickupCode: prev.pickupCode || rec.pickupCode,
          pickupStation: prev.pickupStation || rec.pickupStation,
          trackingNumber: prev.trackingNumber || rec.trackingNumber,
          orderId: prev.orderId || rec.orderId,
          carrier: prev.carrier || rec.carrier,
          seller: prev.seller || rec.seller,
          lastEvent: prev.lastEvent || rec.lastEvent,
          events: prev.events.length >= rec.events.length ? prev.events : rec.events
        })
      );
    }
  }

  // Merge order-only placeholders into concrete waybill/pickup entries sharing the same orderId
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
