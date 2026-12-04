import { join } from "node:path";
import type { BrowserSession } from "../browser/browser-session-manager.js";
import { mergePackageLists, TAOBAO_WULIU_URL } from "./cainiao-provider.js";
import { parsePackageCards } from "./html-parsing.js";
import { parseInterceptedPayloads } from "./pickup-parser.js";
import type { PackageProvider, ProviderLoginResult, ProviderSyncResult } from "./provider.js";

const TAOBAO_LOGIN_URL = "https://login.taobao.com/member/login.jhtml";
const TAOBAO_PACKAGES_URL = "https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm";

export interface ProviderOptions {
  artifactDir: string;
  now?: () => Date;
}

export class TaobaoProvider implements PackageProvider {
  readonly source = "taobao" as const;

  constructor(
    private readonly session: BrowserSession,
    private readonly options: ProviderOptions
  ) {}

  async login(): Promise<ProviderLoginResult> {
    const screenshotPath = join(this.options.artifactDir, "login", "taobao-login.png");
    const capture = await this.session.capturePage(TAOBAO_LOGIN_URL, screenshotPath);

    return {
      provider: this.source,
      status: "manual_action_required",
      loginUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      message:
        "请使用淘宝或菜鸟 App 扫描二维码登录（如遇滑块或设备验证请本人在浏览器窗口手动完成）。"
    };
  }

  async syncPackages(): Promise<ProviderSyncResult> {
    const screenshotPath = join(this.options.artifactDir, "sync", "taobao-packages.png");
    const capture = await this.session.capturePage(TAOBAO_PACKAGES_URL, screenshotPath, {
      scrollSteps: 20,
      nextPageSelector: '.pagination-next:not(.pagination-disabled), button:has-text("下一页"):not([disabled])',
      maxPages: 25,
      fetchTaobaoTransit: true,
      maxPayloads: 2000
    });
    const fromHtml = parsePackageCards(capture.html, this.source);
    const fromMtop = parseInterceptedPayloads(capture.capturedPayloads ?? [], this.source);
    let packages = mergePackageLists(fromMtop, fromHtml);

    // Also pull Taobao logistics overview page (wuliu.taobao.com) when logged in so waybill & pickup codes merge automatically
    if (!/login\.taobao\.com|login\.tmall\.com|passport\.taobao\.com/i.test(capture.url)) {
      try {
        const wuliuShot = join(this.options.artifactDir, "sync", "taobao-wuliu.png");
        const wuliuCap = await this.session.capturePage(TAOBAO_WULIU_URL, wuliuShot, {
          scrollSteps: 40,
          maxPayloads: 1000
        });
        const wuliuMtop = parseInterceptedPayloads(wuliuCap.capturedPayloads ?? [], this.source);
        const wuliuHtml = parsePackageCards(wuliuCap.html, this.source);
        packages = mergePackageLists(mergePackageLists(wuliuMtop, wuliuHtml), packages);
      } catch {
        // Optional secondary page; retain primary bought-list packages.
      }
    }

    const warnings: string[] = [];
    if (packages.length === 0) {
      warnings.push("未解析到淘宝订单物流卡片，可能是登录态尚未完成或已过期，请先扫码登录个人账号。");
    } else if (capture.truncated) {
      warnings.push("淘宝历史订单页数较多，本次已达单轮翻页上限。");
    }

    return {
      provider: this.source,
      packages,
      capturedUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      warnings
    };
  }
}
