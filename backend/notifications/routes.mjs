/**
 * @file       routes.mjs
 * @brief      通知与消息中心声明式 HTTP 路由表（/api/notifications/*）（Layer 4）。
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
