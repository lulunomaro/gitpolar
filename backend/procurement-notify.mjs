/**
 * @file       procurement-notify.mjs
 * @brief      采购单提交飞书消息通知队列与异步投递模块。
 * @note       提交事务内仅同步写入 SQLite 投递表 pc_feishu_notifications；
 *             事务提交后在锁外逐条短租约认领，异步获取飞书 tenant_access_token 并调用 im/v1/messages 发送卡片消息。
 *             投递前复核最新提交事件与当前有效负责人职责，杜绝撤回旧单误发、撤职越权收信及跨应用错投 open_id。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { origin } from './config.mjs';
import { feishuPolicy } from './feishu-access.mjs';
import { itemCategory } from './procurement-categories.mjs';
import { activeLine } from './procurement-quotes.mjs';
import { db, now } from './store.mjs';

const MAX_ATTEMPTS = 8;
const MAX_DRAIN_PER_RUN = 100;
const LEASE_MS = 30_000;
const POLL_INTERVAL_MS = 30_000;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 30 * 60_000;

// 飞书应用级权限、机器人未启用或可见范围受限错误码：允许尝试同租户下一候选应用。
const APP_FALLBACK_CODES = new Set([
  10011,     // 应用能力未开启
  230002,    // 机器人能力未开启或不可见
  230006,    // 机器人能力未开启
  230013,    // 用户不在当前应用可见范围内
  230017,    // 机器人未启用或不可对话
  230027,    // 缺少接口所需权限
  99991401,  // 应用鉴权受限
  99991663,  // tenant_access_token 无效或应用停用
  99991672,  // 缺少 im:message / im:message:send_as_bot 权限
]);

// tenant_access_token 失效错误码：需立即驱逐本地 token 缓存。
const TOKEN_INVALID_CODES = new Set([
  99991661,
  99991663,
  99991664,
  99991668,
]);

// open_id 不存在或跨应用不匹配错误码（99992361 为跨应用 open_id）。
const INVALID_OPEN_ID_CODES = new Set([
  230001,
  99992351,
  99992360,
  99992361,
]);

db.exec(`
  CREATE TABLE IF NOT EXISTS pc_feishu_notifications (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
    submit_event_id INTEGER NOT NULL REFERENCES pc_events(id) ON DELETE CASCADE,
    recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_roles TEXT NOT NULL,
    submit_kind TEXT NOT NULL,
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
    UNIQUE(submit_event_id, recipient_user_id)
  );
  CREATE INDEX IF NOT EXISTS pc_feishu_notifications_claim
    ON pc_feishu_notifications(status, attempts, next_attempt_at, created_at, id);
  CREATE INDEX IF NOT EXISTS pc_feishu_notifications_sending
    ON pc_feishu_notifications(status, lease_until);
  CREATE INDEX IF NOT EXISTS pc_feishu_notifications_request
    ON pc_feishu_notifications(request_id, id);
`);

const tokenCache = new Map();
const tokenInflight = new Map();

let activeFlush = null;
let flushQueued = false;
let shuttingDown = false;
let currentAbort = null;

function singleLine(value, maxLen = 80) {
  const clean = String(value ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || '';
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function truncateMultiline(value, maxLen = 240) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function formatYuan(cents) {
  return '¥' + (Number(cents || 0) / 100).toFixed(2);
}

/**
 * @brief      读取显式配置的飞书 CLI 应用凭据（仅接受明文字符串凭据，忽略钥匙串引用对象）
 */
function readExplicitCliApp() {
  const explicitDir = process.env.FEISHU_CLI_CONFIG_DIR?.trim() || process.env.LARKSUITE_CLI_CONFIG_DIR?.trim();
  if (!explicitDir) return null;
  const cfgPath = join(resolve(explicitDir), 'config.json');
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (!Array.isArray(parsed?.apps) || !parsed.apps.length) return null;
    const selector = process.env.FEISHU_CLI_PROFILE?.trim()
      || process.env.LARKSUITE_CLI_PROFILE?.trim()
      || parsed.currentApp;
    const selected = selector
      ? parsed.apps.find(app => app?.name === selector) || parsed.apps.find(app => app?.appId === selector)
      : parsed.apps[0];
    if (typeof selected?.appId !== 'string' || typeof selected?.appSecret !== 'string') return null;
    const appId = selected.appId.trim();
    const appSecret = selected.appSecret.trim();
    if (!appId || !appSecret) return null;
    return { appId, appSecret, source: 'cli' };
  } catch {
    return null;
  }
}

/**
 * @brief      收集可用于发送飞书机器人消息的候选应用凭据，同时记录各来源标记以便匹配签发 open_id 的应用
 */
export function resolveFeishuBotApps() {
  const loginId = process.env.FEISHU_LOGIN_APP_ID?.trim() || '';
  const loginSecret = process.env.FEISHU_LOGIN_APP_SECRET?.trim() || '';
  const dedicatedLogin = Boolean(loginId || loginSecret);

  const raw = [
    {
      appId: process.env.FEISHU_NOTIFY_APP_ID?.trim(),
      appSecret: process.env.FEISHU_NOTIFY_APP_SECRET?.trim(),
      source: 'notify',
    },
    {
      appId: process.env.FEISHU_APP_ID?.trim(),
      appSecret: process.env.FEISHU_APP_SECRET?.trim(),
      source: 'app',
      issuesWebOpenId: !dedicatedLogin,
    },
    {
      appId: loginId,
      appSecret: loginSecret,
      source: 'login',
      issuesWebOpenId: dedicatedLogin,
    },
    readExplicitCliApp(),
  ].filter(entry => typeof entry?.appId === 'string' && entry.appId && typeof entry?.appSecret === 'string' && entry.appSecret);

  const byId = new Map();
  for (const entry of raw) {
    const existing = byId.get(entry.appId);
    if (existing) {
      existing.sources.add(entry.source);
      if (entry.issuesWebOpenId) existing.issuesWebOpenId = true;
    } else {
      byId.set(entry.appId, {
        appId: entry.appId,
        appSecret: entry.appSecret,
        source: entry.source,
        sources: new Set([entry.source]),
        issuesWebOpenId: Boolean(entry.issuesWebOpenId),
      });
    }
  }
  return [...byId.values()];
}

export function feishuNotifyConfigured() {
  return resolveFeishuBotApps().length > 0;
}

async function fetchAppTenantToken(app, signal) {
  const cached = tokenCache.get(app.appId);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  if (!tokenInflight.has(app.appId)) {
    const work = (async () => {
      const timeoutSignal = AbortSignal.timeout(10_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const response = await fetch('https://accounts.feishu.cn/oauth/v3/token', {
        method: 'POST',
        redirect: 'error',
        signal: combinedSignal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: app.appId,
          client_secret: app.appSecret,
        }),
      });
      const value = await response.json().catch(() => ({}));
      if (!response.ok || typeof value.access_token !== 'string' || !Number.isFinite(value.expires_in) || value.expires_in <= 0) {
        const err = new Error(`飞书应用认证失败（状态码 ${value.code ?? response.status}）`);
        err.feishuCode = value.code ?? response.status;
        err.appFallback = true;
        throw err;
      }
      tokenCache.set(app.appId, {
        token: value.access_token,
        expires: Date.now() + value.expires_in * 1000,
      });
      return value.access_token;
    })().finally(() => {
      tokenInflight.delete(app.appId);
    });
    tokenInflight.set(app.appId, work);
  }
  return tokenInflight.get(app.appId);
}

function submitTypeLabel(payload) {
  const isCnc = payload.requestKind === 'cnc';
  if (payload.notifyPhase === 'cnc_lead_approved' || payload.submitKind === 'cnc_lead_approved') {
    return '组长已审批通过，待 CNC 负责人审批加工';
  }
  if (payload.submitKind === 'revision') {
    return payload.parentTitle
      ? `单件退回修订重提（原单：${payload.parentTitle}）`
      : '单件退回修订重提';
  }
  if (payload.supersededTitle) {
    return `修改重提（已顶掉原单：${payload.supersededTitle}）`;
  }
  if (payload.submitKind === 'resubmit') {
    return '退回或撤回后重新提交';
  }
  return isCnc ? '新 CNC 加工单首次提交' : '新采购单首次提交';
}

function rolePromptText(payload) {
  const roles = new Set(payload.roles || []);
  const isLead = roles.has('lead');
  const isChief = roles.has('chief');
  const isCnc = roles.has('cnc') || payload.requestKind === 'cnc';
  if (payload.notifyPhase === 'cnc_lead_approved' || payload.submitKind === 'cnc_lead_approved') {
    const who = payload.leadActorName ? `「${payload.teamName}」组长 ${payload.leadActorName}` : `「${payload.teamName}」组长`;
    return `${who}已审批通过该 CNC 加工单，请您作为 CNC 负责人前往审批并安排加工（如有问题也可退回并填写备注）。`;
  }
  if (isCnc) {
    if (isLead && roles.has('cnc')) {
      return `您是「${payload.teamName}」审核组长兼 CNC 负责人，请前往完成组长批并安排 CNC 审批加工。`;
    }
    if (isLead) {
      return `您是「${payload.teamName}」审核组长，请前往「我的待办」完成 CNC 加工单初审。`;
    }
    const leadLabel = payload.leadNames || '本组组长';
    return `您是 CNC 负责人；当前待${leadLabel}完成组长批，通过后将流转至您审批并加工。`;
  }
  if (isLead && isChief) {
    return `您是「${payload.teamName}」审核组长兼全队采购负责人，请前往完成组长初审并跟进采购审批。`;
  }
  if (isLead) {
    return `您是「${payload.teamName}」审核组长，请前往「我的待办」完成初审。`;
  }
  const leadLabel = payload.leadNames || '本组组长';
  return `您是全队采购负责人；当前待${leadLabel}完成初审，初审通过后将流转至您审批。`;
}

function channelDisplayText(channel) {
  if (channel === 'agency') return '走公司代理';
  if (channel === 'public_account') return '走公账（审批后需提供发票）';
  return '';
}

function channelShortTag(channel) {
  if (channel === 'agency') return '走公司代理';
  if (channel === 'public_account') return '走公账';
  return '';
}

function formatBudgetText(payload) {
  if (payload.totalCents === 0 && payload.unpricedCount === payload.itemCount) {
    return '待核价';
  }
  if (payload.unpricedCount > 0) {
    return `${formatYuan(payload.totalCents)}（另有 ${payload.unpricedCount} 项待核价）`;
  }
  return formatYuan(payload.totalCents);
}

function buildPlainText(payload) {
  const roles = new Set(payload.roles || []);
  const isLead = roles.has('lead');
  const isCnc = payload.requestKind === 'cnc';
  const isCncApprovedPhase = payload.notifyPhase === 'cnc_lead_approved' || payload.submitKind === 'cnc_lead_approved';
  const heading = isCncApprovedPhase
    ? `【待 CNC 负责人审批】${payload.title}`
    : isCnc
      ? (payload.submitKind === 'revision'
        ? `【CNC 修订单提交】${payload.title}`
        : payload.submitKind === 'resubmit' || payload.supersededTitle
          ? `【CNC 加工单修改重提】${payload.title}`
          : `【新 CNC 加工单提交】${payload.title}`)
      : (payload.submitKind === 'revision'
        ? `【采购修订单提交】${payload.title}`
        : payload.submitKind === 'resubmit' || payload.supersededTitle
          ? `【采购单修改重提】${payload.title}`
          : `【新采购单提交】${payload.title}`);
  const applicantLine = payload.actorId && payload.actorId !== payload.applicantId && payload.actorName && !isCncApprovedPhase
    ? `${payload.applicantName}（由 ${payload.actorName} 代提交）`
    : payload.applicantName;
  const itemLines = (payload.items || []).map((it, idx) => {
    const tag = [it.category, it.spec].filter(Boolean).join(' · ');
    return `  ${idx + 1}. ${it.name}${tag ? `（${tag}）` : ''} × ${it.quantity}${it.unit || ''}`;
  });
  if (payload.itemCount > itemLines.length) {
    itemLines.push(`  …等共 ${payload.itemCount} 项${isCnc ? '零件' : '物料'}`);
  }
  const channelLine = !isCnc && channelDisplayText(payload.procurementChannel)
    ? [`采购分支：${channelDisplayText(payload.procurementChannel)}`]
    : [];
  const lines = [
    heading,
    `所属车组：${payload.teamName}`,
    `申请人：${applicantLine}`,
    ...channelLine,
    `提交类型：${submitTypeLabel(payload)}`,
    ...(isCnc ? [] : [`预算合计：${formatBudgetText(payload)}`]),
    `${isCnc ? '加工零件明细' : '物料明细'}（共 ${payload.itemCount} 项）：`,
    ...itemLines,
  ];
  if (payload.notes) lines.push(`申请说明：${payload.notes}`);
  if (payload.submitNote) lines.push(`${isCncApprovedPhase ? '组长审批备注' : '提交备注'}：${payload.submitNote}`);
  lines.push(rolePromptText(payload));
  lines.push(`${isLead || isCncApprovedPhase ? '审批链接' : '查看链接'}：${payload.detailUrl}`);
  return lines.join('\n');
}

/**
 * @brief      使用纯文本（plain_text）元素构造飞书交互卡片，彻底规避用户可控字段在 lark_md 下的转义与样式注入风险
 */
export function buildNotificationCard(payload) {
  const roles = new Set(payload.roles || []);
  const isLead = roles.has('lead');
  const isCnc = payload.requestKind === 'cnc';
  const isCncApprovedPhase = payload.notifyPhase === 'cnc_lead_approved' || payload.submitKind === 'cnc_lead_approved';
  const headerTemplate = isCncApprovedPhase
    ? 'indigo'
    : payload.submitKind === 'revision'
      ? 'orange'
      : (payload.submitKind === 'resubmit' || payload.supersededTitle)
        ? 'wathet'
        : isCnc ? 'purple' : 'blue';
  const headerPrefix = isCncApprovedPhase
    ? 'CNC 加工单待审批'
    : isCnc
      ? (payload.submitKind === 'revision'
        ? 'CNC 修订单待审批'
        : (payload.submitKind === 'resubmit' || payload.supersededTitle)
          ? 'CNC 加工单修改重提'
          : (isLead ? '新 CNC 加工单待初审' : '新 CNC 加工单提交通知'))
      : (payload.submitKind === 'revision'
        ? '采购修订单待审批'
        : (payload.submitKind === 'resubmit' || payload.supersededTitle)
          ? '采购单修改重提'
          : (isLead ? '新采购单待初审' : '新采购单提交通知'));
  const applicantLine = payload.actorId && payload.actorId !== payload.applicantId && payload.actorName && !isCncApprovedPhase
    ? `${payload.applicantName}（由 ${payload.actorName} 代提交）`
    : payload.applicantName;

  const itemLines = (payload.items || []).map((it, idx) => {
    const tag = [it.category, it.spec].filter(Boolean).join(' · ');
    return `${idx + 1}. ${it.name}${tag ? `（${tag}）` : ''} × ${it.quantity}${it.unit || ''}`;
  });
  if (payload.itemCount > itemLines.length) {
    itemLines.push(`…等共 ${payload.itemCount} 项${isCnc ? '零件' : '物料'}`);
  }

  const channelLine = !isCnc && channelDisplayText(payload.procurementChannel)
    ? [`采购分支：${channelDisplayText(payload.procurementChannel)}`]
    : [];
  const bodyLines = [
    `${isCnc ? 'CNC 加工单' : '采购单'}：${payload.title}`,
    `所属车组：${payload.teamName}`,
    `申请人：${applicantLine}`,
    ...channelLine,
    `提交类型：${submitTypeLabel(payload)}`,
    ...(isCnc ? [] : [`预算合计：${formatBudgetText(payload)}`]),
    `${isCnc ? '加工零件清单' : '物料清单'}（共 ${payload.itemCount} 项）：\n${itemLines.join('\n')}`,
  ];
  if (payload.notes) bodyLines.push(`申请说明：${payload.notes}`);
  if (payload.submitNote) bodyLines.push(`${isCncApprovedPhase ? '组长审批备注' : '提交备注'}：${payload.submitNote}`);
  bodyLines.push(`处理提示：${rolePromptText(payload)}`);

  const buttonText = isCnc
    ? (isCncApprovedPhase ? '前往审批并安排加工' : isLead ? '前往审批 CNC 单' : '查看 CNC 加工单')
    : (isLead ? '前往审批采购单' : '查看采购单详情');
  const cardChannelTag = !isCnc && channelShortTag(payload.procurementChannel) ? ` · ${channelShortTag(payload.procurementChannel)}` : '';

  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: {
        tag: 'plain_text',
        content: `${headerPrefix} · ${payload.teamName}${cardChannelTag}`.slice(0, 100),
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
              content: buttonText,
            },
            type: 'primary',
            url: payload.detailUrl,
          },
        ],
      },
    ],
  };
}

/**
 * @brief      作废指定采购单尚未送达的旧飞书通知（用于撤回、退回、移入回收站或新一轮重提替代时）
 */
export function cancelPendingNotificationsForRequestTx(requestId, reason = '采购单状态已变更，取消未送达通知。', beforeEventId = null) {
  if (!requestId) return 0;
  if (Number.isSafeInteger(beforeEventId) && beforeEventId > 0) {
    return db.prepare(`
      UPDATE pc_feishu_notifications
      SET status = 'skipped',
          last_error = ?,
          lease_token = NULL,
          lease_until = 0
      WHERE request_id = ?
        AND submit_event_id < ?
        AND status IN ('pending', 'failed')
    `).run(String(reason).slice(0, 500), requestId, beforeEventId).changes;
  }
  return db.prepare(`
    UPDATE pc_feishu_notifications
    SET status = 'skipped',
        last_error = ?,
        lease_token = NULL,
        lease_until = 0
    WHERE request_id = ?
      AND status IN ('pending', 'failed')
  `).run(String(reason).slice(0, 500), requestId).changes;
}

/**
 * @brief      在采购提交写事务内生成本轮组长与采购负责人的通知记录
 */
export function enqueueSubmissionNotificationsTx({
  requestId,
  submitEventId,
  actor,
  submitNote = '',
  supersededTitle = '',
  at = now(),
  skipLeadOnly = false,
}) {
  if (!requestId || !Number.isSafeInteger(submitEventId) || submitEventId < 1) return 0;

  // 若同一采购单此前有未送达的旧提交通知，直接作废以免新旧两轮卡片乱序重复到达。
  cancelPendingNotificationsForRequestTx(requestId, '已被同一采购单的最新提交替代。', submitEventId);

  const reqRow = db.prepare(`
    SELECT r.id, r.title, r.notes, r.request_kind AS requestKind, r.procurement_channel AS procurementChannel, r.team_id AS teamId, t.name AS teamName,
           r.applicant_id AS applicantId,
           COALESCE(NULLIF(u.display_name, ''), u.username) AS applicantName
    FROM pc_requests r
    JOIN pc_teams t ON t.id = r.team_id
    JOIN users u ON u.id = r.applicant_id
    WHERE r.id = ?
  `).get(requestId);
  if (!reqRow) return 0;

  const isCnc = reqRow.requestKind === 'cnc';
  const handlerView = isCnc ? 'pc_effective_cnc_managers' : 'pc_effective_chiefs';

  const recipients = db.prepare(`
    WITH duties(user_id, is_lead, is_handler) AS (
      SELECT user_id, 1, 0 FROM pc_effective_team_leads WHERE team_id = ?
      UNION ALL
      SELECT user_id, 0, 1 FROM ${handlerView}
    )
    SELECT d.user_id AS userId,
           MAX(d.is_lead) AS isLead,
           MAX(d.is_handler) AS isHandler,
           COALESCE(NULLIF(u.display_name, ''), u.username) AS name
    FROM duties d
    JOIN users u ON u.id = d.user_id
    GROUP BY d.user_id
    ORDER BY isLead DESC, isHandler DESC, d.user_id ASC
  `).all(reqRow.teamId);
  if (!recipients.length) return 0;

  const quoteRevParent = db.prepare(`
    SELECT p.id, p.title
    FROM pc_quote_lines l
    JOIN pc_items i ON i.id = l.item_id
    JOIN pc_requests p ON p.id = i.request_id
    WHERE l.revision_id = ?
    LIMIT 1
  `).get(requestId);
  const itemRevParent = !quoteRevParent && db.prepare(`
    SELECT p.id, p.title
    FROM pc_item_returns ir
    JOIN pc_requests p ON p.id = ir.request_id
    WHERE ir.revision_id = ?
    LIMIT 1
  `).get(requestId);
  const revParent = quoteRevParent || itemRevParent || null;

  const resolvedSuperseded = supersededTitle || db.prepare(
    'SELECT title FROM pc_requests WHERE superseded_by_id = ? LIMIT 1'
  ).get(requestId)?.title || '';

  const priorSubmits = db.prepare(
    "SELECT COUNT(*) AS n FROM pc_events WHERE request_id = ? AND action = 'submit' AND id < ?"
  ).get(requestId, submitEventId).n;

  const submitKind = revParent
    ? 'revision'
    : priorSubmits > 0
      ? 'resubmit'
      : 'initial';

  const activeRows = db.prepare(`
    SELECT i.name, i.spec, i.quantity, i.unit, i.unit_price_cents AS unitPriceCents,
           i.kind, i.process, i.category
    FROM pc_items i
    WHERE i.request_id = ? AND ${activeLine}
    ORDER BY i.ordinal
  `).all(requestId);

  let totalCents = 0;
  let unpricedCount = 0;
  for (const row of activeRows) {
    totalCents += Number(row.quantity || 0) * Number(row.unitPriceCents || 0);
    if (!row.unitPriceCents) unpricedCount++;
  }
  const previewItems = activeRows.slice(0, 5).map(row => ({
    name: singleLine(row.name, 80),
    category: itemCategory(row),
    spec: singleLine(row.spec, 36),
    quantity: row.quantity,
    unit: row.unit || '件',
  }));

  const leadNames = recipients.filter(r => r.isLead).map(r => r.name).join('、');
  const detailUrl = new URL(`/procurement/#request/${encodeURIComponent(requestId)}`, origin).href;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO pc_feishu_notifications(
      id, request_id, submit_event_id, recipient_user_id, recipient_roles,
      submit_kind, payload_json, message_text, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `);

  let inserted = 0;
  for (const rec of recipients) {
    if (skipLeadOnly && !rec.isHandler) continue;
    const roles = [
      ...(!skipLeadOnly && rec.isLead ? ['lead'] : []),
      ...(rec.isHandler ? [isCnc ? 'cnc' : 'chief'] : []),
    ];
    if (!roles.length) continue;
    const payload = {
      requestId,
      requestKind: isCnc ? 'cnc' : 'procurement',
      procurementChannel: isCnc ? '' : (reqRow.procurementChannel || ''),
      notifyPhase: 'submit',
      title: singleLine(reqRow.title, 120),
      teamId: reqRow.teamId,
      teamName: reqRow.teamName || '未命名车组',
      applicantId: reqRow.applicantId,
      applicantName: reqRow.applicantName,
      actorId: actor?.id ?? reqRow.applicantId,
      actorName: actor?.name || actor?.username || reqRow.applicantName,
      submitKind,
      parentTitle: revParent ? singleLine(revParent.title, 100) : '',
      supersededTitle: singleLine(resolvedSuperseded, 100),
      notes: truncateMultiline(reqRow.notes, 240),
      submitNote: truncateMultiline(submitNote, 180),
      itemCount: activeRows.length,
      totalCents,
      unpricedCount,
      items: previewItems,
      leadNames,
      roles,
      detailUrl,
    };
    const messageText = buildPlainText(payload);
    const res = insertStmt.run(
      randomUUID(),
      requestId,
      submitEventId,
      rec.userId,
      roles.join(','),
      submitKind,
      JSON.stringify(payload),
      messageText,
      at
    );
    inserted += res.changes;
  }
  return inserted;
}

/**
 * @brief      组长通过 CNC 加工单后，在写事务内向 CNC 负责人写入飞书审批通知
 */
export function enqueueCncLeadApprovedNotificationsTx({
  requestId,
  approveEventId,
  actor,
  approveNote = '',
  at = now(),
}) {
  if (!requestId || !Number.isSafeInteger(approveEventId) || approveEventId < 1) return 0;

  cancelPendingNotificationsForRequestTx(requestId, '组长已审批通过，转为待 CNC 负责人审批通知。', approveEventId);

  const reqRow = db.prepare(`
    SELECT r.id, r.title, r.notes, r.request_kind AS requestKind, r.procurement_channel AS procurementChannel, r.team_id AS teamId, t.name AS teamName,
           r.applicant_id AS applicantId,
           COALESCE(NULLIF(u.display_name, ''), u.username) AS applicantName
    FROM pc_requests r
    JOIN pc_teams t ON t.id = r.team_id
    JOIN users u ON u.id = r.applicant_id
    WHERE r.id = ?
  `).get(requestId);
  if (!reqRow || reqRow.requestKind !== 'cnc') return 0;

  const recipients = db.prepare(`
    SELECT c.user_id AS userId,
           COALESCE(NULLIF(u.display_name, ''), u.username) AS name
    FROM pc_effective_cnc_managers c
    JOIN users u ON u.id = c.user_id
    ORDER BY c.user_id ASC
  `).all();
  if (!recipients.length) return 0;

  const activeRows = db.prepare(`
    SELECT i.name, i.spec, i.quantity, i.unit, i.unit_price_cents AS unitPriceCents,
           i.kind, i.process, i.category
    FROM pc_items i
    WHERE i.request_id = ? AND ${activeLine}
    ORDER BY i.ordinal
  `).all(requestId);

  let totalCents = 0;
  let unpricedCount = 0;
  for (const row of activeRows) {
    totalCents += Number(row.quantity || 0) * Number(row.unitPriceCents || 0);
    if (!row.unitPriceCents) unpricedCount++;
  }
  const previewItems = activeRows.slice(0, 5).map(row => ({
    name: singleLine(row.name, 80),
    category: itemCategory(row),
    spec: singleLine(row.spec, 36),
    quantity: row.quantity,
    unit: row.unit || '件',
  }));

  const detailUrl = new URL(`/procurement/#request/${encodeURIComponent(requestId)}`, origin).href;
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO pc_feishu_notifications(
      id, request_id, submit_event_id, recipient_user_id, recipient_roles,
      submit_kind, payload_json, message_text, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `);

  let inserted = 0;
  for (const rec of recipients) {
    const payload = {
      requestId,
      requestKind: 'cnc',
      notifyPhase: 'cnc_lead_approved',
      title: singleLine(reqRow.title, 120),
      teamId: reqRow.teamId,
      teamName: reqRow.teamName || '未命名车组',
      applicantId: reqRow.applicantId,
      applicantName: reqRow.applicantName,
      actorId: actor?.id ?? null,
      actorName: actor?.name || actor?.username || '',
      leadActorName: actor?.name || actor?.username || '',
      submitKind: 'cnc_lead_approved',
      parentTitle: '',
      supersededTitle: '',
      notes: truncateMultiline(reqRow.notes, 240),
      submitNote: truncateMultiline(approveNote, 180),
      itemCount: activeRows.length,
      totalCents,
      unpricedCount,
      items: previewItems,
      leadNames: '',
      roles: ['cnc'],
      detailUrl,
    };
    const messageText = buildPlainText(payload);
    const res = insertStmt.run(
      randomUUID(),
      requestId,
      approveEventId,
      rec.userId,
      'cnc',
      'cnc_lead_approved',
      JSON.stringify(payload),
      messageText,
      at
    );
    inserted += res.changes;
  }
  return inserted;
}

/**
 * @brief      查询站内账号对应的可信飞书接收标识
 * @note       1. 已从完整目录快照移除（listed=0）且未完成团队身份绑定的预建成员整体排除，不回退旧 ID；
 *             2. 核验租户与准入策略，排除未获准的外租户个人工作台；
 *             3. 优先返回跨同租户应用通用的 union_id；仅对已验证登录的成员回退 open_id。
 */
export function resolveRecipientTargets(userId, { roleLabel = '负责人', kindLabel = '采购通知' } = {}) {
  const row = db.prepare(`
    SELECT
      u.id AS userId,
      f.open_id AS fiOpenId,
      f.tenant_key AS fiTenant,
      w.open_id AS pwOpenId,
      w.tenant_key AS pwTenant,
      d.union_id AS dirUnionId,
      d.tenant_key AS dirTenant,
      d.listed AS dirListed,
      d.pending AS dirPending,
      sf.union_id AS fiUnionId,
      sw.union_id AS pwUnionId,
      EXISTS(SELECT 1 FROM site_administrators sa WHERE sa.user_id = u.id) AS isSuperAdmin
    FROM users u
    LEFT JOIN feishu_identities f ON f.user_id = u.id
    LEFT JOIN personal_workspaces w ON w.user_id = u.id
    LEFT JOIN feishu_directory_members d ON d.user_id = u.id
    LEFT JOIN feishu_login_subjects sf ON sf.tenant_key = f.tenant_key AND sf.open_id = f.open_id
    LEFT JOIN feishu_login_subjects sw ON sw.tenant_key = w.tenant_key AND sw.open_id = w.open_id
    WHERE u.id = ?
  `).get(userId);
  if (!row) return { targets: [], reason: '找不到接收人账号。' };

  // 从完整通讯录移除的成员若无独立管理员豁免，不再接收团队内部明细通知。
  if (row.dirListed === 0 && (!row.fiOpenId || !row.isSuperAdmin)) {
    return { targets: [], reason: `该成员已不在飞书可见通讯录中，跳过${kindLabel}。` };
  }

  const policy = feishuPolicy();
  const tenantAllowed = (tenant, ...openIds) => {
    if (!tenant) return false;
    if (row.fiOpenId && row.fiTenant === tenant) return true;
    const trusted = Boolean(db.prepare('SELECT 1 FROM feishu_trusted_tenants WHERE tenant_key = ?').get(tenant));
    return policy.admits(tenant, trusted, ...openIds.filter(Boolean));
  };

  const targets = [];

  let unionId = '';
  if (row.fiUnionId && tenantAllowed(row.fiTenant, row.fiOpenId)) {
    unionId = row.fiUnionId;
  } else if (row.pwUnionId && row.dirPending !== 1 && tenantAllowed(row.pwTenant, row.pwOpenId)) {
    unionId = row.pwUnionId;
  } else if (row.dirUnionId && row.dirListed === 1 && tenantAllowed(row.dirTenant, row.pwOpenId)) {
    unionId = row.dirUnionId;
  }
  if (unionId) {
    targets.push({ receiveIdType: 'union_id', receiveId: unionId });
  }

  // 仅对已完成真实登录验证的账号提供 open_id 候选（预建未登录账号的 open_id 不用于跨应用盲发）。
  let openId = '';
  if (row.fiOpenId && tenantAllowed(row.fiTenant, row.fiOpenId)) {
    openId = row.fiOpenId;
  } else if (row.pwOpenId && row.dirPending !== 1 && tenantAllowed(row.pwTenant, row.pwOpenId)) {
    openId = row.pwOpenId;
  }
  if (openId) {
    targets.push({ receiveIdType: 'open_id', receiveId: openId });
  }

  if (!targets.length) {
    return { targets: [], reason: `该${roleLabel}账号尚未绑定可投递的团队飞书身份。` };
  }
  return { targets, reason: '' };
}

function parseRateLimitSeconds(headers) {
  const retryAfter = Number(headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter;
  const feishuReset = Number(headers?.get?.('x-ogw-ratelimit-reset'));
  if (Number.isFinite(feishuReset) && feishuReset > 0) return feishuReset;
  return 0;
}

function formatFeishuError(statusCode, bodyValue) {
  const code = bodyValue?.code ?? statusCode;
  if (code === 99991672 || code === 230027) {
    return '飞书应用缺少发消息权限（请在飞书开放平台开通 im:message:send_as_bot 权限并发布版本）。';
  }
  if (code === 230002 || code === 230006 || code === 230017 || code === 10011) {
    return '飞书应用尚未启用机器人能力（请在飞书开放平台开启「机器人」应用能力并发布版本）。';
  }
  if (code === 230013) {
    return '接收人不在当前飞书应用的可见范围内（请在飞书开放平台扩大应用可用性范围）。';
  }
  if (code === 99992364 || INVALID_OPEN_ID_CODES.has(code)) {
    return `接收人飞书身份标识与当前发信应用不匹配或无效（错误码 ${code}）。`;
  }
  if (statusCode === 429 || code === 99991400) {
    return '飞书消息接口触发频率限制，稍后将按限流窗口自动补发。';
  }
  return `飞书消息发送失败（错误码 ${code}）。`;
}

async function sendViaApp(app, target, row, cardContent, signal) {
  for (let tokenTry = 0; tokenTry < 2; tokenTry++) {
    const token = await fetchAppTenantToken(app, signal);
    const timeoutSignal = AbortSignal.timeout(12_000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const url = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=' + encodeURIComponent(target.receiveIdType);
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: combinedSignal,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        receive_id: target.receiveId,
        msg_type: 'interactive',
        content: cardContent,
        uuid: row.id,
      }),
    });
    const value = await response.json().catch(() => ({}));
    if (response.ok && value.code === 0) {
      return {
        ok: true,
        appId: app.appId,
        receiveIdType: target.receiveIdType,
        receiveId: target.receiveId,
        messageId: typeof value.data?.message_id === 'string' ? value.data.message_id : '',
      };
    }
    const code = value.code ?? response.status;
    if ((response.status === 401 || TOKEN_INVALID_CODES.has(code)) && tokenTry === 0) {
      tokenCache.delete(app.appId);
      continue;
    }
    if (response.status === 401 || TOKEN_INVALID_CODES.has(code)) {
      tokenCache.delete(app.appId);
    }
    return {
      ok: false,
      code,
      appFallback: APP_FALLBACK_CODES.has(code),
      invalidOpenId: target.receiveIdType === 'open_id' && INVALID_OPEN_ID_CODES.has(code),
      invalidUnionId: target.receiveIdType === 'union_id' && code === 99992364,
      retryAfterSec: parseRateLimitSeconds(response.headers),
      errorMessage: formatFeishuError(response.status, value),
    };
  }
  return { ok: false, errorMessage: '飞书应用令牌刷新失败。', retryAfterSec: 0 };
}

/**
 * @brief      针对仅具 open_id 的收件人，优先将其排给签发网页登录身份的应用，避免将甲应用的 open_id 盲发给乙应用
 */
function orderAppsForOpenId(apps) {
  return [...apps].sort((a, b) => Number(b.issuesWebOpenId) - Number(a.issuesWebOpenId));
}

/**
 * @brief      将交互卡片按 union_id 优先、open_id 兜底与多应用降级策略投递给目标飞书标识列表
 */
export async function deliverFeishuCardToTargets({ targets, uuid, cardContent, apps, signal }) {
  const unionTarget = targets.find(t => t.receiveIdType === 'union_id') || null;
  const openTarget = targets.find(t => t.receiveIdType === 'open_id') || null;
  const rowRef = { id: uuid };

  let primaryError = '';
  let retryAfterSec = 0;

  if (unionTarget) {
    for (let i = 0; i < apps.length; i++) {
      const app = apps[i];
      try {
        let outcome = await sendViaApp(app, unionTarget, rowRef, cardContent, signal);
        if (!outcome.ok && outcome.invalidUnionId && openTarget && app.issuesWebOpenId) {
          outcome = await sendViaApp(app, openTarget, rowRef, cardContent, signal);
        }
        if (outcome.ok) {
          return { kind: 'sent', ...outcome };
        }
        if (!primaryError) primaryError = outcome.errorMessage;
        if (outcome.retryAfterSec > retryAfterSec) retryAfterSec = outcome.retryAfterSec;
        if (!(outcome.appFallback && i + 1 < apps.length)) {
          break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!primaryError) {
          primaryError = error?.appFallback ? error.message : '飞书消息服务暂不可达，将自动重试。';
        }
        if (!(error?.appFallback && i + 1 < apps.length)) {
          break;
        }
      }
    }
  } else if (openTarget) {
    // 无 union_id 时优先交给签发网页登录 open_id 的应用，仅当报应用权限或跨应用 open_id 不匹配时才尝试其余同租户应用。
    const orderedApps = orderAppsForOpenId(apps);
    for (let i = 0; i < orderedApps.length; i++) {
      const app = orderedApps[i];
      try {
        const outcome = await sendViaApp(app, openTarget, rowRef, cardContent, signal);
        if (outcome.ok) {
          return { kind: 'sent', ...outcome };
        }
        if (!primaryError) primaryError = outcome.errorMessage;
        if (outcome.retryAfterSec > retryAfterSec) retryAfterSec = outcome.retryAfterSec;
        if (!((outcome.appFallback || outcome.invalidOpenId) && i + 1 < orderedApps.length)) {
          break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!primaryError) {
          primaryError = error?.appFallback ? error.message : '飞书消息服务暂不可达，将自动重试。';
        }
        if (!(error?.appFallback && i + 1 < orderedApps.length)) {
          break;
        }
      }
    }
  }

  return {
    kind: 'failed',
    errorMessage: primaryError || '飞书消息发送失败。',
    retryAfterSec,
  };
}

async function deliverSingleNotification(claimedRow, apps, signal) {
  // 重新核对数据库中的当前行与租约（兼容目录预建账号合并后的 recipient_user_id 变更）
  const liveRow = db.prepare(
    'SELECT * FROM pc_feishu_notifications WHERE id = ? AND lease_token = ?'
  ).get(claimedRow.id, claimedRow.lease_token);
  if (!liveRow || liveRow.status === 'sent') {
    return { kind: 'aborted_lease' };
  }

  const reqState = db.prepare(
    'SELECT state, request_kind AS requestKind, team_id AS teamId, trashed_at AS trashedAt FROM pc_requests WHERE id = ?'
  ).get(liveRow.request_id);
  if (!reqState || reqState.trashedAt || reqState.state === 'draft' || reqState.state === 'rejected') {
    return { kind: 'skipped', reason: '申请单已撤回、退回或移入回收站，跳过飞书通知。' };
  }

  const isCnc = reqState.requestKind === 'cnc';
  const isCncApprovedPhase = liveRow.submit_kind === 'cnc_lead_approved';

  if (isCncApprovedPhase) {
    const latestApproveId = db.prepare(
      "SELECT MAX(id) AS id FROM pc_events WHERE request_id = ? AND action = 'approve'"
    ).get(liveRow.request_id)?.id;
    if (latestApproveId && liveRow.submit_event_id < latestApproveId) {
      return { kind: 'skipped', reason: '已被同一 CNC 加工单的后续审批替代，跳过旧通知。' };
    }
    const invalidatedAfter = db.prepare(`
      SELECT 1 FROM pc_events
      WHERE request_id = ? AND id > ?
        AND action IN ('withdraw', 'reject', 'cncReject', 'cncProcessingReject', 'trash', 'superseded')
      LIMIT 1
    `).get(liveRow.request_id, liveRow.submit_event_id);
    if (invalidatedAfter) {
      return { kind: 'skipped', reason: '该 CNC 加工单已撤回或退回，跳过旧通知。' };
    }
  } else {
    // 核对本条通知对应的提交事件是否仍为该采购单的最新有效提交（防止快速撤回又重提时发出上一轮旧卡片）
    const latestSubmitId = db.prepare(
      "SELECT MAX(id) AS id FROM pc_events WHERE request_id = ? AND action = 'submit'"
    ).get(liveRow.request_id)?.id;
    if (latestSubmitId && liveRow.submit_event_id < latestSubmitId) {
      return { kind: 'skipped', reason: '已被同一申请单的后续提交替代，跳过旧通知。' };
    }
    const invalidatedAfter = db.prepare(`
      SELECT 1 FROM pc_events
      WHERE request_id = ? AND id > ?
        AND action IN ('withdraw', 'reject', 'chiefReject', 'orderReject', 'cncReject', 'cncProcessingReject', 'trash', 'superseded')
      LIMIT 1
    `).get(liveRow.request_id, liveRow.submit_event_id);
    if (invalidatedAfter) {
      return { kind: 'skipped', reason: '该轮提交已被撤回或退回，跳过旧通知。' };
    }
  }

  // 外发前实时复核收件人当前职责，撤职后不再投递内部明细
  const stillLead = !isCncApprovedPhase && Boolean(db.prepare(
    'SELECT 1 FROM pc_effective_team_leads WHERE user_id = ? AND team_id = ?'
  ).get(liveRow.recipient_user_id, reqState.teamId));
  const stillHandler = isCnc
    ? Boolean(db.prepare('SELECT 1 FROM pc_effective_cnc_managers WHERE user_id = ?').get(liveRow.recipient_user_id))
    : Boolean(db.prepare('SELECT 1 FROM pc_effective_chiefs WHERE user_id = ?').get(liveRow.recipient_user_id));
  if (!stillLead && !stillHandler) {
    return {
      kind: 'skipped',
      reason: isCnc
        ? '接收人已不再担任该车组组长或 CNC 负责人，跳过通知。'
        : '接收人已不再担任该车组组长或全队采购负责人，跳过通知。',
    };
  }

  const { targets, reason } = resolveRecipientTargets(liveRow.recipient_user_id);
  if (!targets.length) {
    return { kind: 'skipped', reason };
  }

  let payload;
  try {
    payload = JSON.parse(liveRow.payload_json);
  } catch {
    return { kind: 'skipped', reason: '通知内容格式无效。' };
  }
  payload.requestKind = isCnc ? 'cnc' : 'procurement';
  payload.roles = [
    ...(stillLead ? ['lead'] : []),
    ...(stillHandler ? [isCnc ? 'cnc' : 'chief'] : []),
  ];
  const cardContent = JSON.stringify(buildNotificationCard(payload));

  return deliverFeishuCardToTargets({
    targets,
    uuid: liveRow.id,
    cardContent,
    apps,
    signal,
  });
}

/**
 * @brief      每次仅以极短写事务认领单条到期通知并赋予独立 30s 租约，避免整批排队导致后序条目租约提前过期
 */
function claimNextDueNotification(nowMs) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`
      SELECT *
      FROM pc_feishu_notifications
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
        UPDATE pc_feishu_notifications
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
      UPDATE pc_feishu_notifications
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

function notificationCounts() {
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
  for (const row of db.prepare(
    'SELECT status, COUNT(*) AS n FROM pc_feishu_notifications GROUP BY status'
  ).all()) {
    if (Object.hasOwn(counts, row.status)) counts[row.status] = row.n;
  }
  return counts;
}

export function getProcurementNotificationStatus() {
  const counts = notificationCounts();
  const lastError = db.prepare(
    "SELECT last_error FROM pc_feishu_notifications WHERE status = 'failed' AND last_error IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1"
  ).get()?.last_error || null;
  return {
    configured: feishuNotifyConfigured(),
    ...counts,
    ...(lastError ? { lastError } : {}),
  };
}

/**
 * @brief      串行扫描并发送待投递的采购飞书通知
 */
export async function flushProcurementNotifications({ beforeStart = null } = {}) {
  if (shuttingDown) return getProcurementNotificationStatus();
  if (beforeStart) {
    while (activeFlush) {
      await activeFlush.catch(() => {});
    }
    if (shuttingDown) return getProcurementNotificationStatus();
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

        const row = claimNextDueNotification(Date.now());
        if (!row) break;

        const controller = new AbortController();
        currentAbort = controller;
        try {
          const result = await deliverSingleNotification(row, apps, controller.signal);
          if (result.kind === 'aborted_lease') {
            continue;
          }
          if (result.kind === 'sent') {
            const changes = db.prepare(`
              UPDATE pc_feishu_notifications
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
              row.lease_token
            ).changes;
            sent += changes;
          } else if (result.kind === 'skipped') {
            const changes = db.prepare(`
              UPDATE pc_feishu_notifications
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
              UPDATE pc_feishu_notifications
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
              row.lease_token
            ).changes;
            failed += changes;
          }
        } finally {
          if (currentAbort === controller) currentAbort = null;
        }
      }
    } while (flushQueued && !shuttingDown);

    return {
      ...getProcurementNotificationStatus(),
      batchSent: sent,
      batchFailed: failed,
      batchSkipped: skipped,
    };
  })().finally(() => {
    activeFlush = null;
  });

  return activeFlush;
}

/**
 * @brief      在采购写事务成功提交后异步唤醒飞书通知发送器
 */
export function kickProcurementNotifications() {
  if (shuttingDown || !feishuNotifyConfigured()) return;
  queueMicrotask(() => {
    flushProcurementNotifications().catch(error => {
      if (!shuttingDown) console.error('procurement feishu notify:', error.message);
    });
  });
}

/**
 * @brief      串行等待在途任务结束后重置失败记录等待窗口并立即补发
 */
export async function retryProcurementNotifications() {
  return flushProcurementNotifications({
    beforeStart: () => {
      db.prepare(`
        UPDATE pc_feishu_notifications
        SET next_attempt_at = 0,
            attempts = CASE WHEN attempts >= ? THEN ? - 1 ELSE attempts END
        WHERE status IN ('failed', 'pending')
      `).run(MAX_ATTEMPTS, MAX_ATTEMPTS);
    },
  });
}

/**
 * @brief      启动后台定时补发循环，并返回优雅停止函数
 */
export function startProcurementNotifications() {
  shuttingDown = false;
  if (feishuNotifyConfigured()) {
    flushProcurementNotifications().catch(error => {
      if (!shuttingDown) console.error('procurement feishu notify:', error.message);
    });
  }
  const timer = setInterval(() => {
    if (!shuttingDown && feishuNotifyConfigured()) {
      flushProcurementNotifications().catch(error => {
        if (!shuttingDown) console.error('procurement feishu notify:', error.message);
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
