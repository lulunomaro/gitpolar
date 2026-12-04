import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";
import type { PackageSource } from "../domain/types.js";
import { tryParseJsonOrJsonp } from "../providers/pickup-parser.js";

export interface PageCapture {
  url: string;
  title: string;
  screenshotPath: string;
  html: string;
  capturedPayloads?: unknown[];
  truncated?: boolean;
}

export interface CapturePageOptions {
  scrollSteps?: number;
  tabTexts?: string[];
  nextPageSelector?: string;
  maxPages?: number;
  maxPayloads?: number;
  fetchTaobaoTransit?: boolean;
}

export interface BrowserSession {
  capturePage(url: string, screenshotPath: string, options?: CapturePageOptions): Promise<PageCapture>;
  close?(): Promise<void>;
}

export interface BrowserSessionManagerOptions {
  profileRoot: string;
  headless: boolean;
  navigationTimeoutMs?: number;
  cdpUrl?: string;
  unifiedAliProfile?: boolean;
}

export class BrowserSessionManager {
  private readonly sessions = new Map<string, BrowserSession>();

  constructor(private readonly options: BrowserSessionManagerOptions) {}

  getSession(source: PackageSource): BrowserSession {
    const profileKey =
      this.options.cdpUrl
        ? "cdp"
        : (this.options.unifiedAliProfile !== false && (source === "taobao" || source === "cainiao"))
          ? "ali"
          : source;
    const existing = this.sessions.get(profileKey);
    if (existing) {
      return existing;
    }

    const session = this.options.cdpUrl
      ? new CdpBrowserSession({
          cdpUrl: this.options.cdpUrl,
          navigationTimeoutMs: this.options.navigationTimeoutMs
        })
      : new PlaywrightBrowserSession({
          profileDir: join(this.options.profileRoot, profileKey),
          headless: this.options.headless,
          navigationTimeoutMs: this.options.navigationTimeoutMs
        });
    this.sessions.set(profileKey, session);
    return session;
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.close?.()));
    this.sessions.clear();
  }
}

function shouldCaptureApiUrl(url: string): boolean {
  return /(?:mtop|asyncBought|transit_step|wuliu|guoguo|logistic|package|parcel|express|order)/i.test(url);
}

async function scrollAndCollectDom(
  page: import("playwright").Page,
  options: CapturePageOptions | undefined,
  capturedPayloads: unknown[],
  maxPayloads: number
): Promise<{ html: string; truncated: boolean }> {
  const htmlSnapshots: string[] = [];
  const scrollSteps = Math.max(0, Math.min(options?.scrollSteps ?? 60, 120));
  let truncated = false;

  async function scrollCurrentView(maxSteps: number): Promise<boolean> {
    let prevHeight = 0;
    let stagnant = 0;
    let hitEnd = maxSteps === 0;
    for (let i = 0; i < maxSteps; i++) {
      const dims = await page
        .evaluate(() => {
          const el = document.scrollingElement || document.documentElement || document.body;
          if (!el) return { h: 0, atBottom: true };
          const h = el.scrollHeight;
          window.scrollBy(0, Math.max(800, Math.floor(window.innerHeight * 0.9)));
          return { h, atBottom: window.scrollY + window.innerHeight >= h - 40 };
        })
        .catch(() => ({ h: 0, atBottom: true }));
      await page.waitForTimeout(550);
      if (dims.h <= prevHeight && dims.atBottom) {
        stagnant++;
        if (stagnant >= 2) {
          hitEnd = true;
          break;
        }
      } else {
        stagnant = 0;
      }
      prevHeight = dims.h;
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    return hitEnd;
  }

  await page.waitForTimeout(1800);
  if (scrollSteps > 0) {
    const ended = await scrollCurrentView(scrollSteps);
    if (!ended) truncated = true;
  }
  htmlSnapshots.push(await page.content().catch(() => ""));

  if (options?.tabTexts?.length) {
    for (const tabLabel of options.tabTexts) {
      try {
        const tab = page
          .locator(`[role="tab"]:has-text("${tabLabel}"), li:has-text("${tabLabel}"), div[class*="tab"]:has-text("${tabLabel}"), span[class*="tab"]:has-text("${tabLabel}")`)
          .first();
        if (await tab.isVisible({ timeout: 400 })) {
          await tab.click({ timeout: 1200 });
          await page.waitForTimeout(900);
          if (scrollSteps > 0) {
            const tabEnded = await scrollCurrentView(scrollSteps);
            if (!tabEnded) truncated = true;
          }
          htmlSnapshots.push(await page.content().catch(() => ""));
        }
      } catch {
        // Tab not present on current provider layout.
      }
    }
  }

  const maxPages = Math.max(1, Math.min(options?.maxPages ?? 1, 50));
  if (options?.nextPageSelector && maxPages > 1) {
    let reachedLastPage = false;
    for (let pageIdx = 1; pageIdx < maxPages; pageIdx++) {
      try {
        const nextBtn = page.locator(options.nextPageSelector).first();
        if (!(await nextBtn.isVisible({ timeout: 500 }))) {
          reachedLastPage = true;
          break;
        }
        const isDisabled = await nextBtn.evaluate((el) => {
          const h = el as HTMLElement & { disabled?: boolean };
          return Boolean(
            h.disabled ||
            h.getAttribute("aria-disabled") === "true" ||
            /disabled|next-disabled|pagination-disabled/i.test(h.className || "")
          );
        });
        if (isDisabled) {
          reachedLastPage = true;
          break;
        }
        await nextBtn.click({ timeout: 2000 });
        await page.waitForTimeout(1300);
        if (scrollSteps > 0) await scrollCurrentView(Math.min(scrollSteps, 20));
        htmlSnapshots.push(await page.content().catch(() => ""));
      } catch {
        reachedLastPage = true;
        break;
      }
    }
    if (!reachedLastPage) truncated = true;
  }

  if (options?.fetchTaobaoTransit && page.url().includes("taobao.com") && capturedPayloads.length < maxPayloads) {
    try {
      const orderIds: string[] = [];
      for (const payload of capturedPayloads) {
        if (!payload || typeof payload !== "object") continue;
        const mainOrders = (payload as { mainOrders?: unknown[] }).mainOrders;
        if (!Array.isArray(mainOrders)) continue;
        for (const raw of mainOrders) {
          if (!raw || typeof raw !== "object") continue;
          const o = raw as Record<string, any>;
          const oid = String(o.id || o.orderId || o.bizOrderId || "").trim();
          const st = String(o.statusInfo?.text || o.extra?.statusText || "");
          const hasWaybill = Boolean(o.logisticsInfo?.mailNo || o.mailNo);
          if (oid && !hasWaybill && !/关闭|取消|等待买家付款/.test(st) && orderIds.length < 100 && !orderIds.includes(oid)) {
            orderIds.push(oid);
          }
        }
      }
      if (orderIds.length > 0) {
        const transitResults = await page
          .evaluate(async (ids: string[]) => {
            const out: unknown[] = [];
            for (const id of ids) {
              try {
                const res = await fetch(`/trade/json/transit_step.do?bizOrderId=${encodeURIComponent(id)}`, {
                  credentials: "include"
                });
                if (!res.ok) continue;
                const text = await res.text();
                const trimmed = text.trim();
                const parsed = JSON.parse(trimmed.startsWith("{") ? trimmed : trimmed.replace(/^[a-zA-Z0-9_$]+\s*\(|\)\s*;?$/g, ""));
                if (parsed && typeof parsed === "object") {
                  out.push({ orderId: id, ...parsed });
                }
              } catch {
                // Ignore individual transit lookup errors.
              }
            }
            return out;
          }, orderIds)
          .catch(() => []);
        for (const tr of transitResults) {
          if (capturedPayloads.length < maxPayloads) capturedPayloads.push(tr);
        }
      }
    } catch {
      // Optional transit enrichment is best-effort.
    }
  }

  if (capturedPayloads.length >= maxPayloads) {
    truncated = true;
  }

  return { html: htmlSnapshots.filter(Boolean).join("\n"), truncated };
}

class CdpBrowserSession implements BrowserSession {
  private browser?: Browser;

  constructor(private readonly options: { cdpUrl: string; navigationTimeoutMs?: number }) {}

  async capturePage(url: string, screenshotPath: string, captureOptions?: CapturePageOptions): Promise<PageCapture> {
    if (!this.browser || !this.browser.isConnected()) {
      this.browser = await chromium.connectOverCDP(this.options.cdpUrl);
    }
    const context = this.browser.contexts()[0] ?? (await this.browser.newContext());
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(this.options.navigationTimeoutMs ?? 60_000);
    const maxPayloads = captureOptions?.maxPayloads ?? 2000;
    const capturedPayloads: unknown[] = [];

    page.on("response", async (res) => {
      try {
        if (!shouldCaptureApiUrl(res.url())) return;
        const body = await res.text();
        const parsed = tryParseJsonOrJsonp(body);
        if (parsed && capturedPayloads.length < maxPayloads) capturedPayloads.push(parsed);
      } catch {
        // Ignore aborted or binary responses.
      }
    });

    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const { html: combinedHtml, truncated } = await scrollAndCollectDom(page, captureOptions, capturedPayloads, maxPayloads);
      await mkdir(dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      return {
        url: page.url(),
        title: await page.title(),
        screenshotPath,
        html: combinedHtml || (await page.content()),
        capturedPayloads,
        truncated
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    // Disconnect from CDP without closing the user's open Chrome browser.
    this.browser = undefined;
  }
}

interface PlaywrightBrowserSessionOptions {
  profileDir: string;
  headless: boolean;
  navigationTimeoutMs?: number;
}

function findSystemChrome(): string | undefined {
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
    ];
    return candidates.find((p) => existsSync(p));
  }
  if (process.platform === "linux") {
    const candidates = [
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium"
    ];
    return candidates.find((p) => existsSync(p));
  }
  if (process.platform === "darwin") {
    const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(mac)) return mac;
  }
  return undefined;
}

class PlaywrightBrowserSession implements BrowserSession {
  private context?: BrowserContext;
  private contextPromise?: Promise<BrowserContext>;

  constructor(private readonly options: PlaywrightBrowserSessionOptions) {}

  async capturePage(url: string, screenshotPath: string, captureOptions?: CapturePageOptions): Promise<PageCapture> {
    const context = await this.getContext();
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(this.options.navigationTimeoutMs ?? 60_000);
    const maxPayloads = captureOptions?.maxPayloads ?? 2000;
    const capturedPayloads: unknown[] = [];

    page.on("response", async (res) => {
      try {
        if (!shouldCaptureApiUrl(res.url())) return;
        const body = await res.text();
        const parsed = tryParseJsonOrJsonp(body);
        if (parsed && capturedPayloads.length < maxPayloads) capturedPayloads.push(parsed);
      } catch {
        // Ignore aborted or binary responses.
      }
    });

    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const { html: combinedHtml, truncated } = await scrollAndCollectDom(page, captureOptions, capturedPayloads, maxPayloads);
      await mkdir(dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});

      return {
        url: page.url(),
        title: await page.title(),
        screenshotPath,
        html: combinedHtml || (await page.content()),
        capturedPayloads,
        truncated
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    const active = this.context ?? (await this.contextPromise?.catch(() => undefined));
    this.context = undefined;
    this.contextPromise = undefined;
    await active?.close().catch(() => {});
  }

  private async getContext(): Promise<BrowserContext> {
    if (this.context) {
      return this.context;
    }
    if (this.contextPromise) {
      return this.contextPromise;
    }

    this.contextPromise = (async () => {
      await mkdir(this.options.profileDir, { recursive: true });
      const chromeExe = findSystemChrome();
      const ctx = await chromium.launchPersistentContext(this.options.profileDir, {
        ...(chromeExe ? { executablePath: chromeExe } : {}),
        headless: this.options.headless,
        viewport: { width: 1366, height: 900 },
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        args: [
          "--disable-blink-features=AutomationControlled",
          ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])
        ]
      });
      this.context = ctx;
      return ctx;
    })().catch((err) => {
      this.contextPromise = undefined;
      throw err;
    });

    return this.contextPromise;
  }
}
