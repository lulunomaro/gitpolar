/**
 * @file       lease-worker.mjs
 * @brief      通用 SQLite 短租约投递队列驱动器（指数退避、重入合并、优雅停机与统一 runTx 事务）。
 * @note       要求目标表具备标准列：
 *             id, status, attempts, lease_token, lease_until, next_attempt_at,
 *             app_id, receive_id_type, receive_id, feishu_message_id, last_error, created_at, sent_at
 */

import { randomUUID } from 'node:crypto';
import { db, now } from '../store.mjs';
import { runTx } from './tx.mjs';

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(name, label) {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new TypeError(`[lease-worker] invalid SQL ${label}: ${String(name)}`);
  }
}

/**
 * @brief      创建 SQLite 租约队列轮询与异步投递驱动器。
 */
export function createLeaseWorker({
  table,
  scopeColumn = null,
  includeTotalInStatus = false,
  logLabel = `${table} lease worker`,
  maxAttempts = 8,
  maxDrainPerRun = 100,
  leaseMs = 30_000,
  pollIntervalMs = 30_000,
  baseRetryMs = 15_000,
  maxRetryMs = 30 * 60_000,
  isConfigured,
  resolveApps,
  deliverRow,
} = {}) {
  assertIdentifier(table, 'table');
  if (scopeColumn !== null && scopeColumn !== undefined) {
    assertIdentifier(scopeColumn, 'scopeColumn');
  }
  if (typeof isConfigured !== 'function') {
    throw new TypeError('[lease-worker] isConfigured must be a function');
  }
  if (typeof resolveApps !== 'function') {
    throw new TypeError('[lease-worker] resolveApps must be a function');
  }
  if (typeof deliverRow !== 'function') {
    throw new TypeError('[lease-worker] deliverRow must be a function');
  }

  let activeFlush = null;
  let flushQueued = false;
  let shuttingDown = false;
  let currentAbort = null;
  let activeTimer = null;

  function claimNextDue(nowMs) {
    return runTx(() => {
      const row = db
        .prepare(
          `SELECT *
           FROM ${table}
           WHERE (
             status = 'pending'
             OR (status = 'failed' AND attempts < ? AND next_attempt_at <= ?)
             OR (status = 'sending' AND attempts < ? AND lease_until <= ?)
           )
           ORDER BY attempts ASC, created_at ASC, id ASC
           LIMIT 1`,
        )
        .get(maxAttempts, nowMs, maxAttempts, nowMs);

      if (!row) return null;

      const leaseToken = randomUUID();
      const expiredSendingBump = row.status === 'sending' ? 1 : 0;
      const nextAttempts = Number(row.attempts || 0) + expiredSendingBump;
      if (nextAttempts >= maxAttempts) {
        db.prepare(
          `UPDATE ${table}
           SET status = 'failed',
               attempts = ?,
               last_error = COALESCE(last_error, '发送租约多次超时，已暂停自动重试。'),
               lease_token = NULL,
               lease_until = 0
           WHERE id = ? AND status = 'sending' AND lease_until <= ?`,
        ).run(nextAttempts, row.id, nowMs);
        return null;
      }

      const res = db
        .prepare(
          `UPDATE ${table}
           SET status = 'sending',
               attempts = ?,
               lease_token = ?,
               lease_until = ?
           WHERE id = ? AND status <> 'sent'`,
        )
        .run(nextAttempts, leaseToken, nowMs + leaseMs, row.id);

      if (!res.changes) return null;
      return { ...row, attempts: nextAttempts, lease_token: leaseToken };
    });
  }

  function getStatus(scopeId = '') {
    const counts = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
    const useScope = Boolean(scopeColumn && scopeId);
    const rows = useScope
      ? db
          .prepare(
            `SELECT status, COUNT(*) AS n FROM ${table} WHERE ${scopeColumn} = ? GROUP BY status`,
          )
          .all(scopeId)
      : db.prepare(`SELECT status, COUNT(*) AS n FROM ${table} GROUP BY status`).all();

    for (const r of rows) {
      if (Object.hasOwn(counts, r.status)) {
        counts[r.status] = Number(r.n || 0);
      }
    }

    const lastError = useScope
      ? db
          .prepare(
            `SELECT last_error FROM ${table} WHERE ${scopeColumn} = ? AND status = 'failed' AND last_error IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get(scopeId)?.last_error || null
      : db
          .prepare(
            `SELECT last_error FROM ${table} WHERE status = 'failed' AND last_error IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get()?.last_error || null;

    if (includeTotalInStatus) {
      const total =
        counts.pending + counts.sending + counts.sent + counts.failed + counts.skipped;
      return {
        configured: Boolean(isConfigured()),
        total,
        ...counts,
        ...(lastError ? { lastError } : {}),
      };
    }

    return {
      configured: Boolean(isConfigured()),
      ...counts,
      ...(lastError ? { lastError } : {}),
    };
  }

  async function flush({ beforeStart = null } = {}) {
    if (shuttingDown) return getStatus();
    if (beforeStart) {
      while (activeFlush) {
        await activeFlush.catch(() => {});
      }
      if (shuttingDown) return getStatus();
      beforeStart();
    } else if (activeFlush) {
      flushQueued = true;
      return activeFlush;
    }

    activeFlush = (async () => {
      let sent = 0;
      let failed = 0;
      let skipped = 0;

      do {
        flushQueued = false;
        if (shuttingDown) break;

        for (let processed = 0; processed < maxDrainPerRun && !shuttingDown; processed++) {
          const apps = resolveApps();
          if (!Array.isArray(apps) || !apps.length) break;

          const row = claimNextDue(Date.now());
          if (!row) break;

          const controller = new AbortController();
          currentAbort = controller;
          try {
            let result;
            try {
              result = await deliverRow(row, apps, controller.signal);
            } catch (deliverErr) {
              if (shuttingDown && controller.signal.aborted) {
                result = { kind: 'aborted_lease' };
              } else {
                console.error(`${logLabel}:`, deliverErr?.message || deliverErr);
                result = {
                  kind: 'failed',
                  errorMessage: deliverErr?.message || '飞书消息发送失败。',
                };
              }
            }

            if (result?.kind === 'aborted_lease') {
              continue;
            }
            if (result?.kind === 'sent') {
              const changes = db
                .prepare(
                  `UPDATE ${table}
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
                     AND (lease_token = ? OR lease_token IS NULL)`,
                )
                .run(
                  result.appId ?? '',
                  result.receiveIdType ?? '',
                  result.receiveId ?? '',
                  result.messageId ?? null,
                  now(),
                  row.id,
                  row.lease_token,
                ).changes;
              sent += changes;
            } else if (result?.kind === 'skipped') {
              const changes = db
                .prepare(
                  `UPDATE ${table}
                   SET status = 'skipped',
                       last_error = ?,
                       lease_token = NULL,
                       lease_until = 0
                   WHERE id = ? AND lease_token = ? AND status <> 'sent'`,
                )
                .run(String(result.reason || '').slice(0, 500), row.id, row.lease_token).changes;
              skipped += changes;
            } else {
              const nextAttempts = Number(row.attempts || 0) + 1;
              const retryAfterSec = Number(result?.retryAfterSec || 0);
              const backoffMs =
                retryAfterSec > 0
                  ? Math.min(maxRetryMs, retryAfterSec * 1000)
                  : Math.min(maxRetryMs, baseRetryMs * 2 ** Math.min(nextAttempts - 1, 6));
              const changes = db
                .prepare(
                  `UPDATE ${table}
                   SET status = 'failed',
                       attempts = ?,
                       next_attempt_at = ?,
                       last_error = ?,
                       lease_token = NULL,
                       lease_until = 0
                   WHERE id = ? AND lease_token = ? AND status <> 'sent'`,
                )
                .run(
                  nextAttempts,
                  Date.now() + backoffMs,
                  String(result?.errorMessage || '飞书消息发送失败。').slice(0, 500),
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
        ...getStatus(),
        batchSent: sent,
        batchFailed: failed,
        batchSkipped: skipped,
      };
    })().finally(() => {
      activeFlush = null;
    });

    return activeFlush;
  }

  function kick() {
    if (shuttingDown || !isConfigured()) return;
    queueMicrotask(() => {
      flush().catch((error) => {
        if (!shuttingDown) console.error(`${logLabel}:`, error.message);
      });
    });
  }

  async function retry(scopeId = '') {
    const useScope = Boolean(scopeColumn && scopeId);
    const flushResult = await flush({
      beforeStart: () => {
        if (useScope) {
          db.prepare(
            `UPDATE ${table}
             SET next_attempt_at = 0,
                 attempts = CASE WHEN attempts >= ? THEN ? - 1 ELSE attempts END
             WHERE ${scopeColumn} = ? AND status IN ('failed', 'pending')`,
          ).run(maxAttempts, maxAttempts, scopeId);
        } else {
          db.prepare(
            `UPDATE ${table}
             SET next_attempt_at = 0,
                 attempts = CASE WHEN attempts >= ? THEN ? - 1 ELSE attempts END
             WHERE status IN ('failed', 'pending')`,
          ).run(maxAttempts, maxAttempts);
        }
      },
    });
    return useScope ? getStatus(scopeId) : flushResult;
  }

  async function stop() {
    shuttingDown = true;
    if (activeTimer) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    currentAbort?.abort();
    while (activeFlush) {
      await activeFlush.catch(() => {});
    }
  }

  function start() {
    if (activeTimer) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    shuttingDown = false;
    if (isConfigured()) {
      flush().catch((error) => {
        if (!shuttingDown) console.error(`${logLabel}:`, error.message);
      });
    }
    const timer = setInterval(() => {
      if (!shuttingDown && isConfigured()) {
        flush().catch((error) => {
          if (!shuttingDown) console.error(`${logLabel}:`, error.message);
        });
      }
    }, pollIntervalMs);
    timer.unref?.();
    activeTimer = timer;

    return async () => {
      if (activeTimer === timer) {
        activeTimer = null;
      }
      clearInterval(timer);
      shuttingDown = true;
      currentAbort?.abort();
      while (activeFlush) {
        await activeFlush.catch(() => {});
      }
    };
  }

  return {
    getStatus,
    flush,
    kick,
    retry,
    start,
    stop,
  };
}
