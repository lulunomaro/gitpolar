#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { loadConfig } from "../config.js";
import type { PackageSource } from "../domain/types.js";

const LOGIN_URLS: Record<PackageSource, string> = {
  taobao: "https://login.taobao.com/member/login.jhtml",
  jd: "https://passport.jd.com/new/login.aspx",
  cainiao: "https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html"
};

export function getProviderLoginUrl(provider: string): string {
  if (provider !== "taobao" && provider !== "jd" && provider !== "cainiao") {
    throw new Error(`Unsupported provider: ${provider}`);
  }

  return LOGIN_URLS[provider];
}

function findSystemChrome(): string | undefined {
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
    ];
    return candidates.find((p) => existsSync(p));
  }
  return undefined;
}

async function main(): Promise<void> {
  const provider = process.argv[2] ?? "cainiao";
  const config = loadConfig();
  const profileKey = config.unifiedAliProfile && (provider === "taobao" || provider === "cainiao") ? "ali" : provider;
  const profileDir = join(config.profileDir, profileKey);
  await mkdir(profileDir, { recursive: true });

  const chromeExe = findSystemChrome();
  const context = await chromium.launchPersistentContext(profileDir, {
    ...(chromeExe ? { executablePath: chromeExe } : {}),
    headless: false,
    viewport: { width: 1366, height: 900 },
    locale: "zh-CN",
    timezoneId: config.timezone,
    args: ["--disable-blink-features=AutomationControlled"]
  });

  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(getProviderLoginUrl(provider), { waitUntil: "domcontentloaded" });

  console.log(`已打开 ${provider} 个人账号登录页（淘宝与菜鸟共用登录会话）。请用手机扫码完成登录，登录完成后直接关闭浏览器窗口或按 Ctrl+C 即可保存登录态。`);
  await new Promise<void>((resolve) => {
    context.once("close", () => resolve());
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });

  await context.close().catch(() => {});
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] === currentFile) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
