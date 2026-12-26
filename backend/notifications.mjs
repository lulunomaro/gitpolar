/**
 * @file       notifications.mjs
 * @brief      通知与消息中心模块门面：初始化表结构并原样转发全部公开导出与零流直调 notificationsService。
 */

import {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MEMBER_GROUP_LIMIT,
  NOTIFICATION_CATEGORIES,
  ensureNotificationsSchema,
} from './notifications/schema.mjs';

ensureNotificationsSchema();

export {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MEMBER_GROUP_LIMIT,
  NOTIFICATION_CATEGORIES,
};
export {
  closeNotificationStreams,
  disconnectUserNotificationStreams,
  isUserAndroidAppOnline,
  registerAuxSseStream,
} from './notifications/sse-hub.mjs';
export {
  createNotification,
  getGroupCreationQuota,
  getNotificationSummary,
  getRepoParticipantIds,
  getSiteAdminIds,
  getUserDisplayName,
  isAnyGroupLeader,
  notifyRepoChange,
  notifySiteAdmins,
  parseTextMentions,
  recordRepoParticipant,
} from './notifications/inbox.mjs';
export { transferNotificationsOnClaim } from './notifications/chat.mjs';
export {
  assertNotifyActor,
  notificationsApi,
  notificationsService,
} from './notifications/routes.mjs';
