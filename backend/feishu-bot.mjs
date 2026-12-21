/**
 * @file       feishu-bot.mjs
 * @brief      通用飞书机器人应用凭据解析、用户飞书通知偏好（user_notification_settings）与交互卡片投递层。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { feishuPolicy } from './feishu-access.mjs';
import { db, now } from './store.mjs';

const APP_FALLBACK_CODES = new Set([
  10011,
  230002,
  230006,
  230013,
  230017,
  230027,
  99991401,
  99991663,
  99991672,
]);

const TOKEN_INVALID_CODES = new Set([
  99991661,
  99991663,
  99991664,
  99991668,
]);

const INVALID_OPEN_ID_CODES = new Set([
  230001,
  99992351,
  99992360,
  99992361,
]);

db.exec(`
  CREATE TABLE IF NOT EXISTS user_notification_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    feishu_notify_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`);

const tokenCache = new Map();
const tokenInflight = new Map();

export function isUserFeishuNotifyEnabled(userId) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return false;
  const row = db.prepare('SELECT feishu_notify_enabled FROM user_notification_settings WHERE user_id = ?').get(uid);
  return row ? Boolean(row.feishu_notify_enabled) : true;
}

export function setUserFeishuNotifyEnabled(userId, enabled, at = now()) {
  const uid = Number(userId);
  const val = enabled ? 1 : 0;
  db.prepare(`
    INSERT INTO user_notification_settings(user_id, feishu_notify_enabled, updated_at)
    VALUES(?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET feishu_notify_enabled = excluded.feishu_notify_enabled, updated_at = excluded.updated_at
  `).run(uid, val, at);
  return Boolean(val);
}

function readExplicitCliApp() {
  const explicitDir = process.env.FEISHU_CLI_CONFIG_DIR?.trim() || process.env.LARKSUITE_CLI_CONFIG_DIR?.trim();
  if (!explicitDir) return null;
  const cfgPath = join(resolve(explicitDir), 'config.json');
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (!Array.isArray(parsed?.apps) || !parsed.apps.length) return null;
    const selector = process.env.FEISHU_CLI_PROFILE?.trim()
      || process.env.LARKSUITE_CLI_PROFILE?.trim()
      || parsed.currentApp;
    const selected = selector
      ? parsed.apps.find(app => app?.name === selector) || parsed.apps.find(app => app?.appId === selector)
      : parsed.apps[0];
    if (typeof selected?.appId !== 'string' || typeof selected?.appSecret !== 'string') return null;
    const appId = selected.appId.trim();
    const appSecret = selected.appSecret.trim();
    if (!appId || !appSecret) return null;
    return { appId, appSecret, source: 'cli' };
  } catch {
    return null;
  }
}

export function resolveFeishuBotApps() {
  const loginId = process.env.FEISHU_LOGIN_APP_ID?.trim() || '';
  const loginSecret = process.env.FEISHU_LOGIN_APP_SECRET?.trim() || '';
  const dedicatedLogin = Boolean(loginId || loginSecret);

  const raw = [
    {
      appId: process.env.FEISHU_NOTIFY_APP_ID?.trim(),
      appSecret: process.env.FEISHU_NOTIFY_APP_SECRET?.trim(),
      source: 'notify',
    },
    {
      appId: process.env.FEISHU_APP_ID?.trim(),
      appSecret: process.env.FEISHU_APP_SECRET?.trim(),
      source: 'app',
      issuesWebOpenId: !dedicatedLogin,
    },
    {
      appId: loginId,
      appSecret: loginSecret,
      source: 'login',
      issuesWebOpenId: dedicatedLogin,
    },
    readExplicitCliApp(),
  ].filter(entry => typeof entry?.appId === 'string' && entry.appId && typeof entry?.appSecret === 'string' && entry.appSecret);

  const byId = new Map();
  for (const entry of raw) {
    const existing = byId.get(entry.appId);
    if (existing) {
      existing.sources.add(entry.source);
      if (entry.issuesWebOpenId) existing.issuesWebOpenId = true;
    } else {
      byId.set(entry.appId, {
        appId: entry.appId,
        appSecret: entry.appSecret,
        source: entry.source,
        sources: new Set([entry.source]),
        issuesWebOpenId: Boolean(entry.issuesWebOpenId),
      });
    }
  }
  return [...byId.values()];
}

export function feishuNotifyConfigured() {
  return resolveFeishuBotApps().length > 0;
}

async function fetchAppTenantToken(app, signal) {
  const cached = tokenCache.get(app.appId);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  if (!tokenInflight.has(app.appId)) {
    const work = (async () => {
      const timeoutSignal = AbortSignal.timeout(10_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const accountsBase = process.env.NODE_ENV === 'test' && process.env.FEISHU_MOCK_ORIGIN
        ? process.env.FEISHU_MOCK_ORIGIN.replace(/\/+$/, '')
        : 'https://accounts.feishu.cn';
      const response = await fetch(accountsBase + '/oauth/v3/token', {
        method: 'POST',
        redirect: 'error',
        signal: combinedSignal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: app.appId,
          client_secret: app.appSecret,
        }),
      });
      const value = await response.json().catch(() => ({}));
      if (!response.ok || typeof value.access_token !== 'string' || !Number.isFinite(value.expires_in) || value.expires_in <= 0) {
        const err = new Error(`飞书应用认证失败（状态码 ${value.code ?? response.status}）`);
        err.feishuCode = value.code ?? response.status;
        err.appFallback = true;
        throw err;
      }
      tokenCache.set(app.appId, {
        token: value.access_token,
        expires: Date.now() + value.expires_in * 1000,
      });
      return value.access_token;
    })().finally(() => {
      tokenInflight.delete(app.appId);
    });
    tokenInflight.set(app.appId, work);
  }
  return tokenInflight.get(app.appId);
}

export function resolveRecipientTargets(userId, { roleLabel = '负责人', kindLabel = '采购通知', ignoreUserSwitch = false } = {}) {
  if (!ignoreUserSwitch && !isUserFeishuNotifyEnabled(userId)) {
    return { targets: [], reason: '该成员已在通知设置中关闭「接收飞书通知」。', disabledByUser: true };
  }
  const row = db.prepare(`
    SELECT
      u.id AS userId,
      f.open_id AS fiOpenId,
      f.tenant_key AS fiTenant,
      w.open_id AS pwOpenId,
      w.tenant_key AS pwTenant,
      d.union_id AS dirUnionId,
      d.tenant_key AS dirTenant,
      d.listed AS dirListed,
      d.pending AS dirPending,
      sf.union_id AS fiUnionId,
      sw.union_id AS pwUnionId,
      EXISTS(SELECT 1 FROM site_administrators sa WHERE sa.user_id = u.id) AS isSuperAdmin
    FROM users u
    LEFT JOIN feishu_identities f ON f.user_id = u.id
    LEFT JOIN personal_workspaces w ON w.user_id = u.id
    LEFT JOIN feishu_directory_members d ON d.user_id = u.id
    LEFT JOIN feishu_login_subjects sf ON sf.tenant_key = f.tenant_key AND sf.open_id = f.open_id
    LEFT JOIN feishu_login_subjects sw ON sw.tenant_key = w.tenant_key AND sw.open_id = w.open_id
    WHERE u.id = ?
  `).get(userId);
  if (!row) return { targets: [], reason: '找不到接收人账号。' };

  if (row.dirListed === 0 && (!row.fiOpenId || !row.isSuperAdmin)) {
    return { targets: [], reason: `该成员已不在飞书可见通讯录中，跳过${kindLabel}。` };
  }

  const policy = feishuPolicy();
  const tenantAllowed = (tenant, ...openIds) => {
    if (!tenant) return false;
    if (row.fiOpenId && row.fiTenant === tenant) return true;
    const trusted = Boolean(db.prepare('SELECT 1 FROM feishu_trusted_tenants WHERE tenant_key = ?').get(tenant));
    return policy.admits(tenant, trusted, ...openIds.filter(Boolean));
  };

  const targets = [];

  let unionId = '';
  if (row.fiUnionId && tenantAllowed(row.fiTenant, row.fiOpenId)) {
    unionId = row.fiUnionId;
  } else if (row.pwUnionId && row.dirPending !== 1 && tenantAllowed(row.pwTenant, row.pwOpenId)) {
    unionId = row.pwUnionId;
  } else if (row.dirUnionId && row.dirListed === 1 && tenantAllowed(row.dirTenant, row.pwOpenId)) {
    unionId = row.dirUnionId;
  }
  if (unionId) {
    targets.push({ receiveIdType: 'union_id', receiveId: unionId });
  }

  let openId = '';
  if (row.fiOpenId && tenantAllowed(row.fiTenant, row.fiOpenId)) {
    openId = row.fiOpenId;
  } else if (row.pwOpenId && row.dirPending !== 1 && tenantAllowed(row.pwTenant, row.pwOpenId)) {
    openId = row.pwOpenId;
  }
  if (openId) {
    targets.push({ receiveIdType: 'open_id', receiveId: openId });
  }

  if (!targets.length) {
    return { targets: [], reason: `该${roleLabel}账号尚未绑定可投递的团队飞书身份。` };
  }
  return { targets, reason: '' };
}

function parseRateLimitSeconds(headers) {
  const retryAfter = Number(headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter;
  const feishuReset = Number(headers?.get?.('x-ogw-ratelimit-reset'));
  if (Number.isFinite(feishuReset) && feishuReset > 0) return feishuReset;
  return 0;
}

function formatFeishuError(statusCode, bodyValue) {
  const code = bodyValue?.code ?? statusCode;
  if (code === 99991672 || code === 230027) {
    return '飞书应用缺少发消息权限（请在飞书开放平台开通 im:message:send_as_bot 权限并发布版本）。';
  }
  if (code === 230002 || code === 230006 || code === 230017 || code === 10011) {
    return '飞书应用尚未启用机器人能力（请在飞书开放平台开启「机器人」应用能力并发布版本）。';
  }
  if (code === 230013) {
    return '接收人不在当前飞书应用的可见范围内（请在飞书开放平台扩大应用可用性范围）。';
  }
  if (code === 99992364 || INVALID_OPEN_ID_CODES.has(code)) {
    return `接收人飞书身份标识与当前发信应用不匹配或无效（错误码 ${code}）。`;
  }
  if (statusCode === 429 || code === 99991400) {
    return '飞书消息接口触发频率限制，稍后将按限流窗口自动补发。';
  }
  return `飞书消息发送失败（错误码 ${code}）。`;
}

async function sendViaApp(app, target, row, cardContent, signal) {
  for (let tokenTry = 0; tokenTry < 2; tokenTry++) {
    const token = await fetchAppTenantToken(app, signal);
    const timeoutSignal = AbortSignal.timeout(12_000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const openApiBase = process.env.NODE_ENV === 'test' && process.env.FEISHU_MOCK_ORIGIN
      ? process.env.FEISHU_MOCK_ORIGIN.replace(/\/+$/, '')
      : 'https://open.feishu.cn';
    const url = openApiBase + '/open-apis/im/v1/messages?receive_id_type=' + encodeURIComponent(target.receiveIdType);
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: combinedSignal,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        receive_id: target.receiveId,
        msg_type: 'interactive',
        content: cardContent,
        uuid: row.id,
      }),
    });
    const value = await response.json().catch(() => ({}));
    if (response.ok && value.code === 0) {
      return {
        ok: true,
        appId: app.appId,
        receiveIdType: target.receiveIdType,
        receiveId: target.receiveId,
        messageId: typeof value.data?.message_id === 'string' ? value.data.message_id : '',
      };
    }
    const code = value.code ?? response.status;
    if ((response.status === 401 || TOKEN_INVALID_CODES.has(code)) && tokenTry === 0) {
      tokenCache.delete(app.appId);
      continue;
    }
    if (response.status === 401 || TOKEN_INVALID_CODES.has(code)) {
      tokenCache.delete(app.appId);
    }
    return {
      ok: false,
      code,
      appFallback: APP_FALLBACK_CODES.has(code),
      invalidOpenId: target.receiveIdType === 'open_id' && INVALID_OPEN_ID_CODES.has(code),
      invalidUnionId: target.receiveIdType === 'union_id' && code === 99992364,
      retryAfterSec: parseRateLimitSeconds(response.headers),
      errorMessage: formatFeishuError(response.status, value),
    };
  }
  return { ok: false, errorMessage: '飞书应用令牌刷新失败。', retryAfterSec: 0 };
}

function orderAppsForOpenId(apps) {
  return [...apps].sort((a, b) => Number(b.issuesWebOpenId) - Number(a.issuesWebOpenId));
}

export async function deliverFeishuCardToTargets({ targets, uuid, cardContent, apps, signal }) {
  const unionTarget = targets.find(t => t.receiveIdType === 'union_id') || null;
  const openTarget = targets.find(t => t.receiveIdType === 'open_id') || null;
  const rowRef = { id: uuid };

  let primaryError = '';
  let retryAfterSec = 0;

  if (unionTarget) {
    for (let i = 0; i < apps.length; i++) {
      const app = apps[i];
      try {
        let outcome = await sendViaApp(app, unionTarget, rowRef, cardContent, signal);
        if (!outcome.ok && outcome.invalidUnionId && openTarget && app.issuesWebOpenId) {
          outcome = await sendViaApp(app, openTarget, rowRef, cardContent, signal);
        }
        if (outcome.ok) {
          return { kind: 'sent', ...outcome };
        }
        if (!primaryError) primaryError = outcome.errorMessage;
        if (outcome.retryAfterSec > retryAfterSec) retryAfterSec = outcome.retryAfterSec;
        if (!(outcome.appFallback && i + 1 < apps.length)) {
          break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!primaryError) {
          primaryError = error?.appFallback ? error.message : '飞书消息服务暂不可达，将自动重试。';
        }
        if (!(error?.appFallback && i + 1 < apps.length)) {
          break;
        }
      }
    }
  } else if (openTarget) {
    const orderedApps = orderAppsForOpenId(apps);
    for (let i = 0; i < orderedApps.length; i++) {
      const app = orderedApps[i];
      try {
        const outcome = await sendViaApp(app, openTarget, rowRef, cardContent, signal);
        if (outcome.ok) {
          return { kind: 'sent', ...outcome };
        }
        if (!primaryError) primaryError = outcome.errorMessage;
        if (outcome.retryAfterSec > retryAfterSec) retryAfterSec = outcome.retryAfterSec;
        if (!((outcome.appFallback || outcome.invalidOpenId) && i + 1 < orderedApps.length)) {
          break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!primaryError) {
          primaryError = error?.appFallback ? error.message : '飞书消息服务暂不可达，将自动重试。';
        }
        if (!(error?.appFallback && i + 1 < orderedApps.length)) {
          break;
        }
      }
    }
  }

  return {
    kind: 'failed',
    errorMessage: primaryError || '飞书消息发送失败。',
    retryAfterSec,
  };
}
