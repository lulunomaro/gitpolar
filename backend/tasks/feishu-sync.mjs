/**
 * @file       feishu-sync.mjs
 * @brief      飞书多维表格/知识库/电子表格/文档立项源配置、字段映射与幂等导入同步（Layer 4）。
 */

import { createHash } from 'node:crypto';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { safeJsonParse } from '../core/json.mjs';
import { hasTable } from '../core/migrations.mjs';
import { runTx } from '../core/tx.mjs';
import {
  dedicatedFeishuLogin,
  feishuConfigured,
  feishuLoginConfigured,
  feishuTenantToken,
} from '../feishu.mjs';
import { createNotification } from '../notifications.mjs';
import { PRIORITY_MAP, addDaysYmd, isValidCalendarDate, shanghaiTodayParts } from './schema.mjs';
import { buildOrgSnapshot } from './access.mjs';
import { logTaskEvent, nextTaskNumber, replaceTaskAssignees } from './workflow.mjs';

function isSafeFeishuWebUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const trimmed = rawUrl.trim();
  if (!URL.canParse(trimmed)) return false;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'feishu.cn' ||
    host.endsWith('.feishu.cn') ||
    host === 'larksuite.com' ||
    host.endsWith('.larksuite.com')
  );
}

function inspectFeishuProjectSourceUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) {
    return {
      ok: false,
      error: '请填写飞书立项链接（支持多维表格、知识库页面、电子表格或飞书文档链接）。',
    };
  }
  if (!URL.canParse(cleaned)) {
    return {
      ok: false,
      error: '飞书立项链接格式无效，请粘贴完整的 https://*.feishu.cn/... 链接。',
    };
  }
  const parsed = new URL(cleaned);
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    !(
      host === 'feishu.cn' ||
      host.endsWith('.feishu.cn') ||
      host === 'larksuite.com' ||
      host.endsWith('.larksuite.com')
    )
  ) {
    return {
      ok: false,
      error: '仅支持飞书官方域名（*.feishu.cn 或 *.larksuite.com）的立项链接。',
    };
  }
  const m = /^\/(base|wiki|docx|docs|sheets)\/([A-Za-z0-9_-]{6,128})(?:\/|$)/.exec(parsed.pathname);
  if (!m) {
    return {
      ok: false,
      error: '未能从链接中识别飞书文档或多维表格标识（支持 /base/、/wiki/、/docx/、/sheets/ 链接）。',
    };
  }
  const rawKind = m[1] === 'docs' ? 'docx' : m[1];
  const token = m[2];
  const rawTable = (parsed.searchParams.get('table') || '').trim();
  const tableId = /^tbl[A-Za-z0-9_-]{3,64}$/.test(rawTable) ? rawTable : '';
  const rawView = (parsed.searchParams.get('view') || '').trim();
  const viewId = /^vew[A-Za-z0-9_-]{3,64}$/.test(rawView) ? rawView : '';
  const rawSheet = (parsed.searchParams.get('sheet') || '').trim();
  const sheetId = /^[A-Za-z0-9_-]{1,64}$/.test(rawSheet) ? rawSheet : '';
  let querySuffix = '';
  if (tableId) {
    querySuffix = `?table=${encodeURIComponent(tableId)}${viewId ? `&view=${encodeURIComponent(viewId)}` : ''}`;
  } else if (sheetId) {
    querySuffix = `?sheet=${encodeURIComponent(sheetId)}`;
  } else if (viewId) {
    querySuffix = `?view=${encodeURIComponent(viewId)}`;
  }
  const cleanUrl = `${parsed.origin}/${m[1]}/${token}${querySuffix}`;
  return {
    ok: true,
    value: { kind: rawKind, token, tableId, viewId, sheetId, cleanUrl },
  };
}

export function parseFeishuProjectSourceUrl(rawUrl) {
  const inspected = inspectFeishuProjectSourceUrl(rawUrl);
  if (!inspected.ok) fail(400, inspected.error);
  return inspected.value;
}

export function getFeishuSyncSummary(org) {
  const envUrl = process.env.FEISHU_PROJECT_SOURCE_URL?.trim() || '';
  const row = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
  const syncedCount = org.admin
    ? db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE external_source = 'feishu_project'").get().n
    : org.visibleTeamIds.length
      ? db
          .prepare(
            `SELECT COUNT(*) AS n FROM tasks WHERE external_source = 'feishu_project' AND team_id IN (${org.visibleTeamIds.map(() => '?').join(',')})`,
          )
          .get(...org.visibleTeamIds).n
      : 0;
  const sourceUrl = row?.source_url || envUrl || '';
  return {
    appConfigured: Boolean(feishuConfigured || feishuLoginConfigured),
    configured: Boolean(sourceUrl),
    sourceUrl: org.admin || org.myLeadTeamIds.length > 0 ? sourceUrl : '',
    sourceKind: row?.source_kind || '',
    tableId: row?.table_id || '',
    defaultTeamId: row?.default_team_id || '',
    lastSyncedAt: row?.last_synced_at || null,
    lastSyncSummary: row?.last_sync_summary || '',
    syncedCount,
  };
}

export function saveFeishuSyncConfig(user, org, input) {
  if (!org.admin) {
    fail(403, '只有管理员可以修改全局飞书立项源配置。');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const rawUrl = String(input.sourceUrl ?? '').trim();
  const defaultTeamId = String(input.defaultTeamId ?? '').trim();
  if (defaultTeamId && !org.teamById.has(defaultTeamId)) {
    fail(404, '默认归属组别不存在。');
  }

  let parsed = { kind: '', token: '', tableId: '', sheetId: '', cleanUrl: '' };
  if (rawUrl) {
    parsed = parseFeishuProjectSourceUrl(rawUrl);
  }
  const explicitTableId = String(input.tableId ?? '').trim();
  if (explicitTableId && !/^[A-Za-z0-9_-]{1,64}$/.test(explicitTableId)) {
    fail(400, '数据表或工作表 ID 格式无效。');
  }
  const finalTableId = explicitTableId || parsed.tableId || parsed.sheetId || '';
  const at = now();
  db.prepare(`
    INSERT INTO task_feishu_sync_settings(
      id, source_url, source_kind, base_token, table_id, doc_token, default_team_id, updated_by, updated_at
    ) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_url = excluded.source_url,
      source_kind = excluded.source_kind,
      base_token = excluded.base_token,
      table_id = excluded.table_id,
      doc_token = excluded.doc_token,
      default_team_id = excluded.default_team_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(
    parsed.cleanUrl,
    parsed.kind,
    parsed.kind === 'base' ? parsed.token : '',
    finalTableId,
    parsed.kind && parsed.kind !== 'base' ? parsed.token : '',
    defaultTeamId,
    user.id,
    at,
  );
  return { ok: true, feishuProjectSync: getFeishuSyncSummary(org) };
}

async function feishuProjectOpenApi(path, method = 'GET', data = undefined) {
  if (!feishuConfigured && !feishuLoginConfigured) {
    fail(503, '服务端尚未配置飞书应用凭据（FEISHU_APP_ID / FEISHU_APP_SECRET）。');
  }
  const candidates = [];
  if (feishuConfigured) candidates.push(false);
  if (dedicatedFeishuLogin && feishuLoginConfigured) candidates.push(true);
  if (!candidates.length && feishuLoginConfigured) candidates.push(true);

  let lastCode = null;
  let lastMsg = '';
  for (const useWebsite of candidates) {
    const token = await feishuTenantToken(useWebsite);
    const response = await fetch('https://open.feishu.cn/open-apis/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const rawBodyText = await response.text();
    const payload = safeJsonParse(rawBodyText, null, 'tasks.feishuOpenApi');
    if (response.ok && payload?.code === 0) {
      return payload.data;
    }
    lastCode = payload?.code ?? response.status;
    lastMsg = payload?.msg || '';
  }

  if (lastCode === 99991672) {
    fail(
      502,
      `飞书应用尚未开通读取该立项文档所需的开放平台权限（错误码 ${lastCode}）。你可在飞书开放平台开通对应权限，或在弹窗中直接粘贴飞书立项表格内容完成同步。`,
    );
  }
  if ([91403, 1254302, 131006, 1770032, 1061004].includes(Number(lastCode))) {
    fail(
      502,
      `gitpolar 飞书应用暂无该立项文档的阅读权限（错误码 ${lastCode}）。请在飞书文档右上角「分享 / 协作 → 添加文档应用」中添加 gitpolar 应用，或在弹窗中直接粘贴立项表格内容同步。`,
    );
  }
  fail(
    502,
    `飞书立项接口请求失败（错误码 ${lastCode}${lastMsg ? `：${lastMsg}` : ''}）。请检查链接有效性与应用文档权限。`,
  );
}

function feishuCellText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          return item.text || item.name || item.en_name || item.title || item.link || '';
        }
        return item == null ? '' : String(item);
      })
      .filter(Boolean)
      .join(
        value.some((v) => v && typeof v === 'object' && ('id' in v || 'name' in v) && !('text' in v))
          ? '、'
          : '',
      )
      .trim();
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.value)) return feishuCellText(value.value);
    return String(value.text || value.name || value.link || '').trim();
  }
  return String(value).trim();
}

function parseFlexibleDateYmd(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e11 ? value : value * 1000;
    const d = shanghaiTodayParts(new Date(ms)).today;
    return isValidCalendarDate(d) ? d : '';
  }
  if (Array.isArray(value) && value.length) {
    return parseFlexibleDateYmd(value[0]);
  }
  if (typeof value === 'object') {
    if (value.value !== undefined) return parseFlexibleDateYmd(value.value);
    if (value.text !== undefined) return parseFlexibleDateYmd(value.text);
  }
  const s = String(value).trim();
  if (!s) return '';
  if (/^\d{10,13}$/.test(s)) {
    return parseFlexibleDateYmd(Number(s));
  }
  const full = /(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})/.exec(s);
  if (full) {
    const ymd = `${full[1]}-${String(Number(full[2])).padStart(2, '0')}-${String(Number(full[3])).padStart(2, '0')}`;
    return isValidCalendarDate(ymd) ? ymd : '';
  }
  return '';
}

function clampAddDaysYmd(baseYmd, deltaDays) {
  const res = addDaysYmd(baseYmd, deltaDays);
  if (res > '2100-12-31') return '2100-12-31';
  if (res < '2000-01-01') return '2000-01-01';
  return res;
}

function mapPriorityKeyword(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return 'medium';
  // 先匹配“不紧急/非紧急”等否定词，防止子串“紧急”误判为 urgent
  if (/不紧急|非紧急|不急|p3|c级|低|延后|次要|low/.test(text)) return 'low';
  if (/p0|s级|紧急|特急|urgent|critical|最高/.test(text)) return 'urgent';
  if (/p1|a级|高|重点|核心|high|重要/.test(text)) return 'high';
  if (/一般|普通|常规|p2|b级|中|medium|normal/.test(text)) return 'medium';
  return 'medium';
}

function mapStatusKeyword(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return 'open';
  if (/作废|已取消|取消|废弃|归档删除|cancelled|canceled/.test(text)) return 'skip';
  if (/驳回|未通过|不通过|打回|已拒绝|rejected/.test(text)) return 'rejected';
  if (/待审|待审批|审批中|审核中|立项申请|待立项|pending[\s_-]*review/.test(text)) {
    return 'pending_review';
  }
  // 先匹配所有“未/待/进行中”否定与未完结状态，防止被子串“完成/结项”误判为已完成
  if (
    /未完成|未结项|待结项|待完成|未验收|待验收|进行中|研发中|推进中|执行中|开发中|测试中|联调中|已立项|立项通过|未开始|待开始|in[\s_-]*progress|open|todo|doing/.test(
      text,
    )
  ) {
    return 'open';
  }
  if (
    /^(?:已结项|已完成|结项完成|已上线|已交付|已验收|完成|结项|done|completed|100%)$|已结项|已完成|已验收|已交付/.test(
      text,
    )
  ) {
    return 'completed';
  }
  return 'open';
}

function extractBitableAssignees(cellValue) {
  const tokens = [];
  const walk = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) walk(item);
      return;
    }
    if (typeof val === 'object') {
      if (Array.isArray(val.users)) {
        walk(val.users);
        return;
      }
      if (Array.isArray(val.value)) {
        walk(val.value);
        return;
      }
      const id = typeof val.id === 'string' ? val.id.trim() : '';
      const name =
        typeof val.name === 'string'
          ? val.name.trim()
          : typeof val.text === 'string'
            ? val.text.trim()
            : '';
      if (id || name) tokens.push({ id, name });
      return;
    }
    if (typeof val === 'string') {
      for (const part of val
        .split(/[,，、;；/\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)) {
        tokens.push({ id: '', name: part });
      }
    }
  };
  walk(cellValue);
  return tokens;
}

function detectFieldMapping(fieldNames, primaryFieldName = '') {
  const pick = (patterns) => {
    for (const pat of patterns) {
      const hit = fieldNames.find((name) => pat.test(name));
      if (hit) return hit;
    }
    return '';
  };
  const idField = pick([
    /^(?:立项编号|项目编号|课题编号|任务编号|立项id|项目id|编号|序号)$/i,
    /立项编号|项目编号|课题编号|唯一编号/,
  ]);
  const titleField =
    pick([
      /^(?:立项名称|项目名称|课题名称|任务名称|立项标题|任务描述|工作内容|分工内容|事项描述|任务内容|研发项目|项目|标题|事项|名称)$/,
      /立项名称|项目名称|课题名称|任务名称|立项题目|项目标题|任务描述|事项描述|分工内容|工作内容/,
    ]) ||
    (primaryFieldName && fieldNames.includes(primaryFieldName) ? primaryFieldName : '') ||
    pick([/名称|标题|事项|课题|项目/]) ||
    fieldNames.find((n) => n !== idField) ||
    fieldNames[0] ||
    '';

  const teamField = pick([
    /^(?:所属组别|负责组别|组别|车组|部门|所属部门|负责组|小组)$/,
    /组别|车组|部门|负责组/,
  ]);
  const ownerField = pick([
    /^(?:项目负责人|立项负责人|负责人|立项人|主负责人|执行人)$/,
    /负责人|立项人|牵头人|组长/,
  ]);
  const membersField = pick([
    /^(?:项目成员|参与成员|参与人|协助人|成员|组员|执行人员)$/,
    /成员|参与人|执行人|协作人/,
  ]);
  const startField = pick([
    /^(?:立项日期|立项时间|开始日期|开始时间|启动时间|起始日期|计划开始)$/,
    /立项日期|立项时间|开始|启动|起始/,
  ]);
  const dueField = pick([
    /^(?:结项日期|结项时间|截止日期|截止时间|计划完成时间|预计完成时间|验收日期|验收时间|结束日期|ddl)$/i,
    /结项|截止|完成时间|结束|验收|ddl/i,
  ]);
  const priorityField = pick([/优先级|重要程度|紧急程度|等级|级别/]);
  const statusField = pick([/^(?:立项状态|项目状态|当前状态|状态|进度|阶段)$/, /状态|进度|阶段/]);
  const urlField = pick([/链接|文档|详情链接|立项书|方案链接|url/i]);
  const reservedFields = new Set(
    [
      idField,
      titleField,
      teamField,
      ownerField,
      membersField,
      startField,
      dueField,
      priorityField,
      statusField,
      urlField,
    ].filter(Boolean),
  );
  const descRank = (name) => {
    if (/状态备注/.test(name)) return 0;
    if (/完成度|评估/.test(name)) return 1;
    if (/风险/.test(name)) return 2;
    if (/简介|说明|背景|目标|内容|详情|方案|描述/.test(name)) return 3;
    if (/验收标准|交付物/.test(name)) return 4;
    if (/备注/.test(name)) return 5;
    if (/文本/.test(name)) return 6;
    return 7;
  };
  const descFields = fieldNames
    .filter(
      (name) =>
        !reservedFields.has(name) &&
        /简介|说明|背景|目标|内容|详情|验收标准|交付物|备注|状态备注|描述|方案|风险|完成度|评估|文本/.test(
          name,
        ),
    )
    .sort((a, b) => descRank(a) - descRank(b) || a.localeCompare(b, 'zh-CN'));

  return {
    idField,
    titleField,
    teamField,
    ownerField,
    membersField,
    startField,
    dueField,
    priorityField,
    statusField,
    descFields,
    urlField,
  };
}

function normalizeRecordsWithHeader(records, fieldNames, idPrefix, sourceUrl, primaryFieldName = '') {
  const map = detectFieldMapping(fieldNames, primaryFieldName);
  if (!map.titleField) return [];
  const items = [];
  const seenExternalIds = new Set();
  const sourceScope = sourceUrl
    ? createHash('sha256').update(sourceUrl).digest('hex').slice(0, 10)
    : 'local';

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const fields = rec.fields && typeof rec.fields === 'object' ? rec.fields : rec;
    const title = feishuCellText(fields[map.titleField]).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!title) continue;

    const rawStatusCell = map.statusField ? feishuCellText(fields[map.statusField]) : '';
    const hasStatus = Boolean(rawStatusCell);
    const status = hasStatus ? mapStatusKeyword(rawStatusCell) : 'open';
    if (status === 'skip') continue;

    const descParts = [];
    for (const df of map.descFields) {
      const val = feishuCellText(fields[df]);
      if (val) {
        const label = /^文本(?:\s*\d+)?$/.test(df) ? '补充说明' : df;
        descParts.push(`【${label}】${val}`);
      }
    }
    let itemUrl = sourceUrl || '';
    if (map.urlField) {
      const rawFieldVal = fields[map.urlField];
      const extractedLink =
        rawFieldVal && typeof rawFieldVal === 'object' && !Array.isArray(rawFieldVal) && rawFieldVal.link
          ? String(rawFieldVal.link).trim()
          : feishuCellText(rawFieldVal);
      if (isSafeFeishuWebUrl(extractedLink)) itemUrl = extractedLink;
    }

    const assignees = [
      ...(map.ownerField ? extractBitableAssignees(fields[map.ownerField]) : []),
      ...(map.membersField && map.membersField !== map.ownerField
        ? extractBitableAssignees(fields[map.membersField])
        : []),
    ];

    const rawStartVal = map.startField ? fields[map.startField] : '';
    const rawDueVal = map.dueField ? fields[map.dueField] : '';
    const rawStartText = feishuCellText(rawStartVal);
    const rawDueText = feishuCellText(rawDueVal);
    const startDate = rawStartText ? parseFlexibleDateYmd(rawStartVal) : '';
    const dueDate = rawDueText ? parseFlexibleDateYmd(rawDueVal) : '';
    if (rawStartText && !startDate) {
      fail(400, `立项「${title}」的开始日期格式无效（${rawStartText}）。`);
    }
    if (rawDueText && !dueDate) {
      fail(400, `立项「${title}」的截止日期格式无效（${rawDueText}）。`);
    }
    if (startDate && dueDate && startDate > dueDate) {
      fail(400, `立项「${title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
    }

    const priority = map.priorityField
      ? mapPriorityKeyword(feishuCellText(fields[map.priorityField]))
      : 'medium';
    const teamText = map.teamField ? feishuCellText(fields[map.teamField]) : '';
    const explicitRowCode = map.idField ? feishuCellText(fields[map.idField]) : '';

    const recId = rec.record_id
      ? `${idPrefix}:${rec.record_id}`
      : `${idPrefix}:${sourceScope}:${createHash('sha256')
          .update(explicitRowCode ? `code:${explicitRowCode}` : `${teamText.toLowerCase()}|${title.toLowerCase()}`)
          .digest('hex')
          .slice(0, 20)}`;

    if (seenExternalIds.has(recId)) {
      fail(400, `立项表中存在重复的立项记录「${title}」，请补充立项编号或调整重名项后再同步。`);
    }
    seenExternalIds.add(recId);

    items.push({
      externalId: recId,
      externalUrl: isSafeFeishuWebUrl(itemUrl) ? itemUrl : '',
      title,
      description: descParts.join('\n\n').slice(0, 6000),
      teamText,
      assignees,
      startDate,
      dueDate,
      priority,
      status,
      hasStatus,
    });
  }
  return items;
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      inQuotes = true;
      cell = '';
      continue;
    }
    if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

export function parsePastedFeishuTable(rawText, sourceUrl = '') {
  const text = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!text) return [];
  const firstPhysicalLine = text.split('\n')[0] || '';

  let rows;
  if (firstPhysicalLine.includes('\t')) {
    rows = parseDelimitedRows(text, '\t');
  } else if (firstPhysicalLine.includes('|')) {
    rows = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) =>
        line
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((cell) => cell.trim()),
      )
      .filter((cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c)));
  } else if (firstPhysicalLine.includes(',')) {
    rows = parseDelimitedRows(text, ',');
  } else {
    fail(400, '粘贴的立项表格需包含制表符（Tab）、竖线（|）或逗号分隔的表头列与数据行。');
  }

  if (rows.length < 2) {
    fail(400, '粘贴的立项表格至少需要包含表头行和 1 行数据。');
  }
  const headers = rows[0].map((h, idx) => h || `列${idx + 1}`);
  const recordObjs = rows.slice(1).map((cells) => ({
    fields: Object.fromEntries(headers.map((h, idx) => [h, cells[idx] ?? ''])),
  }));
  return normalizeRecordsWithHeader(recordObjs, headers, 'paste', sourceUrl);
}

async function fetchRemoteFeishuProjects(parsedSource, overrideTableId = '') {
  let kind = parsedSource.kind;
  let objToken = parsedSource.token;
  let tableId = overrideTableId || parsedSource.tableId || parsedSource.sheetId || '';

  if (kind === 'wiki') {
    const nodeData = await feishuProjectOpenApi(
      `wiki/v2/spaces/get_node?token=${encodeURIComponent(objToken)}`,
    );
    const node = nodeData?.node;
    if (!node?.obj_token) fail(502, '飞书知识库未返回立项页面节点信息。');
    objToken = node.obj_token;
    if (node.obj_type === 'bitable') kind = 'base';
    else if (node.obj_type === 'docx' || node.obj_type === 'doc') kind = 'docx';
    else if (node.obj_type === 'sheet') kind = 'sheets';
    else fail(400, `暂不支持该飞书知识库节点类型（${node.obj_type}），请提供多维表格或飞书文档链接。`);
  }

  if (kind === 'base') {
    if (!tableId) {
      const tablesData = await feishuProjectOpenApi(
        `bitable/v1/apps/${encodeURIComponent(objToken)}/tables?page_size=50`,
      );
      const tableList = Array.isArray(tablesData?.items) ? tablesData.items : [];
      if (!tableList.length) fail(404, '该飞书多维表格中没有任何数据表。');
      const preferred =
        tableList.find((t) => /立项|项目|课题|研发|任务|分工/.test(t.name || '')) || tableList[0];
      tableId = preferred.table_id;
    }

    const fieldNames = [];
    let primaryFieldName = '';
    const seenFieldNames = new Set();
    const seenFieldTokens = new Set();
    let fieldPageToken = '';
    do {
      const fqs = new URLSearchParams({ page_size: '100' });
      if (fieldPageToken) fqs.set('page_token', fieldPageToken);
      const fieldsData = await feishuProjectOpenApi(
        `bitable/v1/apps/${encodeURIComponent(objToken)}/tables/${encodeURIComponent(tableId)}/fields?${fqs}`,
      );
      for (const f of fieldsData?.items || []) {
        if (f?.is_primary && f?.field_name && !primaryFieldName) {
          primaryFieldName = f.field_name;
        }
        if (f?.field_name && !seenFieldNames.has(f.field_name)) {
          seenFieldNames.add(f.field_name);
          fieldNames.push(f.field_name);
        }
      }
      fieldPageToken = fieldsData?.has_more ? fieldsData.page_token || '' : '';
      if (fieldPageToken && seenFieldTokens.has(fieldPageToken)) break;
      if (fieldPageToken) seenFieldTokens.add(fieldPageToken);
    } while (fieldPageToken);

    const records = [];
    const seenTokens = new Set();
    let pageToken = '';
    do {
      const qs = new URLSearchParams({ page_size: '500', user_id_type: 'union_id' });
      if (pageToken) qs.set('page_token', pageToken);
      const page = await feishuProjectOpenApi(
        `bitable/v1/apps/${encodeURIComponent(objToken)}/tables/${encodeURIComponent(tableId)}/records/search?${qs}`,
        'POST',
        {},
      );
      if (Array.isArray(page?.items)) records.push(...page.items);
      pageToken = page?.has_more ? page.page_token || '' : '';
      if (pageToken && seenTokens.has(pageToken)) break;
      if (pageToken) seenTokens.add(pageToken);
    } while (pageToken);

    for (const r of records) {
      for (const k of Object.keys(r.fields || {})) {
        if (!seenFieldNames.has(k)) {
          seenFieldNames.add(k);
          fieldNames.push(k);
        }
      }
    }
    return {
      resolvedTableId: tableId,
      items: normalizeRecordsWithHeader(
        records,
        fieldNames,
        `bitable:${objToken}:${tableId}`,
        parsedSource.cleanUrl,
        primaryFieldName,
      ),
    };
  }

  if (kind === 'docx') {
    const rawData = await feishuProjectOpenApi(
      `docx/v1/documents/${encodeURIComponent(objToken)}/raw_content`,
    );
    const content = String(rawData?.content || '').trim();
    if (!content) return { resolvedTableId: '', items: [] };
    const tableLines = content.split('\n').filter((l) => l.includes('|') || l.includes('\t'));
    if (tableLines.length >= 2) {
      const headersAndRows = parsePastedFeishuTable(tableLines.join('\n'), parsedSource.cleanUrl);
      return {
        resolvedTableId: '',
        items: headersAndRows.map((it) => ({
          ...it,
          externalId: it.externalId.replace(/^paste:/, `docx:${objToken}:`),
        })),
      };
    }
    const bulletItems = [];
    const seenBulletIds = new Set();
    for (const line of content.split('\n')) {
      const cleaned = line.replace(/^[\s*\-•\d.、()（）]+/, '').trim();
      if (cleaned.length >= 3 && cleaned.length <= 140 && !/^#/.test(line.trim())) {
        const extId = `docx:${objToken}:${createHash('sha256').update(cleaned.toLowerCase()).digest('hex').slice(0, 16)}`;
        if (seenBulletIds.has(extId)) continue;
        seenBulletIds.add(extId);
        bulletItems.push({
          externalId: extId,
          externalUrl: parsedSource.cleanUrl,
          title: cleaned,
          description: '同步自飞书立项文档',
          teamText: '',
          assignees: [],
          startDate: '',
          dueDate: '',
          priority: 'medium',
          status: 'open',
          hasStatus: false,
        });
      }
    }
    return { resolvedTableId: '', items: bulletItems };
  }

  if (kind === 'sheets') {
    const meta = await feishuProjectOpenApi(
      `sheets/v3/spreadsheets/${encodeURIComponent(objToken)}/sheets/query`,
    );
    const sheets = Array.isArray(meta?.sheets) ? meta.sheets : [];
    if (!sheets.length) fail(404, '该飞书电子表格中没有任何工作表。');
    let targetSheet = null;
    if (tableId) {
      targetSheet = sheets.find((s) => s.sheet_id === tableId || s.title === tableId) || null;
      if (!targetSheet) fail(404, `在该飞书电子表格中找不到指定的工作表（${tableId}）。`);
    } else {
      targetSheet = sheets.find((s) => /立项|项目|任务/.test(s.title || '')) || sheets[0];
    }
    const sheetData = await feishuProjectOpenApi(
      `sheets/v2/spreadsheets/${encodeURIComponent(objToken)}/values/${encodeURIComponent(targetSheet.sheet_id)}?valueRenderOption=ToString`,
    );
    const values = sheetData?.valueRange?.values;
    if (!Array.isArray(values) || values.length < 2) {
      return { resolvedTableId: targetSheet.sheet_id, items: [] };
    }
    const headers = values[0].map((h, i) => feishuCellText(h) || `列${i + 1}`);
    const rowObjs = values.slice(1).map((cells) => ({
      fields: Object.fromEntries(headers.map((h, idx) => [h, cells?.[idx] ?? ''])),
    }));
    return {
      resolvedTableId: targetSheet.sheet_id,
      items: normalizeRecordsWithHeader(
        rowObjs,
        headers,
        `sheet:${objToken}:${targetSheet.sheet_id}`,
        parsedSource.cleanUrl,
      ),
    };
  }

  fail(400, '不支持的飞书立项源类型。');
}

function buildFeishuUserLookup(org) {
  const byUnionId = new Map();
  const byOpenId = new Map();
  const byName = new Map();
  const byUsername = new Map();

  for (const m of org.memberById.values()) {
    byUsername.set(m.username.toLowerCase(), m.id);
    if (m.name) {
      const key = m.name.trim().toLowerCase();
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(m.id);
    }
  }
  if (hasTable('feishu_directory_members')) {
    for (const r of db
      .prepare('SELECT union_id AS unionId, user_id AS userId FROM feishu_directory_members WHERE listed = 1')
      .all()) {
      if (r.unionId) byUnionId.set(r.unionId, r.userId);
    }
  }
  if (hasTable('feishu_identities')) {
    for (const r of db.prepare('SELECT open_id AS openId, user_id AS userId FROM feishu_identities').all()) {
      if (r.openId) byOpenId.set(r.openId, r.userId);
    }
  }
  if (hasTable('personal_workspaces')) {
    for (const r of db
      .prepare('SELECT open_id AS openId, user_id AS userId FROM personal_workspaces')
      .all()) {
      if (r.openId && !byOpenId.has(r.openId)) byOpenId.set(r.openId, r.userId);
    }
  }
  if (hasTable('feishu_login_subjects')) {
    for (const r of db
      .prepare('SELECT union_id AS unionId, open_id AS openId FROM feishu_login_subjects')
      .all()) {
      if (r.unionId && !byUnionId.has(r.unionId) && byOpenId.has(r.openId)) {
        byUnionId.set(r.unionId, byOpenId.get(r.openId));
      }
    }
  }
  return { byUnionId, byOpenId, byName, byUsername };
}

function matchPersonToUserId(person, lookup, org, preferredTeamSet = null) {
  if (person.userId && org.memberById.has(person.userId)) return person.userId;
  if (person.id) {
    const byId = lookup.byUnionId.get(person.id) || lookup.byOpenId.get(person.id);
    if (byId && org.memberById.has(byId)) return byId;
  }
  if (person.name) {
    const lower = person.name.toLowerCase();
    const exactUsername = lookup.byUsername.get(lower);
    if (exactUsername && org.memberById.has(exactUsername)) return exactUsername;
    const candidates = (lookup.byName.get(lower) || []).filter((uid) => org.memberById.has(uid));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      if (preferredTeamSet) {
        const inTeam = candidates.filter((uid) => preferredTeamSet.has(uid));
        if (inTeam.length === 1) return inTeam[0];
      }
      // 若同名候选人中仅 1 人具有有效组别归属（其余为无部门预建或个人空间账号），优先命中该正式组员
      const withTeam = candidates.filter((uid) => (org.memberTeamsByUser.get(uid)?.size || 0) > 0);
      if (withTeam.length === 1) return withTeam[0];
    }
  }
  return null;
}

function resolveExplicitTeamId(org, rawTeamText) {
  const cleaned = String(rawTeamText || '').trim();
  if (!cleaned) return '';
  if (org.teamById.has(cleaned)) return cleaned;
  if (org.teamByName.has(cleaned)) return org.teamByName.get(cleaned);
  for (const team of org.teams) {
    const core = team.name.replace(/组$/, '');
    if (core && (cleaned.includes(team.name) || cleaned.includes(core))) {
      return team.id;
    }
  }
  return '';
}

function resolveTeamFromProjectText(org, rawTeamText, matchedAssigneeIds, defaultTeamId, itemTitle = '') {
  const explicit = resolveExplicitTeamId(org, rawTeamText);
  if (explicit) return explicit;
  for (const uid of matchedAssigneeIds) {
    const uTeams = org.sortTeamIds(org.memberTeamsByUser.get(uid) || new Set());
    if (uTeams.length) return uTeams[0];
  }
  if (itemTitle) {
    const titleExplicit = resolveExplicitTeamId(org, itemTitle);
    if (titleExplicit) return titleExplicit;
  }
  if (defaultTeamId && org.teamById.has(defaultTeamId)) return defaultTeamId;
  if (org.myLeadTeamIds.length) return org.myLeadTeamIds[0];
  if (org.myMemberTeamIds.length) return org.myMemberTeamIds[0];
  if (org.teams.length) return org.teams[0].id;
  fail(400, '系统中暂无可用组别，请先创建或同步组别。');
}

function normalizeDirectImportItems(rawItems, fallbackUrl = '') {
  if (!Array.isArray(rawItems)) {
    fail(400, '待同步的飞书立项列表格式无效。');
  }
  if (!rawItems.length) return [];
  if (rawItems.length > 500) {
    fail(400, '单次最多同步 500 条立项记录。');
  }
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    if (!it || typeof it !== 'object') continue;
    const title = String(it.title ?? it.name ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    if (!title) continue;
    const rawStatus = String(it.status ?? '').trim();
    const hasStatus = Boolean(rawStatus);
    const status = ['open', 'completed', 'pending_review', 'rejected'].includes(rawStatus)
      ? rawStatus
      : hasStatus
        ? mapStatusKeyword(rawStatus)
        : 'open';
    if (status === 'skip') continue;
    const priority = PRIORITY_MAP.has(it.priority) ? it.priority : mapPriorityKeyword(it.priority);

    const rawStart = it.startDate ?? it.start_date ?? '';
    const rawDue = it.dueDate ?? it.due_date ?? it.ddl ?? '';
    const startText = feishuCellText(rawStart);
    const dueText = feishuCellText(rawDue);
    const startDate = startText ? parseFlexibleDateYmd(rawStart) : '';
    const dueDate = dueText ? parseFlexibleDateYmd(rawDue) : '';
    if (startText && !startDate) fail(400, `立项「${title}」的开始日期格式无效。`);
    if (dueText && !dueDate) fail(400, `立项「${title}」的截止日期格式无效。`);
    if (startDate && dueDate && startDate > dueDate) {
      fail(400, `立项「${title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
    }

    const teamText = String(it.teamId ?? it.teamName ?? it.teamText ?? it.team ?? '').trim();
    const assignees = extractBitableAssignees(it.assignees ?? it.owners ?? []);
    if (Array.isArray(it.assigneeIds)) {
      for (const uid of it.assigneeIds) {
        if (Number.isSafeInteger(Number(uid)) && Number(uid) > 0) {
          assignees.push({ userId: Number(uid), id: '', name: '' });
        }
      }
    }
    const extUrl = isSafeFeishuWebUrl(it.externalUrl || fallbackUrl)
      ? (it.externalUrl || fallbackUrl).trim()
      : '';
    const extId = String(
      it.externalId ||
        `import:${createHash('sha256').update(`${teamText.toLowerCase()}|${title.toLowerCase()}`).digest('hex').slice(0, 20)}`,
    )
      .trim()
      .slice(0, 180);
    if (seenIds.has(extId)) {
      fail(400, `同步批次中存在重复的立项标识「${title}」。`);
    }
    seenIds.add(extId);

    out.push({
      externalId: extId,
      externalUrl: extUrl,
      title,
      description: String(it.description ?? '')
        .replace(/\r\n/g, '\n')
        .trim()
        .slice(0, 6000),
      teamText,
      assignees,
      startDate,
      dueDate,
      priority,
      status,
      hasStatus,
    });
  }
  return out;
}

export async function syncFeishuProjects(user, dynamicTeamIds, input) {
  const initialOrg = buildOrgSnapshot(user, dynamicTeamIds, false);
  if (!initialOrg.admin && !initialOrg.myLeadTeamIds.length) {
    fail(403, '只有管理员或组长可以同步飞书立项任务。');
  }
  const payload = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const settingsRow = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
  const configuredSourceUrl =
    settingsRow?.source_url || process.env.FEISHU_PROJECT_SOURCE_URL?.trim() || '';
  const configuredTableId = settingsRow?.table_id || '';

  const requestedDefaultTeamId = String(
    payload.defaultTeamId !== undefined && payload.defaultTeamId !== ''
      ? payload.defaultTeamId
      : initialOrg.admin
        ? settingsRow?.default_team_id || ''
        : initialOrg.myLeadTeamIds[0] || '',
  ).trim();
  if (requestedDefaultTeamId) {
    if (!initialOrg.teamById.has(requestedDefaultTeamId)) fail(404, '默认归属组别不存在。');
    if (!initialOrg.admin && !initialOrg.myLeadTeamSet.has(requestedDefaultTeamId)) {
      fail(403, '组长只能将立项同步到自己负责的组别。');
    }
  }

  const hasDirectItems = Array.isArray(payload.items);
  const hasPastedTable = typeof payload.tsvText === 'string' && payload.tsvText.trim() !== '';
  const explicitSourceUrl = typeof payload.sourceUrl === 'string' ? payload.sourceUrl.trim() : '';
  const explicitTableId = typeof payload.tableId === 'string' ? payload.tableId.trim() : '';

  if (!initialOrg.admin && !hasDirectItems && !hasPastedTable) {
    if (explicitSourceUrl && explicitSourceUrl !== configuredSourceUrl) {
      fail(
        403,
        '组长仅可从管理员已授权配置的飞书立项链接拉取，或直接粘贴本组立项表格内容。',
      );
    }
    if (explicitTableId && explicitTableId !== configuredTableId) {
      fail(403, '组长不能覆盖全局飞书立项数据表 ID。');
    }
  }

  let normalizedItems = [];
  let effectiveUrl = explicitSourceUrl || configuredSourceUrl;
  let resolvedTableId = explicitTableId;
  let parsedSource = null;

  if (hasDirectItems) {
    if (effectiveUrl && isSafeFeishuWebUrl(effectiveUrl)) {
      const inspected = inspectFeishuProjectSourceUrl(effectiveUrl);
      if (inspected.ok) {
        parsedSource = inspected.value;
        effectiveUrl = parsedSource.cleanUrl;
      }
    }
    normalizedItems = normalizeDirectImportItems(payload.items, effectiveUrl);
  } else if (hasPastedTable) {
    if (effectiveUrl && isSafeFeishuWebUrl(effectiveUrl)) {
      const inspected = inspectFeishuProjectSourceUrl(effectiveUrl);
      if (inspected.ok) {
        parsedSource = inspected.value;
        effectiveUrl = parsedSource.cleanUrl;
      }
    }
    normalizedItems = parsePastedFeishuTable(payload.tsvText, effectiveUrl);
  } else {
    if (!effectiveUrl) {
      fail(
        400,
        '尚未配置飞书立项链接。请先由管理员填写飞书立项链接，或在弹窗中直接粘贴立项表格内容。',
      );
    }
    parsedSource = parseFeishuProjectSourceUrl(effectiveUrl);
    effectiveUrl = parsedSource.cleanUrl;
    const inheritedTableId =
      !explicitTableId &&
      !parsedSource.tableId &&
      !parsedSource.sheetId &&
      settingsRow?.source_url === effectiveUrl
        ? settingsRow?.table_id || ''
        : '';
    const tableOverride =
      explicitTableId || parsedSource.tableId || parsedSource.sheetId || inheritedTableId;
    const remote = await fetchRemoteFeishuProjects(parsedSource, tableOverride);
    resolvedTableId = remote.resolvedTableId || tableOverride;
    normalizedItems = remote.items;
  }

  const { today } = shanghaiTodayParts();

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    const lookup = buildFeishuUserLookup(org);
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let skippedCrossTeam = 0;
    const at = now();

    for (const item of normalizedItems) {
      const existing = db
        .prepare("SELECT * FROM tasks WHERE external_source = 'feishu_project' AND external_id = ?")
        .get(item.externalId);

      // 安全边界：非管理员组长绝不能覆盖或迁移已归属其他组别的飞书立项任务
      if (existing && !org.admin && !org.myLeadTeamSet.has(existing.team_id)) {
        skippedCrossTeam++;
        continue;
      }

      const explicitTeamId = resolveExplicitTeamId(org, item.teamText);
      const preferredTeamSet = explicitTeamId ? org.membersByTeam.get(explicitTeamId) || null : null;

      const matchedIds = [];
      const seenUids = new Set();
      for (const person of item.assignees) {
        const uid = matchPersonToUserId(person, lookup, org, preferredTeamSet);
        if (uid && !seenUids.has(uid)) {
          seenUids.add(uid);
          matchedIds.push(uid);
        }
      }

      const teamId = resolveTeamFromProjectText(
        org,
        item.teamText,
        matchedIds,
        requestedDefaultTeamId,
        item.title,
      );
      if (!org.admin && !org.myLeadTeamSet.has(teamId)) {
        skippedCrossTeam++;
        continue;
      }

      // 若刚确定了 teamId 且先前未按组消歧同名人员，再对同名人员按确定后的 teamId 二次消歧
      const teamMembers = org.membersByTeam.get(teamId) || new Set();
      if (!preferredTeamSet && item.assignees.length > matchedIds.length) {
        for (const person of item.assignees) {
          const uid = matchPersonToUserId(person, lookup, org, teamMembers);
          if (uid && !seenUids.has(uid)) {
            seenUids.add(uid);
            matchedIds.push(uid);
          }
        }
      }

      let assigneeIds = org.admin ? matchedIds : matchedIds.filter((uid) => teamMembers.has(uid));
      if (!assigneeIds.length) {
        const teamLeads = org.sortUsers(org.leadsByTeam.get(teamId) || new Set()).map((u) => u.id);
        if (teamLeads.length) assigneeIds = [teamLeads[0]];
        else if (org.admin || teamMembers.has(user.id)) assigneeIds = [user.id];
        else {
          const firstTeamMember = org.sortUsers(teamMembers)[0]?.id;
          if (firstTeamMember) assigneeIds = [firstTeamMember];
        }
      }
      if (!assigneeIds.length) {
        skippedCrossTeam++;
        continue;
      }

      const crossOverride =
        assigneeIds.some((uid) => !teamMembers.has(uid)) ||
        (org.admin && !org.myLeadTeamSet.has(teamId));

      let startDate = item.startDate && isValidCalendarDate(item.startDate) ? item.startDate : '';
      let dueDate = item.dueDate && isValidCalendarDate(item.dueDate) ? item.dueDate : '';
      if (existing) {
        if (!startDate && !dueDate) {
          startDate = existing.start_date || existing.due_date;
          dueDate = existing.due_date;
        } else if (startDate && !dueDate) {
          dueDate = existing.due_date >= startDate ? existing.due_date : clampAddDaysYmd(startDate, 14);
        } else if (!startDate && dueDate) {
          startDate =
            existing.start_date && existing.start_date <= dueDate
              ? existing.start_date
              : today <= dueDate
                ? today
                : dueDate;
        }
      } else {
        if (startDate && !dueDate) dueDate = clampAddDaysYmd(startDate, 14);
        if (!startDate && dueDate) startDate = today <= dueDate ? today : dueDate;
        if (!startDate && !dueDate) {
          startDate = today;
          dueDate = clampAddDaysYmd(today, 14);
        }
      }
      if (startDate > dueDate) {
        fail(400, `立项「${item.title}」的开始日期（${startDate}）不能晚于截止日期（${dueDate}）。`);
      }
      const dueTime = existing ? existing.due_time || '23:59' : '23:59';
      const dueAt = `${dueDate}T${dueTime}:00+08:00`;

      if (!existing) {
        const nextNum = nextTaskNumber();
        const initStatus = item.hasStatus ? item.status : 'open';
        const completedBy = initStatus === 'completed' ? user.id : null;
        const completedAt = initStatus === 'completed' ? at : null;
        const res = db
          .prepare(`
            INSERT INTO tasks(
              number, team_id, title, description, priority,
              start_date, due_date, due_time, due_at, source_kind, status,
              creator_id, completed_by, completed_at, admin_override,
              external_source, external_id, external_url, created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?, ?, ?, ?, 'feishu_project', ?, ?, ?, ?)
          `)
          .run(
            nextNum,
            teamId,
            item.title,
            item.description,
            item.priority,
            startDate,
            dueDate,
            dueTime,
            dueAt,
            initStatus,
            user.id,
            completedBy,
            completedAt,
            crossOverride ? 1 : 0,
            item.externalId,
            item.externalUrl || '',
            at,
            at,
          );
        const taskId = Number(res.lastInsertRowid);
        const insertAssignee = db.prepare(
          'INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, ?, ?)',
        );
        for (const uid of assigneeIds) {
          insertAssignee.run(taskId, uid, completedAt, at);
        }
        logTaskEvent(taskId, user.id, 'feishu_synced', '从飞书立项同步创建', at);
        if (initStatus !== 'completed' && assigneeIds.length) {
          createNotification({
            recipients: assigneeIds,
            category: 'task',
            eventType: 'task_assigned',
            title: `你收到新任务 #${nextNum}：${item.title}`,
            body: `飞书立项同步任务 · DDL：${dueDate} ${dueTime}`,
            linkUrl: `/tasks/#task/${nextNum}`,
            actor: user,
            meta: { taskNumber: nextNum, teamId },
            at,
          });
        }
        created++;
      } else {
        const currentAssigneeRows = db
          .prepare(
            'SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id = ? ORDER BY user_id ASC',
          )
          .all(existing.id);
        const currentAssigneeIds = currentAssigneeRows.map((r) => r.userId);
        const sortedNextIds = [...assigneeIds].sort((a, b) => a - b);
        const sameAssignees =
          currentAssigneeIds.length === sortedNextIds.length &&
          currentAssigneeIds.every((id, idx) => id === sortedNextIds[idx]);

        let nextStatus = item.hasStatus ? item.status : existing.status;
        if (existing.status === 'completed' && nextStatus === 'open') {
          const lastManualState = db
            .prepare(
              "SELECT event FROM task_events WHERE task_id = ? AND event IN ('completed', 'reopened', 'feishu_synced') ORDER BY id DESC LIMIT 1",
            )
            .get(existing.id);
          if (lastManualState?.event === 'completed') {
            nextStatus = 'completed';
          }
        }
        if (!item.hasStatus && !sameAssignees && existing.status === 'completed') {
          const prevDoneSet = new Set(
            currentAssigneeRows.filter((r) => r.completedAt).map((r) => r.userId),
          );
          if (assigneeIds.some((uid) => !prevDoneSet.has(uid))) {
            nextStatus = 'open';
          }
        }

        const sameFields =
          existing.team_id === teamId &&
          existing.title === item.title &&
          existing.description === item.description &&
          existing.priority === item.priority &&
          existing.start_date === startDate &&
          existing.due_date === dueDate &&
          existing.status === nextStatus &&
          existing.external_url === (item.externalUrl || '');

        if (sameFields && sameAssignees) {
          unchanged++;
        } else {
          const nextCompletedBy =
            nextStatus === 'completed' ? existing.completed_by || user.id : null;
          const nextCompletedAt =
            nextStatus === 'completed' ? existing.completed_at || at : null;
          db.prepare(`
            UPDATE tasks
            SET team_id = ?, title = ?, description = ?, priority = ?,
                start_date = ?, due_date = ?, due_time = ?, due_at = ?,
                status = ?, completed_by = ?, completed_at = ?,
                admin_override = ?, external_url = ?, updated_at = ?
            WHERE id = ?
          `).run(
            teamId,
            item.title,
            item.description,
            item.priority,
            startDate,
            dueDate,
            dueTime,
            dueAt,
            nextStatus,
            nextCompletedBy,
            nextCompletedAt,
            crossOverride ? 1 : 0,
            item.externalUrl || '',
            at,
            existing.id,
          );
          if (!sameAssignees) {
            replaceTaskAssignees(
              existing.id,
              assigneeIds,
              existing.status === 'completed' || nextStatus === 'open',
              at,
            );
          }
          if (nextStatus === 'completed') {
            db.prepare(
              'UPDATE task_assignees SET completed_at = COALESCE(completed_at, ?) WHERE task_id = ?',
            ).run(nextCompletedAt, existing.id);
          } else if (existing.status === 'completed' && nextStatus !== 'completed') {
            db.prepare('UPDATE task_assignees SET completed_at = NULL WHERE task_id = ?').run(
              existing.id,
            );
          }
          logTaskEvent(existing.id, user.id, 'feishu_synced', '从飞书立项同步更新', at);
          const newlyAdded = assigneeIds.filter((id) => !currentAssigneeIds.includes(id));
          if (newlyAdded.length && nextStatus !== 'completed') {
            createNotification({
              recipients: newlyAdded,
              category: 'task',
              eventType: 'task_assigned',
              title: `你被分配到任务 #${existing.number}：${item.title}`,
              body: `飞书立项同步更新 · DDL：${dueDate} ${dueTime}`,
              linkUrl: `/tasks/#task/${existing.number}`,
              actor: user,
              meta: { taskNumber: existing.number, teamId },
              at,
            });
          }
          updated++;
        }
      }
    }

    const summaryText =
      normalizedItems.length === 0
        ? '飞书立项源当前为空（0 项）'
        : `新增 ${created} 项，更新 ${updated} 项，未变 ${unchanged} 项${skippedCrossTeam ? `，跳过跨组 ${skippedCrossTeam} 项` : ''}`;

    const freshSettings = db.prepare('SELECT * FROM task_feishu_sync_settings WHERE id = 1').get();
    if (org.admin && explicitSourceUrl && parsedSource) {
      db.prepare(`
        INSERT INTO task_feishu_sync_settings(
          id, source_url, source_kind, base_token, table_id, doc_token, default_team_id,
          last_synced_at, last_sync_summary, updated_by, updated_at
        ) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source_url = excluded.source_url,
          source_kind = excluded.source_kind,
          base_token = excluded.base_token,
          table_id = excluded.table_id,
          doc_token = excluded.doc_token,
          default_team_id = CASE WHEN ? <> '' THEN excluded.default_team_id ELSE task_feishu_sync_settings.default_team_id END,
          last_synced_at = excluded.last_synced_at,
          last_sync_summary = excluded.last_sync_summary,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(
        parsedSource.cleanUrl,
        parsedSource.kind,
        parsedSource.kind === 'base' ? parsedSource.token : '',
        resolvedTableId || '',
        parsedSource.kind !== 'base' ? parsedSource.token : '',
        String(payload.defaultTeamId ?? '').trim(),
        at,
        summaryText,
        user.id,
        at,
        String(payload.defaultTeamId ?? '').trim(),
      );
    } else if (freshSettings) {
      db.prepare(`
        UPDATE task_feishu_sync_settings
        SET last_synced_at = ?, last_sync_summary = ?, updated_at = ?
        WHERE id = 1
      `).run(at, summaryText, at);
    } else if (org.admin) {
      db.prepare(`
        INSERT INTO task_feishu_sync_settings(
          id, last_synced_at, last_sync_summary, updated_by, updated_at
        ) VALUES(1, ?, ?, ?, ?)
      `).run(at, summaryText, user.id, at);
    }

    return {
      ok: true,
      created,
      updated,
      unchanged,
      skippedCrossTeam,
      total: normalizedItems.length,
      summary: summaryText,
      feishuProjectSync: getFeishuSyncSummary(org),
    };
  });
}
