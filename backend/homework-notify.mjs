/**
 * @file       homework-notify.mjs
 * @brief      作业发布与催交飞书消息通知队列及异步投递模块。
 * @note       写事务内仅同步写入 SQLite 投递表 homework_feishu_notifications；
 *             事务提交后在锁外逐条短租约认领，复用飞书机器人多应用与 union_id/open_id 投递机制发送交互卡片。
 *             投递前实时复核作业仍处于 published 状态及成员归属，杜绝关闭/撤回后误发或向已提交成员重复催交。
 */

import { randomUUID } from 'node:crypto';
import { origin } from './config.mjs';
import { getOrgUserTeamIds } from './org-duties.mjs';
import {
  deliverFeishuCardToTargets,
  feishuNotifyConfigured,
  resolveFeishuBotApps,
  resolveRecipientTargets,
} from './procurement-notify.mjs';
import { db, now } from './store.mjs';

const MAX_ATTEMPTS = 8;
const MAX_DRAIN_PER_RUN = 200;
const LEASE_MS = 30_000;
const POLL_INTERVAL_MS = 30_000;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 30 * 60_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS homework_feishu_notifications (
    id TEXT PRIMARY KEY,
    homework_id TEXT NOT NULL REFERENCES homeworks(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'published' CHECK(kind IN ('published','remind')),
    recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    payload_json TEXT NOT NULL,
    message_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','skipped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    app_id TEXT NOT NULL DEFAULT '',
    receive_id_type TEXT NOT NULL DEFAULT '',
    receive_id TEXT NOT NULL DEFAULT '',
    feishu_message_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE(batch_id, recipient_user_id)
  );
  CREATE INDEX IF NOT EXISTS hw_feishu_notifications_claim
    ON homework_feishu_notifications(status, attempts, next_attempt_at, created_at, id);
  CREATE INDEX IF NOT EXISTS hw_feishu_notifications_sending
    ON homework_feishu_notifications(status, lease_until);
  CREATE INDEX IF NOT EXISTS hw_feishu_notifications_hw
    ON homework_feishu_notifications(homework_id, id);
`);

let activeFlush = null;
let flushQueued = false;
let shuttingDown = false;
let currentAbort = null;

function singleLine(value, maxLen = 100) {
  const clean = String(value ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || '';
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function truncateMultiline(value, maxLen = 240) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function formatDueText(dueAt, allowLate) {
  if (!dueAt) return '不限截止时间';
  const ms = Date.parse(dueAt);
  if (!Number.isFinite(ms)) return String(dueAt);
  const formatted = new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return allowLate ? `${formatted}（允许逾期补交）` : formatted;
}

function buildDeliverableLines(deliverables = [], totalCount = 0) {
  const lines = deliverables.slice(0, 5).map((item, idx) => (
    `${idx + 1}. ${item.title}（${item.points} 分${item.required ? '' : ' · 选交'}）`
  ));
  if (totalCount > lines.length) {
    lines.push(`…等共 ${totalCount} 个文件交付项`);
  }
  return lines;
}

function buildHomeworkPlainText(payload) {
  const isRemind = payload.kind === 'remind';
  const heading = isRemind
    ? `【作业提交提醒】${payload.title}`
    : `【新作业发布】${payload.title}`;
  const lines = [
    heading,
    `所属组别：${payload.teamLabel}`,
    `布置人：${payload.actorName}`,
    `截止时间：${payload.dueText}`,
  ];
  const itemLines = buildDeliverableLines(payload.deliverables, payload.deliverableCount);
  if (itemLines.length) {
    lines.push(`文件交付项（满分 ${payload.totalPoints} 分）：`);
    for (const l of itemLines) lines.push(`  ${l}`);
  }
  if (payload.description) lines.push(`作业要求：${payload.description}`);
  lines.push(isRemind
    ? '提示：你尚未提交本次作业，请尽快前往作业中心上传提交文件。'
    : '提示：请按时前往作业中心上传提交文件（支持图片、视频、SolidWorks、C / Python 等文件）。');
  lines.push(`提交链接：${payload.workUrl}`);
  return lines.join('\n');
}

/**
 * @brief      使用纯文本（plain_text）构造作业飞书交互卡片，避免用户可控内容引发 lark_md 注入或格式错乱
 */
export function buildHomeworkNotificationCard(payload) {
  const isRemind = payload.kind === 'remind';
  const headerTemplate = isRemind ? 'orange' : 'blue';
  const headerTitle = `${isRemind ? '作业提交提醒' : '新作业发布'} · ${payload.teamLabel}`.slice(0, 100);

  const bodyLines = [
    `作业名称：${payload.title}`,
    `所属组别：${payload.teamLabel}`,
    `布置人：${payload.actorName}`,
    `截止时间：${payload.dueText}`,
  ];
  const itemLines = buildDeliverableLines(payload.deliverables, payload.deliverableCount);
  if (itemLines.length) {
    bodyLines.push(`文件交付项（满分 ${payload.totalPoints} 分）：\n${itemLines.join('\n')}`);
  }
  if (payload.description) {
    bodyLines.push(`作业要求：${payload.description}`);
  }
  bodyLines.push(isRemind
    ? '处理提示：你尚未提交本次作业，请尽快点击下方按钮前往作业中心上传提交文件。'
    : '处理提示：请按时点击下方按钮前往作业中心上传提交文件（支持图片、视频、SolidWorks、C / Python 等文件）。');

  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: {
        tag: 'plain_text',
        content: headerTitle,
      },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: bodyLines.join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: {
              tag: 'plain_text',
              content: '前往提交作业',
            },
            type: 'primary',
            url: payload.workUrl,
          },
        ],
      },
    ],
  };
}

/**
 * @brief      作废指定作业尚未送达的待发飞书通知（用于关闭、撤回草稿等）
 */
export function cancelPendingHomeworkFeishuTx(homeworkId, reason = '作业已关闭或状态变更，已取消待发飞书通知。') {
  if (!homeworkId) return 0;
  return db.prepare(`
    UPDATE homework_feishu_notifications
    SET status = 'skipped',
        last_error = ?,
        lease_token = NULL,
        lease_until = 0
    WHERE homework_id = ?
      AND status IN ('pending', 'failed', 'sending')
  `).run(String(reason || '').slice(0, 500), homeworkId).changes;
}

/**
 * @brief      作废指定作业针对部分已移出成员的待发飞书通知
 */
export function cancelPendingHomeworkFeishuForUsersTx(homeworkId, userIds = [], reason = '成员已移出本次作业接收名单，取消待发飞书通知。') {
  const uniqueIds = [...new Set((userIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!homeworkId || !uniqueIds.length) return 0;
  const stmt = db.prepare(`
    UPDATE homework_feishu_notifications
    SET status = 'skipped',
        last_error = ?,
        lease_token = NULL,
        lease_until = 0
    WHERE homework_id = ?
      AND recipient_user_id = ?
      AND status IN ('pending', 'failed', 'sending')
  `);
  const safeReason = String(reason || '').slice(0, 500);
  let changes = 0;
  for (const uid of uniqueIds) {
    changes += stmt.run(safeReason, homeworkId, uid).changes;
  }
  return changes;
}

/**
 * @brief      在作业发布或催交写事务内同步写入飞书通知队列
 */
export function enqueueHomeworkFeishuNotificationsTx({
  hwRow,
  actorName,
  teamLabel,
  recipients = [],
  deliverables = [],
  totalPoints = 0,
  kind = 'published',
  batchId = '',
  at = now(),
}) {
  if (!hwRow?.id || !Array.isArray(recipients) || !recipients.length) return 0;
  const uniqueIds = [...new Set(recipients.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!uniqueIds.length) return 0;

  const resolvedKind = kind === 'remind' ? 'remind' : 'published';
  const resolvedBatch = String(batchId || (resolvedKind === 'published' ? `publish:${hwRow.id}` : `remind:${randomUUID()}`));
  const workUrl = new URL(`/homework/#/work/${encodeURIComponent(hwRow.id)}`, origin).href;

  const previewDeliverables = (deliverables || []).slice(0, 5).map((q) => ({
    title: singleLine(q.title, 80),
    points: Number(q.points || 0),
    required: q.required !== false && q.required !== 0,
  }));

  const payload = {
    homeworkId: hwRow.id,
    kind: resolvedKind,
    title: singleLine(hwRow.title, 120),
    teamId: hwRow.team_id || '',
    teamLabel: singleLine(teamLabel || '全队', 40),
    actorName: singleLine(actorName || '组长', 60),
    dueAt: hwRow.due_at || null,
    dueText: formatDueText(hwRow.due_at, Boolean(hwRow.allow_late)),
    description: truncateMultiline(hwRow.description, 240),
    deliverables: previewDeliverables,
    deliverableCount: deliverables.length,
    totalPoints: Number(totalPoints || 0),
    workUrl,
  };
  const payloadJson = JSON.stringify(payload);
  const messageText = buildHomeworkPlainText(payload);

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO homework_feishu_notifications(
      id, homework_id, batch_id, kind, recipient_user_id,
      payload_json, message_text, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `);

  let inserted = 0;
  for (const uid of uniqueIds) {
    const res = insertStmt.run(
      randomUUID(),
      hwRow.id,
      resolvedBatch,
      resolvedKind,
      uid,
      payloadJson,
      messageText,
      at,
    );
    inserted += res.changes;
  }
  return inserted;
}

async function deliverSingleHomeworkNotification(claimedRow, apps, signal) {
  const liveRow = db.prepare(
    'SELECT * FROM homework_feishu_notifications WHERE id = ? AND lease_token = ?'
  ).get(claimedRow.id, claimedRow.lease_token);
  if (!liveRow || liveRow.status === 'sent') {
    return { kind: 'aborted_lease' };
  }

  const hw = db.prepare(
    'SELECT id, status, team_id AS teamId, scope FROM homeworks WHERE id = ?'
  ).get(liveRow.homework_id);
  if (!hw || hw.status !== 'published') {
    return { kind: 'skipped', reason: '作业已关闭、删除或未处于发布状态，跳过飞书通知。' };
  }

  // 复核自定义指定成员名单与本组成员归属，避免移出名单/组别后误发
  const hasTargetsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='homework_targets'").get());
  const targetRows = hasTargetsTable
    ? db.prepare('SELECT user_id FROM homework_targets WHERE homework_id = ?').all(liveRow.homework_id)
    : [];
  if (targetRows.length > 0 && !targetRows.some((r) => r.user_id === liveRow.recipient_user_id)) {
    return { kind: 'skipped', reason: '接收人当前不在该作业指定的接收成员名单中，跳过飞书通知。' };
  }
  if (hw.scope === 'team_only' && hw.teamId) {
    const userTeamIds = getOrgUserTeamIds(liveRow.recipient_user_id);
    if (!userTeamIds.includes(hw.teamId)) {
      return { kind: 'skipped', reason: '接收人当前不在该作业对应组别中，跳过飞书通知。' };
    }
  }

  // 催交提醒前复核该成员是否已经提交，已提交则不打扰
  if (liveRow.kind === 'remind') {
    const submitted = db.prepare(
      "SELECT 1 FROM homework_submissions WHERE homework_id = ? AND user_id = ? AND status = 'submitted'"
    ).get(liveRow.homework_id, liveRow.recipient_user_id);
    if (submitted) {
      return { kind: 'skipped', reason: '该成员已提交本次作业，跳过催交提醒。' };
    }
  }

  const { targets, reason } = resolveRecipientTargets(liveRow.recipient_user_id, {
    roleLabel: '成员',
    kindLabel: '作业飞书通知',
  });
  if (!targets.length) {
    return { kind: 'skipped', reason };
  }

  let payload;
  try {
    payload = JSON.parse(liveRow.payload_json);
  } catch {
    return { kind: 'skipped', reason: '作业通知内容格式无效。' };
  }
  const cardContent = JSON.stringify(buildHomeworkNotificationCard(payload));

  return deliverFeishuCardToTargets({
    targets,
    uuid: liveRow.id,
    cardContent,
    apps,
    signal,
  });
}

function claimNextDueHomeworkNotification(nowMs) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`
      SELECT *
      FROM homework_feishu_notifications
      WHERE (
        status = 'pending'
        OR (status = 'failed' AND attempts < ? AND next_attempt_at <= ?)
        OR (status = 'sending' AND attempts < ? AND lease_until <= ?)
      )
      ORDER BY attempts ASC, created_at ASC, id ASC
      LIMIT 1
    `).get(MAX_ATTEMPTS, nowMs, MAX_ATTEMPTS, nowMs);

    if (!row) {
      db.exec('COMMIT');
      return null;
    }

    const leaseToken = randomUUID();
    const expiredSendingBump = row.status === 'sending' ? 1 : 0;
    const nextAttempts = Number(row.attempts || 0) + expiredSendingBump;
    if (nextAttempts >= MAX_ATTEMPTS) {
      db.prepare(`
        UPDATE homework_feishu_notifications
        SET status = 'failed',
            attempts = ?,
            last_error = COALESCE(last_error, '发送租约多次超时，已暂停自动重试。'),
            lease_token = NULL,
            lease_until = 0
        WHERE id = ? AND status = 'sending' AND lease_until <= ?
      `).run(nextAttempts, row.id, nowMs);
      db.exec('COMMIT');
      return null;
    }

    const res = db.prepare(`
      UPDATE homework_feishu_notifications
      SET status = 'sending',
          attempts = ?,
          lease_token = ?,
          lease_until = ?
      WHERE id = ? AND status <> 'sent'
    `).run(nextAttempts, leaseToken, nowMs + LEASE_MS, row.id);

    db.exec('COMMIT');
    if (!res.changes) return null;
    return { ...row, attempts: nextAttempts, lease_token: leaseToken };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getHomeworkFeishuStatus(homeworkId = '') {
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
  const rows = homeworkId
    ? db.prepare('SELECT status, COUNT(*) AS n FROM homework_feishu_notifications WHERE homework_id = ? GROUP BY status').all(homeworkId)
    : db.prepare('SELECT status, COUNT(*) AS n FROM homework_feishu_notifications GROUP BY status').all();
  for (const r of rows) {
    if (Object.hasOwn(counts, r.status)) counts[r.status] = Number(r.n || 0);
  }
  const lastError = homeworkId
    ? (db.prepare("SELECT last_error FROM homework_feishu_notifications WHERE homework_id = ? AND status = 'failed' AND last_error IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1").get(homeworkId)?.last_error || null)
    : (db.prepare("SELECT last_error FROM homework_feishu_notifications WHERE status = 'failed' AND last_error IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1").get()?.last_error || null);
  const total = counts.pending + counts.sending + counts.sent + counts.failed + counts.skipped;
  return {
    configured: feishuNotifyConfigured(),
    total,
    ...counts,
    ...(lastError ? { lastError } : {}),
  };
}

export async function flushHomeworkNotifications({ beforeStart = null } = {}) {
  if (shuttingDown) return getHomeworkFeishuStatus();
  if (beforeStart) {
    while (activeFlush) {
      await activeFlush.catch(() => {});
    }
    if (shuttingDown) return getHomeworkFeishuStatus();
    beforeStart();
  } else if (activeFlush) {
    flushQueued = true;
    return activeFlush;
  }

  activeFlush = (async () => {
    let sent = 0, failed = 0, skipped = 0;
    do {
      flushQueued = false;
      if (shuttingDown) break;

      for (let processed = 0; processed < MAX_DRAIN_PER_RUN && !shuttingDown; processed++) {
        const apps = resolveFeishuBotApps();
        if (!apps.length) break;

        const row = claimNextDueHomeworkNotification(Date.now());
        if (!row) break;

        const controller = new AbortController();
        currentAbort = controller;
        try {
          const result = await deliverSingleHomeworkNotification(row, apps, controller.signal);
          if (result.kind === 'aborted_lease') continue;
          if (result.kind === 'sent') {
            const changes = db.prepare(`
              UPDATE homework_feishu_notifications
              SET status = 'sent',
                  app_id = ?,
                  receive_id_type = ?,
                  receive_id = ?,
                  feishu_message_id = ?,
                  last_error = NULL,
                  sent_at = ?,
                  lease_token = NULL,
                  lease_until = 0
              WHERE id = ? AND status <> 'sent'
                AND (lease_token = ? OR lease_token IS NULL)
            `).run(
              result.appId,
              result.receiveIdType,
              result.receiveId,
              result.messageId,
              now(),
              row.id,
              row.lease_token,
            ).changes;
            sent += changes;
          } else if (result.kind === 'skipped') {
            const changes = db.prepare(`
              UPDATE homework_feishu_notifications
              SET status = 'skipped',
                  last_error = ?,
                  lease_token = NULL,
                  lease_until = 0
              WHERE id = ? AND lease_token = ? AND status <> 'sent'
            `).run(String(result.reason || '').slice(0, 500), row.id, row.lease_token).changes;
            skipped += changes;
          } else {
            const nextAttempts = Number(row.attempts || 0) + 1;
            const backoffMs = result.retryAfterSec > 0
              ? Math.min(MAX_RETRY_MS, result.retryAfterSec * 1000)
              : Math.min(MAX_RETRY_MS, BASE_RETRY_MS * (2 ** Math.min(nextAttempts - 1, 6)));
            const changes = db.prepare(`
              UPDATE homework_feishu_notifications
              SET status = 'failed',
                  attempts = ?,
                  next_attempt_at = ?,
                  last_error = ?,
                  lease_token = NULL,
                  lease_until = 0
              WHERE id = ? AND lease_token = ? AND status <> 'sent'
            `).run(
              nextAttempts,
              Date.now() + backoffMs,
              String(result.errorMessage || '飞书消息发送失败。').slice(0, 500),
              row.id,
              row.lease_token,
            ).changes;
            failed += changes;
          }
        } finally {
          if (currentAbort === controller) currentAbort = null;
        }
      }
    } while (flushQueued && !shuttingDown);

    return {
      ...getHomeworkFeishuStatus(),
      batchSent: sent,
      batchFailed: failed,
      batchSkipped: skipped,
    };
  })().finally(() => {
    activeFlush = null;
  });

  return activeFlush;
}

export function kickHomeworkNotifications() {
  if (shuttingDown || !feishuNotifyConfigured()) return;
  queueMicrotask(() => {
    flushHomeworkNotifications().catch((error) => {
      if (!shuttingDown) console.error('homework feishu notify:', error.message);
    });
  });
}

export async function retryHomeworkNotifications(homeworkId = '') {
  await flushHomeworkNotifications({
    beforeStart: () => {
      if (homeworkId) {
        db.prepare(`
          UPDATE homework_feishu_notifications
          SET next_attempt_at = 0,
              attempts = CASE WHEN attempts >= ? THEN ? - 1 ELSE attempts END
          WHERE homework_id = ? AND status IN ('failed', 'pending')
        `).run(MAX_ATTEMPTS, MAX_ATTEMPTS, homeworkId);
      } else {
        db.prepare(`
          UPDATE homework_feishu_notifications
          SET next_attempt_at = 0,
              attempts = CASE WHEN attempts >= ? THEN ? - 1 ELSE attempts END
          WHERE status IN ('failed', 'pending')
        `).run(MAX_ATTEMPTS, MAX_ATTEMPTS);
      }
    },
  });
  return getHomeworkFeishuStatus(homeworkId);
}

export function startHomeworkNotifications() {
  shuttingDown = false;
  if (feishuNotifyConfigured()) {
    flushHomeworkNotifications().catch((error) => {
      if (!shuttingDown) console.error('homework feishu notify:', error.message);
    });
  }
  const timer = setInterval(() => {
    if (!shuttingDown && feishuNotifyConfigured()) {
      flushHomeworkNotifications().catch((error) => {
        if (!shuttingDown) console.error('homework feishu notify:', error.message);
      });
    }
  }, POLL_INTERVAL_MS);
  timer.unref?.();

  return async () => {
    shuttingDown = true;
    clearInterval(timer);
    currentAbort?.abort();
    while (activeFlush) {
      await activeFlush.catch(() => {});
    }
  };
}
