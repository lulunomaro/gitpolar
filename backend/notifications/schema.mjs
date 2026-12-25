/**
 * @file       schema.mjs
 * @brief      通知与消息中心常量预设、表结构单一事实源与基础文本/元数据工具（Layer 0）。
 */

import { db } from '../store.mjs';

export const NOTIFICATION_CATEGORIES = [
  { id: 'task', label: '任务通知' },
  { id: 'repo', label: '仓库变动' },
  { id: 'issue', label: 'Issue 通知' },
  { id: 'procurement_approval', label: '采购审批' },
  { id: 'procurement_progress', label: '采购进度' },
  { id: 'duty', label: '职务指派' },
  { id: 'mention', label: '@与群聊' },
];

export const VALID_NOTIFICATION_CATEGORIES = new Set(NOTIFICATION_CATEGORIES.map((c) => c.id));
export const NOTIFICATION_CATEGORY_LABELS = Object.fromEntries(
  NOTIFICATION_CATEGORIES.map((c) => [c.id, c.label]),
);

export const MEMBER_GROUP_LIMIT = 3;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export const FEISHU_FALLBACK_CATEGORY_META = {
  task: { label: '任务与考评通知', template: 'blue' },
  repo: { label: '代码仓库动态', template: 'indigo' },
  issue: { label: 'Issue 与开发问题', template: 'orange' },
  procurement_approval: { label: '采购与加工审批', template: 'purple' },
  procurement_progress: { label: '采购与入库进度', template: 'turquoise' },
  duty: { label: '组织与职务指派', template: 'wathet' },
  mention: { label: '@提及提醒', template: 'carmine' },
  dm: { label: '站内私信提醒', template: 'blue' },
};

/**
 * @brief      检查指定表或视图是否已在当前 SQLite 数据库中注册。
 */
export function hasTableOrView(name) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=?")
      .get(name),
  );
}

/**
 * @brief      去除空字节与首尾空白并按最大字符数安全截断文本。
 */
export function cleanText(val, max = 500) {
  const s = String(val ?? '').replace(/\0/g, '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

let schemaInitialized = false;

/**
 * @brief      幂等初始化站内通知、仓库参与者、私信/群聊、消息附件与群接龙数据表。
 */
export function ensureNotificationsSchema() {
  if (schemaInitialized && hasTableOrView('user_notifications')) return;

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

  schemaInitialized = true;
}
