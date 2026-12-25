/**
 * @file       sse-hub.mjs
 * @brief      Web / Android 后台 SSE 实时连接池、心跳保活、凭证失效断连、Android 在线活跃度与飞书离线兜底调度（Layer 1）。
 */

import { db, getAccountAccess } from '../store.mjs';
import { cookies, hash } from '../auth.mjs';
import { authProvider, cookieName, origin, personalWorkspacesEnabled } from '../config.mjs';
import {
  deliverFeishuCardToTargets,
  feishuNotifyConfigured,
  isUserFeishuNotifyEnabled,
  resolveFeishuBotApps,
  resolveRecipientTargets,
} from '../feishu-bot.mjs';
import { FEISHU_FALLBACK_CATEGORY_META } from './schema.mjs';

const MAX_NOTIFY_SSE_PER_CREDENTIAL = 3;
const MAX_ANDROID_BG_SSE_PER_CREDENTIAL = 1;
const MAX_AUX_SSE_PER_CREDENTIAL = 2;
const SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_FEISHU_OFFLINE_GRACE_MS = 4_000;

// Android 客户端拉取游标与活跃时间内存表过期清理阈值，防止长期运行无限堆积
const ANDROID_TRACKING_TTL_MS = 24 * 60 * 60 * 1000;
const ANDROID_TRACKING_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const MAX_ANDROID_TRACKED_USERS = 4096;

const sseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, isAndroidApp, keepAlive }>
const androidBgSseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, isAndroidApp, keepAlive }>
const auxSseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, requireTeam }>

// 按最近活跃时间升序维护（每次更新 delete + set）：userId -> { lastActivityAt, lastPullNotifId, lastPullChatId }
const androidClientState = new Map();
let lastAndroidPruneAt = 0;

const pendingFeishuTimers = new Set();
let feishuFallbackAbort = new AbortController();

export function isAndroidAppRequest(req) {
  return /GitpolarAndroid\//i.test(String(req?.headers?.['user-agent'] || ''));
}

function hasAndroidSocketWithoutValidation(uid) {
  const bgSet = androidBgSseClients.get(uid);
  if (bgSet && bgSet.size > 0) return true;
  const fgSet = sseClients.get(uid);
  if (fgSet) {
    for (const entry of fgSet) {
      if (entry.isAndroidApp && !entry.res.writableEnded && !entry.res.destroyed) return true;
    }
  }
  return false;
}

function pruneAndroidClientState(nowMs = Date.now()) {
  if (
    nowMs - lastAndroidPruneAt < ANDROID_TRACKING_PRUNE_INTERVAL_MS &&
    androidClientState.size <= MAX_ANDROID_TRACKED_USERS
  ) {
    return;
  }
  lastAndroidPruneAt = nowMs;

  for (const [uid, st] of androidClientState) {
    if (nowMs - st.lastActivityAt <= ANDROID_TRACKING_TTL_MS) break;
    if (!hasAndroidSocketWithoutValidation(uid)) {
      androidClientState.delete(uid);
    }
  }

  if (androidClientState.size > MAX_ANDROID_TRACKED_USERS) {
    for (const [uid] of androidClientState) {
      if (androidClientState.size <= MAX_ANDROID_TRACKED_USERS) break;
      if (!hasAndroidSocketWithoutValidation(uid)) {
        androidClientState.delete(uid);
      }
    }
  }
}

export function recordAndroidActivity(userId, nowMs = Date.now()) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return;
  const prev = androidClientState.get(uid);
  if (prev) androidClientState.delete(uid);
  androidClientState.set(uid, {
    lastActivityAt: nowMs,
    lastPullNotifId: prev?.lastPullNotifId || 0,
    lastPullChatId: prev?.lastPullChatId || 0,
  });
  pruneAndroidClientState(nowMs);
}

export function recordAndroidChangesPull(
  userId,
  { latestNotifId = 0, latestChatId = 0 } = {},
  nowMs = Date.now(),
) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return;
  const prev = androidClientState.get(uid);
  if (prev) androidClientState.delete(uid);
  androidClientState.set(uid, {
    lastActivityAt: nowMs,
    lastPullNotifId: Math.max(prev?.lastPullNotifId || 0, Number(latestNotifId || 0)),
    lastPullChatId: Math.max(prev?.lastPullChatId || 0, Number(latestChatId || 0)),
  });
  pruneAndroidClientState(nowMs);
}

export function extractAuthCredential(req) {
  const authorization = req.headers.authorization || '';
  let token = '';
  if (authorization.startsWith('Bearer ')) token = authorization.slice(7);
  else if (authorization.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    token = colon >= 0 ? decoded.slice(colon + 1) : '';
  }
  if (token) return { sessionHash: null, tokenHash: hash(token) };
  const secrets = cookies(req, cookieName);
  const nowMs = Date.now();
  for (const secret of secrets) {
    const digest = hash(secret);
    if (db.prepare('SELECT 1 FROM sessions WHERE hash=? AND expires>?').get(digest, nowMs)) {
      return { sessionHash: digest, tokenHash: null };
    }
  }
  if (secrets[0]) return { sessionHash: hash(secrets[0]), tokenHash: null };
  return { sessionHash: null, tokenHash: null };
}

function isSseEntryValid(entry) {
  if (!entry) return false;
  try {
    if (entry.tokenHash) {
      const tok = db
        .prepare('SELECT 1 FROM tokens WHERE hash=? AND user_id=?')
        .get(entry.tokenHash, entry.userId);
      if (!tok) return false;
      const acc = getAccountAccess(entry.userId);
      return Boolean(acc?.user && (authProvider !== 'feishu' || acc.feishuTeam));
    }
    if (entry.sessionHash) {
      const sess = db
        .prepare('SELECT provider FROM sessions WHERE hash=? AND user_id=? AND expires>?')
        .get(entry.sessionHash, entry.userId, Date.now());
      if (!sess) return false;
      const acc = getAccountAccess(entry.userId);
      if (!acc?.user) return false;
      if (sess.provider === 'feishu' || sess.provider === 'feishu-personal') {
        if (sess.provider === 'feishu-personal' && !personalWorkspacesEnabled) return false;
        if (
          acc.feishuTeam &&
          (sess.provider === 'feishu' || acc.directoryEligible || acc.user.superAdmin)
        ) {
          return true;
        }
        if (entry.requireTeam) return false;
        return Boolean(personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified);
      }
      return authProvider !== 'feishu';
    }
  } catch (err) {
    console.error('[sse] credential check failed:', err?.message || err);
    return false;
  }
  return false;
}

function closeSseEntry(set, entry) {
  set.delete(entry);
  if (entry.keepAlive) {
    clearInterval(entry.keepAlive);
    entry.keepAlive = null;
  }
  try {
    if (!entry.res.writableEnded && !entry.res.destroyed) entry.res.end();
  } catch {
    // B 类：客户端连接已断开时的底层流关闭清理
  }
}

function evictExcessSseEntries(set, entry, maxPerCredential) {
  if (!set || (!entry.sessionHash && !entry.tokenHash)) return;
  const matches = [];
  for (const item of [...set]) {
    if (item.res.writableEnded || item.res.destroyed) {
      closeSseEntry(set, item);
      continue;
    }
    if (
      (entry.sessionHash && item.sessionHash === entry.sessionHash) ||
      (entry.tokenHash && item.tokenHash === entry.tokenHash)
    ) {
      matches.push(item);
    }
  }
  while (matches.length >= maxPerCredential) {
    const victim = matches.shift();
    try {
      if (!victim.res.writableEnded && !victim.res.destroyed) {
        victim.res.write('retry: 45000\nevent: superseded\ndata: {}\n\n');
      }
    } catch {
      // B 类：被顶替旧连接已断开时的写帧忽略
    }
    closeSseEntry(set, victim);
  }
}

function hasActiveAndroidStream(userId) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return false;
  let alive = false;
  const bgSet = androidBgSseClients.get(uid);
  if (bgSet && bgSet.size) {
    for (const entry of [...bgSet]) {
      if (entry.res.writableEnded || entry.res.destroyed || !isSseEntryValid(entry)) {
        closeSseEntry(bgSet, entry);
      } else {
        alive = true;
      }
    }
    if (!bgSet.size) androidBgSseClients.delete(uid);
  }
  if (alive) return true;
  const fgSet = sseClients.get(uid);
  if (fgSet && fgSet.size) {
    for (const entry of [...fgSet]) {
      if (entry.res.writableEnded || entry.res.destroyed || !isSseEntryValid(entry)) {
        closeSseEntry(fgSet, entry);
      } else if (entry.isAndroidApp) {
        alive = true;
      }
    }
    if (!fgSet.size) sseClients.delete(uid);
  }
  return alive;
}

export function isUserAndroidAppOnline(userId) {
  return hasActiveAndroidStream(userId);
}

export function registerAuxSseStream(req, res, user, { requireTeam = true } = {}) {
  const { sessionHash, tokenHash } = extractAuthCredential(req);
  const entry = { res, userId: user.id, sessionHash, tokenHash, requireTeam, keepAlive: null };
  let set = auxSseClients.get(user.id);
  if (!set) {
    set = new Set();
    auxSseClients.set(user.id, set);
  }
  evictExcessSseEntries(set, entry, MAX_AUX_SSE_PER_CREDENTIAL);
  set.add(entry);
  const cleanup = () => {
    const active = auxSseClients.get(user.id);
    if (active) {
      closeSseEntry(active, entry);
      if (!active.size) auxSseClients.delete(user.id);
    } else {
      try {
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch {
        // B 类：辅助 SSE 流已关闭时的清理
      }
    }
  };
  return {
    isValid: () => !res.writableEnded && !res.destroyed && isSseEntryValid(entry),
    cleanup,
  };
}

export function openNotificationSseStream(req, res, auth, params) {
  const user = auth.user;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    Connection: 'keep-alive',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  res.write(
    `event: connected\ndata: ${JSON.stringify({ userId: user.id, serverTimeMs: Date.now() })}\n\n`,
  );
  req.socket?.setTimeout?.(0);
  const isAndroidBg = params.get('client') === 'android-bg';
  const isAndroidApp = isAndroidBg || isAndroidAppRequest(req);
  if (isAndroidApp) recordAndroidActivity(user.id);
  const registry = isAndroidBg ? androidBgSseClients : sseClients;
  const maxConn = isAndroidBg ? MAX_ANDROID_BG_SSE_PER_CREDENTIAL : MAX_NOTIFY_SSE_PER_CREDENTIAL;
  const entry = {
    res,
    userId: user.id,
    sessionHash: auth.sessionHash,
    tokenHash: auth.tokenHash,
    isAndroidApp,
    keepAlive: null,
  };
  let set = registry.get(user.id);
  if (!set) {
    set = new Set();
    registry.set(user.id, set);
  }
  evictExcessSseEntries(set, entry, maxConn);
  set.add(entry);

  const keepAlive = setInterval(() => {
    if (res.writableEnded || res.destroyed || !isSseEntryValid(entry)) {
      clearInterval(keepAlive);
      entry.keepAlive = null;
      const active = registry.get(user.id);
      if (active) {
        closeSseEntry(active, entry);
        if (!active.size) registry.delete(user.id);
      } else {
        try {
          if (!res.writableEnded && !res.destroyed) res.end();
        } catch {
          // B 类：心跳检测到断开后的流关闭清理
        }
      }
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      // B 类：心跳写帧失败时立即摘除失效连接
      const active = registry.get(user.id);
      if (active) {
        closeSseEntry(active, entry);
        if (!active.size) registry.delete(user.id);
      } else {
        clearInterval(keepAlive);
        entry.keepAlive = null;
      }
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);
  keepAlive.unref?.();
  entry.keepAlive = keepAlive;

  res.on('close', () => {
    if (entry.keepAlive) {
      clearInterval(entry.keepAlive);
      entry.keepAlive = null;
    }
    const active = registry.get(user.id);
    if (active) {
      active.delete(entry);
      if (!active.size) registry.delete(user.id);
    }
  });
}

export function emitToUsers(userIds, eventName, payload = {}, verify = null) {
  const uniqueIds = [
    ...new Set(
      (userIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
  if (!uniqueIds.length) return;
  // 延迟到同步 SQLite 事务提交之后再推送，并通过 verify 复核记录确实已持久化（防事务回滚误推）
  setImmediate(() => {
    if (typeof verify === 'function') {
      let ok = false;
      try {
        ok = Boolean(verify());
      } catch (err) {
        if (db.isOpen && !/database is not open/i.test(String(err?.message || ''))) {
          console.warn('[sse] commit verification check failed:', err?.message || err);
        }
        ok = false;
      }
      if (!ok) return;
    }
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const registry of [sseClients, androidBgSseClients]) {
      for (const uid of uniqueIds) {
        const set = registry.get(uid);
        if (!set || !set.size) continue;
        for (const entry of [...set]) {
          if (entry.res.writableEnded || entry.res.destroyed || !isSseEntryValid(entry)) {
            closeSseEntry(set, entry);
            continue;
          }
          try {
            entry.res.write(frame);
          } catch {
            // B 类：写入断开 socket 失败，回收连接
            closeSseEntry(set, entry);
          }
        }
        if (!set.size) registry.delete(uid);
      }
    }
  });
}

export function disconnectUserNotificationStreams(
  userId,
  { sessionHash = null, tokenHash = null } = {},
) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return;
  for (const registry of [sseClients, androidBgSseClients, auxSseClients]) {
    const set = registry.get(uid);
    if (!set || !set.size) continue;
    for (const entry of [...set]) {
      if (sessionHash && entry.sessionHash !== sessionHash) continue;
      if (tokenHash && entry.tokenHash !== tokenHash) continue;
      closeSseEntry(set, entry);
    }
    if (!set.size) registry.delete(uid);
  }
}

export function closeNotificationStreams() {
  for (const timer of pendingFeishuTimers) clearTimeout(timer);
  pendingFeishuTimers.clear();
  try {
    feishuFallbackAbort.abort();
  } catch {
    // B 类：重复中止控制器清理
  }
  feishuFallbackAbort = new AbortController();
  for (const registry of [sseClients, androidBgSseClients, auxSseClients]) {
    for (const set of registry.values()) {
      for (const entry of [...set]) {
        closeSseEntry(set, entry);
      }
    }
    registry.clear();
  }
  androidClientState.clear();
  lastAndroidPruneAt = 0;
}

export function hasDedicatedFeishuCard(category, eventType) {
  if (eventType === 'homework_published' || eventType === 'homework_reminded') return true;
  if (eventType === 'procurement_submit' || eventType === 'cnc_submit') return true;
  if (eventType === 'cnc_lead_approved' && category === 'procurement_approval') return true;
  return false;
}

function buildGeneralFeishuFallbackCard({
  category,
  title,
  body: detailBody,
  actorName,
  linkUrl,
  createdAt,
}) {
  const meta = FEISHU_FALLBACK_CATEGORY_META[category] || {
    label: 'Gitpolar 站内通知',
    template: 'blue',
  };
  const timeText = createdAt
    ? new Date(createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    : new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const lines = [`通知标题：${title}`];
  if (detailBody) lines.push(`详细内容：${detailBody}`);
  lines.push(`触发成员：${actorName || '系统'} · ${timeText}`);
  lines.push('投递说明：检测到你的 Gitpolar 客户端当前后台离线，已自动通过飞书补发此提醒。');
  let fullUrl;
  try {
    fullUrl = new URL(linkUrl || '/notifications/', origin).href;
  } catch {
    // 非法相对路径回退至通知中心主页
    fullUrl = new URL('/notifications/', origin).href;
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template: meta.template,
      title: {
        tag: 'plain_text',
        content: `Gitpolar · ${meta.label}`.slice(0, 100),
      },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: lines.join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: {
              tag: 'plain_text',
              content: '前往 Gitpolar 查看',
            },
            type: 'primary',
            url: fullUrl,
          },
        ],
      },
    ],
  };
}

function isFeishuOfflineFallbackActive() {
  const explicit = process.env.GITPOLAR_FEISHU_OFFLINE_FALLBACK?.trim().toLowerCase();
  if (explicit === 'true' || explicit === '1') return true;
  if (explicit === 'false' || explicit === '0') return false;
  return process.env.NODE_ENV !== 'test';
}

export function scheduleFeishuOfflineFallback({
  uid,
  kind,
  itemId,
  conversationId = '',
  category,
  title,
  body: detailBody,
  actorName,
  linkUrl,
  createdAt,
}) {
  if (!isFeishuOfflineFallbackActive()) return;
  const createdAtMs = Date.now();
  const signal = feishuFallbackAbort.signal;
  setImmediate(() => {
    try {
      if (
        signal.aborted ||
        !db.isOpen ||
        !isFeishuOfflineFallbackActive() ||
        !feishuNotifyConfigured() ||
        !isUserFeishuNotifyEnabled(uid)
      ) {
        return;
      }
      const stillUnread = () => {
        try {
          if (!db.isOpen) return false;
          if (kind === 'notif') {
            const row = db
              .prepare('SELECT is_read FROM user_notifications WHERE id = ? AND user_id = ?')
              .get(itemId, uid);
            return Boolean(row && row.is_read === 0);
          }
          const row = db
            .prepare(`
              SELECT m.id, cm.last_read_message_id AS lastReadId
              FROM chat_messages m
              JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
              WHERE m.id = ? AND m.conversation_id = ?
            `)
            .get(uid, itemId, conversationId);
          return Boolean(row && Number(row.lastReadId || 0) < itemId);
        } catch (err) {
          if (
            db.isOpen &&
            !signal.aborted &&
            !/database is not open/i.test(String(err?.message || ''))
          ) {
            console.error('[notifications] unread check failed:', err?.message || err);
          }
          return false;
        }
      };
      if (!stillUnread()) return;
      const { targets } = resolveRecipientTargets(uid, {
        roleLabel: '成员',
        kindLabel: '站内通知',
      });
      if (!targets.length) return;

      const deliverNow = async () => {
        try {
          if (
            signal.aborted ||
            !db.isOpen ||
            !feishuNotifyConfigured() ||
            !isUserFeishuNotifyEnabled(uid) ||
            !stillUnread()
          ) {
            return;
          }
          const freshTargets = resolveRecipientTargets(uid, {
            roleLabel: '成员',
            kindLabel: '站内通知',
          }).targets;
          if (!freshTargets.length) return;
          const apps = resolveFeishuBotApps();
          if (!apps.length) return;
          const card = buildGeneralFeishuFallbackCard({
            category,
            title,
            body: detailBody,
            actorName,
            linkUrl,
            createdAt,
          });
          await deliverFeishuCardToTargets({
            targets: freshTargets,
            uuid: `gp-${kind}-${uid}-${itemId}`,
            cardContent: JSON.stringify(card),
            apps,
            signal,
          });
        } catch (err) {
          if (!signal.aborted) {
            console.error('notifications feishu offline fallback:', err?.message || err);
          }
        }
      };

      if (!hasActiveAndroidStream(uid)) {
        void deliverNow();
        return;
      }

      // App 持有活跃 SSE 连接时短暂等待其实际拉取 /changes，防止系统冻结导致的假在线僵尸连接漏推
      const rawGrace = Number(process.env.GITPOLAR_FEISHU_OFFLINE_GRACE_MS);
      const graceMs =
        Number.isFinite(rawGrace) && rawGrace >= 20 ? rawGrace : DEFAULT_FEISHU_OFFLINE_GRACE_MS;
      const timer = setTimeout(() => {
        pendingFeishuTimers.delete(timer);
        if (signal.aborted || !db.isOpen) return;
        const st = androidClientState.get(uid);
        const pulledId =
          kind === 'notif' ? st?.lastPullNotifId || 0 : st?.lastPullChatId || 0;
        const activeAt = st?.lastActivityAt || 0;
        if (pulledId >= itemId || activeAt >= createdAtMs) {
          return;
        }
        const bgSet = androidBgSseClients.get(uid);
        if (bgSet && bgSet.size) {
          for (const entry of [...bgSet]) closeSseEntry(bgSet, entry);
          androidBgSseClients.delete(uid);
        }
        void deliverNow();
      }, graceMs);
      timer.unref?.();
      pendingFeishuTimers.add(timer);
    } catch (err) {
      if (
        !signal.aborted &&
        db.isOpen &&
        !/database is not open/i.test(String(err?.message || ''))
      ) {
        console.error('[notifications] scheduleFeishuOfflineFallback failed:', err?.message || err);
      }
    }
  });
}
