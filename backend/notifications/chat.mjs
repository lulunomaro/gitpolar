/**
 * @file       chat.mjs
 * @brief      私信（DM）、群聊生命周期、聊天消息/@提及、图片文件上传下载、群接龙（Solitaire）与账号认领迁移（Layer 3）。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, now } from '../store.mjs';
import { contentDisposition, fail } from '../auth.mjs';
import { messageFilesRoot } from '../config.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { runTx } from '../core/tx.mjs';
import {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MEMBER_GROUP_LIMIT,
  cleanText,
  hasTableOrView,
} from './schema.mjs';
import { emitToUsers, scheduleFeishuOfflineFallback } from './sse-hub.mjs';
import {
  createNotification,
  getGroupCreationQuota,
  getNotificationSummary,
  getUserDisplayName,
  listReachableUsersMap,
  parseTextMentions,
  requireNotifyUser,
  requireReachableUserId,
} from './inbox.mjs';

/* -------------------- Attachment Magic-Byte & Multipart Streaming -------------------- */

const MAX_UPLOAD_REQUEST_BYTES = MAX_FILE_BYTES + 256 * 1024;
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;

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
  if (bytes.subarray(0, 6).equals(GIF87_MAGIC) || bytes.subarray(0, 6).equals(GIF89_MAGIC)) {
    return 'image/gif';
  }
  if (bytes.subarray(0, 4).equals(RIFF_MAGIC) && bytes.subarray(8, 12).equals(WEBP_MAGIC)) {
    return 'image/webp';
  }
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
      // RFC 5987 百分号编码损坏时降级保留原始文件名片段
      filename = starMatch[1].trim();
    }
  } else {
    const fileMatch =
      /;\s*filename="((?:\\.|[^"\\])*)"/i.exec(cdLine) || /;\s*filename=([^;\s]+)/i.exec(cdLine);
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

  let state = 'preamble';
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

  const iterable =
    typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req;

  try {
    for await (const rawChunk of iterable) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalRead += chunk.length;
      if (totalRead > MAX_UPLOAD_REQUEST_BYTES) {
        req.resume?.();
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

/* -------------------- Conversation & Message Formatting Helpers -------------------- */

function requireConversationMember(conversationId, userId, { allowDissolved = false } = {}) {
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id=?').get(conversationId);
  if (!conv) fail(404, '找不到该会话。');
  if (!allowDissolved && conv.dissolved_at) fail(404, '该群聊已解散。');
  const member = db
    .prepare('SELECT * FROM chat_members WHERE conversation_id=? AND user_id=?')
    .get(conversationId, userId);
  if (!member) fail(403, '你不是该会话的成员。');
  return { conv, member };
}

function getConversationMemberIds(conversationId) {
  return db
    .prepare('SELECT user_id FROM chat_members WHERE conversation_id=?')
    .all(conversationId)
    .map((r) => r.user_id);
}

function formatConversationSummary(conv, myMember, userId, usersMap) {
  const memberRows = db
    .prepare(`
      SELECT cm.user_id AS userId, cm.role, cm.joined_at AS joinedAt, cm.last_read_message_id AS lastReadMessageId
      FROM chat_members cm
      WHERE cm.conversation_id = ?
      ORDER BY (cm.role='owner') DESC, cm.joined_at ASC, cm.user_id ASC
    `)
    .all(conv.id);

  const unreadCount = db
    .prepare(`
      SELECT COUNT(*) AS n
      FROM chat_messages
      WHERE conversation_id = ? AND id > ? AND COALESCE(sender_id, 0) <> ?
    `)
    .get(conv.id, myMember.last_read_message_id || 0, userId).n;

  let hasUnreadMention = false;
  if (unreadCount > 0) {
    const unreadMsgs = db
      .prepare(`
        SELECT mentions_json
        FROM chat_messages
        WHERE conversation_id = ? AND id > ? AND COALESCE(sender_id, 0) <> ? AND mentions_json <> '{}' AND mentions_json <> ''
        ORDER BY id DESC
        LIMIT 50
      `)
      .all(conv.id, myMember.last_read_message_id || 0, userId);
    for (const m of unreadMsgs) {
      const parsed = safeJsonParse(m.mentions_json, null, 'chat_messages.mentions_json');
      if (parsed && typeof parsed === 'object') {
        if (
          parsed.all ||
          (Array.isArray(parsed.users) && parsed.users.some((u) => Number(u?.id) === userId))
        ) {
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
      const lastMsg = db
        .prepare('SELECT sender_id FROM chat_messages WHERE id=?')
        .get(conv.last_message_id);
      lastMessageBySelf = Boolean(lastMsg && lastMsg.sender_id === userId);
      lastMessageReadByPeer = Boolean(
        lastMessageBySelf &&
          peerLastReadMessageId !== null &&
          peerLastReadMessageId >= conv.last_message_id,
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

function hydrateSolitaire(solitaireId, usersMap) {
  const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
  if (!sol) return null;
  const entries = db
    .prepare(`
      SELECT id, user_id AS userId, content, created_at AS createdAt, updated_at AS updatedAt
      FROM chat_solitaire_entries
      WHERE solitaire_id = ?
      ORDER BY id ASC
    `)
    .all(solitaireId)
    .map((e, idx) => {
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
    for (const a of db
      .prepare(`SELECT * FROM chat_attachments WHERE id IN (${placeholders})`)
      .all(...attachIds)) {
      attachMap.set(a.id, {
        id: a.id,
        kind: a.kind,
        originalName: a.original_name,
        mimeType: a.mime_type,
        sizeBytes: a.size_bytes,
        url: `/api/notifications/attachments/${encodeURIComponent(a.id)}`,
        inlineUrl:
          a.kind === 'image'
            ? `/api/notifications/attachments/${encodeURIComponent(a.id)}?inline=1`
            : '',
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
    const mentions =
      parsedMentions && typeof parsedMentions === 'object'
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
      attachment: r.attachment_id ? attachMap.get(r.attachment_id) || null : null,
      solitaire: r.solitaire_id ? solMap.get(r.solitaire_id) || null : null,
      createdAt: r.created_at,
    };
  });
}

function resolveMessageMentions(
  conv,
  memberIds,
  text,
  explicitMentionIds,
  mentionAllFlag,
  usersMap,
) {
  const memberSet = new Set(memberIds);
  const mentionedMap = new Map();
  let mentionAll = false;

  if (conv.kind === 'group') {
    if (
      mentionAllFlag === true ||
      /(?:^|[\s([（【，。；：、])@(?:所有人|全体成员|all)(?=$|[\s)\]）】，。；：、!！?？])/i.test(
        text || '',
      )
    ) {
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
  const memberUsersMap = new Map(
    [...memberSet].filter((id) => usersMap.has(id)).map((id) => [id, usersMap.get(id)]),
  );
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
  const res = db
    .prepare(`
      INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, attachment_id, solitaire_id, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      conv.id,
      sender.id,
      kind,
      textBody,
      JSON.stringify(mentions),
      attachmentId,
      solitaireId,
      at,
    );
  const messageId = Number(res.lastInsertRowid);

  const senderName = getUserDisplayName(sender);
  const preview = cleanText(
    previewText || (conv.kind === 'group' ? `${senderName}: ${textBody}` : textBody),
    120,
  );
  db.prepare(`
    UPDATE chat_conversations
    SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=?
    WHERE id=?
  `).run(messageId, at, preview, at, conv.id);
  db.prepare(
    'UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?',
  ).run(messageId, conv.id, sender.id);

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
    const dmBody =
      preview ||
      (kind === 'image'
        ? '[图片]'
        : kind === 'file'
          ? '[文件]'
          : kind === 'solitaire'
            ? '[接龙]'
            : '发来一条新私信');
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

/* -------------------- Conversations, DM & Messages -------------------- */

export function listConversations(user, params) {
  const kind = (params.get('kind') || 'all').trim();
  if (!['all', 'dm', 'group'].includes(kind)) fail(400, '无效的会话筛选类型。');
  const usersMap = listReachableUsersMap();
  const rows = db
    .prepare(`
      SELECT c.*, cm.role AS myRole, cm.last_read_message_id AS myLastReadId, cm.joined_at AS myJoinedAt
      FROM chat_members cm
      JOIN chat_conversations c ON c.id = cm.conversation_id
      WHERE cm.user_id = ? AND c.dissolved_at IS NULL ${kind === 'all' ? '' : 'AND c.kind = ?'}
      ORDER BY c.last_message_at DESC, c.created_at DESC
    `)
    .all(...(kind === 'all' ? [user.id] : [user.id, kind]));

  return {
    conversations: rows.map((row) =>
      formatConversationSummary(
        row,
        {
          role: row.myRole,
          last_read_message_id: row.myLastReadId,
          joined_at: row.myJoinedAt,
        },
        user.id,
        usersMap,
      ),
    ),
    quota: getGroupCreationQuota(user),
  };
}

export function openOrCreateDm(user, input) {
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
    const ins = db.prepare(
      'INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)',
    );
    ins.run(id, user.id, 'member', at);
    ins.run(id, target.id, 'member', at);
    return id;
  });

  const { conv, member } = requireConversationMember(convId, user.id);
  return {
    conversation: formatConversationSummary(conv, member, user.id, usersMap),
  };
}

export function getConversationDetail(user, conversationId, params) {
  const { conv, member } = requireConversationMember(conversationId, user.id);
  const usersMap = listReachableUsersMap();
  const limit = Math.min(200, Math.max(1, Number.parseInt(params.get('limit') || '80', 10) || 80));
  const beforeId = Number.parseInt(params.get('beforeId') || '0', 10) || 0;
  const afterId = Number.parseInt(params.get('afterId') || '0', 10) || 0;

  let rawMessages;
  if (afterId > 0) {
    rawMessages = db
      .prepare(`
        SELECT * FROM chat_messages
        WHERE conversation_id = ? AND id > ?
        ORDER BY id ASC
        LIMIT ?
      `)
      .all(conv.id, afterId, limit);
  } else if (beforeId > 0) {
    rawMessages = db
      .prepare(`
        SELECT * FROM chat_messages
        WHERE conversation_id = ? AND id < ?
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(conv.id, beforeId, limit)
      .reverse();
  } else {
    rawMessages = db
      .prepare(`
        SELECT * FROM chat_messages
        WHERE conversation_id = ?
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(conv.id, limit)
      .reverse();
  }

  const members = db
    .prepare(`
      SELECT user_id AS userId, role, joined_at AS joinedAt
      FROM chat_members
      WHERE conversation_id = ?
      ORDER BY (role='owner') DESC, joined_at ASC, user_id ASC
    `)
    .all(conv.id)
    .map((m) => {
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
  const hasMoreBefore =
    oldestId > 0 &&
    Boolean(
      db
        .prepare('SELECT 1 FROM chat_messages WHERE conversation_id=? AND id < ? LIMIT 1')
        .get(conv.id, oldestId),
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

export function markConversationRead(user, conversationId, input = {}) {
  const { conv, member } = requireConversationMember(conversationId, user.id);
  const prevRead = Number(member.last_read_message_id || 0);
  const targetId = Number(input?.lastMessageId) || conv.last_message_id || 0;
  const nextRead = Math.max(prevRead, Math.min(targetId, conv.last_message_id || targetId));
  db.prepare('UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?').run(
    nextRead,
    conv.id,
    user.id,
  );
  // 仅清理 messageId <= nextRead 的未读 @提及通知，保留更新的未看 @提及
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
        {
          action: 'read_receipt',
          conversationId: conv.id,
          readerId: user.id,
          lastReadMessageId: nextRead,
        },
        () => {
          const row = db
            .prepare(
              'SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?',
            )
            .get(conv.id, user.id);
          return Boolean(row && Number(row.last_read_message_id) >= nextRead);
        },
      );
    }
  }
  return { ok: true, lastReadMessageId: nextRead, summary: getNotificationSummary(user) };
}

export function sendTextMessage(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const textBody = cleanText(input.body, 4000);
  if (!textBody) fail(400, '消息内容不能为空。');

  const usersMap = listReachableUsersMap();
  const { messageId, memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    const ids = getConversationMemberIds(conv.id);
    const mentions = resolveMessageMentions(
      conv,
      ids,
      textBody,
      input.mentions,
      input.mentionAll,
      usersMap,
    );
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
    () => Boolean(db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(messageId)),
  );
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(messageId);
  return { message: hydrateMessages([row], usersMap)[0] };
}

export async function uploadChatAttachment(req, user, conversationId) {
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

    const mode = String(parsed.fields.kind || '').trim();
    caption = cleanText(parsed.fields.body ?? '', 1000);
    mentionAll = parsed.fields.mentionAll === 'true' || parsed.fields.mentionAll === '1';
    const rawMentions = parsed.fields.mentions;
    if (typeof rawMentions === 'string' && rawMentions.trim()) {
      const list = safeJsonParse(rawMentions, null, 'chat_upload.mentions');
      if (Array.isArray(list)) explicitMentions = list;
    }

    const detectedImageMime = detectRasterImageMime(parsed.headBytes);
    kind =
      mode === 'image'
        ? 'image'
        : mode === 'file'
          ? 'file'
          : detectedImageMime
            ? 'image'
            : 'file';

    if (kind === 'image') {
      if (!detectedImageMime) {
        fail(
          422,
          '仅支持 PNG、JPEG、GIF 或 WebP 格式的图片（如需发送其他格式请使用「发文件」）。',
        );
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
      `).run(
        attachId,
        conv.id,
        freshUser.id,
        kind,
        originalName,
        mimeType,
        parsed.fileSize,
        storageName,
        at,
      );

      const ids = getConversationMemberIds(conv.id);
      const mentions = resolveMessageMentions(
        conv,
        ids,
        caption,
        explicitMentions,
        mentionAll,
        usersMap,
      );
      const senderName = getUserDisplayName(freshUser);
      const label = kind === 'image' ? '[图片]' : `[文件] ${originalName}`;
      const preview =
        conv.kind === 'group'
          ? `${senderName}: ${caption ? `${label} ${caption}` : label}`
          : caption
            ? `${label} ${caption}`
            : label;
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
    () => Boolean(db.prepare('SELECT 1 FROM chat_messages WHERE id=?').get(result.messageId)),
  );
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(result.messageId);
  return { message: hydrateMessages([row], usersMap)[0] };
}

export async function serveChatAttachment(req, res, user, attachmentId, params) {
  const row = db.prepare('SELECT * FROM chat_attachments WHERE id=?').get(attachmentId);
  if (!row) fail(404, '找不到该附件。');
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
    const inline =
      row.kind === 'image' &&
      params.get('inline') === '1' &&
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(row.mime_type);
    res.writeHead(200, {
      'Content-Type': inline ? row.mime_type : 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(
        inline ? 'inline' : 'attachment',
        row.original_name,
        'attachment',
      ),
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

/* -------------------- Group Management -------------------- */

export function createGroup(req, input) {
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
      fail(
        403,
        `普通组员最多只能创建 ${MEMBER_GROUP_LIMIT} 个群聊（当前已建 ${quota.ownedCount}/${MEMBER_GROUP_LIMIT} 个）。组长和管理员可无限制建群。`,
      );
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

    const insMember = db.prepare(
      'INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)',
    );
    insMember.run(id, freshUser.id, 'owner', at);
    for (const uid of invited) {
      insMember.run(id, uid, 'member', at);
    }

    const msgRes = db
      .prepare(`
        INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
        VALUES(?, ?, 'system', ?, '{}', ?)
      `)
      .run(id, freshUser.id, intro, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare(
      'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
    ).run(msgId, at, intro, at, id);
    db.prepare(
      'UPDATE chat_members SET last_read_message_id=? WHERE conversation_id=? AND user_id=?',
    ).run(msgId, id, freshUser.id);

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

  emitToUsers([creator.id, ...invitedIds], 'chat', {
    action: 'group_created',
    conversationId: convId,
  });
  const { conv, member } = requireConversationMember(convId, creator.id);
  return {
    conversation: formatConversationSummary(conv, member, creator.id, usersMap),
    quota: getGroupCreationQuota(creator),
  };
}

export function addGroupMembers(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const rawIds = Array.isArray(input.userIds)
    ? input.userIds
    : input.userId != null
      ? [input.userId]
      : [];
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
    const ins = db.prepare(
      'INSERT INTO chat_members(conversation_id, user_id, role, joined_at, last_read_message_id) VALUES(?, ?, ?, ?, 0)',
    );
    for (const person of toAdd) {
      ins.run(conv.id, person.id, 'member', at);
    }

    const ownerName = getUserDisplayName(user);
    const names = toAdd.map((p) => p.name);
    const sysText = `${ownerName} 邀请 ${names.join('、')} 加入了群聊`;
    const msgRes = db
      .prepare(`
        INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
        VALUES(?, ?, 'system', ?, '{}', ?)
      `)
      .run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare(
      'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
    ).run(msgId, at, sysText, at, conv.id);
    db.prepare(
      'UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?',
    ).run(msgId, conv.id, user.id);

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

    return {
      addedIds: added,
      allMemberIds: [...existing],
      addedNames: names,
      groupTitle: conv.title,
    };
  });

  emitToUsers(allMemberIds, 'chat', { action: 'members_added', conversationId, addedIds });
  return { ok: true, addedIds, addedNames, groupTitle };
}

export function kickGroupMember(user, conversationId, targetUserId) {
  const targetId = Number(targetUserId);
  if (!Number.isSafeInteger(targetId) || targetId < 1) fail(400, '成员编号无效。');

  const { remainingIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '私信不支持踢人操作。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以踢出群成员，群成员无权踢人。');
    if (targetId === user.id) fail(400, '群主不能踢出自己，如需关闭群聊请解散群聊。');

    const exists = db
      .prepare('SELECT 1 FROM chat_members WHERE conversation_id=? AND user_id=?')
      .get(conv.id, targetId);
    if (!exists) fail(404, '该用户不在群聊中。');

    db.prepare('DELETE FROM chat_members WHERE conversation_id=? AND user_id=?').run(
      conv.id,
      targetId,
    );

    const at = now();
    const ownerName = getUserDisplayName(user);
    const targetName = getUserDisplayName(targetId);
    const sysText = `${ownerName} 将 ${targetName} 移出了群聊`;
    const msgRes = db
      .prepare(`
        INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
        VALUES(?, ?, 'system', ?, '{}', ?)
      `)
      .run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare(
      'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
    ).run(msgId, at, sysText, at, conv.id);
    db.prepare(
      'UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?',
    ).run(msgId, conv.id, user.id);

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

  emitToUsers([...remainingIds, targetId], 'chat', {
    action: 'member_kicked',
    conversationId,
    targetUserId: targetId,
  });
  return { ok: true };
}

export function leaveGroup(user, conversationId) {
  const { remainingIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '私信会话无法退出。');
    if (conv.owner_id === user.id) {
      fail(409, '群主无法直接退群，如需关闭群聊请点击「解散群聊」。');
    }

    db.prepare('DELETE FROM chat_members WHERE conversation_id=? AND user_id=?').run(
      conv.id,
      user.id,
    );
    const at = now();
    const sysText = `${getUserDisplayName(user)} 退出了群聊`;
    const msgRes = db
      .prepare(`
        INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
        VALUES(?, ?, 'system', ?, '{}', ?)
      `)
      .run(conv.id, user.id, sysText, at);
    const msgId = Number(msgRes.lastInsertRowid);
    db.prepare(
      'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
    ).run(msgId, at, sysText, at, conv.id);

    return { remainingIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers([...remainingIds, user.id], 'chat', {
    action: 'member_left',
    conversationId,
    userId: user.id,
  });
  return { ok: true };
}

export function updateGroupInfo(user, conversationId, input) {
  if (!input || typeof input !== 'object') fail(400, '请求格式无效。');
  const { memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '只能修改群聊信息。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以修改群名称或群公告。');

    const nextTitle = input.title !== undefined ? cleanText(input.title, 80) : conv.title;
    if (!nextTitle) fail(400, '群聊名称不能为空。');
    const nextAnnouncement =
      input.announcement !== undefined
        ? cleanText(input.announcement, 500)
        : conv.announcement;
    const at = now();

    db.prepare('UPDATE chat_conversations SET title=?, announcement=?, updated_at=? WHERE id=?').run(
      nextTitle,
      nextAnnouncement,
      at,
      conv.id,
    );

    if (nextTitle !== conv.title) {
      const sysText = `${getUserDisplayName(user)} 将群名称修改为「${nextTitle}」`;
      const msgRes = db
        .prepare(`
          INSERT INTO chat_messages(conversation_id, sender_id, kind, body, mentions_json, created_at)
          VALUES(?, ?, 'system', ?, '{}', ?)
        `)
        .run(conv.id, user.id, sysText, at);
      const msgId = Number(msgRes.lastInsertRowid);
      db.prepare(
        'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=? WHERE id=?',
      ).run(msgId, at, sysText, conv.id);
    }

    return { memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'group_updated', conversationId });
  const usersMap = listReachableUsersMap();
  const { conv, member } = requireConversationMember(conversationId, user.id);
  return { conversation: formatConversationSummary(conv, member, user.id, usersMap) };
}

export function dissolveGroup(user, conversationId) {
  const { memberIds } = runTx(() => {
    const { conv } = requireConversationMember(conversationId, user.id);
    if (conv.kind !== 'group') fail(400, '只能解散群聊。');
    if (conv.owner_id !== user.id) fail(403, '只有群主可以解散群聊。');

    const ids = getConversationMemberIds(conv.id);
    const at = now();
    db.prepare('UPDATE chat_conversations SET dissolved_at=?, updated_at=? WHERE id=?').run(
      at,
      at,
      conv.id,
    );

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

/* -------------------- Group Solitaire (群接龙) -------------------- */

export function createSolitaire(user, conversationId, input) {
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

  emitToUsers(memberIds, 'chat', {
    action: 'solitaire_created',
    conversationId,
    messageId,
    solitaireId,
  });
  const row = db.prepare('SELECT * FROM chat_messages WHERE id=?').get(messageId);
  return {
    message: hydrateMessages([row], usersMap)[0],
    solitaire: hydrateSolitaire(solitaireId, usersMap),
  };
}

export function addSolitaireEntry(user, solitaireId, input) {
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
      const existing = db
        .prepare('SELECT id FROM chat_solitaire_entries WHERE solitaire_id=? AND user_id=?')
        .get(sol.id, user.id);
      if (existing) {
        db.prepare('UPDATE chat_solitaire_entries SET content=?, updated_at=? WHERE id=?').run(
          content,
          at,
          existing.id,
        );
      } else {
        db.prepare(
          'INSERT INTO chat_solitaire_entries(solitaire_id, user_id, content, created_at, updated_at) VALUES(?, ?, ?, ?, ?)',
        ).run(sol.id, user.id, content, at, at);
      }
    } else {
      db.prepare(
        'INSERT INTO chat_solitaire_entries(solitaire_id, user_id, content, created_at, updated_at) VALUES(?, ?, ?, ?, ?)',
      ).run(sol.id, user.id, content, at, at);
    }

    db.prepare('UPDATE chat_solitaires SET updated_at=? WHERE id=?').run(at, sol.id);
    const preview = `${getUserDisplayName(user)} 参与了接龙「${sol.title}」`;
    db.prepare(
      'UPDATE chat_conversations SET last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
    ).run(at, cleanText(preview, 120), at, conv.id);

    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

export function updateSolitaireEntry(user, solitaireId, entryId, input) {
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

    const entry = db
      .prepare('SELECT * FROM chat_solitaire_entries WHERE id=? AND solitaire_id=?')
      .get(eid, sol.id);
    if (!entry) fail(404, '找不到该接龙条目。');
    if (entry.user_id !== user.id && conv.owner_id !== user.id) {
      fail(403, '只能修改自己填写的接龙条目。');
    }
    const at = now();
    db.prepare('UPDATE chat_solitaire_entries SET content=?, updated_at=? WHERE id=?').run(
      content,
      at,
      entry.id,
    );
    db.prepare('UPDATE chat_solitaires SET updated_at=? WHERE id=?').run(at, sol.id);
    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

export function deleteSolitaireEntry(user, solitaireId, entryId) {
  const eid = Number(entryId);
  if (!Number.isSafeInteger(eid) || eid < 1) fail(400, '接龙条目编号无效。');

  const usersMap = listReachableUsersMap();
  const { conversationId, memberIds } = runTx(() => {
    const sol = db.prepare('SELECT * FROM chat_solitaires WHERE id=?').get(solitaireId);
    if (!sol) fail(404, '找不到该接龙。');
    const { conv } = requireConversationMember(sol.conversation_id, user.id);
    const entry = db
      .prepare('SELECT * FROM chat_solitaire_entries WHERE id=? AND solitaire_id=?')
      .get(eid, sol.id);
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

export function updateSolitaireStatus(user, solitaireId, input) {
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
    db.prepare('UPDATE chat_solitaires SET status=?, closed_at=?, updated_at=? WHERE id=?').run(
      nextStatus,
      nextStatus === 'closed' ? at : null,
      at,
      sol.id,
    );
    return { conversationId: conv.id, memberIds: getConversationMemberIds(conv.id) };
  });

  emitToUsers(memberIds, 'chat', { action: 'solitaire_updated', conversationId, solitaireId });
  return { solitaire: hydrateSolitaire(solitaireId, usersMap) };
}

/* -------------------- Account Claim Migration (Feishu Reserved -> Target) -------------------- */

function buildMergedMessagePreview(convKind, msgRow) {
  if (!msgRow) return '';
  let core = '';
  if (msgRow.kind === 'image') {
    core = msgRow.body ? `[图片] ${msgRow.body}` : '[图片]';
  } else if (msgRow.kind === 'file') {
    const att = msgRow.attachment_id
      ? db
          .prepare('SELECT original_name FROM chat_attachments WHERE id=?')
          .get(msgRow.attachment_id)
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

  runTx(() => {
    if (hasTableOrView('user_notifications')) {
      db.prepare('UPDATE user_notifications SET user_id=? WHERE user_id=?').run(target, reserved);
      db.prepare('UPDATE user_notifications SET actor_id=? WHERE actor_id=?').run(target, reserved);
    }

    if (hasTableOrView('repo_participants')) {
      db.prepare(`
        INSERT OR IGNORE INTO repo_participants(repo_id, user_id, source, updated_at)
        SELECT repo_id, ?, source, updated_at FROM repo_participants WHERE user_id=?
      `).run(target, reserved);
      db.prepare('DELETE FROM repo_participants WHERE user_id=?').run(reserved);
    }

    if (hasTableOrView('chat_conversations')) {
      const dmConvs = db
        .prepare(`
          SELECT c.id, c.dm_key
          FROM chat_conversations c
          JOIN chat_members cm ON cm.conversation_id = c.id
          WHERE c.kind='dm' AND cm.user_id=?
        `)
        .all(reserved);

      for (const dm of dmConvs) {
        const other = db
          .prepare('SELECT user_id FROM chat_members WHERE conversation_id=? AND user_id<>?')
          .get(dm.id, reserved);
        const isSelfDm = !other || other.user_id === target;
        if (isSelfDm) {
          const hasHistory = Boolean(
            db.prepare('SELECT 1 FROM chat_messages WHERE conversation_id=? LIMIT 1').get(dm.id) ||
              db
                .prepare('SELECT 1 FROM chat_attachments WHERE conversation_id=? LIMIT 1')
                .get(dm.id),
          );
          if (!hasHistory) {
            db.prepare('DELETE FROM chat_conversations WHERE id=?').run(dm.id);
            continue;
          }
        }

        const peerId = isSelfDm ? target : other.user_id;
        const nextDmKey = `${Math.min(target, peerId)}:${Math.max(target, peerId)}`;
        const existing = db
          .prepare('SELECT id FROM chat_conversations WHERE dm_key=? AND id<>?')
          .get(nextDmKey, dm.id);
        if (existing) {
          const srcReservedRead =
            db
              .prepare(
                'SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?',
              )
              .get(dm.id, reserved)?.last_read_message_id || 0;
          if (srcReservedRead > 0) {
            db.prepare(
              'UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?',
            ).run(srcReservedRead, existing.id, target);
          }
          if (!isSelfDm) {
            const srcOtherRead =
              db
                .prepare(
                  'SELECT last_read_message_id FROM chat_members WHERE conversation_id=? AND user_id=?',
                )
                .get(dm.id, peerId)?.last_read_message_id || 0;
            if (srcOtherRead > 0) {
              db.prepare(
                'UPDATE chat_members SET last_read_message_id=MAX(last_read_message_id, ?) WHERE conversation_id=? AND user_id=?',
              ).run(srcOtherRead, existing.id, peerId);
            }
          }
          db.prepare('UPDATE chat_messages SET conversation_id=? WHERE conversation_id=?').run(
            existing.id,
            dm.id,
          );
          db.prepare('UPDATE chat_attachments SET conversation_id=? WHERE conversation_id=?').run(
            existing.id,
            dm.id,
          );
          if (hasTableOrView('chat_solitaires')) {
            db.prepare('UPDATE chat_solitaires SET conversation_id=? WHERE conversation_id=?').run(
              existing.id,
              dm.id,
            );
          }
          if (hasTableOrView('user_notifications')) {
            db.prepare('UPDATE user_notifications SET link_url=? WHERE link_url=?').run(
              `/notifications/#chat/${encodeURIComponent(existing.id)}`,
              `/notifications/#chat/${encodeURIComponent(dm.id)}`,
            );
          }
          const latest = db
            .prepare(`
              SELECT id, sender_id, kind, body, attachment_id, solitaire_id, created_at
              FROM chat_messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1
            `)
            .get(existing.id);
          if (latest) {
            const preview = buildMergedMessagePreview('dm', latest);
            db.prepare(
              'UPDATE chat_conversations SET last_message_id=?, last_message_at=?, last_message_preview=?, updated_at=? WHERE id=?',
            ).run(latest.id, latest.created_at, preview, now(), existing.id);
          }
          db.prepare('DELETE FROM chat_conversations WHERE id=?').run(dm.id);
        } else {
          db.prepare('UPDATE chat_conversations SET dm_key=? WHERE id=?').run(nextDmKey, dm.id);
        }
      }

      db.prepare('UPDATE chat_conversations SET owner_id=? WHERE owner_id=?').run(target, reserved);
      db.prepare('UPDATE chat_conversations SET created_by=? WHERE created_by=?').run(
        target,
        reserved,
      );
    }

    if (hasTableOrView('chat_members')) {
      db.prepare(`
        UPDATE chat_members
        SET role = CASE WHEN role='owner' OR EXISTS(SELECT 1 FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=? AND r.role='owner') THEN 'owner' ELSE role END,
            last_read_message_id = MAX(last_read_message_id, COALESCE((SELECT r.last_read_message_id FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=?), 0))
        WHERE user_id=? AND EXISTS(SELECT 1 FROM chat_members r WHERE r.conversation_id=chat_members.conversation_id AND r.user_id=?)
      `).run(reserved, reserved, target, reserved);
      db.prepare(
        'DELETE FROM chat_members WHERE user_id=? AND EXISTS(SELECT 1 FROM chat_members t WHERE t.conversation_id=chat_members.conversation_id AND t.user_id=?)',
      ).run(reserved, target);
      db.prepare('UPDATE chat_members SET user_id=? WHERE user_id=?').run(target, reserved);
    }

    if (hasTableOrView('chat_messages')) {
      db.prepare('UPDATE chat_messages SET sender_id=? WHERE sender_id=?').run(target, reserved);
    }
    if (hasTableOrView('chat_attachments')) {
      db.prepare('UPDATE chat_attachments SET uploader_id=? WHERE uploader_id=?').run(
        target,
        reserved,
      );
    }
    if (hasTableOrView('chat_solitaires')) {
      db.prepare('UPDATE chat_solitaires SET creator_id=? WHERE creator_id=?').run(
        target,
        reserved,
      );
    }
    if (hasTableOrView('chat_solitaire_entries')) {
      db.prepare('UPDATE chat_solitaire_entries SET user_id=? WHERE user_id=?').run(
        target,
        reserved,
      );
    }
  });
}
