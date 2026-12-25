import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, getAccountAccess, listAccountAccess, now } from './store.mjs';
import { authenticate, body, contentDisposition, cookie, cookies, fail, hash, json, requireOrigin } from './auth.mjs';
import { authProvider, avatarRoot, cookieName, messageFilesRoot, origin, personalWorkspacesEnabled } from './config.mjs';
import {
  deliverFeishuCardToTargets,
  feishuNotifyConfigured,
  isUserFeishuNotifyEnabled,
  resolveFeishuBotApps,
  resolveRecipientTargets,
  setUserFeishuNotifyEnabled,
} from './feishu-bot.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';
import { safeJsonParse } from './core/json.mjs';
import { runTx } from './core/tx.mjs';

export const NOTIFICATION_CATEGORIES = [
  { id: 'task', label: '任务通知' },
  { id: 'repo', label: '仓库变动' },
  { id: 'issue', label: 'Issue 通知' },
  { id: 'procurement_approval', label: '采购审批' },
  { id: 'procurement_progress', label: '采购进度' },
  { id: 'duty', label: '职务指派' },
  { id: 'mention', label: '@与群聊' },
];

const validCategories = new Set(NOTIFICATION_CATEGORIES.map((c) => c.id));
export const MEMBER_GROUP_LIMIT = 3;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_UPLOAD_REQUEST_BYTES = MAX_FILE_BYTES + 256 * 1024;
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;

db.exec(`
  CREATE TABLE IF NOT EXISTS user_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK(category IN ('task','repo','issue','procurement_approval','procurement_progress','duty','mention')),
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link_url TEXT NOT NULL DEFAULT '',
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    actor_name TEXT NOT NULL DEFAULT '',
    meta_json TEXT NOT NULL DEFAULT '{}',
    is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1)),
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX IF NOT EXISTS user_notifications_user_id ON user_notifications(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS user_notifications_user_unread ON user_notifications(user_id, is_read, id DESC);
  CREATE INDEX IF NOT EXISTS user_notifications_user_cat ON user_notifications(user_id, category, id DESC);

  CREATE TABLE IF NOT EXISTS repo_participants (
    repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'activity',
    updated_at TEXT NOT NULL,
    PRIMARY KEY(repo_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS repo_participants_user ON repo_participants(user_id, repo_id);

  CREATE TABLE IF NOT EXISTS chat_conversations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('dm','group')),
    dm_key TEXT UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    announcement TEXT NOT NULL DEFAULT '',
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_by INTEGER NOT NULL REFERENCES users(id),
    dissolved_at TEXT,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    last_message_at TEXT NOT NULL,
    last_message_preview TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_conversations_owner ON chat_conversations(kind, owner_id, dissolved_at);
  CREATE INDEX IF NOT EXISTS chat_conversations_last ON chat_conversations(last_message_at DESC);

  CREATE TABLE IF NOT EXISTS chat_members (
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
    joined_at TEXT NOT NULL,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(conversation_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS chat_members_user ON chat_members(user_id, conversation_id);

  CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK(kind IN ('image','file')),
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    storage_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_attachments_conv ON chat_attachments(conversation_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS chat_solitaires (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    creator_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    example TEXT NOT NULL DEFAULT '',
    allow_multiple INTEGER NOT NULL DEFAULT 1 CHECK(allow_multiple IN (0,1)),
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS chat_solitaires_conv ON chat_solitaires(conversation_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS chat_solitaire_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    solitaire_id TEXT NOT NULL REFERENCES chat_solitaires(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_solitaire_entries_sol ON chat_solitaire_entries(solitaire_id, id ASC);

  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'text' CHECK(kind IN ('text','image','file','solitaire','system')),
    body TEXT NOT NULL DEFAULT '',
    mentions_json TEXT NOT NULL DEFAULT '{}',
    attachment_id TEXT REFERENCES chat_attachments(id) ON DELETE SET NULL,
    solitaire_id TEXT REFERENCES chat_solitaires(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_messages_conv ON chat_messages(conversation_id, id ASC);
`);

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=?").get(name));
}

// ---------------------------------------------------------------------------
// Per-user SSE realtime notification hub (credential-validated & transaction-safe)
// ---------------------------------------------------------------------------
const sseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, isAndroidApp }>
const androidBgSseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, isAndroidApp }>
const auxSseClients = new Map(); // userId -> Set<{ res, userId, sessionHash, tokenHash, requireTeam }>
const lastAndroidPullNotifId = new Map(); // userId -> highest notifId pulled via /changes
const lastAndroidPullChatId = new Map(); // userId -> highest chatId pulled via /changes
const lastAndroidActivityAt = new Map(); // userId -> epochMs
const pendingFeishuTimers = new Set();
let feishuFallbackAbort = new AbortController();

function isAndroidAppRequest(req) {
  return /GitpolarAndroid\//i.test(String(req?.headers?.['user-agent'] || ''));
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
const MAX_NOTIFY_SSE_PER_CREDENTIAL = 3;
const MAX_ANDROID_BG_SSE_PER_CREDENTIAL = 1;
const MAX_AUX_SSE_PER_CREDENTIAL = 2;

function extractAuthCredential(req) {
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
      const tok = db.prepare('SELECT 1 FROM tokens WHERE hash=? AND user_id=?').get(entry.tokenHash, entry.userId);
      if (!tok) return false;
      const acc = getAccountAccess(entry.userId);
      return Boolean(acc?.user && (authProvider !== 'feishu' || acc.feishuTeam));
    }
    if (entry.sessionHash) {
      const sess = db.prepare('SELECT provider FROM sessions WHERE hash=? AND user_id=? AND expires>?')
        .get(entry.sessionHash, entry.userId, Date.now());
      if (!sess) return false;
      const acc = getAccountAccess(entry.userId);
      if (!acc?.user) return false;
      if (sess.provider === 'feishu' || sess.provider === 'feishu-personal') {
        if (sess.provider === 'feishu-personal' && !personalWorkspacesEnabled) return false;
        if (acc.feishuTeam && (sess.provider === 'feishu' || acc.directoryEligible || acc.user.superAdmin)) return true;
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
  try {
    if (!entry.res.writableEnded && !entry.res.destroyed) entry.res.end();
  } catch {}
}

function evictExcessSseEntries(set, entry, maxPerCredential) {
  if (!set || (!entry.sessionHash && !entry.tokenHash)) return;
  const matches = [];
  for (const item of [...set]) {
    if (item.res.writableEnded || item.res.destroyed) {
      set.delete(item);
      continue;
    }
    if ((entry.sessionHash && item.sessionHash === entry.sessionHash)
      || (entry.tokenHash && item.tokenHash === entry.tokenHash)) {
      matches.push(item);
    }
  }
  while (matches.length >= maxPerCredential) {
    const victim = matches.shift();
    try {
      if (!victim.res.writableEnded && !victim.res.destroyed) {
        victim.res.write('retry: 45000\nevent: superseded\ndata: {}\n\n');
      }
    } catch {}
    closeSseEntry(set, victim);
  }
}

export function registerAuxSseStream(req, res, user, { requireTeam = true } = {}) {
  const { sessionHash, tokenHash } = extractAuthCredential(req);
  const entry = { res, userId: user.id, sessionHash, tokenHash, requireTeam };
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
      try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
    }
  };
  return {
    isValid: () => !res.writableEnded && !res.destroyed && isSseEntryValid(entry),
    cleanup,
  };
}

function emitToUsers(userIds, eventName, payload = {}, verify = null) {
  const uniqueIds = [...new Set((userIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!uniqueIds.length) return;
  // Defer until after any synchronous SQLite transaction commits, and verify commit persisted.
  setImmediate(() => {
    if (typeof verify === 'function') {
      let ok = false;
      try { ok = Boolean(verify()); } catch { ok = false; }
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
            closeSseEntry(set, entry);
          }
        }
        if (!set.size) registry.delete(uid);
      }
    }
  });
}

export function disconnectUserNotificationStreams(userId, { sessionHash = null, tokenHash = null } = {}) {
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
  try { feishuFallbackAbort.abort(); } catch {}
  feishuFallbackAbort = new AbortController();
  for (const registry of [sseClients, androidBgSseClients, auxSseClients]) {
    for (const set of registry.values()) {
      for (const entry of set) {
        try { entry.res.end(); } catch {}
      }
    }
    registry.clear();
  }
}

// ---------------------------------------------------------------------------
// Identity, role & reachability helpers
// ---------------------------------------------------------------------------
function requireNotifyAuth(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问通知与消息中心。');
  if (mutate && !auth.token) requireOrigin(req);
  return { user: auth.user, token: Boolean(auth.token), ...extractAuthCredential(req) };
}

function requireNotifyUser(req, mutate = false) {
  return requireNotifyAuth(req, mutate).user;
}

function isDirectoryRemoved(userId) {
  if (!hasTable('feishu_directory_members')) return false;
  const row = db.prepare('SELECT listed FROM feishu_directory_members WHERE user_id=?').get(userId);
  return Boolean(row && row.listed === 0);
}

export function getUserDisplayName(userOrId) {
  if (!userOrId) return '系统';
  if (typeof userOrId === 'object') {
    const explicit = String(userOrId.name || userOrId.display_name || '').trim();
    if (explicit) return explicit;
    if (userOrId.username) return String(userOrId.username);
    if (Number.isSafeInteger(userOrId.id)) userOrId = userOrId.id;
    else return '系统';
  }
  const id = Number(userOrId);
  if (!Number.isSafeInteger(id) || id < 1) return '系统';
  const row = hasTable('user_profiles')
    ? db.prepare(`
        SELECT COALESCE(NULLIF(u.display_name,''), NULLIF(p.display_name,''), u.username) AS name
        FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.id=?
      `).get(id)
    : db.prepare("SELECT COALESCE(NULLIF(display_name,''), username) AS name FROM users WHERE id=?").get(id);
  return row?.name || `用户#${id}`;
}

function isReachableAccount(account) {
  if (!account?.user?.id) return false;
  if (authProvider !== 'feishu') return true;
  if (account.directoryRemoved && !account.user.superAdmin && !account.feishuBound) return false;
  return Boolean(account.feishuTeam || account.hasWorkspace || account.directoryEligible || account.directoryPending);
}

export function isAnyGroupLeader(user) {
  if (!user?.id || user.personalOnly || isDirectoryRemoved(user.id)) return false;
  const uid = user.id;
  if (hasTable('org_team_leaders') && db.prepare('SELECT 1 FROM org_team_leaders WHERE user_id=? LIMIT 1').get(uid)) {
    return true;
  }
  if (hasTable('pc_effective_team_leads') && db.prepare('SELECT 1 FROM pc_effective_team_leads WHERE user_id=? LIMIT 1').get(uid)) {
    return true;
  }
  if (hasTable('task_effective_team_leads') && db.prepare('SELECT 1 FROM task_effective_team_leads WHERE user_id=? LIMIT 1').get(uid)) {
    return true;
  }
  if (hasTable('pc_assignments') && db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='lead' LIMIT 1").get(uid)) {
    return true;
  }
  return false;
}

export function getGroupCreationQuota(user) {
  const admin = isFullSiteAdmin(user);
  const leader = !admin && isAnyGroupLeader(user);
  const unlimited = admin || leader;
  const ownedCount = db.prepare(`
    SELECT COUNT(*) AS n
    FROM chat_conversations
    WHERE kind='group' AND owner_id=? AND dissolved_at IS NULL
  `).get(user.id).n;
  return {
    ownedCount,
    limit: unlimited ? null : MEMBER_GROUP_LIMIT,
    unlimited,
    canCreate: unlimited || ownedCount < MEMBER_GROUP_LIMIT,
    roleTag: admin ? '管理员' : leader ? '组长' : '组员',
  };
}

export function getSiteAdminIds() {
  const ids = new Set();
  for (const acc of listAccountAccess()) {
    if (!isReachableAccount(acc)) continue;
    if (isFullSiteAdmin(acc.user)) ids.add(acc.user.id);
  }
  return [...ids];
}

function getAllLeaderIdsSet() {
  const set = new Set();
  const tables = ['org_team_leaders', 'pc_effective_team_leads', 'task_effective_team_leads'];
  for (const tbl of tables) {
    if (!hasTable(tbl)) continue;
    for (const r of db.prepare(`SELECT DISTINCT user_id FROM ${tbl}`).all()) set.add(r.user_id);
  }
  if (hasTable('pc_assignments')) {
    for (const r of db.prepare("SELECT DISTINCT user_id FROM pc_assignments WHERE role='lead'").all()) set.add(r.user_id);
  }
  return set;
}

function listReachableUsersMap() {
  const accounts = listAccountAccess().filter(isReachableAccount);
  const avatars = hasTable('profile_avatars')
    ? new Map(db.prepare('SELECT user_id, version FROM profile_avatars').all().map((r) => [r.user_id, r.version]))
    : new Map();
  const profileNames = hasTable('user_profiles')
    ? new Map(db.prepare("SELECT user_id, display_name FROM user_profiles WHERE display_name<>''").all().map((r) => [r.user_id, r.display_name]))
    : new Map();
  const leaderIds = getAllLeaderIdsSet();
  const map = new Map();
  for (const acc of accounts) {
    const u = acc.user;
    const isAdmin = isFullSiteAdmin(u);
    const isLeader = !u.personalOnly && leaderIds.has(u.id);
    const name = (u.name && u.name.trim()) || profileNames.get(u.id) || u.username;
    map.set(u.id, {
      id: u.id,
      username: u.username,
      name,
      role: u.role,
      personalOnly: Boolean(u.personalOnly),
      isAdmin,
      isLeader,
      roleLabel: isAdmin ? '管理员' : isLeader ? '组长' : (u.personalOnly ? '个人成员' : '组员'),
      avatarVersion: avatars.get(u.id) || '',
      directoryPending: Boolean(acc.directoryPending),
    });
  }
  return map;
}

function requireReachableUserId(userId, reachableMap = null) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, '用户编号无效。');
  const map = reachableMap || listReachableUsersMap();
  const person = map.get(id);
  if (!person) fail(404, '找不到该成员账号。');
  return person;
}

// ---------------------------------------------------------------------------
// Core Notification creation & repo participation tracking
// ---------------------------------------------------------------------------
function cleanText(val, max = 500) {
  const s = String(val ?? '').replace(/\0/g, '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const FEISHU_FALLBACK_CATEGORY_META = {
  task: { label: '任务与考评通知', template: 'blue' },
  repo: { label: '代码仓库动态', template: 'indigo' },
  issue: { label: 'Issue 与开发问题', template: 'orange' },
  procurement_approval: { label: '采购与加工审批', template: 'purple' },
  procurement_progress: { label: '采购与入库进度', template: 'turquoise' },
  duty: { label: '组织与职务指派', template: 'wathet' },
  mention: { label: '@提及提醒', template: 'carmine' },
  dm: { label: '站内私信提醒', template: 'blue' },
};

function hasDedicatedFeishuCard(category, eventType) {
  if (eventType === 'homework_published' || eventType === 'homework_reminded') return true;
  if (eventType === 'procurement_submit' || eventType === 'cnc_submit') return true;
  if (eventType === 'cnc_lead_approved' && category === 'procurement_approval') return true;
  return false;
}

function buildGeneralFeishuFallbackCard({ category, title, body: detailBody, actorName, linkUrl, createdAt }) {
  const meta = FEISHU_FALLBACK_CATEGORY_META[category] || { label: 'Gitpolar 站内通知', template: 'blue' };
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

function scheduleFeishuOfflineFallback({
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
      if (signal.aborted || !db.isOpen || !isFeishuOfflineFallbackActive() || !feishuNotifyConfigured() || !isUserFeishuNotifyEnabled(uid)) return;
      const stillUnread = () => {
        try {
          if (!db.isOpen) return false;
          if (kind === 'notif') {
            const row = db.prepare('SELECT is_read FROM user_notifications WHERE id = ? AND user_id = ?').get(itemId, uid);
            return Boolean(row && row.is_read === 0);
          }
          const row = db.prepare(`
            SELECT m.id, cm.last_read_message_id AS lastReadId
            FROM chat_messages m
            JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
            WHERE m.id = ? AND m.conversation_id = ?
          `).get(uid, itemId, conversationId);
          return Boolean(row && Number(row.lastReadId || 0) < itemId);
        } catch (err) {
          if (db.isOpen && !signal.aborted && !/database is not open/i.test(String(err?.message || ''))) {
            console.error('[notifications] unread check failed:', err?.message || err);
          }
          return false;
        }
      };
      if (!stillUnread()) return;
      const { targets } = resolveRecipientTargets(uid, { roleLabel: '成员', kindLabel: '站内通知' });
      if (!targets.length) return;

      const deliverNow = async () => {
        try {
          if (signal.aborted || !db.isOpen || !feishuNotifyConfigured() || !isUserFeishuNotifyEnabled(uid) || !stillUnread()) return;
          const freshTargets = resolveRecipientTargets(uid, { roleLabel: '成员', kindLabel: '站内通知' }).targets;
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

      // App has an open SSE socket: wait briefly to verify it actually pulls /changes (guards against ROM frozen zombie sockets)
      const rawGrace = Number(process.env.GITPOLAR_FEISHU_OFFLINE_GRACE_MS);
      const graceMs = Number.isFinite(rawGrace) && rawGrace >= 20 ? rawGrace : 4000;
      const timer = setTimeout(() => {
        pendingFeishuTimers.delete(timer);
        if (signal.aborted || !db.isOpen) return;
        const pulledId = kind === 'notif'
          ? (lastAndroidPullNotifId.get(uid) || 0)
          : (lastAndroidPullChatId.get(uid) || 0);
        const activeAt = lastAndroidActivityAt.get(uid) || 0;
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
    } catch {}
  });
}

export function createNotification({
  recipients,
  category,
  eventType,
  title,
  body: detailBody = '',
  linkUrl = '',
  actor = null,
  meta = {},
  excludeActor = true,
  skipFeishuFallback = false,
  at = now(),
}) {
  if (!validCategories.has(category)) return 0;
  const actorId = typeof actor === 'number'
    ? actor
    : (Number.isSafeInteger(actor?.id) ? actor.id : null);
  const actorName = actor
    ? getUserDisplayName(actor)
    : '系统';

  const uniqueTargets = [...new Set(
    (Array.isArray(recipients) ? recipients : [recipients])
      .map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0)
  )].filter((id) => !(excludeActor && actorId && id === actorId));

  if (!uniqueTargets.length) return 0;

  // Verify target users exist in users table (avoid FK failures on stale IDs)
  const existingCheck = db.prepare('SELECT 1 FROM users WHERE id=?');
  const validTargets = uniqueTargets.filter((id) => Boolean(existingCheck.get(id)));
  if (!validTargets.length) return 0;

  const safeTitle = cleanText(title, 200) || '新通知';
  const safeBody = cleanText(detailBody, 1200);
  const safeLink = cleanText(linkUrl, 500);
  const safeEvent = cleanText(eventType || category, 80);
  const metaJson = JSON.stringify(meta || {});

  const insert = db.prepare(`
    INSERT INTO user_notifications(
      user_id, category, event_type, title, body, link_url,
      actor_id, actor_name, meta_json, is_read, created_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  const insertedIds = [];
  const insertedPairs = [];
  for (const uid of validTargets) {
    const r = insert.run(uid, category, safeEvent, safeTitle, safeBody, safeLink, actorId, actorName, metaJson, at);
    const rowId = Number(r.lastInsertRowid);
    insertedIds.push(rowId);
    insertedPairs.push([uid, rowId]);
  }
  if (insertedIds.length > 0) {
    const firstId = insertedIds[0];
    emitToUsers(
      validTargets,
      'notification',
      { category, eventType: safeEvent },
      () => Boolean(db.prepare('SELECT 1 FROM user_notifications WHERE id=?').get(firstId))
    );
    if (!skipFeishuFallback && !hasDedicatedFeishuCard(category, safeEvent)) {
      for (const [uid, rowId] of insertedPairs) {
        scheduleFeishuOfflineFallback({
          uid,
          kind: 'notif',
          itemId: rowId,
          category,
          title: safeTitle,
          body: safeBody,
          actorName,
          linkUrl: safeLink || '/notifications/',
          createdAt: at,
        });
      }
    }
  }
  return insertedIds.length;
}

export function parseTextMentions(text, allowedUsersMap = null) {
  const source = String(text || '');
  if (!source) return [];
  const map = allowedUsersMap || listReachableUsersMap();
  const byUsername = new Map();
  const byName = new Map();
  for (const u of map.values()) {
    byUsername.set(u.username.toLowerCase(), u);
    const lowerName = u.name.trim().toLowerCase();
    if (lowerName && !byName.has(lowerName)) byName.set(lowerName, u);
  }
  const found = new Map();
  // Match @username or @displayName (stops at whitespace/common punctuation)
  for (const m of source.matchAll(/(?:^|[\s([（【，。；：、])@([^\s@()\[\]（）【】，。；：、!！?？]{1,48})/g)) {
    const token = m[1].toLowerCase();
    const hit = byUsername.get(token) || byName.get(token);
    if (hit) found.set(hit.id, hit);
  }
  return [...found.values()];
}

export function recordRepoParticipant(repoId, userId, source = 'activity', at = now()) {
  if (!repoId || !Number.isSafeInteger(Number(userId)) || Number(userId) < 1) return;
  try {
    db.prepare(`
      INSERT INTO repo_participants(repo_id, user_id, source, updated_at)
      VALUES(?, ?, ?, ?)
      ON CONFLICT(repo_id, user_id) DO UPDATE SET updated_at=excluded.updated_at
    `).run(repoId, Number(userId), String(source || 'activity').slice(0, 40), at);
  } catch (err) {
    if (err?.errcode === 787 || /FOREIGN KEY constraint failed/i.test(String(err?.message || ''))) {
      return;
    }
    console.error('[notifications] recordRepoParticipant failed:', err?.message || err);
  }
}

export function getRepoParticipantIds(repo, { includePersonal = false } = {}) {
  if (!repo?.id) return [];
  const ids = new Set();
  if (repo.creator_id) ids.add(repo.creator_id);

  const queries = [
    ['repo_participants', 'SELECT user_id FROM repo_participants WHERE repo_id=?'],
    ['preferences', 'SELECT user_id FROM preferences WHERE repo_id=?'],
    ['issues', 'SELECT DISTINCT author_id AS user_id FROM issues WHERE repo_id=?'],
    ['issue_assignees', 'SELECT DISTINCT a.user_id FROM issue_assignees a JOIN issues i ON i.id=a.issue_id WHERE i.repo_id=?'],
    ['code_pulls', 'SELECT DISTINCT author_id AS user_id FROM code_pulls WHERE repo_id=? OR source_id=?'],
    ['collab_posts', 'SELECT DISTINCT user_id FROM collab_posts WHERE repo_id=?'],
    ['album_pulls', 'SELECT DISTINCT author_id AS user_id FROM album_pulls WHERE repo_id=?'],
    ['album_uploads', 'SELECT DISTINCT user_id FROM album_uploads WHERE repo_id=?'],
    ['album_reviewers', 'SELECT user_id FROM album_reviewers WHERE repo_id=?'],
    ['locks', 'SELECT DISTINCT owner_id AS user_id FROM locks WHERE repo_id=?'],
    ['repo_packages', 'SELECT DISTINCT publisher AS user_id FROM repo_packages WHERE repo_id=?'],
    ['repo_projects', 'SELECT DISTINCT owner_id AS user_id FROM repo_projects WHERE repo_id=?'],
  ];

  for (const [table, sql] of queries) {
    if (!hasTable(table)) continue;
    const args = sql.split('?').length - 1 === 2 ? [repo.id, repo.id] : [repo.id];
    for (const row of db.prepare(sql).all(...args)) {
      if (row.user_id) ids.add(row.user_id);
    }
  }

  // Also include parent repo owner if this is a fork
  if (hasTable('repo_forks')) {
    const parent = db.prepare(`
      SELECT p.creator_id AS user_id
      FROM repo_forks f JOIN repos p ON p.id=f.parent_id
      WHERE f.repo_id=?
    `).get(repo.id);
    if (parent?.user_id) ids.add(parent.user_id);
  }

  // Filter out directory-removed accounts and (for non-issue repo changes) personalOnly accounts
  const reachable = listReachableUsersMap();
  return [...ids].filter((id) => {
    const info = reachable.get(id);
    return Boolean(info && (includePersonal || !info.personalOnly));
  });
}

export function notifyRepoChange({
  repo,
  actor,
  eventType = 'repo_update',
  title,
  body: detail = '',
  linkUrl = '',
  extraRecipients = [],
  excludeRecipients = [],
  mentionText = '',
  category = 'repo',
  meta = {},
}) {
  if (!repo?.id) return 0;
  const allowPersonal = category === 'issue';
  if (actor?.id && !actor.personalOnly) recordRepoParticipant(repo.id, actor.id, eventType);
  const reachable = listReachableUsersMap();
  const canReceiveRepoEvent = (id) => {
    const info = reachable.get(id);
    return Boolean(info && (allowPersonal || !info.personalOnly));
  };
  const participants = new Set(getRepoParticipantIds(repo, { includePersonal: allowPersonal }));
  for (const id of extraRecipients || []) {
    const uid = Number(id);
    if (Number.isSafeInteger(uid) && uid > 0 && canReceiveRepoEvent(uid)) participants.add(uid);
  }
  if (mentionText) {
    for (const u of parseTextMentions(mentionText, reachable)) {
      if (canReceiveRepoEvent(u.id)) participants.add(u.id);
    }
  }
  for (const id of excludeRecipients || []) {
    participants.delete(Number(id));
  }
  const resolvedLink = linkUrl || `/#/repos/${encodeURIComponent(repo.name)}`;
  return createNotification({
    recipients: [...participants],
    category,
    eventType,
    title,
    body: detail,
    linkUrl: resolvedLink,
    actor,
    meta: { repo: repo.name, repoId: repo.id, ...meta },
    excludeActor: true,
  });
}

export function notifySiteAdmins({
  actor,
  eventType,
  title,
  body: detail = '',
  linkUrl = '',
  category = 'issue',
  extraRecipients = [],
  meta = {},
}) {
  const admins = getSiteAdminIds();
  const recipients = [...new Set([...admins, ...(extraRecipients || [])])];
  return createNotification({
    recipients,
    category,
    eventType,
    title,
    body: detail,
    linkUrl,
    actor,
    meta,
    excludeActor: true,
  });
}

// ---------------------------------------------------------------------------
// File & image attachment validation / storage
// ---------------------------------------------------------------------------
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89_MAGIC = Buffer.from('GIF89a', 'ascii');
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');

function detectRasterImageMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (bytes.subarray(0, 3).equals(JPEG_MAGIC)) return 'image/jpeg';
  if (bytes.subarray(0, 6).equals(GIF87_MAGIC) || bytes.subarray(0, 6).equals(GIF89_MAGIC)) return 'image/gif';
  if (bytes.subarray(0, 4).equals(RIFF_MAGIC) && bytes.subarray(8, 12).equals(WEBP_MAGIC)) return 'image/webp';
  return '';
}

function sanitizeFileName(name) {
  const base = String(name || 'file')
    .replace(/[\r\n\0/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = base || 'file';
  return safe.length > 180 ? safe.slice(0, 180) : safe;
}

function extractMultipartBoundary(contentType) {
  if (!/^multipart\/form-data\s*;/i.test(contentType || '')) {
    fail(415, '请使用文件表单上传图片或文件。');
  }
  const m = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
    fail(400, '上传表单缺少有效的分隔边界。');
  }
  return boundary;
}

function parseContentDisposition(headerBlock) {
  const lines = headerBlock.split(/\r\n/);
  const cdLine = lines.find((l) => /^content-disposition\s*:/i.test(l));
  if (!cdLine) return { name: '', filename: null };
  const nameMatch = /;\s*name="([^"]*)"/i.exec(cdLine) || /;\s*name=([^;\s]+)/i.exec(cdLine);
  const name = nameMatch ? nameMatch[1] : '';
  let filename = null;
  const starMatch = /;\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(cdLine);
  if (starMatch) {
    try {
      filename = decodeURIComponent(starMatch[1].trim());
    } catch {
      filename = starMatch[1].trim();
    }
  } else {
    const fileMatch = /;\s*filename="((?:\\.|[^"\\])*)"/i.exec(cdLine) || /;\s*filename=([^;\s]+)/i.exec(cdLine);
    if (fileMatch) {
      filename = fileMatch[1].replace(/\\(.)/g, '$1').replace(/%22/gi, '"');
    }
  }
  return { name, filename };
}

async function writeAllToHandle(handle, slice) {
  let offset = 0;
  while (offset < slice.length) {
    const { bytesWritten } = await handle.write(slice, offset, slice.length - offset);
    offset += bytesWritten;
  }
}

async function parseMultipartUploadToFile(req, tmpPath) {
  const boundary = extractMultipartBoundary(req.headers['content-type'] || '');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) {
    fail(413, '上传文件过大（单文件上限 50 MiB）。');
  }
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    fail(429, '当前上传请求较多，请稍后重试。');
  }

  activeUploads++;
  const dashBoundary = Buffer.from('--' + boundary);
  const crlfDashBoundary = Buffer.from('\r\n--' + boundary);
  const keepTail = crlfDashBoundary.length - 1;
  const headerSep = Buffer.from('\r\n\r\n');
  const ALLOWED_FIELDS = new Set(['kind', 'body', 'mentions', 'mentionAll']);
  const MAX_HEADER_BYTES = 16 * 1024;
  const MAX_FIELD_BYTES = 64 * 1024;

  let state = 'preamble'; // 'preamble' | 'after-boundary' | 'headers' | 'file-body' | 'field-body' | 'done'
  let buf = Buffer.alloc(0);
  let totalRead = 0;
  let partCount = 0;
  let currentFieldName = '';
  let fieldChunks = [];
  let fieldBytes = 0;
  const fields = {};

  let fileHandle = null;
  let hasFile = false;
  let fileName = '';
  let fileSize = 0;
  const headChunks = [];
  let headBytesCollected = 0;

  const appendFileSlice = async (slice) => {
    if (!slice.length) return;
    fileSize += slice.length;
    if (fileSize > MAX_FILE_BYTES) {
      fail(413, '文件大小不能超过 50 MiB。');
    }
    if (headBytesCollected < 32) {
      const need = Math.min(32 - headBytesCollected, slice.length);
      headChunks.push(Buffer.from(slice.subarray(0, need)));
      headBytesCollected += need;
    }
    await writeAllToHandle(fileHandle, slice);
  };

  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      totalRead += chunk.length;
      if (totalRead > MAX_UPLOAD_REQUEST_BYTES) {
        req.resume();
        fail(413, '上传文件过大（单文件上限 50 MiB）。');
      }
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      let progress = true;
      while (progress && state !== 'done') {
        progress = false;
        if (state === 'preamble') {
          const idx = buf.indexOf(dashBoundary);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单格式不完整。');
            break;
          }
          buf = buf.subarray(idx + dashBoundary.length);
          state = 'after-boundary';
          progress = true;
        } else if (state === 'after-boundary') {
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            state = 'done';
            buf = Buffer.alloc(0);
            break;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
            state = 'headers';
            progress = true;
          } else {
            fail(400, '上传表单格式不完整。');
          }
        } else if (state === 'headers') {
          const idx = buf.indexOf(headerSep);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单头部过长。');
            break;
          }
          if (++partCount > 24) fail(400, '上传表单字段数量超限。');
          const headerText = buf.subarray(0, idx).toString('utf8');
          buf = buf.subarray(idx + 4);
          const { name, filename } = parseContentDisposition(headerText);
          if (name === 'file' && filename !== null && !hasFile) {
            hasFile = true;
            fileName = filename;
            fileHandle = await open(tmpPath, 'wx', 0o600);
            state = 'file-body';
          } else {
            currentFieldName = name;
            fieldChunks = [];
            fieldBytes = 0;
            state = 'field-body';
          }
          progress = true;
        } else if (state === 'file-body') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            await appendFileSlice(buf.subarray(0, idx));
            await fileHandle.close();
            fileHandle = null;
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeLen = buf.length - keepTail;
            await appendFileSlice(buf.subarray(0, safeLen));
            buf = Buffer.from(buf.subarray(safeLen));
          }
        } else if (state === 'field-body') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            const tail = buf.subarray(0, idx);
            if (ALLOWED_FIELDS.has(currentFieldName)) {
              fieldBytes += tail.length;
              if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
              if (tail.length) fieldChunks.push(Buffer.from(tail));
              fields[currentFieldName] = Buffer.concat(fieldChunks, fieldBytes).toString('utf8');
            }
            fieldChunks = [];
            fieldBytes = 0;
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeLen = buf.length - keepTail;
            if (ALLOWED_FIELDS.has(currentFieldName)) {
              fieldBytes += safeLen;
              if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
              fieldChunks.push(Buffer.from(buf.subarray(0, safeLen)));
            }
            buf = Buffer.from(buf.subarray(safeLen));
          }
        }
      }
    }

    if (state !== 'done') {
      fail(400, '上传表单格式不完整。');
    }
    return {
      fields,
      hasFile,
      fileName,
      fileSize,
      headBytes: Buffer.concat(headChunks, headBytesCollected),
    };
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    activeUploads = Math.max(0, activeUploads - 1);
  }
}

// ---------------------------------------------------------------------------
// Summary, Notification listing & read actions
// ---------------------------------------------------------------------------
export function getNotificationSummary(user) {
  const catRows = db.prepare(`
    SELECT category, COUNT(*) AS n
    FROM user_notifications
    WHERE user_id=? AND is_read=0
    GROUP BY category
  `).all(user.id);

  const byCategory = Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.id, 0]));
  let systemUnread = 0;
  for (const row of catRows) {
    if (Object.hasOwn(byCategory, row.category)) {
      byCategory[row.category] = row.n;
      systemUnread += row.n;
    }
  }

  const chatRows = db.prepare(`
    SELECT c.kind,
      SUM(
        (SELECT COUNT(*) FROM chat_messages m
         WHERE m.conversation_id = c.id
           AND m.id > cm.last_read_message_id
           AND COALESCE(m.sender_id, 0) <> ?)
      ) AS unreadCount
    FROM chat_members cm
    JOIN chat_conversations c ON c.id = cm.conversation_id
    WHERE cm.user_id = ? AND c.dissolved_at IS NULL
    GROUP BY c.kind
  `).all(user.id, user.id);

  let dmUnread = 0;
  let groupUnread = 0;
  for (const row of chatRows) {
    if (row.kind === 'dm') dmUnread = Number(row.unreadCount || 0);
    if (row.kind === 'group') groupUnread = Number(row.unreadCount || 0);
  }
  const chatUnread = dmUnread + groupUnread;
  const quota = getGroupCreationQuota(user);

  return {
    totalUnread: systemUnread + chatUnread,
    systemUnread,
    chatUnread,
    dmUnread,
    groupUnread,
    byCategory,
    categories: NOTIFICATION_CATEGORIES,
    quota,
    user: {
      id: user.id,
      username: user.username,
      name: getUserDisplayName(user),
      role: user.role,
      personalOnly: Boolean(user.personalOnly),
      isAdmin: isFullSiteAdmin(user),
      isLeader: isAnyGroupLeader(user),
    },
  };
}

function listNotifications(user, params) {
  const category = (params.get('category') || 'all').trim();
  if (category !== 'all' && !validCategories.has(category)) {
    fail(400, '无效的通知分类。');
  }
  const unreadOnly = params.get('unread') === '1';
  const query = (params.get('q') || '').trim().slice(0, 120).toLowerCase();
  const limit = Math.min(200, Math.max(1, Number.parseInt(params.get('limit') || '60', 10) || 60));
  const offset = Math.max(0, Number.parseInt(params.get('offset') || '0', 10) || 0);

  const where = ['n.user_id = ?'];
  const args = [user.id];
  if (category !== 'all') {
    where.push('n.category = ?');
    args.push(category);
  }
  if (unreadOnly) {
    where.push('n.is_read = 0');
  }
  if (query) {
    where.push('(instr(lower(n.title), ?) > 0 OR instr(lower(n.body), ?) > 0 OR instr(lower(n.actor_name), ?) > 0)');
    args.push(query, query, query);
  }
  const whereSql = where.join(' AND ');

  const total = db.prepare(`SELECT COUNT(*) AS n FROM user_notifications n WHERE ${whereSql}`).get(...args).n;
  const rows = db.prepare(`
    SELECT n.id, n.category, n.event_type AS eventType, n.title, n.body, n.link_url AS linkUrl,
           n.actor_id AS actorId, n.actor_name AS actorName, n.meta_json AS metaJson,
           n.is_read AS isRead, n.created_at AS createdAt, n.read_at AS readAt,
           u.username AS actorUsername
    FROM user_notifications n
    LEFT JOIN users u ON u.id = n.actor_id
    WHERE ${whereSql}
    ORDER BY n.id DESC
    LIMIT ? OFFSET ?
  `).all(...args, limit, offset);

  const avatars = hasTable('profile_avatars')
    ? new Map(db.prepare('SELECT user_id, version FROM profile_avatars').all().map((r) => [r.user_id, r.version]))
    : new Map();
  const categoryLabels = Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.id, c.label]));

  const items = rows.map((r) => {
    const parsedMeta = safeJsonParse(r.metaJson, {}, 'user_notifications.meta_json');
    const meta = parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta) ? parsedMeta : {};
    return {
      id: r.id,
      category: r.category,
      categoryLabel: categoryLabels[r.category] || r.category,
      eventType: r.eventType,
      title: r.title,
      body: r.body,
      linkUrl: r.linkUrl,
      actorId: r.actorId,
      actorName: r.actorName || '系统',
      actorUsername: r.actorUsername || '',
      actorAvatarVersion: r.actorId ? (avatars.get(r.actorId) || '') : '',
      meta,
      isRead: Boolean(r.isRead),
      createdAt: r.createdAt,
      readAt: r.readAt || null,
    };
  });

  const summary = getNotificationSummary(user);
  return {
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
    summary,
  };
}

function markNotificationsRead(user, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || 'read').trim();
  const at = now();

  if (action === 'read-all') {
    const category = input.category && input.category !== 'all' ? String(input.category).trim() : '';
    if (category && !validCategories.has(category)) fail(400, '无效的通知分类。');
    if (category) {
      db.prepare('UPDATE user_notifications SET is_read=1, read_at=? WHERE user_id=? AND category=? AND is_read=0')
        .run(at, user.id, category);
    } else {
      db.prepare('UPDATE user_notifications SET is_read=1, read_at=? WHERE user_id=? AND is_read=0')
        .run(at, user.id);
    }
    emitToUsers([user.id], 'summary', { reason: 'read-all' });
    return { ok: true, summary: getNotificationSummary(user) };
  }

  if (action === 'read' || action === 'unread') {
    const id = Number(input.id);
    if (!Number.isSafeInteger(id) || id < 1) fail(400, '通知编号无效。');
    const isRead = action === 'read' ? 1 : 0;
    const res = db.prepare('UPDATE user_notifications SET is_read=?, read_at=? WHERE id=? AND user_id=?')
      .run(isRead, isRead ? at : null, id, user.id);
    if (!res.changes) fail(404, '找不到该通知。');
    emitToUsers([user.id], 'summary', { reason: action, id });
    return { ok: true, summary: getNotificationSummary(user) };
  }

  fail(400, '不支持的通知操作。');
}

// ---------------------------------------------------------------------------
// Chat Conversations (DM + Groups), Messages, Attachments, Mentions, Solitaires
// ---------------------------------------------------------------------------
function requireConversationMember(conversationId, userId, { allowDissolved = false } = {}) {
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id=?').get(conversationId);
  if (!conv) fail(404, '找不到该会话。');
  if (!allowDissolved && conv.dissolved_at) fail(404, '该群聊已解散。');
  const member = db.prepare('SELECT * FROM chat_members WHERE conversation_id=? AND user_id=?').get(conversationId, userId);
  if (!member) fail(403, '你不是该会话的成员。');
  return { conv, member };
}

function getConversationMemberIds(conversationId) {
  return db.prepare('SELECT user_id FROM chat_members WHERE conversation_id=?').all(conversationId).map((r) => r.user_id);
}

function formatConversationSummary(conv, myMember, userId, usersMap) {
  const memberRows = db.prepare(`
    SELECT cm.user_id AS userId, cm.role, cm.joined_at AS joinedAt, cm.last_read_message_id AS lastReadMessageId
    FROM chat_members cm
    WHERE cm.conversation_id = ?
    ORDER BY (cm.role='owner') DESC, cm.joined_at ASC, cm.user_id ASC
  `).all(conv.id);

  const unreadCount = db.prepare(`
    SELECT COUNT(*) AS n
    FROM chat_messages
    WHERE conversation_id = ? AND id > ? AND COALESCE(sender_id, 0) <> ?
  `).get(conv.id, myMember.last_read_message_id || 0, userId).n;

  let hasUnreadMention = false;
  if (unreadCount > 0) {
    const unreadMsgs = db.prepare(`
      SELECT mentions_json
      FROM chat_messages
      WHERE conversation_id = ? AND id > ? AND COALESCE(sender_id, 0) <> ? AND mentions_json <> '{}' AND mentions_json <> ''
      ORDER BY id DESC
      LIMIT 50
    `).all(conv.id, myMember.last_read_message_id || 0, userId);
    for (const m of unreadMsgs) {
      const parsed = safeJsonParse(m.mentions_json, null, 'chat_messages.mentions_json');
      if (parsed && typeof parsed === 'object') {
        if (parsed.all || (Array.isArray(parsed.users) && parsed.users.some((u) => Number(u?.id) === userId))) {
          hasUnreadMention = true;
          break;
        }
      }
    }
  }

  let peer = null;
  let peerLastReadMessageId = null;
  let lastMessageBySelf = false;
  let lastMessageReadByPeer = false;
  let title = conv.title;
  if (conv.kind === 'dm') {
    const otherRow = memberRows.find((m) => m.userId !== userId) || memberRows[0];
    if (otherRow) {
      const info = usersMap.get(otherRow.userId);
      peer = info || {
        id: otherRow.userId,
        username: `user-${otherRow.userId}`,
        name: getUserDisplayName(otherRow.userId),
        roleLabel: '成员',
        avatarVersion: '',
      };
      title = peer.name;
      if (otherRow.userId !== userId) {
        peerLastReadMessageId = Number(otherRow.lastReadMessageId || 0);
      }
    }
    if (conv.last_message_id > 0) {
      const lastMsg = db.prepare('SELECT sender_id FROM chat_messages WHERE id=?').get(conv.last_message_id);
      lastMessageBySelf = Boolean(lastMsg && lastMsg.sender_id === userId);
      lastMessageReadByPeer = Boolean(
        lastMessageBySelf && peerLastReadMessageId !== null && peerLastReadMessageId >= conv.last_message_id
      );
    }
  }

  return {
    id: conv.id,
    kind: conv.kind,
    title: title || (conv.kind === 'group' ? '未命名群聊' : '私信'),
    announcement: conv.announcement || '',
    ownerId: conv.owner_id,
    isOwner: conv.kind === 'group' && conv.owner_id === userId,
    memberCount: memberRows.length,
    peer,
    peerLastReadMessageId,
    lastMessageBySelf,
    lastMessageReadByPeer,
    unreadCount,
    hasUnreadMention,
    lastMessageId: conv.last_message_id || 0,
    lastMessageAt: conv.last_message_at,
    lastMessagePreview: conv.last_message_preview || '',
    createdAt: conv.created_at,
  };
}

function listConversations(user, params) {
  const kind = (params.get('kind') || 'all').trim();
  if (!['all', 'dm', 'group'].includes(kind)) fail(400, '无效的会话筛选类型。');
  const usersMap = listReachableUsersMap();
  const rows = db.prepare(`
    SELECT c.*, cm.role AS myRole, cm.last_read_message_id AS myLastReadId, cm.joined_at AS myJoinedAt
    FROM chat_members cm
    JOIN chat_conversations c ON c.id = cm.conversation_id
    WHERE cm.user_id = ? AND c.dissolved_at IS NULL ${kind === 'all' ? '' : 'AND c.kind = ?'}
    ORDER BY c.last_message_at DESC, c.created_at DESC
  `).all(...(kind === 'all' ? [user.id] : [user.id, kind]));

  return {
    conversations: rows.map((row) => formatConversationSummary(
      row,
      { role: row.myRole, last_read_message_id: row.myLastReadId, joined_at: row.myJoinedAt },
      user.id,
      usersMap
    )),
    quota: getGroupCreationQuota(user),
  };
}

function openOrCreateDm(user, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const usersMap = listReachableUsersMap();
  const target = requireReachableUserId(input.targetUserId, usersMap);
  if (target.id === user.id) fail(400, '不能给自己发私信，请选择其他成员。');

  const dmKey = `${Math.min(user.id, target.id)}:${Math.max(user.id, target.id)}`;
  const convId = runTx(() => {
    const existing = db.prepare('SELECT id FROM chat_conversations WHERE dm_key=?').get(dmKey);
    if (existing) return existing.id;
    const id = randomUUID();
    const at = now();
    db.prepare(`
      INSERT INTO chat_conversations(
        id, kind, dm_key, title, announcement, owner_id, created_by,
        last_message_id, last_message_at, last_message_preview, created_at, updated_at
      ) VALUES(?, 'dm', ?, '', '', NULL, ?, 0, ?, '', ?, ?)
    `).run(id, dmKey, user.id, at, at, at);
    const ins = db.prepare('INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)');
    ins.run(id, user.id, 'member', at);
    ins.run(id, target.id, 'member', at);
    return id;
  });

  const { conv, member } = requireConversationMember(convId, user.id);
  return {
    conversation: formatConversationSummary(conv, member, user.id, usersMap),
  };
}

function createGroup(req, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const title = cleanText(input.title, 80);
  if (!title) fail(400, '请输入群聊名称（1–80 字）。');
  const announcement = cleanText(input.announcement ?? '', 500);
  const rawMemberIds = Array.isArray(input.memberIds) ? input.memberIds : [];
  if (rawMemberIds.length > 200) fail(400, '单次建群最多选择 200 名初始成员。');

  const usersMap = listReachableUsersMap();
  const { convId, creator, invitedIds } = runTx(() => {
    const freshUser = requireNotifyUser(req, true);
    const invited = [];
    const seen = new Set([freshUser.id]);
    for (const rawId of rawMemberIds) {
      const person = requireReachableUserId(rawId, usersMap);
      if (!seen.has(person.id)) {
        seen.add(person.id);
        invited.push(person.id);
      }
    }
    const quota = getGroupCreationQuota(freshUser);
    if (!quota.canCreate) {
      fail(403, `普通组员最多只能创建 ${MEMBER_GROUP_LIMIT} 个群聊（当前已建 ${quota.ownedCount}/${MEMBER_GROUP_LIMIT} 个）。组长和管理员可无限制建群。`);
    }
    const id = randomUUID();
    const at = now();
    const creatorName = getUserDisplayName(freshUser);
    const intro = `${creatorName} 创建了群聊「${title}」`;
    db.prepare(`
      INSERT INTO chat_conversations(
        id, kind, dm_key, title, announcement, owner_id, created_by,
        last_message_id, last_message_at, last_message_preview, created_at, updated_at
      ) VALUES(?, 'group', NULL, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `).run(id, title, announcement, freshUser.id, freshUser.id, at, intro, at, at);

    const insMember = db.prepare('INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)');
    insMember.run(id, freshUser.id, 'owner', at);
    for (const uid of invited) {
      insMember.run(id, uid, 'member', at);
    }

    const msgRes = db.prepare(`
      INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
      VALUES(?, ?, 'system', ?, '{}', ?)
    `).run(id, freshUser.id, intro, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
      .run(msgId, at, intro, at, id);
    db.prepare('UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?')
      .run(msgId, id, freshUser.id);

    if (invited.length) {
      createNotification({
        recipients: invited,
        category: 'mention',
        eventType: 'group_invited',
        title: `你被邀请加入群聊「${title}」`,
        body: `${creatorName} 创建了群聊「${title}」并拉你入群`,
        linkUrl: `/notifications/#chat/${encodeURIComponent(id)}`,
        actor: freshUser,
        meta: { conversationId: id, groupTitle: title },
        at,
      });
    }
    return { convId: id, creator: freshUser, invitedIds: invited };
  });

  emitToUsers([creator.id, ...invitedIds], 'chat', { action: 'group_created', conversationId: convId });
  const { conv, member } = requireConversationMember(convId, creator.id);
  return {
    conversation: formatConversationSummary(conv, member, creator.id, usersMap),
    quota: getGroupCreationQuota(creator),
  };
}

function hydrateSolitaire(solitaireId, usersMap) {
  const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
  if (!sol) return null;
  const entries = db.prepare(`
    SELECT id, user_id AS userId, content, created_at AS createdAt, updated_at AS updatedAt
    FROM chat_solitaire_entries
    WHERE solitaire_id = ?
    ORDER BY id ASC
  `).all(solitaireId).map((e, idx) => {
    const info = usersMap.get(e.userId);
    return {
      id: e.id,
      ordinal: idx + 1,
      userId: e.userId,
      username: info?.username || '',
      userName: info?.name || getUserDisplayName(e.userId),
      content: e.content,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  });
  const creator = usersMap.get(sol.creator_id);
  return {
    id: sol.id,
    conversationId: sol.conversation_id,
    creatorId: sol.creator_id,
    creatorName: creator?.name || getUserDisplayName(sol.creator_id),
    title: sol.title,
    description: sol.description,
    example: sol.example,
    allowMultiple: Boolean(sol.allow_multiple),
    status: sol.status,
    createdAt: sol.created_at,
    updatedAt: sol.updated_at,
    closedAt: sol.closed_at || null,
    entryCount: entries.length,
    participantCount: new Set(entries.map((e) => e.userId)).size,
    entries,
  };
}

function hydrateMessages(rows, usersMap) {
  const attachIds = [...new Set(rows.map((r) => r.attachment_id).filter(Boolean))];
  const attachMap = new Map();
  if (attachIds.length) {
    const placeholders = attachIds.map(() => '?').join(',');
    for (const a of db.prepare(`SELECT * FROM chat_attachments WHERE id IN (${placeholders})`).all(...attachIds)) {
      attachMap.set(a.id, {
        id: a.id,
        kind: a.kind,
        originalName: a.original_name,
        mimeType: a.mime_type,
        sizeBytes: a.size_bytes,
        url: `/api/notifications/attachments/${encodeURIComponent(a.id)}`,
        inlineUrl: a.kind === 'image' ? `/api/notifications/attachments/${encodeURIComponent(a.id)}?inline=1` : '',
      });
    }
  }

  const solIds = [...new Set(rows.map((r) => r.solitaire_id).filter(Boolean))];
  const solMap = new Map();
  for (const sid of solIds) {
    const s = hydrateSolitaire(sid, usersMap);
    if (s) solMap.set(sid, s);
  }

  return rows.map((r) => {
    const sender = r.sender_id ? usersMap.get(r.sender_id) : null;
    const parsedMentions = safeJsonParse(r.mentions_json, null, 'chat_messages.mentions_json');
    const mentions = parsedMentions && typeof parsedMentions === 'object'
      ? {
          all: Boolean(parsedMentions.all),
          users: Array.isArray(parsedMentions.users) ? parsedMentions.users : [],
        }
      : { all: false, users: [] };
    return {
      id: r.id,
      conversationId: r.conversation_id,
      senderId: r.sender_id,
      senderUsername: sender?.username || '',
      senderName: sender?.name || (r.sender_id ? getUserDisplayName(r.sender_id) : '系统'),
      senderAvatarVersion: sender?.avatarVersion || '',
      senderRoleLabel: sender?.roleLabel || '',
      kind: r.kind,
      body: r.body,
      mentions,
      attachment: r.attachment_id ? (attachMap.get(r.attachment_id) || null) : null,
      solitaire: r.solitaire_id ? (solMap.get(r.solitaire_id) || null) : null,
      createdAt: r.created_at,
    };
  });
}

function getConversationDetail(user, conversationId, params) {
  const { conv, member } = requireConversationMember(conversationId, user.id);
  const usersMap = listReachableUsersMap();
  const limit = Math.min(200, Math.max(1, Number.parseInt(params.get('limit') || '80', 10) || 80));
  const beforeId = Number.parseInt(params.get('beforeId') || '0', 10) || 0;
  const afterId = Number.parseInt(params.get('afterId') || '0', 10) || 0;

  let rawMessages;
  if (afterId > 0) {
    rawMessages = db.prepare(`
      SELECT * FROM chat_messages
      WHERE conversation_id = ? AND id > ?
      ORDER BY id ASC
      LIMIT ?
    `).all(conv.id, afterId, limit);
  } else if (beforeId > 0) {
    rawMessages = db.prepare(`
      SELECT * FROM chat_messages
      WHERE conversation_id = ? AND id < ?
      ORDER BY id DESC
      LIMIT ?
    `).all(conv.id, beforeId, limit).reverse();
  } else {
    rawMessages = db.prepare(`
      SELECT * FROM chat_messages
      WHERE conversation_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(conv.id, limit).reverse();
  }

  const members = db.prepare(`
    SELECT user_id AS userId, role, joined_at AS joinedAt
    FROM chat_members
    WHERE conversation_id = ?
    ORDER BY (role='owner') DESC, joined_at ASC, user_id ASC
  `).all(conv.id).map((m) => {
    const info = usersMap.get(m.userId);
    return {
      id: m.userId,
      username: info?.username || `user-${m.userId}`,
      name: info?.name || getUserDisplayName(m.userId),
      role: m.role,
      isOwner: m.role === 'owner' || conv.owner_id === m.userId,
      roleLabel: info?.roleLabel || '成员',
      personalOnly: Boolean(info?.personalOnly),
      avatarVersion: info?.avatarVersion || '',
      joinedAt: m.joinedAt,
    };
  });

  const oldestId = rawMessages.length ? rawMessages[0].id : 0;
  const hasMoreBefore = oldestId > 0 && Boolean(
    db.prepare('SELECT 1 FROM chat_messages WHERE conversation_id=? AND id < ? LIMIT 1').get(conv.id, oldestId)
  );

  const conversation = formatConversationSummary(conv, member, user.id, usersMap);
  const messages = hydrateMessages(rawMessages, usersMap).map((msg) => {
    if (conv.kind !== 'dm' || conversation.peerLastReadMessageId === null) return msg;
    return {
      ...msg,
      readByPeer: msg.senderId === user.id ? msg.id <= conversation.peerLastReadMessageId : null,
    };
  });

  return {
    conversation,
    members,
    messages,
    hasMoreBefore,
  };
}

function markConversationRead(user, conversationId, input = {}) {
  const { conv, member } = requireConversationMember(conversationId, user.id);
  const prevRead = Number(member.last_read_message_id || 0);
  const targetId = Number(input?.lastMessageId) || conv.last_message_id || 0;
  const nextRead = Math.max(prevRead, Math.min(targetId, conv.last_message_id || targetId));
  db.prepare('UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?')
    .run(nextRead, conv.id, user.id);
  // Only mark unread mention notifications whose messageId <= nextRead (keep newer unseen @mentions unread)
  const at = now();
  db.prepare(`
    UPDATE user_notifications
    SET is_read=1, read_at=?
    WHERE user_id=? AND is_read=0 AND category='mention' AND link_url=?
      AND (
        json_extract(meta_json, '$.messageId') IS NULL
        OR CAST(json_extract(meta_json, '$.messageId') AS INTEGER) <= ?
      )
  `).run(at, user.id, `/notifications/#chat/${encodeURIComponent(conv.id)}`, nextRead);
  emitToUsers([user.id], 'summary', { reason: 'conversation_read', conversationId: conv.id });
  if (conv.kind === 'dm' && nextRead > prevRead) {
    const peerIds = getConversationMemberIds(conv.id).filter((id) => id !== user.id);
    if (peerIds.length) {
      emitToUsers(
        peerIds,
        'chat',
        { action: 'read_receipt', conversationId: conv.id, readerId: user.id, lastReadMessageId: nextRead },
        () => {
          const row = db.prepare('SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?').get(conv.id, user.id);
          return Boolean(row && Number(row.last_read_message_id) >= nextRead);
        }
      );
    }
  }
  return { ok: true, lastReadMessageId: nextRead, summary: getNotificationSummary(user) };
}

function resolveMessageMentions(conv, memberIds, text, explicitMentionIds, mentionAllFlag, usersMap) {
  const memberSet = new Set(memberIds);
  const mentionedMap = new Map();
  let mentionAll = false;

  if (conv.kind === 'group') {
    if (mentionAllFlag === true || /(?:^|[\s([（【，。；：、])@(?:所有人|全体成员|all)(?=$|[\s)\]）】，。；：、!！?？])/i.test(text || '')) {
      mentionAll = true;
    }
  }
  if (Array.isArray(explicitMentionIds)) {
    for (const rawId of explicitMentionIds) {
      const uid = Number(rawId);
      if (memberSet.has(uid) && usersMap.has(uid)) {
        const u = usersMap.get(uid);
        mentionedMap.set(uid, { id: u.id, username: u.username, name: u.name });
      }
    }
  }
  // Auto-detect @username / @name from message body among conversation members
  const memberUsersMap = new Map([...memberSet].filter((id) => usersMap.has(id)).map((id) => [id, usersMap.get(id)]));
  for (const hit of parseTextMentions(text, memberUsersMap)) {
    mentionedMap.set(hit.id, { id: hit.id, username: hit.username, name: hit.name });
  }

  return {
    all: mentionAll,
    users: [...mentionedMap.values()],
  };
}

function insertChatMessageTx({
  conv,
  sender,
  kind,
  body: textBody = '',
  mentions = { all: false, users: [] },
  attachmentId = null,
  solitaireId = null,
  previewText = '',
  at = now(),
}) {
  const memberIds = getConversationMemberIds(conv.id);
  const res = db.prepare(`
    INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, attachment_id, solitaire_id, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `).run(conv.id, sender.id, kind, textBody, JSON.stringify(mentions), attachmentId, solitaireId, at);
  const messageId = Number(res.lastInsertRowid);

  const senderName = getUserDisplayName(sender);
  const preview = cleanText(
    previewText || (conv.kind === 'group' ? `${senderName}: ${textBody}` : textBody),
    120
  );
  db.prepare(`
    UPDATE chat_conversations
    SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=?
    WHERE id=?
  `).run(messageId, at, preview, at, conv.id);
  db.prepare('UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?')
    .run(messageId, conv.id, sender.id);

  // Trigger @mention notifications
  if (conv.kind === 'group' && (mentions.all || mentions.users.length > 0)) {
    const mentionTargets = mentions.all
      ? memberIds.filter((id) => id !== sender.id)
      : mentions.users.map((u) => u.id).filter((id) => id !== sender.id);
    if (mentionTargets.length) {
      createNotification({
        recipients: mentionTargets,
        category: 'mention',
        eventType: mentions.all ? 'group_mention_all' : 'group_mention',
        title: mentions.all
          ? `${senderName} 在群聊「${conv.title}」中 @了所有人`
          : `${senderName} 在群聊「${conv.title}」中 @了你`,
        body: cleanText(textBody || previewText, 240),
        linkUrl: `/notifications/#chat/${encodeURIComponent(conv.id)}`,
        actor: sender,
        meta: { conversationId: conv.id, messageId, groupTitle: conv.title },
        at,
      });
    }
  } else if (conv.kind === 'dm' && kind !== 'system') {
    const dmTargets = memberIds.filter((id) => id !== sender.id);
    const dmBody = preview || (kind === 'image' ? '[图片]' : kind === 'file' ? '[文件]' : kind === 'solitaire' ? '[接龙]' : '发来一条新私信');
    for (const uid of dmTargets) {
      scheduleFeishuOfflineFallback({
        uid,
        kind: 'dm',
        itemId: messageId,
        conversationId: conv.id,
        category: 'dm',
        title: `${senderName} 发来一条站内私信`,
        body: dmBody,
        actorName: senderName,
        linkUrl: `/notifications/#chat/${encodeURIComponent(conv.id)}`,
        createdAt: at,
      });
    }
  }

  return { messageId, memberIds };
}

function sendTextMessage(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const textBody = cleanText(input.body, 4000);
  if (!textBody) fail(400, '消息内容不能为空。');

  const usersMap = listReachableUsersMap();
  const { messageId, memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    const ids = getConversationMemberIds(conv.id);
    const mentions = resolveMessageMentions(conv, ids, textBody, input.mentions, input.mentionAll, usersMap);
    return insertChatMessageTx({
      conv,
      sender: user,
      kind: 'text',
      body: textBody,
      mentions,
    });
  });

  emitToUsers(
    memberIds,
    'chat',
    { action: 'message', conversationId, messageId },
    () => Boolean(db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(messageId))
  );
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(messageId);
  return { message: hydrateMessages([row], usersMap)[0] };
}

async function uploadChatAttachment(req, user, conversationId) {
  // Verify membership before reading upload stream
  requireConversationMember(conversationId, user.id);
  const attachId = randomUUID();
  const storageName = attachId;
  await mkdir(messageFilesRoot, { recursive: true });
  const finalPath = join(messageFilesRoot, storageName);
  const tmpPath = `${finalPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;

  let parsed;
  try {
    parsed = await parseMultipartUploadToFile(req, tmpPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  let kind;
  let originalName;
  let mimeType;
  let caption;
  let explicitMentions = [];
  let mentionAll = false;
  try {
    if (!parsed.hasFile) fail(400, '请选择要发送的图片或文件。');
    if (parsed.fileSize <= 0) fail(400, '不能发送空文件。');

    const mode = String(parsed.fields.kind || '').trim(); // 'image' | 'file' | ''
    caption = cleanText(parsed.fields.body ?? '', 1000);
    mentionAll = parsed.fields.mentionAll === 'true' || parsed.fields.mentionAll === '1';
    const rawMentions = parsed.fields.mentions;
    if (typeof rawMentions === 'string' && rawMentions.trim()) {
      try {
        const list = JSON.parse(rawMentions);
        if (Array.isArray(list)) explicitMentions = list;
      } catch {}
    }

    const detectedImageMime = detectRasterImageMime(parsed.headBytes);
    kind = mode === 'image' ? 'image' : mode === 'file' ? 'file' : (detectedImageMime ? 'image' : 'file');

    if (kind === 'image') {
      if (!detectedImageMime) {
        fail(422, '仅支持 PNG、JPEG、GIF 或 WebP 格式的图片（如需发送其他格式请使用「发文件」）。');
      }
      if (parsed.fileSize > MAX_IMAGE_BYTES) {
        fail(413, '图片大小不能超过 16 MiB。');
      }
    } else if (parsed.fileSize > MAX_FILE_BYTES) {
      fail(413, '文件大小不能超过 50 MiB。');
    }

    originalName = sanitizeFileName(parsed.fileName);
    mimeType = kind === 'image' ? detectedImageMime : 'application/octet-stream';
    await rename(tmpPath, finalPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  const usersMap = listReachableUsersMap();
  let result;
  try {
    result = runTx(() => {
      const freshUser = requireNotifyUser(req, true);
      const { conv } = requireConversationMember(conversationId, freshUser.id);
      const at = now();
      db.prepare(`
        INSERT INTO chat_attachments(
          id, conversation_id, uploader_id, kind, original_name, mime_type, size_bytes, storage_name, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(attachId, conv.id, freshUser.id, kind, originalName, mimeType, parsed.fileSize, storageName, at);

      const ids = getConversationMemberIds(conv.id);
      const mentions = resolveMessageMentions(conv, ids, caption, explicitMentions, mentionAll, usersMap);
      const senderName = getUserDisplayName(freshUser);
      const label = kind === 'image' ? '[图片]' : `[文件] ${originalName}`;
      const preview = conv.kind === 'group'
        ? `${senderName}: ${caption ? `${label} ${caption}` : label}`
        : (caption ? `${label} ${caption}` : label);
      return insertChatMessageTx({
        conv,
        sender: freshUser,
        kind,
        body: caption,
        mentions,
        attachmentId: attachId,
        previewText: preview,
        at,
      });
    });
  } catch (error) {
    await rm(finalPath, { force: true }).catch(() => {});
    throw error;
  }

  emitToUsers(
    result.memberIds,
    'chat',
    { action: 'message', conversationId, messageId: result.messageId },
    () => Boolean(db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(result.messageId))
  );
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(result.messageId);
  return { message: hydrateMessages([row], usersMap)[0] };
}

async function serveChatAttachment(req, res, user, attachmentId, params) {
  const row = db.prepare('SELECT * FROM chat_attachments WHERE id=?').get(attachmentId);
  if (!row) fail(404, '找不到该附件。');
  // Must be a member of the conversation (allow reading attachments in dissolved group? No, deny dissolved)
  requireConversationMember(row.conversation_id, user.id);
  const fullPath = join(messageFilesRoot, row.storage_name);
  let handle;
  try {
    handle = await open(fullPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '附件文件已不存在。');
    throw error;
  }
  try {
    const info = await handle.stat();
    const inline = row.kind === 'image'
      && params.get('inline') === '1'
      && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(row.mime_type);
    res.writeHead(200, {
      'Content-Type': inline ? row.mime_type : 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', row.original_name, 'attachment'),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Group management: owner-only invite (拉人), kick (踢人), edit, dissolve; member leave
// ---------------------------------------------------------------------------
function addGroupMembers(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const rawIds = Array.isArray(input.userIds) ? input.userIds : (input.userId != null ? [input.userId] : []);
  if (!rawIds.length || rawIds.length > 100) fail(400, '请选择 1–100 名要邀请的成员。');

  const usersMap = listReachableUsersMap();
  const { addedIds, allMemberIds, addedNames, groupTitle } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '私信不支持拉人，请创建群聊。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以拉人入群，群成员无权拉人。');

    const existing = new Set(getConversationMemberIds(conv.id));
    const toAdd = [];
    for (const rawId of rawIds) {
      const person = requireReachableUserId(rawId, usersMap);
      if (!existing.has(person.id)) {
        existing.add(person.id);
        toAdd.push(person);
      }
    }
    if (!toAdd.length) fail(409, '所选成员已经在群聊中。');

    const at = now();
    const ins = db.prepare('INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)');
    for (const person of toAdd) {
      ins.run(conv.id, person.id, 'member', at);
    }

    const ownerName = getUserDisplayName(user);
    const names = toAdd.map((p) => p.name);
    const sysText = `${ownerName} 邀请 ${names.join('、')} 加入了群聊`;
    const msgRes = db.prepare(`
      INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
      VALUES(?, ?, 'system', ?, '{}', ?)
    `).run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
      .run(msgId, at, sysText, at, conv.id);
    db.prepare('UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?')
      .run(msgId, conv.id, user.id);

    const added = toAdd.map((p) => p.id);
    createNotification({
      recipients: added,
      category: 'mention',
      eventType: 'group_invited',
      title: `你被拉入群聊「${conv.title}」`,
      body: `${ownerName} 将你加入了群聊「${conv.title}」`,
      linkUrl: `/notifications/#chat/${encodeURIComponent(conv.id)}`,
      actor: user,
      meta: { conversationId: conv.id, groupTitle: conv.title },
      at,
    });

    return { addedIds: added, allMemberIds: [...existing], addedNames: names, groupTitle: conv.title };
  });

  emitToUsers(allMemberIds, 'chat', { action: 'members_added', conversationId, addedIds });
  return { ok: true, addedIds, addedNames, groupTitle };
}

function kickGroupMember(user, conversationId, targetUserId) {
  const targetId = Number(targetUserId);
  if (!Number.isSafeInteger(targetId) || targetId < 1) fail(400, '成员编号无效。');

  const { remainingIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '私信不支持踢人操作。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以踢出群成员，群成员无权踢人。');
    if (targetId === user.id) fail(400, '群主不能踢出自己，如需关闭群聊请解散群聊。');

    const exists = db.prepare('SELECT 1 FROM chat_members WHERE conversation_id=? AND user_id=?').get(conv.id, targetId);
    if (!exists) fail(404, '该用户不在群聊中。');

    db.prepare('DELETE FROM chat_members WHERE conversation_id=? AND user_id=?').run(conv.id, targetId);

    const at = now();
    const ownerName = getUserDisplayName(user);
    const targetName = getUserDisplayName(targetId);
    const sysText = `${ownerName} 将 ${targetName} 移出了群聊`;
    const msgRes = db.prepare(`
      INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
      VALUES(?, ?, 'system', ?, '{}', ?)
    `).run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
      .run(msgId, at, sysText, at, conv.id);
    db.prepare('UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?')
      .run(msgId, conv.id, user.id);

    createNotification({
      recipients: [targetId],
      category: 'mention',
      eventType: 'group_kicked',
      title: `你已被移出群聊「${conv.title}」`,
      body: `群主 ${ownerName} 将你移出了群聊「${conv.title}」`,
      linkUrl: '/notifications/',
      actor: user,
      meta: { conversationId: conv.id, groupTitle: conv.title },
      at,
    });

    return { remainingIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers([...remainingIds, targetId], 'chat', { action: 'member_kicked', conversationId, targetUserId: targetId });
  return { ok: true };
}

function leaveGroup(user, conversationId) {
  const { remainingIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '私信会话无法退出。');
    if (conv.owner_id === user.id) fail(409, '群主无法直接退群，如需关闭群聊请点击「解散群聊」。');

    db.prepare('DELETE FROM chat_members WHERE conversation_id=? AND user_id=?').run(conv.id, user.id);
    const at = now();
    const sysText = `${getUserDisplayName(user)} 退出了群聊`;
    const msgRes = db.prepare(`
      INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
      VALUES(?, ?, 'system', ?, '{}', ?)
    `).run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
      .run(msgId, at, sysText, at, conv.id);

    return { remainingIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers([...remainingIds, user.id], 'chat', { action: 'member_left', conversationId, userId: user.id });
  return { ok: true };
}

function updateGroupInfo(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const { memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '只能修改群聊信息。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以修改群名称或群公告。');

    const nextTitle = input.title !== undefined ? cleanText(input.title, 80) : conv.title;
    if (!nextTitle) fail(400, '群聊名称不能为空。');
    const nextAnnouncement = input.announcement !== undefined ? cleanText(input.announcement, 500) : conv.announcement;
    const at = now();

    db.prepare('UPDATE chat_conversations SET title=?, announcement=?, updated_at=? WHERE id=?')
      .run(nextTitle, nextAnnouncement, at, conv.id);

    if (nextTitle !== conv.title) {
      const sysText = `${getUserDisplayName(user)} 将群名称修改为「${nextTitle}」`;
      const msgRes = db.prepare(`
        INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
        VALUES(?, ?, 'system', ?, '{}', ?)
      `).run(conv.id, user.id, sysText, at);
      const msgId = Number(msgRes.lastInsertRowid);
      db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=? WHERE id=?')
        .run(msgId, at, sysText, conv.id);
    }

    return { memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'group_updated', conversationId });
  const usersMap = listReachableUsersMap();
  const { conv, member } = requireConversationMember(conversationId, user.id);
  return { conversation: formatConversationSummary(conv, member, user.id, usersMap) };
}

function dissolveGroup(user, conversationId) {
  const { memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '只能解散群聊。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以解散群聊。');

    const ids = getConversationMemberIds(conv.id);
    const at = now();
    db.prepare('UPDATE chat_conversations SET dissolved_at=?, updated_at=? WHERE id=?').run(at, at, conv.id);

    const others = ids.filter((id) => id !== user.id);
    if (others.length) {
      createNotification({
        recipients: others,
        category: 'mention',
        eventType: 'group_dissolved',
        title: `群聊「${conv.title}」已解散`,
        body: `群主 ${getUserDisplayName(user)} 解散了群聊「${conv.title}」`,
        linkUrl: '/notifications/',
        actor: user,
        meta: { conversationId: conv.id, groupTitle: conv.title },
        at,
      });
    }
    return { memberIds: ids };
  });

  emitToUsers(memberIds, 'chat', { action: 'group_dissolved', conversationId });
  return { ok: true, quota: getGroupCreationQuota(user) };
}

// ---------------------------------------------------------------------------
// Group Solitaire (接龙)
// ---------------------------------------------------------------------------
function createSolitaire(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const title = cleanText(input.title, 120);
  if (!title) fail(400, '请输入接龙主题（1–120 字）。');
  const description = cleanText(input.description ?? '', 500);
  const example = cleanText(input.example ?? '', 120);
  const initialEntry = cleanText(input.initialEntry ?? '', 240);
  const allowMultiple = input.allowMultiple === false ? 0 : 1;

  const usersMap = listReachableUsersMap();
  const { messageId, memberIds, solitaireId } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '接龙功能仅支持在群聊中发起。');

    const solId = randomUUID();
    const at = now();
    db.prepare(`
      INSERT INTO chat_solitaires(
        id, conversation_id, creator_id, title, description, example, allow_multiple, status, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `).run(solId, conv.id, user.id, title, description, example, allowMultiple, at, at);

    if (initialEntry) {
      db.prepare(`
        INSERT INTO chat_solitaire_entries(solitaire_id, user_id, content, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?)
      `).run(solId, user.id, initialEntry, at, at);
    }

    const senderName = getUserDisplayName(user);
    const preview = `${senderName} 发起了接龙：${title}`;
    const inserted = insertChatMessageTx({
      conv,
      sender: user,
      kind: 'solitaire',
      body: title,
      solitaireId: solId,
      previewText: preview,
      at,
    });

    const others = inserted.memberIds.filter((id) => id !== user.id);
    if (others.length) {
      createNotification({
        recipients: others,
        category: 'mention',
        eventType: 'group_solitaire',
        title: `${senderName} 在群聊「${conv.title}」发起了接龙`,
        body: title + (description ? ` · ${description}` : ''),
        linkUrl: `/notifications/#chat/${encodeURIComponent(conv.id)}`,
        actor: user,
        meta: { conversationId: conv.id, solitaireId: solId, groupTitle: conv.title },
        at,
      });
    }

    return { ...inserted, solitaireId: solId };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_created', conversationId, messageId, solitaireId });
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(messageId);
  return {
    message: hydrateMessages([row], usersMap)[0],
    solitaire: hydrateSolitaire(solitaireId, usersMap),
  };
}

function addSolitaireEntry(user, solitaireId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const content = cleanText(input.content, 240);
  if (!content) fail(400, '请填写接龙内容（1–240 字）。');

  const usersMap = listReachableUsersMap();
  const { conversationId, memberIds } = runTx(() => {
    const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
    if (!sol) fail(404, '找不到该接龙。');
    const { conv } = requireConversationMember(sol.conversation_id, user.id);
    if (sol.status !== 'open') fail(409, '该接龙已截止，无法继续参与。');

    const at = now();
    if (!sol.allow_multiple) {
      const existing = db.prepare('SELECT id FROM chat_solitaire_entries WHERE solitaire_id=? AND user_id=?').get(sol.id, user.id);
      if (existing) {
        db.prepare('UPDATE chat_solitaire_entries SET content=?, updated_at=? WHERE id=?').run(content, at, existing.id);
      } else {
        db.prepare('INSERT INTO chat_solitaire_entries(solitaire_id, user_id, content, created_at, updated_at) VALUES(?, ?, ?, ?, ?)')
          .run(sol.id, user.id, content, at, at);
      }
    } else {
      db.prepare('INSERT INTO chat_solitaire_entries(solitaire_id, user_id, content, created_at, updated_at) VALUES(?, ?, ?, ?, ?)')
        .run(sol.id, user.id, content, at, at);
    }

    db.prepare('UPDATE chat_solitaires SET updated_at=? WHERE id=?').run(at, sol.id);
    const preview = `${getUserDisplayName(user)} 参与了接龙「${sol.title}」`;
    db.prepare('UPDATE chat_conversations SET last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
      .run(at, cleanText(preview, 120), at, conv.id);

    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

function updateSolitaireEntry(user, solitaireId, entryId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const content = cleanText(input.content, 240);
  if (!content) fail(400, '接龙内容不能为空。');
  const eid = Number(entryId);
  if (!Number.isSafeInteger(eid) || eid < 1) fail(400, '接龙条目编号无效。');

  const usersMap = listReachableUsersMap();
  const { conversationId, memberIds } = runTx(() => {
    const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
    if (!sol) fail(404, '找不到该接龙。');
    const { conv } = requireConversationMember(sol.conversation_id, user.id);
    if (sol.status !== 'open') fail(409, '该接龙已截止，无法修改条目。');

    const entry = db.prepare('SELECT * FROM chat_solitaire_entries WHERE id=? AND solitaire_id=?').get(eid, sol.id);
    if (!entry) fail(404, '找不到该接龙条目。');
    if (entry.user_id !== user.id && conv.owner_id !== user.id) {
      fail(403, '只能修改自己填写的接龙条目。');
    }
    const at = now();
    db.prepare('UPDATE chat_solitaire_entries SET content=?, updated_at=? WHERE id=?').run(content, at, entry.id);
    db.prepare('UPDATE chat_solitaires SET updated_at=? WHERE id=?').run(at, sol.id);
    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

function deleteSolitaireEntry(user, solitaireId, entryId) {
  const eid = Number(entryId);
  if (!Number.isSafeInteger(eid) || eid < 1) fail(400, '接龙条目编号无效。');

  const usersMap = listReachableUsersMap();
  const { conversationId, memberIds } = runTx(() => {
    const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
    if (!sol) fail(404, '找不到该接龙。');
    const { conv } = requireConversationMember(sol.conversation_id, user.id);
    const entry = db.prepare('SELECT * FROM chat_solitaire_entries WHERE id=? AND solitaire_id=?').get(eid, sol.id);
    if (!entry) fail(404, '找不到该接龙条目。');
    if (entry.user_id !== user.id && conv.owner_id !== user.id && sol.creator_id !== user.id) {
      fail(403, '只能删除自己填写的接龙条目。');
    }
    const at = now();
    db.prepare('DELETE FROM chat_solitaire_entries WHERE id=?').run(entry.id);
    db.prepare('UPDATE chat_solitaires SET updated_at=? WHERE id=?').run(at, sol.id);
    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

function updateSolitaireStatus(user, solitaireId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const nextStatus = String(input.status || '').trim();
  if (!['open', 'closed'].includes(nextStatus)) fail(400, '无效的接龙状态。');

  const usersMap = listReachableUsersMap();
  const { conversationId, memberIds } = runTx(() => {
    const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
    if (!sol) fail(404, '找不到该接龙。');
    const { conv } = requireConversationMember(sol.conversation_id, user.id);
    if (sol.creator_id !== user.id && conv.owner_id !== user.id) {
      fail(403, '只有接龙发起人或群主可以截止或重新开放接龙。');
    }
    const at = now();
    db.prepare('UPDATE chat_solitaires SET status=?, closed_at=?, updated_at=? WHERE id=?')
      .run(nextStatus, nextStatus === 'closed' ? at : null, at, sol.id);
    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

// ---------------------------------------------------------------------------
// Avatar endpoint for all authenticated users (including personalOnly)
// ---------------------------------------------------------------------------
async function serveUserAvatar(req, res, viewer, targetUserId) {
  const id = Number(targetUserId);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, '找不到该头像。');
  if (!hasTable('profile_avatars')) fail(404, '找不到该头像。');
  const allowed = id === viewer.id
    || listReachableUsersMap().has(id)
    || Boolean(db.prepare(`
      SELECT 1 FROM chat_members m1
      JOIN chat_members m2 ON m2.conversation_id = m1.conversation_id
      WHERE m1.user_id = ? AND m2.user_id = ?
      LIMIT 1
    `).get(viewer.id, id))
    || Boolean(db.prepare('SELECT 1 FROM user_notifications WHERE user_id=? AND actor_id=? LIMIT 1').get(viewer.id, id));
  if (!allowed) fail(404, '找不到该头像。');
  const pic = db.prepare('SELECT bytes, version FROM profile_avatars WHERE user_id=?').get(id);
  if (!pic) fail(404, '找不到该头像。');
  if (pic.bytes?.byteLength) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': pic.bytes.byteLength, 'Cache-Control': 'private, max-age=300' });
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(pic.bytes));
    return;
  }
  const file = join(avatarRoot, `${id}-${pic.version}.png`);
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '找不到该头像。');
    throw error;
  }
  try {
    const info = await handle.stat();
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': info.size, 'Cache-Control': 'private, max-age=300' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Account claim migration (Feishu reserved user -> target user)
// ---------------------------------------------------------------------------
function buildMergedMessagePreview(convKind, msgRow) {
  if (!msgRow) return '';
  let core = '';
  if (msgRow.kind === 'image') {
    core = msgRow.body ? `[图片] ${msgRow.body}` : '[图片]';
  } else if (msgRow.kind === 'file') {
    const att = msgRow.attachment_id
      ? db.prepare('SELECT original_name FROM chat_attachments WHERE id=?').get(msgRow.attachment_id)
      : null;
    const label = `[文件] ${att?.original_name || '附件'}`;
    core = msgRow.body ? `${label} ${msgRow.body}` : label;
  } else if (msgRow.kind === 'solitaire') {
    const sol = msgRow.solitaire_id
      ? db.prepare('SELECT title FROM chat_solitaires WHERE id=?').get(msgRow.solitaire_id)
      : null;
    core = `[接龙] ${sol?.title || msgRow.body || '群接龙'}`;
  } else {
    core = msgRow.body || '';
  }
  if (convKind === 'group' && msgRow.kind !== 'system' && msgRow.sender_id) {
    core = `${getUserDisplayName(msgRow.sender_id)}: ${core}`;
  }
  return cleanText(core, 120);
}

export function transferNotificationsOnClaim(reserved, target) {
  if (!reserved || !target || reserved === target) return;

  if (hasTable('user_notifications')) {
    db.prepare('UPDATE user_notifications SET user_id=? WHERE user_id=?').run(target, reserved);
    db.prepare('UPDATE user_notifications SET actor_id=? WHERE actor_id=?').run(target, reserved);
  }

  if (hasTable('repo_participants')) {
    db.prepare(`
      INSERT OR IGNORE INTO repo_participants(repo_id, user_id, source, updated_at)
      SELECT repo_id, ?, source, updated_at FROM repo_participants WHERE user_id=?
    `).run(target, reserved);
    db.prepare('DELETE FROM repo_participants WHERE user_id=?').run(reserved);
  }

  if (hasTable('chat_conversations')) {
    // Re-key / merge DM conversations involving reserved without losing messages, attachments, or read progress
    const dmConvs = db.prepare(`
      SELECT c.id, c.dm_key
      FROM chat_conversations c
      JOIN chat_members cm ON cm.conversation_id = c.id
      WHERE c.kind='dm' AND cm.user_id=?
    `).all(reserved);

    for (const dm of dmConvs) {
      const other = db.prepare('SELECT user_id FROM chat_members WHERE conversation_id=? AND user_id<>?').get(dm.id, reserved);
      const isSelfDm = !other || other.user_id === target;
      if (isSelfDm) {
        const hasHistory = Boolean(
          db.prepare('SELECT 1 FROM chat_messages WHERE conversation_id=? LIMIT 1').get(dm.id)
          || db.prepare('SELECT 1 FROM chat_attachments WHERE conversation_id=? LIMIT 1').get(dm.id)
        );
        if (!hasHistory) {
          db.prepare('DELETE FROM chat_conversations WHERE id=?').run(dm.id);
          continue;
        }
      }

      const peerId = isSelfDm ? target : other.user_id;
      const nextDmKey = `${Math.min(target, peerId)}:${Math.max(target, peerId)}`;
      const existing = db.prepare('SELECT id FROM chat_conversations WHERE dm_key=? AND id<>?').get(nextDmKey, dm.id);
      if (existing) {
        // Preserve read progress from the source DM for both target (from reserved) and peer
        const srcReservedRead = db.prepare('SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?')
          .get(dm.id, reserved)?.last_read_message_id || 0;
        if (srcReservedRead > 0) {
          db.prepare('UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?')
            .run(srcReservedRead, existing.id, target);
        }
        if (!isSelfDm) {
          const srcOtherRead = db.prepare('SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?')
            .get(dm.id, peerId)?.last_read_message_id || 0;
          if (srcOtherRead > 0) {
            db.prepare('UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?')
              .run(srcOtherRead, existing.id, peerId);
          }
        }
        // Merge messages, attachments, solitaires & notification links into existing DM thread
        db.prepare('UPDATE chat_messages SET conversation_id=? WHERE conversation_id=?').run(existing.id, dm.id);
        db.prepare('UPDATE chat_attachments SET conversation_id=? WHERE conversation_id=?').run(existing.id, dm.id);
        if (hasTable('chat_solitaires')) {
          db.prepare('UPDATE chat_solitaires SET conversation_id=? WHERE conversation_id=?').run(existing.id, dm.id);
        }
        if (hasTable('user_notifications')) {
          db.prepare('UPDATE user_notifications SET link_url=? WHERE link_url=?')
            .run(`/notifications/#chat/${encodeURIComponent(existing.id)}`, `/notifications/#chat/${encodeURIComponent(dm.id)}`);
        }
        const latest = db.prepare(`
          SELECT id, sender_id, kind, body, attachment_id, solitaire_id, created_at
          FROM chat_messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1
        `).get(existing.id);
        if (latest) {
          const preview = buildMergedMessagePreview('dm', latest);
          db.prepare('UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?')
            .run(latest.id, latest.created_at, preview, now(), existing.id);
        }
        db.prepare('DELETE FROM chat_conversations WHERE id=?').run(dm.id);
      } else {
        db.prepare('UPDATE chat_conversations SET dm_key=? WHERE id=?').run(nextDmKey, dm.id);
      }
    }

    db.prepare('UPDATE chat_conversations SET owner_id=? WHERE owner_id=?').run(target, reserved);
    db.prepare('UPDATE chat_conversations SET created_by=? WHERE created_by=?').run(target, reserved);
  }

  if (hasTable('chat_members')) {
    // Preserve owner role and max last_read_message_id on overlap
    db.prepare(`
      UPDATE chat_members
      SET role = CASE WHEN role='owner' OR EXISTS(SELECT 1 FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=? AND r.role='owner') THEN 'owner' ELSE role END,
          last_read_message_id = MAX(last_read_message_id, COALESCE((SELECT r.last_read_message_id FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=?), 0))
      WHERE user_id=? AND EXISTS(SELECT 1 FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=?)
    `).run(reserved, reserved, target, reserved);
    db.prepare('DELETE FROM chat_members WHERE user_id=? AND EXISTS(SELECT 1 FROM chat_members t WHERE t.conversation_id=chat_members.conversation_id AND t.user_id=?)')
      .run(reserved, target);
    db.prepare('UPDATE chat_members SET user_id=? WHERE user_id=?').run(target, reserved);
  }

  if (hasTable('chat_messages')) {
    db.prepare('UPDATE chat_messages SET sender_id=? WHERE sender_id=?').run(target, reserved);
  }
  if (hasTable('chat_attachments')) {
    db.prepare('UPDATE chat_attachments SET uploader_id=? WHERE uploader_id=?').run(target, reserved);
  }
  if (hasTable('chat_solitaires')) {
    db.prepare('UPDATE chat_solitaires SET creator_id=? WHERE creator_id=?').run(target, reserved);
  }
  if (hasTable('chat_solitaire_entries')) {
    db.prepare('UPDATE chat_solitaire_entries SET user_id=? WHERE user_id=?').run(target, reserved);
  }
}

// ---------------------------------------------------------------------------
// Main HTTP Router (/api/notifications/*)
// ---------------------------------------------------------------------------
async function readMutateBody(req) {
  const input = await body(req);
  const freshUser = requireNotifyUser(req, true);
  return { input, user: freshUser };
}

function getNotificationChanges(user, params) {
  const rawNotifId = Number.parseInt(params.get('sinceNotifId') || '0', 10);
  const rawChatId = Number.parseInt(params.get('sinceChatId') || '0', 10);
  const sinceNotifId = Number.isSafeInteger(rawNotifId) && rawNotifId > 0 ? rawNotifId : 0;
  const sinceChatId = Number.isSafeInteger(rawChatId) && rawChatId > 0 ? rawChatId : 0;
  const bootstrap = params.get('bootstrap') === '1';

  const summary = getNotificationSummary(user);
  const latestNotifRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM user_notifications WHERE user_id=?').get(user.id);
  const latestChatRow = db.prepare(`
    SELECT COALESCE(MAX(m.id), 0) AS maxId
    FROM chat_messages m
    JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
    JOIN chat_conversations c ON c.id = m.conversation_id AND c.dissolved_at IS NULL
  `).get(user.id);
  const latestNotifId = Number(latestNotifRow?.maxId || 0);
  const latestChatId = Number(latestChatRow?.maxId || 0);

  if (bootstrap) {
    return {
      ok: true,
      bootstrap: true,
      serverTimeMs: Date.now(),
      totalUnread: summary.totalUnread,
      systemUnread: summary.systemUnread,
      chatUnread: summary.chatUnread,
      dmUnread: summary.dmUnread,
      groupUnread: summary.groupUnread,
      latestNotifId,
      latestChatId,
      notifications: [],
      messages: [],
    };
  }

  const notifRows = db.prepare(`
    SELECT id, category, event_type AS eventType, title, body, link_url AS linkUrl,
           actor_name AS actorName, created_at AS createdAt
    FROM user_notifications
    WHERE user_id = ? AND is_read = 0 AND id > ?
    ORDER BY id ASC
    LIMIT 20
  `).all(user.id, sinceNotifId);

  const chatRows = db.prepare(`
    SELECT m.id, m.conversation_id AS conversationId, m.sender_id AS senderId, m.kind, m.body,
           m.created_at AS createdAt, c.kind AS conversationKind, c.title AS conversationTitle
    FROM chat_messages m
    JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
    JOIN chat_conversations c ON c.id = m.conversation_id AND c.dissolved_at IS NULL
    WHERE m.id > ? AND m.id > cm.last_read_message_id AND COALESCE(m.sender_id, 0) <> ?
    ORDER BY m.id ASC
    LIMIT 20
  `).all(user.id, sinceChatId, user.id);

  const messages = chatRows.map((row) => {
    const senderName = row.senderId ? getUserDisplayName(row.senderId) : '系统';
    let preview = cleanText(row.body, 160);
    if (!preview) {
      if (row.kind === 'image') preview = '[图片]';
      else if (row.kind === 'file') preview = '[文件]';
      else if (row.kind === 'solitaire') preview = '[接龙]';
      else preview = '发来一条新消息';
    }
    const title = row.conversationKind === 'group'
      ? (cleanText(row.conversationTitle, 60) || '群聊消息')
      : senderName;
    const body = row.conversationKind === 'group' ? `${senderName}：${preview}` : preview;
    return {
      id: row.id,
      conversationId: row.conversationId,
      conversationKind: row.conversationKind,
      senderName,
      title,
      body,
      kind: row.kind,
      linkUrl: `/notifications/#chat/${encodeURIComponent(row.conversationId)}`,
      createdAt: row.createdAt,
    };
  });

  return {
    ok: true,
    bootstrap: false,
    serverTimeMs: Date.now(),
    totalUnread: summary.totalUnread,
    systemUnread: summary.systemUnread,
    chatUnread: summary.chatUnread,
    dmUnread: summary.dmUnread,
    groupUnread: summary.groupUnread,
    latestNotifId,
    latestChatId,
    notifications: notifRows.map((r) => ({
      id: r.id,
      category: r.category,
      eventType: r.eventType,
      title: r.title,
      body: r.body,
      actorName: r.actorName,
      linkUrl: r.linkUrl || '/notifications/',
      createdAt: r.createdAt,
    })),
    messages,
  };
}

export async function notificationsApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const auth = requireNotifyAuth(req, mutate);
  const user = auth.user;
  const sub = pathname.slice('/api/notifications'.length);

  if ((sub === '' || sub === '/' || sub === '/summary') && req.method === 'GET') {
    if (isAndroidAppRequest(req)) lastAndroidActivityAt.set(user.id, Date.now());
    return json(res, getNotificationSummary(user));
  }

  if (sub === '/settings' && req.method === 'GET') {
    const targetCheck = resolveRecipientTargets(user.id, { roleLabel: '成员', kindLabel: '站内通知', ignoreUserSwitch: true });
    return json(res, {
      ok: true,
      feishuNotifyEnabled: isUserFeishuNotifyEnabled(user.id),
      feishuBound: targetCheck.targets.length > 0,
      feishuReason: targetCheck.reason || '',
      feishuBotConfigured: feishuNotifyConfigured(),
      androidAppOnline: hasActiveAndroidStream(user.id),
    });
  }

  if (sub === '/settings' && req.method === 'PUT') {
    const { input, user: freshUser } = await readMutateBody(req);
    if (!input || typeof input.feishuNotifyEnabled !== 'boolean') {
      fail(400, '请提供有效的飞书通知开关状态。');
    }
    setUserFeishuNotifyEnabled(freshUser.id, input.feishuNotifyEnabled);
    const targetCheck = resolveRecipientTargets(freshUser.id, { roleLabel: '成员', kindLabel: '站内通知', ignoreUserSwitch: true });
    return json(res, {
      ok: true,
      feishuNotifyEnabled: isUserFeishuNotifyEnabled(freshUser.id),
      feishuBound: targetCheck.targets.length > 0,
      feishuReason: targetCheck.reason || '',
      feishuBotConfigured: feishuNotifyConfigured(),
      androidAppOnline: hasActiveAndroidStream(freshUser.id),
    });
  }

  if (sub === '/changes' && req.method === 'GET') {
    const changes = getNotificationChanges(user, params);
    lastAndroidActivityAt.set(user.id, Date.now());
    lastAndroidPullNotifId.set(user.id, Math.max(lastAndroidPullNotifId.get(user.id) || 0, Number(changes.latestNotifId || 0)));
    lastAndroidPullChatId.set(user.id, Math.max(lastAndroidPullChatId.get(user.id) || 0, Number(changes.latestChatId || 0)));
    return json(res, changes);
  }

  if (sub === '/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Connection': 'keep-alive',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ userId: user.id, serverTimeMs: Date.now() })}\n\n`);
    req.socket.setTimeout(0);
    const isAndroidBg = params.get('client') === 'android-bg';
    const isAndroidApp = isAndroidBg || isAndroidAppRequest(req);
    if (isAndroidApp) lastAndroidActivityAt.set(user.id, Date.now());
    const registry = isAndroidBg ? androidBgSseClients : sseClients;
    const maxConn = isAndroidBg ? MAX_ANDROID_BG_SSE_PER_CREDENTIAL : MAX_NOTIFY_SSE_PER_CREDENTIAL;
    const entry = {
      res,
      userId: user.id,
      sessionHash: auth.sessionHash,
      tokenHash: auth.tokenHash,
      isAndroidApp,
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
        const active = registry.get(user.id);
        if (active) {
          closeSseEntry(active, entry);
          if (!active.size) registry.delete(user.id);
        } else {
          try { res.end(); } catch {}
        }
        return;
      }
      try { res.write(': keepalive\n\n'); } catch {}
    }, 25_000);
    res.on('close', () => {
      clearInterval(keepAlive);
      const active = registry.get(user.id);
      if (active) {
        active.delete(entry);
        if (!active.size) registry.delete(user.id);
      }
    });
    return;
  }

  if (sub === '/list' && req.method === 'GET') {
    return json(res, listNotifications(user, params));
  }

  if (sub === '/read' && req.method === 'POST') {
    const { input, user: freshUser } = await readMutateBody(req);
    return json(res, markNotificationsRead(freshUser, input));
  }

  if (sub === '/users' && req.method === 'GET') {
    const q = (params.get('q') || '').trim().toLowerCase();
    const list = [...listReachableUsersMap().values()]
      .filter((u) => !q || u.name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q) || u.roleLabel.includes(q))
      .sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin) || Number(b.isLeader) - Number(a.isLeader) || a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));
    return json(res, { users: list, currentUserId: user.id });
  }

  const avatarMatch = /^\/users\/([1-9]\d*)\/avatar$/.exec(sub);
  if (avatarMatch && ['GET', 'HEAD'].includes(req.method)) {
    return serveUserAvatar(req, res, user, Number(avatarMatch[1]));
  }

  if (sub === '/conversations' && req.method === 'GET') {
    return json(res, listConversations(user, params));
  }

  if (sub === '/dm' && req.method === 'POST') {
    const { input, user: freshUser } = await readMutateBody(req);
    return json(res, openOrCreateDm(freshUser, input));
  }

  if (sub === '/groups' && req.method === 'POST') {
    const { input } = await readMutateBody(req);
    return json(res, createGroup(req, input), 201);
  }

  const attachMatch = /^\/attachments\/([a-f0-9-]{36})$/.exec(sub);
  if (attachMatch && ['GET', 'HEAD'].includes(req.method)) {
    return serveChatAttachment(req, res, user, attachMatch[1], params);
  }

  const convMatch = /^\/conversations\/([a-f0-9-]{36})(?:\/(.*))?$/.exec(sub);
  if (convMatch) {
    const convId = convMatch[1];
    const tail = convMatch[2] || '';
    if (!tail) {
      if (req.method === 'GET') return json(res, getConversationDetail(user, convId, params));
      if (req.method === 'PATCH') {
        const { input, user: freshUser } = await readMutateBody(req);
        return json(res, updateGroupInfo(freshUser, convId, input));
      }
      if (req.method === 'DELETE') return json(res, dissolveGroup(user, convId));
      fail(405, '不支持此请求方法。');
    }
    if (tail === 'read' && req.method === 'POST') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, markConversationRead(freshUser, convId, input));
    }
    if (tail === 'messages' && req.method === 'POST') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, sendTextMessage(freshUser, convId, input), 201);
    }
    if (tail === 'upload' && req.method === 'POST') {
      return json(res, await uploadChatAttachment(req, user, convId), 201);
    }
    if (tail === 'members' && req.method === 'POST') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, addGroupMembers(freshUser, convId, input), 201);
    }
    const kickMatch = /^members\/([1-9]\d*)$/.exec(tail);
    if (kickMatch && req.method === 'DELETE') {
      return json(res, kickGroupMember(user, convId, Number(kickMatch[1])));
    }
    if (tail === 'leave' && req.method === 'POST') {
      await readMutateBody(req);
      const freshUser = requireNotifyUser(req, true);
      return json(res, leaveGroup(freshUser, convId));
    }
    if (tail === 'solitaires' && req.method === 'POST') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, createSolitaire(freshUser, convId, input), 201);
    }
    fail(404, '找不到该会话操作接口。');
  }

  const solMatch = /^\/solitaires\/([a-f0-9-]{36})(?:\/(.*))?$/.exec(sub);
  if (solMatch) {
    const solId = solMatch[1];
    const tail = solMatch[2] || '';
    if (!tail && req.method === 'PATCH') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, updateSolitaireStatus(freshUser, solId, input));
    }
    if (tail === 'entries' && req.method === 'POST') {
      const { input, user: freshUser } = await readMutateBody(req);
      return json(res, addSolitaireEntry(freshUser, solId, input), 201);
    }
    const entryMatch = /^entries\/([1-9]\d*)$/.exec(tail);
    if (entryMatch) {
      if (req.method === 'PATCH') {
        const { input, user: freshUser } = await readMutateBody(req);
        return json(res, updateSolitaireEntry(freshUser, solId, Number(entryMatch[1]), input));
      }
      if (req.method === 'DELETE') return json(res, deleteSolitaireEntry(user, solId, Number(entryMatch[1])));
    }
    fail(404, '找不到该接龙操作接口。');
  }

  fail(404, '找不到该通知接口。');
}
