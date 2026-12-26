/**
 * @file       routes.mjs
 * @brief      通知与消息中心声明式 HTTP 路由表（/api/notifications/*）与零流直调 notificationsService（Layer 4）。
 */

import { fail, json } from '../auth.mjs';
import { createRouter } from '../core/router.mjs';
import { ensureNotificationsSchema } from './schema.mjs';
import {
  isAndroidAppRequest,
  openNotificationSseStream,
  recordAndroidActivity,
  recordAndroidChangesPull,
} from './sse-hub.mjs';
import {
  getNotificationChanges,
  getNotificationSettings,
  getNotificationSummary,
  listNotifications,
  markNotificationsRead,
  readMutateBody,
  requireNotifyAuth,
  searchReachableUsers,
  serveUserAvatar,
  updateNotificationSettings,
} from './inbox.mjs';
import {
  addGroupMembers,
  addSolitaireEntry,
  createGroup,
  createGroupForUser,
  createSolitaire,
  deleteSolitaireEntry,
  dissolveGroup,
  getConversationDetail,
  kickGroupMember,
  leaveGroup,
  listConversations,
  markConversationRead,
  openOrCreateDm,
  sendTextMessage,
  serveChatAttachment,
  updateGroupInfo,
  updateSolitaireEntry,
  updateSolitaireStatus,
  uploadChatAttachment,
} from './chat.mjs';

ensureNotificationsSchema();

const router = createRouter({ prefix: '/api/notifications' });

function handleSummary(req, res, _rp, ctx) {
  if (isAndroidAppRequest(req)) recordAndroidActivity(ctx.user.id);
  return json(res, getNotificationSummary(ctx.user));
}

// 1. 通知概览、偏好设置、增量变更拉取与 SSE 实时流
router.get('/', handleSummary);
router.get('/summary', handleSummary);

router.get('/settings', (_req, res, _rp, ctx) => json(res, getNotificationSettings(ctx.user)));
router.put('/settings', async (req, res) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, updateNotificationSettings(freshUser, input));
});

router.get('/changes', (_req, res, _rp, ctx) => {
  const changes = getNotificationChanges(ctx.user, ctx.params);
  recordAndroidChangesPull(ctx.user.id, {
    latestNotifId: changes.latestNotifId,
    latestChatId: changes.latestChatId,
  });
  return json(res, changes);
});

router.get('/stream', (req, res, _rp, ctx) =>
  openNotificationSseStream(req, res, ctx.auth, ctx.params),
);

// 2. 站内通知收件箱、已读标记与可达成员/头像检索
router.get('/list', (_req, res, _rp, ctx) =>
  json(res, listNotifications(ctx.user, ctx.params)),
);
router.post('/read', async (req, res) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, markNotificationsRead(freshUser, input));
});

router.get('/users', (_req, res, _rp, ctx) =>
  json(res, searchReachableUsers(ctx.user, ctx.params)),
);
router.on(['GET', 'HEAD'], '/users/:userId([1-9]\\d*)/avatar', (req, res, rp, ctx) =>
  serveUserAvatar(req, res, ctx.user, Number(rp.userId)),
);

// 3. 私信（DM）、群聊、消息与附件流
router.get('/conversations', (_req, res, _rp, ctx) =>
  json(res, listConversations(ctx.user, ctx.params)),
);
router.post('/dm', async (req, res) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, openOrCreateDm(freshUser, input));
});
router.post('/groups', async (req, res) => {
  const { input } = await readMutateBody(req);
  return json(res, createGroup(req, input), 201);
});

router.on(['GET', 'HEAD'], '/attachments/:attachmentId([a-f0-9-]{36})', (req, res, rp, ctx) =>
  serveChatAttachment(req, res, ctx.user, rp.attachmentId, ctx.params),
);

router.get('/conversations/:convId([a-f0-9-]{36})', (_req, res, rp, ctx) =>
  json(res, getConversationDetail(ctx.user, rp.convId, ctx.params)),
);
router.patch('/conversations/:convId([a-f0-9-]{36})', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, updateGroupInfo(freshUser, rp.convId, input));
});
router.delete('/conversations/:convId([a-f0-9-]{36})', (_req, res, rp, ctx) =>
  json(res, dissolveGroup(ctx.user, rp.convId)),
);
router.on(
  ['POST', 'PUT', 'HEAD', 'OPTIONS'],
  '/conversations/:convId([a-f0-9-]{36})',
  () => fail(405, '不支持此请求方法。'),
);

router.post('/conversations/:convId([a-f0-9-]{36})/read', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, markConversationRead(freshUser, rp.convId, input));
});
router.post('/conversations/:convId([a-f0-9-]{36})/messages', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, sendTextMessage(freshUser, rp.convId, input), 201);
});
router.post('/conversations/:convId([a-f0-9-]{36})/upload', async (req, res, rp, ctx) =>
  json(res, await uploadChatAttachment(req, ctx.user, rp.convId), 201),
);
router.post('/conversations/:convId([a-f0-9-]{36})/members', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, addGroupMembers(freshUser, rp.convId, input), 201);
});
router.delete(
  '/conversations/:convId([a-f0-9-]{36})/members/:targetUserId([1-9]\\d*)',
  (_req, res, rp, ctx) => json(res, kickGroupMember(ctx.user, rp.convId, Number(rp.targetUserId))),
);
router.post('/conversations/:convId([a-f0-9-]{36})/leave', async (req, res, rp) => {
  const { user: freshUser } = await readMutateBody(req);
  return json(res, leaveGroup(freshUser, rp.convId));
});
router.post('/conversations/:convId([a-f0-9-]{36})/solitaires', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, createSolitaire(freshUser, rp.convId, input), 201);
});

// 4. 群接龙（Solitaire）状态与条目 CRUD
router.patch('/solitaires/:solId([a-f0-9-]{36})', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, updateSolitaireStatus(freshUser, rp.solId, input));
});
router.post('/solitaires/:solId([a-f0-9-]{36})/entries', async (req, res, rp) => {
  const { input, user: freshUser } = await readMutateBody(req);
  return json(res, addSolitaireEntry(freshUser, rp.solId, input), 201);
});
router.patch(
  '/solitaires/:solId([a-f0-9-]{36})/entries/:entryId([1-9]\\d*)',
  async (req, res, rp) => {
    const { input, user: freshUser } = await readMutateBody(req);
    return json(res, updateSolitaireEntry(freshUser, rp.solId, Number(rp.entryId), input));
  },
);
router.delete(
  '/solitaires/:solId([a-f0-9-]{36})/entries/:entryId([1-9]\\d*)',
  (_req, res, rp, ctx) =>
    json(res, deleteSolitaireEntry(ctx.user, rp.solId, Number(rp.entryId))),
);

export async function notificationsApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const auth = requireNotifyAuth(req, mutate);
  const user = auth.user;
  const matched = await router.dispatch(req, res, pathname, { auth, user, params });
  if (!matched) {
    const sub = pathname.startsWith('/api/notifications')
      ? pathname.slice('/api/notifications'.length)
      : '';
    if (/^\/conversations\/[a-f0-9-]{36}\//.test(sub)) fail(404, '找不到该会话操作接口。');
    if (/^\/solitaires\/[a-f0-9-]{36}(?:\/|$)/.test(sub)) fail(404, '找不到该接龙操作接口。');
    fail(404, '找不到该通知接口。');
  }
}

/**
 * @brief      通知与消息中心直调入口鉴权（未登录 401，公司代理账号 403，保留 personalOnly 与 bitLearner）。
 */
export function assertNotifyActor(user) {
  if (!user?.id) fail(401, '请先登录后再访问通知与消息中心。');
  if (user.agency) fail(403, '公司代理账号仅可访问采购工作区。');
  return user;
}

function toNotifySearchParams(query) {
  if (query instanceof URLSearchParams) return query;
  const params = new URLSearchParams();
  if (!query || typeof query !== 'object') return params;
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (key === 'unread' && typeof value === 'boolean') {
      if (value) params.set('unread', '1');
      continue;
    }
    params.set(key, String(value));
  }
  if (params.has('before') && !params.has('beforeId')) {
    params.set('beforeId', params.get('before'));
  }
  return params;
}

function normalizeEntityId(id) {
  return typeof id === 'string' ? id.trim() : '';
}

/**
 * @brief      通知与消息中心零流直调服务接口（供个人工作区 MCP 等进程内调用方直接调用）。
 */
export const notificationsService = Object.freeze({
  summary(user) {
    return getNotificationSummary(assertNotifyActor(user));
  },
  list(user, query = {}) {
    return listNotifications(assertNotifyActor(user), toNotifySearchParams(query));
  },
  getSettings(user) {
    return getNotificationSettings(assertNotifyActor(user));
  },
  updateSettings(user, input) {
    return updateNotificationSettings(assertNotifyActor(user), input);
  },
  markRead(user, input) {
    return markNotificationsRead(assertNotifyActor(user), input);
  },
  searchUsers(user, query = {}) {
    return searchReachableUsers(assertNotifyActor(user), toNotifySearchParams(query));
  },
  listConversations(user, query = {}) {
    return listConversations(assertNotifyActor(user), toNotifySearchParams(query));
  },
  getConversation(user, convId, query = {}) {
    return getConversationDetail(
      assertNotifyActor(user),
      normalizeEntityId(convId),
      toNotifySearchParams(query),
    );
  },
  openOrCreateDm(user, input) {
    return openOrCreateDm(assertNotifyActor(user), input);
  },
  sendTextMessage(user, convId, input) {
    return sendTextMessage(assertNotifyActor(user), normalizeEntityId(convId), input);
  },
  markConversationRead(user, convId, input = {}) {
    return markConversationRead(assertNotifyActor(user), normalizeEntityId(convId), input);
  },
  createGroup(user, input) {
    return createGroupForUser(assertNotifyActor(user), input);
  },
  updateGroupInfo(user, convId, input) {
    return updateGroupInfo(assertNotifyActor(user), normalizeEntityId(convId), input);
  },
  addGroupMembers(user, convId, input) {
    return addGroupMembers(assertNotifyActor(user), normalizeEntityId(convId), input);
  },
  kickGroupMember(user, convId, targetUserId) {
    return kickGroupMember(assertNotifyActor(user), normalizeEntityId(convId), targetUserId);
  },
  leaveGroup(user, convId) {
    return leaveGroup(assertNotifyActor(user), normalizeEntityId(convId));
  },
  dissolveGroup(user, convId) {
    return dissolveGroup(assertNotifyActor(user), normalizeEntityId(convId));
  },
  createSolitaire(user, convId, input) {
    return createSolitaire(assertNotifyActor(user), normalizeEntityId(convId), input);
  },
  updateSolitaireStatus(user, solId, input) {
    return updateSolitaireStatus(assertNotifyActor(user), normalizeEntityId(solId), input);
  },
  addSolitaireEntry(user, solId, input) {
    return addSolitaireEntry(assertNotifyActor(user), normalizeEntityId(solId), input);
  },
  updateSolitaireEntry(user, solId, entryId, input) {
    return updateSolitaireEntry(assertNotifyActor(user), normalizeEntityId(solId), entryId, input);
  },
  deleteSolitaireEntry(user, solId, entryId) {
    return deleteSolitaireEntry(assertNotifyActor(user), normalizeEntityId(solId), entryId);
  },
});
