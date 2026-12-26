/**
 * @file       service.mjs
 * @brief      在线协作文档领域服务：在线状态 presence、权限判定、Markdown/多维数据表清洗、CRUD 与版本协作动作，导出零流直调 collabDocsService。
 */

import { randomUUID } from 'node:crypto';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import {
  CANONICAL_TEAM_ORDER,
  ensureOrgDutiesInitialized,
  getOrgUserGroupNames,
  leadsOrgTeam,
  syncOrgTeamsFromDirectory,
} from '../org-duties.mjs';
import { selectableRepoGroups, userGroups } from '../repo-groups.mjs';
import { createNotification, getUserDisplayName, parseTextMentions } from '../notifications.mjs';
import {
  COLLAB_DOC_TEMPLATES,
  MAX_CONTENT_CHARS,
  MAX_REVISIONS_PER_DOC,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  PRESENCE_TTL_MS,
  PUBLIC_SPACE_NAME,
  SPACE_CATEGORY_PRESETS,
  VEHICLE_TAG_PRESETS,
  ensureCollabDocsSchema,
} from './schema.mjs';
import { removeCollabImageFiles } from './media.mjs';

ensureOrgDutiesInitialized();
ensureCollabDocsSchema();

/**
 * @brief      统一校验协作文档调用者身份：未登录抛 401，公司代理账号抛 403。
 */
export function assertCollabDocActor(user) {
  if (!user?.id) fail(401, '请先登录后再访问协作文档。');
  if (user.agency) fail(403, '公司代理账号仅可访问采购工作区。');
  return user;
}

function parseDocId(rawDocId) {
  const id = typeof rawDocId === 'number' ? rawDocId : Number(String(rawDocId ?? '').trim());
  if (!Number.isSafeInteger(id) || id < 1) {
    fail(400, '请提供有效的 docId。');
  }
  return id;
}

function toSearchParams(input) {
  if (input instanceof URLSearchParams) return input;
  const out = new URLSearchParams();
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null && v !== '') {
      out.set(k, String(v));
    }
  }
  return out;
}

// 实时协作在线状态（docId -> Map<peerKey, { userId, username, name, color, mode, seenAt }>）
const livePresence = new Map();
const PRESENCE_COLORS = ['#0969da', '#1a7f37', '#8250df', '#bf8700', '#cf222e', '#0e8a74'];

function prunePresence(docId) {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const peers = livePresence.get(docId);
  if (!peers) return [];
  for (const [k, entry] of peers) {
    if (entry.seenAt < cutoff) peers.delete(k);
  }
  if (!peers.size) {
    livePresence.delete(docId);
    return [];
  }
  // 同一用户多标签页合并展示（若任一标签页处于 editing 则显示 editing）
  const byUser = new Map();
  for (const entry of peers.values()) {
    const prev = byUser.get(entry.userId);
    if (!prev || (entry.mode === 'editing' && prev.mode !== 'editing') || entry.seenAt > prev.seenAt) {
      byUser.set(entry.userId, {
        userId: entry.userId,
        username: entry.username,
        name: entry.name,
        color: entry.color,
        mode: prev?.mode === 'editing' ? 'editing' : entry.mode,
      });
    }
  }
  return [...byUser.values()];
}

setInterval(() => {
  for (const docId of livePresence.keys()) prunePresence(docId);
}, 20000).unref();

function listAvailableSpaces() {
  syncOrgTeamsFromDirectory();
  const seen = new Set();
  const ordered = [];
  const add = (raw) => {
    const name = String(raw || '').trim();
    if (!name || name === PUBLIC_SPACE_NAME || seen.has(name)) return;
    seen.add(name);
    ordered.push(name);
  };
  for (const g of CANONICAL_TEAM_ORDER) add(g);
  for (const row of db.prepare("SELECT name FROM pc_teams WHERE id <> '' ORDER BY name").all()) add(row.name);
  for (const g of selectableRepoGroups()) add(g);
  for (const row of db.prepare('SELECT DISTINCT space_name AS name FROM collab_docs ORDER BY space_name').all()) add(row.name);
  ordered.push(PUBLIC_SPACE_NAME);
  return ordered;
}

function resolveUserSpaceNames(user) {
  const set = new Set();
  for (const g of getOrgUserGroupNames(user.id)) {
    if (g) set.add(String(g).trim());
  }
  for (const g of userGroups(user.id)) {
    if (g) set.add(String(g).trim());
  }
  return [...set];
}

function leadsSpace(user, spaceName) {
  if (!user || user.personalOnly || !spaceName || spaceName === PUBLIC_SPACE_NAME) return false;
  const team = db.prepare("SELECT id FROM pc_teams WHERE name = ? AND id <> ''").get(spaceName);
  return Boolean(team && leadsOrgTeam(user, team.id));
}

function canManageDoc(user, row) {
  if (!user || !row) return false;
  if (isFullSiteAdmin(user)) return true;
  if (Number(row.author_id ?? row.authorId) === Number(user.id)) return true;
  return leadsSpace(user, row.space_name ?? row.spaceName);
}

function canEditDoc(user, row) {
  if (!user || !row) return false;
  if (canManageDoc(user, row)) return true;
  const scope = row.edit_scope ?? row.editScope ?? 'team_all';
  if (scope === 'team_all') return true;
  if (scope === 'group_only') {
    const space = row.space_name ?? row.spaceName;
    if (space === PUBLIC_SPACE_NAME) return true;
    const mySpaces = resolveUserSpaceNames(user);
    return mySpaces.includes(space);
  }
  return false;
}

function cleanSingleLine(raw, label, maxLen, required = false) {
  const val = String(raw ?? '').replace(/[\r\n\t\0]+/g, ' ').trim();
  if (required && !val) fail(400, `请填写${label}。`);
  if (val.length > maxLen) fail(400, `${label}最多 ${maxLen} 个字。`);
  return val;
}

function cleanMarkdown(raw) {
  const val = String(raw ?? '').replace(/\0/g, '').replace(/\r\n/g, '\n');
  if (val.length > MAX_CONTENT_CHARS) fail(400, `文档正文最多 ${MAX_CONTENT_CHARS} 个字符。`);
  return val;
}

function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，;；\s]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const t = String(item ?? '').replace(/[\r\n\0]+/g, '').trim().slice(0, 32);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeTableData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { columns: [], rows: [] };
  }
  const rawCols = Array.isArray(raw.columns) ? raw.columns : [];
  if (rawCols.length > MAX_TABLE_COLS) fail(400, `结构化数据表最多支持 ${MAX_TABLE_COLS} 列。`);
  const validColTypes = new Set(['text', 'select', 'number', 'checkbox', 'url']);
  const seenColIds = new Set();
  const columns = [];
  for (let i = 0; i < rawCols.length; i++) {
    const c = rawCols[i];
    if (!c || typeof c !== 'object') continue;
    const name = cleanSingleLine(c.name ?? `字段 ${i + 1}`, '表格列名', 60, true);
    let id = String(c.id || `col_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || `col_${i + 1}`;
    while (seenColIds.has(id)) id = `${id}_${i + 1}`;
    seenColIds.add(id);
    const type = validColTypes.has(c.type) ? c.type : 'text';
    const options = type === 'select' && Array.isArray(c.options)
      ? [...new Set(c.options.map(o => cleanSingleLine(o, '选项', 40, false)).filter(Boolean))].slice(0, 30)
      : [];
    columns.push({ id, name, type, ...(type === 'select' ? { options } : {}) });
  }

  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  if (rawRows.length > MAX_TABLE_ROWS) fail(400, `单张结构化经验表最多 ${MAX_TABLE_ROWS} 行。`);
  const colMap = new Map(columns.map(c => [c.id, c]));
  const seenRowIds = new Set();
  const rows = [];
  for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
    const r = rawRows[rIdx];
    if (!r || typeof r !== 'object') continue;
    let rowId = String(r.id || `row_${rIdx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `row_${rIdx + 1}`;
    while (seenRowIds.has(rowId)) rowId = `${rowId}_${rIdx + 1}`;
    seenRowIds.add(rowId);
    const rawCells = r.cells && typeof r.cells === 'object' ? r.cells : {};
    const cells = {};
    for (const [cid, colDef] of colMap) {
      const v = rawCells[cid];
      if (colDef.type === 'checkbox') {
        cells[cid] = Boolean(v);
      } else {
        cells[cid] = String(v ?? '').replace(/\0/g, '').slice(0, 1000);
      }
    }
    rows.push({ id: rowId, cells });
  }
  return { columns, rows };
}

function parseJsonSafe(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function authorNameSql(alias) {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

function summarizeBody(contentMd, tableData, docType) {
  const plain = String(contentMd || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^>\s*\[![A-Z]+\]\s*/gm, '')
    .replace(/[#>*`~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (docType === 'sheet' && tableData?.columns?.length) {
    const colNames = tableData.columns.slice(0, 4).map(c => c.name).join(' / ');
    const rowCount = tableData.rows?.length || 0;
    const prefix = `结构化表（${rowCount} 条记录 · ${colNames}）`;
    return plain ? `${prefix} · ${plain.slice(0, 110)}` : prefix;
  }
  return plain.slice(0, 140);
}

function validateParentId(parentId, spaceName, selfId = null) {
  if (parentId == null || parentId === '' || parentId === 0) return null;
  const pid = Number(parentId);
  if (!Number.isInteger(pid) || pid < 1) fail(400, '上级文档标识无效。');
  if (selfId != null && pid === selfId) fail(400, '文档不能将自己设为上级目录。');
  const parent = db.prepare('SELECT id, space_name, parent_id FROM collab_docs WHERE id = ?').get(pid);
  if (!parent) fail(404, '找不到所选的上级文档。');
  if (parent.space_name !== spaceName) fail(400, '上级文档必须位于同一空间内。');
  // 防止环形层级并限制最大深度 3 层
  let cur = parent;
  let depth = 1;
  while (cur?.parent_id) {
    if (selfId != null && cur.parent_id === selfId) fail(400, '不能将子文档设为当前文档的上级。');
    depth++;
    if (depth >= 3) fail(400, '文档目录层级最多支持 3 层。');
    cur = db.prepare('SELECT id, parent_id FROM collab_docs WHERE id = ?').get(cur.parent_id);
  }
  return pid;
}

function formatDocDetail(user, id) {
  const row = db.prepare(`
    SELECT d.*,
      au.username AS authorUsername, ${authorNameSql('au')} AS authorName,
      eu.username AS editorUsername, ${authorNameSql('eu')} AS lastEditorName
    FROM collab_docs d
    JOIN users au ON au.id = d.author_id
    JOIN users eu ON eu.id = d.last_editor_id
    WHERE d.id = ?
  `).get(id);
  if (!row) fail(404, '找不到该协作文档。');

  const tableData = parseJsonSafe(row.table_json, { columns: [], rows: [] });
  const tags = parseJsonSafe(row.tags_json, []);
  const revisions = db.prepare(`
    SELECT r.id, r.version, r.title, r.summary, r.created_at AS createdAt,
      u.username AS editorUsername, ${authorNameSql('u')} AS editorName
    FROM collab_doc_revisions r
    JOIN users u ON u.id = r.editor_id
    WHERE r.doc_id = ?
    ORDER BY r.version DESC
    LIMIT 50
  `).all(id);

  const comments = db.prepare(`
    SELECT c.id, c.user_id AS userId, u.username AS authorUsername, ${authorNameSql('u')} AS authorName,
      c.body, c.created_at AS createdAt
    FROM collab_doc_comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.doc_id = ?
    ORDER BY c.id ASC
  `).all(id);

  const children = db.prepare(`
    SELECT id, title, doc_type AS docType, updated_at AS updatedAt
    FROM collab_docs
    WHERE parent_id = ?
    ORDER BY pinned DESC, updated_at DESC, id DESC
  `).all(id);

  const canManage = canManageDoc(user, row);
  const canEdit = canEditDoc(user, row);

  return {
    id: row.id,
    spaceName: row.space_name,
    parentId: row.parent_id || null,
    title: row.title,
    docType: row.doc_type,
    category: row.category,
    vehicleTag: row.vehicle_tag,
    tags: Array.isArray(tags) ? tags : [],
    contentMd: row.content_md,
    tableData,
    editScope: row.edit_scope,
    pinned: Boolean(row.pinned),
    version: row.version,
    authorId: row.author_id,
    authorUsername: row.authorUsername,
    authorName: row.authorName,
    lastEditorId: row.last_editor_id,
    lastEditorUsername: row.editorUsername,
    lastEditorName: row.lastEditorName,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    canEdit,
    canManage,
    canDelete: canManage,
    revisions,
    comments,
    children,
    collaborators: prunePresence(row.id),
  };
}

function listDocsWorkspace(user, params) {
  const spaces = listAvailableSpaces();
  const mySpaces = resolveUserSpaceNames(user);
  const defaultSpace = mySpaces.find(s => spaces.includes(s)) || '机械组';

  const spaceFilter = (params.get('space') || '').trim();
  const categoryFilter = (params.get('category') || '').trim();
  const docTypeFilter = (params.get('docType') || '').trim();
  if (docTypeFilter && !['doc', 'sheet'].includes(docTypeFilter)) fail(400, '文档类型筛选无效。');
  const vehicleFilter = (params.get('vehicleTag') || '').trim();
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();

  const statsRows = db.prepare(`
    SELECT space_name AS spaceName,
      COUNT(*) AS total,
      SUM(CASE WHEN doc_type = 'doc' THEN 1 ELSE 0 END) AS docCount,
      SUM(CASE WHEN doc_type = 'sheet' THEN 1 ELSE 0 END) AS sheetCount
    FROM collab_docs
    GROUP BY space_name
  `).all();
  const statsMap = new Map(statsRows.map(r => [r.spaceName, r]));
  const spaceStats = spaces.map(name => {
    const s = statsMap.get(name);
    return {
      spaceName: name,
      total: Number(s?.total || 0),
      docCount: Number(s?.docCount || 0),
      sheetCount: Number(s?.sheetCount || 0),
    };
  });

  const where = [];
  const args = [];
  if (spaceFilter) {
    where.push('d.space_name = ?');
    args.push(spaceFilter);
  }
  if (categoryFilter) {
    where.push('d.category = ?');
    args.push(categoryFilter);
  }
  if (docTypeFilter) {
    where.push('d.doc_type = ?');
    args.push(docTypeFilter);
  }
  if (vehicleFilter) {
    where.push('d.vehicle_tag = ?');
    args.push(vehicleFilter);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rawDocs = db.prepare(`
    SELECT d.id, d.space_name AS spaceName, d.parent_id AS parentId, d.title, d.doc_type AS docType,
      d.category, d.vehicle_tag AS vehicleTag, d.tags_json AS tagsJson,
      d.content_md AS contentMd, d.table_json AS tableJson,
      d.edit_scope AS editScope, d.pinned, d.version,
      d.author_id AS authorId, au.username AS authorUsername, ${authorNameSql('au')} AS authorName,
      d.last_editor_id AS lastEditorId, ${authorNameSql('eu')} AS lastEditorName,
      d.created_at AS createdAt, d.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM collab_doc_comments c WHERE c.doc_id = d.id) AS commentCount
    FROM collab_docs d
    JOIN users au ON au.id = d.author_id
    JOIN users eu ON eu.id = d.last_editor_id
    ${whereSql}
    ORDER BY d.pinned DESC, d.updated_at DESC, d.id DESC
  `).all(...args);

  let docs = rawDocs.map(r => {
    const tags = parseJsonSafe(r.tagsJson, []);
    const tableData = parseJsonSafe(r.tableJson, { columns: [], rows: [] });
    return {
      id: r.id,
      spaceName: r.spaceName,
      parentId: r.parentId || null,
      title: r.title,
      docType: r.docType,
      category: r.category,
      vehicleTag: r.vehicleTag,
      tags: Array.isArray(tags) ? tags : [],
      excerpt: summarizeBody(r.contentMd, tableData, r.docType),
      rowCount: Array.isArray(tableData?.rows) ? tableData.rows.length : 0,
      editScope: r.editScope,
      pinned: Boolean(r.pinned),
      version: r.version,
      authorId: r.authorId,
      authorUsername: r.authorUsername,
      authorName: r.authorName,
      lastEditorName: r.lastEditorName,
      commentCount: Number(r.commentCount || 0),
      onlineCount: prunePresence(r.id).length,
      canEdit: canEditDoc(user, r),
      canManage: canManageDoc(user, r),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      _searchBody: `${r.contentMd || ''} ${r.tableJson || ''}`,
    };
  });

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    docs = docs.filter(item => {
      const hay = [
        item.title,
        item.spaceName,
        item.category,
        item.vehicleTag,
        item.authorName,
        item.lastEditorName,
        ...item.tags,
        item._searchBody,
      ].join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  for (const item of docs) delete item._searchBody;

  const categoriesBySpace = {};
  for (const sp of spaces) {
    categoriesBySpace[sp] = SPACE_CATEGORY_PRESETS[sp] || [
      '经验总结',
      '技术规范',
      '踩坑复盘',
      '参数台账',
      '其他资料',
    ];
  }

  return {
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      isAdmin: isFullSiteAdmin(user),
      personalOnly: Boolean(user.personalOnly),
    },
    spaces,
    mySpaces,
    defaultSpace,
    categoriesBySpace,
    vehiclePresets: VEHICLE_TAG_PRESETS,
    templates: COLLAB_DOC_TEMPLATES.map(({ id, title, badge, docType, defaultSpace: ds, category, vehicleTag, summary, defaultDocTitle }) => ({
      id, title, badge, docType, defaultSpace: ds, category, vehicleTag, summary, defaultDocTitle,
    })),
    spaceStats,
    docs,
  };
}

function recordRevisionTx(docId, version, editorId, title, contentMd, tableJson, summary, at) {
  db.prepare(`
    INSERT INTO collab_doc_revisions(doc_id, version, editor_id, title, content_md, table_json, summary, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `).run(docId, version, editorId, title, contentMd, tableJson, summary, at);

  db.prepare(`
    DELETE FROM collab_doc_revisions
    WHERE doc_id = ?
      AND id NOT IN (
        SELECT id FROM collab_doc_revisions WHERE doc_id = ? ORDER BY version DESC LIMIT ?
      )
  `).run(docId, docId, MAX_REVISIONS_PER_DOC);
}

function linkUploadedImagesTx(docId, contentMd) {
  const matches = String(contentMd || '').match(/\/api\/collab-docs\/images\/([a-f0-9-]{36})/gi) || [];
  if (!matches.length) return;
  const stmt = db.prepare('UPDATE collab_doc_files SET doc_id = COALESCE(doc_id, ?) WHERE id = ?');
  for (const m of matches) {
    const fileId = m.split('/').pop();
    if (fileId) stmt.run(docId, fileId);
  }
}

function createCollabDoc(user, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');
  const spaces = listAvailableSpaces();
  const tpl = input.templateId ? COLLAB_DOC_TEMPLATES.find(t => t.id === input.templateId) : null;

  const rawSpaceInput = input.spaceName !== undefined ? input.spaceName : input.space;
  const rawSpace = cleanSingleLine(rawSpaceInput || tpl?.defaultSpace || '', '所属空间', 60, false);
  const spaceName = spaces.includes(rawSpace)
    ? rawSpace
    : (resolveUserSpaceNames(user).find(s => spaces.includes(s)) || '机械组');

  const docType = ['doc', 'sheet'].includes(input.docType)
    ? input.docType
    : (tpl?.docType || 'doc');

  const title = cleanSingleLine(
    input.title || tpl?.defaultDocTitle || '',
    '文档标题',
    160,
    true,
  );
  const category = cleanSingleLine(input.category ?? tpl?.category ?? '', '经验分类', 60, false);
  const vehicleTag = cleanSingleLine(input.vehicleTag ?? tpl?.vehicleTag ?? '', '适用车型/机构', 60, false);
  const tags = normalizeTags(input.tags);
  const rawEditScope = input.editScope !== undefined ? input.editScope : input.editPolicy;
  const editScope = ['team_all', 'group_only', 'author_only'].includes(rawEditScope)
    ? rawEditScope
    : 'team_all';
  const rawContent = input.contentMd !== undefined ? input.contentMd : input.content;
  const contentMd = rawContent !== undefined
    ? cleanMarkdown(rawContent)
    : (tpl?.contentMd || '');
  const rawTableData = input.tableData !== undefined ? input.tableData : input.sheetData;
  const tableData = rawTableData !== undefined
    ? normalizeTableData(rawTableData)
    : normalizeTableData(tpl?.tableData || { columns: [], rows: [] });
  const wantPin = Boolean(input.pinned) && (isFullSiteAdmin(user) || leadsSpace(user, spaceName));

  const createdId = runTx(() => {
    const parentId = validateParentId(input.parentId, spaceName, null);
    const at = now();
    const tableJson = JSON.stringify(tableData);
    const res = db.prepare(`
      INSERT INTO collab_docs(
        space_name, parent_id, title, doc_type, category, vehicle_tag, tags_json,
        content_md, table_json, edit_scope, pinned, version, author_id, last_editor_id, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      spaceName,
      parentId,
      title,
      docType,
      category,
      vehicleTag,
      JSON.stringify(tags),
      contentMd,
      tableJson,
      editScope,
      wantPin ? 1 : 0,
      user.id,
      user.id,
      at,
      at,
    );
    const docId = Number(res.lastInsertRowid);
    recordRevisionTx(docId, 1, user.id, title, contentMd, tableJson, tpl ? `基于模板「${tpl.title}」创建` : '创建文档', at);
    linkUploadedImagesTx(docId, contentMd);

    const mentionedIds = parseTextMentions(contentMd).map(u => u.id).filter(uid => uid !== user.id);
    if (mentionedIds.length) {
      createNotification({
        recipients: mentionedIds,
        category: 'mention',
        eventType: 'collab_doc_mention',
        title: `${getUserDisplayName(user)} 在协作文档「${title}」中提及了你`,
        body: summarizeBody(contentMd, tableData, docType) || title,
        linkUrl: `/collab-docs/#doc/${docId}`,
        actor: user,
        meta: { docId, spaceName },
        at,
      });
    }
    return docId;
  });

  return { doc: formatDocDetail(user, createdId) };
}

function updateCollabDoc(user, docId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');

  return runTx(() => {
    const existing = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!existing) fail(404, '找不到该协作文档。');
    if (!canEditDoc(user, existing)) {
      fail(403, '你没有该协作文档的编辑权限。');
    }

    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      Number(input.expectedVersion) !== existing.version
    ) {
      fail(409, `文档已被其他协作成员更新至 v${existing.version}，请先刷新同步最新版本后再保存。`);
    }

    const canManage = canManageDoc(user, existing);
    const spaces = listAvailableSpaces();
    const rawSpaceInput = input.spaceName !== undefined ? input.spaceName : input.space;
    const nextSpace = rawSpaceInput !== undefined && canManage
      ? (spaces.includes(String(rawSpaceInput).trim()) ? String(rawSpaceInput).trim() : existing.space_name)
      : existing.space_name;

    const nextParentId = input.parentId !== undefined
      ? validateParentId(input.parentId, nextSpace, docId)
      : (nextSpace === existing.space_name ? existing.parent_id : null);

    const nextTitle = input.title !== undefined
      ? cleanSingleLine(input.title, '文档标题', 160, true)
      : existing.title;
    const nextCategory = input.category !== undefined
      ? cleanSingleLine(input.category, '经验分类', 60, false)
      : existing.category;
    const nextVehicle = input.vehicleTag !== undefined
      ? cleanSingleLine(input.vehicleTag, '适用车型/机构', 60, false)
      : existing.vehicle_tag;
    const nextTags = input.tags !== undefined
      ? normalizeTags(input.tags)
      : parseJsonSafe(existing.tags_json, []);
    const rawEditScope = input.editScope !== undefined ? input.editScope : input.editPolicy;
    const nextEditScope = rawEditScope !== undefined && canManage && ['team_all', 'group_only', 'author_only'].includes(rawEditScope)
      ? rawEditScope
      : existing.edit_scope;
    const nextPinned = input.pinned !== undefined && (isFullSiteAdmin(user) || leadsSpace(user, nextSpace))
      ? (input.pinned ? 1 : 0)
      : existing.pinned;
    const rawContent = input.contentMd !== undefined ? input.contentMd : input.content;
    const nextContent = rawContent !== undefined
      ? cleanMarkdown(rawContent)
      : existing.content_md;
    const rawTableData = input.tableData !== undefined ? input.tableData : input.sheetData;
    const nextTableJson = rawTableData !== undefined
      ? JSON.stringify(normalizeTableData(rawTableData))
      : existing.table_json;

    const bodyChanged =
      nextTitle !== existing.title ||
      nextContent !== existing.content_md ||
      nextTableJson !== existing.table_json;

    const nextVersion = bodyChanged ? existing.version + 1 : existing.version;
    const at = now();
    const summary = cleanSingleLine(input.summary || '', '修订说明', 140, false) || '协同编辑更新';

    db.prepare(`
      UPDATE collab_docs
      SET space_name = ?,
          parent_id = ?,
          title = ?,
          category = ?,
          vehicle_tag = ?,
          tags_json = ?,
          content_md = ?,
          table_json = ?,
          edit_scope = ?,
          pinned = ?,
          version = ?,
          last_editor_id = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextSpace,
      nextParentId,
      nextTitle,
      nextCategory,
      nextVehicle,
      JSON.stringify(nextTags),
      nextContent,
      nextTableJson,
      nextEditScope,
      nextPinned,
      nextVersion,
      user.id,
      at,
      docId,
    );

    if (bodyChanged) {
      recordRevisionTx(docId, nextVersion, user.id, nextTitle, nextContent, nextTableJson, summary, at);
      linkUploadedImagesTx(docId, nextContent);
      if (existing.author_id !== user.id) {
        createNotification({
          recipients: [existing.author_id],
          category: 'issue',
          eventType: 'collab_doc_edited',
          title: `${getUserDisplayName(user)} 协同更新了文档「${nextTitle}」（v${nextVersion}）`,
          body: summary,
          linkUrl: `/collab-docs/#doc/${docId}`,
          actor: user,
          meta: { docId, version: nextVersion },
          at,
        });
      }
    }

    return { doc: formatDocDetail(user, docId) };
  });
}

function toggleMarkdownCheckbox(markdown, checkboxIndex, checked) {
  let idx = 0;
  let found = false;
  const lines = String(markdown || '').split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+.*)$/.exec(line);
    if (!m) continue;
    if (idx === checkboxIndex) {
      lines[i] = `${m[1]}${checked ? 'x' : ' '}${m[3]}`;
      found = true;
      break;
    }
    idx++;
  }
  return { found, nextMarkdown: lines.join('\n') };
}

function actOnCollabDoc(user, docId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');
  const action = String(input.action || '').trim();

  return runTx(() => {
    const row = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!row) fail(404, '找不到该协作文档。');
    const at = now();
    const actorName = getUserDisplayName(user);
    const linkUrl = `/collab-docs/#doc/${docId}`;

    if (action === 'comment') {
      const commentBody = cleanSingleLine(input.body, '评论内容', 3000, true);
      db.prepare('INSERT INTO collab_doc_comments(doc_id, user_id, body, created_at) VALUES(?, ?, ?, ?)')
        .run(docId, user.id, commentBody, at);

      const mentionedIds = parseTextMentions(commentBody).map(u => u.id).filter(uid => uid !== user.id);
      if (mentionedIds.length) {
        createNotification({
          recipients: mentionedIds,
          category: 'mention',
          eventType: 'collab_doc_comment_mention',
          title: `${actorName} 在协作文档「${row.title}」评论中提及了你`,
          body: commentBody,
          linkUrl,
          actor: user,
          meta: { docId },
          at,
        });
      }
      const commenters = db.prepare('SELECT DISTINCT user_id FROM collab_doc_comments WHERE doc_id = ?').all(docId).map(r => r.user_id);
      const watchers = [...new Set([row.author_id, ...commenters])].filter(uid => uid !== user.id && !mentionedIds.includes(uid));
      if (watchers.length) {
        createNotification({
          recipients: watchers,
          category: 'issue',
          eventType: 'collab_doc_comment',
          title: `协作文档「${row.title}」有新评论`,
          body: `${actorName}：${commentBody}`,
          linkUrl,
          actor: user,
          meta: { docId },
          at,
        });
      }
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'delete_comment') {
      const cid = Number(input.commentId);
      if (!Number.isInteger(cid) || cid < 1) fail(400, '评论标识无效。');
      const c = db.prepare('SELECT * FROM collab_doc_comments WHERE id = ? AND doc_id = ?').get(cid, docId);
      if (!c) fail(404, '找不到该评论。');
      if (c.user_id !== user.id && !canManageDoc(user, row)) {
        fail(403, '只有评论作者、文档创建人、组长或管理员可删除该评论。');
      }
      db.prepare('DELETE FROM collab_doc_comments WHERE id = ?').run(cid);
      return { doc: formatDocDetail(user, docId) };
    }

    if (!canEditDoc(user, row)) {
      fail(403, '你没有该协作文档的编辑权限。');
    }

    if (action === 'toggle_checkbox') {
      const idx = Number(input.checkboxIndex);
      if (!Number.isInteger(idx) || idx < 0) fail(400, '检查项序号无效。');
      const { found, nextMarkdown } = toggleMarkdownCheckbox(row.content_md, idx, Boolean(input.checked));
      if (!found) fail(404, '找不到对应的检查清单项，请刷新页面重试。');
      if (nextMarkdown !== row.content_md) {
        const nextVer = row.version + 1;
        db.prepare('UPDATE collab_docs SET content_md = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
          .run(nextMarkdown, nextVer, user.id, at, docId);
        recordRevisionTx(docId, nextVer, user.id, row.title, nextMarkdown, row.table_json, Boolean(input.checked) ? '勾选清单项' : '取消勾选清单项', at);
      }
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_add_row') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      if (!table.columns.length) fail(400, '该文档尚未配置结构化表列。');
      if (table.rows.length >= MAX_TABLE_ROWS) fail(400, `最多支持 ${MAX_TABLE_ROWS} 行数据。`);
      const cells = {};
      const inputCells = input.cells && typeof input.cells === 'object' ? input.cells : {};
      for (const col of table.columns) {
        cells[col.id] = col.type === 'checkbox'
          ? Boolean(inputCells[col.id])
          : String(inputCells[col.id] ?? (col.type === 'select' ? (col.options?.[0] || '') : '')).slice(0, 1000);
      }
      table.rows.push({ id: `r_${randomUUID().slice(0, 8)}`, cells });
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, '新增数据表记录', at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_update_cell') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      const rowId = String(input.rowId || '');
      const colId = String(input.colId || '');
      const col = table.columns.find(c => c.id === colId);
      const targetRow = table.rows.find(r => r.id === rowId);
      if (!col || !targetRow) fail(404, '找不到目标表格行或列。');
      const nextVal = col.type === 'checkbox'
        ? Boolean(input.value)
        : String(input.value ?? '').replace(/\0/g, '').slice(0, 1000);
      if (targetRow.cells[colId] === nextVal) return { doc: formatDocDetail(user, docId) };
      targetRow.cells[colId] = nextVal;
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, `更新字段「${col.name}」`, at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_delete_row') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      const rowId = String(input.rowId || '');
      const before = table.rows.length;
      table.rows = table.rows.filter(r => r.id !== rowId);
      if (table.rows.length === before) fail(404, '找不到要删除的数据行。');
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, '删除数据表记录', at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'restore_revision') {
      const revId = Number(input.revisionId);
      const rev = db.prepare('SELECT * FROM collab_doc_revisions WHERE id = ? AND doc_id = ?').get(revId, docId);
      if (!rev) fail(404, '找不到该历史版本。');
      const nextVer = row.version + 1;
      db.prepare(`
        UPDATE collab_docs
        SET title = ?, content_md = ?, table_json = ?, version = ?, last_editor_id = ?, updated_at = ?
        WHERE id = ?
      `).run(rev.title, rev.content_md, rev.table_json, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, rev.title, rev.content_md, rev.table_json, `回滚恢复至 v${rev.version}`, at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'get_revision') {
      const revId = Number(input.revisionId);
      const rev = db.prepare(`
        SELECT r.id, r.version, r.title, r.content_md AS contentMd, r.table_json AS tableJson, r.summary, r.created_at AS createdAt,
          ${authorNameSql('u')} AS editorName
        FROM collab_doc_revisions r
        JOIN users u ON u.id = r.editor_id
        WHERE r.id = ? AND r.doc_id = ?
      `).get(revId, docId);
      if (!rev) fail(404, '找不到该历史版本。');
      return {
        revision: {
          id: rev.id,
          version: rev.version,
          title: rev.title,
          contentMd: rev.contentMd,
          tableData: parseJsonSafe(rev.tableJson, { columns: [], rows: [] }),
          summary: rev.summary,
          createdAt: rev.createdAt,
          editorName: rev.editorName,
        },
      };
    }

    fail(400, '不支持的协作文档操作。');
  });
}

async function deleteCollabDoc(user, docId) {
  let storageNames = [];
  runTx(() => {
    const row = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!row) fail(404, '找不到该协作文档。');
    if (!canManageDoc(user, row)) {
      fail(403, '只有文档创建人、空间所属组组长或网站管理员可以删除文档。');
    }
    storageNames = db.prepare('SELECT storage_name AS storageName FROM collab_doc_files WHERE doc_id = ?')
      .all(docId)
      .map(r => r.storageName);
    db.prepare('DELETE FROM collab_doc_files WHERE doc_id = ?').run(docId);
    db.prepare('DELETE FROM collab_docs WHERE id = ?').run(docId);
  });
  livePresence.delete(docId);
  await removeCollabImageFiles(storageNames);
  return { ok: true, deletedId: docId };
}

function updateDocPresence(user, docId, input) {
  const row = db.prepare(`
    SELECT d.id, d.version, d.updated_at AS updatedAt, ${authorNameSql('u')} AS lastEditorName
    FROM collab_docs d
    JOIN users u ON u.id = d.last_editor_id
    WHERE d.id = ?
  `).get(docId);
  if (!row) fail(404, '找不到该协作文档。');

  const peerId = String(input?.peerId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'default';
  const mode = input?.mode === 'editing' ? 'editing' : 'viewing';
  const key = `${user.id}:${peerId}`;
  let peers = livePresence.get(docId);
  if (!peers) {
    peers = new Map();
    livePresence.set(docId, peers);
  }
  if (input?.leave === true) {
    peers.delete(key);
  } else {
    peers.set(key, {
      userId: user.id,
      username: user.username,
      name: user.name || user.username,
      color: PRESENCE_COLORS[Number(user.id) % PRESENCE_COLORS.length],
      mode,
      seenAt: Date.now(),
    });
  }
  return {
    collaborators: prunePresence(docId),
    currentVersion: row.version,
    updatedAt: row.updatedAt,
    lastEditorName: row.lastEditorName,
  };
}

export const collabDocsService = Object.freeze({
  list(user, params = {}) {
    const actor = assertCollabDocActor(user);
    return listDocsWorkspace(actor, toSearchParams(params));
  },
  detail(user, docId) {
    const actor = assertCollabDocActor(user);
    return { doc: formatDocDetail(actor, parseDocId(docId)) };
  },
  create(user, input) {
    const actor = assertCollabDocActor(user);
    return createCollabDoc(actor, input);
  },
  update(user, docId, input) {
    const actor = assertCollabDocActor(user);
    return updateCollabDoc(actor, parseDocId(docId), input);
  },
  async remove(user, docId) {
    const actor = assertCollabDocActor(user);
    return deleteCollabDoc(actor, parseDocId(docId));
  },
  act(user, docId, input) {
    const actor = assertCollabDocActor(user);
    return actOnCollabDoc(actor, parseDocId(docId), input);
  },
  presence(user, docId, input = {}) {
    const actor = assertCollabDocActor(user);
    return updateDocPresence(actor, parseDocId(docId), input);
  },
});
