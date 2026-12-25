/**
 * @file       inbox.mjs
 * @brief      站内通知创建、已读管理、仓库参与者追踪、通知偏好设置、成员搜索与头像读取（Layer 2）。
 */

import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, listAccountAccess, now } from '../store.mjs';
import { authenticate, body, fail, requireOrigin } from '../auth.mjs';
import { authProvider, avatarRoot } from '../config.mjs';
import {
  feishuNotifyConfigured,
  isUserFeishuNotifyEnabled,
  resolveRecipientTargets,
  setUserFeishuNotifyEnabled,
} from '../feishu-bot.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { safeJsonParse } from '../core/json.mjs';
import {
  MEMBER_GROUP_LIMIT,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_LABELS,
  VALID_NOTIFICATION_CATEGORIES,
  cleanText,
  hasTableOrView,
} from './schema.mjs';
import {
  emitToUsers,
  extractAuthCredential,
  hasDedicatedFeishuCard,
  isUserAndroidAppOnline,
  scheduleFeishuOfflineFallback,
} from './sse-hub.mjs';

/* -------------------- Identity, Role & Reachability Helpers -------------------- */

export function requireNotifyAuth(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问通知与消息中心。');
  if (mutate && !auth.token) requireOrigin(req);
  return { user: auth.user, token: Boolean(auth.token), ...extractAuthCredential(req) };
}

export function requireNotifyUser(req, mutate = false) {
  return requireNotifyAuth(req, mutate).user;
}

export async function readMutateBody(req) {
  const input = await body(req);
  const freshUser = requireNotifyUser(req, true);
  return { input, user: freshUser };
}

function isDirectoryRemoved(userId) {
  if (!hasTableOrView('feishu_directory_members')) return false;
  const row = db
    .prepare('SELECT listed FROM feishu_directory_members WHERE user_id=?')
    .get(userId);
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
  const row = hasTableOrView('user_profiles')
    ? db
        .prepare(`
          SELECT COALESCE(NULLIF(u.display_name,''), NULLIF(p.display_name,''), u.username) AS name
          FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.id=?
        `)
        .get(id)
    : db
        .prepare("SELECT COALESCE(NULLIF(display_name,''), username) AS name FROM users WHERE id=?")
        .get(id);
  return row?.name || `用户#${id}`;
}

function isReachableAccount(account) {
  if (!account?.user?.id) return false;
  if (authProvider !== 'feishu') return true;
  if (account.directoryRemoved && !account.user.superAdmin && !account.feishuBound) return false;
  return Boolean(
    account.feishuTeam ||
      account.hasWorkspace ||
      account.directoryEligible ||
      account.directoryPending,
  );
}

export function isAnyGroupLeader(user) {
  if (!user?.id || user.personalOnly || isDirectoryRemoved(user.id)) return false;
  const uid = user.id;
  if (
    hasTableOrView('org_team_leaders') &&
    db.prepare('SELECT 1 FROM org_team_leaders WHERE user_id=? LIMIT 1').get(uid)
  ) {
    return true;
  }
  if (
    hasTableOrView('pc_effective_team_leads') &&
    db.prepare('SELECT 1 FROM pc_effective_team_leads WHERE user_id=? LIMIT 1').get(uid)
  ) {
    return true;
  }
  if (
    hasTableOrView('task_effective_team_leads') &&
    db.prepare('SELECT 1 FROM task_effective_team_leads WHERE user_id=? LIMIT 1').get(uid)
  ) {
    return true;
  }
  if (
    hasTableOrView('pc_assignments') &&
    db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='lead' LIMIT 1").get(uid)
  ) {
    return true;
  }
  return false;
}

export function getGroupCreationQuota(user) {
  const admin = isFullSiteAdmin(user);
  const leader = !admin && isAnyGroupLeader(user);
  const unlimited = admin || leader;
  const ownedCount = db
    .prepare(`
      SELECT COUNT(*) AS n
      FROM chat_conversations
      WHERE kind='group' AND owner_id=? AND dissolved_at IS NULL
    `)
    .get(user.id).n;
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
    if (!hasTableOrView(tbl)) continue;
    for (const r of db.prepare(`SELECT DISTINCT user_id FROM ${tbl}`).all()) set.add(r.user_id);
  }
  if (hasTableOrView('pc_assignments')) {
    for (const r of db
      .prepare("SELECT DISTINCT user_id FROM pc_assignments WHERE role='lead'")
      .all()) {
      set.add(r.user_id);
    }
  }
  return set;
}

export function listReachableUsersMap() {
  const accounts = listAccountAccess().filter(isReachableAccount);
  const avatars = hasTableOrView('profile_avatars')
    ? new Map(
        db
          .prepare('SELECT user_id, version FROM profile_avatars')
          .all()
          .map((r) => [r.user_id, r.version]),
      )
    : new Map();
  const profileNames = hasTableOrView('user_profiles')
    ? new Map(
        db
          .prepare("SELECT user_id, display_name FROM user_profiles WHERE display_name<>''")
          .all()
          .map((r) => [r.user_id, r.display_name]),
      )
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
      roleLabel: isAdmin
        ? '管理员'
        : isLeader
          ? '组长'
          : u.personalOnly
            ? '个人成员'
            : '组员',
      avatarVersion: avatars.get(u.id) || '',
      directoryPending: Boolean(acc.directoryPending),
    });
  }
  return map;
}

export function requireReachableUserId(userId, reachableMap = null) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, '用户编号无效。');
  const map = reachableMap || listReachableUsersMap();
  const person = map.get(id);
  if (!person) fail(404, '找不到该成员账号。');
  return person;
}

export function searchReachableUsers(user, params) {
  const q = (params.get('q') || '').trim().toLowerCase();
  const list = [...listReachableUsersMap().values()]
    .filter(
      (u) =>
        !q ||
        u.name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.roleLabel.includes(q),
    )
    .sort(
      (a, b) =>
        Number(b.isAdmin) - Number(a.isAdmin) ||
        Number(b.isLeader) - Number(a.isLeader) ||
        a.name.localeCompare(b.name, 'zh-CN') ||
        a.username.localeCompare(b.username),
    );
  return { users: list, currentUserId: user.id };
}

export async function serveUserAvatar(req, res, viewer, targetUserId) {
  const id = Number(targetUserId);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, '找不到该头像。');
  if (!hasTableOrView('profile_avatars')) fail(404, '找不到该头像。');
  const allowed =
    id === viewer.id ||
    listReachableUsersMap().has(id) ||
    Boolean(
      db
        .prepare(`
          SELECT 1 FROM chat_members m1
          JOIN chat_members m2 ON m2.conversation_id = m1.conversation_id
          WHERE m1.user_id = ? AND m2.user_id = ?
          LIMIT 1
        `)
        .get(viewer.id, id),
    ) ||
    Boolean(
      db
        .prepare('SELECT 1 FROM user_notifications WHERE user_id=? AND actor_id=? LIMIT 1')
        .get(viewer.id, id),
    );
  if (!allowed) fail(404, '找不到该头像。');
  const pic = db.prepare('SELECT bytes, version FROM profile_avatars WHERE user_id=?').get(id);
  if (!pic) fail(404, '找不到该头像。');
  if (pic.bytes?.byteLength) {
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': pic.bytes.byteLength,
      'Cache-Control': 'private, max-age=300',
    });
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
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': info.size,
      'Cache-Control': 'private, max-age=300',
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

/* -------------------- User Notification Preferences -------------------- */

export function getNotificationSettings(user) {
  const targetCheck = resolveRecipientTargets(user.id, {
    roleLabel: '成员',
    kindLabel: '站内通知',
    ignoreUserSwitch: true,
  });
  return {
    ok: true,
    feishuNotifyEnabled: isUserFeishuNotifyEnabled(user.id),
    feishuBound: targetCheck.targets.length > 0,
    feishuReason: targetCheck.reason || '',
    feishuBotConfigured: feishuNotifyConfigured(),
    androidAppOnline: isUserAndroidAppOnline(user.id),
  };
}

export function updateNotificationSettings(user, input) {
  if (!input || typeof input.feishuNotifyEnabled !== 'boolean') {
    fail(400, '请提供有效的飞书通知开关状态。');
  }
  setUserFeishuNotifyEnabled(user.id, input.feishuNotifyEnabled);
  return getNotificationSettings(user);
}

/* -------------------- Core Notification Creation & Repo Participation -------------------- */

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
  if (!VALID_NOTIFICATION_CATEGORIES.has(category)) return 0;
  const actorId =
    typeof actor === 'number'
      ? actor
      : Number.isSafeInteger(actor?.id)
        ? actor.id
        : null;
  const actorName = actor ? getUserDisplayName(actor) : '系统';

  const uniqueTargets = [
    ...new Set(
      (Array.isArray(recipients) ? recipients : [recipients])
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ].filter((id) => !(excludeActor && actorId && id === actorId));

  if (!uniqueTargets.length) return 0;

  // 过滤已不存在的用户 ID，避免陈旧 ID 触发外键约束错误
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
    const r = insert.run(
      uid,
      category,
      safeEvent,
      safeTitle,
      safeBody,
      safeLink,
      actorId,
      actorName,
      metaJson,
      at,
    );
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
      () => Boolean(db.prepare('SELECT 1 FROM user_notifications WHERE id=?').get(firstId)),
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
  for (const m of source.matchAll(
    /(?:^|[\s([（【，。；：、])@([^\s@()\[\]（）【】，。；：、!！?？]{1,48})/g,
  )) {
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
    if (
      err?.errcode === 787 ||
      /FOREIGN KEY constraint failed/i.test(String(err?.message || ''))
    ) {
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
    [
      'issue_assignees',
      'SELECT DISTINCT a.user_id FROM issue_assignees a JOIN issues i ON i.id=a.issue_id WHERE i.repo_id=?',
    ],
    [
      'code_pulls',
      'SELECT DISTINCT author_id AS user_id FROM code_pulls WHERE repo_id=? OR source_id=?',
    ],
    ['collab_posts', 'SELECT DISTINCT user_id FROM collab_posts WHERE repo_id=?'],
    ['album_pulls', 'SELECT DISTINCT author_id AS user_id FROM album_pulls WHERE repo_id=?'],
    ['album_uploads', 'SELECT DISTINCT user_id FROM album_uploads WHERE repo_id=?'],
    ['album_reviewers', 'SELECT user_id FROM album_reviewers WHERE repo_id=?'],
    ['locks', 'SELECT DISTINCT owner_id AS user_id FROM locks WHERE repo_id=?'],
    ['repo_packages', 'SELECT DISTINCT publisher AS user_id FROM repo_packages WHERE repo_id=?'],
    ['repo_projects', 'SELECT DISTINCT owner_id AS user_id FROM repo_projects WHERE repo_id=?'],
  ];

  for (const [table, sql] of queries) {
    if (!hasTableOrView(table)) continue;
    const args = sql.split('?').length - 1 === 2 ? [repo.id, repo.id] : [repo.id];
    for (const row of db.prepare(sql).all(...args)) {
      if (row.user_id) ids.add(row.user_id);
    }
  }

  if (hasTableOrView('repo_forks')) {
    const parent = db
      .prepare(`
        SELECT p.creator_id AS user_id
        FROM repo_forks f JOIN repos p ON p.id=f.parent_id
        WHERE f.repo_id=?
      `)
      .get(repo.id);
    if (parent?.user_id) ids.add(parent.user_id);
  }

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

/* -------------------- Summary, Listing, Read Actions & Incremental Changes -------------------- */

export function getNotificationSummary(user) {
  const catRows = db
    .prepare(`
      SELECT category, COUNT(*) AS n
      FROM user_notifications
      WHERE user_id=? AND is_read=0
      GROUP BY category
    `)
    .all(user.id);

  const byCategory = Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.id, 0]));
  let systemUnread = 0;
  for (const row of catRows) {
    if (Object.hasOwn(byCategory, row.category)) {
      byCategory[row.category] = row.n;
      systemUnread += row.n;
    }
  }

  const chatRows = db
    .prepare(`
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
    `)
    .all(user.id, user.id);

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

export function listNotifications(user, params) {
  const category = (params.get('category') || 'all').trim();
  if (category !== 'all' && !VALID_NOTIFICATION_CATEGORIES.has(category)) {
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
    where.push(
      '(instr(lower(n.title), ?) > 0 OR instr(lower(n.body), ?) > 0 OR instr(lower(n.actor_name), ?) > 0)',
    );
    args.push(query, query, query);
  }
  const whereSql = where.join(' AND ');

  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM user_notifications n WHERE ${whereSql}`)
    .get(...args).n;
  const rows = db
    .prepare(`
      SELECT n.id, n.category, n.event_type AS eventType, n.title, n.body, n.link_url AS linkUrl,
             n.actor_id AS actorId, n.actor_name AS actorName, n.meta_json AS metaJson,
             n.is_read AS isRead, n.created_at AS createdAt, n.read_at AS readAt,
             u.username AS actorUsername
      FROM user_notifications n
      LEFT JOIN users u ON u.id = n.actor_id
      WHERE ${whereSql}
      ORDER BY n.id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...args, limit, offset);

  const avatars = hasTableOrView('profile_avatars')
    ? new Map(
        db
          .prepare('SELECT user_id, version FROM profile_avatars')
          .all()
          .map((r) => [r.user_id, r.version]),
      )
    : new Map();

  const items = rows.map((r) => {
    const parsedMeta = safeJsonParse(r.metaJson, {}, 'user_notifications.meta_json');
    const meta =
      parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
        ? parsedMeta
        : {};
    return {
      id: r.id,
      category: r.category,
      categoryLabel: NOTIFICATION_CATEGORY_LABELS[r.category] || r.category,
      eventType: r.eventType,
      title: r.title,
      body: r.body,
      linkUrl: r.linkUrl,
      actorId: r.actorId,
      actorName: r.actorName || '系统',
      actorUsername: r.actorUsername || '',
      actorAvatarVersion: r.actorId ? avatars.get(r.actorId) || '' : '',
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

export function markNotificationsRead(user, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || 'read').trim();
  const at = now();

  if (action === 'read-all') {
    const category =
      input.category && input.category !== 'all' ? String(input.category).trim() : '';
    if (category && !VALID_NOTIFICATION_CATEGORIES.has(category)) {
      fail(400, '无效的通知分类。');
    }
    if (category) {
      db.prepare(
        'UPDATE user_notifications SET is_read=1, read_at=? WHERE user_id=? AND category=? AND is_read=0',
      ).run(at, user.id, category);
    } else {
      db.prepare(
        'UPDATE user_notifications SET is_read=1, read_at=? WHERE user_id=? AND is_read=0',
      ).run(at, user.id);
    }
    emitToUsers([user.id], 'summary', { reason: 'read-all' });
    return { ok: true, summary: getNotificationSummary(user) };
  }

  if (action === 'read' || action === 'unread') {
    const id = Number(input.id);
    if (!Number.isSafeInteger(id) || id < 1) fail(400, '通知编号无效。');
    const isRead = action === 'read' ? 1 : 0;
    const res = db
      .prepare('UPDATE user_notifications SET is_read=?, read_at=? WHERE id=? AND user_id=?')
      .run(isRead, isRead ? at : null, id, user.id);
    if (!res.changes) fail(404, '找不到该通知。');
    emitToUsers([user.id], 'summary', { reason: action, id });
    return { ok: true, summary: getNotificationSummary(user) };
  }

  fail(400, '不支持的通知操作。');
}

export function getNotificationChanges(user, params) {
  const rawNotifId = Number.parseInt(params.get('sinceNotifId') || '0', 10);
  const rawChatId = Number.parseInt(params.get('sinceChatId') || '0', 10);
  const sinceNotifId = Number.isSafeInteger(rawNotifId) && rawNotifId > 0 ? rawNotifId : 0;
  const sinceChatId = Number.isSafeInteger(rawChatId) && rawChatId > 0 ? rawChatId : 0;
  const bootstrap = params.get('bootstrap') === '1';

  const summary = getNotificationSummary(user);
  const latestNotifRow = db
    .prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM user_notifications WHERE user_id=?')
    .get(user.id);
  const latestChatRow = db
    .prepare(`
      SELECT COALESCE(MAX(m.id), 0) AS maxId
      FROM chat_messages m
      JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
      JOIN chat_conversations c ON c.id = m.conversation_id AND c.dissolved_at IS NULL
    `)
    .get(user.id);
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

  const notifRows = db
    .prepare(`
      SELECT id, category, event_type AS eventType, title, body, link_url AS linkUrl,
             actor_name AS actorName, created_at AS createdAt
      FROM user_notifications
      WHERE user_id = ? AND is_read = 0 AND id > ?
      ORDER BY id ASC
      LIMIT 20
    `)
    .all(user.id, sinceNotifId);

  const chatRows = db
    .prepare(`
      SELECT m.id, m.conversation_id AS conversationId, m.sender_id AS senderId, m.kind, m.body,
             m.created_at AS createdAt, c.kind AS conversationKind, c.title AS conversationTitle
      FROM chat_messages m
      JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
      JOIN chat_conversations c ON c.id = m.conversation_id AND c.dissolved_at IS NULL
      WHERE m.id > ? AND m.id > cm.last_read_message_id AND COALESCE(m.sender_id, 0) <> ?
      ORDER BY m.id ASC
      LIMIT 20
    `)
    .all(user.id, sinceChatId, user.id);

  const messages = chatRows.map((row) => {
    const senderName = row.senderId ? getUserDisplayName(row.senderId) : '系统';
    let preview = cleanText(row.body, 160);
    if (!preview) {
      if (row.kind === 'image') preview = '[图片]';
      else if (row.kind === 'file') preview = '[文件]';
      else if (row.kind === 'solitaire') preview = '[接龙]';
      else preview = '发来一条新消息';
    }
    const title =
      row.conversationKind === 'group'
        ? cleanText(row.conversationTitle, 60) || '群聊消息'
        : senderName;
    const bodyText = row.conversationKind === 'group' ? `${senderName}：${preview}` : preview;
    return {
      id: row.id,
      conversationId: row.conversationId,
      conversationKind: row.conversationKind,
      senderName,
      title,
      body: bodyText,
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
