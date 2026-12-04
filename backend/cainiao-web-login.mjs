import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root } from './config.mjs';
import { fail } from './auth.mjs';

const QR_TTL_MS = 180_000;
const RECENT_AUTH_TTL_MS = 30_000;
const MAX_CONCURRENT_QR = 4;
const activeSessions = new Map();
const recentAuthResults = new Map();

function findChromeExecutable() {
  if (process.env.CAINIAO_CHROME_PATH && existsSync(process.env.CAINIAO_CHROME_PATH)) {
    return process.env.CAINIAO_CHROME_PATH;
  }
  if (process.platform === 'win32') {
    for (const p of [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ]) {
      if (existsSync(p)) return p;
    }
  } else if (process.platform === 'linux') {
    for (const p of [
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
    ]) {
      if (existsSync(p)) return p;
    }
  } else if (process.platform === 'darwin') {
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(mac)) return mac;
  }
  return undefined;
}

async function loadPlaywrightChromium() {
  const pwEntry = resolve(root, 'tools', 'cainiao-mcp', 'node_modules', 'playwright', 'index.mjs');
  if (!existsSync(pwEntry)) {
    fail(503, '服务器尚未安装 Playwright 浏览器驱动（tools/cainiao-mcp/node_modules/playwright）。');
  }
  const mod = await import(pathToFileURL(pwEntry).href);
  return mod.chromium;
}

function loginTargetUrl(provider) {
  if (provider === 'jd') {
    return 'https://passport.jd.com/new/login.aspx?ReturnUrl=' + encodeURIComponent('https://order.jd.com/center/list.action');
  }
  const redirect = provider === 'taobao'
    ? 'https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm'
    : 'https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html';
  return 'https://login.taobao.com/member/login.jhtml?redirectURL=' + encodeURIComponent(redirect);
}

function isLoginGatewayUrl(urlStr, provider) {
  if (!urlStr) return true;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (provider === 'jd') {
      return host.includes('passport.jd.com') || host.includes('safe.jd.com');
    }
    return (
      host.includes('login.taobao.com') ||
      host.includes('login.tmall.com') ||
      host.includes('passport.taobao.com') ||
      host.includes('havanalogin') ||
      u.pathname.includes('/login.htm') ||
      u.pathname.includes('/login.jhtml')
    );
  } catch {
    return true;
  }
}

async function detectAuthenticated(context, page, provider) {
  const url = page.url();
  if (!url.startsWith('https://')) return false;
  const cookies = await context.cookies().catch(() => []);
  if (provider === 'jd') {
    const hasPtKey = cookies.some(c => c.name === 'pt_key' && c.value);
    return hasPtKey && !isLoginGatewayUrl(url, provider);
  }
  const hasIdentityCookie = cookies.some(c => ['unb', 'lgc', '_nk_', 'csg'].includes(c.name) && c.value);
  const hasSessionCookie = cookies.some(c => c.name === 'cookie2' && c.value);
  if (!isLoginGatewayUrl(url, provider) && (hasIdentityCookie || hasSessionCookie)) {
    return true;
  }
  return false;
}

async function captureQrBoxDataUrl(page) {
  const selectors = [
    '.extra-login-content',
    '.qrcode-login',
    '#qrcode-img',
    '.login-form',
    '.login-box',
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 300 })) {
        const box = await loc.boundingBox();
        if (box && box.width >= 120 && box.height >= 120) {
          const buf = await loc.screenshot({ type: 'png' });
          return `data:image/png;base64,${buf.toString('base64')}`;
        }
      }
    } catch {
      // Try next selector
    }
  }
  const full = await page.screenshot({ type: 'png' });
  return `data:image/png;base64,${full.toString('base64')}`;
}

async function writeSavedAuthMeta(userDir, provider) {
  try {
    const dir = join(userDir, 'data');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'auth-state.json');
    let prev = {};
    try { prev = JSON.parse(await readFile(file, 'utf8')); } catch {}
    const nowIso = new Date().toISOString();
    prev[provider === 'jd' ? 'jd' : 'ali'] = { provider, authenticatedAt: nowIso };
    prev.lastAuthenticatedAt = nowIso;
    prev.lastProvider = provider;
    await writeFile(file, JSON.stringify(prev, null, 2), 'utf8');
  } catch {
    // Non-fatal metadata write
  }
}

export function readSavedAuthMetaSync(userDir) {
  if (!userDir) return { hasSavedSession: false, lastAuthenticatedAt: null, lastProvider: null };
  const aliCookie1 = join(userDir, 'browser-profiles', 'ali', 'Default', 'Cookies');
  const aliCookie2 = join(userDir, 'browser-profiles', 'ali', 'Default', 'Network', 'Cookies');
  const jdCookie1 = join(userDir, 'browser-profiles', 'jd', 'Default', 'Cookies');
  const jdCookie2 = join(userDir, 'browser-profiles', 'jd', 'Default', 'Network', 'Cookies');
  const hasCookieFile = [aliCookie1, aliCookie2, jdCookie1, jdCookie2].some(p => existsSync(p));
  let meta = {};
  try {
    meta = JSON.parse(readFileSync(join(userDir, 'data', 'auth-state.json'), 'utf8'));
  } catch {}
  return {
    hasSavedSession: Boolean(hasCookieFile || meta.lastAuthenticatedAt),
    lastAuthenticatedAt: meta.lastAuthenticatedAt || null,
    lastProvider: meta.lastProvider || null,
  };
}

export function getActiveQrSummary(userId) {
  const s = activeSessions.get(userId);
  if (!s) return null;
  if (Date.now() >= s.expiresAt) {
    closeWebQrSession(userId).catch(() => {});
    return null;
  }
  return {
    active: true,
    provider: s.provider,
    status: s.status,
    qrDataUrl: s.lastQrDataUrl,
    message: s.message,
    expiresAt: new Date(s.expiresAt).toISOString(),
  };
}

export async function closeWebQrSession(userId, expectedSession = null) {
  const current = activeSessions.get(userId);
  const target = expectedSession || current;
  if (!target) return false;
  if (current === target) {
    activeSessions.delete(userId);
  }
  clearTimeout(target.timer);
  if (target.watchTimer) clearInterval(target.watchTimer);
  try {
    await target.context?.close();
  } catch {}
  return current === target;
}

function recordAuthenticatedResult(userId, provider, message, onAuthenticated) {
  const result = {
    active: false,
    provider,
    status: 'authenticated',
    autoSyncTriggered: true,
    qrDataUrl: null,
    message,
  };
  recentAuthResults.set(userId, {
    result,
    expiresAt: Date.now() + RECENT_AUTH_TTL_MS,
  });
  if (typeof onAuthenticated === 'function') {
    Promise.resolve()
      .then(() => onAuthenticated(userId, provider))
      .catch(() => {});
  }
  return result;
}

export async function startWebQrLogin(userId, runtime, provider = 'cainiao', { onAuthenticated } = {}) {
  const cleanProvider = ['cainiao', 'taobao', 'jd'].includes(provider) ? provider : 'cainiao';
  recentAuthResults.delete(userId);
  await closeWebQrSession(userId);

  if (!runtime.userDir) {
    fail(400, '当前菜鸟 MCP 模式不支持内置网页二维码会话。');
  }

  // Deterministic mock mode for automated tests
  if (process.env.CAINIAO_QR_TEST_MOCK === '1') {
    const expiresAt = Date.now() + 60_000;
    const mockPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const entry = {
      userId,
      userDir: runtime.userDir,
      provider: cleanProvider,
      status: 'waiting_scan',
      lastQrDataUrl: mockPng,
      message: '请使用手机淘宝或菜鸟 App 扫描二维码登录。',
      expiresAt,
      polls: 0,
      timer: null,
      onAuthenticated,
      mock: true,
    };
    entry.timer = setTimeout(() => closeWebQrSession(userId, entry).catch(() => {}), 60_000);
    entry.timer.unref?.();
    activeSessions.set(userId, entry);
    return {
      active: true,
      provider: cleanProvider,
      status: entry.status,
      qrDataUrl: entry.lastQrDataUrl,
      message: entry.message,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  // Evict oldest session if global concurrency cap reached
  if (activeSessions.size >= MAX_CONCURRENT_QR) {
    const oldestUserId = activeSessions.keys().next().value;
    if (oldestUserId !== undefined) await closeWebQrSession(oldestUserId);
  }

  const chromium = await loadPlaywrightChromium();
  const chromeExe = findChromeExecutable();
  const profileKey = cleanProvider === 'jd' ? 'jd' : 'ali';
  const profilePath = join(runtime.userDir, 'browser-profiles', profileKey);
  await mkdir(profilePath, { recursive: true });

  let context;
  try {
    context = await chromium.launchPersistentContext(profilePath, {
      ...(chromeExe ? { executablePath: chromeExe } : {}),
      headless: true,
      viewport: { width: 1100, height: 760 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      args: [
        '--disable-blink-features=AutomationControlled',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      ],
    });
  } catch (err) {
    fail(502, `无法在服务器启动二维码登录浏览器：${err.message}`);
  }

  try {
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultNavigationTimeout(25_000);
    await page.goto(loginTargetUrl(cleanProvider), { waitUntil: 'domcontentloaded' });

    // Wait up to 6s for QR canvas/image or immediate authenticated redirect
    await Promise.race([
      page.waitForSelector('#qrcode-img canvas, #qrcode-img img:not(#qrcode-img-guide), .qrcode-img img', { timeout: 6500 }).catch(() => {}),
      page.waitForFunction(() => !location.hostname.includes('login.') && !location.hostname.includes('passport.'), { timeout: 6500 }).catch(() => {}),
    ]);
    await page.waitForTimeout(800);

    // If existing cookies already logged straight in!
    if (await detectAuthenticated(context, page, cleanProvider)) {
      await page.waitForTimeout(1200);
      await writeSavedAuthMeta(runtime.userDir, cleanProvider);
      await context.close().catch(() => {});
      return recordAuthenticatedResult(
        userId,
        cleanProvider,
        '检测到已保存的有效登录态，正在后台自动同步全部菜鸟包裹…',
        onAuthenticated
      );
    }

    // For JD, switch to QR tab if needed (strictly login-tab switch only)
    if (cleanProvider === 'jd') {
      await page.locator('.login-tab-l, a:has-text("扫码登录")').first().click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(800);
    }

    const qrDataUrl = await captureQrBoxDataUrl(page);
    const expiresAt = Date.now() + QR_TTL_MS;
    const message = cleanProvider === 'jd'
      ? '请打开京东 App 扫描下方二维码，并在手机上确认登录。'
      : '请打开手机淘宝或菜鸟 App 扫描下方二维码，并在手机上点「确认登录」。';

    const sessionObj = {
      userId,
      userDir: runtime.userDir,
      provider: cleanProvider,
      context,
      page,
      status: 'waiting_scan',
      lastQrDataUrl: qrDataUrl,
      message,
      expiresAt,
      polling: false,
      timer: null,
      watchTimer: null,
      onAuthenticated,
    };
    sessionObj.timer = setTimeout(() => { closeWebQrSession(userId, sessionObj).catch(() => {}); }, QR_TTL_MS);
    sessionObj.timer.unref?.();
    sessionObj.watchTimer = setInterval(() => {
      if (activeSessions.get(userId) === sessionObj) {
        pollWebQrLogin(userId).catch(() => {});
      }
    }, 2500);
    sessionObj.watchTimer.unref?.();

    activeSessions.set(userId, sessionObj);

    return {
      active: true,
      provider: cleanProvider,
      status: 'waiting_scan',
      qrDataUrl,
      message,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  } catch (err) {
    await context.close().catch(() => {});
    fail(502, `加载扫码登录二维码失败：${err.message}`);
  }
}

export async function pollWebQrLogin(userId, { consumeRecent = false } = {}) {
  const s = activeSessions.get(userId);
  if (!s) {
    const recent = recentAuthResults.get(userId);
    if (recent && Date.now() < recent.expiresAt) {
      if (consumeRecent) recentAuthResults.delete(userId);
      return recent.result;
    }
    if (recent) recentAuthResults.delete(userId);
    return { active: false, status: 'idle', qrDataUrl: null, message: '当前没有进行中的扫码会话。' };
  }
  if (Date.now() >= s.expiresAt) {
    await closeWebQrSession(userId, s);
    return { active: false, provider: s.provider, status: 'expired', qrDataUrl: null, message: '二维码已超时关闭，请点击「刷新二维码」再试。' };
  }

  if (s.mock) {
    s.polls++;
    if (s.polls >= 1) {
      await writeSavedAuthMeta(s.userDir, s.provider);
      const prov = s.provider;
      const hook = s.onAuthenticated;
      await closeWebQrSession(userId, s);
      const res = recordAuthenticatedResult(
        userId,
        prov,
        '扫码登录成功！会话已保存，正在自动同步全部包裹…',
        hook
      );
      if (consumeRecent) recentAuthResults.delete(userId);
      return res;
    }
    return getActiveQrSummary(userId);
  }

  if (s.polling) {
    return getActiveQrSummary(userId);
  }

  s.polling = true;
  try {
    if (await detectAuthenticated(s.context, s.page, s.provider)) {
      // Allow cross-domain Cainiao/Taobao redirect cookies to finish writing before closing persistent context
      if (s.provider === 'cainiao' && !s.page.url().includes('cainiao.com')) {
        await s.page.goto('https://page.cainiao.com/guoguo/app-myexpress-taobao/index.html', { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {});
      }
      await s.page.waitForTimeout(1200).catch(() => {});
      await writeSavedAuthMeta(s.userDir, s.provider);
      const prov = s.provider;
      const hook = s.onAuthenticated;
      const wasActive = await closeWebQrSession(userId, s);
      const res = recordAuthenticatedResult(
        userId,
        prov,
        '扫码登录成功！已保存菜鸟 / 淘宝授权会话，正在后台自动同步全部快递…',
        wasActive ? hook : null
      );
      if (consumeRecent) recentAuthResults.delete(userId);
      return res;
    }

    const bodyText = await s.page.locator('.extra-login-content, .qrcode-login, .login-box, body').first().innerText({ timeout: 1500 }).catch(() => '');
    if (/扫描成功|已扫描|请在手机上确认|确认登录/.test(bodyText)) {
      s.status = 'scanned';
      s.message = '已扫码！请在手机上点击「确认登录」完成授权…';
    } else if (/二维码已失效|二维码过期|请点击刷新/.test(bodyText)) {
      s.status = 'expired';
      s.message = '二维码已失效，请点击「刷新二维码」重新生成。';
    } else {
      s.status = 'waiting_scan';
    }

    const freshQr = await captureQrBoxDataUrl(s.page).catch(() => null);
    if (freshQr) s.lastQrDataUrl = freshQr;

    return getActiveQrSummary(userId);
  } finally {
    s.polling = false;
  }
}
